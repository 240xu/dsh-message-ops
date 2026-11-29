/**
 * 对抗审计（0.35.0）：ops-write 语义脚本的**刁钻 plan** parity 扩展。
 *
 * 覆盖：空 replayable、discard + 非空 replayable、单助手、user-only 轮、
 * 连续 3 条助手、upTo 截断、非合成窗口、空 shadowedSeqs，以及**旧 applyRestore**
 *（0.45.0 起迁到 test/_legacy-apply-restore.js 作测试资产）与新磁盘物化的逐事件对照。
 *
 * 归一化：去掉引擎/构造器各自生成的 seq/time/message.id/rpcId，其余逐字段深等。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  _resetReplaceShape,
  noticeWindowPreamble,
  noticeWindowPostamble,
  planNoticeWindow,
  planRestore,
  planRevertFromEvents,
} from '../src/ops-core.js'
import { applyRestore } from './_legacy-apply-restore.js'
import { applyScriptLive, buildCommitScript, buildRestoreScript, materializeDisk } from '../src/ops-write.js'

const BASE = 1790000000000
const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })
const MODEL = { kind: 'model', provider: 'audit', model: 'audit' }
const userMsg = (seq, text) =>
  ev(seq, 'user/message', { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
const assistantMsg = (seq, text, turn = 1, step = 1) =>
  ev(
    seq,
    'assistant/message',
    { turn, step, stream: [], message: { id: 'a' + seq, role: 'assistant', source: MODEL, content: [{ type: 'text', text }] } },
    { surfaceOp: 'append' },
  )

/** 合法 v4 夹具：turn 1/2 闭合，turn 3 内落一条影子 marker（遮蔽 3/4/9/10）。 */
function fixture() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', {
      turn: 1,
      step: 1,
      message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] },
    }, { surfaceOp: 'append' }),
    userMsg(3, '问一'),
    assistantMsg(4, '答一', 1, 1),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(7, 'turn/start', { turn: 2 }),
    ev(8, 'step/start', { turn: 2, step: 1 }),
    userMsg(9, '问二'),
    assistantMsg(10, '答二', 2, 1),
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
}

function normalize(event) {
  const clone = JSON.parse(JSON.stringify({ type: event.type, data: event.data, surfaceOp: event.surfaceOp, sourceEventSeqs: event.sourceEventSeqs }))
  if (clone.data) {
    delete clone.data.id
    if (clone.data.message) delete clone.data.message.id
    if (clone.data.source) delete clone.data.source.rpcId
    if (clone.data.message && clone.data.message.source) delete clone.data.message.source.rpcId
  }
  if (clone.surfaceOp && typeof clone.surfaceOp === 'object' && 'start' in clone.surfaceOp) {
    clone.surfaceOp = { op: 'replace', startSeq: clone.surfaceOp.start, endSeq: clone.surfaceOp.end }
  }
  return clone
}

/** 用假引擎跑 live 物化（applyScriptLive 分配 seq/time）。 */
function runLive(script, startSeq = 500) {
  _resetReplaceShape()
  let seq = startSeq
  const events = []
  const session = {
    append(type, data, opts) {
      const event = { type, seq: seq++, time: 9000 + seq, data }
      if (opts && opts.surfaceOp !== undefined) event.surfaceOp = opts.surfaceOp
      if (opts && opts.sourceEventSeqs !== undefined) event.sourceEventSeqs = opts.sourceEventSeqs
      events.push(event)
      return event
    },
  }
  const state = applyScriptLive(session, script)
  return { events, state }
}

/** 用旧 live 实现（opsRestore 的 preamble + applyRestore + postamble）跑同一 plan。 */
function runOldApplyRestore(plan, win, startSeq = 500) {
  _resetReplaceShape()
  let seq = startSeq
  const events = []
  const session = {
    append(type, data, opts) {
      const event = { type, seq: seq++, time: 9000 + seq, data }
      if (opts && opts.surfaceOp !== undefined) event.surfaceOp = opts.surfaceOp
      if (opts && opts.sourceEventSeqs !== undefined) event.sourceEventSeqs = opts.sourceEventSeqs
      events.push(event)
      return event
    },
  }
  for (const pre of noticeWindowPreamble(win)) session.append(pre.kind, pre.data)
  applyRestore(session, plan)
  const endStep = Number.isSafeInteger(plan.finalStep) ? plan.finalStep : win.step
  for (const post of noticeWindowPostamble({ ...win, step: endStep })) session.append(post.kind, post.data)
  return events
}

function diskOf(script, startSeq = 500) {
  _resetReplaceShape()
  return materializeDisk(script, { startSeq, baseTime: 9000, version: 4 })
}

const WIN = { synthetic: true, turn: 4, step: 1 }

function planWith(replayable, overrides = {}) {
  return {
    restoreSeq: 15,
    startSeq: 3,
    endSeq: 10,
    turnStep: { turn: WIN.turn, step: WIN.step },
    replayable,
    skipped: 0,
    discard: false,
    upToSeq: 10,
    ...overrides,
  }
}

test('parity：空 replayable（upTo 早于全部候选）只写 notice，live/disk 逐事件等价', () => {
  const events = fixture()
  const plan = planRestore(events, 15, 2)
  assert.equal(plan.replayable.length, 0, '前置：upTo=2 应把 3/4/9/10 全部挡在 cap 之外')
  plan.turnStep = { turn: WIN.turn, step: WIN.step }
  const script = buildRestoreScript({ win: WIN, plan })
  assert.deepEqual(script.steps.map(s => s.form), ['notice'], '空重放 = 只写说明，零 replay/advance')
  const disk = diskOf(script)
  const live = runLive(script)
  assert.deepEqual(live.events.map(normalize), disk.batch.map(normalize))
  assert.deepEqual(disk.batch.map(e => e.type), ['turn/start', 'step/start', 'system/message', 'step/end', 'turn/end'])
  assert.equal(disk.endStep, 1)
  const notice = disk.batch.find(e => e.data && e.data.restoresSeq === 15)
  assert.ok(notice, 'notice 必须带 restoresSeq（停用标记）')
  // 0.35.2：空重放也必须写 []，否则 restoreProgress 判 legacy → 永久 409。
  assert.deepEqual(notice.data.restoredSourceSeqs, [], '非 discard 的空重放也要显式写 []')
})

test('parity：discard + 非空 replayable → 零重放，notice 标 discarded', () => {
  const events = fixture()
  const plan = planRestore(events, 15)
  assert.ok(plan.replayable.length > 0, '前置：该 marker 有可重放消息')
  plan.turnStep = { turn: WIN.turn, step: WIN.step }
  plan.discard = true
  const script = buildRestoreScript({ win: WIN, plan })
  assert.equal(script.steps.length, 1)
  const disk = diskOf(script)
  const live = runLive(script)
  assert.deepEqual(live.events.map(normalize), disk.batch.map(normalize))
  assert.equal(disk.batch.some(e => e.type === 'user/message' || e.type === 'assistant/message'), false)
  const notice = disk.batch.find(e => e.data && e.data.restoresSeq === 15)
  assert.equal(notice.data.discarded, true)
  assert.equal('restoredSourceSeqs' in notice.data, false)
})

test('parity：单助手 / user-only / 连续 3 助手 的 step 分配', () => {
  const single = planWith([{ seq: 4, role: 'assistant', type: 'assistant/message', text: '答一', source: MODEL }])
  let script = buildRestoreScript({ win: WIN, plan: single })
  assert.deepEqual(script.steps.map(s => s.form), ['replay', 'notice'], '0.40.0：记账 notice 在最后')
  assert.equal(script.finalStep, 1, '单助手不 advance，闭合回 step 1')
  assert.deepEqual(runLive(script).events.map(normalize), diskOf(script).batch.map(normalize))

  const userOnly = planWith([{ seq: 3, role: 'user', type: 'user/message', text: '问一', source: { kind: 'user' } }])
  script = buildRestoreScript({ win: WIN, plan: userOnly })
  assert.deepEqual(script.steps.map(s => s.form), ['replay', 'notice'])
  assert.equal(script.finalStep, 1)
  assert.deepEqual(runLive(script).events.map(normalize), diskOf(script).batch.map(normalize))

  const a = seq => ({ seq: seq, role: 'assistant', type: 'assistant/message', text: '答' + seq, source: MODEL })
  const triple = planWith([a(4), a(6), a(8)])
  script = buildRestoreScript({ win: WIN, plan: triple })
  assert.deepEqual(script.steps.map(s => s.form), ['replay', 'advance', 'replay', 'advance', 'replay', 'notice'])
  assert.equal(script.finalStep, 3, '3 条连续助手 → step 1/2/3')
  const disk = diskOf(script)
  assert.deepEqual(disk.batch.slice(-2).map(e => [e.type, e.data.step]), [['step/end', 3], ['turn/end', undefined]].map((x, i) => (i === 0 ? x : [x[0], x[1]])))
  assert.deepEqual(runLive(script).events.map(normalize), disk.batch.map(normalize))
})

test('parity：upTo 截断（cap 落在候选中间）只重放 cap 之前，文案标注仍遮蔽', () => {
  const events = fixture()
  const plan = planRestore(events, 15, 4)
  assert.deepEqual(plan.replayable.map(i => i.seq), [3, 4], '前置：upTo=4 只放 3/4')
  assert.equal(plan.upToSeq, 4)
  plan.turnStep = { turn: WIN.turn, step: WIN.step }
  const script = buildRestoreScript({ win: WIN, plan })
  assert.match(script.text, /按轮步进/)
  assert.deepEqual(script.steps.filter(s => s.form === 'replay').map(s => s.item.seq), [3, 4])
  assert.deepEqual(script.steps.find(s => s.form === 'notice').restoredSourceSeqs, [3, 4])
  const disk = diskOf(script)
  const live = runLive(script)
  assert.deepEqual(live.events.map(normalize), disk.batch.map(normalize))
  assert.equal(live.events.filter(e => e.type === 'user/message' || e.type === 'assistant/message').length, 2)
})

test('parity：非合成窗口（已开 turn+step）不写任何窗口事件', () => {
  const events = fixture().slice(0, 13)
  const win = planNoticeWindow(events)
  assert.equal(win.synthetic, true, '前置：夹具在 idle 上')
  const openWin = { synthetic: false, turn: 2, step: 1 }
  const plan = planRevertFromEvents(events, 3)
  const script = buildCommitScript({ mode: 'revert', seq: 3, win: openWin, plan })
  const disk = diskOf(script)
  const live = runLive(script)
  assert.deepEqual(disk.batch.map(e => e.type), ['system/message'])
  assert.deepEqual(live.events.map(normalize), disk.batch.map(normalize))
})

test('parity：plan.shadowedSeqs 为空不崩溃，seq/time 仍连续（边界记录）', () => {
  const plan = { startSeq: 3, endSeq: 3, shadowedSeqs: [] }
  const script = buildCommitScript({ mode: 'delete', seq: 3, win: { synthetic: true, turn: 9, step: 1 }, plan })
  const disk = diskOf(script, 100)
  assert.deepEqual(disk.batch.map(e => e.seq), disk.batch.map((_, i) => 100 + i))
  for (let i = 1; i < disk.batch.length; i++) assert.ok(disk.batch[i].time > disk.batch[i - 1].time)
  const marker = disk.batch.find(e => e.type === 'system/message')
  assert.deepEqual(marker.sourceEventSeqs, [], '空遮蔽集写空 sourceEventSeqs')
  assert.deepEqual(runLive(script).events.map(normalize), disk.batch.map(normalize))
})

test('旧 applyRestore 与新磁盘物化：非空重放逐事件等价（语义未漂移）', () => {
  const events = fixture()
  const plan = planRestore(events, 15)
  plan.turnStep = { turn: WIN.turn, step: WIN.step }
  const script = buildRestoreScript({ win: WIN, plan })
  const disk = diskOf(script).batch
  const old = runOldApplyRestore(plan, WIN)
  assert.deepEqual(old.map(normalize), disk.map(normalize))
})

test('旧 applyRestore vs 新脚本：空重放通知的 restoredSourceSeqs 现在一致（0.35.2 修复）', () => {
  // 旧 live 恒写 []；新 builder 曾省略空数组 → restoreProgress 判 legacy
  // （complete=true）→ 一次空重放通知后该 marker 永久 409。0.35.2 起统一写 []。
  const events = fixture()
  const plan = planRestore(events, 15, 2) // 空 replayable
  plan.turnStep = { turn: WIN.turn, step: WIN.step }
  const old = runOldApplyRestore(plan, WIN)
  const oldNotice = old.find(e => e.data && e.data.restoresSeq === 15)
  assert.deepEqual(oldNotice.data.restoredSourceSeqs, [], '旧 live 恒写空数组')
  const script = buildRestoreScript({ win: WIN, plan })
  const newNotice = diskOf(script).batch.find(e => e.data && e.data.restoresSeq === 15)
  assert.deepEqual(newNotice.data.restoredSourceSeqs, [], '新脚本同样写 []（不再省略）')
})
