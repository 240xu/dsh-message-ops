/**
 * 0.58.0（并发面）：同会话写锁的**排队超时 / 断连取消 / 观测口** —— 全部真执行。
 *
 * 缺陷面：0.57.0 的 `withSessionLock` 只是 Promise 链上排队，**没有超时、没有取消**。
 * 实测（改前基线，见 docs/verification/session-lock-timeout-2026-12-01.md）：
 * 第一个写永远不完成时，第二个请求在 1s / 5s / 10s / 15s 采样点全部 pending，唯一
 * 出路是客户端自己的 15s fetch 超时 —— 用户看到「一直转圈」，错误面给不出原因。
 *
 * 契约（每条断言对应一句产品承诺）：
 *  ① 排队等待超过 `lockWaitTimeoutMs` → 等待者 503（带 `Retry-After`，文案含脱敏
 *    会话 id + 「另一个写仍在进行」+ 重试建议），**持锁写继续跑到完成**（超时不释放
 *    别人的锁）。
 *  ② 同一会话串行、不同会话并行、`session-<uuid>` 与裸 uuid 两种拼写共用同一把锁。
 *  ③ 参数非法必须在**入队之前** 400 —— 不能先排队等 10s 再报参数错。
 *  ④ 请求方断开 → 排队者立刻退出（不写响应、不占队列位）；已开始写不中途放弃。
 *  ⑤ 观测口只给计数/毫秒：等待时间、超时次数、队列深度，**不含会话 id/路径/内容**。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { waitFor } from './_timers.js'

const HOME = makeTempDir('mops-lock-timeout-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFileAsync } = await import('../src/session-file.js')
const { withSessionLock } = await import('../src/write-lock.js')
const { apply, _internals, createMessageOpsTool } = await import('../src/index.js')

const SID_SLOW = 'session-1c000000-1111-4222-8333-222222222222'
const SID_ROUTE = 'session-1c000000-1111-4222-8333-333333333333'
const SID_ABORT = 'session-1c000000-1111-4222-8333-444444444444'
const SID_TOOL = 'session-1c000000-1111-4222-8333-555555555555'
const ROOT = path.join(HOME, 'sessions')
const CWD = '/workspace/lock-timeout'

const ev = (seq, type, data, extra) => ({ type, seq, time: 1_790_000_000_000 + seq, data, ...(extra || {}) })
const userMsg = (seq, text) =>
  ev(seq, 'user/message', { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
const assistantMsg = (seq, text) =>
  ev(
    seq,
    'assistant/message',
    { turn: 1, step: 1, stream: [], message: { id: 'a' + seq, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text }] } },
    { surfaceOp: 'append' },
  )

/** 一条已闭合 turn 的普通会话（写路径可用）。 */
function plainEvents() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    userMsg(2, '第一问'),
    assistantMsg(3, '第一答'),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

function seed(sid, slug = 'proj-lock') {
  const dir = path.join(ROOT, slug, sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: CWD, delegationDepth: 0 }, plainEvents()))
  return logPath
}

const LOG_SLOW = seed(SID_SLOW)
const LOG_ROUTE = seed(SID_ROUTE)
const LOG_ABORT = seed(SID_ABORT)
seed(SID_TOOL)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
/**
 * 真墙钟断言在高负载（loadavg≈20 双跑）下会因调度延迟假红。这里保留全部功能断言
 * （503/LOCK_WAIT_TIMEOUT、队列/持锁状态、脱敏文案），只把提示性上限放宽到仍远低于
 * 默认 10s 超时的量级；慢写夹具拉长到 1.2s，确保「排队超时」与「等慢写完成」可区分。
 */
const LOCK_TIMEOUT_UPPER_MS = 5_000
const PROMPT_UPPER_MS = 2_000
const SLOW_READ_MS = 1_200
const SLOW_WAIT_UPPER_MS = 800
/** 等第一个写真正拿到锁（可观测状态），不靠固定 sleep 赌调度。 */
const waitHeld = () => waitFor(() => observe().session.held === 1, { timeoutMs: 2_000, stepMs: 5 })
const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
const failureOf = async promise => promise.then(value => ({ value }), error => ({ error }))

/**
 * 持锁写 + 附带清理：断言失败时也必须释放 gate，否则一个红用例会把后面用例的
 * 观测计数污染成「还有人在持锁」。
 * @param {(gate: object) => Promise<void>} body 用例体
 */
async function withHeldSession(sid, body) {
  const gate = deferred()
  const holder = withSessionLock(sid, () => gate.promise)
  try {
    await sleep(5)
    await body(gate)
  } finally {
    gate.resolve()
    await holder.catch(() => {})
  }
}

/** 第一次 `fs.promises.readFile` 上的延迟（模拟磁盘挂起/慢写），只生效一次。 */
async function withSlowFirstRead(delayMs, fn) {
  const orig = fs.promises.readFile
  let injected = false
  fs.promises.readFile = async (...args) => {
    if (!injected) {
      injected = true
      await sleep(delayMs)
    }
    return orig.apply(fs.promises, args)
  }
  try {
    return await fn()
  } finally {
    fs.promises.readFile = orig
  }
}

// ---------------------------------------------------------------------------
// 假宿主：一次 apply()，路由用假 req/res 驱动（与 test/error-surface.test.js 同手法）。
// res 是 EventEmitter，这样 `res.on('close')` 的断连信号才可被测试触发。
// ---------------------------------------------------------------------------
const services = {
  sessions: { get: () => undefined, list: undefined },
  agents: { get: () => undefined },
  workspaceRegistry: {
    archivedSessionIds: [],
    async archiveSession() {},
    async unarchiveSession() {},
    async pinSession() {},
  },
}
const routes = new Map()
const host = {
  register(spec) {
    routes.set(spec.path, spec.handler)
    return () => {}
  },
}
const pluginCtx = {
  effect: fn => (typeof fn === 'function' ? fn() : fn),
  get: name => (name === 'webServer' ? host : name === 'connection' ? { requestRejection: () => false } : services[name]),
  inject: (_deps, fn) => fn({ get: name => services[name] }),
  on: () => () => {},
}
{
  const log = console.log
  console.log = () => {}
  try {
    apply(pluginCtx)
  } finally {
    console.log = log
  }
}

function makeRes() {
  const res = new EventEmitter()
  res.status = null
  res.payload = null
  res.headers = null
  res.writableEnded = false
  res.writeHead = function (status, headers) {
    this.status = status
    this.headers = headers || null
  }
  res.end = function (payload) {
    this.payload = payload === undefined ? undefined : JSON.parse(payload)
    this.writableEnded = true
  }
  return res
}

function makeReq(method, url, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:3099', 'content-type': 'application/json' }
  req[Symbol.asyncIterator] = async function* () {
    if (body !== undefined) yield Buffer.from(JSON.stringify(body))
  }
  return req
}

/** 发起一次路由调用，返回未结算的 promise 与可操纵的 req/res（断连测试要用）。 */
function invoke(method, url, body) {
  const req = makeReq(method, url, body)
  const res = makeRes()
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, '路由未注册: ' + url)
  return { req, res, promise: Promise.resolve().then(() => handler(req, res)) }
}

/** 当前观测快照。 */
const observe = () => _internals.lockObservability()

/** 每个用例按需改超时，跑完还原默认值（模块级状态，测试文件内顺序执行）。 */
const withLockTimeout = async (ms, fn) => {
  _internals.setLockWaitTimeoutMs(ms)
  _internals.resetLockObservability()
  try {
    return await fn()
  } finally {
    _internals.setLockWaitTimeoutMs(_internals.DEFAULT_LOCK_WAIT_TIMEOUT_MS)
  }
}

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))

// ═══════════════════════════════════════════════════════════════════════════
// 1. 超时只影响等待者：持锁写必须继续完成，锁不得被「超时释放」
// ═══════════════════════════════════════════════════════════════════════════
test('排队超时 → 等待者 503 退出，持锁写仍完成（锁不被超时破坏）', async () => {
  const sid = 'session-1d000000-1111-4222-8333-000000000001'
  await withLockTimeout(40, () =>
    withHeldSession(sid, async () => {
      const order = []
      const t0 = Date.now()
      const { error } = await failureOf(withSessionLock(sid, async () => order.push('waiter:ran')))
      const waited = Date.now() - t0
      assert.equal(error && error.status, 503, '等待者必须 503，实际: ' + String(error && error.message))
      assert.equal(error.code, 'LOCK_WAIT_TIMEOUT', '必须可被内部区分（路由据此加 Retry-After）')
      assert.equal(error.retryAfterSeconds, 2, '503 必须带可重试间隔')
      assert.ok(waited >= 30 && waited < LOCK_TIMEOUT_UPPER_MS, '必须在配置的超时量级退出，实际等待 ' + waited + 'ms')
      assert.deepEqual(order, [], '等待者不得抢跑')
      assert.equal(observe().session.held, 1, '超时只摘等待者：持锁者的锁必须还在（实际 ' + observe().session.held + '）')
      assert.equal(observe().session.queueDepth, 0, '超时者必须出队')

      // 持锁者的锁不受影响：再来一个等待者也只会在同一把锁上超时。
      const secondWaiter = await failureOf(withSessionLock(sid, async () => {}))
      assert.equal(secondWaiter.error.status, 503)
      assert.equal(observe().session.held, 1, '两次超时后持锁者的锁仍然健在')
    }),
  )
  // gate 已释放：锁回到可用状态，超时没有把锁变成永久 503。
  assert.equal(observe().session.held, 0, '写完成后锁必须释放')
  assert.equal(await withSessionLock(sid, async () => 'after-timeout'), 'after-timeout')
})

// ═══════════════════════════════════════════════════════════════════════════
// 2. 真实 ops 路径：慢写 + 并发同会话请求在超时内 503，前一个写仍成功且只写一次
// ═══════════════════════════════════════════════════════════════════════════
test('慢写期间的并发同会话写：超时内 503，前一个写仍成功且日志只写一次', async () => {
  const ctx = { get: () => undefined }
  await withLockTimeout(40, () =>
    withSlowFirstRead(SLOW_READ_MS, async () => {
      const first = _internals.opsCommit(ctx, 'revert', SID_SLOW, 3)
      try {
        assert.equal(await waitHeld(), true, '前置：第一个请求必须拿到锁并卡在慢读上')
        const t0 = Date.now()
        const { error } = await failureOf(_internals.opsCommit(ctx, 'delete', SID_SLOW, 3))
        const waited = Date.now() - t0
        assert.equal(error && error.status, 503, '并发写必须 503，实际: ' + String(error && error.message))
        assert.ok(waited < SLOW_WAIT_UPPER_MS, '必须在超时（40ms 量级）内返回，实际 ' + waited + 'ms（慢写 ' + SLOW_READ_MS + 'ms）')
        assert.match(error.message, /another write operation is still running/i, '必须说明另一个写仍在进行: ' + error.message)
        assert.match(error.message, /retry/i, '必须给出重试建议')
        assert.doesNotMatch(error.message, new RegExp(SID_SLOW), '响应体不得包含完整会话 id')
        assert.match(error.message, /session-[0-9a-f]{8}…[0-9a-f]{4}/, '会话 id 必须以脱敏形式出现: ' + error.message)

        const firstResult = await first
        assert.equal(firstResult.ok, true, '持锁写必须成功完成')
        const { events } = await readSessionFileAsync(LOG_SLOW)
        const markers = events.filter(e => e.surfaceOp && e.surfaceOp.op === 'replace')
        assert.equal(markers.length, 1, '只允许前一个写落盘；被 503 的请求一个字节都不写')
        assert.equal(observe().session.timeouts, 1, '超时次数进观测口')
      } finally {
        await first.catch(() => {})
      }
    }),
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 3. 不同会话并行：A 持锁时 B 必须立刻拿到自己的锁
// ═══════════════════════════════════════════════════════════════════════════
test('不同会话不互相阻塞：A 持锁期间 B 立即完成', async () => {
  const sidA = 'session-1d000000-1111-4222-8333-000000000003'
  const sidB = 'session-1d000000-1111-4222-8333-000000000004'
  await withLockTimeout(40, () =>
    withHeldSession(sidA, async () => {
      const t0 = Date.now()
      assert.equal(await withSessionLock(sidB, async () => 'b-ok'), 'b-ok', '不同会话必须并行')
      assert.ok(Date.now() - t0 < PROMPT_UPPER_MS, 'B 不得等 A 的锁（实际 ' + (Date.now() - t0) + 'ms）')
      assert.equal(observe().session.queueDepth, 0)
    }),
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 4. 参数非法先 400：不得先进队列再报参数错
// ═══════════════════════════════════════════════════════════════════════════
test('参数非法 400：在入队之前校验，不占用队列位', async () => {
  const sid = 'session-1d000000-1111-4222-8333-000000000005'
  const ctx = { get: () => undefined }
  await withLockTimeout(40, () =>
    withHeldSession(sid, async () => {
      const badId = await failureOf(_internals.opsCommit(ctx, 'revert', 'not-a-session-id', 1))
      assert.equal(badId.error.status, 400, '非法 sessionId 必须 400，实际: ' + String(badId.error && badId.error.message))
      const t0 = Date.now()
      const badSeq = await failureOf(_internals.opsCommit(ctx, 'revert', sid, 'x'))
      assert.equal(badSeq.error.status, 400, '同一会话持锁中，非法 seq 也必须立刻 400')
      const badRestore = await failureOf(_internals.opsRestore(ctx, sid, 3, 'x'))
      assert.equal(badRestore.error.status, 400)
      assert.ok(Date.now() - t0 < PROMPT_UPPER_MS, '参数校验不得排到锁后面（实际 ' + (Date.now() - t0) + 'ms）')
      assert.equal(observe().session.queueDepth, 0, '被 400 的请求不得留下队列项')
      assert.equal(observe().session.timeouts, 0)
    }),
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 5. 超时后队列清空 + 观测口计数（等待毫秒 / 超时次数 / 队列深度）
// ═══════════════════════════════════════════════════════════════════════════
test('超时后队列清空，观测口给出等待毫秒/超时次数/队列深度', async () => {
  const sid = 'session-1d000000-1111-4222-8333-000000000006'
  await withLockTimeout(40, () =>
    withHeldSession(sid, async () => {
      await failureOf(withSessionLock(sid, async () => {}))
      await failureOf(withSessionLock(sid, async () => {}))
      const snap = observe()
      assert.equal(snap.session.timeouts, 2, '两次排队超时必须计数')
      assert.equal(snap.totals.timeouts, 2)
      assert.ok(snap.session.waitMsMax >= 30, '必须记录最大等待毫秒，实际 ' + snap.session.waitMsMax)
      assert.ok(snap.session.waitMsTotal >= snap.session.waitMsMax)
      assert.equal(snap.session.queueDepth, 0, '超时者必须出队')
      assert.equal(snap.session.held, 1, '持锁者仍在（超时没有释放别人的锁，实际 ' + snap.session.held + '）')
      assert.equal(snap.waitTimeoutMs, 40, '观测口必须反映当前配置')
    }),
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 6. 观测口不泄漏：没有会话 id / 路径 / 会话内容
// ═══════════════════════════════════════════════════════════════════════════
test('观测口不含会话 id / 路径 / 会话内容', async () => {
  const sid = 'session-1d000000-1111-4222-8333-000000000007'
  await withLockTimeout(40, () =>
    withHeldSession(sid, async () => {
      await failureOf(withSessionLock(sid, async () => {}))
      const text = JSON.stringify(observe())
      assert.doesNotMatch(text, new RegExp(sid), '不得出现会话 id')
      assert.doesNotMatch(text, /session-1d000000/, '不得出现任何会话 id 片段')
      assert.doesNotMatch(text, /\/tmp\/|\/home\/|sessions\//, '不得出现路径')
      assert.doesNotMatch(text, /第一问|第一答/, '不得出现会话内容')
    }),
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 7. HTTP 写路由：503 + Retry-After + 脱敏文案
// ═══════════════════════════════════════════════════════════════════════════
test('HTTP 写路由：排队超时返回 503 + Retry-After，文案脱敏且可操作', async () => {
  await withLockTimeout(40, () =>
    withSlowFirstRead(SLOW_READ_MS, async () => {
      const first = invoke('POST', '/api/message-ops/revert', { sessionId: SID_ROUTE, seq: 3 })
      try {
        assert.equal(await waitHeld(), true, '前置：第一个写请求必须拿到锁')
        const second = invoke('POST', '/api/message-ops/delete', { sessionId: SID_ROUTE, seq: 3 })
        await second.promise
        assert.equal(second.res.status, 503, '并发写必须 503，实际: ' + JSON.stringify(second.res.payload))
        assert.equal(second.res.headers && second.res.headers['retry-after'], '2', '503 必须带 Retry-After')
        const copy = String(second.res.payload && second.res.payload.error)
        assert.match(copy, /another write operation is still running/i)
        assert.match(copy, /retry/i)
        assert.doesNotMatch(copy, new RegExp(SID_ROUTE), '响应体不得含完整会话 id')
        assert.match(copy, /…/, '会话 id 必须脱敏')
        assert.doesNotMatch(copy, /\/tmp\/|\.zstd/, '不得泄漏内部路径/文件名')
      } finally {
        await first.promise.catch(() => {})
      }
      assert.equal(first.res.status, 200, '持锁写必须成功')
      assert.equal(first.res.payload.ok, true)
    }),
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 8. 请求方断开：排队者立刻退出、不写响应；持锁写继续完成
// ═══════════════════════════════════════════════════════════════════════════
test("客户端断开（res 'close'）：排队者立刻退出且不写响应，持锁写仍完成", async () => {
  await withLockTimeout(10_000, () =>
    withSlowFirstRead(SLOW_READ_MS, async () => {
      const first = invoke('POST', '/api/message-ops/revert', { sessionId: SID_ABORT, seq: 3 })
      try {
        assert.equal(await waitHeld(), true, '前置：第一个写请求必须拿到锁')
        const t0 = Date.now()
        const second = invoke('POST', '/api/message-ops/delete', { sessionId: SID_ABORT, seq: 3 })
        assert.equal(await waitFor(() => observe().session.queueDepth === 1, { timeoutMs: 2_000, stepMs: 5 }), true, '第二个请求必须正在排队')
        // 模拟浏览器关闭标签页：响应没写完 socket 就 close（Node 实测形态）。
        second.res.emit('close')
        await second.promise
        const waited = Date.now() - t0
        assert.ok(waited < PROMPT_UPPER_MS, '断连后必须立刻退出排队，不能等满 10s 超时（实际 ' + waited + 'ms）')
        assert.equal(second.res.status, null, '断连的请求不得再写响应')
        assert.equal(observe().session.queueDepth, 0, '等待者必须出队')
        assert.equal(observe().session.aborts, 1, '断连取消次数进观测口')
        assert.equal(observe().session.timeouts, 0, '断连不是超时')
        assert.equal(observe().session.held, 1, '持锁写仍在进行（断连不释放正在写的锁，实际 ' + observe().session.held + '）')
      } finally {
        await first.promise.catch(() => {})
      }
      assert.equal(first.res.status, 200, '已开始写不得中途放弃，必须完成')
      const { events } = await readSessionFileAsync(LOG_ABORT)
      assert.equal(
        events.filter(e => e.surfaceOp && e.surfaceOp.op === 'replace').length,
        1,
        '被断开的那次请求一个字节都不写',
      )
    }),
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 9. 拿到锁之前就已断开：任务不得执行、锁不得被占
// ═══════════════════════════════════════════════════════════════════════════
test('信号已中止：任务不执行、锁未被占用（不留下一个不会再写的持锁者）', async () => {
  const sid = 'session-1d000000-1111-4222-8333-000000000009'
  await withLockTimeout(1000, async () => {
    const controller = new AbortController()
    controller.abort()
    let ran = false
    const { error } = await failureOf(
      withSessionLock(
        sid,
        async () => {
          ran = true
        },
        { signal: controller.signal },
      ),
    )
    assert.equal(ran, false, '已断开的请求不得执行临界区')
    assert.equal(error && error.code, 'LOCK_WAIT_ABORTED', '必须可区分「请求方放弃」')
    assert.equal(observe().session.held, 0, '锁不得被占住（实际 ' + observe().session.held + '）')
    assert.equal(observe().session.queueDepth, 0)
    // 锁仍可用。
    assert.equal(await withSessionLock(sid, async () => 'ok'), 'ok')
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 10. 两种 id 拼写同一把锁（超时版）：裸 uuid 必须等 `session-<uuid>` 的持锁者
// ═══════════════════════════════════════════════════════════════════════════
test('两种 id 拼写共用同一把锁：裸 uuid 等待 session- 前缀的持锁者并超时 503', async () => {
  const sid = 'session-1d000000-1111-4222-8333-00000000000a'
  const bare = sid.slice('session-'.length)
  await withLockTimeout(40, () =>
    withHeldSession(sid, async () => {
      const { error } = await failureOf(withSessionLock(bare, async () => 'must-not-run'))
      assert.equal(error && error.status, 503, '裸 uuid 不得绕过 session- 前缀的锁，实际: ' + String(error && error.message))
    }),
  )
  assert.equal(await withSessionLock(bare, async () => 'ran-after'), 'ran-after', '持锁者完成后同一把锁可再用')
})

// ═══════════════════════════════════════════════════════════════════════════
// 11. 工具面：模型调用（无 req/无信号）同样受排队上限保护
// ═══════════════════════════════════════════════════════════════════════════
test('工具面（模型调用）撞上排队超时：返回 503 文案而不是无限等待', async () => {
  const tool = createMessageOpsTool({
    defineTool: definition => definition,
    ctx: { get: () => undefined },
    ops: {
      revert: (c, id, seq) => _internals.opsCommit(c, 'revert', id, seq),
      delete: (c, id, seq) => _internals.opsCommit(c, 'delete', id, seq),
    },
  })
  await withLockTimeout(40, () =>
    withHeldSession(SID_TOOL, async () => {
      const t0 = Date.now()
      const text = String(await tool.execute({ action: 'revert', sessionId: SID_TOOL, seq: 3 }, { agent: { session: { header: { cwd: CWD } } } }))
      assert.ok(Date.now() - t0 < LOCK_TIMEOUT_UPPER_MS, '工具调用必须按超时返回（实际 ' + (Date.now() - t0) + 'ms）')
      assert.match(text, /another write operation is still running/i, '工具面必须把 503 文案原样报给模型，实际: ' + text)
      assert.match(text, /retry/i)
    }),
  )
})
