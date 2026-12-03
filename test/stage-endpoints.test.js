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
  const routes = new Map()
  const listeners = new Map()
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

test('/messages 叠加 staged：目标及以后标 staged，响应带 stage；前缀增量被禁用', async () => {
  const res = await get(`/api/message-ops/messages?sessionId=${SID}&since=1`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.ok(res.body.stage, '必须下发 stage')
  const staged = res.body.messages.filter(m => m.staged === true).map(m => m.seq)
  assert.ok(staged.length > 0, '必须有 staged 行')
  assert.ok(res.body.messages.every(m => (m.seq >= userSeqs[1] ? m.staged === true : m.staged !== true)), '只标目标及以后')
  assert.equal(res.body.full, true, '有 stage 时必须回全量（禁止增量混前缀）')
})

test('POST /stage/cancel：删文件，重启后 /messages 不再有 staged 行', async () => {
  const res = await post('/api/message-ops/stage/cancel', { sessionId: SID })
  assert.equal(res.status, 200)
  assert.equal(res.body.cancelled, true)
  const after = await get('/api/message-ops/messages?sessionId=' + SID)
  assert.ok(!after.body.stage, '取消后响应不再带 stage')
  assert.equal(after.body.messages.filter(m => m.staged === true).length, 0)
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
  _internals.setStageCommitDelayMsForTests(120)
  try {
    const assistantSeq = userSeqs[0] + 1
    const staged = await post('/api/message-ops/stage', { sessionId: SID, kind: 'delete', seq: assistantSeq })
    assert.equal(staged.status, 200)
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(_internals.readStage(SID), null, '到点后 stage 必须被提交并清掉')
    const rows = await get(`/api/message-ops/messages?sessionId=${SID}`)
    assert.equal(rows.body.messages.find(m => m.seq === assistantSeq).shadowed, true)
  } finally {
    _internals.setStageCommitDelayMsForTests(0)
  }
})

test('agent/pre-step：有 stage 时先提交再 next()（提交失败则 reject 且保留 stage）', async () => {
  const gate = listeners.get('agent/pre-step')[0]
  assert.ok(gate, 'apply 必须注册 agent/pre-step 闸')
  // 成功路径：next() 执行时 stage 已经清掉
  await post('/api/message-ops/stage', { sessionId: SID, kind: 'delete', seq: userSeqs[0] })
  let stageAtNext = 'unset'
  const decision = await gate(
    { agent: { session: { header: { id: SID } } }, signal: undefined },
    async () => {
      stageAtNext = _internals.readStage(SID)
      return { kind: 'enter', messages: [] }
    },
  )
  assert.equal(decision.kind, 'enter')
  assert.equal(stageAtNext, null, 'next() 必须在提交之后执行')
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
