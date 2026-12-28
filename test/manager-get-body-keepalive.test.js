/**
 * 管理端 `/session-manager/api` 的 GET/HEAD/OPTIONS 带请求体关闭连接（0.80.11 §8 残余）。
 *
 * 与主插件的 `test/get-body-keepalive.test.js` 同口径：无需 body 的方法若声明了
 * 请求体（Content-Length>0 或 Transfer-Encoding），必须在入口设 Connection: close
 * 并关闭 socket，避免残留 body 占用 keep-alive 或污染管线中的后续请求；正常无 body
 * 的请求仍保持连接复用。真实 Node HTTP socket 验证。
 */
import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'

const HOME = fs.mkdtempSync('/tmp/iso-se11-manager-body-')
process.env.DSH_HOME = HOME
after(() => {
  try { fs.rmSync(HOME, { recursive: true, force: true }) } catch { /* already gone */ }
})

const { apply: managerApply } = await import('../src/merged/manager/index.js')
const { resetCapturedServicesForTests } = await import('../src/merged/manager/session-data.js')

beforeEach(() => resetCapturedServicesForTests())

function bootManagerRoutes() {
  const routes = new Map()
  const services = {
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      async archiveSession() {},
      async unarchiveSession() {},
    },
    sessions: { get: () => undefined, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    storageDomain: undefined,
    configEditor: undefined,
  }
  const webServer = {
    register(route) {
      routes.set(route.path, route.handler)
      return () => {}
    },
  }
  const ctx = {
    get: name => services[name],
    inject: (deps, fn) => {
      if (Array.isArray(deps) && deps.includes('webServer')) {
        fn({
          webServer,
          effect: callback => {
            if (typeof callback === 'function') callback()
            return () => {}
          },
        })
      }
      return () => {}
    },
    effect: callback => (typeof callback === 'function' ? callback() : callback),
    on: () => () => {},
  }
  managerApply(ctx)
  return routes
}

function startServer(t, routes) {
  const server = http.createServer((req, res) => {
    const handler = routes.get('/session-manager/api')
    if (!handler) { res.writeHead(404); res.end('not found'); return }
    Promise.resolve(handler(req, res)).catch(error => { server.emit('handler-error', error) })
  })
  const unhandled = []
  server.on('handler-error', error => unhandled.push(error))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, unhandled }))
  })
}

const HOST = 'host: 127.0.0.1\r\n'
/**
 * 服务端主动关闭应远快于 keep-alive 超时（Node 默认 5s）；原 600ms 预算在高负载下
 * 会因调度延迟假红。关闭上限放宽到 2.5s，waitMs 取 3s：若服务端未主动关闭，
 * 等待计时器 destroy 后 closeMs≈waitMs 会超过上限而失败。
 */
const CLOSE_BUDGET_MS = 2500
const CLOSE_WAIT_MS = 3000

/**
 * 发原始字节并等待响应/关闭；keepOpen=true 时等 resolveAfter 满足（或 waitMs 兜底）
 * 后结束但保留 closed 信息，不靠固定等待赌响应到达。
 */
function rawHttp(port, { bytes, waitMs = 900, keepOpen = false, resolveAfter = null }) {
  return new Promise(resolve => {
    const started = Date.now()
    const sock = net.connect(port, '127.0.0.1', () => sock.write(bytes))
    let data = Buffer.alloc(0)
    let closed = false
    let closeMs = null
    let done = false
    const finish = () => {
      if (done) return
      done = true
      if (!closed) sock.destroy()
      resolve({ raw: data.toString('utf8'), closed, closeMs })
    }
    sock.on('data', chunk => {
      data = Buffer.concat([data, chunk])
      if (keepOpen && !done && typeof resolveAfter === 'function' && resolveAfter(data.toString('utf8'))) finish()
    })
    sock.on('error', () => { /* expected EPIPE/ECONNRESET */ })
    sock.on('close', () => { closed = true; closeMs = Date.now() - started; finish() })
    if (keepOpen) setTimeout(finish, waitMs)
    else setTimeout(() => { if (!closed) sock.destroy(); setTimeout(finish, 20) }, waitMs)
  })
}

for (const method of ['GET', 'HEAD', 'OPTIONS']) {
  test(`${method} 带 Content-Length body：405 + Connection: close 并关闭连接，不响应管线第二请求`, async t => {
    const { port } = await startServer(t, bootManagerRoutes())
    const result = await rawHttp(port, {
      bytes:
        `${method} /session-manager/api/list HTTP/1.1\r\n${HOST}content-length: 5\r\n\r\nhello` +
        `GET /session-manager/api/list HTTP/1.1\r\n${HOST}\r\n`,
      waitMs: CLOSE_WAIT_MS,
    })
    assert.match(result.raw, /^HTTP\/1\.1 405/, `带 body 的 ${method} 仍应回 405（实际响应：${result.raw.slice(0, 200)}）`)
    assert.match(result.raw, /connection:\s*close/i, `${method} 未消费 body 必须回 Connection: close`)
    assert.equal(result.closed, true, `${method} 响应后必须关闭连接`)
    assert.ok(result.closeMs !== null && result.closeMs < CLOSE_BUDGET_MS, `${method} 关闭太慢: ${result.closeMs}ms`)
    assert.equal((result.raw.match(/HTTP\/1\.1 405/g) || []).length, 1, '关闭后不得再响应管线中的第二个请求')
  })

  test(`${method} 带未发完/chunked body：仍快速响应并关闭连接`, async t => {
    const { port } = await startServer(t, bootManagerRoutes())
    const partial = await rawHttp(port, {
      bytes: `${method} /session-manager/api/list HTTP/1.1\r\n${HOST}content-length: 100\r\n\r\n{`,
      waitMs: CLOSE_WAIT_MS,
    })
    assert.match(partial.raw, /^HTTP\/1\.1 405/)
    assert.match(partial.raw, /connection:\s*close/i)
    assert.equal(partial.closed, true, `${method} 未读完的 body 不得让连接停在 keep-alive`)
    assert.ok(partial.closeMs !== null && partial.closeMs < CLOSE_BUDGET_MS, `${method} 关闭太慢: ${partial.closeMs}ms`)

    const chunked = await rawHttp(port, {
      bytes:
        `${method} /session-manager/api/list HTTP/1.1\r\n${HOST}transfer-encoding: chunked\r\n\r\n` +
        `5\r\nhello\r\n0\r\n\r\n`,
      waitMs: CLOSE_WAIT_MS,
    })
    assert.match(chunked.raw, /^HTTP\/1\.1 405/)
    assert.match(chunked.raw, /connection:\s*close/i)
    assert.equal(chunked.closed, true, `${method} chunked body 必须关闭连接`)
    assert.ok(chunked.closeMs !== null && chunked.closeMs < CLOSE_BUDGET_MS, `${method} 关闭太慢: ${chunked.closeMs}ms`)
  })

  test(`正常无 body 的 ${method} 保持 keep-alive：同一连接连续两次请求都得到 405`, async t => {
    const { port } = await startServer(t, bootManagerRoutes())
    const result = await rawHttp(port, {
      bytes:
        `${method} /session-manager/api/list HTTP/1.1\r\n${HOST}\r\n` +
        `${method} /session-manager/api/list HTTP/1.1\r\n${HOST}\r\n`,
      waitMs: CLOSE_WAIT_MS,
      keepOpen: true,
      resolveAfter: raw => (raw.match(/HTTP\/1\.1 405/g) || []).length >= 2,
    })
    assert.equal((result.raw.match(/HTTP\/1\.1 405/g) || []).length, 2, `${method} 两次无 body 请求都必须得到 405（实际：${result.raw.slice(0, 300)}）`)
    assert.doesNotMatch(result.raw, /connection:\s*close/i, `无 body 的正常 ${method} 不得被强制关连接`)
    assert.equal(result.closed, false, `正常 ${method} 后连接应保持复用`)
  })
}

test('管理端 Content-Length: 0 等同无 body：GET 保持连接复用', async t => {
  const { port } = await startServer(t, bootManagerRoutes())
  const result = await rawHttp(port, {
    bytes:
      `GET /session-manager/api/list HTTP/1.1\r\n${HOST}content-length: 0\r\n\r\n` +
      `GET /session-manager/api/list HTTP/1.1\r\n${HOST}\r\n`,
    waitMs: CLOSE_WAIT_MS,
    keepOpen: true,
    resolveAfter: raw => (raw.match(/HTTP\/1\.1 405/g) || []).length >= 2,
  })
  assert.equal((result.raw.match(/HTTP\/1\.1 405/g) || []).length, 2)
  assert.doesNotMatch(result.raw, /connection:\s*close/i)
  assert.equal(result.closed, false)
})

test('管理端入口 guard：GET/HEAD/OPTIONS + body 在分发前设置 Connection: close 与 shouldKeepAlive=false', async () => {
  const routes = bootManagerRoutes()
  const handler = routes.get('/session-manager/api')
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    const req = {
      method,
      url: '/session-manager/api/list',
      headers: { host: '127.0.0.1:3099', 'content-length': '5' },
      async *[Symbol.asyncIterator]() { yield Buffer.from('hello') },
    }
    const res = {
      status: null,
      headers: null,
      shouldKeepAlive: true,
      setHeaders: {},
      setHeader(name, value) { this.setHeaders[String(name).toLowerCase()] = value },
      writeHead(status, headers) { this.status = status; this.headers = headers },
      end() {},
    }
    await handler(req, res)
    assert.equal(res.status, 405, method)
    assert.equal(res.setHeaders.connection, 'close', `${method} 入口 guard 必须设置 Connection: close`)
    assert.equal(res.shouldKeepAlive, false, `${method} 入口 guard 必须关闭 keep-alive`)
    assert.equal(res.headers.connection, 'close', `${method} 响应头也必须带 Connection: close`)
  }
  // 无 body 的 GET 不得被 guard 关闭 keep-alive
  const plainReq = { method: 'GET', url: '/session-manager/api/list', headers: { host: '127.0.0.1:3099' }, async *[Symbol.asyncIterator]() {} }
  const plainRes = {
    status: null,
    headers: null,
    shouldKeepAlive: true,
    setHeaders: {},
    setHeader(name, value) { this.setHeaders[String(name).toLowerCase()] = value },
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end() {},
  }
  await handler(plainReq, plainRes)
  assert.equal(plainRes.status, 405)
  assert.equal(plainRes.setHeaders.connection, undefined, '无 body GET 不得强制关闭连接')
  assert.equal(plainRes.shouldKeepAlive, true)
})
