/**
 * 0.68.0 · 批量删除（含子代理级联）真执行用例。
 *
 * 语义：逐条串行、**部分成功**（单条失败不影响其它）、默认级联 `origin='subagent'`
 * 后代（深先），fork 独立会话不连带但要点名；上限 200；items 形状非法直接 400。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-batch-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { deleteSessionsBatch, normalizeBatchItems, MAX_BATCH_ITEMS } = await import('../src/session-batch.js')

const ROOT = path.join(HOME, 'sessions')
const BASE = 1797000000000

/** 写一个带完整 turn 的会话（删除需要能解析出标题）。 */
function seed(id, header = {}, title = '会话标题') {
  const dir = path.join(ROOT, 'proj', id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    {
      type: 'system/message',
      seq: 2,
      time: BASE + 2,
      data: { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } },
      surfaceOp: 'append',
    },
    {
      type: 'user/message',
      seq: 3,
      time: BASE + 3,
      data: { turn: 1, step: 1, message: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] } },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 4, time: BASE + 4, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 6, time: BASE + 6, data: { title, messageSeqs: [], source: { kind: 'user' } } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/batch', isSeeded: false, delegationDepth: 0, ...header }, events),
  )
  return dir
}

/** 只做「有一条会话、不在运行」的最小 ctx。 */
function makeCtx() {
  const services = {
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    workspaceRegistry: {
      archivedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
    },
  }
  return { get: n => services[n], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} }
}

const P = 'session-cccccccc-0000-4000-8000-000000000001'
const C = 'session-cccccccc-0000-4000-8000-000000000002'
const G = 'session-cccccccc-0000-4000-8000-000000000003'
const F = 'session-cccccccc-0000-4000-8000-000000000004'
const SOLO = 'session-cccccccc-0000-4000-8000-000000000005'

test('normalizeBatchItems：去重、形状校验、上限 413', () => {
  assert.deepEqual(normalizeBatchItems([{ sessionId: P, expectedTitle: 'a' }, { sessionId: P, expectedTitle: 'a' }]), [
    { sessionId: P, expectedTitle: 'a' },
  ])
  assert.throws(() => normalizeBatchItems([]), /at least one/)
  assert.throws(() => normalizeBatchItems('x'), /array expected/)
  assert.throws(() => normalizeBatchItems([{ sessionId: 'nope', expectedTitle: 'a' }]), /invalid sessionId/)
  assert.throws(() => normalizeBatchItems([{ sessionId: P }]), /invalid expectedTitle/)
  const many = Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, i) => ({
    sessionId: `session-dddddddd-0000-4000-8000-${String(i).padStart(12, '0')}`,
    expectedTitle: 't',
  }))
  assert.throws(() => normalizeBatchItems(many), err => err.status === 413)
})

test('级联：subagent 后代（含孙）随根一起删，fork 不连带但点名', async () => {
  seed(P, {}, '根会话')
  seed(C, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理 A')
  seed(G, { parentSession: C, origin: 'subagent', delegationDepth: 2 }, '孙代理')
  seed(F, { parentSession: P }, 'fork 会话')
  seed(SOLO, {}, '无关会话')
  const out = await deleteSessionsBatch(makeCtx(), { items: [{ sessionId: P, expectedTitle: '根会话' }] })
  assert.equal(out.ok, true)
  assert.equal(out.summary.cascaded, 2, '子 + 孙都要被级联删除')
  assert.equal(out.summary.forks, 1, 'fork 必须被点名')
  const note = out.results.find(r => r.kind === 'note')
  assert.deepEqual(note.forks, [F], '记的是 fork 的 id')
  // 磁盘上：根/子/孙都没了，fork 与无关会话还在
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), false)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', C)), false)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', G)), false)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', F)), true, 'fork 是独立会话，不能连带删除')
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', SOLO)), true)
  // 回收站里三条 + 子会话的清单带 cascadeOf
  const trashRoot = path.join(HOME, 'trash', 'session-ops')
  const entries = fs.readdirSync(trashRoot)
  assert.equal(entries.length, 3)
  const manifests = entries.map(id => JSON.parse(fs.readFileSync(path.join(trashRoot, id, 'manifest.json'), 'utf8')))
  const cascadedOnes = manifests.filter(m => m.cascadeOf === P)
  assert.equal(cascadedOnes.length, 2, '两条级联条目必须记 cascadeOf')
})

test('部分成功：不存在的会话记失败，其它条目照常删除', async () => {
  const OK = 'session-eeeeeeee-0000-4000-8000-000000000001'
  const MISSING = 'session-eeeeeeee-0000-4000-8000-000000000002'
  seed(OK, {}, '可删会话')
  const out = await deleteSessionsBatch(makeCtx(), {
    items: [
      { sessionId: MISSING, expectedTitle: '不存在' },
      { sessionId: OK, expectedTitle: '可删会话' },
    ],
  })
  assert.equal(out.summary.failed, 1, '缺失的那条必须记为失败')
  assert.equal(out.summary.deleted, 1, '另一条必须成功')
  const failed = out.results.find(r => r.sessionId === MISSING)
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 404)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', OK)), false)
})

test('标题不一致：该条 400 失败，且不删任何东西', async () => {
  const T = 'session-ffffffff-0000-4000-8000-000000000001'
  seed(T, {}, '正确标题')
  const out = await deleteSessionsBatch(makeCtx(), { items: [{ sessionId: T, expectedTitle: '错误标题' }] })
  assert.equal(out.summary.failed, 1)
  assert.equal(out.results[0].status, 400)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', T)), true, '标题不符必须零改动')
})

test('cascade:false 时不连带子会话', async () => {
  const R = 'session-99999999-1111-4000-8000-000000000001'
  const CC = 'session-99999999-1111-4000-8000-000000000002'
  seed(R, {}, '根二')
  seed(CC, { parentSession: R, origin: 'subagent', delegationDepth: 1 }, '子二')
  const out = await deleteSessionsBatch(makeCtx(), { items: [{ sessionId: R, expectedTitle: '根二' }], cascade: false })
  assert.equal(out.summary.cascaded, 0)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', CC)), true, 'cascade:false 时子会话保留')
})

test('mode:purge 级联子代理：子会话跳过标题校验、全部永久删除且无回收站条目', async () => {
  const R = 'session-99999999-2222-4000-8000-000000000001'
  const CC = 'session-99999999-2222-4000-8000-000000000002'
  seed(R, {}, '根三')
  seed(CC, { parentSession: R, origin: 'subagent', delegationDepth: 1 }, '子三')
  const trashRoot = path.join(HOME, 'trash', 'session-ops')
  const before = fs.existsSync(trashRoot) ? fs.readdirSync(trashRoot) : []
  const out = await deleteSessionsBatch(makeCtx(), {
    items: [{ sessionId: R, expectedTitle: '根三' }],
    mode: 'purge',
  })
  assert.equal(out.summary.cascaded, 1)
  assert.equal(out.summary.failed, 0)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', R)), false)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', CC)), false)
  const after = fs.existsSync(trashRoot) ? fs.readdirSync(trashRoot) : []
  assert.deepEqual(after, before, 'purge 不得新增回收站条目')
})
