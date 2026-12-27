/**
 * 尾窗缓存 single-flight：同一 key 的并发冷请求只算一次。
 *
 * 契约：
 *  - 同一 key（路径 + mtime + size + 窗口参数）的 N 个并发冷请求共享**同一次**
 *    「读尾窗 + 解压 + 派生」：底层 readSessionTail 只进 1 次（`computes` +1），
 *    其余 N-1 个计入 `inflightHits`，响应逐字段深相等；
 *  - 失败**不粘住**：在途 Promise reject 后清掉在途条目，下一次请求重新计算并成功
 *    （不写负缓存，`entries` 保持 0）；
 *  - LRU/字节上限/失效语义不变：串行第二次仍是普通命中（`hits`），不是 inflight；
 *  - 缓存被禁用（测试/bench 对拍）时不做去重，每次现算（`computes` 与请求数相同）。
 *
 * 夹具：真机事件形状 + 多帧 zstd，maxLogBytes 压到 1024 触发尾窗；失败注入用
 * `chmod 000`（非 root 下读窗口必然 EACCES，且 stat 仍可用 → 失败点落在计算内部）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync, constants } from 'node:zlib'

const home = makeTempDir('mops-tail-single-flight-')
process.env.DSH_HOME = home

const { apply, _internals } = await import('../src/index.js')

const ROOT = path.join(home, 'sessions', 'single-flight-proj')
const FRAME_PARAMS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const frameOf = text => zstdCompressSync(Buffer.from(text, 'utf8'), FRAME_PARAMS)

function headerOf(sid) {
  return { type: 'session', version: 4, id: sid, createdAt: 1792000000000, cwd: '/tmp/single-flight', delegationDepth: 0 }
}

function makeEvents(turns) {
  const events = []
  let seq = 0
  let time = 1792000000000
  const push = (type, data, extra) => {
    events.push({ type, seq: seq++, time: time++, data, ...(extra || {}) })
  }
  for (let turn = 1; turn <= turns; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push('request/header', {
      header: {
        config: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash', maxTokens: 256000, reasoningEffort: 'high' },
        adapterDefaults: { maxTokens: true, reasoningEffort: true },
        tools: [
          { name: 'bash', description: 'Run a shell command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
          { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
        ],
      },
      reason: turn === 1 ? 'initial' : 'continuation',
    })
    if (turn === 1) {
      push(
        'system/message',
        { turn, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' }] } },
        { surfaceOp: 'append' },
      )
    }
    push(
      'user/message',
      { content: [{ type: 'text', text: `用户第 ${turn} 轮：请检查构建状态` }], source: { kind: 'user' }, role: 'user', id: `u${turn}` },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      {
        turn,
        step: 1,
        message: {
          id: `a${turn}`,
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4.1-flash' },
          content: [{ type: 'text', text: `第 ${turn} 轮的回答：构建通过` }],
        },
      },
      { surfaceOp: 'append' },
    )
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return events
}

function encodeFrames(header, events, perFrame) {
  const parts = [frameOf(JSON.stringify(header) + '\n')]
  for (let i = 0; i < events.length; i += perFrame) {
    parts.push(frameOf(events.slice(i, i + perFrame).map(e => JSON.stringify(e)).join('\n') + '\n'))
  }
  return Buffer.concat(parts)
}

let seeded = 0
function seedSession({ turns = 30 } = {}) {
  seeded += 1
  const sid = `session-abab${String(seeded).padStart(4, '0')}-1111-4222-8333-44445555000${seeded}`
  const dir = path.join(ROOT, sid)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, encodeFrames(headerOf(sid), makeEvents(turns), 7))
  return { sid, dir, file }
}

const plainCtx = { get: () => undefined }
const SMALL_WINDOW = { minWindowBytes: 4096, targetWindowBytes: 4096, maxWindowBytes: 4096, minMessages: 0 }

function withSmallLogLimit(t) {
  _internals.setMaxLogBytes(1024)
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
}

function resetCaches() {
  _internals.tailCache.clear()
  _internals.derivedCache.clear()
  _internals.setTailCacheEnabledForTests(true)
}

function statsOf() {
  const s = _internals.tailCacheStats()
  return {
    hits: s.hits,
    misses: s.misses,
    evictions: s.evictions,
    computes: s.computes,
    inflightHits: s.inflightHits,
    entries: s.entries,
    inflight: s.inflight,
  }
}

const listOf = sid => _internals.opsList(plainCtx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })

/** 假 webServer + 假 ctx：捕获 apply() 注册的真实路由 handler（同 tail-window.test.js）。 */
function bootRoutes() {
  const routes = new Map()
  const host = {
    register: spec => {
      routes.set(spec.path, spec.handler)
      return () => {}
    },
  }
  const connection = { requestRejection: () => false }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: n => (n === 'webServer' ? host : n === 'connection' ? connection : undefined),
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
const routes = bootRoutes()

function call(url) {
  const req = { method: 'GET', url, headers: { host: '127.0.0.1:3099' }, async *[Symbol.asyncIterator]() {} }
  const res = {
    status: null,
    payload: null,
    writeHead(status) {
      this.status = status
    },
    end(payload) {
      this.payload = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, `路由未注册: ${url}`)
  return handler(req, res).then(() => res)
}

test('并发 5 个冷请求：底层只算一次，5 个响应深相等', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const { sid } = seedSession()
  const base = statsOf()
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => listOf(sid)))
  const after = statsOf()
  assert.equal(after.computes - base.computes, 1, '5 个并发冷请求只允许 1 次尾窗计算（底层 readSessionTail 只进一次）')
  assert.equal(after.misses - base.misses, 1, '未命中只记 1 次')
  assert.equal(after.inflightHits - base.inflightHits, 4, '其余 4 个必须计入 inflightHits')
  assert.equal(after.entries, 1, '只登记 1 条缓存')
  assert.equal(after.inflight, 0, '结束后在途表为空')
  assert.equal(_internals.tailInFlight.size, 0)
  for (const r of results) {
    assert.equal(r.derivedFrom, 'disk-tail')
    assert.equal(r.partial, true)
    assert.deepEqual(r, results[0], '并发响应必须逐字段深相等')
  }
})

test('路由级并发：2 个冷 /messages 只算一次', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const { sid } = seedSession()
  const url = `/api/message-ops/messages?sessionId=${sid}`
  const base = statsOf()
  const [a, b] = await Promise.all([call(url), call(url)])
  const after = statsOf()
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.deepEqual(a.payload, b.payload, '并发 /messages 响应必须深相等')
  assert.equal(after.computes - base.computes, 1, '2 个并发冷 /messages 只允许 1 次计算')
  assert.equal(after.inflightHits - base.inflightHits, 1)
  assert.equal(after.entries, 1)
})

test('失败不粘住：并发失败都 reject、在途表清空、限制解除后重试成功', async t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root 读得动 chmod 000，失败注入无效（CI 以非 root 运行）')
    return
  }
  withSmallLogLimit(t)
  resetCaches()
  const { sid, file } = seedSession()
  const base = statsOf()
  fs.chmodSync(file, 0o000)
  t.after(() => {
    try {
      fs.chmodSync(file, 0o644)
    } catch {
      /* 临时目录清理时文件可能已被删 */
    }
  })
  try {
    const settled = await Promise.allSettled([listOf(sid), listOf(sid)])
    assert.equal(settled[0].status, 'rejected', '第一个请求必须失败')
    assert.equal(settled[1].status, 'rejected', '跟随者必须收到同一个失败（不静默成功）')
    assert.match(String(settled[0].reason && settled[0].reason.message), /EACCES|permission denied/i)
    const afterFail = statsOf()
    assert.equal(afterFail.computes - base.computes, 1, '并发失败也只算一次')
    assert.equal(afterFail.inflightHits - base.inflightHits, 1)
    assert.equal(afterFail.inflight, 0, '失败后必须清掉在途条目（失败不粘住）')
    assert.equal(_internals.tailInFlight.size, 0)
    assert.equal(afterFail.entries, 0, '失败不得写负缓存')

    // 仍不可读时重试：必须重新计算（再次失败），不能在途条目被粘住而秒失败/挂死。
    await assert.rejects(() => listOf(sid))
    const afterRetryFail = statsOf()
    assert.equal(afterRetryFail.computes - afterFail.computes, 1, '失败后重试必须重新计算')
    assert.equal(afterRetryFail.inflight, 0)
  } finally {
    fs.chmodSync(file, 0o644)
  }

  // 限制解除后重试必须成功（旧失败不粘住）。
  const ok = await listOf(sid)
  assert.equal(ok.partial, true)
  const afterOk = statsOf()
  assert.equal(afterOk.entries, 1, '成功后正常登记缓存')
  assert.equal(afterOk.inflight, 0)
  assert.equal(_internals.tailInFlight.size, 0)
  assert.deepEqual(await listOf(sid), ok, '恢复后命中缓存，响应一致')
})

test('串行冷热区分：misses 只记计算、hits 只记命中、inflightHits 为 0', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const { sid } = seedSession()
  const base = statsOf()
  const cold = await listOf(sid)
  const afterCold = statsOf()
  assert.equal(afterCold.misses - base.misses, 1)
  assert.equal(afterCold.computes - base.computes, 1)
  assert.equal(afterCold.hits - base.hits, 0)
  assert.equal(afterCold.inflightHits - base.inflightHits, 0, '串行请求不产生在途命中')

  const warm = await listOf(sid)
  const afterWarm = statsOf()
  assert.deepEqual(warm, cold)
  assert.equal(afterWarm.hits - afterCold.hits, 1, '第二次是普通缓存命中')
  assert.equal(afterWarm.misses - afterCold.misses, 0)
  assert.equal(afterWarm.computes - afterCold.computes, 0, '命中不得再读盘')
  assert.equal(afterWarm.inflight, 0)
})

test('缓存禁用时不去重：2 个并发各自现算（语义 = 每次都现算）', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const { sid } = seedSession()
  _internals.setTailCacheEnabledForTests(false)
  t.after(() => _internals.setTailCacheEnabledForTests(true))
  const base = statsOf()
  const results = await Promise.all([listOf(sid), listOf(sid)])
  const after = statsOf()
  assert.deepEqual(results[1], results[0], '现算结果必须一致')
  assert.equal(after.computes - base.computes, 2, '禁用缓存时两个请求各自计算')
  assert.equal(after.inflightHits - base.inflightHits, 0)
  assert.equal(after.entries, 0)
  assert.equal(_internals.tailInFlight.size, 0)
})
