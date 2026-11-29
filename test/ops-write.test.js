/**
 * 0.34.0 服务端单一写编排层（ops-write）真执行测试。
 *
 * 目标：commit / restore 的「与落地方式无关」的语义步骤集中在一处，
 * 磁盘物化（seq/time 分配、窗口开合、多助手独占 step）只有一份实现。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCommitScript, buildRestoreScript, commitNoticeText, materializeDisk } from '../src/ops-write.js'

const WIN = { synthetic: true, turn: 9, step: 1 }

function restorePlan(overrides = {}) {
  return {
    restoreSeq: 20,
    startSeq: 3,
    endSeq: 4,
    turnStep: { turn: 9, step: 1 },
    replayable: [
      { seq: 3, role: 'user', type: 'user/message', text: '问题一', source: { kind: 'user' } },
      { seq: 4, role: 'assistant', type: 'assistant/message', text: '回答一', source: { kind: 'model', provider: 't', model: 't' } },
      { seq: 5, role: 'user', type: 'user/message', text: '问题二', source: { kind: 'user' } },
      { seq: 6, role: 'assistant', type: 'assistant/message', text: '回答二', source: { kind: 'model', provider: 't', model: 't' } },
      { seq: 7, role: 'assistant', type: 'assistant/message', text: '回答三', source: { kind: 'model', provider: 't', model: 't' } },
    ],
    discard: false,
    skipped: 0,
    ...overrides,
  }
}

test('commit 脚本：replace 一步 + 说明文案随 mode 变化', () => {
  const plan = { startSeq: 3, endSeq: 4, shadowedSeqs: [3, 4] }
  const revert = buildCommitScript({ mode: 'revert', seq: 3, win: WIN, plan })
  assert.equal(revert.steps.length, 1)
  assert.equal(revert.steps[0].form, 'replace')
  assert.deepEqual(revert.steps[0].turnStep, { turn: 9, step: 1 })
  assert.match(revert.text, /\[消息回滚\] 已回滚到 seq 3.*2 个节点/)
  const del = buildCommitScript({ mode: 'delete', seq: 4, win: WIN, plan })
  assert.equal(commitNoticeText('delete', 4, plan), '[消息删除] 已遮蔽 seq 4')
})

test('restore 脚本：每条 assistant 独占 step（同 step 连续助手自动 advance）', () => {
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const forms = script.steps.map(s => s.form)
  // user → assistant(step1) → user(step1) → [advance] assistant(step2) → [advance] assistant(step3)
  // 0.40.0（D3）：记账 notice **在最后**（先重放、全部成功才记账）
  assert.deepEqual(forms, ['replay', 'replay', 'replay', 'advance', 'replay', 'advance', 'replay', 'notice'])
  assert.equal(script.finalStep, 3, '3 个 assistant step：1→2→3')
  const replays = script.steps.filter(s => s.form === 'replay')
  assert.deepEqual(replays.map(r => r.turnStep.step), [1, 1, 1, 2, 3])
})

test('restore 脚本：discard 零重放、notice 标 discarded', () => {
  const script = buildRestoreScript({ win: WIN, plan: restorePlan({ discard: true }) })
  assert.equal(script.steps.length, 1)
  assert.equal(script.steps[0].form, 'notice')
  assert.equal(script.steps[0].discard, true)
  assert.deepEqual(script.steps[0].restoredSourceSeqs, [])
  assert.equal(script.finalStep, 1)
})

test('materializeDisk：seq 连续、时间严格递增、窗口闭合到最后一步', () => {
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const { batch, endStep } = materializeDisk(script, { startSeq: 100, baseTime: 5000, version: 4 })
  assert.equal(endStep, 3)
  assert.deepEqual(batch.map(e => e.seq), batch.map((_, i) => 100 + i), 'seq 必须连续')
  for (let i = 1; i < batch.length; i++) assert.ok(batch[i].time > batch[i - 1].time, 'time 必须严格递增')
  assert.equal(batch[0].type, 'turn/start')
  assert.equal(batch[0].data.turn, 9)
  assert.equal(batch[1].type, 'step/start')
  // postamble 用最终 step 闭合
  const tail = batch.slice(-2)
  assert.deepEqual(tail.map(e => e.type), ['step/end', 'turn/end'])
  assert.equal(tail[0].data.step, 3)
  assert.equal(tail[1].data.reason.kind, 'completed')
})

test('materializeDisk：v4 marker/notice 正文在 data.text，content 为空', () => {
  const commit = buildCommitScript({ mode: 'delete', seq: 4, win: WIN, plan: { startSeq: 4, endSeq: 4, shadowedSeqs: [4] } })
  const { batch, markerSeq } = materializeDisk(commit, { startSeq: 10, baseTime: 1, version: 4 })
  const marker = batch.find(e => e.seq === markerSeq)
  assert.equal(marker.type, 'system/message')
  assert.deepEqual(marker.data.message.content, [])
  assert.equal(marker.data.text, '[消息删除] 已遮蔽 seq 4')
  assert.equal(marker.data.opsMarker, 'message-ops/v1')

  const restore = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const { batch: rb } = materializeDisk(restore, { startSeq: 10, baseTime: 1, version: 4 })
  const notice = rb.find(e => e.data && e.data.restoresSeq === 20)
  assert.ok(notice, 'notice 必须带 restoresSeq')
  assert.deepEqual(notice.data.message.content, [])
  assert.deepEqual(notice.data.restoredSourceSeqs, [3, 4, 5, 6, 7])
})

test('materializeDisk：非合成窗口（已开 turn+step）不写窗口事件', () => {
  const script = buildCommitScript({
    mode: 'revert',
    seq: 3,
    win: { synthetic: false, turn: 9, step: 2 },
    plan: { startSeq: 3, endSeq: 3, shadowedSeqs: [3] },
  })
  const { batch } = materializeDisk(script, { startSeq: 50, baseTime: 1, version: 4 })
  assert.deepEqual(batch.map(e => e.type), ['system/message'], '不合成窗口就只写 marker')
})
