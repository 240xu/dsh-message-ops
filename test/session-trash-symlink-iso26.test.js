/**
 * 0.80.26 · 回收站恢复/彻底删除不得沿 sessions 根下的 symlink 逃逸（iso-st26）。
 *
 * 场景：删除后 `sessions/<slug>` 被替换成指向 sessions 根之外的 symlink。
 *  - restore 旧实现直接 rename 载荷到 `sessions/<slug>/<id>`，跟随父级 symlink 把
 *    会话目录写进外部目录；
 *  - pending-move 的 purge / purgeExpired / sweepDeferredPurges 旧实现直接
 *    rmSync(`sessions/<slug>/<id>`)，跟随父级 symlink 递归删掉外部目录。
 * 修复后必须拒绝并保留回收站条目，外部哨兵文件与目录零改动。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const { encodeSessionFile } = await import('../src/session-file.js')
const {
  deleteSessionToTrash,
  restoreTrash,
  purgeTrash,
  listTrash,
  sweepDeferredPurges,
  trashRoot,
} = await import('../src/session-trash.js')

const SID = 'session-26000001-0000-4000-8000-000000000001'
const SLUG = '--iso-st26-proj--'
const BASE = 1797900000000

function useHome(t) {
  const home = makeTempDir('iso-st26-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  })
  return home
}

function seedSession(home, sid = SID) {
  const dir = path.join(home, 'sessions', SLUG, sid)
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
    encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/iso-st26', delegationDepth: 0 }, events),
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

test('restoreTrash：sessions/<slug> 被替换为 symlink 时拒绝恢复，外部目录零改动', async t => {
  const home = useHome(t)
  seedSession(home)
  const out = await deleteSessionToTrash(deleteCtx(), SID, '会话标题')
  assert.equal(out.ok, true)
  const entryRoot = path.join(trashRoot(), out.trashId)
  const payload = path.join(entryRoot, 'data', SLUG, SID)
  assert.equal(fs.existsSync(payload), true, '载荷必须先真实存在于回收站')

  // 删除后把项目目录换成指向外部的 symlink（外部目录里放哨兵，但**没有**同名会话目录）
  const outside = path.join(home, 'outside')
  fs.mkdirSync(outside, { recursive: true })
  const sentinel = path.join(outside, 'sentinel.txt')
  fs.writeFileSync(sentinel, 'OUTSIDE')
  fs.rmSync(path.join(home, 'sessions', SLUG), { recursive: true, force: true })
  fs.symlinkSync(outside, path.join(home, 'sessions', SLUG))

  await assert.rejects(
    () => restoreTrash(emptyCtx, out.trashId),
    error => error instanceof Error && error.status === 409 && !String(error.message).includes(outside),
  )
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'OUTSIDE', '外部哨兵文件不得被改动/删除')
  assert.equal(fs.existsSync(path.join(outside, SID)), false, '不得把会话目录恢复到 sessions 根之外')
  assert.equal(fs.existsSync(payload), true, '恢复被拒后载荷必须留在回收站')
  assert.equal(fs.existsSync(entryRoot), true, '恢复被拒后条目必须保留')
  assert.equal(fs.lstatSync(path.join(home, 'sessions', SLUG)).isSymbolicLink(), true, 'symlink 本身不动')
})

test('purgeTrash(pending-move)：sessions/<slug> 为 symlink 时拒绝删除外部会话目录，条目保留', async t => {
  const home = useHome(t)
  const outside = path.join(home, 'outside')
  const sidDir = path.join(outside, SID)
  fs.mkdirSync(sidDir, { recursive: true })
  const sentinel = path.join(sidDir, 'sentinel.txt')
  fs.writeFileSync(sentinel, 'OUTSIDE-DO-NOT-DELETE')
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
  fs.symlinkSync(outside, path.join(home, 'sessions', SLUG))
  const trashId = `${Date.now()}-abcdef26`
  const entryRoot = writePendingMoveEntry(home, trashId)

  await assert.rejects(
    () => purgeTrash(emptyCtx, trashId),
    error => error instanceof Error && error.status === 409 && !String(error.message).includes(outside),
  )
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'OUTSIDE-DO-NOT-DELETE', '外部会话文件不得被递归删除')
  assert.equal(fs.existsSync(entryRoot), true, '条目必须保留等待人工处理')
  assert.equal(fs.existsSync(sidDir), true, '外部会话目录必须完整保留')
})

test('sweepDeferredPurges / listTrash 过期清理：symlink 目标不得被跟随删除，条目保留', async t => {
  const home = useHome(t)
  const outside = path.join(home, 'outside')
  const sidDir = path.join(outside, SID)
  fs.mkdirSync(sidDir, { recursive: true })
  const sentinel = path.join(sidDir, 'sentinel.txt')
  fs.writeFileSync(sentinel, 'OUTSIDE-SWEEP')
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
  fs.symlinkSync(outside, path.join(home, 'sessions', SLUG))
  const trashId = `${Date.now()}-abcdef27`
  const entryRoot = writePendingMoveEntry(home, trashId)

  // 启动清扫：不得跟随 symlink 删除外部目录；条目保留
  const swept = await sweepDeferredPurges(emptyCtx)
  assert.equal(swept.swept.includes(trashId), false, '不安全的条目不得被清扫')
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'OUTSIDE-SWEEP', 'sweep 不得删除外部哨兵')
  assert.equal(fs.existsSync(entryRoot), true, 'sweep 后条目保留')

  // 列表过期清理：同样不得跟随 symlink；条目继续列出
  const listed = await listTrash(emptyCtx, { purgeExpired: true, now: Date.now() + 1000 })
  assert.ok(listed.some(e => e.trashId === trashId), '不安全的过期条目必须继续列出')
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'OUTSIDE-SWEEP', 'listTrash 过期清理不得删除外部哨兵')
  assert.equal(fs.existsSync(entryRoot), true, 'listTrash 后条目保留')
})
