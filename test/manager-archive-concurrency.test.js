/**
 * 0.80.25 · 管理端 archive/unarchive 必须与删除/恢复共用按会话写锁。
 *
 * 旧实现直接调用 registry.archiveSession / unarchiveByVariant，不取
 * withSessionLock：与 manager delete（delete-core）或主插件回收站删除/恢复
 * 并发时，后完成的 archive 会把已删除会话重新写回归档集合（或让 unarchive
 * 被之后的 archive 覆盖）。修复：两条路由都在会话锁内执行。
 */
import test, { beforeEach } from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const HOME = makeTempDir('iso-sm25-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { apply: managerApply } = await import('../src/merged/manager/index.js')
const { resetCapturedServicesForTests } = await import('../src/merged/manager/session-data.js')

const SID = 'session-8a8a0000-0000-4000-8000-000000000025'
const BARE = SID.slice('session-'.length)

beforeEach(() => resetCapturedServicesForTests())

function seed(id) {
  const dir = path.join(HOME, 'sessions', 'proj', id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'user/message', seq: 0, time: 1, data: { id: 'u0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }, surfaceOp: 'append' },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/iso-sm25', delegationDepth: 0 }, events),
  )
  return dir
}

function bootManager({ archived = [], archiveImpl, unarchiveImpl } = {}) {
  const archivedSet = new Set(archived)
  const routes = new Map()
  const registry = {
    get archivedSessionIds() {
      return [...archivedSet]
    },
    get pinnedSessionIds() {
      return []
    },
    list: () => [],
    requireState: () => ({ archivedSessionIds: [...archivedSet], pinnedSessionIds: [] }),
    setState: async state => {
      archivedSet.clear()
      for (const id of state.archivedSessionIds || []) archivedSet.add(id)
    },
    async archiveSession(id) {
      if (archiveImpl) return archiveImpl(id, archivedSet)
      archivedSet.add(id)
    },
    async unarchiveSession(id) {
      if (unarchiveImpl) return unarchiveImpl(id, archivedSet)
      archivedSet.delete(id)
    },
    async unpinSession() {},
  }
  const services = {
    workspaceRegistry: registry,
    sessions: { get: () => undefined, list: () => [], flush: async () => true },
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
      } else if (Array.isArray(deps) && deps.length > 0) {
        fn({ get: name => services[name] })
      }
      return () => {}
    },
    effect: callback => (typeof callback === 'function' ? callback() : callback),
    on: () => () => {},
  }
  managerApply(ctx)
  return { routes, archivedSet }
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

test('并发 archive → unarchive 同一会话：按会话锁串行，最终为未归档', async () => {
  seed(SID)
  let releaseArchive
  const archiveGate = new Promise(resolve => { releaseArchive = resolve })
  let archiveEntered
  const entered = new Promise(resolve => { archiveEntered = resolve })
  const host = bootManager({
    archiveImpl: async (id, set) => {
      archiveEntered()
      await archiveGate
      set.add(id)
    },
  })
  const archiveCall = callRoute(host.routes, '/session-manager/api/archive', { sessionId: SID })
  await entered
  const unarchiveCall = callRoute(host.routes, '/session-manager/api/unarchive', { sessionId: BARE })
  releaseArchive()
  const [archivedRes, unarchivedRes] = await Promise.all([archiveCall, unarchiveCall])
  assert.equal(archivedRes.status, 200, JSON.stringify(archivedRes.body))
  assert.equal(unarchivedRes.status, 200, JSON.stringify(unarchivedRes.body))
  assert.equal(host.archivedSet.has(SID), false, '后发出的 unarchive 必须最终胜出（不得被并发 archive 回写）')
})

test('archive 与 manager delete 并发：删除完成后不得残留已删会话的归档墓碑', async () => {
  const dir = seed(SID)
  let releaseArchive
  const archiveGate = new Promise(resolve => { releaseArchive = resolve })
  let archiveEntered
  const entered = new Promise(resolve => { archiveEntered = resolve })
  const host = bootManager({
    archiveImpl: async (id, set) => {
      archiveEntered()
      await archiveGate
      set.add(id)
    },
  })
  const archiveCall = callRoute(host.routes, '/session-manager/api/archive', { sessionId: SID })
  await entered
  const deleteCall = callRoute(host.routes, '/session-manager/api/delete', { sessionId: SID })
  // 让 delete 在 archive 的门闩释放前尽量推进（旧实现会在这里完整删完）。
  await new Promise(resolve => setTimeout(resolve, 40))
  releaseArchive()
  const [archivedRes, deletedRes] = await Promise.all([archiveCall, deleteCall])
  assert.equal(archivedRes.status, 200, JSON.stringify(archivedRes.body))
  assert.equal(deletedRes.status, 200, JSON.stringify(deletedRes.body))
  assert.equal(fs.existsSync(dir), false, '会话目录必须已删除')
  assert.equal(host.archivedSet.has(SID), false, '删除后不得残留该会话的归档 id')
})

test('archive 静默 no-op（归档集合未变）→ 非 200，不谎报 archived:true', async () => {
  seed(SID)
  const host = bootManager({
    archiveImpl: async () => {
      /* 真实宿主的未知拼写语义：不抛错、也不改集合 */
    },
  })
  const res = await callRoute(host.routes, '/session-manager/api/archive', { sessionId: SID })
  assert.notEqual(res.status, 200, '静默 no-op 不得返回 200')
  assert.equal(res.body.ok, false)
  assert.equal(host.archivedSet.has(SID), false)
})
