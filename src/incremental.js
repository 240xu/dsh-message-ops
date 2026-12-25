/**
 * `GET /api/message-ops/messages?since=<cursor>` 增量协议的纯逻辑（0.58.0）。
 *
 * 背景：面板每次打开都拉全量 `/messages`。合成会话实测 6,000 行 compact 载荷
 * 4.28MB、浏览器 `JSON.parse` 44.7ms；12,000 行 8.58MB / 68.4ms（见
 * docs/verification/2026-12-01-0.56.0-panel-scale.md）。服务端派生本来就有
 * mtime+size 缓存（同一份日志重复请求不重读盘），所以重复打开时**唯一还在付的
 * 成本就是这 4~9MB 的下行与解析** —— 增量协议把它压到「只传新增行」。
 *
 * 协议（与 docs/verification/2026-12-01-0.58.0-messages-since.md 的协议表同源）：
 *  - `cursor` 是**日志 seq 水位**（该次派生看到的全部事件的最大 seq，含非消息事件），
 *    不是「消息条数」也不是「最后一条消息的 seq」：这样「只追加了 turn/end」这类
 *    变化也能推进水位，下一次不会再请求同一段。
 *  - `since=<cursor>` ⇒ 响应只带 `seq > since` 的行，并回新的 `cursor`。
 *  - 光有水位**不够**：revert/delete/restore 会**隐藏已有行**（不是新增），
 *    marker 的 `committed` / `superseded` / `restoreComplete` 也会随新事件改变，
 *    宿主 compaction 还可能重写日志。这些「非追加变更」若不被发现，客户端会拿
 *    一份与服务器不一致的前缀继续追加 → 界面永远错。本实现的判据是
 *    **前缀状态摘要**：发游标时把「所有 seq <= since 的行的可见性/身份状态」折成
 *    一个 32 位摘要存进进程内水位表；下次带 since 的请求重算同一前缀摘要，
 *    一致才允许增量，否则响应带 `full:true` 让客户端整表替换。
 *  - 为什么不用 `removedSeqs`：那要求服务端记住「上次发给这个客户端的是哪些行」
 *    （按客户端的状态存 6,000~12,000 个 seq），多一份会漂移的状态；前缀摘要
 *    在构造上不可能让两个版本的前缀混在一起 —— 只要有一个字段变了就整表换。
 *    代价是「外部改动后第一次打开」要付一次全量，而这本来就是当前行为。
 *  - 摘要覆盖「不会被 append 改变的形状」：seq / time / id / visible / shadowed /
 *    marker / range / turnStartSeq / committed / supersede / restoreProgress /
 *    replayed。消息正文（snippet/fullText）不进摘要：append-only 日志里正文随
 *    (seq, id, time) 定位且不可改写，重写日志必然改变这三者之一（并有
 *    `header` 的 id/createdAt/parentSession 一起进摘要兜底）。
 *
 * 本模块零 IO：读盘、派生、响应拼装都在 src/index.js。水位表是**进程内**的 ——
 * 进程重启后第一次带 since 的请求会因「查不到水位」退回全量（安全方向），
 * 之后恢复正常增量。跨进程/跨标签页共享游标需要服务端持久化，本轮不做。
 */

/** FNV-1a 32 位初值/质数（纯 JS 无依赖，摘要只需 32 位抗误判）。 */
const FNV_OFFSET = 0x811c9dc5
const FNV_PRIME = 0x01000193
/** 每个日志路径保留多少个最近水位（同一会话可能被面板之外的入口拉过全量）。 */
export const CURSOR_HISTORY = 4
/** 水位表最多跟踪多少个日志路径（比派生缓存 48 略大，条目只有几十字节）。 */
export const CURSOR_LOG_MAX = 64

/**
 * `since` 参数非法（非整数 / 负数 / 超出安全整数）。
 *
 * 单独一个错误类而不复用 OpsError：本模块不该依赖 index.js 的错误面，
 * 路由层负责把它映射成 400 `invalid since`。
 */
export class InvalidSinceError extends Error {
  constructor(raw) {
    super(`invalid since: ${String(raw)}`)
    this.name = 'InvalidSinceError'
    this.code = 'INVALID_SINCE'
  }
}

/**
 * 解析 `since` 查询参数。
 *
 * 语义（HTTP 契约）：
 *  - 参数**缺省** → `{ present: false }`（全量）。
 *  - 非空字符串必须整体是十进制非负整数（`/^\d+$/`），且 `Number.isSafeInteger`；
 *    负数 / 小数 / 科学计数 / 十六进制 / 空串 / 超出 2^53-1 一律抛 `InvalidSinceError`
 *    → 路由层 400 `invalid since`。
 * @param {string|null} raw `url.searchParams.get('since')` 的结果
 * @returns {{present: false, since: null}|{present: true, since: number}} 解析结果
 * @throws {InvalidSinceError} 参数存在但不合法
 */
export function parseSinceParam(raw) {
  if (raw === null || raw === undefined) return { present: false, since: null }
  const text = String(raw)
  if (!/^\d+$/.test(text)) throw new InvalidSinceError(text)
  const since = Number(text)
  if (!Number.isSafeInteger(since)) throw new InvalidSinceError(text)
  return { present: true, since }
}

/** 把数字折进 32 位摘要（高/低 32 位分别混，避免 >2^32 的 seq/time 丢位）。 */
function mixNumber(hash, value) {
  const low = value >>> 0
  const high = Math.floor(value / 4294967296) | 0
  hash = Math.imul(hash ^ low, FNV_PRIME) >>> 0
  return Math.imul(hash ^ high, FNV_PRIME) >>> 0
}

/** 把字符串折进摘要（null/undefined 与空串区分开）。 */
function mixString(hash, value) {
  if (typeof value !== 'string') return mixNumber(hash, 0x9e3779b9)
  hash = mixNumber(hash, value.length)
  for (let i = 0; i < value.length; i += 1) hash = Math.imul(hash ^ value.charCodeAt(i), FNV_PRIME) >>> 0
  return hash
}

/**
 * 会话头 → 摘要初值。
 *
 * header 进摘要的原因：宿主重写/compaction 换掉 header（id / createdAt /
 * parentSession）时，即使行恰好没变，也说明文件已经不是同一代，必须整表刷新。
 * @param {object|undefined} header 会话头
 * @returns {number} 32 位摘要初值
 */
function headerDigest(header) {
  let hash = FNV_OFFSET >>> 0
  hash = mixString(hash, header && typeof header.id === 'string' ? header.id : null)
  hash = mixNumber(hash, header && Number.isSafeInteger(header.createdAt) ? header.createdAt : -1)
  hash = mixString(hash, header && typeof header.parentSession === 'string' ? header.parentSession : null)
  return hash
}

/**
 * 一行的「身份 + 可见性状态」摘要（不含正文，见模块注释的取舍）。
 * @param {number} hash 上一行的累计摘要
 * @param {object} row 派生消息行（每请求副本，已挂 visible/shadowed）
 * @returns {number} 累计摘要
 */
function mixRow(hash, row) {
  let h = mixNumber(hash, Number.isSafeInteger(row.seq) ? row.seq : -1)
  h = mixNumber(h, Number.isSafeInteger(row.time) ? row.time : -1)
  h = mixString(h, typeof row.id === 'string' ? row.id : null)
  let flags = 0
  if (row.visible === true) flags |= 1
  if (row.shadowed === true) flags |= 2
  if (row.marker === true) flags |= 4
  if (row.committed === true) flags |= 8
  if (row.restoreComplete === true) flags |= 16
  if (row.superseded === true) flags |= 32
  if (row.replayed === true) flags |= 64
  if (row.syntheticTurn === true) flags |= 128
  // 0.80.2（P1-4）：0.80.1 的归属/身份字段也会随追加重叠的 edit/revert marker
  // 翻转旧行（例如 ownShadowed → editShadowed）；它们不进摘要会让 since 增量
  // 把旧前缀原样留在客户端，归属徽标与计数永久错位。
  if (row.editShadowed === true) flags |= 256
  if (row.ownShadowed === true) flags |= 512
  if (row.hostShadowed === true) flags |= 1024
  if (row.editMarker === true) flags |= 2048
  h = mixNumber(h, flags)
  h = mixNumber(h, Number.isSafeInteger(row.turnStartSeq) ? row.turnStartSeq : -1)
  const range = row.range
  // range 在派生行上有两种拼写：listMessages 的 {start,end} 与 readReplaceOp 的
  // {startSeq,endSeq}（deriveFromEvents 会用后者覆盖 marker 行）。两种都纳入摘要，
  // 避免旧实现只读 start/end 时对标记行恒为 -1（range 变化检测失效）。
  const rangeStart = range
    ? Number.isSafeInteger(range.startSeq)
      ? range.startSeq
      : Number.isSafeInteger(range.start)
        ? range.start
        : -1
    : -1
  const rangeEnd = range
    ? Number.isSafeInteger(range.endSeq)
      ? range.endSeq
      : Number.isSafeInteger(range.end)
        ? range.end
        : -1
    : -1
  h = mixNumber(h, rangeStart)
  h = mixNumber(h, rangeEnd)
  h = mixNumber(h, Number.isSafeInteger(row.replayedFrom) ? row.replayedFrom : -1)
  const pending = Array.isArray(row.pendingTurns) ? row.pendingTurns : null
  h = mixNumber(h, pending ? pending.length : 0)
  // 恢复进度（每轮 upTo/count）会随新的 restore 事件变化，而 pendingTurns 的
  // **条数**可能不变（同一轮从 3 条变 5 条），所以逐项进摘要。
  if (pending) {
    for (const turn of pending) {
      h = mixNumber(h, turn && Number.isSafeInteger(turn.upTo) ? turn.upTo : -1)
      h = mixNumber(h, turn && Number.isSafeInteger(turn.count) ? turn.count : -1)
    }
  }
  return h
}

/** 32 位摘要 → 8 位十六进制（响应里只作为服务端内部水位的一部分，不对外表达语义）。 */
function toHex(hash) {
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * 一次算多个水位的前缀摘要（单趟 O(rows)）。
 *
 * 语义：`digestPrefixes(rows, header, [a, b])` 里 a<b 时，
 * `get(a)` = 摘要(header + 所有 `seq <= a` 的行)，`get(b)` = 摘要(... + 所有 `seq <= b` 的行)。
 * 每次请求只需要两个水位（客户端给的 since 与新 cursor），单趟避免把 6,000 行扫两遍。
 *
 * 行必须按 seq 升序（`listMessages` 按日志顺序产出）；检测到乱序时返回 `null`
 * —— 调用方据此退回全量，绝不在不确定的顺序上算摘要。
 * @param {Array<object>} rows 派生消息行（按 seq 升序）
 * @param {object|undefined} header 会话头
 * @param {Array<number>} watermarks 水位（重复会被去重）
 * @returns {Map<number, string>|null} 水位 → 摘要；行乱序时 null
 */
export function digestPrefixes(rows, header, watermarks) {
  const targets = Array.from(new Set((watermarks || []).filter(Number.isSafeInteger))).sort((a, b) => a - b)
  const out = new Map()
  if (targets.length === 0) return out
  let hash = headerDigest(header)
  let next = 0
  let prevSeq = -Infinity
  for (const row of rows) {
    const seq = row && Number.isSafeInteger(row.seq) ? row.seq : -1
    if (seq < prevSeq) return null
    prevSeq = seq
    // 本行已超出水位 → 先把仍 <= 本行前一个 seq 的水位结算掉。
    while (next < targets.length && seq > targets[next]) {
      out.set(targets[next], toHex(hash))
      next += 1
    }
    if (next >= targets.length) return out
    hash = mixRow(hash, row)
  }
  while (next < targets.length) {
    out.set(targets[next], toHex(hash))
    next += 1
  }
  return out
}

/**
 * 进程内游标水位表：`logPath → 最近 N 个 {since, digest}`。
 *
 * 为什么是「进程内 + 按日志路径」而不是「按客户端/按会话」：
 *  - 会话 id 有两种拼写（`uuid` / `session-uuid`），按日志路径归一；
 *  - 同一份日志的派生与水位一一对应，不关心是哪个 tab 发的请求；
 *  - 只存 32 位摘要与 seq（每条 20~40 字节），64 个日志路径的上限让内存可忽略。
 *
 * 命中不等于「可以增量」：还要把本次重算的**当前前缀摘要**与存下来的比 ——
 * 摘要相同才说明「客户端手里那份前缀没被改过」。查不到（进程重启、LRU 淘汰、
 * 客户端给了别的会话的游标）一律按不可验证处理。
 */
export class CursorStore {
  /** @param {{history?: number, maxLogs?: number}} [options] 容量（测试可调小） */
  constructor(options = {}) {
    this.history = Number.isSafeInteger(options.history) && options.history > 0 ? options.history : CURSOR_HISTORY
    this.maxLogs = Number.isSafeInteger(options.maxLogs) && options.maxLogs > 0 ? options.maxLogs : CURSOR_LOG_MAX
    /** @type {Map<string, Array<{since:number, digest:string}>>} Map 插入序 = LRU 序 */
    this.map = new Map()
  }

  /**
   * 登记「本次响应把水位推进到 since，对应的前缀摘要为 digest」。
   * @param {string} logPath 会话日志路径
   * @param {number} since 新 cursor（seq 水位）
   * @param {string} digest 前缀摘要
   * @returns {void}
   */
  remember(logPath, since, digest) {
    if (typeof logPath !== 'string' || !Number.isSafeInteger(since) || typeof digest !== 'string') return
    let entries = this.map.get(logPath)
    if (entries) this.map.delete(logPath)
    else entries = []
    this.map.set(logPath, entries) // LRU touch
    const same = entries.findIndex(item => item.since === since)
    if (same >= 0) entries.splice(same, 1)
    entries.push({ since, digest })
    while (entries.length > this.history) entries.shift()
    while (this.map.size > this.maxLogs) {
      const oldest = this.map.keys().next()
      if (oldest.done) break
      this.map.delete(oldest.value)
    }
  }

  /**
   * 校验「客户端游标 since」对应的前缀摘要是否仍为 digest。
   * @param {string} logPath 会话日志路径
   * @param {number} since 客户端给的游标
   * @param {string} digest 本次按当前派生重算的前缀摘要
   * @returns {boolean} true = 前缀未变，可以做增量
   */
  verify(logPath, since, digest) {
    if (typeof logPath !== 'string' || !Number.isSafeInteger(since) || typeof digest !== 'string') return false
    const entries = this.map.get(logPath)
    if (!entries) return false
    return entries.some(item => item.since === since && item.digest === digest)
  }

  /** 清空（测试用：避免用例间互相看见水位）。 */
  clear() {
    this.map.clear()
  }

  /** 当前跟踪的日志路径数（观测/测试用）。 */
  get size() {
    return this.map.size
  }
}
