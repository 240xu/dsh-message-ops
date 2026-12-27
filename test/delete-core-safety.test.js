/**
 * Safety contract of the shared permanent-delete implementation:
 * - a live session that cannot be detached must never lose its disk directory;
 * - deletion serializes through the per-session write lock;
 * - pinned/durable workspace accounting is cleaned after a successful delete;
 * - 0.4 `sessionPersistence.reserveDeletion` is preferred when available and
 *   conflicting/unsupported reservations map to explicit errors.
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('iso-stfix-delete-core-')
const ORIGINAL_HOME = process.env.DSH_HOME
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { deleteSession } = await import('../src/merged/manager/delete-core.js')
const { resetCapturedServicesForTests } = await import('../src/merged/manager/session-data.js')
const { withSessionLock } = await import('../src/write-lock.js')

const BASE = 1799000000000
let seq = 0
const ids = () => `session-44440000-0000-4000-8000-${String(++seq).padStart(12, '0')}`
const bare = id => id.slice('session-'.length)

function seed(id) {
  const dir = path.join(HOME, 'sessions', 'proj', id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'user/message', seq: 2, time: BASE + 2, data: { turn: 1, step: 1, message: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id }] } }, surfaceOp: 'append' },
    { type: 'turn/end', seq: 4, time: BASE + 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/iso-stfix', isSeeded: false, delegationDepth: 0 }, events),
  )
  return dir
}

function makeCtx({ detach, persistence, registry, projRows } = {}) {
  const sessions = {
    get: () => undefined,
    flush: async () => true,
    list: () => [],
  }
  if (detach === 'works' || detach === 'throws' || detach === 'no-entry') {
    sessions.liveEntryFor = detach === 'no-entry' ? () => undefined : session => ({ owner: session })
    sessions.detachEntered = entry => {
      if (detach === 'throws') throw new Error('detach failed')
      if (detach === 'no-entry') throw new Error('no entry to detach')
      sessions.detachedEntries = (sessions.detachedEntries || 0) + 1
      void entry
    }
  }
  const services = {
    sessions,
    agents: { get: () => undefined },
    sessionPersistence: persistence || { list: async () => [], stat: async () => undefined },
    storageDomain: projRows
      ? {
          get: name =>
            name === 'session_projcache'
              ? {
                  table: () => ({
                    get: key => projRows.get(key),
                    delete: async key => {
                      projRows.delete(key)
                      return true
                    },
                  }),
                }
              : undefined,
        }
      : undefined,
    workspaceRegistry:
      registry ||
      {
        list: () => [],
        requireState: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }),
        unarchiveSession: async () => {},
        unpinSession: async () => {},
      },
  }
  const ctx = { get: name => services[name], inject: (_deps, fn) => fn({}), effect: fn => (typeof fn === 'function' ? fn() : fn), on: () => () => {} }
  ctx._services = services
  return ctx
}

/** Build a context whose live session matches `liveId` (two spellings). */
function liveCtx(liveId, detach, extra = {}) {
  const ctx = makeCtx({ ...extra, detach })
  const session = { id: 'live', header: { id: 'live' } }
  ctx._services.sessions.get = id => (id === liveId || id === bare(liveId) ? session : undefined)
  return ctx
}

test('live session without detach primitives: degraded result, files left intact', async () => {
  const SID = ids()
  const dir = seed(SID)
  const projRows = new Map([[SID, { sessionId: SID }]])
  const ctx = liveCtx(SID, 'none', { projRows })
  resetCapturedServicesForTests()
  const out = await deleteSession(ctx, SID)
  assert.equal(out.degraded, 'detach-unavailable')
  assert.equal(out.detached, false)
  assert.equal(out.dirRemoved, false)
  assert.equal(out.projRemoved, false)
  assert.equal(fs.existsSync(path.join(dir, 'session.v4.jsonl.zstd')), true, 'disk log must survive an undetachable live session')
  assert.equal(projRows.has(SID), true, 'projection row must survive degraded deletion')
  assert.ok(Array.isArray(out.warnings) && out.warnings.length > 0)
})

test('live session whose detach throws: degraded result, files left intact', async () => {
  const SID = ids()
  const dir = seed(SID)
  resetCapturedServicesForTests()
  const out = await deleteSession(liveCtx(SID, 'throws'), SID)
  assert.equal(out.degraded, 'detach-unavailable')
  assert.equal(out.detached, false)
  assert.equal(out.dirRemoved, false)
  assert.equal(fs.existsSync(dir), true)
})

test('live session whose entry is missing: degraded result, files left intact', async () => {
  const SID = ids()
  const dir = seed(SID)
  resetCapturedServicesForTests()
  const out = await deleteSession(liveCtx(SID, 'no-entry'), SID)
  assert.equal(out.degraded, 'detach-unavailable')
  assert.equal(fs.existsSync(dir), true)
})

test('live session with working detach: removed from disk', async () => {
  const SID = ids()
  const dir = seed(SID)
  const ctx = liveCtx(SID, 'works')
  resetCapturedServicesForTests()
  const out = await deleteSession(ctx, SID)
  assert.equal(out.detached, true)
  assert.equal(out.dirRemoved, true)
  assert.equal(fs.existsSync(dir), false)
})

test('non-live session still deletes normally', async () => {
  const SID = ids()
  const dir = seed(SID)
  resetCapturedServicesForTests()
  const out = await deleteSession(makeCtx(), SID)
  assert.equal(out.detached, false)
  assert.equal(out.dirRemoved, true)
  assert.equal(fs.existsSync(dir), false)
})

test('delete waits for a task already holding the session lock', async () => {
  const SID = ids()
  const dir = seed(SID)
  const events = []
  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const holding = withSessionLock(SID, async () => {
    events.push('lock-acquired')
    await gate
    events.push('lock-released')
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  resetCapturedServicesForTests()
  const deleting = deleteSession(makeCtx(), SID).then(out => {
    events.push('deleted')
    return out
  })
  await new Promise(resolve => setTimeout(resolve, 40))
  const removedWhileLocked = !fs.existsSync(dir)
  release()
  await holding
  const out = await deleting
  assert.equal(removedWhileLocked, false, 'delete must not touch the directory while another task holds the session lock')
  assert.equal(out.dirRemoved, true)
  assert.deepEqual(events, ['lock-acquired', 'lock-released', 'deleted'])
})

test('pinned cleanup uses both spellings and workspace membership uses durable accounts()', async () => {
  const SID = ids()
  const OTHER = ids()
  const dir = seed(SID)
  const pinned = [SID, OTHER]
  const unpinned = []
  const detached = []
  const workspace = {
    id: 'ws-1',
    sessionIds: [], // filtered projection no longer lists it; accounts() is authoritative
    accounts: id => id === SID,
    detachSession: async id => {
      detached.push(id)
    },
  }
  const registry = {
    list: () => [workspace],
    requireState: () => ({ archivedSessionIds: [], pinnedSessionIds: pinned.slice() }),
    unarchiveSession: async () => {},
    unpinSession: async id => {
      unpinned.push(id)
      const at = pinned.indexOf(id)
      if (at >= 0) pinned.splice(at, 1)
    },
  }
  resetCapturedServicesForTests()
  const out = await deleteSession(makeCtx({ registry }), SID)
  assert.equal(fs.existsSync(dir), false)
  assert.equal(out.dirRemoved, true)
  assert.equal(out.workspaceRemoved, true)
  assert.equal(pinned.includes(SID), false, 'deleted session must be unpinned')
  assert.ok(pinned.includes(OTHER), 'other pinned sessions stay pinned')
  assert.ok(unpinned.includes(SID) && unpinned.includes(bare(SID)), 'unpinSession must be called for both id spellings')
  assert.ok(detached.includes(SID), 'durable workspace account must be detached even when sessionIds projection omits it')
  assert.equal(detached.includes(OTHER), false)
})

test('0.4 reserveDeletion is used and its delete() result counts as directory removal', async () => {
  const SID = ids()
  const dir = seed(SID)
  const reserved = []
  const deleted = []
  const persistence = {
    list: async () => [],
    stat: async id => (id === SID ? { location: { path: path.join(dir, 'session.v4.jsonl.zstd') } } : undefined),
    reserveDeletion: async (id, options) => {
      reserved.push({ id, options })
      return {
        delete: async () => {
          deleted.push(id)
          fs.rmSync(dir, { recursive: true, force: true })
        },
        release: async () => {},
      }
    },
  }
  const controller = new AbortController()
  resetCapturedServicesForTests()
  const out = await deleteSession(makeCtx({ persistence }), SID, { signal: controller.signal })
  assert.equal(reserved.length, 1, 'reserveDeletion must be called on a 0.4 host')
  assert.equal(reserved[0].id, SID)
  assert.equal(reserved[0].options.signal, controller.signal)
  assert.deepEqual(deleted, [SID])
  assert.equal(out.dirRemoved, true, 'reservation.delete() removing the directory must not be reported as a no-op')
  assert.equal(fs.existsSync(dir), false)
})

test('0.4 reservation conflict maps to 409 and leaves the session intact', async () => {
  const SID = ids()
  const dir = seed(SID)
  const persistence = {
    list: async () => [],
    stat: async () => undefined,
    reserveDeletion: async () => {
      const error = new Error('session is owned by a writer')
      error.name = 'SessionAlreadyOwnedError'
      throw error
    },
  }
  resetCapturedServicesForTests()
  await assert.rejects(
    () => deleteSession(makeCtx({ persistence }), SID),
    error => error.status === 409 && error.code === 'session-writer-held',
  )
  assert.equal(fs.existsSync(dir), true, 'a writer conflict must not delete files')
})

test('0.4 unsupported backend maps to 501 and leaves the session intact', async () => {
  const SID = ids()
  const dir = seed(SID)
  const persistence = {
    list: async () => [],
    stat: async () => undefined,
    reserveDeletion: async () => {
      const error = new Error('SQLite Session persistence does not support deletion')
      error.code = 'SESSION_DELETE_UNSUPPORTED'
      throw error
    },
  }
  resetCapturedServicesForTests()
  await assert.rejects(
    () => deleteSession(makeCtx({ persistence }), SID),
    error => error.status === 501 && error.code === 'delete-unsupported',
  )
  assert.equal(fs.existsSync(dir), true)
})

test('0.4 reservation.delete failure maps to 500, releases the reservation and leaves files', async () => {
  const SID = ids()
  const dir = seed(SID)
  let released = 0
  const persistence = {
    list: async () => [],
    stat: async () => undefined,
    reserveDeletion: async () => ({
      delete: async () => {
        throw new Error('disk failure')
      },
      release: async () => {
        released += 1
      },
    }),
  }
  resetCapturedServicesForTests()
  await assert.rejects(
    () => deleteSession(makeCtx({ persistence }), SID),
    error => error.status === 500 && error.code === 'delete-failed',
  )
  assert.equal(released, 1, 'failed delete must release the reservation')
  assert.equal(fs.existsSync(dir), true)
})

test.after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_HOME
  fs.rmSync(HOME, { recursive: true, force: true })
})
