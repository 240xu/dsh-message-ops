/**
 * dsh-message-ops — 写路径的增量日志索引（revert/delete 的磁盘提交）。
 *
 * 背景：store-miss（lazy-view）会话的每次 revert/delete 都走 `runDiskWrite`，而它在
 * 锁内要 `readSessionLog` —— 整份日志的 zstd 解压 + JSON 解析。实测（scripts/bench-revert.mjs）：
 * 21k 事件 130–160ms、42k 事件 530–790ms、28.8MB 压缩日志 1.5–2.1s，其中读盘占 85–96%。
 * 连续两次回撤/删除（同一会话）会把这份成本**全额再付一遍**，而两次之间日志只多出
 * 我们刚写的那一帧（外加宿主自己的 flush）。
 *
 * 本模块维护一份**按日志文件派生出来的紧凑视图**（索引），让第二次及以后的写不再
 * 全量解压：
 *   - `types`     每事件 1 字节（9 种与写规划相关的类型 + OTHER）—— foldSurfaceNodes
 *                 的 surface 判定、`find(seq)` 的存在性都由它回答；
 *   - `nodes`     `foldSurfaceNodes(events).nodes` 的结果（surface 节点 seq 序）—— 回撤
 *                 规划的 O(n) 折叠在这里**预先做好**，命中时只剩 indexOf/slice；
 *   - `replaces`  每个带 well-formed replace surfaceOp 的 seq → 区间（目标「是不是
 *                 marker / 宿主 surface 改写」的判据，与 readReplaceOp 同源）；
 *   - `window`    planNoticeWindow 的**终态**（openTurn/openStep/maxTurn）—— 合成 turn
 *                 的窗口规划不再扫全量事件。
 *
 * 与 `derivedCache`（index.js，读路径）的区别：那张表存的是**全量派生**（messages 行、
 * shadowed 集、文本索引），只服务 GET /messages /search/text，按 mtime+size 失效后
 * 整体重算；本表只存写规划需要的最小派生（无消息文本、无行对象），只为**写路径**跳过
 * 读盘，且支持「读尾部增量帧 → 合并索引」。两者互不复用：派生对象结构不同，混用会
 * 让读路径的语义（行补丁/文本缓存）与写路径的（节点序折叠）互相污染。
 *
 * 失效判据（任何一条不符 → 丢弃条目、退回全量读，**绝不用旧索引**）：
 *   1. `ino/dev` 变化（文件被替换/重建，不可能是同一份追加日志）；
 *   2. `size` 变小（截断/重写）；
 *   3. `size` 相同但 `mtimeMs` 变化（原地重写）；
 *   4. **前缀指纹**：`size` 处的 64B（条目记录的内容）与文件现场逐字节比对；
 *      文件首 64B 同做一次——`mtimeMs + size` 之外的第二道防线，防「文件变大但前缀
 *      被改写」（宿主重写日志/另一个进程换了内容再追加）；
 *   5. 追加段必须从 `size` 处开始是**完整 zstd 帧链**，且帧内没有撕裂行、没有 header 行、
 *      seq 从 `count` 起严格连续（稠密延续）；
 *   6. 事件类型/窗口终态/替换区间必须能无损表示（否则放弃索引）。
 *
 * 命中路径：`readFromIndex(logPath, stat)` → `{indexed:true, index, header, maxSeq}`，
 * 由 index.js 的 `runDiskWrite` 用它替代 `readSessionLog`；规划走 `planFromIndex`。
 * 未命中路径：调用方照旧全量读盘；写成功后 `rememberLogIndex` 用刚读到的事件建索引。
 *
 * 语义承诺（验收硬要求）：索引命中时 `planFromIndex` 的结果必须与
 * `planDeleteFromEvents` / `planRevertFromEvents` / `planNoticeWindow` 全量读结果
 * **逐字段一致**。为此：
 *   - `nodes` 在建立时直接取生产实现 `diskSurfaceNodes(events)`（不重写折叠）；
 *   - `window` 终态在建立时与生产 `planNoticeWindow(events)` 对拍，不一致就不建条目；
 *   - 规划镜像只覆盖 3 个小函数（本文件末尾），由 test/log-index-cache.test.js 的
 *     对拍矩阵（枚举夹具全部可见目标 + 随机事件流 + 增量合并）与 `runDiskWrite` 的
 *     「索引规划抛错 → 丢弃索引、全量重读后按原语义重新规划/报错」兜底共同锁定。
 *
 * 内存：条目只存数字数组/类型映射等派生结构，单条 ≤ LOG_INDEX_MAX_BYTES（1MB）、
 * 总数 ≤ LOG_INDEX_MAX_ENTRIES（16，LRU）；超出预算的日志**不建**索引（走全量读）。
 * 不写任何文件、不新增写入口：本模块只有读盘（fs.promises 区间读 + 建索引时的 64B 同步读）。
 *
 * 已知限制（写进 docs/verification/2026-12-04-0.68.3-incremental-log-index.md）：
 *   - 进程重启后首次写仍全量读（索引在内存里）；
 *   - 另一写者原地重写且恰好保持 size/mtime/首尾 64B 时无法识别（与 derivedCache 的
 *     mtime+size 信任同级；前缀指纹已把这类窗口压到「刻意伪造」）；
 *   - 只覆盖 revert/delete 的磁盘路径；restore 仍全量读（它要的是 restoreProgress 全量派生）。
 *
 * @module dsh-message-ops/log-index-cache
 */

import fs from 'node:fs'
import {
  OpsError,
  expandEditSourceSeqs,
  chargeForwardShadowRange,
  MAX_TOTAL_SOURCE_EXPANSION,
  readReplaceOp,
  scanZstdFrames,
  looksLikeEditMarker,
  decompressFrame,
} from './session-file.js'
import { foldSurfaceNodes, planNoticeWindow } from './ops-core.js'

/** 单条索引的字节上限（types + nodes + replaces + header）。 */
export const LOG_INDEX_MAX_BYTES = 1024 * 1024
/** 索引条目总数上限（LRU 淘汰）。 */
export const LOG_INDEX_MAX_ENTRIES = 16
/** 测试可调：索引增量解压的共享安全上限（默认跟随 session-file 的全局上限）。 */
let __frameDecompressLimitsForTests = null

/**
 * 测试开关：覆盖索引增量解压的安全上限（传 null 恢复默认）。
 * @param {{minBytes?: number, maxBytes?: number, ratio?: number}|null} limits 上限覆盖
 * @returns {void}
 */
export function setLogIndexFrameDecompressLimitsForTests(limits) {
  __frameDecompressLimitsForTests = limits && typeof limits === 'object' ? limits : null
}
/** 前缀指纹窗口（字节）：文件首 64B 与「已缓存尾部 64B」各比一次。 */
export const LOG_INDEX_PREFIX_BYTES = 64

/**
 * 与写规划相关的类型码。OTHER=0 覆盖其余一切类型（request/header、session/title…）：
 * 它们对 foldSurfaceNodes / planNoticeWindow / 回撤删除规划都只是「跳过」，
 * 用一个共享码表示即可（不因「现在看起来无关」而拒绝建索引，但也绝不赋予语义）。
 */
const TYPE_OTHER = 0
const TYPE_USER = 1
const TYPE_ASSISTANT = 2
const TYPE_SYSTEM = 3
const TYPE_DEVELOPER = 4
const TYPE_TOOL_RESULT = 5
const TYPE_TURN_START = 6
const TYPE_STEP_START = 7
const TYPE_STEP_END = 8
const TYPE_TURN_END = 9

/** 类型 → 码（写入索引时用；普通对象查表比 Map.get 快一个量级，每事件一次）。 */
const CODE_BY_TYPE = {
  __proto__: null,
  'user/message': TYPE_USER,
  'assistant/message': TYPE_ASSISTANT,
  'system/message': TYPE_SYSTEM,
  'developer/message': TYPE_DEVELOPER,
  'tool/result': TYPE_TOOL_RESULT,
  'turn/start': TYPE_TURN_START,
  'step/start': TYPE_STEP_START,
  'step/end': TYPE_STEP_END,
  'turn/end': TYPE_TURN_END,
}

/** 码 → 类型；OTHER 用一个任何规划器都不认的占位串。 */
const TYPE_BY_CODE = [
  'other',
  'user/message',
  'assistant/message',
  'system/message',
  'developer/message',
  'tool/result',
  'turn/start',
  'step/start',
  'step/end',
  'turn/end',
]

/** foldSurfaceNodes 的 isSurfaceType：消息 4 类 + tool/result。 */
const SURFACE_CODES = new Set([TYPE_USER, TYPE_ASSISTANT, TYPE_SYSTEM, TYPE_DEVELOPER, TYPE_TOOL_RESULT])
/** isSurfaceMessageType：消息 4 类（不含 tool/result）。 */
const MESSAGE_CODES = new Set([TYPE_USER, TYPE_ASSISTANT, TYPE_SYSTEM, TYPE_DEVELOPER])

/**
 * logPath → 索引条目（值见 buildEntry；Map 插入序 = LRU 序）。
 * @type {Map<string, object>}
 */
const cache = new Map()

/** 观测计数（只有计数，不含路径/会话 id/内容）。 */
const stats = { builds: 0, exactHits: 0, mergedHits: 0, drops: 0, evictions: 0, disabled: 0 }

/** 测试/诊断开关：false 时既不读索引也不建索引（与「冷进程」逐字段对拍用）。 */
let enabled = true

/**
 * 类型码（未知类型 → OTHER）。
 * @param {unknown} type 事件 type
 * @returns {number} 类型码
 */
function codeOf(type) {
  const code = CODE_BY_TYPE[type]
  return code === undefined ? TYPE_OTHER : code
}

/**
 * 读文件的一个字节区间（只读）。
 * @param {string} file 文件路径
 * @param {number} start 起始偏移
 * @param {number} length 读取长度
 * @returns {Promise<Buffer>} 读到的字节（可能短于 length，调用方自行比对）
 */
async function readRange(file, start, length) {
  if (length <= 0) return Buffer.alloc(0)
  const handle = await fs.promises.open(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buffer, 0, length, start)
    return bytesRead === length ? buffer : buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

/**
 * 条目估算字节数（与读路径的 derivedBytes 同口径：粗略但单调，用于预算裁剪）。
 * @param {object} entry 索引条目
 * @returns {number} 估算字节
 */
function entryBytes(entry) {
  let bytes = entry.types.byteLength + entry.nodes.length * 8 + entry.head.length + entry.tail.length
  bytes += entry.headerBytes
  bytes += entry.replaces.size * 64
  return bytes
}

/**
 * 写入（或刷新）一个条目并做 LRU 裁剪。
 * @param {string} logPath 会话日志路径
 * @param {object} entry 索引条目
 * @returns {void}
 */
function storeEntry(logPath, entry) {
  cache.delete(logPath)
  cache.set(logPath, entry)
  trimCache()
}

/**
 * 丢弃条目（失效/失败路径统一从这里走，便于观测）。
 * @param {string} logPath 会话日志路径
 * @returns {void}
 */
function dropEntry(logPath) {
  if (cache.delete(logPath)) stats.drops += 1
}

/** 按条数裁剪（per-entry 字节上限在入表前已保证，这里只管条目数）。 */
function trimCache() {
  while (cache.size > LOG_INDEX_MAX_ENTRIES) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    cache.delete(oldest.value)
    stats.evictions += 1
  }
}

/**
 * 窗口状态机的单步（与 ops-core `planNoticeWindow` 的 switch 逐分支一致）。
 *
 * 状态是「扫描到当前事件为止」的终态：turn/start 覆盖 turn 并清 step，turn/end 清两者。
 * @param {{openTurn:any, openStep:any, maxTurn:number}} state 就地更新的状态
 * @param {object} event 事件
 * @returns {void}
 */
function applyWindowStep(state, event) {
  const data = event.data
  if (Number.isSafeInteger(data && data.turn) && data.turn > state.maxTurn) state.maxTurn = data.turn
  switch (event.type) {
    case 'turn/start':
      // 与生产 planNoticeWindow 的 `d?.turn ?? null` 单点同判：data 为 falsy 非对象
      // （0/false/空串）时 `data && data.turn` 会把原值当成 turn，导致索引窗口偏离全量。
      state.openTurn = data?.turn ?? null
      state.openStep = null
      break
    case 'step/start':
      state.openStep = data?.step ?? null
      break
    case 'step/end':
      state.openStep = null
      break
    case 'turn/end':
      state.openTurn = null
      state.openStep = null
      break
    default:
      break
  }
}

/**
 * 状态值能否无损表示（窗口 turn/step 只接受 null 或安全整数）。
 * @param {unknown} value 值
 * @returns {boolean} 是否可表示
 */
function isNullishOrSafeInt(value) {
  return value === null || value === undefined || Number.isSafeInteger(value)
}

/**
 * 窗口终态与生产 `planNoticeWindow` 的结果是否一致。
 *
 * 生产返回两种形状：`{synthetic:false, turn, step}`（窗口仍开着）或
 * `{synthetic:true, turn:maxTurn+1, step:1}`（已关闭 → 合成窗口）。
 * @param {{openTurn:any, openStep:any, maxTurn:number}} window 本模块的终态
 * @param {object} real 生产 planNoticeWindow 的结果
 * @returns {boolean} 是否一致
 */
function sameWindow(window, real) {
  if (!real || typeof real !== 'object') return false
  if (real.synthetic === true) {
    // 合成分支要求 turn 关闭（生产 planNoticeWindow 仅在 turn===null 时合成）；
    // 合成 turn 恰好是 maxTurn+1。
    if (window.openTurn !== null) return false
    return window.maxTurn === real.turn - 1 && real.step === 1
  }
  return window.openTurn === real.turn && window.openStep === real.step
}

/**
 * 由终态复现 `planNoticeWindow` 的**收尾分支**（状态机在 build/merge 时已跑过）。
 * @param {{openTurn:any, openStep:any, maxTurn:number}} window 窗口终态
 * @returns {{synthetic:boolean, turn:any, step:any}} 与生产同形的结果
 * @throws {OpsError} 409「会话卡在 step 之间」
 */
export function planNoticeWindowFromIndex(window) {
  const { openTurn, openStep, maxTurn } = window
  if (openTurn !== null && openStep !== null) return { synthetic: false, turn: openTurn, step: openStep }
  if (openTurn !== null) throw new OpsError('session is between steps; retry after the current turn settles', 409)
  return { synthetic: true, turn: maxTurn + 1, step: 1 }
}

/**
 * 追加段字节 → 事件数组。任何异常输入返回 null（放弃增量，由调用方全量重读）。
 * @param {Buffer} bytes 从「已缓存尾部」开始的新帧字节
 * @returns {object[]|null} 事件（文件顺序）；null = 不可增量
 */
function decodeAppendedEvents(bytes) {
  if (!bytes || bytes.length === 0) return null
  let scanned
  try {
    scanned = scanZstdFrames(bytes)
  } catch {
    return null
  }
  if (scanned.tornStart !== undefined) return null
  if (!Array.isArray(scanned.frames) || scanned.frames.length === 0) return null
  const events = []
  for (const frame of scanned.frames) {
    let text
    try {
      // 索引只是优化：任何解压失败（含超出共享安全上限）都放弃增量、退回全量读。
      // 索引路径不接受「高压缩比二次 JSONL 展开」，避免在写路径无界解压；全量读会按
      // session-file 的统一规则再判定合法大帧。
      text = decompressFrame(bytes.subarray(frame.start, frame.end), {
        ...( __frameDecompressLimitsForTests || {}),
        allowJsonlRetry: false,
      }).toString('utf8')
    } catch {
      return null
    }
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let json
      try {
        json = JSON.parse(trimmed)
      } catch {
        return null // 帧内撕裂行：全量读会把它计入 tornRecords → 写闸 409；这里交回全量由写闸决定
      }
      if (!json || typeof json !== 'object') return null
      if (json.type === 'session') return null // 追加段出现 header 行：不是宿主正常的追加形态
      events.push(json)
    }
  }
  return events.length > 0 ? events : null
}

/**
 * 把追加段事件并进条目（**不修改**入参条目；任何前置条件不符返回 null）。
 * @param {object} entry 旧条目
 * @param {object[]} events 追加段事件（seq 必须从 entry.count 起严格连续）
 * @param {object} stat 当前文件 stat
 * @returns {object|null} 新条目；null = 放弃增量
 */
function mergeEntry(entry, events, stat) {
  const extra = events.length
  const count = entry.count + extra
  const types = new Uint8Array(count)
  types.set(entry.types)
  const nodes = entry.nodes.slice()
  const replaces = new Map(entry.replaces)
  const window = {
    openTurn: entry.window.openTurn,
    openStep: entry.window.openStep,
    maxTurn: entry.window.maxTurn,
  }
  const baseUsed = Number.isSafeInteger(entry.expansionUsed) && entry.expansionUsed >= 0 ? entry.expansionUsed : NaN
  if (!Number.isSafeInteger(baseUsed) || baseUsed > MAX_TOTAL_SOURCE_EXPANSION) return null
  const expansionBudget = { used: baseUsed }
  for (let i = 0; i < extra; i += 1) {
    const event = events[i]
    const seq = entry.count + i
    if (!event || event.seq !== seq) return null
    const code = codeOf(event.type)
    types[seq] = code
    applyWindowStep(window, event)
    if (!isNullishOrSafeInt(window.openTurn) || !isNullishOrSafeInt(window.openStep)) return null
    // 替换区间对**所有**类型都要记（任何类型都可能是被规划的 target），
    // 但 foldSurfaceNodes 只在 surface 类型上折叠 —— 两件事分开。
    const range = readReplaceOp(event)
    let credential = null
    if (range) {
      replaces.set(seq, { startSeq: range.startSeq, endSeq: range.endSeq, edit: looksLikeEditMarker(event) })
      if (range.startSeq <= range.endSeq) {
        try {
          chargeForwardShadowRange(range.startSeq, range.endSeq, expansionBudget)
        } catch {
          return null
        }
      } else {
        try {
          credential = expandEditSourceSeqs(event.sourceEventSeqs, expansionBudget)
        } catch {
          return null
        }
      }
    }
    if (!SURFACE_CODES.has(code)) continue
    if (!range) {
      nodes.push(seq)
      continue
    }
    // 与 foldSurfaceNodes 的分支逐条对齐（节点序语义；端点找不到才回落）。
    const startIdx = nodes.indexOf(range.startSeq)
    const endIdx = nodes.indexOf(range.endSeq)
    if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
      nodes.splice(startIdx, endIdx - startIdx + 1, seq)
      continue
    }
    let kept
    if (range.startSeq <= range.endSeq) {
      kept = nodes.filter(q => q < range.startSeq || q > range.endSeq)
    } else {
      const removed = new Set()
      for (const s of credential || []) if (s < event.seq) removed.add(s)
      kept = nodes.filter(q => !removed.has(q))
    }
    kept.push(seq)
    nodes.length = 0
    nodes.push(...kept)
  }
  // 合并后的窗口终态必须能被生产的收尾分支接受（synthetic 时 maxTurn 自洽）。
  try {
    planNoticeWindowFromIndex(window)
  } catch {
    return null
  }
  return {
    ...entry,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    tail: Buffer.alloc(0), // 由 readFromIndex 用「尾部 64B」补齐
    types,
    nodes,
    replaces,
    window,
    expansionUsed: expansionBudget.used,
    count,
  }
}

/**
 * 建立索引条目（由刚完成的一次**全量读**的事件流 + 该文件的 stat 调用）。
 *
 * 只在 `runDiskWrite` 写成功后调用：此刻事件流与文件状态已由写闸（size 一致 +
 * seq 稠密 + v4 + 无撕裂）证明自洽。任何不合格的输入返回 null（不建索引，后续写
 * 走全量读）—— 索引是**可选优化**，永远不能影响写结果。
 *
 * @param {{stat: object|null, header: object|null, events: Array|null, window?: object|null}} input
 *   stat：读盘前的文件 stat；header：日志头（version 必须为 4）；events：全量事件；
 *   window：本次写路径**已经算过**的生产 planNoticeWindow 结果（省掉一次 O(n) 重算，
 *   同时作为状态机镜像的对拍基准）；缺省时内部自己调一次生产实现。
 * @returns {object|null} 条目（head/tail 尚未填，由 rememberLogIndex 补）；null = 不建
 */
export function buildEntry({ stat, header, events, window: plannedWindow = null }) {
  if (!stat || !header || !Array.isArray(events) || events.length === 0) return null
  if (header.version !== 4) return null
  if (!Number.isSafeInteger(stat.size) || stat.size <= 0) return null
  const count = events.length
  const types = new Uint8Array(count)
  const replaces = new Map()
  const state = { openTurn: null, openStep: null, maxTurn: 0 }
  // 单趟完成三件事：seq 稠密校验（索引的位置即 seq）、类型码、窗口终态/替换区间。
  for (let i = 0; i < count; i += 1) {
    const event = events[i]
    // 索引绝不能建立在「seq 与事件顺序不一致」的日志上（读路径的密度闸已保证，
    // 这里再验一次，因为「位置 = seq」是本模块全部规划镜像的前提）。
    if (!event || event.seq !== i) return null
    types[i] = codeOf(event.type)
    applyWindowStep(state, event)
    const range = readReplaceOp(event)
    if (range) replaces.set(i, { startSeq: range.startSeq, endSeq: range.endSeq, edit: looksLikeEditMarker(event) })
  }
  if (!isNullishOrSafeInt(state.openTurn) || !isNullishOrSafeInt(state.openStep)) return null
  const window = { openTurn: state.openTurn ?? null, openStep: state.openStep ?? null, maxTurn: state.maxTurn }
  // 与生产 planNoticeWindow 对拍：不一致说明本模块的状态机镜像已与生产漂移，
  // 宁可不建索引（后续写退化为全量读），也不能拿错窗口写出错误 turn/seq。
  let realWindow = plannedWindow
  if (!realWindow || typeof realWindow !== 'object') {
    try {
      realWindow = planNoticeWindow(events)
    } catch {
      return null
    }
  }
  if (!sameWindow(window, realWindow)) return null
  // surface 节点表直接取生产折叠实现（不重写 foldSurfaceNodes）。
  let folded
  try {
    folded = foldSurfaceNodes(events)
  } catch {
    return null
  }
  const nodes = folded && folded.nodes
  if (!Array.isArray(nodes)) return null
  const expansionUsed = folded && folded.expansionUsed
  if (!Number.isSafeInteger(expansionUsed) || expansionUsed < 0 || expansionUsed > MAX_TOTAL_SOURCE_EXPANSION) return null
  const entry = {
    logPath: null,
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    head: Buffer.alloc(0),
    tail: Buffer.alloc(0),
    header,
    headerBytes: headerBytesOf(header),
    types,
    nodes,
    replaces,
    window,
    expansionUsed,
    count,
    bytes: 0,
  }
  entry.bytes = entryBytes(entry)
  if (entry.bytes > LOG_INDEX_MAX_BYTES) return null
  return entry
}

/**
 * header 的估算字节（JSON 序列化长度；序列化失败按 0 计）。
 * @param {object} header 会话头
 * @returns {number} 估算字节
 */
function headerBytesOf(header) {
  try {
    return JSON.stringify(header).length
  } catch {
    return 0
  }
}

/**
 * 读索引条目（命中/增量合并/失效统一入口）。
 *
 * 返回对象供 `runDiskWrite` 直接替代 `readSessionLog` 的结果：
 * `{indexed:true, index, header, maxSeq}`。任何疑点 → 丢弃条目并返回 null，
 * 调用方照旧全量读盘。
 *
 * @param {string} logPath 会话日志路径
 * @param {object|null} stat 本次写事务开始时的 stat
 * @returns {Promise<{indexed:true, index:object, header:object, maxSeq:number}|null>}
 *   命中结果；null = 未命中/不可用
 */
export async function readFromIndex(logPath, stat) {
  if (!enabled) {
    stats.disabled += 1
    return null
  }
  const entry = cache.get(logPath)
  if (!entry) return null
  if (
    !Number.isSafeInteger(entry.expansionUsed) ||
    entry.expansionUsed < 0 ||
    entry.expansionUsed > MAX_TOTAL_SOURCE_EXPANSION
  ) {
    dropEntry(logPath)
    return null
  }
  if (!stat || !Number.isSafeInteger(stat.size)) {
    dropEntry(logPath)
    return null
  }
  // 1. 文件身份：inode/dev 变了 = 文件被替换（rename/重建），不可能是「同一份追加日志」。
  if (stat.dev !== entry.dev || stat.ino !== entry.ino) {
    dropEntry(logPath)
    return null
  }
  // 2. 文件只能变长；变短 = 截断/重写。
  if (stat.size < entry.size) {
    dropEntry(logPath)
    return null
  }
  try {
    if (stat.size === entry.size) {
      // 3. 尺寸不变：mtime 也必须不变（原地重写即便尺寸相同也算不同文件）。
      if (stat.mtimeMs !== entry.mtimeMs) {
        dropEntry(logPath)
        return null
      }
      // 4. 前缀指纹（首 64B + 尾 64B）——mtime+size 之外的第二道防线。
      const head = await readRange(logPath, 0, Math.min(LOG_INDEX_PREFIX_BYTES, entry.size))
      if (!head.equals(entry.head)) {
        dropEntry(logPath)
        return null
      }
      const tailStart = Math.max(0, entry.size - LOG_INDEX_PREFIX_BYTES)
      const tail = await readRange(logPath, tailStart, entry.size - tailStart)
      if (!tail.equals(entry.tail)) {
        dropEntry(logPath)
        return null
      }
      stats.exactHits += 1
      touch(logPath, entry)
      return { indexed: true, index: entry, header: entry.header, maxSeq: entry.count - 1 }
    }
    // 文件变长：先验「首 64B + 已缓存尾部 64B」前缀指纹，再只解追加段。
    const prefixStart = Math.max(0, entry.size - LOG_INDEX_PREFIX_BYTES)
    const head = await readRange(logPath, 0, Math.min(LOG_INDEX_PREFIX_BYTES, entry.size))
    if (!head.equals(entry.head)) {
      dropEntry(logPath)
      return null
    }
    const span = stat.size - prefixStart
    const buffer = await readRange(logPath, prefixStart, span)
    if (buffer.length !== span) {
      dropEntry(logPath)
      return null
    }
    const boundary = buffer.subarray(0, entry.size - prefixStart)
    if (!boundary.equals(entry.tail)) {
      // 「文件变大但前缀被改写」：绝不能拿旧索引去增量 —— 退回全量读。
      dropEntry(logPath)
      return null
    }
    const events = decodeAppendedEvents(buffer.subarray(entry.size - prefixStart))
    if (!events) {
      dropEntry(logPath)
      return null
    }
    const merged = mergeEntry(entry, events, stat)
    if (!merged) {
      dropEntry(logPath)
      return null
    }
    const tailLength = Math.min(LOG_INDEX_PREFIX_BYTES, stat.size)
    merged.tail = Buffer.from(buffer.subarray(buffer.length - tailLength))
    if (stat.size < LOG_INDEX_PREFIX_BYTES) merged.head = Buffer.from(buffer.subarray(0, stat.size))
    if (entryBytes(merged) > LOG_INDEX_MAX_BYTES) {
      dropEntry(logPath)
      return null
    }
    merged.bytes = entryBytes(merged)
    storeEntry(logPath, merged)
    stats.mergedHits += 1
    return { indexed: true, index: merged, header: merged.header, maxSeq: merged.count - 1 }
  } catch {
    dropEntry(logPath)
    return null
  }
}

/**
 * LRU touch（Map 插入序 = LRU 序：删除再插入即移到最新）。
 * @param {string} logPath 会话日志路径
 * @param {object} entry 条目
 * @returns {void}
 */
function touch(logPath, entry) {
  cache.delete(logPath)
  cache.set(logPath, entry)
}

/**
 * 写成功后登记/刷新索引（首次建立索引的唯一入口）。
 *
 * 只应由 `runDiskWrite` 在「刚刚全量读盘并成功追加」之后调用：否则缓存的事件流与
 * 文件状态之间没有写闸背书。失败一律静默（索引只是优化）。
 * @param {string} logPath 会话日志路径
 * @param {{stat: object|null, header: object|null, events: Array|null, window?: object|null}} input 见 buildEntry
 * @returns {Promise<boolean>} 是否建立了索引
 */
export async function rememberLogIndex(logPath, input) {
  if (!enabled) return false
  try {
    const spec = input || {}
    const entry = buildEntry({ stat: spec.stat, header: spec.header, events: spec.events, window: spec.window })
    if (!entry) return false
    if (entry.bytes > LOG_INDEX_MAX_BYTES) return false
    // 前缀指纹：文件首 64B 与「已缓存尾部 64B」（都 ≤64B 的区间读）。
    const head = await readRange(logPath, 0, Math.min(LOG_INDEX_PREFIX_BYTES, entry.size))
    const prefixStart = Math.max(0, entry.size - LOG_INDEX_PREFIX_BYTES)
    const tail = await readRange(logPath, prefixStart, entry.size - prefixStart)
    if (head.length !== Math.min(LOG_INDEX_PREFIX_BYTES, entry.size)) return false
    if (tail.length !== entry.size - prefixStart) return false
    entry.head = head
    entry.tail = tail
    entry.logPath = logPath
    storeEntry(logPath, entry)
    stats.builds += 1
    return true
  } catch {
    return false
  }
}

/**
 * 丢弃某份日志的索引（索引规划与全量语义不一致时的显式回退入口）。
 * @param {string} logPath 会话日志路径
 * @returns {void}
 */
export function forgetLogIndex(logPath) {
  dropEntry(logPath)
}

/**
 * 清空全部索引（测试/诊断用）。
 * @returns {void}
 */
export function clearLogIndexCache() {
  cache.clear()
}

/**
 * 观测快照（测试/bench 用；只有计数与字节，不含路径/会话 id/内容）。
 * @returns {{entries:number, bytes:number, builds:number, exactHits:number,
 *   mergedHits:number, drops:number, evictions:number, disabled:number}} 快照
 */
export function logIndexStats() {
  let bytes = 0
  for (const entry of cache.values()) bytes += entry.bytes || 0
  return {
    entries: cache.size,
    bytes,
    builds: stats.builds,
    exactHits: stats.exactHits,
    mergedHits: stats.mergedHits,
    drops: stats.drops,
    evictions: stats.evictions,
    disabled: stats.disabled,
  }
}

/**
 * 某份日志的条目估算字节（未建条目返回 0）。
 * @param {string} logPath 会话日志路径
 * @returns {number} 估算字节
 */
export function logIndexBytesOf(logPath) {
  const entry = cache.get(logPath)
  return entry ? entry.bytes || entryBytes(entry) : 0
}

/**
 * 测试开关：关闭后 `readFromIndex`/`rememberLogIndex` 全部 no-op。
 * @param {boolean} value 是否启用
 * @returns {void}
 */
export function setLogIndexEnabledForTests(value) {
  enabled = value === true
}

/**
 * 当前是否启用（测试用）。
 * @returns {boolean} 是否启用
 */
export function logIndexEnabled() {
  return enabled
}

/**
 * 索引条目是否存在（测试/诊断用；不返回内容，避免把事件派生泄漏到别的读路径）。
 * @param {string} logPath 会话日志路径
 * @returns {boolean} 是否存在
 */
export function hasLogIndex(logPath) {
  return cache.has(logPath)
}

/**
 * 测试专用：直接取条目引用（用于「索引被篡改 → 规划兜底回退」的对抗用例；
 * 生产代码不得读它——条目内容只在写路径内部消费）。
 * @param {string} logPath 会话日志路径
 * @returns {object|null} 条目引用；未建立返回 null
 */
export function logIndexEntryOf(logPath) {
  return cache.get(logPath) || null
}

// ---------------------------------------------------------------------------
// 规划镜像（只有 3 个小函数；对拍矩阵锁死逐字段一致）
// ---------------------------------------------------------------------------

/**
 * 事件类型码对应的类型串（OTHER 用规划器不认识的占位串）。
 * @param {object} index 索引条目
 * @param {number} seq 事件 seq
 * @returns {string} 类型串
 */
function typeAt(index, seq) {
  return TYPE_BY_CODE[index.types[seq]]
}

/**
 * 目标 seq 上的 well-formed replace 区间（无则 null）。
 * @param {object} index 索引条目
 * @param {number} seq 事件 seq
 * @returns {{startSeq:number, endSeq:number}|null} 区间
 */
function replaceAt(index, seq) {
  const range = index.replaces.get(seq)
  return range === undefined ? null : range
}

/**
 * 目标事件是否是 marker（`isMarkerEvent` 的镜像：system/message + replace）。
 * @param {object} index 索引条目
 * @param {number} seq 事件 seq
 * @returns {boolean} 是否 marker
 */
function isMarkerAt(index, seq) {
  return index.types[seq] === TYPE_SYSTEM && replaceAt(index, seq) !== null
}

/**
 * marker 目标的拒绝文案（`markerTargetRejection` 的索引镜像）。
 * edit marker 与 revert/delete marker 的指引不同：索引必须与全量版同文案。
 * @param {object} index 索引条目
 * @param {number} seq 目标 seq
 * @param {'revert'|'delete'} action 动作
 * @returns {string} 409 文案
 */
function markerRejectionMessage(index, seq, action) {
  const range = replaceAt(index, seq)
  if (range && range.edit === true) {
    return (
      `seq ${seq} is an edit marker, not a message — edit markers cannot be restored (they are not revert markers) ` +
      'and cannot be a revert/delete/edit target'
    )
  }
  const verb = action === 'delete' ? 'deleting' : 'reverting'
  return `seq ${seq} is a revert/delete marker, not a message — restore it instead of ${verb} it`
}

/**
 * 节点 0（system prompt）保护（`systemHeadRejection` 的镜像）。
 * @param {object} index 索引条目
 * @param {number} startIdx 目标在 surface 上的下标
 * @param {number} shadowedCount 本次会遮蔽的节点数
 * @returns {string|null} 拒绝文案；null = 放行
 */
export function systemHeadRejectionFromIndex(index, startIdx, shadowedCount) {
  if (startIdx !== 0) return null
  const headSeq = index.nodes[0]
  if (headSeq === undefined) return null
  if (typeAt(index, headSeq) !== 'system/message') return null
  const tail =
    shadowedCount > 1
      ? `回滚它会把系统提示连同后面 ${shadowedCount - 1} 个节点一起遮蔽 —— 宿主会整份拒绝该日志`
      : `遮蔽它之后系统提示不在 surface 上，恢复（重放）无法把它放回来 —— 这是不可逆的`
  return (
    `surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node` +
    `（目标 seq ${headSeq} 是 surface 头节点；${tail}）`
  )
}

/**
 * `planRevertFromEvents` 的索引镜像：遮蔽 target 及其之后全部可见节点。
 * @param {object} index 索引条目
 * @param {number} targetSeq 目标 seq
 * @returns {{startSeq:number, endSeq:number, shadowedSeqs:number[]}} 计划
 * @throws {OpsError} 与生产实现同文案/同状态码的拒绝
 */
export function planRevertFromIndex(index, targetSeq) {
  const exists = Number.isSafeInteger(targetSeq) && targetSeq >= 0 && targetSeq < index.count
  if (exists && isMarkerAt(index, targetSeq)) {
    throw new OpsError(markerRejectionMessage(index, targetSeq, 'revert'), 409)
  }
  if (exists && replaceAt(index, targetSeq) !== null) {
    throw new OpsError(`seq ${targetSeq} is a host surface rewrite, not a message — refusing to revert it`, 409)
  }
  const nodes = index.nodes
  // 与 planRevertFromEvents 同判：目标必须是 4 种消息类型（tool/result 虽是
  // surface 节点但不是回滚目标，全量版在消息节点集里查不到 → 409）。
  const startIdx = exists && MESSAGE_CODES.has(index.types[targetSeq]) ? nodes.indexOf(targetSeq) : -1
  if (startIdx === -1) {
    throw new OpsError(`surface replace: start seq ${targetSeq} not found in surface`, 409)
  }
  const shadowedSeqs = nodes.slice(startIdx)
  if (shadowedSeqs.length === 0) throw new OpsError('nothing to revert', 409)
  const headReject = systemHeadRejectionFromIndex(index, startIdx, shadowedSeqs.length)
  if (headReject) throw new OpsError(headReject, 409)
  return { startSeq: targetSeq, endSeq: shadowedSeqs[shadowedSeqs.length - 1], shadowedSeqs }
}

/**
 * `planDeleteFromEvents` 的索引镜像：单条可见遮蔽。
 * @param {object} index 索引条目
 * @param {number} seq 目标 seq
 * @returns {{startSeq:number, endSeq:number, shadowedSeqs:number[]}} 计划
 * @throws {OpsError} 与生产实现同文案/同状态码的拒绝
 */
export function planDeleteFromIndex(index, seq) {
  const exists = Number.isSafeInteger(seq) && seq >= 0 && seq < index.count
  if (!exists) throw new OpsError(`seq ${seq} not found in this session log`, 404)
  if (isMarkerAt(index, seq)) {
    throw new OpsError(markerRejectionMessage(index, seq, 'delete'), 409)
  }
  if (replaceAt(index, seq) !== null) {
    throw new OpsError(`seq ${seq} is a host surface rewrite, not a message — refusing to delete it`, 409)
  }
  const nodeIdx = index.nodes.indexOf(seq)
  // 生产的判据是 `visible.includes(seq) && nodes.includes(seq)`；visible ⊆ nodes，故等价于
  // 「在节点表里且是消息类型」。
  if (nodeIdx === -1 || !MESSAGE_CODES.has(index.types[seq])) {
    throw new OpsError(`seq ${seq} not visible on current surface`, 409)
  }
  const headReject = systemHeadRejectionFromIndex(index, nodeIdx, 1)
  if (headReject) throw new OpsError(headReject, 409)
  return { startSeq: seq, endSeq: seq, shadowedSeqs: [seq] }
}

/**
 * 索引版规划入口（与 opsCommit 磁盘路径的 `plannedOf` 同形）：
 * `{win, plan}`，`win` 供 materializeDisk 决定合成 turn，`plan` 供脚本层。
 * @param {object} index 索引条目
 * @param {'revert'|'delete'} mode 操作
 * @param {number} seq 目标 seq
 * @returns {{win:object, plan:object}} 规划结果
 * @throws {OpsError} 与全量读规划同文案/同状态码的拒绝
 */
export function planFromIndex(index, mode, seq) {
  const win = planNoticeWindowFromIndex(index.window)
  const plan = mode === 'delete' ? planDeleteFromIndex(index, seq) : planRevertFromIndex(index, seq)
  return { win, plan }
}
