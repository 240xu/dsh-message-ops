/**
 * 0.80.2 服务端缺陷修复回归测试（server-core-hunter 报告）。
 *
 * 覆盖：
 *   P0-1 adoptIncrementalCache 并发宿主追加快照竞态
 *   P0-2 assertAppendIntact / diskTailMaxSeq 盲区（同 seq 碰撞 + >64KB 尾帧 + 不可读尾）
 *   P1-1 withOpId 幂等键作用域 + 在途合并
 *   P1-2 agent 工具 text 不得泄露被遮蔽原文（HTTP /text 保持原行为）
 *   P1-3 live planRevert 单节点 system prompt 头节点拒绝
 *   P1-4 since 增量前缀摘要纳入 editShadowed / ownShadowed 等归因字段
 *   P2-1 restoreProgressFromIndex 反向无凭据与 restoreProgress 对齐
 *   P2-2 编辑凭据 / 正向遮蔽展开预算
 *   P2-3 own/edit marker 身份互斥（edit 优先）
 *   P2-5 尾窗派生降级时 /search 不得静默成功
 *   P2-6 readSessionPrefix 丢弃撕裂尾截断帧
 *   P2-8 空事件日志 cursor:null
 *   P2-9 /revert /delete 对 edit marker 的 409 文案
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { constants, zstdCompressSync } from 'node:zlib'

const HOME = makeTempDir('iso-fix-mops-0.80.2-')
process.env.DSH_HOME = HOME
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))

const { encodeSessionFile, readSessionFile, readSessionPrefix, checkEventSeqDensity } = await import('../src/session-file.js')
const {
  OpsError,
  planRevert,
  planRevertFromEvents,
  planDeleteFromEvents,
  restoreProgress,
  restoreProgressFromIndex,
  buildRestoreIndex,
  isMarkerEvent,
  isOwnMarkerEvent,
} = await import('../src/ops-core.js')
const { apply, createMessageOpsTool, _internals } = await import('../src/index.js')
const { applyDerivedBatch, NotIncrementalError } = await import('../src/derived-incremental.js')
const { digestPrefixes } = await import('../src/incremental.js')
const {
  computeShadowed,
  computeEditShadowed,
  computeShadowAttribution,
  listMessages,
  looksLikeOwnMarker,
  looksLikeEditMarker,
  EDIT_OPS_MARKER,
} = await import('../src/session-file.js')

const BASE = 1791000000000
const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })
const headerOf = sid => ({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/iso-fix', isSeeded: false, delegationDepth: 0 })

function baseEvents() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
    ev(3, 'user/message', { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'row3 question' }] }, { surfaceOp: 'append' }),
    ev(4, 'assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'a4', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'row4 answer' }] } }, { surfaceOp: 'append' }),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

function seed(sid, events = baseEvents(), headerExtra = {}) {
  const dir = path.join(HOME, 'sessions', 'proj-iso-fix', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile({ ...headerOf(sid), ...headerExtra }, events))
  return { dir, logPath, events }
}

function appendFrame(logPath, event) {
  const frame = zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n', 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  fs.appendFileSync(logPath, frame)
}

function boot() {
  const routes = new Map()
  const services = {
    webServer: { register: s => (routes.set(s.path, s.handler), () => {}) },
    connection: { requestRejection: () => false },
    sessions: { get: () => undefined, flush: async () => {} },
    agents: { get: () => undefined },
  }
  const ctx = { effect: f => (typeof f === 'function' ? f() : f), get: n => services[n], inject: (_d, f) => f(ctx), on: () => () => {} }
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
  return { routes, ctx }
}

async function call(routes, method, url, body) {
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, 'route not registered: ' + url)
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3599', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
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

const diskCtx = { get: () => undefined }

// ---------------------------------------------------------------------------
// P0-1 · adoptIncrementalCache 并发宿主追加快照竞态
// ---------------------------------------------------------------------------
test('P0-1 追加阶段的宿主追赶事件必须可见（缓存不得绑定到旧派生）', async t => {
  const sid = 'session-c0de0001-1111-4222-8333-444455556601'
  const { logPath } = seed(sid)
  _internals.derivedCache.clear()
  _internals.clearPendingLiveWrites()
  _internals.setDiskWritePhaseHookForTests(null)
  _internals.setPreAppendHookForTests(null)

  const first = await _internals.opsList(diskCtx, sid, {})
  assert.ok(first.messages.some(m => m.seq === 3))
  assert.ok(_internals.derivedCache.get(logPath), 'seed GET must populate derived cache')

  let appended = false
  _internals.setDiskWritePhaseHookForTests(name => {
    if (name === 'append' && !appended) {
      appended = true
      // 宿主在插件帧落盘后、自检/接管之前追加自己的事件（seq 12，非碰撞）。
      appendFrame(logPath, ev(12, 'user/message', { id: 'hu12', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'HOST-EVENT-MUST-BE-VISIBLE' }] }, { surfaceOp: 'append' }))
    }
  })
  t.after(() => {
    _internals.setDiskWritePhaseHookForTests(null)
    _internals.setPreAppendHookForTests(null)
  })

  const out = await _internals.opsCommit(diskCtx, 'revert', sid, 3)
  _internals.setDiskWritePhaseHookForTests(null)
  assert.equal(out.ok, true)

  const disk = readSessionFile(logPath).events
  assert.ok(disk.some(e => e.seq === 12), 'host event must be on disk')
  assert.equal(checkEventSeqDensity(disk).ok, true)

  // 缓存条目不得以「最终 stat + 缺少宿主事件的旧派生」形式留在表里。
  const entry = _internals.derivedCache.get(logPath)
  if (entry && entry.value) {
    assert.ok(
      entry.value.messages.some(m => m.seq === 12),
      'adopted cache entry must contain the host event, not a stale derived snapshot',
    )
  }

  const after = await _internals.opsList(diskCtx, sid, {})
  assert.ok(after.messages.some(m => m.seq === 12), 'host event must be visible via /messages after adopt')
  assert.equal(after.cursor, 12, 'cursor must advance to the final event seq')
  assert.ok(after.messages.some(m => m.seq === 9 && m.marker === true), 'our marker row must be present')
})

// ---------------------------------------------------------------------------
// P0-2 · assertAppendIntact / diskTailMaxSeq 盲区
// ---------------------------------------------------------------------------
test('P0-2 并发写者追加相同 seq 造成重复 → 写后自检 409，不得假成功', async t => {
  const sid = 'session-c0de0002-1111-4222-8333-444455556602'
  const { logPath } = seed(sid)
  _internals.derivedCache.clear()
  _internals.setDiskWritePhaseHookForTests(null)
  _internals.setPreAppendHookForTests(null)
  let fired = false
  _internals.setDiskWritePhaseHookForTests(name => {
    if (name === 'append' && !fired) {
      fired = true
      // 与插件本批 batchMax（revert 合成窗口 seq 11）撞号。
      appendFrame(logPath, ev(11, 'user/message', { id: 'host11', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'colliding event' }] }, { surfaceOp: 'append' }))
    }
  })
  t.after(() => _internals.setDiskWritePhaseHookForTests(null))

  await assert.rejects(
    () => _internals.opsCommit(diskCtx, 'revert', sid, 3),
    err => {
      assert.ok(err instanceof OpsError)
      assert.equal(err.status, 409)
      assert.match(err.message, /collided|seq check|repair-log/i)
      return true
    },
  )
  assert.equal(fired, true)
  const events = readSessionFile(logPath).events
  assert.ok(events.filter(e => e.seq === 11).length >= 2, '夹具：撞号事件确实落盘')
  assert.equal(checkEventSeqDensity(events).ok, false, '碰撞后日志已不稠密')
})

test('P0-2 >64KB 尾帧可被读回：磁盘领先宿主内存时 live 写入仍 409（旧实现静默放行）', async t => {
  const sid = 'session-c0de0003-1111-4222-8333-444455556603'
  // 单帧 > 64KB（随机文本不可压缩）：旧 diskTailMaxSeq 的 64KB 尾窗读不到完整帧 → null → 放行。
  const huge = crypto.randomBytes(160 * 1024).toString('hex')
  const events = baseEvents()
  events.push(ev(7, 'user/message', { id: 'huge7', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'HUGE-' + huge }] }, { surfaceOp: 'append' }))
  const { logPath } = seed(sid, events)
  assert.ok(fs.statSync(logPath).size > 64 * 1024, '夹具：压缩日志必须超过 64KB')
  // 验证尾帧确实无法在旧 64KB 窗口里完整定位（尾帧即 body 帧）。
  const oldTail = await _internals.readSessionTail(logPath, { minWindowBytes: 4096, maxWindowBytes: 65536, minMessages: 0 })
  assert.equal(oldTail.unavailable, true, '夹具自检：旧参数读不到 >64KB 尾帧')

  const memory = events.slice(0, 7) // 宿主内存只有 0..6；磁盘上已有 seq 7
  const appended = []
  let cursor = 90
  const session = {
    id: sid,
    surface: { nodes: [2, 3, 4] },
    log: memory,
    append(type, data) {
      appended.push({ type, seq: cursor++, data })
      return { seq: cursor - 1 }
    },
  }
  const ctx = {
    sessions: { get: id => (id === sid ? session : undefined), list: () => [session] },
    agents: { get: id => (id === sid ? { status: 'idle' } : undefined) },
    get: n => (n === 'sessions' ? ctx.sessions : n === 'agents' ? ctx.agents : undefined),
  }
  await assert.rejects(
    () => _internals.opsCommit(ctx, 'delete', sid, 3),
    err => err instanceof OpsError && err.status === 409 && /ahead of the host/.test(err.message),
  )
  assert.deepEqual(appended, [], '磁盘领先时不得 append 任何事件')
})

test('P0-2 尾帧不可读（损坏尾部）时 fail-closed 409，不静默放行', async t => {
  const sid = 'session-c0de0004-1111-4222-8333-444455556604'
  const events = baseEvents()
  const { logPath } = seed(sid, events)
  // 尾部追加一段非 zstd 垃圾（>4B），使尾帧链无法定位。
  fs.appendFileSync(logPath, Buffer.from('THIS-IS-NOT-A-ZSTD-FRAME-AT-ALL'))
  const memory = events.slice(0, 6)
  const appended = []
  let cursor = 90
  const session = {
    id: sid,
    surface: { nodes: [2, 3, 4] },
    log: memory,
    append(type, data) {
      appended.push({ type, seq: cursor++, data })
      return { seq: cursor - 1 }
    },
  }
  const ctx = {
    sessions: { get: id => (id === sid ? session : undefined), list: () => [session] },
    agents: { get: id => (id === sid ? { status: 'idle' } : undefined) },
    get: n => (n === 'sessions' ? ctx.sessions : n === 'agents' ? ctx.agents : undefined),
  }
  await assert.rejects(
    () => _internals.opsCommit(ctx, 'delete', sid, 3),
    err => err instanceof OpsError && err.status === 409,
  )
  assert.deepEqual(appended, [])
})

// ---------------------------------------------------------------------------
// P1-1 · withOpId 幂等键作用域 + 在途合并
// ---------------------------------------------------------------------------
test('P1-1 跨端点/跨会话复用同一 opId 不得返回假成功，也不得改错会话', async () => {
  const { routes } = boot()
  _internals.opIdStore.clear()
  const sidA = 'session-c1d10001-1111-4222-8333-444455556611'
  const sidB = 'session-c1d10002-1111-4222-8333-444455556612'
  const A = seed(sidA)
  const B = seed(sidB)
  const r1 = await call(routes, 'POST', '/api/message-ops/revert', { sessionId: sidA, seq: 3, opId: 'shared-op' })
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  assert.equal(r1.body.ok, true)
  const beforeB = readSessionFile(B.logPath).events.length
  const r2 = await call(routes, 'POST', '/api/message-ops/edit', { sessionId: sidB, seq: 3, opId: 'shared-op' })
  assert.equal(r2.status, 409, 'cross-endpoint/cross-session opId reuse must be rejected: ' + JSON.stringify(r2.body))
  assert.notEqual(r2.body.ok, true)
  assert.notEqual(r2.body.idempotent, true, '不得被当成同一动作的幂等成功')
  assert.equal(readSessionFile(B.logPath).events.length, beforeB, '被拒绝的请求不得写入另一个会话')
})

test('P1-1 同 opId 参数变化（seq）→ 409 拒绝，不执行第二次', async () => {
  const { routes } = boot()
  _internals.opIdStore.clear()
  const sid = 'session-c1d10003-1111-4222-8333-444455556613'
  const { logPath } = seed(sid)
  const first = await call(routes, 'POST', '/api/message-ops/delete', { sessionId: sid, seq: 3, opId: 'param-op' })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const countAfterFirst = readSessionFile(logPath).events.length
  const second = await call(routes, 'POST', '/api/message-ops/delete', { sessionId: sid, seq: 4, opId: 'param-op' })
  assert.equal(second.status, 409, 'same opId with different params must be rejected: ' + JSON.stringify(second.body))
  assert.equal(readSessionFile(logPath).events.length, countAfterFirst, '不得执行参数不同的第二次')
})

test('P1-1 并发同 opId 两请求都成功且只执行一次（在途合并）', async t => {
  const { routes } = boot()
  _internals.opIdStore.clear()
  const sid = 'session-c1d10004-1111-4222-8333-444455556614'
  const { logPath } = seed(sid)
  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  let entered
  const enteredP = new Promise(resolve => {
    entered = resolve
  })
  let hooked = false
  _internals.setPreAppendHookForTests(async () => {
    if (hooked) return
    hooked = true
    entered()
    await gate
  })
  t.after(() => {
    _internals.setPreAppendHookForTests(null)
    _internals.setDiskWritePhaseHookForTests(null)
  })
  const body = { sessionId: sid, seq: 3, opId: 'same-op' }
  const p1 = call(routes, 'POST', '/api/message-ops/revert', body)
  await enteredP
  const p2 = call(routes, 'POST', '/api/message-ops/revert', body)
  await new Promise(resolve => setTimeout(resolve, 50))
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.status, 200, JSON.stringify(r1.body))
  assert.equal(r2.status, 200, 'concurrent same-opId retry must also succeed: ' + JSON.stringify(r2.body))
  assert.equal(r2.body.eventSeq, r1.body.eventSeq, 'both must share the first event seq')
  assert.equal(r2.body.idempotent, true, 'follower must be marked idempotent')
  const markers = readSessionFile(logPath).events.filter(e => e.data && e.data.opsMarker === 'message-ops/v1')
  assert.equal(markers.length, 1, 'write must execute exactly once')
  assert.equal(checkEventSeqDensity(readSessionFile(logPath).events).ok, true)
})

test('P1-1 同一 opId 的 sessionId 两种拼写归一为同一键（重试命中幂等）', async () => {
  const { routes } = boot()
  _internals.opIdStore.clear()
  const sid = 'session-c1d10005-1111-4222-8333-444455556615'
  const { logPath } = seed(sid)
  const first = await call(routes, 'POST', '/api/message-ops/revert', { sessionId: sid, seq: 3, opId: 'variant-op' })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const count = readSessionFile(logPath).events.length
  const bare = sid.slice('session-'.length)
  const second = await call(routes, 'POST', '/api/message-ops/revert', { sessionId: bare, seq: 3, opId: 'variant-op' })
  assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.equal(second.body.idempotent, true)
  assert.equal(second.body.eventSeq, first.body.eventSeq)
  assert.equal(readSessionFile(logPath).events.length, count, 'same action retry under id variant must not write again')
})

// ---------------------------------------------------------------------------
// P1-2 · agent 工具 text 不得返回被 revert/delete/edit 遮蔽的原文
// ---------------------------------------------------------------------------
function makeToolWithInternals() {
  let spec
  const defineTool = d => {
    spec = d
    return d
  }
  const opsCtx = { get: () => undefined }
  createMessageOpsTool({
    defineTool,
    ctx: opsCtx,
    authorizeTarget: async () => {},
    ops: {
      list: (c, id, opts) => _internals.opsList(c, id, opts),
      search: (c, id, q, opts) => _internals.opsSearch(c, id, q, opts),
      text: (c, id, seq, opts) => _internals.opsText(id, seq, c, opts),
      revert: (c, id, seq) => _internals.opsCommit(c, 'revert', id, seq),
      delete: (c, id, seq) => _internals.opsCommit(c, 'delete', id, seq),
      restore: (c, id, seq, upTo) => _internals.opsRestore(c, id, seq, upTo),
    },
  })
  return spec
}

for (const mode of ['revert', 'delete', 'edit']) {
  test(`P1-2 工具 text 不泄露被 ${mode} 遮蔽的原文（HTTP /text 保持原行为）`, async () => {
    const { routes } = boot()
    const sid = `session-c1d2000${mode === 'revert' ? '1' : mode === 'delete' ? '2' : '3'}-1111-4222-8333-444455556620`
    const events = baseEvents()
    const secret = `SECRET-${mode.toUpperCase()}-CONTENT-needle-xyz`
    events[3].data.content[0].text = secret
    seed(sid, events)
    const ctx = { get: () => undefined }
    const committed = await _internals.opsCommit(ctx, mode, sid, 3)
    assert.equal(committed.ok, true, JSON.stringify(committed))

    const spec = makeToolWithInternals()
    const out = await spec.execute({ action: 'text', sessionId: sid, seq: 3 }, {})
    const rendered = typeof out === 'string' ? out : JSON.stringify(out)
    assert.equal(rendered.includes(secret), false, `tool text must not return ${mode}-shadowed original text: ${rendered}`)
    assert.match(rendered, /failed|no readable text/i, 'must clearly fail or report no readable text')

    // HTTP /text 保持原行为：面板引用/隐藏行仍需原文（用于编辑/复制）。
    const http = await call(routes, 'GET', `/api/message-ops/text?sessionId=${encodeURIComponent(sid)}&seq=3`)
    assert.equal(http.status, 200, JSON.stringify(http.body))
    assert.equal(http.body.text, secret)
  })
}

// ---------------------------------------------------------------------------
// P1-3 · live planRevert 单节点 system prompt 头节点必须与磁盘同判 409
// ---------------------------------------------------------------------------
test('P1-3 live planRevert：单/多节点 system prompt 头节点一律 409（零 append）', async () => {
  const sys = ev(
    2,
    'system/message',
    { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'SYSTEM PROMPT' }] } },
    { surfaceOp: 'append' },
  )
  const events = [sys, ev(3, 'user/message', { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q' }] }, { surfaceOp: 'append' })]
  for (const surface of [{ nodes: [2], events }, { nodes: [2] }, { nodes: [2, 3], events }, { nodes: [2, 3] }]) {
    assert.throws(
      () => planRevert(surface, 2),
      err => err instanceof OpsError && err.status === 409 && /node 0 holds the system prompt|system prompt/i.test(err.message),
      'planRevert must reject system prompt head as revert target: ' + JSON.stringify(surface.nodes),
    )
  }
  // 非头节点照常放行
  assert.equal(planRevert({ nodes: [2, 3], events }, 3).startSeq, 3)
})

test('P1-3 live /revert 与 /edit 指向 system prompt 头节点：409 且零 append', async () => {
  const sid = 'session-c1d30001-1111-4222-8333-444455556630'
  const events = baseEvents()
  const { logPath } = seed(sid, events)
  for (const mode of ['revert', 'edit']) {
    const appended = []
    let cursor = 90
    const session = {
      id: sid,
      // 单节点头节点：旧实现只拦多节点，这条会放行并写入；必须 409 且零 append。
      surface: { nodes: [2] },
      log: events,
      append(type, data) {
        appended.push({ type, seq: cursor++, data })
        return { seq: cursor - 1 }
      },
    }
    const ctx = {
      sessions: { get: id => (id === sid ? session : undefined), list: () => [session] },
      agents: { get: id => (id === sid ? { status: 'idle' } : undefined) },
      get: n => (n === 'sessions' ? ctx.sessions : n === 'agents' ? ctx.agents : undefined),
    }
    const before = fs.statSync(logPath).size
    await assert.rejects(
      () => _internals.opsCommit(ctx, mode, sid, 2),
      err => err instanceof OpsError && err.status === 409 && /system prompt|node 0/i.test(err.message),
      `live ${mode} on system head must be rejected`,
    )
    assert.deepEqual(appended, [], `live ${mode} must not append any event`)
    assert.equal(fs.statSync(logPath).size, before, 'disk log must be unchanged')
  }
})

// ---------------------------------------------------------------------------
// P1-4 · since 增量前缀摘要必须纳入 editShadowed / ownShadowed 等归因字段
// ---------------------------------------------------------------------------
test('P1-4 摘要字段：editShadowed / ownShadowed / editMarker / replayedFrom 任一变化都改变摘要', () => {
  const header = headerOf('session-c1d40000-1111-4222-8333-444455556640')
  const baseRow = {
    seq: 3,
    time: 10,
    id: 'u3',
    type: 'user/message',
    role: 'user',
    visible: true,
    shadowed: true,
    ownShadowed: true,
    editShadowed: false,
    marker: false,
    editMarker: false,
    replayed: false,
    replayedFrom: null,
    range: null,
  }
  const digest = row => digestPrefixes([row], header, [3]).get(3)
  const baseline = digest(baseRow)
  const variants = [
    { ...baseRow, ownShadowed: false, editShadowed: true },
    { ...baseRow, ownShadowed: false, editShadowed: false },
    { ...baseRow, editMarker: true },
    { ...baseRow, replayed: true, replayedFrom: 1 },
    { ...baseRow, range: { start: 3, end: 4 } },
  ]
  for (const variant of variants) {
    assert.notEqual(digest(variant), baseline, 'digest must change when attribution/identity fields change')
  }
})

test('P1-4 追加重叠 edit marker 后：带 since 的响应不得返回旧前缀（必须 full:true 且归属翻转）', async () => {
  const sid = 'session-c1d40001-1111-4222-8333-444455556641'
  const events = [
    ...baseEvents(),
    ev(7, 'turn/start', { turn: 2, reason: 'message-ops' }),
    ev(8, 'step/start', { turn: 2, step: 1 }),
    ev(
      9,
      'system/message',
      {
        turn: 2,
        step: 1,
        opsMarker: 'message-ops/v1',
        text: '[消息回滚] 已回滚到 seq 3',
        message: { id: 'mk9', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      },
      { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 }, sourceEventSeqs: [3, 4] },
    ),
    ev(10, 'step/end', { turn: 2, step: 1 }),
    ev(11, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
  const { logPath } = seed(sid, events)
  _internals.derivedCache.clear()
  const first = await _internals.opsList(diskCtx, sid, {})
  assert.equal(first.cursor, 11)
  const row3Before = first.messages.find(m => m.seq === 3)
  assert.equal(row3Before.ownShadowed, true)
  assert.equal(row3Before.editShadowed, false)
  assert.equal(first.shadowedCount, 2)
  assert.equal(first.editShadowedCount, 0)

  // 追加 edit marker（与已 own-shadowed 的 3..4 重叠）→ 归属翻转，旧前缀摘要必须失效。
  appendFrame(
    logPath,
    ev(
      12,
      'system/message',
      {
        turn: 3,
        step: 1,
        opsMarker: EDIT_OPS_MARKER,
        text: '[消息编辑] 已编辑 seq 3',
        message: { id: 'ed12', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      },
      { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 }, sourceEventSeqs: [3, 4] },
    ),
  )
  const delta = await _internals.opsList(diskCtx, sid, { since: first.cursor })
  assert.equal(delta.full, true, 'attribution flip in prefix must force full:true')
  assert.equal(delta.cursor, 12)
  const row3After = delta.messages.find(m => m.seq === 3)
  assert.equal(row3After.shadowed, true)
  assert.equal(row3After.editShadowed, true)
  assert.equal(row3After.ownShadowed, false)
  assert.equal(delta.shadowedCount, 0)
  assert.equal(delta.editShadowedCount, 2)
})

// ---------------------------------------------------------------------------
// P2-1 · restoreProgressFromIndex 反向无凭据必须与 restoreProgress 结论一致
// ---------------------------------------------------------------------------
test('P2-1 反向无凭据 marker：直算与索引版 restoreProgress 逐字段一致（空候选、complete）', () => {
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(3, 'user/message', { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'U3' }] }, { surfaceOp: 'append' }),
    ev(4, 'assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'a4', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'A4' }] } }, { surfaceOp: 'append' }),
    ev(5, 'user/message', { id: 'u5', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'U5' }] }, { surfaceOp: 'append' }),
    ev(6, 'assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'a6', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'A6' }] } }, { surfaceOp: 'append' }),
    ev(
      10,
      'system/message',
      {
        turn: 2,
        step: 1,
        opsMarker: 'message-ops/v1',
        text: '[消息回滚] 反向区间无凭据',
        message: { id: 'm10', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      },
      { surfaceOp: { op: 'replace', startSeq: 9, endSeq: 2 } },
    ),
  ]
  // 注意：所有事件 seq 必须稠密对索引/折叠没有强要求，但 restoreProgress 两者都不依赖密度。
  const direct = restoreProgress(events, 10)
  const indexed = restoreProgressFromIndex(buildRestoreIndex(events), 10)
  assert.deepEqual(indexed, direct, 'reverse uncredentialed marker: indexed progress must equal direct progress')
  assert.deepEqual(direct.pendingSeqs, [], 'reverse interval without credentials shadows nothing (no min..max guessing)')
  assert.equal(direct.complete, true)
  assert.equal(direct.candidateCount, 0)

  // 增量派生必须与全量派生同样把该 marker 判为无候选（pendingTurns=[] / restoreComplete=true）。
  const header = headerOf('session-c2d10001-1111-4222-8333-444455556650')
  const full = _internals.deriveFromEvents(header, events)
  const markerRow = full.messages.find(m => m.seq === 10)
  assert.ok(markerRow)
  assert.equal(markerRow.restoreComplete, true)
  assert.deepEqual(markerRow.pendingTurns, [])
})

// ---------------------------------------------------------------------------
// P2-3 · own/edit marker 身份互斥（edit 优先）
// ---------------------------------------------------------------------------
test('P2-3 opsMarker 与正文前缀矛盾时：edit 优先且所有身份判据一致（不得同时为 own）', () => {
  const mk = (seq, data) =>
    ev(
      seq,
      'system/message',
      {
        turn: 2,
        step: 1,
        message: { id: 'm' + seq, role: 'system', source: { kind: 'system-prompt' }, content: [] },
        ...data,
      },
      { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 }, sourceEventSeqs: [3, 4] },
    )
  const cases = [
    mk(20, { opsMarker: EDIT_OPS_MARKER, text: '[消息回滚] opsMarker=edit 但前缀是回滚' }),
    mk(21, { opsMarker: 'message-ops/v1', text: '[消息编辑] opsMarker=own 但前缀是编辑' }),
  ]
  for (const marker of cases) {
    assert.equal(looksLikeEditMarker(marker), true, `seq ${marker.seq}: edit signal wins`)
    assert.equal(looksLikeOwnMarker(marker), false, `seq ${marker.seq}: own must be false when edit signal exists`)
    assert.equal(isMarkerEvent(marker), true, 'generic replace marker predicate stays true')
    assert.equal(isOwnMarkerEvent(marker), false, 'isOwnMarkerEvent must use mutually exclusive edit-priority identity')
    const rows = listMessages([marker])
    const row = rows.find(m => m.seq === marker.seq)
    assert.equal(row.marker, false, 'not an active revert/delete marker')
    assert.equal(row.editMarker, true)
    assert.equal(row.range, null, 'edit marker range must not enter revert range field')
    const attr = computeShadowAttribution([marker])
    assert.deepEqual([...attr.editShadowed].sort((a, b) => a - b), [3, 4])
    assert.deepEqual([...attr.ownShadowed], [], 'ownShadowed must be empty for edit-priority marker')
    assert.deepEqual([...attr.shadowed].sort((a, b) => a - b), [3, 4])
    assert.deepEqual([...attr.hostShadowed], [])
    assert.deepEqual([...computeEditShadowed([marker])].sort((a, b) => a - b), [3, 4])
    assert.deepEqual([...computeShadowed([marker])].sort((a, b) => a - b), [3, 4])
    assert.equal(restoreProgress([marker], marker.seq), null, 'edit-priority marker must not expose restore progress')
    // 增量派生与全量同判：不能把它当 own marker 放进 restoreProgress 索引。
    assert.equal(restoreProgressFromIndex(buildRestoreIndex([marker]), marker.seq), null)
  }
})

// ---------------------------------------------------------------------------
// P2-8 · 空事件日志不得发行负数 cursor（客户端 since 拒负数 → 400）
// ---------------------------------------------------------------------------
test('P2-8 空事件日志：cursor:null（不是 -1），full:true，since=0 仍可用', async () => {
  const sid = 'session-c2d80001-1111-4222-8333-444455556680'
  seed(sid, [])
  _internals.derivedCache.clear()
  const listed = await _internals.opsList(diskCtx, sid, {})
  assert.equal(listed.full, true)
  assert.equal(listed.total, 0)
  assert.equal(listed.cursor, null, 'empty event log must not expose cursor:-1 (rejected by parseSinceParam)')

  const { routes } = boot()
  const res = await call(routes, 'GET', `/api/message-ops/messages?sessionId=${encodeURIComponent(sid)}&since=0`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.full, true)
  assert.equal(res.body.cursor, null)
  assert.equal(res.body.total, 0)
})

// ---------------------------------------------------------------------------
// P2-9 · /revert /delete 指向 edit marker 的 409 文案不得说「restore it instead」
// ---------------------------------------------------------------------------
test('P2-9 edit marker 作为 revert/delete 目标：409 文案按 edit 身份说明不可恢复', async () => {
  const editMarker = ev(
    9,
    'system/message',
    {
      turn: 2,
      step: 1,
      opsMarker: EDIT_OPS_MARKER,
      text: '[消息编辑] 已编辑 seq 3',
      message: { id: 'ed9', role: 'system', source: { kind: 'system-prompt' }, content: [] },
    },
    { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 }, sourceEventSeqs: [3, 4] },
  )
  for (const plan of [() => planRevertFromEvents([editMarker], 9), () => planDeleteFromEvents([editMarker], 9)]) {
    assert.throws(
      plan,
      err =>
        err instanceof OpsError &&
        err.status === 409 &&
        /edit marker/i.test(err.message) &&
        /not a message/i.test(err.message) &&
        !/restore it instead/i.test(err.message),
      'edit marker target copy must not suggest restoring it',
    )
  }

  // 端到端：/edit 写出真 edit marker 后，/revert 与 /delete 指向它都 409 且不写日志。
  const { routes } = boot()
  const sid = 'session-c2d90001-1111-4222-8333-444455556690'
  const { logPath } = seed(sid)
  const edit = await call(routes, 'POST', '/api/message-ops/edit', { sessionId: sid, seq: 3 })
  assert.equal(edit.status, 200, JSON.stringify(edit.body))
  const before = fs.statSync(logPath).size
  for (const path of ['/api/message-ops/revert', '/api/message-ops/delete']) {
    const res = await call(routes, 'POST', path, { sessionId: sid, seq: edit.body.eventSeq })
    assert.equal(res.status, 409, JSON.stringify(res.body))
    assert.match(res.body.error, /edit marker/i)
    assert.doesNotMatch(res.body.error, /restore it instead/i)
  }
  assert.equal(fs.statSync(logPath).size, before, 'rejected edit-marker target must not write')
})

// ---------------------------------------------------------------------------
// P2-6 · readSessionPrefix 必须与 readSessionFile 同逻辑丢弃撕裂尾截断帧
// ---------------------------------------------------------------------------
test('P2-6 readSessionPrefix 丢弃尾部截断帧，且保留完整帧后的 1–3 字节残魔数语义', () => {
  const sid = 'session-c2d60001-1111-4222-8333-444455556660'
  const events = baseEvents()
  const complete = encodeSessionFile(headerOf(sid), events)
  // 造一帧额外事件再截断成半帧，追加在完整日志之后。
  const extraEvent = ev(7, 'user/message', { id: 'u7', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'torn-frame-event' }] }, { surfaceOp: 'append' })
  const fullFrame = zstdCompressSync(Buffer.from(JSON.stringify(extraEvent) + '\n', 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  const torn = fullFrame.subarray(0, Math.max(8, Math.floor(fullFrame.length / 2)))
  const dir = path.join(HOME, 'sessions', 'proj-iso-fix', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, Buffer.concat([complete, torn]))
  const full = readSessionFile(logPath)
  assert.ok(full.tornTail)
  assert.equal(full.events.some(e => e.seq === 7), false, 'readSessionFile drops the truncated frame')
  const prefix = readSessionPrefix(logPath, { maxFrames: 100 })
  assert.equal(prefix.header.id, sid)
  assert.deepEqual(prefix.events, full.events, 'readSessionPrefix must drop the truncated frame instead of failing to decompress it')

  // 完整帧之后只剩 1–3 字节残魔数：完整帧必须全部保留。
  fs.writeFileSync(logPath, Buffer.concat([complete, Buffer.from([0x28, 0xb5])]))
  const full2 = readSessionFile(logPath)
  const prefix2 = readSessionPrefix(logPath, { maxFrames: 100 })
  assert.deepEqual(prefix2.events, full2.events)
  assert.equal(prefix2.events.length, events.length)
})
