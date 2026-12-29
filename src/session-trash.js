/**
 * Reversible session deletion for dsh-message-ops.
 *
 * A delete is a move, never an unlink:
 *   ~/.dsh/sessions/<slug>/<id>/  ->  ~/.dsh/trash/session-ops/<trashId>/data/<slug>/<id>/
 * The projection-cache row and workspace/archive/pin membership are copied into
 * manifest.json, then removed from the live storage domains. Restore puts both
 * the directory and the metadata back. Purge is the only destructive operation.
 *
 * This module deliberately has no dependency on the HTTP layer so the contract
 * can be tested with a temporary DSH_HOME and an in-memory storageDomain.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { serviceOf } from './host-services.js'
import { resolveDshHome } from './dsh-home.js'
// 0.57.0（error-surface）：存储/歧义类错误与文案单点在 errors.js —— 回收站与消息级
// 写路径必须是同一套 507/403 文案（此前各写一套：同一 ENOSPC 在回收站是 507，
// 在消息级 /delete 是 500「internal error」）。
import {
  storageError,
  ambiguousSessionError,
  errorStatusOf,
  publicErrorOf,
  publicWarningOf,
  sanitizePublicWarning,
  sanitizePublicWarnings,
} from './errors.js'
import { withSessionLock } from './write-lock.js'
import {
  noteMetaFailure,
  noteMetaDegraded,
  projectionTable,
  purgeHostMetadata,
  workspaceAccounts,
  workspaceDomain,
  workspaceEntitiesFor,
  workspaceRegistryOf,
} from './host-meta.js'
import {
  OpsError,
  isSessionId,
  sessionIdVariants,
  sessionsRoot,
  readSessionHeader,
  readSessionPrefix,
  readSessionFileAsync,
  listMessages,
} from './session-file.js'
import { cascadeDescendantsOf } from './session-cascade.js'

export const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
/** 清单读取上限（合法清单是会话/回收站元数据；超限按损坏条目处理，避免整份读入）。 */
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024
const TRASH_ID_RE = /^\d{10,}-[0-9a-f]{8}$/
/** `purgeExpired` 只自动清理这两种正常态；其余状态（尤其 moving）是人工恢复孤儿。 */
const AUTO_PURGE_STATES = new Set(['trashed', 'pending-move'])
/**
 * trashId 前段是删除时的 epoch ms（`${now}-${uuid.slice(0, 8)}`）。损坏清单读不出
 * deletedAt/expiresAt 时按它推算保留期；早于 2001-09 的前缀不是本插件写出的 id。
 */
const TRASH_ID_TIMESTAMP_FLOOR = 1e12

export function trashRoot() {
  return path.join(resolveDshHome(), 'trash', 'session-ops')
}

/**
 * 回收站根（及上级 `trash`）必须真实存在或是可新建的真实目录，绝不能是 symlink
 * 或普通文件——否则写/恢复/清理会跟随链接操作 DSH_HOME 之外的文件。
 * @param {string} action 错误文案里的动作名
 * @returns {void}
 * @throws {OpsError} 409 布局冲突
 */
function assertTrashRootUsable(action) {
  const base = path.join(resolveDshHome(), 'trash')
  const root = path.join(base, 'session-ops')
  for (const target of [base, root]) {
    let st
    try {
      st = fs.lstatSync(target)
    } catch (error) {
      if (error && error.code === 'ENOENT') return
      throw storageError(action, 'the trash directory', error)
    }
    if (!st.isSymbolicLink() && st.isDirectory()) continue
    const layoutError = Object.assign(
      new Error(st.isSymbolicLink() ? 'the trash path is a symbolic link' : 'the trash path is not a directory'),
      { code: st.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR' },
    )
    throw storageError(action, 'the trash directory', layoutError)
  }
}

function cloneJson(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return null
  }
}

function findAllSessionDirs(sessionId) {
  const root = sessionsRoot()
  const variants = sessionIdVariants(sessionId)
  if (!isRealDirectory(root)) return []
  let slugs = []
  try {
    slugs = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const slug of slugs) {
    if (!slug.isDirectory() || slug.isSymbolicLink()) continue
    if (!isRealDirectory(path.join(root, slug.name))) continue
    for (const variant of variants) {
      const dir = path.join(root, slug.name, variant)
      try {
        // 与 session-file.findSessionDirs 同口径（sec L4）：用 lstat 拒绝符号链接会话目录。
        const st = fs.lstatSync(dir)
        if (st.isDirectory() && !st.isSymbolicLink() && !found.some(x => x.dir === dir)) {
          found.push({ dir, slug: slug.name, name: variant })
        }
      } catch {
        /* keep scanning */
      }
    }
  }
  return found
}

/** lstat 判真目录（拒绝 symlink；不抛错）。 */
function isRealDirectory(target) {
  try {
    const st = fs.lstatSync(target)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

/** 清单 <project> / <session> 段长度与控制字符校验。 */
function manifestSegmentProblem(part, kind) {
  if (typeof part !== 'string' || part.length === 0 || part === '.' || part === '..') {
    return `its directory entry has an invalid ${kind} segment`
  }
  if (/[\u0000-\u001f\u007f-\u009f]/.test(part)) {
    return `its directory entry has an invalid ${kind} segment (control characters are not allowed)`
  }
  if (Buffer.byteLength(part, 'utf8') > 255) {
    return `its directory entry has an invalid ${kind} segment (longer than 255 bytes)`
  }
  return null
}

function titleOfRow(row) {
  const title = row && row.rows && row.rows.title
  if (title && typeof title.val === 'string' && title.val.trim()) return title.val.trim()
  return null
}

function headerTitle(dir, logPath) {
  try {
    // 0.49.1：已知日志路径时不再读目录探测文件名（opsList 刚扫过一遍）。
    const file = logPath || path.join(dir, fs.readdirSync(dir).find(f => /^session(\.v[34])?\.jsonl\.zstd$/.test(f)) || '')
    const header = readSessionHeader(file)
    for (const key of ['title', 'name', 'displayTitle']) {
      if (header && typeof header[key] === 'string' && header[key].trim()) return header[key].trim()
    }
    if (header && header.session && typeof header.session.title === 'string' && header.session.title.trim()) {
      return header.session.title.trim()
    }
  } catch {
    /* header unreadable: caller decides */
  }
  return null
}

/** Resolve the confirmation text shown by the delete dialog. Prefers the
 * projection-cache title; falls back to the log header; untitled sessions
 * confirm by their stable session id. */
/**
 * 会话「首条真实用户消息」→ 标题（0.37.5）。
 *
 * 宿主为未打开过的会话懒加载标题（侧栏先显示 Untitled，打开后才回填），而删除时
 * 投影行可能根本不存在 → 回收站条目 title=null → 面板显示「Untitled session」，
 * 用户无从判断删掉的是哪条。用首条 `source.kind === 'user'` 的消息做兜底，
 * 与宿主标题语义一致（宿主也是取首个 prompt）。
 * @param {string} dir 会话目录
 * @returns {string|null} 40 字以内的标题，读不到返回 null
 */
function firstUserTitle(dir, logPath) {
  try {
    const name = logPath || (() => {
      const found = fs.readdirSync(dir).find(f => /^session(\.v[34])?\.jsonl\.zstd$/.test(f))
      return found ? path.join(dir, found) : null
    })()
    if (!name) return null
    // 0.39.2：只读前缀（逐帧解压、命中即停）—— 全量读 131MB 会话要 +15–35s，
    // 而这个兜底只发生在「未打开过、也没有投影标题」的会话里。
    const { events } = readSessionPrefix(name)
    for (const m of listMessages(events)) {
      if (m.type !== 'user/message' || m.sourceKind !== 'user' || m.replayed === true) continue
      const text = typeof m.fullText === 'string' && m.fullText.trim() ? m.fullText : m.snippet
      const clean = String(text || '').replace(/\s+/g, ' ').trim()
      if (clean) return clean.slice(0, 40)
    }
  } catch {
    /* 日志不可读：交给调用方 */
    return null
  }
  return null
}

/**
 * 删除确认标题的日志扫描上限（压缩后字节）。
 *
 * `session/title` 事件可能出现在任意一轮（宿主会重命名），要拿到与 `/messages`
 * 同源的「最后一条标题」需要看到日志尾部。≤16MB 读全量（典型会话 1~20ms）；
 * 更大的日志只读前缀帧 —— 为取标题把 131MB 会话读 20s 是不可接受的（0.39.2 /
 * 0.49.1 的取舍），而超大日志的标题事件几乎都在前缀里。
 */
const TITLE_SCAN_MAX_BYTES = 16 * 1024 * 1024
/** 超大日志取标题时最多读多少个 zstd 帧（`readSessionPrefix` 的几何读前缀）。 */
const TITLE_EVENT_PREFIX_FRAMES = 64

/**
 * 日志里**最后一条非空** `session/title` 事件 → 标题（宿主同源）。
 *
 * 宿主把会话标题落成 `session/title` 事件（`dsh-session-title` 用
 * `events.findLast(...)` 折叠），面板侧 `/messages` 的 `confirmTitle` 自 0.43.0
 * 起也优先取这个事件。删除确认此前**只**看投影行/header/首条用户消息，于是
 * 「标题只存在于事件流」的会话出现两套口径：面板显示事件标题、删除却要求首条
 * 用户消息 → 用户按面板标题输入仍被 400 拒绝（实测构造）。这里补齐同一条链，
 * 删除与 `/messages` 对同一会话给出同一标题。
 * @param {string} dir 会话目录
 * @param {string} [logPath] 已知的日志路径（省略时按目录探测）
 * @returns {Promise<string|null>} 标题；日志不可读/无标题事件时 null
 */
export async function eventTitleOf(dir, logPath) {
  try {
    const file = logPath || (() => {
      const found = fs.readdirSync(dir).find(f => /^session(\.v[34])?\.jsonl\.zstd$/.test(f))
      return found ? path.join(dir, found) : null
    })()
    if (!file) return null
    const size = fs.statSync(file).size
    const events =
      size <= TITLE_SCAN_MAX_BYTES
        ? (await readSessionFileAsync(file)).events
        : readSessionPrefix(file, { maxFrames: TITLE_EVENT_PREFIX_FRAMES }).events
    let title = null
    for (const event of events) {
      if (event && event.type === 'session/title' && event.data && typeof event.data.title === 'string' && event.data.title.trim()) {
        title = event.data.title.trim()
      }
    }
    return title
  } catch {
    /* 坏日志/无日志：交给调用方（首条用户消息兜底） */
    return null
  }
}

/**
 * 解析会话标题：投影行 → header 显式标题 → `session/title` 事件 → 首条用户消息。
 *
 * 0.49.1（fs 去重）：`/messages` 调用方已经拿到日志目录/路径与**完整事件派生**
 * （`opsList` 刚读完日志）。旧实现让本函数自己再扫两遍 sessions 根目录、再读一次
 * 完整日志（`firstUserTitle` 的 `readSessionPrefix` 是 `readFileSync(整文件)` ——
 * 137MB 会话等于为「取个标题」再读 137MB）。现在调用方可传：
 *  - `dir` / `logPath`：跳过 `findAllSessionDirs` 与目录内文件名探测；
 *  - `firstUserTitle`：由派生行直接算出的首条用户消息标题，跳过读盘兜底。
 * 三者缺省时行为与旧实现完全一致（trash 列表等只看磁盘的调用方不受影响）。
 *
 * @param {object} ctx 插件上下文（取投影表）
 * @param {string} sessionId 会话 id
 * @param {{eventTitle?:string|null, dir?:string, logPath?:string, firstUserTitle?:string|null}} [options]
 *   eventTitle 事件流折叠出的标题；dir/logPath 已知的日志位置；firstUserTitle 已算好的兜底标题
 * @returns {string|null} 标题（都拿不到时返回 sessionId）
 */
export function resolveSessionTitle(ctx, sessionId, options = {}) {
  if (!isSessionId(sessionId)) return null
  const meta = readMetadata(ctx, sessionId)
  const title = titleOfRow(meta.projRow)
  if (title) return title
  // 已知目录时不再二次扫描（`opsList` 的 `pickSessionDir` 刚扫过一遍）。
  const dirs = typeof options.dir === 'string' && options.dir ? [{ dir: options.dir }] : findAllSessionDirs(sessionId)
  if (dirs.length === 1) {
    const fromHeader = headerTitle(dirs[0].dir, options.logPath)
    if (fromHeader) return fromHeader
    // 0.43.0（srv-audit D24）：调用方若已从事件流折叠出 `session/title`（宿主同源），
    // 它优先于「首条用户消息」启发式 —— 标题应与侧栏一致。
    const fromEvents = typeof options.eventTitle === 'string' && options.eventTitle.trim() ? options.eventTitle.trim() : null
    if (fromEvents) return fromEvents
    // 0.37.5：未打开过的会话没有投影行/标题，退回首条用户消息（同宿主语义）
    // 0.49.1：调用方已从派生行算出时直接用它，避免为取标题重读整份日志。
    const fromFirst =
      typeof options.firstUserTitle === 'string' && options.firstUserTitle.trim()
        ? options.firstUserTitle.trim()
        : firstUserTitle(dirs[0].dir, options.logPath)
    if (fromFirst) return fromFirst
  }
  return sessionId
}

/**
 * 删除前需要的会话信息（`session/info` 与删除本身共用，单一 owner）：
 * 目录唯一性、投影元数据、与 `/messages` **同源**的确认标题。
 *
 * 标题链与 `opsList` 的 `confirmTitle` 完全一致（projRow → header → `session/title`
 * 事件 → 首条用户消息）：面板显示什么标题，删除就要求用户输入什么标题。
 *
 * @param {object} ctx 插件上下文
 * @param {string} sessionId 会话 id（两种拼写都接受）
 * @returns {Promise<{dirs:Array, meta:object, title:string, confirmTitle:string}>}
 *   目录（唯一）、投影元数据、展示标题、删除确认标题（标题缺失时回退 sessionId）
 * @throws {OpsError} 会话不存在（404）、同 id 多目录（409）
 */
export async function resolveDeleteConfirmation(ctx, sessionId) {
  if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId', 400)
  const dirs = findAllSessionDirs(sessionId)
  if (dirs.length === 0) throw new OpsError('session not found', 404)
  if (dirs.length > 1) throw ambiguousSessionError(dirs.length)
  const meta = readMetadata(ctx, sessionId)
  const eventTitle = await eventTitleOf(dirs[0].dir, dirs[0].logPath)
  const title = resolveSessionTitle(ctx, sessionId, { eventTitle, dir: dirs[0].dir, logPath: dirs[0].logPath }) || sessionId
  return { dirs, meta, title, confirmTitle: title }
}

/**
 * live 无磁盘目录会话（宿主只在 flush 时建文件）的确认信息。
 *
 * 没有日志/header 可读，标题回退链与 `resolveSessionTitle` 的无目录分支一致：
 * 投影行标题 → sessionId。仍然走同一套严格标题校验，不跳过用户确认保护。
 * @param {object} ctx 插件上下文
 * @param {string} sessionId 会话 id
 * @returns {{dirs:Array, meta:object, title:string, confirmTitle:string}}
 */
function resolveLiveNoDirConfirmation(ctx, sessionId) {
  const meta = readMetadata(ctx, sessionId)
  const title = titleOfRow(meta.projRow) || sessionId
  return { dirs: [], meta, title, confirmTitle: title }
}

/**
 * purge 路径共用的确认信息：有磁盘目录时走完整标题链（与 `/messages` 同源）；
 * live 无目录会话走专用回退，不再因为 `findAllSessionDirs` 为空而恒 404。
 * @param {object} ctx 插件上下文
 * @param {string} sessionId 会话 id
 * @param {Array} dirs `findAllSessionDirs` 的结果
 * @returns {Promise<{dirs:Array, meta:object, title:string, confirmTitle:string}>}
 */
async function resolvePurgeConfirmation(ctx, sessionId, dirs) {
  if (dirs.length === 1) return await resolveDeleteConfirmation(ctx, sessionId)
  return resolveLiveNoDirConfirmation(ctx, sessionId)
}

/** 已永久删除子代理的不可逆部分成功说明；无子代理时为空字符串。 */
/**
 * 已永久删除的子代理的不可逆部分成功说明（批量删除复用同一文案）。
 * @param {string[]} purgedChildren 已永久删除的子代理会话 id
 * @returns {string} 追加到错误文案的说明；无删除时为空串
 */
export function purgedChildrenNote(purgedChildren) {
  return purgedChildren.length > 0
    ? `; previously purged subagent session(s) were permanently removed before the failure: ${purgedChildren.join(', ')}`
    : ''
}

/** 把不可逆的部分成功说明追加到错误文案（保留原错误类型/状态码）。 */
function appendErrorNote(error, note) {
  if (!note) return error
  if (error instanceof Error) {
    error.message = `${error.message}${note}`
    return error
  }
  return new OpsError(`${String(error)}${note}`, 500)
}

function readMetadata(ctx, sessionId) {
  const variants = sessionIdVariants(sessionId)
  const projRows = []
  const table = projectionTable(ctx)
  if (table && typeof table.get === 'function') {
    for (const variant of variants) {
      let row
      try {
        row = table.get(variant)
      } catch {
        row = undefined
      }
      if (row !== undefined) {
        const copy = cloneJson(row)
        if (copy) projRows.push({ key: variant, row: copy })
      }
    }
  }

  const workspaceIds = []
  const archived = []
  const pinned = []
  const ws = workspaceDomain(ctx)
  if (ws) {
    if (typeof ws.table === 'function') {
      try {
        for (const [wid, rec] of ws.table('workspaces').entries()) {
          if (rec && Array.isArray(rec.sessionIds) && rec.sessionIds.some(x => variants.includes(x))) {
            workspaceIds.push(wid)
          }
        }
      } catch {
        /* unit absent */
      }
    }
    try {
      const state = ws.global && typeof ws.global.get === 'function' ? ws.global.get() : null
      if (state && Array.isArray(state.archivedSessionIds) && state.archivedSessionIds.some(x => variants.includes(x)))
        archived.push(sessionId)
      if (state && Array.isArray(state.pinnedSessionIds) && state.pinnedSessionIds.some(x => variants.includes(x))) pinned.push(sessionId)
    } catch {
      /* no global slot */
    }
  }

  return {
    projRows,
    projRow: projRows.length ? projRows[0].row : null,
    workspaceIds,
    archived: archived.length > 0,
    pinned: pinned.length > 0,
  }
}

/** registry 是否提供按工作区实体操作成员关系的 API（0.3/0.4 都有 list/get）。 */
function registryHasMembershipApi(registry) {
  return !!registry && (typeof registry.list === 'function' || typeof registry.get === 'function')
}

/** 读取 registry 的 archive/pin 集合（getter 优先，0.3/0.4 都提供；退化到 requireState）。 */
function registryGlobalSets(registry) {
  const sets = { archived: null, pinned: null, state: null }
  if (!registry) return sets
  try {
    if (Array.isArray(registry.archivedSessionIds)) sets.archived = registry.archivedSessionIds
  } catch {
    /* getter 抛：registry 未启动 */
  }
  try {
    if (Array.isArray(registry.pinnedSessionIds)) sets.pinned = registry.pinnedSessionIds
  } catch {
    /* getter 抛：registry 未启动 */
  }
  try {
    if (typeof registry.requireState === 'function') sets.state = registry.requireState()
  } catch {
    /* registry 未启动 */
  }
  if (sets.archived === null && sets.state && Array.isArray(sets.state.archivedSessionIds)) sets.archived = sets.state.archivedSessionIds
  if (sets.pinned === null && sets.state && Array.isArray(sets.state.pinnedSessionIds)) sets.pinned = sets.state.pinnedSessionIds
  return sets
}

/**
 * 通过官方 `workspace.detachSession` 摘除成员（0.3/0.4 都实现，幂等且同步内存快照）。
 * @returns {{handled:boolean, removed:boolean, fallback:Set<string>}} `fallback` 为
 *   找不到实体或实体没有 detachSession 的 workspace id，由调用方降级直写并告警。
 */
async function detachMembershipViaRegistry(registry, variants, workspaceIds, warnings) {
  const fallback = new Set()
  let removed = false
  if (!registryHasMembershipApi(registry)) {
    for (const wid of workspaceIds) fallback.add(wid)
    return { handled: false, removed, fallback }
  }
  const entities = workspaceEntitiesFor(registry, variants, workspaceIds)
  const byId = new Map()
  for (const entity of entities) {
    if (entity && typeof entity.id === 'string' && entity.id !== '') byId.set(entity.id, entity)
  }
  const explicit = Array.isArray(workspaceIds) ? workspaceIds : []
  for (const wid of explicit) {
    let entity = byId.get(wid)
    if (!entity && typeof registry.get === 'function') {
      try {
        entity = registry.get(wid)
      } catch {
        entity = undefined
      }
    }
    if (!entity || typeof entity.detachSession !== 'function') {
      fallback.add(wid)
      continue
    }
    for (const variant of variants) {
      const matched = workspaceAccounts(entity, [variant])
      try {
        await entity.detachSession(variant)
        if (matched) removed = true
      } catch (error) {
        noteMetaFailure(warnings, `workspace ${wid} membership`, error)
      }
    }
  }
  // 清单没点名（或 workspaceIds 陈旧缺失）但 registry.list() 仍记着该会话的：
  for (const entity of entities) {
    const wid = typeof entity.id === 'string' && entity.id ? entity.id : null
    if (wid && explicit.includes(wid)) continue
    if (!workspaceAccounts(entity, variants)) continue
    if (typeof entity.detachSession !== 'function') {
      if (wid) fallback.add(wid)
      continue
    }
    for (const variant of variants) {
      if (!workspaceAccounts(entity, [variant])) continue
      try {
        await entity.detachSession(variant)
        removed = true
      } catch (error) {
        noteMetaFailure(warnings, `workspace ${wid ? `${wid} ` : ''}membership`, error)
      }
    }
  }
  return { handled: fallback.size === 0, removed, fallback }
}

/** 降级路径：直接写 storageDomain 的 workspaces 表（无 registry/API 时），并显式告警。 */
async function detachMembershipDirect(ctx, variants, workspaceIds, warnings, reason, onlyIds = null) {
  const ws = workspaceDomain(ctx)
  let removed = false
  let touched = false
  const needsFallback = workspaceIds.some(wid => !onlyIds || onlyIds.has(wid))
  if (!ws || typeof ws.table !== 'function') {
    if (needsFallback) noteMetaDegraded(warnings, 'workspace membership', `${reason}; workspace storage domain is unavailable`)
    return removed
  }
  let workspaces = null
  try {
    workspaces = ws.table('workspaces')
  } catch (error) {
    noteMetaFailure(warnings, 'workspace membership', error)
  }
  if (!workspaces || typeof workspaces.entries !== 'function') {
    if (needsFallback) noteMetaDegraded(warnings, 'workspace membership', `${reason}; workspace table is unavailable`)
    return removed
  }
  try {
    for (const [wid, rec] of workspaces.entries()) {
      if (onlyIds && !onlyIds.has(wid)) continue
      if (!rec || !Array.isArray(rec.sessionIds)) continue
      const next = rec.sessionIds.filter(x => !variants.includes(x))
      if (next.length === rec.sessionIds.length) continue
      try {
        await workspaces.put(wid, { ...rec, sessionIds: next })
        touched = true
        removed = true
      } catch (error) {
        noteMetaFailure(warnings, `workspace ${wid} membership`, error)
      }
    }
  } catch (error) {
    noteMetaFailure(warnings, 'workspace membership', error)
  }
  if (touched) noteMetaDegraded(warnings, 'workspace membership', `${reason}; removed workspace membership directly from the storage domain`)
  return removed
}

/** 通过官方 unarchiveSession/unpinSession 清理集合（0.3/0.4 的移除操作不做存在性校验）。 */
async function stripWorkspaceSetsViaRegistry(registry, variants, warnings) {
  let removed = false
  for (const [method, label] of [['unarchiveSession', 'workspace archive set'], ['unpinSession', 'workspace pin set']]) {
    if (typeof registry[method] !== 'function') {
      noteMetaDegraded(warnings, label, `host workspaceRegistry does not expose ${method}; not written directly while the registry is active`)
      continue
    }
    for (const variant of variants) {
      try {
        await registry[method](variant)
        removed = true
      } catch (error) {
        noteMetaFailure(warnings, label, error)
      }
    }
  }
  const after = registryGlobalSets(registry)
  const stillArchived = Array.isArray(after.archived) && after.archived.some(x => variants.includes(x))
  const stillPinned = Array.isArray(after.pinned) && after.pinned.some(x => variants.includes(x))
  if (!stillArchived && !stillPinned) return removed
  if (typeof registry.setState === 'function') {
    try {
      const state = after.state || (typeof registry.requireState === 'function' ? registry.requireState() : null)
      if (!state) return removed
      const next = { ...state }
      if (stillArchived && Array.isArray(next.archivedSessionIds)) next.archivedSessionIds = next.archivedSessionIds.filter(x => !variants.includes(x))
      if (stillPinned && Array.isArray(next.pinnedSessionIds)) next.pinnedSessionIds = next.pinnedSessionIds.filter(x => !variants.includes(x))
      await registry.setState(next)
      removed = true
    } catch (error) {
      noteMetaFailure(warnings, 'workspace archive/pin set', error)
    }
  } else {
    noteMetaDegraded(warnings, 'workspace archive/pin set', 'host workspaceRegistry did not clear the session from its archive/pin sets and exposes no setState')
  }
  return removed
}

/** 降级路径：直接写 workspace global（无 registry 时），并显式告警。 */
async function stripWorkspaceSetsDirect(ctx, variants, warnings, reason) {
  const ws = workspaceDomain(ctx)
  if (!ws || !ws.global) return false
  try {
    const state = ws.global.get()
    if (!state || (!Array.isArray(state.archivedSessionIds) && !Array.isArray(state.pinnedSessionIds))) return false
    const next = { ...state }
    let changed = false
    if (Array.isArray(next.archivedSessionIds)) {
      const filtered = next.archivedSessionIds.filter(x => !variants.includes(x))
      if (filtered.length !== next.archivedSessionIds.length) {
        next.archivedSessionIds = filtered
        changed = true
      }
    }
    if (Array.isArray(next.pinnedSessionIds)) {
      const filtered = next.pinnedSessionIds.filter(x => !variants.includes(x))
      if (filtered.length !== next.pinnedSessionIds.length) {
        next.pinnedSessionIds = filtered
        changed = true
      }
    }
    if (!changed) return false
    await ws.global.set(next)
    noteMetaDegraded(warnings, 'workspace archive/pin set', `${reason}; wrote the workspace global state directly`)
    return true
  } catch (error) {
    noteMetaFailure(warnings, 'workspace global state', error)
    return false
  }
}

async function stripMetadata(ctx, sessionId, meta, warnings = []) {
  const variants = sessionIdVariants(sessionId)
  const table = projectionTable(ctx)
  if (table && typeof table.delete === 'function') {
    const keys = new Set((meta.projRows || []).map(x => x.key))
    for (const variant of variants) keys.add(variant)
    for (const key of keys) {
      try {
        if (typeof table.get !== 'function' || table.get(key) !== undefined) await table.delete(key)
      } catch (error) {
        // 投影行删除失败：删除后宿主列表可能仍显示该会话（文件已搬走）
        noteMetaFailure(warnings, 'projection row', error)
      }
    }
  }

  const workspaceIds = Array.isArray(meta.workspaceIds) ? meta.workspaceIds.filter(id => typeof id === 'string' && id) : []
  const registry = workspaceRegistryOf(ctx)
  if (registry) {
    // 0.80.2：0.3/0.4 registry 的内存实体快照不会随直接写表更新 —— 成员/集合优先
    // 走官方 API（detachSession / unarchiveSession / unpinSession），不再直写
    // workspace 域，否则侧栏幽灵行 + 下一次宿主 mutation 覆盖。
    const via = await detachMembershipViaRegistry(registry, variants, workspaceIds, warnings)
    if (!via.handled) {
      await detachMembershipDirect(
        ctx, variants, workspaceIds, warnings,
        'host workspaceRegistry does not expose a usable detachSession for every workspace',
        via.fallback,
      )
    }
    await stripWorkspaceSetsViaRegistry(registry, variants, warnings)
    return
  }
  // legacy/degraded：宿主没有 workspaceRegistry（或隔离 fiber 拿不到）时才直写域表，
  // 并显式回报降级告警。0.52.1（disk-audit）逐条收集失败，不静默吞错。
  await detachMembershipDirect(ctx, variants, workspaceIds, warnings, 'host workspaceRegistry service is unavailable')
  await stripWorkspaceSetsDirect(ctx, variants, warnings, 'host workspaceRegistry service is unavailable')
}

async function stripProjection(ctx, sessionId, meta, warnings = []) {
  const variants = sessionIdVariants(sessionId)
  const table = projectionTable(ctx)
  if (!table || typeof table.delete !== 'function') return
  const keys = new Set((meta.projRows || []).map(x => x.key))
  for (const variant of variants) keys.add(variant)
  for (const key of keys) {
    try {
      if (typeof table.get !== 'function' || table.get(key) !== undefined) await table.delete(key)
    } catch {
      /* domain closed: the manifest still has the row */
    }
  }
}

async function restoreProjection(ctx, sessionId, meta, warnings = []) {
  // 0.56.0：旧签名没有 `warnings`，catch 里 `noteMetaFailure(warnings, …)` 会抛
  // ReferenceError —— 投影行恢复失败（域关闭等）会把「可降级的告警」变成 500，
  // 用户看到恢复全失败。现在接受告警数组，失败只记 warning。
  const table = projectionTable(ctx)
  if (!table || typeof table.put !== 'function') return
  const allowed = new Set(sessionIdVariants(sessionId))
  for (const item of meta.projRows || []) {
    if (!item || typeof item.key !== 'string' || !allowed.has(item.key)) continue
    try {
      await table.put(item.key, item.row)
    } catch (error) {
      noteMetaFailure(warnings, 'projection row', error)
    }
  }
}

/**
 * 通过官方 `workspace.attachSession` 恢复成员关系（幂等；已在成员里则跳过）。
 * @returns {{handled:boolean, restored:boolean, fallback:Set<string>}} 无 attachSession
 *   的 workspace id 交给降级直写。
 */
async function attachMembershipViaRegistry(registry, variants, workspaceIds, warnings) {
  const fallback = new Set()
  let restored = false
  if (!registryHasMembershipApi(registry)) {
    for (const wid of workspaceIds) fallback.add(wid)
    return { handled: false, restored, fallback }
  }
  const entities = workspaceEntitiesFor(registry, variants, workspaceIds)
  const byId = new Map()
  for (const entity of entities) {
    if (entity && typeof entity.id === 'string' && entity.id !== '') byId.set(entity.id, entity)
  }
  for (const wid of workspaceIds) {
    let entity = byId.get(wid)
    if (!entity && typeof registry.get === 'function') {
      try {
        entity = registry.get(wid)
      } catch {
        entity = undefined
      }
    }
    if (!entity) continue
    if (typeof entity.attachSession !== 'function') {
      fallback.add(wid)
      continue
    }
    if (workspaceAccounts(entity, variants)) continue
    let attached = false
    let lastError = null
    for (const variant of variants) {
      try {
        await entity.attachSession(variant)
        attached = true
        break
      } catch (error) {
        lastError = error
      }
    }
    if (attached) restored = true
    else noteMetaFailure(warnings, `workspace ${wid} membership`, lastError || new Error('attachSession failed'))
  }
  return { handled: fallback.size === 0, restored, fallback }
}

/** 降级路径：直接写 workspaces 表恢复成员关系（无 registry/API 时），并显式告警。 */
async function restoreMembershipDirect(ctx, variants, sessionId, workspaceIds, warnings, reason, onlyIds = null) {
  const ws = workspaceDomain(ctx)
  const targetIds = Array.isArray(workspaceIds) ? workspaceIds : []
  const needsFallback = targetIds.some(wid => !onlyIds || onlyIds.has(wid))
  if (!ws || typeof ws.table !== 'function') {
    if (needsFallback) noteMetaDegraded(warnings, 'workspace membership', `${reason}; workspace storage domain is unavailable`)
    return false
  }
  try {
    const workspaces = ws.table('workspaces')
    let touched = false
    for (const wid of targetIds) {
      if (onlyIds && !onlyIds.has(wid)) continue
      let rec = typeof workspaces.get === 'function' ? workspaces.get(wid) : undefined
      if (!rec && typeof workspaces.entries === 'function') {
        for (const [key, value] of workspaces.entries()) {
          if (key === wid) {
            rec = value
            break
          }
        }
      }
      if (!rec || !Array.isArray(rec.sessionIds)) continue
      if (rec.sessionIds.some(x => variants.includes(x))) continue
      await workspaces.put(wid, { ...rec, sessionIds: rec.sessionIds.concat([sessionId]) })
      touched = true
    }
    if (touched) noteMetaDegraded(warnings, 'workspace membership', `${reason}; restored workspace membership directly in the storage domain`)
    return touched
  } catch (error) {
    noteMetaFailure(warnings, 'workspace membership', error)
    return false
  }
}

async function restoreMetadata(ctx, sessionId, meta, warnings = []) {
  const variants = sessionIdVariants(sessionId)
  const table = projectionTable(ctx)
  if (table && typeof table.put === 'function') {
    // 0.33.7（sec L5）：manifest 是磁盘上的不可信输入，只接受本会话自己的投影键，
    // 防止往 session_projcache 注入别的会话的 key/row。
    const allowedKeys = new Set(variants)
    for (const item of meta.projRows || []) {
      if (!item || typeof item.key !== 'string' || !allowedKeys.has(item.key)) continue
      try {
        await table.put(item.key, item.row)
      } catch (error) {
        noteMetaFailure(warnings, 'projection row', error)
      }
    }
  }
  const workspaceIds = Array.isArray(meta.workspaceIds) ? meta.workspaceIds.filter(id => typeof id === 'string' && id) : []
  const registry = workspaceRegistryOf(ctx)
  if (registry) {
    const via = await attachMembershipViaRegistry(registry, variants, workspaceIds, warnings)
    if (!via.handled) {
      await restoreMembershipDirect(
        ctx, variants, sessionId, workspaceIds, warnings,
        'host workspaceRegistry does not expose a usable attachSession for every workspace',
        via.fallback,
      )
    }
    // 归档 / pin 状态：registry 活跃时只用官方原语（archiveSession/pinSession），
    // 绝不直接写 workspace global —— 直接写会覆盖宿主内存里的归档/pin 状态。
    const sets = registryGlobalSets(registry)
    const archivedNow = Array.isArray(sets.archived) && sets.archived.some(x => variants.includes(x))
    const pinnedNow = Array.isArray(sets.pinned) && sets.pinned.some(x => variants.includes(x))
    if (meta.archived && !archivedNow) {
      if (typeof registry.archiveSession === 'function') {
        let done = false
        let lastError = null
        for (const variant of variants) {
          try {
            await registry.archiveSession(variant)
            done = true
            break
          } catch (error) {
            lastError = error
          }
        }
        if (!done) noteMetaFailure(warnings, 'workspace archive set', lastError || new Error('archiveSession failed'))
      } else {
        noteMetaDegraded(warnings, 'workspace archive set', 'host workspaceRegistry does not expose archiveSession; archived state was not restored')
      }
    }
    if (meta.pinned && !meta.archived && !archivedNow && !pinnedNow) {
      if (typeof registry.pinSession === 'function') {
        let done = false
        let lastError = null
        for (const variant of variants) {
          try {
            await registry.pinSession(variant)
            done = true
            break
          } catch (error) {
            lastError = error
          }
        }
        if (!done) noteMetaFailure(warnings, 'workspace pin set', lastError || new Error('pinSession failed'))
      } else {
        noteMetaDegraded(warnings, 'workspace pin set', 'host workspaceRegistry does not expose pinSession; pinned state was not restored')
      }
    }
    return
  }
  // 无 registry：legacy 直写（并显式告警降级）。
  await restoreMembershipDirect(ctx, variants, sessionId, workspaceIds, warnings, 'host workspaceRegistry service is unavailable')
  const ws = workspaceDomain(ctx)
  if (ws && ws.global) {
    try {
      const state = ws.global.get()
      if (state) {
        const next = { ...state }
        let changed = false
        if (meta.archived && Array.isArray(next.archivedSessionIds) && !next.archivedSessionIds.includes(sessionId)) {
          next.archivedSessionIds = next.archivedSessionIds.concat([sessionId])
          changed = true
        }
        if (meta.pinned && Array.isArray(next.pinnedSessionIds) && !next.pinnedSessionIds.includes(sessionId)) {
          next.pinnedSessionIds = next.pinnedSessionIds.concat([sessionId])
          changed = true
        }
        if (changed) {
          await ws.global.set(next)
          noteMetaDegraded(warnings, 'workspace archive/pin set', 'host workspaceRegistry service is unavailable; wrote the workspace global state directly')
        }
      }
    } catch (error) {
      noteMetaFailure(warnings, 'workspace global state', error)
    }
  }
}

/**
 * 搬目录（同盘 rename；跨盘退回 copy+delete）。
 *
 * 跨盘复制失败时必须清掉**本次新建**的目标目录：目标是 `sessions/<slug>/<id>/`，
 * 半份复制会让宿主看到一个日志损坏/缺失的会话，并且再次 restore 会被
 * 「session directory already exists」永久挡住（0.52.1 disk-audit 实测构造）。
 * 目标在复制前已存在时不删（那是别人的数据，`errorOnExist` 语义照旧）。
 * @param {string} src 源目录
 * @param {string} dst 目标目录
 * @returns {void}
 */
function moveDir(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 })
  try {
    fs.renameSync(src, dst)
    return
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err
  }
  const dstExisted = fs.existsSync(dst)
  try {
    fs.cpSync(src, dst, { recursive: true, errorOnExist: true })
  } catch (copyError) {
    if (!dstExisted) {
      try {
        fs.rmSync(dst, { recursive: true, force: true })
      } catch {
        /* 保留原始错误：残留目标最多是空目录，源目录仍完整 */
      }
    }
    throw copyError
  }
  fs.rmSync(src, { recursive: true, force: true })
}

/**
 * 原子写回收站清单：tmp → fsync → rename（再尽力 fsync 目录）。
 *
 * `writeFileSync` + rename 只保证「不出现半个 manifest.json」，不保证 rename 之后
 * 内容已落盘：断电可能留下空/旧的清单（条目变 corrupt 或回退到上一状态）。这里
 * 在 rename 前对 tmp 做 fsync；失败路径一定删掉 tmp，避免半写文件被 `listTrash`
 * 当「损坏条目」反复暴露。
 * @param {string} dir 回收站条目目录
 * @param {object} manifest 清单内容
 * @returns {void}
 * @throws {OpsError} 磁盘满/无权限/IO 错误（带恢复建议）
 */
function writeAllFd(fd, text) {
  const buffer = Buffer.from(text, 'utf8')
  let offset = 0
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset)
    if (written === 0) {
      const error = new Error('short write writing the trash manifest (0 bytes)')
      error.code = 'EIO'
      throw error
    }
    offset += written
  }
}

function writeManifest(dir, manifest) {
  assertTrashRootUsable('write the trash manifest')
  const tmp = path.join(dir, 'manifest.json.tmp')
  const target = path.join(dir, 'manifest.json')
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(dir, 0o700)
      } catch (error) {
        if (!(error && error.code === 'ENOENT')) throw error
      }
    }
    // O_NOFOLLOW：预置的 manifest.json.tmp symlink 不得把写入引向外部文件；
    // 0600 + fchmod 收紧权限；目录已存在（manifest.json.tmp 是目录）时按原行为失败。
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_TRUNC |
      (fs.constants.O_NOFOLLOW || 0)
    let fd
    try {
      fd = fs.openSync(tmp, flags, 0o600)
      fs.fchmodSync(fd, 0o600)
      writeAllFd(fd, JSON.stringify(manifest, null, 2))
      fs.fsyncSync(fd)
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
    fs.renameSync(tmp, target)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* tmp 残留最多占几十字节，不影响正确性 */
    }
    throw storageError('write the trash manifest', 'the trash manifest', error)
  }
  try {
    const dirFd = fs.openSync(dir, 'r')
    try {
      fs.fsyncSync(dirFd)
    } finally {
      fs.closeSync(dirFd)
    }
  } catch {
    /* 部分平台不支持目录 fsync（Windows）；文件内容已经 fsync，rename 由内核保证原子 */
  }
}

function assertTrashId(trashId) {
  if (typeof trashId !== 'string' || !TRASH_ID_RE.test(trashId)) throw new OpsError('invalid trashId', 400)
}

/**
 * 读一个回收站条目的清单，把「目录在、清单不可用」与「条目不存在」分开。
 *
 * srv-audit D10：旧实现 `readManifest` 对损坏清单抛 500，`listTrash` 却用 `continue`
 * 吞掉 → 条目永久隐身且无法 purge；purge 自身也因 500 无法清理。三个调用方统一用
 * `{ corrupt: true }` 分支处理损坏条目（按目录名可见 / 可清）。
 * 可解析但缺少必需字段（sessionId / 单目录 rel 等）的清单同样归入 corrupt，
 * 避免 `{}` 之类的对象渗入 `withSessionLock(undefined)` 或恢复/清理路径。
 * 条目根与 manifest 均用 lstat 校验：symlink 条目根视为不存在（404），
 * manifest 非普通文件按损坏处理（不跟随链接读取）。
 * @param {string} trashId 回收站条目名（必须匹配 TRASH_ID_RE）
 * @returns {{manifest: object} | {corrupt: true, reason?: string}} 清单，或「清单不可用」标记
 * @throws {OpsError} 条目目录不存在时 404
 */
function readManifestEntry(trashId) {
  assertTrashId(trashId)
  assertTrashRootUsable('read the trash entry')
  const root = path.join(trashRoot(), trashId)
  let rootStat
  try {
    rootStat = fs.lstatSync(root)
  } catch {
    throw new OpsError('trash entry not found', 404)
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new OpsError('trash entry not found', 404)
  let raw
  let fd
  try {
    const manifestPath = path.join(root, 'manifest.json')
    // O_NOFOLLOW + fstat 封住 lstat→readFile 的 symlink 替换窗口；有界读取防止超大清单占内存。
    // O_NONBLOCK：manifest 被换成 FIFO 时不能让同步 open 永久阻塞（旧 lstat 预检
    // 会拒绝非普通文件，去掉预检后必须由打开标志兜住）。
    fd = fs.openSync(
      manifestPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
    )
    const manifestStat = fs.fstatSync(fd)
    if (!manifestStat.isFile() || manifestStat.size > MAX_MANIFEST_BYTES) return { corrupt: true }
    const chunks = []
    let total = 0
    const buffer = Buffer.allocUnsafe(8192)
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (n === 0) break
      total += n
      if (total > MAX_MANIFEST_BYTES) return { corrupt: true }
      chunks.push(Buffer.from(buffer.subarray(0, n)))
    }
    raw = Buffer.concat(chunks, total).toString('utf8')
  } catch {
    return { corrupt: true }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* best effort */ }
    }
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (!isSessionId(parsed.sessionId)) return { corrupt: true, reason: 'its sessionId is not a session id' }
      const state = typeof parsed.state === 'string' && parsed.state ? parsed.state : 'trashed'
      // 旧版 pending-move 清单可能省略 dirs（恢复只需 unarchive）；其它状态必须
      // 描述唯一会话目录，dirs 一出现就必须合法。
      if (parsed.dirs !== undefined || state !== 'pending-move') {
        const problem = manifestTargetProblem(parsed)
        if (problem) return { corrupt: true, reason: problem }
      }
      return { manifest: parsed }
    }
  } catch {
    /* 落到损坏分支 */
  }
  return { corrupt: true }
}

/**
 * 校验清单的目标目录形状（sessionId + 唯一 rel 目录）。
 * @param {object} manifest 回收站清单
 * @returns {string|null} 问题原因；合法时 null
 */
function manifestTargetProblem(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return 'it does not describe exactly one session directory'
  }
  if (!isSessionId(manifest.sessionId)) return 'its sessionId is not a session id'
  if (!Array.isArray(manifest.dirs) || manifest.dirs.length !== 1) {
    return 'it does not describe exactly one session directory'
  }
  const dir = manifest.dirs[0]
  const raw = dir && typeof dir === 'object' ? dir.rel : null
  if (typeof raw !== 'string' || raw.length === 0 || path.isAbsolute(raw)) {
    return 'its directory entry is not a relative path'
  }
  const parts = raw.split(/[\\/]+/)
  if (parts.length !== 2 || parts.some(part => !part || part === '.' || part === '..')) {
    return 'its directory entry is not <project>/<session>'
  }
  const projectProblem = manifestSegmentProblem(parts[0], 'project')
  if (projectProblem) return projectProblem
  const sessionProblem = manifestSegmentProblem(parts[1], 'session')
  if (sessionProblem) return sessionProblem
  if (!sessionIdVariants(manifest.sessionId).includes(parts[1])) {
    return 'its directory entry does not match its sessionId'
  }
  const root = path.resolve(sessionsRoot())
  const target = path.join(root, ...parts)
  if (!target.startsWith(root + path.sep)) {
    return 'its directory entry escapes the sessions root'
  }
  return null
}

/**
 * 损坏条目的年龄只能从目录名推算（前缀是删除时的 epoch ms）。
 * 推算不出可信年龄时返回 null → 永久豁免自动清理（宁可留着也不误删唯一副本）。
 * @param {string} trashId 回收站条目名
 * @returns {{deletedAt: number|null, expiresAt: number|null}} 推算出的时间戳
 */
function corruptEntryTiming(trashId) {
  const prefix = Number(trashId.slice(0, trashId.indexOf('-')))
  if (!Number.isSafeInteger(prefix) || prefix < TRASH_ID_TIMESTAMP_FLOOR) return { deletedAt: null, expiresAt: null }
  return { deletedAt: prefix, expiresAt: prefix + TRASH_RETENTION_MS }
}

function agentRunning(ctx, sessionId) {
  // 0.39.4：与 index.js 同口径（捕获实例优先）—— 隔离 fiber 下 ctx.get 恒 undefined
  // 会把「运行中的会话」误判成非 running，进而搬走正在写的日志目录（srv-audit D1）。
  const agents = serviceOf(ctx, 'agents')
  if (!agents || typeof agents.get !== 'function') return false
  for (const variant of sessionIdVariants(sessionId)) {
    let agent
    try {
      agent = agents.get(variant)
    } catch (error) {
      // 0.80.18：宿主 agents 服务异常时无法判断会话是否在运行；保守拒绝删除
      // （409），绝不把未知状态当成 idle 去搬/删可能正在写入的会话。
      console.warn(
        '[message-ops] agents.get failed while checking running state:',
        String((error && error.message) || error),
      )
      throw new OpsError(
        'session running state could not be verified because the agents service failed; retry once the host is healthy',
        409,
      )
    }
    if (agent && agent.status === 'running') return true
  }
  return false
}

/**
 * 宿主的 workspace registry（archive 的唯一官方 seam）。
 *
 * 0.33.11（delete-seam 调研）：宿主**没有**删除会话的 API（官方语义是
 * "archived but never deleted"）。直接写 workspace.json 绕过了
 * WorkspaceRegistry 的内存缓存，刷新后侧栏会「复活」，而且 live session 仍是
 * status 可见。官方可行路径是 archiveSession：它会让侧栏隐藏该行，并让
 * uiWorkspace.watchNavigation 关闭当前打开视图，刷新也不反弹。
 * @param {object} ctx 插件上下文
 * @returns {object|null} registry，或 null（非 workspace composition）
 */
function workspaceRegistry(ctx) {
  const registry = workspaceRegistryOf(ctx)
  return registry && typeof registry.archiveSession === 'function' ? registry : null
}

/** 会话是否仍被宿主持有（live）。live 时绝不能搬目录：宿主 fd 会指向 trash inode。 */
function liveSessionId(ctx, sessionId) {
  const sessions = serviceOf(ctx, 'sessions')
  if (!sessions || typeof sessions.get !== 'function') return null
  for (const variant of sessionIdVariants(sessionId)) {
    try {
      const s = sessions.get(variant)
      if (s !== undefined && s !== null) return variant
    } catch {
      /* registry miss */
    }
  }
  return null
}

/** registry 是否支持不派发 `workspace/session-archived` 的墓碑归档（0.3/0.4 的 setState 原语）。 */
function canQuietArchive(registry) {
  if (!registry || typeof registry.requireState !== 'function' || typeof registry.setState !== 'function') return false
  try {
    const state = registry.requireState()
    return !!state && Array.isArray(state.archivedSessionIds) && Array.isArray(state.pinnedSessionIds)
  } catch {
    return false
  }
}

/**
 * 0.80.7：回收站墓碑归档（不派发 `workspace/session-archived`）。
 *
 * 0.4 `dsh-experimental-worktree` 的 `WorktreeReclamation` 监听该事件，默认
 * `retainOnArchive=false` 时会 `git worktree remove` 会话自己创建且干净、
 * 未被其他未归档会话引用的 checkout。回收站删除 / 级联预归档 / live
 * pending-move 只是把 archived 集合当「可见性墓碑」（恢复时 unarchive），
 * 不是用户主动归档：触发清理会误删用户 worktree（分支虽保留，目录与未提交
 * 以外的文件状态丢失）。这里按 0.3/0.4 `archiveSession` 的持久化语义
 * （workspace/session-activity 活动检查、加入 archived 集合、清 pin、经
 * `setState` 写回内存与存储、串行在 registry 操作队列上）写墓碑，仅省略
 * 归档后续事件派发。
 * @param {object} ctx 插件上下文
 * @param {object} registry workspace registry
 * @param {string} variant 会话 id（已按宿主拼写）
 * @returns {Promise<void>}
 */
async function quietArchiveVariant(ctx, registry, variant) {
  const perform = async () => {
    const state = registry.requireState()
    if (state.archivedSessionIds.includes(variant)) return
    // 与官方 archiveSession 一致：只接受宿主认识的 id 拼写。缺少这一步时裸 uuid
    // 会写进归档集，但 0.4 workspace feed 的 sessionIds 是 `session-<uuid>`，
    // 会话不会被隐藏、清 pin 也对不上；抛错让 archiveByVariant 尝试另一拼写。
    if (typeof registry.sessionKnown === 'function' && !(await registry.sessionKnown(variant))) {
      const err = new Error(`cannot archive session '${variant}': unknown session`)
      err.name = 'WorkspaceUnknownSessionError'
      throw err
    }
    if (ctx && typeof ctx.waterfall === 'function') {
      const activity = await ctx.waterfall('workspace/session-activity', { sessionId: variant }, () => Promise.resolve([]))
      if (Array.isArray(activity) && activity.length > 0) {
        const kinds = activity.map(entry => (entry && typeof entry.kind === 'string' ? entry.kind : 'active')).join(', ')
        throw new Error(`cannot archive session '${variant}': the session is active (${kinds})`)
      }
    }
    const current = registry.requireState()
    if (current.archivedSessionIds.includes(variant)) return
    await registry.setState({
      ...current,
      archivedSessionIds: [...current.archivedSessionIds, variant],
      pinnedSessionIds: current.pinnedSessionIds.filter(id => id !== variant),
    })
  }
  if (typeof registry.enqueueOperation === 'function') await registry.enqueueOperation(perform)
  else await perform()
}

/** 用两种拼写尝试 archive（宿主 id 可能是裸 uuid 或 session- 前缀）。 */
async function archiveByVariant(registry, sessionId, ctx) {
  const quiet = canQuietArchive(registry)
  let lastError = null
  for (const variant of sessionIdVariants(sessionId)) {
    try {
      if (quiet) await quietArchiveVariant(ctx, registry, variant)
      else await registry.archiveSession(variant)
      return variant
    } catch (err) {
      lastError = err
    }
  }
  throw lastError || new OpsError('archive failed', 500)
}

/**
 * 宿主是否仍把会话记为 archived（按任一 id 变体）。
 * @param {object} registry workspace registry
 * @param {string[]} variants 会话 id 的两种拼写
 * @returns {boolean|null} true/false；registry 不暴露该集合时 null
 */
function isArchivedByVariant(registry, variants) {
  let archived
  try {
    archived = registry && registry.archivedSessionIds
  } catch {
    return null
  }
  if (!Array.isArray(archived)) return null
  return variants.some(v => archived.includes(v))
}

/**
 * 取消归档：按 archived 集合挑**宿主认识的那种拼写**，并校验结果。
 *
 * 0.35.5（真机 P1）：宿主的 `unarchiveSession(id)` 对不在 archived 集合里的 id 是
 * **静默 no-op**（不抛错、也不清集合）。旧实现从裸 uuid 开始试、第一次不抛就返回，
 * 于是 restore 返回 200 但侧栏行永远是 archived。
 * @param {object} registry workspace registry
 * @param {string} sessionId 会话 id（任一拼写）
 * @returns {Promise<string>} 实际生效的拼写
 */
export async function unarchiveByVariant(registry, sessionId) {
  const variants = sessionIdVariants(sessionId)
  const archived = (() => {
    try {
      return Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : null
    } catch {
      return null
    }
  })()
  // 先试当前 archived 集合里的拼写；其余拼写只在 no-op/失败后兜底。
  const ordered = archived ? [...variants.filter(v => archived.includes(v)), ...variants.filter(v => !archived.includes(v))] : variants
  let lastError = null
  for (const variant of ordered) {
    try {
      await registry.unarchiveSession(variant)
    } catch (err) {
      lastError = err
      continue
    }
    const stillArchived = isArchivedByVariant(registry, variants)
    if (stillArchived === false || stillArchived === null) return variant
    // stillArchived === true → 这次调用是 no-op，换下一种拼写。
  }
  // 0.57.0（error-surface）：宿主拒绝 unarchive 是**状态冲突**（会话仍被宿主记成
  // archived），不是内部缺陷。旧实现抛 500 → 路由脱敏成「internal error (details in
  // the dsh server log)」：用户只看到「内部错误」，不知道会话其实还在归档集合里、
  // 也不知道要重启宿主；且与姊妹路径 archive 失败（409 + 指引）不同码不同文案。
  // 原始宿主错误只进日志（它可能带路径/内部标识），响应体给可操作文案。
  if (lastError) console.warn('[message-ops] unarchive failed:', String((lastError && lastError.message) || lastError))
  throw new OpsError(
    'unarchive failed: the host did not clear the archived flag, so the session is still hidden from the sidebar; ' +
      'retry after the host settles — restart the dsh host if it persists, then retry',
    409,
  )
}

/** 把 archiveSession 的宿主拒绝统一映射成 409（与既有响应文案/码一致）。 */
function archiveFailureError(err) {
  if (err) console.warn('[message-ops] archive failed:', String((err && err.message) || err))
  return new OpsError(
    'archive failed: the host refused to archive the session — it still has active work (a running turn, subagent, job or schedule); ' +
      'stop that work, then retry — restart the dsh host if it persists',
    409,
  )
}

/** 宿主是否仍把会话记为 pinned（getter/requireState 都读不到时返回 null）。 */
function isPinnedByVariant(registry, variants) {
  try {
    const pinned = registry.pinnedSessionIds
    if (Array.isArray(pinned)) return variants.some(v => pinned.includes(v))
  } catch {
    /* getter 未就绪 */
  }
  try {
    const state = typeof registry.requireState === 'function' ? registry.requireState() : null
    if (state && Array.isArray(state.pinnedSessionIds)) return variants.some(v => state.pinnedSessionIds.includes(v))
  } catch {
    /* registry 未启动 */
  }
  return null
}

/**
 * live 会话是否具备可用的内存摘除原语（与 detachLiveSession 同口径 feature-detect，
 * 但不实际摘除）：用于在删除子代理 / 不可逆操作前预检根会话降级。
 * @param {object} ctx 插件上下文
 * @param {string} sessionId 会话 id
 * @returns {boolean} 非 live 或具备摘除能力时为 true
 */
function canDetachLiveSession(ctx, sessionId) {
  if (liveSessionId(ctx, sessionId) === null) return true
  const sessions = serviceOf(ctx, 'sessions')
  if (!sessions) return false
  const store = sessions.store
  if (!store || typeof store.get !== 'function') return false
  if (typeof sessions.detachEntered !== 'function' && typeof store.delete !== 'function') return false
  for (const variant of sessionIdVariants(sessionId)) {
    let entry
    try {
      entry = store.get(variant)
    } catch {
      continue
    }
    if (entry !== undefined && entry !== null) return true
  }
  return false
}

/** 预检会话目录是否可删（父目录可写 + 目录本身可写），返回首个不可写路径或 null。 */
function unwritableSessionDir(sessionId) {
  for (const dir of findAllSessionDirs(sessionId)) {
    const parent = path.dirname(dir.dir)
    try {
      fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK)
      fs.accessSync(dir.dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK)
    } catch (error) {
      return `${dir.dir} (${error && error.code ? error.code : 'not writable'})`
    }
  }
  return null
}

/** 回滚级联删除前的根 archive 预归档：仅撤销本次新增的归档，并尽力恢复原 pin。 */
async function rollbackRootArchive(registry, sessionId, preArchived, meta) {
  if (!preArchived || preArchived.wasArchived) return
  const variants = sessionIdVariants(sessionId)
  try {
    if (isArchivedByVariant(registry, variants) === true) await unarchiveByVariant(registry, sessionId)
    if (meta && meta.pinned && isPinnedByVariant(registry, variants) !== true && typeof registry.pinSession === 'function') {
      await registry.pinSession(preArchived.variant)
    }
  } catch (error) {
    console.warn('[message-ops] rollback of pre-archived root failed:', String((error && error.message) || error))
  }
}

/**
 * 级联删除根会话的可拒绝性预检（删除任何子代理之前调用）。
 *
 * - `mode:'trash'`：校验根存在/唯一/未运行/标题、live+无 registry 拒绝，并在
 *   registry 可用时**先归档根**（archiveSession 失败直接把 409 抛在子代理动之前）；
 *   返回 `{preArchived, rollback}`，子代理/根后续失败时调用 `rollback()` 恢复原状态。
 * - `mode:'purge'`：校验根存在/未运行/标题、live 摘除能力与目录可删性；live 且
 *   无法摘除时返回 `{degraded:true}`（调用方走 UnderLock 得到降级结果，子代理零改动）。
 * @param {object} ctx 插件上下文
 * @param {string} sessionId 根会话 id
 * @param {string} confirmTitle 确认标题
 * @param {{mode?:'trash'|'purge', skipTitleCheck?:boolean}} [opts] 模式/标题校验开关
 * @returns {Promise<{preArchived?:{variant:string, wasArchived:boolean}, rollback?:Function, degraded?:boolean}>}
 */
export async function preflightCascadeRoot(ctx, sessionId, confirmTitle, opts = {}) {
  if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId', 400)
  const mode = opts.mode === 'purge' ? 'purge' : 'trash'
  const skipTitleCheck = opts.skipTitleCheck === true
  const rootDirs = findAllSessionDirs(sessionId)
  const rootRunning = agentRunning(ctx, sessionId)
  if (mode === 'trash') {
    if (rootDirs.length === 0) throw new OpsError('session not found', 404)
    if (rootDirs.length > 1) throw ambiguousSessionError(rootDirs.length)
    if (rootRunning) throw new OpsError('session is running; stop it first', 409)
    if (!skipTitleCheck) {
      const { confirmTitle: expected } = await resolveDeleteConfirmation(ctx, sessionId)
      if (String(confirmTitle == null ? '' : confirmTitle).trim() !== expected) {
        throw new OpsError(`title mismatch: type "${expected}" to delete`, 400)
      }
    }
    if (liveSessionId(ctx, sessionId) !== null && !workspaceRegistry(ctx)) {
      throw new OpsError('session is live and the workspace service is unavailable; restart the host, then delete', 409)
    }
    const registry = workspaceRegistry(ctx)
    if (!registry) return { rollback: async () => {} }
    const meta = readMetadata(ctx, sessionId)
    const wasArchived = isArchivedByVariant(registry, sessionIdVariants(sessionId)) === true
    let variant
    try {
      variant = await archiveByVariant(registry, sessionId, ctx)
    } catch (err) {
      throw archiveFailureError(err)
    }
    const preArchived = { variant, wasArchived }
    return { preArchived, rollback: () => rollbackRootArchive(registry, sessionId, preArchived, meta) }
  }
  if (rootDirs.length === 0 && !rootRunning && liveSessionId(ctx, sessionId) === null) throw new OpsError('session not found', 404)
  if (rootDirs.length > 1) throw ambiguousSessionError(rootDirs.length)
  if (rootRunning) throw new OpsError('session is running; stop it first', 409)
  if (!skipTitleCheck) {
    const { confirmTitle: expected } = await resolvePurgeConfirmation(ctx, sessionId, rootDirs)
    if (String(confirmTitle == null ? '' : confirmTitle).trim() !== expected) {
      throw new OpsError(`title mismatch: type "${expected}" to delete`, 400)
    }
  }
  if (liveSessionId(ctx, sessionId) !== null && !canDetachLiveSession(ctx, sessionId)) {
    return { degraded: true, rollback: async () => {} }
  }
  const blocked = unwritableSessionDir(sessionId)
  if (blocked) throw new OpsError(`session files could not be removed (${blocked}); nothing was purged`, 500)
  return { rollback: async () => {} }
}

/**
 * 级联子代理删除前预检：运行中 /（purge）live 无法摘除 / 目录不可写都在动任何
 * 子代理之前拒绝，避免留下半删除或谎言式「nothing was purged」。
 * @param {object} ctx 插件上下文
 * @param {string[]} descendants 子代理 id（深先）
 * @param {{mode?:'trash'|'purge'}} [opts] 删除模式
 * @returns {void}
 */
export function preflightCascadeChildren(ctx, descendants, opts = {}) {
  const mode = opts.mode === 'purge' ? 'purge' : 'trash'
  for (const childId of descendants) {
    if (agentRunning(ctx, childId)) throw new OpsError(`subagent session ${childId} is running; stop it first`, 409)
  }
  if (mode !== 'purge') return
  for (const childId of descendants) {
    if (liveSessionId(ctx, childId) !== null && !canDetachLiveSession(ctx, childId)) {
      throw new OpsError(`subagent session ${childId} is still loaded by the host and could not be detached; nothing was purged for this session`, 409)
    }
    const blocked = unwritableSessionDir(childId)
    if (blocked) throw new OpsError(`session files could not be removed (${blocked}); nothing was purged for this session`, 500)
  }
}

/**
 * Move one session into the trash. Refuses running sessions and mismatched
 * confirmation titles; the caller must pass the title shown in the UI.
 * @param {object} ctx 插件上下文
 * @param {string} sessionId 会话 id（两种拼写共用同一把锁）
 * @param {string} confirmTitle 用户在 UI 里看到的标题（确认用）
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [opts] 排队超时/断连信号（透传给会话锁）
 */
export async function deleteSessionToTrash(ctx, sessionId, confirmTitle, opts) {
  if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId', 400)
  // 0.40.3（srv-audit D7/D8）：与 commit/restore 共用按会话锁 —— 否则并发双 delete
  // 会两次 archive，失败方回滚 unarchive 掉成功方的墓碑并留下 ghost 条目。
  //
  // 0.78.0：单条删除默认连带子代理后代（与批量删除同一语义）。子代理会话原本不在
  // 侧栏；父会话删了、子会话还留在磁盘上就是没人管的孤儿。级联按深先删除并记
  // `cascadeOf`，回收站按组恢复；任何一个子代理失败都中止根会话删除。
  // 批量删除/内部级联调用传 `cascade: false`，由调用方自己编排。
  const cascade = !(opts && opts.cascade === false) && !(opts && opts.cascadeOf)
  const baseOpts = opts ? { ...opts } : {}
  delete baseOpts.__preArchived
  return withSessionLock(
    sessionId,
    async () => {
      // 先校验根会话（存在、唯一、未运行、标题一致），再去删子代理 —— 否则一次
      // 错误的确认标题也会把子代理先删掉，留下「父还在、子没了」的半删除。
      const rootDirs = findAllSessionDirs(sessionId)
      if (rootDirs.length === 0) throw new OpsError('session not found', 404)
      if (rootDirs.length > 1) throw ambiguousSessionError(rootDirs.length)
      if (agentRunning(ctx, sessionId)) throw new OpsError('session is running; stop it first', 409)
      const skipTitleCheck = !!(opts && opts.skipTitleCheck === true)
      if (!skipTitleCheck) {
        const { confirmTitle: expected } = await resolveDeleteConfirmation(ctx, sessionId)
        if (String(confirmTitle == null ? '' : confirmTitle).trim() !== expected) {
          throw new OpsError(`title mismatch: type "${expected}" to delete`, 400)
        }
      }
      if (liveSessionId(ctx, sessionId) !== null && !workspaceRegistry(ctx)) {
        throw new OpsError('session is live and the workspace service is unavailable; restart the host, then delete', 409)
      }
      const lineage = cascade ? cascadeDescendantsOf(sessionId) : null
      if (lineage && lineage.truncated) {
        throw new OpsError(
          'session lineage scan was truncated (more than 5000 sessions or nesting deeper than 64); refusing to delete because hidden subagent sessions could be left orphaned — verify the session subtree is complete, then retry',
          409,
        )
      }
      const descendants = lineage ? lineage.descendants : []
      // 先一次性检查所有子代理都不在运行：避免删掉一部分子代理后才发现另一个在运行，
      // 留下半删除状态。
      for (const childId of descendants) {
        if (agentRunning(ctx, childId)) {
          throw new OpsError(`subagent session ${childId} is running; stop it first`, 409)
        }
      }
      // 0.80.2（atomicity）：删任何子代理前先预检根可拒绝性；有 registry 时先把根
      // archive（被拒则子代理零改动）。后续子代理/根失败时恢复已移入回收站的子代理并
      // 回滚根的预归档，保证根失败时子代理零改动。
      const externalPreArchived = opts && opts.__preArchived
      let preflight = { preArchived: externalPreArchived || undefined, rollback: async () => {} }
      if (descendants.length > 0) {
        if (externalPreArchived) {
          preflight = {
            preArchived: externalPreArchived,
            rollback: async () => {
              const registry = workspaceRegistry(ctx)
              if (registry) await rollbackRootArchive(registry, sessionId, externalPreArchived, readMetadata(ctx, sessionId))
            },
          }
        } else {
          preflight = await preflightCascadeRoot(ctx, sessionId, confirmTitle, { mode: 'trash', skipTitleCheck })
        }
      }
      const processedChildren = []
      try {
        for (const childId of descendants) {
          try {
            const childOut = await deleteSessionToTrash(ctx, childId, '', {
              ...baseOpts,
              cascade: false,
              cascadeOf: sessionId,
              skipTitleCheck: true,
            })
            if (childOut && typeof childOut.trashId === 'string') {
              processedChildren.push({ sessionId: childId, trashId: childOut.trashId })
            }
          } catch (error) {
            // 子代理目录已不存在（索引与磁盘竞争，或只剩宿主 0.4 的 ~deleting- 残留）：
            // 没有东西需要连带删除，继续处理根会话；真实删除错误仍 fail-closed。
            if (error && error.status === 404) continue
            const status = error && Number.isSafeInteger(error.status) ? error.status : 500
            const message = error && error.message ? error.message : String(error)
            throw new OpsError(`failed to delete subagent session ${childId}: ${message}`, status)
          }
        }
        const out = await deleteSessionToTrashUnderLock(ctx, sessionId, confirmTitle, baseOpts, preflight.preArchived || null)
        return descendants.length > 0 ? { ...out, cascaded: descendants } : out
      } catch (error) {
        // 根或某个子代理失败：把已进回收站的子代理恢复回去，再回滚根预归档。
        const failedRestores = []
        for (const item of processedChildren.slice().reverse()) {
          try {
            await restoreTrash(ctx, item.trashId)
          } catch {
            failedRestores.push(item.sessionId)
          }
        }
        if (preflight && typeof preflight.rollback === 'function') await preflight.rollback()
        if (failedRestores.length > 0) {
          const base = error && error.message ? error.message : String(error)
          const status = error && Number.isSafeInteger(error.status) ? error.status : 500
          throw new OpsError(`${base}; additionally, previously deleted subagent session(s) could not be restored: ${failedRestores.join(', ')}`, status)
        }
        throw error
      }
    },
    opts,
  )
}

async function deleteSessionToTrashUnderLock(ctx, sessionId, confirmTitle, opts, preArchived = null) {
  const dirs = findAllSessionDirs(sessionId)
  if (dirs.length === 0) throw new OpsError('session not found', 404)
  // 0.57.0（error-surface）：与 index.js 的 pickSessionDir 共用同一句文案。
  if (dirs.length > 1) throw ambiguousSessionError(dirs.length)
  if (agentRunning(ctx, sessionId)) throw new OpsError('session is running; stop it first', 409)

  // 标题链与 `/messages` 的 confirmTitle 同源（`resolveDeleteConfirmation` 是
  // `session/info` 与删除共用的唯一实现）：面板显示的标题删不掉 = 0.61.0 的 bug。
  const { meta, title, confirmTitle: expected } = await resolveDeleteConfirmation(ctx, sessionId)
  // 0.68.0（批量 + 级联）：级联子会话的标题不在客户端的确认清单里，用户勾选的是
  // 「连同该会话派生的子代理会话」这一整体授权 —— 这里用 `skipTitleCheck` 放行。
  // 单条删除（含批量里用户显式勾选的每个根）仍然逐条校验标题，陈旧目标保护不变。
  const skipTitleCheck = !!(opts && opts.skipTitleCheck === true)
  if (!skipTitleCheck && String(confirmTitle == null ? '' : confirmTitle).trim() !== expected) {
    throw new OpsError(`title mismatch: type "${expected}" to delete`, 400)
  }

  const now = Date.now()
  const trashId = `${now}-${randomUUID().slice(0, 8)}`
  const root = path.join(trashRoot(), trashId)
  const rel = path.relative(sessionsRoot(), dirs[0].dir)
  const dataRel = path.join('data', rel)
  const manifest = {
    version: 1,
    trashId,
    sessionId,
    title: title || null,
    state: 'moving',
    deletedAt: now,
    expiresAt: now + TRASH_RETENTION_MS,
    dirs: [{ rel, originalSlug: dirs[0].slug, originalName: dirs[0].name }],
    // 0.68.0：级联删除的子会话记下根会话 id，回收站按组展示 / 按组恢复用。
    ...(opts && typeof opts.cascadeOf === 'string' && opts.cascadeOf ? { cascadeOf: opts.cascadeOf } : {}),
    ...meta,
  }
  // srv-audit D9：state=moving 是「还没搬完」的中间态。回滚失败时 trash 里只剩这一份
  // 副本，listTrash 的过期清理因此永不自动删除 moving 条目（需要人工 purge）。
  try {
    writeManifest(root, manifest)
  } catch (error) {
    // 清单都写不出来就没有任何「已搬走」的凭据：清掉本次新建的条目目录，
    // 别让一个只有 tmp 残片的目录被 listTrash 当成损坏条目永久列出。
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
    throw error
  }

  const source = dirs[0].dir
  const target = path.join(root, dataRel)
  // 0.43.1（D15）：元数据清理失败的告警（投影行/工作区成员），随响应回给调用方
  const warnings = []
  // 0.33.11：宿主有 workspaceRegistry 时用官方 archive 做「可见性墓碑」：
  // 侧栏隐藏 + 当前视图关闭 + 刷新不反弹；不再直接写 workspace.json / global。
  const registry = workspaceRegistry(ctx)
  let archivedVariant = null
  let archiveWasPreexisting = false
  if (registry) {
    if (preArchived) {
      archivedVariant = preArchived.variant
      archiveWasPreexisting = preArchived.wasArchived === true
    } else {
      archiveWasPreexisting = isArchivedByVariant(registry, sessionIdVariants(sessionId)) === true
      try {
        archivedVariant = await archiveByVariant(registry, sessionId, ctx)
      } catch (err) {
        try {
          fs.rmSync(root, { recursive: true, force: true })
        } catch {
          /* best effort */
        }
        // archive 只会因「会话仍有活动」（turn/subagent/job/schedule）被拒；对用户统一
        // 映射成 409，让他先停掉活动再删。
        //
        // 0.57.0（error-surface）：旧文案把宿主原文直接拼进 409 响应体（可能带路径/内部
        // 标识），且以 `(session still active?)` 的问句形式给出——问句不是下一步。宿主
        // 原文只进日志，响应体给「为什么 + 怎么办」。
        throw archiveFailureError(err)
      }
    }
  }
  const live = liveSessionId(ctx, sessionId)
  if (live !== null && !registry) {
    // 0.39.4（srv-audit D5 同源发现）：会话仍在宿主里打开、但 workspace 服务不可见，
    // 拿不到 archive 墓碑也没法 detach —— 搬走日志目录会让宿主 fd 指向被搬走/删除的
    // 文件（后续写入丢失、ENOENT）。这里 fail loud，让用户先重启宿主。
    throw new OpsError('session is live and the workspace service is unavailable; restart the host, then delete', 409)
  }
  if (registry && live !== null) {
    // live 会话不能搬目录（没有公开 detach API）：只 archive，文件留到宿主重启后
    // 再由 purge 清理。restore 只需 unarchive。
    manifest.state = 'pending-move'
    manifest.mode = 'archive'
    manifest.archivedVariant = archivedVariant
    manifest.liveVariant = live
    try {
      writeManifest(root, manifest)
    } catch (error) {
      // 文件从未搬走，清单也没写成功 → archive 这步必须撤回，否则侧栏隐藏、
      // 回收站里只剩一个无法 restore 的 moving 条目（0.52.1 disk-audit）。
      if (!archiveWasPreexisting) {
        try {
          await unarchiveByVariant(registry, sessionId)
          if (meta.pinned) await registry.pinSession(archivedVariant)
        } catch {
          /* best effort */
        }
      }
      try {
        fs.rmSync(root, { recursive: true, force: true })
      } catch {
        /* best effort */
      }
      throw error
    }
    return {
      ok: true,
      trashId,
      sessionId,
      title: title || null,
      expiresAt: manifest.expiresAt,
      deferred: true,
      workspaceIds: meta.workspaceIds,
      archived: true,
      pinned: meta.pinned,
      ...(warnings.length ? { warnings: sanitizePublicWarnings(warnings, 'session delete') } : {}),
    }
  }
  let moved = false
  try {
    moveDir(source, target)
    moved = true
    if (findAllSessionDirs(sessionId).length > 0) throw new OpsError('session directory still present after move', 500)
    if (registry) {
      // archive 模式下不要动 workspace membership / global（unarchive 才是一等恢复）；
      // 只清投影行，避免陈旧标题残留。
      await stripProjection(ctx, sessionId, meta, warnings)
      manifest.mode = 'archive'
      manifest.archivedVariant = archivedVariant
    } else {
      await stripMetadata(ctx, sessionId, meta, warnings)
      manifest.mode = 'legacy'
    }
    manifest.state = 'trashed'
    writeManifest(root, manifest)
  } catch (err) {
    // 先把数据回滚回来，再决定 archive 墓碑的去留：墓碑必须反映磁盘事实。
    let dataBack = !moved && fs.existsSync(source) && !fs.existsSync(target)
    let metadataBack = dataBack
    if (moved) {
      try {
        moveDir(target, source)
        dataBack = true
        await restoreMetadata(ctx, sessionId, meta)
        metadataBack = true
      } catch {
        /* leave the manifest for manual restore */
      }
    }
    // 0.52.1（disk-audit）：旧实现只在 **move 未发生**时取消 archive。若 move 已成功、
    // 后续写清单失败而目录被回滚回 sessions/，会话文件与元数据都回来了、墓碑却还在：
    // 侧栏隐藏 + 回收站条目已被清掉 = 用户在 UI 上彻底看不到也恢复不了这条会话。
    // 现在只要数据真的回到 sessions/（dataBack），就同步取消 archive（并恢复 pin）。
    if (archivedVariant && dataBack && !archiveWasPreexisting) {
      try {
        await unarchiveByVariant(registry, sessionId)
        if (meta.pinned) await registry.pinSession(archivedVariant)
      } catch {
        /* best effort */
      }
    }
    if (dataBack && metadataBack) {
      try {
        fs.rmSync(root, { recursive: true, force: true })
      } catch {
        /* best effort */
      }
    }
    // 0.57.0（error-surface）：回滚也失败 = **结果未知**（文件可能一半在 sessions/、
    // 一半在回收站）。这时不能只说「删除了但失败了」、也不能声称「日志未改动」——
    // 回收站条目以 state=moving 保留（listTrash 明列为人工恢复孤儿），文案必须让
    // 用户去看那个条目，而不是直接重试。
    if (!dataBack) {
      const mapped = err instanceof OpsError ? err : storageError('delete session', 'the session directory', err)
      throw new OpsError(
        'delete session failed: the session files could not be moved back — they may be split between the sessions directory and the trash; ' +
          'check the recycle-bin entry (kept for manual recovery) and free disk space or fix permissions before retrying',
        mapped.status,
      )
    }
    throw err instanceof OpsError ? err : storageError('delete session', 'the session directory', err)
  }

  return {
    ok: true,
    trashId,
    sessionId,
    title: title || null,
    expiresAt: manifest.expiresAt,
    workspaceIds: meta.workspaceIds,
    archived: meta.archived,
    pinned: meta.pinned,
    // 0.43.1（D15）：会话文件已搬走，但若投影行/工作区成员没清理成功，把原因
    // 明确回给调用方（旧实现全吞，UI 上「删了但列表还在」无法归因）。
    ...(warnings.length ? { warnings: sanitizePublicWarnings(warnings, 'session delete') } : {}),
  }
}

/**
 * 自动清理一个过期条目（0.52.1，disk-audit）。
 *
 * 旧实现直接在 `listTrash` 里 `rmSync`：清理不参与会话锁，与同一会话的
 * restore/purge 并发时可能在 restore 正把数据搬回（或跨盘复制到一半）的窗口里
 * 删掉唯一副本 —— 用户点「恢复」却永久丢数据。现在：
 *   ① 按会话锁串行（与 restore/purge/commit 同一把锁）；
 *   ② 锁内**重读清单**，只有仍然过期且状态仍在自动清理白名单里才删；
 *   ③ 删失败静默留到下次（与旧行为一致）。
 * @param {object} ctx 插件上下文（清理宿主元数据用；不可见时降级）
 * @param {string} sessionId 条目所属会话 id
 * @param {string} trashId 条目名
 * @param {number} now 判定过期的时刻
 * @returns {Promise<void>} 无返回值
 */
async function purgeExpiredEntry(ctx, sessionId, trashId, now) {
  return withSessionLock(sessionId, async () => {
    let peek
    try {
      peek = readManifestEntry(trashId)
    } catch {
      return 'removed' /* 条目在等待锁时已被 restore/purge 处理掉 */
    }
    if (peek.corrupt) {
      // 清单损坏时读不出可信状态/期限：交给官方 purge 或损坏分支处理，自动清理不动它。
      return 'skipped'
    }
    const fresh = peek.manifest
    const state = typeof fresh.state === 'string' && fresh.state ? fresh.state : 'trashed'
    if (!AUTO_PURGE_STATES.has(state)) return 'skipped'
    if (typeof fresh.expiresAt !== 'number' || fresh.expiresAt > now) return 'skipped'
    const entryRoot = path.join(trashRoot(), trashId)
    if (state === 'pending-move' && fresh.purgePending === true) {
      // 0.80.2：用户已明确「永久删除」的 pending-move 条目过期时，旧实现只删清单，
      // 会话文件与元数据都留着 —— 永久删除被静默取消。这里按 purge 语义完成：
      // 文件仍被宿主加载时不能删（保留条目与 purgePending，等重启 sweep）；非 live
      // 时删 sessions/ 目录 + 宿主元数据 + 清单。
      if (liveSessionId(ctx, fresh.sessionId) !== null) return 'kept'
      let targets
      try {
        targets = pendingMovePurgeTargets(fresh)
      } catch (error) {
        console.warn('[message-ops] expired deferred purge skipped (invalid manifest):', trashId, String((error && error.message) || error))
        return 'kept'
      }
      try {
        for (const target of targets) fs.rmSync(target, { recursive: true, force: true })
      } catch (error) {
        // 删不掉就保留条目，下次过期清理/人工 purge 再试；不能只删清单丢掉意图。
        console.warn('[message-ops] expired deferred purge failed:', trashId, String((error && error.message) || error))
        return 'kept'
      }
      try {
        fs.rmSync(entryRoot, { recursive: true, force: true })
      } catch {
        return 'kept'
      }
      try {
        await purgeHostMetadata(ctx, fresh)
      } catch {
        /* best-effort：自动清理没有响应体可回报，下次人工 purge 无法补救（条目已删） */
      }
      return 'removed'
    }
    try {
      fs.rmSync(entryRoot, { recursive: true, force: true })
    } catch {
      return 'kept' /* retry next time */
    }
    if (state === 'trashed') {
      // 0.55.0：文件已随条目永久删除，宿主自有元数据（投影行/工作区成员/archive 集）
      // 也一并清掉，否则会随每次自动清理永久积累。pending-move 的日志仍在
      // sessions/（自动清理没有删它），此时清元数据会让已隐藏的会话重新可见，
      // 故保持既有行为不动。
      try {
        await purgeHostMetadata(ctx, fresh)
      } catch {
        /* best-effort：自动清理没有响应体可回报，下次人工 purge 无法补救（条目已删） */
      }
    }
    return 'removed'
  })
}

/**
 * 列出回收站条目；`purgeExpired` 为真时顺带按保留期自动清理。
 *
 * 自动清理只删 `trashed` / `pending-move` 两种正常态：`moving` 是 delete 回滚失败
 * 留下的孤儿（磁盘上唯一副本，留给人工恢复），过期也必须继续列出（srv-audit D9：
 * 旧实现只看 expiresAt，7 天后把唯一副本静默删了）。清单损坏的条目按目录名以
 * `corrupt: true` 列出（D10：旧实现直接 continue → 永久隐身），年龄从 trashId 前缀
 * 推算，超过保留期后才自动清理；推算不出年龄则只列不删。
 *
 * @param {object} ctx 插件上下文（过期清理用它清宿主元数据）
 * @param {{purgeExpired?: boolean, now?: number}} [options] purgeExpired 为真才执行清理
 * @returns {Promise<object[]>} 条目列表（state 区分 trashed / pending-move / moving / corrupt）
 */
export async function listTrash(ctx, { purgeExpired = false, now = Date.now() } = {}) {
  assertTrashRootUsable('list trash')
  const root = trashRoot()
  let rootStat
  try {
    rootStat = fs.lstatSync(root)
  } catch (err) {
    if (err && err.code === 'ENOENT') return []
    throw storageError('list trash', 'the trash directory', err)
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    const err = Object.assign(
      new Error(rootStat.isSymbolicLink() ? 'the trash directory is a symbolic link' : 'the trash directory is not a directory'),
      { code: rootStat.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR' },
    )
    throw storageError('list trash', 'the trash directory', err)
  }
  let names
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
  } catch (err) {
    // 从未用过回收站（目录不存在）→ 空列表；其它读取失败必须报错，
    // 不能像旧实现那样 200 [] 掩盖存储故障（srv-audit D10）。
    if (err && err.code === 'ENOENT') return []
    // 0.57.0（error-surface）：旧实现直接 500 → 响应被脱敏成「internal error」，
    // 用户既看不到是权限还是磁盘问题，也没有下一步。EACCES/ENOSPC 必须走与删除
    // 路径同一套 403/507 文案（同一原因不允许两种码）。
    throw storageError('list trash', 'the trash directory', err)
  }
  const entries = []
  for (const name of names) {
    if (!name.isDirectory() || name.isSymbolicLink() || !TRASH_ID_RE.test(name.name)) continue
    const entryPath = path.join(root, name.name)
    let peek
    try {
      peek = readManifestEntry(name.name)
    } catch {
      // 目录在 readdir 与读取之间消失：不是损坏条目，跳过即可
      continue
    }
    if (peek.corrupt) {
      const timing = corruptEntryTiming(name.name)
      if (purgeExpired && timing.expiresAt !== null && timing.expiresAt <= now) {
        let removed = false
        try {
          await purgeCorruptEntry(ctx, name.name)
          removed = true
        } catch (error) {
          console.warn('[message-ops] corrupt trash entry auto-cleanup failed:', name.name, String((error && error.message) || error))
        }
        if (removed) continue
      }
      entries.push({
        trashId: name.name,
        corrupt: true,
        state: 'corrupt',
        sessionId: null,
        title: null,
        deletedAt: timing.deletedAt,
        expiresAt: timing.expiresAt,
        workspaceIds: [],
      })
      continue
    }
    const manifest = peek.manifest
    const state = typeof manifest.state === 'string' && manifest.state ? manifest.state : 'trashed'
    if (purgeExpired && AUTO_PURGE_STATES.has(state) && typeof manifest.expiresAt === 'number' && manifest.expiresAt <= now) {
      // 0.52.1（disk-audit）：自动清理必须与 restore/purge 共用会话锁，否则会把
      // 「正在恢复」的唯一副本删掉；决策也在锁内按**重读**的清单重做。
      // 0.80.2：仍 live 的 purgePending 条目会被保留（outcome='kept'），继续列出。
      const outcome = await purgeExpiredEntry(ctx, manifest.sessionId, name.name, now)
      if (outcome !== 'kept') continue
    }
    entries.push({
      trashId: name.name,
      sessionId: manifest.sessionId,
      title: manifest.title || null,
      state,
      purgePending: manifest.purgePending === true,
      // 0.68.0：级联删除的子会话记着根会话 id —— 回收站按组展示/按组恢复要用。
      ...(typeof manifest.cascadeOf === 'string' && manifest.cascadeOf ? { cascadeOf: manifest.cascadeOf } : {}),
      deletedAt: manifest.deletedAt || null,
      expiresAt: manifest.expiresAt || null,
      workspaceIds: Array.isArray(manifest.workspaceIds) ? manifest.workspaceIds : [],
    })
  }
  entries.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0))
  return entries
}

/**
 * 宿主启动后补做「上次运行里用户点过永久删除、但文件被宿主占用」的条目。
 *
 * 为什么在 apply 期做：这个动作需要「宿主**本次**没有加载该会话」这个事实，而只有
 * 启动早期成立；放到请求里做会把删除副作用塞进 GET（0.33.7 安全审查禁止）。
 * 失败只记日志：条目留在回收站，下次启动重试，绝不能让插件 apply 崩掉。
 *
 * @param {object} ctx 插件上下文（清宿主元数据用）
 * @returns {Promise<{swept: string[]}>} 本次真正删掉的条目 id
 */
export async function sweepDeferredPurges(ctx) {
  assertTrashRootUsable('sweep deferred purges')
  const root = trashRoot()
  let names
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
  } catch (err) {
    if (err && err.code === 'ENOENT') return { swept: [] }
    throw storageError('list trash', 'the trash directory', err)
  }
  const swept = []
  // 有条目因为「宿主服务还没就绪」没清完元数据 → 调用方应在同一进程内稍后补一次
  // （启动期 setTimeout(0) 常常早于服务注册；等一拍再扫就能清干净，不必拖到下次启动）。
  const retryNeeded = new Set()
  for (const name of names) {
    if (!name.isDirectory() || !TRASH_ID_RE.test(name.name)) continue
    let peek
    try {
      peek = readManifestEntry(name.name)
    } catch {
      continue
    }
    if (peek.corrupt) continue
    const manifest = peek.manifest
    if (manifest.purgePending !== true || manifest.state !== 'pending-move') continue
    if (liveSessionId(ctx, manifest.sessionId) !== null) continue
    try {
      for (const target of pendingMovePurgeTargets(manifest)) fs.rmSync(target, { recursive: true, force: true })
      // 0.68.4（冷启动审计 D1）：启动清扫的 `setTimeout(0)` 常常早于宿主就绪 ——
      // 此时 `storageDomain` / `workspaceRegistry` 取不到，宿主元数据（workspace.json
      // 的 sessionIds/archivedSessionIds、session_projcache 行）就**永远残留**，且随
      // 每次 deferred purge 线性积累。所以顺序改成「先清元数据、成功后才删回收站条目」：
      // 元数据清不干净就保留条目（打 metaPending），下次启动再补 —— 条目本身是幂等的。
      // `purgeHostMetadata` 不抛错：拿不到的宿主服务会作为 warning 返回。非空就说明
      // 有几项没清掉（最典型的是「启动清扫跑在宿主注册服务之前」）→ 保留条目重试。
      let metadataLeftBehind = false
      let leftover = []
      try {
        const warnings = await purgeHostMetadata(ctx, manifest)
        leftover = Array.isArray(warnings) ? warnings : []
        metadataLeftBehind = leftover.length > 0
      } catch (error) {
        metadataLeftBehind = true
        leftover = [String((error && error.message) || error)]
      }
      // 上限 3 次：永久的「本宿主没有该服务」不该把这个已删会话的条目永久挂在回收站里。
      // metaAttempts 是磁盘上的不可信字段：数字字符串/畸形值先归一化，避免字符串拼接
      // （'0' + 1 = '01'）让计数永远到不了上限。
      const attempts = normalizeMetaAttempts(manifest.metaAttempts)
      if (metadataLeftBehind && attempts + 1 >= 3) {
        console.warn(
          '[message-ops] deferred purge: host metadata could not be cleaned after ' +
            (attempts + 1) +
            ' attempts; dropping the trash entry anyway. Left behind: ' +
            leftover.join('; ') +
            ' (' +
            name.name +
            ')',
        )
        metadataLeftBehind = false
      }
      if (metadataLeftBehind) {
        try {
          const retry = { ...manifest, purgePending: true, metaPending: true, metaAttempts: attempts + 1 }
          writeManifest(path.join(root, name.name), retry)
        } catch {
          /* 清单都写不进去就只剩文件删除，下次启动仍会尝试 */
        }
        retryNeeded.add(name.name)
        continue
      }
      fs.rmSync(path.join(root, name.name), { recursive: true, force: true })
      swept.push(name.name)
    } catch (error) {
      console.warn('[message-ops] deferred purge failed:', name.name, String((error && error.message) || error))
    }
  }
  return { swept, retryNeeded: retryNeeded.size > 0 }
}

/**
 * 归一化清单里的 metaAttempts：只接受非负安全整数或十进制数字字符串，
 * 其余（负值/小数/乱码/NaN）一律按 0 处理，保证重试计数始终是数字且单调递增。
 * @param {unknown} value 清单里的 metaAttempts
 * @returns {number} 非负安全整数
 */
function normalizeMetaAttempts(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : 0
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
  }
  return 0
}

/**
 * 清单形状损坏（**可解析的 JSON，但字段不合法**）的统一错误。
 *
 * 0.57.0（error-surface）：旧实现对这类清单抛 500 —— 响应被脱敏成
 * 「internal error (details in the dsh server log)」。而**清单不可解析**的分支
 * 早就是 409 + 「purge it by id instead of restoring」：同一原因（回收站清单损坏）
 * 两种码、两种文案，其中 500 那条完全没有下一步。这里统一成 409 + 可操作出口。
 * @param {string} reason 哪个字段坏了（已脱敏，不含路径）
 * @param {'restore'|'purge'} action 调用方在做什么（决定出口措辞）
 * @returns {OpsError} status=409
 */
function corruptManifestError(reason, action) {
  if (action === 'purge') {
    return new OpsError(
      `trash entry is corrupt (${reason}); its session files cannot be located, so purge refuses to guess — ` +
        'delete this entry directory under the dsh trash directory manually, then handle that session from the host',
      409,
    )
  }
  return new OpsError(`trash entry is corrupt (${reason}); purge it by id instead of restoring`, 409)
}

/**
 * 从清单解析恢复目标（sessions/<slug>/<id>）。
 * @param {object} manifest 回收站清单
 * @param {'restore'|'purge'} [action] 调用方在做什么（损坏文案的出口不同）
 * @returns {{rel: string, target: string}} 目标相对/绝对路径
 * @throws {OpsError} 409 = 清单形状损坏
 */
function restoreTarget(manifest, action = 'restore') {
  const problem = manifestTargetProblem(manifest)
  if (problem) throw corruptManifestError(problem, action)
  const parts = manifest.dirs[0].rel.split(/[\\/]+/)
  const root = path.resolve(sessionsRoot())
  const target = path.join(root, ...parts)
  return { rel: path.join(...parts), target }
}

/**
 * 检查 sessions 根下的目标路径不会沿 symlink 逃逸到根外：根与父级分量必须是
 * 真实目录（或尚不存在，由 moveDir 新建），目标本身存在时必须是真实目录。
 * @param {string} target sessions 根内的绝对路径（来自已校验的清单）
 * @returns {string|null} 问题原因（不含路径）；安全时 null
 */
function sessionsPathEscapeProblem(target) {
  const root = path.resolve(sessionsRoot())
  const rel = path.relative(root, target)
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return 'the target path escapes the sessions root'
  }
  let rootStat
  try {
    rootStat = fs.lstatSync(root)
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    return 'the sessions directory layout could not be verified'
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return 'the sessions directory is not a real directory'
  const parts = rel.split(path.sep)
  let current = root
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part)
    let st
    try {
      st = fs.lstatSync(current)
    } catch (error) {
      if (error && error.code === 'ENOENT') return null
      return 'the sessions directory layout could not be verified'
    }
    if (!st.isDirectory() || st.isSymbolicLink()) return 'the sessions directory path contains a symbolic link or non-directory'
  }
  let targetStat
  try {
    targetStat = fs.lstatSync(target)
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    return 'the session directory layout could not be verified'
  }
  if (targetStat.isSymbolicLink()) return 'the session directory path is a symbolic link'
  if (!targetStat.isDirectory()) return 'the session directory path is not a directory'
  return null
}

/**
 * pending-move 条目要删除的会话目录：
 *   · 清单 dirs 合法 → 只删清单指向的那一个目录；
 *   · 旧版清单省略 dirs（恢复只需 unarchive）→ 按合法 sessionId 从 sessions 根定位，
 *     多目录仍按歧义拒绝（不猜），找不到则没有需要删的文件；
 *   · 其它畸形形状 → 维持原 corrupt 409（不根据不可信字段删文件）。
 * @param {object} manifest 回收站清单
 * @returns {string[]} 绝对会话目录列表
 */
function pendingMovePurgeTargets(manifest) {
  let targets
  if (manifestTargetProblem(manifest) === null) {
    targets = [restoreTarget(manifest, 'purge').target]
  } else if (manifest && manifest.dirs === undefined && manifest.state === 'pending-move' && isSessionId(manifest.sessionId)) {
    const dirs = findAllSessionDirs(manifest.sessionId)
    if (dirs.length > 1) throw ambiguousSessionError(dirs.length)
    targets = dirs.map(dir => dir.dir)
  } else {
    // 走到 restoreTarget 的 corrupt 分支（保留既有文案/状态码）。
    restoreTarget(manifest, 'purge')
    return []
  }
  for (const target of targets) {
    const problem = sessionsPathEscapeProblem(target)
    if (problem) {
      throw new OpsError(
        `session files could not be removed: ${problem}; refusing to touch anything outside the sessions root — ` +
          'remove or rename the linked entry under the dsh data directory, then retry',
        409,
      )
    }
  }
  return targets
}

/** 会话日志文件名（与 `session-file.findSessionDirs` 的探测序列同源）。 */
const SESSION_LOG_NAMES = ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.jsonl.zstd']

/**
 * 损坏/畸形条目里尽量恢复 sessionId 与 workspaceIds（用于清理宿主元数据）。
 * 来源优先级：可解析清单里的合法 sessionId → 载荷目录/日志 header → 清单 dirs 末段。
 * 只读取，不修改任何文件。
 * @param {string} trashId 回收站条目名
 * @returns {{sessionId: string|null, workspaceIds: string[], title: string|null}}
 */
function recoverCorruptEntryInfo(trashId) {
  const entryRoot = path.join(trashRoot(), trashId)
  let sessionId = null
  let workspaceIds = []
  let title = null
  let manifestDirSessionId = null
  let state = null
  let problem = null
  if (!isRealDirectory(entryRoot)) return { sessionId, workspaceIds, title, state, problem }
  try {
    const manifestPath = path.join(entryRoot, 'manifest.json')
    const manifestStat = fs.lstatSync(manifestPath)
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) throw new Error('manifest is not a regular file')
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed.state === 'string' && parsed.state) state = parsed.state
      if (isSessionId(parsed.sessionId)) sessionId = parsed.sessionId
      if (Array.isArray(parsed.workspaceIds)) {
        workspaceIds = parsed.workspaceIds.filter(id => typeof id === 'string' && id !== '')
      }
      if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim()
      if (Array.isArray(parsed.dirs) && parsed.dirs.length === 1) {
        const raw = parsed.dirs[0] && parsed.dirs[0].rel
        if (typeof raw === 'string') {
          const parts = raw.split(/[\\/]+/)
          const candidate = parts[parts.length - 1]
          if (isSessionId(candidate)) manifestDirSessionId = candidate
        }
      }
      if (state === 'pending-move') problem = manifestTargetProblem(parsed)
    }
  } catch {
    /* 清单不可读：继续尝试载荷 */
  }
  if (!sessionId) {
    const dataRoot = path.join(entryRoot, 'data')
    let pathCandidate = null
    let headerCandidate = null
    let slugs = []
    try {
      slugs = isRealDirectory(dataRoot) ? fs.readdirSync(dataRoot, { withFileTypes: true }) : []
    } catch {
      /* 没有载荷目录 */
    }
    for (const slug of slugs) {
      if (!slug.isDirectory() || slug.isSymbolicLink()) continue
      const slugDir = path.join(dataRoot, slug.name)
      if (!isRealDirectory(slugDir)) continue
      let entries = []
      try {
        entries = fs.readdirSync(slugDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        if (!pathCandidate && isSessionId(entry.name)) pathCandidate = entry.name
        if (headerCandidate) continue
        const sessionDir = path.join(slugDir, entry.name)
        for (const logName of SESSION_LOG_NAMES) {
          const logPath = path.join(sessionDir, logName)
          try {
            const st = fs.lstatSync(logPath)
            if (!st.isFile() || st.isSymbolicLink()) continue
            const header = readSessionHeader(logPath)
            if (header && isSessionId(header.id)) {
              headerCandidate = header.id
              break
            }
          } catch {
            /* 探测下一个日志文件名 */
          }
        }
      }
    }
    sessionId = headerCandidate || pathCandidate || manifestDirSessionId
  }
  return { sessionId, workspaceIds, title, state, problem }
}

/**
 * 删除一个损坏条目并尽量清理宿主元数据（调用方已持有或不需要会话锁）。
 * @param {object} ctx 插件上下文
 * @param {string} trashId 回收站条目名
 * @param {{sessionId:string|null, workspaceIds:string[]}} info 恢复出的条目信息
 * @returns {Promise<{ok:true, trashId:string, corrupt:true, warnings?:string[]}>}
 */
async function purgeCorruptEntryUnderLock(ctx, trashId, info) {
  const entryRoot = path.join(trashRoot(), trashId)
  if (info && info.state === 'pending-move') {
    throw new OpsError(
      `trash entry is corrupt (${info.problem || 'unreadable manifest'}); this pending-move entry's session files were never moved into the trash, ` +
        'so purge refuses to guess and left the entry and the session files in place — fix or remove the manifest, or delete the session from the host, then retry',
      409,
    )
  }
  const warnings = []
  if (!isRealDirectory(path.join(entryRoot, 'data'))) {
    const message =
      'no session payload was stored inside this corrupt trash entry (it may be a pending-move entry); any session files under the sessions directory were left in place'
    warnings.push(message)
    console.warn('[message-ops] corrupt trash entry purged without a payload:', trashId, message)
  }
  try {
    fs.rmSync(entryRoot, { recursive: true, force: true })
  } catch (error) {
    throw storageError('purge trash entry', 'the trash entry', error)
  }
  if (info && info.sessionId) {
    try {
      const metaWarnings = await purgeHostMetadata(ctx, {
        sessionId: info.sessionId,
        workspaceIds: Array.isArray(info.workspaceIds) ? info.workspaceIds : [],
      })
      if (Array.isArray(metaWarnings)) warnings.push(...sanitizePublicWarnings(metaWarnings, 'corrupt trash purge'))
    } catch (error) {
      warnings.push(publicWarningOf('host metadata', error, 'corrupt trash purge'))
    }
  } else {
    warnings.push('sessionId could not be recovered from the corrupt trash entry; host metadata was left in place')
  }
  const publicWarnings = warnings.map(w => sanitizePublicWarning(w, 'corrupt trash purge'))
  if (publicWarnings.length > 0) {
    console.warn('[message-ops] corrupt trash entry purged with warnings:', trashId, publicWarnings.join('; '))
  }
  return { ok: true, trashId, corrupt: true, ...(publicWarnings.length > 0 ? { warnings: publicWarnings } : {}) }
}

/**
 * 按 id 清理损坏条目：恢复出的合法 sessionId 用于串行锁 + 清宿主元数据；
 * 恢复不出 sessionId 时不调用 `withSessionLock(undefined)`，直接按目录名清理。
 * @param {object} ctx 插件上下文
 * @param {string} trashId 回收站条目名
 * @param {{signal?: AbortSignal, timeoutMs?: number, force?: boolean}} [opts] 会话锁选项
 * @returns {Promise<object>} 清理结果
 */
async function purgeCorruptEntry(ctx, trashId, opts) {
  const info = recoverCorruptEntryInfo(trashId)
  if (!info.sessionId) return await purgeCorruptEntryUnderLock(ctx, trashId, info)
  return await withSessionLock(
    info.sessionId,
    async () => {
      let fresh
      try {
        fresh = readManifestEntry(trashId)
      } catch (error) {
        if (error instanceof OpsError && error.status === 404) throw error
        fresh = { corrupt: true }
      }
      if (!fresh.corrupt) {
        return await purgeTrashUnderLock(ctx, trashId, fresh.manifest, { force: Boolean(opts && opts.force === true) })
      }
      return await purgeCorruptEntryUnderLock(ctx, trashId, recoverCorruptEntryInfo(trashId))
    },
    opts,
  )
}

/**
 * 载荷不可恢复时的统一错误（与清单损坏同族：409 + 出口「purge by id」）。
 *
 * 为什么不是 404/500：条目**在**回收站里（列表仍可见），坏的只是它的载荷或清单；
 * 404 会让客户端把「条目还在、数据丢了」读成「条目不存在」并隐藏唯一的手工恢复
 * 入口；500 会被路由层脱敏成「internal error」，用户既不知道是载荷丢了，也不知道
 * 还能 purge。文案必须说清：条目保留、文件可手工补回、或按 id 永久清理。
 * @param {string} reason 载荷哪个部分不可用（已脱敏，不含路径）
 * @returns {OpsError} status=409
 */
function corruptPayloadError(reason) {
  return new OpsError(
    `trash entry is corrupt (${reason}); the entry was kept so its files can be recovered manually — ` +
      'put the session log back under the trash entry and retry, or purge the entry by id instead of restoring',
    409,
  )
}

/**
 * 恢复前校验回收站载荷仍是**这条会话**的目录（0.61.0）。
 *
 * 删除是移动而不是复制：唯一的副本在 `trash/<trashId>/data/<slug>/<id>/`。手工
 * 改动/损坏载荷后（整份 data 被移走、目录被清空、日志换成别的会话）旧实现直接
 * 搬回 sessions/ 并清掉清单 —— 返回 200 却留下一个没有日志、宿主打不开的会话目录，
 * 用户既看不到会话也无法再重试（实测把载荷目录清空 → restore 200、清单被删）。
 *
 * 判定分三层，互不误伤：
 *  1. 载荷目录必须在（`restoreTrashUnderLock` 已用 lstat 判过「是目录」）；
 *  2. 目录里必须有一个会话日志文件 —— 没有就是「文件被移走」，恢复成功只会留下
 *     空壳，明确 409 并保留条目；
 *  3. 日志 header **可读**时其 id 必须与清单 sessionId 同会话（防手工互换）。header
 *     读不出来时**不拒绝**：损坏的日志也应该允许搬回（字节已保留，读侧对坏日志本就
 *     有 409 + 修复指引），否则「删掉一个坏会话后想找回文件」反而被永久堵死。
 * @param {string} source 载荷目录（`.../data/<slug>/<id>`）
 * @param {string} sessionId 清单里的会话 id
 * @returns {void}
 * @throws {OpsError} 409 载荷缺日志/日志属于别的会话；403/507 存储权限/磁盘问题
 */
function assertRestorablePayload(source, sessionId) {
  let names
  try {
    names = fs.readdirSync(source)
  } catch (error) {
    if (error && (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'EROFS')) {
      throw storageError('restore session from trash', 'the trash payload', error)
    }
    if (error && (error.code === 'ENOSPC' || error.code === 'EDQUOT')) throw storageError('restore session from trash', 'the trash payload', error)
    throw corruptPayloadError('its payload directory is unreadable')
  }
  const logName = SESSION_LOG_NAMES.find(name => {
    try {
      const st = fs.lstatSync(path.join(source, name))
      return st.isFile() && !st.isSymbolicLink()
    } catch {
      return false
    }
  })
  if (!logName) throw corruptPayloadError('its payload has no session log file')
  let header
  try {
    header = readSessionHeader(path.join(source, logName))
  } catch {
    // 坏日志不拒绝：删除坏会话后仍要能把文件搬回去修（读侧对坏日志有 409 + 指引）。
    return
  }
  const headerId = header && typeof header.id === 'string' ? header.id : ''
  if (!headerId || !sessionIdVariants(headerId).includes(sessionId)) throw corruptPayloadError('its session log belongs to a different session')
}

/**
 * Restore one trash entry.
 * @param {object} ctx 插件上下文
 * @param {string} trashId 回收站条目名
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [opts] 排队超时/断连信号（透传给会话锁）
 * @returns {Promise<object>} 恢复结果
 */
export async function restoreTrash(ctx, trashId, opts) {
  const peek = readManifestEntry(trashId)
  // D10：清单损坏时恢复无从下手，但必须给明确出口（旧实现是 500「corrupt trash manifest」）。
  if (peek.corrupt) throw corruptManifestError(peek.reason || 'unreadable manifest', 'restore')
  // 先读清单只为拿到 sessionId 参与会话锁；**真正执行的清单必须在锁内重读** ——
  // 0.52.1（disk-audit）：锁外快照可能落后（delete 正把 state=moving 推进到 trashed），
  // 用快照决策会在锁内动作时按旧状态做错事（实测：清单已变 moving 仍把目录搬回去）。
  return withSessionLock(peek.manifest.sessionId, () => {
    const fresh = readManifestEntry(trashId)
    if (fresh.corrupt) throw corruptManifestError(fresh.reason || 'unreadable manifest', 'restore')
    return restoreTrashUnderLock(ctx, trashId, fresh.manifest)
  }, opts)
}

async function restoreTrashUnderLock(ctx, trashId, peek) {
  const manifest = peek
  const root = path.join(trashRoot(), trashId)
  const registry = workspaceRegistry(ctx)

  // srv-audit D9：state=moving 是 delete 回滚失败的孤儿 —— 磁盘上可能只剩 trash 里的
  // 那份副本，manifest 的 dirs/metadata 也可能只写了一半。明确拒绝自动恢复（旧实现
  // 会把它当普通 trashed 搬回 sessions/，制造半个删除），交给人工恢复或显式 purge。
  if (manifest.state === 'moving') {
    throw new OpsError(
      'trash entry is an incomplete delete (state=moving); its only copy is kept for manual recovery — purge it explicitly instead of restoring',
      409,
    )
  }

  // 0.33.11：live 会话删除只做了 archive（文件没搬）→ 恢复 = 取消 archive + 恢复 pin。
  if (manifest.state === 'pending-move') {
    if (!registry) {
      // 0.39.4（srv-audit D5）：无 registry 时不能假装恢复成功 —— 会话仍在 archived，
      // 删掉清单会让用户再也无法重试。保留清单并明确报错。
      throw new OpsError('cannot cancel the archive: workspace service is unavailable; retry after the host reloads', 409)
    }
    // 0.56.0（0.2.3 真机回归）：pending-move 恢复后侧栏一度显示「未命名」——
    // 宿主在 archive 时把该会话的投影缓存行清掉了（标题就存在那一行），而
    // pending-move 分支原来只 unarchive、没把行放回来。清单里本来就存着
    // 删除时抓取的投影行，这里按同一份清单恢复（与非 live 的 archive 分支一致）。
    // 0.80.2：先 unarchive 成功、再恢复投影 —— unarchive 失败（409）时不能
    // 留下「投影行已回、会话仍归档」的幽灵状态。
    const warnings = []
    await unarchiveByVariant(registry, manifest.sessionId)
    if (manifest.pinned) {
      try {
        await registry.pinSession(manifest.archivedVariant || manifest.sessionId)
      } catch {
        /* pin 恢复失败不影响取消归档 */
      }
    }
    await restoreProjection(ctx, manifest.sessionId, manifest, warnings)
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
    return {
      ok: true,
      trashId,
      sessionId: manifest.sessionId,
      title: manifest.title || null,
      ...(warnings.length ? { warnings: sanitizePublicWarnings(warnings, 'session restore') } : {}),
    }
  }

  const { rel, target } = restoreTarget(manifest)
  const relParts = rel.split(/[\\/]+/)
  const escapeProblem = sessionsPathEscapeProblem(target)
  if (escapeProblem) {
    throw new OpsError(
      `restore refused: ${escapeProblem}; remove or rename the linked entry under the dsh data directory, then retry`,
      409,
    )
  }
  let payloadChain = path.join(root, 'data')
  try {
    const firstStat = fs.lstatSync(payloadChain)
    if (!firstStat.isDirectory() || firstStat.isSymbolicLink()) {
      throw corruptPayloadError('its payload path contains a symbolic link')
    }
  } catch (error) {
    if (error instanceof OpsError) throw error
    throw corruptPayloadError('its payload directory is missing')
  }
  for (const part of relParts.slice(0, -1)) {
    payloadChain = path.join(payloadChain, part)
    let st
    try {
      st = fs.lstatSync(payloadChain)
    } catch {
      throw corruptPayloadError('its payload directory is missing')
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw corruptPayloadError('its payload path contains a symbolic link')
  }
  let existingTarget
  try {
    existingTarget = fs.lstatSync(target)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      throw error instanceof OpsError ? error : storageError('restore session from trash', 'the session directory', error, { logUnchanged: false })
    }
  }
  if (existingTarget) {
    throw new OpsError(
      'session directory already exists; refusing to overwrite — move or rename the existing directory, then retry the restore',
      409,
    )
  }

  const source = path.join(root, 'data', rel)
  let sourceStat
  try {
    sourceStat = fs.lstatSync(source)
  } catch {
    throw corruptPayloadError('its payload directory is missing')
  }
  if (!sourceStat.isDirectory()) throw corruptPayloadError('its payload is not a directory')
  assertRestorablePayload(source, manifest.sessionId)

  // 0.80.2：archive 模式必须真正取消归档才算恢复成功。registry 缺失时像
  // pending-move 一样 409 并保持文件/清单原样（旧实现在这里静默跳过 unarchive，
  // 搬回文件、恢复投影、删掉清单并返回 200，会话仍隐藏在 archived 集合里）。
  if (manifest.mode === 'archive' && !registry) {
    throw new OpsError('cannot cancel the archive: workspace service is unavailable; retry after the host reloads', 409)
  }

  const warnings = []
  try {
    moveDir(source, target)
    if (!fs.existsSync(target)) throw new OpsError('restore move failed', 500)
    if (manifest.mode === 'archive') {
      // archive 模式：membership 未被剥掉，只需恢复投影行 + 取消归档（+ pin）。
      // 0.80.2：unarchive 成功后才恢复投影行；unarchive 失败时 catch 回滚目录，
      // 不能提前留下幽灵投影。
      await unarchiveByVariant(registry, manifest.sessionId)
      if (manifest.pinned) {
        try {
          await registry.pinSession(manifest.archivedVariant || manifest.sessionId)
        } catch {
          /* pin 恢复失败不影响取消归档 */
        }
      }
      await restoreProjection(ctx, manifest.sessionId, manifest, warnings)
    } else {
      await restoreMetadata(ctx, manifest.sessionId, manifest, warnings)
    }
  } catch (err) {
    try {
      if (fs.existsSync(target) && !fs.existsSync(source)) moveDir(target, source)
    } catch {
      /* leave both for manual recovery */
    }
    throw err instanceof OpsError ? err : storageError('restore session from trash', 'the session directory', err, { logUnchanged: false })
  }

  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch (error) {
    // 数据已回到 sessions/，残留条目只是清单+空目录：留着会让再次 restore 撞
    // 「session directory already exists」。删不掉也至少把原因回给调用方。
    noteMetaFailure(warnings, 'trash entry cleanup', error)
  }
  return {
    ok: true,
    trashId,
    sessionId: manifest.sessionId,
    title: manifest.title || null,
    ...(warnings.length ? { warnings: sanitizePublicWarnings(warnings, 'session restore') } : {}),
  }
}

/**
 * Permanently delete one trash entry.
 * @param {object} ctx 插件上下文
 * @param {string} trashId 回收站条目名
 * @param {{signal?: AbortSignal, timeoutMs?: number, force?: boolean}} [opts] 排队超时/断连信号
 *   （透传给会话锁）+ `force`：宿主仍加载着会话时是否立即删整个会话目录
 * @returns {Promise<object>} 清理结果（`deferred:true` = 只标记、等宿主重启；
 *   `forced:true` = 本次越过宿主占用直接删掉）
 */
export async function purgeTrash(ctx, trashId, opts) {
  assertTrashId(trashId)
  const peek = readManifestEntry(trashId)
  // D10：清单损坏时 sessionId 不可知（也就不可能再有会话锁）；按目录名删除是唯一能让
  // 损坏条目退出回收站的方式（旧实现读清单 500，条目永远清不掉）。
  if (peek.corrupt) {
    return await purgeCorruptEntry(ctx, trashId, opts)
  }
  // 同 restoreTrash：锁外快照只用于拿 sessionId，执行用锁内重读的清单。
  return withSessionLock(peek.manifest.sessionId, () => {
    const fresh = readManifestEntry(trashId)
    if (fresh.corrupt) {
      return purgeCorruptEntryUnderLock(ctx, trashId, recoverCorruptEntryInfo(trashId))
    }
    return purgeTrashUnderLock(ctx, trashId, fresh.manifest, {
      force: Boolean(opts && opts.force === true),
    })
  }, opts)
}

async function purgeTrashUnderLock(ctx, trashId, peek, opts = {}) {
  const root = path.join(trashRoot(), trashId)
  if (!fs.existsSync(root)) throw new OpsError('trash entry not found', 404)
  const manifest = peek
  if (manifest.state === 'pending-move') {
    // 文件从未搬走：live 时默认不删（宿主每批追加都按路径 `open(path,'a')`，删文件
    // 会在旧路径重新长出一个无 header 的半截日志）。两条出口：
    //   · 默认 → 记 purgePending，宿主下次启动（apply 期 sweep）自动完成；
    //   · force（0.64.0）→ 用户显式要求「现在就删」：删**整个会话目录**（父目录
    //     消失后，宿主下一次 open 得到 ENOENT 而不是新建文件），并清宿主元数据。
    //     代价：仍开着该会话的标签页再发送会写入失败（UI 已二次确认告知）。
    if (liveSessionId(ctx, manifest.sessionId) !== null && opts.force !== true) {
      manifest.purgePending = true
      manifest.purgePendingAt = Date.now()
      try {
        writeManifest(root, manifest)
      } catch (error) {
        throw storageError('mark trash entry for deferred purge', 'the trash entry', error)
      }
      return {
        ok: true,
        trashId,
        deferred: true,
        reason: 'session is still loaded in the host; its files are removed when the host next starts',
      }
    }
    if (opts.force === true && liveSessionId(ctx, manifest.sessionId) !== null && agentRunning(ctx, manifest.sessionId)) {
      // 强制删除不能与正在跑的回合抢文件：运行中的写会让宿主每批 append 命中一个
      // 正在被我们删的目录。先停下来，再强制。
      throw new OpsError('session is running; stop it before forcing deletion', 409)
    }
    let targets
    try {
      targets = pendingMovePurgeTargets(manifest)
    } catch (error) {
      if (error instanceof OpsError) throw error
      throw storageError('purge session files', 'the session files', error)
    }
    try {
      for (const target of targets) fs.rmSync(target, { recursive: true, force: true })
    } catch (error) {
      throw storageError('purge session files', 'the session files', error)
    }
  }
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch (error) {
    throw storageError('purge trash entry', 'the trash entry', error)
  }
  // 0.55.0：会话文件已永久删除，再清宿主自有元数据（投影行 / 工作区成员 /
  // archive·pin 集合）。best-effort：失败只回报 warnings，不阻断 purge
  // —— 文件是权威，元数据清不掉最多是宿主侧残留，UI 已不可见。
  const rawWarnings = await purgeHostMetadata(ctx, manifest)
  const warnings = sanitizePublicWarnings(rawWarnings, 'trash purge')
  const forced = opts.force === true && manifest.state === 'pending-move'
  return { ok: true, trashId, ...(forced ? { forced: true } : {}), ...(warnings.length ? { warnings } : {}) }
}

/** 一键清空：单次最多处理的条目数（再大就不是「清理」而是「迁移」）。 */
export const MAX_PURGE_ALL = 500

/**
 * 一键清空回收站（0.68.0）。
 *
 * 逐条复用 `purgeTrash`（各自持会话锁），**部分成功**：单条失败只记入 `failed`
 * 并继续下一条 —— 一条 ENOSPC 不该让其余 499 条也清不掉。三类结果分开返回，
 * 因为它们的用户语义务不同：
 *   · `purged`   —— 已经真删了；
 *   · `deferred` —— 会话仍被宿主加载，已标记 `purgePending`，宿主下次启动时清理；
 *   · `forced`   —— 用户显式要求强删（live 会话连目录一起删）；
 *   · `failed`   —— 逐条的失败原因（运行中的会话 409 也在这里，不中断整批）。
 *
 * @param {object} ctx 插件 ctx
 * @param {{force?: boolean, confirm?: boolean, signal?: AbortSignal}} [opts] `confirm` 必须为 true
 * @returns {Promise<{ok: true, total: number, purged: string[], deferred: string[], forced: string[], failed: object[]}>}
 */
export async function purgeAllTrash(ctx, opts = {}) {
  // 清空是不可逆动作：与单条 purge 的「二次点击」等价的服务端防线，必须有显式确认字段。
  if (opts.confirm !== true) throw new OpsError('invalid confirm (true is required to empty the trash)', 400)
  const entries = await listTrash(ctx)
  if (entries.length > MAX_PURGE_ALL) {
    throw new OpsError(`too many trash entries (${entries.length}); empty at most ${MAX_PURGE_ALL} at a time`, 413)
  }
  const purged = []
  const deferred = []
  const forced = []
  const failed = []
  for (const entry of entries) {
    try {
      const out = await purgeTrash(ctx, entry.trashId, { force: opts.force === true, signal: opts.signal })
      if (out.forced === true) forced.push(entry.trashId)
      else if (out.deferred === true) deferred.push(entry.trashId)
      else purged.push(entry.trashId)
    } catch (error) {
      const status = errorStatusOf(error)
      const pub = publicErrorOf(error, status, 'purge-all item')
      failed.push({
        trashId: entry.trashId,
        status,
        error: pub.error,
      })
    }
  }
  return { ok: true, total: entries.length, purged, deferred, forced, failed }
}

/**
 * 批量还原回收站条目（0.68.1）。
 *
 * 用例：级联删除了一个父会话，回收站里是「父 + 若干 `cascadeOf` 指向父的子会话」。
 * 逐条恢复时要**先父后子**（子会话恢复回 sessions 目录不依赖父，但 UI 上先父后子
 * 的语义更符合直觉，且父恢复后侧栏行会立刻出现）；每组内部按「根在前、后代在后」排序。
 *
 * 与 purge-all 一致：逐条执行、**部分成功**，单条失败只记进 `failed` 并继续。
 * @param {object} ctx 插件 ctx
 * @param {{trashIds: string[], signal?: AbortSignal}} body 要恢复的条目
 * @returns {Promise<{ok: true, restored: string[], failed: object[]}>}
 */
export async function restoreTrashBatch(ctx, body, opts = {}) {
  const raw = body && body.trashIds
  if (!Array.isArray(raw) || raw.length === 0) throw new OpsError('invalid trashIds (non-empty array expected)', 400)
  if (raw.length > MAX_PURGE_ALL) throw new OpsError(`too many trash entries (at most ${MAX_PURGE_ALL})`, 413)
  const ids = []
  const seen = new Set()
  for (const id of raw) {
    if (typeof id !== 'string' || !TRASH_ID_RE.test(id)) throw new OpsError('invalid trashId in trashIds', 400)
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  // 排序：根（无 cascadeOf）在前；同一父的后代之间保持请求顺序（深先由客户端保证）。
  // ⚠️ 读清单必须**吞掉** 404：不存在的条目要落到下面的逐条 try/catch 里记进 `failed`，
  // 不能因为它在比较函数里被读到就让整批抛错（实测会把一条坏 id 变成整批失败）。
  const rankOf = trashId => {
    let entry
    try {
      entry = readManifestEntry(trashId)
    } catch {
      return 0
    }
    return entry && !entry.corrupt && entry.manifest && entry.manifest.cascadeOf ? 1 : 0
  }
  const ordered = ids.slice().sort((a, b) => rankOf(a) - rankOf(b))
  const restored = []
  const failed = []
  for (const trashId of ordered) {
    try {
      await restoreTrash(ctx, trashId, opts)
      restored.push(trashId)
    } catch (error) {
      const status = errorStatusOf(error)
      const pub = publicErrorOf(error, status, 'restore-batch item')
      failed.push({
        trashId,
        status,
        error: pub.error,
      })
    }
  }
  return { ok: true, restored, failed }
}

/**
 * 把 live 会话从宿主**内存 store** 里摘掉（0.70.0，永久删除的前置步骤）。
 *
 * 为什么必须摘：宿主对一个已 enter 的会话持有内存条目（`SessionStore.store`），
 * 它后续的 append/dispose-retire 会按**路径**重新 `mkdir` + 建日志 —— 只删磁盘
 * 目录不摘内存，就会出现「删掉又长回来一个空会话」或「删掉后宿主写坏一个无 header
 * 的半截日志」。摘掉之后宿主不再持有它，删文件才是终态，**不需要重启**。
 *
 * ⚠️ 已知受控例外：0.2.3 里 `SessionStore.store` 与 `detachEntered` 都是 TypeScript
 * `private`（TS 擦除后运行时可调用）。这是本仓库唯一依赖私有成员的地方，因为宿主
 * **没有**公开的「移除会话」原语（官方语义是 archived but never deleted）。因此：
 *   · 全部 feature-detect + try/catch；
 *   · 拿不到就返回 `{detached:false}`，由调用方**降级**为「移入回收站 + 重启清理」，
 *     绝不假装删成功；
 *   · README「已知限制」与 docs/verification 都记录了这一条。
 *
 * @param {object} ctx 插件上下文
 * @param {string} sessionId 会话 id（两种拼写都会试）
 * @returns {{detached: boolean, via: 'detachEntered'|'store.delete'|null}}
 *   `via` 说明用的是哪条原语（排障与报告用）
 */
export function detachLiveSession(ctx, sessionId) {
  const sessions = serviceOf(ctx, 'sessions')
  if (!sessions) return { detached: false, via: null }
  const store = sessions.store
  if (!store || typeof store.get !== 'function') return { detached: false, via: null }
  for (const variant of sessionIdVariants(sessionId)) {
    let entry
    try {
      entry = store.get(variant)
    } catch {
      continue
    }
    if (entry === undefined || entry === null) continue
    // 优先官方内部使用的同一方法（它会清理 attachments 并广播 session/disposed）。
    if (typeof sessions.detachEntered === 'function') {
      try {
        sessions.detachEntered(entry)
        return { detached: true, via: 'detachEntered' }
      } catch {
        /* 退到直接删 store 条目 */
      }
    }
    if (typeof store.delete === 'function') {
      try {
        store.delete(variant)
        try {
          if (sessions.attachments && typeof sessions.attachments.delete === 'function' && entry.session) {
            sessions.attachments.delete(entry.session)
          }
        } catch {
          /* attachments 是 WeakMap 包装，删失败不影响 store 已摘除 */
        }
        return { detached: true, via: 'store.delete' }
      } catch {
        /* 保持未摘除，调用方降级 */
      }
    }
  }
  return { detached: false, via: null }
}

/**
 * **永久删除**一个会话（0.70.0）：不进回收站、当场彻底删掉、live 也无需重启。
 *
 * 链路照 `dsh-plugin-session-delete` 的 `deleteSessionCore`（我们只借鉴顺序，代码自写）：
 *   ① 会话锁 → ② 标题校验 → ③ 运行中则拒绝 → ④ flush live → ⑤ 摘除 live
 *   → ⑥ 删目录（两种拼写）→ ⑦ 清投影行 → ⑧ 重扫两轮（dispose 可能重建）
 *   → ⑨ 仍有残留 → 500 列路径 → ⑩ 最后清工作区记账 → ⑪ 全都没动到 → 404
 *
 * 与 `deleteSessionToTrash` 的区别：**没有回收站条目、没有 archive 墓碑、不可恢复**。
 * 复用同一把会话锁、同一套错误映射、同一份元数据清理实现。
 *
 * @param {object} ctx 插件上下文
 * @param {string} sessionId 会话 id
 * @param {string} confirmTitle 客户端回传的期望标题（陈旧目标保护，与回收站删除同源）
 * @param {{signal?: AbortSignal}} [opts] 断连信号
 * @returns {Promise<{ok:true, mode:'purge', sessionId:string, title:string|null,
 *   detached:boolean, detachVia:string|null, dirsRemoved:number,
 *   projRemoved:boolean, workspaceRemoved:boolean,
 *   degraded?:'detach-unavailable', warnings?:string[]}>}
 */
export async function purgeSessionDirect(ctx, sessionId, confirmTitle, opts) {
  if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId', 400)
  // 0.78.0：永久删除与回收站删除同样默认级联子代理后代。子会话先删（深先），
  // 子会话无法摘除（宿主仍加载着它）时中止，避免留下孤儿。
  // 0.80.2：删任何子代理前先预检根（live 摘除能力 / 目录可删 / 标题）与全部子代理，
  // 根会降级或不可删时子代理零改动。
  const cascade = !(opts && opts.cascade === false) && !(opts && opts.cascadeOf)
  return withSessionLock(
    sessionId,
    async () => {
      // 与回收站删除相同：先校验根会话，再级联处理子代理。
      const rootDirs = findAllSessionDirs(sessionId)
      const rootRunning = agentRunning(ctx, sessionId)
      if (rootDirs.length === 0 && !rootRunning && liveSessionId(ctx, sessionId) === null) {
        throw new OpsError('session not found', 404)
      }
      if (rootDirs.length > 1) throw ambiguousSessionError(rootDirs.length)
      if (rootRunning) throw new OpsError('session is running; stop it first', 409)
      const skipTitleCheck = !!(opts && opts.skipTitleCheck === true)
      if (!skipTitleCheck) {
        const { confirmTitle: expected } = await resolvePurgeConfirmation(ctx, sessionId, rootDirs)
        if (String(confirmTitle == null ? '' : confirmTitle).trim() !== expected) {
          throw new OpsError(`title mismatch: type "${expected}" to delete`, 400)
        }
      }
      const lineage = cascade ? cascadeDescendantsOf(sessionId) : null
      if (lineage && lineage.truncated) {
        throw new OpsError(
          'session lineage scan was truncated (more than 5000 sessions or nesting deeper than 64); refusing to delete because hidden subagent sessions could be left orphaned — verify the session subtree is complete, then retry',
          409,
        )
      }
      const descendants = lineage ? lineage.descendants : []
      for (const childId of descendants) {
        if (agentRunning(ctx, childId)) {
          throw new OpsError(`subagent session ${childId} is running; stop it first`, 409)
        }
      }
      if (descendants.length > 0) {
        const preflight = await preflightCascadeRoot(ctx, sessionId, confirmTitle, { mode: 'purge', skipTitleCheck })
        if (preflight.degraded) {
          const out = await purgeSessionDirectUnderLock(ctx, sessionId, confirmTitle, opts)
          if (out && out.degraded) {
            const warnings = Array.isArray(out.warnings) ? out.warnings.slice() : []
            warnings.push(
              `subagent sessions were left untouched because the root session is loaded by the host and could not be detached: ${descendants.join(', ')}`,
            )
            return { ...out, warnings }
          }
          // 预检判定无法摘除、实际却完成了摘除（极窄竞态）：根已删，不能谎称级联成功。
          return {
            ...out,
            warnings: [
              ...(Array.isArray(out && out.warnings) ? out.warnings : []),
              `subagent sessions were not processed because the root purge finished in an unexpected state: ${descendants.join(', ')}`,
            ],
          }
        }
        preflightCascadeChildren(ctx, descendants, { mode: 'purge' })
      }
      const purgedChildren = []
      for (const childId of descendants) {
        let childOut
        try {
          childOut = await purgeSessionDirect(ctx, childId, '', {
            ...opts,
            cascade: false,
            cascadeOf: sessionId,
            skipTitleCheck: true,
          })
        } catch (error) {
          if (error && error.status === 404) continue
          throw appendErrorNote(error, purgedChildrenNote(purgedChildren))
        }
        if (childOut && childOut.degraded) {
          const suffix = purgedChildren.length > 0
            ? `previously purged subagent session(s) were permanently removed before the failure: ${purgedChildren.join(', ')}`
            : 'nothing was purged for this session'
          throw new OpsError(
            `subagent session ${childId} is still loaded by the host and could not be detached; ${suffix}`,
            409,
          )
        }
        purgedChildren.push(childId)
      }
      let out
      try {
        out = await purgeSessionDirectUnderLock(ctx, sessionId, confirmTitle, opts)
      } catch (error) {
        throw appendErrorNote(error, purgedChildrenNote(purgedChildren))
      }
      if (out && out.degraded && purgedChildren.length > 0) {
        const warnings = Array.isArray(out.warnings) ? out.warnings.slice() : []
        warnings.push(`subagent session(s) were permanently removed before the root purge degraded: ${purgedChildren.join(', ')}`)
        return { ...out, warnings, ...(descendants.length > 0 ? { cascaded: descendants } : {}) }
      }
      return descendants.length > 0 ? { ...out, cascaded: descendants } : out
    },
    opts,
  )
}

async function purgeSessionDirectUnderLock(ctx, sessionId, confirmTitle, opts) {
  const dirs = findAllSessionDirs(sessionId)
  const running = agentRunning(ctx, sessionId)
  // 目录不存在时不要立刻 404：live 会话可能还没落盘（宿主只在 flush 时建文件）。
  if (dirs.length === 0 && !running && liveSessionId(ctx, sessionId) === null) {
    throw new OpsError('session not found', 404)
  }
  if (dirs.length > 1) throw ambiguousSessionError(dirs.length)
  if (running) throw new OpsError('session is running; stop it first', 409)

  const skipTitleCheck = !!(opts && opts.skipTitleCheck === true)
  const { meta, title, confirmTitle: expected } = await resolvePurgeConfirmation(ctx, sessionId, dirs)
  if (!skipTitleCheck && String(confirmTitle == null ? '' : confirmTitle).trim() !== expected) {
    throw new OpsError(`title mismatch: type "${expected}" to delete`, 400)
  }

  const warnings = []
  const live = liveSessionId(ctx, sessionId)
  // ④ flush：把待写事件先落盘，后续 dispose 的尾部 flush 变成 no-op（否则它会在
  // 已删目录上重建日志 —— 参考实现 M12 注释里的「会话复活」就是这么来的）。
  if (live !== null) {
    const sessions = serviceOf(ctx, 'sessions')
    try {
      const session = sessions && typeof sessions.get === 'function' ? sessions.get(live) : null
      if (session && typeof sessions.flush === 'function') await sessions.flush(session)
    } catch (error) {
      noteMetaFailure(warnings, 'live flush before purge', error)
    }
  }
  // ⑤ 摘除 live 内存条目（拿不到就降级，不删文件）。
  let detached = false
  let detachVia = null
  if (live !== null) {
    const out = detachLiveSession(ctx, sessionId)
    detached = out.detached
    detachVia = out.via
    if (!detached) {
      return {
        ok: true,
        mode: 'purge',
        sessionId,
        title: title || null,
        detached: false,
        detachVia: null,
        dirsRemoved: 0,
        projRemoved: false,
        workspaceRemoved: false,
        degraded: 'detach-unavailable',
        warnings: [
          'this host does not expose a way to detach a loaded session, so its files were left in place: ' +
            'move the session to the trash instead and the host will finish the cleanup on its next start',
        ],
      }
    }
  }

  // ⑥ 删磁盘目录（两种拼写都删；findAllSessionDirs 已覆盖 variants）。
  let dirsRemoved = 0
  const removeDirs = () => {
    let removed = 0
    for (const dir of findAllSessionDirs(sessionId)) {
      try {
        fs.rmSync(dir.dir, { recursive: true, force: true })
        removed += 1
      } catch (error) {
        noteMetaFailure(warnings, 'session directory removal', error)
      }
    }
    return removed
  }
  dirsRemoved += removeDirs()

  // ⑦ 清投影行（工作区记账留到最后，见 ⑩）。
  const projRemoved = await stripProjectionOnly(ctx, sessionId, meta, warnings)

  // ⑧ 重扫两轮：dispose/retire 是异步的，可能刚把目录重建出来。
  for (let pass = 0; pass < 2; pass += 1) {
    await new Promise(resolve => setImmediate(resolve))
    const again = removeDirs()
    if (again === 0 && findAllSessionDirs(sessionId).length === 0) break
    dirsRemoved += again
  }

  // ⑨ 仍有残留就明确失败（半删除比失败更糟），且不做后续记账清理。
  const remaining = findAllSessionDirs(sessionId)
  if (remaining.length > 0) {
    throw new OpsError(
      `session files could not be fully removed: ${remaining.map(d => d.dir).join(', ')}` +
        `（文件仍存在于磁盘；会话锁持有期间请重试，或重启宿主后再删）`,
      500,
    )
  }

  // ⑩ 最后清工作区记账（顺序反了会让会话掉进「未分组」）。
  const workspaceRemoved = await stripWorkspaceOnly(ctx, sessionId, meta, warnings)

  // 没有任何东西被删掉 → 404，不假装成功。
  // ⚠️ `detached` 也算「删掉了东西」：一个从未落盘的 live 会话（刚新建、还没发过消息）
  // 磁盘上没有目录、也没有投影行，但它确实存在于宿主内存里 —— 摘掉它就是把它删了。
  if (dirsRemoved === 0 && !projRemoved && !workspaceRemoved && !detached) {
    throw new OpsError('session not found', 404)
  }

  return {
    ok: true,
    mode: 'purge',
    sessionId,
    title: title || null,
    detached,
    detachVia,
    dirsRemoved,
    projRemoved,
    workspaceRemoved,
    ...(warnings.length > 0 ? { warnings: sanitizePublicWarnings(warnings, 'session purge') } : {}),
  }
}

/** 只清投影行（永久删除的第 ⑦ 步）。 */
async function stripProjectionOnly(ctx, sessionId, meta, warnings) {
  const table = projectionTable(ctx)
  if (!table || typeof table.delete !== 'function') return false
  let removed = false
  const keys = new Set((meta.projRows || []).map(x => x.key))
  for (const variant of sessionIdVariants(sessionId)) keys.add(variant)
  for (const key of keys) {
    try {
      if (typeof table.get === 'function' && table.get(key) === undefined) continue
      await table.delete(key)
      removed = true
    } catch (error) {
      noteMetaFailure(warnings, 'projection row', error)
    }
  }
  return removed
}

/**
 * 只清工作区记账（永久删除的第 ⑩ 步）：成员关系 + 归档/置顶集合。
 *
 * 0.80.2：优先走官方 registry API（`workspace.detachSession` /
 * `unarchiveSession` / `unpinSession`）—— 直接写 workspace 域表/global 不会更新
 * WorkspaceRegistry 的内存实体快照，`registry.list().sessionIds` 仍会列出已删
 * 会话（幽灵侧栏），下一次宿主 mutation 还会把直接写覆盖回去。无 registry 或
 * 实体缺 API 时才降级直写，并把降级原因写进 warnings。
 */
async function stripWorkspaceOnly(ctx, sessionId, meta, warnings) {
  const variants = sessionIdVariants(sessionId)
  const workspaceIds = Array.isArray(meta.workspaceIds) ? meta.workspaceIds.filter(id => typeof id === 'string' && id) : []
  const registry = workspaceRegistryOf(ctx)
  let removed = false
  if (registry) {
    const via = await detachMembershipViaRegistry(registry, variants, workspaceIds, warnings)
    removed = removed || via.removed
    if (!via.handled) {
      const direct = await detachMembershipDirect(
        ctx, variants, workspaceIds, warnings,
        'host workspaceRegistry does not expose a usable detachSession for every workspace',
        via.fallback,
      )
      removed = removed || direct
    }
    removed = (await stripWorkspaceSetsViaRegistry(registry, variants, warnings)) || removed
    return removed
  }
  // 无 registry 的 legacy 宿主：直接写域表/global 是唯一可用路径（显式告警）。
  const direct = await detachMembershipDirect(ctx, variants, workspaceIds, warnings, 'host workspaceRegistry service is unavailable')
  removed = removed || direct
  removed = (await stripWorkspaceSetsDirect(ctx, variants, warnings, 'host workspaceRegistry service is unavailable')) || removed
  return removed
}
