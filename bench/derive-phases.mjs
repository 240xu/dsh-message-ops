#!/usr/bin/env node
/**
 * bench/derive-phases.mjs — `deriveFromEvents` 各阶段的耗时拆解（纯合成事件，不读盘）。
 *
 * 为什么存在：137MB 会话冷读 19.5s 里到底哪一段是「派生」、哪一段是「按 marker 数
 * 放大」的，需要可复现的拆解；同时用来盯住 O(n²)（foldSurfaceNodes 的 indexOf/splice
 * 与「每个 marker 再扫一遍事件」两类历史热点）。
 *
 * 用法：
 *   node bench/derive-phases.mjs                  # 100k 事件、20 个 marker
 *   node bench/derive-phases.mjs 25000            # 指定事件数
 *   node bench/derive-phases.mjs 100000 --markers 0 --text 800
 *   node bench/derive-phases.mjs --scale          # 25k / 50k / 100k 三档看线性度
 *   node bench/derive-phases.mjs --json
 *
 * 输出：每个阶段一行（毫秒）＋一行汇总；各阶段耗时之和应与 `deriveFromEvents` 总耗时
 * 同量级（阶段是逐项复刻，不是插桩，故允许 ±10% 的重复口径）。
 */
import { performance } from 'node:perf_hooks'
import {
  listMessages,
  computeShadowed,
  turnBounds,
  markCommitted,
  collapsedSnippet,
  messageText,
  messageTextFull,
  readReplaceOp,
} from '../src/session-file.js'
import {
  buildRestoreIndex,
  diskSurfaceNodes,
  supersededMarkers,
  restoreProgressFromIndex,
  pendingRestoreTurnsFromIndex,
} from '../src/ops-core.js'
import { _internals } from '../src/index.js'
import { primeDerivedIncremental } from '../src/derived-incremental.js'

const { deriveFromEvents } = _internals
const args = process.argv.slice(2)
const asJson = args.includes('--json')
const scale = args.includes('--scale')
const flag = (name, fallback) => {
  const at = args.indexOf('--' + name)
  return at >= 0 && args[at + 1] !== undefined ? Number.parseInt(args[at + 1], 10) : fallback
}
const positional = args.find(value => /^\d+$/.test(value))
const count = positional ? Number.parseInt(positional, 10) : 100000
const textLen = flag('text', 240)
const markerCount = flag('markers', 20)

/**
 * 造一条「每轮 user/assistant/tool/call/tool/result + 结构性事件」的合成事件流，
 * 并按比例插入 message-ops 自己的 replace marker 与恢复 notice（触发 marker 路径）。
 * @param {number} target 目标事件数
 * @returns {Array<object>} 事件数组
 */
function buildEvents(target) {
  const events = []
  let seq = 0
  let turn = 0
  const push = (type, data, extra) => {
    const event = { type, seq: seq++, time: 1_790_000_000_000 + seq, data, ...(extra || {}) }
    events.push(event)
    return event
  }
  const text = (seed, len) => {
    let value = ''
    let i = 0
    while (value.length < len) {
      value += `chunk${seed}-${i} 中文样本 token `
      i += 1
    }
    return value.slice(0, len)
  }
  push('session/title', { title: 'bench derive-phases' })
  const markerEvery = markerCount > 0 ? Math.max(4, Math.floor(target / markerCount / 8)) : 0
  let lastMarker = null
  while (events.length < target) {
    turn += 1
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    const userSeq = push(
      'user/message',
      { id: `u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: text(turn, textLen) }] },
      { surfaceOp: 'append' },
    ).seq
    const assistantSeq = push(
      'assistant/message',
      {
        turn,
        step: 1,
        stream: [],
        message: {
          id: `a${turn}`,
          role: 'assistant',
          source: { kind: 'model', provider: 'bench', model: 'bench' },
          content: [{ type: 'text', text: text(turn + 1, textLen) }, { type: 'text', text: text(turn + 2, 40) }],
        },
      },
      { surfaceOp: 'append' },
    ).seq
    push('tool/call', { turn, step: 1, callId: `c${turn}`, name: 'read', input: { path: '/tmp/x' } })
    push('tool/result', { turn, step: 1, callId: `c${turn}`, content: [{ type: 'text', text: text(turn + 3, textLen * 4) }] })
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
    // 每 markerEvery 轮打一条 replace marker + 上一条的恢复 notice，制造真实 marker 路径。
    if (markerEvery > 0 && turn % markerEvery === 0) {
      if (lastMarker) {
        push('system/message', {
          turn,
          step: 1,
          message: { id: `n${turn}`, role: 'system', content: [] },
          restoresSeq: lastMarker.markerSeq,
          restoredSourceSeqs: [lastMarker.userSeq],
          text: '[消息恢复] bench notice',
        })
      }
      const marker = {
        type: 'system/message',
        seq: seq++,
        time: 1_790_000_000_000 + seq,
        // 端点必须是 surface 节点（user/message 与 assistant/message），否则折叠会走
        // 「端点不在节点表」的数值回退分支，测不到主路径。
        surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: assistantSeq },
        sourceEventSeqs: [userSeq],
        data: {
          turn,
          step: 1,
          message: { id: `m${turn}`, role: 'system', content: [] },
          text: `[消息回滚] 已回滚到 seq ${userSeq}`,
          opsMarker: 'message-ops/v1',
        },
      }
      events.push(marker)
      lastMarker = { markerSeq: marker.seq, userSeq }
    }
  }
  return events
}

/**
 * 逐阶段复刻 `deriveFromEvents` 的扫描顺序，返回各阶段耗时。
 * @param {object} header 会话头
 * @param {Array} events 事件数组
 * @returns {object} 各阶段毫秒
 */
function measurePhases(header, events) {
  const out = {}
  let t = performance.now()
  const messages = listMessages(events)
  out.listMessages = performance.now() - t
  t = performance.now()
  computeShadowed(events)
  out.computeShadowed = performance.now() - t
  const needMarkers = messages.some(message => message.marker === true)
  let restoreIndex = null
  let superseded = null
  if (needMarkers) {
    t = performance.now()
    restoreIndex = buildRestoreIndex(events)
    out.buildRestoreIndex = performance.now() - t
    t = performance.now()
    diskSurfaceNodes(events) // 独立折叠一次：buildRestoreIndex 内部那次无法单独计时
    out.foldSurfaceNodes = performance.now() - t
    t = performance.now()
    superseded = supersededMarkers(events)
    out.supersededMarkersAlone = performance.now() - t
    t = performance.now()
    supersededMarkers(events, restoreIndex && restoreIndex.fold) // 0.49 起可复用折叠结果
    out.supersededMarkersReuseFold = performance.now() - t
  } else {
    out.buildRestoreIndex = 0
    out.foldSurfaceNodes = 0
    out.supersededMarkersAlone = 0
    out.supersededMarkersReuseFold = 0
  }
  t = performance.now()
  const seqText = needMarkers ? new Map() : null
  if (seqText) {
    for (const event of events) {
      if (!event || typeof event.seq !== 'number') continue
      if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
      if (event.type === 'user/message' && ((event.data || {}).source || {}).kind !== 'user') continue
      const value = messageText(event)
      if (value && value.trim()) seqText.set(event.seq, value.trim().replace(/\s+/g, ' ').slice(0, 80))
    }
  }
  out.seqTextLegacy = performance.now() - t
  t = performance.now()
  const seqTextFast = needMarkers ? new Map() : null
  if (seqTextFast) {
    for (const event of events) {
      if (!event || typeof event.seq !== 'number') continue
      if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
      if (event.type === 'user/message' && ((event.data || {}).source || {}).kind !== 'user') continue
      const value = messageText(event)
      if (value && value.trim()) seqTextFast.set(event.seq, collapsedSnippet(value, 80))
    }
  }
  out.seqTextBounded = performance.now() - t
  t = performance.now()
  if (needMarkers) {
    for (const message of messages) {
      if (!message || message.marker !== true) continue
      if (superseded && superseded.has(message.seq)) message.superseded = true
      const progress = restoreProgressFromIndex(restoreIndex, message.seq)
      if (!progress) continue
      const range = readReplaceOp((restoreIndex && restoreIndex.bySeq.get(message.seq)) || null)
      if (range) message.range = range
      pendingRestoreTurnsFromIndex(restoreIndex, message.seq, progress).map(group => ({
        upTo: group.seqs[group.seqs.length - 1],
        count: group.seqs.length,
        preview: group.seqs.reduce((hit, seq) => (hit != null ? hit : seqText.has(seq) ? seqText.get(seq) : null), null) || '#' + group.turnSeq,
      }))
    }
  }
  out.markerProgress = performance.now() - t
  t = performance.now()
  markCommitted(messages)
  out.markCommitted = performance.now() - t
  t = performance.now()
  const bounds = turnBounds(events)
  out.turnBounds = performance.now() - t
  t = performance.now()
  const turnStartSeq = {}
  for (const [turn, seq] of bounds.starts) turnStartSeq[turn] = seq
  const enclosing = new Map()
  let openTurnStart = null
  for (const event of events) {
    if (!event || typeof event.seq !== 'number') continue
    if (event.type === 'turn/start') {
      openTurnStart = event.seq
      continue
    }
    if (event.type === 'turn/end') {
      openTurnStart = null
      continue
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message' && event.type !== 'system/message') continue
    const ownTurn = event.data && event.data.turn
    const startSeq = Number.isSafeInteger(ownTurn) && turnStartSeq[ownTurn] != null ? turnStartSeq[ownTurn] : openTurnStart
    enclosing.set(event.seq, startSeq ?? null)
  }
  out.enclosingTurn = performance.now() - t
  t = performance.now()
  // 顺序与 deriveFromEvents 一致：先列 80 字预览，再建 160 字折叠摘要。
  for (const message of messages) {
    if (message && typeof message.seq === 'number') message.turnStartSeq = enclosing.get(message.seq) ?? null
  }
  out.turnStartSeq = performance.now() - t
  t = performance.now()
  const rowSeqs = new Set()
  for (const message of messages) if (message && typeof message.seq === 'number') rowSeqs.add(message.seq)
  const messageTexts = new Map()
  for (const event of events) {
    if (!event || typeof event.seq !== 'number' || !rowSeqs.has(event.seq)) continue
    messageTexts.set(event.seq, messageTextFull(event))
  }
  out.messageTextIndex = performance.now() - t
  t = performance.now()
  let sessionTitle = null
  for (const event of events) {
    if (event && event.type === 'session/title' && event.data && typeof event.data.title === 'string' && event.data.title.trim()) {
      sessionTitle = event.data.title.trim()
    }
  }
  out.sessionTitle = performance.now() - t
  out._derived = { messages, seqText, messageTexts, sessionTitle }
  return out
}

function runOne(eventCount) {
  const events = buildEvents(eventCount)
  const header = { type: 'session', version: 4, id: 'session-bench', createdAt: 1, cwd: '/tmp/bench' }
  // 预热一次（JIT/内联缓存），再用同样的事件量做正式测量。
  deriveFromEvents(header, events.slice(0, Math.min(events.length, 5000)))
  const phases = measurePhases(header, events)
  const derivedScratch = phases._derived
  delete phases._derived
  const t0 = performance.now()
  const derived = deriveFromEvents(header, events)
  const totalMs = performance.now() - t0
  const tPrime = performance.now()
  const primed = primeDerivedIncremental(derived, events)
  const primeMs = performance.now() - tPrime
  const phaseSum = Object.values(phases).reduce((sum, value) => sum + value, 0)
  let textChars = 0
  for (const value of derivedScratch.messageTexts.values()) textChars += value.length
  return {
    events: events.length,
    messages: derived.messages.length,
    markers: derived.messages.filter(message => message.marker === true).length,
    textChars,
    phasesMs: Object.fromEntries(Object.entries(phases).map(([key, value]) => [key, +value.toFixed(2)])),
    phaseSumMs: +phaseSum.toFixed(2),
    deriveMs: +totalMs.toFixed(2),
    primeMs: +primeMs.toFixed(2),
    primed,
  }
}

const cases = scale ? [Math.floor(count / 4), Math.floor(count / 2), count] : [count]
const rows = cases.map(eventCount => runOne(eventCount))
if (asJson) {
  console.log(JSON.stringify({ textLen, markerCount, rows }))
} else {
  for (const row of rows) {
    console.log(
      `events=${row.events} messages=${row.messages} markers=${row.markers} textChars=${row.textChars} ` +
        `derive=${row.deriveMs}ms phaseSum=${row.phaseSumMs}ms prime=${row.primeMs}ms primed=${row.primed}`,
    )
    for (const [phase, value] of Object.entries(row.phasesMs)) console.log(`  ${phase.padEnd(20)} ${value}ms`)
  }
}
