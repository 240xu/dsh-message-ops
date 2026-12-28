/**
 * Shared host-side data access for the session manager and the session-delete
 * plugin: id spellings, the on-disk session layout, service capture under the
 * Harness's fiber isolation, event-derived statistics, and the bounded detail
 * snapshot.
 *
 * The two id spellings (`<uuid>` and `session-<uuid>`) are a normal part of
 * this Host's layout — the stored id's own spelling decides the directory
 * name — so every lookup and comparison goes through {@link variantsOf} or
 * {@link normId}.
 *
 * @module dsh-session-manager/session-data
 */
import { lstat, readdir, stat, realpath, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { resolveDshHome } from '../../dsh-home.js'

/** Upper bound for the detail snapshot's file and fetch lists. */
export const MAX_DETAIL_FILES = 200
/** Upper bound for the detail snapshot's fetch list. */
export const MAX_DETAIL_FETCHES = 50

/** Session ids this plugin accepts: no separators, no dot-only segments. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/

/** A failure with an HTTP status and a stable machine code. */
export class OpsError extends Error {
  /**
   * @param message - user-facing message.
   * @param status - HTTP status the route should answer.
   * @param code - stable machine-readable code.
   */
  constructor(message, status = 500, code = 'internal') {
    super(message)
    this.name = 'OpsError'
    this.status = status
    this.code = code
  }
}

/**
 * Validate one session id before it reaches a filesystem or registry call.
 * @param value - raw request value.
 * @returns the validated id.
 * @throws {OpsError} 400 when the value is missing or unsafe.
 */
export function assertSessionId(value) {
  if (typeof value !== 'string' || value === '') throw new OpsError('sessionId is required', 400, 'bad-request')
  if (!SESSION_ID_PATTERN.test(value) || value === '.' || value === '..') {
    throw new OpsError(`invalid session id: ${value}`, 400, 'invalid-session-id')
  }
  return value
}

/**
 * Every stored spelling an id may have in different stores.
 * @param id - session id in either spelling.
 * @returns the unique spellings to try, most specific first.
 */
export function variantsOf(id) {
  const variants = new Set([id])
  if (id.startsWith('session-')) variants.add(id.slice('session-'.length))
  else variants.add(`session-${id}`)
  return [...variants]
}

/**
 * Strip the `session-` prefix so different stores' ids compare.
 * @param id - session id in either spelling.
 * @returns the unprefixed identity.
 */
export function normId(id) {
  return typeof id === 'string' && id.startsWith('session-') ? id.slice('session-'.length) : id
}

/**
 * The Harness home directory, matching the Host's own DSH_HOME resolution.
 * @returns the absolute path.
 */
export function dshHome() {
  return resolveDshHome()
}

/**
 * The session storage root.
 * @returns `{DSH_HOME}/sessions`.
 */
export function sessionsRoot() {
  return join(dshHome(), 'sessions')
}

/**
 * Every stored directory for one session, scanning every project directory so
 * both id spellings are found without re-deriving the project-key encoding.
 * @param id - session id.
 * @returns absolute directory paths that exist right now.
 */
export async function findSessionDirs(id) {
  const root = sessionsRoot()
  const variants = variantsOf(id)
  const found = []
  try {
    const rootStat = await lstat(root)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return found
  } catch {
    return found
  }
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    try {
      const slugStat = await lstat(join(root, entry.name))
      if (!slugStat.isDirectory() || slugStat.isSymbolicLink()) continue
    } catch {
      continue
    }
    for (const variant of variants) {
      const candidate = join(root, entry.name, variant)
      try {
        // 与 session-file.findSessionDirs 同口径（sec L4）：拒绝符号链接会话目录。
        const st = await lstat(candidate)
        if (st.isDirectory() && !st.isSymbolicLink() && !found.includes(candidate)) found.push(candidate)
      } catch {
        // Missing variant in this project directory: keep scanning.
      }
    }
  }
  return found
}

/** One append-only session log; the numeric version picks the newest format. */
const SESSION_LOG_PATTERN = /^session(?:\.v(\d+))?\.jsonl\.zstd$/

/**
 * Pick the newest session log file from one directory's names.
 * @param names - file names in a session directory.
 * @returns the chosen file name, or `null` when none matches.
 */
export function pickSessionLogFile(names) {
  let best = null
  let bestVersion = -1
  for (const name of names) {
    if (typeof name !== 'string') continue
    const match = SESSION_LOG_PATTERN.exec(name)
    if (match === null) continue
    const version = match[1] === undefined ? 0 : Number(match[1])
    if (version > bestVersion) {
      best = name
      bestVersion = version
    }
  }
  return best
}

// --- Host service capture ---------------------------------------------------
// 0.2.3 may isolate the plugin fiber, where ctx.get(name) resolves to nothing
// while the injected namespace still carries the service on its own property.

/** Services captured from injected namespaces, shared by both plugins. */
const captured = new Map()

/**
 * Read one Host service, preferring a captured injected instance.
 * @param ctx - current plugin context.
 * @param name - Cordis service name.
 * @returns the service instance, or `undefined` when unavailable.
 */
export function serviceOf(ctx, name) {
  const hit = captured.get(name)
  if (hit !== undefined && hit !== null) return hit
  try {
    const svc = ctx?.get?.(name)
    if (svc !== undefined && svc !== null) {
      captured.set(name, svc)
      return svc
    }
  } catch {
    // Isolated proxy: fall through to the injected-namespace property.
  }
  try {
    const svc = ctx?.[name]
    if (svc !== undefined && svc !== null) return svc
  } catch {
    // Service getter threw: treat as absent.
  }
  return undefined
}

/**
 * Capture services once their injected namespaces appear. Safe to call from
 * any plugin's `apply`.
 * @param ctx - current plugin context.
 * @param names - service names to capture.
 * @returns nothing.
 */
/** Clear the captured services; tests that build fresh fake contexts need this. */
export function resetCapturedServicesForTests() {
  captured.clear()
}

export function captureServices(ctx, names) {
  for (const name of names) {
    try {
      ctx.inject([name], (sub) => {
        try {
          const svc = typeof sub?.get === 'function' ? sub.get(name) : sub?.[name]
          if (svc !== undefined) captured.set(name, svc)
        } catch {
          // Namespace without the property: keep waiting for another injection.
        }
      })
    } catch {
      // Older context without inject: the per-call ctx.get fallback still applies.
    }
  }
}

// --- Persistence ------------------------------------------------------------

/**
 * Require the session persistence service.
 * @param ctx - plugin context.
 * @returns the persistence service.
 * @throws {OpsError} 501 when unavailable.
 */
export function persistenceOf(ctx) {
  const persistence = serviceOf(ctx, 'sessionPersistence')
  if (persistence === undefined) throw new OpsError('session persistence is not available', 501, 'unsupported')
  return persistence
}

/**
 * The stored snapshot for one session in either spelling.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns the snapshot, or `undefined` when the session is not stored.
 */
export async function snapshotOf(ctx, id) {
  const persistence = persistenceOf(ctx)
  for (const variant of variantsOf(id)) {
    const snapshot = await persistence.stat(variant)
    if (snapshot !== undefined) return snapshot
  }
  return undefined
}

/**
 * Exact stored log-file path for one session.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns the existing log file path.
 * @throws {OpsError} 404 when no stored log file is found.
 */
export async function sessionLogFilePath(ctx, id) {
  const snapshot = await snapshotOf(ctx, id)
  const location = snapshot?.location?.path
  if (typeof location === 'string') {
    try {
      if ((await stat(location)).isFile()) return location
    } catch {
      // Not a readable file: fall back to the directory scan.
    }
  }
  for (const dir of await findSessionDirs(id)) {
    let names
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    const name = pickSessionLogFile(names)
    if (name === null) continue
    const path = join(dir, name)
    try {
      if ((await stat(path)).isFile()) return path
    } catch {
      // Stale name from readdir; keep scanning other directories.
    }
  }
  throw new OpsError('session log file not found', 404, 'file-not-found')
}

/**
 * The live session for one session id in either spelling.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns the live session, or `undefined`.
 */
export function liveOf(ctx, id) {
  const sessions = serviceOf(ctx, 'sessions')
  if (sessions === undefined || typeof sessions.get !== 'function') return undefined
  for (const variant of variantsOf(id)) {
    const session = sessions.get(variant)
    if (session !== undefined) return session
  }
  return undefined
}

/**
 * Whether one session exists in storage, memory, or on disk.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns `true` when any of the three sources knows it.
 */
export async function sessionExists(ctx, id) {
  if (liveOf(ctx, id) !== undefined) return true
  if (await snapshotOf(ctx, id) !== undefined) return true
  return (await findSessionDirs(id)).length > 0
}

/**
 * Read one session's header and contiguous event log, live or stored.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns the header, events, and which source served them.
 * @throws {OpsError} 404 when the session does not exist.
 */
export async function readSessionLog(ctx, id) {
  const live = liveOf(ctx, id)
  if (live !== undefined) {
    const events = typeof live.snapshotEvents === 'function'
      ? live.snapshotEvents(0, live.seq)
      : typeof live.ownEvents === 'function' ? live.ownEvents() : []
    return { header: live.header, events, source: 'live' }
  }
  const persistence = persistenceOf(ctx)
  let handle
  let lastError
  for (const variant of variantsOf(id)) {
    try {
      handle = await persistence.open(variant, 'read')
      break
    } catch (error) {
      if (error?.name === 'SessionPersistenceNotFoundError') {
        lastError = error
        continue
      }
      throw new OpsError(error instanceof Error ? error.message : String(error), 500, 'read-failed')
    }
  }
  if (handle === undefined) {
    throw new OpsError('session not found', 404, 'session-not-found')
  }
  try {
    const slice = await handle.read(0)
    return { header: handle.header, events: slice.events, source: 'stored' }
  } finally {
    await handle.close()
  }
}

// --- Projection metadata ----------------------------------------------------

/**
 * Read every stored session title from the projection cache.
 * @param ctx - plugin context.
 * @returns titles keyed by normalized session id.
 */
export function readTitles(ctx) {
  const titles = new Map()
  try {
    const facility = serviceOf(ctx, 'storageDomain')
    const domain = facility?.get?.('session_projcache')
    const table = domain?.table?.('sessions')
    if (table === undefined) return titles
    for (const [key, record] of table.entries()) {
      const title = record?.rows?.title?.val
      if (typeof title === 'string' && title !== '') titles.set(normId(key), title)
    }
  } catch (error) {
    // A closed or absent unit only costs titles; the list still renders.
    console.warn(
      '[message-ops] session titles degraded:',
      error instanceof Error ? error.message : String(error),
    )
  }
  return titles
}

/**
 * The registry-global archive set, keyed by normalized id.
 * @param ctx - plugin context.
 * @returns the archived identities.
 */
export function readArchivedSet(ctx) {
  const archived = new Set()
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (registry === undefined || typeof registry.requireState !== 'function') return archived
  try {
    for (const id of registry.requireState().archivedSessionIds) archived.add(normId(id))
  } catch {
    // Registry still booting: an empty set is the honest answer for this read.
  }
  return archived
}

/**
 * Whether an agent currently runs the session.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns `true` when a live agent reports `running`.
 */
export function isRunning(ctx, id) {
  const agents = serviceOf(ctx, 'agents')
  if (agents === undefined || typeof agents.get !== 'function') return false
  for (const variant of variantsOf(id)) {
    try {
      const agent = agents.get(variant)
      if (agent !== undefined) return agent.status === 'running'
    } catch {
      // Missing agent entry in an isolated namespace: treat as not running.
    }
  }
  return false
}

// --- Event-derived statistics ----------------------------------------------

/** Tool names whose calls count as web fetch/download activity. */
const FETCH_TOOL_PATTERN = /search|fetch|download|browse/i

/**
 * Parse one tool call's arguments, accepting the string and object forms the
 * log carries.
 * @param raw - recorded `arguments` value.
 * @returns the parsed object, or `undefined`.
 */
function parseArguments(raw) {
  if (raw !== null && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || raw === '') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Derive the detail statistics from a session event log.
 * @param events - contiguous events.
 * @param headers - abstract only uses event times.
 * @returns counts, tool distribution, fetches, and produced file records.
 */
function deriveStats(events) {
  const stats = {
    turns: 0,
    steps: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    attachments: 0,
    toolCounts: {},
    fetches: [],
  }
  const fileSet = new Map()
  let updatedAt = 0
  for (const event of events) {
    if (typeof event?.time === 'number' && event.time > updatedAt) updatedAt = event.time
    const data = event?.data
    switch (event?.type) {
      case 'turn/start':
        stats.turns += 1
        break
      case 'step/start':
        stats.steps += 1
        break
      case 'user/message': {
        stats.userMessages += 1
        if (Array.isArray(data?.content)) {
          for (const block of data.content) if (block?.type === 'image') stats.attachments += 1
        }
        break
      }
      case 'assistant/message':
        stats.assistantMessages += 1
        break
      case 'tool/call': {
        stats.toolCalls += 1
        const name = typeof data?.name === 'string' ? data.name : 'tool'
        stats.toolCounts[name] = (stats.toolCounts[name] ?? 0) + 1
        const args = parseArguments(data?.arguments)
        if (FETCH_TOOL_PATTERN.test(name)) {
          const query = args?.query ?? args?.url ?? args?.q
          stats.fetches.push(typeof query === 'string' && query !== '' ? { tool: name, query } : { tool: name })
        }
        if ((name === 'write' || name === 'edit') && typeof args?.file_path === 'string' && args.file_path !== '') {
          if (!fileSet.has(args.file_path)) fileSet.set(args.file_path, name)
        }
        break
      }
      default:
        // Non-statistical event kinds stay out of the detail snapshot.
        break
    }
  }
  if (stats.fetches.length > MAX_DETAIL_FETCHES) stats.fetches.length = MAX_DETAIL_FETCHES
  return { stats, fileSet, updatedAt }
}

// --- Detail snapshot --------------------------------------------------------

/**
 * Build the bounded per-session detail snapshot.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns the detail value the client renders.
 * @throws {OpsError} 404 when the session does not exist.
 */
export async function buildDetails(ctx, id) {
  const log = await readSessionLog(ctx, id)
  const snapshot = await snapshotOf(ctx, id)
  const { stats, fileSet, updatedAt } = deriveStats(log.events)
  const entries = [...fileSet.entries()].slice(0, MAX_DETAIL_FILES * 2)
  const existing = await Promise.all(entries.map(([path]) => stat(path).then((info) => info.isFile()).catch(() => false)))
  const files = entries
    .filter((_, index) => existing[index])
    .map(([path, tool]) => ({ path, tool }))
    .slice(0, MAX_DETAIL_FILES)

  let allSnapshots = []
  try {
    allSnapshots = await persistenceOf(ctx).list()
  } catch {
    // Child lineage degrades to whatever the live store knows.
  }
  const liveSessions = serviceOf(ctx, 'sessions')?.list?.() ?? []
  const children = new Set()
  const subagents = new Set()
  const parentNorm = typeof log.header.parentSession === 'string' ? normId(log.header.parentSession) : undefined
  for (const item of allSnapshots) {
    const header = item.header
    if (normId(header.id) === normId(id)) continue
    if (typeof header.parentSession !== 'string' || normId(header.parentSession) !== normId(id)) continue
    if (header.origin === 'subagent') subagents.add(header.id)
    else children.add(header.id)
  }
  for (const session of liveSessions) {
    const header = session.header
    if (normId(header.id) === normId(id)) continue
    if (typeof header.parentSession !== 'string' || normId(header.parentSession) !== normId(id)) continue
    if (header.origin === 'subagent') subagents.add(header.id)
    else children.add(header.id)
  }

  return {
    sessionId: log.header.id,
    cwd: typeof log.header.cwd === 'string' ? log.header.cwd : null,
    sizeBytes: typeof snapshot?.sizeBytes === 'number' ? snapshot.sizeBytes : null,
    createdAt: typeof log.header.createdAt === 'number' ? log.header.createdAt : null,
    updatedAt: updatedAt > 0 ? updatedAt : null,
    source: log.source,
    origin: typeof log.header.origin === 'string' ? log.header.origin : null,
    parentSessionId: parentNorm === undefined ? null : log.header.parentSession,
    stats,
    files,
    lineage: { parentSessionId: parentNorm === undefined ? null : log.header.parentSession, children: [...children], subagents: [...subagents] },
  }
}

/**
 * Build every list row the manager renders.
 * @param ctx - plugin context.
 * @returns rows plus the totals the toolbar shows.
 */
export async function listSessions(ctx) {
  const persistence = persistenceOf(ctx)
  const snapshots = await persistence.list()
  const titles = readTitles(ctx)
  const archived = readArchivedSet(ctx)
  const liveSessions = serviceOf(ctx, 'sessions')?.list?.() ?? []
  const byId = new Map()
  for (const snapshot of snapshots) {
    byId.set(normId(snapshot.header.id), { header: snapshot.header, sizeBytes: snapshot.sizeBytes ?? null })
  }
  for (const session of liveSessions) {
    const key = normId(session.header.id)
    const existing = byId.get(key)
    byId.set(key, { header: session.header, sizeBytes: existing?.sizeBytes ?? null })
  }
  const sessions = []
  for (const [key, item] of byId) {
    const header = item.header
    const title = titles.get(key)
    const cwd = typeof header.cwd === 'string' ? header.cwd : null
    sessions.push({
      id: header.id,
      title: title ?? null,
      displayTitle: title ?? (cwd === null ? null : basename(cwd)) ?? `${key.slice(0, 10)}…`,
      cwd,
      createdAt: typeof header.createdAt === 'number' ? header.createdAt : null,
      running: isRunning(ctx, header.id),
      origin: typeof header.origin === 'string' ? header.origin : null,
      parentId: typeof header.parentSession === 'string' ? header.parentSession : null,
      sizeBytes: item.sizeBytes,
      archived: archived.has(key),
    })
  }
  sessions.sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0))
  return { sessions, total: sessions.length, archivedCount: sessions.filter((row) => row.archived).length }
}

// --- Workspace roots --------------------------------------------------------

/**
 * Every declared root directory of one listed workspace across Host generations.
 * 0.3 exposes `workspace.path`; 0.4 dropped it for `defaultEnvironmentId`, whose
 * environment stores an ordered `resources` list of `{kind:'dir', path}`
 * directories (the first is the main directory, later ones are additional writable
 * roots). Older 0.4 stubs and 0.3 only provide `environments.mainDirectory(id)`,
 * which stays as the compatibility fallback.
 * @param registry - workspace registry service.
 * @param workspace - one workspace from `registry.list()`.
 * @returns declared paths in resource order; empty when this Host cannot provide any.
 */
function declaredWorkspaceRoots(registry, workspace) {
  const legacy = workspace?.path
  if (typeof legacy === 'string' && legacy !== '') return [legacy]
  const environmentId = workspace?.defaultEnvironmentId
  if (typeof environmentId !== 'string' || environmentId === '') return []
  const environments = registry?.environments
  if (environments === undefined) return []
  if (typeof environments.get === 'function') {
    let environment
    try {
      environment = environments.get(environmentId)
    } catch {
      // EnvironmentUnknownError or an unstarted domain: fall through to the
      // legacy mainDirectory probe, which skips this workspace when it fails too.
      environment = undefined
    }
    if (environment !== null && typeof environment === 'object' && Array.isArray(environment.resources)) {
      const roots = []
      for (const resource of environment.resources) {
        if (resource === null || typeof resource !== 'object' || resource.kind !== 'dir') continue
        if (typeof resource.path !== 'string' || resource.path.trim() === '') continue
        roots.push(resource.path)
      }
      if (roots.length > 0) return roots
    }
  }
  if (typeof environments.mainDirectory !== 'function') return []
  try {
    const main = environments.mainDirectory(environmentId)
    return typeof main === 'string' && main !== '' ? [main] : []
  } catch {
    // Missing environment (EnvironmentUnknownError) or an unstarted domain:
    // skip only this workspace; the fence stays fail-closed for its files.
    return []
  }
}

/**
 * Resolve every registered workspace root to its real path. Reads the 0.3
 * `workspace.path` field and the 0.4 `defaultEnvironmentId` environment store
 * (all resources, not only the main directory).
 * @param ctx - plugin context.
 * @returns real roots in absolute form (deduplicated, declaration order kept).
 */
export async function workspaceRoots(ctx) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  const roots = []
  const seen = new Set()
  if (registry === undefined || typeof registry.list !== 'function') return roots
  for (const workspace of registry.list()) {
    for (const declared of declaredWorkspaceRoots(registry, workspace)) {
      const root = resolve(declared)
      let real = root
      try {
        real = await realpath(root)
      } catch {
        // A moved or missing root keeps its declared path for the fence check.
      }
      const normalized = real.replace(/[\\/]+$/, '')
      if (seen.has(normalized)) continue
      seen.add(normalized)
      roots.push(normalized)
    }
  }
  return roots
}

/**
 * Whether one path resolves strictly inside a workspace root (never the root).
 * @param roots - real workspace roots.
 * @param path - real target path.
 * @returns `true` when the target is a descendant, not the root itself.
 */
export function isInsideWorkspace(roots, path) {
  for (const root of roots) {
    if (root !== '' && path.startsWith(root + sep) && path !== root) return true
  }
  return false
}

/**
 * Record whether every parent directory above a file is empty right before it
 * is deleted. Only directories that were non-empty before the deletion are
 * candidates for pruning; anything already empty (or unreadable) is preserved.
 * @param target - the file path about to be deleted.
 * @param roots - real workspace roots.
 * @returns a map from directory path to whether it was empty before deletion.
 */
export async function snapshotParentDirs(target, roots) {
  const state = new Map()
  let current = dirname(target)
  const stop = new Set(roots)
  for (;;) {
    if (current === '' || stop.has(current)) break
    try {
      state.set(current, (await readdir(current)).length === 0)
    } catch {
      // Unknown state: conservatively mark as already empty so it is never pruned.
      state.set(current, true)
      break
    }
    current = dirname(current)
  }
  return state
}

/**
 * Remove empty parent directories above one deleted file, stopping at the
 * workspace roots or the first non-empty directory. When `beforeEmpty` is
 * supplied, only directories that were non-empty before the deletion (i.e.
 * became empty because of it) are removed; pre-existing empty directories stay.
 * @param target - the deleted file path.
 * @param roots - real workspace roots.
 * @param beforeEmpty - optional snapshot from {@link snapshotParentDirs}.
 * @returns nothing.
 */
export async function pruneEmptyDirs(target, roots, beforeEmpty = null) {
  let current = dirname(target)
  const stop = new Set(roots)
  for (;;) {
    if (current === '' || stop.has(current)) break
    if (beforeEmpty instanceof Map && beforeEmpty.get(current) !== false) break
    let entries
    try {
      entries = await readdir(current)
    } catch {
      break
    }
    if (entries.length > 0) break
    try {
      await rmdir(current)
    } catch {
      break
    }
    current = dirname(current)
  }
}
