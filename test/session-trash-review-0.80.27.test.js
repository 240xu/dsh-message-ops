/**
 * 0.80.27 · 代码审查回归：sessionsPathEscapeProblem 路径边界与目标类型。
 *
 *  - 目标已存在但不是真实目录（普通文件/FIFO）时，purge/restore 必须 409，不得删除/覆盖；
 *  - 根内以 ".." 开头的合法 project slug（如 "..proj-iso27"）不得被误判为逃逸；
 *  - restore 目标本身为 symlink / dangling symlink 时拒绝且不触碰外部内容。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const { encodeSessionFile } = await import('../src/session-file.js')
const { deleteSessionToTrash, restoreTrash, purgeTrash, trashRoot } = await import('../src/session-trash.js')

const SID = 'session-27000001-0000-4000-8000-000000000001'
const SLUG = '--iso-st27-proj--'
const BASE = 1798000000000

function useHome(t) {
  const home = makeTempDir('iso-st27-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  })
  return home
}

function seedSession(home, slug = SLUG, sid = SID) {
  const dir = path.join(home, 'sessions', slug, sid)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    { type: 'system/message', seq: 2, time: BASE + 2, data: { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 's' }] } }, surfaceOp: 'append' },
    { type: 'user/message', seq: 3, time: BASE + 3, data: { turn: 1, step: 1, message: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '会话标题' }] } }, surfaceOp: 'append' },
    { type: 'step/end', seq: 4, time: BASE + 4, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 6, time: BASE + 6, data: { title: '会话标题', messageSeqs: [], source: { kind: 'user' } } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/iso-st27', delegationDepth: 0 }, events),
  )
  return dir
}

function deleteCtx() {
  const proj = new Map([[SID, { rows: { title: { val: '会话标题' } } }]])
  const projTable = {
    get: k => proj.get(k),
    delete: async k => { proj.delete(k) },
    put: async (k, v) => { proj.set(k, v) },
  }
  const sd = { get: name => (name === 'session_projcache' ? { table: () => projTable } : undefined) }
  return {
    get(name) {
      if (name === 'storageDomain') return sd
      if (name === 'agents') return { get: () => undefined }
      if (name === 'sessions') return { get: () => undefined, flush: async () => {} }
      return undefined
    },
  }
}

const emptyCtx = { get: () => undefined }

function writePendingMoveEntry(home, trashId, sid = SID, slug = SLUG) {
  const now = Date.now()
  const entryRoot = path.join(trashRoot(), trashId)
  fs.mkdirSync(entryRoot, { recursive: true, mode: 0o700 })
  const manifest = {
    version: 1,
    trashId,
    sessionId: sid,
    title: '会话标题',
    state: 'pending-move',
    mode: 'archive',
    purgePending: true,
    deletedAt: now,
    expiresAt: now - 1,
    dirs: [{ rel: path.join(slug, sid), originalSlug: slug, originalName: sid }],
    workspaceIds: [],
  }
  fs.writeFileSync(path.join(entryRoot, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return entryRoot
}

test('pending-move purge 目标为普通文件：409 拒绝删除，文件与条目保留', async t => {
  const home = useHome(t)
  const target = path.join(home, 'sessions', SLUG, SID)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, 'NOT-A-SESSION-DIR')
  const trashId = `${Date.now()}-abcdef28`
  const entryRoot = writePendingMoveEntry(home, trashId)

  await assert.rejects(
    () => purgeTrash(emptyCtx, trashId),
    error => error instanceof Error && error.status === 409 && !String(error.message).includes(home),
  )
  assert.equal(fs.readFileSync(target, 'utf8'), 'NOT-A-SESSION-DIR', '普通文件不得被删除')
  assert.equal(fs.existsSync(entryRoot), true, '条目必须保留等待人工处理')
})

test('根内以 ".." 开头的合法 project slug 不被当作路径逃逸', async t => {
  const home = useHome(t)
  const slug = '..proj-iso27'
  seedSession(home, slug)
  const out = await deleteSessionToTrash(deleteCtx(), SID, '会话标题')
  assert.equal(out.ok, true)
  const entryRoot = path.join(trashRoot(), out.trashId)
  assert.equal(fs.existsSync(entryRoot), true, '前置：条目已创建')

  const result = await purgeTrash(emptyCtx, out.trashId)
  assert.equal(result.ok, true, 'in-root 的 ..proj slug 不得被误判为逃逸')
  assert.equal(fs.existsSync(entryRoot), false, '成功 purge 后条目应移除')
})

test('restore 目标本身为指向外部的 symlink：409 拒绝，外部目录与载荷/条目保留', async t => {
  const home = useHome(t)
  seedSession(home)
  const out = await deleteSessionToTrash(deleteCtx(), SID, '会话标题')
  const entryRoot = path.join(trashRoot(), out.trashId)
  const payload = path.join(entryRoot, 'data', SLUG, SID)
  const outside = path.join(home, 'outside')
  fs.mkdirSync(outside, { recursive: true })
  const sentinel = path.join(outside, 'sentinel.txt')
  fs.writeFileSync(sentinel, 'OUTSIDE-TARGET')
  const target = path.join(home, 'sessions', SLUG, SID)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.symlinkSync(outside, target)

  await assert.rejects(
    () => restoreTrash(emptyCtx, out.trashId),
    error => error instanceof Error && error.status === 409 && !String(error.message).includes(outside),
  )
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'OUTSIDE-TARGET')
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true, 'symlink 本身不被改动')
  assert.equal(fs.existsSync(payload), true, '载荷必须留在回收站')
  assert.equal(fs.existsSync(entryRoot), true, '条目必须保留')
})

test('restore 目标本身为 dangling symlink：409 拒绝，symlink 与载荷/条目保留', async t => {
  const home = useHome(t)
  seedSession(home)
  const out = await deleteSessionToTrash(deleteCtx(), SID, '会话标题')
  const entryRoot = path.join(trashRoot(), out.trashId)
  const payload = path.join(entryRoot, 'data', SLUG, SID)
  const target = path.join(home, 'sessions', SLUG, SID)
  const missing = path.join(home, 'missing-target')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.symlinkSync(missing, target)

  await assert.rejects(
    () => restoreTrash(emptyCtx, out.trashId),
    error => error instanceof Error && error.status === 409 && !String(error.message).includes(home),
  )
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true)
  assert.equal(fs.existsSync(payload), true)
  assert.equal(fs.existsSync(entryRoot), true)
})
