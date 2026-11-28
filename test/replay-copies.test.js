/**
 * 0.33.2 回归：恢复副本再次被回撤后，必须能作为恢复候选。
 *
 * 真机链条（ui-live 两次复现，P1）：
 *   回撤 → 恢复（写入带 replayedFrom 的 user+assistant 副本）→ 再回撤（marker 覆盖副本）
 *   → 贴条该轮只剩 assistant；恢复只重放 assistant，用户提问永久丢失（有答无问）。
 *
 * 根因是 0.32.0 的 `isReplayableMessage` 对所有带 replayedFrom 的消息一律 return false。
 * 候选集本来就只包含「被更晚 marker 遮蔽」的节点，副本进入候选恰恰是它被回撤了的场景；
 * 重复重放由 restoredSourceSeqs/excludeSeqs 去重。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { planRestore, restoreProgress } = await import('../src/ops-core.js')

const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
const user = (seq, text, source = { kind: 'user' }) =>
  ev(seq, 'user/message', { id: 'u' + seq, role: 'user', source, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
const asst = (seq, text, turn = 1, step = 1) =>
  ev(
    seq,
    'assistant/message',
    { turn, step, stream: [], message: { id: 'a' + seq, role: 'assistant', source: { kind: 'model', provider: 't', model: 't' }, content: [{ type: 'text', text }] } },
    { surfaceOp: 'append' },
  )

function chain() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
    user(3, '第一问'),
    asst(4, '第一答'),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    // 第一次回撤：M1 遮蔽 3..4
    ev(7, 'turn/start', { turn: 2, reason: 'message-ops' }),
    ev(8, 'step/start', { turn: 2, step: 1 }),
    ev(
      9,
      'system/message',
      { turn: 2, step: 1, opsMarker: 'message-ops/v1', text: '[消息回滚] 已回滚到 seq 3 之后的 2 个节点', message: { id: 'm1', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
      { sourceEventSeqs: [3, 4], surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 } },
    ),
    ev(10, 'step/end', { turn: 2, step: 1 }),
    ev(11, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    // 恢复：notice + 副本（user 带 replayedFrom: 3）
    ev(12, 'turn/start', { turn: 3, reason: 'message-ops' }),
    ev(13, 'step/start', { turn: 3, step: 1 }),
    ev(
      14,
      'system/message',
      { turn: 3, step: 1, restoresSeq: 9, restoredSourceSeqs: [3, 4], text: '[消息恢复] 已恢复 2 条', message: { id: 'n1', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
      { surfaceOp: 'append' },
    ),
    user(15, '第一问', { kind: 'user', replayedFrom: 3 }),
    asst(16, '第一答', 3, 1),
    ev(17, 'step/end', { turn: 3, step: 1 }),
    ev(18, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
    // 第二次回撤：M2 遮蔽副本 15..16
    ev(19, 'turn/start', { turn: 4, reason: 'message-ops' }),
    ev(20, 'step/start', { turn: 4, step: 1 }),
    ev(
      21,
      'system/message',
      { turn: 4, step: 1, opsMarker: 'message-ops/v1', text: '[消息回滚] 已回滚到 seq 15 之后的 2 个节点', message: { id: 'm2', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
      { sourceEventSeqs: [15, 16], surfaceOp: { op: 'replace', startSeq: 15, endSeq: 16 } },
    ),
    ev(22, 'step/end', { turn: 4, step: 1 }),
    ev(23, 'turn/end', { turn: 4, reason: { kind: 'completed' } }),
  ]
}

test('再回撤恢复副本：候选必须同时包含 user 与 assistant', () => {
  const events = chain()
  const plan = planRestore(events, 21)
  assert.deepEqual(plan.replayable.map(i => i.seq), [15, 16], '副本 user 不得被排除（否则有答无问）')
  assert.deepEqual(plan.replayable.map(i => i.role), ['user', 'assistant'])
  assert.match(plan.replayable[0].text, /第一问/)
})

test('恢复进度：副本轮必须出现在 pending 里', () => {
  const events = chain()
  const progress = restoreProgress(events, 21)
  assert.equal(progress.complete, false)
  assert.deepEqual(progress.pendingSeqs, [15, 16])
  assert.equal(progress.candidateCount, 2)
})
