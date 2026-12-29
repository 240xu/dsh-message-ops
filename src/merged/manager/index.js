/**
 * dsh-session-manager — Host half.
 *
 * Owns the `/session-manager/api` JSON endpoint used by the Settings section:
 *   list        { }                 → every stored/live session row
 *   details     { sessionId }       → bounded per-session snapshot
 *   archive     { sessionId }       → add to the workspace archive set
 *   unarchive   { sessionId }       → remove from the archive set
 *   delete      { sessionId }       → shared deletion implementation
 *   delete-file { sessionId, path } → delete one produced file
 *   open-folder { sessionId }       → open the record directory in the OS
 *   folder-path { sessionId }       → record directory path (legacy helper)
 *   session-file-path { sessionId } → exact stored log-file path
 *   agent-tools { }                 → state of the two optional agent-tool switches
 *   set-agent-tool { id, enabled }  → enable/disable one optional agent tool
 *
 * The endpoint trusts the Host's route admission completely (Host/Origin
 * fencing and authentication are the Harness's responsibility); this plugin
 * adds no request-trust fence of its own.
 *
 * @module dsh-session-manager
 */
import { stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import {
  OpsError,
  assertSessionId,
  buildDetails,
  captureServices,
  findSessionDirs,
  listSessions,
  sessionLogFilePath,
  serviceOf,
  sessionExists,
  snapshotOf,
  variantsOf,
} from './session-data.js'
import { deleteProducedFile, deleteSession } from './delete-core.js'
import { agentToolsState, setAgentTool } from './agent-tools.js'
import { unarchiveByVariant } from '../../session-trash.js'
import { withSessionLock } from '../../write-lock.js'

const name = 'dsh-session-manager'
/** No hard service dependency: every service is captured through `ctx.inject`. */
const inject = []
/**
 * 代码级合并后本模块不再作为独立 Cordis 插件加载，主插件也不读取该 Config；
 * 保留空对象导出即可。此前顶层静态 import `@deepseek-ai/schemastery` 会让
 * 未安装宿主依赖的测试/CI 环境在加载 `src/index.js` 时直接 ERR_MODULE_NOT_FOUND。
 */
const Config = {}

/** Methods the endpoint answers; anything else is a 404. */
const API_METHODS = new Set(['list', 'details', 'archive', 'unarchive', 'delete', 'delete-file', 'open-folder', 'folder-path', 'session-file-path', 'agent-tools', 'set-agent-tool'])
/** JSON request bodies above this size are rejected. */
const MAX_BODY_BYTES = 1024 * 1024
/** 请求体总读取时限（毫秒）：慢速/半关闭流不能永久占住 handler。 */
const BODY_READ_TIMEOUT_MS = 30_000
/** 运行期可调（仅测试钩子；生产默认 30s 不变）。 */
let __bodyReadTimeoutMs = BODY_READ_TIMEOUT_MS
/** 超限后最多继续排空这么多字节，超过则停止读取并关闭连接。 */
const BODY_DRAIN_LIMIT_BYTES = 4 * 1024 * 1024
/** JSON 最大嵌套深度：避免后续递归处理/指纹计算栈溢出。 */
const MAX_JSON_DEPTH = 64
/** Repeated "open folder" clicks on one directory inside this window are ignored. */
const OPEN_FOLDER_THROTTLE_MS = 500

/**
 * Read one HTTP header as a string.
 * @param headers - incoming headers.
 * @param key - lowercase header name.
 * @returns the value, or `undefined`.
 */
function headerValue(headers, key) {
  const value = headers[key]
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

/**
 * Write one JSON response.
 * @param res - response to own.
 * @param status - HTTP status.
 * @param body - JSON-serializable body.
 * @returns nothing.
 */
function sendJson(res, status, body, extraHeaders) {
  if (res.headersSent || res.writableEnded === true || res.destroyed === true) return
  let finalStatus = status
  let payload
  try {
    payload = JSON.stringify(body)
  } catch (error) {
    console.error(
      '[message-ops] session-manager response serialization failed:',
      error instanceof Error ? error.message : String(error),
    )
    finalStatus = 500
    payload = JSON.stringify({
      ok: false,
      error: { code: 'internal', message: 'internal error (details in the dsh server log)' },
    })
  }
  if (payload === undefined) payload = 'null'
  res.writeHead(finalStatus, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders || {}),
  })
  res.end(payload)
}

/**
 * Write the success envelope.
 * @param res - response to own.
 * @param value - payload.
 * @returns nothing.
 */
function sendOk(res, value) {
  sendJson(res, 200, { ok: true, value })
}

/**
 * Write the failure envelope.
 * @param res - response to own.
 * @param error - thrown value.
 * @returns nothing.
 */
function sendFailure(res, error) {
  const status = error instanceof OpsError ? error.status : 500
  const code = error instanceof OpsError ? error.code : 'internal'
  let message
  if (status === 500) {
    console.error('[message-ops] session-manager internal error:', error instanceof Error ? error.message : String(error))
    message = 'internal error (details in the dsh server log)'
  } else {
    message = error instanceof Error ? error.message : String(error)
  }
  sendJson(
    res,
    status,
    { ok: false, error: { code, message } },
    error && error.closeConnection === true ? { connection: 'close' } : undefined,
  )
}

function declaredContentLength(req) {
  const raw = req && req.headers ? req.headers['content-length'] : undefined
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) return undefined
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : Number.MAX_SAFE_INTEGER
}

/** 请求是否声明了尚未消费的请求体（前置拒绝时必须 Connection: close）。 */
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

const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * 无需请求体的方法（GET/HEAD/OPTIONS）却声明了 body 时，强制关闭连接。
 *
 * 与主插件 `guardBodylessRequest` 同口径：入口先设 `Connection: close` 与
 * `shouldKeepAlive=false`，不消费不可信 body；Node 的 HTTP parser 否则会等待/解析
 * 残留 body，占住 keep-alive 或把后续请求字节当作 body 消费。正常无 body 请求不变。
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

function bodyError(message, status, code, closeConnection) {
  const error = new OpsError(message, status, code)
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
 * Read and parse one JSON request body.
 * @param req - incoming request.
 * @returns the parsed object.
 * @throws {OpsError} 415/413/400 for an unusable body.
 */
async function readJsonBody(req, options = {}) {
  const contentType = headerValue(req.headers, 'content-type')
  if (contentType !== undefined && !/^application\/json\b/i.test(contentType.trim())) {
    // 只有确实声明了未消费 body 时才需要关闭连接；Content-Length: 0 等同无 body，
    // 保持 keep-alive 与主插件 earlyRejectHeaders 同口径。
    throw bodyError('content-type must be application/json', 415, 'unsupported-media-type', hasRequestBody(req))
  }
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_BODY_BYTES
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs >= 0 ? options.timeoutMs : __bodyReadTimeoutMs
  const drainLimit = Number.isSafeInteger(options.drainLimit) && options.drainLimit >= 0 ? options.drainLimit : BODY_DRAIN_LIMIT_BYTES
  const declared = declaredContentLength(req)
  if (declared !== undefined && declared > maxBytes) {
    throw bodyError('request body too large', 413, 'body-too-large', true)
  }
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
      if (remaining <= 0) throw bodyError('request body read timed out', 408, 'body-timeout', true)
      const next = iterator.next()
      // 超时后放弃迭代器；挂 catch 避免流后续 error/reject 变成 unhandledRejection。
      next.catch(() => {})
      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(bodyError('request body read timed out', 408, 'body-timeout', true)), remaining)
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
    const buffer = Buffer.isBuffer(step.value) ? step.value : Buffer.from(String(step.value))
    total += buffer.length
    if (total > maxBytes) {
      if (!tooLarge) {
        tooLarge = true
        chunks.length = 0
      }
      overflow += buffer.length
      if (overflow > drainLimit) {
        throw bodyError('request body too large', 413, 'body-too-large', true)
      }
      continue
    }
    chunks.push(buffer)
  }
  // 读取循环内 throw 会销毁请求流（真实 HTTP 客户端只看到 ECONNRESET）；
  // 先排空剩余块再拒绝，保证 413 JSON 能写回。
  if (tooLarge) throw new OpsError('request body too large', 413, 'body-too-large')
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim() === '') return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new OpsError('invalid JSON body', 400, 'bad-json')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OpsError('request body must be a JSON object', 400, 'bad-json')
  }
  if (jsonDepthExceeds(parsed, MAX_JSON_DEPTH)) {
    throw new OpsError('request body is nested too deeply', 400, 'bad-json')
  }
  return parsed
}

/**
 * Archive one session through the registry's serialized public method.
 * @param ctx - plugin context.
 * @param id - session id in either spelling.
 * @returns the spelling the registry accepted.
 * @throws {OpsError} 404/409 on unknown or active sessions.
 */
async function archiveSession(ctx, id) {
  // 与 delete-core / 回收站删除恢复共用按会话写锁：否则与并发删除交错时，
  // 后完成的 archive 会把已删除的会话重新写回归档集合。
  return withSessionLock(id, () => archiveSessionUnderLock(ctx, id))
}

async function archiveSessionUnderLock(ctx, id) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (registry === undefined || typeof registry.archiveSession !== 'function') {
    throw new OpsError('this Harness cannot archive sessions', 501, 'unsupported')
  }
  if (!(await sessionExists(ctx, id))) throw new OpsError('session not found', 404, 'session-not-found')
  const variants = variantsOf(id)
  const archivedNow = () => {
    try {
      const archived = registry.archivedSessionIds
      if (!Array.isArray(archived)) return null
      return variants.some((variant) => archived.includes(variant))
    } catch {
      return null
    }
  }
  let lastError
  let silentNoop = false
  for (const variant of variants) {
    try {
      await registry.archiveSession(variant)
      // 与 unarchiveByVariant 同口径：宿主对未知拼写可能静默 no-op（不抛错也不
      // 变更集合），读到集合仍是未归档时必须换拼写重试，不能 200 谎报 archived:true。
      if (archivedNow() === false) {
        silentNoop = true
        continue
      }
      return { sessionId: variant, archived: true }
    } catch (error) {
      if (error?.name === 'WorkspaceActiveSessionError') {
        throw new OpsError('session is running; stop it before archiving', 409, 'session-active')
      }
      if (error?.name === 'WorkspaceUnknownSessionError') {
        lastError = error
        continue
      }
      throw new OpsError(error instanceof Error ? error.message : String(error), 500, 'archive-failed')
    }
  }
  if (lastError) console.warn('[message-ops] archive session lookup failed:', lastError instanceof Error ? lastError.message : String(lastError))
  if (silentNoop) {
    throw new OpsError(
      'archive failed: the host did not record the archived flag, so the session is still visible in the sidebar; ' +
        'retry after the host settles — restart the dsh host if it persists, then retry',
      409,
      'archive-not-applied',
    )
  }
  throw new OpsError('session not found', 404, 'session-not-found')
}

/**
 * Remove one session from the registry-global archive set. Reuses the trash
 * module's validation (pick the spelling recorded in the archive set, verify
 * the set actually changed) because the Host silently no-ops unknown spellings.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns `{ sessionId, archived: false }`.
 * @throws {OpsError} 501 when the registry cannot unarchive, 409 when the
 *   archive flag did not clear.
 */
async function unarchiveSession(ctx, id) {
  return withSessionLock(id, async () => {
    const registry = serviceOf(ctx, 'workspaceRegistry')
    if (registry === undefined || typeof registry.unarchiveSession !== 'function') {
      throw new OpsError('this Harness cannot unarchive sessions', 501, 'unsupported')
    }
    try {
      await unarchiveByVariant(registry, id)
    } catch (error) {
      const status = error && Number.isSafeInteger(error.status) ? error.status : 500
      throw new OpsError(error instanceof Error ? error.message : String(error), status, 'unarchive-failed')
    }
    return { sessionId: id, archived: false }
  })
}

/** Last directory opened by this process, for click throttling. */
let lastOpenedDir = ''
/** Time of the last accepted open request. */
let lastOpenedAt = 0

/**
 * Open a directory in the operating system's file manager.
 * @param dir - absolute directory.
 * @returns `{ throttled: true }` when the same directory was opened moments ago.
 * @throws {OpsError} 500 when the command cannot be spawned.
 */
function openInFileManager(dir) {
  const now = Date.now()
  if (dir === lastOpenedDir && now - lastOpenedAt < OPEN_FOLDER_THROTTLE_MS) return { throttled: true }
  lastOpenedDir = dir
  lastOpenedAt = now
  const command = process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  return new Promise((resolveOpen, rejectOpen) => {
    let settled = false
    const child = spawn(command, [dir], { detached: true, stdio: 'ignore', shell: false })
    child.once('error', (error) => {
      if (settled) return
      settled = true
      rejectOpen(new OpsError(`cannot open the file manager: ${error.message}`, 500, 'open-failed'))
    })
    child.once('spawn', () => {
      if (settled) return
      settled = true
      resolveOpen({})
    })
    child.unref()
  })
}

/**
 * Resolve one session's record directory.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns the existing directory path.
 * @throws {OpsError} 404 when the directory does not exist.
 */
async function resolveSessionFolder(ctx, id) {
  const dirs = await findSessionDirs(id)
  if (dirs.length === 0) {
    const snapshot = await snapshotOf(ctx, id)
    const location = snapshot?.location?.path
    if (typeof location === 'string') dirs.push(dirname(location))
  }
  if (dirs.length === 0) throw new OpsError('session record folder not found', 404, 'folder-not-found')
  const dir = dirs[0]
  let info
  try {
    info = await stat(dir)
  } catch {
    throw new OpsError('session record folder not found (it may have been deleted)', 404, 'folder-not-found')
  }
  if (!info.isDirectory()) throw new OpsError('session record path is not a directory', 404, 'folder-not-found')
  return dir
}

/**
 * Return one session's record directory without opening the OS file manager.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns the directory.
 * @throws {OpsError} 404 when the directory does not exist.
 */
async function sessionFolderPath(ctx, id) {
  const path = await resolveSessionFolder(ctx, id)
  return { sessionId: id, path }
}

/**
 * Open one session's record directory.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns the directory and whether the OS call was throttled.
 * @throws {OpsError} 404 when the directory does not exist.
 */
async function openSessionFolder(ctx, id) {
  const dir = await resolveSessionFolder(ctx, id)
  const result = await openInFileManager(dir)
  return { sessionId: id, path: dir, opened: true, ...result }
}

/**
 * Dispatch one whitelisted API method.
 * @param ctx - plugin context.
 * @param method - validated method name.
 * @param payload - parsed JSON body.
 * @returns the method's value.
 */
async function dispatch(ctx, method, payload) {
  if (method === 'list') return await listSessions(ctx)
  if (method === 'delete-file') {
    const path = typeof payload.path === 'string' ? payload.path : ''
    if (path === '') throw new OpsError('path is required', 400, 'bad-request')
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
    if (sessionId === '') throw new OpsError('sessionId is required', 400, 'bad-request')
    return await deleteProducedFile(ctx, path, sessionId)
  }
  if (method === 'agent-tools') return agentToolsState(ctx)
  if (method === 'set-agent-tool') return await setAgentTool(ctx, payload.id, payload.enabled)
  const sessionId = assertSessionId(payload.sessionId)
  switch (method) {
    case 'details':
      return await buildDetails(ctx, sessionId)
    case 'archive':
      return await archiveSession(ctx, sessionId)
    case 'unarchive':
      return await unarchiveSession(ctx, sessionId)
    case 'delete':
      return await deleteSession(ctx, sessionId)
    case 'open-folder':
      return await openSessionFolder(ctx, sessionId)
    case 'folder-path':
      return await sessionFolderPath(ctx, sessionId)
    case 'session-file-path':
      return { sessionId, path: await sessionLogFilePath(ctx, sessionId) }
    default:
      throw new OpsError(`unknown session manager method "${method}"`, 404, 'not-found')
  }
}

/**
 * Handle one HTTP request under `/session-manager/api`.
 * @param ctx - plugin context.
 * @param req - incoming request.
 * @param res - response to own.
 * @returns nothing.
 */
function sendEarlyFailure(req, res, status, code, message) {
  const error = new OpsError(message, status, code)
  if (hasRequestBody(req)) error.closeConnection = true
  sendFailure(res, error)
}

async function handleRequest(ctx, req, res) {
  guardBodylessRequest(req, res)
  if (req.method !== 'POST') {
    sendEarlyFailure(req, res, 405, 'method-error', 'method not allowed')
    return
  }
  let pathname
  try {
    pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
  } catch {
    sendEarlyFailure(req, res, 400, 'bad-request', 'malformed request URL')
    return
  }
  const method = pathname.startsWith('/session-manager/api/') ? pathname.slice('/session-manager/api/'.length) : ''
  if (method === '' || method.includes('/')) {
    sendEarlyFailure(req, res, 404, 'not-found', 'unknown session manager method')
    return
  }
  if (!API_METHODS.has(method)) {
    sendEarlyFailure(req, res, 404, 'not-found', `unknown session manager method "${method}"`)
    return
  }
  try {
    const payload = await readJsonBody(req)
    const value = await dispatch(ctx, method, payload)
    sendOk(res, value)
  } catch (error) {
    sendFailure(res, error)
  }
}

/**
 * Register the plugin's HTTP endpoint once a web surface exists.
 * @param ctx - plugin context.
 * @returns nothing.
 */
function apply(ctx) {
  captureServices(ctx, ['sessions', 'sessionPersistence', 'workspaceRegistry', 'storageDomain', 'agents', 'configEditor'])
  try {
    ctx.inject(['webServer'], (sub) => {
      sub.effect(() => sub.webServer.register({
        kind: 'prefix',
        path: '/session-manager/api',
        handler: async (req, res) => {
          await handleRequest(ctx, req, res)
        },
      }), 'dsh-session-manager: /session-manager/api routes')
    })
  } catch {
    // No web surface in this composition: the plugin still loads for the shared
    // deletion core consumed by dsh-session-delete.
  }
}

/** 内部测试钩子（非公开包导出）。 */
export const _internals = {
  readJsonBody,
  sendJson,
  // 请求体读取 deadline 的测试钩子（undefined/非法值恢复生产默认 30s）。
  setBodyReadTimeoutMsForTests: ms => {
    __bodyReadTimeoutMs = Number.isSafeInteger(ms) && ms >= 0 ? ms : BODY_READ_TIMEOUT_MS
  },
}

export { Config, apply, inject, name }
