/**
 * 0.65.0 · seq 发号单基准（R1 回归锁）。
 *
 * 真机事故：宿主对 live append 有异步批窗，磁盘落后于引擎已分配的 seq；
 * 插件磁盘路径按「文件 max+1」发号 → 与未落盘事件撞号，写出 duplicate seq
 * 的日志，宿主此后对该会话的**所有消息级写**返回 409（读仍 200）。
 *
 * 本用例锁三条：
 *   ① 有「已分配未落盘」的 live 写时不发号，409 且日志零改动；
 *   ② 宿主刷盘追上后再写：seq 连续、密度校验通过（无 duplicate）；
 *   ③ 没有待写事件时行为不变（正常成功）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-seq-single-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')

const BASE = 1796000000000
const MODEL = { kind: 'model', provider: 'seq', model: 'seq' }
const SID = 'session-5e000000-0000-4000-8000-000000000001'
const CWD = '/tmp/seq-single'
const SLUG = '--tmp-seq-single--'

function buildEvents(turns = 2) {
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
    push(
      'user/message',
      { turn, step: 1, message: { id: 'u' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问 ' + turn }] } },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      { turn, step: 1, message: { id: 'a' + turn, role: 'assistant', source: MODEL, content: [{ type: 'text', text: '答 ' + turn }] } },
      { surfaceOp: 'append' },
    )
  }
  return events
}

const events = buildEvents(2)
const dir = path.join(HOME, 'sessions', SLUG, SID)
fs.mkdirSync(dir, { recursive: true })
const file = path.join(dir, 'session.v4.jsonl.zstd')
fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: CWD, isSeeded: false, delegationDepth: 0 }, events))
const maxSeq = events[events.length - 1].seq
const userSeq = events.find(e => e.type === 'user/message').seq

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
    headers: { host: '127.0.0.1:3299', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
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

/** 模拟宿主引擎：events 已分配 seq 但还没 flush 到文件。 */
const unflushed = { type: 'session/end-seed', seq: maxSeq + 1, time: BASE + maxSeq + 1, data: { boundary: maxSeq } }

test.before(() => {
  // 后面两条用例都要在同一份日志上追加；缩短等刷盘窗口以免测试慢。
  _internals.setHostFlushWaitMs(120)
})

test('有未落盘的 live 写：拒绝发号（409），日志零改动', async () => {
  _internals.notePendingLiveWriteForTests(file, [unflushed])
  const before = fs.readFileSync(file)
  const res = await post('/api/message-ops/revert', { sessionId: SID, seq: userSeq })
  assert.equal(res.status, 409, JSON.stringify(res.body))
  assert.match(String(res.body.error), /still flushing/)
  assert.deepEqual(fs.readFileSync(file), before, '拒绝时不得写入任何字节')
})

test('宿主刷盘追上后：写成功且 seq 连续（不撞号）', async () => {
  // 模拟 flush：把未落盘的那条真正追加进日志
  const raw = readSessionFile(file)
  fs.writeFileSync(
    file,
    encodeSessionFile(raw.header, raw.events.concat([{ ...unflushed, data: { ...unflushed.data } }])),
  )
  const res = await post('/api/message-ops/revert', { sessionId: SID, seq: userSeq })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const after = readSessionFile(file)
  const density = checkEventSeqDensity(after.events)
  assert.equal(density.ok, true, '写后必须通过密度校验: ' + JSON.stringify(density))
  const marker = after.events.find(e => e.seq === res.body.eventSeq)
  assert.ok(marker, 'marker 必须存在')
  assert.equal(marker.seq, maxSeq + 2, '发号必须排在已落盘的 end-seed 之后')
})

test('无待写事件：正常成功（200 + 写后日志仍密集）', async () => {
  _internals.clearPendingLiveWrites()
  // 用**独立会话**：上面两条用例已经把 SID 的第一条用户消息遮蔽掉了，复用会拿到
  // 「目标已不可见」的 409 —— 那条断言允许 409，等于这条用例永远无法变红。
  const SID2 = 'session-5e000000-0000-4000-8000-000000000002'
  const dir2 = path.join(HOME, 'sessions', SLUG, SID2)
  fs.mkdirSync(dir2, { recursive: true })
  const file2 = path.join(dir2, 'session.v4.jsonl.zstd')
  const ev2 = buildEvents(2)
  fs.writeFileSync(file2, encodeSessionFile({ type: 'session', version: 4, id: SID2, createdAt: 1, cwd: CWD, isSeeded: false, delegationDepth: 0 }, ev2))
  const target2 = ev2.find(e => e.type === 'user/message').seq
  const res = await post('/api/message-ops/delete', { sessionId: SID2, seq: target2 })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const after = readSessionFile(file2)
  assert.equal(checkEventSeqDensity(after.events).ok, true)
})
