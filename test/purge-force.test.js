/**
 * 0.64.0 · 「宿主仍加载着会话」时的**强制**永久删除。
 *
 * 语义：`force:true` 时立即删掉整个会话目录（父目录消失 → 宿主下一次
 * `open(path,'a')` 得到 ENOENT，不会在旧路径新建半截日志），并清回收站条目与
 * 宿主元数据；正在跑回合的会话仍 409（不能与写入抢文件）。
 *
 * 与 `purge-deferred.test.js` 的关系：那个文件锁的是默认（不 force）的延后路径，
 * 这里锁显式的强删路径；两者共用同一夹具。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-force-')
const { purgeTrash, trashRoot } = await import('../src/session-trash.js')

const SID = 'session-f0640000-0000-4000-8000-000000000001'
const SLUG = 'proj-force'
const TRASH_ID = '1797100000000-abcdef12'

/** live / running / metadata 都由这几个桩决定（与生产同一判据）。 */
function makeCtx({ live = true, running = false } = {}) {
  return {
    get(name) {
      if (name === 'sessions') return { get: id => (live ? { id } : undefined) }
      if (name === 'agents') return { get: id => (running ? { status: 'running' } : undefined) }
      return undefined
    },
    inject() {},
    effect: fn => fn(),
  }
}

function makePendingMove() {
  const sessionDir = path.join(process.env.DSH_HOME, 'sessions', SLUG, SID)
  fs.mkdirSync(sessionDir, { recursive: true })
  fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'seeded')
  const entry = path.join(trashRoot(), TRASH_ID)
  fs.mkdirSync(entry, { recursive: true })
  fs.writeFileSync(
    path.join(entry, 'manifest.json'),
    JSON.stringify({
      version: 1,
      trashId: TRASH_ID,
      sessionId: SID,
      title: '强制删除会话',
      state: 'pending-move',
      mode: 'archive',
      deletedAt: 1797100000000,
      expiresAt: 1797704800000,
      dirs: [{ rel: path.join(SLUG, SID), originalSlug: SLUG, originalName: SID }],
    }),
  )
  return { sessionDir, entry }
}

test('live + force：立即删目录与条目，返回 forced:true（不等重启）', async () => {
  const { sessionDir, entry } = makePendingMove()
  const result = await purgeTrash(makeCtx({ live: true }), TRASH_ID, { force: true })
  assert.equal(result.ok, true)
  assert.equal(result.forced, true)
  assert.equal(result.deferred, undefined, '强制路径不得再返回 deferred')
  assert.equal(fs.existsSync(sessionDir), false, '整个会话目录必须被删（父目录不存在 → 宿主 append 会 ENOENT）')
  assert.equal(fs.existsSync(entry), false, '回收站条目必须被删')
})

test('live + force + 运行中：409 且文件/清单零改动（不与写入抢文件）', async () => {
  const { sessionDir, entry } = makePendingMove()
  await assert.rejects(
    () => purgeTrash(makeCtx({ live: true, running: true }), TRASH_ID, { force: true }),
    err => err.status === 409 && /running/.test(err.message),
  )
  assert.equal(fs.existsSync(path.join(sessionDir, 'session.v4.jsonl.zstd')), true)
  assert.equal(fs.existsSync(entry), true)
  const manifest = JSON.parse(fs.readFileSync(path.join(entry, 'manifest.json'), 'utf8'))
  assert.equal(manifest.purgePending, undefined, '被 409 拒绝时不得写 purgePending')
})

test('live 但不 force：仍是延后（默认安全路径未被强删改动）', async () => {
  const { sessionDir, entry } = makePendingMove()
  const result = await purgeTrash(makeCtx({ live: true }), TRASH_ID)
  assert.equal(result.deferred, true)
  assert.equal(fs.existsSync(entry), true)
  const manifest = JSON.parse(fs.readFileSync(path.join(entry, 'manifest.json'), 'utf8'))
  assert.equal(manifest.purgePending, true)
  assert.equal(fs.existsSync(path.join(sessionDir, 'session.v4.jsonl.zstd')), true, '非强制不得动文件')
})

test('非 live + force：按普通 purge 删除（forced 标记如实）', async () => {
  const { sessionDir, entry } = makePendingMove()
  const result = await purgeTrash(makeCtx({ live: false }), TRASH_ID, { force: true })
  assert.equal(result.ok, true)
  assert.equal(result.forced, true)
  assert.equal(fs.existsSync(sessionDir), false)
  assert.equal(fs.existsSync(entry), false)
})

test('force 只认严格的 true（"true"/1 都按默认延后处理）', async () => {
  const { sessionDir, entry } = makePendingMove()
  const result = await purgeTrash(makeCtx({ live: true }), TRASH_ID, { force: 'true' })
  assert.equal(result.deferred, true, '字符串 "true" 不得被当成强制')
  assert.equal(fs.existsSync(path.join(sessionDir, 'session.v4.jsonl.zstd')), true)
  assert.equal(fs.existsSync(entry), true)
})
