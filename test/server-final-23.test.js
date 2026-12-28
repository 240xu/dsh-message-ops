/**
 * 0.80.23 服务端并发收尾（隔离目录 iso-sf23-*）。
 *
 * 覆盖：stage 提交 A 在途时登记 B，A 以「已失效」失败（unreachable）也必须
 * 只清理属于 A 的那一份 stage —— 旧实现无条件 clearStage + 清定时器，会把
 * 用户刚登记的 B 静默删掉。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { makeTempDir } from './_tmp.js'

const HOME = makeTempDir('iso-sf23-home-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')

const BASE = 1797200000000
const MODEL = { kind: 'model', provider: 'stage', model: 'stage' }
const CWD = '/tmp/sf23'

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

function freshSession(suffix) {
  const sid = `session-57a6e000-0000-4000-8000-0000000${String(suffix).padStart(5, '0')}`
  const dir = path.join(HOME, 'sessions', '--tmp-sf23--', sid)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const evts = buildEvents(3)
  fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: CWD, isSeeded: false, delegationDepth: 0 }, evts))
  return { sid, file, evts, users: evts.filter(e => e.type === 'user/message').map(e => e.seq) }
}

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
  const warn = console.warn
  console.log = () => {}
  console.warn = () => {}
  try {
    apply(ctx)
  } finally {
    console.log = log
    console.warn = warn
  }
  return { routes }
}

const { routes } = boot()
async function call(method, url, body) {
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, '路由未注册: ' + url)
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
    writeHead(status) { this.status = status },
    end(payload) { this.body = payload === undefined ? undefined : JSON.parse(payload) },
  }
  await handler(req, res)
  return res
}
const post = (p, b) => call('POST', p, JSON.stringify(b))

test.before(() => {
  _internals.setStageCommitDelayMsForTests(0)
})

test('stage：提交 A 以 unreachable 失败时不得误删在途期间登记的 B（保留 B 的文件）', async () => {
  const fresh = freshSession(923)
  // A 指向 users[0]；先由另一个入口遮蔽该目标，使 A 提交时必然「已失效」。
  const stageA = await post('/api/message-ops/stage', { sessionId: fresh.sid, kind: 'delete', seq: fresh.users[0] })
  assert.equal(stageA.status, 200, JSON.stringify(stageA.body))
  const direct = await post('/api/message-ops/delete', { sessionId: fresh.sid, seq: fresh.users[0] })
  assert.equal(direct.status, 200, JSON.stringify(direct.body))

  let release
  const gate = new Promise(resolve => { release = resolve })
  _internals.setPreAppendHookForTests(async () => { await gate })
  try {
    // 另一次写占住会话锁（停在 pre-append）。A 的提交随后会排在它后面。
    const hold = post('/api/message-ops/delete', { sessionId: fresh.sid, seq: fresh.users[2] })
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))

    let commitADone = false
    const commitA = post('/api/message-ops/stage/commit', { sessionId: fresh.sid }).then(r => {
      commitADone = true
      return r
    })
    // 等 A 真正进入在途提交（stageCommits 登记、正在等会话锁）
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))
    assert.equal(commitADone, false, '测试前提：A 仍在等待锁')

    // 在途期间用户登记新的动作 B（不同代际）。
    const stageB = await post('/api/message-ops/stage', { sessionId: fresh.sid, kind: 'delete', seq: fresh.users[1] })
    assert.equal(stageB.status, 200, JSON.stringify(stageB.body))

    release()
    const holdRes = await hold
    assert.equal(holdRes.status, 200, JSON.stringify(holdRes.body))
    const a = await commitA
    assert.equal(a.status, 200, JSON.stringify(a.body))
    assert.equal(a.body.dropped, true, 'A 已失效必须如实报告 dropped')

    const after = _internals.readStage(fresh.sid)
    assert.ok(after, 'A 失效不得把在途期间登记的 B 连坐删除')
    assert.equal(after.seq, fresh.users[1], '保留下来的必须是 B')
    // 日志仍应稠密
    assert.equal(checkEventSeqDensity(readSessionFile(fresh.file).events).ok, true)
  } finally {
    _internals.setPreAppendHookForTests(null)
    release()
    _internals.clearStage(fresh.sid)
  }
})
