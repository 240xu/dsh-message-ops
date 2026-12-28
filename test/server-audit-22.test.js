/**
 * 0.80.22 服务端审计回归（隔离目录 iso-sa22-*）。
 *
 * 覆盖本轮可证实缺陷：
 *  1. stage 代际键只含 createdAt/seq/kind，漏掉 upToSeq/opId → 同一毫秒内登记的
 *     两个不同 stage（restore 每轮 upToSeq 不同）被当成同一代：在途提交 A 时提交 B
 *     会拿到 A 的结果，A 完成后还把 B 的 stage 文件连坐删掉（谎报成功、动作丢失）。
 *  2. message_ops 工具 execute(args) 在 try 之外读取 args.action / args.sessionId →
 *     args 为 null/undefined 等畸形值时抛 TypeError（未经公共投影脱敏），而不是返回
 *     `failed (400)` 结构化错误文本。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { makeTempDir } from './_tmp.js'

const HOME = makeTempDir('iso-sa22-home-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { apply, _internals, createMessageOpsTool } = await import('../src/index.js')

const BASE = 1797200000000
const MODEL = { kind: 'model', provider: 'stage', model: 'stage' }
const CWD = '/tmp/sa22'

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
  const dir = path.join(HOME, 'sessions', '--tmp-sa22--', sid)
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

test('stage 代际：同一毫秒内 upToSeq 不同的两个 stage 不得共享在途/互相清除', async () => {
  const fresh = freshSession(922)
  // 先回滚到第一轮用户消息，生成一个待恢复 marker
  const rev = await post('/api/message-ops/revert', { sessionId: fresh.sid, seq: fresh.users[0] })
  assert.equal(rev.status, 200, JSON.stringify(rev.body))
  const marker = rev.body.eventSeq
  _internals.setStageCommitDelayMsForTests(0)
  const realNow = Date.now
  const frozen = Date.now()
  let release
  const gate = new Promise(resolve => { release = resolve })
  try {
    Date.now = () => frozen
    const stageA = await post('/api/message-ops/stage', {
      sessionId: fresh.sid,
      kind: 'restore',
      seq: marker,
      upToSeq: fresh.users[0],
    })
    assert.equal(stageA.status, 200, JSON.stringify(stageA.body))
    _internals.setPreAppendHookForTests(async () => { await gate })
    const commitA = post('/api/message-ops/stage/commit', { sessionId: fresh.sid })
    // 等 A 真正进入写盘（stageCommits 已登记、卡在 pre-append gate）
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))
    const stageB = await post('/api/message-ops/stage', {
      sessionId: fresh.sid,
      kind: 'restore',
      seq: marker,
      upToSeq: fresh.users[2],
    })
    assert.equal(stageB.status, 200, JSON.stringify(stageB.body))
    assert.equal(stageB.body.stage.createdAt, stageA.body.stage.createdAt, '测试前提：两个 stage 同一 createdAt')
    const commitB = post('/api/message-ops/stage/commit', { sessionId: fresh.sid })
    await new Promise(r => setTimeout(r, 0))
    Date.now = realNow
    release()
    const a = await commitA
    const b = await commitB
    assert.equal(a.status, 200, JSON.stringify(a.body))
    assert.equal(b.status, 200, JSON.stringify(b.body))
    // B 必须真的执行自己的恢复（不是把 A 的结果当自己的返回）
    assert.notEqual(
      JSON.stringify([...(b.body.eventSeqs || [])]),
      JSON.stringify([...(a.body.eventSeqs || [])]),
      `B 不得复用 A 的提交结果（A=${JSON.stringify(a.body)} B=${JSON.stringify(b.body)}）`,
    )
    // 最终日志稠密且 stage 已清
    const after = readSessionFile(fresh.file)
    assert.equal(checkEventSeqDensity(after.events).ok, true)
    assert.equal(_internals.readStage(fresh.sid), null, '两次 stage 都提交后 stage 文件应清空')
  } finally {
    Date.now = realNow
    _internals.setPreAppendHookForTests(null)
    _internals.clearStage(fresh.sid)
    release()
  }
})

test('message_ops 工具：畸形 args（null/undefined/数组/原始值）返回脱敏 failed(400)，不得抛 TypeError', async () => {
  const tool = createMessageOpsTool({
    defineTool: d => d,
    ctx: {},
    ops: { list: () => { throw new Error('ops should not be called') } },
    authorizeTarget: async () => { throw new Error('authorize should not be called') },
  })
  for (const bad of [null, undefined, [], 'list', 42, true]) {
    let out
    try {
      out = await tool.execute(bad, {})
    } catch (error) {
      assert.fail(`execute(${JSON.stringify(bad)}) 抛出了异常: ${error && error.message}`)
    }
    assert.equal(typeof out, 'string', `execute(${JSON.stringify(bad)}) 必须返回文本`)
    assert.match(out, /^message_ops failed \(400\): /, `execute(${JSON.stringify(bad)}) → ${out}`)
    assert.doesNotMatch(out, /TypeError|Cannot read/, '不得把内部 TypeError 文本回给模型')
  }
})
