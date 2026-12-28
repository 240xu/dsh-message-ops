/**
 * 派生管线随机对拍（property test）。
 *
 * 锁的是三条**行为**契约：
 *  1. `deriveFromEvents(header, events)` 与「写后增量」逐字段一致：从**空派生**开始，
 *     把同一批事件按随机批次大小喂给 `applyDerivedBatch`（模拟每次写盘后的缓存接管），
 *     `messages / shadowed / turnEndSeq / sessionTitle` 以及 `/text`·`/search` 复用的
 *     消息全文索引必须与一次性全量派生完全相等。任何不一致都打印**最小复现事件序列**
 *     （逐批回放到第一个发散的批次）。
 *  2. `planRevert` / `planRestore` 的判定不因派生来源（全量 vs 增量缓存）改变：
 *     两套派生对象上收集到的判定结果必须逐项相等。同时锁「同一批事件的两种读取路径」
 *     —— live 面 `planRevert({nodes})` 与磁盘面 `planRevertFromEvents(events)` 判定一致；
 *     索引版 `restoreProgressFromIndex` 与直算版 `restoreProgress` 逐字段一致。
 *  3. 事件流里混入宿主态事件（compaction checkpoint / 系统提示改写 / tool 改写 —— 都是
 *     replace 但不是本插件 marker）时：这些事件出现在**写批次**里必须 fail-closed 抛
 *     `NotIncrementalError`（调用方退回全量）；出现在**批次之前的日志前缀**里时，增量
 *     合并本插件批次仍必须与全量派生逐字段一致。
 *
 * 事件形状不是瞎编的，依据实现逐条确认（见 src/session-file.js 的 listMessages /
 * readReplaceOp / messageTextFull，src/ops-core.js 的 buildMarkerEvent /
 * buildRestoreNoticeEvent / buildReplayEvent / foldSurfaceNodes，src/derived-incremental.js
 * 的 BATCH_EVENT_TYPES）：
 *  - 只有 11 种事件会进写批次：user/assistant/system/developer message、tool/call、
 *    tool/result、turn/start、turn/end、step/start、step/end、session/title；
 *  - 自有 marker / 恢复 notice 必须带 `data.opsMarker === 'message-ops/v1'`（或正文前缀），
 *    marker 是 `surfaceOp: {op:'replace', startSeq, endSeq}` + `sourceEventSeqs`；
 *  - 反向区间 replace（startSeq > endSeq）在宿主是节点序区间、靠 `sourceEventSeqs`
 *    推导遮蔽集，只出现在宿主事件里（插件只写正向 marker）；
 *  - 随机源是固定 seed 的 mulberry32：同一 seed 永远复现同一事件流。
 *
 * 规模：纯插件流 220 组（每组 50–200 事件，分批大小 1..12 / 单批 / 逐事件三种模式），
 * 宿主混流 60 组（每组 50–200 事件 + 3–5 个写批次）。目标整文件 < 5s。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

process.env.DSH_HOME = makeTempDir('dsh-msgops-derived-fuzz-')

const { _internals } = await import('../src/index.js')
const { applyDerivedBatch, derivedTextsOf, NotIncrementalError } = await import('../src/derived-incremental.js')
const core = await import('../src/ops-core.js')
const { messageTextFull } = await import('../src/session-file.js')

const BASE = 1790000000000
const HEADER = {
  type: 'session',
  version: 4,
  id: 'session-f0f0f0f0-1111-4222-8333-444444444444',
  createdAt: 1234,
  cwd: '/tmp/derived-fuzz',
  delegationDepth: 0,
  isSeeded: false,
}
const MODEL = { kind: 'model', provider: 'fuzz-provider', model: 'fuzz-model' }
const SYSTEM_SOURCE = { kind: 'system-prompt' }

const SURFACE_TYPES = new Set(['user/message', 'assistant/message', 'system/message', 'developer/message', 'tool/result'])
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message', 'system/message', 'developer/message'])

/** 确定性 PRNG（对拍必须可复现）。 */
function mulberry32(seed) {
  let state = seed >>> 0
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 随机文本（覆盖中文/英文/CRLF/多空白/长单行/emoji）。 */
function randomText(rand, turn) {
  const roll = rand()
  if (roll < 0.12) return ''
  if (roll < 0.2) return '   \t\n  '
  if (roll < 0.34) return `问题${turn}：` + '长'.repeat(90) + '尾部'
  if (roll < 0.44) return `line-${turn}\r\n第二行\r\n第三行`
  if (roll < 0.56) return 'emoji😀🚀 代理对'
  if (roll < 0.66) return 'x'.repeat(220)
  if (roll < 0.78) return `中文内容 ${turn} — mixed English`
  return `短问题 ${turn}`
}

/** 随机多段 content（含空白段、空段、非 text 段）。 */
function randomContent(rand, turn) {
  if (rand() < 0.2) return []
  const segs = [{ type: 'text', text: randomText(rand, turn) }]
  if (rand() < 0.45) segs.push({ type: 'text', text: rand() < 0.5 ? '   ' : randomText(rand, turn + 1000) })
  if (rand() < 0.2) segs.push({ type: 'reasoning', text: '过程不应进全文' })
  if (rand() < 0.25) segs.push({ type: 'text', text: '第二段\r\n换行' })
  return segs
}

/**
 * 创建一个模拟会话流构造器。
 *
 * `nodes` 与 `foldSurfaceNodes` 同步维护（surface 节点序），`markers` 只记录自有
 * 回撤/删除 marker 的遮蔽集，供 notice 选恢复子集。
 * @param {number} seed 随机种子
 * @returns {object} 构造器状态
 */
function makeState(seed) {
  return {
    rand: mulberry32(seed),
    events: [],
    nodes: [],
    markers: [],
    userRows: [],
    assistantRows: [],
    seq: -1,
    turn: 0,
    step: 1,
  }
}

/** 下一个事件 seq（偶尔留编号空洞：日志可以有缺口，增量只要求严格递增）。 */
function nextSeq(s) {
  s.seq += 1 + (s.rand() < 0.08 ? 1 + Math.floor(s.rand() * 3) : 0)
  return s.seq
}

/** 追加一条事件（随机省略 time、附加无关字段：它们不得影响任何派生结果）。 */
function addEvent(s, type, data, extra) {
  const seq = nextSeq(s)
  const event = { type, seq, time: BASE + seq, data, ...(extra || {}) }
  if (s.rand() < 0.1 && !('time' in (extra || {}))) delete event.time
  if (s.rand() < 0.15) event.clientMeta = { noise: Math.floor(s.rand() * 1e9) }
  if (s.rand() < 0.1) event['乱序字段'] = '无关值'
  s.events.push(event)
  return event
}

/** 追加 surface 事件并同步节点表（append 才进节点表，replace 由调用方折叠）。 */
function addSurface(s, type, data, extra) {
  const event = addEvent(s, type, data, extra)
  if (SURFACE_TYPES.has(type)) s.nodes.push(event.seq)
  return event
}

/** 轮次/步骤坐标（marker/notice/replay 的 v4 关系字段必须是打开的 turn/step）。 */
function turnStep(s) {
  return { turn: Math.max(1, s.turn), step: Math.max(1, s.step) }
}

/** 按 foldSurfaceNodes 的语义同步节点表（正向区间 splice；端点缺失走数值回退）。 */
function foldMarkerIntoNodes(s, event, startSeq, endSeq, sourceSeqs) {
  const startIdx = s.nodes.indexOf(startSeq)
  const endIdx = s.nodes.indexOf(endSeq)
  if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
    s.nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
    return
  }
  let kept
  if (startSeq <= endSeq) {
    kept = s.nodes.filter(seq => seq < startSeq || seq > endSeq)
  } else {
    const removed = new Set(core.expandSourceSeqs(sourceSeqs))
    kept = s.nodes.filter(seq => !removed.has(seq))
  }
  kept.push(event.seq)
  s.nodes.length = 0
  s.nodes.push(...kept)
}

/** 自有 marker：正向区间（端点可能是当前节点 → fold 命中；也可能是历史 seq → 数值回退）。 */
function pushMarker(s, { orphan = false, legacyCredential = false } = {}) {
  if (s.nodes.length < 2) return null
  const startIdx = Math.floor(s.rand() * (s.nodes.length - 1))
  const endIdx =
    s.rand() < 0.5 ? s.nodes.length - 1 : startIdx + Math.floor(s.rand() * (s.nodes.length - startIdx))
  const shadowed = s.nodes.slice(startIdx, endIdx + 1)
  let startSeq = shadowed[0]
  let endSeq = shadowed[shadowed.length - 1]
  if (orphan) {
    // 历史/伪造 marker：区间端点已不在节点表上（宿主折叠端点解析不到 → 数值回退）。
    const nonNodes = s.events.filter(e => !s.nodes.includes(e.seq)).map(e => e.seq)
    startSeq = nonNodes.length > 0 ? nonNodes[Math.floor(s.rand() * nonNodes.length)] : Math.max(0, startSeq - 2)
    endSeq = startSeq + 2
    if (startSeq > endSeq) [startSeq, endSeq] = [endSeq, startSeq]
  }
  const seq = nextSeq(s)
  const text = `[消息回滚] 随机 marker ${seq}`
  let event
  if (legacyCredential) {
    // 历史 marker 形状：没有 sourceEventSeqs 凭据，只能走数值区间（planRestore 的 numeric 回退）。
    event = {
      type: 'system/message',
      seq,
      time: BASE + seq,
      data: {
        ...turnStep(s),
        message: { id: `mk${seq}`, role: 'system', source: SYSTEM_SOURCE, content: [] },
        text,
        opsMarker: 'message-ops/v1',
      },
      surfaceOp: { op: 'replace', startSeq, endSeq },
    }
    s.events.push(event)
  } else {
    event = core.buildMarkerEvent({
      seq,
      time: BASE + seq,
      turnStep: turnStep(s),
      text,
      version: 4,
      startSeq,
      endSeq,
      shadowedSeqs: orphan ? s.events.filter(e => e.seq >= startSeq && e.seq <= endSeq).map(e => e.seq) : shadowed,
    })
    s.events.push(event)
  }
  foldMarkerIntoNodes(s, event, startSeq, endSeq, event.sourceEventSeqs)
  s.markers.push({ seq, shadowed: event.sourceEventSeqs ? core.expandSourceSeqs(event.sourceEventSeqs) : null, startSeq, endSeq })
  return event
}

/** 该 marker 当前的可重放候选（= isReplayableMessage + messageTextFull 非空的遮蔽集成员）。 */
function candidatesOf(s, marker) {
  const bySeq = new Map(s.events.map(e => [e.seq, e]))
  const list = []
  for (const e of s.events) {
    if (!e || typeof e.seq !== 'number' || !e.seq < 0) continue
    const inRange =
      marker.shadowed !== null
        ? marker.shadowed.includes(e.seq)
        : e.seq >= marker.startSeq && e.seq <= marker.endSeq
    if (!inRange) continue
    if (!isReplayable(e)) continue
    if (!messageTextFull(e).trim()) continue
    list.push(e.seq)
  }
  return list
}

/** 与 ops-core 的 isReplayableMessage 同判据（该函数不导出，测试按实现复刻并单独锁）。 */
function isReplayable(e) {
  if (!e) return false
  if (e.type === 'assistant/message') return true
  if (e.type !== 'user/message') return false
  const d = e.data || {}
  const source =
    d.source && typeof d.source === 'object'
      ? d.source
      : d.message && d.message.source && typeof d.message.source === 'object'
        ? d.message.source
        : null
  if (!source) return true
  return source.kind === 'user'
}

/** 恢复 notice：合法 v4 形状（含 restoredSourceSeqs）、discard、legacy（无该字段）。 */
function pushNotice(s, marker) {
  const candidates = candidatesOf(s, marker)
  const restored = candidates.filter(() => s.rand() < 0.5)
  const discard = s.rand() < 0.12
  const legacy = s.rand() < 0.2
  const seq = nextSeq(s)
  const text = `[消息恢复] notice ${seq}`
  let data
  if (legacy) {
    data = {
      ...turnStep(s),
      message: { id: `nt${seq}`, role: 'system', source: SYSTEM_SOURCE, content: [] },
      text,
      opsMarker: 'message-ops/v1',
      restoresSeq: marker.seq,
    }
  } else {
    data = core.buildRestoreNoticeEvent({
      seq,
      time: BASE + seq,
      turnStep: turnStep(s),
      text,
      restoreSeq: marker.seq,
      discard,
      restoredSourceSeqs: restored,
      version: 4,
    }).data
  }
  const event = { type: 'system/message', seq, time: BASE + seq, data, surfaceOp: 'append' }
  s.events.push(event)
  s.nodes.push(seq)
  return event
}

/** restore 重放副本（产品形状：user 副本保留 kind:'user' + replayedFrom，assistant 副本沿用原 source）。 */
function pushReplayCopies(s) {
  if (s.userRows.length > 0) {
    const item = s.userRows[Math.floor(s.rand() * s.userRows.length)]
    const seq = nextSeq(s)
    const event = core.buildReplayEvent({
      seq,
      time: BASE + seq,
      version: 4,
      item: { seq: item.seq, type: 'user/message', id: `ur${seq}`, text: '重放的提问', source: { kind: 'user' } },
      turnStep: turnStep(s),
    })
    s.events.push(event)
    s.nodes.push(seq)
  }
  if (s.assistantRows.length > 0) {
    const item = s.assistantRows[Math.floor(s.rand() * s.assistantRows.length)]
    const seq = nextSeq(s)
    const event = core.buildReplayEvent({
      seq,
      time: BASE + seq,
      version: 4,
      item: { seq: item.seq, type: 'assistant/message', id: `ar${seq}`, text: '重放的回答', source: MODEL },
      turnStep: turnStep(s),
    })
    s.events.push(event)
    s.nodes.push(seq)
  }
}

/** 产品写的合成 turn 窗口（turn/start reason:'message-ops' … turn/end）。 */
function pushSyntheticWindow(s) {
  s.turn += 1
  const win = s.turn
  s.step = 1
  addEvent(s, 'turn/start', { turn: win, reason: 'message-ops' })
  addEvent(s, 'step/start', { turn: win, step: 1 })
  s.step = 1
  pushReplayCopies(s)
  if (s.markers.length > 0 && s.rand() < 0.6) {
    pushNotice(s, s.markers[Math.floor(s.rand() * s.markers.length)])
  }
  addEvent(s, 'step/end', { turn: win, step: 1 })
  addEvent(s, 'turn/end', { turn: win, reason: { kind: 'completed' } })
}

/** 用户消息（v4 / v3 / 注入行 / 重放副本）。 */
function pushUserMessage(s) {
  if (s.rand() < 0.12) {
    // v3/旧日志形状：data.message 包一层，没有 producer-owned source。
    const event = addSurface(s, 'user/message', { id: `u3-${s.seq + 1}`, message: { role: 'user', content: randomContent(s.rand, s.turn) } })
    s.userRows.push(event)
    return
  }
  const injected = s.rand() < 0.18
  const replay = !injected && s.rand() < 0.1 && s.userRows.length > 0
  const source = injected
    ? { kind: s.rand() < 0.5 ? 'time-context' : 'runtime-context' }
    : replay
      ? { kind: 'user', replayedFrom: s.userRows[Math.floor(s.rand() * s.userRows.length)].seq }
      : { kind: 'user' }
  const seq = nextSeq(s)
  const event = {
    type: 'user/message',
    seq,
    time: BASE + seq,
    data: { id: `u-${seq}`, role: 'user', source, content: randomContent(s.rand, s.turn) },
    surfaceOp: s.rand() < 0.5 ? 'append' : undefined,
  }
  if (s.rand() < 0.12) delete event.time
  s.events.push(event)
  s.nodes.push(seq)
  s.userRows.push({ seq, source })
}

/** 助手消息（v4 标准形状；含空 content / 多段）。 */
function pushAssistantMessage(s) {
  const seq = nextSeq(s)
  const event = {
    type: 'assistant/message',
    seq,
    time: BASE + seq,
    data: {
      turn: Math.max(1, s.turn),
      step: Math.max(1, s.step),
      stream: [],
      message: { id: `a-${seq}`, role: 'assistant', source: MODEL, content: randomContent(s.rand, s.turn) },
    },
    surfaceOp: 'append',
  }
  if (s.rand() < 0.1) delete event.time
  s.events.push(event)
  s.nodes.push(seq)
  s.assistantRows.push({ seq })
}

/** 一步真实轮次块；`forceOpen` 时故意不写 turn/end（日志末尾留下打开的 turn）。 */
function pushTurnBlock(s, { forceOpen = false } = {}) {
  s.turn += 1
  s.step = 1
  addEvent(s, 'turn/start', { turn: s.turn })
  addEvent(s, 'step/start', { turn: s.turn, step: 1 })
  if (s.rand() < 0.5) {
    addSurface(s, 'system/message', {
      turn: s.turn,
      step: 1,
      message: { id: `sys-${s.seq + 1}`, role: 'system', source: SYSTEM_SOURCE, content: [{ type: 'text', text: '系统提示' }] },
    })
  }
  if (s.rand() < 0.25) {
    // legacy 注入说明：正文只在 data.text（messageText/Full 的兜底分支）。
    addSurface(s, 'system/message', { turn: s.turn, step: 1, text: 'legacy 注入说明' })
  }
  if (s.rand() < 0.3) {
    addSurface(s, 'developer/message', {
      turn: s.turn,
      step: 1,
      message: {
        id: `dev-${s.seq + 1}`,
        role: 'developer',
        source: { kind: 'developer' },
        content: [
          { type: 'tool-addition', toolName: 'bash' },
          { type: 'tool-removal', toolName: 'ripgrep' },
        ],
      },
    })
  }
  if (s.rand() < 0.55) pushUserMessage(s)
  if (s.rand() < 0.7) pushAssistantMessage(s)
  if (s.rand() < 0.3) {
    // 同一 turn 的第二步（多 step）。
    addEvent(s, 'step/end', { turn: s.turn, step: 1 })
    s.step = 2
    addEvent(s, 'step/start', { turn: s.turn, step: 2 })
    pushAssistantMessage(s)
  }
  if (s.rand() < 0.6) {
    addEvent(s, 'tool/call', { turn: s.turn, step: s.step, callId: `c-${s.seq + 1}`, name: 'bash' })
    addSurface(s, 'tool/result', {
      turn: s.turn,
      step: s.step,
      callId: `c-${s.seq + 1}`,
      content: [{ type: 'text', text: s.rand() < 0.5 ? `工具结果 ${s.turn}` : '' }],
    })
  }
  if (s.rand() < 0.4) {
    const roll = s.rand()
    pushMarker(s, { orphan: roll < 0.15, legacyCredential: roll >= 0.15 && roll < 0.3 })
  }
  if (s.markers.length > 0 && s.rand() < 0.3) {
    pushNotice(s, s.markers[Math.floor(s.rand() * s.markers.length)])
  }
  if (s.rand() < 0.22) pushSyntheticWindow(s)
  if (s.rand() < 0.3) {
    // 标题：只有空白（两侧都必须忽略）、带首尾空白（两侧都必须 trim）、普通三种变体。
    const roll = s.rand()
    addEvent(s, 'session/title', {
      title: roll < 0.15 ? '   ' : roll < 0.45 ? `  随机标题 ${s.turn}  ` : `随机标题 ${s.turn}`,
    })
  }
  addEvent(s, 'step/end', { turn: s.turn, step: s.step })
  if (forceOpen) return true // 故意留一个打开的 turn（turnEndSeq 的 starts 回填路径）
  addEvent(s, 'turn/end', { turn: s.turn, reason: { kind: 'completed' } })
  return false
}

/**
 * 纯插件/常规事件流：50–200 条，全部落在 `BATCH_EVENT_TYPES` 且批次可增量。
 * @param {number} seed 种子
 * @returns {Array} 事件流
 */
function makePluginStream(seed) {
  const s = makeState(seed)
  const target = 50 + Math.floor(s.rand() * 126) // 50..175，单块最坏再加 ~23 → ≤ 200
  while (s.events.length < target) pushTurnBlock(s)
  // 约 15% 的流在末尾补一个**打开的 turn**：覆盖 turnEndSeq 由 turn/start 回填的路径。
  if (s.rand() < 0.15 && s.events.length <= 175) pushTurnBlock(s, { forceOpen: true })
  return s.events
}

/** 批次大小分配：10% 整段一批、10% 逐事件、其余 1..12 随机切。 */
function chunkSizes(seed, count) {
  const rand = mulberry32((seed ^ 0x9e3779b9) >>> 0)
  const mode = rand()
  if (mode < 0.1) return [count]
  if (mode < 0.2) return new Array(count).fill(1)
  const sizes = []
  let left = count
  while (left > 0) {
    const size = Math.min(left, 1 + Math.floor(rand() * 12))
    sizes.push(size)
    left -= size
  }
  return sizes
}

/**
 * 从空派生开始按批次喂事件（模拟写后增量接管缓存）。
 * @param {Array} events 全量事件
 * @param {Array<number>} sizes 批次大小
 * @param {Function} [onStep] 每批回调
 * @returns {{derived:object, texts:Map<number,string>, cursor:number}}
 */
function feedFromEmpty(events, sizes, onStep) {
  const empty = _internals.deriveFromEvents(HEADER, [])
  let derived = empty
  let texts = _internals.derivedTexts.get(empty)
  let cursor = 0
  let first = true
  for (const size of sizes) {
    if (cursor >= events.length) break
    const batch = events.slice(cursor, Math.min(events.length, cursor + size))
    const ctx = {
      texts,
      register: (next, map) => _internals.derivedTexts.set(next, map),
    }
    // 第一次 apply 需要批次之前的全量事件来建增量状态（此处是空流）。
    if (first) ctx.events = []
    derived = applyDerivedBatch(derived, batch, ctx)
    first = false
    texts = derivedTextsOf(derived)
    cursor += batch.length
    if (typeof onStep === 'function') onStep({ derived, texts, cursor })
  }
  return { derived, texts, cursor }
}

/** 逐字段对拍；返回第一个不一致的字段名（null = 完全一致）。 */
function parityField(full, fullTexts, inc, incTexts) {
  for (const field of ['messages', 'shadowed', 'ownShadowed', 'editShadowed', 'turnEndSeq', 'sessionTitle']) {
    if (!isDeepStrictEqual(full[field], inc[field])) return field
  }
  if (!isDeepStrictEqual(fullTexts, incTexts)) return 'texts'
  if (!isDeepStrictEqual(_internals.searchCorpusOf(full), _internals.searchCorpusOf(inc))) return 'searchCorpus'
  return null
}

/** 不一致时回放到第一个发散批次，返回最小复现（前 N 条事件 + 批次类型 + 字段）。 */
function findFirstDivergence(events, sizes) {
  let hit = null
  const run = () => {
    feedFromEmpty(events, sizes, ({ derived, texts, cursor }) => {
      if (hit) return
      const full = _internals.deriveFromEvents(HEADER, events.slice(0, cursor))
      const field = parityField(full, _internals.derivedTexts.get(full), derived, texts)
      if (field) {
        hit = {
          field,
          at: cursor,
          events: events.slice(0, cursor),
          batchTypes: events.slice(Math.max(0, cursor - (sizes[sizes.length - 1] || cursor)), cursor).map(e => e.type),
        }
      }
    })
  }
  try {
    run()
  } catch (error) {
    return { field: 'applyThrew', error: String(error && error.message), events }
  }
  return hit
}

/** 判定结果归一化：成功保留值，失败只保留状态码（同状态码即视为同一判定）。 */
function settle(fn) {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    return { ok: false, status: error && error.status }
  }
}
const normalizeDecision = decision => (decision.ok ? { ok: true, value: decision.value } : { ok: false, status: decision.status })

/**
 * 在**给定派生来源**上收集 `planRevert` / `planRestore` 判定，并在内部锁两条读取路径一致：
 *  - live `planRevert({nodes, events})` ≡ disk `planRevertFromEvents(events)`；
 *  - `restoreProgress` ≡ `restoreProgressFromIndex`，且与派生行上的 marker 元数据一致；
 *  - `planRestore(…, excludeSeqs=pending 已恢复)` 的 replayable ≡ 进度里的 pending。
 * @param {Array} events 全量事件
 * @param {object} derived 全量或增量派生结果
 * @returns {{revert:Array, restore:Array}} 判定快照
 */
function collectPlanDecisions(events, derived, label = '') {
  const nodes = core.diskSurfaceNodes(events)
  const surface = { nodes: nodes.slice(), events }
  const revertTargets = derived.messages
    .filter(m => m && !m.marker && MESSAGE_TYPES.has(m.type))
    .map(m => m.seq)
  const picks = new Set()
  if (revertTargets.length > 0) {
    for (const index of [0, revertTargets.length >> 1, revertTargets.length - 1]) picks.add(revertTargets[index])
    const rand = mulberry32((revertTargets[0] ^ 0x51ed270b) >>> 0)
    for (let i = 0; i < 2 && revertTargets.length > 0; i += 1) {
      picks.add(revertTargets[Math.floor(rand() * revertTargets.length)])
    }
  }
  const nonMessage = events.find(e => e && e.type === 'tool/call')
  if (nonMessage) picks.add(nonMessage.seq)
  const revert = []
  for (const seq of [...picks].sort((a, b) => a - b)) {
    const live = normalizeDecision(settle(() => core.planRevert(surface, seq)))
    const disk = normalizeDecision(settle(() => core.planRevertFromEvents(events, seq)))
    assert.deepEqual(live, disk, `${label}planRevert 的 live/disk 判定不一致（seq ${seq}）`)
    revert.push({ seq, decision: live })
  }

  const index = core.buildRestoreIndex(events)
  const restore = []
  for (const marker of derived.messages.filter(m => m.marker === true)) {
    const progress = core.restoreProgress(events, marker.seq)
    const indexed = core.restoreProgressFromIndex(index, marker.seq)
    assert.ok(progress, `${label}marker ${marker.seq} 行存在但 restoreProgress 为空`)
    assert.deepEqual(progress, indexed, `${label}restoreProgress 直算/索引不一致（marker ${marker.seq}）`)
    assert.equal(marker.restoreComplete === true, progress.complete, `${label}派生行 restoreComplete 与进度不一致（marker ${marker.seq}）`)
    assert.deepEqual(
      marker.range,
      { startSeq: progress.startSeq, endSeq: progress.endSeq },
      `${label}派生行 range 与 marker replace 区间不一致（marker ${marker.seq}）`,
    )
    const decision = normalizeDecision(settle(() => core.planRestore(events, marker.seq, null, progress.restoredSeqs)))
    if (marker.superseded === true) {
      assert.deepEqual(decision, { ok: false, status: 409 }, `${label}被取代的 marker 必须 409（marker ${marker.seq}）`)
    } else {
      assert.equal(decision.ok, true, `${label}可恢复 marker 不应被拒绝（marker ${marker.seq}）`)
      assert.deepEqual(
        decision.value.replayable.map(item => item.seq),
        progress.pendingSeqs,
        `${label}planRestore replayable 与进度 pending 不一致（marker ${marker.seq}） pending=${JSON.stringify(progress.pendingSeqs)} restored=${JSON.stringify(progress.restoredSeqs)} replayable=${JSON.stringify(decision.value.replayable.map(i => i.seq))} progress=${JSON.stringify(progress)}`,
      )
      if (progress.pendingSeqs.length > 0) {
        const rand = mulberry32((marker.seq ^ 0x27d4eb2f) >>> 0)
        const upTo = progress.pendingSeqs[Math.floor(rand() * progress.pendingSeqs.length)]
        const stepped = core.planRestore(events, marker.seq, upTo, progress.restoredSeqs)
        assert.deepEqual(
          stepped.replayable.map(item => item.seq),
          progress.pendingSeqs.filter(seq => seq <= upTo),
          `${label}planRestore 步进（upTo=${upTo}）与进度 pending 不一致（marker ${marker.seq}）`,
        )
      }
    }
    restore.push({
      seq: marker.seq,
      superseded: marker.superseded === true,
      complete: marker.restoreComplete === true,
      pendingTurns: marker.pendingTurns,
      decision: decision.ok ? { replayable: decision.value.replayable.map(item => item.seq) } : decision,
    })
  }
  return { revert, restore }
}

/** 把判定快照压成可断言的结构（去掉每次调用都会新建的 text 字符串副本差异？保留原样）。 */
function decisionSnapshot(decisions) {
  return {
    revert: decisions.revert.map(entry => ({ seq: entry.seq, decision: entry.decision })),
    restore: decisions.restore,
  }
}

/** 不一致时的统一失败报告：带上最小复现事件序列。 */
function failWithRepro(message, repro) {
  if (!repro) assert.fail(message)
  const minimal = JSON.stringify(repro.events)
  assert.fail(
    `${message}\n字段=${repro.field} 前缀长度=${repro.at} 批次类型=${JSON.stringify(repro.batchTypes || [])}\n` +
      `最小复现事件序列（${repro.events.length} 条）=${minimal}`,
  )
}

test('随机流对拍：从空状态分批增量 ⇒ 与一次性全量派生逐字段一致（220 组）', () => {
  const started = Date.now()
  for (let seed = 1; seed <= 220; seed += 1) {
    const events = makePluginStream(seed)
    assert.ok(events.length >= 50 && events.length <= 200, `seed ${seed} 事件数越界：${events.length}`)
    const sizes = chunkSizes(seed, events.length)
    let fed
    try {
      fed = feedFromEmpty(events, sizes)
    } catch (error) {
      const repro = findFirstDivergence(events, sizes)
      failWithRepro(
        `seed ${seed}：增量合并抛错（${error && error.name}: ${error && error.message}）`,
        repro || { field: 'applyThrew', events },
      )
    }
    const full = _internals.deriveFromEvents(HEADER, events)
    const field = parityField(full, _internals.derivedTexts.get(full), fed.derived, fed.texts)
    if (field) {
      failWithRepro(`seed ${seed}：增量派生与全量派生不一致`, findFirstDivergence(events, sizes))
    }
    // 判定不得因派生来源改变：同一批事件，全量派生 vs 增量缓存派生各收集一遍。
    const fromFull = collectPlanDecisions(events, full, `seed ${seed}（全量）: `)
    const fromIncremental = collectPlanDecisions(events, fed.derived, `seed ${seed}（增量）: `)
    assert.deepEqual(
      decisionSnapshot(fromIncremental),
      decisionSnapshot(fromFull),
      `seed ${seed}：planRevert / planRestore 判定随派生来源改变`,
    )
  }
  // 指标只记录，不做性能硬门（CI/高负载抖动：loadavg≈10 实测 9.5s，空闲 1.1s）；
  // 这里只保留一个宽松的挂死/数量级退化保护，避免 220 组被意外改成 O(n²) 后无限跑。
  const FUZZ_HANG_GUARD_MS = 120_000
  assert.ok(Date.now() - started < FUZZ_HANG_GUARD_MS, `220 组对拍耗时异常（>${FUZZ_HANG_GUARD_MS / 1000}s）`)
})

// ---------------------------------------------------------------------------
// 宿主态 replace 事件：compaction checkpoint / 系统提示改写 / tool 改写
// ---------------------------------------------------------------------------

/** 宿主 sourceEventSeqs 的区间编码（连续 ≥3 个 seq 压成 [start,end] 闭区间）。 */
function encodeSeqRanges(seqs) {
  const sorted = [...new Set(seqs.filter(Number.isSafeInteger))].sort((a, b) => a - b)
  const encoded = []
  let index = 0
  while (index < sorted.length) {
    let end = index
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end] + 1) end += 1
    if (end - index + 1 >= 3) encoded.push([sorted[index], sorted[end]])
    else for (let i = index; i <= end; i += 1) encoded.push(sorted[i])
    index = end + 1
  }
  return encoded
}

/** 宿主态 replace：同步节点表（与 foldSurfaceNodes 同语义）。 */
function foldHostReplace(s, event, startSeq, endSeq) {
  const startIdx = s.nodes.indexOf(startSeq)
  const endIdx = s.nodes.indexOf(endSeq)
  if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
    s.nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
    return
  }
  if (startSeq <= endSeq) {
    const kept = s.nodes.filter(seq => seq < startSeq || seq > endSeq)
    kept.push(event.seq)
    s.nodes.length = 0
    s.nodes.push(...kept)
    return
  }
  const removed = new Set(core.expandSourceSeqs(event.sourceEventSeqs))
  const kept = s.nodes.filter(seq => !removed.has(seq))
  kept.push(event.seq)
  s.nodes.length = 0
  s.nodes.push(...kept)
}

/** 追加一条宿主 replace 事件（不是自有 marker；isOwnMarkerEvent 恒 false）。 */
function pushHostRewrite(s) {
  const visible = s.nodes.slice()
  if (visible.length === 0) return
  const kind = s.rand()
  if (kind < 0.34) {
    // compaction checkpoint：user/message + 反向区间 + sourceEventSeqs 凭据。
    const startIdx = Math.floor(s.rand() * visible.length)
    const removed = visible.slice(startIdx)
    const seq = nextSeq(s)
    const event = {
      type: 'user/message',
      seq,
      time: BASE + seq,
      data: {
        id: `compact-${seq}`,
        role: 'user',
        source: { kind: 'compaction' },
        content: [{ type: 'text', text: `[compaction] 压缩摘要 ${seq}` }],
        turn: Math.max(1, s.turn),
        step: Math.max(1, s.step),
      },
      sourceEventSeqs: encodeSeqRanges(removed),
      surfaceOp: { op: 'replace', startSeq: Math.max(...removed) + 10, endSeq: Math.min(...removed) },
    }
    s.events.push(event)
    foldHostReplace(s, event, event.surfaceOp.startSeq, event.surfaceOp.endSeq)
    return
  }
  if (kind < 0.67) {
    // 系统提示改写：system/message 正向单节点 replace（无 opsMarker / 无前缀正文）。
    const target = visible[Math.floor(s.rand() * visible.length)]
    const seq = nextSeq(s)
    const event = {
      type: 'system/message',
      seq,
      time: BASE + seq,
      data: {
        turn: Math.max(1, s.turn),
        step: Math.max(1, s.step),
        message: {
          id: `sysrewrite-${seq}`,
          role: 'system',
          source: SYSTEM_SOURCE,
          content: [{ type: 'text', text: `改写后的系统提示 ${seq}` }],
        },
      },
      surfaceOp: { op: 'replace', startSeq: target, endSeq: target },
    }
    s.events.push(event)
    foldHostReplace(s, event, target, target)
    return
  }
  // tool 改写：tool/result 正向单节点 replace。
  const target = visible[Math.floor(s.rand() * visible.length)]
  const seq = nextSeq(s)
  const event = {
    type: 'tool/result',
    seq,
    time: BASE + seq,
    surfaceOp: { op: 'replace', startSeq: target, endSeq: target },
    data: {
      turn: Math.max(1, s.turn),
      step: Math.max(1, s.step),
      callId: `rewrite-${seq}`,
      content: [{ type: 'text', text: `tool 改写结果 ${seq}` }],
    },
  }
  s.events.push(event)
  foldHostReplace(s, event, target, target)
}

/** 宿主轮次块（普通 append 事件，不含任何 replace）。 */
function pushHostTurnBlock(s) {
  s.turn += 1
  s.step = 1
  addEvent(s, 'turn/start', { turn: s.turn })
  addEvent(s, 'step/start', { turn: s.turn, step: 1 })
  addSurface(s, 'user/message', {
    id: `hu-${s.seq + 1}`,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: `宿主问题 ${s.turn}` }],
  })
  pushAssistantMessage(s)
  addEvent(s, 'step/end', { turn: s.turn, step: 1 })
  addEvent(s, 'turn/end', { turn: s.turn, reason: { kind: 'completed' } })
}

/** 本插件写批次：合成 turn 窗口 + 自有 marker + notice + 重放副本。 */
function pushPluginBatch(s) {
  s.turn += 1
  const win = s.turn
  s.step = 1
  addEvent(s, 'turn/start', { turn: win, reason: 'message-ops' })
  addEvent(s, 'step/start', { turn: win, step: 1 })
  s.step = 1
  pushMarker(s, { orphan: s.rand() < 0.15 })
  if (s.markers.length > 0) pushNotice(s, s.markers[Math.floor(s.rand() * s.markers.length)])
  pushReplayCopies(s)
  addEvent(s, 'step/end', { turn: win, step: 1 })
  addEvent(s, 'turn/end', { turn: win, reason: { kind: 'completed' } })
}

/**
 * 宿主混流：宿主轮次 + 宿主 replace（compaction/系统改写/tool 改写） + 本插件写批次。
 * @param {number} seed 种子
 * @returns {{events:Array, batchRanges:Array<[number,number]>}} 事件流与写批次下标
 */
function makeHostMixedStream(seed) {
  const s = makeState((seed ^ 0x7f4a7c15) >>> 0)
  const batchRanges = []
  const blocks = 3 + Math.floor(s.rand() * 3)
  for (let block = 0; block < blocks; block += 1) {
    pushHostTurnBlock(s)
    const rewrites = Math.floor(s.rand() * 3)
    for (let i = 0; i < rewrites; i += 1) pushHostRewrite(s)
    const start = s.events.length
    pushPluginBatch(s)
    batchRanges.push([start, s.events.length])
  }
  // 补足到 50 条以上（宿主混流一般已经够，这里只是保底）。
  while (s.events.length < 50) {
    pushHostTurnBlock(s)
    pushHostRewrite(s)
  }
  return { events: s.events, batchRanges }
}

test('宿主混流对拍：前缀含 compaction/系统改写/tool 改写，本插件批次增量合并仍与全量一致（60 组）', () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    const { events, batchRanges } = makeHostMixedStream(seed)
    assert.ok(events.length >= 50 && events.length <= 200, `seed ${seed} 宿主混流事件数越界：${events.length}`)
    for (const [start, end] of batchRanges) {
      const pre = events.slice(0, start)
      const batch = events.slice(start, end)
      const prev = _internals.deriveFromEvents(HEADER, pre)
      const prevTexts = _internals.derivedTexts.get(prev)
      let inc
      try {
        inc = applyDerivedBatch(prev, batch, {
          events: pre,
          texts: prevTexts,
          register: (next, map) => _internals.derivedTexts.set(next, map),
        })
      } catch (error) {
        assert.fail(
          `seed ${seed} 批次 [${start},${end}) 增量合并抛错：${error && error.name}: ${error && error.message}\n` +
            `前缀长度=${start} 批次事件=${JSON.stringify(batch.map(e => e.type))}`,
        )
      }
      const full = _internals.deriveFromEvents(HEADER, events.slice(0, end))
      const field = parityField(full, _internals.derivedTexts.get(full), inc, derivedTextsOf(inc))
      if (field) {
        assert.fail(
          `seed ${seed} 批次 [${start},${end}) 字段 ${field} 不一致\n最小复现事件序列（${end} 条）=${JSON.stringify(events.slice(0, end))}`,
        )
      }
    }
  }
})

test('宿主 replace 进写批次 ⇒ fail-closed（NotIncrementalError，退回全量派生）', () => {
  const s = makeState(424242)
  pushHostTurnBlock(s)
  pushHostTurnBlock(s)
  pushPluginBatch(s)
  const pre = s.events.slice()
  const prev = _internals.deriveFromEvents(HEADER, pre)
  const ctx = { events: pre, texts: _internals.derivedTexts.get(prev) }
  const nextSeqOf = core.nextSeqFrom(pre)
  const visible = core.diskSurfaceNodes(pre)
  const head = visible[0]
  const cases = [
    [
      'compaction checkpoint（user/message + 反向 replace + sourceEventSeqs）',
      {
        type: 'user/message',
        seq: nextSeqOf,
        time: BASE + nextSeqOf,
        data: { id: 'host-compact', role: 'user', source: { kind: 'compaction' }, content: [{ type: 'text', text: '压缩摘要' }] },
        sourceEventSeqs: encodeSeqRanges(visible),
        surfaceOp: { op: 'replace', startSeq: Math.max(...visible) + 10, endSeq: Math.min(...visible) },
      },
    ],
    [
      '系统提示改写（system/message replace，无 opsMarker）',
      {
        type: 'system/message',
        seq: nextSeqOf,
        time: BASE + nextSeqOf,
        data: { turn: 1, step: 1, message: { id: 'host-sys', role: 'system', source: SYSTEM_SOURCE, content: [] } },
        surfaceOp: { op: 'replace', startSeq: head, endSeq: head },
      },
    ],
    [
      'tool 改写（tool/result replace）',
      {
        type: 'tool/result',
        seq: nextSeqOf,
        time: BASE + nextSeqOf,
        data: { turn: 1, step: 1, callId: 'host-tool', content: [{ type: 'text', text: 'tool 改写' }] },
        surfaceOp: { op: 'replace', startSeq: head, endSeq: head },
      },
    ],
  ]
  for (const [name, event] of cases) {
    assert.throws(
      () => applyDerivedBatch(prev, [event], ctx),
      error => error instanceof NotIncrementalError,
      `${name} 出现在写批次里必须抛 NotIncrementalError（否则会静默漏掉一次遮蔽）`,
    )
  }
})
