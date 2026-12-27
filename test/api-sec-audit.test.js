/**
 * 0.80.8 API/路径/鉴权/管理端安全审计回归用例（隔离目录 iso-sec8-*）。
 *
 * 覆盖本轮可证实缺陷：
 *  1. 主插件 sendJson 在响应已发送/已销毁时仍 writeHead 抛错；
 *  2. 管理端 sendJson 先 writeHead 再 JSON.stringify，序列化异常留下 200 空响应；
 *  3. 超大 Content-Length 仍被读入/等待，未尽早 413 + Connection: close；
 *  4. 请求体读取无插件级超时（慢流可永久占住 handler）；
 *  5. 深嵌套 JSON + 合法 opId 在指纹递推 RangeError → 500（应 400）；
 *  6. credentials secret 轮换后缓存旧 secret 拒绝新 cookie；
 *  7. prefs 读取跟随符号链接（lstat 口径与 stage 不一致）；
 *  8. 管理端 set-agent-tool 409 回显宿主原始错误（含绝对路径）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, createHmac } from 'node:crypto'

const HOME = makeTempDir('iso-sec8-')
process.env.DSH_HOME = HOME

const { apply, _internals } = await import('../src/index.js')
const { resetCapturedServicesForTests: resetManagerCaptured } = await import('../src/merged/manager/session-data.js')
const managerModule = await import('../src/merged/manager/index.js')
const { apply: managerApply } = managerModule
const prefs = await import('../src/prefs.js')
const { webAuthGate, _resetWebAuth } = await import('../src/ops-core.js')

const SID = 'session-12345678-1111-4222-8333-444455556666'
const DLJ = { 'content-type': 'application/json' }

function fakeRes() {
  return {
    status: null,
    headers: null,
    payload: undefined,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status, headers) {
      if (this.headersSent) throw new Error('ERR_HTTP_HEADERS_SENT')
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    end(payload) {
      this.writableEnded = true
      this.payload = payload === undefined ? undefined : JSON.parse(payload)
    },
    on() {},
    removeListener() {},
  }
}

function streamReq(method, url, chunks, headers = {}) {
  const state = { consumed: 0, abandoned: 0 }
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3099', ...headers },
    [Symbol.asyncIterator]() {
      let i = 0
      return {
        async next() {
          if (i >= chunks.length) return { value: undefined, done: true }
          state.consumed += 1
          return { value: Buffer.from(chunks[i++]), done: false }
        },
        async return() {
          state.abandoned += 1
          return { value: undefined, done: true }
        },
      }
    },
  }
  return { req, state }
}

let mainRoutes = null
async function bootMain() {
  if (mainRoutes) return mainRoutes
  _internals.setStageCommitDelayMsForTests(0)
  const routes = new Map()
  const host = {
    register(spec) {
      if (spec.kind === 'exact') routes.set(spec.path, spec.handler)
      return () => {}
    },
  }
  const connection = { requestRejection: () => false }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: name => (name === 'webServer' ? host : name === 'connection' ? connection : undefined),
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  }
  const log = console.log
  console.log = () => {}
  try {
    apply(ctx)
  } finally {
    console.log = log
  }
  mainRoutes = routes
  return routes
}

function bootManager({ services: overrides = {} } = {}) {
  resetManagerCaptured()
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
    ...overrides,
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
  return { routes, handler: routes.get('/session-manager/api') }
}

test('主插件：响应已发送时 sendJson 不抛错（不重复 writeHead）', async () => {
  const routes = await bootMain()
  const handler = routes.get('/api/message-ops/prefs')
  const { req } = streamReq('GET', '/api/message-ops/prefs', [])
  const res = fakeRes()
  res.headersSent = true
  await handler(req, res)
  assert.equal(res.headersSent, true)
  assert.equal(res.status, null, '已发送响应不得再次 writeHead')
})

test('管理端：payload 不可序列化时先序列化再写头，返回 500 而非 200 空响应', async () => {
  const liveSession = { header: { id: 1n }, snapshotEvents: () => [] }
  const { handler } = bootManager({
    services: {
      sessions: { get: id => (id === SID ? liveSession : undefined), list: () => [] },
    },
  })
  const { req } = streamReq('POST', '/session-manager/api/details', [JSON.stringify({ sessionId: SID })], DLJ)
  const res = fakeRes()
  await handler(req, res)
  assert.equal(res.status, 500)
  assert.equal(res.payload?.ok, false)
  assert.equal(res.payload?.error?.code, 'internal')
})

test('主插件：超大 Content-Length 不读流，直接 413 + Connection: close', async () => {
  const routes = await bootMain()
  const handler = routes.get('/api/message-ops/revert')
  const { req, state } = streamReq('POST', '/api/message-ops/revert', [], {
    ...DLJ,
    'content-length': String(10 * 1024 * 1024),
  })
  const res = fakeRes()
  await handler(req, res)
  assert.equal(res.status, 413)
  assert.equal(state.consumed, 0, '声明超限时不应继续读取请求体')
  assert.equal(res.headers.connection, 'close')
})

test('管理端：超大 Content-Length 不读流，直接 413 + Connection: close', async () => {
  const { handler } = bootManager()
  const { req } = streamReq('POST', '/session-manager/api/agent-tools', [], {
    ...DLJ,
    'content-length': String(10 * 1024 * 1024),
  })
  const res = fakeRes()
  await handler(req, res)
  assert.equal(res.status, 413)
  assert.equal(res.payload?.error?.code, 'body-too-large')
  assert.equal(res.headers.connection, 'close')
})

test('主插件与管理端：慢速/永不结束的请求体读取有超时（408）', async () => {
  const neverReq = (url) => ({
    method: 'POST',
    url,
    headers: { host: '127.0.0.1:3099', ...DLJ },
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise(() => {}),
        return: async () => ({ value: undefined, done: true }),
      }
    },
  })
  const timeoutOf = p =>
    Promise.race([
      p.then(() => 'resolved', err => `rejected:${err && err.name}:${err && err.status}`),
      new Promise(resolve => setTimeout(() => resolve('hung'), 300)),
    ])
  const mainRead = _internals.readJsonBody(neverReq('/api/message-ops/revert'), { timeoutMs: 30 })
  assert.match(await timeoutOf(mainRead), /rejected:.*:408/)
  const managerRead = managerModule._internals.readJsonBody(neverReq('/session-manager/api/agent-tools'), { timeoutMs: 30 })
  assert.match(await timeoutOf(managerRead), /rejected:.*:408/)
})

test('主插件：深嵌套 JSON + 合法 opId 返回 400（不再指纹递归 RangeError → 500）', async () => {
  const routes = await bootMain()
  const handler = routes.get('/api/message-ops/revert')
  let nested = '1'
  for (let i = 0; i < 6000; i += 1) nested = `[${nested}]`
  const body = `{"sessionId":"${SID}","seq":2,"opId":"op-deep-1","x":${nested}}`
  const { req } = streamReq('POST', '/api/message-ops/revert', [body], DLJ)
  const res = fakeRes()
  await handler(req, res)
  assert.equal(res.status, 400)
  assert.equal(res.payload.ok, false)
})

test('鉴权：credentials secret 轮换后新 cookie 可放行、旧 cookie 被拒', async () => {
  _resetWebAuth()
  let current = Buffer.alloc(32, 1)
  const credentials = {
    async modifyRecord(key, mutate) {
      assert.equal(key, 'client-connection/browser-session')
      const record = { kind: 'grant', payload: { version: 1, secret: current.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '') } }
      assert.equal(await mutate(record), undefined)
      return record
    },
  }
  const ctx = { get: name => (name === 'credentials' ? credentials : undefined) }
  const b64 = v => Buffer.from(v).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
  const authority = 'example.test'
  const make = (secret, issuedAt, expiresAt) => {
    const body = b64(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }))
    const sig = b64(createHmac('sha256', secret).update(body).digest())
    return `dsh-auth-${b64(createHash('sha256').update(authority).digest())}=v1.${body}.${sig}`
  }
  const now = Date.now()
  const reqWith = cookie => ({ headers: { host: authority, cookie } })
  assert.equal(await webAuthGate(ctx, reqWith(make(current, now, now + 60_000))), true, '初始 secret cookie 应放行')
  const oldCookie = make(current, now, now + 60_000)
  current = Buffer.alloc(32, 2)
  const newCookie = make(current, now, now + 60_000)
  assert.equal(await webAuthGate(ctx, reqWith(newCookie)), true, '轮换后的新 cookie 必须放行')
  assert.equal(await webAuthGate(ctx, reqWith(oldCookie)), false, '轮换后的旧 cookie 必须被拒')
})

test('prefs：符号链接偏好文件不得被跟随读取', () => {
  const file = prefs.prefsPath()
  fs.rmSync(file, { force: true, recursive: true })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const outside = path.join(HOME, 'outside-prefs.json')
  fs.writeFileSync(outside, JSON.stringify({ v: 1, trashLocation: 'floating' }))
  fs.symlinkSync(outside, file)
  assert.deepEqual(prefs.readPrefs(), { ...prefs.DEFAULT_PREFS })
  fs.rmSync(file, { force: true })
})

test('管理端 set-agent-tool：写入失败 409 不泄露宿主原始错误/路径', async () => {
  const entry = { options: { id: '@240xu/dsh-message-ops', config: {} } }
  const editor = {
    configuration: () => [{ entry, inherited: {}, override: {} }],
    async editRow() {
      throw new Error('EACCES: permission denied, open /home/secret/profile/cordis.patch.yml')
    },
  }
  const { handler } = bootManager({ services: { configEditor: editor } })
  const { req } = streamReq('POST', '/session-manager/api/set-agent-tool', [JSON.stringify({ id: 'message-ops', enabled: true })], DLJ)
  const res = fakeRes()
  await handler(req, res)
  assert.equal(res.status, 409)
  assert.equal(res.payload.ok, false)
  assert.doesNotMatch(JSON.stringify(res.payload), /\/home\/secret|EACCES/)
  assert.match(res.payload.error.message, /message_ops/)
})
