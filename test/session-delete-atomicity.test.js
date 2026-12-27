/**
 * 0.80.2 修复：级联删除的根可拒绝性预检与补偿。
 *
 * 问题：单条/批量删除都先删子代理（回收站）或永久删子代理，再处理根会话。
 * 根 archiveSession 失败、根 live 摘除降级或根目录搬移/删除失败时，子代理已经
 * 进回收站甚至被永久删除，响应还可能谎称「nothing was purged」。
 *
 * 语义：
 *   · 删除任何子代理之前先预检根（存在/运行中/标题/archive/live 摘除/目录可写）；
 *   · 根 archive 被拒 → 子代理零改动；
 *   · 回收站模式下根后续失败 → 已进回收站的子代理尽量恢复、根预归档回滚；
 *   · 永久删除模式下根会降级/目录不可写 → 在动任何子代理前拒绝；
 *   · 真正存在但删除失败的子代理仍 fail-closed。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('iso-compatfix-atomic-')
const prevHome = process.env.DSH_HOME
process.env.DSH_HOME = HOME
test.after(() => {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  fs.rmSync(HOME, { recursive: true, force: true })
})

const { encodeSessionFile } = await import('../src/session-file.js')
const { deleteSessionToTrash, purgeSessionDirect, listTrash } = await import('../src/session-trash.js')
const { deleteSessionsBatch } = await import('../src/session-batch.js')

const ROOT = path.join(HOME, 'sessions')
const BASE = 1798000000000

function seed(id, { slug = 'proj', parentSession, origin, title = '会话标题', delegationDepth = 0 } = {}) {
  const dir = path.join(ROOT, slug, id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    { type: 'system/message', seq: 2, time: BASE + 2, data: { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 's' }] } }, surfaceOp: 'append' },
    { type: 'user/message', seq: 3, time: BASE + 3, data: { turn: 1, step: 1, message: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] } }, surfaceOp: 'append' },
    { type: 'step/end', seq: 4, time: BASE + 4, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 6, time: BASE + 6, data: { title, messageSeqs: [], source: { kind: 'user' } } },
  ]
  const header = { type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/atomic', isSeeded: false, delegationDepth, ...(parentSession ? { parentSession } : {}), ...(origin ? { origin } : {}) }
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile(header, events))
  return dir
}

function makeCtx({ live = [], failArchive = [], initiallyArchived = [] } = {}) {
  const norm = id => String(id).replace(/^session-/, '')
  const liveSet = new Set(live.map(norm))
  const failSet = new Set(failArchive.map(norm))
  const archived = new Set(initiallyArchived.map(norm))
  const calls = { archive: [], unarchive: [], pin: [], unpin: [] }
  const services = {
    sessions: {
      get: id => (liveSet.has(norm(id)) ? { id } : undefined),
      flush: async () => {},
      list: () => [],
    },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    workspaceRegistry: {
      get archivedSessionIds() {
        return [...archived]
      },
      async archiveSession(id) {
        calls.archive.push(id)
        if (failSet.has(norm(id))) throw new Error('injected archive refusal')
        archived.add(norm(id))
      },
      async unarchiveSession(id) {
        calls.unarchive.push(id)
        archived.delete(norm(id))
      },
      async pinSession(id) {
        calls.pin.push(id)
      },
      async unpinSession(id) {
        calls.unpin.push(id)
      },
    },
  }
  return {
    ctx: {
      get: name => services[name],
      inject: (_d, f) => f({}),
      effect: f => (typeof f === 'function' ? f() : f),
      on: () => () => {},
    },
    archived,
    calls,
  }
}

function resetHome() {
  fs.rmSync(ROOT, { recursive: true, force: true })
  fs.rmSync(path.join(HOME, 'trash'), { recursive: true, force: true })
  fs.mkdirSync(path.join(ROOT, 'proj'), { recursive: true })
}

let seq = 0
function ids() {
  seq += 1
  const hex = n => String(n).padStart(12, '0')
  return {
    P: `session-aaaa0000-0000-4000-8000-${hex(seq * 3 + 1)}`,
    C: `session-aaaa0000-0000-4000-8000-${hex(seq * 3 + 2)}`,
  }
}

test.beforeEach(resetHome)

test('recycle：根 archive 被拒 → 子代理零改动、无回收站条目', async () => {
  const { P, C } = ids()
  seed(P, { title: '根会话' })
  seed(C, { parentSession: P, origin: 'subagent', title: '子代理', delegationDepth: 1 })
  const { ctx, archived, calls } = makeCtx({ failArchive: [P] })
  await assert.rejects(
    () => deleteSessionToTrash(ctx, P, '根会话'),
    err => err.status === 409 && /archive failed/.test(err.message),
  )
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), true, '根目录保持原样')
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', C)), true, '子代理目录必须零改动')
  assert.deepEqual(await listTrash(ctx), [], '不得留下任何回收站条目')
  assert.equal(archived.has(P.replace(/^session-/, '')), false)
  assert.equal(calls.archive.some(id => String(id).includes(C.replace(/^session-/, ''))), false, '根归档被拒前不得先归档子代理')
})

test('recycle：根搬移失败 → 已进回收站的子代理被恢复、根预归档回滚', async () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return
  const { P, C } = ids()
  const rootSlug = 'rootproj'
  seed(P, { slug: rootSlug, title: '根会话' })
  seed(C, { slug: 'childproj', parentSession: P, origin: 'subagent', title: '子代理', delegationDepth: 1 })
  const rootSlugDir = path.join(ROOT, rootSlug)
  fs.chmodSync(rootSlugDir, 0o555)
  test.after(() => {
    try {
      fs.chmodSync(rootSlugDir, 0o755)
    } catch {
      /* test temp cleanup */
    }
  })
  const { ctx, archived } = makeCtx()
  await assert.rejects(() => deleteSessionToTrash(ctx, P, '根会话'))
  assert.equal(fs.existsSync(path.join(ROOT, rootSlug, P)), true, '根目录保持原位')
  assert.equal(fs.existsSync(path.join(ROOT, 'childproj', C)), true, '子代理必须从回收站恢复回 sessions/')
  assert.deepEqual(await listTrash(ctx), [], '补偿后不得残留回收站条目')
  assert.equal(archived.has(P.replace(/^session-/, '')), false, '根预归档必须回滚')
  assert.equal(archived.has(C.replace(/^session-/, '')), false, '子代理归档必须回滚')
})

test('purge：根 live 且无法摘除 → 返回降级结果，子代理零改动且文案不撒谎', async () => {
  const { P, C } = ids()
  seed(P, { title: '根会话' })
  seed(C, { parentSession: P, origin: 'subagent', title: '子代理', delegationDepth: 1 })
  const { ctx } = makeCtx({ live: [P] })
  const out = await purgeSessionDirect(ctx, P, '根会话')
  assert.equal(out.ok, true)
  assert.equal(out.degraded, 'detach-unavailable')
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), true, '根目录保留')
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', C)), true, '子代理目录必须保留（不可逆删前预检）')
  const joined = (out.warnings || []).join('\n')
  assert.match(joined, /subagent sessions were left untouched/i, '必须说明子代理未处理')
  assert.doesNotMatch(joined, /nothing was purged/i)
})

test('purge：根目录不可写 → 在动任何子代理前拒绝', async () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return
  const { P, C } = ids()
  const rootSlug = 'rootproj'
  seed(P, { slug: rootSlug, title: '根会话' })
  seed(C, { slug: 'childproj', parentSession: P, origin: 'subagent', title: '子代理', delegationDepth: 1 })
  const rootSlugDir = path.join(ROOT, rootSlug)
  fs.chmodSync(rootSlugDir, 0o555)
  test.after(() => {
    try {
      fs.chmodSync(rootSlugDir, 0o755)
    } catch {
      /* test temp cleanup */
    }
  })
  const { ctx } = makeCtx()
  await assert.rejects(
    () => purgeSessionDirect(ctx, P, '根会话'),
    err => err.status === 500 && /nothing was purged/.test(err.message),
  )
  assert.equal(fs.existsSync(path.join(ROOT, rootSlug, P)), true, '根目录保留')
  assert.equal(fs.existsSync(path.join(ROOT, 'childproj', C)), true, '子代理目录必须零改动')
})

test('purge：子代理 live 且无法摘除 → 预检拒绝，根与所有子代理都保留', async () => {
  const { P, C } = ids()
  seed(P, { title: '根会话' })
  seed(C, { parentSession: P, origin: 'subagent', title: '子代理', delegationDepth: 1 })
  const { ctx } = makeCtx({ live: [C] })
  await assert.rejects(
    () => purgeSessionDirect(ctx, P, '根会话'),
    err => err.status === 409 && /subagent session .* could not be detached/.test(err.message) && /nothing was purged/.test(err.message),
  )
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), true)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', C)), true)
})

test('batch recycle：根 archive 被拒 → 子代理零改动、根记失败', async () => {
  const { P, C } = ids()
  seed(P, { title: '根会话' })
  seed(C, { parentSession: P, origin: 'subagent', title: '子代理', delegationDepth: 1 })
  const { ctx } = makeCtx({ failArchive: [P] })
  const out = await deleteSessionsBatch(ctx, { items: [{ sessionId: P, expectedTitle: '根会话' }] })
  assert.equal(out.summary.failed, 1)
  const rootRow = out.results.find(r => r.sessionId === P)
  assert.equal(rootRow.ok, false)
  assert.equal(rootRow.status, 409)
  assert.equal(out.results.some(r => r.sessionId === C), false, '预检失败前不得产生子代理结果')
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), true)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', C)), true)
  assert.deepEqual(await listTrash(ctx), [])
})

test('batch recycle：根搬移失败 → 子代理恢复、根预归档回滚', async () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return
  const { P, C } = ids()
  const rootSlug = 'rootproj'
  seed(P, { slug: rootSlug, title: '根会话' })
  seed(C, { slug: 'childproj', parentSession: P, origin: 'subagent', title: '子代理', delegationDepth: 1 })
  const rootSlugDir = path.join(ROOT, rootSlug)
  fs.chmodSync(rootSlugDir, 0o555)
  test.after(() => {
    try {
      fs.chmodSync(rootSlugDir, 0o755)
    } catch {
      /* test temp cleanup */
    }
  })
  const { ctx, archived } = makeCtx()
  const out = await deleteSessionsBatch(ctx, { items: [{ sessionId: P, expectedTitle: '根会话' }] })
  assert.equal(out.summary.failed >= 1, true)
  const rootRow = out.results.find(r => r.sessionId === P && r.role === 'root')
  assert.equal(rootRow.ok, false)
  const childRow = out.results.find(r => r.sessionId === C)
  assert.equal(childRow && childRow.warning, 'subagent-restored-after-root-failure')
  assert.equal(fs.existsSync(path.join(ROOT, rootSlug, P)), true)
  assert.equal(fs.existsSync(path.join(ROOT, 'childproj', C)), true, '子代理必须恢复回 sessions/')
  assert.deepEqual(await listTrash(ctx), [], '不得残留回收站条目')
  assert.equal(archived.has(P.replace(/^session-/, '')), false)
  assert.equal(archived.has(C.replace(/^session-/, '')), false)
})

test('batch purge：根 live 降级 → 子代理零改动，根记为 degraded', async () => {
  const { P, C } = ids()
  seed(P, { title: '根会话' })
  seed(C, { parentSession: P, origin: 'subagent', title: '子代理', delegationDepth: 1 })
  const { ctx } = makeCtx({ live: [P] })
  const out = await deleteSessionsBatch(ctx, { items: [{ sessionId: P, expectedTitle: '根会话' }], mode: 'purge' })
  const rootRow = out.results.find(r => r.sessionId === P)
  assert.equal(rootRow.degraded, 'detach-unavailable')
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), true)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', C)), true, '子代理目录必须保留')
  assert.equal(out.results.some(r => r.sessionId === C), false)
})

test('batch recycle：根标题不符 → 子代理零改动', async () => {
  const { P, C } = ids()
  seed(P, { title: '正确标题' })
  seed(C, { parentSession: P, origin: 'subagent', title: '子代理', delegationDepth: 1 })
  const { ctx } = makeCtx()
  const out = await deleteSessionsBatch(ctx, { items: [{ sessionId: P, expectedTitle: '错误标题' }] })
  assert.equal(out.summary.failed, 1)
  assert.equal(out.results.find(r => r.sessionId === P).status, 400)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), true)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', C)), true)
  assert.deepEqual(await listTrash(ctx), [])
})
