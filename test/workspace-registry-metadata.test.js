/**
 * 0.3/0.4 兼容：宿主元数据必须优先走 workspaceRegistry 官方 API。
 *
 * 真机问题（2026-12 0.4 审计）：WorkspaceRegistry 把 workspace 记录缓存在内存实体里
 * （`entity.record` 快照）。`stripWorkspaceOnly` / `stripMetadata` 直接写 storageDomain
 * 的 `workspaces` 表 / `workspace` global，内存快照不变 —— `registry.list()` 的
 * `sessionIds` / `getSessionHeaders()` 仍含已删会话，侧栏出现幽灵行；下一次宿主
 * mutation 还会把直接写覆盖回去。
 *
 * 本文件用「内存快照 + 持久表分离」的忠实 fake registry：直接写表只改持久表，
 * 只有 `entity.detachSession` / `attachSession` 与 registry 的 archive/unarchive/pin/
 * unpin 会同步快照（与 0.3 / 0.4 源码一致）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { encodeSessionFile } = await import('../src/session-file.js')
const { purgeSessionDirect, deleteSessionToTrash, restoreTrash, trashRoot } = await import('../src/session-trash.js')

const SID = 'session-11111111-2222-4333-8444-555555555555'
const OTHER = 'session-99999999-8888-4777-8666-555555555555'
const BASE = 1798000000000
const TITLE = '会话标题'

function seedSession(home, id = SID, title = TITLE) {
  const dir = path.join(home, 'sessions', 'proj', id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    { type: 'system/message', seq: 2, time: BASE + 2, data: { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 's' }] } }, surfaceOp: 'append' },
    { type: 'user/message', seq: 3, time: BASE + 3, data: { turn: 1, step: 1, message: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] } }, surfaceOp: 'append' },
    { type: 'step/end', seq: 4, time: BASE + 4, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 6, time: BASE + 6, data: { title, messageSeqs: [], source: { kind: 'user' } } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/project', isSeeded: false, delegationDepth: 0 }, events),
  )
  return dir
}

/**
 * 忠实 fake 宿主：workspaceRegistry 实体持有内存快照，storageDomain 的
 * workspaces 表是持久层。直接写表不会更新实体快照。
 */
function makeHost(t, { sessionIds = [SID, OTHER], archived = [], pinned = [], withArchive = true, staleGlobal = null, seed = [SID] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-compatfix-meta-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  for (const id of seed) seedSession(home, id)

  const WS = 'ws-1'
  // 持久层
  const durableWorkspaces = new Map([[WS, { path: '/tmp/project', title: 'proj', sessionIds: [...sessionIds], createdAt: 'c', updatedAt: 'u' }]])
  // 内存快照（实体只由 mutate/detach/attach 更新）
  const snapshots = new Map([[WS, { sessionIds: [...sessionIds] }]])
  const registryState = { archived: [...archived], pinned: [...pinned] }
  const domainGlobal = {
    archivedSessionIds: [...(staleGlobal ? staleGlobal.archived : archived)],
    pinnedSessionIds: [...(staleGlobal ? staleGlobal.pinned : pinned)],
  }
  const headers = new Map([[SID, { id: SID, cwd: '/tmp/project' }], [OTHER, { id: OTHER, cwd: '/tmp/project' }]])
  const calls = {
    detach: [], attach: [], archive: [], unarchive: [], pin: [], unpin: [],
    directTablePuts: 0, directGlobalSets: 0, setState: 0,
  }

  const entity = {
    id: WS,
    get sessionIds() {
      return [...snapshots.get(WS).sessionIds]
    },
    accounts(sessionId) {
      return snapshots.get(WS).sessionIds.includes(sessionId)
    },
    getSessionHeaders() {
      return snapshots.get(WS).sessionIds.map(id => headers.get(id)).filter(Boolean)
    },
    async detachSession(sessionId) {
      calls.detach.push(sessionId)
      const snap = snapshots.get(WS)
      if (!snap.sessionIds.includes(sessionId)) return
      snap.sessionIds = snap.sessionIds.filter(x => x !== sessionId)
      const rec = durableWorkspaces.get(WS)
      durableWorkspaces.set(WS, { ...rec, sessionIds: rec.sessionIds.filter(x => x !== sessionId) })
    },
    async attachSession(sessionId) {
      calls.attach.push(sessionId)
      const snap = snapshots.get(WS)
      if (snap.sessionIds.includes(sessionId)) return
      snap.sessionIds = [sessionId, ...snap.sessionIds]
      const rec = durableWorkspaces.get(WS)
      durableWorkspaces.set(WS, { ...rec, sessionIds: [sessionId, ...rec.sessionIds] })
    },
  }

  const syncGlobal = () => {
    domainGlobal.archivedSessionIds = [...registryState.archived]
    domainGlobal.pinnedSessionIds = [...registryState.pinned]
  }

  const registry = {
    get(id) {
      return id === WS ? entity : undefined
    },
    list() {
      return [entity]
    },
    resolveBySession(sessionId) {
      return entity.accounts(sessionId) ? entity : undefined
    },
    get archivedSessionIds() {
      return [...registryState.archived]
    },
    get pinnedSessionIds() {
      return [...registryState.pinned]
    },
    requireState() {
      return {
        initialized: true,
        workspaceIds: [WS],
        archivedSessionIds: [...registryState.archived],
        pinnedSessionIds: [...registryState.pinned],
      }
    },
    async setState(next) {
      calls.setState += 1
      registryState.archived = [...(next.archivedSessionIds || [])]
      registryState.pinned = [...(next.pinnedSessionIds || [])]
      syncGlobal()
    },
    async unarchiveSession(sessionId) {
      calls.unarchive.push(sessionId)
      registryState.archived = registryState.archived.filter(x => x !== sessionId)
      syncGlobal()
    },
    async unpinSession(sessionId) {
      calls.unpin.push(sessionId)
      registryState.pinned = registryState.pinned.filter(x => x !== sessionId)
      syncGlobal()
    },
    async pinSession(sessionId) {
      calls.pin.push(sessionId)
      if (registryState.archived.includes(sessionId)) throw new Error('cannot pin an archived session')
      if (!registryState.pinned.includes(sessionId)) registryState.pinned.unshift(sessionId)
      syncGlobal()
    },
  }
  if (withArchive) {
    registry.archiveSession = async sessionId => {
      calls.archive.push(sessionId)
      if (!registryState.archived.includes(sessionId)) registryState.archived.push(sessionId)
      registryState.pinned = registryState.pinned.filter(x => x !== sessionId)
      syncGlobal()
    }
  }

  const projections = new Map([[SID, { sessionId: SID }], [OTHER, { sessionId: OTHER }]])
  const projectionTable = {
    get: key => projections.get(key),
    delete: async key => { projections.delete(key) },
    put: async (key, value) => { projections.set(key, value) },
    entries: () => projections.entries(),
  }
  const workspacesTable = {
    entries: () => [...durableWorkspaces.entries()][Symbol.iterator](),
    get: wid => durableWorkspaces.get(wid),
    put: async (wid, rec) => {
      calls.directTablePuts += 1
      durableWorkspaces.set(wid, rec)
    },
  }
  const storageDomain = {
    get(name) {
      if (name === 'session_projcache') return { table: () => projectionTable }
      if (name === 'workspace') {
        return {
          table: () => workspacesTable,
          global: {
            get: () => domainGlobal,
            set: async value => {
              calls.directGlobalSets += 1
              domainGlobal.archivedSessionIds = [...(value.archivedSessionIds || [])]
              domainGlobal.pinnedSessionIds = [...(value.pinnedSessionIds || [])]
            },
          },
        }
      }
      return undefined
    },
  }
  const services = {
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    storageDomain,
    workspaceRegistry: registry,
  }
  const ctx = {
    workspaceRegistry: registry,
    get(name) {
      return services[name]
    },
    inject: (_d, f) => f({}),
    effect: f => (typeof f === 'function' ? f() : f),
    on: () => () => {},
  }
  return {
    home,
    ctx,
    registry,
    entity,
    calls,
    registryState,
    domainGlobal,
    durableWorkspaces,
    projections,
    manifest(extra = {}) {
      return {
        version: 1,
        trashId: `${Date.now()}-abcdef12`,
        sessionId: SID,
        title: TITLE,
        state: 'trashed',
        deletedAt: Date.now(),
        expiresAt: Date.now() + 86400000,
        dirs: [{ rel: path.join('proj', SID), originalSlug: 'proj', originalName: SID }],
        projRows: [{ key: SID, row: { sessionId: SID } }],
        workspaceIds: [WS],
        archived: false,
        pinned: false,
        ...extra,
      }
    },
  }
}

test('purge：走 workspace.detachSession 与官方 archive/pin 原语，registry.list()/getSessionHeaders() 不留幽灵', async (t) => {
  const host = makeHost(t, { archived: [SID], pinned: [OTHER] })
  const out = await purgeSessionDirect(host.ctx, SID, TITLE)
  assert.equal(out.ok, true)
  assert.deepEqual(host.entity.sessionIds, [OTHER], '内存实体快照必须摘掉已删会话')
  assert.deepEqual(host.registry.list().flatMap(ws => ws.sessionIds), [OTHER], 'registry.list() 不得含已删 id')
  assert.deepEqual(host.registry.list().flatMap(ws => ws.getSessionHeaders().map(h => h.id)), [OTHER], 'getSessionHeaders() 不得含已删 id')
  assert.ok(host.calls.detach.includes(SID), '必须调用官方 workspace.detachSession')
  assert.equal(host.calls.directTablePuts, 0, '不得绕过 registry 直接写 workspaces 表')
  assert.deepEqual(host.registryState.archived, [], 'archive 集合清掉已删会话')
  assert.deepEqual(host.registryState.pinned, [OTHER], 'pin 集合保留其它会话')
  assert.equal(host.calls.directGlobalSets, 0, '不得直接写 workspace global')
  assert.equal(out.warnings, undefined, '官方 API 干净路径不应回报告警: ' + JSON.stringify(out.warnings))
})

test('legacy 回收站删除（registry 无 archiveSession）：stripMetadata 仍优先走官方 detach/unarchive/unpin', async (t) => {
  const host = makeHost(t, { withArchive: false, archived: [SID], pinned: [OTHER] })
  const out = await deleteSessionToTrash(host.ctx, SID, TITLE)
  assert.equal(out.ok, true)
  assert.equal(host.calls.archive.length, 0, '没有 archiveSession 时走 legacy 模式')
  assert.ok(host.calls.detach.includes(SID), '成员移除必须走 entity.detachSession')
  assert.deepEqual(host.entity.sessionIds, [OTHER], '内存快照必须同步')
  assert.equal(host.calls.directTablePuts, 0, '不得直接写 workspaces 表')
  assert.ok(host.calls.unarchive.includes(SID) || host.calls.setState > 0, 'archive 集合走官方原语')
  assert.deepEqual(host.registryState.archived, [])
  assert.equal(host.calls.directGlobalSets, 0, '不得直接写 workspace global')
})

test('legacy 恢复（registry 可用）：attachSession + 官方 archive/pin，直接写表会破坏内存快照', async (t) => {
  const host = makeHost(t, { sessionIds: [OTHER] })
  const sidDir = path.join(host.home, 'sessions', 'proj', SID)
  fs.rmSync(sidDir, { recursive: true, force: true })
  const trashId = `${Date.now()}-abcdef12`
  const entryRoot = path.join(trashRoot(), trashId)
  const payload = path.join(entryRoot, 'data', 'proj', SID)
  fs.mkdirSync(payload, { recursive: true })
  seedSessionAt(payload, SID)
  fs.writeFileSync(
    path.join(entryRoot, 'manifest.json'),
    JSON.stringify(host.manifest({ trashId, mode: 'legacy', archived: true, pinned: false, state: 'trashed' })),
  )
  const out = await restoreTrash(host.ctx, trashId)
  assert.equal(out.ok, true)
  assert.ok(host.calls.attach.includes(SID), '成员恢复必须走 entity.attachSession')
  assert.ok(host.entity.sessionIds.includes(SID), 'registry 内存快照必须包含恢复的会话')
  assert.ok(host.calls.archive.includes(SID), '原归档状态必须通过官方 archiveSession 恢复')
  assert.ok(host.registryState.archived.includes(SID), '原归档状态通过 archiveSession 恢复')
  assert.equal(host.calls.directTablePuts, 0, '不得直接写 workspaces 表')
  assert.equal(host.calls.directGlobalSets, 0, '不得直接写 workspace global')
  assert.equal(out.warnings, undefined, JSON.stringify(out.warnings))
})

test('restoreMetadata 不覆盖 registry 的归档/pin 状态：manifest 未归档也不清掉当前归档', async (t) => {
  const host = makeHost(t, { withArchive: false, sessionIds: [OTHER], archived: [SID], staleGlobal: { archived: [], pinned: [] } })
  const sidDir = path.join(host.home, 'sessions', 'proj', SID)
  fs.rmSync(sidDir, { recursive: true, force: true })
  const trashId = `${Date.now()}-abcdef13`
  const entryRoot = path.join(trashRoot(), trashId)
  const payload = path.join(entryRoot, 'data', 'proj', SID)
  fs.mkdirSync(payload, { recursive: true })
  seedSessionAt(payload, SID)
  fs.writeFileSync(
    path.join(entryRoot, 'manifest.json'),
    JSON.stringify(host.manifest({ trashId, mode: 'legacy', archived: false, pinned: false, state: 'trashed' })),
  )
  const out = await restoreTrash(host.ctx, trashId)
  assert.equal(out.ok, true)
  assert.deepEqual(host.registryState.archived, [SID], 'registry 当前归档状态不得被覆盖/清掉')
  assert.equal(host.calls.directGlobalSets, 0, '不得用 domain global 直接覆盖 registry 状态')
  assert.equal(host.calls.unarchive.length, 0, 'manifest 未归档时不得 unarchive')
})

test('无 registry 降级路径仍工作，并显式回报 degraded warning', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-compatfix-meta-noreg-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  seedSession(home, SID)
  const workspaces = new Map([['ws-1', { path: '/tmp/project', sessionIds: [SID, OTHER] }]])
  const global = { archivedSessionIds: [SID], pinnedSessionIds: [] }
  const storageDomain = {
    get(name) {
      if (name === 'workspace') {
        return {
          table: () => ({
            entries: () => workspaces.entries(),
            get: id => workspaces.get(id),
            put: async (id, rec) => { workspaces.set(id, rec) },
          }),
          global: { get: () => global, set: async v => Object.assign(global, v) },
        }
      }
      return undefined
    },
  }
  const ctx = { get: name => (name === 'storageDomain' ? storageDomain : name === 'agents' ? { get: () => undefined } : name === 'sessions' ? { get: () => undefined } : undefined) }
  const out = await purgeSessionDirect(ctx, SID, TITLE)
  assert.equal(out.ok, true)
  assert.deepEqual(workspaces.get('ws-1').sessionIds, [OTHER], '无 registry 时降级直写仍要摘掉成员')
  assert.deepEqual(global.archivedSessionIds, [], '无 registry 时降级直写仍要清归档集合')
  assert.ok(Array.isArray(out.warnings) && out.warnings.some(w => /workspaceRegistry|degraded/i.test(w)), '必须显式说明走了降级直写: ' + JSON.stringify(out.warnings))
})

function seedSessionAt(dir, id) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/project', delegationDepth: 0 }, []),
  )
}
