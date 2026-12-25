/**
 * 0.80.3 · 管理端 `/session-manager/api/unarchive` 真实移除校验（P2-2）。
 *
 * 旧实现按两种拼写各调一次 `registry.unarchiveSession`：只要宿主不抛错就返回
 * `{ok:true, value:{archived:false}}`。而真实宿主对「不在 archived 集合里的拼写」
 * 是**静默 no-op**（不抛错、也不清集合），因此归档状态没变也会回 200，侧栏
 * 会话仍然隐藏。修复后复用 `unarchiveByVariant` 的选择 + 集合校验，静默 no-op
 * 明确返回 409。
 */
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const { apply: managerApply } = await import('../src/merged/manager/index.js')
const { resetCapturedServicesForTests } = await import('../src/merged/manager/session-data.js')

const SID = 'session-8a8a0000-0000-4000-8000-000000000001'
const BARE = SID.slice('session-'.length)
const OTHER = 'session-8a8a0000-0000-4000-8000-000000000002'

beforeEach(() => resetCapturedServicesForTests())

function bootManager({ archived = [], unarchiveImpl } = {}) {
  const archivedSet = new Set(archived)
  const calls = { unarchive: [] }
  const routes = new Map()
  const registry = {
    get archivedSessionIds() {
      return [...archivedSet]
    },
    get pinnedSessionIds() {
      return []
    },
    async unarchiveSession(id) {
      calls.unarchive.push(id)
      if (unarchiveImpl) {
        await unarchiveImpl(id, archivedSet)
        return
      }
      archivedSet.delete(id)
    },
    async archiveSession(id) {
      archivedSet.add(id)
    },
  }
  const services = {
    workspaceRegistry: registry,
    sessions: { get: () => undefined, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    storageDomain: undefined,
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
  return { routes, archivedSet, calls }
}

async function callRoute(routes, url, body) {
  const handler = routes.get('/session-manager/api')
  assert.ok(handler, 'manager prefix route must be registered')
  const req = {
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body))
    },
  }
  const res = {
    status: null,
    body: null,
    writeHead(status) {
      this.status = status
    },
    end(payload) {
      this.body = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
  await handler(req, res)
  return res
}

test('P2-2 静默 no-op（归档集合未变）→ 非 200，不谎报 archived:false', async () => {
  const host = bootManager({
    archived: [SID],
    unarchiveImpl: async () => {
      /* 真实宿主的未知拼写语义：不抛错、也不清集合 */
    },
  })
  const res = await callRoute(host.routes, '/session-manager/api/unarchive', { sessionId: SID })
  assert.notEqual(res.status, 200, '静默 no-op 不得返回 200')
  assert.equal(res.body.ok, false)
  assert.match(res.body.error.message, /unarchive failed|archived/i)
  assert.equal(host.archivedSet.has(SID), true, '归档集合确实仍未清掉')
})

test('P2-2 宿主只认另一种拼写：按 archived 集合选择拼写并成功真正移除', async () => {
  const host = bootManager({
    archived: [SID],
    unarchiveImpl: async (id, set) => {
      if (!id.startsWith('session-')) throw new Error('unknown session id spelling')
      set.delete(id)
    },
  })
  // 请求裸 uuid；archived 集合里存的是 session- 前缀拼写。
  const res = await callRoute(host.routes, '/session-manager/api/unarchive', { sessionId: BARE })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.ok, true)
  assert.equal(res.body.value.archived, false)
  assert.equal(host.archivedSet.has(SID), false, '归档标记必须真正被清除')
  assert.ok(host.calls.unarchive.includes(SID), '必须优先用 archived 集合里的拼写调用')
})

test('P2-2 两种拼写都被宿主以未知会话拒绝 → 非 200（旧实现静默吞错返回 200）', async () => {
  const host = bootManager({
    archived: [SID],
    unarchiveImpl: async () => {
      const error = new Error('unknown session')
      error.name = 'WorkspaceUnknownSessionError'
      throw error
    },
  })
  const res = await callRoute(host.routes, '/session-manager/api/unarchive', { sessionId: SID })
  assert.notEqual(res.status, 200)
  assert.equal(res.body.ok, false)
  assert.equal(host.archivedSet.has(SID), true)
})

test('P2-2 正常移除（整好命中 archived 拼写）仍返回 200 且只清目标会话', async () => {
  const host = bootManager({ archived: [SID, OTHER] })
  const res = await callRoute(host.routes, '/session-manager/api/unarchive', { sessionId: SID })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.value.archived, false)
  assert.equal(host.archivedSet.has(SID), false)
  assert.equal(host.archivedSet.has(OTHER), true, '不得误清其它归档会话')
})

test('P2-2 registry 不支持 unarchive → 仍返回 501 unsupported', async () => {
  const routes = new Map()
  const ctx = {
    get: name => (name === 'workspaceRegistry' ? {} : undefined),
    inject: (deps, fn) => {
      if (Array.isArray(deps) && deps.includes('webServer')) {
        fn({
          webServer: {
            register: route => {
              routes.set(route.path, route.handler)
              return () => {}
            },
          },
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
  const res = await callRoute(routes, '/session-manager/api/unarchive', { sessionId: SID })
  assert.equal(res.status, 501)
  assert.equal(res.body.ok, false)
})
