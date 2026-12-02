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
import { constants, zstdCompressSync } from 'node:zlib'
import path from 'node:path'

const sessionFile = await import('../src/session-file.js')
const { OpsError, sessionIdVariants, sessionsRoot } = sessionFile
const {
  deleteSessionToTrash,
  listTrash,
  restoreTrash,
  purgeTrash,
  trashRoot,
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
  // 真机宿主语义：unarchiveSession 对不在 archived 集合里的 id 是**静默 no-op**
  // （不抛错、也不清集合）。0.35.5 起由 unarchiveByVariant 选对拼写并校验结果。
  const canonicalId = SID.replace(/^session-/, '')
  const registry = {
    async archiveSession(id) {
      if (archiveFails) throw new Error('activity still running')
      calls.archive.push(id)
      global.archivedSessionIds.push(id)
      global.pinnedSessionIds = global.pinnedSessionIds.filter(x => x !== id)
    },
    async unarchiveSession(id) {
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

test('live 会话的 pending-move：purge 改为延后删除（不能现在删宿主仍在用的文件）', async (t) => {
  const { ctx } = setup(t, { live: true })
  const { trashId } = await deleteSessionToTrash(ctx, SID, '会话标题')
  const result = await purgeTrash(ctx, trashId)
  assert.equal(result.ok, true)
  assert.equal(result.deferred, true, '宿主仍加载时不得立即删文件，只能延后')
  const manifest = JSON.parse(fs.readFileSync(path.join(trashRoot(), trashId, 'manifest.json'), 'utf8'))
  assert.equal(manifest.purgePending, true)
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


test('unarchive 两种拼写都被拒 → restore 明确失败（不得静默 200）', async (t) => {
  const { ctx, global } = setup(t, { live: true, unarchiveRejects: true })
  const { trashId } = await deleteSessionToTrash(ctx, SID, '会话标题')
  // 0.57.0（error-surface）：状态码从 500 改成 409 ——
  //  - 500 会被路由层脱敏成「internal error (details in the dsh server log)」，
  //    用户既看不到「会话其实还在 archived 集合里」，也没有「重启宿主」这条下一步；
  //  - 宿主拒绝 unarchive 是**状态冲突**（会话仍被宿主记为 archived），与姊妹路径
  //    archive 失败（409 + 指引）必须同码同风格；
  //  - 旧断言 `status === 500` 锁的正是这个不可操作的旧行为。
  await assert.rejects(
    () => restoreTrash(ctx, trashId),
    e =>
      e instanceof OpsError &&
      e.status === 409 &&
      /unarchive failed/.test(e.message) &&
      /still hidden from the sidebar/.test(e.message) &&
      /restart the dsh host/.test(e.message),
  )
  assert.equal(global.archivedSessionIds.includes(SID), true, '失败后不能假装已归档')
})

test('未打开／无标题会话：删除与回收站标题退回「首条用户消息」', async (t) => {
  // 真机 P3：宿主对未打开会话懒加载标题，投影行缺失 → manifest title=null →
  // 面板显示「Untitled session」。0.37.5 用首条 source.kind==='user' 的消息兜底。
  const { ctx, dir } = setup(t)
  const { encodeSessionFile } = await import('../src/session-file.js')
  const SID2 = 'session-77777777-8888-4999-8aaa-bbbbbbbbbbbb'
  const dir2 = path.join(sessionsRoot(), '--tmp-project--', SID2)
  fs.mkdirSync(dir2, { recursive: true })
  const ev = (seq, type, data) => ({ type, seq, time: 1 + seq, data })
  fs.writeFileSync(
    path.join(dir2, 'session.v4.jsonl.zstd'),
    sessionFile.encodeSessionFile({ type: 'session', version: 4, id: SID2, createdAt: 1, cwd: '/tmp/project', delegationDepth: 0 }, [
      ev(0, 'user/message', { id: 'u1', source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text: '第一句话就是标题候选' }] } }),
    ]),
  )
  const out = await deleteSessionToTrash(ctx, SID2, '第一句话就是标题候选')
  assert.equal(out.ok, true, '确认标题应为首条用户消息')
  const entries = await listTrash(ctx)
  const hit = entries.find(e => e.sessionId === SID2)
  assert.equal(hit.title, '第一句话就是标题候选', '回收站条目不得是 null')
  void dir
  await restoreTrash(ctx, hit.trashId)
})

test('标题兜底只读前缀：大日志不得全量解压（0.39.2）', () => {
  // 审计实测：131MB / 46480 事件会话全量读要 +15–35s。兜底只需首条用户消息，
  // 而它总在头几帧 —— readSessionPrefix 命中即停，并用 framesRead 自证「没读全」。
  const { readSessionPrefix } = sessionFile
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-prefix-'))
  const dir = path.join(home, 'sessions', '--tmp-project--', 'session-99999999-9999-4999-8999-999999999999')
  fs.mkdirSync(dir, { recursive: true })
  const ev = (seq, type, data) => ({ type, seq, time: 1 + seq, data })
  const events = [ev(0, 'user/message', { id: 'u1', source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text: '首条用户消息就是标题' }] } })]
  for (let i = 1; i < 1200; i++) events.push(ev(i, 'assistant/message', { turn: i, step: 1, message: { id: 'a' + i, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '填充 ' + i }] } }))
  // 真机日志是**逐批追加多帧**（diskAppend 每批一个 zstd 帧）；encodeSessionFile 只写
  // 「header 帧 + 单个 body 帧」，所以这里手动按 40 条一批切帧来验证「读前缀会提前停」。
  const frame = text => zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  const chunks = [frame(JSON.stringify({ type: 'session', version: 4, id: 'session-99999999-9999-4999-8999-999999999999', createdAt: 1 }) + '\n')]
  for (let i = 0; i < events.length; i += 40) {
    chunks.push(frame(events.slice(i, i + 40).map(e => JSON.stringify(e)).join('\n') + '\n'))
  }
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(chunks))
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const all = sessionFile.readSessionFile(file)
  const prefix = readSessionPrefix(file, { maxFrames: 4 })
  assert.ok(all.events.length >= 1200, '全量读能看到全部事件')
  assert.ok(prefix.events.length < all.events.length, '前缀读必须少于全量')
  assert.ok(prefix.framesRead <= 4, '不得解压超过 maxFrames 帧')
  const firstUser = sessionFile.listMessages(prefix.events).find(m => m.type === 'user/message')
  assert.equal(firstUser && firstUser.snippet, '首条用户消息就是标题', '首条用户消息在头几帧内必须可取到')
  fs.rmSync(home, { recursive: true, force: true })
})

test('元数据清理失败不再静默：删除/恢复响应带 warnings（srv-audit D15）', async (t) => {
  // 旧实现每个 table.delete/put 各自 try/catch{}：删除会返回 ok:true 但投影行仍在，
  // 用户看到「删了但列表还在」却无法归因。
  const { ctx, dir } = setup(t)
  // 让投影表删除必失败
  const failingTable = {
    get: () => ({ title: 'x' }),
    delete: async () => {
      throw new Error('domain closed')
    },
    put: async () => {
      throw new Error('domain closed')
    },
  }
  const failingCtx = {
    get: name => (name === 'storageDomain' ? { get: () => ({ table: () => failingTable }) } : undefined),
  }
  const out = await deleteSessionToTrash(failingCtx, SID, SID)
  assert.equal(out.ok, true, '会话文件已搬走 → 整体仍算成功')
  assert.ok(Array.isArray(out.warnings) && out.warnings.length > 0, '必须回报元数据失败: ' + JSON.stringify(out.warnings))
  assert.match(String(out.warnings[0]), /projection row/)
  // 恢复同一会话：同样回报（投影行写不回去）
  const entries = await listTrash(ctx)
  const hit = entries.find(e => e.sessionId === SID)
  const restored = await restoreTrash(failingCtx, hit.trashId)
  assert.equal(restored.ok, true)
  assert.ok(Array.isArray(restored.warnings) && restored.warnings.length > 0, '恢复也要回报: ' + JSON.stringify(restored.warnings))
  void dir
})
