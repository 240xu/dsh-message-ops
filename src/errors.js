/**
 * 错误映射与错误文案的**单点**（0.57.0 error-surface 审计）。
 *
 * 背景：错误曾经散在三个文件里各写一套 —— `index.js` 有 `errorStatusOf`/`publicErrorOf`，
 * `session-trash.js` 有 `storageError`，`ops-core.js` 直接拼 OpsError 文案。于是同一个
 * 原因在不同端点长出不同状态码与不同措辞（审计实测：损坏日志在读路径 409、在
 * 「无 header 行」时 500；同一句 archive 拒绝是 409、unarchive 拒绝是 500 且被脱敏成
 * 「internal error」；回收站目录 EACCES 是 500，而删除会话时 ENOSPC 是 507）。
 *
 * 本模块只有两个职责，不依赖 HTTP 层：
 *  1. **映射**：抛出的任何值 → `{status, error}`（`errorStatusOf` / `publicErrorOf`）。
 *  2. **构造**：同一种失败只允许一处生产文案（`storageError` / `writeFailureError` /
 *     `ambiguousSessionError` / `corruptReplaceSpanError` / `corruptSeqDensityError` /
 *     `xprocLockBusyError`）。
 *
 * 0.58.0（xproc-lock）新增 `corruptSeqDensityError`：跨进程并发写坏的会话日志
 * （重复 seq / seq 缺口）必须在追加前拒绝——宿主已无法打开这类日志，继续写只会
 * 扩大损坏（见 docs/verification/2026-12-01-0.58.0-xproc-lock-probe.md）。
 * 0.60.0（xproc-mutex）新增 `xprocLockBusyError`：跨进程写锁被另一个宿主进程
 * 持有时返回 409（**事前**互斥），与上一条的**事后**拒写互补。
 *
 * 文案契约（每个最终报告都要满足，见 .agents/skills/dsh-error-handling）：
 *  - 说清「为什么」+「怎么办」（可操作的下一条动作），不复述控制流；
 *  - 500 一律只说 `internal error (details in the dsh server log)`，细节进日志；
 *  - 409/413/507 的文案**不得含绝对路径**（宿主/操作系统的 message 会带路径，
 *    由这里统一脱敏；排障用原始信息进 console）。
 * @module dsh-message-ops/errors
 */

import { OpsError } from './session-file.js'

/**
 * 引擎/宿主契约拒绝（surface replace 溯源、turn/step 关系闸、消息形状）。
 *
 * 这些不是「内部缺陷」，而是「请求与当前会话状态冲突」：README 承诺 409，客户端也
 * 按 409 区分「可重试」与「已失效」。
 */
const ENGINE_CONFLICT_RE =
  /invalid replace surfaceOp|does not open the expected turn|does not match an open turn|does not match an open step|must include every shadowed|is not a surface event|lacks an identified message|invalid message role|mismatched tool call ids/i

/**
 * **日志本身坏了**（读入层/宿主校验器/格式版本）。
 *
 * 这是**状态问题**（可打开宿主修复），不是内部 500。0.47.0（E20）先覆盖了宿主
 * workspace 校验器的 `corrupt session log "<path>"`；0.57.0 补齐同族的其余措辞：
 * `empty or header-less session log`（已有）与三条**此前漏网**的读入失败
 * （`no zstd header frame` / `no {type:"session"} header line …` /
 * `malformed|truncated header frame`）—— 它们以前落 500，用户只看到
 * 「internal error (details in the dsh server log)」，没有任何修复指引。
 */
const UNREADABLE_LOG_RE =
  /corrupt session log|invalid zstd frame|unsupported session (version|format)|empty or header-less session log|session log has|no zstd header frame|no \{type:"session"\} header line|(?:malformed|truncated) header frame/i

/**
 * 损坏/伪造 marker 的区间超过 `MAX_SPAN`。
 *
 * `session-file.computeShadowed` 抛 OpsError 404、`ops-core` 抛 OpsError 409 —— 同一
 * 原因两种码。语义上两者都不是「目标不存在」（404）：会话和日志都在，坏的是日志内容。
 * 这个判定必须**先于** `instanceof OpsError` 分支，否则 404 会原样外泄（客户端把
 * 404 当「会话已删除」处理，实测 dock 会永久隐藏该会话）。
 */
const CORRUPT_SPAN_RE = /exceeds MAX_SPAN/i

/** 日志状态问题统一文案：读/写两条路径都必须能被执行下去。 */
const UNREADABLE_LOG_COPY = 'session log is corrupt or unreadable; open it once in the dsh host to repair, then retry'

/**
 * 插件自己写的、**已经可操作**的日志状态文案（写闸 409）。
 *
 * 这些文案不含路径、已经给出修复动作，所以不允许被 `publicErrorOf` 再统一改写成
 * `UNREADABLE_LOG_COPY`：撕裂尾（半帧 = 未提交写）与格式版本问题必须保留各自的具体
 * 原因，否则用户看不到「是撕裂尾还是版本不对」。判定必须放在统一脱敏之前。
 */
const OWN_ACTIONABLE_LOG_RE = /^this session log|torn tail|torn record|format v\d/i

/** 磁盘/权限类失败的可操作下一步（多处复用，避免措辞漂移）。 */
const FREE_SPACE = 'free space on the dsh data volume, then retry'
const FIX_PERMISSIONS = 'fix the permissions of the dsh data directory, then retry'

/**
 * 判定错误该回什么 HTTP 状态（0.39.6 起的老契约，0.57.0 收拢到本模块）。
 *
 * 判定顺序是契约的一部分：
 *  1. 损坏 marker 区间（`exceeds MAX_SPAN`）→ 409，**先于** OpsError 分支：session-file
 *     侧抛的是 404，而「日志损坏」不是「目标不存在」。
 *  2. `OpsError` 自带状态优先（领域错误自己最清楚语义）。
 *  3. 引擎/宿主契约拒绝 → 409。
 *  4. 日志本身坏了 → 409（可打开宿主修复的状态问题，不是 500）。
 *  5. 其它未知异常 → 500（响应体只给 internal error）。
 * @param {unknown} err 抛出的错误
 * @returns {number} HTTP 状态码
 */
export function errorStatusOf(err) {
  const message = String((err && err.message) || err)
  if (CORRUPT_SPAN_RE.test(message)) return 409
  if (err instanceof OpsError) return err.status
  if (ENGINE_CONFLICT_RE.test(message)) return 409
  if (UNREADABLE_LOG_RE.test(message)) return 409
  return 500
}

/**
 * 损坏 marker 区间的**可操作**文案（含实际区间，但不含路径）。
 * @param {string} rawMessage 原始错误文案（`[start..end]` 会被提取进文案）
 * @returns {string} 客户端/模型可见的文案
 */
export function corruptSpanCopy(rawMessage) {
  const match = /\[(\d+)\.\.(\d+)\]/.exec(String(rawMessage || ''))
  const detail = match ? `range [${match[1]}..${match[2]}] exceeds MAX_SPAN` : 'the range exceeds MAX_SPAN'
  return (
    `corrupt replace marker in the session log (${detail}): a damaged or hostile marker, not a normal revert — ` +
    'export the session first, then remove that marker; the session cannot be read or changed safely until it is repaired'
  )
}

/**
 * 把错误压成**可回给客户端/模型**的文案（0.43.2 P3 + 0.57.0 收拢）。
 *
 * - `[resolve: …]` 内部诊断：从响应体剥掉，完整串进 `console.warn`（排障仍可用）。
 * - 409 损坏 marker：换成可操作文案（原始区间进日志）。
 * - 409 坏日志：换成统一修复文案（宿主原文带绝对路径，不进响应体）。
 * - 500：只说 `internal error (details in the dsh server log)`，原文/栈进 `console.error`。
 * - 其余：保留领域文案（已在上游保证可操作）。
 * @param {unknown} err 抛出值
 * @param {number} status 已判定的 HTTP 状态（见 errorStatusOf）
 * @param {string} [where] 日志用路由标签
 * @returns {{status:number, error:string}} 响应状态与文案
 */
export function publicErrorOf(err, status, where = 'route') {
  const raw = String((err && err.message) || err)
  const diagAt = raw.indexOf('[resolve:')
  const message = diagAt === -1 ? raw : raw.slice(0, diagAt).trim()
  if (diagAt !== -1) {
    console.warn('[message-ops] internal resolve diagnostic (' + where + '):', raw.slice(diagAt))
  }
  if (status === 409 && CORRUPT_SPAN_RE.test(message)) {
    console.warn('[message-ops] corrupt replace marker (' + where + '):', message)
    return { status, error: corruptSpanCopy(message) }
  }
  if (status === 409 && UNREADABLE_LOG_RE.test(message) && !OWN_ACTIONABLE_LOG_RE.test(message)) {
    console.warn('[message-ops] unreadable session log (' + where + '):', message)
    return { status, error: UNREADABLE_LOG_COPY }
  }
  if (status === 500) {
    console.error(
      '[message-ops] internal error (' + where + '):',
      raw,
      err && err.stack ? String(err.stack).split('\n').slice(1, 4).join(' | ') : '',
    )
    return { status, error: 'internal error (details in the dsh server log)' }
  }
  return { status, error: message || 'request failed' }
}

/** 公共 warning 里识别的 errno（与 storageError 同一组映射）。 */
const PUBLIC_WARNING_CODE_RE = /\b(ENOSPC|EDQUOT|EACCES|EPERM|EROFS|EEXIST|EISDIR|ENOTDIR|ELOOP|ENAMETOOLONG|ENOENT)\b/

/**
 * 把任意 warning 文案压成可回给客户端/模型的公共文本（0.80.15）。
 *
 * 宿主/操作系统错误会带绝对路径（如 `open '/home/.../manifest.json'`）与原始
 * `EACCES` 等底层文本；warnings 会随 purge/delete/restore 响应进入客户端与模型
 * 上下文。这里统一脱敏：识别已知 errno 后改写为与 `storageError` 同口径的可操作
 * 文案（不含路径/原始 OS 报文；`what` 项名与下一步动作保留）；未知文本则替换绝对
 * 路径为 `<path>`、压平控制字符并截断。原始错误仍由调用点写服务端日志。
 * @param {unknown} warning 原始 warning 字符串
 * @param {string} [where] 日志用调用点标签
 * @returns {string} 脱敏后的 warning
 */
/** 把公共 warning 文本里的绝对路径 / file URI / UNC 路径替换成 `<path>`。 */
function redactPublicPaths(text) {
  let out = String(text)
  const savedUrls = []
  const safeSchemes = new Set(['http', 'https', 'ws', 'wss'])
  // 先摘出 URL：file://（含 file://// 多重斜杠）与非网络 scheme 按路径脱敏；http(s)/ws(s) 原样保留。
  out = out.replace(/\b([A-Za-z][A-Za-z0-9+.-]*):\/\/[^\s'"`<>]+/g, (match, scheme) => {
    if (!safeSchemes.has(scheme.toLowerCase())) return '<path>'
    const token = `\u0001url${savedUrls.length}\u0001`
    savedUrls.push(match)
    return token
  })
  // 引号内（单引号/双引号/反引号）的绝对路径：POSIX（含多重斜杠）、UNC、\\?\、盘符。
  out = out.replace(/(['"`])((?:\/{1,}[^'"`]*)|(?:\\\\[^'"`]*)|(?:[A-Za-z]:\\[^'"`]*))\1/g, '$1<path>$1')
  // 未加引号的绝对路径：UNC / \\?\（路径内可含盘符冒号）、盘符、POSIX（含多重斜杠）。
  out = out.replace(/(^|[\s(=:,\[`'"])\\\\[^\s'"`;)\]}]+/g, '$1<path>')
  out = out.replace(/(^|[\s(=:,\[`'"])[A-Za-z]:\\[^\s'"`;)\]}]+/g, '$1<path>')
  out = out.replace(/(^|[\s(=:,\[`'"])\/{1,}[^\s'"`;:,)\]}]+/g, '$1<path>')
  for (let i = 0; i < savedUrls.length; i += 1) {
    out = out.replace(`\u0001url${i}\u0001`, savedUrls[i])
  }
  return out
}

/** 清洗 warning 的 `what` 前缀：脱敏路径、压平控制字符、限制长度；无有效标签时用默认值。 */
function sanitizePublicWarningLabel(rawWhat) {
  let label = redactPublicPaths(rawWhat)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!label || label === '<path>' || PUBLIC_WARNING_CODE_RE.test(label)) label = 'metadata update'
  if (label.length > 80) label = `${label.slice(0, 77)}...`
  return label
}

/**
 * 把任意 warning 文案压成可回给客户端/模型的公共文本（0.80.15，0.80.18 扩覆盖）。
 *
 * 宿主/操作系统错误会带绝对路径（如 `open '/home/.../manifest.json'`、UNC/`\\?\`
 * 路径、`file:///` URI、多重斜杠）与原始 `EACCES` 等底层文本；warnings 会随
 * purge/delete/restore 响应进入客户端与模型上下文。这里统一脱敏：识别已知 errno
 * 后改写为与 `storageError` 同口径的可操作文案（不含路径/原始 OS 报文；`what`
 * 项名与下一步动作保留），`what` 前缀本身也走同一路径/控制字符清洗；未知文本则
 * 替换绝对路径为 `<path>`、压平控制字符并截断到 280 字符。原始错误仍由调用点写
 * 服务端日志。
 * @param {unknown} warning 原始 warning 字符串
 * @param {string} [where] 日志用调用点标签
 * @returns {string} 脱敏后的 warning
 */
export function sanitizePublicWarning(warning, where = 'warnings') {
  const raw = String(warning == null ? '' : warning)
  const splitAt = raw.indexOf(': ')
  const rawWhat = splitAt > 0 ? raw.slice(0, splitAt).trim() : ''
  const what = sanitizePublicWarningLabel(rawWhat)
  let cleaned = redactPublicPaths(raw)
  const codeMatch = PUBLIC_WARNING_CODE_RE.exec(cleaned)
  let result
  if (codeMatch) {
    const code = codeMatch[1]
    if (STORAGE_FULL_CODES.has(code)) {
      result = `${what}: out of disk space; ${FREE_SPACE}`
    } else if (STORAGE_PERMISSION_CODES.has(code)) {
      result = `${what}: permission denied; ${FIX_PERMISSIONS}`
    } else if (STORAGE_LAYOUT_CODES.has(code)) {
      result = `${what}: unexpected filesystem entry (${code}); ${FIX_LAYOUT}`
    } else if (STORAGE_PATH_TOO_LONG_CODES.has(code)) {
      result = `${what}: path is too long (${code}); ${FIX_PATH_LENGTH}`
    } else if (STORAGE_MISSING_CODES.has(code)) {
      result = `${what}: was not found (${code}); it may have been deleted or moved — refresh and retry`
    }
  }
  if (result === undefined) {
    // 未知/无 errno 的文本：只脱敏绝对路径并限制长度，保留可操作原文。
    cleaned = cleaned.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
    if (cleaned.length > 280) cleaned = `${cleaned.slice(0, 277)}...`
    result = cleaned || 'operation completed with a non-fatal warning'
  }
  if (result.length > 280) result = `${result.slice(0, 277)}...`
  return result
}

/**
 * 把错误对象转成公共 warning 文案：已知存储 errno 使用与 `storageError` 同口径
 * 的可操作文案，其余走 {@link sanitizePublicWarning} 脱敏。原始错误只进服务端日志。
 * @param {string} what 失败的元数据/对象名称
 * @param {unknown} error 原始错误
 * @param {string} [where] 日志用调用点标签
 * @returns {string} 面向调用方的 warning
 */
export function publicWarningOf(what, error, where = 'warnings') {
  const raw = String((error && error.message) || error)
  const code = errorCodeOf(error)
  console.warn(`[message-ops] warning (${where}):`, what, raw)
  if (STORAGE_FULL_CODES.has(code)) return `${what}: out of disk space; ${FREE_SPACE}`
  if (STORAGE_PERMISSION_CODES.has(code)) return `${what}: permission denied; ${FIX_PERMISSIONS}`
  if (STORAGE_LAYOUT_CODES.has(code)) return `${what}: unexpected filesystem entry (${code}); ${FIX_LAYOUT}`
  if (STORAGE_PATH_TOO_LONG_CODES.has(code)) return `${what}: path is too long (${code}); ${FIX_PATH_LENGTH}`
  if (STORAGE_MISSING_CODES.has(code)) return `${what}: was not found (${code}); it may have been deleted or moved — refresh and retry`
  return sanitizePublicWarning(`${what}: ${raw}`, where)
}

/**
 * 批量脱敏 warnings 数组：保持首次出现顺序、去掉空项与脱敏后重复项。
 * @param {unknown} warnings 原始 warnings
 * @param {string} [where] 日志用调用点标签
 * @returns {string[]} 脱敏后的 warnings 副本
 */
export function sanitizePublicWarnings(warnings, where = 'warnings') {
  if (!Array.isArray(warnings)) return []
  const out = []
  const seen = new Set()
  for (const warning of warnings) {
    if (warning === undefined || warning === null || String(warning) === '') continue
    const text = sanitizePublicWarning(warning, where)
    if (seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

/**
 * 从错误（含 `AggregateError` 的子错误）里取第一个 POSIX 错误码。
 * @param {unknown} error 原始错误
 * @returns {string} 错误码，取不到时为空串
 */
function errorCodeOf(error) {
  if (!error || typeof error !== 'object') return ''
  if (typeof error.code === 'string' && error.code) return error.code
  const nested = Array.isArray(error.errors) ? error.errors : []
  for (const child of nested) {
    const code = errorCodeOf(child)
    if (code) return code
  }
  return ''
}

const STORAGE_FULL_CODES = new Set(['ENOSPC', 'EDQUOT'])
const STORAGE_PERMISSION_CODES = new Set(['EACCES', 'EPERM', 'EROFS'])
/**
 * 「存储布局被篡改」一族（0.68.4，冷启动审计 D7）：
 * `EEXIST`（要建目录的地方已经有文件）、`EISDIR`/`ENOTDIR`（prefs/stage 是目录、
 * 或 `message-ops` 被换成普通文件）。
 *
 * 旧实现把这三个落进 500「internal error (details in the dsh server log)」——
 * 用户既看不到是什么形状问题，也没有下一步（实测 `POST /prefs` 落 500）。
 * 与权限错同属「数据目录形状不对」，但**不是**权限：报 409 + 说清期望形状，
 * 让用户能自己修（`rm` 掉那个同名文件 / 目录）。
 */
const STORAGE_LAYOUT_CODES = new Set(['EEXIST', 'EISDIR', 'ENOTDIR', 'ELOOP'])
const FIX_LAYOUT = 'remove or rename the conflicting entry under the dsh data directory (message-ops/), then retry'
/**
 * 路径组件超过内核/文件系统上限（ENAMETOOLONG）→ 413（不是 500）。
 * 请求本身合法，但数据目录/session 路径过长，任何重试都不会自愈；必须给出缩短路径
 * 的动作。`detail` 仅进日志，响应体不含任何路径。
 */
const STORAGE_PATH_TOO_LONG_CODES = new Set(['ENAMETOOLONG'])
const FIX_PATH_LENGTH = 'move the dsh data directory to a shorter path (or use a shorter session id), then retry'
/**
 * 目标条目不存在（ENOENT）→ 404（不是 500）。
 * 写路径上日志目录缺失/会话被并发删除属「目标不存在」；客户端按 404 收起会话，
 * 500 会诱发无效重试。与 `errorStatusOf` 的通用未知异常 500 兜底不冲突：
 * 只有进入存储错误映射的 ENOENT 才收敛为 404。
 */
const STORAGE_MISSING_CODES = new Set(['ENOENT'])

/**
 * 把底层存储错误转成**可操作**的 OpsError（磁盘满 507 / 权限 403）。
 *
 * 0.52.1（disk-audit）先在回收站模块落地，0.57.0 抽到单点并补上写入路径：此前
 * 同一次 ENOSPC，`/session/delete` 是 507 + 指引，而消息级 `/delete` `/revert`
 * 落 500 「internal error」—— 用户不知道是磁盘满，也没有「日志未改动 / 可能半帧」
 * 这条关键信息。
 *
 * `what` 只用**人话对象名**（"the session log" / "the trash directory"），不传绝对
 * 路径：宿主/操作系统原文会带路径，响应体不允许出现内部路径（排障串进 console）。
 *
 * @param {string} action 正在做的事（出现在文案开头，如 "delete session"）
 * @param {string} what 受影响对象的人话名
 * @param {unknown} error 原始错误
 * @param {{logUnchanged?: boolean}} [opts] `logUnchanged` 为真时文案明确「会话日志未被改动」
 * @returns {OpsError} 带状态码与下一步动作的错误
 */
export function storageError(action, what, error, opts = {}) {
  const code = errorCodeOf(error)
  const detail = String((error && error.message) || error).slice(0, 300)
  const unchanged = opts.logUnchanged === false ? '' : ' — the session log itself is unchanged'
  if (STORAGE_FULL_CODES.has(code)) {
    console.warn('[message-ops] storage full (' + action + '):', detail)
    return new OpsError(`${action} failed: ${what} is out of disk space${unchanged}; ${FREE_SPACE}`, 507)
  }
  if (STORAGE_PERMISSION_CODES.has(code)) {
    console.warn('[message-ops] storage permission denied (' + action + '):', detail)
    return new OpsError(`${action} failed: permission denied on ${what}; ${FIX_PERMISSIONS}`, 403)
  }
  if (STORAGE_LAYOUT_CODES.has(code)) {
    console.warn('[message-ops] storage layout conflict (' + action + '):', detail)
    return new OpsError(`${action} failed: unexpected filesystem entry for ${what} (${code}); ${FIX_LAYOUT}`, 409)
  }
  if (STORAGE_PATH_TOO_LONG_CODES.has(code)) {
    console.warn('[message-ops] storage path too long (' + action + '):', detail)
    return new OpsError(`${action} failed: ${what} path is too long (${code}); ${FIX_PATH_LENGTH}`, 413)
  }
  if (STORAGE_MISSING_CODES.has(code)) {
    console.warn('[message-ops] storage target missing (' + action + '):', detail)
    return new OpsError(`${action} failed: ${what} was not found (${code}); it may have been deleted or moved — refresh and retry`, 404)
  }
  return new OpsError(`${action} failed: ${what} could not be accessed (${code || 'unknown error'})`, 500)
}

/**
 * 会话日志**写入**失败的错误映射（commit/restore 的磁盘路径）。
 *
 * 与 `storageError` 的差别只在「保证」这一句：append 可能已经写了一部分，回滚成功
 * 才是「日志未改动」，回滚失败（`AggregateError`）则必须**明说结果未知**并给修复
 * 动作（打开宿主让宿主修复撕裂尾）—— 这正是 0.53.0 引入 `rollbackAppend` 之后的
 * 真实失败面。
 *
 * @param {string} action 正在做的事（"revert" / "delete" / "restore"）
 * @param {unknown} error 原始错误
 * @returns {unknown} 映射后的错误；不认识的原样返回（由 errorStatusOf 判 500）
 */
export function writeFailureError(action, error) {
  if (error instanceof OpsError) return error
  const code = errorCodeOf(error)
  const isAggregate = error instanceof AggregateError
  if (isAggregate) {
    // 写失败 + 回滚失败：结果未知（可能留下半帧），下一步必须是「让宿主修复」。
    const consequence =
      'and the partial append could not be rolled back — the session log may end with an incomplete frame; '
    if (STORAGE_LAYOUT_CODES.has(code)) {
      console.warn('[message-ops] storage layout conflict while writing (' + action + '):', code)
      return new OpsError(
        `${action} failed: unexpected filesystem entry for the session log (${code}); the log is unchanged — ${FIX_LAYOUT}`,
        409,
      )
    }
    if (STORAGE_FULL_CODES.has(code)) {
      console.warn('[message-ops] append + rollback failed (disk full):', String((error && error.message) || error))
      return new OpsError(
        `${action} failed: the disk is full ${consequence}free space, then open the session once in the dsh host so it repairs the log, and re-read the session before retrying`,
        507,
      )
    }
    if (STORAGE_PERMISSION_CODES.has(code)) {
      console.warn('[message-ops] append + rollback failed (permissions):', String((error && error.message) || error))
      return new OpsError(
        `${action} failed: permission was denied while appending ${consequence}fix the permissions of the dsh data directory, then open the session once in the dsh host so it repairs the log`,
        403,
      )
    }
    if (STORAGE_PATH_TOO_LONG_CODES.has(code)) {
      console.warn('[message-ops] append + rollback failed (path too long):', String((error && error.message) || error))
      return new OpsError(`${action} failed: the session log path is too long (${code}); ${FIX_PATH_LENGTH}`, 413)
    }
    if (STORAGE_MISSING_CODES.has(code)) {
      console.warn('[message-ops] append + rollback failed (missing):', String((error && error.message) || error))
      return new OpsError(`${action} failed: the session log was not found (${code}); it may have been deleted or moved — reopen the session from the list and retry`, 404)
    }
    return error
  }
  if (STORAGE_FULL_CODES.has(code)) {
    console.warn('[message-ops] append failed (disk full):', String((error && error.message) || error))
    return new OpsError(`${action} failed: the dsh data volume is out of disk space; ${FREE_SPACE} — the session log is unchanged`, 507)
  }
  if (STORAGE_PERMISSION_CODES.has(code)) {
    console.warn('[message-ops] append failed (permissions):', String((error && error.message) || error))
    return new OpsError(`${action} failed: permission denied on the session log; ${FIX_PERMISSIONS}`, 403)
  }
  if (STORAGE_LAYOUT_CODES.has(code)) {
    console.warn('[message-ops] append failed (layout conflict):', String((error && error.message) || error))
    return new OpsError(
      `${action} failed: unexpected filesystem entry for the session log (${code}); the session log is unchanged — ${FIX_LAYOUT}`,
      409,
    )
  }
  if (STORAGE_PATH_TOO_LONG_CODES.has(code)) {
    console.warn('[message-ops] append failed (path too long):', String((error && error.message) || error))
    return new OpsError(`${action} failed: the session log path is too long (${code}); the session log is unchanged — ${FIX_PATH_LENGTH}`, 413)
  }
  if (STORAGE_MISSING_CODES.has(code)) {
    console.warn('[message-ops] append failed (missing):', String((error && error.message) || error))
    return new OpsError(`${action} failed: the session log was not found (${code}); it may have been deleted or moved — reopen the session from the list and retry`, 404)
  }
  return error
}

/**
 * 同一 session id 命中多个 project 目录（工作区搬家/复制后的残留）。
 *
 * 旧实现把 `dirs[].dir`（**绝对路径**）拼进 409 响应体，模型工具还会把它直接喂给
 * 模型；而 session-trash 的同名判定只报数量 —— 同一原因两套文案。这里统一为
 * 「数量 + 怎么做」，不含路径。
 * @param {number} count 命中的目录数
 * @returns {OpsError} status=409
 */
export function ambiguousSessionError(count) {
  return new OpsError(
    `ambiguous session id: found ${count} project directories containing this session; ` +
      'remove the stale copy (it is left over from a workspace move) and retry — this operation will not pick one for you',
    409,
  )
}

/**
 * 损坏/伪造 marker 的区间超上限（`MAX_SPAN`）。
 * @param {string} rawMessage 原始文案（`[start..end]` 会被提取）
 * @returns {OpsError} status=409（不是 404 —— 目标存在，坏的是日志内容）
 */
export function corruptReplaceSpanError(rawMessage) {
  return new OpsError(corruptSpanCopy(rawMessage), 409)
}

/**
 * seq 密度违规的一句人话：`console.warn` 与响应体共用，避免两处措辞漂移。
 *
 * 具体值（重复的 seq / 缺口的起止 / 事件位置）是排障所需的**可归因**信息；
 * 响应体允许出现它们，但不允许出现路径（见模块头）。
 * @param {{kind:'duplicate'|'gap'|'invalid', index:number, expected:number, seq?:number}} violation
 *   `session-file.checkEventSeqDensity` 的违规对象
 * @returns {string} 例如 `duplicate seq 16 at event position 21`、
 *   `seq gap 21→16 at event position 22`
 */
export function describeSeqViolation(violation) {
  const at = `event position ${violation.index}`
  if (violation.kind === 'duplicate') return `duplicate seq ${violation.seq} at ${at}`
  if (violation.kind === 'gap') return `seq gap ${violation.expected}→${violation.seq} at ${at}`
  return `event at ${at} has no integer seq (expected ${violation.expected})`
}

/**
 * 会话日志的 seq 已重复/缺口（跨进程并发写的典型损伤）→ 拒绝写入。
 *
 * 为什么是 409 而不是 500/404：日志文件在、插件也读得动，但它**已经违反宿主
 * 的 seq 稠密契约**——宿主连只读都打不开（`SessionPersistenceCorruptionError`），
 * 而插件继续 append 只会把损坏段再翻一倍。404 会让客户端把「日志坏了」读成
 * 「会话没了」并永久隐藏该会话；500 则让用户看不到任何修复动作。
 *
 * 文案必须让用户看见三件事：**为什么**（另一个 DSH 实例并发写坏）、
 * **后果**（宿主已打不开，不要再写）、**下一步**（退出另一个实例 → 导出/修复，
 * 或删除重建）。精确定位（重复 seq N / 缺口 M→K）来自违规对象；响应体不含路径。
 * @param {{kind:'duplicate'|'gap'|'invalid', index:number, expected:number, seq?:number}} violation
 *   `session-file.checkEventSeqDensity` 的违规对象
 * @returns {OpsError} status=409，`code='CORRUPT_LOG_SEQ'`
 */
export function corruptSeqDensityError(violation) {
  const detail = describeSeqViolation(violation)
  const cause =
    violation.kind === 'invalid'
      ? 'this session log is corrupt'
      : 'this session log was corrupted by a concurrent write from another DSH instance'
  const error = new OpsError(
    `${cause} (${detail}); the dsh host can no longer open this session — ` +
      'quit the other DSH instance that shares this data directory, then export or repair the log, or delete and recreate the session; ' +
      'do not keep writing or the damage will spread',
    409,
  )
  error.code = 'CORRUPT_LOG_SEQ'
  return error
}

/**
 * 会话 id 脱敏（响应体只允许出现片段）。
 *
 * 排障需要「哪个会话」，但会话 id 是内部标识，不应整串回给客户端/模型。保留前 8 位
 * 与后 4 位，中间省略；过短的 id 只留前 2 位。不可解析时回 `(unknown)`。
 * @param {unknown} sessionId 原始会话 id（两种拼写都接受）
 * @returns {string} 脱敏后的 id
 */
export function maskSessionId(sessionId) {
  const raw = String(sessionId == null ? '' : sessionId)
  if (raw === '') return '(unknown)'
  // `session-` 前缀不算「可称呼的 id」：之前按前 8 位切，整串前缀正好占满 8 位，
  // 脱敏结果退化成一个没有信息量的 `session-…1234`。
  const prefix = raw.startsWith('session-') ? 'session-' : ''
  const body = raw.slice(prefix.length)
  if (body.length <= 8) return prefix + body.slice(0, 2) + '…'
  return prefix + body.slice(0, 8) + '…' + body.slice(-4)
}

/**
 * 队列等待超时（0.58.0 并发面）：另一个写仍持有同一把锁，等待者**主动退出**。
 *
 * 语义要点（与「会话正在运行」的 409 严格区分）：
 *  - 409 `session is running` 是**状态冲突**，要用户先停会话，重试不会自愈；
 *  - 这里是**暂时排队**，写本身是合法的、什么都没写，等前一个写完再试就能成功 → 503
 *    + `Retry-After`。客户端按「稍后重试」处理，不需要任何状态变更。
 *
 * 文案必须同时给出：为什么（另一个写仍在进行）、做了什么（本请求已停止等待且未写入
 * 任何内容）、怎么办（几秒后重试；写本来就长时调大 config.lockWaitTimeoutMs）、
 * 会话 id（脱敏）。
 * @param {{sessionId?: unknown, timeoutMs: number, kind?: string}} spec 等待者信息
 * @returns {OpsError} status=503，带 `code` 与 `retryAfterSeconds`
 */
export function lockWaitTimeoutError({ sessionId, timeoutMs, kind }) {
  const what = kind === 'log' ? 'disk write' : 'write operation'
  const who =
    kind === 'log' ? 'on this session log' : sessionId === undefined ? 'on this session' : `on session ${maskSessionId(sessionId)}`
  const error = new OpsError(
    `another ${what} is still running ${who}: this request waited ${timeoutMs}ms for it and then stopped waiting — nothing was written; ` +
      'retry in a few seconds, or raise config.lockWaitTimeoutMs if that write legitimately runs longer',
    503,
  )
  error.code = 'LOCK_WAIT_TIMEOUT'
  error.retryAfterSeconds = 2
  return error
}

/**
 * 等待者在排队期被请求方放弃（客户端断连）。
 *
 * 不产生响应（socket 已断），但必须在内部**可区分**：路由层据此跳过写响应，日志层
 * 记一次计数。状态码 499 是 nginx 的「客户端已关闭请求」，仅作内部标记。
 * @returns {OpsError} status=499，`code='LOCK_WAIT_ABORTED'`
 */
export function lockAbortedError() {
  const error = new OpsError(
    'request abandoned: the client disconnected while this write was queued, so it left the queue and nothing was written',
    499,
  )
  error.code = 'LOCK_WAIT_ABORTED'
  return error
}

/**
 * 另一个宿主进程正在写同一份会话日志（0.60.0 跨进程写锁）。
 *
 * 与 503 `LOCK_WAIT_TIMEOUT` 严格区分：
 *  - 那个是**本进程内**的排队等不到（写仍在本机跑），语义是「稍后重试」，503；
 *  - 这里是**另一个 DSH 实例**（另一个宿主进程，可能共用同一个 `DSH_HOME`）
 *    正持着同一份日志的跨进程锁。本次请求**一个字节都没写**，锁稍后自然释放 → 409
 *    + `Retry-After`，客户端按「暂时冲突、可重试」处理，不需要用户停会话。
 *
 * 文案必须让用户看见：为什么（另一个 DSH 实例在写）、做了什么（什么都没写）、
 * 怎么办（几秒后重试 / 退出另一个共用数据目录的实例）。**不含路径**（模块头契约）。
 * @returns {OpsError} status=409，`code='XPROC_LOCK_BUSY'`，带 `retryAfterSeconds`
 */
export function xprocLockBusyError() {
  const error = new OpsError(
    'another DSH instance is writing this session: it holds the cross-process write lock on this session log, so nothing was written; ' +
      'retry in a few seconds, or quit the other DSH instance that shares this data directory',
    409,
  )
  error.code = 'XPROC_LOCK_BUSY'
  error.retryAfterSeconds = 1
  return error
}

/**
 * 临界区在执行途中发现锁已被另一个宿主进程抢走（0.60.0 慢写保护的自检失败）。
 *
 * 与 `xprocLockBusyError` 的区别：那个是「一开始就没拿到锁」；这个是「已经拿到、
 * 读到一半时租约被跨机时钟/5min 硬上限判定陈旧并抢走」。此刻**还没有追加任何
 * 字节**（自检就在追加之前），所以文案必须说清「什么都没写」并让客户端重试；
 * 若是追加之后才发现，同一句就不成立 —— 所以自检只能放在写入口之前。
 * @returns {OpsError} status=409，`code='XPROC_LOCK_LOST'`，带 `retryAfterSeconds`
 */
export function xprocLockLostError() {
  const error = new OpsError(
    'another DSH instance took over this session\'s write lock while this write was reading the session log: nothing was appended; ' +
      'retry in a few seconds',
    409,
  )
  error.code = 'XPROC_LOCK_LOST'
  error.retryAfterSeconds = 1
  return error
}

/**
 * 503 的 `Retry-After` 响应头（其余错误没有）。
 * @param {unknown} error 抛出的错误
 * @returns {Record<string, string>|undefined} 响应头；无则 undefined
 */
export function retryAfterHeaders(error) {
  const seconds = error && error.retryAfterSeconds
  return Number.isSafeInteger(seconds) && seconds > 0 ? { 'retry-after': String(seconds) } : undefined
}
