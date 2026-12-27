/**
 * 0.80.2 修复：restoreTrash 的 archive / pending-move 恢复必须 fail-closed 且
 * 不能留下幽灵投影行。
 *
 * 旧行为：
 *  1. archive 模式（trashed, mode=archive）在 registry 缺失时静默跳过 unarchive，
 *     搬回文件、恢复投影、删掉清单并返回 200 —— 会话其实仍在 archived 集合里，
 *     侧栏永远看不到，用户也失去重试入口；
 *  2. pending-move / archive 分支先 restoreProjection 再 unarchiveByVariant；
 *     unarchive 失败（409）时投影行已经写回，留下「有行、仍归档」的幽灵状态。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { encodeSessionFile, OpsError, sessionsRoot } = await import('../src/session-file.js')
const { restoreTrash, trashRoot } = await import('../src/session-trash.js')

const SID = 'session-22222222-3333-4444-8555-666666666666'
const TRASH_ID = '1798000000000-abcdef12'

function seedPayload(dir, id) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/project', delegationDepth: 0 }, []),
  )
}

function setupTrash(t, { state = 'trashed', mode = 'archive', archived = true } = {}) {
  const home = makeTempDir('iso-compatfix-restore-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  const entryRoot = path.join(trashRoot(), TRASH_ID)
  const rel = path.join('proj', SID)
  const payload = path.join(entryRoot, 'data', rel)
  if (state === 'trashed') seedPayload(payload, SID)
  const projRows = [{ key: SID, row: { sessionId: SID, rows: { title: { val: '标题' } } } }]
  const manifest = {
    version: 1,
    trashId: TRASH_ID,
    sessionId: SID,
    title: '标题',
    state,
    mode,
    deletedAt: 1798000000000,
    expiresAt: 1798604800000,
    dirs: [{ rel, originalSlug: 'proj', originalName: SID }],
    projRows,
    workspaceIds: ['ws-1'],
    archived,
    pinned: false,
  }
  fs.mkdirSync(entryRoot, { recursive: true })
  fs.writeFileSync(path.join(entryRoot, 'manifest.json'), JSON.stringify(manifest))
  return { home, entryRoot, payload, rel, manifest }
}

function makeCtx({ unarchiveRejects = false, registryPresent = true } = {}) {
  const proj = new Map()
  const archived = new Set([SID])
  const calls = { unarchive: [], pin: [], archive: [] }
  const registry = {
    get archivedSessionIds() {
      return [...archived]
    },
    async archiveSession(id) {
      calls.archive.push(id)
      archived.add(id)
    },
    async unarchiveSession(id) {
      calls.unarchive.push(id)
      if (unarchiveRejects) throw new Error('injected unarchive failure')
      if (!archived.has(id)) return
      archived.delete(id)
    },
    async pinSession(id) {
      calls.pin.push(id)
    },
  }
  const projectionTable = {
    get: key => proj.get(key),
    put: async (key, value) => { proj.set(key, value) },
    delete: async key => { proj.delete(key) },
  }
  const sd = {
    get(name) {
      if (name === 'session_projcache') return { table: () => projectionTable }
      return undefined
    },
  }
  const services = {
    storageDomain: sd,
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
    ...(registryPresent ? { workspaceRegistry: registry } : {}),
  }
  return {
    ctx: {
      ...(registryPresent ? { workspaceRegistry: registry } : {}),
      get: name => services[name],
      inject: (_d, f) => f({}),
      effect: f => (typeof f === 'function' ? f() : f),
      on: () => () => {},
    },
    proj,
    archived,
    calls,
  }
}

test('archive 模式恢复：registry 缺失 → 409 且文件/清单/投影零改动', async (t) => {
  const { entryRoot, payload } = setupTrash(t)
  const { ctx, proj } = makeCtx({ registryPresent: false })
  const target = path.join(sessionsRoot(), 'proj', SID)
  await assert.rejects(
    () => restoreTrash(ctx, TRASH_ID),
    err => err instanceof OpsError && err.status === 409 && /workspace service is unavailable|cancel the archive/i.test(err.message),
  )
  assert.equal(fs.existsSync(target), false, '不得把文件搬回 sessions/')
  assert.equal(fs.existsSync(payload), true, '载荷必须留在回收站')
  assert.equal(fs.existsSync(path.join(entryRoot, 'manifest.json')), true, '清单不得被删')
  assert.equal(proj.has(SID), false, '投影行不得恢复')
})

test('archive 模式恢复：unarchive 失败 → 不留幽灵投影，文件回滚到回收站', async (t) => {
  const { entryRoot, payload } = setupTrash(t)
  const { ctx, proj } = makeCtx({ unarchiveRejects: true })
  const target = path.join(sessionsRoot(), 'proj', SID)
  await assert.rejects(
    () => restoreTrash(ctx, TRASH_ID),
    err => err instanceof OpsError && err.status === 409 && /unarchive failed/.test(err.message),
  )
  assert.equal(proj.has(SID), false, 'unarchive 失败前不得恢复投影行（否则留下幽灵投影）')
  assert.equal(fs.existsSync(target), false, '文件必须回滚出 sessions/')
  assert.equal(fs.existsSync(payload), true, '载荷回到回收站')
  assert.equal(fs.existsSync(path.join(entryRoot, 'manifest.json')), true, '条目保留以便重试')
})

test('pending-move 恢复：unarchive 失败 → 投影行不得恢复', async (t) => {
  const { entryRoot } = setupTrash(t, { state: 'pending-move', mode: 'archive' })
  const { ctx, proj, archived } = makeCtx({ unarchiveRejects: true })
  await assert.rejects(
    () => restoreTrash(ctx, TRASH_ID),
    err => err instanceof OpsError && err.status === 409 && /unarchive failed/.test(err.message),
  )
  assert.equal(proj.has(SID), false, 'unarchive 失败时不得写回投影行')
  assert.equal(archived.has(SID), true, '归档状态保持原样')
  assert.equal(fs.existsSync(path.join(entryRoot, 'manifest.json')), true)
})
