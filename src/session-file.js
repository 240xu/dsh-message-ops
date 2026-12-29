/**
 * dsh-message-ops — 会话文件机制（纯 Node，零 npm 依赖）。
 *
 * DSH 的 JSONL 持久化格式：一份会话日志 = 多个独立 zstd 帧的串联，
 *   帧 0 = 恰好一行 session header JSON（以 \n 结尾，帧带 checksum）
 *   之后每帧 = 一批以 \n 分隔的事件行（NDJSON）
 * 回写 = 重排帧：header 帧 + 事件帧。node:zlib 自 Node 22.15 / 23.8 起暴露
 * zstdCompressSync / zstdDecompressSync（^22.15.0 || >=23.8.0），零依赖即可压缩/解压，
 * Windows / Termux / Linux 行为一致。旧格式 session.jsonl.zstd（单帧
 * 整文件）读取走同一帧扫描路径，单帧等效于解压整份。
 * @module dsh-message-ops/session-file
 */

import fs from 'node:fs'
import path from 'node:path'
import { resolveDshHome } from './dsh-home.js'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528

/** 自有回撤/删除标记的正文前缀（legacy 身份；新事件另有 data.opsMarker）。 */
export const MARKER_TEXT_PREFIXES = ['[消息回滚]', '[消息删除]']

/** 独立「编辑」标记的正文前缀。 */
export const EDIT_MARKER_PREFIX = '[消息编辑]'

/** 独立「编辑」标记的 data.opsMarker 值（与回撤/删除身份严格分离）。 */
export const EDIT_OPS_MARKER = 'message-ops/edit/v1'

/**
 * 事件是否**看起来像**本插件的回撤/删除标记（身份判定的共享单点）。
 *
 * 0.33.0（宿主契约）：
 *  - 新事件带 `data.opsMarker === 'message-ops/v1'`（宿主透传额外 data 字段）；
 *  - 旧事件靠正文前缀（legacy marker 的正文写在 message.content 里）；
 *  - 宿主系统提示改写 / user rewind / compaction checkpoint 都没有这两个标记，
 *    不得再被 `marker:true` 误分类（旧实现只看「有没有 replace」）。
 *
 * @param {object} e 单条事件
 * @returns {boolean} 是否自有标记
 */
export function looksLikeOwnMarker(e) {
  const signals = markerSignals(e)
  // 0.80.2（P2-3）：身份互斥且 edit 优先 —— 同时带 own 与 edit 证据（opsMarker 与
  // 正文前缀矛盾）的事件归 edit，绝不再同时被 listMessages/isOwnMarkerEvent/
  // computeShadowAttribution 判成回撤/删除标记。
  return signals.own && !signals.edit
}

/**
 * 事件是否**看起来像**本插件的独立编辑标记。
 *
 * 与 looksLikeOwnMarker 严格分离：编辑标记既不是回撤/删除 marker（`marker` 仍只认
 * 回撤/删除、/restore 仍拒绝），又有自己的身份与遮蔽口径（`editShadowed`）。
 * @param {object} e 单条事件
 * @returns {boolean} 是否编辑标记
 */
export function looksLikeEditMarker(e) {
  return markerSignals(e).edit
}

/**
 * 标记身份原始信号（own / edit 各自独立判定，互不短路）；统一出口见
 * looksLikeOwnMarker（own && !edit）与 looksLikeEditMarker（edit）。
 * @param {object} e 单条事件
 * @returns {{own:boolean, edit:boolean}} 两种身份信号
 */
function markerSignals(e) {
  if (!e || e.type !== 'system/message') return { own: false, edit: false }
  const d = e.data || {}
  const text = String(messageText(e) || (typeof d.text === 'string' ? d.text : '')).trimStart()
  const ownByMarker = d.opsMarker === 'message-ops/v1'
  const editByMarker = d.opsMarker === EDIT_OPS_MARKER
  const ownByText = MARKER_TEXT_PREFIXES.some(prefix => text.startsWith(prefix))
  const editByText = text.startsWith(EDIT_MARKER_PREFIX)
  return { own: ownByMarker || ownByText, edit: editByMarker || editByText }
}

/** 带语义状态码的操作错误（单点：HTTP 直接映射 status，工具端转失败文本）。 */
export class OpsError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

/** 打开会话日志的只读标志：拒绝 symlink（O_NOFOLLOW）与 FIFO 阻塞（O_NONBLOCK）。 */
const LOG_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)

/** 非普通日志文件（符号链接/目录/FIFO/设备）的统一可操作错误。 */
function notRegularSessionLog() {
  return new OpsError(
    'this session log is not a regular file or symbolic link; open it once in the dsh host to repair, then retry',
    409,
  )
}

/**
 * 安全打开并确认会话日志是普通文件（同步）。O_NOFOLLOW 不跟随符号链接，
 * O_NONBLOCK 保证 FIFO 不会阻塞 open；fstat 拒绝所有非普通文件。
 * @param {string} file 日志路径
 * @returns {{fd:number, size:number}} 已打开 fd 与大小（调用方负责 close）
 */
function openRegularLogSync(file) {
  let fd
  try {
    fd = fs.openSync(file, LOG_READ_FLAGS)
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'ENXIO' || err.code === 'EINVAL' || err.code === 'ENOTDIR' || err.code === 'EISDIR')) {
      throw notRegularSessionLog()
    }
    throw err
  }
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) throw notRegularSessionLog()
    return { fd, size: st.size }
  } catch (err) {
    try { fs.closeSync(fd) } catch { /* best effort */ }
    throw err
  }
}

/**
 * 安全读取会话日志（同步）：headBytes 小于文件大小时只读前缀，否则读全文。
 * @param {string} file 日志路径
 * @param {{headBytes?:number}} [options] 最多读取的头部字节数
 * @returns {{buf:Buffer, size:number}} 内容与文件大小
 */
function readRegularLogSync(file, options = {}) {
  const headBytes = Number.isSafeInteger(options.headBytes) && options.headBytes >= 0 ? options.headBytes : Infinity
  const { fd, size } = openRegularLogSync(file)
  try {
    if (headBytes >= size) return { buf: fs.readFileSync(fd), size }
    const head = Buffer.allocUnsafe(headBytes)
    const n = fs.readSync(fd, head, 0, headBytes, 0)
    return { buf: n === headBytes ? head : head.subarray(0, n), size }
  } finally {
    try { fs.closeSync(fd) } catch { /* best effort */ }
  }
}

/**
 * 安全异步读取整份会话日志：单次 open（O_NOFOLLOW|O_NONBLOCK）+ fstat 校验 +
 * 从同一个 FileHandle 读取，校验与读取之间不按路径重开，消除检查后替换窗口。
 * 读取沿用 `fs.promises.readFile`（FileHandle 形态，完成后自动关闭句柄），
 * 保持既有读盘计数/慢读测试钩子生效。
 * @param {string} file 日志路径
 * @returns {Promise<Buffer>} 日志字节
 */
async function readRegularLogAsync(file) {
  let fh
  try {
    fh = await fs.promises.open(file, LOG_READ_FLAGS)
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'ENXIO' || err.code === 'EINVAL' || err.code === 'ENOTDIR' || err.code === 'EISDIR')) {
      throw notRegularSessionLog()
    }
    throw err
  }
  try {
    const st = await fh.stat()
    if (!st.isFile()) throw notRegularSessionLog()
  } catch (err) {
    try { await fh.close() } catch { /* best effort */ }
    throw err
  }
  try {
    return await fs.promises.readFile(fh)
  } catch (err) {
    try { await fh.close() } catch { /* best effort（readFile 可能已关闭） */ }
    throw err
  }
}

/** messageText 的「合格 text 段」选择口径（单点）：type==='text' 且非空白。 */
function textSegments(e) {
  const msg = e && e.data && e.data.message
  const content = msg && Array.isArray(msg.content) ? msg.content : e && e.data && e.data.content
  if (!Array.isArray(content)) return []
  const out = []
  for (const c of content) {
    if (c && c.type === 'text' && typeof c.text === 'string' && c.text.trim()) out.push(c.text)
    // 0.15.0：developer/message 的 tool-registry 变更块不是 text，但它是
    // **surface 节点**（会进模型上下文），必须给它一个可读摘要 —— 否则
    // listMessages 拿到空串、snippet 为空，客户端 rows/索引会把它当无效行丢掉。
    else if (c && c.type === 'tool-addition' && typeof c.toolName === 'string') out.push('+' + c.toolName)
    else if (c && c.type === 'tool-removal' && typeof c.toolName === 'string') out.push('-' + c.toolName)
  }
  return out
}

/** 从 message 事件提取首个非空 text 块（listMessages / ops-core 共用单点）。 */
export function messageText(e) {
  const segs = textSegments(e)
  if (segs.length) return segs[0]
  // 0.33.0：插件把说明正文迁到 data.text（宿主把所有非空 system/message 当系统
  // 提示更新，正文会进模型上下文并诱发重复 prompt）。读侧必须仍然能取到它。
  if (e && e.type === 'system/message' && e.data && typeof e.data.text === 'string') return e.data.text
  return ''
}

/**
 * message 事件的**全量** text（/text 路由用单点，别在路由里再造口径）。
 *
 * 宿主把长文本拆成多个 content 段（seq 6830 实测 = 321+7954+20 三段的
 * compaction checkpoint），只取首段 = 摘要被拦腰截断。合并规则与 messageText
 * **同一条口径**：段选择器共用 textSegments（非文本段按 messageText 的规则跳过），
 * 差异只在聚合——全部合格段按 "\\n\\n" 接回（content 段是切块，接缝丢过换行，
 * "\\n\\n" 恰好还原段落边界，也不会把「。」「#」硬粘成一行）。
 */
export function messageTextFull(e) {
  const segs = textSegments(e)
  if (segs.length) return segs.join('\n\n')
  if (e && e.type === 'system/message' && e.data && typeof e.data.text === 'string') return e.data.text
  return ''
}

/** 与 DSH 宿主一致：帧带 checksum（ZSTD_c_checksumFlag=1）。 */
function compressFrame(input) {
  return zstdCompressSync(Buffer.from(input, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  })
}

/** 单帧解压后的硬上限：再大的帧要么是损坏/伪造，要么超出本插件能安全处理的规模。 */
export const MAX_FRAME_DECOMPRESSED_BYTES = 512 * 1024 * 1024
/** 单帧解压下限（允许高压缩比的小型真实帧，如重复上下文的日志）。 */
export const MIN_FRAME_DECOMPRESSED_BYTES = 16 * 1024 * 1024
/** 解压输出相对压缩帧的允许倍率（JSON 日志通常数倍到数十倍）。 */
const FRAME_DECOMPRESSION_RATIO = 64

/**
 * 合法会话帧是 NDJSON 对象行；header 帧与事件帧都以 `{` 开头（可能带前导空白）。
 * 只用于高压缩比大帧的二次校验：解压炸弹可以是任意重复字节，而一条 20MB
 * 重复文本的用户消息（压缩后仅数百字节）仍是合法 JSONL 对象行。
 * @param {Buffer} expanded 已解压的帧字节
 * @returns {boolean} 是否以 JSON 对象行起始
 */
function looksLikeSessionJsonlFrame(expanded) {
  const head = expanded.subarray(0, Math.min(expanded.length, 4096))
  for (const byte of head) {
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) continue
    return byte === 0x7b
  }
  return head.length === expanded.length && expanded.length === 0
}

/**
 * 解压一个完整帧（有界展开 + 损坏统一映射）。
 *
 * 帧结构扫描只校验边界；损坏的压缩载荷/校验和会在解压时抛 zlib 原始错误
 * （如 `Data corruption detected`），旧实现直接外泄成 500。这里统一抛
 * OpsError(409)，并给无界解压加「压缩大小 × 倍率 + 下限」的安全上限。
 *
 * 高压缩比大帧（单条重复文本消息/工具输出/compaction checkpoint）可能超过
 * 「压缩大小 × 倍率」的保守下限；这类帧先在宽松的硬上限（512MB）内二次展开，
 * 只有内容确实像 NDJSON 会话帧才接受，重复字节构成的解压炸弹仍拒绝。
 * @param {Buffer} frame 完整帧字节
 * @returns {Buffer} 解压结果
 */
export function decompressFrame(frame, options = {}) {
  const minBytes = Number.isSafeInteger(options.minBytes) && options.minBytes > 0 ? options.minBytes : MIN_FRAME_DECOMPRESSED_BYTES
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_FRAME_DECOMPRESSED_BYTES
  const ratio = Number.isFinite(options.ratio) && options.ratio > 0 ? options.ratio : FRAME_DECOMPRESSION_RATIO
  const allowJsonlRetry = options.allowJsonlRetry !== false
  const limit = Math.min(maxBytes, Math.max(minBytes, frame.length * ratio))
  const failed = (detail, limitBytes) =>
    new OpsError(
      `this session log is corrupt: zstd frame could not be decompressed (${detail}); ` +
        'open it once in the dsh host to repair, then retry' +
        (limitBytes ? ` (safe limit ${limitBytes} bytes for a ${frame.length}-byte frame)` : ''),
      409,
    )
  let error
  try {
    return zstdDecompressSync(frame, { maxOutputLength: limit })
  } catch (caught) {
    error = caught
  }
  let code = error && typeof error.code === 'string' ? error.code : ''
  if (code === 'ERR_BUFFER_TOO_LARGE' && allowJsonlRetry && limit < MAX_FRAME_DECOMPRESSED_BYTES) {
    try {
      const expanded = zstdDecompressSync(frame, { maxOutputLength: MAX_FRAME_DECOMPRESSED_BYTES })
      if (looksLikeSessionJsonlFrame(expanded)) return expanded
      throw failed(
        `expanded output exceeds the safe limit for a ${frame.length}-byte frame (${limit} bytes) and is not JSONL session data`,
      )
    } catch (retryError) {
      if (retryError instanceof OpsError) throw retryError
      error = retryError
      code = error && typeof error.code === 'string' ? error.code : ''
    }
  }
  const oversized = code === 'ERR_BUFFER_TOO_LARGE'
  const effectiveLimit = limit < MAX_FRAME_DECOMPRESSED_BYTES ? MAX_FRAME_DECOMPRESSED_BYTES : limit
  const detail = oversized
    ? `expanded output exceeds the safe limit for a ${frame.length}-byte frame (${effectiveLimit} bytes)`
    : String((error && error.message) || error || 'zstd decompression failed')
  throw failed(detail, oversized ? effectiveLimit : 0)
}

/**
 * 按 RFC 8878 计算一个 zstd 帧的精确结束偏移。
 * 魔数可能出现在压缩载荷内，因此不能用 Buffer.indexOf 定帧界。
 * @returns {{end:number}|{error:'truncated'|'malformed'}}
 */
function zstdFrameEnd(buf, start) {
  if (start + 4 > buf.length || buf.readUInt32LE(start) !== ZSTD_MAGIC) return { error: 'malformed' }
  let p = start + 4
  if (p >= buf.length) return { error: 'truncated' }
  const fhd = buf[p++]
  if ((fhd & 0x18) !== 0) return { error: 'malformed' }
  const fcsFlag = fhd >> 6
  const singleSegment = (fhd >> 5) & 1
  const checksum = (fhd >> 2) & 1
  const dictFlag = fhd & 3
  if (!singleSegment) {
    if (p >= buf.length) return { error: 'truncated' }
    p += 1
  }
  const dictSize = [0, 1, 2, 4][dictFlag]
  const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag]
  p += dictSize + fcsSize
  if (p > buf.length) return { error: 'truncated' }
  for (;;) {
    if (p + 3 > buf.length) return { error: 'truncated' }
    const bh = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)
    p += 3
    const last = bh & 1
    const type = (bh >> 1) & 3
    const size = bh >>> 3
    if (type === 3) return { error: 'malformed' }
    const payload = type === 1 ? 1 : size
    if (p + payload > buf.length) return { error: 'truncated' }
    p += payload
    if (last) break
  }
  if (checksum) {
    if (p + 4 > buf.length) return { error: 'truncated' }
    p += 4
  }
  return { end: p }
}

/**
 * 扫描串联 zstd 流的完整帧边界（不解压块）。
 * 帧界按结构计算，任何非帧字节或畸形帧都 fail-closed。
 * @returns {{frames: {start:number,end:number}[], tornStart?: number}}
 */
export function scanZstdFrames(buf) {
  const frames = []
  let offset = 0
  while (offset < buf.length) {
    const start = offset
    if (buf.length - offset < 4) return { frames, tornStart: start }
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) {
      // 0.52.1（disk-audit）：文案必须能被 index.js 的 `errorStatusOf` 认出是**日志状态**
      // （409 + 可操作提示），而不是内部 500。旧文案「corrupt zstd session log」两个
      // 匹配正则都不命中（`corrupt session log` 中间隔了 zstd），宿主只看到
      // 「internal error (details in the dsh server log)」，没有任何修复指引。
      throw new Error(`corrupt session log: invalid zstd frame magic at byte ${offset}`)
    }
    const parsed = zstdFrameEnd(buf, offset)
    if (parsed.error === 'truncated') {
      frames.push({ start, end: buf.length })
      return { frames, tornStart: start }
    }
    if (parsed.error) {
      throw new Error(`corrupt session log: malformed zstd frame at byte ${offset}`)
    }
    frames.push({ start, end: parsed.end })
    offset = parsed.end
  }
  return { frames }
}

/**
 * 逐行解帧：首个 type:"session" 行作 header，其余行作事件。
 * 一条路径同时覆盖两种持久化格式（compat-audit P0）：
 *   - v3 多帧：帧 0 = 恰一行 header，其后每帧一批事件行；
 *   - 旧单帧 session.jsonl.zstd：整个文件一帧，解压出多行 NDJSON，
 *     首行 header、其余事件——旧实现把帧 0 整段 JSON.parse 会直接崩。
 * 撕裂行（JSON.parse 失败）按宿主「完整前缀」语义跳过。
 */
function collectHeaderAndEvents(text, events) {
  let header = null
  let tornRecords = 0
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    let json
    try {
      json = JSON.parse(t)
    } catch {
      tornRecords += 1 /* torn record: skip, but the writer must refuse to append */
      continue
    }
    if (!header && json && typeof json === 'object' && json.type === 'session') {
      header = json
      continue
    }
    events.push(json)
  }
  return { header, tornRecords }
}

/**
 * 读取会话日志 → { header, events }。两种格式（v3 多帧 / 旧单帧）同一条
 * 逐行扫描路径，见 collectHeaderAndEvents。
 */
export function readSessionFile(file) {
  const { buf } = readRegularLogSync(file)
  const { frames, tornStart } = scanZstdFrames(buf)
  const tornTail = tornStart !== undefined
  if (tornTail) {
    // 0.32.0：尾部半帧（写入中被杀/断电）不是坏日志 —— 宿主把它当「未提交」丢弃并修复。
    // 0.33.1：只有**真的从 tornStart 开始的半帧**才丢。完整帧之后只剩 1–3 字节残魔数时，
    // 旧实现无条件 frames.pop() 会把最后一个**完整**帧也丢掉（读少一条），而宿主修复会保留它。
    const last = frames[frames.length - 1]
    if (last && last.start === tornStart && last.end === buf.length) frames.pop()
    // 0.40.4（srv-audit D23）：每次读盘都 warn 会在 GET 路径刷屏；按文件去重。
    if (!tornTailWarned.has(file)) {
      tornTailWarned.add(file)
      console.warn('[message-ops] session log has a torn tail; ignoring the incomplete frame:', file)
    }
  }
  if (frames.length === 0) throw new Error('empty or header-less session log')
  const events = []
  let header = null
  let tornRecords = 0
  for (const f of frames) {
    const text = decompressFrame(buf.subarray(f.start, f.end)).toString('utf8')
    const found = collectHeaderAndEvents(text, events)
    tornRecords += found.tornRecords
    if (!header) header = found.header
  }
  if (!header) throw new Error(`session log ${file}: no {type:"session"} header line in any frame`)
  return { header, events, tornTail, tornStart, tornRecords }
}

/** Read only the first zstd frame (header); a damaged body cannot block titles. */
export function readSessionHeader(file) {
  // 0.33.4（perf-audit #4）：只读前 64KB。标题解析每次 /messages 都会兜底调用，
  // 旧实现 readFileSync 整份日志只为解压第 0 帧（15.8MB → 52.7ms，131MB 推算 430ms）。
  // 头帧超过 64KB 或读不全时退回整份读（自愈，不改语义）。
  const HEAD_BYTES = 64 * 1024
  const { buf: initialBuf, size } = readRegularLogSync(file, { headBytes: HEAD_BYTES })
  let buf = initialBuf
  if (buf.length < 4 || buf.readUInt32LE(0) !== ZSTD_MAGIC) {
    throw new Error(`session log ${file}: no zstd header frame`)
  }
  let parsed = zstdFrameEnd(buf, 0)
  if (parsed.error === 'truncated' && buf.length < size) {
    buf = readRegularLogSync(file).buf
    parsed = zstdFrameEnd(buf, 0)
  }
  if (parsed.error) throw new Error(`session log ${file}: ${parsed.error} header frame`)
  const text = decompressFrame(buf.subarray(0, parsed.end)).toString('utf8')
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    let json
    try {
      json = JSON.parse(t)
    } catch {
      continue
    }
    if (json && typeof json === 'object' && json.type === 'session') return json
  }
  throw new Error(`session log ${file}: no {type:"session"} header line in the first frame`)
}

/** 物化整份日志：header 帧（恰一行）+ 单一事件帧（全部事件行）。 */
export function encodeSessionFile(header, events) {
  const headerText = JSON.stringify(header) + '\n'
  const bodyText = events.map(e => JSON.stringify(e)).join('\n') + '\n'
  return Buffer.concat([compressFrame(headerText), compressFrame(bodyText)])
}

/** 会话根目录（尊重 DSH_HOME；Windows/Termux 通吃）。 */
export function sessionsRoot() {
  return path.join(resolveDshHome(), 'sessions')
}

const SESSION_ID_RE = /^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isSessionId(v) {
  return typeof v === 'string' && SESSION_ID_RE.test(v)
}

/** 会话 id 的两种拼写（带/不带 session- 前缀）。 */
export function sessionIdVariants(sessionId) {
  const variants = new Set([sessionId])
  if (sessionId.startsWith('session-')) variants.add(sessionId.slice('session-'.length))
  else variants.add(`session-${sessionId}`)
  return [...variants]
}

/**
 * 在 sessions 根下定位会话目录：扫每个 project-slug 目录找 <slug>/<id>/，
 * 避免在插件里重推 workspace 路径编码。
 * @returns {{dir: string, logPath: string}[]}
 */
export function findSessionDirs(sessionId) {
  const root = sessionsRoot()
  let slugs = []
  try {
    slugs = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const variants = sessionIdVariants(sessionId)
  const found = []
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue
    for (const variant of variants) {
      const dir = path.join(root, slug.name, variant)
      try {
        // 0.33.5（sec L4）：拒绝符号链接目录，避免读/写到 sessions 根之外。
        const st = fs.lstatSync(dir)
        if (!st.isDirectory() || st.isSymbolicLink()) continue
      } catch {
        continue
      }
      // 探测序列（用户实测 DSH 已升级 v4 格式）：v4 → v3 → 旧单帧，
      // 高版本优先；文件名与 header.version 对应，读取逻辑三格式同构。
      let logPath = null
      for (const name of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.jsonl.zstd']) {
        const candidate = path.join(dir, name)
        try {
          const st = fs.lstatSync(candidate)
          if (!st.isFile() || st.isSymbolicLink()) continue
          logPath = candidate
          break
        } catch {
          /* probe next */
        }
      }
      if (!logPath) continue
      if (!found.some(f => f.dir === dir)) found.push({ dir, logPath })
    }
  }
  return found
}

/**
 * 工具调用的**实参摘要**（0.72.0）：让列表里的一行能看出「这个工具在干什么」。
 *
 * 只挑一眼可辨的字段（command / query / url / file_path / pattern / path），
 * 单行化 + 截断 80 字符。刻意**不做**通用 JSON 序列化：那既臃肿又可能把密钥带进列表
 * （`arguments` 是模型可控的任意结构）。
 * @param {object} data tool/call 事件的 data
 * @returns {string} 形如 ` · ls -la` 的后缀；没有可读实参时返回空串
 */
function toolArgHint(data) {
  const args = data && (typeof data.arguments === 'string' ? safeJson(data.arguments) : data.arguments)
  if (!args || typeof args !== 'object') return ''
  for (const key of ['command', 'query', 'url', 'file_path', 'pattern', 'path', 'name']) {
    const value = args[key]
    if (typeof value !== 'string' || value.trim() === '') continue
    const flat = value.replace(/\s+/g, ' ').trim()
    return ' · ' + (flat.length > 80 ? flat.slice(0, 79) + '…' : flat)
  }
  return ''
}

/** 容错 JSON.parse（工具实参在旧格式里是字符串）。 */
function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** 从事件流提取消息级列表（user/assistant/system message + tool/call 摘要）。 */
/**
 * 折叠空白后取前缀摘要（与 `text.replace(/\s+/g, ' ').trim().slice(0, limit)` 逐字符等价）。
 *
 * 0.48.0（性能）：旧实现对每条消息的全文做一次全串正则替换再截断 —— 20k 事件日志实测
 * 占 `listMessages` 的约 70%（9.1MB 文本 90ms / 总 132ms），而结果只取前 160 字符。
 * 改为「边扫描边折叠、凑满上限即停」：常见文本只扫前约 200 字符。
 * 语义必须保持：首部空白丢弃、连续空白折叠为一个空格、上限**包含**可能的尾部空格
 *（旧实现先 trim 再 slice，故第 limit 位若是空格会保留）。
 *
 * 0.49.0（内存）：按**连续非空白 run** 追加，末尾一次性 flatten（`(' ' + out).slice(1)`
 * 会先复制成扁平串）。为什么必须 flatten：`out += ch` 逐字符追加会在 V8 里留下
 * `limit` 个 ConsString 节点 —— 单个 160 字符摘要实测占约 3.3KB 堆（20 倍字符量），
 * 7572 行的派生结果因此多驻留约 25MB（逐行 `flatten` 后 heap 从 39.3MB 降到 14.0MB）。
 * 派生缓存（LRU 48）会把这些摘要长期留在服务端，所以这里不能用 cons 链。
 * run 切片在 flatten 前只是临时引用；结果与逐字符版本逐字相等（见 test/snippet-collapse）。
 *
 * @param {string} text 原始文本
 * @param {number} [limit] 摘要字符上限（默认 160）
 * @returns {string} 折叠后的摘要
 */
export function collapsedSnippet(text, limit = 160) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const isSpace = ch =>
    ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v' ||
    ch === '\u00a0' || ch === '\u1680' || ch === '\u2028' || ch === '\u2029' || ch === '\u202f' ||
    ch === '\u205f' || ch === '\u3000' || ch === '\ufeff' || (ch >= '\u2000' && ch <= '\u200a')
  let out = ''
  let pendingSpace = false
  let i = 0
  while (i < text.length && out.length < limit) {
    const ch = text[i]
    if (isSpace(ch)) {
      if (out.length > 0) pendingSpace = true
      i += 1
      continue
    }
    let end = i + 1
    while (end < text.length && !isSpace(text[end])) end += 1
    if (pendingSpace) {
      if (out.length >= limit) break
      out += ' '
      pendingSpace = false
      if (out.length >= limit) break
    }
    const room = limit - out.length
    let take = Math.min(end - i, room)
    // 0.80.26：上限恰好落在合法代理对中间时回退一个码元并停止 —— 否则摘要把
    // 高代理项单独截出（JSON 里是孤立 `\ud83d`）。文本自身的孤立代理项不动。
    const splitPair =
      take > 0 &&
      i + take < text.length &&
      text.charCodeAt(i + take - 1) >= 0xd800 &&
      text.charCodeAt(i + take - 1) <= 0xdbff &&
      text.charCodeAt(i + take) >= 0xdc00 &&
      text.charCodeAt(i + take) <= 0xdfff
    if (splitPair) take -= 1
    out += text.slice(i, i + take)
    i = end
    if (splitPair) break
  }
  // 空串不 flatten（保持 '' 的常量身份，调用方拿它做数组元素时零分配）。
  return out.length === 0 ? out : (' ' + out).slice(1)
}

/**
 * turn 号 → 该 turn 首/末事件 seq 的映射。
 *
 * 0.9.1：宿主把「回合页脚/过程条/错误」渲染成 node-key 为 `9:turn-tail<turn>` /
 * `12:turn-process<turn>` / `10:turn-error<turn>` 的行 —— 它们的 id 就是 turn 号，
 * 不带 seq。回滚边界落在某个 turn 之后时，这些行也必须一起藏，否则会留下
 * 「孤立的分支/复制按钮」，视觉上像"只回滚了一半"。
 *
 * @returns {{starts: Map<number, number>, ends: Map<number, number>}}
 */
export function turnBounds(events) {
  const starts = new Map()
  const ends = new Map()
  for (const e of events) {
    if (!e || typeof e.seq !== 'number') continue
    const t = e.data && e.data.turn
    if (!Number.isSafeInteger(t)) continue
    if (e.type === 'turn/start') starts.set(t, e.seq)
    else if (e.type === 'turn/end') ends.set(t, e.seq)
  }
  return { starts, ends }
}

export function listMessages(events) {
  const syntheticTurns = new Set()
  for (const e of events) {
    if (e && e.type === 'turn/start' && e.data && e.data.reason === 'message-ops' && Number.isSafeInteger(e.data.turn))
      syntheticTurns.add(e.data.turn)
  }
  const messages = []
  for (const e of events) {
    if (!e || typeof e.seq !== 'number') continue
    // 0.15.0：把 developer/message 也收进来。
    //
    // 为什么必须收：宿主的 `developerMessageDefinition.match` 只看
    // `event.type === 'developer/message'`，**不检查 surface 遮蔽状态**
    // （对比 user/message 的 match 有 `isAppendSurfaceEvent(event)` 这道闸）。
    // 而 `isVisibleChatNode` 又对带 tool-addition/tool-removal 的 context 节点
    // **强制可见**。结果：回滚时工具清单变更被 surface replace 正确遮蔽了
    // （模型上下文干净），但界面上那行「+49 tools」照样渲染 —— 用户看到的就是
    // 「回滚没撤回干净」。
    //
    // 我们没法改宿主渲染器，但插件本来就在做渲染层的遮蔽同步
    // （installUserRevertInjector 按 data-chat-node-key 精确查表藏行）。
    // 前提是这些事件必须先出现在我们的消息列表里、并带上 id，否则
    // byMessageId 查不到 → seqOfNodeKey 返回 null → 调用方「保持可见」。
    if (e.type === 'user/message' || e.type === 'assistant/message' || e.type === 'system/message' || e.type === 'developer/message') {
      // 0.22.0：`snippet` 用首段即可，但 `fullText` 必须用**全段**。
      // 旧实现两者共用 messageText（首段），当宿主把长文本拆成多个 content 段
      // （compaction checkpoint 实测 321+7954+20 三段）时，fullText 只有第一段
      // → refillComposer / fork 回填丢掉后半段，与 /text 接口（messageTextFull）
      // 口径分裂。这里显式分开。
      const text = messageText(e)
      const fullTextValue = messageTextFull(e)
      const msg = e.data && e.data.message
      // id：宿主持久化的消息身份（user 在 data.id、assistant 在 data.message.id），
      // 供 0.2.0 assistant-actions 槽（ownerProps={messageId}）反查 seq。
      // marker：本事件是 revert/delete 落定的 replace 标记 → 对话框据此提供「恢复」模式。
      // 0.33.0：marker 只认**自有**回撤/删除标记。旧实现「任何 replace 都算 marker」，
      // 把宿主系统提示改写（234 条/语料）、compaction checkpoint、甚至一条 user rewind
      // 也算成活跃 marker；非自有 marker 的 restoreProgress 恒 null → 客户端渲染出
      // 「点恢复必 409」的死行，并且会命中 /undo 的目标选择。
      const isReplaceMarker =
        e.type === 'system/message' &&
        !!(e.surfaceOp && typeof e.surfaceOp === 'object' && e.surfaceOp.op === 'replace') &&
        looksLikeOwnMarker(e)
      const isEditMarker =
        e.type === 'system/message' &&
        !!(e.surfaceOp && typeof e.surfaceOp === 'object' && e.surfaceOp.op === 'replace') &&
        looksLikeEditMarker(e)
      const source = e.data && e.data.source
      // 0.27.0：restore 重放写出的 user/message 带 `source.replayedFrom`（原消息 seq）。
      // 它必须仍然渲染成用户消息（kind 仍是 'user'），但不能被当成「用户又说了话」
      // —— markCommitted 据此把 marker 保持为未提交，dock 才不会一恢复就消失。
      const replayed = e.type === 'user/message' && !!source && typeof source === 'object' && Object.hasOwn(source, 'replayedFrom')
      messages.push({
        seq: e.seq,
        type: e.type,
        role:
          (msg && msg.role) ||
          (e.type === 'user/message'
            ? 'user'
            : e.type === 'assistant/message'
              ? 'assistant'
              : e.type === 'developer/message'
                ? 'developer'
                : 'system'),
        id: (msg && msg.id) || (e.data && e.data.id) || null,
        marker: isReplaceMarker,
        ...(isEditMarker ? { editMarker: true } : {}),
        snippet: collapsedSnippet(text, 160),
        // 0.4.0 composer 回填：user 消息携带全文（revert 后 setDraft 原文）
        fullText: e.type === 'user/message' ? fullTextValue : null,
        // 0.4.1 dock：replace 标记携带范围与来源（区分手工回撤 vs compaction）
        range:
          isReplaceMarker && e.surfaceOp.startSeq != null && e.surfaceOp.endSeq != null
            ? { start: e.surfaceOp.startSeq, end: e.surfaceOp.endSeq }
            : null,
        sourceKind: (source && source.kind) || null,
        replayed,
        replayedFrom: replayed && Number.isSafeInteger(source.replayedFrom) ? source.replayedFrom : null,
        // 0.4.2：恢复标记引用（restore 的 notice 事件带回它所恢复的标记 seq）
        restoresSeq: e.type === 'system/message' && e.data && typeof e.data.restoresSeq === 'number' ? e.data.restoresSeq : null,
        time: e.time ?? null,
        turn: (e.data && e.data.turn) ?? null,
        syntheticTurn: syntheticTurns.has(e.data && e.data.turn) || undefined,
        // 0.9.1：assistant 节点的宿主 node-key 是 `14:assistant-step<turn>:<step>`，
        // 没有 step 就无法把渲染行映射回日志 seq → 回滚时助手回答藏不掉。
        step: (e.data && e.data.step) ?? null,
      })
    } else if (e.type === 'tool/call') {
      const d = e.data || {}
      const name = d.name || (d.call && d.call.name) || 'tool'
      // 0.72.0（面板可用性）：工具行只显示 `[tool] bash` 等于什么都没说。这里把
      // **命令/查询/路径**这类一眼能认出「工具在干什么」的实参摘要拼进 snippet。
      // 只取白名单字段、截断到 80 字符：不把任意 arguments 全量灌进列表（体积与泄密面）。
      messages.push({
        seq: e.seq,
        type: 'tool/call',
        role: 'tool',
        snippet: `[tool] ${name}${toolArgHint(d)}`,
        time: e.time ?? null,
        turn: d.turn ?? null,
        step: d.step ?? null,
        // 0.9.1：工具节点的宿主 node-key 是 `9:tool-call<callId>`
        id: d.callId ?? null,
      })
    }
  }
  return messages
}

/**
 * 读取一条 replace surfaceOp 的区间（共用单点，读写端拼写必须一致）。
 * 兼容两种拼写：当前运行时 {op:'replace', startSeq, endSeq} 与
 * dsh-src 较新副本的 {op:'replace', start, end}；其余视为非法返回 null。
 */
export function readReplaceOp(e) {
  const op = e && e.surfaceOp
  if (!op || typeof op !== 'object' || op.op !== 'replace') return null
  const startSeq = Number.isSafeInteger(op.startSeq) ? op.startSeq : op.start
  const endSeq = Number.isSafeInteger(op.endSeq) ? op.endSeq : op.end
  if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq)) return null
  return { startSeq, endSeq }
}

/**
 * 从磁盘事件流推导「被遮蔽」seq 集合：后来发生的 surface replace 事件
 * 遮蔽 [startSeq..endSeq]（append-only：遮蔽仍在日志但不再可见）。
 */
/**
 * marker 的 commit 语义（0.10.1，对齐 opencode）。
 *
 * 用户反馈：「我把消息改完发出去了，恢复弹窗还在，我不知道它让我恢复到哪去」。
 *
 * opencode 的 session.revert 是**单个可清空字段**，不是 marker 列表：
 *   core/src/session/session.ts:165
 *     // Commit a staged revert only after preparation succeeds, before admitting new work.
 *     if (session.revert) yield* SessionRevert.commit(bus, session)
 *   即 **Session.prompt（用户发出下一条消息）时自动 commit**，projector 随后
 *   `DELETE WHERE seq >= boundary.seq` 并把 `revert` 置 null；
 *   UI 侧（app/.../use-session-commands.tsx）只有会灰掉的 undo/redo 命令：
 *     disabled: !actions.session.data.revertMessageID()
 *   —— 它**根本没有常驻弹窗**，状态一清零 affordance 就没意义了。
 *   compact 时同样 commit（session.ts:251）。
 *
 * 我们是 append-only 日志，marker 落盘后永不消失，所以必须自己算「已提交」。
 *
 * 判据 = marker 之后出现**真实用户输入**（`source.kind === 'user'`）。
 * 这是一等字段（全量实测 672 条），三类干扰天然可分、**无需重写 injected 正则**：
 *   - 注入行      → tool-jobs / agent-instructions / runtime-context / skill-catalog
 *                    / subagent-settled / model-selection / team-message …（各 41~172 条）
 *   - 重放副本    → plugin:@240xu/dsh-message-ops（restore 写入）
 *   - 真实输入    → user
 *
 * @param {Array<object>} messages  listMessages 的输出（会被就地打上 committed）
 */
export function markCommitted(messages) {
  const realUserSeqs = []
  for (const m of messages) {
    // 0.27.0：重放副本（source.replayedFrom）不是用户新说的话。把它算进来会让
    // 「恢复」立刻提交 marker → dock 消失、也无法再继续按轮恢复。
    if (m && m.type === 'user/message' && m.sourceKind === 'user' && m.replayed !== true) realUserSeqs.push(m.seq)
  }
  for (const m of messages) {
    if (!m || m.marker !== true) continue
    m.committed = realUserSeqs.some(seq => seq > m.seq)
  }
  return messages
}

const MAX_SPAN = 1_000_000

/**
 * P2-2（0.80.2）：`sourceEventSeqs` / 正向区间展开的预算上限。
 *
 * - 单事件：与 MAX_SPAN 对齐（闭区间最多 MAX_SPAN+1 项），正常最大合法 marker 照常展开；
 * - 全事件：一次遮蔽推导（computeShadowed / computeEditShadowed / computeShadowAttribution）
 *   里所有 marker 累计最多 4×MAX_SPAN。超出即视为损坏/伪造 marker 的展开 DoS，fail loud。
 */
export const MAX_EVENT_SOURCE_EXPANSION = MAX_SPAN + 1
export const MAX_TOTAL_SOURCE_EXPANSION = 4 * MAX_SPAN

/** 损坏/伪造 marker 的展开预算超限（409，与 corruptReplaceSpanError 同族，但不冒称区间跨度）。 */
/**
 * 展开预算超限的统一 409 错误（ops-core 与 session-file 共用同一文案/状态码）。
 * @param {string} detail 超限明细（含已用量与上限）
 * @returns {OpsError} 409 错误
 */
export function sourceExpansionBudgetError(detail) {
  return new OpsError(
    `surface replace source expansion budget exceeded (${detail}): refusing to materialize (corrupt or hostile replace marker?)`,
    409,
  )
}

/** 正向区间超长（404，与 computeShadowed 历史文案/状态码一致）。 */
function replaceSpanTooLargeError(startSeq, endSeq) {
  return new OpsError(
    `surface replace span too large: [${startSeq}..${endSeq}] exceeds MAX_SPAN=${MAX_SPAN} — refusing to materialize (corrupt or hostile replace marker?)`,
    404,
  )
}

/** 一次全事件扫描的累计展开预算（每个推导函数各自新建）。 */
export function createExpansionBudget() {
  return { used: 0 }
}

function chargeExpansionBudget(budget, count, detail) {
  if (budget.used + count > MAX_TOTAL_SOURCE_EXPANSION) {
    throw sourceExpansionBudgetError(`total ${budget.used + count} > ${MAX_TOTAL_SOURCE_EXPANSION} (${detail})`)
  }
  budget.used += count
}

/**
 * 展开 replace marker 的 `sourceEventSeqs` 凭据（兼容整数与 `[start, end]` 闭区间 pair）。
 *
 * P2-2：重复 pair / 整数只展开一次（保持首次出现顺序）；单事件与全事件都受展开预算限制，
 * 超出抛 OpsError(409)（畸形反向 marker 不再能靠重复 pair/超长区间卡死事件循环）。
 * 畸形条目忽略；单个 pair 跨度超过 MAX_SPAN 时按 computeShadowed 同款护栏抛 OpsError(404)。
 * P2-4：编辑与非编辑反向区间共用本函数，隐藏口径与 restore 候选（expandSourceSeqs）一致。
 * @param {unknown} value sourceEventSeqs 存储形态
 * @param {{used:number}|null} [budget] 全事件扫描预算
 * @returns {number[]} 去重后的非负整数 seq
 */
export function expandEditSourceSeqs(value, budget = null) {
  const out = []
  const seen = new Set()
  const seenRanges = new Set()
  let eventUsed = 0
  const charge = (count, detail) => {
    eventUsed += count
    if (eventUsed > MAX_EVENT_SOURCE_EXPANSION) {
      throw sourceExpansionBudgetError(`event ${eventUsed} > ${MAX_EVENT_SOURCE_EXPANSION} (${detail})`)
    }
    if (budget) chargeExpansionBudget(budget, count, detail)
  }
  for (const entry of Array.isArray(value) ? value : []) {
    if (Array.isArray(entry)) {
      if (entry.length !== 2) continue
      const [start, end] = entry
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) continue
      if (end - start > MAX_SPAN) throw replaceSpanTooLargeError(start, end)
      const key = start + ':' + end
      if (seenRanges.has(key)) continue
      seenRanges.add(key)
      charge(end - start + 1, `range [${start}..${end}]`)
      for (let seq = start; seq <= end; seq++) {
        if (seen.has(seq)) continue
        seen.add(seq)
        out.push(seq)
      }
    } else if (Number.isSafeInteger(entry) && entry >= 0) {
      if (seen.has(entry)) continue
      charge(1, `seq ${entry}`)
      seen.add(entry)
      out.push(entry)
    }
  }
  return out
}

/**
 * 校验并计入正向区间的宽度预算（与反向凭据展开量共用全事件上限）。
 * 超 span 抛历史 404 护栏；累计超限抛 409 展开预算错误。
 * @param {number} startSeq 区间起点（含）
 * @param {number} endSeq 区间终点（含）
 * @param {{used:number}} budget 全事件预算
 * @returns {void}
 */
export function chargeForwardShadowRange(startSeq, endSeq, budget) {
  if (endSeq - startSeq > MAX_SPAN) throw replaceSpanTooLargeError(startSeq, endSeq)
  const width = endSeq - startSeq + 1
  if (width > MAX_EVENT_SOURCE_EXPANSION) {
    throw sourceExpansionBudgetError(`event ${width} > ${MAX_EVENT_SOURCE_EXPANSION} ([${startSeq}..${endSeq}])`)
  }
  chargeExpansionBudget(budget, width, `range [${startSeq}..${endSeq}]`)
}

/** 正向区间展开：超长按历史 404 护栏，计入全事件预算后再逐项入集合。 */
function addForwardShadowRange(startSeq, endSeq, budget, add) {
  chargeForwardShadowRange(startSeq, endSeq, budget)
  for (let s = startSeq; s <= endSeq; s++) add(s)
}

/**
 * M1 护栏：超 span 上限直接抛（fail loud；与 session-search 同款常量与阈值，
 * 对方仓库不碰、本仓库自行持有常量）。路由层 catch 把 OpsError.status 映射为
 * 404——历史 0.10.x marker 的区间都是个位数，一百万量级只可能来自损坏行或
 * 伪造 marker，不允许把它卡死事件循环。
 */
export function computeShadowed(events) {
  const shadowed = new Set()
  const budget = createExpansionBudget()
  for (const e of events) {
    const range = readReplaceOp(e)
    if (!range) continue
    // M2′（0.10.9）：反向区间 [start>end] —— 引擎 foldSurface 的替换遮蔽是
    // 「节点索引序重算」（dsh-session/types/surface.js:299-327 replacementRange
    // 用 nodes.indexOf + nodes.slice）。数值方向本身合法，宿主判 clean（语料
    // afcc0453 的 9 个 compact-checkpoint 反向 marker 复演实证，m2-probe）。
    // 磁盘口径下唯一等价的推导源是顶层 sourceEventSeqs（折叠凭据 = 被消费的
    // 原事件序列）；无凭据时无法等价推导，保持旧约定忽略。
    if (range.startSeq > range.endSeq) {
      for (const s of expandEditSourceSeqs(e.sourceEventSeqs, budget)) {
        if (s < e.seq) shadowed.add(s)
      }
      continue
    }
    addForwardShadowRange(range.startSeq, range.endSeq, budget, s => shadowed.add(s))
  }
  return shadowed
}

/**
 * 从磁盘事件流推导「被独立编辑标记遮蔽」的 seq 集合。
 *
 * 只统计 edit 身份（looksLikeEditMarker）的 replace 事件：
 * 与 `computeShadowed` 同口径：正向区间按数值展开（含区间内的 tool/call 等非 surface 行，
 * 否则面板会把被编辑连带藏掉的行误算成「已回滚」）；反向区间取 `sourceEventSeqs` 凭据
 * （pair 展开、去重并计入展开预算），只收 `< e.seq` 的条目；无凭据视为未遮蔽（不猜 min..max、不抛错）。
 *
 * @param {Array<object>} events 事件流
 * @returns {Set<number>} 被 edit marker 遮蔽的 seq 集合
 */
export function computeEditShadowed(events) {
  const editShadowed = new Set()
  const budget = createExpansionBudget()
  for (const e of events) {
    if (!e || e.type !== 'system/message' || !looksLikeEditMarker(e)) continue
    const range = readReplaceOp(e)
    if (!range) continue
    if (range.startSeq > range.endSeq) {
      for (const s of expandEditSourceSeqs(e.sourceEventSeqs, budget)) {
        if (s < e.seq) editShadowed.add(s)
      }
      continue
    }
    addForwardShadowRange(range.startSeq, range.endSeq, budget, s => editShadowed.add(s))
  }
  return editShadowed
}

/**
 * 从磁盘事件流推导按来源三分的遮蔽归属（0.80.1）。
 *
 * - `shadowed`：任一 replace 遮蔽（隐藏语义与 computeShadowed 一致；反向 pair 对
 *   edit/own/host 一视同仁地按 `expandEditSourceSeqs` 展开）；
 * - `editShadowed`：独立编辑标记遮蔽（`looksLikeEditMarker`，优先于 own）；
 * - `ownShadowed`：本插件回撤/删除标记遮蔽（非 edit 且 `looksLikeOwnMarker`）；
 * - `hostShadowed`：其余宿主 rewrite / compaction 遮蔽（与 edit/own 可重叠；行级分类由
 *   调用方按 edit 优先推导）。
 *
 * 正向区间与 `computeShadowed` 同护栏（超过 MAX_SPAN 抛 OpsError(404)）；反向区间：
 * edit/own/host 统一走 `expandEditSourceSeqs` 展开 pair 并只收 `< e.seq`，与 restore
 * 候选（ops-core `expandSourceSeqs`）同口径（P2-4）。
 *
 * @param {Array<object>} events 事件流
 * @returns {{shadowed:Set<number>, ownShadowed:Set<number>, editShadowed:Set<number>, hostShadowed:Set<number>}} 三分归属
 */
export function computeShadowAttribution(events, budget = createExpansionBudget()) {
  const shadowed = new Set()
  const ownShadowed = new Set()
  const editShadowed = new Set()
  const hostShadowed = new Set()
  for (const e of events) {
    const range = readReplaceOp(e)
    if (!range) continue
    const isEdit = looksLikeEditMarker(e)
    const isOwn = !isEdit && looksLikeOwnMarker(e)
    const bucket = isEdit ? editShadowed : isOwn ? ownShadowed : hostShadowed
    if (range.startSeq > range.endSeq) {
      for (const s of expandEditSourceSeqs(e.sourceEventSeqs, budget)) {
        if (s < e.seq) {
          shadowed.add(s)
          bucket.add(s)
        }
      }
      continue
    }
    addForwardShadowRange(range.startSeq, range.endSeq, budget, s => {
      shadowed.add(s)
      bucket.add(s)
    })
  }
  return { shadowed, ownShadowed, editShadowed, hostShadowed, expansionUsed: budget.used }
}

/** 已告警过撕裂尾的文件（0.40.4）：读盘是热路径，同一文件只 warn 一次。 */
const tornTailWarned = new Set()

const yieldToLoop = () => new Promise(resolve => setImmediate(resolve))

/**
 * 只读日志**前缀**（0.39.2）：给「未打开过、也没有投影标题」的会话取首条用户消息
 * 做标题兜底。131MB/46480 事件的真实会话全量读要 +15–35s（审计实测），而首条用户
 * 消息几乎总在头几帧 —— 逐帧解压，命中即停。
 * @param {string} file 会话日志路径
 * @param {{maxFrames?: number}} [options] 最多解压多少帧（默认 16），越界返回 `truncated: true`
 * @returns {{header: object|null, events: object[], framesRead: number, truncated: boolean}}
 *   events 只含已解压帧里的事件（可能不完整，调用方不得据此算遮蔽/计数）
 */
export function readSessionPrefix(file, { maxFrames = 16, initialBytes = 1 << 20 } = {}) {
  // 0.49.1（内存/IO）：旧实现 `readFileSync(整文件)` —— 137MB 会话为了取个标题要读
  // 137MB + 全量帧扫描。现在按需倍增读：先读 1MB，够 maxFrames 帧就停；不够再翻倍，
  // 直到够或读完整文件。最坏总读量 < 2× 文件大小（几何级数），常见会话只读 1MB。
  let limit = Math.max(64 * 1024, initialBytes)
  let buf
  let frames = []
  let fileSize = 0
  for (;;) {
    // 只读前缀时用 open+read（有界），避免把整文件读进内存；安全打开拒绝 symlink/FIFO。
    const read = readRegularLogSync(file, { headBytes: limit })
    buf = read.buf
    fileSize = read.size
    limit = Math.min(limit, fileSize)
    const scanned = scanZstdFrames(buf)
    const rawFrames = scanned.frames
    frames = rawFrames
    if (rawFrames.length === 0) throw new Error('empty or header-less session log')
    // 0.80.2（P2-6）：与 readSessionFile 同逻辑丢弃撕裂尾截断帧 —— 包括
    // limit >= st.size（整份读入）时末尾真正截断的半帧；完整帧之后只剩 1–3 字节
    // 残魔数时 tornStart 不等于末帧起点，必须保留末帧。
    if (scanned.tornStart !== undefined) {
      const last = rawFrames[rawFrames.length - 1]
      if (last && last.start === scanned.tornStart && last.end === buf.length) {
        frames = rawFrames.slice(0, -1)
      }
    }
    if (frames.length >= maxFrames || limit >= fileSize) break
    limit = Math.min(fileSize, Math.max(limit * 2, 1))
  }
  const events = []
  let header = null
  let framesRead = 0
  for (const f of frames) {
    if (framesRead >= maxFrames) break
    framesRead += 1
    const found = collectHeaderAndEvents(decompressFrame(buf.subarray(f.start, f.end)).toString('utf8'), events)
    if (!header) header = found.header
  }
  // 只有确实还有未读帧（全文件已读完但总帧数超过 maxFrames，或窗口外可能还有帧）才算截断；
  // 恰好读完 maxFrames 帧且已到文件尾时没有越界帧。
  const truncated = frames.length > framesRead || (frames.length === framesRead && limit < fileSize)
  return { header, events, framesRead, truncated }
}

/**
 * readSessionFile 的异步变体：文件读取走 fs.promises.readFile（线程池，
 * 不阻塞事件循环——10.8MB 同步读是 19ms 的额外阻塞），逐帧解压循环每
 * framesPerYield 帧向事件循环让出一次（setImmediate），避免大日志把 GUI 的
 * tick 卡死数秒。帧边界扫描是原生 indexOf（见 scanZstdFrames，3~6ms）。
 * 真正昂贵的 zstdDecompressSync + JSON.parse 在让出点之间执行。
 * @returns {{header, events, frameCount, partial}}
 *   partial：帧数超过 frameBudget（默认 500）时为 true，调用方应向
 *   用户提示「仅完整读取，无截断，但本次请求耗时可能较长」。
 */
export async function readSessionFileAsync(file, { framesPerYield = 8, frameBudget = 500 } = {}) {
  const buf = await readRegularLogAsync(file)
  const { frames, tornStart } = scanZstdFrames(buf)
  const tornTail = tornStart !== undefined
  if (tornTail) {
    // 同 sync：只丢真正从 tornStart 开始的半帧；完整帧后的 1–3 字节残魔数保留全部帧。
    const last = frames[frames.length - 1]
    if (last && last.start === tornStart && last.end === buf.length) frames.pop()
    // 0.40.4（srv-audit D23）：每次读盘都 warn 会在 GET 路径刷屏；按文件去重。
    if (!tornTailWarned.has(file)) {
      tornTailWarned.add(file)
      console.warn('[message-ops] session log has a torn tail; ignoring the incomplete frame:', file)
    }
  }
  if (frames.length === 0) throw new Error('empty or header-less session log')
  const events = []
  let header = null
  let tornRecords = 0
  let framesSinceYield = 0
  for (const f of frames) {
    const text = decompressFrame(buf.subarray(f.start, f.end)).toString('utf8')
    const found = collectHeaderAndEvents(text, events)
    tornRecords += found.tornRecords
    if (!header) header = found.header
    if (++framesSinceYield >= framesPerYield) {
      framesSinceYield = 0
      await yieldToLoop()
    }
  }
  if (!header) throw new Error(`session log ${file}: no {type:"session"} header line in any frame`)
  const bodyFrames = frames.length - 1
  return { header, events, frameCount: bodyFrames, partial: bodyFrames > frameBudget, tornTail, tornStart, tornRecords }
}

// ---------------------------------------------------------------------------
// 只读降级：尾窗读取（0.52.0）
// ---------------------------------------------------------------------------
//
// 为什么需要：0.51.0 的 `config.maxLogBytes` 闸把超过阈值（默认 64MB 压缩）的
// 会话整条拒成 413。真实事故会话 137.4MB / 26,363 帧 / 1.0GB 解压，全量读
// 26.8s、RSS 2.1GB —— 拒绝是对的，但用户连「最近说了什么」都看不到。只读接口
// （GET /messages）改为**只解尾部有界窗口**：从文件末尾向前读一个有界字节窗口，
// 用 zstd 帧边界定位窗口内第一个**完整帧**，只解压该帧及其之后的帧；头部仍走
// `readSessionHeader`（只读前 64KB）。写入/检索接口保持 413（尾窗语料不完整，
// 无法正确计算遮蔽，检索会给错结果）。

/** 尾窗起点默认初读大小（4MB）：不足再按 TAIL_WINDOW_BYTES 翻倍。 */
export const TAIL_WINDOW_MIN_BYTES = 4 * 1024 * 1024
/** 尾窗默认目标大小（8MB）：初读不足时先涨到这里，再逐次翻倍。 */
export const TAIL_WINDOW_BYTES = 8 * 1024 * 1024
/** 尾窗硬上限（64MB）：再大就不要尾窗了，退回 413。 */
export const TAIL_WINDOW_MAX_BYTES = 64 * 1024 * 1024
/** 尾窗「够用」判据：消息行数达到这个量就不再扩大窗口（默认 40 行）。 */
export const TAIL_WINDOW_MIN_MESSAGES = 40

const ZSTD_MAGIC_BUF = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const MESSAGE_ROW_TYPES = new Set(['user/message', 'assistant/message', 'system/message', 'developer/message', 'tool/call'])

/** 尾窗里的消息行数（与 listMessages 的收集面同口径，用于判断窗口够不够）。 */
function countMessageRows(events) {
  let rows = 0
  for (const e of events) {
    if (e && typeof e.seq === 'number' && MESSAGE_ROW_TYPES.has(e.type)) rows += 1
  }
  return rows
}

/**
 * 从 `start` 起走一条 zstd 帧链，要求恰好走完 `buf` 且窗口就是文件尾。
 *
 * 返回 `null` = `start` 不是真帧界（或窗口被文件中间的读窗口截断）——调用方换
 * 下一个候选魔数。半帧只在「窗口尾 == 文件尾」时才算 torn tail；那时丢弃半帧
 * （与 readSessionFile 的「宿主按未提交丢弃」同语义）。
 * @param {Buffer} buf 尾窗字节
 * @param {number} start 候选帧起点（buf 内偏移）
 * @param {number} windowStart 窗口在文件里的起始偏移
 * @param {number} fileSize 读取时的文件大小
 * @param {Set<number>} failed 已知无法走通到文件尾的起点（同一窗口内跨候选复用）
 * @returns {{frames:{start:number,end:number}[], tornTail:boolean, tornStart?:number}|null}
 */
function walkTailFrameChain(buf, start, windowStart, fileSize, failed) {
  const frames = []
  const endsAtFileEnd = windowStart + buf.length === fileSize
  let pos = start
  const reject = at => {
    failed.add(start)
    for (const frame of frames) failed.add(frame.start)
    if (Number.isSafeInteger(at)) failed.add(at)
    return null
  }
  for (;;) {
    if (pos === buf.length) return { frames, tornTail: false }
    if (failed.has(pos)) return reject(pos)
    // 完整帧之后 1–3 字节残魔数：readSessionFile 同样保留完整帧（0.33.1）。
    if (buf.length - pos < 4) return endsAtFileEnd ? { frames, tornTail: false } : reject(pos)
    const parsed = zstdFrameEnd(buf, pos)
    if (parsed.error === 'truncated') {
      // 窗口没到文件尾 → 是「读窗口截断」，不是 torn tail，换候选。
      return endsAtFileEnd ? { frames, tornTail: true, tornStart: pos } : reject(pos)
    }
    if (parsed.error) return reject(pos)
    frames.push({ start: pos, end: parsed.end })
    pos = parsed.end
  }
}

/**
 * 在尾窗里定位「第一个能一路走到文件尾的完整帧链」。
 *
 * 帧魔数可能出现在压缩载荷内，所以不能只按魔数切；但 4 字节魔数在随机数据里
 * 误命中率约 2^-32，真实日志里候选几乎只等于真实帧界（137MB 会话 4MB 窗口实测
 * 288 个候选 = 288 帧）。逐候选试走，第一个走通的就是窗口内第一个完整帧。
 * @returns {{start:number, frames:{start:number,end:number}[], tornTail:boolean, tornStart?:number}|null}
 */
function locateTailFrames(buf, windowStart, fileSize) {
  const failed = new Set()
  let at = buf.indexOf(ZSTD_MAGIC_BUF, 0)
  while (at !== -1) {
    if (failed.has(at)) {
      at = buf.indexOf(ZSTD_MAGIC_BUF, at + 1)
      continue
    }
    const chain = walkTailFrameChain(buf, at, windowStart, fileSize, failed)
    if (chain) return { start: at, ...chain }
    at = buf.indexOf(ZSTD_MAGIC_BUF, at + 1)
  }
  return null
}

/** 异步读文件的一个字节区间（只读，不把整份日志读进内存）。 */
async function readFileRange(file, start, length) {
  let fh
  try {
    fh = await fs.promises.open(file, LOG_READ_FLAGS)
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'ENXIO' || err.code === 'EINVAL' || err.code === 'ENOTDIR' || err.code === 'EISDIR')) {
      throw notRegularSessionLog()
    }
    throw err
  }
  try {
    if (!(await fh.stat()).isFile()) throw notRegularSessionLog()
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await fh.read(buf, 0, length, start)
    return bytesRead === length ? buf : buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

/** 尾窗读取前按路径不跟随 symlink 地确认目标是普通文件（并发替换仍由 readFileRange 的 O_NOFOLLOW+fstat 兜底）。 */
async function assertRegularTailTarget(file) {
  const st = await fs.promises.lstat(file)
  if (st.isSymbolicLink() || !st.isFile()) throw notRegularSessionLog()
}

/**
 * 解压尾窗帧链 → { header, events, tornRecords }；每 framesPerYield 帧让出事件循环。
 * header 只要窗口内没有 header 行就保持 null，由调用方走廉价头读取。
 */
async function decodeTailFrames(buf, frames, framesPerYield) {
  const events = []
  let header = null
  let tornRecords = 0
  let framesSinceYield = 0
  for (const f of frames) {
    const found = collectHeaderAndEvents(decompressFrame(buf.subarray(f.start, f.end)).toString('utf8'), events)
    tornRecords += found.tornRecords
    if (!header) header = found.header
    if (++framesSinceYield >= framesPerYield) {
      framesSinceYield = 0
      await yieldToLoop()
    }
  }
  return { header, events, tornRecords }
}

/**
 * 只读日志**尾窗**（0.52.0 只读降级）。
 *
 * 窗口策略：先读 `minWindowBytes`（默认 4MB）；若解出的消息行不足
 * `minMessages`（默认 40 行）且还有扩大空间，先涨到 `targetWindowBytes`
 * （默认 8MB），之后逐次翻倍，最多 `maxWindowBytes`（默认 64MB）。窗口内解出
 * 的帧只含**完整帧**（torn tail 半帧丢弃）；窗口起点不在帧界时向前跳过残帧字节。
 *
 * 返回的 `events` **不是全量语料**：调用方只能把它当「尾部可见窗口」用于只读
 * 展示，不得据此计算遮蔽/恢复计划或回答全文检索。
 *
 * 无法在 `maxWindowBytes` 内找到完整帧（例如整份日志是单帧且大于上限）时，
 * **不抛**：返回 `{unavailable:true, reason}`，由调用方降级成 413（同 0.51.0）。
 *
 * @param {string} file 会话日志路径
 * @param {{minWindowBytes?:number,targetWindowBytes?:number,maxWindowBytes?:number,minMessages?:number,framesPerYield?:number}} [options]
 * @returns {Promise<{unavailable?:true, reason?:string, header?:object, events?:object[], frames?:number,
 *   windowBytes?:number, windowStart?:number, fromSeq?:number|null, tornTail?:boolean,
 *   tornStart?:number, tornRecords?:number, complete?:boolean}>}
 */
export async function readSessionTail(file, {
  minWindowBytes = TAIL_WINDOW_MIN_BYTES,
  targetWindowBytes = TAIL_WINDOW_BYTES,
  maxWindowBytes = TAIL_WINDOW_MAX_BYTES,
  minMessages = TAIL_WINDOW_MIN_MESSAGES,
  framesPerYield = 32,
} = {}) {
  await assertRegularTailTarget(file)
  let st = await fs.promises.stat(file)
  let size = st.size
  const maxWindowFor = s => Math.min(Math.max(4, maxWindowBytes), Math.max(s, 4))
  let maxWindow = maxWindowFor(size)
  let window = Math.min(Math.max(4, minWindowBytes), maxWindow)
  for (;;) {
    const windowStart = Math.max(0, size - window)
    const buf = await readFileRange(file, windowStart, window)
    // 读到一半宿主又 append 了：窗口尾不再等于 stat 的大小，重来一次（append-only
    // 日志，最多重试一次；再变就按新大小继续，语义仍安全）。maxWindow 必须按新
    // size 重算：初读时 size < maxWindowBytes 会被 clamp 到旧 size，沿用旧上限会
    // 让后续扩窗永远够不到新增帧的起点，误报 unavailable。
    st = await fs.promises.stat(file)
    if (st.size !== size) {
      size = st.size
      maxWindow = maxWindowFor(size)
      window = Math.min(window, size, maxWindow)
      continue
    }
    const located = locateTailFrames(buf, windowStart, size)
    // 整份窗口只有在帧链从文件头 0 开始时才算完整：located.start > 0 说明前面
    // 有无法解析的损坏前缀被跳过，不能对调用方谎称 complete（否则 /messages 与
    // /search 会省略 partial 标记）。
    const wholeWindow = windowStart === 0
    const complete = wholeWindow && located !== null && located.start === 0
    if (!located || located.frames.length === 0) {
      if (wholeWindow) return { unavailable: true, reason: 'no complete zstd frame in the whole log' }
      if (window >= maxWindow) return { unavailable: true, reason: `no complete zstd frame within the last ${window} bytes` }
      window = Math.min(maxWindow, Math.max(window * 2, Math.min(targetWindowBytes, maxWindow)))
      continue
    }
    const decoded = await decodeTailFrames(buf, located.frames, framesPerYield)
    const events = decoded.events
    let header = decoded.header
    if (!header) header = readSessionHeader(file)
    let fromSeq = null
    for (const e of events) {
      if (e && typeof e.seq === 'number' && Number.isSafeInteger(e.seq) && (fromSeq === null || e.seq < fromSeq)) fromSeq = e.seq
    }
    const rows = countMessageRows(events)
    if (complete || window >= maxWindow || rows >= minMessages) {
      return {
        header,
        events,
        frames: located.frames.length,
        windowBytes: buf.length,
        windowStart,
        fromSeq,
        tornTail: located.tornTail === true,
        tornStart: located.tornStart,
        tornRecords: decoded.tornRecords,
        complete,
      }
    }
    window = Math.min(maxWindow, Math.max(window * 2, Math.min(targetWindowBytes, maxWindow)))
  }
}

/**
 * 校验事件 seq 是否从 0 开始**严格递增且稠密**（宿主加载会话的硬要求）。
 *
 * 跨进程双写留下的典型损伤不在帧层：两个写者各自基于同一份 `max seq` 读出
 * `nextSeqFrom`，各自合成同一段 seq 后各追加一帧。帧本身完好
 * （`tornTail=false` / `tornRecords=0`），损坏发生在**逻辑层**——同一段 seq
 * 出现两遍、同一合成 turn 开了两次。宿主的 restore 在
 * `released v2 row N has seq gap` / 重复 seq 处 fail-closed，整份会话从此
 * 打不开（0.58.0 跨进程探针实测 14/15）。
 *
 * 本函数是**纯逻辑判定**：不读盘、不改变任何既有导出语义，供磁盘写闸在已经
 * 读入的 `events` 上做一次 O(n) 复查 —— 不给请求增加第二遍日志读取。
 * 撕裂尾不参与判定：`readSessionFile(Async)` 已按既有语义丢弃尾部半帧，
 * 这里看到的只会是完整帧里的事件。
 * @param {Array<unknown>} events `readSessionFile(Async)` 返回的事件数组（文件顺序）
 * @returns {{ok:true, count:number}|{ok:false, kind:'duplicate'|'gap'|'invalid',
 *   index:number, expected:number, seq:number|undefined}} `ok:false` 时给出**首个**
 *   违规位置；`expected` 是该位置本应出现的 seq（重复/缺口都由它定位）
 */
export function checkEventSeqDensity(events) {
  const list = Array.isArray(events) ? events : []
  let expected = 0
  for (let index = 0; index < list.length; index += 1) {
    const seq = list[index] && list[index].seq
    if (!Number.isSafeInteger(seq) || seq < 0) {
      return { ok: false, kind: 'invalid', index, expected, seq }
    }
    if (seq === expected) {
      expected += 1
      continue
    }
    // 前面的每一项都已等于自己的下标：seq < expected 只能是「同一段被写了第二遍」，
    // seq > expected 则是缺口。两者都让宿主拒绝整份会话。
    return { ok: false, kind: seq < expected ? 'duplicate' : 'gap', index, expected, seq }
  }
  return { ok: true, count: list.length }
}
