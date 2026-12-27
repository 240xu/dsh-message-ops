/**
 * 0.68.3 · 尾窗只读会话（超大会话降级）与超大日志闸：
 * 任何写操作都必须 **413 且零字节**，读仍可用。
 *
 * 这是「极端条件」里最危险的一类：会话大到插件只能读尾部窗口，此时任何写入都
 * 缺少完整上下文（算不出窗口外的 replace），必须一律拒绝而不是写一半。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-extreme-tail-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFile } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')

const BASE = 1797500000000
const SID = 'session-bbbb0001-0000-4000-8000-000000000001'

function buildEvents(turns) {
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
    push('user/message', { turn: t, step: 1, message: { id: 'u' + t, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问 ' + t + ' ' + 'x'.repeat(400) }] } }, { surfaceOp: 'append' })
    push('assistant/message', { turn: t, step: 1, message: { id: 'a' + t, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'p' }, content: [{ type: 'text', text: '答 ' + t + ' ' + 'y'.repeat(400) }] } }, { surfaceOp: 'append' })
  }
  return out
}

const dir = path.join(HOME, 'sessions', 'proj', SID)
fs.mkdirSync(dir, { recursive: true })
const logPath = path.join(dir, 'session.v4.jsonl.zstd')
const evts = buildEvents(120)
fs.writeFileSync(logPath, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/extreme-tail', isSeeded: false, delegationDepth: 0 }, evts))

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
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3899', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
    },
  }
  const res = { status: null, body: null, writeHead(s) { this.status = s }, end(p) { this.body = p === undefined ? undefined : JSON.parse(p) } }
  await handler(req, res)
  return res
}
const post = (p, b) => call('POST', p, JSON.stringify(b))

test('日志超过 maxLogBytes：回撤/删除/恢复全部 413，且日志零字节改动', async () => {
  // 把上限压到很小，让这份会话落进「只能读尾窗」的档
  const limit = 1024
  _internals.setMaxLogBytes(limit)
  try {
    const before = fs.readFileSync(logPath)
    const target = evts.find(e => e.type === 'user/message').seq
    for (const [path, body] of [
      ['/api/message-ops/revert', { sessionId: SID, seq: target }],
      ['/api/message-ops/delete', { sessionId: SID, seq: target }],
      ['/api/message-ops/restore', { sessionId: SID, seq: 3 }],
    ]) {
      const res = await post(path, body)
      assert.equal(res.status, 413, path + ' 必须 413（实际 ' + res.status + '）: ' + JSON.stringify(res.body))
    }
    assert.deepEqual(fs.readFileSync(logPath), before, '只读尾窗上被拒绝时不得写任何字节')
  } finally {
    _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  }
})

test('同一份会话：读仍可用（/messages 降级为尾窗并标 partial）', async () => {
  _internals.setMaxLogBytes(1024)
  try {
    const res = await call('GET', '/api/message-ops/messages?sessionId=' + SID)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.partial, true, '必须标记 partial')
    assert.equal(res.body.partialReason, 'log-too-large', '必须给出降级原因')
    assert.ok(Array.isArray(res.body.messages) && res.body.messages.length > 0, '尾窗仍要给出消息')
  } finally {
    _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  }
})

test('恢复上限后同一会话立即可写（不因一次 413 而永久只读）', async () => {
  const target = evts.find(e => e.type === 'user/message').seq
  const res = await post('/api/message-ops/revert', { sessionId: SID, seq: target })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(readSessionFile(logPath).events.filter(e => e.data && e.data.opsMarker).length, 1)
})
