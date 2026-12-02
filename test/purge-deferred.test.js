/**
 * 0.63.0 · 「宿主仍加载着会话」时的永久删除改为**延后执行**（不再 409 报错）。
 *
 * 语义：用户已经表达「现在永久删除」，但我们不能在宿主仍持有该会话时删文件
 * （宿主可能按路径重开日志，删掉会让它写到一个新文件里）。插件把意图记进清单
 * （`purgePending`），宿主**下次启动**进入 apply 期时补做删除 —— 那时它还没加载
 * 任何会话，可以安全搬掉。本文件用假宿主真执行这两条路径。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-msgops-deferred-'))
const { purgeTrash, listTrash, sweepDeferredPurges, trashRoot } = await import('../src/session-trash.js')
const { apply } = await import('../src/index.js')

const SID = 'session-d0630000-0000-4000-8000-000000000001'
const SLUG = 'proj-deferred'
const TRASH_ID = '1797000000000-abcdef12'

/** 造一个 live / 非 live 的假宿主（sessions.get 是唯一判据）。 */
const makeCtx = (live = true) => ({
  get: name => (name === 'sessions' ? { get: id => (live ? { id } : undefined) } : undefined),
  inject() {},
  effect: fn => fn(),
})

/** 造 pending-move 回收站条目 + 会话目录（文件仍在原位）。 */
function makePendingMove({ purgePending = false } = {}) {
  const sessionDir = path.join(process.env.DSH_HOME, 'sessions', SLUG, SID)
  fs.mkdirSync(sessionDir, { recursive: true })
  fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), 'seeded')
  const entry = path.join(trashRoot(), TRASH_ID)
  fs.mkdirSync(entry, { recursive: true })
  const manifest = {
    version: 1,
    trashId: TRASH_ID,
    sessionId: SID,
    title: '延后删除会话',
    state: 'pending-move',
    mode: 'archive',
    deletedAt: 1797000000000,
    expiresAt: 1797604800000,
    dirs: [{ rel: path.join(SLUG, SID), originalSlug: SLUG, originalName: SID }],
    ...(purgePending ? { purgePending: true, purgePendingAt: 1797000000001 } : {}),
  }
  fs.writeFileSync(path.join(entry, 'manifest.json'), JSON.stringify(manifest))
  return { sessionDir, entry, manifest }
}

const readManifest = entry => JSON.parse(fs.readFileSync(path.join(entry, 'manifest.json'), 'utf8'))

test('live：purge 返回 deferred 且零删除，清单记下 purgePending', async () => {
  const { sessionDir, entry } = makePendingMove()
  const result = await purgeTrash(makeCtx(true), TRASH_ID)
  assert.equal(result.ok, true)
  assert.equal(result.deferred, true, '宿主仍加载时必须延后而不是删')
  assert.match(result.reason, /still loaded in the host/, '必须说明为什么延后')
  assert.match(result.reason, /next starts/, '必须说明什么时候真正删除')
  assert.equal(fs.existsSync(path.join(sessionDir, 'session.v4.jsonl.zstd')), true, '文件不得被删')
  assert.equal(fs.existsSync(entry), true, '回收站条目必须保留（等重启后 sweep）')
  assert.equal(readManifest(entry).purgePending, true, '意图必须落盘')
})

test('非 live 的 pending-move：purge 立即删除（不走延后）', async () => {
  const { sessionDir, entry } = makePendingMove()
  const result = await purgeTrash(makeCtx(false), TRASH_ID)
  assert.equal(result.ok, true)
  assert.equal(result.deferred, undefined, '非 live 必须立即完成')
  assert.equal(fs.existsSync(sessionDir), false, '会话目录必须被删')
  assert.equal(fs.existsSync(entry), false, '回收站条目必须被删')
})

test('sweep：重启后（非 live）删除标了 purgePending 的条目', async () => {
  const { sessionDir, entry } = makePendingMove({ purgePending: true })
  const result = await sweepDeferredPurges(makeCtx(false))
  assert.deepEqual(result.swept, [TRASH_ID])
  assert.equal(fs.existsSync(sessionDir), false)
  assert.equal(fs.existsSync(entry), false)
})

test('sweep：仍 live 时跳过（不删文件、条目保留）', async () => {
  const { sessionDir, entry } = makePendingMove({ purgePending: true })
  const result = await sweepDeferredPurges(makeCtx(true))
  assert.deepEqual(result.swept, [])
  assert.equal(fs.existsSync(path.join(sessionDir, 'session.v4.jsonl.zstd')), true)
  assert.equal(readManifest(entry).purgePending, true)
})

test('sweep：没标 purgePending 的 pending-move 不自动删除（仍可恢复）', async () => {
  const { sessionDir, entry } = makePendingMove()
  const result = await sweepDeferredPurges(makeCtx(false))
  assert.deepEqual(result.swept, [], '用户没点永久删除就不得删')
  assert.equal(fs.existsSync(entry), true)
  assert.equal(fs.existsSync(sessionDir), true)
})

test('listTrash 暴露 pending-move 与 purgePending 状态（UI 据此标注）', async () => {
  makePendingMove({ purgePending: true })
  const entries = await listTrash(makeCtx(true))
  const hit = entries.find(e => e.trashId === TRASH_ID)
  assert.ok(hit)
  assert.equal(hit.state, 'pending-move')
  assert.equal(hit.purgePending, true)
})

test('apply 期自动 sweep：宿主启动后把延后条目真的删掉', async () => {
  // 先造一个「上次运行点了永久删除」的条目，再把 live 关掉（模拟重启后的宿主）。
  makePendingMove({ purgePending: true })
  const ctx = makeCtx(false)
  apply(ctx)
  await new Promise(r => setTimeout(r, 30))
  assert.equal(fs.existsSync(path.join(trashRoot(), TRASH_ID)), false, 'apply 期 sweep 必须完成删除')
})
