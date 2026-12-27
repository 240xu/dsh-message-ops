/**
 * 0.80.3 · 存储 / 回收站 / 批量删除剩余 P2 回归测试（storage-hunter 报告）。
 *
 * 覆盖：
 *   P2-1 live 无磁盘目录会话的 permanent purge（标题回退 + 级联预检）
 *   P2-4 删除产出文件：symlink 目标风险与空目录剪枝范围
 *   P2-5 损坏/畸形回收站条目的形状校验、sessionId 恢复与宿主元数据清理
 *   P2-6 批量删除汇总计数口径（请求根 / 级联后代 / 失败 / 跳过）
 *   P2-7 0.4 origin 'rewind' / 'side' 的分类命名
 *   7a   sweepDeferredPurges 对畸形 metaAttempts 的重试计数
 *   7b   findAllSessionDirs 对 symlink 目录的 lstat 口径（与 findSessionDirs 一致）
 *
 * 隔离目录前缀固定 `iso-stp2-*`；不触碰真实 host / profile / 会话。
 */
import test, { beforeEach } from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { encodeSessionFile } = await import('../src/session-file.js')
const {
  purgeSessionDirect,
  purgeTrash,
  restoreTrash,
  listTrash,
  sweepDeferredPurges,
  trashRoot,
  deleteSessionToTrash,
} = await import('../src/session-trash.js')
const { deleteSessionsBatch } = await import('../src/session-batch.js')
const { buildLineageIndex, subagentDescendantsOf } = await import('../src/session-cascade.js')
const { deleteProducedFile, deleteSession: managerDeleteSession } = await import('../src/merged/manager/delete-core.js')
const { resetCapturedServicesForTests: resetManagerCaptured } = await import('../src/merged/manager/session-data.js')

const BASE = 1799000000000

function tempHome(t) {
  const home = makeTempDir('iso-stp2-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  return home
}

function tempDir(t, prefix = 'iso-stp2-dir-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function sessionEvents(title = '会话标题') {
  return [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    {
      type: 'system/message',
      seq: 2,
      time: BASE + 2,
      data: { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 's' }] } },
      surfaceOp: 'append',
    },
    {
      type: 'user/message',
      seq: 3,
      time: BASE + 3,
      data: { turn: 1, step: 1, message: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] } },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 4, time: BASE + 4, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 6, time: BASE + 6, data: { title, messageSeqs: [], source: { kind: 'user' } } },
  ]
}

function seedSession(home, id, { slug = 'proj', title = '会话标题', header = {} } = {}) {
  const dir = path.join(home, 'sessions', slug, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile(
      { type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/iso-stp2', isSeeded: false, delegationDepth: 0, ...header },
      sessionEvents(title),
    ),
  )
  return dir
}

function bareId(id) {
  return id.startsWith('session-') ? id.slice('session-'.length) : id
}

function titleOfRow(row) {
  return row && row.rows && row.rows.title && typeof row.rows.title.val === 'string' ? row.rows.title.val : null
}

// ---------------------------------------------------------------------------
// 共享的 purge ctx
// ---------------------------------------------------------------------------

function makePurgeCtx({
  sid,
  live = false,
  detachWorks = true,
  storeAvailable = true,
  projRows = new Map(),
  workspaceRows = new Map(),
  archived = [],
  workspaceRegistry = true,
} = {}) {
  const store = new Map()
  const liveSession = { id: 'live', header: { id: sid } }
  if (live) store.set(sid, { id: sid, session: liveSession })
  let flushCalls = 0
  const sessions = {
    get: id => {
      if (!live) return undefined
      if (id === sid || id === bareId(sid)) return liveSession
      return undefined
    },
    flush: async () => {
      flushCalls += 1
      return true
    },
    ...(storeAvailable ? { store, attachments: new Map() } : {}),
    ...(detachWorks && storeAvailable
      ? {
          detachEntered: entry => {
            store.delete(entry.id)
          },
        }
      : {}),
  }
  const projTable = {
    get: k => projRows.get(k),
    delete: async k => {
      projRows.delete(k)
    },
    entries: () => projRows.entries(),
  }
  const wsTable = {
    entries: () => workspaceRows.entries(),
    get: k => workspaceRows.get(k),
    put: async (k, v) => {
      workspaceRows.set(k, v)
    },
  }
  const arch = archived.slice()
  const registry = workspaceRegistry
    ? {
        requireState: () => ({ workspaceIds: ['ws-1'], archivedSessionIds: arch.slice(), pinnedSessionIds: [] }),
        setState: async state => {
          arch.length = 0
          arch.push(...(state.archivedSessionIds || []))
        },
        unarchiveSession: async id => {
          const at = arch.indexOf(id)
          if (at >= 0) arch.splice(at, 1)
        },
        unpinSession: async () => {},
        get: () => undefined,
        list: () => [],
        archiveSession: async () => {},
      }
    : null
  const services = {
    sessions,
    agents: { get: () => undefined },
    storageDomain: {
      get: name =>
        name === 'session_projcache'
          ? { table: () => projTable }
          : name === 'workspace'
            ? { table: () => wsTable, global: { get: () => ({ archivedSessionIds: arch.slice() }) } }
            : undefined,
    },
    ...(registry ? { workspaceRegistry: registry } : {}),
  }
  return {
    ctx: { get: n => services[n], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} },
    flushCalls: () => flushCalls,
    store,
    projRows,
    workspaceRows,
    archived: arch,
  }
}

// ---------------------------------------------------------------------------
// P2-1 · live 无磁盘目录会话的 permanent purge
// ---------------------------------------------------------------------------

test('P2-1 live 无磁盘目录：purge 以 sessionId 作确认标题，完成 flush/detach 并成功', async t => {
  tempHome(t)
  const SID = 'session-a1a10000-0000-4000-8000-000000000001'
  const env = makePurgeCtx({ sid: SID, live: true })
  const out = await purgeSessionDirect(env.ctx, SID, SID)
  assert.equal(out.ok, true)
  assert.equal(out.mode, 'purge')
  assert.equal(out.detached, true, 'live 内存条目必须被摘除')
  assert.equal(out.detachVia, 'detachEntered')
  assert.equal(out.dirsRemoved, 0, '没有磁盘目录')
  assert.equal(env.flushCalls(), 1, '必须先 flush live 会话')
  assert.equal(env.store.size, 0, 'store 条目必须被移除')
})

test('P2-1 live 无目录但投影行有标题：严格标题校验保持（错标题 400 且零副作用）', async t => {
  tempHome(t)
  const SID = 'session-a1a10000-0000-4000-8000-000000000002'
  const projRows = new Map([[SID, { sessionId: SID, rows: { title: { val: 'Live 标题' } } }]])
  const env = makePurgeCtx({ sid: SID, live: true, projRows })
  await assert.rejects(
    () => purgeSessionDirect(env.ctx, SID, '错误标题'),
    err => err.status === 400 && /title mismatch/.test(err.message),
  )
  assert.equal(env.flushCalls(), 0, '标题不符不得 flush/detach')
  assert.equal(env.store.size, 1, '标题不符不得动 live 条目')
  const out = await purgeSessionDirect(env.ctx, SID, 'Live 标题')
  assert.equal(out.ok, true)
  assert.equal(out.title, 'Live 标题')
  assert.equal(out.detached, true)
  assert.equal(env.flushCalls(), 1)
})

test('P2-1 live 无目录且无法摘除：返回降级结果而不是 404', async t => {
  tempHome(t)
  const SID = 'session-a1a10000-0000-4000-8000-000000000003'
  const env = makePurgeCtx({ sid: SID, live: true, detachWorks: false, storeAvailable: false })
  const out = await purgeSessionDirect(env.ctx, SID, SID)
  assert.equal(out.ok, true)
  assert.equal(out.degraded, 'detach-unavailable')
  assert.equal(out.detached, false)
  assert.equal(out.dirsRemoved, 0)
  assert.equal(env.flushCalls(), 1)
})

test('P2-1 live 无目录根 + 磁盘子代理：级联预检不再 404，父子都成功删除', async t => {
  const home = tempHome(t)
  const P = 'session-a1a10000-0000-4000-8000-000000000010'
  const C = 'session-a1a10000-0000-4000-8000-000000000011'
  const childDir = seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  const env = makePurgeCtx({ sid: P, live: true })
  const out = await purgeSessionDirect(env.ctx, P, P)
  assert.equal(out.ok, true)
  assert.deepEqual(out.cascaded, [C])
  assert.equal(out.detached, true)
  assert.equal(fs.existsSync(childDir), false, '子代理目录应被永久删除')
  assert.equal(env.store.size, 0)
  assert.equal(env.flushCalls(), 1)
})

test('P2-1 live 无目录根 + 磁盘子代理：根标题不符仍 400 且子代理零改动', async t => {
  const home = tempHome(t)
  const P = 'session-a1a10000-0000-4000-8000-000000000012'
  const C = 'session-a1a10000-0000-4000-8000-000000000013'
  const childDir = seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  const env = makePurgeCtx({ sid: P, live: true })
  await assert.rejects(
    () => purgeSessionDirect(env.ctx, P, '错误标题'),
    err => err.status === 400 && /title mismatch/.test(err.message),
  )
  assert.equal(fs.existsSync(childDir), true, '根拒绝时子代理必须零改动')
  assert.equal(env.flushCalls(), 0)
  assert.equal(env.store.size, 1)
})

// ---------------------------------------------------------------------------
// P2-4 · 产出文件 symlink / 空目录剪枝
// ---------------------------------------------------------------------------

beforeEach(() => resetManagerCaptured())

function producedFileCtx(workspace, sessionId, filePaths) {
  const events = filePaths.map((filePath, index) => ({
    type: 'tool/call',
    seq: index,
    time: 1,
    data: { name: 'write', arguments: JSON.stringify({ file_path: filePath }) },
  }))
  const liveSession = {
    header: { id: sessionId, cwd: workspace },
    seq: events.length,
    snapshotEvents: () => events,
  }
  return {
    get(name) {
      if (name === 'sessions') return { get: () => liveSession }
      if (name === 'sessionPersistence') return { stat: async () => undefined, list: async () => [] }
      if (name === 'workspaceRegistry') return { list: () => [{ path: workspace }] }
      return undefined
    },
  }
}

test('P2-4 工作区内 symlink 指向工作区内文件：只删链接本身，不删目标文件', async t => {
  const workspace = tempDir(t, 'iso-stp2-ws-')
  const target = path.join(workspace, 'target.txt')
  const link = path.join(workspace, 'link.txt')
  fs.writeFileSync(target, 'keep-target')
  fs.symlinkSync(target, link, 'file')
  const sid = 'session-b2b20000-0000-4000-8000-000000000001'
  const ctx = producedFileCtx(workspace, sid, [link])

  const result = await deleteProducedFile(ctx, link, sid)
  assert.equal(result.deleted, true)
  assert.equal(fs.existsSync(target), true, '链接目标必须保留')
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep-target')
  assert.throws(() => fs.lstatSync(link), /ENOENT/, '链接本身必须被删除')
})

test('P2-4 工作区内 symlink 指向工作区外：仍以跨工作区拒绝，两边都不动', async t => {
  const workspace = tempDir(t, 'iso-stp2-ws-')
  const outsideDir = tempDir(t, 'iso-stp2-out-')
  const outside = path.join(outsideDir, 'outside.txt')
  const link = path.join(workspace, 'escape.txt')
  fs.writeFileSync(outside, 'outside')
  fs.symlinkSync(outside, link, 'file')
  const sid = 'session-b2b20000-0000-4000-8000-000000000002'
  const ctx = producedFileCtx(workspace, sid, [link])

  await assert.rejects(
    () => deleteProducedFile(ctx, link, sid),
    err => err.status === 403 && err.code === 'outside-workspace',
  )
  assert.equal(fs.existsSync(outside), true, '工作区外目标不得被删')
  assert.equal(fs.existsSync(link), true, '被拒绝时链接本身也不得删')
})

test('P2-4 工作区外 symlink 指向工作区内文件：链接本身不在工作区，同样拒绝', async t => {
  const workspace = tempDir(t, 'iso-stp2-ws-')
  const outsideDir = tempDir(t, 'iso-stp2-out-')
  const inside = path.join(workspace, 'inside.txt')
  const link = path.join(outsideDir, 'inward.txt')
  fs.writeFileSync(inside, 'inside')
  fs.symlinkSync(inside, link, 'file')
  const sid = 'session-b2b20000-0000-4000-8000-000000000003'
  const ctx = producedFileCtx(workspace, sid, [link])

  await assert.rejects(
    () => deleteProducedFile(ctx, link, sid),
    err => err.status === 403 && err.code === 'outside-workspace',
  )
  assert.equal(fs.existsSync(inside), true, '工作区内目标不得被删')
  assert.equal(fs.existsSync(link), true, '工作区外链接也不得被删')
})

test('P2-4 prune 只删本次删除后新变空的目录，预先存在的空目录不受影响', async t => {
  const workspace = tempDir(t, 'iso-stp2-ws-')
  const keepEmpty = path.join(workspace, 'keep-empty')
  fs.mkdirSync(keepEmpty)
  const nestedDir = path.join(workspace, 'a', 'b')
  fs.mkdirSync(nestedDir, { recursive: true })
  const produced = path.join(nestedDir, 'out.txt')
  fs.writeFileSync(produced, 'produced')
  const sid = 'session-b2b20000-0000-4000-8000-000000000004'
  const ctx = producedFileCtx(workspace, sid, [produced])

  const result = await deleteProducedFile(ctx, produced, sid)
  assert.equal(result.deleted, true)
  assert.equal(fs.existsSync(produced), false)
  assert.equal(fs.existsSync(nestedDir), false, '本次删除后变空的 b 应被剪枝')
  assert.equal(fs.existsSync(path.join(workspace, 'a')), false, '本次删除后变空的 a 应被剪枝')
  assert.equal(fs.existsSync(keepEmpty), true, '删除前就存在的空目录不得被剪掉')
  assert.equal(fs.existsSync(workspace), true, 'workspace 根不得被删')
})

test('P2-4 预先存在的空兄弟目录阻止父目录被剪枝', async t => {
  const workspace = tempDir(t, 'iso-stp2-ws-')
  const parent = path.join(workspace, 'a')
  const emptySibling = path.join(parent, 'empty-sibling')
  fs.mkdirSync(emptySibling, { recursive: true })
  const produced = path.join(parent, 'out.txt')
  fs.writeFileSync(produced, 'produced')
  const sid = 'session-b2b20000-0000-4000-8000-000000000005'
  const ctx = producedFileCtx(workspace, sid, [produced])

  await deleteProducedFile(ctx, produced, sid)
  assert.equal(fs.existsSync(produced), false)
  assert.equal(fs.existsSync(parent), true, '父目录仍含预先存在的空目录，不得被剪掉')
  assert.equal(fs.existsSync(emptySibling), true, '预先存在的空目录不得被剪掉')
})

// ---------------------------------------------------------------------------
// P2-5 · 损坏/畸形回收站条目
// ---------------------------------------------------------------------------

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}

function makeMetaCtx({ sid, other = 'session-99999999-8888-4777-8666-555555555555', breakProjection = false } = {}) {
  const projRows = new Map([
    [sid, { sessionId: sid, rows: { title: { val: '会话标题' } } }],
    [other, { sessionId: other, rows: { title: { val: '别的会话' } } }],
  ])
  const projTable = {
    get: key => projRows.get(key),
    delete: async key => {
      if (breakProjection) throw new Error('projection closed')
      projRows.delete(key)
    },
    put: async (key, value) => {
      projRows.set(key, value)
    },
  }
  const workspaces = new Map([['ws-1', { id: 'ws-1', path: '/tmp/iso-stp2', sessionIds: [sid, other] }]])
  const archived = new Set([sid])
  const pinned = new Set()
  const calls = { detach: [], unarchive: [], unpin: [] }
  const entity = {
    id: 'ws-1',
    get sessionIds() {
      return [...workspaces.get('ws-1').sessionIds]
    },
    accounts: id => workspaces.get('ws-1').sessionIds.includes(id),
    detachSession: async id => {
      calls.detach.push(id)
      const rec = workspaces.get('ws-1')
      workspaces.set('ws-1', { ...rec, sessionIds: rec.sessionIds.filter(x => x !== id) })
    },
  }
  const registry = {
    list: () => [entity],
    get: id => (id === 'ws-1' ? entity : undefined),
    resolveBySession: id => (entity.accounts(id) ? entity : undefined),
    get archivedSessionIds() {
      return [...archived]
    },
    get pinnedSessionIds() {
      return [...pinned]
    },
    unarchiveSession: async id => {
      calls.unarchive.push(id)
      archived.delete(id)
    },
    unpinSession: async id => {
      calls.unpin.push(id)
      pinned.delete(id)
    },
    requireState: () => ({ archivedSessionIds: [...archived], pinnedSessionIds: [...pinned] }),
    setState: async next => {
      archived.clear()
      for (const id of next.archivedSessionIds || []) archived.add(id)
      pinned.clear()
      for (const id of next.pinnedSessionIds || []) pinned.add(id)
    },
    pinSession: async id => {
      pinned.add(id)
    },
  }
  const storageDomain = {
    get(name) {
      if (name === 'session_projcache') return { table: () => projTable }
      if (name === 'workspace') {
        return {
          table: () => ({
            entries: () => workspaces.entries(),
            get: id => workspaces.get(id),
            put: async (id, rec) => {
              workspaces.set(id, rec)
            },
          }),
          global: { get: () => ({ archivedSessionIds: [...archived], pinnedSessionIds: [...pinned] }) },
        }
      }
      return undefined
    },
  }
  const services = {
    sessions: { get: () => undefined },
    agents: { get: () => undefined },
    storageDomain,
    workspaceRegistry: registry,
  }
  return {
    ctx: { get: name => services[name], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} },
    projRows,
    workspaces,
    archived,
    calls,
    other,
  }
}

function writePayloadLog(dir, id) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/iso-stp2', isSeeded: false, delegationDepth: 0 }, sessionEvents()),
  )
}

test('P2-5 畸形清单 {} 归入 corrupt，不进入 withSessionLock(undefined)；purge 从载荷路径恢复并清宿主元数据', async t => {
  tempHome(t)
  const sid = 'session-c3c30000-0000-4000-8000-000000000001'
  const trashId = `${Date.now()}-abcdef12`
  const entry = path.join(trashRoot(), trashId)
  writePayloadLog(path.join(entry, 'data', 'proj', sid), sid)
  writeJson(path.join(entry, 'manifest.json'), {})
  const host = makeMetaCtx({ sid })

  const listed = await listTrash(host.ctx)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].corrupt, true, '缺必需字段的清单必须归入 corrupt')
  assert.equal(listed[0].state, 'corrupt')

  await assert.rejects(
    () => restoreTrash(host.ctx, trashId),
    err => err.status === 409 && /trash entry is corrupt/.test(err.message),
  )

  const out = await purgeTrash(host.ctx, trashId)
  assert.equal(out.ok, true)
  assert.equal(out.corrupt, true)
  assert.equal(fs.existsSync(entry), false, '条目目录必须被删')
  assert.equal(host.projRows.has(sid), false, '恢复出的 sessionId 必须用于清理投影行')
  assert.deepEqual(host.workspaces.get('ws-1').sessionIds, [host.other], '清理 workspace 成员')
  assert.equal(host.archived.has(sid), false, '清理 archive 集合')
})

test('P2-5 损坏清单过期自动清理：从日志 header 恢复 sessionId 并清宿主元数据', async t => {
  tempHome(t)
  const sid = 'session-c3c30000-0000-4000-8000-000000000002'
  const trashId = `${Date.now() - 8 * 24 * 60 * 60 * 1000}-abcdef13`
  const entry = path.join(trashRoot(), trashId)
  // 载荷目录名不是 session id，只能从日志 header 恢复。
  writePayloadLog(path.join(entry, 'data', 'proj', 'seed-dir'), sid)
  fs.writeFileSync(path.join(entry, 'manifest.json'), '{broken')
  const host = makeMetaCtx({ sid })

  const entries = await listTrash(host.ctx, { purgeExpired: true })
  assert.deepEqual(entries, [], '过期损坏条目应被自动清理')
  assert.equal(fs.existsSync(entry), false)
  assert.equal(host.projRows.has(sid), false, '自动清理也要清投影行')
  assert.deepEqual(host.workspaces.get('ws-1').sessionIds, [host.other])
  assert.equal(host.archived.has(sid), false)
})

test('P2-5 损坏条目清元数据失败时 purge 返回 warnings；entry 仍然被清理', async t => {
  tempHome(t)
  const sid = 'session-c3c30000-0000-4000-8000-000000000003'
  const trashId = `${Date.now()}-abcdef14`
  const entry = path.join(trashRoot(), trashId)
  writePayloadLog(path.join(entry, 'data', 'proj', sid), sid)
  writeJson(path.join(entry, 'manifest.json'), {})
  const host = makeMetaCtx({ sid, breakProjection: true })

  const out = await purgeTrash(host.ctx, trashId)
  assert.equal(out.ok, true)
  assert.equal(out.corrupt, true)
  assert.equal(fs.existsSync(entry), false)
  assert.ok(Array.isArray(out.warnings), '清理失败必须回报 warnings')
  assert.ok(out.warnings.some(w => /projection row/.test(w)), JSON.stringify(out.warnings))
})

test('P2-5 可解析但 sessionId 非法的清单：恢复载荷中的 sessionId 清理元数据', async t => {
  tempHome(t)
  const sid = 'session-c3c30000-0000-4000-8000-000000000004'
  const trashId = `${Date.now()}-abcdef15`
  const entry = path.join(trashRoot(), trashId)
  writePayloadLog(path.join(entry, 'data', 'proj', sid), sid)
  writeJson(path.join(entry, 'manifest.json'), {
    version: 1,
    sessionId: '../../pwn',
    state: 'trashed',
    dirs: [{ rel: path.join('proj', sid), originalSlug: 'proj', originalName: sid }],
  })
  const host = makeMetaCtx({ sid })

  const listed = await listTrash(host.ctx)
  assert.equal(listed[0].corrupt, true, '非法 sessionId 必须归入 corrupt')
  const out = await purgeTrash(host.ctx, trashId)
  assert.equal(out.ok, true)
  assert.equal(host.projRows.has(sid), false, '仍应从载荷路径恢复并清元数据')
})

// ---------------------------------------------------------------------------
// P2-6 · 批量删除汇总口径
// ---------------------------------------------------------------------------

function makeBatchCtx({ failArchiveFor = [] } = {}) {
  const archived = new Set()
  const pinned = new Set()
  const failing = new Set(failArchiveFor.map(bareId))
  const calls = { archive: [], unarchive: [] }
  const registry = {
    get archivedSessionIds() {
      return [...archived]
    },
    get pinnedSessionIds() {
      return [...pinned]
    },
    async archiveSession(id) {
      calls.archive.push(id)
      if (failing.has(bareId(id))) throw new Error('injected archive refusal')
      archived.add(id)
    },
    async unarchiveSession(id) {
      calls.unarchive.push(id)
      archived.delete(id)
    },
    async unpinSession(id) {
      pinned.delete(id)
    },
    requireState: () => ({ archivedSessionIds: [...archived], pinnedSessionIds: [...pinned] }),
  }
  const services = {
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    workspaceRegistry: registry,
  }
  return { get: name => services[name], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} }
}

test('P2-6 汇总：deleted 只计请求根 items，descendant 计入 cascaded 不膨胀 deleted', async t => {
  const home = tempHome(t)
  const P = 'session-d4d40000-0000-4000-8000-000000000001'
  const C = 'session-d4d40000-0000-4000-8000-000000000002'
  const G = 'session-d4d40000-0000-4000-8000-000000000003'
  const F = 'session-d4d40000-0000-4000-8000-000000000004'
  seedSession(home, P, { title: '根会话' })
  seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  seedSession(home, G, { title: '孙代理', header: { parentSession: C, origin: 'subagent', delegationDepth: 2 } })
  seedSession(home, F, { title: 'fork 独立会话', header: { parentSession: P } })

  const out = await deleteSessionsBatch(makeBatchCtx(), { items: [{ sessionId: P, expectedTitle: '根会话' }] })
  assert.equal(out.summary.total, 1)
  assert.equal(out.summary.deleted, 1, 'deleted 只计请求根 item')
  assert.equal(out.summary.cascaded, 2, '两个 descendant 单独计入 cascaded')
  assert.equal(out.summary.failed, 0)
  assert.equal(out.summary.skipped, 0)
  assert.equal(out.summary.forks, 1)
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', P)), false)
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', C)), false)
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', G)), false)
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', F)), true, 'fork 不连带')
})

test('P2-6 汇总：请求里同时含父与子时，子已随父级联删除仍算 deleted 而非 skipped', async t => {
  const home = tempHome(t)
  const P = 'session-d4d40000-0000-4000-8000-000000000011'
  const C = 'session-d4d40000-0000-4000-8000-000000000012'
  seedSession(home, P, { title: '根会话' })
  seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })

  const out = await deleteSessionsBatch(makeBatchCtx(), {
    items: [
      { sessionId: P, expectedTitle: '根会话' },
      { sessionId: C, expectedTitle: '子代理' },
    ],
  })
  assert.equal(out.summary.total, 2)
  assert.equal(out.summary.deleted, 2, '两个请求项都已被删除（子经级联）')
  assert.equal(out.summary.cascaded, 1)
  assert.equal(out.summary.skipped, 0, '级联子会话不得被计成 skipped')
  assert.equal(out.summary.failed, 0)
})

test('P2-6 汇总：子代理失败 + 根被阻断只记一次 failed（不重复计根与子代理）', async t => {
  const home = tempHome(t)
  const P = 'session-d4d40000-0000-4000-8000-000000000021'
  const C = 'session-d4d40000-0000-4000-8000-000000000022'
  seedSession(home, P, { title: '根会话' })
  seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })

  const out = await deleteSessionsBatch(makeBatchCtx({ failArchiveFor: [C] }), {
    items: [{ sessionId: P, expectedTitle: '根会话' }],
  })
  assert.equal(out.summary.total, 1)
  assert.equal(out.summary.failed, 1, '请求根失败只计一次，子代理失败不重复累加 failed')
  assert.equal(out.summary.deleted, 0)
  assert.equal(out.summary.skipped, 0)
  assert.equal(out.summary.descendantFailed, 1, '未请求子代理的失败单独回报')
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', P)), true, '根目录保留')
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', C)), true, '子代理目录保留')
})

test('P2-6 汇总：degraded 根不计入 deleted（文件未删），单列 degraded', async t => {
  const home = tempHome(t)
  const P = 'session-d4d40000-0000-4000-8000-000000000031'
  seedSession(home, P, { title: '根会话' })
  // P 是 live 且宿主没有摘除原语：purge 返回 degraded，不改动文件。
  const base = makeBatchCtx()
  const services = {
    sessions: { get: id => (bareId(id) === bareId(P) ? { id: P } : undefined), flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    workspaceRegistry: base.get('workspaceRegistry'),
  }
  const liveCtx = { get: name => services[name], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} }

  const out = await deleteSessionsBatch(liveCtx, {
    items: [{ sessionId: P, expectedTitle: '根会话' }],
    mode: 'purge',
  })
  assert.equal(out.summary.total, 1)
  assert.equal(out.summary.deleted, 0, 'degraded 未删文件不得报告 deleted')
  assert.equal(out.summary.degraded, 1)
  assert.equal(out.summary.failed, 0)
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', P)), true)
})

// ---------------------------------------------------------------------------
// P2-7 · origin 'rewind' / 'side' 分类
// ---------------------------------------------------------------------------

test("P2-7 谱系：origin 'rewind'/'side' 单独分类，不再混入 forks，也不连带删除", async t => {
  const home = tempHome(t)
  const P = 'session-e5e50000-0000-4000-8000-000000000001'
  const C = 'session-e5e50000-0000-4000-8000-000000000002'
  const F = 'session-e5e50000-0000-4000-8000-000000000003'
  const R = 'session-e5e50000-0000-4000-8000-000000000004'
  const S = 'session-e5e50000-0000-4000-8000-000000000005'
  seedSession(home, P, { title: '根会话' })
  seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  seedSession(home, F, { title: 'fork', header: { parentSession: P } })
  seedSession(home, R, { title: 'rewind', header: { parentSession: P, origin: 'rewind' } })
  seedSession(home, S, { title: 'side', header: { parentSession: P, origin: 'side' } })

  const index = buildLineageIndex({ root: path.join(home, 'sessions') })
  const lineage = subagentDescendantsOf(index, P)
  assert.deepEqual(lineage.descendants, [C], '只连带 subagent')
  assert.deepEqual(lineage.forks, [F], 'fork 单独在 forks')
  assert.deepEqual(lineage.rewinds, [R], 'rewind 单独分类')
  assert.deepEqual(lineage.sides, [S], 'side 单独分类')
})

test('P2-7 批量删除：note 行按 origin 区分 forks/rewinds/sides，summary 对应计数', async t => {
  const home = tempHome(t)
  const P = 'session-e5e50000-0000-4000-8000-000000000011'
  const C = 'session-e5e50000-0000-4000-8000-000000000012'
  const F = 'session-e5e50000-0000-4000-8000-000000000013'
  const R = 'session-e5e50000-0000-4000-8000-000000000014'
  const S = 'session-e5e50000-0000-4000-8000-000000000015'
  seedSession(home, P, { title: '根会话' })
  seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  seedSession(home, F, { title: 'fork', header: { parentSession: P } })
  seedSession(home, R, { title: 'rewind', header: { parentSession: P, origin: 'rewind' } })
  seedSession(home, S, { title: 'side', header: { parentSession: P, origin: 'side' } })

  const out = await deleteSessionsBatch(makeBatchCtx(), { items: [{ sessionId: P, expectedTitle: '根会话' }] })
  const note = out.results.find(row => row.kind === 'note')
  assert.ok(note, '必须生成关联会话 note 行')
  assert.deepEqual(note.forks, [F])
  assert.deepEqual(note.rewinds, [R])
  assert.deepEqual(note.sides, [S])
  assert.equal(out.summary.forks, 1)
  assert.equal(out.summary.rewinds, 1)
  assert.equal(out.summary.sides, 1)
  assert.equal(out.summary.cascaded, 1)
  for (const [id, name] of [[F, 'fork'], [R, 'rewind'], [S, 'side']]) {
    assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', id)), true, `${name} 是独立会话，不得连带删除`)
  }
})

test('P2-7 谱系：includeFork 显式打开仍连带所有非 subagent 后代', async t => {
  const home = tempHome(t)
  const P = 'session-e5e50000-0000-4000-8000-000000000021'
  const C = 'session-e5e50000-0000-4000-8000-000000000022'
  const F = 'session-e5e50000-0000-4000-8000-000000000023'
  const R = 'session-e5e50000-0000-4000-8000-000000000024'
  const S = 'session-e5e50000-0000-4000-8000-000000000025'
  seedSession(home, P, { title: '根会话' })
  seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  seedSession(home, F, { title: 'fork', header: { parentSession: P } })
  seedSession(home, R, { title: 'rewind', header: { parentSession: P, origin: 'rewind' } })
  seedSession(home, S, { title: 'side', header: { parentSession: P, origin: 'side' } })
  const index = buildLineageIndex({ root: path.join(home, 'sessions') })
  const lineage = subagentDescendantsOf(index, P, { includeFork: true })
  assert.deepEqual([...lineage.descendants].sort(), [C, F, R, S].sort())
  assert.deepEqual(lineage.forks, [])
  assert.deepEqual(lineage.rewinds, [])
  assert.deepEqual(lineage.sides, [])
})

// ---------------------------------------------------------------------------
// 7a · sweepDeferredPurges 畸形 metaAttempts 重试计数
// ---------------------------------------------------------------------------

function makeDeferredEntry(home, trashId, sid, metaAttempts) {
  const sessionDir = path.join(home, 'sessions', 'proj', sid)
  fs.mkdirSync(sessionDir, { recursive: true })
  fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'seeded')
  const entry = path.join(trashRoot(), trashId)
  const manifest = {
    version: 1,
    trashId,
    sessionId: sid,
    title: '延后删除会话',
    state: 'pending-move',
    mode: 'archive',
    deletedAt: 1797000000000,
    expiresAt: 1797604800000,
    purgePending: true,
    purgePendingAt: 1797000000001,
    dirs: [{ rel: path.join('proj', sid), originalSlug: 'proj', originalName: sid }],
    ...(metaAttempts !== undefined ? { metaAttempts } : {}),
  }
  writeJson(path.join(entry, 'manifest.json'), manifest)
  return entry
}

test('7a sweepDeferredPurges：字符串/畸形 metaAttempts 归一化为数字并正确累加/触发上限', async t => {
  const home = tempHome(t)
  const SID1 = 'session-f6f60000-0000-4000-8000-000000000001'
  const SID2 = 'session-f6f60000-0000-4000-8000-000000000002'
  const SID3 = 'session-f6f60000-0000-4000-8000-000000000003'
  const idZero = `${Date.now()}-aaaaaaa1`
  const idCap = `${Date.now()}-aaaaaaa2`
  const idJunk = `${Date.now()}-aaaaaaa3`
  const eZero = makeDeferredEntry(home, idZero, SID1, '0')
  const eCap = makeDeferredEntry(home, idCap, SID2, '2')
  const eJunk = makeDeferredEntry(home, idJunk, SID3, 'bogus')
  const ctx = { get: () => undefined } // 无宿主服务 → 元数据清不干净 → 走重试计数

  const out = await sweepDeferredPurges(ctx)
  assert.ok(out.swept.includes(idCap), "'2' 应被识别为已尝试 2 次，达到上限后收敛条目")
  assert.equal(fs.existsSync(eCap), false)
  const manifestZero = JSON.parse(fs.readFileSync(path.join(eZero, 'manifest.json'), 'utf8'))
  assert.equal(manifestZero.metaAttempts, 1, '字符串 "0" 必须归一化成数字 0 再 +1')
  const manifestJunk = JSON.parse(fs.readFileSync(path.join(eJunk, 'manifest.json'), 'utf8'))
  assert.equal(manifestJunk.metaAttempts, 1, '畸形值必须从 0 开始数字累加，不得变成字符串拼接')
  assert.equal(fs.existsSync(eZero), true)
  assert.equal(fs.existsSync(eJunk), true)
})

// ---------------------------------------------------------------------------
// 7b · findSessionDirs / findAllSessionDirs 对 symlink 目录的 lstat 口径
// ---------------------------------------------------------------------------

test('7b 回收站路径不跟随 symlink 会话目录：symlink 目录不视为存在的会话', async t => {
  const home = tempHome(t)
  const SID = 'session-f7f70000-0000-4000-8000-000000000001'
  const outsideDir = tempDir(t, 'iso-stp2-out-')
  const outsideSession = path.join(outsideDir, SID)
  fs.mkdirSync(outsideSession, { recursive: true })
  fs.writeFileSync(
    path.join(outsideSession, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/iso-stp2', delegationDepth: 0 }, sessionEvents()),
  )
  const linkDir = path.join(home, 'sessions', 'proj-link')
  fs.mkdirSync(linkDir, { recursive: true })
  const link = path.join(linkDir, SID)
  fs.symlinkSync(outsideSession, link, 'dir')

  await assert.rejects(
    () => purgeSessionDirect(makePurgeCtx({ sid: SID }).ctx, SID, SID),
    err => err.status === 404,
    'symlink 会话目录不能作为真实会话被 purge',
  )
  await assert.rejects(
    () => deleteSessionToTrash(makePurgeCtx({ sid: SID }).ctx, SID, SID),
    err => err.status === 404,
    'symlink 会话目录不能作为真实会话被移入回收站',
  )
  assert.equal(fs.existsSync(link), true, 'symlink 本身不得被移走/删除')
  assert.equal(fs.existsSync(path.join(outsideSession, 'session.v4.jsonl.zstd')), true, '目标会话日志必须完好')
})

test('7b 管理端 findSessionDirs 同样拒绝 symlink 会话目录', async t => {
  const home = tempHome(t)
  const SID = 'session-f7f70000-0000-4000-8000-000000000002'
  const outsideDir = tempDir(t, 'iso-stp2-out-')
  const outsideSession = path.join(outsideDir, SID)
  fs.mkdirSync(outsideSession, { recursive: true })
  fs.writeFileSync(
    path.join(outsideSession, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/iso-stp2', delegationDepth: 0 }, sessionEvents()),
  )
  const linkDir = path.join(home, 'sessions', 'proj-link')
  fs.mkdirSync(linkDir, { recursive: true })
  const link = path.join(linkDir, SID)
  fs.symlinkSync(outsideSession, link, 'dir')
  resetManagerCaptured()
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [], flush: async () => {} }
      if (name === 'agents') return { get: () => undefined }
      if (name === 'sessionPersistence') return { list: async () => [], stat: async () => undefined }
      if (name === 'workspaceRegistry') return { list: () => [], requireState: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }) }
      return undefined
    },
    inject: (_d, f) => f({}),
    effect: f => (typeof f === 'function' ? f() : f),
    on: () => () => {},
  }
  await assert.rejects(
    () => managerDeleteSession(ctx, SID),
    err => err.status === 404,
    '管理端删除不能把 symlink 会话目录当真实会话',
  )
  assert.equal(fs.existsSync(link), true)
  assert.equal(fs.existsSync(path.join(outsideSession, 'session.v4.jsonl.zstd')), true)
})
