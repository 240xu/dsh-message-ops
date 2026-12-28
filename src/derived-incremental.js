/**
 * dsh-message-ops — 增量派生（服务端审计 D6）。
 *
 * 背景：磁盘会话的 `/messages` 派生缓存按日志 mtimeMs+size 失效（见 index.js 的
 * loadDerived），所以**本插件自己写盘之后**（runDiskWrite → diskAppend 追加一帧）
 * 下一次 GET 会为同一份日志再全量读一次盘。服务端审计实测最大会话 137MB /
 * 26364 帧 / 46480 事件：单次冷读 19.5s（默认堆 34.9s、heap 1.74GB）。
 * 而写批次的事件内容**完全已知**（materializeDisk 的 batch / applyScriptLive 的
 * emitted），因此可以在写成功后把这一批事件增量并进已有派生，跳过整次重读。
 *
 * 本模块不重算全量派生，而是利用 append-only 性质，把 deriveFromEvents 的输出拆成
 * 可增量维护的几块：
 *   - messages      追加行（listMessages 对批次事件逐条求值）+ 少量旧行补丁
 *                   （superseded / restoreComplete / pendingTurns / committed）；
 *   - shadowed      并上批次里 replace 事件的遮蔽区间（computeShadowed 同判据）；
 *   - turnEndSeq    并上批次的 turn/start、turn/end；
 *   - sessionTitle  批次里最后一条非空 session/title；
 * 全局信息（surface 节点表、可重放候选 seq 列表、turn 起点、每个 marker 的待恢复
 * seq）留在 WeakMap 上的**紧凑状态**里；状态只存数字 seq 与派生的行对象引用，
 * 绝不保存 raw event 数组（缓存 LRU 48，单条再挂 114MB 事件就是灾难）。
 *
 * 等价性口径：applyDerivedBatch 的返回值与 `deriveFromEvents(header,
 * [...preEvents, ...batch])` 逐字段相等（test/derived-incremental*.test.js 的 parity
 * 矩阵逐组 deepEqual）。无法证明等价的输入一律抛 NotIncrementalError，由调用方
 * 退回全量重建 —— **宁可慢也不能错**。
 *
 * 状态如何得到：`ctx.events`（批次之前的全量事件，写路径读盘时本来就有）或
 * `primeDerivedIncremental(derived, events)`。状态建好之后，后续 apply 不再需要
 * events（连续回撤/恢复就是这条路径）。
 * @module dsh-message-ops/derived-incremental
 */

import { MAX_SPAN, buildRestoreIndex, isOwnMarkerEvent, restoreProgressFromIndex } from './ops-core.js'
import {
  computeShadowAttribution,
  expandEditSourceSeqs,
  chargeForwardShadowRange,
  listMessages,
  looksLikeEditMarker,
  looksLikeOwnMarker,
  messageTextFull,
  readReplaceOp,
  turnBounds,
} from './session-file.js'

/** 派生对象 → 增量状态（WeakMap 与 derived 同生共死；不额外驻留）。 */
const stateByDerived = new WeakMap()

/** 本模块产出的 derived → 消息全文索引（seq → messageTextFull）；调用方据此登记。 */
const textsByDerived = new WeakMap()

/** readSessionFileAsync 默认 frameBudget：body 帧数 > 500 时 partial=true。 */
const FRAME_BUDGET = 500

/** listMessages 会产行的类型（与 session-file.js 的 listMessages 同集合）。 */
const ROW_EVENT_TYPES = new Set(['user/message', 'assistant/message', 'system/message', 'developer/message', 'tool/call'])

/** 计入 surface 节点表的类型（foldSurfaceNodes 的 isSurfaceType）。 */
const SURFACE_EVENT_TYPES = new Set(['user/message', 'assistant/message', 'system/message', 'developer/message', 'tool/result'])

/**
 * 参与 turnStartSeq（enclosingTurnStart）的事件类型。
 *
 * 0.72.0：加入 `tool/call`（与 deriveFromEvents 同步）。旧实现漏了它，工具行的
 * `turnStartSeq` 恒为 null —— 面板按轮分组时每个工具行都被当成新的一轮。
 * 两条派生路径（全量 / 增量）必须用**同一套类型集合**，否则对拍会红。
 */
const ENCLOSING_EVENT_TYPES = new Set(['user/message', 'assistant/message', 'system/message', 'tool/call'])

/**
 * 批次里允许出现的事件类型（materializeDisk / applyScriptLive 只产出这些）。
 * 其它类型一律放弃增量：全量 deriveFromEvents 未来可能给新类型派生意想不到的
 * 语义，增量路径不能靠「现在看起来无关」下赌注。
 */
const BATCH_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'system/message',
  'developer/message',
  'tool/call',
  'tool/result',
  'turn/start',
  'step/start',
  'step/end',
  'turn/end',
  'session/title',
])

/**
 * 放弃增量、退回全量重建的信号。
 *
 * 调用方的契约：捕获 NotIncrementalError 后**不得**把当前结果当作已更新；
 * 应当删掉/跳过派生缓存条目，让下一次 GET 走 loadDerived 全量重算。
 */
export class NotIncrementalError extends Error {
  /**
   * @param {string} reason 放弃原因（人类可读，进日志即可）
   * @param {{cause?: unknown, details?: object}} [options] 原始异常与结构化细节
   */
  constructor(reason, options = {}) {
    super(reason, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'NotIncrementalError'
    this.reason = reason
    if (options.details !== undefined) this.details = options.details
  }
}

/**
 * 尝试为 derived 预先建好增量状态（可选优化）。
 *
 * 建状态要扫一遍 events（与全量派生相比便宜两个数量级，但仍是 O(n)）；在读盘
 * 19.5s 的请求里顺手做掉，后续每次写后 apply 就只剩 O(batch + 受影响行)。
 * 已经建过状态时幂等返回 true；events 与 derived 对不上时返回 false（调用方无需
 * 处理，applyDerivedBatch 会自己再抛 NotIncrementalError）。
 * @param {object} derived deriveFromEvents 的返回值
 * @param {Array} events 该派生对应的全量事件（批次之前）
 * @returns {boolean} 是否已就绪
 */
export function primeDerivedIncremental(derived, events) {
  if (stateByDerived.has(derived)) return true
  try {
    stateByDerived.set(derived, buildState(derived, events))
    return true
  } catch {
    /* 校验失败（含事件流本身损坏导致的 OpsError）：pre-prime 只是优化，交给 apply/全量重建处理 */
    return false
  }
}

/**
 * 本模块产出的 derived 的消息全文索引（/text 与 /search 用）。
 *
 * 只有 applyDerivedBatch 的返回值挂在这里；index.js 的 derivedTexts WeakMap 需要由
 * 调用方登记（见 ctx.register），本模块不跨模块持有那张表。
 * @param {object} derived derived 对象
 * @returns {Map<number, string>|undefined} seq → 全文；未由本模块产出时为 undefined
 */
export function derivedTextsOf(derived) {
  return textsByDerived.get(derived)
}

/**
 * 把一批**追加在末尾**的新事件并进已有派生，返回新的 derived 对象。
 *
 * 入参派生对象与其中的行**不会被改写**；返回对象与入参共享未变化的数组/对象，
 * 与全量 `deriveFromEvents(header, [...preEvents, ...batch])` 逐字段相等。
 *
 * @param {object} derived 由 deriveFromEvents / loadDerived 产出的派生结果
 * @param {Array} batch materializeDisk 的 batch（或 applyScriptLive 的 emitted），
 *   seq 必须严格大于派生前事件的最大 seq、且批内严格递增
 * @param {{events?:Array, texts?:Map<number,string>, register?:Function,
 *          frameCount?:number, framesAdded?:number, partial?:boolean}} [ctx]
 *   - events：批次**之前**的全量事件（首次 apply / 未 prime 时必需；状态建好后忽略）
 *   - texts：旧派生的消息全文索引（index.js 的 derivedTexts.get(旧 derived)）；
 *     经本模块产出过的派生可省略（内部 WeakMap 已记）
 *   - register：(derived, texts) => void，调用方用来登记新派生的文本索引
 *   - frameCount / framesAdded / partial：写盘帧数记账（每次 diskAppend 恰 1 帧）
 * @returns {object} 新的 derived（帧数等诊断字段与旧对象同键）；空批次原样返回入参
 * @throws {NotIncrementalError} 任何无法证明等价的输入；调用方应退回全量重建
 */
export function applyDerivedBatch(derived, batch, ctx = {}) {
  const options = ctx && typeof ctx === 'object' ? ctx : {}
  try {
    return applyInternal(derived, batch, options)
  } catch (error) {
    if (error instanceof NotIncrementalError) throw error
    throw new NotIncrementalError('incremental apply failed; fall back to full derivation', {
      cause: error,
      details: { batchLength: Array.isArray(batch) ? batch.length : null },
    })
  }
}

/**
 * 增量合并的实现体；所有不满足前置条件的路径都经 fail() 抛 NotIncrementalError。
 * @param {object} derived 旧派生
 * @param {Array} batch 新事件
 * @param {object} ctx 见 applyDerivedBatch
 * @returns {object} 新派生
 */
function applyInternal(derived, batch, ctx) {
  if (!derived || typeof derived !== 'object') fail('derived must be an object')
  if (!Array.isArray(batch)) fail('batch must be an array of events')
  if (batch.length === 0) return derived
  // 0. 取状态（没有就现建；建状态要 ctx.events）。
  let state = stateByDerived.get(derived)
  if (!state) {
    if (!Array.isArray(ctx.events)) {
      fail('no retained incremental state; pass ctx.events (events before the batch) or primeDerivedIncremental()')
    }
    state = buildState(derived, ctx.events)
  }
  // 1. 文本索引：旧派生的 seq → 全文。丢不掉历史索引，/text 与 /search 的语义依赖它。
  const texts = ctx.texts instanceof Map ? ctx.texts : textsByDerived.get(derived)
  if (!(texts instanceof Map)) fail('missing derived text index; pass ctx.texts = derivedTexts.get(derived)')
  if (texts.size !== derived.messages.length) {
    fail('ctx.texts does not match the derived rows', { texts: texts.size, rows: derived.messages.length })
  }
  // 2. 批次必须整体接在已有事件之后：否则「追加」语义不成立，旧行可能被重排。
  const first = batch[0]
  if (!first || typeof first !== 'object') fail('batch events must be objects')
  if (!Number.isSafeInteger(first.seq) || first.seq < 0) fail('batch event seq must be a non-negative safe integer')
  if (first.seq <= state.maxSeq) {
    fail('batch seqs are not strictly after the derived events', { firstSeq: first.seq, maxSeq: state.maxSeq })
  }

  // ── 3. 校验批次并收拢结构信息（turn 边界 / 标题 / 真实用户输入 / notice）──
  const batchStarts = new Map() // turn → 最后一个 turn/start seq
  const batchEnds = new Map() // turn → 最后一个 turn/end seq
  const batchSyntheticTurns = new Set()
  const notices = [] // { restoresSeq, restoredSeqs:number[]|null, discarded:boolean }
  let maxSeq = state.maxSeq
  let maxTurn = state.maxTurn
  let title = state.title
  let maxRealUserSeq = -1
  let previousSeq = -1
  for (const e of batch) {
    if (!e || typeof e !== 'object') fail('batch events must be objects')
    if (!Number.isSafeInteger(e.seq) || e.seq < 0) fail('batch event seq must be a non-negative safe integer', { seq: e.seq })
    if (e.seq <= previousSeq) fail('batch events must be strictly increasing by seq', { seq: e.seq })
    previousSeq = e.seq
    if (!BATCH_EVENT_TYPES.has(e.type)) fail(`unsupported event type in batch: ${String(e.type)}`, { seq: e.seq })
    const data = e.data && typeof e.data === 'object' ? e.data : undefined
    const range = readReplaceOp(e)
    if (range) {
      if (e.type !== 'system/message') fail('replace surfaceOp is only supported on own system/message markers', { seq: e.seq })
      if (!looksLikeOwnMarker(e) && !looksLikeEditMarker(e)) {
        fail('replace surfaceOp without message-ops marker identity', { seq: e.seq })
      }
      if (data && Number.isSafeInteger(data.restoresSeq)) fail('an event cannot be both a marker and a restore notice', { seq: e.seq })
    } else if (e.surfaceOp !== undefined && e.surfaceOp !== 'append') {
      fail('unsupported surfaceOp in batch', { seq: e.seq })
    }
    if (data && Number.isSafeInteger(data.restoresSeq)) {
      if (e.type !== 'system/message') fail('restoresSeq notices are only supported on system/message', { seq: e.seq })
      const restoredSeqs = Array.isArray(data.restoredSourceSeqs) ? data.restoredSourceSeqs.filter(q => Number.isSafeInteger(q)) : null
      notices.push({ restoresSeq: data.restoresSeq, restoredSeqs, discarded: data.discarded === true })
    } else if (e.type === 'system/message' && !range && (looksLikeOwnMarker(e) || looksLikeEditMarker(e))) {
      // 本插件写的 system/message 只有两类：replace marker 与 restoresSeq notice。缺
      // surfaceOp 的“marker 形状”消息说明事件被宿主/调用方剥掉了 surfaceOp —— 增量
      // 会把它当成普通系统消息而**静默漏掉一次回撤**。宁可放弃。
      fail('own message-ops system message is neither a marker nor a restore notice', { seq: e.seq })
    }
    if (e.type === 'turn/start') {
      if (data && Number.isSafeInteger(data.turn)) {
        batchStarts.set(data.turn, e.seq)
        if (data.reason === 'message-ops') batchSyntheticTurns.add(data.turn)
      }
    } else if (e.type === 'turn/end') {
      if (data && Number.isSafeInteger(data.turn)) batchEnds.set(data.turn, e.seq)
    } else if (e.type === 'session/title') {
      if (data && typeof data.title === 'string' && data.title.trim()) title = data.title.trim()
    }
    if (data && Number.isSafeInteger(data.turn) && data.turn > maxTurn) maxTurn = data.turn
    if (e.seq > maxSeq) maxSeq = e.seq
    if (e.type === 'user/message') {
      const source = data && data.source
      if (source && typeof source === 'object' && source.kind === 'user' && !Object.hasOwn(source, 'replayedFrom') && e.seq > maxRealUserSeq) {
        maxRealUserSeq = e.seq
      }
    }
  }

  // 3a. turn 号不得复用：deriveFromEvents 的 turnStartSeq 取「每个 turn 的最后一次
  // turn/start」，后追加的同号 turn/start 会**改写已有消息的 turnStartSeq**；同理
  // 同号合成 turn 会把已有行翻成 syntheticTurn。两种情况都只能在极端畸形日志里出现，
  // 直接放弃增量（全量重建结果仍然正确）。
  for (const [turn] of batchStarts) {
    if (state.starts.has(turn)) fail('batch reuses an existing turn id', { turn })
    if (turn <= state.maxTurn && hasRowWithTurn(derived.messages, turn)) fail('batch turn/start collides with existing rows of the same turn', { turn })
  }
  for (const turn of batchSyntheticTurns) {
    if (turn <= state.maxTurn && hasRowWithTurn(derived.messages, turn)) fail('synthetic turn collides with existing rows of the same turn', { turn })
  }

  // ── 4. 批次事件的行（listMessages 原样；只在尾部追加，绝不重排旧行）──
  const batchRows = listMessages(batch)
  const batchRowBySeq = new Map()
  const batchEventBySeq = new Map()
  {
    let cursor = 0
    for (const e of batch) {
      batchEventBySeq.set(e.seq, e)
      if (!ROW_EVENT_TYPES.has(e.type)) continue
      const row = batchRows[cursor]
      cursor += 1
      if (!row || row.seq !== e.seq) fail('listMessages did not produce the expected row for a batch event', { seq: e.seq })
      batchRowBySeq.set(e.seq, row)
    }
    if (cursor !== batchRows.length) fail('listMessages row count mismatch for the batch')
  }
  // syntheticTurn：deriveFromEvents 用**全部**事件的合成 turn 集合判定。
  const finalSyntheticTurns = batchSyntheticTurns.size ? new Set([...state.syntheticTurns, ...batchSyntheticTurns]) : state.syntheticTurns
  // tool/call 行没有 syntheticTurn 字段（listMessages 原样），别给它平白多一个键。
  for (const row of batchRows) if (ROW_EVENT_TYPES.has(row.type) && row.type !== 'tool/call') row.syntheticTurn = finalSyntheticTurns.has(row.turn) || undefined
  // turnStartSeq：deriveFromEvents 用「全部 turn/start 的最后一个」建 starts 表，
  // 再用事件顺序维护的 openTurnStart 兜底；批次内两类信息都要算。
  const finalStarts = batchStarts.size ? new Map(state.starts) : state.starts
  for (const [turn, seq] of batchStarts) finalStarts.set(turn, seq)
  const enclosing = new Map()
  let openTurnStart = state.openTurnStart
  for (const e of batch) {
    if (!e || typeof e.seq !== 'number') continue
    if (e.type === 'turn/start') {
      openTurnStart = e.seq
      continue
    }
    if (e.type === 'turn/end') {
      openTurnStart = null
      continue
    }
    if (!ENCLOSING_EVENT_TYPES.has(e.type)) continue
    const ownTurn = e.data && e.data.turn
    const startSeq = Number.isSafeInteger(ownTurn) && finalStarts.get(ownTurn) != null ? finalStarts.get(ownTurn) : openTurnStart
    enclosing.set(e.seq, startSeq ?? null)
  }
  for (const row of batchRows) row.turnStartSeq = enclosing.get(row.seq) ?? null

  // ── 5. surface 节点表（foldSurfaceNodes 的增量版）与可重放候选 ──
  // 新 marker 的「真正遮蔽集」必须与宿主节点序折叠一致（markerShadowedSeqs 优先
  // 取 fold.shadowedByMarker，其次 sourceEventSeqs，最后数值区间）。
  let foldNodes = null
  const takeNodes = () => foldNodes ?? (foldNodes = state.foldNodes.slice())
  const markerFoldShadowed = new Map() // marker seq → fold 命中时的遮蔽节点数组；null = 折叠未命中（走凭据/数值回退）
  const foldExpansionBudget = { used: Number.isSafeInteger(state.foldExpansionUsed) ? state.foldExpansionUsed : 0 }
  const shadowExpansionBudget = { used: Number.isSafeInteger(state.shadowExpansionUsed) ? state.shadowExpansionUsed : 0 }
  for (const e of batch) {
    if (!e || typeof e.seq !== 'number' || !Number.isSafeInteger(e.seq)) continue
    const range = readReplaceOp(e)
    if (range) {
      const nodes = takeNodes()
      const startIdx = nodes.indexOf(range.startSeq)
      const endIdx = nodes.indexOf(range.endSeq)
      // 反向区间与 foldSurfaceNodes 同步：先用读侧统一展开口径消费凭据（pair/去重/
      // 单事件与全事件预算），再决定是否节点序切片/回退。
      let credential = null
      if (range.startSeq <= range.endSeq) {
        try {
          chargeForwardShadowRange(range.startSeq, range.endSeq, foldExpansionBudget)
        } catch (error) {
          throw new NotIncrementalError('marker replace span exceeds fold budget', { cause: error, details: { seq: e.seq } })
        }
      } else {
        try {
          credential = expandEditSourceSeqs(e.sourceEventSeqs, foldExpansionBudget)
        } catch (error) {
          throw new NotIncrementalError('marker sourceEventSeqs cannot be expanded', { cause: error, details: { seq: e.seq } })
        }
      }
      if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
        markerFoldShadowed.set(e.seq, nodes.slice(startIdx, endIdx + 1))
        nodes.splice(startIdx, endIdx - startIdx + 1, e.seq)
      } else {
        // 端点不在节点表上：与 foldSurfaceNodes 同款回退（forward 按数值剔除，
        // reverse 按展开后的 sourceEventSeqs 剔除），绝不 throw。
        if (range.startSeq <= range.endSeq) {
          const kept = nodes.filter(q => q < range.startSeq || q > range.endSeq)
          kept.push(e.seq)
          nodes.length = 0
          nodes.push(...kept)
        } else {
          const removed = new Set()
          for (const s of credential || []) if (s < e.seq) removed.add(s)
          const kept = nodes.filter(q => !removed.has(q))
          kept.push(e.seq)
          nodes.length = 0
          nodes.push(...kept)
        }
        markerFoldShadowed.set(e.seq, null)
      }
      continue
    }
    if (SURFACE_EVENT_TYPES.has(e.type)) takeNodes().push(e.seq)
  }
  const batchCandidates = buildRestoreIndex(batch).candidates
  const candidates = batchCandidates.length ? state.candidates.concat(batchCandidates) : state.candidates
  const batchAttr = computeShadowAttribution(batch, shadowExpansionBudget)

  // ── 6. 待恢复 seq 分组用的行序列 + 每个 marker 的待恢复 seq ──
  // 行按 seq 严格递增（见 buildState 的校验），分组用二分查行，不建 seq→row 索引表。
  const rowsForGrouping = derived.messages.concat(batchRows)
  const markerProgress = new Map(state.markers)
  const oldMarkerRowSeqs = state.markerRowSeqs
  const oldPassiveMarkerSeqs = state.passiveMarkerSeqs instanceof Set ? state.passiveMarkerSeqs : new Set()
  const newMarkers = []
  const newPassiveSeqs = new Set()
  for (const e of batch) {
    if (!readReplaceOp(e)) continue
    // edit marker 不是回撤/删除 marker：不得进入 markers/markerRowSeqs/newMarkers，
    // 也不得获得 restoreComplete/pendingTurns/committed 补丁。
    if (!looksLikeOwnMarker(e)) continue
    // 0.80.19：listMessages 按 looksLikeOwnMarker 把行标成 marker=true，但全量派生
    // 的 restoreProgressFromIndex 经过 isOwnMarkerEvent（message.source.kind 必须是
    // system*）后返回 null，只写 restoreComplete=false/pendingTurns=[] 且保留
    // listMessages 的 range {start,end}。增量必须同判，否则半合法 marker 会分歧。
    if (!isOwnMarkerEvent(e)) {
      newPassiveSeqs.add(e.seq)
      continue
    }
    const range = readReplaceOp(e)
    // 与 markerShadowedSeqs 同口径：遮蔽集优先，判定不了才退回数值区间；反向按
    // sourceEventSeqs 读侧宽松展开（pair/去重/预算；畸形条目忽略）。
    const foldShadowed = markerFoldShadowed.get(e.seq)
    let match
    if (Array.isArray(foldShadowed)) {
      match = { kind: 'set', set: new Set(foldShadowed.filter(q => Number.isSafeInteger(q))) }
    } else if (range.startSeq <= range.endSeq) {
      if (range.endSeq - range.startSeq > MAX_SPAN) fail('marker range exceeds MAX_SPAN', { seq: e.seq })
      match = { kind: 'range', lo: range.startSeq, hi: range.endSeq }
    } else if (Array.isArray(e.sourceEventSeqs)) {
      let src = null
      try {
        src = expandEditSourceSeqs(e.sourceEventSeqs)
      } catch (error) {
        throw new NotIncrementalError('marker sourceEventSeqs cannot be expanded', { cause: error, details: { seq: e.seq } })
      }
      const filtered = src.filter(q => q < e.seq)
      match = filtered.length > 0 ? { kind: 'set', set: new Set(filtered) } : { kind: 'none' }
    } else {
      match = { kind: 'none' }
    }
    // restoreProgressFromIndex 的候选集口径：反向无凭据视为未遮蔽任何东西（不猜 min..max）。
    const pending = candidates.filter(q => markerMatchHas(match, q))
    newMarkers.push({ seq: e.seq, event: e, pending })
    markerProgress.set(e.seq, { pending, legacy: false, discarded: false, restored: new Set(), match })
  }

  // ── 7. 批次 notice：只影响它引用的 marker（本批新增 marker 也覆盖）──
  const noticesByMarker = new Map()
  for (const n of notices) {
    if (!markerProgress.has(n.restoresSeq)) continue // 引用宿主 marker/不存在 seq：全量派生同样无行可改
    const list = noticesByMarker.get(n.restoresSeq)
    if (list) list.push(n)
    else noticesByMarker.set(n.restoresSeq, [n])
  }
  const touchedOldMarkers = new Set()
  let markersTouched = false
  for (const [markerSeq, list] of noticesByMarker) {
    const current = markerProgress.get(markerSeq)
    let legacy = current.legacy
    let discarded = current.discarded
    let pending = current.pending
    const restored = current.restored instanceof Set ? new Set(current.restored) : new Set()
    let restoredChanged = false
    for (const n of list) {
      // 全量口径（restoreProgressFromIndex）：discard 优先、缺 restoredSourceSeqs 判 legacy；
      // 两者都不往 restored 集里加，因此「已恢复」集合只会单调增长。
      if (n.discarded) {
        discarded = true
        continue
      }
      if (n.restoredSeqs === null) {
        legacy = true
        continue
      }
      for (const q of n.restoredSeqs) {
        if (!restored.has(q)) {
          restored.add(q)
          restoredChanged = true
        }
      }
    }
    if (restoredChanged) pending = pending.filter(q => !restored.has(q))
    if (legacy !== current.legacy || discarded !== current.discarded || restoredChanged) {
      markerProgress.set(markerSeq, { pending, legacy, discarded, restored, match: current.match })
      markersTouched = true
      if (state.markers.has(markerSeq)) touchedOldMarkers.add(markerSeq)
    }
  }
  // 7b. 新批次新增的可重放候选可能落在旧 marker 的正向数值回退区间里（端点不在
  // 当时节点表上的损坏/伪造 marker，区间可伸向未来 seq）。全量派生的
  // restoreProgressFromIndex 会把它算进旧 marker 的 pending，这里同步补上，
  // 否则 pendingTurns/restoreComplete 与全量分歧（0.80.8 fuzz 回归）。
  if (batchCandidates.length > 0) {
    for (const [markerSeq, current] of Array.from(markerProgress.entries())) {
      if (!state.markers.has(markerSeq)) continue // 本批新 marker 的 pending 已含本批候选
      const extra = []
      for (const q of batchCandidates) {
        if (markerMatchHas(current.match, q) && !current.restored.has(q) && !current.pending.includes(q)) extra.push(q)
      }
      if (extra.length === 0) continue
      const pending = current.pending.concat(extra).sort((a, b) => a - b)
      markerProgress.set(markerSeq, { ...current, pending })
      touchedOldMarkers.add(markerSeq)
      markersTouched = true
    }
  }

  // ── 8. 被新 marker 取代（superseded）的旧 marker ──
  // 判据同 supersededByMarker：后续 replace 的**节点序**遮蔽集包含该 marker 且 >1 个节点。
  const newMarkerSeqs = new Set(newMarkers.map(m => m.seq))
  const newMarkerRowSeqs = new Set([...newMarkerSeqs, ...newPassiveSeqs])
  const supersededAdds = new Set()
  for (const e of batch) {
    if (!readReplaceOp(e)) continue
    const shadowedList = markerFoldShadowed.get(e.seq)
    if (!Array.isArray(shadowedList) || shadowedList.length <= 1) continue
    for (const q of shadowedList) {
      if (!Number.isSafeInteger(q) || q >= e.seq) continue
      if (oldMarkerRowSeqs.has(q) || oldPassiveMarkerSeqs.has(q) || newMarkerRowSeqs.has(q)) supersededAdds.add(q)
    }
  }

  // ── 9. committed：marker 之后出现真实用户输入（source.kind==='user' 且非重放副本）──
  // 旧派生的 committed 已正确；批次里的真实输入只会把 seq 更小的未提交 marker 翻成 true。
  const committedAdds = new Set()
  if (maxRealUserSeq >= 0) {
    for (const seq of [...oldMarkerRowSeqs, ...oldPassiveMarkerSeqs]) {
      const row = findRowBySeq(derived.messages, seq)
      if (row && row.committed !== true && seq < maxRealUserSeq) committedAdds.add(seq)
    }
  }

  // ── 10. 行级补丁 + 新行字段（与 deriveFromEvents 的 marker 循环/commit 循环同序）──
  const patches = new Map()
  const addPatch = (seq, fields) => {
    const patch = patches.get(seq)
    if (patch) Object.assign(patch, fields)
    else patches.set(seq, fields)
  }
  for (const markerSeq of new Set([...noticesByMarker.keys(), ...touchedOldMarkers])) {
    if (!state.markers.has(markerSeq)) continue
    const entry = markerProgress.get(markerSeq)
    addPatch(markerSeq, {
      restoreComplete: entry.legacy || entry.discarded || entry.pending.length === 0,
      pendingTurns: groupPendingTurns(entry.pending, rowsForGrouping),
    })
  }
  for (const seq of supersededAdds) {
    if (oldMarkerRowSeqs.has(seq) || oldPassiveMarkerSeqs.has(seq)) addPatch(seq, { superseded: true })
  }
  for (const seq of committedAdds) addPatch(seq, { committed: true })
  for (const m of newMarkers) {
    const row = batchRowBySeq.get(m.seq)
    if (!row) fail('marker event has no derived row', { seq: m.seq })
    const entry = markerProgress.get(m.seq)
    const range = readReplaceOp(m.event)
    row.range = { startSeq: range.startSeq, endSeq: range.endSeq }
    row.restoreComplete = entry.legacy || entry.discarded || entry.pending.length === 0
    row.pendingTurns = groupPendingTurns(entry.pending, rowsForGrouping)
    row.committed = maxRealUserSeq > m.seq
    if (supersededAdds.has(m.seq)) row.superseded = true
  }
  for (const seq of newPassiveSeqs) {
    const row = batchRowBySeq.get(seq)
    if (!row) fail('passive marker event has no derived row', { seq })
    // 全量 deriveFromEvents 对 restoreProgress=null 的 marker 行只写这两个字段；
    // range 保持 listMessages 的 {start,end}（或 null），不改成 {startSeq,endSeq}。
    row.restoreComplete = false
    row.pendingTurns = []
    row.committed = maxRealUserSeq > seq
    if (supersededAdds.has(seq)) row.superseded = true
  }

  // ── 11. 组装新派生：messages / shadowed / turnEndSeq / sessionTitle ──
  const baseMessages = derived.messages
  let nextMessages = rowsForGrouping
  if (patches.size > 0) {
    nextMessages = baseMessages
      .map(row => {
        const patch = row && typeof row.seq === 'number' ? patches.get(row.seq) : undefined
        return patch ? Object.assign({}, row, patch) : row
      })
      .concat(batchRows)
  }

  let nextShadowed = derived.shadowed
  if (batchAttr.shadowed.size > 0) {
    nextShadowed = new Set(derived.shadowed)
    for (const seq of batchAttr.shadowed) nextShadowed.add(seq)
  }

  let nextEditShadowed = derived.editShadowed
  if (batchAttr.editShadowed.size > 0) {
    nextEditShadowed = new Set(derived.editShadowed)
    for (const seq of batchAttr.editShadowed) nextEditShadowed.add(seq)
  }

  let nextOwnShadowed = derived.ownShadowed
  if (batchAttr.ownShadowed.size > 0) {
    nextOwnShadowed = new Set(derived.ownShadowed)
    for (const seq of batchAttr.ownShadowed) nextOwnShadowed.add(seq)
  }

  let nextTurnEndSeq = derived.turnEndSeq
  if (batchEnds.size > 0 || batchStarts.size > 0) {
    nextTurnEndSeq = Object.assign({}, derived.turnEndSeq)
    // deriveFromEvents：先取 ends（每个 turn 最后一个），再用 starts 填补没有 end 的 turn。
    for (const [turn, seq] of batchEnds) nextTurnEndSeq[turn] = seq
    for (const [turn, seq] of batchStarts) if (!(turn in nextTurnEndSeq)) nextTurnEndSeq[turn] = seq
  }

  // ── 12. 消息全文索引（旧索引 + 新行全文；/text 与 /search 共用）──
  const nextTexts = new Map(texts)
  for (const row of batchRows) {
    const event = batchEventBySeq.get(row.seq)
    if (event) nextTexts.set(row.seq, messageTextFull(event))
  }

  const out = {
    header: derived.header,
    messages: nextMessages,
    shadowed: nextShadowed,
    ownShadowed: nextOwnShadowed,
    editShadowed: nextEditShadowed,
    turnEndSeq: nextTurnEndSeq,
    sessionTitle: title ?? null,
  }
  // 帧数记账：buildDerived 用 readSessionFileAsync 的 bodyFrames/partial；live 派生没有这两个字段，
  // 保持「旧对象有什么，新对象就有什么」。写路径每次 diskAppend 恰追加 1 帧。
  if (Number.isSafeInteger(derived.frameCount)) {
    let frameCount = derived.frameCount
    if (Number.isSafeInteger(ctx.frameCount)) frameCount = ctx.frameCount
    else if (Number.isSafeInteger(ctx.framesAdded)) frameCount = frameCount + ctx.framesAdded
    out.frameCount = frameCount
    if (typeof ctx.partial === 'boolean') out.partial = ctx.partial
    else if (Number.isSafeInteger(ctx.frameCount) || Number.isSafeInteger(ctx.framesAdded)) out.partial = frameCount > FRAME_BUDGET
    else out.partial = derived.partial === true
  }

  // ── 13. 登记状态与文本索引（输入派生对象保持原样）──
  stateByDerived.set(out, {
    maxSeq,
    maxTurn,
    starts: finalStarts,
    openTurnStart,
    syntheticTurns: finalSyntheticTurns,
    candidates,
    foldNodes: foldNodes ?? state.foldNodes,
    foldExpansionUsed: foldExpansionBudget.used,
    shadowExpansionUsed: shadowExpansionBudget.used,
    markers: markersTouched || newMarkers.length > 0 ? markerProgress : state.markers,
    markerRowSeqs: newMarkerSeqs.size ? new Set([...oldMarkerRowSeqs, ...newMarkerSeqs]) : oldMarkerRowSeqs,
    passiveMarkerSeqs: newPassiveSeqs.size ? new Set([...oldPassiveMarkerSeqs, ...newPassiveSeqs]) : oldPassiveMarkerSeqs,
    editShadowed: nextEditShadowed,
    ownShadowed: nextOwnShadowed,
    title: title ?? null,
  })
  textsByDerived.set(out, nextTexts)
  if (typeof ctx.register === 'function') ctx.register(out, nextTexts)
  return out
}

/**
 * 由「派生对象 + 其对应事件」建增量状态，并做一致性校验。
 *
 * 校验是刻意的：调用方（写路径）可能拿着一个已过期的缓存派生对象来 apply；任何
 * 「事件对不上派生」的迹象都必须放弃增量，否则增量结果会静默错位。
 * @param {object} derived 派生对象
 * @param {Array} events 该派生对应的全量事件（批次之前）
 * @returns {object} 内部状态
 * @throws {NotIncrementalError} 派生与事件不一致
 */
function buildState(derived, events) {
  if (!derived || typeof derived !== 'object') fail('derived must be an object')
  if (!Array.isArray(derived.messages)) fail('derived.messages must be an array')
  if (!(derived.shadowed instanceof Set)) fail('derived.shadowed must be a Set')
  if (!(derived.ownShadowed instanceof Set)) fail('derived.ownShadowed must be a Set')
  if (!(derived.editShadowed instanceof Set)) fail('derived.editShadowed must be a Set')
  if (!derived.turnEndSeq || typeof derived.turnEndSeq !== 'object') fail('derived.turnEndSeq must be an object')
  if (!Array.isArray(events)) fail('ctx.events must be the pre-batch event array')
  const index = buildRestoreIndex(events)
  const attribution = computeShadowAttribution(events)
  if (!sameSet(derived.shadowed, attribution.shadowed)) fail('derived.shadowed disagrees with ctx.events')
  if (!sameSet(derived.editShadowed, attribution.editShadowed)) fail('derived.editShadowed disagrees with ctx.events')
  if (!sameSet(derived.ownShadowed, attribution.ownShadowed)) fail('derived.ownShadowed disagrees with ctx.events')
  const bounds = turnBounds(events)
  const ends = {}
  for (const [turn, seq] of bounds.ends) ends[turn] = seq
  for (const [turn, seq] of bounds.starts) if (!(turn in ends)) ends[turn] = seq
  if (!sameTurnEndSeq(derived.turnEndSeq, ends)) fail('derived.turnEndSeq disagrees with ctx.events')
  // 行数 / 最大 seq / 标题 / turn 起点 / 合成 turn / surface 节点表。
  let rowCount = 0
  let maxSeq = -1
  let maxTurn = -1
  let openTurnStart = null
  let title = null
  const syntheticTurns = new Set()
  for (const e of events) {
    if (!e || typeof e.seq !== 'number') continue
    if (e.seq > maxSeq) maxSeq = e.seq
    const data = e.data
    if (data && Number.isSafeInteger(data.turn) && data.turn > maxTurn) maxTurn = data.turn
    if (e.type === 'turn/start') {
      openTurnStart = e.seq
      if (data && data.reason === 'message-ops' && Number.isSafeInteger(data.turn)) syntheticTurns.add(data.turn)
      continue
    }
    if (e.type === 'turn/end') {
      openTurnStart = null
      continue
    }
    if (e.type === 'session/title' && data && typeof data.title === 'string' && data.title.trim()) title = data.title.trim()
    if (ROW_EVENT_TYPES.has(e.type)) rowCount += 1
  }
  if (rowCount !== derived.messages.length) {
    fail('derived.messages does not match ctx.events row count', { derived: derived.messages.length, events: rowCount })
  }
  if ((derived.sessionTitle ?? null) !== (title ?? null)) fail('derived.sessionTitle disagrees with ctx.events')
  // 行必须是按 seq 严格递增的（listMessages 对正常日志的产物）：分组用二分查行，
  // 不做 O(rows) 的 seq→row 索引表（那是每次 apply 0.6ms 量级、还会被 LRU 放大）。
  let lastRowSeq = -1
  for (const row of derived.messages) {
    if (!row || typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq)) fail('derived row seq must be a safe integer')
    if (row.seq <= lastRowSeq) fail('derived.messages is not strictly ordered by seq; incremental grouping is unsafe')
    lastRowSeq = row.seq
  }
  if (lastRowSeq > maxSeq) fail('derived rows go beyond the end of ctx.events', { lastRowSeq, maxSeq })

  // 每个自有 marker 的进度必须与事件流逐项对上：complete / pendingTurns / range。
  const markers = new Map()
  const markerRowSeqs = new Set()
  const passiveMarkerSeqs = new Set()
  for (const row of derived.messages) {
    if (!row || row.marker !== true) continue
    const seq = row.seq
    if (!Number.isSafeInteger(seq)) fail('marker row seq must be a safe integer', { seq })
    const markerEventForIdentity = index.bySeq.get(seq)
    if (markerEventForIdentity && !isOwnMarkerEvent(markerEventForIdentity)) {
      // 半合法 marker（message.source 非 system*）：全量派生只给空恢复进度。
      if (row.restoreComplete !== false) fail('passive marker restoreComplete disagrees with ctx.events', { seq })
      if (!Array.isArray(row.pendingTurns) || row.pendingTurns.length !== 0) {
        fail('passive marker pendingTurns disagrees with ctx.events', { seq })
      }
      passiveMarkerSeqs.add(seq)
      continue
    }
    const progress = restoreProgressFromIndex(index, seq)
    if (!progress) fail('marker row has no derivable restore progress', { seq })
    if ((row.restoreComplete === true) !== progress.complete) fail('derived restoreComplete disagrees with ctx.events', { seq })
    if (!samePendingTurns(row.pendingTurns, groupPendingTurns(progress.pendingSeqs, derived.messages))) {
      fail('derived pendingTurns disagrees with ctx.events', { seq })
    }
    const range = readReplaceOp(index.bySeq.get(seq))
    if (!range || !row.range || row.range.startSeq !== range.startSeq || row.range.endSeq !== range.endSeq) {
      fail('derived marker range disagrees with ctx.events', { seq })
    }
    const markerEvent = index.bySeq.get(seq)
    const match = markerMatchOf(markerEvent, index.fold)
    const restored = new Set()
    for (const n of index.noticesByMarker.get(seq) || []) {
      if (n.data && n.data.discarded === true) continue
      const seqs = n.data && Array.isArray(n.data.restoredSourceSeqs) ? n.data.restoredSourceSeqs : null
      if (!seqs) continue
      for (const q of seqs) if (Number.isSafeInteger(q)) restored.add(q)
    }
    markers.set(seq, {
      pending: progress.pendingSeqs,
      legacy: progress.legacy,
      discarded: progress.discarded,
      restored,
      match,
    })
    markerRowSeqs.add(seq)
  }
  const foldUsed = index.fold && index.fold.expansionUsed
  const shadowUsed = attribution.expansionUsed
  if (!Number.isSafeInteger(foldUsed) || foldUsed < 0) fail('fold expansion budget state is invalid')
  if (!Number.isSafeInteger(shadowUsed) || shadowUsed < 0) fail('shadow expansion budget state is invalid')
  return {
    maxSeq,
    maxTurn,
    starts: bounds.starts,
    openTurnStart,
    syntheticTurns,
    candidates: index.candidates,
    foldNodes: index.fold.nodes,
    foldExpansionUsed: foldUsed,
    shadowExpansionUsed: shadowUsed,
    markers,
    markerRowSeqs,
    passiveMarkerSeqs,
    editShadowed: attribution.editShadowed,
    ownShadowed: attribution.ownShadowed,
    title: title ?? null,
  }
}

/**
 * 该派生里是否存在 turn 号等于 turn 的消息行（用于「turn 号复用」的放弃判定）。
 * 只在畸形日志里才走到这里（合成 turn 号理论上恒为 maxTurn+1）。
 * @param {Array} messages 旧派生的消息行
 * @param {number} turn 待检查的 turn 号
 * @returns {boolean} 是否存在
 */
function hasRowWithTurn(messages, turn) {
  for (const row of messages) if (row && row.turn === turn) return true
  return false
}

/**
 * 把待恢复 seq 按「轮」分组（deriveFromEvents 的 pendingTurns 口径）。
 *
 * 分组判据与 ops-core 的 groupPendingTurns 一致：真实用户输入开一轮，其后同 turn 的
 * 助手回复并入；换 turn 号才另起一轮。preview 取该轮第一条「有 seqText 预览」的消息
 * （seqText 只覆盖 assistant 与 source.kind==='user' 的用户消息，见 deriveFromEvents），
 * 一条都没有才退回 `#<turnSeq>`。行上的 snippet 恰好是同一段首段文本的折叠版，取
 * 前 80 字符与 seqText 逐字相同（snippet = collapse(trim(text))，seqText =
 * trim(collapse(text))，两者对首段文本等价）。
 *
 * 行序列按 seq 严格递增（buildState 已校验），所以这里用二分查行而不是每次 apply
 * 复制一张 O(rows) 的 seq→row 表（那张表在 20k 事件上是 0.6ms/次）。
 * @param {number[]} pending 升序待恢复 seq
 * @param {Array} messages 按 seq 递增的消息行
 * @returns {Array<{upTo:number, count:number, preview:string}>} pendingTurns
 */
function groupPendingTurns(pending, messages) {
  const turns = []
  let current = null
  for (const seq of pending) {
    const row = findRowBySeq(messages, seq)
    if (!row) continue
    const turn = Number.isSafeInteger(row.turn) ? row.turn : null
    if (row.type === 'user/message') {
      current = { turnSeq: seq, turn, seqs: [seq] }
      turns.push(current)
      continue
    }
    const sameTurn = current !== null && (current.turn === null || turn === null || current.turn === turn)
    if (sameTurn) {
      if (current.turn === null) current.turn = turn
      current.seqs.push(seq)
      continue
    }
    current = { turnSeq: seq, turn, seqs: [seq] }
    turns.push(current)
  }
  return turns.map(t => {
    let preview = null
    for (const seq of t.seqs) {
      const row = findRowBySeq(messages, seq)
      if (!row) continue
      // seqText 的覆盖范围：assistant 全收；user 只收 source.kind === 'user'。
      if (row.type === 'assistant/message' || (row.type === 'user/message' && row.sourceKind === 'user')) {
        if (typeof row.snippet === 'string' && row.snippet.length > 0) {
          preview = row.snippet.slice(0, 80)
          break
        }
      }
    }
    return { upTo: t.seqs[t.seqs.length - 1], count: t.seqs.length, preview: preview || '#' + t.turnSeq }
  })
}

/**
 * 在按 seq 严格递增的消息行里二分查找 seq 对应的行。
 * @param {Array} messages 消息行序列
 * @param {number} seq 目标 seq
 * @returns {object|undefined} 命中的行
 */
function findRowBySeq(messages, seq) {
  let low = 0
  let high = messages.length - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    const value = messages[mid] && messages[mid].seq
    if (value === seq) return messages[mid]
    if (value < seq) low = mid + 1
    else high = mid - 1
  }
  return undefined
}

/**
 * marker 的可重放候选判据（与 markerShadowedSeqs/restoreProgressFromIndex 同口径）。
 * @param {{kind:'set',set:Set<number>}|{kind:'range',lo:number,hi:number}|{kind:'none'}} match 判据
 * @param {number} seq 候选 seq
 * @returns {boolean} 是否属于该 marker 的遮蔽集
 */
function markerMatchHas(match, seq) {
  if (!match) return false
  if (match.kind === 'set') return match.set.has(seq)
  if (match.kind === 'range') return seq >= match.lo && seq <= match.hi
  return false
}

/**
 * 由 marker 事件与已折叠 surface 状态求候选判据（buildState 用）。
 * @param {object} marker marker 事件
 * @param {{shadowedByMarker?:Map<number,number[]>}|null} fold foldSurfaceNodes 结果
 * @returns {{kind:string}} 判据
 */
function markerMatchOf(marker, fold) {
  const range = readReplaceOp(marker)
  if (!range) return { kind: 'none' }
  const known = fold && fold.shadowedByMarker instanceof Map ? fold.shadowedByMarker.get(marker.seq) : null
  if (Array.isArray(known)) {
    return { kind: 'set', set: new Set(known.filter(q => Number.isSafeInteger(q))) }
  }
  if (range.startSeq <= range.endSeq) {
    if (range.endSeq - range.startSeq > MAX_SPAN) return { kind: 'none' }
    return { kind: 'range', lo: range.startSeq, hi: range.endSeq }
  }
  if (Array.isArray(marker.sourceEventSeqs)) {
    let src = null
    try {
      src = expandEditSourceSeqs(marker.sourceEventSeqs)
    } catch {
      return { kind: 'none' }
    }
    const filtered = src.filter(q => q < marker.seq)
    if (filtered.length > 0) return { kind: 'set', set: new Set(filtered) }
  }
  return { kind: 'none' }
}

/**
 * 两个 Set 内容相等。
 * @param {Set<number>} a 集合 a
 * @param {Set<number>} b 集合 b
 * @returns {boolean} 是否相等
 */
function sameSet(a, b) {
  if (a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

/**
 * turnEndSeq 对象逐键相等（键为 turn 号）。
 * @param {object} a 派生里的 turnEndSeq
 * @param {object} b 由事件重算的 turnEndSeq
 * @returns {boolean} 是否相等
 */
function sameTurnEndSeq(a, b) {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.hasOwn(b, key) || a[key] !== b[key]) return false
  }
  return true
}

/**
 * pendingTurns 数组逐项相等（upTo/count/preview）。
 * @param {Array|undefined} a 派生行上的 pendingTurns
 * @param {Array} b 由待恢复 seq 重算的 pendingTurns
 * @returns {boolean} 是否相等
 */
function samePendingTurns(a, b) {
  if (!Array.isArray(a) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (!left || !right) return false
    if (left.upTo !== right.upTo || left.count !== right.count || left.preview !== right.preview) return false
  }
  return true
}

/**
 * 抛「放弃增量」。
 * @param {string} reason 原因
 * @param {object} [details] 结构化细节
 * @returns {never} 总是抛出
 */
function fail(reason, details) {
  throw new NotIncrementalError(reason, { details })
}
