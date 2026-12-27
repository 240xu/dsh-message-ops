/**
 * 乱用/恶意输入/API 健壮性（0.80.6）。
 *
 * 覆盖真实缺陷：
 *  1. 超大请求体（chunked）在读取循环中直接 throw 会让 Node 销毁请求流 → 客户端只收到
 *     ECONNRESET 而非 413；必须先排空再拒绝（主插件 + 管理端）。
 *  2. 管理端路由 `new URL(req.url)` 抛错不在 try 内 → handler rejection、无响应。
 *  3. 管理端 500 直接回显内部错误文案（可能含绝对路径），响应也缺 nosniff/no-store；
 *     非对象 JSON（null/数组/字符串/数字）未被拒绝。
 *  4. 超大/损坏 stage/prefs 文件被 `readFileSync` 整份读入（无上限、同步阻塞）。
 *  5. 宿主 storageDomain.get 抛错时 host-meta 直接崩溃而不是降级。
 *  6. credentials 服务形状异常（modifyRecord getter 抛错）时 webAuthGate 抛出而非
 *     fail-closed。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('iso-misuse-api-')
process.env.DSH_HOME = HOME

const stageStore = await import('../src/stage-store.js')
const prefs = await import('../src/prefs.js')
const hostMeta = await import('../src/host-meta.js')
const auth = await import('../src/auth.js')
const { resetCapturedServicesForTests: resetManagerCaptured } = await import('../src/merged/manager/session-data.js')
const { apply: managerApply } = await import('../src/merged/manager/index.js')

const SID = 'session-12345678-1111-4222-8333-444455556666'
const BARE = SID.slice('session-'.length)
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
      if (this.headersSent) throw new Error('double writeHead')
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

function jsonReq(method, url, body) {
  const chunks = body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]
  return streamReq(method, url, chunks, DLJ)
}

// ---------------------------------------------------------------------------
// 1 · 超大 stage / prefs 文件：有界读取，不整份吞进内存
// ---------------------------------------------------------------------------

test('stage：超大 stage 文件被读取层拒绝（不解析、不返回）', () => {
  stageStore.resetStageWarningsForTests()
  fs.rmSync(stageStore.stageDir(), { recursive: true, force: true })
  fs.mkdirSync(stageStore.stageDir(), { recursive: true })
  const big = JSON.stringify({
    v: 1,
    sessionId: SID,
    kind: 'revert',
    seq: 2,
    upToSeq: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    pad: 'x'.repeat(stageStore.MAX_STAGE_FILE_BYTES + 4096),
  })
  fs.writeFileSync(path.join(stageStore.stageDir(), BARE + '.json'), big)
  assert.equal(stageStore.readStage(SID), null, '超过上限的 stage 文件必须按损坏处理')
  assert.deepEqual(stageStore.listStages(), [], 'listStages 也不得把超大文件当合法 stage')
})

test('stage：启动清扫遇到陈旧超大文件直接删除（不读取内容）', async () => {
  stageStore.resetStageWarningsForTests()
  fs.rmSync(stageStore.stageDir(), { recursive: true, force: true })
  fs.mkdirSync(stageStore.stageDir(), { recursive: true })
  const file = path.join(stageStore.stageDir(), 'deadbeef-0000-4000-8000-000000000001.json')
  fs.writeFileSync(file, 'x'.repeat(stageStore.MAX_STAGE_FILE_BYTES + 1024))
  const old = Date.now() - 10 * 60 * 1000
  fs.utimesSync(file, new Date(old), new Date(old))
  const { _internals } = await import('../src/index.js')
  const out = _internals.dropUnreadableStagesForTests()
  assert.equal(out.dropped, 1, JSON.stringify(out))
  assert.equal(fs.existsSync(file), false)
})

test('stage：文件名与内容 sessionId 不一致的篡改文件不被采纳', () => {
  stageStore.resetStageWarningsForTests()
  fs.rmSync(stageStore.stageDir(), { recursive: true, force: true })
  const other = 'session-99999999-1111-4222-8333-444455556666'
  stageStore.writeStage({ sessionId: other, kind: 'revert', seq: 2 })
  const victim = path.join(stageStore.stageDir(), BARE + '.json')
  fs.copyFileSync(path.join(stageStore.stageDir(), other.slice('session-'.length) + '.json'), victim)
  assert.equal(stageStore.readStage(SID), null, '复制到别的会话文件名下的 stage 不得串会话生效')
  assert.equal(stageStore.readStage(other)?.sessionId, other)
})

test('prefs：超大 prefs 文件回退默认值且保留原文件', () => {
  const file = prefs.prefsPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const big = JSON.stringify({ v: 1, trashLocation: 'floating', pad: 'x'.repeat(prefs.MAX_PREFS_BYTES + 1024) })
  fs.writeFileSync(file, big)
  assert.deepEqual(prefs.readPrefs(), { ...prefs.DEFAULT_PREFS })
  assert.equal(fs.readFileSync(file, 'utf8'), big, '损坏/超大文件保留给人工查看')
})

// ---------------------------------------------------------------------------
// 2 · 宿主服务形状异常：降级 / fail-closed，而不是崩溃
// ---------------------------------------------------------------------------

test('host-meta：storageDomain.get 抛错时投影表/工作区域降级为 null，purge 不抛错', async () => {
  const ctx = {
    get(name) {
      if (name === 'storageDomain') return { get() { throw new Error('domain closed: /home/secret/storage') } }
      return undefined
    },
  }
  assert.equal(hostMeta.projectionTable(ctx), null)
  assert.equal(hostMeta.workspaceDomain(ctx), null)
  const warnings = await hostMeta.purgeHostMetadata(ctx, {
    sessionId: SID,
    state: 'pending-move',
    workspaceIds: ['ws-1'],
  })
  assert.ok(Array.isArray(warnings) && warnings.length >= 1, JSON.stringify(warnings))
})

test('webAuthGate：credentials.modifyRecord getter 抛错时 fail-closed（返回 false，不抛出）', async () => {
  auth._resetWebAuth()
  const credentials = {}
  Object.defineProperty(credentials, 'modifyRecord', {
    get() {
      throw new Error('broken credentials service')
    },
  })
  const ctx = { get: name => (name === 'credentials' ? credentials : undefined) }
  assert.equal(await auth.webAuthGate(ctx, { headers: { host: 'example.test' } }), false)
})

// ---------------------------------------------------------------------------
// 3 · 主插件写路由：chunked 超大 body 必须排空后回 413
// ---------------------------------------------------------------------------

let mainRoutes = null
async function bootMain() {
  if (mainRoutes) return mainRoutes
  const { apply, _internals } = await import('../src/index.js')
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

test('主插件：chunked 超大请求体不在读取中途弃流，返回 413 JSON', async () => {
  const routes = await bootMain()
  const handler = routes.get('/api/message-ops/revert')
  assert.ok(handler)
  const chunks = Array.from({ length: 20 }, () => Buffer.alloc(64 * 1024, 0x7b))
  const { req, state } = streamReq('POST', '/api/message-ops/revert', chunks, DLJ)
  const res = fakeRes()
  await handler(req, res)
  assert.equal(res.status, 413, '超大 body 必须回 413')
  assert.equal(res.payload.ok, false)
  assert.equal(state.abandoned, 0, '不得在读取循环中弃流（真实 HTTP 会变成 ECONNRESET）')
  assert.equal(state.consumed, chunks.length, '必须把剩余块排空后再拒绝')
})

test('主插件：畸形/非对象 JSON 与原型污染键都得到 4xx，不污染原型', async () => {
  const routes = await bootMain()
  const handler = routes.get('/api/message-ops/revert')
  for (const raw of ['{oops', 'null', '[]', '"x"', '1', 'true']) {
    const { req } = jsonReq('POST', '/api/message-ops/revert', raw)
    const res = fakeRes()
    await handler(req, res)
    assert.equal(res.status, 400, raw)
    assert.equal(res.payload.ok, false, raw)
  }
  const { req } = jsonReq('POST', '/api/message-ops/revert', '{"sessionId":"x","seq":1,"__proto__":{"polluted":1}}')
  const res = fakeRes()
  await handler(req, res)
  assert.equal(res.payload.ok, false)
  assert.equal(({}).polluted, undefined, '不得污染 Object.prototype')
})

// ---------------------------------------------------------------------------
// 4 · 管理端 /session-manager/api
// ---------------------------------------------------------------------------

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

async function callManager(handler, method, url, body, opts = {}) {
  const chunks = body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]
  const { req, state } = streamReq(method, url, opts.chunks || chunks, opts.headers || DLJ)
  const res = fakeRes()
  await handler(req, res)
  return { res, state }
}

test('管理端：畸形请求 URL 不抛出，返回 400 JSON', async () => {
  const { handler } = bootManager()
  const { req } = streamReq('POST', '//[', ['{}'], DLJ)
  const res = fakeRes()
  await handler(req, res)
  assert.equal(res.status, 400)
  assert.equal(res.payload.ok, false)
})

test('管理端：非对象 JSON（null/数组/字符串/数字）返回 400 bad-json', async () => {
  const { handler } = bootManager()
  for (const raw of ['null', '[]', '"x"', '1', 'true']) {
    const { res } = await callManager(handler, 'POST', '/session-manager/api/agent-tools', raw)
    assert.equal(res.status, 400, raw)
    assert.equal(res.payload.ok, false, raw)
    assert.equal(res.payload.error.code, 'bad-json', raw)
  }
  const empty = await callManager(handler, 'POST', '/session-manager/api/agent-tools', '')
  assert.equal(empty.res.status, 200, '空 body 仍按 {} 处理')
})

test('管理端：500 不泄露内部错误/路径，响应带 no-store + nosniff', async () => {
  const { handler } = bootManager({
    services: {
      sessions: { get: () => undefined, list: () => { throw new Error('boom /home/secret/sessions.db') } },
    },
  })
  const { res } = await callManager(handler, 'POST', '/session-manager/api/list', {})
  assert.equal(res.status, 500)
  assert.equal(res.payload.ok, false)
  assert.equal(res.payload.error.message, 'internal error (details in the dsh server log)')
  assert.doesNotMatch(JSON.stringify(res.payload), /\/home\/secret/)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
})

test('管理端：chunked 超大请求体排空后返回 413 JSON', async () => {
  const { handler } = bootManager()
  const chunks = Array.from({ length: 20 }, () => Buffer.alloc(64 * 1024, 0x7b))
  const { res, state } = await callManager(handler, 'POST', '/session-manager/api/agent-tools', undefined, { chunks })
  assert.equal(res.status, 413)
  assert.equal(res.payload.error.code, 'body-too-large')
  assert.equal(state.abandoned, 0, '不得在读取循环中弃流')
  assert.equal(state.consumed, chunks.length)
})
