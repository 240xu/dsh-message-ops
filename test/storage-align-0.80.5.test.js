/**
 * 0.80.5 · 存储/回收站/管理端对齐与遗留关闭（stor-align）。
 *
 * 覆盖：
 *   1. 批量回收：根失败恢复已入回收站的子代理后，同时被请求的子代理必须按自己的
 *      请求动作重新执行（不再因 checked/deleted 集合被静默 skipped）；
 *   2. buildLineageIndex 扫描上限截断传播到 subagentDescendantsOf 与批量 warning；
 *   3. 畸形 manifest：<project> 段长度/控制字符/NUL 校验；corrupt pending-move 的
 *      purge 走 409 保留条目并说明文件保留，或对无载荷损坏条目给 warning；
 *   4. symlink：回收站条目根/子目录与 sessions 根不被跟随；
 *   5. deleteProducedFile 对 symlink→目录保持 fail-closed（not-a-file）。
 *
 * 隔离目录前缀固定 `iso-stor5-*`；不触碰真实 host / profile / 会话。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { encodeSessionFile } = await import('../src/session-file.js')
const {
  deleteSessionToTrash,
  purgeSessionDirect,
  purgeTrash,
  restoreTrash,
  listTrash,
  trashRoot,
} = await import('../src/session-trash.js')
const { deleteSessionsBatch } = await import('../src/session-batch.js')
const { buildLineageIndex, subagentDescendantsOf, MAX_SCAN_SESSIONS } = await import('../src/session-cascade.js')
const { deleteProducedFile, deleteSession: managerDeleteSession } = await import('../src/merged/manager/delete-core.js')
const { resetCapturedServicesForTests: resetManagerCaptured } = await import('../src/merged/manager/session-data.js')

const BASE = 1799000000000

function tempHome(t) {
  const home = fs.realpathSync(makeTempDir('iso-stor5-home-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  return home
}

function tempDir(t, prefix = 'iso-stor5-dir-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function sessionEvents(title = '会话标题') {
  return [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    { type: 'system/message', seq: 2, time: BASE + 2, data: { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 's' }] } }, surfaceOp: 'append' },
    { type: 'user/message', seq: 3, time: BASE + 3, data: { turn: 1, step: 1, message: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] } }, surfaceOp: 'append' },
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
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/iso-stor5', isSeeded: false, delegationDepth: 0, ...header }, sessionEvents(title)),
  )
  return dir
}

function makeCtx() {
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
      archived.delete(id)
    },
    async unpinSession() {},
    requireState: () => ({ archivedSessionIds: [...archived], pinnedSessionIds: [] }),
    list: () => [],
    get: () => undefined,
  }
  const services = {
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    workspaceRegistry: registry,
  }
  return { get: name => services[name], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}

function writePendingManifest(entry, trashId, sid, rel) {
  writeJson(path.join(entry, 'manifest.json'), {
    version: 1,
    trashId,
    sessionId: sid,
    title: '延后删除会话',
    state: 'pending-move',
    mode: 'archive',
    deletedAt: Date.now() - 60_000,
    expiresAt: Date.now() - 60_000,
    dirs: [{ rel, originalSlug: 'proj', originalName: sid }],
  })
}

// ---------------------------------------------------------------------------
// 1 · 批量回收：根失败恢复子代理后，请求子代理重新执行
// ---------------------------------------------------------------------------

test('batch：根失败恢复子代理后，同时请求的子代理按自己的请求独立删除（不 skipped）', async t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return
  const home = tempHome(t)
  const P = 'session-a8000000-0000-4000-8000-000000000001'
  const C = 'session-a8000000-0000-4000-8000-000000000002'
  seedSession(home, P, { slug: 'rootproj', title: '根会话' })
  seedSession(home, C, { slug: 'childproj', title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  const rootSlugDir = path.join(home, 'sessions', 'rootproj')
  fs.chmodSync(rootSlugDir, 0o555)
  const ctx = makeCtx()
  let out
  try {
    out = await deleteSessionsBatch(ctx, {
      items: [
        { sessionId: P, expectedTitle: '根会话' },
        { sessionId: C, expectedTitle: '子代理' },
      ],
    })
  } finally {
    fs.chmodSync(rootSlugDir, 0o755)
  }
  assert.equal(out.summary.total, 2)
  assert.equal(out.summary.failed, 1, '根搬移失败计一次 failed')
  assert.equal(out.summary.deleted, 1, '请求子代理按其请求删除成功')
  assert.equal(out.summary.skipped, 0, '已恢复的请求子项不得再被计成 skipped')
  assert.equal(out.summary.degraded, 0)
  assert.equal(out.summary.deleted + out.summary.failed + out.summary.skipped + out.summary.degraded, out.summary.total)
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'rootproj', P)), true, '根保留')
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'childproj', C)), false, '子代理独立删除成功')
  const finalChildRow = out.results.find(r => r.sessionId === C && r.role === 'root')
  assert.ok(finalChildRow && finalChildRow.ok === true && finalChildRow.mode === 'trash', '必须产生子代理自己的请求结果行')
  const entries = await listTrash(ctx)
  assert.ok(entries.some(e => e.sessionId === C), '子代理独立进入回收站')
})

test('batch：根失败恢复子代理后，请求子代理标题不符按自身失败如实报告（不 skipped）', async t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return
  const home = tempHome(t)
  const P = 'session-a8000000-0000-4000-8000-000000000011'
  const C = 'session-a8000000-0000-4000-8000-000000000012'
  seedSession(home, P, { slug: 'rootproj', title: '根会话' })
  seedSession(home, C, { slug: 'childproj', title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  const rootSlugDir = path.join(home, 'sessions', 'rootproj')
  fs.chmodSync(rootSlugDir, 0o555)
  let out
  try {
    out = await deleteSessionsBatch(makeCtx(), {
      items: [
        { sessionId: P, expectedTitle: '根会话' },
        { sessionId: C, expectedTitle: '错误标题' },
      ],
    })
  } finally {
    fs.chmodSync(rootSlugDir, 0o755)
  }
  assert.equal(out.summary.total, 2)
  assert.equal(out.summary.failed, 2, '根失败 + 子代理自身标题校验失败')
  assert.equal(out.summary.deleted, 0)
  assert.equal(out.summary.skipped, 0)
  assert.equal(out.summary.deleted + out.summary.failed + out.summary.skipped + out.summary.degraded, out.summary.total)
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'childproj', C)), true, '子代理被恢复且独立请求失败后仍在磁盘')
  const childFail = out.results.find(r => r.sessionId === C && r.role === 'root')
  assert.ok(childFail && childFail.ok === false && childFail.status === 400, '子代理必须留下自身的失败结果行')
})

// ---------------------------------------------------------------------------
// 2 · 谱系扫描上限截断传播
// ---------------------------------------------------------------------------

test('cascade：扫描上限截断进入 index.truncated 与批量 warning lineage-depth-truncated', async t => {
  const home = tempHome(t)
  const P = 'session-a9000000-0000-4000-8000-000000000001'
  const C = 'session-a9000000-0000-4000-8000-000000000002'
  seedSession(home, P, { title: '根会话' })
  seedSession(home, C, { title: '子代理', header: { parentSession: P, origin: 'subagent', delegationDepth: 1 } })
  assert.equal(MAX_SCAN_SESSIONS, 5000, '默认上限保持不变')

  const index = buildLineageIndex({ root: path.join(home, 'sessions'), maxSessions: 1 })
  assert.equal(index.truncated, true, '达到扫描上限必须标记 truncated')
  assert.equal(index.scanned, 1)
  assert.equal(subagentDescendantsOf(index, P).truncated, true, '谱系查询必须继承索引截断标记')

  const out = await deleteSessionsBatch(makeCtx(), { items: [{ sessionId: P, expectedTitle: '根会话' }] }, { maxSessions: 1 })
  assert.ok(
    out.results.some(r => r.kind === 'warning' && r.warning === 'lineage-depth-truncated'),
    '批量结果必须发出 lineage-depth-truncated warning',
  )
  assert.equal(out.summary.total, 1)
  assert.equal(out.summary.deleted + out.summary.failed + out.summary.skipped + out.summary.degraded, 1)
})

// ---------------------------------------------------------------------------
// 3a · 畸形 manifest：<project> 段校验 + corrupt pending-move
// ---------------------------------------------------------------------------

test('manifest：<project> 含 NUL/控制字符/超长时判定 corrupt，pending-move purge 走 409 并保留条目', async t => {
  const home = tempHome(t)
  const ctx = { get: () => undefined }
  const cases = [
    ['NUL', 'proj\u0000evil'],
    ['control', 'proj\u0007evil'],
    ['overlong', 'x'.repeat(256)],
  ]
  let seq = 0
  for (const [label, project] of cases) {
    seq += 1
    const sid = `session-aa500000-0000-4000-8000-${String(seq).padStart(12, '0')}`
    const trashId = `${Date.now()}-ba5e000${seq}`
    const sessionDir = seedSession(home, sid, { title: '延后删除会话' })
    const entry = path.join(trashRoot(), trashId)
    fs.mkdirSync(entry, { recursive: true })
    writePendingManifest(entry, trashId, sid, path.join(project, sid))

    const entries = await listTrash(ctx)
    const listed = entries.find(e => e.trashId === trashId)
    assert.ok(listed, `${label}: 条目必须可见`)
    assert.equal(listed.corrupt, true, `${label}: 畸形 project 必须判定 corrupt`)
    assert.equal(listed.state, 'corrupt')

    await assert.rejects(
      () => restoreTrash(ctx, trashId),
      err => err.status === 409 && /trash entry is corrupt/.test(err.message),
      `${label}: restore 必须 409 而不是跟随畸形路径`,
    )
    await assert.rejects(
      () => purgeTrash(ctx, trashId),
      err => err.status === 409 && /trash entry is corrupt/.test(err.message) && /session files/.test(err.message) && /in place|retained/i.test(err.message),
      `${label}: pending-move purge 必须 409 并说明文件保留（不再是 500）`,
    )
    assert.equal(fs.existsSync(entry), true, `${label}: corrupt pending-move 条目必须保留`)
    assert.equal(fs.existsSync(path.join(sessionDir, 'session.v4.jsonl.zstd')), true, `${label}: 会话文件必须保留`)
  }
})

test('manifest：无可解析清单且无载荷的损坏 pending-move 条目 purge 时在 warnings 说明文件保留', async t => {
  const home = tempHome(t)
  const sid = 'session-aa500000-0000-4000-8000-000000000101'
  const trashId = `${Date.now()}-ba5e0101`
  const sessionDir = seedSession(home, sid, { title: '延后删除会话' })
  const entry = path.join(trashRoot(), trashId)
  fs.mkdirSync(entry, { recursive: true })
  fs.writeFileSync(path.join(entry, 'manifest.json'), '{broken')

  const out = await purgeTrash({ get: () => undefined }, trashId)
  assert.equal(out.ok, true)
  assert.equal(out.corrupt, true)
  assert.equal(fs.existsSync(entry), false, '无可定位清单的损坏条目仍可按 id 清理')
  assert.equal(fs.existsSync(path.join(sessionDir, 'session.v4.jsonl.zstd')), true, 'sessions/ 文件必须保留')
  const joined = (out.warnings || []).join('\n')
  assert.match(joined, /(session files|sessions directory|payload).*(left in place|retained)|(left in place|retained).*(session files|sessions directory|payload)/i, '必须说明 sessions/ 文件为何保留: ' + joined)
})

// ---------------------------------------------------------------------------
// 4 · symlink：回收站条目根/子目录与 sessions 根不被跟随
// ---------------------------------------------------------------------------

test('symlink：回收站条目根是 symlink 时 list/restore/purge 均拒绝且不跟随', async t => {
  const home = tempHome(t)
  const sid = 'session-aa600000-0000-4000-8000-000000000001'
  const trashId = `${Date.now()}-ba6e0001`
  const outside = tempDir(t, 'iso-stor5-out-')
  const realEntry = path.join(outside, 'real-entry')
  writeJson(path.join(realEntry, 'manifest.json'), {
    version: 1,
    trashId,
    sessionId: sid,
    title: '会话标题',
    state: 'trashed',
    deletedAt: Date.now(),
    expiresAt: Date.now() + 1000,
    dirs: [{ rel: path.join('proj', sid), originalSlug: 'proj', originalName: sid }],
  })
  const payload = path.join(realEntry, 'data', 'proj', sid)
  fs.mkdirSync(payload, { recursive: true })
  fs.writeFileSync(
    path.join(payload, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/iso-stor5', delegationDepth: 0 }, sessionEvents()),
  )
  fs.mkdirSync(trashRoot(), { recursive: true })
  const link = path.join(trashRoot(), trashId)
  fs.symlinkSync(realEntry, link, 'dir')
  const ctx = makeCtx()

  const listed = await listTrash(ctx)
  assert.equal(listed.some(e => e.trashId === trashId), false, 'symlink 回收站条目不得被列出')
  await assert.rejects(() => restoreTrash(ctx, trashId), err => err.status === 404, 'restore 不得跟随 symlink 条目根')
  await assert.rejects(() => purgeTrash(ctx, trashId), err => err.status === 404, 'purge 不得跟随 symlink 条目根')
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'symlink 本身不得被删')
  assert.equal(fs.existsSync(path.join(payload, 'session.v4.jsonl.zstd')), true, '外部载荷必须完好')
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', sid)), false, '不得把外部载荷搬入 sessions/')
})

test('symlink：回收站条目内 data/project 子目录是 symlink 时 restore 拒绝且不搬动载荷', async t => {
  const home = tempHome(t)
  const sid = 'session-aa600000-0000-4000-8000-000000000002'
  const trashId = `${Date.now()}-ba6e0002`
  const entry = path.join(trashRoot(), trashId)
  writeJson(path.join(entry, 'manifest.json'), {
    version: 1,
    trashId,
    sessionId: sid,
    title: '会话标题',
    state: 'trashed',
    deletedAt: Date.now(),
    expiresAt: Date.now() + 1000,
    dirs: [{ rel: path.join('proj', sid), originalSlug: 'proj', originalName: sid }],
  })
  const outside = tempDir(t, 'iso-stor5-out-')
  const realSlug = path.join(outside, 'slug')
  const payload = path.join(realSlug, sid)
  fs.mkdirSync(payload, { recursive: true })
  fs.writeFileSync(
    path.join(payload, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/iso-stor5', delegationDepth: 0 }, sessionEvents()),
  )
  fs.mkdirSync(path.join(entry, 'data'), { recursive: true })
  fs.symlinkSync(realSlug, path.join(entry, 'data', 'proj'), 'dir')

  await assert.rejects(
    () => restoreTrash(makeCtx(), trashId),
    err => err.status === 409 && /corrupt/i.test(err.message),
    'symlink 载荷子目录必须拒绝恢复',
  )
  assert.equal(fs.existsSync(path.join(payload, 'session.v4.jsonl.zstd')), true, '外部载荷必须完好')
  assert.equal(fs.existsSync(entry), true, '回收站条目保留')
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', sid)), false, '不得恢复出会话目录')
})

test('symlink：sessions 根是 symlink 时 findAllSessionDirs/回收站/管理端均不跟随', async t => {
  const home = tempHome(t)
  const sid = 'session-aa600000-0000-4000-8000-000000000003'
  const outside = tempDir(t, 'iso-stor5-out-')
  const outsideSession = path.join(outside, 'proj', sid)
  fs.mkdirSync(outsideSession, { recursive: true })
  fs.writeFileSync(
    path.join(outsideSession, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/iso-stor5', delegationDepth: 0 }, sessionEvents()),
  )
  const sessionsLink = path.join(home, 'sessions')
  fs.symlinkSync(outside, sessionsLink, 'dir')
  const ctx = makeCtx()

  await assert.rejects(() => deleteSessionToTrash(ctx, sid, '会话标题'), err => err.status === 404, '回收站删除不得跟随 symlink sessions 根')
  await assert.rejects(() => purgeSessionDirect(ctx, sid, '会话标题'), err => err.status === 404, '永久删除不得跟随 symlink sessions 根')
  resetManagerCaptured()
  await assert.rejects(() => managerDeleteSession(ctx, sid), err => err.status === 404, '管理端删除不得跟随 symlink sessions 根')
  assert.equal(fs.existsSync(path.join(outsideSession, 'session.v4.jsonl.zstd')), true, '外部会话日志必须完好')
  assert.equal(fs.lstatSync(sessionsLink).isSymbolicLink(), true, 'sessions symlink 本身不得被删')
})

// ---------------------------------------------------------------------------
// 5 · deleteProducedFile：symlink → 目录保持 fail-closed（not-a-file）
// ---------------------------------------------------------------------------

function producedFileCtx(workspace, sessionId, filePaths) {
  const events = filePaths.map((filePath, index) => ({
    type: 'tool/call',
    seq: index,
    time: 1,
    data: { name: 'write', arguments: JSON.stringify({ file_path: filePath }) },
  }))
  const liveSession = { header: { id: sessionId, cwd: workspace }, seq: events.length, snapshotEvents: () => events }
  return {
    get(name) {
      if (name === 'sessions') return { get: () => liveSession }
      if (name === 'sessionPersistence') return { stat: async () => undefined, list: async () => [] }
      if (name === 'workspaceRegistry') return { list: () => [{ path: workspace }] }
      return undefined
    },
  }
}

test('deleteProducedFile：symlink → 工作区内目录保持 not-a-file fail-closed，链接与目录都不动', async t => {
  const workspace = tempDir(t, 'iso-stor5-ws-')
  const targetDir = path.join(workspace, 'real-dir')
  fs.mkdirSync(targetDir)
  fs.writeFileSync(path.join(targetDir, 'keep.txt'), 'keep')
  const link = path.join(workspace, 'dir-link')
  fs.symlinkSync(targetDir, link, 'dir')
  const sid = 'session-aa700000-0000-4000-8000-000000000001'
  resetManagerCaptured()
  const ctx = producedFileCtx(workspace, sid, [link])

  await assert.rejects(
    () => deleteProducedFile(ctx, link, sid),
    err => err.status === 403 && err.code === 'not-a-file',
    'symlink → 目录必须保持 fail-closed not-a-file',
  )
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, '链接本身不得被删')
  assert.equal(fs.existsSync(path.join(targetDir, 'keep.txt')), true, '目标目录内容不得被删')
})

test('deleteProducedFile：symlink → 工作区外目录保持 403，工作区外目录不得被删', async t => {
  const workspace = tempDir(t, 'iso-stor5-ws-')
  const outside = tempDir(t, 'iso-stor5-out-')
  fs.writeFileSync(path.join(outside, 'outside.txt'), 'outside')
  const link = path.join(workspace, 'escape-dir')
  fs.symlinkSync(outside, link, 'dir')
  const sid = 'session-aa700000-0000-4000-8000-000000000002'
  resetManagerCaptured()
  const ctx = producedFileCtx(workspace, sid, [link])

  await assert.rejects(
    () => deleteProducedFile(ctx, link, sid),
    err => err.status === 403,
    'symlink → 工作区外目录必须 403',
  )
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, '链接本身不得被删')
  assert.equal(fs.existsSync(path.join(outside, 'outside.txt')), true, '工作区外目录内容不得被删')
})
