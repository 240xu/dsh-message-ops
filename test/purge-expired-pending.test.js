/**
 * 0.80.2 修复：过期自动清理不得静默丢弃 `purgePending` 的永久删除意图。
 *
 * 旧实现：`state:'pending-move', purgePending:true` 的条目过期时，只删清单目录，
 * 会话文件（仍在 sessions/）与宿主元数据都没动 —— 用户点过的「永久删除」被
 * 静默取消，会话在重启后原样复活并重新出现在侧栏。
 *
 * 修复语义：
 *   · 非 live：按 purge 语义删除 sessions/ 里的会话目录 + 宿主元数据 + 清单；
 *   · 仍 live：不能删宿主正在用的文件，但也不能丢 purge 指令 —— 保留条目与
 *     purgePending 标记，继续在列表里可见（宿主重启由 sweepDeferredPurges 完成）；
 *   · 普通 pending-move（未标 purgePending）保持旧语义：只清清单，不碰会话目录。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { listTrash, trashRoot } = await import('../src/session-trash.js')

const SID = 'session-33333333-4444-4555-8666-777777777777'
const OTHER = 'session-99999999-8888-4777-8666-555555555555'
const TRASH_ID = `${Date.now() - 8 * 24 * 60 * 60 * 1000}-abcdef12`

function setup(t, { live = false, purgePending = true, expired = true } = {}) {
  const home = makeTempDir('iso-compatfix-expire-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  const sessionDir = path.join(home, 'sessions', 'proj', SID)
  fs.mkdirSync(sessionDir, { recursive: true })
  fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'seeded')

  const entryRoot = path.join(trashRoot(), TRASH_ID)
  fs.mkdirSync(entryRoot, { recursive: true })
  const manifest = {
    version: 1,
    trashId: TRASH_ID,
    sessionId: SID,
    title: '延后删除会话',
    state: 'pending-move',
    mode: 'archive',
    deletedAt: 1797000000000,
    expiresAt: expired ? Date.now() - 60_000 : Date.now() + 60_000,
    dirs: [{ rel: path.join('proj', SID), originalSlug: 'proj', originalName: SID }],
    workspaceIds: ['ws-1'],
    archived: true,
    pinned: false,
    ...(purgePending ? { purgePending: true, purgePendingAt: 1797000000001 } : {}),
  }
  fs.writeFileSync(path.join(entryRoot, 'manifest.json'), JSON.stringify(manifest))

  const proj = new Map([[SID, { sessionId: SID }]])
  const snapshot = { sessionIds: [SID, OTHER] }
  const archived = new Set([SID])
  const calls = { detach: [], unarchive: [], unpin: [], archive: [] }
  const registry = {
    get(id) {
      return id === 'ws-1'
        ? {
            id: 'ws-1',
            async detachSession(id) {
              calls.detach.push(id)
              snapshot.sessionIds = snapshot.sessionIds.filter(x => x !== id)
            },
            get sessionIds() {
              return [...snapshot.sessionIds]
            },
          }
        : undefined
    },
    list() {
      return [{ id: 'ws-1', sessionIds: snapshot.sessionIds }]
    },
    get archivedSessionIds() {
      return [...archived]
    },
    async unarchiveSession(id) {
      calls.unarchive.push(id)
      archived.delete(id)
    },
    async unpinSession(id) {
      calls.unpin.push(id)
    },
  }
  const projectionTable = {
    get: key => proj.get(key),
    delete: async key => { proj.delete(key) },
    put: async (key, value) => { proj.set(key, value) },
  }
  const workspaceTable = {
    entries: () => [['ws-1', { id: 'ws-1', sessionIds: snapshot.sessionIds }]][Symbol.iterator](),
    get: id => (id === 'ws-1' ? { id: 'ws-1', sessionIds: snapshot.sessionIds } : undefined),
  }
  const storageDomain = {
    get(name) {
      if (name === 'session_projcache') return { table: () => projectionTable }
      if (name === 'workspace') return { table: () => workspaceTable, global: { get: () => ({ archivedSessionIds: [...archived], pinnedSessionIds: [] }) } }
      return undefined
    },
  }
  const services = {
    sessions: { get: id => (live && (id === SID || id === SID.replace(/^session-/, '')) ? { id: SID } : undefined) },
    agents: { get: () => undefined },
    storageDomain,
    workspaceRegistry: registry,
  }
  const ctx = {
    workspaceRegistry: registry,
    get: name => services[name],
    inject: (_d, f) => f({}),
    effect: f => (typeof f === 'function' ? f() : f),
    on: () => () => {},
  }
  return { home, sessionDir, entryRoot, manifest, ctx, proj, snapshot, archived, calls }
}

test('过期 + purgePending + 非 live：按 purge 语义删会话目录、元数据与条目', async (t) => {
  const host = setup(t, { live: false })
  const entries = await listTrash(host.ctx, { purgeExpired: true })
  assert.deepEqual(entries, [], '过期条目已清理，不再列出')
  assert.equal(fs.existsSync(host.sessionDir), false, '会话目录必须按 purge 语义删除')
  assert.equal(fs.existsSync(host.entryRoot), false, '回收站条目必须删除')
  assert.equal(host.proj.has(SID), false, '投影行必须清掉')
  assert.deepEqual(host.snapshot.sessionIds, [OTHER], 'registry 成员必须摘掉（走 detachSession）')
  assert.deepEqual([...host.archived], [], 'archive 集合必须清掉')
})

test('过期 + purgePending + 仍 live：保留条目与 purgePending 指令，不丢永久删除意图', async (t) => {
  const host = setup(t, { live: true })
  const entries = await listTrash(host.ctx, { purgeExpired: true })
  assert.equal(entries.length, 1, '仍 live 时条目必须继续可见（不能静默消失）')
  assert.equal(entries[0].trashId, TRASH_ID)
  assert.equal(entries[0].purgePending, true, '列表仍标记 purgePending')
  assert.equal(fs.existsSync(host.entryRoot), true, '条目目录与清单必须保留')
  assert.equal(fs.existsSync(path.join(host.sessionDir, 'session.v4.jsonl.zstd')), true, '不得删除宿主仍加载的会话文件')
  assert.equal(host.proj.has(SID), true, '元数据不得提前清理')
  assert.equal(host.archived.has(SID), true, 'archive 状态保持不变')
  const manifest = JSON.parse(fs.readFileSync(path.join(host.entryRoot, 'manifest.json'), 'utf8'))
  assert.equal(manifest.purgePending, true, 'purgePending 标记不得丢')
})

test('过期 + 普通 pending-move（无 purgePending）：保持旧语义，只清条目不碰会话目录', async (t) => {
  const host = setup(t, { live: false, purgePending: false })
  const entries = await listTrash(host.ctx, { purgeExpired: true })
  assert.deepEqual(entries, [])
  assert.equal(fs.existsSync(host.entryRoot), false, '条目已清理')
  assert.equal(fs.existsSync(host.sessionDir), true, '未标 purgePending 的 pending-move 不得删会话文件')
  assert.equal(host.proj.has(SID), true, '元数据不得被清（会话仍可见可恢复）')
})
