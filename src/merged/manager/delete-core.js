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
import { lstat, rm, stat, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import {
  OpsError,
  assertSessionId,
  buildDetails,
  captureServices,
  findSessionDirs,
  isInsideWorkspace,
  pruneEmptyDirs,
  snapshotParentDirs,
  serviceOf,
  sessionExists,
  sessionsRoot,
  variantsOf,
  workspaceRoots,
} from './session-data.js'
import { cascadeDescendantsOf } from '../../session-cascade.js'
import { workspaceAccounts, workspaceEntitiesFor } from '../../host-meta.js'
import { withSessionLock } from '../../write-lock.js'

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
 * @returns `{live, detached}`: whether a live entry exists and whether it was detached.
 */
function detachLive(ctx, id) {
  const sessions = serviceOf(ctx, 'sessions')
  if (sessions === undefined || typeof sessions.get !== 'function') return { live: false, detached: false }
  let live = false
  for (const variant of variantsOf(id)) {
    let session
    try {
      session = sessions.get(variant)
    } catch {
      // Isolated namespace without that entry: keep trying the other spelling.
      continue
    }
    if (session === undefined || session === null) continue
    live = true
    if (typeof sessions.liveEntryFor !== 'function' || typeof sessions.detachEntered !== 'function') continue
    try {
      const entry = sessions.liveEntryFor(session)
      if (entry === undefined || entry === null) continue
      sessions.detachEntered(entry)
      return { live: true, detached: true }
    } catch {
      // The next variant may still own the entry; keep trying before degrading.
    }
  }
  return { live, detached: false }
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

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function isOwnedError(error) {
  return Boolean(error && (error.name === 'SessionAlreadyOwnedError' || error.code === 'SESSION_ALREADY_OWNED'))
}

function writerHeldError(detached) {
  return new OpsError(
    detached
      ? 'session is held by an active writer; the live session view was detached to release its writer and the session files were left in place — stop the other writer (another host or reservation) and retry'
      : 'session is held by an active writer; stop it and retry',
    409,
    'session-writer-held',
  )
}

/** 已永久删除子代理的不可逆部分成功说明。 */
function deletedChildrenNote(deletedChildren) {
  return deletedChildren.length > 0
    ? `; previously deleted subagent session(s) were permanently removed: ${deletedChildren.join(', ')}`
    : ''
}

/**
 * Non-mutating check whether a live session can be detached before any
 * subagent is permanently removed. Mirrors `detachLive`'s feature detection.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns `{live, canDetach}`.
 */
function liveDetachState(ctx, id) {
  const sessions = serviceOf(ctx, 'sessions')
  if (sessions === undefined || typeof sessions.get !== 'function') return { live: false, canDetach: false }
  let live = false
  for (const variant of variantsOf(id)) {
    let session
    try {
      session = sessions.get(variant)
    } catch {
      continue
    }
    if (session === undefined || session === null) continue
    live = true
    if (typeof sessions.liveEntryFor !== 'function' || typeof sessions.detachEntered !== 'function') continue
    try {
      const entry = sessions.liveEntryFor(session)
      if (entry !== undefined && entry !== null) return { live: true, canDetach: true }
    } catch {
      // The other spelling may still own a live entry.
    }
  }
  return { live, canDetach: false }
}

/**
 * Delete stored history through 0.4's `sessionPersistence.reserveDeletion`
 * when the service exposes it. Returns the reserved id, or `null` on a 0.3
 * host without the primitive. Conflicts and unsupported backends map to
 * explicit errors instead of silently falling back to a raw directory sweep.
 * @param ctx - plugin context.
 * @param id - session id.
 * @param signal - optional cancellation for the reservation.
 * @param retryOwnClose - retry a transient `SessionAlreadyOwnedError` left by
 *   the just-detached live writer's asynchronous close (0.4 JSONL backend).
 * @returns the reserved id, or `null` when the host has no `reserveDeletion`.
 */
async function deleteStoredViaReservation(ctx, id, signal, retryOwnClose = false) {
  const persistence = serviceOf(ctx, 'sessionPersistence')
  if (persistence === undefined || typeof persistence.reserveDeletion !== 'function') return null
  let target = id
  if (typeof persistence.stat === 'function') {
    for (const variant of variantsOf(id)) {
      try {
        if ((await persistence.stat(variant)) !== undefined) {
          target = variant
          break
        }
      } catch {
        // Keep probing the other spelling; the reservation itself decides the final spelling.
      }
    }
  }
  let reservation
  const attempts = retryOwnClose ? 10 : 1
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      reservation = await persistence.reserveDeletion(target, signal !== undefined ? { signal } : undefined)
      break
    } catch (error) {
      if (isOwnedError(error) && attempt + 1 < attempts && !(signal && signal.aborted)) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
        continue
      }
      if (error && (error.code === 'SESSION_DELETE_UNSUPPORTED' || /SESSION_DELETE_UNSUPPORTED/.test(errorText(error)))) {
        throw new OpsError('this session store does not support deletion', 501, 'delete-unsupported')
      }
      if (isOwnedError(error)) throw writerHeldError(retryOwnClose)
      throw new OpsError(`session deletion could not be reserved: ${errorText(error)}`, 500, 'delete-reserve-failed')
    }
  }
  let deleted = false
  try {
    await reservation.delete()
    deleted = true
  } catch (error) {
    if (isOwnedError(error)) throw writerHeldError(retryOwnClose)
    throw new OpsError(`session deletion failed: ${errorText(error)}`, 500, 'delete-failed')
  } finally {
    if (!deleted && reservation && typeof reservation.release === 'function') {
      try {
        await reservation.release()
      } catch {
        // Releasing a failed reservation is best-effort; the original failure wins.
      }
    }
  }
  return target
}

/**
 * Drop the projection-cache rows for both id spellings.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns `true` when at least one row existed and was removed.
 */
async function stripProjection(ctx, id) {
  let table
  try {
    table = serviceOf(ctx, 'storageDomain')?.get?.('session_projcache')?.table?.('sessions')
  } catch (error) {
    // Deleting the files already succeeded; a closed projection unit is a
    // best-effort cleanup failure, never an undelete.
    console.warn(
      '[message-ops] projection cleanup degraded:',
      error instanceof Error ? error.message : String(error),
    )
    return false
  }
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
 * Detach the session from workspace accounting (durable `accounts()` when
 * available, else the `sessionIds` projection) and from the registry-global
 * archive/pin sets. Runs only after the log is confirmed gone.
 * @param ctx - plugin context.
 * @param id - session id.
 * @returns `true` when accounting referenced the session.
 */
async function stripWorkspaceAccounting(ctx, id) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (registry === undefined) return false
  const variants = variantsOf(id)
  let removed = false
  for (const workspace of workspaceEntitiesFor(registry, variants)) {
    if (!workspaceAccounts(workspace, variants)) continue
    if (typeof workspace.detachSession !== 'function') continue
    for (const variant of variants) {
      let member = false
      if (typeof workspace.accounts === 'function') {
        try {
          member = workspace.accounts(variant) === true
        } catch {
          // Fall through to the sessionIds projection.
        }
      }
      if (!member) {
        const ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
        member = ids.includes(variant)
      }
      if (!member) continue
      try {
        await workspace.detachSession(variant)
        removed = true
      } catch {
        // A single workspace's detach failure must not block the deletion.
      }
    }
  }
  if (typeof registry.requireState === 'function' && typeof registry.unarchiveSession === 'function') {
    try {
      const archived = registry.requireState().archivedSessionIds
      if (Array.isArray(archived)) {
        for (const variant of variants) {
          if (!archived.includes(variant)) continue
          await registry.unarchiveSession(variant)
          removed = true
        }
      }
    } catch {
      // Archive-set cleanup is best-effort; the orphaning sweep on next delete
      // removes stale ids.
    }
  }
  let pinnedBefore = false
  try {
    const direct = registry.pinnedSessionIds
    if (Array.isArray(direct) && direct.some(x => variants.includes(x))) pinnedBefore = true
  } catch {
    // Registry does not expose the set as a property; check requireState below.
  }
  if (!pinnedBefore && typeof registry.requireState === 'function') {
    try {
      const pinned = registry.requireState().pinnedSessionIds
      if (Array.isArray(pinned) && pinned.some(x => variants.includes(x))) pinnedBefore = true
    } catch {
      // Leave pinnedBefore false; unpinSession is still attempted below.
    }
  }
  if (typeof registry.unpinSession === 'function') {
    for (const variant of variants) {
      try {
        await registry.unpinSession(variant)
        if (pinnedBefore) removed = true
      } catch {
        // Pinned marker cleanup is best-effort.
      }
    }
  } else if (typeof registry.setState === 'function' && pinnedBefore) {
    try {
      const state = typeof registry.requireState === 'function' ? registry.requireState() : null
      if (state && Array.isArray(state.pinnedSessionIds)) {
        const next = state.pinnedSessionIds.filter(x => !variants.includes(x))
        if (next.length !== state.pinnedSessionIds.length) {
          await registry.setState({ ...state, pinnedSessionIds: next })
          removed = true
        }
      }
    } catch {
      // Pinned marker cleanup is best-effort.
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
  const lockOptions = opts && (opts.signal !== undefined || opts.timeoutMs !== undefined)
    ? { signal: opts.signal, timeoutMs: opts.timeoutMs }
    : undefined
  return withSessionLock(id, () => deleteSessionUnderLock(ctx, id, opts), lockOptions)
}

/**
 * Permanently delete one session while the caller already holds its session lock.
 * @param ctx - plugin context.
 * @param rawId - requested session id in either spelling.
 * @param opts - `{cascade?: boolean, signal?: AbortSignal}`.
 * @returns what each stage removed, for the client's reload decision.
 * @throws {OpsError} 400 on an invalid id, 404 when nothing knows the id, 409 on
 *   a 0.4 writer conflict or an undetachable cascaded subagent, 500 when a
 *   directory survives the sweep or 0.4 deletion fails, 501 when the session
 *   store cannot delete.
 */
export async function deleteSessionUnderLock(ctx, rawId, opts) {
  const id = assertSessionId(rawId)
  if (!(await sessionExists(ctx, id))) throw new OpsError('session not found', 404, 'session-not-found')
  // Preflight the root's live-detach capability before removing any subagent:
  // a root that stays loaded cannot lose its hidden subagents irreversibly.
  const liveState = liveDetachState(ctx, id)
  if (liveState.live && !liveState.canDetach) {
    const stopped = await stopAgent(ctx, id)
    const flushed = await flushLive(ctx, id)
    return {
      sessionId: id,
      stopped,
      flushed,
      detached: false,
      dirRemoved: false,
      projRemoved: false,
      workspaceRemoved: false,
      dirs: [],
      degraded: 'detach-unavailable',
      warnings: [
        'this host keeps the session loaded in memory and exposes no working detach primitive; its files were left in place',
      ],
    }
  }
  // 0.78.0: subagent descendants are part of the session tree. Deleting a parent
  // must not leave hidden subagent sessions orphaned on disk. Descendants go
  // first (deepest first); if one fails the parent stays so the user can retry.
  const cascade = !(opts && opts.cascade === false)
  const lineage = cascade ? cascadeDescendantsOf(id, { root: sessionsRoot() }) : null
  if (lineage && lineage.truncated) {
    throw new OpsError(
      'session lineage scan was truncated (more than 5000 sessions or nesting deeper than 64); refusing to delete because hidden subagent sessions could be left orphaned — verify the session subtree is complete, then retry',
      409,
      'delete-cascade-truncated',
    )
  }
  const descendants = lineage ? lineage.descendants : []
  const cascaded = []
  for (const childId of descendants) {
    try {
      const child = await deleteSession(ctx, childId, {
        cascade: false,
        ...(opts && opts.signal !== undefined ? { signal: opts.signal } : {}),
      })
      if (child && child.degraded) {
        throw new OpsError(
          `subagent session ${childId} is still loaded by the host and could not be detached; the parent session was left in place${deletedChildrenNote(cascaded)}`,
          409,
          'delete-cascade-degraded',
        )
      }
      cascaded.push(child.sessionId || childId)
    } catch (error) {
      if (error && error.status === 404) continue
      if (error instanceof OpsError && error.code === 'delete-cascade-degraded') throw error
      const status = error && Number.isSafeInteger(error.status) ? error.status : 500
      const message = error && error.message ? error.message : String(error)
      throw new OpsError(
        `failed to delete subagent session ${childId}: ${message}${deletedChildrenNote(cascaded)}`,
        status,
        'delete-cascade-failed',
      )
    }
  }
  try {
    const stopped = await stopAgent(ctx, id)
    const flushed = await flushLive(ctx, id)
    const { live, detached } = detachLive(ctx, id)
    if (live && !detached) {
      return {
        sessionId: id,
        stopped,
        flushed,
        detached: false,
        dirRemoved: false,
        projRemoved: false,
        workspaceRemoved: false,
        dirs: [],
        degraded: 'detach-unavailable',
        warnings: [
          'this host keeps the session loaded in memory and exposes no working detach primitive; its files were left in place',
          ...(cascaded.length > 0
            ? [`subagent session(s) were permanently deleted before the root deletion degraded: ${cascaded.join(', ')}`]
            : []),
        ],
        ...(cascaded.length > 0 ? { cascaded } : {}),
      }
    }
    // A live detach makes the persistence writer close asynchronously; retry
    // the request briefly so that close does not surface as a writer conflict.
    const reservedId = await deleteStoredViaReservation(ctx, id, opts && opts.signal, detached)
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
    const dirRemoved = firstPass.removed || secondPass.removed || thirdPass.removed || reservedId !== null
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
  } catch (error) {
    if (cascaded.length > 0 && error instanceof Error) {
      error.message = `${error.message}${deletedChildrenNote(cascaded)}`
    }
    throw error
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
  let entryInfo
  try {
    entryInfo = await lstat(requested)
  } catch {
    throw new OpsError('file not found (it may already be deleted)', 404, 'file-not-found')
  }
  const isSymlink = entryInfo.isSymbolicLink()
  let target = requested
  try {
    target = await realpath(requested)
  } catch {
    throw new OpsError('file not found (it may already be deleted)', 404, 'file-not-found')
  }
  let info
  try {
    info = await stat(target)
  } catch {
    throw new OpsError('file not found (it may already be deleted)', 404, 'file-not-found')
  }
  if (info.isDirectory()) throw new OpsError('only files can be deleted, not directories', 403, 'not-a-file')
  if (!info.isFile()) {
    throw new OpsError('only regular files can be deleted (directories, FIFOs, sockets, and devices are refused)', 403, 'not-a-file')
  }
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
  if (isSymlink) {
    // Deleting a path whose final component is a symbolic link must remove the
    // link itself, never the resolved target. Both the link entry and its
    // resolved target must stay inside a registered workspace.
    const linkDir = await realpath(dirname(requested))
    const linkPath = join(linkDir, basename(requested))
    if (!isInsideWorkspace(roots, linkPath) || !isInsideWorkspace(roots, target)) {
      throw new OpsError('only files inside a registered workspace can be deleted', 403, 'outside-workspace')
    }
    const before = await snapshotParentDirs(linkPath, roots)
    await rm(linkPath, { force: true })
    await pruneEmptyDirs(linkPath, roots, before)
    return { path: linkPath, deleted: true }
  }
  if (!isInsideWorkspace(roots, target)) {
    throw new OpsError('only files inside a registered workspace can be deleted', 403, 'outside-workspace')
  }
  const before = await snapshotParentDirs(target, roots)
  await rm(target, { force: true })
  await pruneEmptyDirs(target, roots, before)
  return { path: target, deleted: true }
}

export { captureServices }
