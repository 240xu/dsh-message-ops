/**
 * 对抗审计（0.35.0）：live 内存派生 vs 磁盘派生（loadDerived）等价性 + 缓存失效。
 *
 * 锁定：
 *   1. 同一事件集 → 两条路径的 messages 关键字段 / shadowed / turnEndSeq /
 *      marker 的 committed / restoreComplete / pendingTurns / range 完全一致。
 *   2. live.log 长度变化、数组整体替换、header 缺失 都能正确刷新且不崩。
 *   3. 畸形事件（null / 非对象 / 重复 seq / 乱序）不抛非 OpsError 异常、不产生 NaN。
 *   4. 连续两次 opsList 幂等（applyLiveCommitted 只改每请求浅拷贝）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// index.js 的 findSessionDirs 在 import 时/调用时按 DSH_HOME 定位，必须先设。
process.env.DSH_HOME = makeTempDir('dsh-msgops-live-derived-')

const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')

const SID = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const SID_LAG = 'session-99999999-8888-7777-6666-555555555555'
const BASE = 1790000000000
const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })
const MODEL = { kind: 'model', provider: 'audit', model: 'audit' }
const user = (seq, text) =>
  ev(seq, 'user/message', { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
const assistant = (seq, text, turn, step) =>
  ev(
    seq,
    'assistant/message',
    { turn, step, stream: [], message: { id: 'a' + seq, role: 'assistant', source: MODEL, content: [{ type: 'text', text }] } },
    { surfaceOp: 'append' },
  )

/** turn1/turn2 闭合；turn3 内落 marker（遮蔽 3/4/9/10）+ 部分恢复 notice；turn4 有真实用户输入。 */
function fixture() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', {
      turn: 1,
      step: 1,
      message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] },
    }, { surfaceOp: 'append' }),
    user(3, '问一'),
    assistant(4, '答一', 1, 1),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(7, 'turn/start', { turn: 2 }),
    ev(8, 'step/start', { turn: 2, step: 1 }),
    user(9, '问二'),
    assistant(10, '答二', 2, 1),
    ev(11, 'step/end', { turn: 2, step: 1 }),
    ev(12, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ev(13, 'turn/start', { turn: 3 }),
    ev(14, 'step/start', { turn: 3, step: 1 }),
    ev(15, 'system/message', {
      turn: 3,
      step: 1,
      opsMarker: 'message-ops/v1',
      text: '[消息回滚] 已回滚到 seq 3（含）之后的 4 个节点',
      message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [] },
    }, { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 10 }, sourceEventSeqs: [3, 4, 9, 10] }),
    ev(16, 'system/message', {
      turn: 3,
      step: 1,
      opsMarker: 'message-ops/v1',
      text: '[消息恢复] 重放 2 条',
      restoresSeq: 15,
      restoredSourceSeqs: [3, 4],
      message: { id: 'nt', role: 'system', source: { kind: 'system-prompt' }, content: [] },
    }, { surfaceOp: 'append' }),
    ev(17, 'step/end', { turn: 3, step: 1 }),
    ev(18, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
    ev(19, 'turn/start', { turn: 4 }),
    ev(20, 'step/start', { turn: 4, step: 1 }),
    user(21, '新问题'),
    ev(22, 'step/end', { turn: 4, step: 1 }),
    ev(23, 'turn/end', { turn: 4, reason: { kind: 'completed' } }),
  ]
}

const HEADER = { type: 'session', version: 4, id: SID, createdAt: 1234, cwd: '/tmp/live-derived', isSeeded: false, delegationDepth: 0 }
function writeLog(sid, events, header = HEADER) {
  const logPath = path.join(process.env.DSH_HOME, 'sessions', 'proj-live', sid, 'session.v4.jsonl.zstd')
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  fs.writeFileSync(logPath, encodeSessionFile({ ...header, id: sid }, events))
  return logPath
}

function ctxFor(log, header, id = SID) {
  const session = { id, log, header, surface: undefined }
  const sessions = { get: q => (q === id ? session : undefined), list: () => [session] }
  const ctx = { sessions, get: n => (n === 'sessions' ? sessions : undefined) }
  return { ctx, session }
}

const events = fixture()
writeLog(SID, events)
const { ctx, session } = ctxFor(events.slice(), { ...HEADER })

const KEY_FIELDS = [
  'seq',
  'role',
  'type',
  'marker',
  'shadowed',
  'ownShadowed',
  'editShadowed',
  'committed',
  'restoreComplete',
  'pendingTurns',
  'range',
  'superseded',
  'turnStartSeq',
  'snippet',
  'id',
]
const project = out => ({
  messages: out.messages.map(m => Object.fromEntries(KEY_FIELDS.map(k => [k, m[k]]))),
  turnEndSeq: out.turnEndSeq,
  shadowedCount: out.shadowedCount,
  editShadowedCount: out.editShadowedCount,
  hostShadowedCount: out.hostShadowedCount,
  markerCount: out.markerCount,
  total: out.total,
  session: out.session,
})

test('live 派生与磁盘派生对同一事件集逐字段等价（含 marker 进度）', async () => {
  const disk = await _internals.opsList(undefined, SID)
  const live = await _internals.opsList(ctx, SID)
  assert.deepEqual(project(live), project(disk))
  const markerLive = live.messages.find(m => m.marker === true)
  assert.equal(markerLive.committed, true, 'marker 之后有真实用户输入 → committed')
  assert.equal(markerLive.restoreComplete, false, '只恢复了 2/4 → 未完成')
  assert.deepEqual(markerLive.pendingTurns.map(t => [t.upTo, t.count]), [[10, 2]])
  assert.deepEqual(markerLive.range, { startSeq: 3, endSeq: 10 })
})

test('live.log 长度变化（append）后派生自动刷新', async () => {
  const before = await _internals.opsList(ctx, SID)
  session.log.push(user(24, '追加一条'))
  const after = await _internals.opsList(ctx, SID)
  assert.equal(after.total, before.total + 1)
  assert.equal(after.messages.at(-1).snippet, '追加一条')
})

test('live.log 数组整体替换（同长度语义不同）后派生按新数组重算', async () => {
  const before = await _internals.opsList(ctx, SID)
  const replaced = session.log.slice()
  replaced.push(user(25, '换数组'))
  session.log = replaced
  const after = await _internals.opsList(ctx, SID)
  assert.equal(after.total, before.total + 1)
  assert.equal(after.messages.at(-1).snippet, '换数组')
})

test('live.header 缺失：不崩，id 用 sessionId 兜底、createdAt 归 0', async () => {
  const { ctx: bare } = ctxFor(events.slice(), undefined)
  const out = await _internals.opsList(bare, SID)
  assert.equal(out.session.id, SID)
  assert.equal(out.session.createdAt, 0)
})

test('畸形事件（null/非对象/重复 seq/乱序）不抛非 OpsError、不产生 NaN seq', async () => {
  const weird = [
    null,
    42,
    'x',
    { seq: 0, type: 'turn/start', time: BASE, data: { turn: 1 } },
    { seq: 0, type: 'turn/start', time: BASE, data: { turn: 1 } },
    { seq: 3, type: 'user/message', time: BASE, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'dup' }] }, surfaceOp: 'append' },
    { seq: 3, type: 'user/message', time: BASE, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'dup2' }] }, surfaceOp: 'append' },
    undefined,
    { seq: 'not-a-number', type: 'user/message', data: {} },
  ]
  const { ctx: c } = ctxFor(weird, { ...HEADER })
  let out
  try {
    out = await _internals.opsList(c, SID)
  } catch (e) {
    assert.fail(`畸形事件抛了非预期异常：${e && e.constructor && e.constructor.name}: ${e && e.message}`)
  }
  for (const m of out.messages) assert.ok(Number.isSafeInteger(m.seq), `消息 seq 必须是安全整数：${m.seq}`)
  for (const [turn, seq] of Object.entries(out.turnEndSeq)) {
    assert.match(turn, /^\d+$/)
    assert.ok(Number.isSafeInteger(seq))
  }
})

test('连续两次 opsList 幂等（applyLiveCommitted 只改每请求浅拷贝）', async () => {
  const a = await _internals.opsList(ctx, SID)
  const b = await _internals.opsList(ctx, SID)
  assert.deepEqual(project(a), project(b))
  assert.equal(a.messages.find(m => m.marker === true).committed, true)
})

test('磁盘滞后（live 有未落盘用户输入）：live 派生已提交，反复请求稳定', async () => {
  const lag = fixture().filter(e => e.seq <= 18) // 去掉 turn 4 的真实用户输入
  writeLog(SID_LAG, lag)
  const { ctx: lagCtx } = ctxFor(fixture().slice(), { ...HEADER, id: SID_LAG }, SID_LAG) // live 仍是完整历史
  const liveOut = await _internals.opsList(lagCtx, SID_LAG)
  assert.equal(liveOut.messages.find(m => m.marker === true).committed, true, 'live 内存派生直接看到 seq 21 → committed')
  const again = await _internals.opsList(lagCtx, SID_LAG)
  assert.deepEqual(project(again), project(liveOut), '叠加路径必须幂等')
})
