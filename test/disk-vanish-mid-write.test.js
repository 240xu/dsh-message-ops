/**
 * 0.68.3 · 日志在「读盘规划」与「追加」之间消失（极端条件审计 D2）。
 *
 * 旧行为（P1）：三个写端点都返回 200，并**重建一个没有 header 的日志** ——
 * 此后读/写全部 409，`repair-log` 也救不回来（读不了无头文件）。
 * 现在要求：409 且磁盘上**什么都不留**（文件仍然是不存在，不是一个坏文件）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-vanish-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, checkEventSeqDensity, readSessionFile } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')

const BASE = 1797600000000
function buildEvents() {
  const out = []
  let seq = 0
  const push = (t, d, x) => out.push({ type: t, seq: seq++, time: BASE + seq, data: d, ...(x || {}) })
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push('system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
  push('user/message', { turn: 1, step: 1, message: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] } }, { surfaceOp: 'append' })
  push('assistant/message', { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'p' }, content: [{ type: 'text', text: '答' }] } }, { surfaceOp: 'append' })
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return out
}

function seed(sid) {
  const dir = path.join(HOME, 'sessions', 'proj', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const evts = buildEvents()
  fs.writeFileSync(logPath, encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/vanish', isSeeded: false, delegationDepth: 0 }, evts))
  return { dir, logPath, evts }
}

function boot() {
  const routes = new Map()
  const services = {
    webServer: { register: s => (routes.set(s.path, s.handler), () => {}) },
    connection: { requestRejection: () => false },
    sessions: { get: () => undefined, flush: async () => {} },
    agents: { get: () => undefined },
    workspaceRegistry: { archivedSessionIds: [], archiveSession: async () => {}, unarchiveSession: async () => {} },
  }
  const ctx = { effect: f => (typeof f === 'function' ? f() : f), get: n => services[n], inject: (_d, f) => f(ctx), on: () => () => {} }
  const log = console.log
  console.log = () => {}
  try {
    apply(ctx)
  } finally {
    console.log = log
  }
  return routes
}
const routes = boot()
async function post(p, b) {
  const handler = routes.get(p)
  assert.ok(handler, '路由未注册: ' + p)
  const req = {
    method: 'POST',
    url: p,
    headers: { host: '127.0.0.1:3999', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(b))
    },
  }
  const res = { status: null, body: null, writeHead(s) { this.status = s }, end(pl) { this.body = JSON.parse(pl) } }
  await handler(req, res)
  return res
}

/** 在「追加前」把日志删掉，模拟外部 rm / 目录被搬走。 */
function vanishDuringWrite(logPath) {
  _internals.setPreAppendHookForTests(() => {
    _internals.setPreAppendHookForTests(null)
    fs.rmSync(logPath, { force: true })
  })
}

test('revert：日志在追加前被删 → 409，且不重建无头文件', async () => {
  const sid = 'session-dd000001-0000-4000-8000-000000000001'
  const { logPath, evts } = seed(sid)
  const target = evts.find(e => e.type === 'user/message').seq
  vanishDuringWrite(logPath)
  try {
    const res = await post('/api/message-ops/revert', { sessionId: sid, seq: target })
    assert.equal(res.status, 409, JSON.stringify(res.body))
    assert.equal(fs.existsSync(logPath), false, '不得重建日志文件（旧实现会造出无 header 的 414B 文件）')
    assert.deepEqual(fs.readdirSync(path.dirname(logPath)).filter(n => n.endsWith('.zstd')), [], '目录里不得残留日志')
  } finally {
    _internals.setPreAppendHookForTests(null)
  }
})

test('delete：日志在追加前被删 → 409 且不重建', async () => {
  const sid = 'session-dd000002-0000-4000-8000-000000000002'
  const { logPath, evts } = seed(sid)
  const target = evts.find(e => e.type === 'user/message').seq
  vanishDuringWrite(logPath)
  try {
    const res = await post('/api/message-ops/delete', { sessionId: sid, seq: target })
    assert.equal(res.status, 409, JSON.stringify(res.body))
    assert.equal(fs.existsSync(logPath), false, '不得重建日志')
  } finally {
    _internals.setPreAppendHookForTests(null)
  }
})

test('restore：日志在追加前被删 → 409 且不重建（先造一个真 marker）', async () => {
  const sid = 'session-dd000003-0000-4000-8000-000000000003'
  const { logPath, evts } = seed(sid)
  const target = evts.find(e => e.type === 'user/message').seq
  // 先正常回撤一次，拿到 marker seq（restore 的目标必须是 marker）
  const rev = await post('/api/message-ops/revert', { sessionId: sid, seq: target })
  assert.equal(rev.status, 200, JSON.stringify(rev.body))
  const markerSeq = rev.body.eventSeq
  vanishDuringWrite(logPath)
  try {
    const res = await post('/api/message-ops/restore', { sessionId: sid, seq: markerSeq })
    assert.equal(res.status, 409, JSON.stringify(res.body))
    assert.equal(fs.existsSync(logPath), false, '不得重建日志')
  } finally {
    _internals.setPreAppendHookForTests(null)
  }
})

test('正常路径不受影响：钩子清空后照常写入且日志健康', async () => {
  const sid = 'session-dd000004-0000-4000-8000-000000000004'
  const { logPath, evts } = seed(sid)
  const target = evts.find(e => e.type === 'user/message').seq
  const res = await post('/api/message-ops/revert', { sessionId: sid, seq: target })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(fs.existsSync(logPath), true)
  assert.equal(checkEventSeqDensity(readSessionFile(logPath).events).ok, true)
})
