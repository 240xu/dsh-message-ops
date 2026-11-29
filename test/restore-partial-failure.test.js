/**
 * 0.40.0（srv-audit D3）：恢复「先重放、成功后才记账」。
 *
 * 旧实现先写记账 notice（`restoredSourceSeqs = 全部计划`），再逐条重放；中途失败时
 * 日志谎称「全部恢复完」→ restoreProgress.complete=true → 剩余消息永久 409，
 * 而区间实际仍遮蔽（数据丢失）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRestoreScript, applyScriptLive } from '../src/ops-write.js'

const { restoreProgress } = await import('../src/ops-core.js')

const WIN = { synthetic: true, turn: 5, step: 1 }
const SID = 'session-dddd3333-4444-4555-8666-777788889999'

function plan() {
  return {
    restoreSeq: 20,
    startSeq: 3,
    endSeq: 9,
    upToSeq: 9,
    turnStep: { turn: 5, step: 1 },
    skipped: 0,
    replayable: [
      { seq: 3, role: 'user', type: 'user/message', text: 'q1', source: { kind: 'user' } },
      { seq: 6, role: 'assistant', type: 'assistant/message', text: 'a1', source: { kind: 'model', provider: 'p', model: 'm' } },
      { seq: 9, role: 'user', type: 'user/message', text: 'q2', source: { kind: 'user' } },
    ],
  }
}

/** 引擎：第 n 条 assistant（或指定类型）抛错，其余入账。 */
function engine({ rejectText } = {}) {
  const events = []
  let seq = 100
  return {
    events,
    append(type, data) {
      const content = data && ((data.role === 'user' ? data.content : data.message && data.message.content) || data.content)
      const text = data && (data.text || (content && content[0] && content[0].text))
      if (rejectText && String(text).includes(rejectText)) throw new Error('engine rejected ' + rejectText)
      const event = { type, seq: seq++, time: seq, data, surfaceOp: 'append' }
      events.push(event)
      return event
    },
  }
}

test('成功路径：记账 notice 最后写，且记账 = 全部重放 seq', () => {
  const s = engine()
  const script = buildRestoreScript({ win: WIN, plan: plan() })
  const state = { emitted: [] }
  applyScriptLive(s, script, state)
  const notice = s.events.find(e => e.type === 'system/message' && e.data.restoresSeq === 20)
  assert.ok(notice, '必须写记账 notice')
  const replays = s.events.filter(e => e.type === 'user/message' || e.type === 'assistant/message')
  assert.equal(replays.length, 3)
  assert.ok(notice.seq > Math.max(...replays.map(e => e.seq)), 'notice 必须是最后一条消息事件')
  assert.deepEqual(notice.data.restoredSourceSeqs, [3, 6, 9], '记账覆盖全部重放')
})

test('中途失败：只记账实际落盘的副本，剩余轮仍可继续恢复', () => {
  const s = engine({ rejectText: 'q2' }) // 第三条重放（seq 9）失败
  const script = buildRestoreScript({ win: WIN, plan: plan() })
  const state = { emitted: [] }
  assert.throws(() => applyScriptLive(s, script, state), /engine rejected q2/)
  const notices = s.events.filter(e => e.type === 'system/message' && e.data.restoresSeq === 20)
  assert.equal(notices.length, 1, '失败路径必须补一条记账 notice')
  assert.deepEqual(notices[0].data.restoredSourceSeqs, [3, 6], '只记账实际成功的两条（不含失败的 seq 9）')
  assert.equal(state.accountingWritten, true)
  // 进度：已恢复 2、剩余 1 → 不再谎报 complete
  // 进度：把「原区间 + 重放副本 + 记账 notice」拼起来算（真实日志就是这个形态）
  const marker = {
    seq: 20,
    type: 'system/message',
    data: { turn: 4, step: 1, opsMarker: 'message-ops/v1', message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
    surfaceOp: { op: 'replace', startSeq: 3, endSeq: 9 },
    sourceEventSeqs: [3, 6, 9],
  }
  const originals = [
    { seq: 3, type: 'user/message', data: { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q1' }] } },
    { seq: 6, type: 'assistant/message', data: { turn: 4, step: 1, message: { id: 'a6', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'a1' }] } } },
    { seq: 9, type: 'user/message', data: { id: 'u9', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q2' }] } },
  ]
  const progress = restoreProgress([...originals, marker, ...s.events], 20)
  assert.ok(progress, '进度必须可算')
  assert.equal(progress.complete, false, '尚有一轮未恢复')
  assert.deepEqual(progress.pendingSeqs, [9], '失败的那条仍 pending（可继续恢复）')
})

test('记账 notice 也被拒：state 保留可诊断信息（不静默）', () => {
  // 正常完成 notice 与失败记账 notice 都含「消息恢复」→ 两者都被拒
  const s = engine({ rejectText: '消息恢复' })
  const script = buildRestoreScript({ win: WIN, plan: plan() })
  const state = { emitted: [] }
  assert.throws(() => applyScriptLive(s, script, state), /engine rejected 消息恢复/)
  assert.equal(state.accountingWritten, false)
  assert.ok(state.accountingFailed, '必须记录记账失败原因')
  assert.equal(state.replayedSeqs.length, 3, '落盘副本数仍被记录（诚实反映现场）')
  void SID
})
