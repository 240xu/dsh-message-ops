/**
 * 0.33.11：删除会话走宿主 archive seam（delete-seam 调研结论）。
 *
 * 宿主没有 delete API；archiveSession 才是唯一能让侧栏隐藏 + 当前视图关闭 +
 * 刷新不反弹的官方 seam。live 会话不能搬目录（没有公开 detach API），
 * 删除只 archive 并标记 pending-move，purge 时若仍 live 则 409。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { OpsError, sessionIdVariants, sessionsRoot } = await import('../src/session-file.js')
const {
  deleteSessionToTrash,
  listTrash,
  restoreTrash,
  purgeTrash,
  trashRoot,
  findTrashBySession,
  assertUnarchiveAllowed,
} = await import('../src/session-trash.js')

const SID = 'session-55555555-6666-4777-8888-999999999999'

function setup(t, { live = false, archiveFails = false, unarchiveRejects = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-trash-archive-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const dir = path.join(home, 'sessions', '--tmp-project--', SID)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'fake-frame')

  const proj = new Map([[SID, { rows: { title: { val: '会话标题' } } }]])
  const workspaces = { w1: { path: '/tmp/project', sessionIds: [SID] } }
  const global = { initialized: true, archivedSessionIds: [], pinnedSessionIds: [SID] }
  const calls = { archive: [], unarchive: [], pin: [], workspacePuts: 0, globalSets: 0 }
  // 真机宿主的 unarchiveSession 只接受一种 id 拼写，并且会先触发
  // workspace/session-unarchiving（= assertUnarchiveAllowed）。这里按真实语义模拟：
  // 只有裸 uuid 可识别；插件自己的放行集合必须覆盖全变体（0.35.4 P1）。
  const canonicalId = SID.replace(/^session-/, '')
  const registry = {
    async archiveSession(id) {
      if (archiveFails) throw new Error('activity still running')
      calls.archive.push(id)
      global.archivedSessionIds.push(id)
      global.pinnedSessionIds = global.pinnedSessionIds.filter(x => x !== id)
    },
    async unarchiveSession(id) {
      assertUnarchiveAllowed(id)
      if (unarchiveRejects) throw new Error('injected unarchive failure')
      calls.unarchive.push(id)
      // 真实宿主：不在 archived 集合里的 id 是**静默 no-op**（不抛错）。
      if (!global.archivedSessionIds.includes(id)) return
      global.archivedSessionIds = global.archivedSessionIds.filter(x => x !== id)
    },
    get archivedSessionIds() {
      return [...global.archivedSessionIds]
    },
    async pinSession(id) {
      calls.pin.push(id)
    },
  }
  const projTable = {
    get: k => proj.get(k),
    delete: async k => { proj.delete(k) },
    put: async (k, v) => { proj.set(k, v) },
    entries: () => proj.entries(),
  }
  const wsTable = {
    entries: () => Object.entries(workspaces),
    put: async (k, v) => { calls.workspacePuts++; workspaces[k] = v },
  }
  const sd = {
    get(name) {
      if (name === 'session_projcache') return { table: () => projTable }
      if (name === 'workspace') return { table: () => wsTable, global: { get: () => global, set: async v => { calls.globalSets++; Object.assign(global, v) } } }
      return undefined
    },
  }
  const liveSession = { id: SID }
  const ctx = {
    workspaceRegistry: registry,
    sessions: { get: id => (live && sessionIdVariants(SID).includes(id) ? liveSession : undefined) },
    get(name) {
      if (name === 'storageDomain') return sd
      if (name === 'agents') return { get: () => undefined }
      if (name === 'sessions') return this.sessions
      if (name === 'workspaceRegistry') return registry
      return undefined
    },
  }
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  return { dir, ctx, calls, proj, workspaces, global }
}

test('删除：先 archive 再搬目录，且不再直接写 workspace/global', async (t) => {
  const { dir, ctx, calls, workspaces } = setup(t)
  const out = await deleteSessionToTrash(ctx, SID, '会话标题')
  assert.equal(out.ok, true)
  assert.deepEqual(calls.archive, [SID], '必须先 archive')
  assert.equal(fs.existsSync(dir), false, '非 live 会话搬进 trash')
  assert.equal(calls.workspacePuts, 0, 'archive 模式下不得直接改 workspace membership')
  assert.equal(calls.globalSets, 0, 'archive 模式下不得直接改 global archive/pin')
  assert.deepEqual(workspaces.w1.sessionIds, [SID], 'membership 留给 registry 管理')
})

test('live 会话：只 archive、不搬文件，restore 取消 archive 并恢复 pin', async (t) => {
  const { dir, ctx, calls, global } = setup(t, { live: true })
  const out = await deleteSessionToTrash(ctx, SID, '会话标题')
  assert.equal(out.ok, true)
  assert.equal(out.deferred, true, 'live 会话必须延迟搬移')
  assert.equal(fs.existsSync(dir), true, 'live 时文件必须留在原处')
  assert.deepEqual(calls.archive, [SID])

  const entries = await listTrash(ctx)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].state, 'pending-move')

  const restored = await restoreTrash(ctx, entries[0].trashId)
  assert.equal(restored.ok, true)
  assert.equal(calls.unarchive.includes(SID), true, '必须用 archived 集合里的拼写取消归档')
  assert.equal(global.archivedSessionIds.includes(SID), false, '取消归档必须真正生效')
  assert.deepEqual(calls.pin, [SID], 'archive 会清 pin，恢复时必须补回')
  assert.equal(fs.existsSync(dir), true)
})

test('live 会话的 pending-move：purge 必须 409（不能删宿主仍在用的文件）', async (t) => {
  const { ctx } = setup(t, { live: true })
  const { trashId } = await deleteSessionToTrash(ctx, SID, '会话标题')
  await assert.rejects(() => purgeTrash(ctx, trashId), e => e instanceof OpsError && e.status === 409)
})

test('archive 失败：不得搬文件、不得留下 trash 目录', async (t) => {
  const { dir, ctx } = setup(t, { archiveFails: true })
  await assert.rejects(() => deleteSessionToTrash(ctx, SID, '会话标题'), e => e.status === 409)
  assert.equal(fs.existsSync(dir), true, '源目录必须原封不动')
  assert.deepEqual(listTrashSafe(), [], '不得留下半截 trash 条目')
})

function listTrashSafe() {
  try {
    return fs.readdirSync(trashRoot()).filter(n => /^\d{10,}-[0-9a-f]{8}$/.test(n))
  } catch {
    return []
  }
}

test('archive 模式下 restore：搬回文件 + 恢复投影 + unarchive + pin', async (t) => {
  const { dir, ctx, calls, proj, global } = setup(t)
  const { trashId } = await deleteSessionToTrash(ctx, SID, '会话标题')
  assert.equal(proj.has(SID), false, '投影行随删除移除')
  const out = await restoreTrash(ctx, trashId)
  assert.equal(out.ok, true)
  assert.equal(fs.existsSync(path.join(dir, 'session.v4.jsonl.zstd')), true)
  assert.equal(proj.has(SID), true, '投影行恢复')
  assert.equal(global.archivedSessionIds.includes(SID), false, '取消归档必须真正生效')
  assert.deepEqual(calls.pin, [SID])
  assert.equal(fs.existsSync(path.join(trashRoot(), trashId)), false, 'manifest 清理')
})


test('pending-move（文件还在原处）允许官方 Unarchive，trashed 才拦', async (t) => {
  const { ctx } = setup(t, { live: true })
  await deleteSessionToTrash(ctx, SID, '会话标题')
  assert.deepEqual(findTrashBySession(SID).state, 'pending-move')
  assert.doesNotThrow(() => assertUnarchiveAllowed(SID), '文件未搬走 → 官方 Unarchive 安全')
})

test('官方 Unarchive 不得放出回收站里的会话（插件自己的 restore 放行）', async (t) => {
  const { ctx } = setup(t)
  const { trashId } = await deleteSessionToTrash(ctx, SID, '会话标题')
  assert.deepEqual(findTrashBySession(SID), { trashId, state: 'trashed' })
  assert.throws(() => assertUnarchiveAllowed(SID), e => e instanceof OpsError && e.status === 409)
  // 插件自己的 restore 会临时放行 unarchive，随后清理 manifest
  await restoreTrash(ctx, trashId)
  assert.equal(findTrashBySession(SID), null)
  assert.doesNotThrow(() => assertUnarchiveAllowed(SID))
})


test('unarchive 两种拼写都被拒 → restore 明确失败（不得静默 200）', async (t) => {
  const { ctx, global } = setup(t, { live: true, unarchiveRejects: true })
  const { trashId } = await deleteSessionToTrash(ctx, SID, '会话标题')
  await assert.rejects(
    () => restoreTrash(ctx, trashId),
    e => e instanceof OpsError && e.status === 500 && /unarchive failed/.test(e.message),
  )
  assert.equal(global.archivedSessionIds.includes(SID), true, '失败后不能假装已归档')
})
