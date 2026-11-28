/**
 * 0.34.2（M3）：live 与 disk 必须由同一份脚本驱动，物化结果逐事件等价。
 *
 * 归一化口径：去掉 seq/time/message.id（引擎/构造器各自生成），保留 type、
 * turn/step、surfaceOp、sourceEventSeqs、message.role/source/content 与 data 其余字段。
 * 任何一侧悄悄多写/漏写事件，这个测试都会红。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  planRestore,
  restoreProgress,
  planNoticeWindow,
  planRevertFromEvents,
} from '../src/ops-core.js'
import { applyScriptLive, buildCommitScript, buildRestoreScript, materializeDisk } from '../src/ops-write.js'

const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })

function baseEvents() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
    ev(3, 'user/message', { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问一' }] }, { surfaceOp: 'append' }),
    ev(4, 'assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'a4', role: 'assistant', source: { kind: 'model', provider: 't', model: 't' }, content: [{ type: 'text', text: '答一' }] } }, { surfaceOp: 'append' }),
    ev(5, 'user/message', { id: 'u5', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问二' }] }, { surfaceOp: 'append' }),
    ev(6, 'assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'a6', role: 'assistant', source: { kind: 'model', provider: 't', model: 't' }, content: [{ type: 'text', text: '答二' }] } }, { surfaceOp: 'append' }),
    ev(7, 'step/end', { turn: 1, step: 1 }),
    ev(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    // 自有 marker：遮蔽 3..6
    ev(
      9,
      'system/message',
      { turn: 2, step: 1, opsMarker: 'message-ops/v1', text: '[消息回滚] 已回滚到 seq 3 之后的 4 个节点', message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
      { sourceEventSeqs: [3, 4, 5, 6], surfaceOp: { op: 'replace', startSeq: 3, endSeq: 6 } },
    ),
    ev(10, 'step/end', { turn: 2, step: 1 }),
    ev(11, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
}

/** 归一化一个事件：去掉引擎/构造器各自生成的易变字段。 */
function normalize(event) {
  const { type, data, surfaceOp, sourceEventSeqs } = event
  const clone = JSON.parse(JSON.stringify({ data, surfaceOp, sourceEventSeqs }))
  // 重放副本的 source.rpcId 是 randomUUID（两侧各自生成），不参与等价比较。
  if (clone.data && clone.data.source) delete clone.data.source.rpcId
  if (clone.data && clone.data.message) {
    delete clone.data.message.id
    if (clone.data.message.source) delete clone.data.message.source.rpcId
    if (Array.isArray(clone.data.message.content)) clone.data.message.content = clone.data.message.content
  }
  if (clone.data) delete clone.data.id
  return {
    type,
    data: clone.data,
    surfaceOp: clone.surfaceOp === 'append' ? 'append' : clone.surfaceOp,
    sourceEventSeqs: clone.sourceEventSeqs,
  }
}

function runLive(script) {
  let seq = 500
  const events = []
  const session = {
    append(type, data, opts) {
      const event = { type, seq: seq++, time: 9000 + seq, data, ...(opts && opts.surfaceOp !== undefined ? { surfaceOp: opts.surfaceOp } : {}) }
      if (opts && opts.sourceEventSeqs !== undefined) event.sourceEventSeqs = opts.sourceEventSeqs
      events.push(event)
      return event
    },
  }
  applyScriptLive(session, script)
  return events
}

test('commit 脚本：live 与 disk 逐事件等价（含 marker 字段）', () => {
  // 不带 marker 的基础日志（否则 3..6 已被遮蔽，不是合法回撤目标）
  const events = baseEvents().slice(0, 9)
  const win = planNoticeWindow(events)
  const plan = planRevertFromEvents(events, 3)
  const script = buildCommitScript({ mode: 'revert', seq: 3, win, plan })
  const disk = materializeDisk(script, { startSeq: 100, baseTime: 5000, version: 4 }).batch
  const live = runLive(script)
  assert.deepEqual(live.map(normalize), disk.map(normalize))
  assert.equal(live.length, disk.length, 'eventSeqs 口径必须一致（全部写入事件）')
})

test('restore 脚本：live 与 disk 逐事件等价（notice + 多助手 step）', () => {
  const events = baseEvents()
  const win = planNoticeWindow(events)
  const progress = restoreProgress(events, 9)
  const plan = planRestore(events, 9, undefined, progress.restoredSeqs)
  plan.turnStep = { turn: win.turn, step: win.step }
  const script = buildRestoreScript({ win, plan })
  const disk = materializeDisk(script, { startSeq: 100, baseTime: 5000, version: 4 }).batch
  const live = runLive(script)
  assert.deepEqual(live.map(normalize), disk.map(normalize))
})

test('restore discard：live 与 disk 等价且零重放', () => {
  const events = baseEvents()
  const win = planNoticeWindow(events)
  const plan = planRestore(events, 9)
  plan.turnStep = { turn: win.turn, step: win.step }
  plan.discard = true
  const script = buildRestoreScript({ win, plan })
  const disk = materializeDisk(script, { startSeq: 100, baseTime: 5000, version: 4 }).batch
  const live = runLive(script)
  assert.deepEqual(live.map(normalize), disk.map(normalize))
  assert.equal(live.filter(e => e.type === 'user/message' || e.type === 'assistant/message').length, 0)
})
