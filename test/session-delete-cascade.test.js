/**
 * 0.78.0 · 会话删除级联子代理会话。
 *
 * 规则与批量删除一致：
 *   · `origin === 'subagent'` 的后代随父会话一起删除（深先，回收站条目带 cascadeOf）；
 *   · fork 独立会话不连带；
 *   · 根标题不符 / 任一子代理运行中 → 整个删除中止，零改动；
 *   · 永久删除同样级联，且不留回收站条目。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-delete-cascade-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { deleteSessionToTrash, listTrash, restoreTrashBatch, purgeSessionDirect, trashRoot } = await import('../src/session-trash.js')
const { deleteSession } = await import('../src/merged/manager/delete-core.js')

const ROOT = path.join(HOME, 'sessions')
const BASE = 1798000000000

/** 写一个带完整 turn 的会话（删除需要能解析出标题）。 */
function seed(id, header = {}, title = '会话标题') {
  const dir = path.join(ROOT, 'proj', id)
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
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/cascade-del', isSeeded: false, delegationDepth: 0, ...header }, events),
  )
  return dir
}

function makeTrashCtx({ running = [] } = {}) {
  const runningSet = new Set(running)
  const services = {
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: id => (runningSet.has(id) ? { status: 'running', cancel() {}, whenIdle: async () => {} } : undefined) },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    workspaceRegistry: {
      archivedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
    },
  }
  return { get: n => services[n], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} }
}

function makeManagerCtx() {
  const services = {
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    storageDomain: undefined,
    workspaceRegistry: { list: () => [], requireState: () => ({ archivedSessionIds: [] }) },
  }
  return { get: n => services[n], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} }
}

const ids = n => `session-dede0000-0000-4000-8000-${String(n).padStart(12, '0')}`

test('recycle delete cascades subagents, keeps fork, records cascadeOf and group-restores', async () => {
  const P = ids(1), C1 = ids(2), G = ids(3), C2 = ids(4), F = ids(5), SOLO = ids(6)
  seed(P, {}, '根会话')
  seed(C1, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理 A')
  seed(G, { parentSession: C1, origin: 'subagent', delegationDepth: 2 }, '孙代理')
  seed(C2, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理 B')
  seed(F, { parentSession: P }, 'fork 会话')
  seed(SOLO, {}, '无关会话')
  const ctx = makeTrashCtx()
  const out = await deleteSessionToTrash(ctx, P, '根会话')
  assert.equal(out.ok, true)
  assert.equal(out.cascaded.length, 3, '子 + 孙都要被级联删除')
  for (const id of [P, C1, G, C2]) assert.equal(fs.existsSync(path.join(ROOT, 'proj', id)), false, `${id} 应被删除`)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', F)), true, 'fork 是独立会话，不能连带删除')
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', SOLO)), true, '无关会话不能受影响')
  const entries = await listTrash(ctx)
  assert.equal(entries.length, 4, '根 + 3 个后代进回收站')
  const rootEntry = entries.find(e => e.sessionId === P)
  assert.equal(rootEntry.cascadeOf, undefined)
  const children = entries.filter(e => e.cascadeOf === P)
  assert.equal(children.length, 3, '三条级联条目必须记 cascadeOf')
  const restored = await restoreTrashBatch(ctx, { trashIds: entries.map(e => e.trashId) })
  assert.equal(restored.ok, true)
  assert.equal(restored.failed.length, 0)
  for (const id of [P, C1, G, C2]) assert.equal(fs.existsSync(path.join(ROOT, 'proj', id)), true, `${id} 应被恢复`)
})

test('single delete: title mismatch on root aborts before touching subagents', async () => {
  const P = ids(10), C = ids(11), G = ids(12)
  seed(P, {}, '正确标题')
  seed(C, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  seed(G, { parentSession: C, origin: 'subagent', delegationDepth: 2 }, '孙代理')
  await assert.rejects(() => deleteSessionToTrash(makeTrashCtx(), P, '错误标题'), err => err.status === 400)
  for (const id of [P, C, G]) assert.equal(fs.existsSync(path.join(ROOT, 'proj', id)), true, '标题不符必须零改动')
  assert.deepEqual(await listTrash(makeTrashCtx()), [])
})

test('single delete: running subagent aborts whole delete with zero changes', async () => {
  const P = ids(20), C = ids(21), G = ids(22)
  seed(P, {}, '根会话')
  seed(C, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  seed(G, { parentSession: C, origin: 'subagent', delegationDepth: 2 }, '孙代理')
  const ctx = makeTrashCtx({ running: [G] })
  await assert.rejects(() => deleteSessionToTrash(ctx, P, '根会话'), err => err.status === 409 && /subagent session/.test(err.message))
  for (const id of [P, C, G]) assert.equal(fs.existsSync(path.join(ROOT, 'proj', id)), true, '有子代理运行时父会话与其它子代理都不能被删')
  assert.deepEqual(await listTrash(ctx), [])
})

test('purge delete cascades subagents and leaves no trash entries', async () => {
  const P = ids(30), C = ids(31), G = ids(32), F = ids(33)
  seed(P, {}, '根会话')
  seed(C, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  seed(G, { parentSession: C, origin: 'subagent', delegationDepth: 2 }, '孙代理')
  seed(F, { parentSession: P }, 'fork 会话')
  const ctx = makeTrashCtx()
  const out = await purgeSessionDirect(ctx, P, '根会话')
  assert.equal(out.ok, true)
  assert.equal(out.cascaded.length, 2, '子 + 孙都要被永久删除')
  for (const id of [P, C, G]) assert.equal(fs.existsSync(path.join(ROOT, 'proj', id)), false, `${id} 应被永久删除`)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', F)), true, 'fork 不连带')
  assert.deepEqual(fs.existsSync(trashRoot()) ? fs.readdirSync(trashRoot()) : [], [], '永久删除不得留下回收站条目')
})

test('delete with bare-uuid root still finds session-<uuid> children (mixed spellings)', async () => {
  const P = ids(40), C = ids(41)
  seed(P, {}, '根会话')
  seed(C, { parentSession: P.startsWith('session-') ? P.slice(8) : P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  const ctx = makeTrashCtx()
  const bare = P.slice('session-'.length)
  const out = await deleteSessionToTrash(ctx, bare, '根会话')
  assert.equal(out.ok, true)
  assert.equal(out.cascaded.length, 1, '子代理必须被找到并删除')
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), false)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', C)), false)
})

test('manager delete cascades subagents (permanent delete path)', async () => {
  const P = ids(50), C = ids(51), G = ids(52), F = ids(53)
  seed(P, {}, '根会话')
  seed(C, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  seed(G, { parentSession: C, origin: 'subagent', delegationDepth: 2 }, '孙代理')
  seed(F, { parentSession: P }, 'fork 会话')
  const out = await deleteSession(makeManagerCtx(), P)
  assert.equal(out.sessionId, P)
  assert.equal(out.dirRemoved, true)
  assert.equal(out.cascaded.length, 2, 'manager 删除同样必须级联子代理')
  for (const id of [P, C, G]) assert.equal(fs.existsSync(path.join(ROOT, 'proj', id)), false, `${id} 应被删除`)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', F)), true, 'fork 不连带')
})
