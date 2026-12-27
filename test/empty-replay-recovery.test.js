/**
 * 0.35.2：空重放通知不能把 marker 变成「永久已恢复」。
 *
 * 旧 buildRestoreNoticeEvent 在 restored 为空时省略 restoredSourceSeqs；
 * restoreProgress 把「字段缺失」判 legacy（complete=true）→ 用户先做一次
 * upTo 早于候选的恢复后，该 marker 再也恢复不了（下一次 409）。
 * 现在非 discard 恒写 []，空重放只是「本轮 0 条」，下一轮仍可继续。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('mops-empty-replay-')

const { encodeSessionFile, readSessionFileAsync, listMessages } = await import('../src/session-file.js')
const { restoreProgress } = await import('../src/ops-core.js')
const { _internals } = await import('../src/index.js')

const SID = 'session-abcdefab-1111-4222-8333-444444444444'
const ev = (seq, type, data, extra) => ({ type, seq, time: 1000 + seq, data, ...(extra || {}) })
const user = (seq, text) => ev(seq, 'user/message', { source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text }] } }, { surfaceOp: 'append' })
const assistant = (seq, text, turn, step) => ev(seq, 'assistant/message', { turn, step, stream: [], message: { id: 'a' + seq, role: 'assistant', source: { kind: 'model', provider: 't', model: 't' }, content: [{ type: 'text', text }] } }, { surfaceOp: 'append' })

const events = [
  ev(0, 'turn/start', { turn: 1 }),
  ev(1, 'step/start', { turn: 1, step: 1 }),
  ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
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
  ev(16, 'step/end', { turn: 3, step: 1 }),
  ev(17, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
]

const header = { type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/empty-replay', delegationDepth: 0 }
const dir = path.join(process.env.DSH_HOME, 'sessions', '--tmp-demo--', SID)
fs.mkdirSync(dir, { recursive: true })
const logPath = path.join(dir, 'session.v4.jsonl.zstd')
fs.writeFileSync(logPath, encodeSessionFile(header, events))
test.after(() => fs.rmSync(process.env.DSH_HOME, { recursive: true, force: true }))

const ctx = { get: () => undefined }

test('空重放（upTo 早于候选）后仍能继续恢复，且 notice 带空数组', async () => {
  const first = await _internals.opsRestore(ctx, SID, 15, 2)
  assert.equal(first.ok, true)
  assert.equal(first.restoredCount, 0, 'upTo=2 把候选全部挡在 cap 之外')

  const { events: after } = await readSessionFileAsync(logPath)
  const notice = after.find(e => e.type === 'system/message' && e.data && e.data.restoresSeq === 15)
  assert.deepEqual(notice.data.restoredSourceSeqs, [], '空重放也必须写 []（否则判 legacy）')
  const progress = restoreProgress(after, 15)
  assert.equal(progress.complete, false, '空重放后 marker 仍活跃')
  assert.equal(progress.legacy, false, "不得判成 legacy")

  const second = await _internals.opsRestore(ctx, SID, 15)
  assert.equal(second.ok, true, '第二次恢复不得 409')
  assert.equal(second.restoredCount, 4, '四条候选全部重放')
  assert.deepEqual(second.restoredSourceSeqs, [3, 4, 9, 10])

  const { events: finalEvents } = await readSessionFileAsync(logPath)
  const appended = finalEvents.slice(after.length)
  // 用户重放副本带 replayedFrom；assistant 副本没有该字段（宿主模型 source），分开数。
  const replayedFrom = e => (e.data && e.data.source && e.data.source.replayedFrom) || null
  const userReplays = appended.filter(e => e.type === 'user/message').map(replayedFrom).filter(Boolean).sort((a, b) => a - b)
  assert.deepEqual(userReplays, [3, 9], '两条用户提问各重放一次')
  assert.equal(appended.filter(e => e.type === 'assistant/message').length, 2, '两条助手回答也重放')
  assert.equal(restoreProgress(finalEvents, 15).complete, true, '全部恢复后 marker 完成')
})
