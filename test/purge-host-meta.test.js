/**
 * purge 的宿主元数据清理（0.55.0）。
 *
 * 真机回归发现：`POST /session/purge` 删掉会话目录与回收站条目后，宿主自有元数据
 * 仍残留 —— `storages/session_projcache/sessions/<sid>.json`、`workspace.json` 的
 * `sessionIds` 与 `archivedSessionIds`。UI 不可见（日志已删 + archived 隐藏），但
 * 会永久积累。
 *
 * 这些记录不能直接改文件：`workspace` 域被 WorkspaceRegistry 缓存（global 由
 * `setState` 整份写回、workspace 记录由 entity 快照驱动），直接改会在宿主下次
 * mutation 时被覆盖。官方 seam 是 `workspaceRegistry.get(wid).detachSession(sid)` /
 * `unarchiveSession` / `unpinSession`；`session_projcache` 没有删除方法，域数据表单
 * （storageDomain）就是权威。
 *
 * 本文件用**真文件系统 + 真 JSON 落盘**的假宿主复刻这三份记录（workspace.json 与
 * 每会话 projcache 文档按宿主格式写盘），锁住「purge 后三份记录都不再含该 sid、
 * 其它会话逐字段零改动」。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { OpsError, sessionsRoot } = await import('../src/session-file.js')
const { deleteSessionToTrash, listTrash, purgeTrash, restoreTrash, trashRoot } = await import('../src/session-trash.js')

const SID = 'session-11111111-2222-4333-8444-555555555555'
const OTHER = 'session-99999999-8888-4777-8666-555555555555'
const WORKSPACE_ID = 'ws-1'
const PROJECT_DIR = '/tmp/mops-purge-meta-project'
const TITLE = '会话标题'
const OTHER_TITLE = '另一条会话'

function dshHome() {
  return process.env.DSH_HOME
}

function projcacheFile(sessionId) {
  return path.join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
}

function workspaceFile() {
  return path.join(dshHome(), 'storages', 'workspace.json')
}

function sessionDir(sessionId) {
  return path.join(sessionsRoot(), '--tmp-project--', sessionId)
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** 宿主格式的 projcache 文档（unit 版本 + record.rows）。 */
function projRecord(title) {
  return {
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: 1796000000000, cwd: PROJECT_DIR, isSeeded: false, inheritedEventCount: 0 },
      rows: { title: { ver: 1, seq: 2, val: title } },
    },
  }
}

/** 宿主格式的 workspace 域（unit workspace/v2 + global + workspaces 表）。 */
function workspaceUnit({ sessionIds, archivedSessionIds = [], pinnedSessionIds = [] }) {
  return {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      workspaceIds: [WORKSPACE_ID],
      archivedSessionIds: [...archivedSessionIds],
      pinnedSessionIds: [...pinnedSessionIds],
    },
    tables: {
      workspaces: {
        [WORKSPACE_ID]: {
          path: PROJECT_DIR,
          title: 'mops-purge-meta',
          sessionIds: [...sessionIds],
          createdAt: '2026-11-30T09:41:47.198Z',
          updatedAt: '2026-11-30T11:10:37.554Z',
        },
      },
    },
  }
}

/**
 * 假宿主：三份记录都落在真文件上，registry 的行为与宿主一致
 * （archive 把 id 加进 archived 集合并清 pin；unarchive/unpin 只从集合移除、
 * 不做会话存在性校验；detachSession 走「domain 写链」= 先落盘再改内存快照）。
 */
function makeHost(t, { sessionIds = [SID, OTHER], archived = [], pinned = [], live = false } = {}) {
  const home = makeTempDir('mops-purge-meta-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  for (const sid of new Set([SID, OTHER])) {
    fs.mkdirSync(sessionDir(sid), { recursive: true })
    fs.writeFileSync(path.join(sessionDir(sid), 'session.v4.jsonl.zstd'), `log-${sid}`)
  }
  writeJson(projcacheFile(SID), projRecord(TITLE))
  writeJson(projcacheFile(OTHER), projRecord(OTHER_TITLE))
  writeJson(workspaceFile(), workspaceUnit({ sessionIds, archivedSessionIds: archived, pinnedSessionIds: pinned }))

  const unit = readJson(workspaceFile())
  const host = {
    unit,
    live: new Set(live ? [SID] : []),
    fail: { unarchive: false, unpin: false, detach: false, projectionDelete: false },
    calls: { detach: [], unarchive: [], unpin: [] },
  }
  const persist = () => writeJson(workspaceFile(), host.unit)
  const globalState = () => host.unit.global

  host.registry = {
    async archiveSession(id) {
      if (!globalState().archivedSessionIds.includes(id)) globalState().archivedSessionIds.push(id)
      globalState().pinnedSessionIds = globalState().pinnedSessionIds.filter(x => x !== id)
      persist()
    },
    async unarchiveSession(id) {
      host.calls.unarchive.push(id)
      if (host.fail.unarchive) throw new Error('injected unarchive failure')
      if (!globalState().archivedSessionIds.includes(id)) return // 宿主语义：静默 no-op
      globalState().archivedSessionIds = globalState().archivedSessionIds.filter(x => x !== id)
      persist()
    },
    async unpinSession(id) {
      host.calls.unpin.push(id)
      if (host.fail.unpin) throw new Error('injected unpin failure')
      if (!globalState().pinnedSessionIds.includes(id)) return
      globalState().pinnedSessionIds = globalState().pinnedSessionIds.filter(x => x !== id)
      persist()
    },
    get archivedSessionIds() {
      return [...globalState().archivedSessionIds]
    },
    get(id) {
      const record = host.unit.tables.workspaces[id]
      if (!record) return undefined
      return {
        id,
        async detachSession(sessionId) {
          host.calls.detach.push(sessionId)
          if (host.fail.detach) throw new Error('injected detach failure')
          if (!record.sessionIds.includes(sessionId)) return
          record.sessionIds = record.sessionIds.filter(x => x !== sessionId)
          record.updatedAt = new Date().toISOString()
          persist()
        },
      }
    },
  }

  const projectionTable = {
    // 域表里存的是 record 本身；文件是 `{version, record}` 的 per-record 文档。
    get: key => (fs.existsSync(projcacheFile(key)) ? readJson(projcacheFile(key)).record : undefined),
    delete: async key => {
      if (host.fail.projectionDelete) throw new Error('injected projection delete failure')
      if (!fs.existsSync(projcacheFile(key))) return false
      fs.rmSync(projcacheFile(key))
      return true
    },
    // 恢复路径需要 write：宿主域表是 put(key, record)，文件是 `{version, record}`。
    put: async (key, row) => {
      writeJson(projcacheFile(key), { version: 7, record: row })
    },
    entries: () => {
      const dir = path.join(home, 'storages', 'session_projcache', 'sessions')
      const names = fs.existsSync(dir) ? fs.readdirSync(dir) : []
      return names
        .filter(name => name.endsWith('.json'))
        .map(name => [name.slice(0, -'.json'.length), readJson(path.join(dir, name)).record])[Symbol.iterator]()
    },
  }
  const workspacesTable = {
    entries: () => Object.entries(host.unit.tables.workspaces)[Symbol.iterator](),
    get: id => host.unit.tables.workspaces[id],
  }
  const storageDomain = {
    get(name) {
      if (name === 'session_projcache') return { table: () => projectionTable }
      if (name === 'workspace') return { table: () => workspacesTable, global: { get: () => globalState(), set: async value => { Object.assign(globalState(), value); persist() } } }
      return undefined
    },
  }
  const ctx = {
    workspaceRegistry: host.registry,
    get(name) {
      if (name === 'storageDomain') return storageDomain
      if (name === 'workspaceRegistry') return host.registry
      if (name === 'agents') return { get: () => undefined }
      if (name === 'sessions') return { get: id => (host.live.has(id) ? { id } : undefined) }
      return undefined
    },
  }
  return { home, host, ctx }
}

/** 快照：对照会话与工作区里**不属于被清会话**的字段，用于逐字段比对。 */
function snapshotOther(host) {
  const record = host.unit.tables.workspaces[WORKSPACE_ID]
  return {
    projcacheBytes: fs.readFileSync(projcacheFile(OTHER), 'utf8'),
    logBytes: fs.readFileSync(path.join(sessionDir(OTHER), 'session.v4.jsonl.zstd'), 'utf8'),
    sessionIds: record.sessionIds.filter(id => id !== SID),
    path: record.path,
    title: record.title,
    createdAt: record.createdAt,
    globalKeys: Object.keys(host.unit.global).sort(),
    pinnedSessionIds: [...host.unit.global.pinnedSessionIds],
  }
}

test('delete→archive→purge：projcache 文件消失，workspace 的 sessionIds/archivedSessionIds 不再含该 sid', async (t) => {
  const { host, ctx } = makeHost(t, { pinned: [OTHER] })
  const before = snapshotOther(host)

  const del = await deleteSessionToTrash(ctx, SID, TITLE)
  assert.equal(del.ok, true)
  assert.equal(fs.existsSync(projcacheFile(SID)), false, 'archive 模式删除时投影行已被 stripProjection 清掉')
  assert.deepEqual(host.unit.global.archivedSessionIds, [SID], '删除 = 宿主 archive')
  assert.ok(host.unit.tables.workspaces[WORKSPACE_ID].sessionIds.includes(SID), 'archive 模式保留 membership（restore 依赖）')

  const purged = await purgeTrash(ctx, del.trashId)
  assert.equal(purged.ok, true)
  assert.equal(purged.warnings, undefined, '干净路径不应回报告警')

  assert.equal(fs.existsSync(projcacheFile(SID)), false, 'purge 后投影缓存文档不得残留')
  assert.deepEqual(host.unit.tables.workspaces[WORKSPACE_ID].sessionIds, [OTHER], 'membership 必须摘掉该 sid，且保留其它会话')
  assert.deepEqual(host.unit.global.archivedSessionIds, [], 'archive 集合必须摘掉该 sid')
  assert.deepEqual(host.unit.global.pinnedSessionIds, [OTHER], 'pin 集合（其它会话）零改动')
  assert.equal(fs.existsSync(sessionDir(SID)), false, '会话日志目录已永久删除')
  assert.deepEqual(await listTrash(ctx), [], '回收站条目已清空')

  const after = snapshotOther(host)
  assert.equal(after.projcacheBytes, before.projcacheBytes, '其它会话的 projcache 文档必须逐字节不变')
  assert.equal(after.logBytes, before.logBytes, '其它会话的日志必须逐字节不变')
  assert.deepEqual(after.sessionIds, before.sessionIds, '其它会话的 membership 顺序不变')
  assert.equal(after.path, before.path, 'workspace 路径不变')
  assert.equal(after.title, before.title, 'workspace 标题不变')
  assert.equal(after.createdAt, before.createdAt, 'workspace createdAt 不变')
  assert.deepEqual(after.globalKeys, before.globalKeys, 'global 字段集不变')
  assert.deepEqual(after.pinnedSessionIds, before.pinnedSessionIds, 'global pin 集合不变')
})

test('live 删除（pending-move）→ 重启后 purge：投影行/成员/archive 三份记录都清掉', async (t) => {
  const { host, ctx } = makeHost(t, { live: true })
  const del = await deleteSessionToTrash(ctx, SID, TITLE)
  assert.equal(del.deferred, true, 'live 会话只能延迟搬移')
  assert.equal(fs.existsSync(projcacheFile(SID)), true, 'pending-move 不动投影行')
  assert.deepEqual(host.unit.global.archivedSessionIds, [SID])
  assert.ok(host.unit.tables.workspaces[WORKSPACE_ID].sessionIds.includes(SID))

  // 重启宿主：会话不再 live，文件仍在 sessions/（pending-move 从未搬走）。
  host.live.clear()
  const purged = await purgeTrash(ctx, del.trashId)
  assert.equal(purged.ok, true)
  assert.equal(purged.warnings, undefined, '干净路径不应回报告警: ' + JSON.stringify(purged.warnings))
  assert.equal(fs.existsSync(sessionDir(SID)), false, 'pending-move 的日志目录必须删除')
  assert.equal(fs.existsSync(projcacheFile(SID)), false, 'pending-move 残留的投影文档必须清掉')
  assert.deepEqual(host.unit.tables.workspaces[WORKSPACE_ID].sessionIds, [OTHER])
  assert.deepEqual(host.unit.global.archivedSessionIds, [])
})

test('两种 id 拼写：清单是裸 uuid、workspace 记录是 session- 前缀时也能摘掉', async (t) => {
  const bare = SID.replace(/^session-/, '')
  const { host, ctx } = makeHost(t, { sessionIds: [OTHER, SID] })
  const del = await deleteSessionToTrash(ctx, bare, TITLE)
  assert.equal(del.ok, true)
  const purged = await purgeTrash(ctx, del.trashId)
  assert.equal(purged.ok, true)
  assert.deepEqual(host.unit.tables.workspaces[WORKSPACE_ID].sessionIds, [OTHER], '两种拼写都必须尝试')
  assert.ok(host.calls.detach.includes(SID), '应尝试宿主记录里的拼写: ' + JSON.stringify(host.calls.detach))
})

test('pending-move 仍 live 时 purge 改为延后：零删除，清单记下 purgePending（0.63.0）', async (t) => {
  const { host, ctx } = makeHost(t, { live: true })
  const del = await deleteSessionToTrash(ctx, SID, TITLE)
  const result = await purgeTrash(ctx, del.trashId)
  assert.equal(result.ok, true)
  assert.equal(result.deferred, true)
  const manifest = JSON.parse(fs.readFileSync(path.join(trashRoot(), del.trashId, 'manifest.json'), 'utf8'))
  assert.equal(manifest.purgePending, true, '必须在清单里记下「重启后删除」的意图')
  assert.equal(manifest.state, 'pending-move')
  assert.equal(fs.existsSync(sessionDir(SID)), true, '409 时日志目录不得被删')
  assert.equal(fs.existsSync(projcacheFile(SID)), true, '409 时投影行不得被清')
  assert.deepEqual(host.unit.global.archivedSessionIds, [SID], '409 时 archive 集合不得被清')
  assert.ok(host.unit.tables.workspaces[WORKSPACE_ID].sessionIds.includes(SID))
})

test('幂等：同一 trashId 第二次 purge 404，且不改动其它会话', async (t) => {
  const { host, ctx } = makeHost(t)
  const before = snapshotOther(host)
  const del = await deleteSessionToTrash(ctx, SID, TITLE)
  await purgeTrash(ctx, del.trashId)
  await assert.rejects(
    () => purgeTrash(ctx, del.trashId),
    error => error instanceof OpsError && error.status === 404,
  )
  const after = snapshotOther(host)
  assert.equal(after.projcacheBytes, before.projcacheBytes)
  assert.deepEqual(after.sessionIds, before.sessionIds)
})

test('元数据清理失败不阻断 purge：ok:true + warnings，其它会话零改动', async (t) => {
  const { host, ctx } = makeHost(t)
  host.fail.unarchive = true
  host.fail.detach = true
  const before = snapshotOther(host)
  const del = await deleteSessionToTrash(ctx, SID, TITLE)
  const purged = await purgeTrash(ctx, del.trashId)
  assert.equal(purged.ok, true, '文件已删 → purge 仍算成功')
  assert.ok(Array.isArray(purged.warnings) && purged.warnings.length >= 2, '必须回报失败项: ' + JSON.stringify(purged.warnings))
  assert.match(purged.warnings.join('\n'), /workspace .* membership/)
  assert.match(purged.warnings.join('\n'), /workspace archive set/)
  assert.equal(fs.existsSync(sessionDir(SID)), false, '文件删除不受元数据失败影响')
  const after = snapshotOther(host)
  assert.equal(after.projcacheBytes, before.projcacheBytes)
  assert.deepEqual(after.sessionIds, before.sessionIds)
})

test('投影行删除失败：同样只回报 warning，不阻断 purge', async (t) => {
  const { ctx } = makeHost(t)
  const del = await deleteSessionToTrash(ctx, SID, TITLE)
  const brokenProjection = {
    ...ctx,
    get(name) {
      if (name === 'storageDomain') {
        const sd = ctx.get('storageDomain')
        return {
          get(domainName) {
            if (domainName !== 'session_projcache') return sd.get(domainName)
            return { table: () => ({ get: () => ({ rows: {} }), delete: async () => { throw new Error('domain closed') } }) }
          },
        }
      }
      return ctx.get(name)
    },
  }
  const purged = await purgeTrash(brokenProjection, del.trashId)
  assert.equal(purged.ok, true)
  assert.ok(Array.isArray(purged.warnings) && purged.warnings.some(w => /projection row/.test(w)), JSON.stringify(purged.warnings))
})

test('降级：宿主服务不可见时 purge 仍成功，并把残留写进 warnings（不直接改文件）', async (t) => {
  const { host } = makeHost(t, { archived: [SID] })
  // 手写一个 archive 模式条目（真目录 + 真 payload + 真 manifest），模拟宿主服务在
  // purge 上下文不可见（隔离 fiber）的形态。
  const trashId = `${Date.now()}-deadbeef`
  const root = path.join(trashRoot(), trashId)
  const rel = path.join('--tmp-project--', SID)
  const payload = path.join(root, 'data', rel)
  fs.mkdirSync(payload, { recursive: true })
  fs.writeFileSync(path.join(payload, 'session.v4.jsonl.zstd'), 'only-copy')
  writeJson(path.join(root, 'manifest.json'), {
    version: 1,
    trashId,
    sessionId: SID,
    title: TITLE,
    state: 'trashed',
    deletedAt: Date.now(),
    expiresAt: Date.now() + 1000,
    dirs: [{ rel, originalSlug: '--tmp-project--', originalName: SID }],
    mode: 'archive',
    workspaceIds: [WORKSPACE_ID],
    archived: true,
    projRows: [{ key: SID, row: projRecord(TITLE) }],
  })

  const purged = await purgeTrash({ get: () => undefined }, trashId)
  assert.equal(purged.ok, true)
  assert.equal(fs.existsSync(root), false, '条目文件已删除')
  // 没有 registry 服务：不能直接改文件（宿主可能有不可见的内存副本），只回报残留。
  assert.ok(Array.isArray(purged.warnings) && purged.warnings.some(w => /workspaceRegistry service is unavailable/.test(w)), JSON.stringify(purged.warnings))
  assert.deepEqual(host.unit.global.archivedSessionIds, [SID], '降级路径不得直接改宿主文件')
  assert.deepEqual(host.unit.tables.workspaces[WORKSPACE_ID].sessionIds, [SID, OTHER], '降级路径不得直接改宿主文件')
})

test('过期自动清理（purgeExpired）同样清宿主元数据', async (t) => {
  const { host, ctx } = makeHost(t)
  const del = await deleteSessionToTrash(ctx, SID, TITLE)
  const manifestPath = path.join(trashRoot(), del.trashId, 'manifest.json')
  const manifest = readJson(manifestPath)
  manifest.expiresAt = Date.now() - 1000
  writeJson(manifestPath, manifest)

  const entries = await listTrash(ctx, { purgeExpired: true })
  assert.deepEqual(entries, [], '过期条目已自动清理')
  assert.equal(fs.existsSync(projcacheFile(SID)), false)
  assert.deepEqual(host.unit.tables.workspaces[WORKSPACE_ID].sessionIds, [OTHER], '自动清理也要摘 membership')
  assert.deepEqual(host.unit.global.archivedSessionIds, [], '自动清理也要摘 archive 集合')
})

test('清单不可信：projRows 里塞别的会话 key 不得被清掉（sec L5 同口径）', async (t) => {
  const { ctx } = makeHost(t)
  const del = await deleteSessionToTrash(ctx, SID, TITLE)
  const manifestPath = path.join(trashRoot(), del.trashId, 'manifest.json')
  const manifest = readJson(manifestPath)
  // 篡改清单：把对照会话的投影键塞进 projRows。
  manifest.projRows = [{ key: OTHER, row: projRecord(OTHER_TITLE) }]
  writeJson(manifestPath, manifest)

  const purged = await purgeTrash(ctx, del.trashId)
  assert.equal(purged.ok, true)
  assert.equal(fs.existsSync(projcacheFile(OTHER)), true, '别的会话的投影行不得被清单清掉')
  assert.deepEqual(readJson(workspaceFile()).tables.workspaces[WORKSPACE_ID].sessionIds, [OTHER], 'membership 仍只摘本会话')
})

// ---------------------------------------------------------------------------
// 0.56.0（0.2.3 真机回归）：pending-move 恢复要把投影行放回来
// ---------------------------------------------------------------------------
// 现场：宿主里正打开的会话删除 = 只 archive（文件没搬，清单 state=pending-move）。
// 宿主在 archive 时清掉了该会话的投影缓存行（侧栏标题就在那一行），恢复后侧栏一度
// 显示「未命名」—— 旧实现 pending-move 分支只 unarchive，没把行放回来。
test('pending-move 恢复：投影行（标题）必须恢复，且只写本会话自己的键', async t => {
  const { home, host, ctx } = makeHost(t, { sessionIds: [SID, OTHER], archived: [SID], live: true })
  // 模拟宿主的 archive 行为：投影行被清掉
  fs.rmSync(projcacheFile(SID))
  const trashId = '1796047000001' + '-abcdef01'
  const entryRoot = path.join(home, 'trash', 'session-ops', trashId)
  fs.mkdirSync(entryRoot, { recursive: true })
  fs.writeFileSync(
    path.join(entryRoot, 'manifest.json'),
    JSON.stringify({
      version: 1,
      trashId,
      sessionId: SID,
      title: TITLE,
      createdAt: Date.now(),
      expiresAt: Date.now() + 86400000,
      state: 'pending-move',
      mode: 'archive',
      rel: path.join('sessions', 'p', SID),
      // projRows 存的是**域表记录**（projRecord() 的外壳是磁盘文档，这里取内层）
      projRows: [{ key: SID, row: projRecord(TITLE).record }],
      workspaceIds: [WORKSPACE_ID],
    }),
  )
  const res = await restoreTrash(ctx, trashId)
  assert.equal(res.ok, true)
  const row = readJson(projcacheFile(SID))
  assert.equal(row.record.rows.title.val, TITLE, '恢复后投影行（标题）必须回来，否则侧栏显示「未命名」')
  assert.deepEqual(host.calls.unarchive, [SID], '仍然要取消归档')
})


test('0.56.0：投影行恢复失败只记 warning（旧实现会 ReferenceError → 500）', async (t) => {
  const { home, ctx } = makeHost(t, { sessionIds: [SID, OTHER], archived: [SID], live: true })
  fs.rmSync(projcacheFile(SID))
  const trashId = '1796047000002' + '-abcdef02'
  const entryRoot = path.join(home, 'trash', 'session-ops', trashId)
  fs.mkdirSync(entryRoot, { recursive: true })
  fs.writeFileSync(
    path.join(entryRoot, 'manifest.json'),
    JSON.stringify({
      version: 1,
      trashId,
      sessionId: SID,
      title: TITLE,
      createdAt: Date.now(),
      expiresAt: Date.now() + 86400000,
      state: 'pending-move',
      mode: 'archive',
      projRows: [{ key: SID, row: projRecord(TITLE).record }],
      workspaceIds: [WORKSPACE_ID],
    }),
  )
  const broken = {
    ...ctx,
    get(name) {
      if (name !== 'storageDomain') return ctx.get(name)
      const sd = ctx.get('storageDomain')
      return {
        get(domainName) {
          if (domainName !== 'session_projcache') return sd.get(domainName)
          return { table: () => ({ put: async () => { throw new Error('domain closed') }, get: () => undefined, delete: async () => false }) }
        },
      }
    },
  }
  const res = await restoreTrash(broken, trashId)
  assert.equal(res.ok, true, '投影行恢复失败不得让整个恢复失败')
  assert.ok(Array.isArray(res.warnings) && res.warnings.some(w => /projection row/.test(w)), JSON.stringify(res.warnings))
})
