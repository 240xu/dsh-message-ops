/**
 * 回撤语义回归（2026-11-28）—— 真机复现后锁死的四条。
 *
 * 真机环境：preview 实例（DSH_HOME=临时目录）+ 真实 Chrome/CDP，
 * 会话为 3 轮对话，依次执行「回撤 → 恢复 → 再回撤」。
 *
 * 1. **恢复出来的用户消息在界面上消失**：`replayEventData` 把 user/message 的 source
 *    写成 `plugin:@240xu/...`，宿主 `messageDefinition.start` 只把 `source.kind === 'user'`
 *    渲染成用户气泡，其余一律降级成 context 注入（`data-chat-flow-kind="context"`，
 *    收进「过程」折叠区，正文不可见）。真机实测：恢复两条用户消息后，页面上只剩
 *    两条助手回答，提问整段不见了。→ 重放必须保留 `kind:'user'`，用 `replayedFrom`
 *    标记副本（否则 `markCommitted` 会把副本当成「用户又说了话」而立即提交标记）。
 * 2. **dock 每行都显示同一个 seq**：`'#' + row.seq` 用的是 marker 自己的 seq，
 *    同一个 marker 的每个待恢复轮都显示相同数字（真机：三行全是 `#44`）。
 * 3. **undo 命令会选到非用户行**：`lastRevertable` 只判 visible/shadowed，
 *    回撤后最后一条可见节点是 marker 自己 → undo 拿 marker seq 去 POST → 409。
 * 4. **已失效（被后一条回撤遮蔽）的标记仍可恢复**：真机复现 —— 先回撤到第二条、
 *    再回撤到第一条，dock 里仍列出第一条回撤的待恢复轮；点恢复把「已被回撤掉」
 *    的第二、三条重新重放出来（surface 上明明已回撤干净）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { replayEventData, planRestore, buildMarkerEvent } from '../src/ops-core.js'
import { listMessages, markCommitted } from '../src/session-file.js'

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client.js'), 'utf8')

// ── 事件构造（真实 v4 形状）───────────────────────────────────────────────
const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
const userMsg = (seq, text, id) =>
  ev(
    seq,
    'user/message',
    { content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'r' + seq }, role: 'user', id: id || 'u' + seq },
    { surfaceOp: 'append' },
  )
const asstMsg = (seq, turn, step, text) =>
  ev(
    seq,
    'assistant/message',
    {
      turn,
      step,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'p', model: 'm' },
        id: 'a' + seq,
      },
      stream: [],
    },
    { surfaceOp: 'append' },
  )

/** 3 轮会话（turn 1 含 system prompt）。 */
function baseSession() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(
      2,
      'system/message',
      { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } },
      { surfaceOp: 'append' },
    ),
    userMsg(3, '第一问'),
    asstMsg(4, 1, 1, '第一答'),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(7, 'turn/start', { turn: 2 }),
    ev(8, 'step/start', { turn: 2, step: 1 }),
    userMsg(9, '第二问'),
    asstMsg(10, 2, 1, '第二答'),
    ev(11, 'step/end', { turn: 2, step: 1 }),
    ev(12, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ev(13, 'turn/start', { turn: 3 }),
    ev(14, 'step/start', { turn: 3, step: 1 }),
    userMsg(15, '第三问'),
    asstMsg(16, 3, 1, '第三答'),
    ev(17, 'step/end', { turn: 3, step: 1 }),
    ev(18, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
  ]
}

/** 在事件流尾部追加一个合成 turn 承载 marker（真实落盘形态），返回 marker seq。 */
function appendMarker(events, turn, startSeq, endSeq, shadowedSeqs) {
  const base = events[events.length - 1].seq + 1
  events.push(ev(base, 'turn/start', { turn, reason: 'message-ops' }))
  events.push(ev(base + 1, 'step/start', { turn, step: 1 }))
  const marker = buildMarkerEvent({
    seq: base + 2,
    time: 1,
    turnStep: { turn, step: 1 },
    text: 'x',
    startSeq,
    endSeq,
    shadowedSeqs,
  })
  events.push(marker)
  events.push(ev(base + 3, 'step/end', { turn, step: 1 }))
  events.push(ev(base + 4, 'turn/end', { turn, reason: { kind: 'completed' } }))
  return marker.seq
}

// ── ① 重放用户消息必须仍是「用户消息」─────────────────────────────────────
test('① 重放 user/message 的 source 必须是 user（否则宿主渲染成 context，正文不可见）', () => {
  const data = replayEventData({ type: 'user/message', seq: 12, text: '第二问' }, { turn: 4, step: 1 }, 4)
  assert.equal(data.role, 'user')
  assert.deepEqual(data.content, [{ type: 'text', text: '第二问' }])
  assert.equal(data.source.kind, 'user', 'kind=plugin:* 会被宿主 messageDefinition 降级成 context 注入')
  assert.equal(data.source.replayedFrom, 12, '副本必须自带可识别的重放来源，供 markCommitted 排除')
})

test('① v3 日志同样用 user source（v3 只对 system/message 强制 plugin kind）', () => {
  const data = replayEventData({ type: 'user/message', seq: 7, text: 'v3' }, { turn: 1, step: 1 }, 3)
  assert.equal(data.source.kind, 'user')
  assert.equal(data.source.replayedFrom, 7)
})

test('① 注入行重放保留原 source kind（不得伪装成用户发言）', () => {
  const injected = { kind: 'time-context', form: 'snapshot', sections: ['clock'] }
  const data = replayEventData(
    { type: 'user/message', seq: 21, text: 'Time sampled while preparing', source: injected },
    { turn: 4, step: 1 },
    4,
  )
  assert.equal(data.source.kind, 'time-context', '注入行副本必须仍是注入行（宿主按 context 渲染）')
  assert.equal(data.source.replayedFrom, 21)
  assert.equal(data.source.form, 'snapshot', '原 source 的其它字段一并保留')
})

test('① planRestore 把真实用户输入的 source 带进重放项；注入行不再是候选', () => {
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    userMsg(2, '真问题'),
    {
      type: 'user/message',
      seq: 3,
      time: 1,
      data: { content: [{ type: 'text', text: 'Time sampled' }], role: 'user', id: 'ctx', source: { kind: 'time-context' } },
      surfaceOp: 'append',
    },
    asstMsg(4, 1, 1, '答'),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const m = appendMarker(events, 2, 2, 4, [2, 3, 4])
  const plan = planRestore(events, m, undefined, null)
  const bySeq = new Map(plan.replayable.map(i => [i.seq, i]))
  assert.equal(bySeq.get(2).source.kind, 'user', '真实用户输入的 source 必须随项下发')
  // 0.28.0：注入行不是对话内容（宿主下一轮会重新注入），不得进重放计划 ——
  // 否则 dock 会为它生成「#35」这类无意义行，恢复还会把 system-reminder 再发一遍。
  assert.equal(bySeq.has(3), false, '注入行（time-context）不得进入重放计划')
  assert.equal(plan.skipped, 1, '被排除的注入行计入 skipped')
})

test('① 重放副本不得把 marker 误判成「已提交」（否则 dock 一恢复就消失）', () => {
  const msgs = [
    { seq: 3, type: 'user/message', role: 'user', sourceKind: 'user' },
    { seq: 5, type: 'system/message', role: 'system', marker: true },
    { seq: 7, type: 'user/message', role: 'user', sourceKind: 'user', replayed: true, replayedFrom: 3 },
  ]
  markCommitted(msgs)
  assert.equal(msgs[1].committed, false, '重放副本（replayed）不算真实用户输入')
})

test('① 真实用户输入仍会提交 marker（回归对照）', () => {
  const msgs = [
    { seq: 5, type: 'system/message', role: 'system', marker: true },
    { seq: 7, type: 'user/message', role: 'user', sourceKind: 'user' },
  ]
  markCommitted(msgs)
  assert.equal(msgs[0].committed, true)
})

test('① listMessages 暴露 replayed 标记（客户端/服务端同判）', () => {
  const events = [
    userMsg(3, '原文'),
    {
      type: 'user/message',
      seq: 9,
      time: 1,
      data: {
        content: [{ type: 'text', text: '副本' }],
        id: 'copy',
        role: 'user',
        source: { kind: 'user', rpcId: 'r', replayedFrom: 3 },
      },
      surfaceOp: 'append',
    },
  ]
  const msgs = listMessages(events)
  assert.equal(msgs.find(m => m.seq === 9).replayed, true)
  assert.equal(msgs.find(m => m.seq === 9).replayedFrom, 3)
  assert.equal(msgs.find(m => m.seq === 3).replayed, false)
})

test('② 折叠态预览取第一条待恢复轮的纯内容（不带 (+n) 计数）', () => {
  const previewOf = extractClientFn('dockPreviewOf')
  assert.equal(previewOf([{ preview: '第一条：你好', snippet: '第一条：你好 (+1)' }]), '第一条：你好')
  assert.equal(previewOf([{ snippet: 'seq 12..19' }]), 'seq 12..19', '整段行没有 preview 字段时退回 snippet')
  assert.equal(previewOf([]), '')
})

test('② dock 行文案：预览就是序号时不重复拼（#35 · #35）', () => {
  const text = extractClientFn('dockRowText', ['dockRowLabel'])
  assert.equal(text({ seq: 44, upTo: 13, snippet: '第二条：帮我数一下' }), '#13 · 第二条：帮我数一下')
  assert.equal(text({ seq: 44, upTo: 13, snippet: '#13' }), '#13', '同值只显示一次')
  assert.equal(text({ seq: 44, upTo: 35, snippet: '#35' }), '#35', '旧实现会拼接成「#35 · #35」')
  assert.equal(text({ seq: 44, upTo: 13, snippet: '' }), '#13')
})

test('③ 生产链路：/messages 行表必须带 sourceKind，/undo 才选得到目标（0.27 的假绿）', () => {
  // 0.27 的 pickRevertTarget 要求 row.sourceKind === 'user'，但 fetchRows 的行表
  // 当时**没有这个字段** —— 生产里 /undo 永远选不到目标，而单元测试用手造行是绿的。
  const rowsOf = extractClientFn('revertRowsOf')
  const pick = extractClientFn('pickRevertTarget', ['isRevertTarget'])
  const payload = {
    messages: [
      { seq: 6, role: 'user', sourceKind: 'user', snippet: '第一问', fullText: '第一问', visible: true },
      { seq: 7, role: 'assistant', sourceKind: null, snippet: '第一答', visible: true },
      { seq: 9, role: 'user', sourceKind: 'tool-jobs', snippet: '<system-reminder> injected', fullText: 'x', visible: true },
      { seq: 12, role: 'user', sourceKind: 'user', snippet: '第二问', fullText: '第二问', visible: true },
      { seq: 13, role: 'user', sourceKind: 'time-context', snippet: 'Time sampled', fullText: 'y', visible: true },
      { seq: 20, role: 'user', sourceKind: 'user', snippet: '已遮蔽', fullText: 'z', visible: false, shadowed: true },
    ],
  }
  const rows = rowsOf(payload)
  // 行表保留真实用户输入（含已遮蔽的行：配对与回填仍需要它），注入行/助手行剔除。
  assert.deepEqual(rows.map(r => r.seq), [6, 12, 20], '注入行 / 助手行剔除；遮蔽行保留给配对与回填')
  assert.equal(rows[0].sourceKind, 'user', '行表必须带 sourceKind（否则 pickRevertTarget 永不命中）')
  assert.equal(rows[0].fullText, '第一问', '回填仍要全文')
  assert.equal(pick(rows).seq, 12, '/undo 必须选到最后一条可见真实用户输入')
})

test('③ 恢复失败（409 标记已失效）后必须重拉贴条，不留死按钮', () => {
  const start = src.indexOf('const restoreRow = row =>')
  assert.ok(start >= 0, '找不到 restoreRow')
  const body = src.slice(start, src.indexOf('// 0.5.2（P2）', start))
  const catchAt = body.indexOf('.catch(')
  assert.ok(catchAt > 0, '找不到失败分支')
  const tail = body.slice(catchAt)
  assert.match(tail, /emitChanged\(\)/, '失败后必须 emitChanged 让 dock 重拉（否则坏行一直挂着）')
})

// ── ② dock 行标签 ─────────────────────────────────────────────────────────
test('② dock 行标签用本轮 upTo，不用 marker 自身 seq（否则每行同号）', () => {
  const label = extractClientFn('dockRowLabel')
  assert.equal(label({ seq: 44, upTo: 13, snippet: 'x' }), '#13')
  assert.equal(label({ seq: 44, upTo: 19, snippet: 'y' }), '#19')
  assert.equal(label({ seq: 44, upTo: null, snippet: 'z' }), '#44', '整段行（无 upTo）才退回 marker seq')
})

// ── ③ /undo 目标选择 ──────────────────────────────────────────────────────
test('③ /undo 只选「当前可见的真实用户输入」，不得选 marker / 助手 / 注入行', () => {
  const pick = extractClientFn('pickRevertTarget', ['isRevertTarget'])
  const rows = [
    { seq: 3, role: 'user', sourceKind: 'user', visible: true, fullText: '三' },
    { seq: 4, role: 'assistant', sourceKind: 'model', visible: true },
    { seq: 9, role: 'user', sourceKind: 'user', visible: true, fullText: '九' },
    { seq: 10, role: 'assistant', sourceKind: 'model', visible: true },
    { seq: 20, role: 'user', sourceKind: 'tool-jobs', visible: true, fullText: '注入' }, // 注入行
    { seq: 44, role: 'system', sourceKind: null, visible: true, marker: true, fullText: 'm' }, // marker 自己
    // 宿主自己的 user rewind：user/message + replace + 空 content —— 不是可回撤目标
    { seq: 50, role: 'user', sourceKind: 'user', visible: true, marker: true, fullText: '' },
  ]
  assert.equal(pick(rows).seq, 9, '最后一条真实用户输入是 9（20 是注入、44 是 marker）')
  assert.equal(pick([{ seq: 44, role: 'system', visible: true, marker: true }]), null, '只有 marker 时没有可回撤目标')
  assert.equal(
    pick([{ seq: 9, role: 'user', sourceKind: 'user', visible: true, shadowed: true }]),
    null,
    '已遮蔽的不能当目标（回撤刚落盘的窗口）',
  )
})

// ── ④ 失效标记不得再被恢复 ────────────────────────────────────────────────
test('④ 被后一条回撤遮蔽的 marker：服务端 planRestore 必须 409', () => {
  const events = baseSession()
  const m1 = appendMarker(events, 4, 9, 16, [9, 10, 15, 16])
  const m2 = appendMarker(events, 5, 3, m1, [3, 4, m1])
  assert.ok(m2 > m1)
  assert.throws(
    () => planRestore(events, m1, undefined, null),
    err => err.status === 409 && /shadowed|superseded/i.test(err.message),
    '恢复已被后一条回撤遮蔽的 marker 会把用户已回撤掉的内容重新重放出来',
  )
  const plan = planRestore(events, m2, undefined, null)
  assert.deepEqual(
    plan.replayable.map(i => i.seq),
    [3, 4],
  )
})

test('④ 客户端 activeMarkers 必须排除已被后续回撤取代的 marker（dock 不再列失效行）', () => {
  const isActive = extractClientFn('isActiveMarker')
  assert.equal(isActive({ marker: true, superseded: true }), false)
  assert.equal(isActive({ marker: true, superseded: false, restoreComplete: false, committed: false }), true)
  assert.equal(isActive({ marker: true, committed: true }), false)
  assert.equal(isActive({ marker: true, restoreComplete: true }), false)
  assert.equal(isActive({ marker: false }), false)
})

// ── 客户端源码抽取（与 fork-dom-behavior 同款：只抽纯函数，不跑 React）──────
/**
 * 抽取并执行 client.js 里的纯函数。
 * @param name - 要执行的函数名
 * @param deps - 该函数引用的同文件纯函数（按顺序拼进同一作用域）
 */
function extractClientFn(name, deps = []) {
  const bodyOf = target => {
    const at = src.indexOf('function ' + target)
    assert.ok(at > 0, 'client.js 里找不到 function ' + target)
    let depth = 0
    let started = false
    for (let i = at; i < src.length; i++) {
      if (src[i] === '{') {
        depth++
        started = true
      } else if (src[i] === '}') {
        depth--
        if (started && depth === 0) return src.slice(at, i + 1)
      }
    }
    throw new Error('函数体未闭合: ' + target)
  }
  const code = deps.map(bodyOf).concat(bodyOf(name)).join('\n')
  // eslint-disable-next-line no-new-func
  return new Function(code + '\nreturn ' + name)()
}
