/**
 * 0.70.0 · 永久删除（`mode:'purge'`）：不进回收站、当场彻底、live 也不需要重启。
 *
 * 链路照 dsh-plugin-session-delete 的 deleteSessionCore（顺序参考，代码自写）：
 *   flush live → 摘除内存 store → 删目录（两拼写）→ 清投影 → 重扫两轮
 *   → 残留则 500 → 最后清工作区记账 → 全没动到则 404
 *
 * 私有成员（`sessions.store` / `detachEntered`）是**受控例外**：全部 feature-detect，
 * 拿不到就降级为「移入回收站 + 重启清理」，绝不假装删净。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-purge-direct-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { purgeSessionDirect, trashRoot } = await import('../src/session-trash.js')

const BASE = 1797900000000
const SID = 'session-77000001-0000-4000-8000-000000000001'
const BARE = SID.slice('session-'.length)

function seedSession(sid = SID, title = '待永久删除') {
  const dir = path.join(HOME, 'sessions', 'proj', sid)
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
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/purge', delegationDepth: 0 }, events))
  return dir
}

/** 最小 ctx；`live` 为真时造一个可摘除的 store 条目。 */
function makeCtx({ live = false, detachWorks = true, storeAvailable = true, projRows = new Map(), workspaceRows = new Map(), archived = [] } = {}) {
  const store = new Map()
  if (live) store.set(SID, { id: SID, session: { id: SID }, detachRequested: false })
  const sessions = {
    get: id => (live && (id === SID || id === BARE) ? { id: SID } : undefined),
    flush: async () => true,
    ...(storeAvailable ? { store, attachments: new Map() } : {}),
    ...(detachWorks && storeAvailable ? { detachEntered: entry => { store.delete(entry.id) } } : {}),
  }
  const projTable = {
    get: k => projRows.get(k),
    delete: k => {
      projRows.delete(k)
      return Promise.resolve()
    },
    entries: () => projRows.entries(),
  }
  const wsTable = {
    entries: () => workspaceRows.entries(),
    get: k => workspaceRows.get(k),
    put: (k, v) => {
      workspaceRows.set(k, v)
      return Promise.resolve()
    },
  }
  const registry = {
    requireState: () => ({ workspaceIds: ['ws-1'], archivedSessionIds: archived.slice(), pinnedSessionIds: [] }),
    setState: async state => {
      archived.length = 0
      archived.push(...(state.archivedSessionIds || []))
    },
    unarchiveSession: async () => {},
    unpinSession: async () => {},
    get: () => undefined,
    list: () => [{ path: '/tmp/purge' }],
    archiveSession: async () => {},
  }
  const services = {
    sessions,
    agents: { get: () => undefined },
    storageDomain: {
      get: name =>
        name === 'session_projcache'
          ? { table: () => projTable }
          : name === 'workspace'
            ? { table: () => wsTable, global: { get: () => ({ archivedSessionIds: [] }) } }
            : undefined,
    },
    workspaceRegistry: registry,
  }
  return { get: n => services[n], inject: (_d, f) => f({}), effect: fn => (typeof fn === 'function' ? fn() : fn), __services: services }
}

test('非 live 的会话：mode=purge 删净且**不产生回收站条目**', async () => {
  const dir = seedSession()
  const projRows = new Map([[SID, { sessionId: SID }]])
  const workspaceRows = new Map([['ws-1', { id: 'ws-1', sessionIds: [SID, 'other'] }]])
  const out = await purgeSessionDirect(makeCtx({ projRows, workspaceRows }), SID, '待永久删除')
  assert.equal(out.ok, true)
  assert.equal(out.mode, 'purge')
  assert.equal(fs.existsSync(dir), false, '会话目录必须被删')
  assert.equal(projRows.has(SID), false, '投影行必须清掉')
  assert.deepEqual(workspaceRows.get('ws-1').sessionIds, ['other'], '工作区成员必须只剩别的会话')
  assert.equal(out.dirsRemoved >= 1, true)
  const trashEntries = fs.existsSync(trashRoot()) ? fs.readdirSync(trashRoot()) : []
  assert.deepEqual(trashEntries, [], '永久删除**不得**留下回收站条目')
})

test('live 会话：flush → 摘除内存 → 删净（不需要重启）', async () => {
  const dir = seedSession()
  let flushed = 0
  const ctx = makeCtx({ live: true })
  ctx.__services.sessions.flush = async () => {
    flushed += 1
    return true
  }
  const out = await purgeSessionDirect(ctx, SID, '待永久删除')
  assert.equal(out.ok, true)
  assert.equal(flushed, 1, '必须先 flush')
  assert.equal(out.detached, true, '必须报告已摘除')
  assert.equal(out.detachVia, 'detachEntered', '优先用 detachEntered')
  assert.equal(ctx.__services.sessions.store.size, 0, '内存 store 必须为空')
  assert.equal(fs.existsSync(dir), false, '文件必须当场删掉')
})

test('摘除原语不可用 → 降级为「移入回收站 + 需重启」，且**不半删**', async () => {
  const dir = seedSession()
  const out = await purgeSessionDirect(makeCtx({ live: true, detachWorks: false, storeAvailable: false }), SID, '待永久删除')
  assert.equal(out.ok, true)
  assert.equal(out.degraded, 'detach-unavailable')
  assert.equal(out.detached, false)
  assert.equal(fs.existsSync(path.join(dir, 'session.v4.jsonl.zstd')), true, '降级时绝不能已经删了文件')
  assert.equal(out.warnings.length >= 1, true, '必须如实说明为什么降级')
})

test('没有 detachEntered 但有 store → 用 store.delete 兜底，仍然当场删净', async () => {
  const dir = seedSession()
  const ctx = makeCtx({ live: true, detachWorks: false })
  const out = await purgeSessionDirect(ctx, SID, '待永久删除')
  assert.equal(out.ok, true)
  assert.equal(out.detached, true)
  assert.equal(out.detachVia, 'store.delete', '必须记录用的是兜底原语')
  assert.equal(ctx.__services.sessions.store.size, 0, 'store 条目必须被删')
  assert.equal(fs.existsSync(dir), false)
})

test('会话不存在 → 404', async () => {
  await assert.rejects(
    () => purgeSessionDirect(makeCtx(), 'session-77000009-0000-4000-8000-000000000009', 'x'),
    e => e.status === 404,
  )
})

test('标题不符 → 400 且零改动', async () => {
  const dir = seedSession()
  await assert.rejects(() => purgeSessionDirect(makeCtx(), SID, '错误标题'), e => e.status === 400)
  assert.equal(fs.existsSync(dir), true, '标题不符不得删任何东西')
})

test('运行中的会话 → 409（不偷偷打断）', async () => {
  const dir = seedSession()
  const ctx = makeCtx()
  ctx.__services.agents = { get: () => ({ status: 'running' }) }
  await assert.rejects(() => purgeSessionDirect(ctx, SID, '待永久删除'), e => e.status === 409)
  assert.equal(fs.existsSync(dir), true)
})

test('归档集合里的会话被永久删除时，归档记账也清掉（不留孤儿）', async () => {
  seedSession()
  const archived = [SID, 'session-keep']
  const out = await purgeSessionDirect(makeCtx({ archived }), SID, '待永久删除')
  assert.equal(out.ok, true)
  assert.deepEqual(archived, ['session-keep'], '只清被删的那个，不误删别的')
})
