/**
 * 0.80.14 服务端审计回归（隔离目录 iso-sa14-*）。
 *
 * 覆盖本轮可证实缺陷：
 *  1. 批量删除逐项 500 错误直出原始 message（含绝对路径）→ 必须与 HTTP 面同投影；
 *  2. 批量 items 的两种 sessionId 拼写未归一化 → 同一会话重复处理/摘要错乱；
 *  3. message_ops 授权对「目标 session header 无 cwd」放行 → 与宿主同口径必须拒绝；
 *  4. workbench_session_delete 错误直出原始 message（含绝对路径）→ 必须脱敏并带状态码；
 *  5. xproc `.steal.dead-*` 崩溃孤儿机会式清理：陈旧普通文件清理、新文件/symlink/无关文件保留。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('iso-sa14-main-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { deleteSessionsBatch, normalizeBatchItems } = await import('../src/session-batch.js')
const { createMessageOpsTool } = await import('../src/index.js')
const { apply: deleteToolApply } = await import('../src/merged/delete/index.js')
const xprocModule = await import('../src/xproc-lock.js')
const { withXprocLock, xprocLockPathOf, sweepDeadXprocClaims } = xprocModule

const ROOT = path.join(HOME, 'sessions', 'proj')
const BASE = 1797000000000
const SID = n => `session-aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`

function seed(id, header = {}, title = '会话标题') {
  const dir = path.join(ROOT, id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: BASE + 2,
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 3, time: BASE + 3, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 4, time: BASE + 4, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 5, time: BASE + 5, data: { title, messageSeqs: [], source: { kind: 'user' } } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/batch', isSeeded: false, delegationDepth: 0, ...header }, events),
  )
  return dir
}

function makeCtx() {
  const services = {
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      pinSession: async () => {},
      requireState: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }),
      setState: async () => {},
      enqueueOperation: async fn => fn(),
    },
  }
  return { get: n => services[n], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} }
}

test('delete-batch：逐项 500 错误按公共投影脱敏（不含绝对路径），状态码保留 500', async t => {
  const P = SID(1)
  const C = SID(2)
  seed(P, {}, 'root')
  const childDir = seed(C, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, 'child')
  fs.chmodSync(childDir, 0o500)
  t.after(() => {
    try { fs.chmodSync(childDir, 0o700) } catch { /* cleanup */ }
  })
  const out = await deleteSessionsBatch(makeCtx(), { items: [{ sessionId: P, expectedTitle: 'root' }], mode: 'purge' })
  assert.equal(out.summary.failed, 1)
  const row = out.results.find(r => r.sessionId === P)
  assert.equal(row.status, 500)
  assert.doesNotMatch(JSON.stringify(out), /iso-sa14-main-/)
  assert.equal(row.error, 'internal error (details in the dsh server log)')
})

test('normalizeBatchItems / delete-batch：sessionId 两种拼写归一化为同一项，不重复处理', async () => {
  const P = SID(10)
  const bare = P.slice('session-'.length)
  seed(P, {}, '变体根')
  const normalized = normalizeBatchItems([
    { sessionId: P, expectedTitle: '变体根' },
    { sessionId: bare, expectedTitle: '变体根' },
  ])
  assert.equal(normalized.length, 1, '同一会话的两种拼写必须去重')

  const C = SID(11)
  const cBare = C.slice('session-'.length)
  seed(P, {}, '父会话')
  seed(C, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  const out = await deleteSessionsBatch(makeCtx(), {
    items: [
      { sessionId: P, expectedTitle: '父会话' },
      { sessionId: cBare, expectedTitle: '子代理' },
    ],
  })
  assert.equal(out.summary.total, 2)
  assert.equal(out.summary.failed, 0, JSON.stringify(out))
  assert.equal(out.summary.skipped, 0, JSON.stringify(out))
  assert.equal(out.summary.deleted, 2, JSON.stringify(out))
})

test('message_ops：目标会话 header 无 cwd（非字符串）必须拒绝，与宿主同口径', async () => {
  const NO_CWD = SID(20)
  const dir = path.join(ROOT, NO_CWD)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    { type: 'step/end', seq: 2, time: BASE + 2, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 3, time: BASE + 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: NO_CWD, createdAt: 1, delegationDepth: 0 }, events),
  )
  let called = false
  const tool = createMessageOpsTool({
    defineTool: d => d,
    ctx: {},
    ops: {
      list: () => {
        called = true
        return { session: { id: NO_CWD }, running: false, total: 0, visibleCount: 0, messages: [] }
      },
    },
  })
  const out = await tool.execute(
    { action: 'list', sessionId: NO_CWD },
    { agent: { session: { header: { cwd: '/workspace/a' } } } },
  )
  assert.equal(called, false, '无 cwd 的目标不得放行到 ops')
  assert.match(String(out), /^list failed \(403\): /)
})

test('workbench_session_delete：500 错误脱敏为公共文案且带状态码，不泄露绝对路径', async t => {
  const S = SID(30)
  const projectDir = path.join(HOME, 'sessions', 'proj-delete-tool')
  const dir = path.join(projectDir, S)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: S, createdAt: 1, cwd: '/tmp/del', delegationDepth: 0 }, []),
  )
  const registered = []
  const services = {
    sessions: { get: () => undefined, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { stat: async () => undefined, list: async () => [] },
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      async unarchiveSession() {},
      async unpinSession() {},
    },
  }
  const ctx = {
    tools: { register: tool => registered.push(tool) },
    get: name => services[name],
    inject: (_deps, fn) => { if (typeof fn === 'function') fn({}) },
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    on: () => () => {},
  }
  deleteToolApply(ctx, { exposeAgentTool: true })
  for (let i = 0; i < 100 && registered.length === 0; i += 1) await new Promise(r => setTimeout(r, 10))
  assert.equal(registered.length, 1, 'workbench_session_delete 工具应完成注册')
  fs.chmodSync(projectDir, 0o500)
  t.after(() => {
    try { fs.chmodSync(projectDir, 0o700) } catch { /* cleanup */ }
  })
  const out = await registered[0].execute({ sessionId: S })
  assert.match(String(out), /^delete failed \(500\): internal error \(details in the dsh server log\)$/)
  assert.doesNotMatch(String(out), /iso-sa14-main-/)
})

test('xproc .steal.dead-*：陈旧孤儿清理；新文件/symlink/无关文件/别的锁前缀不动', async () => {
  const dir = makeTempDir('iso-sa14-xproc-')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const lockPath = xprocLockPathOf(logPath)
  const deadPrefix = path.basename(lockPath) + '.steal.dead-'
  const stale = path.join(dir, deadPrefix + 'a1b2c3d4')
  const stale2 = path.join(dir, deadPrefix + 'deadbeef')
  const fresh = path.join(dir, deadPrefix + '00112233')
  const deadSymlink = path.join(dir, deadPrefix + '12345678')
  const victim = path.join(dir, 'victim.txt')
  const unrelated = path.join(dir, 'other-session.v4.jsonl.zstd.mops-write.lock.steal.dead-aaaaaaaa')
  fs.writeFileSync(victim, 'keep-me')
  fs.writeFileSync(stale, '{"v":1}')
  fs.writeFileSync(stale2, '{"v":1}')
  fs.writeFileSync(fresh, '{"v":1}')
  fs.writeFileSync(unrelated, '{"v":1}')
  fs.symlinkSync(victim, deadSymlink)
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  fs.utimesSync(stale, old, old)
  fs.utimesSync(stale2, old, old)
  fs.utimesSync(unrelated, old, old)

  const removed = sweepDeadXprocClaims(logPath)
  assert.equal(removed.removed >= 2, true, JSON.stringify(removed))
  assert.equal(fs.existsSync(stale), false, '陈旧 .dead-* 必须被清理')
  assert.equal(fs.existsSync(stale2), false, '陈旧 .dead-* 必须被清理')
  assert.equal(fs.existsSync(fresh), true, '新鲜的 .dead-* 不得清理')
  assert.equal(fs.lstatSync(deadSymlink).isSymbolicLink(), true, 'symlink 不得触碰')
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep-me')
  assert.equal(fs.existsSync(unrelated), true, '其它锁前缀的 .dead-* 不得清理')

  // 机会式路径：下一次拿锁时清掉新伪造的陈旧孤儿；并发压力下不误删新文件
  const stale3 = path.join(dir, deadPrefix + 'cafebabe')
  fs.writeFileSync(stale3, '{"v":1}')
  fs.utimesSync(stale3, old, old)
  await Promise.allSettled(
    Array.from({ length: 8 }, () => withXprocLock(logPath, async () => {
      await new Promise(r => setTimeout(r, 5))
      return 'ok'
    })),
  )
  // 并发同进程由调用方先拿进程内锁；这里直接并发会锁忙，忽略错误即可（只验证清理路径不误删）
  assert.equal(fs.existsSync(stale3), false, '拿锁路径应机会式清理陈旧孤儿')
  assert.equal(fs.existsSync(fresh), true, '并发取锁期间新鲜文件不得被误删')
  assert.equal(fs.lstatSync(deadSymlink).isSymbolicLink(), true, '并发取锁期间 symlink 不得被触碰')
})
