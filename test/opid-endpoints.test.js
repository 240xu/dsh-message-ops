/**
 * 0.68.2 · 写操作幂等（端到端）：同一 opId 重试只执行一次。
 *
 * 关键场景：写已成功、响应丢了，客户端重试 → 必须是「返回首次结果」而不是
 * 再写一条 marker（恢复更严重：重放会追加第二份副本）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-opid-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')

const SID = 'session-0f0f0f0f-0000-4000-8000-000000000001'
const BASE = 1797200000000

function buildEvents(turns = 3) {
  const out = []
  let seq = 0
  const push = (t, d, x) => out.push({ type: t, seq: seq++, time: BASE + seq, data: d, ...(x || {}) })
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push('system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
  for (let t = 1; t <= turns; t++) {
    if (t > 1) {
      push('step/end', { turn: t - 1, step: 1 })
      push('turn/end', { turn: t - 1, reason: { kind: 'completed' } })
      push('turn/start', { turn: t })
      push('step/start', { turn: t, step: 1 })
    }
    push('user/message', { turn: t, step: 1, message: { id: 'u' + t, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问 ' + t }] } }, { surfaceOp: 'append' })
    push('assistant/message', { turn: t, step: 1, message: { id: 'a' + t, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'p' }, content: [{ type: 'text', text: '答 ' + t }] } }, { surfaceOp: 'append' })
  }
  return out
}

function seed(sid = SID, turns = 3) {
  const dir = path.join(HOME, 'sessions', 'proj', sid)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const evts = buildEvents(turns)
  fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/opid', isSeeded: false, delegationDepth: 0 }, evts))
  return { file, evts }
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
  return { routes, ctx }
}

const { routes } = boot()
async function call(method, url, body) {
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, '路由未注册: ' + url)
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3599', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
    },
  }
  const res = {
    status: null,
    body: null,
    writeHead(s) {
      this.status = s
    },
    end(p) {
      this.body = p === undefined ? undefined : JSON.parse(p)
    },
  }
  await handler(req, res)
  return res
}
const post = (p, b) => call('POST', p, JSON.stringify(b))

test.before(() => _internals.opIdStore.clear())

test('revert：同一 opId 重试只写一条 marker，第二次返回首次结果', async () => {
  const { file, evts } = seed()
  const target = evts.find(e => e.type === 'user/message').seq
  const first = await post('/api/message-ops/revert', { sessionId: SID, seq: target, opId: 'op-revert-1' })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const markers1 = readSessionFile(file).events.filter(e => e.data && e.data.opsMarker).length
  const second = await post('/api/message-ops/revert', { sessionId: SID, seq: target, opId: 'op-revert-1' })
  assert.equal(second.status, 200)
  assert.equal(second.body.eventSeq, first.body.eventSeq, '重试必须返回首次的 marker seq')
  assert.equal(second.body.idempotent, true, '必须标记为幂等命中')
  const markers2 = readSessionFile(file).events.filter(e => e.data && e.data.opsMarker).length
  assert.equal(markers2, markers1, '重试不得再写一条 marker')
  assert.equal(checkEventSeqDensity(readSessionFile(file).events).ok, true)
})

test('不同 opId 会真的再执行（幂等只对同一动作生效）', async () => {
  const sid = 'session-0f0f0f0f-0000-4000-8000-000000000002'
  const { file, evts } = seed(sid, 3)
  const users = evts.filter(e => e.type === 'user/message').map(e => e.seq)
  const a = await post('/api/message-ops/delete', { sessionId: sid, seq: users[0], opId: 'op-d-1' })
  assert.equal(a.status, 200, JSON.stringify(a.body))
  const b = await post('/api/message-ops/delete', { sessionId: sid, seq: users[1], opId: 'op-d-2' })
  assert.equal(b.status, 200, JSON.stringify(b.body))
  assert.notEqual(a.body.eventSeq, b.body.eventSeq, '两个不同动作必须各写一条')
})

test('失败不缓存：先失败（目标已被遮蔽），换 opId 重试仍会真执行', async () => {
  const sid = 'session-0f0f0f0f-0000-4000-8000-000000000003'
  const { evts } = seed(sid, 3)
  const target = evts.find(e => e.type === 'user/message').seq
  // 第一次：正常删除（成功）
  const ok = await post('/api/message-ops/delete', { sessionId: sid, seq: target, opId: 'op-x-1' })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  // 第二次：同一目标已被遮蔽 → 409；这条失败不能被缓存
  const fail = await post('/api/message-ops/delete', { sessionId: sid, seq: target, opId: 'op-x-2' })
  assert.equal(fail.status, 409, JSON.stringify(fail.body))
  assert.equal(fail.body.idempotent, undefined, '失败不得被当成幂等命中')
  // 同一 opId 再请求：仍然 409（失败没进表），而不是返回假的成功
  const again = await post('/api/message-ops/delete', { sessionId: sid, seq: target, opId: 'op-x-2' })
  assert.equal(again.status, 409, '失败重试必须仍然失败')
})

test('restore 幂等：同一 opId 重试不会追加第二份重放副本', async () => {
  const sid = 'session-0f0f0f0f-0000-4000-8000-000000000004'
  const { file, evts } = seed(sid, 3)
  const target = evts.find(e => e.type === 'user/message').seq
  const rev = await post('/api/message-ops/revert', { sessionId: sid, seq: target })
  assert.equal(rev.status, 200, JSON.stringify(rev.body))
  const markerSeq = rev.body.eventSeq
  const r1 = await post('/api/message-ops/restore', { sessionId: sid, seq: markerSeq, opId: 'op-restore-1' })
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  const countAfter1 = readSessionFile(file).events.filter(e => e.type === 'user/message').length
  const r2 = await post('/api/message-ops/restore', { sessionId: sid, seq: markerSeq, opId: 'op-restore-1' })
  assert.equal(r2.status, 200)
  assert.equal(r2.body.idempotent, true)
  const countAfter2 = readSessionFile(file).events.filter(e => e.type === 'user/message').length
  assert.equal(countAfter2, countAfter1, '重试不得再追加一份重放副本')
})
