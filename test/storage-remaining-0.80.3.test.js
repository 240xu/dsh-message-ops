/**
 * 0.80.3 收尾 · 存储/回收站/管理端剩余边界。
 *
 * 覆盖：
 *   1. purge 运行期根失败 / 根降级时，已永久删除的子代理必须如实报告；
 *   2. 批量 purge 根失败时根行也要点名已被永久删除的子代理；
 *   3. 旧版 pending-move 清单（无 dirs）仍可被 purge / sweep 清理，而不是永远 409/保留；
 *   4. 管理端永久删除：根 live 不可摘除时子代理零改动；detach 后 0.4 预留瞬时
 *      占用（自身 writer 关闭竞态）有界重试；根后续失败报告已永久删除的子代理。
 *
 * 隔离目录前缀固定 `iso-stor4-*`；不触碰真实 host / profile / 会话。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { encodeSessionFile } = await import('../src/session-file.js')
const { purgeSessionDirect, purgeTrash, sweepDeferredPurges, trashRoot } = await import('../src/session-trash.js')
const { deleteSessionsBatch } = await import('../src/session-batch.js')
const { deleteSession: managerDeleteSession } = await import('../src/merged/manager/delete-core.js')
const { resetCapturedServicesForTests: resetManagerCaptured } = await import('../src/merged/manager/session-data.js')

const BASE = 1799000000000

function tempHome(t) {
  const home = fs.realpathSync(makeTempDir('iso-stor4-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  return home
}

function events(title = '会话标题') {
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
      { type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/iso-stor4', isSeeded: false, delegationDepth: 0, ...header },
      events(title),
    ),
  )
  return dir
}

const bare = id => (id.startsWith('session-') ? id.slice('session-'.length) : id)
const norm = id => bare(String(id))

/** 共享的 trash/trash-batch ctx（可按需注入 live / flush 钩子 / 元数据表）。 */
function makeTrashCtx({ live = [], detachMode = 'works', onFlush = null, onUnarchiveReject = false } = {}) {
  const liveById = new Map()
  const store = new Map()
  for (const entry of live) {
    liveById.set(norm(entry.id), entry.session || { id: entry.id, header: { id: entry.id } })
    if (detachMode !== 'none') {
      const key = entry.id
      store.set(key, { id: key, session: liveById.get(norm(key)) })
      store.set(bare(key), { id: key, session: liveById.get(norm(key)) })
    }
  }
  const sessions = {
    get: id => liveById.get(norm(id)),
    flush: async session => {
      if (onFlush) await onFlush(session)
      return true
    },
    list: () => [...liveById.values()],
  }
  if (detachMode !== 'none') {
    const storeView = {
      get: id => store.get(id),
      delete: id => store.delete(id),
    }
    // detachMode='no-delete' 模拟「detachEntered 抛错且 store 无 delete 兜底」。
    if (detachMode === 'no-delete') {
      sessions.store = { get: id => store.get(id) }
      sessions.detachEntered = () => {
        throw new Error('detach failed')
      }
    } else if (detachMode === 'throws') {
      sessions.store = storeView
      sessions.detachEntered = () => {
        throw new Error('detach failed')
      }
    } else {
      sessions.store = storeView
      sessions.detachEntered = entry => {
        store.delete(entry.id)
        store.delete(bare(entry.id))
      }
    }
  }
  const archived = new Set()
  const registry = {
    get archivedSessionIds() {
      return [...archived]
    },
    get pinnedSessionIds() {
      return []
    },
    async archiveSession(id) {
      archived.add(id)
    },
    async unarchiveSession(id) {
      if (onUnarchiveReject) throw new Error('unarchive refused')
      archived.delete(id)
    },
    async unpinSession() {},
    requireState: () => ({ archivedSessionIds: [...archived], pinnedSessionIds: [] }),
    list: () => [],
    get: () => undefined,
  }
  const services = {
    sessions,
    agents: { get: () => undefined },
    workspaceRegistry: registry,
  }
  const ctx = { get: name => services[name], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} }
  return { ctx, services, store }
}

/** 最小宿主元数据 ctx（投影表 + registry），让 purgeHostMetadata 不产生警告。 */
function makeMetaCtx(sid) {
  const projRows = new Map([[sid, { sessionId: sid }]])
  const table = {
    get: key => projRows.get(key),
    delete: async key => {
      projRows.delete(key)
    },
    entries: () => projRows.entries(),
  }
  const registry = {
    list: () => [],
    get: undefined,
    requireState: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }),
    unarchiveSession: async () => {},
    unpinSession: async () => {},
  }
  const services = {
    sessions: { get: () => undefined, list: () => [] },
    agents: { get: () => undefined },
    storageDomain: { get: name => (name === 'session_projcache' ? { table: () => table } : undefined) },
    workspaceRegistry: registry,
  }
  return {
    ctx: { get: name => services[name], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} },
    projRows,
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}

// ---------------------------------------------------------------------------
// 1 · purge：根运行期失败/降级时如实报告已永久删除的子代理
// ---------------------------------------------------------------------------

test('purge：根运行期 rm 失败时，错误必须点名此前已永久删除的子代理', async t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return
  const home = tempHome(t)
  const P = 'session-aa010000-0000-4000-8000-000000000001'
  const C = 'session-aa010000-0000-4000-8000-000000000002'
  const slugDir = path.join(home, 'sessions', 'proj')
  seedSession(home, P, { title: '根会话' })
  const childDir = seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  const env = makeTrashCtx({
    live: [{ id: P }],
    onFlush: () => {
      fs.chmodSync(slugDir, 0o555)
    },
  })
  try {
    await assert.rejects(
      () => purgeSessionDirect(env.ctx, P, '根会话'),
      err =>
        err.status === 500 &&
        err.message.includes(C) &&
        /permanently removed|previously purged/i.test(err.message),
      '根 rm 失败必须说明子代理已被永久删除（不可逆）',
    )
    assert.equal(fs.existsSync(childDir), false, '子代理确实已被永久删除（不可逆）')
    assert.equal(fs.existsSync(path.join(slugDir, P)), true, '根目录仍留在磁盘上')
  } finally {
    fs.chmodSync(slugDir, 0o755)
  }
})

test('purge：预检通过后根 detach 运行期失败降级，warning 必须点名已永久删除的子代理', async t => {
  const home = tempHome(t)
  const P = 'session-aa010000-0000-4000-8000-000000000011'
  const C = 'session-aa010000-0000-4000-8000-000000000012'
  seedSession(home, P, { title: '根会话' })
  const childDir = seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  const env = makeTrashCtx({ live: [{ id: P }], detachMode: 'no-delete' })

  const out = await purgeSessionDirect(env.ctx, P, '根会话')
  assert.equal(out.ok, true)
  assert.equal(out.degraded, 'detach-unavailable')
  assert.equal(fs.existsSync(childDir), false, '子代理已被永久删除（不可逆）')
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', P)), true, '根目录仍在')
  const joined = (out.warnings || []).join('\n')
  assert.ok(joined.includes(C), 'warning 必须点名已永久删除的子代理: ' + joined)
  assert.match(joined, /permanently removed|previously purged/i)
})

test('batch purge：根失败时根行错误必须点名已永久删除的子代理', async t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return
  const home = tempHome(t)
  const P = 'session-aa010000-0000-4000-8000-000000000021'
  const C = 'session-aa010000-0000-4000-8000-000000000022'
  const slugDir = path.join(home, 'sessions', 'proj')
  seedSession(home, P, { title: '根会话' })
  const childDir = seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  const env = makeTrashCtx({
    live: [{ id: P }],
    onFlush: () => {
      fs.chmodSync(slugDir, 0o555)
    },
  })
  try {
    const out = await deleteSessionsBatch(env.ctx, { items: [{ sessionId: P, expectedTitle: '根会话' }], mode: 'purge' })
    const rootRow = out.results.find(r => r.sessionId === P && r.role === 'root' && r.ok === false)
    assert.ok(rootRow, '根行必须失败')
    assert.ok(rootRow.error.includes(C), '根行错误必须点名已永久删除的子代理: ' + rootRow.error)
    assert.match(rootRow.error, /permanently removed|previously purged/i)
    assert.equal(out.summary.deleted, 0)
    assert.equal(out.summary.failed, 1)
    assert.equal(out.summary.cascaded, 1, '子代理确已被级联删除')
    assert.equal(fs.existsSync(childDir), false)
    assert.equal(fs.existsSync(path.join(slugDir, P)), true)
  } finally {
    fs.chmodSync(slugDir, 0o755)
  }
})

// ---------------------------------------------------------------------------
// 2 · 旧版 pending-move 清单（省略 dirs）仍可 purge / sweep
// ---------------------------------------------------------------------------

function writeLegacyPendingEntry(home, trashId, sid, { purgePending = false } = {}) {
  const sessionDir = seedSession(home, sid, { title: '延后删除会话' })
  const entry = path.join(trashRoot(), trashId)
  fs.mkdirSync(entry, { recursive: true })
  writeJson(path.join(entry, 'manifest.json'), {
    version: 1,
    trashId,
    sessionId: sid,
    title: '延后删除会话',
    state: 'pending-move',
    mode: 'archive',
    deletedAt: Date.now() - 60_000,
    expiresAt: Date.now() - 60_000,
    ...(purgePending ? { purgePending: true, purgePendingAt: Date.now() - 30_000 } : {}),
  })
  return { sessionDir, entry }
}

test('legacy pending-move（缺 dirs）：非 live 时 purge 仍能删掉会话目录与条目', async t => {
  const home = tempHome(t)
  const SID = 'session-aa020000-0000-4000-8000-000000000001'
  const trashId = `${Date.now()}-abcdef21`
  const { sessionDir, entry } = writeLegacyPendingEntry(home, trashId, SID)
  const { ctx } = makeMetaCtx(SID)

  const out = await purgeTrash(ctx, trashId)
  assert.equal(out.ok, true)
  assert.equal(fs.existsSync(sessionDir), false, 'pending-move 的会话文件必须被删除')
  assert.equal(fs.existsSync(entry), false, '回收站条目必须被删除')
})

test('legacy pending-move（缺 dirs）+ purgePending：重启 sweep 完成删除', async t => {
  const home = tempHome(t)
  const SID = 'session-aa020000-0000-4000-8000-000000000002'
  const trashId = `${Date.now()}-abcdef22`
  const { sessionDir, entry } = writeLegacyPendingEntry(home, trashId, SID, { purgePending: true })
  const { ctx } = makeMetaCtx(SID)

  const out = await sweepDeferredPurges(ctx)
  assert.deepEqual(out.swept, [trashId])
  assert.equal(fs.existsSync(sessionDir), false)
  assert.equal(fs.existsSync(entry), false)
})

// ---------------------------------------------------------------------------
// 3 · 管理端永久删除：根预检 / 0.4 预留瞬时冲突重试 / 部分失败报告
// ---------------------------------------------------------------------------

function makeManagerCtx({ liveId = null, detachMode = 'works', persistence = undefined, onFlush = null } = {}) {
  let session
  const liveEntry = { id: liveId || 'live', session: null }
  const sessions = {
    get: () => (liveId ? session : undefined),
    flush: async () => {
      if (onFlush) await onFlush()
      return true
    },
    list: () => [],
  }
  if (liveId) {
    session = { id: liveId, header: { id: liveId } }
    liveEntry.session = session
    sessions.get = id => (norm(id) === norm(liveId) && liveEntry.session ? session : undefined)
    if (detachMode !== 'none') {
      sessions.liveEntryFor = () => liveEntry
      sessions.detachEntered = () => {
        if (detachMode === 'throws') throw new Error('detach failed')
        liveEntry.session = null
      }
    }
  }
  const services = {
    sessions,
    agents: { get: () => undefined },
    sessionPersistence: persistence || { list: async () => [], stat: async () => undefined },
    workspaceRegistry: {
      list: () => [],
      requireState: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }),
      unarchiveSession: async () => {},
      unpinSession: async () => {},
    },
  }
  return {
    ctx: { get: name => services[name], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} },
    services,
  }
}

test('manager delete：根 live 不可摘除时不得先永久删掉子代理', async t => {
  const home = tempHome(t)
  const P = 'session-aa030000-0000-4000-8000-000000000001'
  const C = 'session-aa030000-0000-4000-8000-000000000002'
  const rootDir = seedSession(home, P, { title: '根会话' })
  const childDir = seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  resetManagerCaptured()
  const { ctx } = makeManagerCtx({ liveId: P, detachMode: 'none' })

  const out = await managerDeleteSession(ctx, P)
  assert.equal(out.degraded, 'detach-unavailable')
  assert.equal(fs.existsSync(rootDir), true, '根目录保留')
  assert.equal(fs.existsSync(childDir), true, '根不可摘除时子代理必须零改动')
  assert.equal((out.cascaded || []).includes(C), false, '不得声称已级联删除')
})

test('manager delete：0.4 detach 后自身 writer 关闭的瞬时 SessionAlreadyOwnedError 必须重试成功', async t => {
  const home = tempHome(t)
  const P = 'session-aa030000-0000-4000-8000-000000000011'
  const rootDir = seedSession(home, P, { title: '根会话' })
  resetManagerCaptured()
  let writerHeld = true
  const persistence = {
    list: async () => [],
    stat: async () => undefined,
    reserveDeletion: async () => {
      if (writerHeld) {
        const error = new Error('session is already owned by an active write handle')
        error.name = 'SessionAlreadyOwnedError'
        throw error
      }
      return {
        delete: async () => {
          fs.rmSync(rootDir, { recursive: true, force: true })
        },
        release: async () => {},
      }
    },
  }
  const { ctx } = makeManagerCtx({ liveId: P, detachMode: 'works', persistence })
  ctx.get('sessions').detachEntered = () => {
    // 模拟 0.4 SessionStore.detachEntered → session/disposed → writer.close() 异步释放。
    setTimeout(() => {
      writerHeld = false
    }, 15)
  }

  const out = await managerDeleteSession(ctx, P)
  assert.equal(out.detached, true)
  assert.equal(out.dirRemoved, true)
  assert.equal(fs.existsSync(rootDir), false, '瞬时占用释放后删除必须完成')
})

test('manager delete：子代理已永久删除后根失败，错误必须点名子代理', async t => {
  const home = tempHome(t)
  const P = 'session-aa030000-0000-4000-8000-000000000021'
  const C = 'session-aa030000-0000-4000-8000-000000000022'
  seedSession(home, P, { title: '根会话' })
  const childDir = seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  resetManagerCaptured()
  const persistence = {
    list: async () => [],
    stat: async () => undefined,
    reserveDeletion: async id => {
      if (norm(id) === norm(P)) throw new Error('root locked by another writer')
      return {
        delete: async () => {},
        release: async () => {},
      }
    },
  }
  const { ctx } = makeManagerCtx({ persistence })

  await assert.rejects(
    () => managerDeleteSession(ctx, P),
    err => err instanceof Error && err.message.includes(C) && /permanently (removed|deleted)|previously deleted/i.test(err.message),
    '根失败错误必须报告已被永久删除的子代理',
  )
  assert.equal(fs.existsSync(childDir), false, '子代理确已被永久删除（不可逆）')
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', P)), true, '根目录仍在')
})
