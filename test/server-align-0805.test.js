/**
 * 0.80.5 服务端 §5 对齐：fold 全事件预算/正向 span、/stage/commit opId 代际、幂等结果隔离。
 * 隔离目录固定使用 /tmp/iso-srv5-*，不触碰真实宿主/profile/会话。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('iso-srv5-align-')
process.env.DSH_HOME = HOME
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))

const sf = await import('../src/session-file.js')
const core = await import('../src/ops-core.js')
const indexModule = await import('../src/log-index-cache.js')
const { _internals, apply } = await import('../src/index.js')
const { applyDerivedBatch, NotIncrementalError } = await import('../src/derived-incremental.js')
const { OpIdStore } = await import('../src/opid-store.js')

const BASE = 1796000000000
const HEADER = id => ({ type: 'session', version: 4, id, createdAt: BASE, cwd: '/tmp/iso-srv5', delegationDepth: 0 })
const member = seq => ({
  type: 'user/message',
  seq,
  time: BASE + seq,
  data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'm' + seq }] },
  surfaceOp: 'append',
})
const marker = (seq, startSeq, endSeq, opts = {}) => ({
  type: 'system/message',
  seq,
  time: BASE + seq,
  data: {
    turn: 2,
    step: 1,
    message: { id: 'm' + seq, role: 'system', source: { kind: 'system' }, content: [] },
    text: opts.text ?? '[消息回滚] srv5',
    opsMarker: opts.opsMarker ?? 'message-ops/v1',
  },
  surfaceOp: { op: 'replace', startSeq, endSeq },
  ...(opts.sourceEventSeqs !== undefined ? { sourceEventSeqs: opts.sourceEventSeqs } : {}),
})
const baseEvents = () => [
  { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
  member(2),
  member(3),
  member(4),
  { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
]
// 3 条正向大区间（各 1,000,000 宽）+ 1 条反向 pair（1,000,000 宽）：合计 4,000,000（恰好不超）。
const nearEvents = () => [
  ...baseEvents(),
  marker(6, 3_000_000, 3_999_999),
  marker(7, 5_000_000, 5_999_999),
  marker(8, 7_000_000, 7_999_999),
  marker(9, 9_000_000, 2, { sourceEventSeqs: [[9_000_000, 9_999_999]] }),
]
// 反向 pair 再加一个唯一整数项 → 4,000,001 超全事件上限。
const overEvents = () => {
  const list = nearEvents()
  list[9].sourceEventSeqs = [[9_000_000, 9_999_999], 8_000_000]
  return list
}
const isBudget = err => err instanceof sf.OpsError && err.status === 409 && /expansion budget/i.test(err.message)
const isSpan404 = err => err instanceof sf.OpsError && err.status === 404 && /exceeds MAX_SPAN/i.test(err.message)
const isSpan409 = err => err instanceof sf.OpsError && err.status === 409 && /MAX_SPAN|span too large/i.test(String(err.message))
const writeLog = (id, events) => {
  const dir = path.join(HOME, 'sessions', 'proj-srv5', id)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, sf.encodeSessionFile(HEADER(id), events))
  return logPath
}

test('正向超 MAX_SPAN：hidden/fold 404、planRestore/restoreProgress 409、HTTP 映射 409', async () => {
  const events = [...baseEvents(), marker(6, 1, 1_000_002)]
  assert.throws(() => sf.computeShadowed(events), isSpan404, 'computeShadowed 404')
  assert.throws(() => sf.computeShadowAttribution(events), isSpan404, 'computeShadowAttribution 404')
  assert.throws(() => core.foldSurfaceNodes(events), isSpan404, 'fold 404')
  assert.throws(() => core.diskSurfaceNodes(events), isSpan404, 'diskSurfaceNodes 404')
  assert.throws(() => core.planRestore(events, 6), isSpan409, 'planRestore 409')
  assert.throws(() => core.restoreProgress(events, 6), isSpan409, 'restoreProgress 409')
  let foldErr = null
  try {
    core.foldSurfaceNodes(events)
  } catch (error) {
    foldErr = error
  }
  assert.equal(_internals.errorStatusOf(foldErr), 409, 'HTTP 层统一 409')

  const id = 'session-9b9b0001-1111-4222-8333-000000000001'
  assert.throws(() => _internals.deriveFromEvents(HEADER(id), events), isSpan404)
  const logPath = writeLog(id, events)
  assert.equal(indexModule.buildEntry({ stat: fs.statSync(logPath), header: HEADER(id), events }), null, '超 span 不建索引')

  const pre = baseEvents()
  const preDerived = _internals.deriveFromEvents(HEADER(id), pre)
  assert.throws(
    () =>
      applyDerivedBatch(preDerived, [marker(6, 1, 1_000_002)], {
        events: pre,
        texts: _internals.derivedTexts.get(preDerived),
      }),
    err => err instanceof NotIncrementalError,
    '增量超 span 放弃并回退全量',
  )
})

test('混合正向大区间 + 反向 pair：恰好 4,000,000 通过，超 1 项 hidden/fold/增量/索引同判', async () => {
  const near = nearEvents()
  assert.equal(sf.computeShadowAttribution(near).expansionUsed, 4_000_000, 'hidden 累计 4,000,000')
  assert.equal(core.foldSurfaceNodes(near).expansionUsed, 4_000_000, 'fold 累计 4,000,000')
  const id = 'session-9b9b0002-1111-4222-8333-000000000002'
  const nearLog = writeLog(id, near)
  const nearEntry = indexModule.buildEntry({ stat: fs.statSync(nearLog), header: HEADER(id), events: near })
  assert.ok(nearEntry, '恰好 4,000,000 可建索引')
  assert.equal(nearEntry.expansionUsed, 4_000_000)

  const over = overEvents()
  assert.throws(() => sf.computeShadowAttribution(over), isBudget, 'hidden 超限 409')
  assert.throws(() => sf.computeShadowed(over), isBudget)
  assert.throws(() => core.foldSurfaceNodes(over), isBudget, 'fold 超限 409')
  assert.throws(() => core.buildRestoreIndex(over), isBudget, 'buildRestoreIndex 超限 409')
  assert.throws(() => _internals.deriveFromEvents(HEADER(id), over), isBudget)

  const pre = baseEvents()
  const preDerived = _internals.deriveFromEvents(HEADER(id), pre)
  const batch = over.slice(pre.length)
  assert.throws(
    () =>
      applyDerivedBatch(preDerived, batch, {
        events: pre,
        texts: _internals.derivedTexts.get(preDerived),
      }),
    err => err instanceof NotIncrementalError,
    '增量累计超限回退全量',
  )

  const overLog = writeLog(id + '-over', over)
  assert.equal(indexModule.buildEntry({ stat: fs.statSync(overLog), header: HEADER(id + '-over'), events: over }), null, '超限不建索引')
  const preLog = writeLog(id + '-merge', pre)
  assert.equal(await indexModule.rememberLogIndex(preLog, { stat: fs.statSync(preLog), header: HEADER(id + '-merge'), events: pre }), true)
  await _internals.diskAppend(preLog, batch)
  assert.equal(await indexModule.readFromIndex(preLog, fs.statSync(preLog)), null, 'merge 超限丢弃索引')
  assert.equal(indexModule.hasLogIndex(preLog), false, '失败条目已丢弃')
})

// ---------------------------------------------------------------------------
// /stage/commit 幂等指纹含 stage 代际
// ---------------------------------------------------------------------------
test('stage/commit：不同 stage 复用 opId 409；同 stage 并发/重试/提交后重试幂等', async () => {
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
  const call = async (method, url, body) => {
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
      writeHead(s) { this.status = s },
      end(p) { this.body = p === undefined ? undefined : JSON.parse(p) },
    }
    await handler(req, res)
    return res
  }
  const post = (p, b) => call('POST', p, JSON.stringify(b))
  let counter = 0
  const fresh = () => {
    counter += 1
    const sid = `session-57a6e000-0000-4000-8000-00000000${String(9000 + counter)}`
    const dir = path.join(HOME, 'sessions', 'proj-stage5', sid)
    fs.mkdirSync(dir, { recursive: true })
    const events = [
      { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
      { type: 'system/message', seq: 2, time: BASE + 2, data: { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, surfaceOp: 'append' },
      member(3),
      member(4),
      member(5),
      { type: 'turn/end', seq: 6, time: BASE + 6, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), sf.encodeSessionFile(HEADER(sid), events))
    return { sid, users: [3, 4, 5] }
  }
  _internals.opIdStore.clear()

  const a = fresh()
  assert.equal((await post('/api/message-ops/stage', { sessionId: a.sid, kind: 'delete', seq: a.users[0] })).status, 200)
  const first = await post('/api/message-ops/stage/commit', { sessionId: a.sid, opId: 'op-stage-A' })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(first.body.staged, true)
  // 同 stage 已提交（stage 已清）：同 opId 重试仍幂等返回首次结果
  const retry = await post('/api/message-ops/stage/commit', { sessionId: a.sid, opId: 'op-stage-A' })
  assert.equal(retry.status, 200, JSON.stringify(retry.body))
  assert.equal(retry.body.eventSeq, first.body.eventSeq)
  assert.equal(retry.body.idempotent, true)
  // 不同 stage 复用同一 opId → 409 冲突，且新 stage 保留
  assert.equal((await post('/api/message-ops/stage', { sessionId: a.sid, kind: 'delete', seq: a.users[1] })).status, 200)
  const conflict = await post('/api/message-ops/stage/commit', { sessionId: a.sid, opId: 'op-stage-A' })
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body))
  assert.ok(_internals.readStage(a.sid), '冲突不得删除新 stage')
  _internals.clearStage(a.sid)

  // 同 stage 并发提交（同 opId）：只写一次、结果一致
  const b = fresh()
  assert.equal((await post('/api/message-ops/stage', { sessionId: b.sid, kind: 'delete', seq: b.users[1] })).status, 200)
  const [c1, c2] = await Promise.all([
    post('/api/message-ops/stage/commit', { sessionId: b.sid, opId: 'op-stage-B' }),
    post('/api/message-ops/stage/commit', { sessionId: b.sid, opId: 'op-stage-B' }),
  ])
  assert.equal(c1.status, 200, JSON.stringify(c1.body))
  assert.equal(c2.status, 200, JSON.stringify(c2.body))
  assert.equal(c1.body.eventSeq, c2.body.eventSeq, '并发必须共享同一个结果')
  assert.equal(_internals.readStage(b.sid), null)
})

// ---------------------------------------------------------------------------
// 幂等结果隔离
// ---------------------------------------------------------------------------
test('幂等结果隔离：外部修改嵌套对象不污染缓存与后续命中', async () => {
  const store = new OpIdStore()
  const original = { ok: true, nested: { list: [1, 2] } }
  store.set('op-iso', original)
  original.nested.list.push(99)
  assert.deepEqual(store.get('op-iso').nested.list, [1, 2], 'set 后外部修改不得影响缓存')
  const hit = store.get('op-iso')
  hit.nested.list.push(3)
  assert.deepEqual(store.get('op-iso').nested.list, [1, 2], 'get 返回值修改不得影响下一次命中')

  const store2 = new OpIdStore()
  let calls = 0
  const r1 = await store2.run('op-run', 'fp', async () => {
    calls += 1
    return { ok: true, nested: { a: 1, arr: [1] } }
  })
  assert.equal(r1.idempotent, false)
  r1.result.nested.a = 9
  r1.result.nested.arr.push(9)
  const r2 = await store2.run('op-run', 'fp', async () => {
    calls += 1
    return { ok: false }
  })
  assert.equal(r2.idempotent, true)
  assert.equal(calls, 1, '命中不得再次执行')
  assert.deepEqual(r2.result.nested, { a: 1, arr: [1] }, '嵌套结果必须与缓存隔离')
  // 并发等待者也不共享同一个可变对象
  let release
  const gate = new Promise(resolve => { release = resolve })
  const p1 = store2.run('op-run2', 'fp', async () => {
    await gate
    return { ok: true, nested: { b: 2 } }
  })
  await new Promise(r => setTimeout(r, 0))
  const p2 = store2.run('op-run2', 'fp', async () => ({ ok: false }))
  release()
  const [w1, w2] = await Promise.all([p1, p2])
  w1.result.nested.b = 7
  assert.deepEqual(w2.result.nested, { b: 2 })
  assert.deepEqual((await store2.run('op-run2', 'fp', async () => ({ ok: false }))).result.nested, { b: 2 })
})
