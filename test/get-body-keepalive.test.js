/**
 * GET/HEAD/OPTIONS 带请求体未消费时的 keep-alive 隔离（0.80.9 §7 残余）。
 *
 * 主插件路由对无需 body 的方法若声明了 body，必须回 Connection: close 并关闭 socket，
 * 避免残留 body 占用连接或与后续请求字节混淆；正常无 body GET 仍保持 keep-alive。
 * 真实 Node HTTP socket 验证。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'

const HOME = fs.mkdtempSync('/tmp/iso-xh10-getbody-')
process.env.DSH_HOME = HOME
process.env.DSH_MESSAGE_OPS_DEBUG = ''
after(() => {
  try { fs.rmSync(HOME, { recursive: true, force: true }) } catch { /* already gone */ }
})

const main = await import('../src/index.js')

function bootMainRoutes() {
  main._internals.setStageCommitDelayMsForTests(0)
  const routes = new Map()
  const host = { register(spec) { if (spec.kind === 'exact') routes.set(spec.path, spec.handler); return () => {} } }
  const connection = { requestRejection: () => false }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: n => (n === 'webServer' ? host : n === 'connection' ? connection : undefined),
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  }
  const { log, warn } = console
  console.log = () => {}
  console.warn = () => {}
  try { main.apply(ctx) } finally { console.log = log; console.warn = warn }
  return routes
}

function startServer(t, routes) {
  const server = http.createServer((req, res) => {
    const handler = routes.get(new URL(req.url, 'http://x').pathname)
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

const HOST = 'Host: 127.0.0.1\r\n'
/**
 * 服务端主动关闭应远快于 keep-alive 超时（Node 默认 5s）；原 600ms 预算在高负载下
 * 会因调度延迟假红（实测接近 600ms）。关闭上限放宽到 2.5s，waitMs 取 3s：
 * 若服务端未主动关闭，等待计时器 destroy 后 closeMs≈waitMs 会超过上限而失败。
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

test('正常 GET（无 body）保持 keep-alive：同一连接连续两次请求都得到 200', async t => {
  const routes = bootMainRoutes()
  const { port } = await startServer(t, routes)
  const result = await rawHttp(port, {
    bytes:
      `GET /api/message-ops/prefs HTTP/1.1\r\n${HOST}\r\n` +
      `GET /api/message-ops/prefs HTTP/1.1\r\n${HOST}\r\n`,
    waitMs: CLOSE_WAIT_MS,
    keepOpen: true,
    resolveAfter: raw => (raw.match(/HTTP\/1\.1 200/g) || []).length >= 2,
  })
  const responses = result.raw.match(/HTTP\/1\.1 200/g) || []
  assert.equal(responses.length, 2, `两个 GET 都必须得到 200（实际响应：${result.raw.slice(0, 300)}）`)
  assert.equal((result.raw.match(/"ok":true/g) || []).length, 2)
  assert.doesNotMatch(result.raw, /connection:\s*close/i, '无 body 的正常 GET 不得被强制关连接')
  assert.equal(result.closed, false, '正常 GET 后连接应保持复用')
})

test('GET 带 Content-Length body：回应 Connection: close 并关闭连接，不污染后续请求', async t => {
  const routes = bootMainRoutes()
  const { port } = await startServer(t, routes)
  const result = await rawHttp(port, {
    bytes:
      `GET /api/message-ops/prefs HTTP/1.1\r\n${HOST}content-length: 5\r\n\r\nhello` +
      `GET /api/message-ops/prefs HTTP/1.1\r\n${HOST}\r\n`,
    waitMs: CLOSE_WAIT_MS,
  })
  assert.match(result.raw, /^HTTP\/1\.1 200/, '带 body 的 GET 仍按路由正常响应（200）')
  assert.match(result.raw, /connection:\s*close/i, '未消费 body 的 GET 必须回 Connection: close')
  assert.equal(result.closed, true, '响应后必须关闭连接')
  assert.ok(result.closeMs !== null && result.closeMs < CLOSE_BUDGET_MS, `关闭太慢: ${result.closeMs}ms`)
  assert.equal((result.raw.match(/HTTP\/1\.1 200/g) || []).length, 1, '关闭后不得再响应管线中的第二个请求')
})

test('GET 带未发完 body：仍快速响应并关闭连接，不挂到 keep-alive 超时', async t => {
  const routes = bootMainRoutes()
  const { port } = await startServer(t, routes)
  const result = await rawHttp(port, {
    bytes: `GET /api/message-ops/prefs HTTP/1.1\r\n${HOST}content-length: 100\r\n\r\n{`,
    waitMs: CLOSE_WAIT_MS,
  })
  assert.match(result.raw, /^HTTP\/1\.1 200/)
  assert.match(result.raw, /connection:\s*close/i)
  assert.equal(result.closed, true, '未读完的 body 不得让连接停在 keep-alive')
  assert.ok(result.closeMs !== null && result.closeMs < CLOSE_BUDGET_MS, `关闭太慢: ${result.closeMs}ms`)
})

test('GET 带 chunked body 与 Content-Length: 0：前者关闭连接，后者保持复用', async t => {
  const routes = bootMainRoutes()
  const { port } = await startServer(t, routes)
  const chunked = await rawHttp(port, {
    bytes:
      `GET /api/message-ops/prefs HTTP/1.1\r\n${HOST}transfer-encoding: chunked\r\n\r\n` +
      `5\r\nhello\r\n0\r\n\r\n`,
    waitMs: CLOSE_WAIT_MS,
  })
  assert.match(chunked.raw, /^HTTP\/1\.1 200/)
  assert.match(chunked.raw, /connection:\s*close/i)
  assert.equal(chunked.closed, true)
  assert.ok(chunked.closeMs !== null && chunked.closeMs < CLOSE_BUDGET_MS, `关闭太慢: ${chunked.closeMs}ms`)

  const zero = await rawHttp(port, {
    bytes:
      `GET /api/message-ops/prefs HTTP/1.1\r\n${HOST}content-length: 0\r\n\r\n` +
      `GET /api/message-ops/prefs HTTP/1.1\r\n${HOST}\r\n`,
    waitMs: CLOSE_WAIT_MS,
    keepOpen: true,
    resolveAfter: raw => (raw.match(/HTTP\/1\.1 200/g) || []).length >= 2,
  })
  assert.equal((zero.raw.match(/HTTP\/1\.1 200/g) || []).length, 2, 'Content-Length: 0 等同无 body，应保持复用')
  assert.doesNotMatch(zero.raw, /connection:\s*close/i)
  assert.equal(zero.closed, false)
})
