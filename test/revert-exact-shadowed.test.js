/**
 * 0.65.0 · 回撤响应必须带「服务端真实遮蔽集」。
 *
 * 起因（用户真机）：点第 3 条回撤，界面却把第 1 条也标成已回滚。
 * 客户端旧实现按 `seq >= picked.seq` 自行猜遮蔽范围，与服务端规划
 * （surface 节点集 / 头节点保护 / marker 跳过）不一致时就会错位。
 * 本文件锁两件事：
 *   ① 响应里的 `shadowedSeqs` 与写后 `GET /messages` 的 shadowed 行**逐 seq 相等**；
 *   ② 回撤中间那条时，之前的消息**不在**集合里（这正是用户报的错位）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-exact-shadowed-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { apply } = await import('../src/index.js')

const BASE = 1795000000000
const MODEL = { kind: 'model', provider: 'exact', model: 'exact' }
const SID = 'session-e0a00000-0000-4000-8000-000000000001'

function buildSession(turns = 3) {
  const events = []
  let seq = 0
  const push = (type, data, extra) => events.push({ type, seq: seq++, time: BASE + seq, data, ...(extra || {}) })
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push(
    'system/message',
    { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'You are helpful.' }] } },
    { surfaceOp: 'append' },
  )
  for (let turn = 1; turn <= turns; turn++) {
    if (turn > 1) {
      push('step/end', { turn: turn - 1, step: 1 })
      push('turn/end', { turn: turn - 1, reason: { kind: 'completed' } })
      push('turn/start', { turn })
      push('step/start', { turn, step: 1 })
    }
    const uSeq = seq
    push(
      'user/message',
      { turn, step: 1, message: { id: 'u' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问题 ' + turn }] } },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      { turn, step: 1, message: { id: 'a' + turn, role: 'assistant', source: MODEL, content: [{ type: 'text', text: '回答 ' + turn }] } },
      { surfaceOp: 'append' },
    )
    events.push({ __userSeq: uSeq })
  }
  return { events, userSeqs: events.filter(e => e.__userSeq !== undefined).map(e => e.__userSeq) }
}

const { events } = buildSession(3)
const cleanEvents = events.filter(e => e.__userSeq === undefined)
const dir = path.join(HOME, 'sessions', '--tmp-exact--', SID)
fs.mkdirSync(dir, { recursive: true })
fs.writeFileSync(
  path.join(dir, 'session.v4.jsonl.zstd'),
  encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/exact', isSeeded: false, delegationDepth: 0 }, cleanEvents),
)
const userSeqs = events.filter(e => e.__userSeq !== undefined).map(e => e.__userSeq)

function boot() {
  const routes = new Map()
  const services = {
    webServer: { register: spec => (routes.set(spec.path, spec.handler), () => {}) },
    connection: { requestRejection: () => false },
    sessions: { get: () => undefined, flush: async () => {} },
    agents: { get: () => undefined },
  }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: name => services[name],
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  }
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
    headers: { host: '127.0.0.1:3199', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
    },
  }
  const res = {
    status: null,
    body: null,
    writeHead(status) {
      this.status = status
    },
    end(payload) {
      this.body = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
  await handler(req, res)
  return res
}
const post = (p, b) => call('POST', p, JSON.stringify(b))
const getRows = async () => (await call('GET', '/api/message-ops/messages?sessionId=' + SID + '&view=full')).body

test('回撤中间一条：shadowedSeqs 与写后 shadowed 行逐 seq 相等，且不含更早的消息', async () => {
  const before = await getRows()
  const target = userSeqs[1]
  const res = await post('/api/message-ops/revert', { sessionId: SID, seq: target })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.ok(Array.isArray(res.body.shadowedSeqs), '响应必须带 shadowedSeqs')
  assert.ok(res.body.shadowedSeqs.includes(target), '目标自身必须在遮蔽集里')
  const first = before.messages.find(m => m.seq === userSeqs[0])
  assert.ok(first, '第一条消息必须存在')
  assert.equal(res.body.shadowedSeqs.includes(userSeqs[0]), false, '更早的消息不得被遮蔽（用户报的错位）')

  const after = await getRows()
  const actual = after.messages.filter(m => m.shadowed === true).map(m => m.seq).sort((a, b) => a - b)
  assert.deepEqual([...res.body.shadowedSeqs].sort((a, b) => a - b), actual, '响应集合必须等于写后的真实遮蔽行')

  assert.equal(res.body.cursor, res.body.eventSeq, 'cursor 必须是写后水位（marker seq）')
  assert.ok(Number.isSafeInteger(res.body.cursor))
})

test('删除单条：响应同样带精确集合（只有它自己）', async () => {
  const rows = await getRows()
  const victim = rows.messages.find(m => m.role === 'assistant' && m.shadowed !== true)
  assert.ok(victim, '必须还有一条可见的助手消息')
  const res = await post('/api/message-ops/delete', { sessionId: SID, seq: victim.seq })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.deepEqual(res.body.shadowedSeqs, [victim.seq], '单条删除的遮蔽集只有它自己')
  assert.equal(res.body.cursor, res.body.eventSeq)
})
