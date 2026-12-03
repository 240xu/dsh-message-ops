/**
 * 0.66.0 · opencode 级回撤的 stage 接口（真执行）。
 *
 * 语义：`POST /stage` 只写一个 JSON 元数据文件（**不读会话日志**），界面据此立即隐藏；
 * 提交由 `/stage/commit`、`agent/pre-step` 或定时器触发，才真正往日志里写 marker。
 * 撤销 = `/stage/cancel` 删文件（免费 redo）。
 *
 * 本文件锁：写入/读取/覆盖、`/messages` 叠加 `staged`、取消、提交落 marker 并清 stage、
 * 无 stage 提交 404、非法参数 400、定时自动提交。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-stage-'))
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')

const BASE = 1797000000000
const MODEL = { kind: 'model', provider: 'stage', model: 'stage' }
const SID = 'session-57a6e000-0000-4000-8000-000000000001'
const CWD = '/tmp/stage-ep'

function buildEvents(turns = 3) {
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

const events = buildEvents(3)
const dir = path.join(HOME, 'sessions', '--tmp-stage-ep--', SID)
fs.mkdirSync(dir, { recursive: true })
const file = path.join(dir, 'session.v4.jsonl.zstd')
fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: CWD, isSeeded: false, delegationDepth: 0 }, events))
const userSeqs = events.filter(e => e.type === 'user/message').map(e => e.seq)

function boot() {
  return bootWith({})
}

function bootWith(overrides) {
  const routes = new Map()
  const listeners = new Map()
  const base = {
    webServer: { register: spec => (routes.set(spec.path, spec.handler), () => {}) },
    connection: { requestRejection: () => false },
    sessions: { get: () => undefined, flush: async () => {} },
    agents: { get: () => undefined },
    ...overrides,
  }
  const services = base
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: name => services[name],
    inject: (_deps, fn) => fn(ctx),
    on: (event, listener) => {
      const list = listeners.get(event) || []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
  }
  const log = console.log
  console.log = () => {}
  try {
    apply(ctx)
  } finally {
    console.log = log
  }
  return { routes, listeners }
}

const { routes, listeners } = boot()
async function call(method, url, body) {
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, '路由未注册: ' + url.split('?')[0])
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3399', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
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
const get = url => call('GET', url)

test.before(() => {
  // 关掉自动提交，避免与逐条用例的计时互相干扰（有一条用例会单独打开）
  _internals.setStageCommitDelayMsForTests(0)
})

test('POST /stage 只写元数据：日志字节零变化，响应带 stage 摘要', async () => {
  const before = fs.readFileSync(file)
  const res = await post('/api/message-ops/stage', { sessionId: SID, kind: 'revert', seq: userSeqs[1] })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.stage.kind, 'revert')
  assert.equal(res.body.stage.seq, userSeqs[1])
  assert.deepEqual(fs.readFileSync(file), before, 'stage 不得改动会话日志')
  const got = await get('/api/message-ops/stage/state?sessionId=' + SID)
  assert.equal(got.body.stage.seq, userSeqs[1], 'GET 必须读回同一个 stage')
})

test('/messages 有 stage 时仍下发增量（不强制全量），且不往行上打 staged 标记', async () => {
  // 用**合法** cursor：只有「服务端认得的游标」才走增量分支（旧用例传 since=1 是
  // 未知游标，恒回全量 —— 那条断言与 stage 无关，属于假绿）。
  const full = await get(`/api/message-ops/messages?sessionId=${SID}`)
  const cursor = full.body.cursor
  const stagePost = await post('/api/message-ops/stage', { sessionId: SID, kind: 'revert', seq: userSeqs[1] })
  assert.equal(stagePost.status, 200, JSON.stringify(stagePost.body))
  const res = await get(`/api/message-ops/messages?sessionId=${SID}&since=${cursor}`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.full, undefined, '有 stage 时不得强制全量（会作废所有客户端的增量缓存）')
  assert.ok(res.body.stage, '必须下发 stage 摘要供客户端本地推导')
  assert.equal(res.body.messages.filter(m => m.staged === true).length, 0, '服务端不再往行上打 staged')
})

test('POST /stage/cancel：删文件，重启后 /messages 不再有 staged 行', async () => {
  const res = await post('/api/message-ops/stage/cancel', { sessionId: SID })
  assert.equal(res.status, 200)
  assert.equal(res.body.cancelled, true)
  const after = await get('/api/message-ops/messages?sessionId=' + SID)
  assert.ok(!after.body.stage, '取消后响应不再带 stage')
  assert.equal(after.body.messages.filter(m => m.staged === true).length, 0, '服务端从不在行上打标记')
  const again = await post('/api/message-ops/stage/cancel', { sessionId: SID })
  assert.equal(again.body.cancelled, false, '重复取消幂等')
})

test('POST /stage/commit：真正落 marker、清 stage，返回 staged:true 与精确遮蔽集', async () => {
  await post('/api/message-ops/stage', { sessionId: SID, kind: 'revert', seq: userSeqs[1] })
  const res = await post('/api/message-ops/stage/commit', { sessionId: SID })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.staged, true)
  assert.ok(Array.isArray(res.body.shadowedSeqs) && res.body.shadowedSeqs.includes(userSeqs[1]))
  assert.equal(_internals.readStage(SID), null, '提交后 stage 必须清掉')
  const after = readSessionFile(file)
  assert.equal(checkEventSeqDensity(after.events).ok, true, '提交后日志必须仍密集')
  assert.ok(after.events.length > events.length, '日志必须真的长了（marker + 合成 turn）')
  const rows = await get(`/api/message-ops/messages?sessionId=${SID}`)
  assert.ok(rows.body.messages.find(m => m.seq === userSeqs[1]).shadowed === true, '提交后走常规 shadowed 语义')
})

test('无 stage 提交 → 404；非法 kind/seq → 400 且不写文件', async () => {
  const none = await post('/api/message-ops/stage/commit', { sessionId: SID })
  assert.equal(none.status, 404)
  for (const bad of [{ kind: 'nope', seq: 3 }, { kind: 'revert', seq: 'x' }, { kind: 'revert', seq: -1 }]) {
    const res = await post('/api/message-ops/stage', { sessionId: SID, ...bad })
    assert.equal(res.status, 400, JSON.stringify(bad) + ' → ' + JSON.stringify(res.body))
  }
  assert.equal(_internals.listStages().length, 0, '非法请求不得留下 stage 文件')
})

test('定时自动提交：stageCommitDelayMs > 0 时到点自动落盘并清 stage', async () => {
  const { captureTimers } = await import('./_timers.js')
  const timers = captureTimers({ minDelay: 60, maxDelay: 5000 })
  _internals.setStageCommitDelayMsForTests(120)
  try {
    const assistantSeq = userSeqs[0] + 1
    const staged = await post('/api/message-ops/stage', { sessionId: SID, kind: 'delete', seq: assistantSeq })
    assert.equal(staged.status, 200)
    assert.ok(timers.live.length >= 1, '必须排了一个自动提交定时器（而不是靠 sleep 赌时序）')
    await timers.flush()
    // flush 只推了定时器，提交本身是异步的：等它把 stage 清掉（事件驱动，不是固定 sleep）
    for (let i = 0; i < 50 && _internals.readStage(SID); i++) await new Promise(r => setTimeout(r, 0))
    assert.equal(_internals.readStage(SID), null, '到点后 stage 必须被提交并清掉')
    const rows = await get(`/api/message-ops/messages?sessionId=${SID}`)
    assert.equal(rows.body.messages.find(m => m.seq === assistantSeq).shadowed, true)
  } finally {
    _internals.setStageCommitDelayMsForTests(0)
    timers.restore()
  }
})

test('agent/pre-step：磁盘路径提交 → reject（宿主 surface 未更新，不能让模型看旧历史）', async () => {
  const gate = listeners.get('agent/pre-step')[0]
  assert.ok(gate, 'apply 必须注册 agent/pre-step 闸')
  // 本夹具有 sessions.get()===undefined（等价 store-miss）→ commit 走磁盘路径。
  // 磁盘路径**不更新**宿主内存 surface，放行就等于让模型看到已回撤的尾巴，
  // 所以闸必须 reject 这一轮（0.66.2 新护栏）。
  await post('/api/message-ops/stage', { sessionId: SID, kind: 'delete', seq: userSeqs[0] })
  let stageAtNext = 'unset'
  const decision = await gate(
    { agent: { session: { header: { id: SID } } }, signal: undefined },
    async () => {
      stageAtNext = _internals.readStage(SID)
      return { kind: 'enter', messages: [] }
    },
  )
  assert.equal(decision.kind, 'reject', '磁盘路径提交后必须 reject')
  assert.equal(stageAtNext, 'unset', 'reject 时不得继续 next()')
  assert.equal(_internals.readStage(SID), null, '提交本身必须已成功（stage 已清）')
  const rows = await get(`/api/message-ops/messages?sessionId=${SID}`)
  assert.equal(rows.body.messages.find(m => m.seq === userSeqs[0]).shadowed, true)

  // 失败路径：seq 在日志里不存在 → 提交失败 → reject，stage 保留
  await post('/api/message-ops/stage', { sessionId: SID, kind: 'revert', seq: 999999 })
  let nextCalled = false
  const rejected = await gate(
    { agent: { session: { header: { id: SID } } }, signal: undefined },
    async () => {
      nextCalled = true
      return { kind: 'enter', messages: [] }
    },
  )
  assert.equal(rejected.kind, 'reject', '提交失败必须 reject 这一轮')
  assert.equal(nextCalled, false, 'reject 时不得继续 next()')
  assert.ok(_internals.readStage(SID), '失败后 stage 必须保留以便重试')
  _internals.clearStage(SID)
})

test('agent/pre-step（live 路径）：提交后 surface 已更新，放行 next()', async () => {
  // 造一个「宿主已加载」的会话面：内存 log 必须与**当前磁盘**一致
  // （前面的用例已经往这份日志里写过 marker；live 路径的写前校验会比对二者）。
  const liveEvents = readSessionFile(file).events
  const log = liveEvents.map(e => ({ ...e }))
  const nodes = liveEvents.filter(e => e.surfaceOp).map(e => e.seq)
  let cursor = liveEvents.length
  const session = {
    id: SID,
    surface: { nodes },
    log,
    append(type, data, opts) {
      const event = { type, seq: cursor++, time: BASE + cursor, data, ...(opts || {}) }
      log.push(event)
      return event
    },
  }
  const liveBoot = bootWith({ sessions: { get: id => (id === SID ? session : undefined), flush: async () => {} }, agents: { get: () => ({ status: 'idle' }) } })
  const gate = liveBoot.listeners.get('agent/pre-step')[0]
  // 目标用**可见的中间消息**（第一条用户消息之前有 system 节点，不能拿头节点）
  const target = log.find(e => e.type === 'user/message').seq
  await post('/api/message-ops/stage', { sessionId: SID, kind: 'delete', seq: target })
  let stageAtNext = 'unset'
  const decision = await gate(
    { agent: { session: { header: { id: SID } } }, signal: undefined },
    async () => {
      stageAtNext = _internals.readStage(SID)
      return { kind: 'enter', messages: [] }
    },
  )
  assert.equal(decision.kind, 'enter', 'live 路径提交后必须放行')
  assert.equal(stageAtNext, null, 'next() 必须在提交之后执行')
})

test('并发提交只写一次（双击「立即提交」不会双写）', async () => {
  const target = userSeqs[1]
  await post('/api/message-ops/stage', { sessionId: SID, kind: 'delete', seq: target })
  const before = events.length
  const [a, b] = await Promise.all([
    post('/api/message-ops/stage/commit', { sessionId: SID }),
    post('/api/message-ops/stage/commit', { sessionId: SID }),
  ])
  // 两次都必须成功（共享同一个在途结果），而不是第二次吃 409
  assert.equal(a.status, 200, JSON.stringify(a.body))
  assert.equal(b.status, 200, JSON.stringify(b.body))
  assert.equal(a.body.eventSeq, b.body.eventSeq, '两次返回必须是同一个 marker')
  assert.equal(_internals.readStage(SID), null)
  const after = readSessionFile(file)
  const markers = after.events.filter(e => e.data && e.data.opsMarker === 'message-ops/v1')
  assert.equal(markers.length, 3, '只允许新增一条 marker（前面用例已写 2 条）')
})
