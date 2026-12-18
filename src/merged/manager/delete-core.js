/**
 * The one session-deletion implementation shared by the session manager's
 * `delete` method and the session-delete plugin's agent tool.
 *
 * Ordering is the whole point of this module: a live session's pending writes
 * must be flushed and the store entry detached before the log directory is
 * removed, then the projection rows are dropped, then the directory is swept
 * again (detach/dispose can recreate it asynchronously), and only after the
 * disk state is verified gone does the workspace accounting get touched. Reversing
 * that order makes a half-deleted session fall out of its workspace group or
 * lets a later flush resurrect the log.
 *
 * @module dsh-session-manager/delete-core
 */
import { rm, stat, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  OpsError,
  assertSessionId,
  buildDetails,
  captureServices,
  findSessionDirs,
  isInsideWorkspace,
  pruneEmptyDirs,
  serviceOf,
  sessionExists,
  sessionsRoot,
  variantsOf,
  workspaceRoots,
} from './session-data.js'
import { cascadeDescendantsOf } from '../../session-cascade.js'

/** How long one running agent gets to settle after `cancel`. */
const STOP_TIMEOUT_MS = 15_000

/**
 * Find the live agent for either id spelling.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns the agent, or `undefined`.
 */
function agentOf(ctx, id) {
  const agents = serviceOf(ctx, 'agents')
  if (agents === undefined || typeof agents.get !== 'function') return undefined
  for (const variant of variantsOf(id)) {
    try {
      const agent = agents.get(variant)
      if (agent !== undefined) return agent
    } catch {
      // Isolated namespace without that entry: keep trying the other spelling.
    }
  }
  return undefined
}

/**
 * Stop a running session's active turn and wait for quiescence, time-boxed.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns `true` when a running agent was asked to stop.
 */
async function stopAgent(ctx, id) {
  const agent = agentOf(ctx, id)
  if (agent === undefined || agent.status !== 'running') return false
  try {
    agent.cancel({ kind: 'user' })
  } catch {
    // The turn may already be settling; the deletion still proceeds.
  }
  if (typeof agent.whenIdle === 'function') {
    try {
      await Promise.race([
        agent.whenIdle(),
        new Promise((resolveTimeout) => setTimeout(resolveTimeout, STOP_TIMEOUT_MS)),
      ])
    } catch {
      // A stuck driver must not make the session undeletable.
    }
  }
  return true
}

/**
 * Flush a live session while it still owns its log, before detaching.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns `true` when a live session was found and flushed.
 */
async function flushLive(ctx, id) {
  const sessions = serviceOf(ctx, 'sessions')
  if (sessions === undefined || typeof sessions.get !== 'function' || typeof sessions.flush !== 'function') return false
  for (const variant of variantsOf(id)) {
    const session = sessions.get(variant)
    if (session === undefined) continue
    try {
      await sessions.flush(session)
      return true
    } catch {
      // The artifact removal below still wins; the flush is best-effort.
    }
  }
  return false
}

/**
 * Remove a live session from the in-memory store so no later flush can recreate
 * its directory. `liveEntryFor`/`detachEntered` are the store's own teardown
 * pair; 0.2.3 publishes no other removal API, so both are feature-detected.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns `true` when a live entry was detached.
 */
function detachLive(ctx, id) {
  const sessions = serviceOf(ctx, 'sessions')
  if (sessions === undefined || typeof sessions.get !== 'function') return false
  if (typeof sessions.liveEntryFor !== 'function' || typeof sessions.detachEntered !== 'function') return false
  for (const variant of variantsOf(id)) {
    const session = sessions.get(variant)
    if (session === undefined) continue
    try {
      const entry = sessions.liveEntryFor(session)
      sessions.detachEntered(entry)
      return true
    } catch {
      // The next variant may still own the entry; a failed detach falls through
      // to the directory sweep and is reported as `detached:false`.
    }
  }
  return false
}

/**
 * Remove every on-disk session directory for both id spellings.
 * @param id - session id.
 * @returns whether anything was removed and the directories targeted.
 */
async function removeDirs(id) {
  const dirs = await findSessionDirs(id)
  let removed = false
  for (const dir of dirs) {
    try {
      await rm(dir, { recursive: true, force: true })
      removed = true
    } catch (error) {
      throw new OpsError(
        `session files could not be removed (${dir}): ${error instanceof Error ? error.message : String(error)}`,
        500,
        'remove-failed',
      )
    }
  }
  return { removed, dirs }
}

/**
 * Drop the projection-cache rows for both id spellings.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns `true` when at least one row existed and was removed.
 */
async function stripProjection(ctx, id) {
  const table = serviceOf(ctx, 'storageDomain')?.get?.('session_projcache')?.table?.('sessions')
  if (table === undefined) return false
  let removed = false
  for (const variant of variantsOf(id)) {
    try {
      if (table.get(variant) === undefined) continue
      const deleted = await table.delete(variant)
      if (deleted === true) removed = true
    } catch {
      // A closed unit leaves the row behind; the restart sweep heals it.
    }
  }
  return removed
}

/**
 * Detach the session from workspace accounting and the registry-global archive
 * set. Runs only after the log is confirmed gone.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns `true` when accounting referenced the session.
 */
async function stripWorkspaceAccounting(ctx, id) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (registry === undefined) return false
  let removed = false
  if (typeof registry.list === 'function') {
    for (const workspace of registry.list()) {
      if (!Array.isArray(workspace.sessionIds)) continue
      for (const variant of variantsOf(id)) {
        if (!workspace.sessionIds.includes(variant)) continue
        if (typeof workspace.detachSession !== 'function') continue
        try {
          await workspace.detachSession(variant)
          removed = true
        } catch {
          // A single workspace's detach failure must not block the deletion.
        }
      }
    }
  }
  if (typeof registry.requireState === 'function' && typeof registry.unarchiveSession === 'function') {
    try {
      const archived = registry.requireState().archivedSessionIds
      for (const variant of variantsOf(id)) {
        if (!archived.includes(variant)) continue
        await registry.unarchiveSession(variant)
        removed = true
      }
    } catch {
      // Archive-set cleanup is best-effort; the orphaning sweep on next delete
      // removes stale ids.
    }
  }
  return removed
}

/**
 * Permanently delete one session end to end.
 * @param ctx - plugin context.
 * @param rawId - requested session id in either spelling.
 * @returns what each stage removed, for the client's reload decision.
 * @throws {OpsError} 400 on an invalid id, 404 when nothing knows the id, 500
 *   when a directory survives the sweep.
 */
export async function deleteSession(ctx, rawId, opts) {
  const id = assertSessionId(rawId)
  if (!(await sessionExists(ctx, id))) throw new OpsError('session not found', 404, 'session-not-found')
  // 0.78.0: subagent descendants are part of the session tree. Deleting a parent
  // must not leave hidden subagent sessions orphaned on disk. Descendants go
  // first (deepest first); if one fails the parent stays so the user can retry.
  const cascade = !(opts && opts.cascade === false)
  const descendants = cascade ? cascadeDescendantsOf(id, { root: sessionsRoot() }).descendants : []
  const cascaded = []
  for (const childId of descendants) {
    try {
      const child = await deleteSession(ctx, childId, { cascade: false })
      cascaded.push(child.sessionId || childId)
    } catch (error) {
      if (error && error.status === 404) continue
      const status = error && Number.isSafeInteger(error.status) ? error.status : 500
      const message = error && error.message ? error.message : String(error)
      throw new OpsError(`failed to delete subagent session ${childId}: ${message}`, status, 'delete-cascade-failed')
    }
  }
  const stopped = await stopAgent(ctx, id)
  const flushed = await flushLive(ctx, id)
  const detached = detachLive(ctx, id)
  const firstPass = await removeDirs(id)
  const projRemoved = await stripProjection(ctx, id)
  // The store's dispose path can materialize the log again after the first
  // removal; sweep twice more and then verify before touching accounting.
  const secondPass = await removeDirs(id)
  await new Promise((resolveTurn) => setImmediate(resolveTurn))
  const thirdPass = await removeDirs(id)
  const remaining = await findSessionDirs(id)
  if (remaining.length > 0) {
    throw new OpsError(`session files could not be fully removed: ${remaining.join(', ')}`, 500, 'remove-failed')
  }
  const workspaceRemoved = await stripWorkspaceAccounting(ctx, id)
  const dirRemoved = firstPass.removed || secondPass.removed || thirdPass.removed
  if (!dirRemoved && !projRemoved && !detached && !workspaceRemoved) {
    throw new OpsError('session not found', 404, 'session-not-found')
  }
  return {
    sessionId: id,
    stopped,
    flushed,
    detached,
    dirRemoved,
    projRemoved,
    workspaceRemoved,
    dirs: firstPass.dirs,
    ...(cascaded.length > 0 ? { cascaded } : {}),
  }
}

/**
 * Delete one produced file. The target must be a plain file listed in that
 * session's detail snapshot and must resolve strictly inside a registered
 * workspace root (never the root itself).
 * @param ctx - plugin context.
 * @param pathValue - requested absolute path.
 * @param sessionIdValue - owning session id.
 * @returns the real path removed.
 * @throws {OpsError} 400/403/404 on invalid input, ownership or fence failures.
 */
export async function deleteProducedFile(ctx, pathValue, sessionIdValue) {
  const id = assertSessionId(sessionIdValue)
  if (typeof pathValue !== 'string' || pathValue === '') throw new OpsError('path is required', 400, 'bad-request')
  const requested = resolve(pathValue)
  let target = requested
  try {
    target = await realpath(requested)
  } catch {
    // A vanished file still goes through the fences below before rm is skipped.
  }
  let info
  try {
    info = await stat(target)
  } catch {
    throw new OpsError('file not found (it may already be deleted)', 404, 'file-not-found')
  }
  if (info.isDirectory()) throw new OpsError('only files can be deleted, not directories', 403, 'not-a-file')
  const details = await buildDetails(ctx, id)
  const known = new Set()
  for (const file of details.files) {
    known.add(resolve(file.path))
    try {
      known.add(await realpath(file.path))
    } catch {
      // The listed file may be gone; the resolved spelling still counts.
    }
  }
  if (!known.has(target) && !known.has(requested)) {
    throw new OpsError('only files produced by this session can be deleted', 403, 'not-produced-file')
  }
  const roots = await workspaceRoots(ctx)
  if (!isInsideWorkspace(roots, target)) {
    throw new OpsError('only files inside a registered workspace can be deleted', 403, 'outside-workspace')
  }
  await rm(target, { force: true })
  await pruneEmptyDirs(target, roots)
  return { path: target, deleted: true }
}

export { captureServices }
