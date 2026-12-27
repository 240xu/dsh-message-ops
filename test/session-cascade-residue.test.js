/**
 * 0.4 兼容：`~deleting-*` 删除残留目录不得污染会话谱系，也不能阻断父会话删除。
 *
 * 0.4 宿主删除会话时先把目录 rename 成 `<id>~deleting-<hex>`（会话已从所有
 * 查找中消失，只剩待清理残留）。旧 `buildLineageIndex` 把残留目录当成真实子代理，
 * 父会话删除时先删该子代理 → `findAllSessionDirs` 找不到目录 → 404「session not found」
 * → 父会话删除失败。残留目录应被跳过；header.id 与目录名不一致的目录同样不算。
 */
import test, { beforeEach } from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('iso-compatfix-cascade-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { buildLineageIndex, subagentDescendantsOf } = await import('../src/session-cascade.js')
const { deleteSessionToTrash, purgeSessionDirect, listTrash } = await import('../src/session-trash.js')
const { deleteSessionsBatch } = await import('../src/session-batch.js')

const ROOT = path.join(HOME, 'sessions')
const BASE = 1798000000000

function seed(dirName, header = {}, title = '会话标题') {
  const dir = path.join(ROOT, 'proj', dirName)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    {
      type: 'system/message',
      seq: 2,
      time: BASE + 2,
      data: { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } },
      surfaceOp: 'append',
    },
    {
      type: 'user/message',
      seq: 3,
      time: BASE + 3,
      data: { turn: 1, step: 1, message: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] } },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 4, time: BASE + 4, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 6, time: BASE + 6, data: { title, messageSeqs: [], source: { kind: 'user' } } },
  ]
  const id = typeof header.id === 'string' && header.id !== '' ? header.id : dirName
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/cascade-residue', isSeeded: false, delegationDepth: 0, ...header }, events),
  )
  return dir
}

function makeTrashCtx({ failArchiveFor = [] } = {}) {
  const failKey = id => String(id).replace(/^session-/, '')
  const failing = new Set(failArchiveFor.map(failKey))
  const services = {
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    workspaceRegistry: {
      archivedSessionIds: [],
      archiveSession: async id => {
        if (failing.has(failKey(id))) throw new Error('injected archive failure')
      },
      unarchiveSession: async () => {},
      list: () => [],
    },
  }
  return { get: n => services[n], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} }
}

let seq = 0
const nextIds = () => {
  seq += 1
  const hex = n => String(n).padStart(12, '0')
  return {
    P: `session-abcd0000-0000-4000-8000-${hex(seq * 3 + 1)}`,
    C: `session-abcd0000-0000-4000-8000-${hex(seq * 3 + 2)}`,
    OTHER: `session-abcd0000-0000-4000-8000-${hex(seq * 3 + 3)}`,
  }
}

beforeEach(() => {
  // 每个用例独立 sessions / trash 根，避免前一个用例的回收站条目干扰断言。
  fs.rmSync(ROOT, { recursive: true, force: true })
  fs.rmSync(path.join(HOME, 'trash'), { recursive: true, force: true })
  fs.mkdirSync(path.join(ROOT, 'proj'), { recursive: true })
})

test('buildLineageIndex：跳过 ~deleting- 残留目录，且 header.id 必须与目录名同一会话', () => {
  const { P, C } = nextIds()
  const slug = `idx-${Date.now()}`
  const parentDir = path.join(ROOT, slug, P)
  fs.mkdirSync(parentDir, { recursive: true })
  fs.writeFileSync(
    path.join(parentDir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: P, createdAt: 1, cwd: '/tmp/cascade-residue', delegationDepth: 0 }, []),
  )
  // 0.4 删除残留：目录名带 ~deleting- 中缀，header 仍是子代理会话。
  const residueDir = path.join(ROOT, slug, `${C}~deleting-0a1b2c3d4e5f`)
  fs.mkdirSync(residueDir, { recursive: true })
  fs.writeFileSync(
    path.join(residueDir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: C, createdAt: 1, cwd: '/tmp/cascade-residue', delegationDepth: 1, parentSession: P, origin: 'subagent' }, []),
  )
  // header.id 与目录名不一致：不得把别的 id 挂到 P 名下。
  const mismatchedDir = path.join(ROOT, slug, 'not-any-session-id')
  fs.mkdirSync(mismatchedDir, { recursive: true })
  fs.writeFileSync(
    path.join(mismatchedDir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: 'session-deadbeef-0000-4000-8000-000000000099', createdAt: 1, cwd: '/tmp/cascade-residue', delegationDepth: 1, parentSession: P, origin: 'subagent' }, []),
  )

  const index = buildLineageIndex({ root: ROOT })
  assert.equal(index.byId.has(C), false, '残留目录里的会话不得进入谱系索引')
  assert.equal(index.byId.has(P), true)
  assert.equal(index.childrenOf.get(P)?.includes(C) ?? false, false, '残留子代理不得成为 P 的子节点')
  assert.equal(index.childrenOf.get(P)?.includes('session-deadbeef-0000-4000-8000-000000000099') ?? false, false, '目录名不匹配的 header 不得被索引')
  assert.deepEqual(subagentDescendantsOf(index, P).descendants, [])
})

test('回收站删除父会话：子代理只剩 ~deleting- 残留目录时父会话照常删除（不 404）', async () => {
  const { P, C } = nextIds()
  seed(P, {}, '父会话')
  seed(`${C}~deleting-112233445566`, { id: C, parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  const ctx = makeTrashCtx()
  const out = await deleteSessionToTrash(ctx, P, '父会话')
  assert.equal(out.ok, true)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), false, '父会话目录已移入回收站')
  assert.equal(out.cascaded, undefined, '残留目录不算需要级联删除的子会话')
  const entries = await listTrash(ctx)
  assert.equal(entries.length, 1, '只产生根会话的回收站条目')
  assert.equal(entries[0].sessionId, P)
})

test('永久删除父会话：子代理只剩 ~deleting- 残留目录时父会话照常删净', async () => {
  const { P, C } = nextIds()
  seed(P, {}, '父会话')
  seed(`${C}~deleting-aabbccddeeff`, { id: C, parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  const ctx = makeTrashCtx()
  const out = await purgeSessionDirect(ctx, P, '父会话')
  assert.equal(out.ok, true)
  assert.equal(out.mode, 'purge')
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), false)
})

test('批量删除父会话：子代理只剩 ~deleting- 残留目录时不阻断', async () => {
  const { P, C } = nextIds()
  seed(P, {}, '父会话')
  seed(`${C}~deleting-001122334455`, { id: C, parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  const ctx = makeTrashCtx()
  const out = await deleteSessionsBatch(ctx, { items: [{ sessionId: P, expectedTitle: '父会话' }] })
  assert.equal(out.summary.deleted, 1)
  assert.equal(out.summary.failed, 0)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), false)
})

test('真正存在但删除失败的子代理仍 fail-closed：父会话与子代理都不得被删', async () => {
  const { P, C } = nextIds()
  seed(P, {}, '父会话')
  seed(C, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  const ctx = makeTrashCtx({ failArchiveFor: [C] })
  await assert.rejects(
    () => deleteSessionToTrash(ctx, P, '父会话'),
    err => err.status === 409 && /failed to delete subagent session/.test(err.message),
  )
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), true, '父会话不得被删')
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', C)), true, '失败的子代理目录不得被搬走')
  assert.deepEqual(await listTrash(ctx), [])
})
