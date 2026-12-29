/**
 * dsh-message-ops 服务端：HTTP 路由（revert / delete / messages / restore）+ Agent
 * 工具 message_ops，核心逻辑在 src/ops-core.js；工具注册容错（缺 services 只跳过）。
 * 走 DSH 原生 surface replace（append-only，引擎 assertProvenance 校验，违规 409），
 * 运行中的会话一律 409。分支/导出已归官方（0.9.0 移除），见 README「为什么不重复造轮子」。
 * @module dsh-message-ops
 */

import { zstdCompressSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import {
  constants as fsConstants,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { open as openFile, truncate as truncateFile, stat as statFile } from 'node:fs/promises'
import {
  isSessionId,
  sessionIdVariants,
  findSessionDirs,
  readSessionFileAsync,
  readSessionHeader,
  listMessages,
  computeShadowAttribution,
  messageText,
  messageTextFull,
  collapsedSnippet,
  turnBounds,
  markCommitted,
  readReplaceOp,
  checkEventSeqDensity,
  readSessionTail,
  TAIL_WINDOW_MIN_BYTES,
  TAIL_WINDOW_BYTES,
  TAIL_WINDOW_MAX_BYTES,
  TAIL_WINDOW_MIN_MESSAGES,
} from './session-file.js'
import {
  applyScriptLive,
  buildCommitScript,
  commitNoticeText,
  buildRestoreScript,
  materializeDisk,
} from './ops-write.js'
import {
  planRevertFromEvents,
  planDeleteFromEvents,
  nextSeqFrom,
  planNoticeWindow,
  sessionLogOf,
  alignLiveTurnCursor,
  liveAgentOf,
  livePhaseError,
  OpsError,
  planRevert,
  planDelete,
  isMarkerEvent,
  markerTargetRejection,
  planRestore,
  restoreProgress,
  pendingRestoreTurns,
  buildRestoreIndex,
  restoreProgressFromIndex,
  pendingRestoreTurnsFromIndex,
  supersededMarkers,
  isJsonContentType,
  webAuthGate,
} from './ops-core.js'
import { captureServices, serviceOf, resetCapturedServicesForTests } from './host-services.js'
import { applyDerivedBatch, derivedTextsOf, NotIncrementalError } from './derived-incremental.js'
// 0.58.0（since 增量）：`GET /messages?since=` 的纯逻辑（参数解析 / 前缀摘要 /
// 进程内游标水位表）在独立模块里，读盘与派生仍留在本文件（共用同一个派生缓存）。
import { CursorStore, digestPrefixes, parseSinceParam } from './incremental.js'
// 0.69.0（写路径增量日志索引）：revert/delete 的磁盘提交不再每次全量解压日志。
// 索引是**派生视图**（types/nodes/replaces/window），失效判据见模块头注释。
import {
  readFromIndex,
  rememberLogIndex,
  forgetLogIndex,
  planFromIndex,
  clearLogIndexCache,
  logIndexStats,
  logIndexBytesOf,
  logIndexEntryOf,
  setLogIndexEnabledForTests,
  LOG_INDEX_MAX_BYTES,
  LOG_INDEX_MAX_ENTRIES,
  LOG_INDEX_PREFIX_BYTES,
} from './log-index-cache.js'
import {
  withSessionLock,
  withWriteLock,
  setLockWaitTimeoutMs,
  lockObservability,
  resetLockObservability,
  DEFAULT_LOCK_WAIT_TIMEOUT_MS,
} from './write-lock.js'
// 0.60.0（跨进程写互斥）：磁盘写路径在进程内锁**之内**再取一把落盘的锁文件。
// live 路径由宿主引擎写（自带 session.lock），不经过这里。
import {
  xprocLockPathOf,
  xprocLockObservability,
  resetXprocLockObservability,
  DEFAULT_XPROC_LOCK_STALE_MS,
  withXprocLock,
} from './xproc-lock.js'
import { readPrefs, writePrefs, TRASH_LOCATIONS } from './prefs.js'
import {
  DEFAULT_STAGE_COMMIT_DELAY_MS,
  MAX_STAGE_FILE_BYTES,
  STAGE_MAX_AGE_MS,
  bareStageId,
  clearStage,
  listStageFiles,
  listStages,
  readStage,
  stageSummary,
  writeStage,
} from './stage-store.js'
import {
  deleteSessionToTrash,
  listTrash,
  restoreTrash,
  purgeTrash,
  resolveSessionTitle,
  resolveDeleteConfirmation,
  purgeAllTrash,
  purgeSessionDirect,
  restoreTrashBatch,
  sweepDeferredPurges,
} from './session-trash.js'
// 0.68.0（批量删除）：级联选择与逐条编排在独立模块里（同样只用主模块已有的
// deleteSessionToTrash 单条实现，不另写一套删除流水线）。
import { deleteSessionsBatch } from './session-batch.js'
// 0.68.2（幂等）：写操作可以安全重试 —— 「已成功但响应丢了」的重试直接返回首次结果。
import { OpIdStore, OpIdConflictError, cloneIdempotentResult } from './opid-store.js'
// 0.57.0（error-surface）：错误映射与文案单点在 errors.js —— 这里不再自己写一套，
// 否则同一个原因在回收站/写路径/工具面上会长出不同的状态码与措辞。
import {
  errorStatusOf,
  publicErrorOf,
  writeFailureError,
  storageError,
  ambiguousSessionError,
  retryAfterHeaders,
  corruptSeqDensityError,
  describeSeqViolation,
  maskSessionId,
} from './errors.js'

// 代码级合并：原 dsh-session-manager / dsh-session-delete 的宿主实现已作为
// 本包内部模块维护；下面在同一个 ctx 内装配，不再依赖外部插件行或 npm 依赖。
import { apply as sessionManagerApply } from './merged/manager/index.js'
import { apply as sessionDeleteApply } from './merged/delete/index.js'

export const name = 'dsh-message-ops'
// 保持 inject 为空：tools 是可选增强而非硬依赖（cordis 的 inject 是
// 硬依赖声明，缺服务会让整个插件 apply 永远不执行）。工具注册在
// apply 内部容错探测，见 registerToolTolerantly。
export const inject = []

/**
 * 严格解析整数查询参数（0.41.2，srv-audit D18）。
 *
 * `Number.parseInt('3abc')` → 3、`'1e3'` → 1：旧实现会把明显非法的参数静默截断成
 * 合法值并 200，与「seq=x → 400」的既有契约不一致。只接受纯十进制整数串。
 * @param {string|null} raw 原始字符串
 * @returns {number|undefined} 合法整数或 undefined
 */
function strictIntParam(raw) {
  if (raw === null || raw === undefined) return undefined
  const text = String(raw).trim()
  if (!/^-?\d+$/.test(text)) return undefined
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : undefined
}

/**
 * 读盘前的 stat（0.57.0 error-surface）。
 *
 * 两种真实的失败面此前都落 500「internal error」：
 *  - **并发删除**：`pickSessionDir` 刚命中目录，回收站 purge/搬移在 stat 之前把它
 *    删掉 → ENOENT。语义是「会话确实不在了」→ 404，客户端据此收起 dock（500 会让
 *    它当成服务端故障反复重试）。
 *  - **权限/磁盘**：EACCES/EROFS/ENOSPC → 403/507 + 具体下一步（否则用户只看到
 *    「内部错误」，不知道要去改目录权限）。
 * @param {string} logPath 会话日志路径
 * @param {string} [action] 文案里的动作名
 * @returns {Promise<{size:number, mtimeMs:number}>} stat 结果
 * @throws {OpsError} 404 / 403 / 507
 */
async function statSessionLog(logPath, action = 'read the session log') {
  try {
    return await statFile(logPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new OpsError('session log not found', 404)
    if (err && typeof err.code === 'string' && err.code) throw storageError(action, 'the session log', err)
    throw err
  }
}

/**
 * 读会话日志（0.57.0 error-surface）：只对**文件系统错误**做映射。
 *
 * `corrupt session log` / `empty or header-less …` 这类读入层错误**必须原样抛出**：
 * `errorStatusOf` 会把它们判成 409 并给出宿主修复指引（换成 403/507 会丢掉语义）。
 * @param {string} logPath 会话日志路径
 * @param {string} [action] 文案里的动作名
 * @returns {Promise<object>} readSessionFileAsync 的结果
 */
async function readSessionLog(logPath, action = 'read the session log') {
  try {
    return await readSessionFileAsync(logPath)
  } catch (err) {
    if (err && typeof err.code === 'string' && err.code) {
      if (err.code === 'ENOENT') throw new OpsError('session log not found', 404)
      throw storageError(action, 'the session log', err)
    }
    throw err
  }
}

function sendJson(res, status, body, extraHeaders) {
  if (!res || res.headersSent === true || res.writableEnded === true || res.destroyed === true) return
  let finalStatus = status
  let payload
  try {
    payload = JSON.stringify(body)
  } catch (error) {
    console.error('[message-ops] response serialization failed:', String((error && error.message) || error))
    finalStatus = 500
    payload = JSON.stringify({ ok: false, error: 'internal error (details in the dsh server log)' })
  }
  if (payload === undefined) payload = 'null'
  // 会话内容属敏感数据：禁止中间层/浏览器缓存，并阻止内容嗅探。
  res.writeHead(finalStatus, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders || {}),
  })
  res.end(payload)
}

const MAX_BODY_BYTES = 1024 * 1024 // 评审 P2：无上限的 body 缓存可打爆进程
/** 请求体总读取时限（毫秒）：慢速/半关闭流不能永久占住 handler。 */
const BODY_READ_TIMEOUT_MS = 30_000
/** 运行期可调（仅测试钩子；生产默认 30s 不变）。 */
let __bodyReadTimeoutMs = BODY_READ_TIMEOUT_MS
/** 超限后最多继续排空这么多字节，超过则停止读取并关闭连接。 */
const BODY_DRAIN_LIMIT_BYTES = 4 * 1024 * 1024
/** JSON 最大嵌套深度：避免后续递归指纹/处理栈溢出。 */
const MAX_JSON_DEPTH = 64

/**
 * 请求体形状非法时的统一文案（0.57.0 error-surface）。
 *
 * 旧文案只有 `invalid json` 两个词：既没说「期望什么形状」，也没说「哪个字段少了」。
 * 数组/`null`/字符串都能通过 JSON.parse，调用方无法从原文案区分「语法错」与
 * 「形状错」。
 */
const INVALID_BODY_COPY = 'invalid request body: expected a JSON object with sessionId/seq fields'

function declaredContentLength(req) {
  const raw = req && req.headers ? req.headers['content-length'] : undefined
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) return undefined
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : Number.MAX_SAFE_INTEGER
}

/**
 * 请求是否声明了尚未消费的请求体（content-length > 0 或 chunked）。
 * 前置拒绝（415/405/401/403）未读取 body 时必须回 Connection: close，
 * 否则慢/未发完的 body 会占住 keep-alive 连接直到 Node 自身超时。
 * @param {object} req HTTP 请求
 * @returns {boolean} 有未消费请求体时为 true
 */
function hasRequestBody(req) {
  const headers = req && req.headers
  if (!headers || typeof headers !== 'object') return false
  const encoding = headers['transfer-encoding']
  if (encoding !== undefined && String(encoding).trim() !== '') return true
  const length = headers['content-length']
  if (length === undefined) return false
  const text = String(length).trim()
  return text !== '' && text !== '0'
}

function earlyRejectHeaders(req) {
  return hasRequestBody(req) ? { connection: 'close' } : undefined
}

const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * 无需请求体的方法（GET/HEAD/OPTIONS）却声明了 body 时，强制关闭连接。
 *
 * GET/HEAD/OPTIONS 的 handler 不读取 body；Node 的 HTTP parser 会继续等待/解析该
 * body，连接停在 keep-alive 上会被未发完的 body 占住，或把后续请求字节当作 body
 * 消费（keep-alive 污染）。回 `Connection: close` 并关闭 socket，既不消费不可信
 * body，也不影响正常无 body 的 GET（保持 keep-alive）。
 * @param {object} req HTTP 请求
 * @param {object} res HTTP 响应
 * @returns {void}
 */
function guardBodylessRequest(req, res) {
  if (!req || !BODYLESS_METHODS.has(req.method) || !hasRequestBody(req)) return
  if (res && typeof res.setHeader === 'function') {
    try { res.setHeader('connection', 'close') } catch { /* headers already sent: best effort */ }
  }
  if (res && typeof res === 'object') {
    try { res.shouldKeepAlive = false } catch { /* 旧/桩响应对象没有该属性：忽略 */ }
  }
}

function bodyError(message, status, closeConnection) {
  const error = new OpsError(message, status)
  if (closeConnection) error.closeConnection = true
  return error
}

function jsonDepthExceeds(value, maxDepth) {
  const stack = [[value, 0]]
  while (stack.length > 0) {
    const [node, depth] = stack.pop()
    if (node === null || typeof node !== 'object') continue
    if (depth >= maxDepth) return true
    if (Array.isArray(node)) {
      for (const item of node) stack.push([item, depth + 1])
    } else {
      for (const key of Object.keys(node)) stack.push([node[key], depth + 1])
    }
  }
  return false
}

/**
 * 把单个请求参数值规范化压入 `out`（迭代实现，不依赖调用栈）。
 *
 * 与旧递归 `canonical` 保持逐字节一致的输出；对象键排序、`sessionId` 双拼写
 * 归一只作用于对象属性（数组元素不做 sessionId 归一）。超深嵌套与循环引用抛
 * 受控 400（与 HTTP 的 `MAX_JSON_DEPTH` 对齐），不会 RangeError 落 500。
 * @param {unknown} root 参数值
 * @param {number} startDepth 起始深度（顶层 body 的字段为 1）
 * @param {string[]} out 输出片段数组
 * @returns {void}
 */
function canonicalOpIdValue(root, startDepth, out) {
  const canonicalScalar = value => (typeof value === 'string' ? bareStageId(value).toLowerCase() : value)
  const stack = [{ type: 'value', value: root, depth: startDepth, inArray: false }]
  const ancestors = new Set()
  while (stack.length > 0) {
    const item = stack.pop()
    if (item.type === 'exit') {
      ancestors.delete(item.value)
      continue
    }
    if (item.type === 'text') {
      out.push(item.text)
      continue
    }
    const { value, depth, inArray } = item
    if (value === null || typeof value !== 'object') {
      const scalar = JSON.stringify(value)
      if (scalar === undefined) {
        // 旧实现：数组 join 把 undefined 当空串，对象拼接得到字符串 "undefined"。
        if (!inArray) out.push('undefined')
      } else {
        out.push(scalar)
      }
      continue
    }
    if (ancestors.has(value)) {
      throw new OpsError('request body contains a circular reference', 400)
    }
    if (depth >= MAX_JSON_DEPTH) {
      throw new OpsError(`request body is nested too deeply (max depth ${MAX_JSON_DEPTH})`, 400)
    }
    ancestors.add(value)
    stack.push({ type: 'exit', value })
    if (Array.isArray(value)) {
      out.push('[')
      stack.push({ type: 'text', text: ']' })
      for (let i = value.length - 1; i >= 0; i -= 1) {
        stack.push({ type: 'value', value: value[i], depth: depth + 1, inArray: true })
        if (i > 0) stack.push({ type: 'text', text: ',' })
      }
      continue
    }
    out.push('{')
    stack.push({ type: 'text', text: '}' })
    const keys = Object.keys(value).sort()
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i]
      const child = key === 'sessionId' ? canonicalScalar(value[key]) : value[key]
      stack.push({ type: 'value', value: child, depth: depth + 1, inArray: false })
      stack.push({ type: 'text', text: JSON.stringify(key) + ':' })
      if (i > 0) stack.push({ type: 'text', text: ',' })
    }
  }
}

/**
 * 请求作用域指纹：路由 + 逐层归一化的 sessionId + 其余参数（去掉顶层 opId）。
 *
 * 幂等重试必须携带**同一动作的同一组参数**；跨端点/跨会话/改 seq 复用同一
 * opId 是另一件事，必须拒绝而不是返回首次结果（假成功）或再执行一次。
 * 批量请求的 `items[].sessionId` 与顶层 `sessionId` 一样存在两种拼写，必须
 * 归一到同一指纹（否则同一次重试仅改拼写会被误判成改参数 409）；其它字段
 * 仍严格比较，数组保序。
 *
 * 迭代规范化 + 显式深度上限（`MAX_JSON_DEPTH=64`，与 HTTP body 解析同源）：
 * agent tool 或其它入口直接传入超深/循环对象时抛受控 400，而不是 `RangeError`
 * 落 500。固定长度 SHA-256 摘要避免把规范串长期留在 LRU。
 * @param {string} route 路由路径（动作身份）
 * @param {object} body 已解析请求体
 * @returns {string} 稳定的请求指纹
 */
export function opIdFingerprint(route, body) {
  const canonicalScalar = value => (typeof value === 'string' ? bareStageId(value).toLowerCase() : value)
  const entries = []
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    for (const key of Object.keys(body).sort()) {
      if (key === 'opId') continue
      const piece = [JSON.stringify(key) + ':']
      const child = key === 'sessionId' ? canonicalScalar(body[key]) : body[key]
      canonicalOpIdValue(child, 1, piece)
      entries.push(piece.join(''))
    }
  }
  const raw = String(route) + '|{' + entries.join(',') + '}'
  return createHash('sha256').update(raw).digest('hex')
}

async function readJsonBody(req, options = {}) {
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_BODY_BYTES
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs >= 0 ? options.timeoutMs : __bodyReadTimeoutMs
  const drainLimit = Number.isSafeInteger(options.drainLimit) && options.drainLimit >= 0 ? options.drainLimit : BODY_DRAIN_LIMIT_BYTES
  const bodyTooLarge = close => {
    const suffix = close ? '' : '; send only the sessionId/seq/discard fields'
    const error = bodyError(
      `request body too large (max ${maxBytes} bytes)${suffix}`,
      413,
      close,
    )
    return error
  }
  const declared = declaredContentLength(req)
  if (declared !== undefined && declared > maxBytes) throw bodyTooLarge(true)
  const iterator = req && typeof req[Symbol.asyncIterator] === 'function' ? req[Symbol.asyncIterator]() : null
  const chunks = []
  let total = 0
  let overflow = 0
  let tooLarge = false
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity
  while (iterator) {
    let step
    if (timeoutMs > 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw bodyError('request body read timed out', 408, true)
      const next = iterator.next()
      next.catch(() => {})
      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(bodyError('request body read timed out', 408, true)), remaining)
        if (timer && typeof timer.unref === 'function') timer.unref()
      })
      try {
        step = await Promise.race([next, timeout])
      } finally {
        clearTimeout(timer)
      }
    } else {
      step = await iterator.next()
    }
    if (!step || step.done) break
    const chunk = Buffer.isBuffer(step.value) ? step.value : Buffer.from(String(step.value))
    total += chunk.length
    if (total > maxBytes) {
      if (!tooLarge) {
        tooLarge = true
        chunks.length = 0
      }
      overflow += chunk.length
      if (overflow > drainLimit) throw bodyTooLarge(true)
      continue
    }
    chunks.push(chunk)
  }
  // 在读取循环内 throw 会让 for-await 调用迭代器 return 并销毁请求流；真实 HTTP
  // 客户端只会看到 ECONNRESET 而不是 413。先排空（不缓存）再把错误抛给路由层。
  if (tooLarge) throw bodyTooLarge(false)
  if (chunks.length === 0) return {}
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
  if (parsed !== null && typeof parsed === 'object' && jsonDepthExceeds(parsed, MAX_JSON_DEPTH)) return null
  return parsed
}

/**
 * 统一入口围栏：全部 /api/message-ops/* 路由先过这一层。
 *
 * 0.33.2：优先复用宿主 Connection 的 `requestRejection`（Host/Origin + BrowserAuth
 * cookie + trustedHosts），与宿主 `/api` 完全同一条判据 —— 自研围栏只认回环 Host，
 * 经 `--trusted-host` 暴露的站点（如 dsh.sepic.space）会整站 403，与 README 的承诺
 * 不符。老宿主没有该服务时退回原有三层信任 + webAuthGate。
 */
async function fence(targetCtx, req, res) {
  let connection = null
  try {
    connection = targetCtx && typeof targetCtx.get === 'function' ? targetCtx.get('connection') : null
  } catch {
    connection = null
  }
  // 0.41.1（srv-audit D16）：宿主 0.2.2-rc.2 起移除了 `requestRejection`，改为
  // `admit(request)`（返回 `{rejection?:number}` 或 `{peer}`）。旧实现直接退回
  // 「只认回环 Host」的自研围栏 → 经 `--trusted-host` 暴露的站点整站 403
  // （README 承诺的 trustedHosts 复用失效）。
  //
  // 0.46.1（P0）：宿主 0.2.3 的 cordis 服务隔离会在 **admit 内部**读
  // `connection.authentication` 时按调用方 fiber 校验 inject —— 本插件 `inject` 为空
  // （tools 是可选增强，不能声明硬依赖），于是 admit 抛
  // `cannot get property "connection.authentication" without inject`。
  // 旧实现把这个异常当 `{rejection:401}` → **全站 401（GET 也挂）**。
  // 现在：admit 抛错（非业务拒绝）时**降级**到静态围栏，不把内部异常翻译成拒绝；
  // 真拒绝仍走 `{rejection}` 正常映射。
  if (connection && typeof connection.admit === 'function' && typeof connection.requestRejection !== 'function') {
    let admission = null
    let admitFailed = false
    try {
      admission = connection.admit({ headers: req.headers, method: req.method, url: req.url })
    } catch (err) {
      admitFailed = true
      noteAdmitFallback(err)
    }
    if (!admitFailed) {
      if (admission && admission.rejection !== undefined && admission.rejection !== null) {
        const status = typeof admission.rejection === 'number' ? admission.rejection : 403
        sendJson(res, status, { ok: false, error: status === 401 ? 'unauthorized' : 'untrusted request origin (host connection rejected)' }, earlyRejectHeaders(req))
        return false
      }
      return true
    }
  }
  if (connection && typeof connection.requestRejection === 'function') {
    let rejection
    try {
      rejection = connection.requestRejection({ headers: req.headers, method: req.method, url: req.url })
    } catch {
      rejection = 401
    }
    if (rejection !== undefined && rejection !== null && rejection !== false) {
      const status = typeof rejection === 'number' ? rejection : 403
      sendJson(res, status, { ok: false, error: status === 401 ? 'unauthorized' : 'untrusted request origin (host connection rejected)' }, earlyRejectHeaders(req))
      return false
    }
    return true
  }
  // 0.61.0 · 来源（Host/Origin）校验**已移除**——用户明确要求（经 `--trusted-host`
  // 暴露的站点如 dsh.sepic.space 一直被 403 打死，而来源信任本就是宿主自己的职责）。
  // 剩下的防线是下面的 BrowserAuth cookie：宿主铸的是 HttpOnly + SameSite=Strict 的
  // 签名 cookie，跨站请求带不出它 → 写操作无法被 CSRF 触发；无 cookie 一律 401。
  // 代价：**老宿主没有 credentials 服务**时没有 cookie 校验，此时任何能连到端口的
  // 客户端都可读写 —— 部署方可自行用反向代理/防火墙限制来源。
  // `config.trustedHosts` 保留为兼容配置项（不再参与拦截，仅用于部署自述）。
  // 0.10.8：宿主同条件 GET 被读全量（审计缺口）。宿主 /api admit = 三层围栏
  // 之外还要 BrowserAuth cookie（无 cookie → 401）；前端同源 fetch 自动带
  // cookie，取数不受影响。无 credentials 服务 = 老宿主旧围栏；有服务但
  // 记录不可读 = 401 fail-closed（webAuthGate 内部告警一次）。
  if (!(await webAuthGate(targetCtx, req))) {
    sendJson(res, 401, { ok: false, error: 'unauthorized (browser auth cookie required; reopen the URL printed by dsh web)' }, earlyRejectHeaders(req))
    return false
  }
  return true
}

/**
 * admit 不可用（宿主服务隔离未声明 inject）时的降级告警（进程内只告警一次）。
 * @param {unknown} err 原始异常
 * @returns {void}
 */
function noteAdmitFallback(err) {
  if (__admitFallbackWarned) return
  __admitFallbackWarned = true
  // 0.68.4（冷启动审计 D5）：文案必须与 0.61.0 之后的实际行为一致 —— 插件**没有**
  // 自建 Host/Origin 围栏，降级后只剩 BrowserAuth cookie 校验；`--trusted-host`
  // 部署实测正常（宿主 authorize 层放行即可）。旧文案会让排障者去找一个不存在的围栏。
  console.warn(
    '[message-ops] connection.admit unavailable to this plugin fiber (' +
      String((err && err.message) || err) +
      '); falling back to BrowserAuth cookie validation only (no host/origin fence since 0.61.0 — ' +
      'source trust is the dsh host\'s responsibility).',
  )
}

/** 写操作围栏：入口信任 + Content-Type 必须 application/json（CSRF 纵深）。 */
async function writeFence(targetCtx, req, res) {
  if (!(await fence(targetCtx, req, res))) return false
  if (!isJsonContentType(req)) {
    sendJson(res, 415, { ok: false, error: 'content-type must be application/json' }, earlyRejectHeaders(req))
    return false
  }
  return true
}

/** POST body 读取（信任围栏之后）：413/400 语义区分。 */
async function readFencedBody(req, res) {
  try {
    return await readJsonBody(req)
  } catch (err) {
    sendJson(
      res,
      err instanceof OpsError ? err.status : 400,
      { ok: false, error: String(err && err.message ? err.message : err) },
      err && err.closeConnection === true ? { connection: 'close' } : undefined,
    )
    return undefined
  }
}

/**
 * 把「请求方断开」转换成语义化的 AbortSignal（0.58.0 并发面）。
 *
 * 不能用 `req.on('close')`：Node 24 实测正常请求体读完就触发（服务端响应还没写，
 * +7ms），拿它做取消会把每个正常写请求都误取消。可靠信号是 `res.on('close')` 且
 * `!res.writableEnded`（真实断连实测 +107ms 触发，正常请求不触发），外加旧 Node 的
 * `req.on('aborted')` 兜底。`release()` 必须在请求处理结束时调用，避免监听器泄漏。
 * @param {object} req HTTP 请求
 * @param {object} res HTTP 响应
 * @returns {{signal: AbortSignal|undefined, release: () => void}} 断连信号与清理函数
 */
function disconnectSignalOf(req, res) {
  if (typeof AbortController !== 'function') return { signal: undefined, release: () => {} }
  const controller = new AbortController()
  const abort = () => {
    if (!controller.signal.aborted) controller.abort()
  }
  const onResClose = () => {
    // 响应正常写完时 socket 也会 close；只有「响应没写完」才是请求方断开。
    if (!res || res.writableEnded !== true) abort()
  }
  const onAborted = () => abort()
  if (res && typeof res.on === 'function') res.on('close', onResClose)
  if (req && typeof req.on === 'function') req.on('aborted', onAborted)
  const release = () => {
    if (res && typeof res.removeListener === 'function') res.removeListener('close', onResClose)
    if (req && typeof req.removeListener === 'function') req.removeListener('aborted', onAborted)
  }
  return { signal: controller.signal, release }
}

/**
 * 0.66.3（opencode 级回撤）：把「待提交动作」摘要叠加到 `/messages` 的响应上。
 *
 * 只给**摘要**（`stage`），行级标记由客户端 `applyStageToRows` 本地推导 —— 这样
 * `since` 增量不必因为「有人点了回滚」而降级成全量，撤销时也能按叠加前的真实
 * 遮蔽态精确还原。返回新对象，不修改传入的 payload。
 * @param {object} payload opsList 的结果
 * @param {object|null} stage 当前 stage（`readStage` 的返回）
 * @returns {object} 叠加后的 payload（附加 `stage`）
 */
function stageOverlayOf(payload, stage) {
  if (!payload || typeof payload !== 'object') return payload
  if (!stage) return payload
  // 0.66.3：**只**下发 stage 摘要，不再往行上打 `staged`。
  //  - 行级标记会让「撤销后还原」失去叠加前的真实遮蔽态（`stagedWasShadowed` 缺失）
  //    → 客户端可能把早已遮蔽的行错误放出来；
  //  - 与 README/客户端注释的约定保持一致（客户端 `applyStageToRows` 本地推导）。
  return { ...payload, stage: stageSummary(stage) }
}

/** 从 `agent/pre-step` 的 payload 取会话 id（宿主 0.2.2/0.2.3 都是 `agent.session.header.id`）。 */
function stageSessionIdOfAgent(agent) {
  const session = agent && agent.session
  const header = session && session.header
  const id = (header && header.id) || (session && session.id) || null
  return typeof id === 'string' && id.length > 0 ? id : null
}

/**
 * stage 代际键：会话内区分「是不是同一份待提交动作」。
 *
 * 0.80.22：除 createdAt/seq/kind 外必须包含 upToSeq 与 opId —— restore 按轮恢复
 * （同一 marker、不同 upToSeq）或同一动作换 opId 在**同一毫秒**内登记时，旧键会把
 * 两份不同 stage 当成同一代：B 提交拿到 A 在途结果，A 完成后还连坐删掉 B。
 * @param {object} stage readStage/writeStage 返回的 stage
 * @returns {string} 稳定代际键
 */
function stageGenerationOf(stage) {
  const upToSeq = stage && stage.upToSeq !== undefined && stage.upToSeq !== null ? stage.upToSeq : 'null'
  const opId = stage && typeof stage.opId === 'string' ? stage.opId : ''
  return `${stage.createdAt}|${stage.seq}|${stage.kind}|${upToSeq}|${opId}`
}

/**
 * 提交一个会话的 stage：读 stage → 走既有写路径（revert/delete=opsCommit、
 * restore=opsRestore）→ 成功后删除 stage。
 *
 * 失败时**保留** stage（用户可重试；`agent/pre-step` 会 reject 该轮，
 * 模型不会看到未提交的回撤）。`opId` 透传以复用服务端幂等。
 * @param {object} ctx 插件 ctx
 * @param {string} sessionId 会话 id（两种拼写都接受）
 * @param {{signal?: AbortSignal, reason?: string}} [opts] 透传给写路径的选项
 * @returns {Promise<object>} 写路径的结果（附加 `staged:true`）
 */
async function commitStage(ctx, sessionId, opts = {}) {
  const key = bareStageId(sessionId)
  const stage = readStage(sessionId)
  if (!stage) throw new OpsError('no staged action for this session', 404)
  // 0.66.4（F4）：单飞**按代际**（会话 + stage 的 createdAt/seq/kind/upToSeq/opId）。
  // 旧实现只按会话单飞：A 在途时用户登记了 B，B 的提交请求会拿到 A 的结果（谎报成功），
  // A 成功后又会把 B 的文件删掉。按代际后，B 必须自己再提交一次；A 也只删自己那份。
  const generation = stageGenerationOf(stage)
  const inflightKey = `${key}#${generation}`
  const inflight = stageCommits.get(inflightKey)
  if (inflight) return inflight
  const run = (async () => {
    // 0.66.4（F1/F2）：pre-step 提交跳过 busy 闸，且只允许 live 路径。
    const fromPreStep = opts && opts.reason === 'pre-step'
    const commitOpts = { ...opts, ...(fromPreStep ? { fromPreStep: true, liveOnly: true } : {}) }
    let result
    try {
      result =
        stage.kind === 'restore'
          ? await opsRestore(ctx, sessionId, stage.seq, stage.upToSeq === null ? undefined : stage.upToSeq, false, commitOpts)
          : await opsCommit(ctx, stage.kind, sessionId, stage.seq, commitOpts)
    } catch (error) {
      // 0.66.4（F5）：「目标已被别处遮蔽/已不存在」= 这个动作已经不可能执行（毒丸）。
      // 继续保留 stage 会让之后每一条消息都被 pre-step 拒绝、用户只能手动撤销。
      // 统一在这里清掉并返回 `dropped`，由调用方决定是放行（pre-step）还是如实回报（API）。
      const message = String((error && error.message) || error)
      const unreachable =
        (error && error.status === 409 && /not found in surface|not visible on current surface/.test(message)) ||
        (error && error.status === 404)
      if (unreachable) {
        console.warn('[message-ops] staged action is no longer executable; dropping it:', message)
        // 同成功路径：只清理本次提交的那一代。A 在途期间用户登记了 B 时，
        // 磁盘上的文件与定时器都属于 B —— 不能把 B 连坐删掉/取消。
        const current = readStage(sessionId)
        if (current && stageGenerationOf(current) === generation) {
          try {
            clearStage(sessionId)
          } catch {
            /* 清不掉就交给下次启动清扫 */
          }
          if (autoCommitFailedGeneration.get(key) === generation) autoCommitFailedGeneration.delete(key)
          const timer = stageTimers.get(key)
          if (timer) {
            clearTimeout(timer)
            stageTimers.delete(key)
          }
        }
        return { ok: true, dropped: true, reason: message }
      }
      throw error
    }
    // 只清掉**本次提交的那一份**：期间可能已经有新的 stage（B），不能连坐删除。
    const current = readStage(sessionId)
    if (current && stageGenerationOf(current) === generation) {
      clearStage(sessionId)
      autoCommitFailedGeneration.delete(key)
      const timer = stageTimers.get(key)
      if (timer) {
        clearTimeout(timer)
        stageTimers.delete(key)
      }
    }
    return { ...result, staged: true }
  })()
  stageCommits.set(inflightKey, run)
  try {
    return await run
  } finally {
    if (stageCommits.get(inflightKey) === run) stageCommits.delete(inflightKey)
  }
}

/** 该会话是否有在途提交（cancel 路由用它拒绝「撤销一份正在写盘的动作」）。 */
function stageCommitInFlight(sessionId) {
  const key = `${bareStageId(sessionId)}#`
  for (const entry of stageCommits.keys()) if (entry.startsWith(key)) return true
  return false
}

/**
 * 预约「无操作自动提交」。0 表示关闭（只靠提交按钮与 `agent/pre-step`）。
 * 同一会话重复 stage 会重置定时器（用户还在操作，不要抢跑）。
 * @param {object} ctx 插件 ctx
 * @param {object} stage 刚写入的 stage
 * @returns {void}
 */
function scheduleStageCommit(ctx, stage, delayMs) {
  const key = bareStageId(stage.sessionId)
  const generation = stageGenerationOf(stage)
  const existing = stageTimers.get(key)
  if (existing) clearTimeout(existing)
  stageTimers.delete(key)
  if (!(__stageCommitDelayMs > 0) && delayMs === undefined) return
  const delay = Number.isSafeInteger(delayMs) && delayMs >= 0 ? delayMs : Math.max(0, stage.createdAt + __stageCommitDelayMs - Date.now())
  const timer = setTimeout(() => {
    stageTimers.delete(key)
    const run = commitStage(ctx, stage.sessionId, { reason: 'auto' })
    run.then(() => {
      if (autoCommitFailedGeneration.get(key) === generation) autoCommitFailedGeneration.delete(key)
    }).catch(error => {
      // 404 = 用户在定时器到点前已经撤销/提交了，属正常竞态，不打警告。
      if (error && error.status === 404) return
      const message = String((error && error.message) || error)
      // 0.69.0（冷启动审计 D3 变体）：**不可能成功的 stage 不能永久重试**。
      // 真机实测：一份 seq 指向 surface 头节点的 stage 每次启动都重新提交、每次都
      // 被 409 拒绝（"node 0 holds the system prompt"），文件永远留在磁盘上，每次启动
      // 都刷一行 warn。语义上它不可能成功（同一份日志、同一个目标），但 `session is
      // running` 这类 409 是**暂时**的 —— 所以不按状态码分类，按次数收敛。
      try {
        const current = readStage(stage.sessionId, { allowExpired: true })
        if (current) {
          // 0.80.12：只统计「本次失败对应的那一代 stage」。旧 timer 失败晚到不得
          // 累加/清除后来新登记的 stage；同代因重复预约产生的多个失败回调也只计一次
          // （commitStage 单飞会共享同一个 rejection）。
          const currentGeneration = stageGenerationOf(current)
          if (currentGeneration !== generation) return
          if (autoCommitFailedGeneration.get(key) === generation) return
          autoCommitFailedGeneration.set(key, generation)
          const attempts = (Number.isSafeInteger(current.autoAttempts) ? current.autoAttempts : 0) + 1
          if (attempts >= 3) {
            console.warn(
              '[message-ops] dropped a staged action that could not be committed after ' +
                attempts +
                ' attempts (last error: ' +
                message +
                ')',
            )
            clearStage(stage.sessionId)
            autoCommitFailedGeneration.delete(key)
            return
          }
          writeStage({ ...current, autoAttempts: attempts })
        }
      } catch {
        /* 记不下来就只在下次启动重试，不影响正确性 */
      }
      console.warn('[message-ops] staged action auto-commit failed:', message)
    })
  }, delay)
  if (timer && typeof timer.unref === 'function') timer.unref()
  stageTimers.set(key, timer)
}

/**
 * 启动期清扫：过期（>24h）的 stage 直接丢弃；未过期的按 `commitAt` 预约提交
 * （`commitAt` 通常已过 → 立即提交）。
 * @param {object} ctx 插件 ctx
 * @returns {void}
 */
/**
 * 清理 stage 目录里「永远进不了 `listStages`」的条目（0.68.4，冷启动审计 D2/D3/D4）。
 *
 * 判据全部来自**文件名 + 文件本身**，不信任内容里的 `sessionId`：
 *   · 解析失败 / 形状不合法 → 若是「刚写的」（mtime 在 1 分钟内）先留着（可能是并发写
 *     正在 rename 的中间态），否则删；
 *   · 缺 `sessionId`/非法 → 用文件名（bare id）回填后正常参与提交；
 *   · 已过期（> `STAGE_MAX_AGE_MS`）→ 删。
 * 每个文件最多 warn 一次（`readStage` 的 warn 已按路径去重）。
 * @returns {{dropped: number, adopted: number}} 删除与回填计数（观测/测试用）
 */
function dropUnreadableStages() {
  const out = { dropped: 0, adopted: 0 }
  const now = Date.now()
  for (const file of listStageFiles()) {
    if (file.size > MAX_STAGE_FILE_BYTES) {
      if (now - file.mtimeMs > 60 * 1000) {
        try {
          rmSync(file.path, { force: true })
          out.dropped += 1
        } catch {
          /* 下次启动再试 */
        }
      }
      continue
    }
    const raw = readBoundedStageForSweep(file.path)
    if (raw === null) continue
    let parsed = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      // 半写/损坏：刚写的先观察一轮（并发 rename 的中间态），否则删掉
      if (now - file.mtimeMs > 60 * 1000) {
        try {
          rmSync(file.path, { force: true })
          out.dropped += 1
        } catch {
          /* 下次启动再试 */
        }
      }
      continue
    }
    const hasSid = parsed && typeof parsed.sessionId === 'string' && parsed.sessionId !== ''
    if (!hasSid) {
      // 文件名 = `<bare-session-id>.json`：能回填就回填，让这次重启把它正常提交/丢弃
      try {
        parsed.sessionId = file.bare
        writeStageForSweep(file.path, JSON.stringify(parsed))
        // 文件名必须是 `<bareStageId>.json` —— 若磁盘上是 `session-<uuid>.json`
        // 这类非规范名，`stagePath()` 会算到另一个路径，回填了也读不到（仍是毒丸）。
        const canonical = bareStageId(parsed.sessionId)
        if (canonical && canonical + '.json' !== file.name) {
          renameSync(file.path, file.path.slice(0, file.path.length - file.name.length) + canonical + '.json')
        }
        out.adopted += 1
      } catch {
        /* 回填失败：下一轮按过期清理 */
        continue
      }
    }
    // 过期（含「本来就没有 expiresAt」的畸形条目）：按 mtime + 保留期兜底判断
    const expiresAt = Number.isSafeInteger(parsed.expiresAt) ? parsed.expiresAt : file.mtimeMs + STAGE_MAX_AGE_MS
    if (now > expiresAt) {
      try {
        rmSync(file.path, { force: true })
        out.dropped += 1
      } catch {
        /* 下次启动再试 */
      }
    }
  }
  return out
}

/**
 * 启动清扫用的有界只读打开：O_NOFOLLOW 拒绝 symlink、O_NONBLOCK 拒绝 FIFO 阻塞、
 * fstat 确认普通文件，读取不超过 stage 大小上限。
 * @param {string} filePath stage 文件路径
 * @returns {string|null} 内容；非普通文件/超限/打开失败返回 null
 */
function readBoundedStageForSweep(filePath) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0)
  let fd
  try {
    fd = openSync(filePath, flags)
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > MAX_STAGE_FILE_BYTES) return null
    const chunks = []
    let total = 0
    const buffer = Buffer.allocUnsafe(8192)
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null)
      if (n === 0) break
      total += n
      if (total > MAX_STAGE_FILE_BYTES) return null
      chunks.push(Buffer.from(buffer.subarray(0, n)))
    }
    return Buffer.concat(chunks, total).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* best effort */ }
    }
  }
}

/**
 * 启动清扫回填 stage 字段：O_NOFOLLOW 打开现有普通文件并写入，避免检查后被换成
 * symlink 时写穿目标文件。
 * @param {string} filePath stage 文件路径
 * @param {string} text 写回内容
 * @returns {void}
 */
function writeStageForSweep(filePath, text) {
  const flags = fsConstants.O_WRONLY | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0)
  let fd
  try {
    fd = openSync(filePath, flags)
    if (!fstatSync(fd).isFile()) throw new Error('stage entry is not a regular file')
    writeFileSync(fd, text)
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* best effort */ }
    }
  }
}

function sweepStagesOnStart(ctx) {
  // 0.68.4（冷启动审计 D2/D3/D4）：先按**磁盘文件名**收敛「看不见的垃圾」。
  // `listStages()` 只返回「能解析且 sessionId 合法」的条目，于是：
  //   · 非法 JSON 的 stage —— 每次启动重复 warn `stage file is corrupt`，文件永不清理；
  //   · JSON 合法但缺 sessionId —— 既不提交也不清理、**一条日志都没有**（静默毒丸），
  //     每次启动重试（`commitStage('')` 的 404 被 auto-commit 的 catch 当成「用户撤销」）；
  //   · 过期且缺 sessionId —— 只 warn `invalid sessionId for stage path`，文件不删。
  // 这里按文件名兜底：文件名就是 `<bare-session-id>.json`，能回填 id 的回填，
  // 不能回填（非 SAFE_ID）或已过期的直接删掉，让 stage 目录不会随重启无限积累。
  dropUnreadableStages()
  // 0.66.4（F8）：必须带 `includeExpired` —— 否则 `readStage` 已把过期条目过滤掉，
  // 这个分支永远不命中，过期 stage 文件在磁盘上永久残留。
  for (const stage of listStages({ includeExpired: true })) {
    if (Date.now() > stage.expiresAt) {
      try {
        clearStage(stage.sessionId)
        autoCommitFailedGeneration.delete(bareStageId(stage.sessionId))
        console.warn('[message-ops] dropped an expired staged action (older than 24h):', bareStageId(stage.sessionId))
      } catch (error) {
        console.warn('[message-ops] failed to drop expired staged action:', String((error && error.message) || error))
      }
      continue
    }
    // 0.66.4（F11）：配置 0 = 用户明确关闭自动提交 —— 重启后也不得偷偷提交。
    if (!(__stageCommitDelayMs > 0)) continue
    // 用**该 stage 自己的 commitAt**（0.66.3）：commitAt 已过则立即提交。
    const remaining = Math.max(0, stage.commitAt - Date.now())
    scheduleStageCommit(ctx, stage, remaining)
  }
}

/**
 * 写路径统一失败出口：503 带 `Retry-After`；客户端已断开（499）则不写响应。
 * @param {object} res HTTP 响应
 * @param {unknown} err 抛出的错误
 * @returns {void}
 */
function sendFailure(res, err) {
  const pub = publicErrorOf(err, errorStatusOf(err))
  if (err && err.code === 'LOCK_WAIT_ABORTED') return
  if (res && (res.writableEnded === true || res.destroyed === true)) return
  const headers = {
    ...(retryAfterHeaders(err) || {}),
    ...(err && err.closeConnection === true ? { connection: 'close' } : {}),
  }
  sendJson(res, pub.status, { ok: false, error: pub.error }, Object.keys(headers).length > 0 ? headers : undefined)
}

/**
 * 从 sessions 注册表解析（两种 id 拼写都试）。
 *
 * @param ctx - 宿主 ctx
 * @param sessionId - 会话 id（`uuid` / `session-<uuid>` 两种拼写都试）
 * @param diag - 可选的诊断出参：`{ why: string }`。传了才会记录**为什么**成/败
 *   （只在需要把原因拼进错误信息的失败路径上传，成功路径零字符串开销）。
 * @returns live SessionFace，或 `undefined`（未命中）
 */
// 0.37.4：宿主 0.2.3 的 fiber 隔离让 `ctx.get('agents'|'sessions')` 在插件 fiber 上
// 可能恒为 undefined（真机日志：boot 期全 undefined，写合成 turn 时 agents 仍不可见）。
// cordis 的 `ctx.inject(deps, fn)` 回调拿到的是**注入命名空间**，服务一定在其同名属性
// 上 —— 用它把两个关键服务捕获一次，供 resolveSession / alignLiveTurnCursor 复用。
function resolveSession(ctx, sessionId, diag) {
  // 宿主自己的取法是 `this.ctx.sessions.get(id)`（api-session-controller 同款）；
  // 实测 `ctx.get("sessions")` 在 inject 子 fiber 下解析到的注册表**查不到视图已
  // 加载的会话**（dock 已渲染但 get 双变体 miss —— agents.get 同 ctx 却命中），
  // 故属性优先、ctx.get 兜底，两处都试全变体。
  const candidates = []
  // 诊断只写进调用方传进来的 diag 袋子（原先写进程级全局变量 → 0 读取方，
  // 等于「排障线索被扔进黑洞」；现在由失败路径拼进 OpsError）。
  const note = msg => {
    if (diag) diag.why = msg
  }
  const capturedSessions = serviceOf(ctx, 'sessions')
  if (capturedSessions) candidates.push(['captured', capturedSessions])
  try {
    if (ctx && ctx.sessions) candidates.push(['prop', ctx.sessions])
  } catch {
    /* no proxy */
  }
  try {
    const svc = ctx.get('sessions')
    if (svc) candidates.push(['get', svc])
  } catch {
    /* absent */
  }
  if (candidates.length === 0) {
    note('no-sessions-service')
    return undefined
  }
  const variants = sessionIdVariants(sessionId)
  const tried = []
  for (const [src, svc] of candidates) {
    if (typeof svc.get !== 'function') {
      tried.push(src + ':no-get')
      continue
    }
    for (const variant of variants) {
      const s = svc.get(variant)
      if (s !== undefined) {
        note('hit via ' + src + '.get ' + String(variant).slice(0, 24))
        return s
      }
    }
    // get 键错位兜底：list() 扫描（集群 face 的 list() 返回 live 实例数组，
    // 实测 get 双变体 miss 时 list 里可能有 —— 按 id/sessionId 匹配）
    if (typeof svc.list === 'function') {
      try {
        const arr = svc.list()
        if (Array.isArray(arr)) {
          const hit = arr.find(x => x && (variants.includes(x.id) || variants.includes(x.sessionId)))
          if (hit) {
            note('hit via ' + src + '.list() n=' + arr.length)
            return hit
          }
          tried.push(
            src +
              ':list-n=' +
              arr.length +
              ' ids=' +
              arr
                .slice(0, 3)
                .map(x => String((x && (x.id || x.sessionId)) || '?').slice(0, 18))
                .join('|'),
          )
        } else {
          tried.push(src + ':list-' + typeof arr)
        }
      } catch (e) {
        tried.push(src + ':list-threw ' + String(e && e.message).slice(0, 30))
      }
      continue
    }
    tried.push(src + ':miss')
  }
  note(tried.join(',') + ' tried=' + variants.length + ' first=' + String(variants[0]).slice(0, 30))
  return undefined
}

/** 是否有 live agent 正占用该会话。 */
/**
 * acquireSession：拿到 live SessionFace（带 .surface/.append）并在用完后释放。
 *
 * 0.5.6（实机第四层根因）：lazy-view 让会话**只在磁盘渲染、不进对象层**——
 * 视图开着（dock 已渲染）但 sessions.get(id) 双变体全 miss、list() 里只有别的
 * 会话 → 所有变更操作 404「not found in registry」。官方越界获取通道是
 * retain(target, {source}) → await ready → binding.session（ISessions 契约）；
 * 引用在 mutation 完成后 release（final reference 触发 teardown，须先 flush）。
 *
 * @param diag - 可选诊断出参 `{ why }`：记录「live 面为什么没拿到」。原先这份
 *   信息写在一个进程级诊断变量里，且**全仓 0 个读取方**（审计 §1.6）—— 等于每次
 *   失败都重新拼一遍字符串却扔进黑洞。现在只由失败路径收集，并真的拼进错误信息。
 */
async function acquireSession(ctx, sessionId, diag) {
  const direct = resolveSession(ctx, sessionId, diag)
  if (direct !== undefined) return { session: direct, release() {} }
  const owners = []
  // reflect 层：api-session-controller 把 ISessions（ClientSessions，带 retain）经
  // `rootCtx.reflect.provide("sessions", this)` 挂在根上；普通 ctx.get 取到的是
  // 近端同名对象层（get/list 有、retain 无）——必须走 reflect.get 才是契约面。
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') owners.push(['reflect', ctx.reflect.get('sessions', false)])
  } catch {
    /* not provided */
  }
  try {
    if (ctx && ctx.sessions) owners.push(['prop', ctx.sessions])
  } catch {
    /* getter threw */
  }
  try {
    const svc = ctx.get('sessions')
    if (svc) owners.push(['get', svc])
  } catch {
    /* absent */
  }
  const holders = owners.filter(([, o]) => o && typeof o.retain === 'function')
  if (holders.length === 0) {
    const why =
      owners.length === 0
        ? 'no-owner (prop-absent && get-absent)'
        : owners.map(([src, o]) => src + ':no-retain(' + (o == null ? 'null' : typeof o) + ')').join(',')
    if (diag) diag.why = (diag.why || '') + ' | ISessions:' + why
    return null
  }
  const isess = holders[0][1]
  let ref = null
  try {
    ref = isess.retain(sessionId, { source: 'controllerOperation' })
    const binding = await ref.ready
    const face = binding && binding.session
    if (!face) {
      if (diag) diag.why = 'retain-ready-no-session-face'
      try {
        ref.release()
      } catch {
        /* */
      }
      return null
    }
    return {
      session: face,
      release: () => {
        try {
          ref.release()
        } catch {
          /* already released */
        }
      },
    }
  } catch (e) {
    if (diag) diag.why = 'retain-failed: ' + String(e && e.message).slice(0, 80)
    if (ref) {
      try {
        ref.release()
      } catch {
        /* */
      }
    }
    return null
  }
}

let __runningSource = null // 诊断：最近一次 isRunning 的判定来源
/** admit 降级告警只打一次（0.46.1 P0：0.2.3 服务隔离下 admit 会抛）。 */
let __admitFallbackWarned = false
/**
 * 用**宿主内存日志**补算 marker's committed（0.10.5 · R2 的根治）。
 *
 * 问题：宿主在 session.append 后**同步** emit api-session/activity，而落盘是
 * **异步批窗**（$B/dsh-session/lib/index.js:1406 "hot path never blocks on I/O"；
 * persistence-jsonl:187 buffered/batchTimer，批窗 200ms）。opsList 读磁盘 +
 * derivedCache 按 mtimeMs+size 失效（loadDerived:376），所以 activity 刚到时
 * 几乎必然命中旧缓存 → markCommitted 看不到刚发出的 user 消息 → committed=false
 * → dock 不清。客户端此前只能靠「延迟 350/1400ms 重拉」赌落盘已完成，
 * 实测在 82% CPU 的 Android 上最坏 2×2.2s CPU + 2×248ms 卡顿，且 >1400ms 的
 * 落盘没有第三次触发（残留缺口）。
 *
 * 根治：live Session 直接暴露内存事件日志 `this.log`
 * （$B/dsh-session/lib/index.js:516），元素与磁盘事件**同构**
 * （:1454-1459 `{type, seq, time, data, ...surfaceMetadata}`）→ 直接补算。
 *
 * 安全性（三重，都是构造上自洽的，不依赖隐式不变量）：
 *  1. **只叠加**：只有「live.log 里存在 seq > marker.seq 的真实用户输入」才置
 *     true；live.log 陈旧/读不到就什么都不做 → 自然退回 0.10.3 的磁盘语义。
 *  2. **绝不动缓存**：调用点已对 baseMessages 做过每请求浅拷贝，这里只改副本。
 *  3. **同判据**：`type==='user/message' && data.source.kind==='user'`，与
 *     markCommitted、与宿主 activity 事件三者一致（注入行/重放副本天然不算）。
 */
function applyLiveCommitted(messages, live) {
  // R4（审计）：388 份语料里 360+ 无 marker。原先无条件扫完整个 live.log 才 return，
  // 是请求路径上一个无界的同步 O(log.length) 扫描（最大实测 15178 事件），且不像
  // buildDerived 那样有 framesPerYield 让出点。先判「有没有需要补算的 marker」。
  let pending = null
  for (const m of messages) {
    if (m.marker === true && typeof m.seq === 'number' && m.committed !== true) {
      ;(pending || (pending = [])).push(m)
    }
  }
  if (!pending) return false
  const log = live && Array.isArray(live.log) ? live.log : null
  if (!log || log.length === 0) return false
  // 只要**最大的**真实用户输入 seq：判据是「存在 seq > marker.seq」，用 max 即可，
  // 不必建数组 + sort（扫描本身已 O(log.length)，别再叠 O(n log n)）。
  let maxUserSeq = -1
  for (const e of log) {
    if (!e || typeof e.seq !== 'number' || e.seq <= maxUserSeq) continue
    if (e.type !== 'user/message') continue
    const source = (e.data || {}).source
    if (!source || source.kind !== 'user') continue
    // 0.27.0：restore 重放的 user/message 仍是 kind:'user'（否则界面上不可见），
    // 用 replayedFrom 自识别；不算「真实用户输入」，否则恢复后 dock 立刻消失。
    if (Object.hasOwn(source, 'replayedFrom')) continue
    maxUserSeq = e.seq
  }
  if (maxUserSeq < 0) return false
  // ⚠️ 遍历**全部** pending marker：审计实测「只补算第一个 + break」是存活突变，
  // 而它对应一个真实 bug —— 用户连续回撤两次时第二个 marker 不被补算，
  // 第二条 dock 行在发消息后不消失（正是用户原话的残留形态）。
  let touched = 0
  for (const m of pending) {
    if (maxUserSeq > m.seq) {
      m.committed = true
      touched++
    }
  }
  return touched > 0
}

function isRunning(ctx, sessionId) {
  // 0.5.4（实机三层根因第 3 层的最终修）：与宿主**官方同源**——
  // dsh-api-session-controller/lib/index.js ApiSessionList.summaryFor():
  //   running: this.ctx.agents.get(session.id)?.status === "running"
  // 原实现把「agents 注册表有条目」直接当 running —— 会话仅在视图中打开
  // 就有条目 → 打开即 409 锁死所有变更操作。必须再比对 status。
  // 0.42.1（srv-audit D21）：诊断变量是进程级的，旧实现不复位 → 一次请求的诊断会
  // 串到下一次（跨会话运行中判定看似随机）。每个请求入口先清空。
  __runningSource = ''
  try {
    const candidates = []
    const fromCaptured = serviceOf(ctx, 'agents')
    if (fromCaptured) candidates.push(fromCaptured)
    try {
      if (ctx && ctx.agents) candidates.push(ctx.agents)
    } catch {
      /* no proxy */
    }
    try {
      const svc = ctx.get('agents')
      if (svc) candidates.push(svc)
    } catch {
      /* absent */
    }
    if (candidates.length === 0) {
      __runningSource = 'no-agents-service'
      return false
    }
    for (const svc of candidates) {
      if (typeof svc.get !== 'function') continue
      for (const variant of sessionIdVariants(sessionId)) {
        const agent = svc.get(variant)
        if (agent && agent.status === 'running') {
          __runningSource = 'agent-status-running'
          return true
        }
        if (agent) __runningSource = 'agent-status:' + String(agent.status)
      }
    }
    if (!__runningSource) __runningSource = 'no-agent-entry'
    return false
  } catch (e) {
    __runningSource = 'threw:' + String(e && e.message).slice(0, 50)
    return false
  }
}

/**
 * diskAppend：把新事件作为一个 zstd 帧追加到会话日志（等价持久层 appendLines：
 * encode → open('a') → write+sync，失败按持久层同款按 size 回滚）。
 * 仅用于 store-miss 的 lazy-view 会话——无并发生命周期游标可竞争。
 */
/**
 * 追加失败后的回滚（0.53.0）。
 *
 * 两种失败形态都要处理，且都**不能**伤到并发写者的数据：
 *  - 整帧写成功但 fsync 失败（size == before + frame.length）→ 截回 before；
 *  - **部分写**（磁盘满/被杀，size 落在 (before, before+frame.length)）→ 只有当
 *    「从 before 到文件尾的字节恰好是我们这帧的前缀」时才截回；否则说明有并发写者
 *    在我们之后追加过字节，宁可留下半帧（读侧容忍 torn tail、写入口 409 挡住后续
 *    追加）也不能截掉别人的数据。
 * 旧实现只处理第一种：部分写会直接抛 `append rollback skipped`，被路由脱敏成 500
 * 且日志尾部留半帧，错误也不可操作。
 * @param {string} logPath 会话日志
 * @param {number} before 追加前的大小
 * @param {Buffer} frame 本次要追加的完整帧
 * @returns {Promise<{truncated:boolean, reason:string}>} 回滚结论（不抛 = 已安全恢复）
 */
async function rollbackAppend(logPath, before, frame) {
  const after = await statFile(logPath)
  if (after.size === before + frame.length) {
    await truncateFile(logPath, before)
    return { truncated: true, reason: 'full-frame' }
  }
  const partial = after.size - before
  if (partial > 0 && partial < frame.length) {
    const handle = await openFile(logPath, 'r')
    let read = 0
    let isOurs = false
    try {
      const tail = Buffer.allocUnsafe(partial)
      while (read < partial) {
        const { bytesRead } = await handle.read(tail, read, partial - read, before + read)
        if (bytesRead === 0) break
        read += bytesRead
      }
      isOurs = read === partial && tail.equals(frame.subarray(0, partial))
    } finally {
      await handle.close()
    }
    if (isOurs) {
      await truncateFile(logPath, before)
      return { truncated: true, reason: 'partial-own-prefix' }
    }
    throw new Error(`append rollback skipped: trailing ${partial} byte(s) are not this frame's prefix (concurrent writer?)`)
  }
  throw new Error(`append rollback skipped: size ${after.size} != expected ${before + frame.length} (concurrent writer?)`)
}

async function diskAppend(logPath, newEvents) {
  if (!Array.isArray(newEvents) || newEvents.length === 0) throw new OpsError('diskAppend: empty batch', 400)
  const jsonl = newEvents.map(e => JSON.stringify(e)).join('\n') + '\n'
  const frame = zstdCompressSync(Buffer.from(jsonl, 'utf8'))
  // 0.33.5（sec L4）：追加写不跟随符号链接（Windows 无 O_NOFOLLOW 时退回普通追加）。
  //
  // 0.68.3（极端条件审计 D2）：**不再带 O_CREAT**。会话日志只能追加，绝不能在
  // 它消失后「重新创建」一个空文件 —— 旧实现带 O_CREAT，若日志在「读盘规划」与
  // 「追加」之间被外部删掉，这里会凭空造出一个只有本批次事件、**没有 header 的
  // 日志**：此后读/写全部 409（"no header in any frame"），`repair-log` 也救不回来。
  // 现在日志不见了就直接抛 ENOENT，由调用方映射成 409，一个字节都不写。
  const noFollow = fsConstants.O_NOFOLLOW | fsConstants.O_APPEND | fsConstants.O_WRONLY
  let handle
  try {
    handle = await openFile(logPath, Number.isSafeInteger(noFollow) ? noFollow : 'a')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new OpsError(
        'the session log disappeared before this write could be appended; nothing was written. ' +
          'Reopen the session (or run scripts/repair-log.mjs) before retrying',
        409,
      )
    }
    throw error
  }
  let closed = false
  const closeHandle = async () => {
    if (closed) return
    closed = true
    await handle.close()
  }
  try {
    const { size: before } = await statFile(logPath)
    try {
      await handle.writeFile(frame)
      await handle.sync()
    } catch (error) {
      try {
        await closeHandle()
        // 0.33.1：只在「文件确实是 before + 我们这一帧」时才回滚。并发写者可能已在
        // 之后追加了自己的帧，无条件 truncate(before) 会把对方的数据一并截掉。
        await rollbackAppend(logPath, before, frame)
      } catch (rollbackError) {
        // 0.57.0（error-surface）：回滚失败 = **结果未知**（日志尾可能留半帧）。必须
        // 507/403 + 「让宿主修复日志」的下一步；原样上抛 AggregateError 会被脱敏成
        // 「internal error」，用户既不知道磁盘满，也不知道日志可能已经不完整。
        throw writeFailureError(
          'append to the session log',
          new AggregateError([error, rollbackError], `failed to roll back append to "${logPath}"`),
        )
      }
      throw writeFailureError('append to the session log', error)
    }
  } finally {
    await closeHandle()
  }
}

/**
 * flush 宿主持久化并**吞掉失败**（不把已成功的写入改成失败）。
 *
 * 0.33.1：必须 await —— 旧实现只 catch 同步 throw，`sessions.flush()` 返回的
 * rejected promise 被裸丢弃；Node 24 默认 `--unhandled-rejections=throw`，
 * 一次 fsync EIO/磁盘满就会打死整个 dsh 进程。await 同时把「响应返回」放到
 * 落盘之后，紧接的 restore 才能读到刚写的 marker。
 * @param {object} ctx 插件上下文
 * @param {object} session 目标会话
 * @returns {Promise<void>} 无返回值；失败只告警
 */
async function flushSessions(ctx, session) {
  const sessions = serviceOf(ctx, 'sessions')
  if (!sessions || typeof sessions.flush !== 'function') {
    // 0.39.4：服务不可见时 flush 不会执行 —— 事件只留在内存（崩溃即丢 marker）。
    // 原来是静默 return，现在留一行诊断（同 agents 的一次性警告口径）。
    if (!flushMissingWarned) {
      flushMissingWarned = true
      console.warn('[message-ops] host sessions service is not visible to this plugin; writes are not flushed to the persist layer')
    }
    return
  }
  try {
    await sessions.flush(session)
  } catch (error) {
    console.warn('[message-ops] flush failed (events stay in memory):', error && error.message)
  }
}

// ── 0.33.1 磁盘写硬化 ──────────────────────────────────────────────────────
// 同一 logPath 的 read→plan→append 必须串行：两个并发请求各自读到同一 maxSeq，
// 会各写一份 seq，宿主加载判 `event seq N is not dense` → 整份会话打不开
// （已用宿主 format catalog 复现）。跨进程仍需宿主 flock，这里是进程内第一道闸。

/**
 * 在同一会话日志上串行执行一次写事务。
 * @param {string} key 会话日志绝对路径
 * @param {Function} task 事务体（内部必须重新读盘，不得复用锁外快照）
 * @returns {Promise<any>} task 的返回值
 */
/**
 * 进程内「读自己刚写的」缓冲（0.40.2，srv-audit D4 第二层）。
 *
 * 宿主把 live append 异步批窗落盘；插件若在同一批窗内再次规划（只读盘兜底），
 * 会看不到刚写的事件 → 同一 marker 被二次恢复（重复副本）。这里按 logPath 记录
 * 最近一次写入的事件，读盘规划时按 seq 合并；一旦磁盘已包含这些 seq 即自动失效。
 */
const pendingLiveWrites = new Map() // logPath -> { events: object[], at: number }
const PENDING_LIVE_TTL_MS = 30_000
/** live 批窗追赶的轮询间隔与上限（写路径专用；可用 _internals 缩短做测试）。 */
const HOST_FLUSH_POLL_MS = 60
const HOST_FLUSH_WAIT_MS = 2000
let __hostFlushWaitMs = HOST_FLUSH_WAIT_MS

function notePendingLiveWrite(logPath, events) {
  if (!Array.isArray(events) || events.length === 0) return
  const kept = (events || []).filter(e => e && Number.isSafeInteger(e.seq))
  if (kept.length === 0) return
  pendingLiveWrites.set(logPath, { events: kept.slice(), at: Date.now() })
}

/** pendingLiveWrites 里该日志已分配但可能未落盘的最大 seq（无待写返回 null）。 */
function pendingLiveMaxSeq(logPath) {
  const entry = pendingLiveWrites.get(logPath)
  if (!entry) return null
  if (Date.now() - entry.at > PENDING_LIVE_TTL_MS) {
    pendingLiveWrites.delete(logPath)
    return null
  }
  let max = -1
  for (const e of entry.events) if (e && Number.isSafeInteger(e.seq) && e.seq > max) max = e.seq
  return max < 0 ? null : max
}

/** 事件数组的 seq 上界（空数组 -1）。 */
function maxSeqOfEvents(events) {
  let max = -1
  for (const e of events || []) if (e && Number.isSafeInteger(e.seq) && e.seq > max) max = e.seq
  return max
}

/**
 * 等宿主把「已分配未落盘」的 live 批窗刷到文件，再返回**重新读到**的日志。
 *
 * 只在 pendingLiveMaxSeq 超前磁盘时进入；正常情况下磁盘已含这些 seq，零成本。
 * 超时（默认 2s）仍追不上 → 409：让调用方重试，而不是按旧的 max 发号撞车。
 * @param {string} logPath 会话日志绝对路径
 * @param {object} initial 首次读到的日志（用于比对 size，避免无谓重读）
 * @param {number} pendingMax 已分配但未落盘的最大 seq
 * @param {Function} statFile stat 包装（测试注入）
 * @returns {Promise<object>} 追赶后的日志
 */
async function waitForHostFlush(logPath, initial, pendingMax, statFile) {
  const deadline = Date.now() + __hostFlushWaitMs
  let read = initial
  let size = await statFile(logPath).then(st => st && st.size).catch(() => null)
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, HOST_FLUSH_POLL_MS))
    const st = await statFile(logPath).catch(() => null)
    if (!st) break
    if (size !== null && st.size === size) continue
    size = st.size
    read = await readSessionLog(logPath, 'host-flush-wait')
    if (maxSeqOfEvents(read.events) >= pendingMax) return read
  }
  if (maxSeqOfEvents(read.events) >= pendingMax) return read
  throw new OpsError('the host is still flushing this session log; retry in a moment', 409)
}

function mergePendingLiveWrites(logPath, diskEvents) {
  const entry = pendingLiveWrites.get(logPath)
  const base = Array.isArray(diskEvents) ? diskEvents : []
  if (!entry) return base
  if (Date.now() - entry.at > PENDING_LIVE_TTL_MS) {
    pendingLiveWrites.delete(logPath)
    return base
  }
  const maxSeq = base.length > 0 ? base[base.length - 1].seq : -1
  const fresh = entry.events.filter(e => e.seq > maxSeq)
  if (fresh.length === 0) {
    pendingLiveWrites.delete(logPath)
    return base
  }
  return base.concat(fresh)
}



/**
 * live 合成 turn 的 agents 服务探测（**告警，不阻断**）。
 *
 * 0.33.5 曾在这里 fail-closed（409），真机证明本机 profile 的插件上下文根本拿不到
 * `agents`（`sessions/sessionController/...` 也多为 undefined）—— 一旦阻断，所有
 * 回撤/删除/恢复都不可用。宿主在加载/唤醒时会从日志重建生命周期，实测照写不会
 * 让日志不可加载，因此恢复 fail-open，只在首次缺失时告警一次。
 *
 * 残留风险（文档化）：agents 缺失时既无法检测 maintenance 相位、也无法推进
 * `lastTurn`；若宿主随后用旧游标开新 turn，可能出现重号。该风险在本机 profile
 * 下不可消除（没有可用 seam），只能观察日志告警。
 * @param {object} ctx 插件上下文
 * @param {object} session 目标会话
 * @param {{synthetic?:boolean}} win 窗口规划
 * @returns {boolean} agents 服务是否可见
 */
let agentsMissingWarned = false
let flushMissingWarned = false
function agentsServiceVisible(ctx, session, win) {
  if (!win || win.synthetic !== true) return true
  const agents = serviceOf(ctx, 'agents')
  if (!agents && !agentsMissingWarned) {
    agentsMissingWarned = true
    console.warn(
      '[message-ops] host agents service is not visible to this plugin; synthetic turns are written without advancing the host turn cursor',
    )
  }
  return !!agents
}

/**
 * 磁盘写前置闸：撕裂尾 / 完整帧内撕裂行 / 非 v4 一律拒绝。
 *
 * 撕裂尾后直接 append 会让新帧与残字节拼成非法帧界（宿主扫描器同样抛
 * `invalid frame magic`），整份日志从此不可加载；正确做法是让宿主打开一次
 * 会话完成修复，用户再重试。v3 的 system/message 必须带 plugin source，
 * 而我们的 source 形状按 v4 写，写一次就会让 v3 校验器拒绝整份日志。
 * @param {{header:object,tornTail:boolean,tornRecords:number,events:Array}} read 读盘结果
 * @param {string} logPath 会话日志路径（**只进日志**，不进响应体：0.57.0 error-surface
 *   起 409 文案不再带绝对路径 —— 同族的 `corrupt session log` 409 早就脱敏了，
 *   写闸文案不能成为唯一泄露绝对路径的 409）
 * @param {{sessionId?: unknown}} [context] 供 console.warn 归因（响应体不含 id/路径）
 */
function assertWritableSessionLog(read, logPath, context = {}) {
  // 增量日志索引的读结果（0.69.0）：没有事件数组可扫 —— 条目只在「完整的 v4、
  // 无撕裂尾/撕裂行、seq 从 0 稠密」的日志上建立，且每次增量合并都逐帧校验同性质
  //（decodeAppendedEvents / mergeEntry），写闸另两道「size 一致 + 尾部 max seq」
  // 校验在追加前照常执行（见 runDiskWrite 的 precheck）。
  if (read && read.indexed === true) return
  const raw = read && read.header ? read.header.version : undefined
  const report = message => console.warn('[message-ops] unwritable session log (' + logPath + '):', message)
  // 0.41.0（srv-audit D14）：旧实现只挡「整数且 ≠4」。header 无 version（旧单帧格式）
  // 或 version 是字符串 "4" 时会被放行，并按「v3 形状」写出 marker（正文进
  // message.content、无 opsMarker）—— 在 v4 宿主里会被当成系统提示注入模型。
  // 磁盘写只接受**明确的数值 v4**；其它一律 409 并给出修复指引。
  if (raw === undefined) {
    const message = 'this session log has no numeric format version; disk writes only support v4 — open the session once in the dsh host so it migrates, then retry'
    report(message)
    throw new OpsError(message, 409)
  }
  const version = Number.isSafeInteger(raw) ? raw : Number.NaN
  if (!Number.isSafeInteger(version) || version !== 4) {
    const message = `this session log is format v${version}; disk writes only support v4 (v3 requires a plugin source shape) — open the session once in the dsh host so it migrates, then retry`
    report(message)
    throw new OpsError(message, 409)
  }
  if (read && read.tornTail) {
    const message =
      'this session log has a torn tail (an interrupted write); open the session once in the dsh host so it repairs the log, then retry — no bytes were appended'
    report(message)
    throw new OpsError(message, 409)
  }
  if (read && read.tornRecords > 0) {
    const message = `this session log contains ${read.tornRecords} torn record(s) inside complete frames; open the session once in the dsh host so it repairs the log, then retry — no bytes were appended`
    report(message)
    throw new OpsError(message, 409)
  }
  // 0.58.0（xproc-lock）：seq 密度/唯一性闸。
  //
  // 撕裂尾之后两次写会各自基于同一份 max seq 合成同一段 seq：帧层全部完好
  // （tornTail/tornRecords 都是 0），但宿主 restore 在「重复 seq / seq 缺口」处
  // fail-closed —— 整份会话从此不可加载（探针实测 14/15）。插件自己的读侧看不
  // 出这类损伤，所以必须在**追加之前**用同一份已读入的 events 复查一次密度；
  // 不额外读盘（read.events 就是 runDiskWrite 已经在手的那一份）。
  // 判定在撕裂尾/撕裂行之后：半帧已按既有语义被读侧丢弃，不得把「读少一条」
  // 误判成缺口（test/corrupt-log-refuse-write.test.js 的 ④ 锁住这一点）。
  const violation = checkEventSeqDensity(read && read.events)
  if (violation.ok !== true) {
    const who = context.sessionId === undefined ? 'unknown session' : `session ${maskSessionId(context.sessionId)}`
    console.warn(
      `[message-ops] refused append to a corrupt session log (${who}) at ${logPath}: ${describeSeqViolation(violation)}`,
    )
    throw corruptSeqDensityError(violation)
  }
}

// ---------------------------------------------------------------------------
// 核心操作：HTTP 与 message_ops 工具共用（返回普通对象，失败抛 OpsError）
// ---------------------------------------------------------------------------

/**
 * 多 project slug 命中同一 id 时的静默 dirs[0] 是隐患（评审 P2）：显式报歧义。
 *
 * 0.57.0（error-surface）：文案不再拼 `dirs[].dir`（**绝对路径**，而且工具面会把
 * 它直接喂给模型）；与 `session-trash` 的同名判定共用 `ambiguousSessionError`
 * —— 同一原因不允许两套措辞。
 * @param {string} sessionId 会话 id
 * @returns {{dir: string, logPath: string}} 唯一命中的目录
 * @throws {OpsError} 404 不存在 / 409 歧义
 */
function pickSessionDir(sessionId) {
  const dirs = findSessionDirs(sessionId)
  if (dirs.length === 0) throw new OpsError('session log not found', 404)
  if (dirs.length > 1) throw ambiguousSessionError(dirs.length)
  return dirs[0]
}

/**
 * 把「live 面为什么没拿到」拼进 OpsError 消息（审计 §1.6 + §2.2）。
 *
 * 背景：0.5.6 排障期把原因拼进一个进程级诊断变量，但**全仓 0 个读取方** ——
 * 于是 404/409 只剩 `not visible on current surface` / `session is running`，
 * 排障者看不到「registry 是属性没读到、还是 get 双变体 miss、还是 retain 被拒」。
 * 现在原因随 `diag` 一路带到失败点，只拼在**错误消息**里：
 *   · 不改 status —— 路由层仍按 `err.status` 映射 HTTP，工具端仍按 message 渲染；
 *   · 成功路径不产生任何字符串（diag 只在失败路径被读取）；
 *   · 幂等 —— 同一条原因不会拼两遍（catch 里可能被重抛）。
 */
function withResolveDiag(err, diag) {
  const why = diag && diag.why
  if (!why || !(err instanceof OpsError)) return err
  if (err.message.indexOf(why) >= 0) return err
  return new OpsError(`${err.message} [resolve: ${why}]`, err.status)
}

// ---------------------------------------------------------------------------
// 文件派生缓存（P0-1）：mtime+size 失效 · 在途去重 · LRU 16
// ---------------------------------------------------------------------------
//
// GET /api/message-ops/messages 的成本约 95% 落在「只依赖日志文件」的那一段
// （zstd 解压 + JSON.parse + listMessages + computeShadowed + marker 恢复进度 +
// turn 边界）。实测最大会话（10.8MB / 1611 帧 / 15178 事件 / 5038 消息 / 19 marker）
// 单次 0.9~1.6s，且 3 并发 = 3 倍纯 CPU 打水漂（没有任何共享缓存）。
//
// 设计：
//  - key = logPath（append-only 日志，一个会话一份文件）。
//  - 失效 = 读取**之前** stat 拿 mtimeMs + size，与条目不符就重算。
//    读中被追加 → mtime/size 必然变化 → 下一次请求自动重算（自愈一个追加
//    周期）；revert/delete/restore 的 diskAppend 落盘后同样靠这一条自动失效，
//    写路径无需手动清缓存。
//  - 在途去重 = 条目里存的是 Promise：并发请求 stat 到同一份 mtime+size
//    时共享同一个 Promise（3 并发 → 1 次真实计算）。计算失败则删除条目，
//    **不缓存 rejection**（否则一次瞬时错误会粘到文件下次变化为止）。
//  - LRU 上限 16：Map 插入序即 LRU 序，命中 delete+set 提到队尾，超限删
//    队首。388 份日志成本高度集中在 top 1%，16 条足够。
//  - **绝不缓存 raw events**（实测 114MB/次的短命堆分配，388 会话不可控）。
//    缓存的是**派生结果**：header / messages / shadowed / turnEndSeq /
//    marker 进度 —— 量级 = 响应体（最大约 1.8MB）× 16，上限几十 MB。
//    0.25.0 追加的「消息全文索引」（seq → messageTextFull，见 buildDerived）
//    也属于派生结果：实测 9.1MB 会话派生常驻 2.68MB、索引 3633 行再加 0.37MB
//    （只索引 listMessages 的行；若改索引全量 events 文本会 +3.39MB → 6.07MB，
//    16 条 LRU 就是 54MB，不取）。
//  - 0.25.0 起 **searchCache 已并入本缓存**（原先是同一 key 的第二张表）：
//    opsSearch 的语料完全可由 messages + 同一份全文索引重建（实测 3633 行
//    重建 2.0ms），因此删掉整层重复实现。收益是双份：
//      · 第一次搜索不再**第二次全量读盘**（实测 809ms / 1 次读盘 → 4.8ms / 0 次）；
//      · 常驻内存反而下降（旧 dump 出的 search 语料 3633 行常驻 +3.64MB/条 × 8 条，
//        现在只有 0.37MB/条的全文索引 × 16 条）。
//    /messages 与 /search 现在共享同一条 mtimeMs+size 失效路径。
//
// **刻意不进缓存、每请求重算**（放进缓存就是 0.9.6 那类事故）：
//  - m.visible             ← 依赖 live.surface.nodes（live 会话的 surface 会变）。
//    陈旧的 visible 会让 /undo 的 lastRevertable() 挑到**不在 surface 上**的
//    seq → 服务端 409、回填错目标。判据语义见 opsList 里的 0.9.6 注释块。
//  - running/runningSource ← agents 注册表（status 随时在变）。
//  - visibleCount          ← 由 visible 派生，同上。
//  - m.shadowed            ← 判据恒为 computeShadowed（纯文件派生，与 live 无关，
//    0.9.6 起藏行判据就是它而不是 visible）；但**写在每请求的浅拷贝上**，
//    缓存对象本身永不被改写 —— 跨请求零串扰。
// 0.33.4（perf-audit #6）：16 → 48。顺序浏览 20 个会话时 16 会 0% 命中
// （每次 miss 都把自己下次要用的条目挤出去），48 覆盖一次翻页。
//
// 0.49.0（内存）：条目数上限之外再加**估算字节上限**。0.48.x 的 LRU 只按条数
// 淘汰 —— 48 条大会话全部驻留没有上界：28.2MB 日志的派生实测常驻 13.8MB（本版
// 修掉 snippet 的 cons 链后；修前 39.3MB），48 条就是 0.66~1.9GB 堆。字节上限
// 让「最近 N 条小会话 + 最近一条大会话」自然成立：小会话按条数上限走，大会话
// 按字节预算淘汰最久未用的条目。淘汰只影响下次是否重算（冷读），**不改变任何
// 对外结果**，因此不涉及语义；条目超预算时至少保留最近一条，避免单条大会话
// 每次请求都重读。
const DERIVED_CACHE_MAX = 48
const DERIVED_CACHE_MAX_BYTES = 96 * 1024 * 1024
const derivedCache = new Map() // logPath -> { mtimeMs, size, promise }
/**
 * 0.58.0（since 增量）：进程内游标水位表。
 *
 * 只存 `logPath → 最近 4 个 {since, 32 位前缀摘要}`，语义与取舍见 src/incremental.js
 * 的模块注释（核心：光有 seq 水位无法发现「回滚隐藏了旧行」，必须校验前缀摘要）。
 * 进程重启 / 条目被淘汰 → 带 since 的请求退回全量（安全方向，绝不输出错的前缀）。
 */
const cursorStore = new CursorStore()
/** derived 对象 → 估算驻留字节（与 derived 同生共死，不进 derived 字段）。 */
const derivedBytes = new WeakMap()
/**
 * derived 对象 → 搜索语料估算字节（`/search` 首次访问时才建，见 searchCorpusOf）。
 * 语料里的 `lower`（小写副本）是**额外**驻留的字符量，必须计入同一份缓存预算：
 * 否则 48 条大会话各搜一次就是「派生 14MB + 语料 10MB」× N，字节上限形同虚设。
 */
const derivedCorpusBytes = new WeakMap()

/** 缓存条目当前计入预算的估算字节（派生 + 搜索语料）。 */
function entryBytesOf(entry) {
  if (!entry || !entry.value) return 0
  return (derivedBytes.get(entry.value) || 0) + (derivedCorpusBytes.get(entry.value) || 0)
}

/**
 * derived 对象 → 估算驻留字节（**仅用于缓存淘汰，不进 derived 字段**）。
 *
 * 口径：字符串按 UTF-16 上限 2 字节/字符 + 固定开销估（V8 对纯拉丁文本实际
 * 1 字节/字符，故这是上界）；行对象按 160 字节、文本索引条目按 48 字节、遮蔽
 * 集合/回合表按 16/64 字节计。实测 28.2MB 日志（7572 行 / 950 万字符全文索引）
 * 的派生对象估算 24.2MB、`--expose-gc` 实测常驻 13.8MB —— 上界约 1.75 倍，
 * 对「防失控」这个用途足够保守，又不会把中等会话过早淘汰。
 * 只在缓存插入 / 写后增量接管时算一次（7572 行约 0.5ms），命中路径零成本。
 * @param {object} derived deriveFromEvents 的返回值
 * @param {Map<number,string>|undefined} texts 消息全文索引
 * @returns {number} 估算字节
 */
function estimateDerivedBytes(derived, texts) {
  let bytes = 256 // 对象壳 / header / turnEndSeq 对象
  const messages = Array.isArray(derived && derived.messages) ? derived.messages : []
  for (const row of messages) {
    bytes += 160
    for (const key of ['type', 'role', 'id', 'snippet', 'fullText', 'sourceKind']) {
      const value = row && row[key]
      if (typeof value === 'string') bytes += 16 + value.length * 2
    }
    if (row && row.range) bytes += 64
    if (row && Array.isArray(row.pendingTurns)) bytes += 48 * row.pendingTurns.length
  }
  if (texts instanceof Map) {
    for (const text of texts.values()) {
      bytes += 48
      if (typeof text === 'string') bytes += text.length * 2
    }
  }
  const shadowed = derived && derived.shadowed
  if (shadowed && typeof shadowed.size === 'number') bytes += shadowed.size * 16
  const editShadowed = derived && derived.editShadowed
  if (editShadowed && typeof editShadowed.size === 'number') bytes += editShadowed.size * 16
  const ownShadowed = derived && derived.ownShadowed
  if (ownShadowed && typeof ownShadowed.size === 'number') bytes += ownShadowed.size * 16
  const turns = derived && derived.turnEndSeq
  if (turns && typeof turns === 'object') bytes += Object.keys(turns).length * 64
  return bytes
}

/**
 * 淘汰派生缓存直到同时满足条数与字节上限；`pinKey` 对应的条目永不淘汰。
 *
 * 至少保留一条（即使它自己就超字节预算）：否则单个超大会话会在每次请求时
 * 被删掉重算，把「内存上限」变成「永久冷读」。
 * @param {string} [pinKey] 刚插入/刚命中的 logPath
 * @returns {void}
 */
function trimDerivedCache(pinKey) {
  let bytes = 0
  for (const entry of derivedCache.values()) {
    bytes += entryBytesOf(entry)
  }
  while ((derivedCache.size > DERIVED_CACHE_MAX || bytes > DERIVED_CACHE_MAX_BYTES) && derivedCache.size > 1) {
    let victim = null
    for (const entry of derivedCache.entries()) {
      if (entry[0] === pinKey) continue
      victim = entry
      break
    }
    if (!victim) break
    derivedCache.delete(victim[0])
    bytes -= entryBytesOf(victim[1])
  }
}

// ---------------------------------------------------------------------------
// 0.53.0 · 尾窗派生缓存（超大会话只读尾窗的重复解压）
// ---------------------------------------------------------------------------
//
// 背景：0.52.0 的只读尾窗（GET /messages 与 agent 工具 list，见 buildTailDerived）
// 每次请求都从日志尾部重读窗口 + 逐帧解压 + 派生。131MB 真实会话实测热态
// 0.56~0.76s / 单次 RSS 增量 68~70MB；agent 工具 list 与外部客户端会反复查询同一
// 会话，等于把同一份尾部窗口重复解压 N 次。尾窗结果只依赖「文件状态 × 窗口参数」，
// 是天然可缓存的。
//
// 为什么**不复用** derivedCache：那张表的条目身份是「全量派生」，key 只有
// logPath + mtime + size，没有「尾窗」维度。`config.maxLogBytes` 改大后同一文件会
// 切成全量派生；若把尾窗条目当成全量命中，响应会少行且没有 partial 标记。所以
// 这里另建一张小表，key 显式带上窗口参数。
//
// 设计：
//  - key = logPath | mtimeMs | size | 窗口参数 token。mtime+size 来自**本次请求**的
//    stat（derivedAndLive / opsSearch 在读盘闸处刚打过），窗口参数由
//    tailWindowKeyOf 归一化（framesPerYield 只影响让出粒度、不改变结果，不进 key）。
//  - 值 = { derived, tail }（与现算返回同形）。**不缓存 raw events**：4MB 窗口解压
//    后的事件数组是 30MB 级短命分配，缓存会把它变成常驻；尾窗派生本身只有几十行。
//  - 上限 = 2 条 + 估算字节 48MB（估算口径同 estimateDerivedBytes），超出按 LRU
//    淘汰最旧；至少保留一条（单个超大会话不能每次请求都冷读）。
//  - 文件一改（mtime 或 size 变）key 就不同 → 天然失效，写路径无需清缓存；
//    `setMaxLogBytes` 改上限不影响已缓存的尾窗结果（它只依赖文件 + 窗口参数）。
//  - 尾窗不可用（unavailable）与计算失败**不缓存**：negative caching 会改变 413
//    的可恢复性（放宽配置/追加日志后必须立刻重算）。
//  - **并发去重（single-flight）**：同一 key 的冷请求共享同一次「读窗口 + 解压 +
//    派生」。跟随者 await 领导者的 Promise（计入 inflightHits），不重复算、不重读盘；
//    失败时清掉在途条目（不粘住），下一次照常重算。
//  - 命中返回的 derived 与全量派生一样归缓存所有，调用方不得原地修改（opsList /
//    opsSearch 只在每请求副本上挂 visible/shadowed，见上方「刻意不进缓存」注释块）。
const TAIL_CACHE_MAX = 2
const TAIL_CACHE_MAX_BYTES = 48 * 1024 * 1024
/** key -> { derived, tail, bytes, ... }；Map 插入序 = LRU 序。 */
const tailCache = new Map()
/**
 * key -> 在途 Promise（single-flight）。只承载「同 key 的冷计算」：解析后交给
 * tailCache，失败后立刻删除（失败不粘住，否则一次瞬时读错会传给后续所有请求）。
 */
const tailInFlight = new Map()
const tailCacheCounters = { hits: 0, misses: 0, evictions: 0, inflightHits: 0, computes: 0 }
/** 测试/bench 钩子：false = 查找与登记都绕过缓存（用于「与现算逐字段对拍」）。 */
let __tailCacheEnabled = true

/**
 * 把 readSessionTail 的窗口参数归一化成缓存 key 的一段。
 * @param {object} [options] readSessionTail 选项（缺省 = 模块默认值）
 * @returns {string} 形如 `4194304:8388608:67108864:40`
 */
function tailWindowKeyOf(options) {
  const o = options || {}
  const pick = (value, fallback) => (Number.isFinite(value) ? value : fallback)
  return [
    pick(o.minWindowBytes, TAIL_WINDOW_MIN_BYTES),
    pick(o.targetWindowBytes, TAIL_WINDOW_BYTES),
    pick(o.maxWindowBytes, TAIL_WINDOW_MAX_BYTES),
    pick(o.minMessages, TAIL_WINDOW_MIN_MESSAGES),
  ].join(':')
}

/**
 * 尾窗缓存 key：文件身份（路径 + mtime + size）与窗口参数一起进 key。
 * @param {string} logPath 日志路径
 * @param {{mtimeMs:number, size:number}} st 本次请求读到的文件 stat
 * @param {string} windowKey tailWindowKeyOf 的结果
 * @returns {string}
 */
function tailCacheKeyOf(logPath, st, windowKey) {
  return logPath + '|' + st.mtimeMs + '|' + st.size + '|' + windowKey
}

/** 尾窗缓存当前计入预算的估算字节。 */
function tailCacheBytes() {
  let bytes = 0
  for (const entry of tailCache.values()) bytes += entry.bytes || 0
  return bytes
}

/**
 * 淘汰尾窗缓存直到同时满足条数与字节上限；`pinKey` 对应的条目永不淘汰。
 *
 * 至少保留一条（即使它自己就超字节预算）：否则单个超大会话每次请求都会被
 * 删掉重算，把「内存上限」变成「永久冷读」。只影响下次是否重算，不改变响应语义。
 * @param {string} [pinKey] 刚命中/刚插入的 key
 * @returns {void}
 */
function trimTailCache(pinKey) {
  while (tailCache.size > TAIL_CACHE_MAX || tailCacheBytes() > TAIL_CACHE_MAX_BYTES) {
    if (tailCache.size <= 1) break
    let victim = null
    for (const key of tailCache.keys()) {
      if (key === pinKey) continue
      victim = key
      break
    }
    if (victim === null) break
    tailCache.delete(victim)
    tailCacheCounters.evictions += 1
  }
}

/**
 * 尾窗缓存观测口（测试 / bench / 真机验证用，非公开 API）。
 *
 * 计数口径：`misses` = 真正发起计算的请求（single-flight 跟随者不算）；
 * `inflightHits` = 等待同 key 在途计算的请求；`computes` = 实际调用
 * readSessionTail 的次数（冷计算次数，含缓存被禁用时的现算）。
 * @returns {{enabled:boolean, entries:number, bytes:number, hits:number, misses:number,
 *   evictions:number, inflightHits:number, computes:number, inflight:number,
 *   maxEntries:number, maxBytes:number, items:Array<object>}}
 */
function tailCacheStats() {
  const items = []
  for (const entry of tailCache.values()) {
    items.push({
      logPath: entry.logPath,
      mtimeMs: entry.mtimeMs,
      size: entry.size,
      windowKey: entry.windowKey,
      bytes: entry.bytes || 0,
      messages: Array.isArray(entry.derived && entry.derived.messages) ? entry.derived.messages.length : 0,
    })
  }
  return {
    enabled: __tailCacheEnabled,
    entries: tailCache.size,
    bytes: tailCacheBytes(),
    hits: tailCacheCounters.hits,
    misses: tailCacheCounters.misses,
    evictions: tailCacheCounters.evictions,
    inflightHits: tailCacheCounters.inflightHits,
    computes: tailCacheCounters.computes,
    inflight: tailInFlight.size,
    maxEntries: TAIL_CACHE_MAX,
    maxBytes: TAIL_CACHE_MAX_BYTES,
    items,
  }
}


/**
 * derived 对象 → 消息全文索引（seq → messageTextFull）。
 *
 * ⚠️ 为什么是 WeakMap 而不是 derived 的字段、也不是第二张缓存表（0.25.0 取舍）：
 *  - **不能**做成 derived 的字段：`Object.keys(derived)` 是既有测试契约
 *    （test/derived-cache.test.js 断言它恰为 header/messages/shadowed/turnEndSeq），
 *    且文本索引是内部细节，绝不该出现在任何 HTTP 响应里。
 *  - **不能**再建一张按 logPath 的缓存表：两张表的 key 相同却各自 stat/失效，
 *    多一个「一边新一边旧」的窗口，且 0.25.0 已经把旧的 searchCache 并进来了
 *    （见上方缓存注释块）。
 *  - WeakMap 的生命周期与 derived 对象**严格同步**：缓存条目持 promise → derived
 *    对象；条目被 LRU 淘汰/失效后 derived 与索引一起可回收，没有额外驻留。
 */
const derivedTexts = new WeakMap() // derived -> Map<seq, string>
/**
 * derived 对象 → 日志内**最大事件 seq**（0.58.0 since 增量协议的 cursor 水位）。
 *
 * 与 derivedTexts 同一套理由：不能做成 derived 的字段（`Object.keys(derived)` 是
 * test/derived-cache.test.js 的契约），也不该出现在任何 HTTP 响应里（它是内部水位，
 * 响应只暴露 `cursor` 这一个投影）。WeakMap 保证与 derived 同生共死。
 */
const derivedMaxSeq = new WeakMap() // derived -> number

/**
 * 真实计算：读日志 → 消息列表 → 遮蔽集 → marker 恢复进度 → turn 边界。
 * 返回的对象归缓存所有，**调用方不得原地修改**（opsList 用浅拷贝后再挂
 * visible / shadowed 这两个每请求字段）。
 */
async function buildDerived(logPath) {
  // 大日志的逐帧解压走异步让出路径，避免阻塞 GUI 事件循环（评审 P1）。
  const { header, events, frameCount, partial } = await readSessionLog(logPath)
  // 0.40.4（srv-audit D22）：`partial`（>500 帧）此前计算了但无人消费 —— 大日志
  // （实测 26363 帧 / 137MB）用户看不到任何提示。这里随派生结果带出，由 GET 响应
  // 的 `frames`/`partial` 字段回给客户端。
  // ⚠️ 必须**原地扩展**同一个对象：`deriveFromEvents` 把文本索引登记在 WeakMap
  // （键就是返回对象），spread 出新对象会让每次请求都弱映射 miss → 重新读盘。
  const derived = deriveFromEvents(header, events)
  derived.frameCount = frameCount
  derived.partial = partial
  // 0.49.0（内存/重复计算）：**不再在这里预建增量状态**。预建要对全部 events 再跑
  // buildRestoreIndex + computeShadowed + turnBounds + 一次全量扫描（20k 事件实测
  // 45ms，且 100k 事件按 O(n) 涨），而它只服务于「本次读盘之后、本插件又写了一次」
  // 这一条路径 —— 写路径反向读盘时手里本来就有 events（runDiskWrite 的 read.events），
  // 首次 applyDerivedBatch 会就地建状态（见 adoptIncrementalCache 的 ctx.events）。
  // 也就是说预建只把 45ms 从「罕见的写后路径」搬到「每次冷读」，冷读是用户可见的
  // 热点，写路径本来就要全量读盘，45ms 在 19.5s 量级的读盘里不可见。
  // 失败语义不变：buildState 校验不通过仍抛 NotIncrementalError → 下一次 GET 全量重建。
  return derived
}

/**
 * 纯函数：事件数组 → 文件派生结果（消息 / 遮蔽集 / marker 进度 / turn 边界）。
 *
 * 0.35.0：从 buildDerived 拆出，供 live 会话复用 —— 写路径落盘后文件已变化，
 * 但宿主内存里的 `session.log` 是权威，直接派生可跳过 131MB 的 zstd 解压+JSON 解析
 * （实测 20–40s → 秒级）。
 * @param {object} header 会话头（live 可能缺字段，调用方补齐）
 * @param {Array} events 事件数组
 * @returns {{header:object, messages:Array, shadowed:Set<number>, ownShadowed:Set<number>, editShadowed:Set<number>, turnEndSeq:number}} 派生结果
 */
function deriveFromEvents(header, events) {
  const messages = listMessages(events)
  const { shadowed, ownShadowed, editShadowed } = computeShadowAttribution(events)
  // 0.8.0 按轮步进：为每个回撤/删除标记附恢复进度与"待恢复轮"。
  // 一次建 seq→text 索引，避免每标记全量扫文本（性能评审点）。
  // P3 惰性：无 marker 的会话（语料 388 份里 360+）整段跳过 —— 既不建
  // seqText 索引，也不扫一遍 events（seqText 为 null 时下面两处都短路：
  // 本循环直接跳过，marker 循环体也一次都不会执行）。
  const seqText = messages.some(m => m.marker === true) ? new Map() : null
  const restoreIndex = seqText ? buildRestoreIndex(events) : null
  // 0.27.0：一次折叠算出「已被后续回撤取代」的 marker（与 planRestore 的 409 闸同源）。
  // 0.49.0：复用 buildRestoreIndex 里已折好的 surface 节点表 —— 旧实现这里又
  // foldSurfaceNodes 全量扫一遍（20k 事件实测 +9.8ms，100k 合成事件 +74ms）。
  const superseded = seqText ? supersededMarkers(events, restoreIndex && restoreIndex.fold) : null
  for (const e of seqText ? events : []) {
    if (!e || typeof e.seq !== 'number') continue
    if (e.type !== 'user/message' && e.type !== 'assistant/message') continue
    // 0.10.2：**别把宿主注入行当恢复目标的预览文案**。
    // 实测 dock 展开后 44 行预览里出现 `<system-reminder> Updated instructio…`、
    // `Agent … sent a message`、`Background subagent … finished` —— 用户看到的
    // 「将恢复到这条」根本不是他写的话，直接加剧「不知道恢复到哪去」的困惑
    // （这条困惑正是 0.10.1 修 commit 生命周期的起因）。
    // `sourceKind === 'user'` 是一等字段，只放真实用户输入；assistant 全放（模型输出非注入）。
    if (e.type === 'user/message' && ((e.data || {}).source || {}).kind !== 'user') continue
    // 0.49.0（重复计算）：预览只需前 80 字符，旧实现对每条消息的**全文**跑
    // `trim().replace(/\s+/g,' ')` —— 28MB 夹具实测 171ms，且随文本长度线性涨。
    // collapsedSnippet 与 `replace(/\s+/g,' ').trim().slice(0,80)` 逐字符等价
    //（test/snippet-collapse.test.js 用旧实现做过 12000 组随机对拍），但凑满
    // 80 字符即停：同一夹具 171ms → 19ms。
    const t = messageText(e)
    if (t && t.trim()) seqText.set(e.seq, collapsedSnippet(t, 80))
  }
  // 0.9.1：**reverted** = opencode 语义「回撤边界及其后」。
  //
  // ⚠️ 不能用 `visible` 当隐藏判据 —— `visible` 是「是否在模型 surface 上」，
  // 而 tool/call / turn/* / model/* **根本不是 surface 节点**（SURFACE_TYPES 只有
  // system|user|developer|assistant/message 与 tool/result），它们永远 visible=false。
  // 照抄会把**所有**工���调用行永久藏掉（实测 3/3 全被误藏）。
  //
  // 正确口径：每个活跃回撤标记的 range.start 之后的全部 seq 都算已回撤
  // —— 这正是 opencode 的 `messages.slice(0, boundaryIndex)`（边界自己也不显示）。
  for (const m of messages) {
    if (!m || m.marker !== true) continue
    // 已被后续回撤取代 → dock 不再列出（恢复它等于绕过后来那次回撤）。
    if (superseded && superseded.has(m.seq)) m.superseded = true
    const prog = restoreProgressFromIndex(restoreIndex, m.seq)
    if (!prog) {
      m.restoreComplete = false
      m.pendingTurns = []
      continue
    }
    m.restoreComplete = prog.complete
    // 0.14.0（dock 目标修复）：把 marker 遮蔽的**区间**暴露出去。
    //
    // 旧实现让 dock 拿 `mk.seq`（marker **自己**的 seq）去调 /restore。而
    // opsRestore 的第一件事是 `planRestore(events, restoreSeq, ...)` —— 它要求
    // `restoreSeq` 本身是**带 replace 区间的那条 marker**，于是语义正确；
    // 但 dock 同时把 `mk.seq` 当"要恢复到哪"展示给用户、还在 pendingTurns 里
    // 用 `mk.seq` 拼 rowKey —— 一旦这一行代表的是"已提交过的旧 marker"或
    // 空内容的合成 marker，用户点下去就会把**另一条 marker 自己**遮蔽掉，
    // 产生一条新的、content 为空的 replace 记录（实测 seq 3424/3658/3689/
    // 3721/3746 全是这么来的）。
    //
    // 正向修法：range 是 marker 的语义本体（"我遮蔽了谁"），dock 只该用它。
    // 0.33.4（perf-audit #3）：用已建好的 restoreIndex.bySeq 查事件本体。
    // 旧实现每个 marker 都对全部事件做一次 find → O(markers × events) 二次方，
    // 实测 10 marker × 22k 事件 62ms、100 marker × 165k 事件 4–5s。
    const range = readReplaceOp((restoreIndex && restoreIndex.bySeq.get(m.seq)) || null)
    if (range) m.range = range
    m.pendingTurns = pendingRestoreTurnsFromIndex(restoreIndex, m.seq, prog).map(t => ({
      upTo: t.seqs[t.seqs.length - 1],
      count: t.seqs.length,
      // 0.10.2：轮起点常落在注入行上（system-reminder / 后台任务 / 子代理通知），
      // 直接拿它当预览会显示「恢复到 <system-reminder>…」。改为在**该轮的 seq 集合里**
      // 找第一条真实内容；一个都没有才退回 #seq（诚实显示序号，不编造文案）。
      preview: t.seqs.reduce((hit, seq) => (hit != null ? hit : seqText.has(seq) ? seqText.get(seq) : null), null) || '#' + t.turnSeq,
    }))
  }

  // ── 0.10.1 marker 的 commit 语义（对齐 opencode）──────────────────────────
  //
  // 用户实测反馈：「我把消息改完发出去了，恢复弹窗还在，我不知道它让我恢复到哪去」。
  // 根因是我们把「可撤销窗口」做成了常驻提示，而 opencode 不是这么设计的。
  //
  // opencode 的 session.revert 是**单个可清空字段**（不是 marker 列表）：
  //   packages/core/src/session/session.ts:165
  //     // Commit a staged revert only after preparation succeeds, before admitting new work.
  //     if (session.revert) yield* SessionRevert.commit(bus, session)
  //   → Session.prompt（用户发出下一条消息）时**自动 commit**
  //   → projector: DELETE WHERE seq >= boundary.seq + revert: null
  //   → UI affordance 消失（packages/app/.../use-session-commands.tsx:
  //      disabled: !revertMessageID() —— 它压根没有常驻弹窗，只有会灰掉的 undo/redo 命令）
  //   会 compact 时同样 commit（session.ts:251）。
  //
  // 我们是 append-only 日志，marker 落盘后永不消失 → 必须自己算「已提交」。
  // 判据 = marker 之后出现**真实用户输入**：
  //   source.kind === 'user'  是一等字段（全量实测 672 条），
  //   注入行各有独立 kind（tool-jobs / agent-instructions / runtime-context /
  //   subagent-settled / model-selection …），restore 重放副本是 plugin:@240xu/...，
  //   三者天然可分 —— **不需要再写一遍 injected 正则**。
  markCommitted(messages)

  // 0.9.4 撤掉 `revertFences` / `m.reverted`（离散区间塌缩成 seq>=min → 全藏）
  // 的复盘见 README「0.9.4 · 修「正文几乎空白」」。
  // 0.9.1：回合页脚/过程条的 node-key id 就是 turn 号，而它们**不是消息**，
  // 无法用「首个带 turn 字段的消息」定位（该 turn 内可能一条消息都没有，
  // 实测 turn 2 就映射不到）。这里直接给 turn/start 的 seq 映射表。
  const bounds = turnBounds(events)
  // 用 **turn/end 的 seq** 而不是 turn/start：回撤边界常落在某个 turn **内部**
  // （实测边界 seq 54 在 turn 2 的 [51..62] 之间）。用起始 seq 会漏判该回合的页脚，
  // 用结束 seq 则「边界之前完全在前」的回合自然落选。
  const turnEndSeq = {}
  for (const [turn, seq] of bounds.ends) turnEndSeq[turn] = seq
  for (const [turn, seq] of bounds.starts) if (!(turn in turnEndSeq)) turnEndSeq[turn] = seq
  // 0.12.0 分叉边界：给每条消息挂「它所在 turn 的 turn/start seq」。
  //
  // 为什么不能按 seq-1 切：实测 40 份语料里，真人输入的**前一个事件恒是同一 turn
  // 内的 system/message**（turn/start → agent/inbox/spliced → step/start →
  // system/message → user/message），按 seq-1 分叉会得到「turn/step 已开、
  // 但没有 user 消息」的悬空前缀 —— 引擎得补合成 closers，语义也不是用户想要的
  // 「这条之前」。
  // 正确边界 = turn/start 的**前一个**事件 seq（= turnStartSeq - 1）；
  // 首个 turn（seq 4）之前只有 seq 0..3 的会话头/permission 事件，也成立。
  const turnStartSeq = {}
  for (const [turn, seq] of bounds.starts) turnStartSeq[turn] = seq
  // ⚠️ 真人 `user/message` 事件**不带 `turn` 字段**（实测：data 里只有 id/source/message），
  // 它是否属于某轮由投影决定，不是日志里的事实。`system/message`/`assistant/message`
  // 才带 turn/step。所以不能只查 `m.turn` —— 必须扫一遍事件，用「当前开着的 turn」
  // 给每条消息定归属（user 消息恒落在 turn/start 之后、turn/end 之前）。
  const enclosingTurnStart = new Map() // message seq -> 所属 turn 的 turn/start seq
  let openTurnStart = null
  for (const e of events) {
    if (!e || typeof e.seq !== 'number') continue
    if (e.type === 'turn/start') {
      openTurnStart = e.seq
      continue
    }
    if (e.type === 'turn/end') {
      openTurnStart = null
      continue
    }
    // 0.72.0：`tool/call` 也要标所属轮。旧实现直接跳过它 → 工具行 `turnStartSeq`
    // 恒为 null，面板按轮分组时每个工具行都被当成「新的一轮」（实测截图里
    // Turn 127/126/125… 一行一轮的怪相）。工具调用显然在某一轮里，一并标注。
    if (
      e.type !== 'user/message' &&
      e.type !== 'assistant/message' &&
      e.type !== 'system/message' &&
      e.type !== 'tool/call'
    ) {
      continue
    }
    const ownTurn = e.data && e.data.turn
    const startSeq = Number.isSafeInteger(ownTurn) && turnStartSeq[ownTurn] != null ? turnStartSeq[ownTurn] : openTurnStart
    enclosingTurnStart.set(e.seq, startSeq ?? null)
  }
  for (const m of messages) {
    if (!m || typeof m.seq !== 'number') continue
    m.turnStartSeq = enclosingTurnStart.get(m.seq) ?? null
  }
  // ── 0.25.0 · 供 /text 与 /search 复用的「同一份」消息全文索引 ──────────────
  //
  // 实测取舍（样本 = 9.1MB / 12890 事件 / 3633 消息，见上方缓存注释块）：
  //  ① 索引**只覆盖 listMessages 的行**（user/assistant/system/developer +
  //     tool/call），3633 条、常驻 0.37MB、构建 p50 2.1ms。listMessages 恰好就是
  //     /text 的消费面（面板 pick / 铅笔编辑框都从这些行来），也恰好是
  //     /search 语料的全部行（旧 buildSearchCorpus 也遍历同一批 rows）。
  //     逐行取 messageTextFull，与旧 /text 的 `messageTextFull(ev)` 逐字一致
  //     （tool/call 恒为 ''，与旧行为相同）。
  //  ② **不索引非消息事件**（tool/result 最多 49930 字/条、1676 条共 1.5M 字符）：
  //     「整个 events 全量文本」变体实测常驻 +3.39MB（2.68 → 6.07MB），16 条 LRU
  //     就是 54MB 纯浪费；这些 seq 界面取不到（面板/编辑框只认消息行），
  //     真被请求时走下面的「未命中按需读盘」分支。
  //  ③ **不另建 search 语料表**：语料 = 本索引 + snippet 兜底，实测重建 2.0ms。
  //     旧 searchCache（同 key 的第二张表、常驻 +3.64MB/条 × 8）因此整个删除。
  const messageTexts = new Map() // seq -> 全文（仅 listMessages 行）
  const rowSeqs = new Set()
  for (const m of messages) if (m && typeof m.seq === 'number') rowSeqs.add(m.seq)
  for (const e of events) {
    if (!e || typeof e.seq !== 'number' || !rowSeqs.has(e.seq)) continue
    messageTexts.set(e.seq, messageTextFull(e))
  }
  // 0.43.0（srv-audit D24）：宿主把「会话标题」落成 `session/title` 事件并由投影折叠
  // 最后一条（dsh-session-title：`events.findLast(type==='session/title')`）。
  // 插件此前只认投影行/header/首条用户消息 —— 未打开过的会话标题会与侧栏不一致。
  // 这里在已有遍历成本内折叠，零额外读盘。
  let sessionTitle = null
  for (const e of events) {
    if (e && e.type === 'session/title' && e.data && typeof e.data.title === 'string' && e.data.title.trim()) {
      sessionTitle = e.data.title.trim()
    }
  }
  const derived = { header, messages, shadowed, ownShadowed, editShadowed, turnEndSeq, sessionTitle }
  derivedTexts.set(derived, messageTexts)
  // 0.58.0（since 增量）：日志内最大事件 seq。**单独一趟**而不是塞进上面任一遍：
  // 那几遍都是「按类型/按行」的过滤循环，把水位折进去会让「漏一种事件类型」
  // 这种错误变成静默的（cursor 停在旧的 seq 上，客户端反复取同一段）。
  // 12k 事件实测 <0.2ms，相对同一请求的 JSON.stringify / 网络成本可忽略。
  let maxSeq = -1
  for (const event of events) {
    if (event && Number.isSafeInteger(event.seq) && event.seq > maxSeq) maxSeq = event.seq
  }
  derivedMaxSeq.set(derived, maxSeq)
  return derived
}

// 0.35.0：live 会话的派生结果按「事件数组引用 + 长度」缓存。宿主 append 会让
// 长度变化，自动重算；surface replace 也追加事件，因此长度是足够的失效信号。
const liveDerivedCache = new WeakMap() // events -> { length, derived }

/**
 * 从宿主内存事件派生（不读盘）。
 * @param {object} live 宿主会话
 * @param {Array} events live 事件数组
 * @param {string} sessionId 会话 id（header 缺 id 时兜底）
 * @returns {object} 派生结果
 */
function deriveFromLive(live, events, sessionId) {
  const cached = liveDerivedCache.get(events)
  if (cached && cached.length === events.length) return cached.derived
  const length = events.length
  const liveHeader = (live && live.header) || {}
  const header = {
    ...liveHeader,
    id: liveHeader.id || sessionId,
    createdAt: typeof liveHeader.createdAt === 'number' ? liveHeader.createdAt : 0,
  }
  const derived = deriveFromEvents(header, events)
  liveDerivedCache.set(events, { length, derived })
  return derived
}

/**
 * 取派生结果：live 有内存事件时优先（跳过读盘），否则走文件缓存。
 * @param {object|undefined} ctx 插件上下文（无 sessions 服务时为 undefined）
 * @param {string} sessionId 会话 id
 * @param {string} logPath 日志路径
 * @param {{tailWindow?:boolean, tailWindowOptions?:object}} [options]
 *   `tailWindow` 只由 GET /messages 传：超大会话的**磁盘路径**降级为只读尾窗。
 * @returns {Promise<{derived:object, live:object|null, derivedFrom:string, tail?:object}>}
 *   派生结果、live 会话、来源标记（live/disk/disk-tail）与尾窗元数据
 */
/**
 * 只探测「宿主是否持有该会话的事件本体」，**不读盘**。
 *
 * 用途：`/search` 的尾窗降级必须先判 live，避免「同一会话列表完整、搜索说日志过大」的
 * 入口漂移；而 `derivedAndLive` 在没有 live 时会落到磁盘分支并抛 413，不能拿来做探测。
 * @param {object} ctx 插件 ctx
 * @param {string} sessionId 目标会话
 * @returns {{session: object, events: Array}|null} live 事件；没有则 null
 */
function liveEventsOf(ctx, sessionId) {
  const live = ctx ? resolveSession(ctx, sessionId) : null
  if (!live) return null
  const events = sessionLogOf(live)
  if (!Array.isArray(events) || events.length === 0) return null
  return { session: live, events }
}

async function derivedAndLive(ctx, sessionId, logPath, options = {}) {
  const live = ctx ? resolveSession(ctx, sessionId) : null
  const events = live ? sessionLogOf(live) : null
  if (Array.isArray(events) && events.length > 0) {
    // 0.42.2（ui-0404 观察）：live 派生不读盘，因此没有 frameCount —— 响应里
    // `frames` 缺失会让调用方误以为是契约不一致。用 `derivedFrom` 显式说明来源。
    return { derived: deriveFromLive(live, events, sessionId), live, derivedFrom: 'live' }
  }
  // 0.52.0：超大会话的只读降级**只作用于磁盘路径**。会话被宿主加载进内存时
  // `live` 事件是权威且便宜（宿主已付过读盘成本），不套尾窗；只有「宿主没有
  // 该会话、必须自己读盘」的那条路径才会撞上 maxLogBytes 闸。
  if (options.tailWindow === true) {
    const st = await statSessionLog(logPath)
    if (st.size > __maxLogBytes) {
      const { derived, tail } = await buildTailDerived(logPath, st, options.tailWindowOptions)
      return { derived, live, derivedFrom: 'disk-tail', tail }
    }
  }
  return { derived: await loadDerived(logPath), live, derivedFrom: 'disk' }
}

/**
 * 取文件派生结果（带缓存）。见上方「文件派生缓存」注释块：stat 在读取**前**
 * 打，mtimeMs+size 不符即重算；同 key 的在途请求共享同一个 Promise。
 */
async function loadDerived(logPath) {
  const st = await statSessionLog(logPath)
  assertLogSizeWithinLimit(st.size)
  const hit = derivedCache.get(logPath)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    derivedCache.delete(logPath)
    derivedCache.set(logPath, hit) // LRU touch（Map 插入序 = LRU 序）
    return hit.promise
  }
  const entry = { mtimeMs: st.mtimeMs, size: st.size, promise: null, value: null }
  entry.promise = buildDerived(logPath).then(derived => {
    entry.value = derived
    // 0.49.0：派生对象解析完才知道字节估算（估算要读 rows/texts），这里登记并按
    // 「条数 + 估算字节」双重上限裁剪；`loadDerived` 自身是最新条目，pin 住不裁。
    derivedBytes.set(derived, estimateDerivedBytes(derived, derivedTexts.get(derived)))
    trimDerivedCache(logPath)
    return derived
  })
  derivedCache.delete(logPath)
  derivedCache.set(logPath, entry)
  // 在途条目没有 value（字节按 0 计）：插入时只裁剪已解析的旧条目，保证条数上限
  // 在并发冷读时也不会被突破。
  trimDerivedCache(logPath)
  // 失败不粘住：读错/半截文件只影响本次，下次 stat 仍会重试。
  entry.promise.catch(() => {
    if (derivedCache.get(logPath) === entry) derivedCache.delete(logPath)
  })
  return entry.promise
}

/**
 * 超大会话的统一 413（0.51.0 文案一字不变）。
 *
 * 0.52.0 起读路径（GET /messages）在磁盘派生时降级为尾窗；写路径与「尾窗也无法
 * 建立」（例如整份日志就是一个大于窗口上限的单帧）仍用这条标准文案。
 * @param {number} size 压缩后字节数
 * @returns {OpsError} status=413 的错误
 */
function tooLargeLogError(size) {
  const mb = n => (n / 1048576).toFixed(1) + 'MB'
  return new OpsError(
    `session log too large to load safely (${mb(size)} compressed, limit ${mb(__maxLogBytes)}): ` +
      'raising config.maxLogBytes may freeze the host for tens of seconds — prefer compacting or exporting the session first',
    413,
  )
}

/**
 * 超大会话的同一道大小闸（0.51.0 语义）：超限即 413，不读盘。
 * @param {number} size 压缩后字节数
 * @returns {void}
 * @throws {OpsError} 413
 */
function assertLogSizeWithinLimit(size) {
  if (size > __maxLogBytes) throw tooLargeLogError(size)
}

/**
 * 尾窗派生失败的兜底（契约：**必须不抛**）。
 *
 * 尾窗只有一段语料，缺上下文时 `computeShadowed`（replace 区间超 MAX_SPAN）与
 * marker 进度推导可能抛错。这时降级成「只列尾部原始消息行」（seq/type/role/
 * snippet）：遮蔽集按空集处理（窗口外的 replace 本来就看不到），恢复进度字段
 * 留给客户端按默认值处理。尾部窗口本来就不能当全量语料，宁可给出可读的行，
 * 也不能让用户连最近消息都看不到。
 *
 * P2-5（0.80.2）：fallback 派生带 `degraded: true`。它没有文本索引（/search 只能搜
 * 160 字 snippet）且遮蔽集按空集处理，/search 必须据此标 partial 而不能伪装成全量搜索。
 * @param {object} header 会话头
 * @param {Array} events 尾窗事件
 * @returns {object} 与 deriveFromEvents 同形的派生结果（shadowed 为空集）
 */
function deriveTailFallback(header, events) {
  let messages
  try {
    messages = listMessages(events)
  } catch {
    messages = rawTailRows(events)
  }
  markCommitted(messages)
  const bounds = turnBounds(events)
  const turnEndSeq = {}
  for (const [turn, seq] of bounds.ends) turnEndSeq[turn] = seq
  for (const [turn, seq] of bounds.starts) if (!(turn in turnEndSeq)) turnEndSeq[turn] = seq
  return {
    header,
    messages,
    shadowed: new Set(),
    ownShadowed: new Set(),
    editShadowed: new Set(),
    turnEndSeq,
    sessionTitle: null,
    degraded: true,
  }
}

/** 极端兜底：逐事件手抠最小消息行（listMessages 本身不可用时的最后一条路）。 */
function rawTailRows(events) {
  const types = new Set(['user/message', 'assistant/message', 'system/message', 'developer/message', 'tool/call'])
  const rows = []
  for (const e of events) {
    if (!e || typeof e.seq !== 'number' || !types.has(e.type)) continue
    const msg = e.data && e.data.message
    const role =
      (msg && msg.role) ||
      (e.type === 'user/message'
        ? 'user'
        : e.type === 'assistant/message'
          ? 'assistant'
          : e.type === 'developer/message'
            ? 'developer'
            : e.type === 'tool/call'
              ? 'tool'
              : 'system')
    let snippet = ''
    try {
      snippet = collapsedSnippet(messageText(e), 160)
    } catch {
      /* 坏事件：宁可空摘要也不让整条降级路径抛 */
    }
    rows.push({ seq: e.seq, type: e.type, role, snippet, time: e.time ?? null, marker: false })
  }
  return rows
}

/**
 * 尾窗派生（0.52.0 只读降级）：只读 GET /messages 在超大会话磁盘路径上的实现。
 *
 * 与 loadDerived 的区别：
 *  - 只读尾部有界窗口（readSessionTail），不把整份日志读进内存；
 *  - 派生异常**不抛**：降级为尾部原始消息行（见 deriveTailFallback）；
 *  - **不进 derivedCache**：那张表的条目身份是全量派生（配置改大后会被误当成
 *    全量复用）；尾窗结果进独立的 **tailCache**（0.53.0，key 带文件 mtime+size 与
 *    窗口参数，见上方「尾窗派生缓存」注释块）。
 *
 * 命中缓存时返回的 `derived` 与现算结果**逐字段一致**（同一文件 + 同一窗口参数），
 * 只是跳过重读/解压；缓存条目本身归缓存所有，调用方不得原地修改。
 * @param {string} logPath 日志路径
 * @param {{size:number, mtimeMs:number}} st 本次请求读前 stat（用于 413 文案、判定与
 *   缓存 key）
 * @param {object} [tailWindowOptions] 尾窗参数（测试用小窗口注入）
 * @returns {Promise<{derived:object, tail:{windowBytes:number, fromSeq:number|null, complete:boolean, tornTail:boolean}}>}
 */
async function buildTailDerived(logPath, st, tailWindowOptions) {
  const windowKey = tailWindowKeyOf(tailWindowOptions)
  let cacheKey = null
  const lookup = __tailCacheEnabled && Number.isFinite(st && st.mtimeMs) && Number.isFinite(st && st.size)
  if (lookup) {
    cacheKey = tailCacheKeyOf(logPath, st, windowKey)
    const hit = tailCache.get(cacheKey)
    if (hit) {
      // LRU touch：Map 插入序 = LRU 序。
      tailCache.delete(cacheKey)
      tailCache.set(cacheKey, hit)
      tailCacheCounters.hits += 1
      return { derived: hit.derived, tail: hit.tail }
    }
    // single-flight：同 key 的第二个冷请求只等领导者的结果，不再读一遍窗口。
    // 跟随者拿到的是同一个 value 对象（与命中缓存共享 derived 同语义：调用方不得原地修改）。
    const pending = tailInFlight.get(cacheKey)
    if (pending) {
      tailCacheCounters.inflightHits += 1
      return pending
    }
    tailCacheCounters.misses += 1
  }
  const compute = computeTailDerived(logPath, st, tailWindowOptions, cacheKey, windowKey)
  // 绕过缓存（测试对拍 / bench）时不登记在途：语义是「每次都现算」。
  if (!cacheKey) return compute
  tailInFlight.set(cacheKey, compute)
  try {
    return await compute
  } finally {
    // 成功：tailCache 已接管；失败：不粘住，下一次照常重算。
    if (tailInFlight.get(cacheKey) === compute) tailInFlight.delete(cacheKey)
  }
}

/**
 * 尾窗冷计算本体（读窗口 → 派生 → 按需登记 tailCache）。
 *
 * 只由 buildTailDerived 调用：缓存在位时同一 key 同时只有一个实例在跑
 * （single-flight），本函数不负责在途登记，失败也不写负缓存。
 * @param {string} logPath 日志路径
 * @param {{size:number, mtimeMs:number}} st 读前 stat（413 文案与缓存 key）
 * @param {object} [tailWindowOptions] 尾窗参数
 * @param {string|null} cacheKey 尾窗缓存 key（null = 不登记，每次现算）
 * @param {string} windowKey 归一化窗口参数（写进缓存条目供观测）
 * @returns {Promise<{derived:object, tail:object}>} 尾窗派生与元数据
 */
async function computeTailDerived(logPath, st, tailWindowOptions, cacheKey, windowKey) {
  tailCacheCounters.computes += 1
  const tail = await readSessionTail(logPath, tailWindowOptions)
  if (tail.unavailable) throw tooLargeLogError(st.size)
  let derived
  try {
    derived = deriveFromEvents(tail.header, tail.events)
  } catch (err) {
    console.warn('[message-ops] tail derive failed; degrading to raw tail rows:', err && err.message)
    derived = deriveTailFallback(tail.header, tail.events)
  }
  derived.frameCount = tail.frames
  const value = {
    derived,
    tail: { windowBytes: tail.windowBytes, fromSeq: tail.fromSeq, complete: tail.complete, tornTail: tail.tornTail },
  }
  if (cacheKey) {
    try {
      // 只在「读完文件状态仍等于 key 里的 stat」时登记：读到一半被追加的窗口
      // 不写进缓存（否则会以旧 key 存一份更新的内容，舍入语义不可核对）。
      const after = await statFile(logPath)
      if (after.mtimeMs === st.mtimeMs && after.size === st.size) {
        const entry = {
          derived,
          tail: value.tail,
          bytes: estimateDerivedBytes(derived, derivedTexts.get(derived)) + 256,
          logPath,
          mtimeMs: st.mtimeMs,
          size: st.size,
          windowKey,
        }
        tailCache.delete(cacheKey)
        tailCache.set(cacheKey, entry)
        trimTailCache(cacheKey)
      }
    } catch {
      // 登记失败只影响下一次是否重算；本次响应照常返回，不改变任何对外字段。
    }
  }
  return value
}

/**
 * 从**派生行**算「首条用户消息」标题（0.49.1，fs 去重）。
 *
 * 与 `session-trash.firstUserTitle` 同口径：跳过非 `user/message`、跳过注入行
 *（`sourceKind !== 'user'`）、跳过恢复重放副本，取 `fullText`（user 行必带）优先、
 * `snippet` 兜底，折叠空白后取前 40 字符。区别只是**不再读盘** —— opsList 手里
 * 已有全量派生，旧实现要为此再 `readFileSync` 整份日志（137MB 会话等于为取个标题
 * 再读 137MB）。
 * @param {Array} messages 派生消息行
 * @returns {string|null} 标题候选
 */
function firstUserTitleFromRows(messages) {
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.type !== 'user/message' || m.sourceKind !== 'user' || m.replayed === true) continue
    const text = typeof m.fullText === 'string' && m.fullText.trim() ? m.fullText : m.snippet
    const clean = String(text || '').replace(/\s+/g, ' ').trim()
    if (clean) return clean.slice(0, 40)
  }
  return null
}

async function opsList(targetCtx, sessionId, opts = {}) {
  if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId', 400)
  const compact = opts && opts.compact === true
  const { dir, logPath } = pickSessionDir(sessionId)
  // 文件派生段（读日志 → 消息 → 遮蔽集 → marker 进度 → turn 边界）走缓存：
  // key = logPath、失效看读前 stat 的 mtimeMs+size，见 loadDerived 注释。
  // 0.52.0：`tailWindow` 只由 GET /messages 传 —— 超大会话磁盘路径降级成尾窗；
  // /search、/text、agent 工具 list 不传 → 仍走 loadDerived 的 413。
  const { derived, live, derivedFrom, tail } = await derivedAndLive(targetCtx, sessionId, logPath, opts)
  const { header, messages: baseMessages, shadowed, turnEndSeq } = derived
  const ownShadowed = derived.ownShadowed instanceof Set ? derived.ownShadowed : new Set()
  const editShadowed = derived.editShadowed instanceof Set ? derived.editShadowed : new Set()
  // 每请求**浅拷贝**一份再挂 per-request 字段：缓存对象永不被改写，
  // 并发请求之间零串扰（浅拷 3633 个小对象实测 0.56ms / 请求）。
  //
  // 0.25.0 评估结论：**保留浅拷，不做「只投影 compact 需要的字段」的特化**。
  //   · 实测省下的量级 = 0.56ms（浅拷）→ 0.12ms（零浅拷 + 投影内联算），
  //     即约 0.4ms；而响应里 `JSON.stringify` 本身 9.9ms、网络/渲染是几十 ms。
  //   · 代价却是**两套行语义**：full 视图仍要浅拷（它返回整行 + visible/shadowed），
  //     compact 视图若改成「零浅拷」就多一条「不得再改行」的隐式约束；任何未来
  //     往 per-request 行上挂字段的改动都会静默只对 full 生效。这个风险 > 0.4ms。
  //   · 可选的微优化（已评估、不采纳）：把 `{...m}` 换成 `Object.assign({}, m)` 或
  //     预建模板 —— V8 上差异在噪声内（实测 0.5~0.6ms 区间抖动）。
  const messages = baseMessages.map(m => ({ ...m }))
  // R2 根治：磁盘派生可能还停在落盘批窗之前，用 live.log 补算 committed。
  // 必须在 messages 浅拷贝之后（绝不改写 derivedCache 里的对象）。
  applyLiveCommitted(messages, live)
  const visibleNodes = live && live.surface && Array.isArray(live.surface.nodes) ? new Set(live.surface.nodes) : null
  let visibleCount = 0
  let shadowedCount = 0
  let editShadowedCount = 0
  let hostShadowedCount = 0
  let markerCount = 0
  for (const m of messages) {
    m.visible = visibleNodes ? visibleNodes.has(m.seq) : !shadowed.has(m.seq)
    // 0.9.6：**shadowed 与 visible 是两套语义，不能混用。**
    //
    // visible = 「是否在**模型 surface** 上」—— 两条路径还不一致：
    //   live     → live.surface.nodes（tool/call 根本不是 surface 节点 → 恒 false）
    //   fallback → !computeShadowed(seq)
    // 拿它做 transcript 藏行判据会把整页工具行全藏（实测 157 行藏 152 行）。
    //
    // shadowed = 「是否落在任一 replace 区间内」—— 这才是「回滚掉的东西」，
    // 且**与会话是否活跃无关**，恒由 computeShadowed(events) 算出。
    // transcript 藏行必须用它；visible 只留给「可回滚目标」（lastRevertable）。
    m.shadowed = shadowed.has(m.seq)
    m.editShadowed = editShadowed.has(m.seq)
    // 0.80.1：edit 优先且与 own 互斥；未归 edit/own 的其余 replace 遮蔽即宿主压缩/重写。
    m.ownShadowed = !m.editShadowed && ownShadowed.has(m.seq)
    if (m.visible) visibleCount++
    // 0.80.1：shadowedCount 只计本插件回滚/删除（own）；edit 与宿主压缩各自单列。
    if (m.ownShadowed) shadowedCount++
    if (m.editShadowed) editShadowedCount++
    if (m.shadowed && !m.editShadowed && !m.ownShadowed) hostShadowedCount++
    if (m.marker === true) markerCount++
  }

  // ── 0.58.0（since 增量）：水位、前缀摘要与「能不能只发新增行」 ────────────────
  //
  // cursor = 本次派生看到的最大事件 seq（**含**非消息事件）。用「最后一条消息的
  // seq」当水位会让「只追加了 turn/end」的会话每次重新请求同一段；用日志水位则
  // 天然单调推进。协议与失效判据见 src/incremental.js 模块注释。
  //
  // 尾窗降级（disk-tail）**不发行游标**：窗口内的遮蔽集不完整，把增量叠到
  // 客户端既有的（完整窗口）列表上会把「窗口外不可见」当成事实。
  // `derived.partial`（>500 帧）只是「派生省了内存」，内容是完整的 —— 游标照发。
  const since = Number.isSafeInteger(opts && opts.since) ? opts.since : null
  const maxSeq = derivedMaxSeq.get(derived)
  // 0.80.2（P2-8）：空事件日志的 maxSeq 是 -1；cursor=-1 会被客户端当作 since
  // 回传，而 parseSinceParam 拒绝负数（400），游标永远不可用。空事件时回 null。
  let cursor = !tail && Number.isSafeInteger(maxSeq) && maxSeq >= 0 ? maxSeq : null
  let incremental = false
  let digests = null
  if (cursor !== null) {
    // 单趟算两个水位：客户端给的 since 与新 cursor（同一份行集，不扫两遍）。
    digests =
      since !== null && since <= cursor ? digestPrefixes(messages, header, [since, cursor]) : digestPrefixes(messages, header, [cursor])
    // 行序不可信（宿主重写日志把事件打乱）→ 摘要无意义，不发行游标。
    if (digests === null) cursor = null
  }
  if (cursor !== null) {
    if (since !== null && since <= cursor) {
      const prefix = digests.get(since)
      // 前缀摘要必须与「上次发这个 cursor 时」逐位一致，才说明客户端手里那份前缀
      // 没被 revert/delete/restore/compact 改过。查不到（进程重启、LRU 淘汰、
      // 别的会话的游标）一律按不可验证处理 → 全量。
      incremental = typeof prefix === 'string' && cursorStore.verify(logPath, since, prefix)
    }
    const next = digests.get(cursor)
    // 全量与增量都要登记新水位：客户端下一次会拿新 cursor 来请求。
    if (typeof next === 'string') cursorStore.remember(logPath, cursor, next)
  }

  const visibleMessages = compact
    ? messages.map(m => ({
        seq: m.seq,
        role: m.role,
        snippet: m.snippet,
        time: m.time,
        visible: m.visible,
        shadowed: m.shadowed,
        editShadowed: m.editShadowed === true,
        ownShadowed: m.ownShadowed === true,
        // 0.12.0：分叉要按**轮**切，不能按 seq-1 切（见 buildDerived 的注释）。
        // 客户端据此算 fork 边界 = turnStartSeq - 1。只带这一个字段：turn/step
        // 属于「重」字段，面板的虚拟行用不到（详见 compact 的取舍）。
        turnStartSeq: m.turnStartSeq ?? null,
        // 0.14.0（dock 目标修复）：客户端必须能识别「这行是 marker」并拿到它
        // 遮蔽的区间。旧 compact 只给 role/snippet，于是 dock 只能拿 marker
        // **自己的** seq 当恢复目标、也只能拿 marker 自己的文案当预览 ——
        // 用户看到「#3417 · [消息回滚] 已回滚到 seq 3410…」，点恢复又把 marker
        // 自己遮蔽一次（实测 5 条空 replace）。
        // 0.15.0：必须带 id —— 客户端用 `<kindLen>:<kind><id>` 拼 data-chat-node-key
        // 反查 seq（seqOfNodeKey）。developer/message（工具清单变更）的遮蔽同步
        // 全靠这条链：没有 id → byMessageId 查不到 → 调用方「保持可见」→
        // 宿主那行「+49 tools」在回滚后照样显示。
        id: m.id ?? null,
        marker: m.marker === true,
        editMarker: m.editMarker === true,
        range: m.range ?? null,
        // 0.14.0：dock 的 activeMarkers 判据就是这两个字段 —— 不投影出去，
        // 客户端拿到 undefined 会把**已恢复完毕**的 marker 继续列在待恢复列表里。
        restoreComplete: m.restoreComplete === true,
        committed: m.committed === true,
        // 0.27.0：已被后续回撤取代的 marker —— dock 必须隐藏（同 planRestore 的 409 闸）
        superseded: m.superseded === true,
        // 0.49.0：恢复重放出的副本（`source.replayedFrom` 原消息 seq）。它在 surface 上、
        // 是合法回滚目标（planRevert 只要求 seq 在 surface），但面板需要能把它与真人
        // 这次发言区分开（例如标注「恢复副本」）。全量视图早已带这两个字段，compact
        // 之前漏投影 → 面板拿不到。
        replayed: m.replayed === true,
        replayedFrom: Number.isSafeInteger(m.replayedFrom) ? m.replayedFrom : null,
      }))
    : messages

  let logBytes = -1
  try {
    logBytes = statSync(logPath).size
  } catch {
    // 日志刚被删/无权限：不阻断 /messages，客户端退回默认超时
  }
  return {
    ok: true,
    session: {
      id: header.id,
      createdAt: header.createdAt,
      parentSession: header.parentSession ?? null,
      confirmTitle:
        resolveSessionTitle(targetCtx, sessionId, {
          eventTitle: derived.sessionTitle,
          dir,
          logPath,
          firstUserTitle: firstUserTitleFromRows(derived.messages),
        }) || header.id,
    },
    running: isRunning(targetCtx, sessionId),
    runningSource: __runningSource,
    total: messages.length,
    visibleCount,
    shadowedCount,
    editShadowedCount,
    hostShadowedCount,
    markerCount,
    turnEndSeq,
    // 0.58.0（since 增量）：`full:true` 表示 messages 是**全量**（客户端整表替换）；
    // 缺省表示「增量包」——只含 seq > since 的行。`cursor` 恒存在：数字 = 可作下次
    // since 的日志水位；null = 本次派生不可增量续传（尾窗降级），客户端应丢弃旧游标。
    messages: incremental ? visibleMessages.filter(m => m.seq > since) : visibleMessages,
    ...(incremental ? {} : { full: true }),
    cursor,
    // 0.40.4（srv-audit D22）：大日志读取规模（>500 帧 partial=true），供客户端提示。
    // `frames` 只在磁盘派生时可算（live 派生不读盘）；`derivedFrom` 显式说明来源。
    derivedFrom,
    ...(Number.isSafeInteger(derived.frameCount) ? { frames: derived.frameCount } : {}),
    // 0.68.3（写超时自适应）：把日志大小带给客户端 —— 写操作的超时按它放大
    // （30MB 日志提交实测 ≈2.3s，固定 15s 在更大日志上会「超时但其实已写成功」，
    // 用户再点一次就变成重复写）。stat 很便宜（已在磁盘路径里算过）。
    ...(Number.isSafeInteger(logBytes) && logBytes >= 0 ? { logBytes } : {}),
    // 0.52.0：尾窗响应的降级标记（客户端据此显示「只读：会话过大，仅显示最近 N 条」）。
    // `partialReason` 是固定字符串契约；普通会话（含 >500 帧的 partial）不出现它。
    ...(tail
      ? {
          partial: true,
          partialReason: 'log-too-large',
          partialWindowBytes: tail.windowBytes,
          partialFromSeq: tail.fromSeq ?? null,
        }
      : derived.partial === true
        ? { partial: true }
        : {}),
  }
}

// ---------------------------------------------------------------------------
// Per-session search (full text, beyond the 160-char snippet)
// ---------------------------------------------------------------------------
// 0.25.0：**不再有第二张 searchCache**。旧实现自带 SEARCH_CACHE_MAX=8 的
// logPath/mtimeMs/size 表，与 derivedCache key 完全相同却互不复用 —— 后果是
// 「先 /messages 再 /search」必然为同一份文件**再读一遍盘**（9.1MB 会话实测
// 540ms 纯重复成本），而两张表各自失效还多一个「一边新一边旧」的窗口。
// 现在语料由 loadDerived 的派生结果重建（实测 3633 行 2.0ms），共享同一条
// mtimeMs+size 失效路径与 LRU 16；常驻内存同时下降（旧的语料副本 +3.64MB/条，
// 现在只有 0.37MB/条的 messageTexts）。

/** derived 的 messages → 可搜索语料（文本优先取 messageTexts，缺失退回 snippet）。 */
// 0.33.12（perf-audit #5）：语料只依赖 derived（shadowed 是该文件的纯派生），
// 缓存到 WeakMap 后 /search 不再每次重建 + 逐行 toLowerCase（45k 行 140ms → ~10ms）。
const searchCorpusCache = new WeakMap()
function searchCorpusOf(derived) {
  const cached = searchCorpusCache.get(derived)
  if (cached) return cached
  const texts = derivedTexts.get(derived) || new Map()
  const { messages, shadowed } = derived
  const ownShadowed = derived.ownShadowed instanceof Set ? derived.ownShadowed : new Set()
  const editShadowed = derived.editShadowed instanceof Set ? derived.editShadowed : new Set()
  const corpus = []
  let lowerChars = 0
  for (const m of messages) {
    const text = texts.get(m.seq) || m.snippet || ''
    const lower = text.toLowerCase()
    lowerChars += lower.length
    const edit = editShadowed.has(m.seq)
    corpus.push({
      seq: m.seq,
      type: m.type,
      role: m.role,
      marker: m.marker === true,
      editMarker: m.editMarker === true,
      time: m.time ?? null,
      shadowed: shadowed.has(m.seq),
      editShadowed: edit,
      ownShadowed: !edit && ownShadowed.has(m.seq),
      // 0.50.0：搜索结果的投影必须带副本标记，否则同一副本在列表里有「副本」徽标、
      // 在搜索结果里却和真人发言一样（面板/客户端无法区分）。
      replayed: m.replayed === true,
      replayedFrom: Number.isSafeInteger(m.replayedFrom) ? m.replayedFrom : null,
      text,
      lower,
    })
  }
  searchCorpusCache.set(derived, corpus)
  // 0.49.0（内存）：语料的小写副本计入缓存预算（`text` 是既有字符串的引用，不重复计）。
  // 估算口径同 estimateDerivedBytes：2 字节/字符（上界）+ 每行 128 字节。
  derivedCorpusBytes.set(derived, corpus.length * 128 + lowerChars * 2)
  // 建语料可能把总预算顶破（大会话的语料实测 10MB 级）：立刻按同一上限裁剪。
  // 刚被 /search 用过的条目是 Map 里最新的（loadDerived 命中会 LRU touch），
  // 因此裁掉的是更久未用的条目，而不是当前会话。
  trimDerivedCache()
  return corpus
}

/**
 * 把小写文本里的偏移映射回原文偏移。
 *
 * `toLowerCase` 可能改变长度（'İ' → 两个码元 'i' + U+0307），旧实现直接拿
 * `lower.indexOf(query)` 的下标去 slice **原文** —— 原文在小写化时膨胀过，
 * 命中词就会被窗口整体甩到左边之外，片段里连 query 都不剩（实测 60 个 'İ'
 * 在命中词之前时 /search 片段只剩「…」）。长度不变时走快路径。
 * @param {string} text 原文
 * @param {string} lower text.toLowerCase() 的结果
 * @param {number} offset 小写文本里的偏移
 * @returns {number} 原文里的偏移（落在膨胀字符中间时取该字符起点）
 */
function originalOffsetOfLower(text, lower, offset) {
  if (lower.length === text.length) return Math.min(Math.max(offset, 0), text.length)
  let consumed = 0
  for (let index = 0; index < text.length; index += 1) {
    if (consumed >= offset) return index
    consumed += text[index].toLowerCase().length
  }
  return text.length
}

/** 把切点从合法代理对中间回退一码元（0.80.26）：start 落在低代理项前退到高代理项，end 切在高代理项后退到其前。 */
function snapSurrogateStart(text, index) {
  if (index <= 0 || index >= text.length) return index
  const low = text.charCodeAt(index)
  const high = text.charCodeAt(index - 1)
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? index - 1 : index
}
function snapSurrogateEnd(text, index) {
  if (index <= 0 || index >= text.length) return index
  const high = text.charCodeAt(index - 1)
  const low = text.charCodeAt(index)
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? index - 1 : index
}

function searchSnippet(text, query, radius = 45) {
  const lower = text.toLowerCase()
  const lowerAt = lower.indexOf(query)
  const at = lowerAt < 0 ? -1 : originalOffsetOfLower(text, lower, lowerAt)
  const endAt = lowerAt < 0 ? -1 : originalOffsetOfLower(text, lower, lowerAt + query.length)
  const start = at < 0 ? 0 : Math.max(0, at - radius)
  const end = at < 0 ? Math.min(text.length, 160) : Math.min(text.length, Math.max(endAt, at + query.length) + radius)
  // 0.80.26：窗口起止与 158 截断都不切坏合法代理对（否则片段以孤立低/高代理项开头/结尾）。
  const rawStart = snapSurrogateStart(text, start)
  const rawEnd = snapSurrogateEnd(text, end)
  const raw = text.slice(rawStart, rawEnd).replace(/\s+/g, ' ').trim()
  const cut = snapSurrogateEnd(raw, Math.min(raw.length, 158))
  return (rawStart > 0 ? '…' : '') + raw.slice(0, cut) + (rawEnd < text.length ? '…' : '')
}

async function opsSearch(targetCtx, sessionId, query, opts = {}) {
  if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId', 400)
  const q = typeof query === 'string' ? query.trim() : ''
  if (q.length === 0) throw new OpsError('query is required', 400)
  if (q.length > 500) throw new OpsError('query too long (max 500)', 400)
  const role = opts && typeof opts.role === 'string' && opts.role ? opts.role : null
  if (role && !['user', 'assistant', 'system', 'tool'].includes(role)) {
    throw new OpsError('invalid role', 400)
  }
  const limit = Number.isSafeInteger(opts && opts.limit) ? Math.max(1, Math.min(100, opts.limit)) : 50
  const { logPath } = pickSessionDir(sessionId)
  // 0.53.0：超大会话的 `/search` 也降级为「只在尾窗内检索」，并在响应里标记 partial。
  // 旧行为是 413 —— 用户/外部客户端连「最近消息里有没有这个词」都查不了。
  // 与 /messages 不同：检索结果**只覆盖尾窗**，必须让调用方明确知道（否则会误判「没有」）。
  let derived
  let partialInfo = null
  let tailMeta = null
  if (opts && opts.tailWindow === true) {
    const st = await statSessionLog(logPath)
    if (st.size > __maxLogBytes) {
      // 0.55.0（入口一致性）：**先判 live** —— 会话已被宿主加载时，事件本体在内存里，
      // 完全不需要读盘，`/messages`、`/text` 走的也是 live 权威面。旧实现在这里只看
      // 文件大小，于是同一会话「列表说完整、搜索说日志过大且只覆盖尾窗」，用户/模型
      // 会把窗口外的「没搜到」当成「不存在」。
      // ⚠️ 只探测 live 面（不读盘）：直接调 derivedAndLive 会在无 live 时落到磁盘
      // 分支并抛 413。
      const live = liveEventsOf(targetCtx, sessionId)
      if (live) {
        derived = deriveFromLive(live.session, live.events, sessionId)
      } else {
        const built = await buildTailDerived(logPath, st, opts.tailWindowOptions)
        derived = built.derived
        tailMeta = built.tail
        // 0.56.0：窗口恰好覆盖整份日志时**内容并没有缺**（真机实测 1.19MB 会话被标
        // partial 且 49 条消息全在窗口内，用户会以为被截断）。此时只保留
        // `derivedFrom:'disk-tail'`（仍是尾窗路径，写闸照旧），不标 partial。
        if (built.tail.complete !== true) {
          partialInfo = {
            partial: true,
            partialReason: 'log-too-large',
            partialWindowBytes: built.tail.windowBytes,
            partialFromSeq: built.tail.fromSeq ?? null,
          }
        }
      }
    }
  }
  if (!derived) {
    // 与 /messages 共用同一条缓存：命中时为 0 读盘、语料重建 2.0ms。
    derived = (await derivedAndLive(targetCtx, sessionId, logPath)).derived
  }
  // P2-5（0.80.2）：尾窗派生失败后的 fallback 只有 160 字 snippet、无遮蔽信息、
  // 无全文索引 —— 必须明确标 partial/derive-degraded，不能让调用方把结果当全量检索。
  if (derived && derived.degraded === true) {
    partialInfo = {
      partial: true,
      partialReason: 'derive-degraded',
      ...(tailMeta
        ? { partialWindowBytes: tailMeta.windowBytes, partialFromSeq: tailMeta.fromSeq ?? null }
        : {}),
    }
  }
  const corpus = searchCorpusOf(derived)
  const needle = q.toLowerCase()
  const results = []
  let total = 0
  for (const row of corpus) {
    if (role && row.role !== role) continue
    if (!row.lower.includes(needle)) continue
    total++
    if (results.length >= limit) continue
    results.push({
      seq: row.seq,
      type: row.type,
      role: row.role,
      marker: row.marker,
      editMarker: row.editMarker === true,
      time: row.time ?? null,
      shadowed: row.shadowed,
      editShadowed: row.editShadowed === true,
      ownShadowed: row.ownShadowed === true,
      replayed: row.replayed === true,
      replayedFrom: row.replayedFrom ?? null,
      snippet: searchSnippet(row.text, needle),
    })
  }
  return {
    ok: true,
    query: q,
    role,
    limit,
    total,
    truncated: total > results.length,
    results,
    ...(partialInfo || {}),
  }
}

/**
 * `/text` 尾窗模式下「该 seq 取不到」的 413（**不回 404**）。
 *
 * 文案必须同时说清两件事：① 该 seq 不在只读尾窗内（给出窗口起点，调用方不会把
 * 413 误读成「消息不存在」）；② 0.51.0 的放宽建议（否则用户不知道出口在哪）。
 * 窗口内但不是消息行、以及尾窗派生降级（坏 marker 时没有文本索引）各有独立措辞。
 * @param {number} size 压缩后字节数
 * @param {number} seq 请求的事件 seq
 * @param {number|null} fromSeq 尾窗起点 seq（窗口内没有 seq 事件时为 null）
 * @param {boolean} degraded 尾窗派生降级（无文本索引）时为 true
 * @returns {OpsError} status=413
 */
function tailWindowTextError(size, seq, fromSeq, degraded) {
  const mb = n => (n / 1048576).toFixed(1) + 'MB'
  const start = Number.isSafeInteger(fromSeq) ? `seq ${fromSeq}` : 'the first event in the window'
  const where = degraded
    ? `the read-only tail window has no text index for this session log (degraded derive); seq ${seq} is unavailable`
    : Number.isSafeInteger(fromSeq) && seq >= fromSeq
      ? `seq ${seq} is not a message row in the read-only tail window (window starts at ${start})`
      : `seq ${seq} is not in the read-only tail window (window starts at ${start})`
  return new OpsError(
    where +
      `; the session log is too large to load safely (${mb(size)} compressed, limit ${mb(__maxLogBytes)}): ` +
      'raising config.maxLogBytes may freeze the host for tens of seconds — prefer compacting or exporting the session first',
    413,
  )
}

/**
 * 单条消息全文（GET /api/message-ops/text 的唯一实现）。
 *
 * 0.25.0 修的就是这个绕路：旧路由每次 `readSessionFileAsync(logPath)` 全量重读
 * 日志（9.1MB 会话实测 550~1100ms/次），而面板每选一条消息就打一次 —— 绕过
 * 了 loadDerived 的 mtimeMs+size 缓存，等于把 /messages 刚付出的解压+解析
 * 成本再付一遍。现在命中缓存的成本 = 一次 Map.get（实测 0 读盘、<0.1ms）。
 *
 * 未命中（不在 messages 行里 / 缓存被 LRU 挤出 / 文件已变化）：退回「按需
 * 现读」，语义与旧实现完全一致（旧实现本来就是 ev 不存在 → 404）。
 *
 * 尾窗模式（`opts.tailWindow === true`，只由 GET /text 路由传）：超大会话的**磁盘**
 * 路径不再一律 413 —— seq 落在只读尾窗的派生索引里就返回与全量路径**逐字节一致**的
 * `messageTextFull` 结果（同一事件、同一口径），并通过 `opts.meta` 报告
 * `{partial, partialFromSeq}`。不在窗口内（或窗口内但不是消息行）仍 413，但文案写明
 * 窗口起点并保留放宽建议：**不回 404**，否则调用方会把「窗口外/未索引」误读成
 * 「这条消息不存在」。live 路径与未超限会话的行为一字不变（全量、无 partial）。
 * @param {string} sessionId 会话 id
 * @param {number} seq 事件 seq
 * @param {object} [targetCtx] 插件上下文（无宿主服务时为 undefined）
 * @param {{tailWindow?:boolean, tailWindowOptions?:object, meta?:object}} [opts] 尾窗选项；
 *   `meta` 是响应元数据收集器（尾窗命中时填入 partial 身份，由路由拼进响应）。
 * @returns {Promise<string>} 全文（未索引的行返回 '')
 * @throws {OpsError} 404 = 该 seq 在日志里不存在；400 = 参数非法；
 *   413 = 超大会话且该 seq 不可从只读尾窗取得
 */
async function opsText(sessionId, seq, targetCtx, opts = {}) {
  if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId', 400)
  if (!Number.isSafeInteger(seq) || seq < 0) throw new OpsError('invalid seq', 400)
  // seq 0 在日志头里是结构事件区（permission/preset 等，实测恒非消息），
  // messageText 恒空串；引用按钮/编辑框不可能点它 —— 保持 404 而不是 200 {text:""}。
  if (seq === 0) throw new OpsError('no quotable message at seq 0', 404)
  const { logPath } = pickSessionDir(sessionId)
  // 复用 /messages 的尾窗判定与缓存：超大会话的磁盘路径降级为只读尾窗；live 与
  // 未超限会话仍返回全量派生（此时 state.tail 为 undefined）。
  const tailMode = opts && opts.tailWindow === true
  const state = await derivedAndLive(
    targetCtx,
    sessionId,
    logPath,
    tailMode ? { tailWindow: true, tailWindowOptions: opts.tailWindowOptions } : {},
  )
  const { derived, tail } = state
  const texts = derivedTexts.get(derived)
  const excludeShadowed = opts && opts.excludeShadowed === true
  const isShadowedSeq = () =>
    (derived.shadowed instanceof Set && derived.shadowed.has(seq)) ||
    (derived.ownShadowed instanceof Set && derived.ownShadowed.has(seq)) ||
    (derived.editShadowed instanceof Set && derived.editShadowed.has(seq))
  const shadowedTextError = () =>
    new OpsError(
      `seq ${seq} is shadowed (reverted, deleted, or edited) and its text is not available here; ` +
        'revert/delete/edit removed it from the model context',
      409,
    )
  if (tail) {
    if (texts && texts.has(seq)) {
      if (excludeShadowed && isShadowedSeq()) throw shadowedTextError()
      if (opts.meta && typeof opts.meta === 'object') {
        opts.meta.partial = true
        opts.meta.partialFromSeq = tail.fromSeq ?? null
      }
      return texts.get(seq)
    }
    // 尾窗路径**不得**回落到全量读盘（文件本来就超限）：明确 413 + 窗口信息。
    const st = await statSessionLog(logPath)
    throw tailWindowTextError(st.size, seq, tail.fromSeq, !texts)
  }
  if (texts && texts.has(seq)) {
    if (excludeShadowed && isShadowedSeq()) throw shadowedTextError()
    return texts.get(seq)
  }
  // 冷分支：缓存里没有这条 seq。两种可能 ——
  //   a) 它压根不是消息事件（tool/result 之类）：旧实现也会找到 event 并返回
  //      messageTextFull 的结果（可能非空），所以这里同样按需读盘，**不改变** 404 语义；
  //   b) 缓存条目刚被 LRU 淘汰/文件已变：读盘后就是最新真相。
  const { events } = await readSessionLog(logPath)
  const ev = events.find(e => e && e.seq === seq)
  if (!ev) throw new OpsError('seq not found', 404)
  if (excludeShadowed && isShadowedSeq()) throw shadowedTextError()
  return messageTextFull(ev)
}

/**
 * live 写入的统一落地与失败收尾（0.35.1 M4）。
 *
 * opsCommit / opsRestore 只在「怎么规划」上不同；落地后的三件事完全一致：
 * applyScriptLive → 推动宿主 turn 游标（失败告警）→ flush；失败时闭合窗口
 * （applyScriptLive 内部已完成，至多一次）并尽力推进游标，然后原样抛出。
 * @param {object} targetCtx 插件上下文
 * @param {object} session 宿主会话
 * @param {string} sessionId 会话 id（告警用）
 * @param {object} win 窗口规划（synthetic/turn/step）
 * @param {object} script buildCommitScript / buildRestoreScript 的结果
 * @param {object} diag 诊断收集器
 * @returns {Promise<{state:{windowOpened:boolean,closed:boolean,emitted:Array}, aligned:boolean}>} 落盘状态与对齐结果
 */
async function runLiveScript(targetCtx, session, sessionId, win, script, diag) {
  const state = { windowOpened: false, closed: false, emitted: [] }
  try {
    applyScriptLive(session, script, state)
    // 0.39.5（srv-audit D2）：闭合失败 = 窗口还开着。这时**不能推进宿主 turn 游标**
    // —— 宿主下一次真实轮次会用同一个 turn 号，加载端关系闸会拒绝整份日志
    // （`turn/start does not open the expected turn`）。
    if (state.closeFailures && state.closeFailures.length > 0) {
      const detail = state.closeFailures.map(f => f.kind + ': ' + f.message).join('; ')
      console.warn('[message-ops] synthetic turn left open (postamble rejected):', { session: sessionId, turn: win.turn, detail })
      await flushSessions(targetCtx, session)
      return { state, aligned: false, partial: true, warning: 'synthetic turn left open (' + detail + ')' }
    }
    const aligned = win.synthetic ? alignLiveTurnCursor(targetCtx, session, win.turn, serviceOf(targetCtx, 'agents')) : false
    if (win.synthetic && !aligned) {
      console.warn('[message-ops] synthetic turn written but agent cursor was not advanced', { session: sessionId, turn: win.turn })
    }
    await flushSessions(targetCtx, session)
    return { state, aligned }
  } catch (err) {
    if (win && win.synthetic && state.windowOpened) {
      try {
        alignLiveTurnCursor(targetCtx, session, win.turn, serviceOf(targetCtx, 'agents'))
      } catch {
        /* 尽力而为：对齐失败不覆盖原始错误 */
      }
    }
    throw withResolveDiag(err, diag)
  }
}

/**
 * 磁盘写入的统一编排（0.35.3 M5）：read→assert→plan→script→materialize→append。
 *
 * opsCommit / opsRestore 的磁盘分支原先各自复制这一串（含锁内重读、v4 断言、
 * seq/time 分配、错误诊断）。差异只有规划与响应字段，用三个回调表达。
 * @param {object} input 编排参数
 * @param {string} input.logPath 会话日志路径
 * @param {string} [input.sessionId] 会话 id（只用于写闸的告警归因，不进响应体）
 * @param {object} input.diag 诊断收集器
 * @param {(events:Array)=>object} input.plannedOf 由最新事件规划（返回任意计划对象）
 * @param {(planned:object)=>object} input.scriptOf 计划 → ops-write 语义脚本
 * @param {(planned:object, materialized:object, read:object)=>object} input.resultOf 构造响应
 * @param {(index:object)=>object} [input.plannedOfIndex] 由**增量日志索引**规划（可选）。
 *   只有 revert/delete 的磁盘提交传它；restore 仍走 `plannedOf(events)` 全量事件
 *   （它要的 restoreProgress 是另一种全量派生）。索引未命中/失效时本参数被忽略。
 * @returns {Promise<object>} resultOf 的返回值
 */
/**
 * 写盘成功后把已知批次并进派生缓存（0.44.0，srv-audit D6）。
 *
 * 缓存按日志 mtimeMs+size 失效：本插件自己 append 一帧后，下一次 GET 会为同一份
 * 日志再全量读一次（137MB 会话实测 19.5s）。写批次的事件内容完全已知（materializeDisk
 * 的 batch），因此可以把旧派生 + 批次增量合并成新派生并直接替换缓存条目。
 *
 * 失败（NotIncrementalError / 缓存未命中 / stat 竞争）一律**放弃增量**，让下一次
 * GET 走原全量路径 —— 宁可慢也不能错。
 * @param {string} logPath 会话日志路径
 * @param {Array} preEvents 批次之前的全量事件（写路径锁内刚读过）
 * @param {Array} batch 本次写入的事件（diskAppend 的 batch）
 * @returns {void}
 */
function adoptIncrementalCache(logPath, preEvents, batch, statBefore, verified) {
  const entry = derivedCache.get(logPath)
  try {
    // 铁律 1：只有缓存派生与「本次读盘前的文件状态」一致才允许增量；
    // 不一致（宿主在缓存之后又写过）就删条目，让下一次 GET 全量重建。
    if (!statBefore || !entry || entry.mtimeMs !== statBefore.mtimeMs || entry.size !== statBefore.size || !entry.value) {
      if (entry) derivedCache.delete(logPath)
      return
    }
    // 0.80.2（P0-1）：缓存条目必须绑定到「文件最终内容恰好是旧派生 + 本批」的状态。
    // 追加阶段宿主可能已经先追写了自己的事件：此时 verified.batchAtTail=false / stat
    // 覆盖了更多字节，若仍按最终 stat 写入只含本批的派生，下一次 GET 会命中一份
    // 永久漏掉宿主事件且 cursor 落后的快照。无法证明就删条目，让下一 GET 全量重建。
    const batchList = Array.isArray(batch) ? batch : []
    const batchMax = batchList.length > 0 && batchList[batchList.length - 1]
      ? batchList[batchList.length - 1].seq
      : null
    if (
      !verified ||
      verified.batchAtTail !== true ||
      !verified.stat ||
      !Number.isSafeInteger(verified.tailMax) ||
      verified.tailMax !== batchMax ||
      !Number.isSafeInteger(verified.stat.size) ||
      verified.stat.size <= statBefore.size
    ) {
      derivedCache.delete(logPath)
      return
    }
    const prev = entry.value
    const texts = derivedTexts.get(prev)
    const next = applyDerivedBatch(prev, batch, {
      events: preEvents,
      texts,
      framesAdded: 1,
      register: (derived, map) => {
        derivedTexts.set(derived, map)
      },
    })
    const registered = derivedTextsOf(next)
    if (registered && !derivedTexts.has(next)) derivedTexts.set(next, registered)
    // 0.58.0（since 增量）：增量接管出来的派生必须带同一口径的 cursor 水位，
    // 否则「写后第一次 GET」的响应会没有 cursor —— 客户端只能退回全量。
    const prevMaxSeq = derivedMaxSeq.get(prev)
    let nextMaxSeq = Number.isSafeInteger(prevMaxSeq) ? prevMaxSeq : -1
    for (const event of Array.isArray(batch) ? batch : []) {
      if (event && Number.isSafeInteger(event.seq) && event.seq > nextMaxSeq) nextMaxSeq = event.seq
    }
    derivedMaxSeq.set(next, nextMaxSeq)
    // 0.49.0：增量结果也要登记字节估算并重新裁缓存 —— 写后条目与全量重建的
    // 条目按同一口径参与预算，否则连续写会让缓存悄悄突破字节上限。
    derivedBytes.set(next, estimateDerivedBytes(next, derivedTexts.get(next)))
    derivedCache.delete(logPath)
    derivedCache.set(logPath, {
      mtimeMs: verified.stat.mtimeMs,
      size: verified.stat.size,
      promise: Promise.resolve(next),
      value: next,
    })
    trimDerivedCache(logPath)
  } catch (error) {
    // 无法证明等价（NotIncrementalError / 计算异常）→ 删除而不是写入。
    derivedCache.delete(logPath)
    if (!(error instanceof NotIncrementalError)) {
      console.warn('[message-ops] incremental derived adoption failed:', error && error.message)
    }
  }
}

/**
 * store-miss（lazy-view 只读盘会话）的磁盘写路径。
 *
 * 0.57.0（error-surface）：整段包一层存储失败映射 —— 0.52.1 只把回收站搬移的
 * ENOSPC/EACCES 映射成 507/403，**消息级写**（revert/delete/restore）仍然是裸
 * 500「internal error」：用户不知道是磁盘满/没权限，也不知道「回滚成功=日志未改动」
 * 还是「回滚失败=可能留半帧」。映射只认文件系统错误码，OpsError（规划/写闸/引擎
 * 拒绝）与损坏日志原样抛出，保持各自语义。
 *
 * 0.60.0（跨进程写互斥）：进程内锁**之内**再取 `<logPath>.mops-write.lock`，覆盖
 * 「同一 `DSH_HOME` 上另一个宿主进程也在写这份日志」的场景。顺序固定为
 * `withWriteLock → withXprocLock → stat/读盘/闸/追加`：先锁再读，才不会出现
 * 两个进程各自读到同一份旧状态、各自追加一帧（0.58.0 实测 14/15 份日志因此损坏）。
 * 锁忙是**新**的 409（`xprocLockBusyError`）；既有 409/413/507 的语义与文案不变。
 * @param {{op:string, logPath:string, sessionId?:string, diag:object, plannedOf:Function, scriptOf:Function,
 *   resultOf:Function}} spec 写入计划
 * @returns {Promise<object>} resultOf 的返回值
 */
/**
 * 磁盘日志**尾部**的最大 seq（只解压最后一两帧，比全量读便宜约两个数量级）。
 *
 * 用途：写前校验「磁盘是否已经比我们规划时看到的更新」。这条判据专门对付
 * **插件与宿主各自写同一份日志**的形态 —— 宿主的 live flush（例如
 * `session/end-seed`）不参与插件的进程内/跨进程锁，读盘算 max 之后、append 之前
 * 完全可能被插入一批事件（0.66.0 真机事故：插件按 max=24058 发号，宿主的
 * end-seed 已占 24059，于是写出 duplicate seq 的日志）。
 *
 * 读不到（空文件/无完整帧）返回 null —— 调用方按「无法校验」处理，不做升级判定。
 * @param {string} logPath 会话日志绝对路径
 * @returns {Promise<number|null>} 尾部最大 seq，或 null
 */
/**
 * 读日志尾部（必要时回溯扩大窗口，支持 >64KB 的大尾帧），返回尾窗事件与最大 seq。
 *
 * 读不到完整尾帧、撕裂尾/坏行或文件不存在均抛 409（fail-closed）：调用方不能再把
 * 「无法校验」当作「无需校验」放行。
 * @param {string} logPath 会话日志绝对路径
 * @returns {Promise<{events:Array, maxSeq:number}>} 尾窗事件（按文件顺序）与最大 seq（无事件为 -1）
 */
async function readDiskTailInfo(logPath) {
  let size = 0
  try {
    size = (await statFile(logPath)).size
  } catch (error) {
    throw new OpsError(
      `cannot verify the tail of the session log (${error && error.code ? error.code : 'stat failed'}); ` +
        'reopen the session or run scripts/repair-log.mjs, then retry',
      409,
    )
  }
  let tail
  try {
    // maxWindowBytes = 整个文件：尾帧超过 64KB 时逐次翻倍回溯，直到能容纳完整尾帧。
    tail = await readSessionTail(logPath, {
      minWindowBytes: Math.min(Math.max(4, size), 4096),
      targetWindowBytes: Math.min(Math.max(4, size), 65536),
      maxWindowBytes: Math.max(4, size),
      minMessages: 0,
    })
  } catch (error) {
    throw new OpsError(
      `cannot verify the tail of the session log (${error && error.message ? String(error.message).slice(0, 120) : 'unreadable tail'}); ` +
        'reopen the session or run scripts/repair-log.mjs, then retry',
      409,
    )
  }
  if (!tail || tail.unavailable) {
    throw new OpsError(
      'cannot verify the tail of the session log (no complete frame at the tail); ' +
        'reopen the session or run scripts/repair-log.mjs, then retry',
      409,
    )
  }
  if (tail.tornTail === true || (Number.isSafeInteger(tail.tornRecords) && tail.tornRecords > 0)) {
    throw new OpsError(
      'cannot verify the tail of the session log (torn tail or torn record); open the session once in the host to repair it, then retry',
      409,
    )
  }
  const events = Array.isArray(tail.events) ? tail.events : []
  let maxSeq = -1
  for (const e of events) {
    if (e && Number.isSafeInteger(e.seq) && e.seq > maxSeq) maxSeq = e.seq
  }
  return { events, maxSeq }
}

async function diskTailMaxSeq(logPath) {
  const info = await readDiskTailInfo(logPath)
  return info.maxSeq
}

/** 两个事件的 JSON 形态是否一致（用于确认尾窗里确实是本批写入的那几帧）。 */
function sameEventJson(a, b) {
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

/**
 * 校验一段事件窗口的完整性并定位本批写入。
 *
 * 判据（比旧实现 `tailMax >= batchMax` 严格）：
 *   1. 窗口内所有事件 seq 必须严格 +1 递增（重复/缺口/乱序都判损坏 —— 覆盖
 *      「并发写者追加相同 seq」的碰撞）；
 *   2. 本批事件必须以逐字节相同的内容连续出现（尾帧确实完整写入）；
 *   3. 本批之后若还有事件，其 seq 必须已由第 1 条保证连续递增（即 batchMax+1 起）；
 *      此时 batchAtTail=false，派生缓存不得接管。
 * @param {Array} events 尾窗（或全量）事件
 * @param {Array} batch 本次写入批次
 * @returns {{ok:true, tailMax:number, batchAtTail:boolean}|{ok:false, reason:string}}
 */
function verifyTailEvents(events, batch) {
  if (!Array.isArray(events)) return { ok: false, reason: 'no events' }
  let prev = null
  for (let i = 0; i < events.length; i += 1) {
    const e = events[i]
    if (!e || !Number.isSafeInteger(e.seq) || e.seq < 0) return { ok: false, reason: 'invalid seq in tail' }
    if (prev !== null && e.seq !== prev + 1) {
      return { ok: false, reason: e.seq <= prev ? 'duplicate seq ' + e.seq : 'seq gap ' + prev + '->' + e.seq }
    }
    prev = e.seq
  }
  if (!Array.isArray(batch) || batch.length === 0) return { ok: false, reason: 'empty batch' }
  let found = -1
  for (let i = events.length - batch.length; i >= 0; i -= 1) {
    if (!events[i] || events[i].seq !== batch[0].seq) continue
    let same = true
    for (let j = 0; j < batch.length; j += 1) {
      const actual = events[i + j]
      if (!actual || actual.seq !== batch[j].seq || !sameEventJson(actual, batch[j])) {
        same = false
        break
      }
    }
    if (same) {
      found = i
      break
    }
  }
  if (found === -1) return { ok: false, reason: 'batch not found in log tail' }
  return {
    ok: true,
    tailMax: events.length > 0 ? events[events.length - 1].seq : -1,
    batchAtTail: found + batch.length === events.length,
  }
}

/** 测试钩子执行点（生产中立刻返回；不引入任何可观测行为）。 */
async function runPreAppendHookForTests(info) {
  if (typeof __preAppendHook === 'function') await __preAppendHook(info)
}

/**
 * 写事务阶段边界（bench/scripts/bench-revert.mjs 用；生产恒为 null）。
 *
 * 只报告**阶段名**，不带路径/会话 id/内容 —— 钩子本身不得成为新的观测面泄漏点。
 * @param {string} name 阶段名（stat/read/gate/plan/materialize/precheck/append/verify/adopt）
 * @returns {void}
 */
function noteDiskWritePhase(name) {
  if (__diskWritePhaseHook !== null) __diskWritePhaseHook(name)
}

/**
 * 追加之后的完好性自检（0.66.0）。
 *
 * 只有「文件恰好长在我们这一帧」时才可能安全回滚；若长度不符，说明有并发写者
 * 在我们之后追加过字节，此时**不做截断**（会伤别人的数据），改为读一遍判密度：
 * 密度坏了就带上修复指引抛 409，让用户先修日志再继续。
 * @param {string} logPath 会话日志
 * @param {object|null} statBefore 追加前 stat
 * @param {{batch:Array, markerSeq?:number}} materialized 物化批次
 * @returns {Promise<void>} 校验失败抛错
 */
async function assertAppendIntact(logPath, statBefore, materialized) {
  const batch = materialized && Array.isArray(materialized.batch) ? materialized.batch : []
  const collisionError = detail =>
    new OpsError(
      'this write may have collided with another writer; the session log failed its seq check' +
        (detail ? ` (${detail})` : '') +
        '. Run `node scripts/repair-log.mjs <log> --write` (with the host stopped) and retry.',
      409,
    )
  if (batch.length === 0) throw collisionError('empty batch')
  // stat 必须在读尾之前取：后续若宿主又追加，旧 stat 会让下一次 GET 自然 cache miss。
  const stat = await statFile(logPath).catch(() => null)
  if (!stat) throw collisionError('the session log disappeared after the append')
  let info
  try {
    info = await readDiskTailInfo(logPath)
  } catch (error) {
    throw collisionError(error instanceof OpsError ? error.message : String((error && error.message) || error))
  }
  let verified = verifyTailEvents(info.events, batch)
  if (!verified.ok && verified.reason === 'batch not found in log tail') {
    // 宿主在本批之后又追加了大量事件 / 超大尾帧，尾窗窗口不含本批：全量读复核（罕见路径）。
    const read = await readSessionLog(logPath, 'verify the append').catch(() => null)
    if (read) verified = verifyTailEvents(read.events, batch)
  }
  if (!verified.ok) throw collisionError(verified.reason)
  return { stat, tailMax: verified.tailMax, batchAtTail: verified.batchAtTail }
}

/**
 * live 写之前校验「磁盘没有领先于宿主内存」。
 *
 * 判据：磁盘尾部最大 seq >= 引擎将要使用的下一个 seq ⇒ 磁盘上已有引擎不知道的
 * 事件（通常是插件自己早先的磁盘写，或另一个宿主进程）。此时：
 *   · 磁盘**领先**（diskMax >= nextFromMemory）→ 409，绝不写（否则必然撞号）；
 *   · 磁盘落后或相等（正常：内存更新，批窗还没落盘）→ 放行。
 * 读不到尾部（空日志/无完整帧）时放行：没有可校验的对象。
 * @param {string} logPath 会话日志
 * @param {Array} memoryEvents 宿主内存里的事件流
 * @returns {Promise<void>} 冲突时抛 409
 */
async function assertDiskNotAhead(logPath, memoryEvents) {
  const diskMax = await diskTailMaxSeq(logPath)
  const nextFromMemory = nextSeqFrom(memoryEvents)
  if (diskMax < nextFromMemory) return
  throw new OpsError(
    `the session log on disk is ahead of the host's in-memory log (disk seq ${diskMax}, ` +
      `next from memory ${nextFromMemory}); another writer appended to this log. ` +
      `Retry after the host reloads this session (or run scripts/repair-log.mjs if the log is already damaged).`,
    409,
  )
}

async function runDiskWrite({ op, logPath, sessionId, diag, plannedOf, plannedOfIndex, scriptOf, resultOf }) {
  return withWriteLock(logPath, async () => {
    try {
      return await withXprocLock(logPath, async guard => {

        // 0.66.0（seq 单基准 2.0）：读盘规划 → append 之间**校验磁盘没被别人追加**。
        //
        // 0.65.0 只处理了「本进程 live 写未落盘」这一种；0.66.0 真机事故暴露了另一半：
        // **宿主自己**的 live flush 不参与任何插件锁。真机证据（session-9e58e4b7，
        // 20:01:12 宿主写 session/end-seed seq 24059，20:01:20 插件按 max=24058 发号
        // 写出 turn/start seq 24059）—— 读盘时看到的 max 早已过期，于是整份日志
        // duplicate seq，宿主此后对该会话的消息级写永久 409。
        //
        // 现在每次写都做两段校验，冲突就**重新读盘重规划**（最多 3 次）：
        //   ① 文件大小与我们读到的 stat 一致（任何 append 都会改 size）；
        //   ② 尾部最大 seq 恰好等于 startSeq-1（tail 只解一两帧，成本 ~1ms）。
        // 仍冲突 → 409 让用户重试，宁可不写也不写坏。
        let attempt = 0
        for (;;) {
          attempt += 1
          // 0.44.0（D6）：读盘前 stat —— 增量接管缓存时用它证明「缓存派生与本次读到的是
          // 同一文件状态」，否则绝不拿陈旧派生做增量（三铁律之一）。
          // 0.66.0：每次重试都重新 stat（否则「重读重规划」永远比对的还是第一次的尺寸）。
          const statBefore = await statFile(logPath).catch(() => null)
          noteDiskWritePhase('stat')
          // 0.80.8：大小闸必须先于索引增量解压/合并生效。文件在两次尝试之间
          // 被宿主追加到超限时，不能借 readFromIndex 先做重活或绕过 413。
          if (statBefore && statBefore.size > __maxLogBytes) throw tooLargeLogError(statBefore.size)
          const pendingMax = pendingLiveMaxSeq(logPath)
          // 增量日志索引：命中时用派生视图替代全量读盘（revert/delete 才有；
          // 未命中/失效/宿主还有未落盘 live 写 → 原全量路径，语义完全不变）。
          let read = null
          if (typeof plannedOfIndex === 'function') {
            const indexed = await readFromIndex(logPath, statBefore)
            if (indexed && (pendingMax === null || indexed.maxSeq >= pendingMax)) read = indexed
          }
          if (read === null) {
            read = await readSessionLog(logPath, op)
            if (pendingMax !== null && maxSeqOfEvents(read.events) < pendingMax) {
              read = await waitForHostFlush(logPath, read, pendingMax, statFile)
            }
          }
          noteDiskWritePhase('read')
          assertWritableSessionLog(read, logPath, { sessionId })
          noteDiskWritePhase('gate')
          let planned
          try {
            planned = read.indexed === true ? plannedOfIndex(read.index) : plannedOf(read.events)
          } catch (err) {
            if (read.indexed !== true) throw withResolveDiag(err, diag)
            // 索引规划抛错 = 「不确定」：丢弃索引，按原全量路径重读、重过写闸、重新规划
            // 并让**全量语义**决定成功还是报错（索引绝不能把一次合法写变成 409）。
            forgetLogIndex(logPath)
            read = await readSessionLog(logPath, op)
            if (pendingMax !== null && maxSeqOfEvents(read.events) < pendingMax) {
              read = await waitForHostFlush(logPath, read, pendingMax, statFile)
            }
            assertWritableSessionLog(read, logPath, { sessionId })
            try {
              planned = plannedOf(read.events)
            } catch (fullErr) {
              throw withResolveDiag(fullErr, diag)
            }
          }
          const script = scriptOf(planned)
          const startSeq = read.indexed === true ? read.maxSeq + 1 : nextSeqFrom(read.events)
          // 发号自检：合并后仍必须严格大于日志 max（否则说明合并把 seq 排错，
          // 宁可 409 也不能写出撞号日志 —— 撞号会让该会话的消息级写永久失效）。
          // 索引路径的 maxSeq 就来自稠密 seq 序列，startSeq = maxSeq+1 恒成立。
          if (read.indexed !== true && read.events.some(e => e && Number.isSafeInteger(e.seq) && e.seq >= startSeq)) {
            throw new OpsError(`write aborted: seq ${startSeq} is already allocated in this log`, 409)
          }
          noteDiskWritePhase('plan')
          const materialized = materializeDisk(script, {
            startSeq,
            baseTime: Date.now(),
            version: read.header.version ?? 4,
          })
          noteDiskWritePhase('materialize')
          // 慢写保护的自检（0.60.0 对抗性审计）：读盘可能耗时数十秒，跨机时钟超前的
          // 抢占者或 5min 硬上限会把锁判陈旧抢走；追加前再验一次「锁还是我的」，
          // 被抢走就在**零字节**处抛 409（XPROC_LOCK_LOST），绝不与抢占者各写一份。
          guard.assertOwned()
          await runPreAppendHookForTests({ logPath, startSeq, attempt })
          const nowStat = await statFile(logPath).catch(() => null)
          // 0.68.3（D2）：文件在「读盘规划」与「追加」之间消失 → 必须 409 零写入。
          // 旧实现只在 statBefore 与 nowStat **都拿到** 时比 size，文件被删时 stat 返回
          // null → 判据整体跳过 → 放行 → diskAppend 带 O_CREAT 重建无 header 日志。
          if (!nowStat) {
            throw new OpsError(
              'the session log disappeared before this write could be appended; nothing was written. ' +
                'Reopen the session (or run scripts/repair-log.mjs) before retrying',
              409,
            )
          }
          const sizeChanged = !!(statBefore && nowStat.size !== statBefore.size)
          const tailMax = await diskTailMaxSeq(logPath)
          const tailMismatch = tailMax !== startSeq - 1
          if (sizeChanged || tailMismatch) {
            if (attempt >= DISK_WRITE_ATTEMPTS) {
              throw new OpsError(
                `the session log changed while planning this write` +
                  ` (expected next seq ${startSeq}, ` +
                  (tailMismatch ? `tail is at ${tailMax}` : `size ${nowStat && nowStat.size}`) +
                  `); retry the action`,
                409,
              )
            }
            continue
          }
          noteDiskWritePhase('precheck')
          await diskAppend(logPath, materialized.batch)
          noteDiskWritePhase('append')
          const verifiedAppend = await assertAppendIntact(logPath, statBefore, materialized)
          noteDiskWritePhase('verify')
          // D6：写后增量更新派生缓存（失败静默退回全量）。
          // 索引路径手里没有全量事件 → 传 undefined：派生增量状态若已由更早的全量写建立，
          // applyDerivedBatch 仍可接管；否则它抛 NotIncrementalError 被静默吞掉，
          // 下一次 GET 走全量重建（与「缓存未命中」同语义）。
          adoptIncrementalCache(logPath, read.indexed === true ? undefined : read.events, materialized.batch, statBefore, verifiedAppend)
          // 写路径增量索引：本次是**全量读**（索引未命中/刚失效/被规划兜底丢弃）才有事件流，
          // 用它在写成功后建立下一轮可命中的索引；索引路径不需要刷新（下一次读时增量合并）。
          if (typeof plannedOfIndex === 'function' && read.indexed !== true) {
            // window = 本次写路径已经算过的生产 planNoticeWindow 结果（省一次 O(n) 重算，
            // 同时作为索引窗口状态机的对拍基准）。
            await rememberLogIndex(logPath, {
              stat: statBefore,
              header: read.header,
              events: read.events,
              window: planned.win,
            })
          }
          noteDiskWritePhase('adopt')
          return resultOf(planned, materialized, read)
        }
      })
    } catch (err) {
      throw writeFailureError(op, err)
    }
  })
}

/**
 * 全量读盘的大小闸（0.51.0）。
 *
 * 为什么需要：一条 131MB 压缩 / **1.0GB 解压** 的真实会话，`readSessionFile` 要 26,363
 * 次 zstd 解压 + JSON 解析，实测 **26.8s 且 RSS 2.1GB**（默认堆上限 2.24GB）——
 * 这会**同步阻塞宿主事件循环**（整页冻住）并把宿主推到 OOM 边缘。超限时明确拒绝
 * 并告诉用户怎么放宽，比「冻住 27 秒再可能崩」好。
 *
 * 部署可配：`config.maxLogBytes`（字节，1MB–1GB）。默认 64MB 压缩。
 * 注意：常量必须在 `_internals` 之前求值（后者是模块级对象字面量，引用即取值）。
 */
const DEFAULT_MAX_LOG_BYTES = 64 * 1024 * 1024
/** 0.66.0：stage 无操作自动提交延迟（config.stageCommitDelayMs，0 = 不自动）。 */
let __stageCommitDelayMs = DEFAULT_STAGE_COMMIT_DELAY_MS
/** 会话 id → 自动提交定时器（同一会话重复 stage 时重置）。 */
const stageTimers = new Map()
/** 0.80.12：每个会话已计入 autoAttempts 的 stage 代际（防同一失败被多个 timer/回调重复计数）。 */
const autoCommitFailedGeneration = new Map()
/**
 * 启动清扫的进程级一次性标记（0.68.4，冷启动审计 D8）。
 *
 * 宿主若对同一插件重放 `apply`，清扫不该跟着重跑 —— 否则「deferred purge 能否看到
 * sessions 服务」会随重放时机变化，同一份回收站条目在两次 apply 里走不同分支。
 */
/**
 * 是否打开插件的诊断日志（0.68.4）。
 *
 * 0.5.4 起这些探针是无条件 `console.log` —— 每次宿主启动都刷若干行，其中
 * `sessions=undefined` 会被用户当成故障。现在统一由 `DSH_MESSAGE_OPS_DEBUG` 控制。
 * @returns {boolean} 环境变量为真值时为 true
 */
function debugEnabled() {
  const raw = process.env.DSH_MESSAGE_OPS_DEBUG
  if (typeof raw !== 'string' || raw === '') return false
  const v = raw.trim().toLowerCase()
  return v !== '0' && v !== 'false' && v !== 'no' && v !== 'off'
}

/**
 * 启动清扫的进程级一次性标记（0.68.4，冷启动审计 D8）。真值在 `debugEnabled` 之后
 * 声明，避免「函数用到未初始化的 let」这类 TDZ 误读。
 */
let bootSweepsScheduled = false
let bootPurgeSweepScheduled = false

/** 测试用：复位启动清扫 latch（让它能在同一进程里被再次触发）。 */
function resetBootSweepLatchForTests() {
  bootSweepsScheduled = false
  bootPurgeSweepScheduled = false
  autoCommitFailedGeneration.clear()
}

/** 0.68.2：写操作幂等表（进程内，LRU 512 / TTL 10min）。 */
const opIdStore = new OpIdStore()
/** 会话 id → 在途提交（双击「提交」/ 定时器与 pre-step 撞车时共享同一个结果）。 */
const stageCommits = new Map()
/** 闸内部用的 stage 清理（clearStage 的别名，避免与局部变量同名）。 */
/** 磁盘写「读-规划-追加」冲突时的重试次数（冲突来自宿主自己的 live flush）。 */
const DISK_WRITE_ATTEMPTS = 3
/** 0.66.0 测试钩子：在「追加前校验」之前执行（测试用它模拟宿主中途追加）。 */
let __preAppendHook = null
/**
 * 观测钩子：`runDiskWrite` 的阶段边界（bench 用它分阶段计时；生产恒为 null）。
 * 每个边界一次判空调用，无分配、不改控制流。
 */
let __diskWritePhaseHook = null
let __maxLogBytes = DEFAULT_MAX_LOG_BYTES

/** 测试钩子（非公开 API）：直接驱动 list / search / text 与文件派生缓存。 */
export const _internals = {
  errorStatusOf,
  opIdFingerprint,
  DEFAULT_MAX_LOG_BYTES,
  setMaxLogBytes: n => {
    __maxLogBytes = n
  },
  // 0.58.0（并发面）：锁排队上限与观测口（测试/诊断用，非公开 API）。
  // 观测口只给计数与毫秒，不含会话 id / 路径 / 会话内容。
  DEFAULT_LOCK_WAIT_TIMEOUT_MS,
  setLockWaitTimeoutMs,
  lockObservability,
  resetLockObservability,
  // 0.60.0（跨进程写互斥）：锁文件路径派生 + 观测口（测试/探针用，非公开 API）。
  // 观测口同样只有计数与毫秒，不含路径 / 会话 id / 会话内容。
  DEFAULT_XPROC_LOCK_STALE_MS,
  xprocLockPathOf,
  xprocLockObservability,
  resetXprocLockObservability,
  strictIntParam,
  deriveFromEvents,
  validateConfig,
  publicErrorOf,
  runningSourceOf: () => __runningSource,
  // 0.65.0（seq 单基准）测试钩子：把「等宿主刷盘」的窗口缩短/配置。
  setHostFlushWaitMs: ms => {
    __hostFlushWaitMs = Number.isFinite(ms) && ms >= 0 ? ms : HOST_FLUSH_WAIT_MS
  },
  // 0.66.0（opencode 级回撤）：stage 读写与提交的测试钩子（非公开 API）。
  readStage,
  writeStage,
  clearStage,
  listStages,
  setStageCommitDelayMsForTests: ms => {
    __stageCommitDelayMs = Number.isSafeInteger(ms) && ms >= 0 ? ms : DEFAULT_STAGE_COMMIT_DELAY_MS
  },
  // 请求体读取 deadline 的测试钩子（undefined/非法值恢复生产默认 30s）。
  setBodyReadTimeoutMsForTests: ms => {
    __bodyReadTimeoutMs = Number.isSafeInteger(ms) && ms >= 0 ? ms : BODY_READ_TIMEOUT_MS
  },
  notePendingLiveWriteForTests: (logPath, events) => notePendingLiveWrite(logPath, events),
  // 0.66.0（seq 单基准 2.0）：模拟「宿主在插件读盘之后追加了一批事件」。
  setPreAppendHookForTests: hook => {
    __preAppendHook = typeof hook === 'function' ? hook : null
  },
  // 观测钩子：`runDiskWrite` 的阶段边界（scripts/bench-revert.mjs 分阶段计时用）。
  setDiskWritePhaseHookForTests: hook => {
    __diskWritePhaseHook = typeof hook === 'function' ? hook : null
  },
  clearPendingLiveWrites: () => pendingLiveWrites.clear(),
  // 0.68.2（幂等）：观测/清空（测试用）。
  opIdStore,
  sweepStagesOnStartForTests: () => {
    // 0.68.4：测试入口要能反复跑 —— 先清 latch，再按原语义清一遍垃圾。
    resetBootSweepLatchForTests()
    return sweepStagesOnStart({ effect: fn => (typeof fn === 'function' ? fn() : fn) })
  },
  // 0.68.4（冷启动审计 D2/D3/D4）：单独观测「不可读 stage 收敛」。
  dropUnreadableStagesForTests: () => dropUnreadableStages(),
  resetBootSweepLatchForTests,
  resetCapturedServicesForTests,
  registerToolTolerantly,
  runLiveScript,
  serviceOf,
  isRunning,
  captureServices,
  opsList,
  opsSearch,
  opsText,
  opsCommit,
  opsRestore,
  // 0.52.0：尾窗只读降级（测试与真机验证用；非公开 API）。
  readSessionTail,
  buildTailDerived,
  rollbackAppend,
  TAIL_WINDOW_MIN_BYTES,
  TAIL_WINDOW_BYTES,
  TAIL_WINDOW_MAX_BYTES,
  TAIL_WINDOW_MIN_MESSAGES,
  // 0.53.0：尾窗派生缓存的观测/测试钩子（非公开 API）。
  // tailCacheStats 给出命中/未命中/驻留字节；setTailCacheEnabledForTests(false)
  // 让 buildTailDerived 完全绕过缓存，用于与「现算」逐字段对拍。
  tailCacheStats,
  tailCache,
  // single-flight 在途表（观测/测试用，非公开 API）：失败后必须回到 0。
  tailInFlight,
  tailCacheBytes,
  trimTailCache,
  setTailCacheEnabledForTests: enabled => {
    __tailCacheEnabled = enabled === true
  },
  TAIL_CACHE_MAX_BYTES,
  fence,
  readJsonBody,
  sendJson,
  diskAppend,
  loadDerived,
  derivedTexts,
  derivedCache,
  // 0.69.0（写路径增量日志索引）：观测/测试钩子（非公开 API）。
  // stats 只有计数与字节，不含路径/会话 id/内容；setLogIndexEnabledForTests(false)
  // 让写路径完全绕过索引（与「冷进程全量读」逐字段对拍用）。
  logIndexStats,
  logIndexBytesOf,
  logIndexEntryOf,
  clearLogIndexCache,
  forgetLogIndex,
  setLogIndexEnabledForTests,
  LOG_INDEX_MAX_BYTES,
  LOG_INDEX_MAX_ENTRIES,
  LOG_INDEX_PREFIX_BYTES,
  // 0.58.0（since 增量）：游标水位表 + 参数解析 + 摘要（测试/诊断用，非公开 API）。
  // 0.49.0：缓存字节预算的观测口（测试与 bench/memory.mjs 用来验证「按规模淘汰」）。
  derivedBytesOf: derived => derivedBytes.get(derived),
  derivedCorpusBytesOf: derived => derivedCorpusBytes.get(derived),
  derivedCacheBytes: () => {
    let bytes = 0
    for (const entry of derivedCache.values()) bytes += entryBytesOf(entry)
    return bytes
  },
  // 测试钩子：直接对缓存条目做一次预算裁剪（不需要构造 >96MB 的真实派生）。
  trimDerivedCache,
  derivedBytes,
  estimateDerivedBytes,
  DERIVED_CACHE_MAX_BYTES,
  searchCorpusOf,
}

async function opsCommit(targetCtx, mode, sessionId, seq, opts) {
  if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId', 400)
  if (!Number.isSafeInteger(seq) || seq < 0) throw new OpsError('invalid seq', 400)
  // 0.40.3（srv-audit D7/D8）：与回收站移动/purge 共用的按会话锁 —— 否则 delete 与
  // revert 并发时宿主持有 fd，日志写入丢失；两次 delete 会互相回滚 archive 墓碑。
  // 0.58.0：参数校验在入队**之前** —— 非法 sessionId 必须立刻 400，不能先排队。
  return withSessionLock(sessionId, () => commitUnderLock(targetCtx, mode, sessionId, seq, opts), opts)
}

async function commitUnderLock(targetCtx, mode, sessionId, seq, opts) {
  // 0.66.4（F1）：`agent/pre-step` 触发的提交**必须**跳过 busy 闸。
  // opencode 的 `cleanup()` 就发生在 `prompt()` 内部（宿主自己正处于 running phase），
  // 用「会话运行中禁止回滚」去拦它，等于「有 stage 时用户每发一条消息都被 reject 丢弃」。
  // 跳过是安全的：pre-step 里宿主尚未冻结本步请求，写 marker 等价于「发送前整理历史」。
  const fromPreStep = !!(opts && opts.fromPreStep === true)
  if (!fromPreStep && isRunning(targetCtx, sessionId)) throw new OpsError('session is running; stop it first', 409)
  const { logPath } = pickSessionDir(sessionId)
  // 0.52.0：写路径只在「必须自己读盘」时拒绝超大会话。live 会话的事件本体在宿主
  // 内存里（宿主已付过读盘成本），规划不需要插件读整份日志 → 允许写入；只有磁盘
  // 路径才需要全量语料（尾窗算不出窗口外的 replace，会写出语义错误的 marker）。
  const logSize = (await statSessionLog(logPath, mode)).size
  // 0.8.2：空闲会话（实测 340/364）没有打开的 turn/step → 用自足的**合成 turn**
  // 承载 notice，而不是拒绝。引擎 append-only 插不进已有 step，但合成一整个 turn 合法
  //（已对官方校验闸实测：append 型 / 单节点 replace / 多节点 replace 全 PASS，遮蔽受保护头正确拒绝）。
  // 带 reason:"message-ops"，UI 与审计可识别，不与真实模型轮次混淆。
  // 审计 §1.6 + §2.2：live 面拿不到时会退回磁盘路径 —— 那是**正常**的 lazy-view 形态，
  // 但「为什么拿不到」以前被扔进没人读的全局变量。现在只在**真的失败**时把它
  // 拼进 OpsError（成功路径零字符串开销、也不改变任何控制流）。
  const diag = {}
  const acq = await acquireSession(targetCtx, sessionId, diag)
  // 0.66.4（F2）：`agent/pre-step` 触发的提交**只允许 live 路径**。
  // 磁盘路径会直接往日志写字节，但宿主内存里的 session 仍会照常 append（例如
  // `turn/end`），它按**内存 max+1** 发号 → 与插件刚写进磁盘的 seq 撞号，整份日志
  // 变 duplicate（0.66.0 真机事故同机制）。所以拿不到 live 面时**一个字节都不写**，
  // 抛可识别的 409，由闸 reject 这一轮（用户看到「宿主还没加载该会话」）。
  if (opts && opts.liveOnly === true && (acq === null || acq.session === undefined)) {
    throw new OpsError(
      'the host has not loaded this session in memory, so a pre-step commit would bypass it; retry after the session is open',
      409,
    )
  }
  if (logSize > __maxLogBytes && (acq === null || acq.session === undefined)) {
    throw tooLargeLogError(logSize)
  }
  let win = null
  if (acq !== null && acq.session !== undefined) {
    try {
      // 0.40.1（srv-audit D4）：live 分支与磁盘分支共用同一 per-logPath 串行队列。
      // 规划回退读盘（`liveEvents` 拿不到时 `await readSessionFileAsync`）是 await 点，
      // 旧实现没有互斥 → 两个并发 restore 基于同一份磁盘快照各写一遍（重复副本）。
      return await withWriteLock(logPath, async () => {
        const session = acq.session
      const liveEvents = sessionLogOf(session)
      // 0.33.1：live 面是权威；只有拿不到事件本体时才读盘做规划兜底（store 命中时
      // 磁盘可能落后于落盘批窗，先读盘会把「已存在的 marker」判成不存在）。
      const sourceEvents = liveEvents || mergePendingLiveWrites(logPath, (await readSessionLog(logPath, mode)).events)
      // 0.66.0（seq 单基准 2.0）：live 写用的是**宿主内存**里的日志，而磁盘上可能有
      // 插件之前用磁盘路径直写的事件（宿主内存看不见它们）。若磁盘已经领先于引擎
      // 将要发号的位置，这一写必然撞号（真机事故的第二半：插件 A 走磁盘路径写了
      // 24059..24064，B 走 live 路径按引擎 max=24059 发号又写一遍）。
      await assertDiskNotAhead(logPath, sourceEvents)
      win = planNoticeWindow(sourceEvents)
      const turnStep = { turn: win.turn, step: win.step }
      // 0.5.4（P0）：v4 准入要求 system/message 带正 turn/step——缺字段时持久层
      // encodeEventBatch 的 SessionFormatError 未捕获会**打死整个 dsh 进程**。
      // 0.26.0（core-d 审计发现的最后一个自噬入口）：
      // live 路径的 `planDelete/planRevert` 只拿得到 `session.surface.nodes`（没有事件
      // 本体），因此判不出「目标是不是一条 marker」。磁盘路径的
      // planDeleteFromEvents/planRevertFromEvents 早已有这道闸，live 路径原先漏了 →
      // 把 marker 自己当删除目标会写出一条 content 为空的新 replace（自噬 marker）。
      // 语料实测 40 条空 content 的 system/message replace（3424/3658/3689/3721/
      // 3746/7252/7524/7525/7526/8954…）全是这么来的。
      // 这里用 liveEvents（事件本体）补一次同判；判不了（无 liveEvents）就交给
      // planDelete/planRevert 自己的节点校验（保持原行为，不引入新的拒绝面）。
      if (liveEvents) {
        const target = liveEvents.find(e => e && e.seq === seq)
        if (target && isMarkerEvent(target))
          throw new OpsError(markerTargetRejection(seq, target, mode), 409)
      }
      const liveLog = sessionLogOf(session) || []
      const targetEvent = liveLog.find(e => e && e.seq === seq)
      // 0.33.2（与磁盘路径同判）：宿主的 surface 改写（compaction checkpoint、
      // 系统提示改写）不是对话消息。live 侧只查 isMarkerEvent（system/message）
      // 与 tool/result，会把 user/message + replace 的 checkpoint 放行 —— 遮蔽它
      // 等于把压缩后的整段上下文清空。
      if (targetEvent && readReplaceOp(targetEvent) !== null) {
        throw new OpsError(`seq ${seq} is a host surface rewrite, not a message — refusing to ${mode} it`, 409)
      }
      if (targetEvent && targetEvent.type === 'tool/result') {
        // 遮蔽 tool/result 会让 assistant 的 tool-call 失去配对 → 下一次模型请求被拒。
        // 磁盘路径靠 isSurfaceMessageType 过滤（tool/result 不在消息集），live 侧必须显式拦。
        throw new OpsError(`seq ${seq} is a tool result, not a message — refusing to ${mode} it`, 409)
      }
      const plan = mode === 'delete' ? planDelete(session.surface, seq) : planRevert(session.surface, seq)
      const text = commitNoticeText(mode, seq, plan)
      // 0.8.2：会话 store 命中时走引擎路径 —— 同样要先开合成 turn 窗口，
      // 否则 notice 落在已关闭的 turn/step 里，加载端拒绝整份历史。
      // 0.10.8 孤儿护栏：plan 校验（planRevert/planDelete 的 409 拒绝）本就在
      // preamble **之前**执行；落 preamble 后残余的失败路径只剩引擎侧的
      // replace/provenance/turn-step 校验（拼写探测双失败、surface TOCTOU 变化）。
      // 捕一层把合成 turn 用 postamble **闭合**——失败时内存里不再留一个常开
      // turn（0.8.2 注释锁定的「后半操作被 409 锁拒」形态），随后原样抛出，
      // 由路由层按既有 OpsError 映射。append-only 引擎无「删除已落事件」能力，
      // 闭合孤儿窗口是最小且可被动校验的整理。
      // 0.11.3 P0：postamble 只能写一次。
      // 旧实现把 `for (const post of postamble) session.append(...)` 同时放在 try
      // 成功路径和 catch 里；一旦**成功路径的 postamble 自身**抛错（引擎已接受
      // step/end，第二个 turn/end 被拒 / flush 失败），catch 会再写一遍 →
      // 日志落成 `step/end, turn/end, step/end, turn/end`。宿主读盘直接判
      // `step/end does not match an open turn and step`，整份会话变 corrupt
      // （实测 session-5b49db5b seq 806-809）。用 closed 标志保证闭环只发生一次。
      // P0（0.32.0）：宿主动机不在 idle（maintenance 也算 status 空闲）时禁止写合成窗口——
      // 写完无法推进 lastTurn，宿主下一轮会重号，整份日志被拒读。
      const phaseErr = livePhaseError(targetCtx, session, serviceOf(targetCtx, 'agents'))
      if (phaseErr) throw withResolveDiag(phaseErr, diag)
      // 0.33.10：agents 缺失只告警（本机 profile 恒缺失，硬拒绝会堵死所有写操作）。
      agentsServiceVisible(targetCtx, session, win)
      // 0.34.2（M3）：live 与 disk 共用同一份语义脚本；落地方式由 applyScriptLive
      // 负责（引擎分配 seq/time、replace 走 applySurfaceReplace 的拼写探测）。
      const script = buildCommitScript({ mode, seq, win, plan })
      const live = await runLiveScript(targetCtx, session, sessionId, win, script, diag)
      notePendingLiveWrite(logPath, live.state.emitted)
      const markerEvent = live.state.emitted.find(e => e && e.type === 'system/message')
      return {
        ok: true,
        mode,
        seq,
        syntheticTurn: win.synthetic === true,
        turnAligned: live.aligned,
        shadowedCount: plan.shadowedSeqs.length,
        // 0.65.0（快回撤）：把**服务端实际遮蔽的 seq 集合**回给客户端。
        // 客户端此前按 `seq >= picked.seq` 自行猜测遮蔽范围，与服务端规划
        // （surface 节点集、头节点保护、marker 跳过）不一致时就会出现
        // 「点的是第 3 条，界面却把第 1 条也标成已回滚」的视觉错位。
        shadowedSeqs: plan.shadowedSeqs,
        startSeq: plan.startSeq,
        endSeq: plan.endSeq,
        eventSeq: markerEvent && markerEvent.seq != null ? markerEvent.seq : null,
        // 写后水位：客户端把本地游标推进到这里，下一次增量请求不会重问已落地的事件。
        cursor: markerEvent && Number.isSafeInteger(markerEvent.seq) ? markerEvent.seq : null,
        ...(live.partial === true ? { partial: true, warning: live.warning } : {}),
        }
      })
    } finally {
      acq.release()
    }
  }
  // store-miss（lazy-view 只读盘会话）→ 磁盘路径：镜像引擎字段直接追加 zstd 帧。
  // 审计 §2.2：这条路径的失败（`start seq N not visible on current surface` 等）
  // 现在带上 diag —— 它正是「live 面也没拿到 + 磁盘面也拒」的最终现场。
  //
  // 0.33.1（P0）：read→plan→append 整段进 per-logPath 串行队列。两个并发请求
  // 各自读到同一 maxSeq 会各写一份 seq，宿主加载判 `event seq N is not dense`，
  // 整份会话打不开（已用宿主 format catalog 复现）。
  // 0.8.2：磁盘路径同样把 marker 包进合成 turn（裸 zstd 写、零校验，写错就是整份日志报废）。
  // 0.34.0：事件序列由 ops-write 单一脚本层物化（与 live 共用同一份语义脚本）。
  return runDiskWrite({
    op: mode,
    logPath,
    sessionId,
    diag,
    plannedOf: events => {
      const plannedWin = planNoticeWindow(events)
      const plannedPlan = mode === 'delete' ? planDeleteFromEvents(events, seq) : planRevertFromEvents(events, seq)
      return { win: plannedWin, plan: plannedPlan }
    },
    // 0.69.0：同一份规划在**增量日志索引**上的实现（索引命中时替代全量读）。
    // 索引规划抛错时 runDiskWrite 会丢弃索引、全量重读后按本文件的 plannedOf 重新决定。
    plannedOfIndex: index => {
      // 0.80.2（P2-9）：索引只记录类型/区间、不记录 marker 身份（edit vs own）。
      // 目标是 replace 事件时强制回退到全量读，让 plannedOf 按真实事件给出准确身份文案。
      if (index && index.replaces instanceof Map && index.replaces.has(seq)) {
        throw new OpsError('indexed marker target requires identity check', 409)
      }
      return planFromIndex(index, mode, seq)
    },
    scriptOf: ({ win: plannedWin, plan: plannedPlan }) => buildCommitScript({ mode, seq, win: plannedWin, plan: plannedPlan }),
    resultOf: ({ win: plannedWin, plan: plannedPlan }, { markerSeq }) => ({
      ok: true,
      mode,
      seq,
      disk: true,
      syntheticTurn: plannedWin.synthetic === true,
      shadowedCount: plannedPlan.shadowedSeqs.length,
      // 与 live 路径同口径：精确遮蔽集（客户端补丁的唯一依据）。
      shadowedSeqs: plannedPlan.shadowedSeqs,
      startSeq: plannedPlan.startSeq,
      endSeq: plannedPlan.endSeq,
      eventSeq: markerSeq,
      cursor: Number.isSafeInteger(markerSeq) ? markerSeq : null,
    }),
  })
}

// 0.8.0：upToSeq 可选 —— 给定则按轮步进恢复（只重放到该 seq，后续仍遮蔽）。
// 0.8.1：opts.discard —— 不重放内容，仅停用标记（清贴条）。
async function opsRestore(targetCtx, sessionId, restoreSeq, upToSeq, discard, opts) {
  if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId', 400)
  if (!Number.isSafeInteger(restoreSeq) || restoreSeq < 0) throw new OpsError('invalid seq', 400)
  if (upToSeq !== undefined && (!Number.isSafeInteger(upToSeq) || upToSeq < 0)) throw new OpsError('invalid upToSeq', 400)
  // 0.58.0：同 opsCommit —— 参数校验先于排队。
  return withSessionLock(sessionId, () => restoreUnderLock(targetCtx, sessionId, restoreSeq, upToSeq, discard, opts), opts)
}

async function restoreUnderLock(targetCtx, sessionId, restoreSeq, upToSeq, discard, opts) {
  // 0.66.4：与 commitUnderLock 同口径 —— pre-step 提交不受 busy 闸约束。
  const fromPreStep = !!(opts && opts.fromPreStep === true)
  if (!fromPreStep && isRunning(targetCtx, sessionId)) throw new OpsError('session is running; stop it first', 409)
  const { logPath } = pickSessionDir(sessionId)
  // 0.52.0：与 opsCommit 同一条写闸 —— 只有「必须自己读盘」时才拒绝超大会话
  // （live 会话事件本体在宿主内存，规划不需要插件读整份日志）。
  const logSize = (await statSessionLog(logPath, 'restore')).size
  // ⚠️ 这里曾尝试用 `session.lock` 存在性判定「宿主仍持有写租约」，已撤回：
  // 宿主崩溃后锁文件会残留（文件在、flock 已释放），只查存在性会把磁盘写永久 409。
  // 0.33.1：磁盘写走进程内 per-logPath 串行队列（withWriteLock），并在锁内重读；
  // 跨进程仍依赖宿主 flock（插件不参与），文档已声明单宿主限制。
  // 0.8.0（B1 修复）：步进恢复必须排除先前轮次已重放的源 seq，
  // 否则每轮从区间头重放 → 消息副本成倍出现。
  // 合成 turn 承载 notice 的完整理由见 opsCommit() 处（0.8.2，实测 340/364 空闲会话）。
  const buildPlan = sourceEvents => {
    const window = planNoticeWindow(sourceEvents)
    const progress = restoreProgress(sourceEvents, restoreSeq)
    // 0.33.2：只有「确实有可重放内容且全部恢复完」才拒绝。零候选 marker
    // （只遮蔽 tool/system/注入行）此前也被判 complete → restore 与 discard 永久
    // 409，而 dock 又按 restoreComplete 隐藏它 —— 标记再也清不掉（0.5.6 逃生路被封死）。
    if (progress && progress.complete && (progress.candidateCount ?? 0) > 0 && !discard) {
      throw new OpsError('restore: this marker has already been restored (no pending turns)', 409)
    }
    // 0.39.7（srv-audit D12）：discard 此前不幂等 —— 每次重试都追加一个合成 turn + notice
    // （实测连续 5 次 = 5 条）。已丢弃过就明确 409，不写事件。
    if (discard && progress && progress.discarded) {
      throw new OpsError('restore: this marker was already discarded', 409)
    }
    const restorePlan = planRestore(sourceEvents, restoreSeq, upToSeq, progress ? progress.restoredSeqs : null)
    restorePlan.turnStep = { turn: window.turn, step: window.step }
    if (discard) restorePlan.discard = true
    // 0.39.7（srv-audit D11）：请求的 upTo 之前已全部重放过、但后续轮仍 pending 时，
    // 旧实现「只补一条进度 notice」——文案却是「区间无可重放…该回撤标记就此停用」，
    // 与事实（marker 仍 pending）矛盾，还白白写一个合成 turn。改为 409 并指明出路。
    // 注意与「upTo 早于候选」区分：那种情况 progress.restoredSeqs 为空，写一条
    // `restoredSourceSeqs: []` 的 notice 是**有意**的（否则进度判 legacy → 永久 409，
    // 见 test/empty-replay-recovery.test.js）。这里只挡「已经恢复过、再要同一段」。
    // 0.52.0：那种「upTo 早于候选」的 notice 文案已按事实改写（不再说「就此停用」，
    // 而是「本次上限之前没有可重放内容；标记仍待恢复，剩余 N 轮」），见
    // ops-core.restoreNoticeInfo / test/restore-empty-notice-contract.test.js。
    if (
      !discard &&
      restorePlan.replayable.length === 0 &&
      progress &&
      !progress.complete &&
      progress.pendingSeqs.length > 0 &&
      progress.restoredSeqs.length > 0
    ) {
      throw new OpsError(
        'restore: nothing to replay up to this point (already restored); restore the remaining turns by their own upToSeq, or use discard to stop restoring',
        409,
      )
    }
    // 0.68.3（极端条件审计 D4）：**零进展的重复恢复**必须幂等。
    // 「本次 upTo 之前没有可重放内容」写一条 `restoredSourceSeqs: []` 的 notice 是
    // 有意的（否则进度判 legacy → 永久 409）。但旧实现每次重试都再写一遍：连发 5 次
    // = 5 条 notice、日志 1075→3647 B，而 marker 仍是 pending（用户以为没生效）。
    // 判据：本次会重放 0 条 **且** 已重放集为空（= 完全没进展），而该 marker 已经有
    // 一条「空进度」notice → 409，不再写事件。
    if (
      !discard &&
      restorePlan.replayable.length === 0 &&
      (!progress || progress.restoredSeqs.length === 0) &&
      sourceEvents.some(
        e =>
          e &&
          e.type === 'system/message' &&
          e.data &&
          e.data.restoresSeq === restoreSeq &&
          Array.isArray(e.data.restoredSourceSeqs) &&
          e.data.restoredSourceSeqs.length === 0 &&
          e.data.discarded !== true,
      )
    ) {
      throw new OpsError(
        'restore: this upToSeq made no progress and was already recorded; ' +
          'raise upToSeq past the next restorable turn, or use discard to stop restoring',
        409,
      )
    }
    // 0.51.0（dock-audit A2）：零候选 marker 的 restore 也必须幂等。
    //
    // 0.5.6 的逃生路要求「只遮蔽 tool/system 的 marker」能靠一次 restore 写停用 notice
    // 从 dock 清掉，因此 `candidateCount === 0 && complete` **不能**像普通已恢复
    // marker 那样无条件 409。但旧实现在第一次之后仍然 200：每次重试都追加一个合成
    // turn + 停用 notice（实测连发 3 次 = 12 → 27 事件、3 条 notice），删不掉也搜不到
    // 出口。与 0.39.7 对 discard 的修法同口径：**已有停用 notice 就 409，不写事件**。
    // 判据是「该 marker 已有任何 restoresSeq 记账事件」（含旧版 legacy notice 与
    // discard notice）—— 第一次调用时不存在，故逃生路不受影响。
    if (
      !discard &&
      progress &&
      progress.complete &&
      (progress.candidateCount ?? 0) === 0 &&
      restorePlan.replayable.length === 0 &&
      sourceEvents.some(e => e && e.type === 'system/message' && e.data && e.data.restoresSeq === restoreSeq)
    ) {
      throw new OpsError('restore: this marker has already been stopped (no replayable content)', 409)
    }
    return { win: window, plan: restorePlan }
  }
  // 与 opsCommit 同一诊断口径（审计 §1.6）：restore 也走两条面，失败要把原因带上。
  const diag = {}
  let win = null
  let plan = null
  const acq = await acquireSession(targetCtx, sessionId, diag)
  if (opts && opts.liveOnly === true && (acq === null || acq.session === undefined)) {
    throw new OpsError(
      'the host has not loaded this session in memory, so a pre-step commit would bypass it; retry after the session is open',
      409,
    )
  }
  if (logSize > __maxLogBytes && (acq === null || acq.session === undefined)) {
    throw tooLargeLogError(logSize)
  }
  if (acq !== null && acq.session !== undefined) {
    // 0.10.8 孤儿护栏（与 opsCommit 同型）：planRestore/进度校验本就在 preamble
    // 之前完成；applyRestore 里的引擎 append 若抛（如 replay 坐标错开），
    // preamble 已落——闭合合成 turn 再原样抛出，不留常开孤儿窗口。
    // 0.29.x P0（与 opsCommit 0.11.3 同型）：postamble 只能写一次，且只补**未写**的部分。
    // 旧实现把整段 postamble 同时放在成功路径和 catch 里；成功路径的第二个 postamble
    // 事件被引擎拒（或 flush 抛错）时，catch 会把已追加的 step/end 再写一遍 →
    // 日志落成 `step/end, turn/end, step/end, turn/end`，宿主读盘判
    // `step/end does not match an open turn and step`，整份会话 corrupt。
    // 注意：closeWindow 必须声明在 try 之外 —— catch 也要用它。
    // P0（0.32.0）：与 opsCommit 同款前置闸 —— 非 idle phase 写合成窗口 = 重号风险。
    const phaseErr = livePhaseError(targetCtx, acq.session, serviceOf(targetCtx, 'agents'))
    if (phaseErr) {
      acq.release()
      throw withResolveDiag(phaseErr, diag)
    }
    let state = null
    try {
      // 0.40.1（srv-audit D4）：与磁盘分支共用同一 per-logPath 串行队列 —— 规划回退读盘
      // 的 await 点会让两个并发 restore 基于同一份快照各写一遍（重复副本）。
      return await withWriteLock(logPath, async () => {
      const liveEvents = sessionLogOf(acq.session)
      // 0.33.1：live 面是权威；拿不到事件本体才读盘兜底。
      const sourceEvents = liveEvents || mergePendingLiveWrites(logPath, (await readSessionLog(logPath, 'restore')).events)
      await assertDiskNotAhead(logPath, sourceEvents)
      ;({ win, plan } = buildPlan(sourceEvents))
      // 0.33.10：agents 缺失只告警，不阻断。
      agentsServiceVisible(targetCtx, acq.session, win)
      // 0.34.2（M3）：与磁盘路径共用同一份语义脚本（notice / replay / advance / close）。
      const script = buildRestoreScript({ win, plan })
      const liveResult = await runLiveScript(targetCtx, acq.session, sessionId, win, script, diag)
      notePendingLiveWrite(logPath, liveResult.state.emitted)
      state = liveResult.state
      const aligned = liveResult.aligned
      // 0.34.3：与磁盘路径同口径 —— eventSeqs = 本次实际写入的**全部**事件
      // （含窗口开合）。旧 live 只返回 notice+replay，模型看到的进度与磁盘路径不一致。
      const eventSeqs = state.emitted.filter(e => e && e.seq != null).map(e => e.seq)
      return {
        ok: true,
        restoredCount: plan.discard ? 0 : plan.replayable.length,
        skipped: plan.skipped,
        eventSeqs,
        turnAligned: aligned,
        discarded: plan.discard === true,
        upToSeq: plan.upToSeq,
        restoredSourceSeqs: plan.discard ? [] : plan.replayable.map(i => i.seq),
        range: { startSeq: plan.startSeq, endSeq: plan.endSeq },
        ...(liveResult.partial === true ? { partial: true, warning: liveResult.warning } : {}),
      }
      })
    } catch (err) {
      // 规划阶段失败时一个事件都没写；runLiveScript 已处理窗口闭合与失败对齐。
      throw withResolveDiag(err, diag)
    } finally {
      acq.release()
    }
  }
  // store-miss → 磁盘路径：说明事件 + 重放事件批量追加（一个帧）。
  // 0.33.1：read→plan→append 串行化，并在锁内重读重规划（并发 restore 会写出重复 seq）。
  // 0.34.0：notice / 多助手 step 分配 / postamble 由 ops-write 脚本统一物化。
  return runDiskWrite({
    op: 'restore',
    logPath,
    sessionId,
    diag,
    plannedOf: events => {
      const planned = buildPlan(events)
      return { win: planned.win, plan: planned.plan }
    },
    scriptOf: ({ win: plannedWin, plan: plannedPlan }) => buildRestoreScript({ win: plannedWin, plan: plannedPlan }),
    resultOf: ({ win: plannedWin, plan: plannedPlan }, { batch }) => ({
      ok: true,
      disk: true,
      // 与 live 路径同字段：discard 的语义要让调用方一眼可见。
      discarded: plannedPlan.discard === true,
      syntheticTurn: plannedWin.synthetic === true,
      restoredCount: plannedPlan.discard ? 0 : plannedPlan.replayable.length,
      upToSeq: plannedPlan.upToSeq,
      restoredSourceSeqs: plannedPlan.discard ? [] : plannedPlan.replayable.map(i => i.seq),
      skipped: plannedPlan.skipped,
      eventSeqs: batch.map(e => e.seq),
      range: { startSeq: plannedPlan.startSeq, endSeq: plannedPlan.endSeq },
    }),
  })
}

// ---------------------------------------------------------------------------
// Agent 工具 message_ops（容错注册）
// ---------------------------------------------------------------------------

/**
 * 构造 message_ops 工具定义。defineTool 由调用方注入（@deepseek-ai/dsh-tools），
 * 这里保持零静态依赖、可在测试里用桩验证。ops 为核心操作表，签名：
 * (targetCtx, sessionId[, seq]) → 结果对象，失败抛 OpsError。
 */
export function createMessageOpsTool({ defineTool, ops, ctx, authorizeTarget = authorizeToolTarget }) {
  return defineTool({
    name: 'message_ops',
    // 0.55.0：描述与行为对齐（0.51.0 的版本谎称「list 返回 shadowed 行且带 fullText」，
    // 实际工具路径经 `withoutShadowed` 过滤且渲染只有 snippet —— 模型被自己的工具误导）。
    // 回撤的产品语义就是「从上下文移除」，所以工具**不**返回已回滚原文；需要原文请用
    // `search`/`text` 只读动作（HTTP `/messages` 仍保留 shadowed 行给恢复 UI）。
    description:
      'Manage DSH conversation messages. list shows messages currently in context; search and text read message content; revert hides the selected message and all later messages from context; delete hides one message; restore replays messages hidden by a revert/delete marker. Listing shows only visible rows (rolled-back rows are omitted) and ~160-character snippets, so use search/text for full content. Mutating actions require an idle session and a caller workspace cwd matching the session cwd. Restore remains available only while the marker is present.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'search', 'text', 'revert', 'delete', 'restore'],
        description: 'Which operation to perform.',
      },
      sessionId: {
        type: 'string',
        required: true,
        description: 'Target session id (uuid or session-<uuid> form).',
      },
      seq: {
        type: 'integer',
        description:
          'revert/delete: the target seq. restore: the seq of the revert/delete marker event. text: the seq whose full text to read. Ignored otherwise.',
      },
      query: {
        type: 'string',
        description: 'search: the substring to look for (case-insensitive, max 500 chars).',
      },
      limit: {
        type: 'integer',
        description: 'search: max results (default 50, clamped 1–100).',
      },
      upToSeq: {
        type: 'integer',
        description: 'restore only: replay up to this seq (per-turn step); omitted = replay all pending turns.',
      },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: value }]
      },
    },
    async execute(args, exec) {
      let action
      try {
        // 0.80.22：工具参数来自模型 JSON；null/数组/原始值不得在 try 之外解引用
        // （旧实现 `args.action` 直接抛 TypeError，未经公共投影就冒到调用方）。
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
          throw new OpsError('invalid arguments (JSON object expected)', 400)
        }
        action = args.action
        if (typeof action !== 'string' || action.length === 0) {
          throw new OpsError('invalid action (string expected)', 400)
        }
        const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
        // 0.33.2（安全 P0）：模型工具必须与宿主自己的 session 工具**同口径**授权 ——
        // 调用者 cwd 必须等于目标会话 header.cwd（宿主 dsh-tool-session-query 的
        // authorizeTarget 就是这么做的）。旧实现 execute(args) 完全不看 exec，
        // 任何模型/子代理能跨 workspace 读改别人的会话，且 node:fs 写入绕过沙箱。
        await authorizeTarget(exec, sessionId)
        let result
        // 0.5.2（P1）：ops 自 0.2.1 起为 async——不 await 会把 Promise 直接送进 renderResult，
        // list/restore 必抛 TypeError（测试桩曾是同步的故漏检）。
        switch (action) {
          case 'list':
            // 0.52.0：agent 的 list 是**只读**能力，超大会话用尾窗摘要而不是 413 ——
            // 模型至少能看到最近的消息；写动作仍然硬拒（见 opsCommit/opsRestore）。
            result = await ops.list(ctx, sessionId, { tailWindow: true })
            break
          case 'search':
            result = await ops.search(ctx, sessionId, args.query, { limit: args.limit, tailWindow: true })
            break
          case 'text':
            // 0.80.2（P1-2）：模型侧 text 不得返回被回滚/删除/编辑遮蔽的原文
            // （HTTP /text 保持原行为，供面板引用隐藏行）。
            result = await ops.text(ctx, sessionId, args.seq, { tailWindow: true, excludeShadowed: true })
            break
          case 'revert':
            result = await ops.revert(ctx, sessionId, args.seq)
            break
          case 'delete':
            result = await ops.delete(ctx, sessionId, args.seq)
            break
          case 'restore':
            // 0.36.0：upToSeq 是「按轮恢复」的唯一入口，旧实现声明了参数却没传。
            result = await ops.restore(ctx, sessionId, args.seq, args.upToSeq)
            break
          default:
            throw new OpsError(`unknown action: ${action}`, 400)
        }
        // 0.33.2（安全）：list 默认不把已回滚/删除的原文喂回模型 —— 回撤的产品语义
        // 就是从上下文移除；HTTP /messages 仍保留 shadowed 行给恢复 UI 用。
        // 0.55.0：只读动作同样不给模型看已回滚内容（与 list 同一产品语义）。
        const scrubbed = action === 'list' || action === 'search' ? withoutShadowed(result) : result
        return renderResult(action, scrubbed)
      } catch (e) {
        // 0.55.0：带上状态码（HTTP 面一直有，工具面没有 —— 模型分不清「参数错」和
        // 「写冲突」）。
        //
        // 0.57.0（error-surface）：文案必须与 HTTP 面**同一套投影**，不能让模型看到
        // 客户端看不到的东西。旧实现直接 `e.message`，于是：
        //  · 内部诊断 `[resolve: …]`（路由层会剥掉）在工具面照发；
        //  · 绝对路径（`session log /home/…/session.v4.jsonl.zstd has a torn tail`）进模型上下文；
        //  · 同一句损坏日志在 HTTP 是 409 + 修复指引，在工具面是「list failed: corrupt
        //    session log: invalid zstd frame magic」（无状态码、无下一步）。
        // 统一走 errorStatusOf + publicErrorOf：500 只说 internal error（细节进日志），
        // 409 损坏日志给统一修复文案，其余保留可操作的领域文案。
        const status = errorStatusOf(e)
        const label = typeof action === 'string' && action !== '' ? action : 'message_ops'
        const pub = publicErrorOf(e, status, 'tool message_ops/' + label)
        return `${label} failed (${status}): ${pub.error}`
      }
    },
  })
}

/**
 * list / search 结果去掉 shadowed 行（模型不再看到已回滚内容）。
 *
 * 0.55.0：`search` 的命中在 `results` 里（不在 `messages`），旧实现只过滤 messages，
 * 于是工具 search 会把已回滚原文喂回模型 —— 与「回撤就是从上下文移除」的产品语义相反。
 */
function withoutShadowed(r) {
  if (!r || typeof r !== 'object') return r
  const out = { ...r }
  if (Array.isArray(r.messages)) out.messages = r.messages.filter(m => m && m.shadowed !== true)
  if (Array.isArray(r.results)) {
    const kept = r.results.filter(hit => hit && hit.shadowed !== true)
    out.results = kept
    if (Number.isSafeInteger(r.total)) out.total = kept.length
  }
  return out
}

/**
 * 模型工具的目标授权：调用者 cwd 必须等于目标会话 header.cwd。
 *
 * 与宿主 `dsh-tool-session-query/src/workspace-access.ts` 的 authorizeTarget 同口径。
 * 读 header 只解第一帧，成本与标题读取同量级。
 * @param {object} exec 工具执行上下文（宿主传入）
 * @param {string} sessionId 目标会话
 * @returns {Promise<void>} 未通过时抛 403/404
 */
async function authorizeToolTarget(exec, sessionId) {
  const caller =
    exec && exec.agent && exec.agent.session && exec.agent.session.header && typeof exec.agent.session.header.cwd === 'string'
      ? exec.agent.session.header.cwd
      : null
  if (!caller) {
    throw new OpsError(
      'message_ops requires a workspace-bound agent (no session cwd); call it from a session opened in a workspace, not from a detached subagent',
      403,
    )
  }
  if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId', 400)
  const { logPath } = pickSessionDir(sessionId)
  const header = readSessionHeader(logPath)
  // 与宿主 headerAuthorized 同口径：目标 header 没有 cwd（非字符串）也不得放行。
  if (typeof header.cwd !== 'string' || header.cwd !== caller) {
    throw new OpsError(
      'target session belongs to another workspace; only sessions whose cwd equals this agent\'s cwd can be read or changed here',
      403,
    )
  }
}

/** 工具结果 → 模型可读的多行文本。 */
function renderResult(action, r) {
  switch (action) {
    case 'list': {
      const lines = [`session ${r.session.id}`, `running: ${r.running}; total: ${r.total}; visible: ${r.visibleCount}`]
      // 0.52.0：read-only tail window —— 模型必须知道这不是完整会话。
      if (r.partial === true) {
        lines.push(
          r.partialReason === 'log-too-large'
            ? `READ-ONLY tail window: the session log is too large (${r.partialWindowBytes} bytes read, from seq ${r.partialFromSeq ?? '?'}); only the newest ${r.messages.length} messages are listed. Revert/delete/restore are refused on this session.`
            : 'view derived without reading the whole log (the list is complete).',
        )
      }
      for (const m of r.messages) {
        // 0.55.0：`visible` 与 `shadowed` 是两个维度（live 路径下 tool-call 等非 surface
        // 节点 visible=false 但从未被回滚）。旧实现按 visible 标注会把它们说成「已回滚」。
        lines.push(`seq ${m.seq} [${m.shadowed === true ? 'shadowed' : 'visible'}] ${m.role}: ${m.snippet}`)
      }
      return lines.join('\n')
    }
    case 'search': {
      const head = [`matches: ${r.total}${r.total > (r.results ? r.results.length : 0) ? ' (truncated)' : ''}`]
      if (r.partial === true) {
        if (r.partialReason === 'log-too-large') {
          head.push(
            `READ-ONLY tail window (from seq ${r.partialFromSeq ?? '?'}): older matches outside the window are not searched.`,
          )
        } else if (r.partialReason === 'derive-degraded') {
          // P2-5（0.80.4）：尾窗派生降级只有 160 字 snippet 语料且无遮蔽信息；模型
          // 必须知道结果不完整，否则会把「没搜到」当成「不存在」。
          head.push(
            'PARTIAL results (derive-degraded): this session log could not be derived safely, so only the 160-character message snippets were searched and shadow state is unavailable; full text and older content may not be found.',
          )
        } else {
          head.push('PARTIAL results: this search did not cover the full session.')
        }
      }
      for (const hit of r.results || []) {
        head.push(`seq ${hit.seq} [${hit.shadowed === true ? 'shadowed' : 'visible'}] ${hit.role}: ${hit.snippet}`)
      }
      return head.join('\n')
    }
    case 'text':
      // opsText 直接返回字符串（不是对象）；空串表示该 seq 没有可读文本。
      return typeof r === 'string' && r !== '' ? r : '(no readable text at this seq)'
    case 'revert':
    case 'delete':
      return `${r.mode} ok: shadowed ${r.shadowedCount} node(s) from seq ${r.seq}; marker event seq ${r.eventSeq}`
    case 'restore':
      return `restore ok: replayed ${r.restoredCount} message(s) from range ${r.range.startSeq}..${r.range.endSeq} (${r.skipped} skipped); appended event seqs ${r.eventSeqs.join(', ')}`
    default:
      return JSON.stringify(r)
  }
}

/**
 * 容错工具注册：ctx 已带 tools 服务就直接注册；没有就等它出现
 * （ctx.inject 子 fiber，永不 fatal）；dsh-tools 包解析失败也只跳过。
 */
function registerToolTolerantly(ctx, loadDefineTool) {
  // 0.37.3（真机形态）：cordis 的 `ctx.inject(deps, fn)` 回调收到的是**注入命名空间**
  // （服务挂在同名属性上），不一定有 `.get()`。旧实现 `sub.get('tools')` 在后到的
  // 分支会抛 `targetCtx.get is not a function`，把「等 tools 出现」的容错路径变成
  // apply 期异常。这里两种取值都接受。
  const toolsOf = scope =>
    scope && typeof scope.get === 'function' ? scope.get('tools') : scope && scope.tools
  function tryRegister(scope) {
    const tools = toolsOf(scope)
    if (!tools || typeof tools.register !== 'function') return false
    // 动态 import：包缺失时只跳过工具，不拖垮插件的 HTTP 面。
    // loadDefineTool 只给测试注入；生产走真实包。
    const loader = loadDefineTool || (() => import('@deepseek-ai/dsh-tools').then(m => m.defineTool))
    loader()
      .then(defineTool => {
        const ops = {
          list: (c, id, opts) => opsList(c, id, opts),
          search: (c, id, q, opts) => opsSearch(c, id, q, opts),
          // ⚠️ opsText 的签名是 (sessionId, seq, targetCtx, opts) —— 与其它 ops 相反。
          text: (c, id, seq, opts) => opsText(id, seq, c, opts),
          revert: (c, id, seq) => opsCommit(c, 'revert', id, seq),
          delete: (c, id, seq) => opsCommit(c, 'delete', id, seq),
          restore: (c, id, seq, upToSeq) => opsRestore(c, id, seq, upToSeq),
        }
        // ops 始终绑定 apply 期的 ctx（不是 inject 命名空间）—— 工具执行时要用
        // 它解析 sessions/agents；命名空间对象上没有这些解析能力。
        tools.register(createMessageOpsTool({ defineTool, ops, ctx }))
        // 0.37.3：一行成功日志 —— 真机上「工具到底registered 没有」此前只能靠猜
        // （失败有 warn，成功零输出）。
        console.log('[message-ops] tool registered: message_ops')
      })
      // 0.9.0：不再静默吞错。原先 catch(() => {}) 让「工具注册成功与否」完全无从诊断
      // （实测日志里 defineTool / ERR_MODULE_NOT_FOUND 零命中）。
      .catch(e => {
        console.warn(
          '[message-ops] defineTool 注册失败，工具不可用（其余功能不受影响）:',
          e && (e.code || e.message) ? e.code || e.message : e,
        )
      })
    return true
  }
  if (tryRegister(ctx)) return
  ctx.inject(['tools'], sub => {
    tryRegister(sub)
  })
}

// ---------------------------------------------------------------------------
// 插件入口：HTTP 路由 + 容错工具注册
// ---------------------------------------------------------------------------

/**
 * 校验插件配置（0.47.1，srv-audit E19）。
 *
 * 宿主 0.2.3 + `inject=[]` 时 `connection.admit` 不可调用（服务隔离），插件拿不到
 * trustedHosts 判定。此处允许部署方显式配置可信 Host（cordis.yml 的插件 `config`），
 * 让经 `--trusted-host` 暴露的站点仍可用 —— 与宿主判定同条件（同源 + BrowserAuth cookie）。
 *
 * @param {unknown} config cordis 传入的插件配置
 * @returns {{trustedHosts: string[], maxLogBytes: number, lockWaitTimeoutMs: number,
 *   exposeAgentTool: boolean, stageCommitDelayMs: number}} 规范化后的配置
 * @throws {Error} 配置形状非法时 fail loud（不静默忽略）
 */
export function validateConfig(config) {
  if (config === undefined || config === null) {
    return {
      trustedHosts: [],
      maxLogBytes: DEFAULT_MAX_LOG_BYTES,
      lockWaitTimeoutMs: DEFAULT_LOCK_WAIT_TIMEOUT_MS,
      exposeAgentTool: false,
      exposeSessionDeleteTool: false,
      stageCommitDelayMs: DEFAULT_STAGE_COMMIT_DELAY_MS,
    }
  }
  if (typeof config !== 'object' || Array.isArray(config)) throw new Error('dsh-message-ops: config must be an object')
  const unknown = Object.keys(config).filter(
    key =>
      key !== 'trustedHosts' &&
      key !== 'maxLogBytes' &&
      key !== 'lockWaitTimeoutMs' &&
      key !== 'exposeAgentTool' &&
      key !== 'exposeSessionDeleteTool' &&
      key !== 'stageCommitDelayMs',
  )
  if (unknown.length > 0) throw new Error(`dsh-message-ops: unknown config key "${unknown[0]}"`)
  let maxLogBytes = DEFAULT_MAX_LOG_BYTES
  if (config.maxLogBytes !== undefined) {
    const v = config.maxLogBytes
    if (!Number.isSafeInteger(v) || v < 1024 * 1024 || v > 1024 * 1024 * 1024) {
      throw new Error('dsh-message-ops: maxLogBytes must be an integer between 1048576 (1MB) and 1073741824 (1GB)')
    }
    maxLogBytes = v
  }
  // 0.58.0（并发面）：同会话写排队上限。0 = 不限（旧行为，留给「写确实可能很慢」的
  // 部署）；上限 5 分钟，避免把「无限等待」伪装成一个很大的默认值。
  let lockWaitTimeoutMs = DEFAULT_LOCK_WAIT_TIMEOUT_MS
  if (config.lockWaitTimeoutMs !== undefined) {
    const v = config.lockWaitTimeoutMs
    if (!Number.isSafeInteger(v) || v < 0 || v > 300000) {
      throw new Error('dsh-message-ops: lockWaitTimeoutMs must be an integer between 0 (no limit) and 300000 (5 minutes)')
    }
    lockWaitTimeoutMs = v
  }
  // 0.66.0（opencode 级回撤）：stage 之后的「无操作自动提交」延迟。0 = 不自动提交
  // （只靠提交按钮与 `agent/pre-step`）；上限 2 分钟。
  let stageCommitDelayMs = DEFAULT_STAGE_COMMIT_DELAY_MS
  if (config.stageCommitDelayMs !== undefined) {
    const v = config.stageCommitDelayMs
    if (!Number.isSafeInteger(v) || v < 0 || v > 120000) {
      throw new Error('dsh-message-ops: stageCommitDelayMs must be an integer between 0 (never) and 120000 (2 minutes)')
    }
    stageCommitDelayMs = v
  }
  // 0.62.0：agent 工具默认**不注册**（用户要求）——模型侧不该默认获得改写会话历史的能力；
  // 需要时显式 `config.exposeAgentTool: true` 打开（代码路径与 0.61.0 完全一致）。
  let exposeAgentTool = false
  if (config.exposeAgentTool !== undefined) {
    if (typeof config.exposeAgentTool !== 'boolean') throw new Error('dsh-message-ops: exposeAgentTool must be a boolean')
    exposeAgentTool = config.exposeAgentTool
  }
  let exposeSessionDeleteTool = false
  if (config.exposeSessionDeleteTool !== undefined) {
    if (typeof config.exposeSessionDeleteTool !== 'boolean') throw new Error('dsh-message-ops: exposeSessionDeleteTool must be a boolean')
    exposeSessionDeleteTool = config.exposeSessionDeleteTool
  }
  const raw = config.trustedHosts
  if (raw === undefined) return { trustedHosts: [], maxLogBytes, lockWaitTimeoutMs, exposeAgentTool, exposeSessionDeleteTool, stageCommitDelayMs }
  if (!Array.isArray(raw)) throw new Error('dsh-message-ops: trustedHosts must be an array of host names')
  const hosts = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') throw new Error('dsh-message-ops: trustedHosts entries must be non-empty strings')
    if (/^[^:/]*:/.test(item) || item.includes('/')) throw new Error(`dsh-message-ops: trustedHosts entry "${item}" must be a bare host name (no port, no scheme)`)
    hosts.push(item.trim().toLowerCase())
  }
  return { trustedHosts: hosts, maxLogBytes, lockWaitTimeoutMs, exposeAgentTool, exposeSessionDeleteTool, stageCommitDelayMs }
}



export function apply(ctx, config) {
  const __cfg = validateConfig(config)
  __maxLogBytes = __cfg.maxLogBytes
  setLockWaitTimeoutMs(__cfg.lockWaitTimeoutMs)
  __stageCommitDelayMs = __cfg.stageCommitDelayMs
  // 诊断（0.5.4 调试，0.68.4 收紧）：只在 `DSH_MESSAGE_OPS_DEBUG` 打开时打印。
  // 冷启动审计 D6：全新 DSH_HOME 每次启动固定刷诊断行，而 `sessions=undefined` 很容易
  // 被用户当成故障。排障时按需打开：`DSH_MESSAGE_OPS_DEBUG=1 dsh web`。
  if (debugEnabled()) try {
    const names = ['sessions', 'agents', 'sessionController', 'sessionList', 'session-manager']
    const parts = names.map(n => {
      const v = ctx.get(n)
      return n + '=' + (v == null ? String(v) : typeof v)
    })
    const ses = ctx.get('sessions')
    const hasList = ses && ses.list != null
    const hasSnap = hasList && typeof ses.list.getSnapshot === 'function'
    console.log(
      '[message-ops] session services: ' +
        parts.join(' ') +
        ' | sessions.list=' +
        hasList +
        ' getSnapshot=' +
        hasSnap +
        (ses ? ' keys=' + Object.keys(ses).slice(0, 12).join('|') : ''),
    )
  } catch (e) {
    console.log('[message-ops] probe failed: ' + e)
  }
  const captured = captureServices(ctx)
  if (debugEnabled()) {
    console.log('[message-ops] captured services: sessions=' + !!captured.sessions + ' agents=' + !!captured.agents)
  }

  function registerHttp(host, targetCtx) {
    // 主插件全部路由统一包一层：无 body 方法带 body 的请求强制 Connection: close。
    const registerRoute = spec =>
      host.register({
        ...spec,
        handler:
          spec && typeof spec.handler === 'function'
            ? async (req, res) => {
                guardBodylessRequest(req, res)
                return spec.handler(req, res)
              }
            : spec && spec.handler,
      })

    // --- GET /api/message-ops/messages：消息列表（只读） ---------------------
    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/messages',
          handler: async (req, res) => {
            if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
            if (!(await fence(targetCtx, req, res))) return
            try {
              const url = new URL(req.url, 'http://localhost')
              // 0.58.0（since 增量）：`since` 是客户端上次看到的**日志 seq 水位**。
              // 参数缺省 = 全量（旧客户端、dock、工具面行为完全不变）；参数存在但
              // 不是「非负安全整数」→ 400 `invalid since`（负数 / 小数 / 十六进制 /
              // 空串 / 超出 2^53-1 都算非法）。会话不存在仍是 pickSessionDir 的 404。
              let cursorParam
              try {
                cursorParam = parseSinceParam(url.searchParams.get('since'))
              } catch (parseError) {
                if (parseError && parseError.code === 'INVALID_SINCE') {
                  return sendJson(res, 400, { ok: false, error: 'invalid since' })
                }
                throw parseError
              }
              const listSid = url.searchParams.get('sessionId') || ''
              // 0.66.0（opencode 级回撤）：有未提交 stage 时，行状态由 stage 决定，
              // 增量前缀可能已经「看起来」不一样（staged 标记）—— 直接回全量，
              // 避免客户端把两个版本的前缀混在一起（安全方向）。
              const pendingStage = readStage(listSid)
              const payload = stageOverlayOf(
                  await opsList(targetCtx, listSid, {
                    // 0.50.0：`view` 大小写不敏感（旧实现只认全小写 `compact`，
                    // `view=COMPACT` 会静默退回全量视图 —— 客户端拿到的载荷差异巨大，
                    // 排查时极易误判）。未知值仍按全量处理。
                    compact: String(url.searchParams.get('view') || '').trim().toLowerCase() === 'compact',
                    // 0.52.0：GET /messages 是唯一允许在超大会话上降级为只读尾窗的
                    // 接口（磁盘路径 413 的替代）；其他读接口与写接口保持 413。
                    tailWindow: true,
                    // 0.66.2（缓存命中）：有 stage 也**不**强制全量。stage 只是给已有行
                    // 加一个标记（不改 seq/可见性语义），客户端按响应里的 `stage`
                    // 本地推导即可（见 client 的 applyStageToRows）。旧写法强制 full，
                    // 等于「只要有人点了回撤，所有客户端的 since 缓存全部作废」。
                    ...(cursorParam.present ? { since: cursorParam.since } : {}),
                  }),
                  pendingStage,
                )
              return sendJson(res, 200, { ...payload, stageSupported: true })
            } catch (err) {
              const pub = publicErrorOf(err, errorStatusOf(err))
              return sendJson(res, pub.status, { ok: false, error: pub.error })
            }
          },
        }),
      'dsh-message-ops: messages route',
    )

    // --- GET /api/message-ops/search：会话内全文搜索（服务端，匹配 snippet 之外） --
    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/search',
          handler: async (req, res) => {
            if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
            if (!(await fence(targetCtx, req, res))) return
            try {
              const url = new URL(req.url, 'http://localhost')
              const limitRaw = url.searchParams.get('limit')
              const limit = strictIntParam(limitRaw)
              if (limitRaw !== null && limit === undefined) {
                return sendJson(res, 400, { ok: false, error: 'invalid limit' })
              }
              return sendJson(
                res,
                200,
                await opsSearch(targetCtx, url.searchParams.get('sessionId') || '', url.searchParams.get('q') || '', {
                  role: url.searchParams.get('role') || null,
                  limit,
                  // 0.53.0：只读检索可以用尾窗；写路径不受影响。
                  tailWindow: true,
                }),
              )
            } catch (err) {
              const pub = publicErrorOf(err, errorStatusOf(err))
              return sendJson(res, pub.status, { ok: false, error: pub.error })
            }
          },
        }),
      'dsh-message-ops: search route',
    )

    // --- GET /api/message-ops/text：单条消息全文（0.5.2 引用按钮按需取） ----------
    // assistant 消息的 fullText 不在 messages 列表里（载荷控制），quote/铅笔点击时单取。
    // 0.25.0：改走 opsText —— 复用 loadDerived 的派生缓存，不再每次全量重读日志。
    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/text',
          handler: async (req, res) => {
            if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
            if (!(await fence(targetCtx, req, res))) return
            try {
              const url = new URL(req.url, 'http://localhost')
              const sessionId = url.searchParams.get('sessionId') || ''
              const seqRaw = url.searchParams.get('seq')
              const seq = strictIntParam(seqRaw)
              if (seq === undefined) {
                return sendJson(res, 400, { ok: false, error: 'invalid seq' })
              }
              // 尾窗模式（超大会话的磁盘路径）：尾窗内的消息行仍可取全文并标 partial；
              // 窗口外/未索引 → 413（文案带窗口起点），不回 404 误导「消息不存在」。
              const meta = {}
              const text = await opsText(sessionId, seq, targetCtx, { tailWindow: true, meta })
              return sendJson(res, 200, {
                ok: true,
                seq,
                text,
                ...(meta.partial === true ? { partial: true, partialFromSeq: meta.partialFromSeq ?? null } : {}),
              })
            } catch (err) {
              const pub = publicErrorOf(err, errorStatusOf(err))
              return sendJson(res, pub.status, { ok: false, error: pub.error })
            }
          },
        }),
      'dsh-message-ops: text route',
    )

    // --- POST revert / delete：live-session surface replace ------------------
    const commitHandler = mode => async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
      if (!(await writeFence(targetCtx, req, res))) return
      const body = await readFencedBody(req, res)
      if (body === undefined) return
      if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { ok: false, error: INVALID_BODY_COPY })
      // 0.58.0（并发面）：请求方断开 → 排队中的等待者立刻退出（已开始写不放弃）。
      const disconnect = disconnectSignalOf(req, res)
      try {
        const out = await withOpId(
          body,
          () => opsCommit(targetCtx, mode, body.sessionId, body.seq, { signal: disconnect.signal }),
          '/api/message-ops/' + mode,
        )
        return sendJson(res, 200, out)
      } catch (err) {
        return sendFailure(res, err)
      } finally {
        disconnect.release()
      }
    }

    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/revert',
          handler: commitHandler('revert'),
        }),
      'dsh-message-ops: revert route',
    )

    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/delete',
          handler: commitHandler('delete'),
        }),
      'dsh-message-ops: delete route',
    )

    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/edit',
          handler: commitHandler('edit'),
        }),
      'dsh-message-ops: edit route',
    )

    // --- POST restore：回滚恢复（重放语义，见 ops-core.js 注释） --------------
    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/restore',
          handler: async (req, res) => {
            if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
            if (!(await writeFence(targetCtx, req, res))) return
            const body = await readFencedBody(req, res)
            if (body === undefined) return
            if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { ok: false, error: INVALID_BODY_COPY })
            try {
              // 0.8.0：body.upToSeq 存在 → 按轮步进恢复（只到该 seq）
              // 0.33.2：不得用 Number() 强转（"2"/true/[] 都会被接受）。
              if (body.upToSeq !== undefined && body.upToSeq !== null && !Number.isSafeInteger(body.upToSeq)) {
                return sendJson(res, 400, { ok: false, error: 'invalid upToSeq' })
              }
              // 0.41.2（srv-audit D20）：discard 只接受布尔。旧实现 `=== true` 把
              // "true"/1 静默当 false（用户以为丢弃了、实际执行了恢复）。
              if (body.discard !== undefined && typeof body.discard !== 'boolean') {
                return sendJson(res, 400, { ok: false, error: 'invalid discard (boolean expected)' })
              }
              // 0.51.0（dock-audit B1）：discard 是「整条标记停用」，没有按轮语义。
              // 旧实现把 `upToSeq` 静默忽略 —— 调用方以为只丢弃到某一轮，实际整段
              // 永久不再可恢复（贴条消失、日志里只剩 disabled 记账）。参数矛盾必须 400。
              if (body.discard === true && body.upToSeq !== undefined && body.upToSeq !== null) {
                return sendJson(res, 400, {
                  ok: false,
                  error: 'invalid upToSeq (discard stops the whole marker; upToSeq cannot be combined with discard)',
                })
              }
              // 0.58.0（并发面）：同 revert/delete —— 断连即退出排队。
              const disconnect = disconnectSignalOf(req, res)
              try {
                const out = await withOpId(
                  body,
                  () =>
                    opsRestore(
                      targetCtx,
                      body.sessionId,
                      body.seq,
                      body.upToSeq === undefined || body.upToSeq === null ? undefined : body.upToSeq,
                      body.discard === true,
                      { signal: disconnect.signal },
                    ),
                  '/api/message-ops/restore',
                )
                return sendJson(res, 200, out)
              } finally {
                disconnect.release()
              }
            } catch (err) {
              return sendFailure(res, err)
            }
          },
        }),
      'dsh-message-ops: restore route',
    )

    // --- 0.66.0（opencode 级回撤）：stage / commit / cancel -------------------
    // 交互路径只写一个 JSON 元数据文件（实测 p95 < 0.05ms），日志写留到提交时；
    // 提交由三个时机驱动：显式提交、`agent/pre-step`、stageCommitDelayMs 定时。
    const stageBody = async (req, res) => {
      if (!(await writeFence(targetCtx, req, res))) return undefined
      const body = await readFencedBody(req, res)
      if (body === undefined) return undefined
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: INVALID_BODY_COPY })
        return undefined
      }
      return body
    }

    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/stage',
          handler: async (req, res) => {
            if (req.method !== 'POST') {
              return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
            }
            {
              const body = await stageBody(req, res)
              if (body === undefined) return undefined
              try {
                if (typeof body.sessionId !== 'string' || body.sessionId.length === 0 || !isSessionId(body.sessionId)) {
                  return sendJson(res, 400, { ok: false, error: 'invalid sessionId' })
                }
                // 与 opencode 的 `SessionPrompt.assertNotBusy` 对齐：会话正在跑回合时
                // 不允许登记待提交动作 —— 否则提交会在回合中途改 surface，宿主拒绝整份日志。
                if (isRunning(targetCtx, body.sessionId)) {
                  return sendJson(res, 409, { ok: false, error: 'session is running; stop it first' })
                }
                const stage = writeStage({
                  sessionId: body.sessionId,
                  kind: body.kind,
                  seq: body.seq,
                  upToSeq: body.upToSeq === undefined ? null : body.upToSeq,
                  opId: body.opId,
                  ttlMs: __stageCommitDelayMs,
                })
                scheduleStageCommit(targetCtx, stage)
                return sendJson(res, 200, { ok: true, stage: stageSummary(stage) })
              } catch (err) {
                if (/^invalid /.test(String(err && err.message))) {
                  return sendJson(res, 400, { ok: false, error: String(err.message) })
                }
                const mapped = storageError('stage the action', 'the stage file', err, { logUnchanged: false })
                return sendFailure(res, mapped)
              }
            }
          },
        }),
      'dsh-message-ops: stage route',
    )

    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/stage/state',
          handler: async (req, res) => {
            if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
            if (!(await fence(targetCtx, req, res))) return
            try {
              const url = new URL(req.url, 'http://localhost')
              const sid = url.searchParams.get('sessionId') || ''
              return sendJson(res, 200, { ok: true, stage: stageSummary(readStage(sid)) })
            } catch (err) {
              const pub = publicErrorOf(err, errorStatusOf(err))
              return sendJson(res, pub.status, { ok: false, error: pub.error })
            }
          },
        }),
      'dsh-message-ops: stage state route',
    )

    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/stage/commit',
          handler: async (req, res) => {
            if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
            const body = await stageBody(req, res)
            if (body === undefined) return undefined
            if (typeof body.sessionId !== 'string' || body.sessionId.length === 0 || !isSessionId(body.sessionId)) {
              return sendJson(res, 400, { ok: false, error: 'invalid sessionId' })
            }
            const disconnect = disconnectSignalOf(req, res)
            try {
              // 0.80.5：stage 代际纳入幂等指纹；读取失败/不存在时为 null（重试已提交动作仍可命中）。
              const stage = readStage(body.sessionId)
              const stageIdentity = stage
                ? `${stage.kind}|${stage.seq}|${stage.upToSeq === null ? 'null' : stage.upToSeq}|${stage.createdAt}|${stage.opId || ''}`
                : null
              const out = await withOpId(
                body,
                () => commitStage(targetCtx, body.sessionId, { signal: disconnect.signal }),
                '/api/message-ops/stage/commit',
                stageIdentity,
              )
              return sendJson(res, 200, out)
            } catch (err) {
              return sendFailure(res, err)
            } finally {
              disconnect.release()
            }
          },
        }),
      'dsh-message-ops: stage commit route',
    )

    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/stage/cancel',
          handler: async (req, res) => {
            if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
            const body = await stageBody(req, res)
            if (body === undefined) return undefined
            if (typeof body.sessionId !== 'string' || body.sessionId.length === 0 || !isSessionId(body.sessionId)) {
              return sendJson(res, 400, { ok: false, error: 'invalid sessionId' })
            }
            if (stageCommitInFlight(body.sessionId)) {
              // 0.66.4（F3）：提交已经在写日志了，此时「撤销」不可能真的撤销 ——
              // 旧实现照样返回 cancelled:true，客户端显示「日志未改动」，实际回滚已生效。
              return sendJson(res, 409, { ok: false, error: 'commit in progress; the rollback is already being written' })
            }
            const key = bareStageId(body.sessionId)
            const timer = stageTimers.get(key)
            if (timer) {
              clearTimeout(timer)
              stageTimers.delete(key)
            }
            let cancelled = false
            try {
              cancelled = clearStage(body.sessionId)
              autoCommitFailedGeneration.delete(key)
            } catch (err) {
              return sendFailure(res, storageError('cancel the staged action', 'the stage file', err, { logUnchanged: false }))
            }
            return sendJson(res, 200, { ok: true, cancelled })
          },
        }),
      'dsh-message-ops: stage cancel route',
    )

    // --- Session trash：删除整条会话（可逆），列表 / 恢复 / 永久清理 ----------
    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/session/trash',
          handler: async (req, res) => {
            if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
            if (!(await fence(targetCtx, req, res))) return
            try {
              // 0.33.7（sec L2）：GET 不得有删除副作用。过期条目的清理改在
              // 会话删除/回收站动作（POST）里做。
              return sendJson(res, 200, { ok: true, entries: await listTrash(targetCtx) })
            } catch (err) {
              const pub = publicErrorOf(err, errorStatusOf(err))
              return sendJson(res, pub.status, { ok: false, error: pub.error })
            }
          },
        }),
      'dsh-message-ops: session trash route',
    )

    /**
     * 0.68.2（幂等）：把 `body.opId` 变成「可安全重试」。
     *
     * 客户端为每个用户动作生成一个 opId，重试复用；服务端命中就返回首次结果，
     * 不再执行第二遍（`/restore` 重复执行会追加两份重放副本，实测事故的一半原因）。
     * 只缓存**成功**结果；失败照常抛，让重试真的再试一次。
     * @param {object} body 已解析的请求体
     * @param {Function} run 真正的执行函数（返回要回给客户端的对象）
     * @returns {Promise<object>} 首次结果或缓存结果（附 `idempotent:true`）
     */
    const withOpId = async (body, run, route, stageIdentity = null) => {
      const opId = body && body.opId
      if (!OpIdStore.isValid(opId)) return run()
      const base = opIdFingerprint(route || '', body)
      const fingerprint = stageIdentity ? `${base}|stage:${stageIdentity}` : base
      try {
        const { result, idempotent } = await opIdStore.run(opId, fingerprint, run)
        if (!idempotent) return result
        return result && typeof result === 'object' && !Array.isArray(result)
          ? { ...cloneIdempotentResult(result), idempotent: true }
          : result
      } catch (error) {
        if (error instanceof OpIdConflictError) throw new OpsError(error.message, 409)
        throw error
      }
    }

    const sessionAction = (path, action) =>
      targetCtx.effect(
        () =>
          registerRoute({
            kind: 'exact',
            path,
            handler: async (req, res) => {
              if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
              if (!(await writeFence(targetCtx, req, res))) return
              const body = await readFencedBody(req, res)
              if (body === undefined) return
              if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { ok: false, error: INVALID_BODY_COPY })
              // 0.58.0（并发面）：session delete/restore/purge 与消息级写共用会话锁，
              // 断连同样必须让等待者退出（否则一次误关标签页会占住队列位 10s）。
              const disconnect = disconnectSignalOf(req, res)
              try {
                // 0.68.2：同一 opId 的重试直接返回首次结果（不再执行第二遍）。
                const out = await withOpId(
                  body,
                  () => action(targetCtx, body, { signal: disconnect.signal }),
                  path,
                )
                return sendJson(res, 200, out)
              } catch (err) {
                return sendFailure(res, err)
              } finally {
                disconnect.release()
              }
            },
          }),
        'dsh-message-ops: ' + path,
      )

    // 0.70.0：`mode` 决定「移入回收站」还是「永久删除」。
    // 缺省 `trash` = 与 0.69.x 完全一致（7 天可恢复）；`purge` = 当场彻底删除、
    // 不进回收站、live 会话也不需要重启宿主（见 session-trash.js 的 purgeSessionDirect）。
    sessionAction('/api/message-ops/session/delete', async (c, b, opts) => {
      const mode = b.mode === undefined || b.mode === null ? 'trash' : b.mode
      if (mode !== 'trash' && mode !== 'purge') {
        throw new OpsError('invalid mode (expected "trash" or "purge")', 400)
      }
      if (mode === 'purge') return purgeSessionDirect(c, b.sessionId, b.confirmTitle, opts)
      const out = await deleteSessionToTrash(c, b.sessionId, b.confirmTitle, opts)
      // 顺带清理过期回收站条目（GET 已改为只读）。
      try {
        await listTrash(c, { purgeExpired: true })
      } catch {
        /* 清理失败不影响删除结果 */
      }
      return out
    })
    // 0.68.0：批量删除（设置页「会话清理」）。逐条串行、部分成功；默认级联子代理后代。
    sessionAction('/api/message-ops/session/delete-batch', (c, b, opts) => {
      if (b.mode !== undefined && b.mode !== 'trash' && b.mode !== 'purge') {
        throw new OpsError('invalid mode (expected "trash" or "purge")', 400)
      }
      if (b.cascade !== undefined && typeof b.cascade !== 'boolean') {
        throw new OpsError('invalid cascade (boolean expected)', 400)
      }
      return deleteSessionsBatch(c, b, opts)
    })
    // 0.68.1：批量还原（按 cascadeOf 成组恢复；逐条部分成功）。
    sessionAction('/api/message-ops/session/restore-batch', (c, b, opts) => restoreTrashBatch(c, b, opts))
    // 0.68.0：回收站一键清空。`confirm:true` 是服务端强制的显式确认（不可逆动作）。
    sessionAction('/api/message-ops/session/purge-all', (c, b, opts) => {
      if (b.confirm !== true) throw new OpsError('invalid confirm (true is required to empty the trash)', 400)
      if (b.force !== undefined && typeof b.force !== 'boolean') {
        throw new OpsError('invalid force (boolean expected)', 400)
      }
      return purgeAllTrash(c, { ...opts, confirm: true, force: b.force === true })
    })
    sessionAction('/api/message-ops/session/restore', (c, b, opts) => restoreTrash(c, b.trashId, opts))
    // 0.64.0：`force` 是显式的危险动作 —— 宿主仍加载着会话时立刻删掉整个会话目录
    // （不删目录只删日志会被宿主下一次 `open(path,'a')` 重新创建成无 header 的半截
    // 日志）。前端会在延后横幅里二次确认；这里只做类型校验。
    sessionAction('/api/message-ops/session/purge', (c, b, opts) => {
      if (b.force !== undefined && typeof b.force !== 'boolean') {
        throw new OpsError('invalid force (boolean expected)', 400)
      }
      return purgeTrash(c, b.trashId, { ...opts, force: b.force === true })
    })
    // 0.64.0：界面偏好（回收站入口显示位置）。GET 只读、POST 原子写偏好文件；
    // 与会话日志无关，因此不需要会话写锁，只走入口围栏 + JSON Content-Type。
    targetCtx.effect(
      () =>
        registerRoute({
          kind: 'exact',
          path: '/api/message-ops/prefs',
          handler: async (req, res) => {
            try {
              if (req.method !== 'GET' && req.method !== 'POST') {
                return sendJson(res, 405, { ok: false, error: 'method not allowed' }, earlyRejectHeaders(req))
              }
              if (req.method === 'GET') {
                if (!(await fence(targetCtx, req, res))) return
                return sendJson(res, 200, { ok: true, prefs: readPrefs() })
              }
              if (!(await writeFence(targetCtx, req, res))) return
              const body = await readFencedBody(req, res)
              if (body === undefined) return
              if (!body || typeof body !== 'object' || Array.isArray(body)) {
                return sendJson(res, 400, { ok: false, error: 'invalid request body: expected a JSON object with trashLocation' })
              }
              if (body.trashLocation !== undefined && !TRASH_LOCATIONS.includes(body.trashLocation)) {
                return sendJson(res, 400, {
                  ok: false,
                  error: 'invalid trashLocation (expected settings|sidebar|floating)',
                })
              }
              let prefs
              try {
                prefs = writePrefs(body.trashLocation === undefined ? {} : { trashLocation: body.trashLocation })
              } catch (err) {
                throw storageError('save prefs', 'the preferences file', err, { logUnchanged: false })
              }
              return sendJson(res, 200, { ok: true, prefs })
            } catch (err) {
              const pub = publicErrorOf(err, errorStatusOf(err))
              return sendJson(res, pub.status, { ok: false, error: pub.error })
            }
          },
        }),
      'dsh-message-ops: prefs route',
    )
  }

  // 0.35.6：**不得**在 `workspace/session-unarchiving` 上注册 listener。
  // 真机 A/B 证明：只要注册（即使 listener 立即返回、不抛错），宿主的
  // unarchive RPC 就报 `gateway/internal`（诊断版 listener 内日志从未执行）。
  // 保护性拦截因此放弃；回收站恢复走插件自己的 Restore，宿主限制记录在
  // docs/revert-restore-audit.md。

  const ws = ctx.get('webServer')
  if (ws !== undefined) registerHttp(ws, ctx)
  else ctx.inject(['webServer'], sub => registerHttp(sub.webServer, sub))

  // 0.62.0：模型侧工具默认关闭（见 validateConfig 的 exposeAgentTool 注释）。
  if (__cfg.exposeAgentTool) registerToolTolerantly(ctx)
  else console.log('[message-ops] agent tool disabled (config.exposeAgentTool=false)')

  // 代码级合并：会话管理 Host 路由与原 dsh-session-delete 的 Host 装配。
  // 两者都直接使用本插件的 ctx；客户端也由同一个 client bundle 装配。
  try { sessionManagerApply(ctx) } catch (err) {
    console.warn('[message-ops] merged session-manager apply failed:', err && err.message ? err.message : String(err))
  }
  if (__cfg.exposeSessionDeleteTool) {
    try {
      ctx.inject(['tools'], sub => sessionDeleteApply(sub, { exposeAgentTool: true }))
    } catch (err) {
      console.warn('[message-ops] merged session-delete tool apply failed:', err && err.message ? err.message : String(err))
    }
  }

  // 0.66.0（opencode 级回撤）：`agent/pre-step` 是 DSH 的 `prompt() → cleanup()`。
  // 该会话还有未提交 stage → 先提交，再放行这一轮（模型永远看不到未提交的回撤）。
  // 提交失败返回 reject：宁可这一轮不发模型请求，也不让用户已回撤的内容重新进入上下文。
  // 有些极简宿主/测试桩不提供 `ctx.on`（没有 waterfall 支持）：跳过闸而不是抛错。
  const canListen = !!(ctx && typeof ctx.on === 'function')
  if (canListen)
    ctx.effect(() => {
    const off = ctx.on('agent/pre-step', async (payload, next) => {
      const sid = stageSessionIdOfAgent(payload && payload.agent)
      if (!sid) return next()
      if (!readStage(sid)) return next()
      if (payload && payload.signal && payload.signal.aborted) return next()
      try {
        const out = await commitStage(ctx, sid, { signal: payload && payload.signal, reason: 'pre-step' })
        // live 路径提交会**同步**更新宿主 surface，因此本轮请求看到的是截断后的历史。
        // 若回落到磁盘路径（宿主没加载该会话 / 服务不可见），宿主 surface 还是旧的 ——
        // 这时放行等于让模型看到用户已经回撤的内容（正是用户报的「视觉与实际不符」）。
        // 宁可 reject 这一轮（宿主记为 blocked），也不静默给出错误上下文。
        if (out && out.dropped === true) return next()
        if (out && out.disk === true) {
          console.warn('[message-ops] staged action committed via the disk path; blocking this step so the model cannot see the rolled-back tail')
          return { kind: 'reject' }
        }
      } catch (error) {
        const message = String((error && error.message) || error)
        console.warn('[message-ops] staged action could not be committed before the step; rejecting this turn:', message)
        return { kind: 'reject' }
      }
      return next()
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, 'dsh-message-ops: staged action commit gate')

  // 0.66.0：重启后残留的 stage —— 过期的丢弃，未过期的按 commitAt 预约提交。
  //
  // 0.68.4（冷启动审计 D8）：宿主在极少数时机可能对同一插件**重放 apply**（实测在
  // 「首个客户端请求到达」后出现过第二轮 apply，未在冻结版本复现）。启动清扫若跟着
  // 重跑，第二次时宿主服务已就绪、`deferred purge` 的 live 判据会从「服务不可见」变成
  // 「可见」—— 前者照删、后者只延后，语义会随重放时机漂移。清扫本身是幂等的，
  // 但**语义**不该依赖 apply 次数，所以用进程级 latch 只跑一次。
  ctx.effect(() => {
    if (bootSweepsScheduled) return () => {}
    bootSweepsScheduled = true
    const timer = setTimeout(() => {
      try {
        sweepStagesOnStart(ctx)
      } catch (error) {
        console.warn('[message-ops] staged action sweep failed:', String((error && error.message) || error))
      }
    }, 0)
    return () => {
      clearTimeout(timer)
      for (const pending of stageTimers.values()) clearTimeout(pending)
      stageTimers.clear()
    }
  }, 'dsh-message-ops: staged action startup sweep')

  // 0.63.0：上次运行里点过「永久删除」但文件被宿主占用的回收站条目，趁本次启动
  // 还没加载任何会话时补做删除（0.33.7 禁止把删除副作用放进 GET，所以不能放在
  // 回收站列表请求里）。延迟一拍让宿主把启动期会话注册跑完；失败只记日志。
  ctx.effect(() => {
    if (bootPurgeSweepScheduled) return () => {}
    bootPurgeSweepScheduled = true
    let retryTimer = null
    const runSweep = attempt => {
      sweepDeferredPurges(ctx)
        .then(result => {
          if (result.swept.length > 0) console.log('[message-ops] deferred purge swept:', result.swept.join(', '))
          // 0.68.4（冷启动审计 D1）：启动期 setTimeout(0) 往往早于宿主注册
          // storageDomain/workspaceRegistry，元数据清不掉就会永久残留（实测随条目线性积累）。
          // 条目已被保留并标记 metaPending —— 在同一进程内等 2s 再补一次，服务此时已就绪。
          if (result.retryNeeded && attempt < 2 && !retryTimer) {
            retryTimer = setTimeout(() => {
              retryTimer = null
              runSweep(attempt + 1)
            }, 2000)
            retryTimer.unref?.()
          }
        })
        .catch(error => console.warn('[message-ops] deferred purge sweep failed:', String((error && error.message) || error)))
    }
    const timer = setTimeout(() => runSweep(0), 0)
    return () => {
      clearTimeout(timer)
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, 'dsh-message-ops: deferred purge sweep')
}

export default { name, inject, apply }
