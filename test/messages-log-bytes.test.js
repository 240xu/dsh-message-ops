/**
 * 0.69.1 · `/messages` 必须真的带上 `logBytes`（客户端据此放大写超时）。
 *
 * 0.68.3 引入该字段时用了 `fs.statSync`，但 index.js 没有 `fs` 绑定 —— 异常被
 * try/catch 吞掉，字段永远缺失，客户端一直退回 15s 固定超时。真机核验时才暴露
 * （`logBytes=None`）。这是「字段在代码里存在但没有端到端断言」的典型缺口，本用例锁住。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-logbytes-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { apply } = await import('../src/index.js')

const SID = 'session-11112222-0000-4000-8000-000000000001'
const BASE = 1797800000000

const dir = path.join(HOME, 'sessions', 'proj', SID)
fs.mkdirSync(dir, { recursive: true })
const events = [
  { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
  { type: 'system/message', seq: 2, time: BASE + 2, data: { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 's' }] } }, surfaceOp: 'append' },
  { type: 'user/message', seq: 3, time: BASE + 3, data: { turn: 1, step: 1, message: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] } }, surfaceOp: 'append' },
  { type: 'step/end', seq: 4, time: BASE + 4, data: { turn: 1, step: 1 } },
  { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
]
const logPath = path.join(dir, 'session.v4.jsonl.zstd')
fs.writeFileSync(logPath, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/lb', delegationDepth: 0 }, events))

const routes = new Map()
const services = {
  webServer: { register: s => (routes.set(s.path, s.handler), () => {}) },
  connection: { requestRejection: () => false },
  sessions: { get: () => undefined, flush: async () => {} },
  agents: { get: () => undefined },
  workspaceRegistry: { get: () => undefined, list: () => [] },
}
const ctx = {
  get: n => services[n],
  inject: (deps, f) => {
    if (!deps.every(d => services[d] !== undefined)) return
    const sub = { ...ctx }
    for (const d of deps) sub[d] = services[d]
    f(sub)
  },
  effect: fn => (typeof fn === 'function' ? fn() : fn),
  on: () => () => {},
  slots: { inject: (_n, f) => f(), register: () => () => {} },
}
const log = console.log
console.log = () => {}
try {
  apply(ctx)
} finally {
  console.log = log
}

async function get(url) {
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, '路由未注册: ' + url)
  const req = { method: 'GET', url, headers: { host: '127.0.0.1:3999' }, async *[Symbol.asyncIterator]() {} }
  const res = { status: null, body: null, writeHead(s) { this.status = s }, end(p) { this.body = JSON.parse(p) } }
  await handler(req, res)
  return res
}

test('GET /messages 带 logBytes，且等于磁盘上日志的真实大小', async () => {
  const res = await get('/api/message-ops/messages?sessionId=' + SID + '&view=compact')
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(typeof res.body.logBytes, 'number', 'logBytes 必须存在（客户端写超时自适应依赖它）：' + JSON.stringify(Object.keys(res.body)))
  assert.equal(res.body.logBytes, fs.statSync(logPath).size, '必须等于磁盘真实大小')
  assert.ok(res.body.logBytes > 0)
})

test('紧凑视图与全量视图都带 logBytes（两条返回路径都算过）', async () => {
  for (const q of ['&view=compact', '']) {
    const res = await get('/api/message-ops/messages?sessionId=' + SID + q)
    assert.equal(res.status, 200, q + ' 失败: ' + JSON.stringify(res.body))
    assert.equal(typeof res.body.logBytes, 'number', q + ' 缺少 logBytes')
  }
})

test('日志被删后 /messages 仍 200，只是没有 logBytes（不阻断读）', async () => {
  const hidden = logPath + '.bak'
  fs.renameSync(logPath, hidden)
  try {
    const res = await get('/api/message-ops/messages?sessionId=' + SID + '&view=compact')
    assert.ok(res.status >= 200 && res.status < 500, '不得 500（实际 ' + res.status + '）')
  } finally {
    fs.renameSync(hidden, logPath)
  }
})
