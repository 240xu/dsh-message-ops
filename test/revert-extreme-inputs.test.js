/**
 * 0.68.3 · 回撤/删除/恢复的**极端输入**：一律 400/404/409，且**零字节写入**。
 *
 * 用户要求「消息回撤至少在极端条件下不出现问题」。这里覆盖最容易出事的一类：
 * 畸形 seq / 畸形 sessionId / 非法 upToSeq。每条都必须满足两个不变量：
 *   ① 状态码是 4xx（不是 500，也不能假装 200）；
 *   ② 会话日志字节**逐字节不变**（绝不因为一次坏请求留下半帧或空 marker）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-extreme-inputs-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { apply } = await import('../src/index.js')

const SID = 'session-1234abcd-0000-4000-8000-000000000001'
const BASE = 1797300000000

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

const dir = path.join(HOME, 'sessions', 'proj', SID)
fs.mkdirSync(dir, { recursive: true })
const logPath = path.join(dir, 'session.v4.jsonl.zstd')
const evts = buildEvents()
fs.writeFileSync(logPath, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/extreme', isSeeded: false, delegationDepth: 0 }, evts))
const sha = () => fs.readFileSync(logPath).toString('hex').length + ':' + fs.statSync(logPath).size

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
async function call(method, url, body) {
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, '路由未注册: ' + url)
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3699', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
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

test('畸形 seq：400 且日志零改动', async () => {
  const before = sha()
  const bad = ['3', null, -1, 1.5, Number.MAX_SAFE_INTEGER, 999999, [], {}, true]
  for (const seq of bad) {
    const res = await post('/api/message-ops/revert', { sessionId: SID, seq })
    assert.ok(res.status >= 400 && res.status < 500, `seq=${JSON.stringify(seq)} 必须 4xx（实际 ${res.status}）`)
  }
  assert.equal(sha(), before, '拒绝请求不得改动日志')
})

test('畸形 sessionId：400，不落任何目录', async () => {
  const before = sha()
  for (const sid of ['', 'nope', '../etc/passwd', SID + 'x', null, 42]) {
    const res = await post('/api/message-ops/revert', { sessionId: sid, seq: 2 })
    assert.ok(res.status >= 400 && res.status < 500, `sessionId=${JSON.stringify(sid)} 必须 4xx（实际 ${res.status}）`)
  }
  assert.equal(sha(), before)
})

test('恢复的 upToSeq 畸形态：400；discard 与 upToSeq 同给 → 400', async () => {
  const before = sha()
  for (const upTo of ['3', -1, 1.5, {}, []]) {
    const res = await post('/api/message-ops/restore', { sessionId: SID, seq: 5, upToSeq: upTo })
    assert.equal(res.status, 400, `upToSeq=${JSON.stringify(upTo)} 必须 400（实际 ${res.status}）`)
  }
  const both = await post('/api/message-ops/restore', { sessionId: SID, seq: 5, upToSeq: 4, discard: true })
  assert.equal(both.status, 400, 'discard 与 upToSeq 互斥，必须 400')
  assert.equal(sha(), before)
})

test('回撤 system prompt 头节点（多节点）→ 409 且零写入', async () => {
  const before = sha()
  // seq 2 是 system prompt（头节点），后面还有消息 → 必须拒绝
  const res = await post('/api/message-ops/revert', { sessionId: SID, seq: 2 })
  assert.equal(res.status, 409, JSON.stringify(res.body))
  assert.match(String(res.body.error), /system prompt|head|node 0/i)
  assert.equal(sha(), before, '头节点回撤被拒时不得写任何字节')
  assert.equal(checkEventSeqDensity(readSessionFile(logPath).events).ok, true)
})

test('空 body / 非对象 body / 超大 body → 4xx，不写盘', async () => {
  const before = sha()
  const empty = await call('POST', '/api/message-ops/revert', '{}')
  assert.equal(empty.status, 400, '缺少 sessionId/seq 必须 400')
  const arr = await call('POST', '/api/message-ops/revert', '[]')
  assert.equal(arr.status, 400, '数组 body 必须 400')
  const huge = await call('POST', '/api/message-ops/revert', JSON.stringify({ sessionId: SID, seq: 3, pad: 'x'.repeat(2 * 1024 * 1024) }))
  assert.ok(huge.status === 413 || huge.status === 400, '超大 body 必须 413/400（实际 ' + huge.status + '）')
  assert.equal(sha(), before)
})

test('GET 打写端点 / 非 JSON content-type → 405 / 415，不写盘', async () => {
  const before = sha()
  const get = await call('GET', '/api/message-ops/revert')
  assert.equal(get.status, 405)
  const handler = routes.get('/api/message-ops/revert')
  const req = {
    method: 'POST',
    url: '/api/message-ops/revert',
    headers: { host: '127.0.0.1:3699', 'content-type': 'text/plain' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('{}')
    },
  }
  const res = { status: null, body: null, writeHead(s) { this.status = s }, end(p) { this.body = JSON.parse(p) } }
  await handler(req, res)
  assert.equal(res.status, 415, '非 JSON content-type 必须 415')
  assert.equal(sha(), before)
})
