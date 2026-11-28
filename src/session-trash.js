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
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { OpsError, isSessionId, sessionIdVariants, sessionsRoot, readSessionHeader } from './session-file.js'

export const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const TRASH_ID_RE = /^\d{10,}-[0-9a-f]{8}$/

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function trashRoot() {
  return path.join(dshHome(), 'trash', 'session-ops')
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
  let slugs = []
  try {
    slugs = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue
    for (const variant of variants) {
      const dir = path.join(root, slug.name, variant)
      try {
        if (fs.statSync(dir).isDirectory() && !found.some(x => x.dir === dir)) {
          found.push({ dir, slug: slug.name, name: variant })
        }
      } catch {
        /* keep scanning */
      }
    }
  }
  return found
}

function storageDomain(ctx) {
  try {
    return ctx && typeof ctx.get === 'function' ? ctx.get('storageDomain') : undefined
  } catch {
    return undefined
  }
}

function projectionTable(ctx) {
  const sd = storageDomain(ctx)
  const domain = sd && typeof sd.get === 'function' ? sd.get('session_projcache') : undefined
  if (!domain || typeof domain.table !== 'function') return null
  try {
    return domain.table('sessions')
  } catch {
    return null
  }
}

function workspaceDomain(ctx) {
  const sd = storageDomain(ctx)
  const domain = sd && typeof sd.get === 'function' ? sd.get('workspace') : undefined
  return domain && typeof domain.table === 'function' ? domain : null
}

function titleOfRow(row) {
  const title = row && row.rows && row.rows.title
  if (title && typeof title.val === 'string' && title.val.trim()) return title.val.trim()
  return null
}

function headerTitle(dir) {
  try {
    const header = readSessionHeader(path.join(dir, fs.readdirSync(dir).find(f => /^session(\.v[34])?\.jsonl\.zstd$/.test(f)) || ''))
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
export function resolveSessionTitle(ctx, sessionId) {
  if (!isSessionId(sessionId)) return null
  const meta = readMetadata(ctx, sessionId)
  const title = titleOfRow(meta.projRow)
  if (title) return title
  const dirs = findAllSessionDirs(sessionId)
  if (dirs.length === 1) {
    const fromHeader = headerTitle(dirs[0].dir)
    if (fromHeader) return fromHeader
  }
  return sessionId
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

async function stripMetadata(ctx, sessionId, meta) {
  const variants = sessionIdVariants(sessionId)
  const table = projectionTable(ctx)
  if (table && typeof table.delete === 'function') {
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

  const ws = workspaceDomain(ctx)
  if (ws && typeof ws.table === 'function') {
    try {
      const workspaces = ws.table('workspaces')
      for (const [wid, rec] of workspaces.entries()) {
        if (!rec || !Array.isArray(rec.sessionIds)) continue
        const next = rec.sessionIds.filter(x => !variants.includes(x))
        if (next.length !== rec.sessionIds.length) await workspaces.put(wid, { ...rec, sessionIds: next })
      }
    } catch {
      /* unit absent */
    }
  }
  if (ws && ws.global) {
    try {
      const state = ws.global.get()
      if (state && (Array.isArray(state.archivedSessionIds) || Array.isArray(state.pinnedSessionIds))) {
        const next = { ...state }
        if (Array.isArray(next.archivedSessionIds)) next.archivedSessionIds = next.archivedSessionIds.filter(x => !variants.includes(x))
        if (Array.isArray(next.pinnedSessionIds)) next.pinnedSessionIds = next.pinnedSessionIds.filter(x => !variants.includes(x))
        await ws.global.set(next)
      }
    } catch {
      /* no global slot */
    }
  }
}

async function stripProjection(ctx, sessionId, meta) {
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

async function restoreProjection(ctx, sessionId, meta) {
  const table = projectionTable(ctx)
  if (!table || typeof table.put !== 'function') return
  const allowed = new Set(sessionIdVariants(sessionId))
  for (const item of meta.projRows || []) {
    if (!item || typeof item.key !== 'string' || !allowed.has(item.key)) continue
    try {
      await table.put(item.key, item.row)
    } catch {
      /* domain closed */
    }
  }
}

async function restoreMetadata(ctx, sessionId, meta) {
  const table = projectionTable(ctx)
  if (table && typeof table.put === 'function') {
    // 0.33.7（sec L5）：manifest 是磁盘上的不可信输入，只接受本会话自己的投影键，
    // 防止往 session_projcache 注入别的会话的 key/row。
    const allowedKeys = new Set(sessionIdVariants(sessionId))
    for (const item of meta.projRows || []) {
      if (!item || typeof item.key !== 'string' || !allowedKeys.has(item.key)) continue
      try {
        await table.put(item.key, item.row)
      } catch {
        /* domain closed */
      }
    }
  }
  const ws = workspaceDomain(ctx)
  if (ws && typeof ws.table === 'function') {
    try {
      const workspaces = ws.table('workspaces')
      for (const wid of meta.workspaceIds || []) {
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
        if (!rec.sessionIds.includes(sessionId)) {
          await workspaces.put(wid, { ...rec, sessionIds: rec.sessionIds.concat([sessionId]) })
        }
      }
    } catch {
      /* unit absent */
    }
  }
  if (ws && ws.global) {
    try {
      const state = ws.global.get()
      if (state) {
        const next = { ...state }
        if (meta.archived && Array.isArray(next.archivedSessionIds) && !next.archivedSessionIds.includes(sessionId)) {
          next.archivedSessionIds = next.archivedSessionIds.concat([sessionId])
        }
        if (meta.pinned && Array.isArray(next.pinnedSessionIds) && !next.pinnedSessionIds.includes(sessionId)) {
          next.pinnedSessionIds = next.pinnedSessionIds.concat([sessionId])
        }
        await ws.global.set(next)
      }
    } catch {
      /* no global slot */
    }
  }
}

function moveDir(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  try {
    fs.renameSync(src, dst)
  } catch (err) {
    if (!err || err.code !== 'EXDEV') throw err
    fs.cpSync(src, dst, { recursive: true, errorOnExist: true })
    fs.rmSync(src, { recursive: true, force: true })
  }
}

function writeManifest(dir, manifest) {
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, 'manifest.json.tmp')
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2))
  fs.renameSync(tmp, path.join(dir, 'manifest.json'))
}

function assertTrashId(trashId) {
  if (typeof trashId !== 'string' || !TRASH_ID_RE.test(trashId)) throw new OpsError('invalid trashId', 400)
}

// 0.34.0：官方 Unarchive 会调用 workspace/session-unarchiving；插件自己 restore 时
// 需要放行（先 unarchive 再清 manifest），用这个集合区分「用户点官方 Unarchive」
// 与「插件回收站恢复」。
const allowedUnarchive = new Set()

/** 会话是否仍躺在回收站（按 manifest 扫描；用于拦截官方 Unarchive）。 */
export function findTrashBySession(sessionId) {
  let names = []
  try {
    names = fs.readdirSync(trashRoot(), { withFileTypes: true })
  } catch {
    return null
  }
  const variants = sessionIdVariants(sessionId)
  for (const name of names) {
    if (!name.isDirectory() || !TRASH_ID_RE.test(name.name)) continue
    let manifest
    try {
      manifest = readManifest(name.name)
    } catch {
      continue
    }
    if (variants.includes(manifest.sessionId)) {
      return { trashId: name.name, state: manifest.state || 'trashed' }
    }
  }
  return null
}

/**
 * 官方 Unarchive 前置闸：会话在回收站里时拒绝（用户应走插件 Restore）。
 * @param {string} sessionId 会话 id
 * @throws {OpsError} 409 = 已在回收站，必须先恢复或永久删除
 */
export function assertUnarchiveAllowed(sessionId) {
  // 0.35.4：宿主事件里的 id 拼写不一定等于 manifest 里的那一种（裸 uuid vs
  // session-<uuid>）。允许集合与判断都按全变体归一，否则插件自己的 restore
  // 会被自己的闸 409，随后 unarchive 被吞掉 → 侧栏永远不回来（真机 P1）。
  if (isSessionId(sessionId) && sessionIdVariants(sessionId).some(v => allowedUnarchive.has(v))) return
  const hit = isSessionId(sessionId) ? findTrashBySession(sessionId) : null
  if (!hit) return
  // 0.35.5：pending-move 表示**文件从未搬走**（live 删除只 archive）。此时官方
  // Unarchive 是安全的：会话还在原路径、能正常打开。只有已搬进 trash 的条目
  // 才必须拦（否则侧栏出现一条打不开的会话）。
  if (hit.state === 'pending-move') return
  throw new OpsError('session is in message-ops trash; use its Restore action instead of unarchive', 409)
}

/** 插件 restore 期间放行官方 unarchiving 事件（按全变体登记）。 */
function markUnarchiveAllowed(sessionId) {
  const variants = sessionIdVariants(sessionId)
  for (const variant of variants) allowedUnarchive.add(variant)
  return () => {
    for (const variant of variants) allowedUnarchive.delete(variant)
  }
}

function readManifest(trashId) {
  assertTrashId(trashId)
  const file = path.join(trashRoot(), trashId, 'manifest.json')
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    throw new OpsError('trash entry not found', 404)
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw new OpsError('corrupt trash manifest', 500)
  }
}

function agentRunning(ctx, sessionId) {
  let agents
  try {
    agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : undefined
  } catch {
    return false
  }
  if (!agents || typeof agents.get !== 'function') return false
  for (const variant of sessionIdVariants(sessionId)) {
    const agent = agents.get(variant)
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
  let registry
  try {
    registry = ctx && ctx.workspaceRegistry
  } catch {
    registry = undefined
  }
  if (registry === undefined) {
    try {
      registry = ctx && typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
    } catch {
      registry = undefined
    }
  }
  return registry && typeof registry.archiveSession === 'function' ? registry : null
}

/** 会话是否仍被宿主持有（live）。live 时绝不能搬目录：宿主 fd 会指向 trash inode。 */
function liveSessionId(ctx, sessionId) {
  let sessions
  try {
    sessions = ctx && ctx.sessions
  } catch {
    sessions = undefined
  }
  if (sessions === undefined) {
    try {
      sessions = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
    } catch {
      sessions = undefined
    }
  }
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

/** 用两种拼写尝试 archive（宿主 id 可能是裸 uuid 或 session- 前缀）。 */
async function archiveByVariant(registry, sessionId) {
  let lastError = null
  for (const variant of sessionIdVariants(sessionId)) {
    try {
      await registry.archiveSession(variant)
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
async function unarchiveByVariant(registry, sessionId) {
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
  throw new OpsError(`unarchive failed: ${lastError && lastError.message ? lastError.message : 'session is still archived after trying both id variants'}`, 500)
}

/**
 * Move one session into the trash. Refuses running sessions and mismatched
 * confirmation titles; the caller must pass the title shown in the UI.
 */
export async function deleteSessionToTrash(ctx, sessionId, confirmTitle) {
  if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId', 400)
  const dirs = findAllSessionDirs(sessionId)
  if (dirs.length === 0) throw new OpsError('session not found', 404)
  if (dirs.length > 1) throw new OpsError(`ambiguous session id: found ${dirs.length} directories`, 409)
  if (agentRunning(ctx, sessionId)) throw new OpsError('session is running; stop it first', 409)

  const meta = readMetadata(ctx, sessionId)
  const title = titleOfRow(meta.projRow) || headerTitle(dirs[0].dir)
  const expected = title || sessionId
  if (String(confirmTitle == null ? '' : confirmTitle).trim() !== expected) {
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
    ...meta,
  }
  writeManifest(root, manifest)

  const source = dirs[0].dir
  const target = path.join(root, dataRel)
  // 0.33.11：宿主有 workspaceRegistry 时用官方 archive 做「可见性墓碑」：
  // 侧栏隐藏 + 当前视图关闭 + 刷新不反弹；不再直接写 workspace.json / global。
  const registry = workspaceRegistry(ctx)
  let archivedVariant = null
  if (registry) {
    try {
      archivedVariant = await archiveByVariant(registry, sessionId)
    } catch (err) {
      try {
        fs.rmSync(root, { recursive: true, force: true })
      } catch {
        /* best effort */
      }
      // archive 只会因「会话仍有活动」（turn/subagent/job/schedule）被拒；
      // 对用户统一映射成 409，让他先停掉活动再删。
      throw new OpsError(`archive failed (session still active?): ${err && err.message ? err.message : err}`, 409)
    }
  }
  const live = liveSessionId(ctx, sessionId)
  if (registry && live !== null) {
    // live 会话不能搬目录（没有公开 detach API）：只 archive，文件留到宿主重启后
    // 再由 purge 清理。restore 只需 unarchive。
    manifest.state = 'pending-move'
    manifest.mode = 'archive'
    manifest.archivedVariant = archivedVariant
    manifest.liveVariant = live
    writeManifest(root, manifest)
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
      await stripProjection(ctx, sessionId, meta)
      manifest.mode = 'archive'
      manifest.archivedVariant = archivedVariant
    } else {
      await stripMetadata(ctx, sessionId, meta)
      manifest.mode = 'legacy'
    }
    manifest.state = 'trashed'
    writeManifest(root, manifest)
  } catch (err) {
    // archive 成功但后续步骤失败 → 回滚 archive（否则文件还在、UI 已消失）。
    if (archivedVariant && !moved) {
      try {
        await unarchiveByVariant(registry, sessionId)
        if (meta.pinned) await registry.pinSession(archivedVariant)
      } catch {
        /* best effort */
      }
    }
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
    if (dataBack && metadataBack) {
      try {
        fs.rmSync(root, { recursive: true, force: true })
      } catch {
        /* best effort */
      }
    }
    throw err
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
  }
}

export async function listTrash(ctx, { purgeExpired = false, now = Date.now() } = {}) {
  let names = []
  try {
    names = fs.readdirSync(trashRoot(), { withFileTypes: true })
  } catch {
    return []
  }
  const entries = []
  for (const name of names) {
    if (!name.isDirectory() || !TRASH_ID_RE.test(name.name)) continue
    let manifest
    try {
      manifest = readManifest(name.name)
    } catch {
      continue
    }
    if (purgeExpired && typeof manifest.expiresAt === 'number' && manifest.expiresAt <= now) {
      try {
        fs.rmSync(path.join(trashRoot(), name.name), { recursive: true, force: true })
      } catch {
        /* retry next time */
      }
      continue
    }
    entries.push({
      trashId: name.name,
      sessionId: manifest.sessionId,
      title: manifest.title || null,
      state: manifest.state || 'trashed',
      deletedAt: manifest.deletedAt || null,
      expiresAt: manifest.expiresAt || null,
      workspaceIds: Array.isArray(manifest.workspaceIds) ? manifest.workspaceIds : [],
    })
  }
  entries.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0))
  return entries
}

function restoreTarget(manifest) {
  if (!manifest || !Array.isArray(manifest.dirs) || manifest.dirs.length !== 1) {
    throw new OpsError('unsupported trash manifest', 500)
  }
  if (!isSessionId(manifest.sessionId)) {
    throw new OpsError('invalid trash manifest sessionId', 500)
  }
  const raw = manifest.dirs[0].rel
  if (typeof raw !== 'string' || raw.length === 0 || path.isAbsolute(raw)) {
    throw new OpsError('invalid trash manifest rel', 500)
  }
  const parts = raw.split(/[\\/]+/)
  if (parts.length !== 2 || parts.some(part => !part || part === '.' || part === '..')) {
    throw new OpsError('invalid trash manifest rel', 500)
  }
  if (!sessionIdVariants(manifest.sessionId).includes(parts[1])) {
    throw new OpsError('trash manifest rel does not match sessionId', 500)
  }
  const root = path.resolve(sessionsRoot())
  const target = path.join(root, ...parts)
  if (!target.startsWith(root + path.sep)) {
    throw new OpsError('trash manifest rel escapes the sessions root', 500)
  }
  return { rel: path.join(...parts), target }
}

export async function restoreTrash(ctx, trashId) {
  const manifest = readManifest(trashId)
  const root = path.join(trashRoot(), trashId)
  const registry = workspaceRegistry(ctx)

  // 0.33.11：live 会话删除只做了 archive（文件没搬）→ 恢复 = 取消 archive + 恢复 pin。
  if (manifest.state === 'pending-move') {
    if (registry) {
      const release = markUnarchiveAllowed(manifest.sessionId)
      try {
        await unarchiveByVariant(registry, manifest.sessionId)
      } finally {
        release()
      }
      if (manifest.pinned) {
        try {
          await registry.pinSession(manifest.archivedVariant || manifest.sessionId)
        } catch {
          /* pin 恢复失败不影响取消归档 */
        }
      }
    }
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
    return { ok: true, trashId, sessionId: manifest.sessionId, title: manifest.title || null }
  }

  const { rel, target } = restoreTarget(manifest)
  if (fs.existsSync(target)) throw new OpsError('session directory already exists; refusing to overwrite', 409)

  const source = path.join(root, 'data', rel)
  let sourceStat
  try {
    sourceStat = fs.lstatSync(source)
  } catch {
    throw new OpsError('trash payload missing', 404)
  }
  if (!sourceStat.isDirectory()) throw new OpsError('trash payload is not a directory', 500)

  try {
    moveDir(source, target)
    if (!fs.existsSync(target)) throw new OpsError('restore move failed', 500)
    if (manifest.mode === 'archive') {
      // archive 模式：membership 未被剥掉，只需恢复投影行 + 取消归档（+ pin）。
      await restoreProjection(ctx, manifest.sessionId, manifest)
      if (registry) {
        const release = markUnarchiveAllowed(manifest.sessionId)
        try {
          await unarchiveByVariant(registry, manifest.sessionId)
        } finally {
          release()
        }
        if (manifest.pinned) {
          try {
            await registry.pinSession(manifest.archivedVariant || manifest.sessionId)
          } catch {
            /* pin 恢复失败不影响取消归档 */
          }
        }
      }
    } else {
      await restoreMetadata(ctx, manifest.sessionId, manifest)
    }
  } catch (err) {
    try {
      if (fs.existsSync(target) && !fs.existsSync(source)) moveDir(target, source)
    } catch {
      /* leave both for manual recovery */
    }
    throw err
  }

  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* manifest cleanup is best effort */
  }
  return { ok: true, trashId, sessionId: manifest.sessionId, title: manifest.title || null }
}

export async function purgeTrash(ctx, trashId) {
  assertTrashId(trashId)
  const root = path.join(trashRoot(), trashId)
  if (!fs.existsSync(root)) throw new OpsError('trash entry not found', 404)
  const manifest = readManifest(trashId)
  if (manifest.state === 'pending-move') {
    // 文件从未搬走：live 时绝不能删（宿主 fd 仍指向它），先让用户重启宿主。
    if (liveSessionId(ctx, manifest.sessionId) !== null) {
      throw new OpsError('session is still loaded in the host; restart the host before deleting its files', 409)
    }
    const { target } = restoreTarget(manifest)
    try {
      fs.rmSync(target, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
  fs.rmSync(root, { recursive: true, force: true })
  return { ok: true, trashId }
}
