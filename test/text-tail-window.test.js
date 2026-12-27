/**
 * `/text` 尾窗模式（超大会话只读尾窗的全文读取）。
 *
 * 契约（GET /api/message-ops/text?seq=N）：
 *  - 超大会话的**磁盘路径**（日志 > config.maxLogBytes 且宿主未加载该会话）：
 *    · N 落在尾窗的派生索引里 → **200** `{ok:true, seq, text, partial:true, partialFromSeq}`，
 *      `text` 与全量路径的 `messageTextFull` **逐字节一致**（同一事件、同一口径）；
 *    · N 在窗口之外 / 窗口内但不是消息行 → **413**，文案写明「不在只读尾窗内（窗口从
 *      seq X 起）」并保留 0.51.0 的放宽建议 —— **不回 404**（404 会被误读成「消息不存在」）；
 *    · 尾窗不可建立（unavailable）→ 标准 413。
 *  - live 会话与未超限会话**行为一字不变**（全量、无 partial）。
 *  - 边界：seq 0 → 404、负数/非整数 → 400（既有校验，先于尾窗判定）。
 *  - 归一化复用：尾窗模式与 /messages 共用 buildTailDerived + tailCache（不是另一套读盘逻辑）。
 *
 * 夹具两套：
 *  - 小会话（30 轮多帧）+ maxLogBytes 压到 1024：默认 4MB 窗口覆盖整个文件（complete），
 *    用来测「窗口内 200」「非消息行 413」「seq 边界」「torn tail」；
 *  - 大会话（约 4.7MB 压缩）：默认 4MB 窗口从文件中间开始（complete=false），
 *    用来测**路由级**的「窗口外 413（带真实窗口起点）」。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync, constants } from 'node:zlib'

const home = makeTempDir('mops-text-tail-')
process.env.DSH_HOME = home

const { apply, _internals } = await import('../src/index.js')
const { readSessionTail, readSessionFile, messageTextFull, TAIL_WINDOW_MIN_BYTES } = await import('../src/session-file.js')

const ROOT = path.join(home, 'sessions', 'text-tail-proj')
const SID_TAIL = 'session-7a7a7a7a-1111-4222-8333-444455550001'
const SID_SMALL = 'session-8b8b8b8b-2222-4333-8444-555566660002'
const SID_LIVE = 'session-9c9c9c9c-3333-4444-8555-666677770003'
const SID_BIG = 'session-0a0a0a0a-4444-4555-8666-777788880004'
const FRAME_PARAMS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

const frameOf = text => zstdCompressSync(Buffer.from(text, 'utf8'), FRAME_PARAMS)

function headerOf(sid) {
  return { type: 'session', version: 4, id: sid, createdAt: 1792000000000, cwd: '/tmp/text-tail', delegationDepth: 0 }
}

/** 真机形状事件（seq 从 0 连续；tools 非空，避免与真实 request/header 形状分叉）。 */
function makeEvents(turns, textOf = turn => ({ user: `用户第 ${turn} 轮：请检查构建状态`, assistant: `第 ${turn} 轮的回答：构建通过` })) {
  const events = []
  let seq = 0
  let time = 1792000000000
  const push = (type, data, extra) => {
    events.push({ type, seq: seq++, time: time++, data, ...(extra || {}) })
  }
  for (let turn = 1; turn <= turns; turn += 1) {
    const text = textOf(turn)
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
      { content: [{ type: 'text', text: text.user }], source: { kind: 'user' }, role: 'user', id: `u${turn}` },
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
          content: [
            { type: 'text', text: text.assistant },
            { type: 'text', text: `第 ${turn} 轮补充：日志已归档` },
          ],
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

function seedSession(sid, buffer) {
  const dir = path.join(ROOT, sid)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, buffer)
  return { dir, file }
}

const plainCtx = { get: () => undefined }

/** 小窗口注入：只看尾部、排除 header 帧（与 tail-window.test.js 同参）。 */
const SMALL_WINDOW = { minWindowBytes: 4096, targetWindowBytes: 4096, maxWindowBytes: 4096, minMessages: 0 }

function withSmallLogLimit(t) {
  _internals.setMaxLogBytes(1024)
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
}

/** 模块级状态隔离：尾窗缓存与全量派生缓存都清掉，计数器只比增量。 */
function resetCaches() {
  _internals.tailCache.clear()
  _internals.derivedCache.clear()
  _internals.setTailCacheEnabledForTests(true)
}

function statsOf() {
  const s = _internals.tailCacheStats()
  return { hits: s.hits, misses: s.misses, computes: s.computes, inflightHits: s.inflightHits, entries: s.entries }
}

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

function call(method, url) {
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3099' },
    async *[Symbol.asyncIterator]() {},
  }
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

const textUrl = (sid, seq) => `/api/message-ops/text?sessionId=${sid}&seq=${seq}`

/** 小夹具：30 轮 / 31 帧（约 10KB 压缩），maxLogBytes 压到 1024 即超限。 */
const tailFixture = (() => {
  const events = makeEvents(30)
  const buffer = encodeFrames(headerOf(SID_TAIL), events, 7)
  const { file } = seedSession(SID_TAIL, buffer)
  return { events, buffer, file }
})()

/** 普通（不超限）会话：2 轮 / 多帧。 */
const smallFixture = (() => {
  const events = makeEvents(2)
  const { file } = seedSession(SID_SMALL, encodeFrames(headerOf(SID_SMALL), events, 7))
  return { events, file }
})()

/** 全量语料（readSessionFile 不套 maxLogBytes 闸，用作逐字对拍的期望值来源）。 */
function fullCorpus(file) {
  const bySeq = new Map()
  const read = readSessionFile(file)
  for (const e of read.events) if (e && typeof e.seq === 'number') bySeq.set(e.seq, e)
  return bySeq
}

const isMessageRow = e => e && (e.type === 'user/message' || e.type === 'assistant/message' || e.type === 'system/message' || e.type === 'developer/message')

/** 窗口内最后一条消息行。 */
function lastMessageSeq(tail) {
  for (let i = tail.events.length - 1; i >= 0; i -= 1) {
    const e = tail.events[i]
    if (isMessageRow(e) && typeof e.seq === 'number') return e.seq
  }
  return null
}

const randomText = () => randomBytes(9 * 1024).toString('base64')

/** 大会话夹具（懒生成）：默认 4MB 窗口从文件中间开始，路由级可测窗口外 413。 */
let bigFixture = null
function bigFixtureOf() {
  if (bigFixture) return bigFixture
  // 每轮两条 12KB 级随机 base64 正文：压缩后约 4.7MB > 4MB 最小窗口。
  const events = makeEvents(260, turn => ({ user: `用户第 ${turn} 轮：${randomText()}`, assistant: `第 ${turn} 轮的回答：${randomText()}` }))
  const buffer = encodeFrames(headerOf(SID_BIG), events, 7)
  assert.ok(buffer.length > TAIL_WINDOW_MIN_BYTES, `大会话夹具压缩后必须 > 4MB，实际 ${buffer.length}`)
  const { file } = seedSession(SID_BIG, buffer)
  bigFixture = { events, file }
  return bigFixture
}

test('尾窗内消息行：200 + partial，text 与全量路径逐字节一致', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const smallTail = await readSessionTail(tailFixture.file, SMALL_WINDOW)
  const seq = lastMessageSeq(smallTail)
  assert.ok(Number.isSafeInteger(seq) && seq >= smallTail.fromSeq, '夹具必须让尾窗内至少有一条消息行')
  const bySeq = fullCorpus(tailFixture.file)
  const want = messageTextFull(bySeq.get(seq))
  assert.ok(want.length > 0, '对拍目标必须有正文')

  // 全量路径（未超限）的同一 seq —— 尾窗结果必须与它逐字节一致。
  _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  assert.equal(await _internals.opsText(SID_TAIL, seq, plainCtx), want, '全量路径必须与 messageTextFull 一致')

  _internals.setMaxLogBytes(1024)
  // 路由用的是默认窗口：小文件整份落在窗口内（complete），窗口起点是首事件。
  const defaultTail = await readSessionTail(tailFixture.file)
  const res = await call('GET', textUrl(SID_TAIL, seq))
  assert.equal(res.status, 200)
  assert.equal(res.payload.ok, true)
  assert.equal(res.payload.seq, seq)
  assert.equal(res.payload.text, want, '尾窗内 /text 必须与全量路径逐字节一致')
  assert.equal(res.payload.partial, true, '尾窗响应用 partial:true 标记')
  assert.equal(res.payload.partialFromSeq, defaultTail.fromSeq, '必须带窗口起点 seq')

  // 内部入口同口径（meta 收集器由路由使用；小窗口注入可验证非 complete 窗口）。
  const meta = {}
  const viaInternal = await _internals.opsText(SID_TAIL, seq, plainCtx, { tailWindow: true, tailWindowOptions: SMALL_WINDOW, meta })
  assert.equal(viaInternal, want)
  assert.equal(meta.partial, true)
  assert.equal(meta.partialFromSeq, smallTail.fromSeq)
})

test('窗口外 seq（小窗口注入）：413 含窗口起点与放宽建议，不是 404', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const smallTail = await readSessionTail(tailFixture.file, SMALL_WINDOW)
  const bySeq = fullCorpus(tailFixture.file)
  const outside = [...bySeq.values()].find(e => isMessageRow(e) && typeof e.seq === 'number' && e.seq < smallTail.fromSeq)
  assert.ok(outside, '夹具必须存在窗口外的用户消息')

  await assert.rejects(
    () => _internals.opsText(SID_TAIL, outside.seq, plainCtx, { tailWindow: true, tailWindowOptions: SMALL_WINDOW }),
    err => {
      assert.equal(err.status, 413, '窗口外的 seq 必须 413（不是 404）')
      assert.match(err.message, /not in the read-only tail window/, '文案必须说清不在只读尾窗内')
      assert.match(err.message, new RegExp(`window starts at seq ${smallTail.fromSeq}`), '文案必须给出窗口起点')
      assert.match(err.message, /raising config\.maxLogBytes/, '必须保留 0.51.0 的放宽建议')
      assert.doesNotMatch(err.message, /not found/i, '不得以 404 语义回答')
      return true
    },
  )
})

test('路由级窗口外：大会话（4.7MB）默认窗口 complete=false → 413 带真实窗口起点', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const { file } = bigFixtureOf()
  const tail = await readSessionTail(file)
  assert.equal(tail.complete, false, '大会话的默认窗口必须从文件中间开始')
  assert.ok(Number.isSafeInteger(tail.fromSeq) && tail.fromSeq > 0, `窗口起点必须是文件中间的 seq，实际 ${tail.fromSeq}`)
  const bySeq = fullCorpus(file)

  // 窗口内消息行：200 + partial，text 与全量路径逐字节一致。
  const inSeq = lastMessageSeq(tail)
  const res = await call('GET', textUrl(SID_BIG, inSeq))
  assert.equal(res.status, 200)
  assert.equal(res.payload.partial, true)
  assert.equal(res.payload.partialFromSeq, tail.fromSeq)
  assert.equal(res.payload.text, messageTextFull(bySeq.get(inSeq)))

  // 窗口外（确实存在的）用户消息：413，文案带真实窗口起点，明确不是 404。
  const outside = [...bySeq.values()].find(e => isMessageRow(e) && typeof e.seq === 'number' && e.seq < tail.fromSeq)
  assert.ok(outside, '大会话必须存在窗口外的消息')
  const out = await call('GET', textUrl(SID_BIG, outside.seq))
  assert.equal(out.status, 413, '窗口外必须 413')
  assert.match(out.payload.error, new RegExp(`window starts at seq ${tail.fromSeq}`))
  assert.match(out.payload.error, /raising config\.maxLogBytes/)
})

test('窗口内非消息行（turn/step 等）：413 说明「不是消息行」，不是 404/500', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const tail = await readSessionTail(tailFixture.file)
  const nonRow = tail.events.find(e => e && typeof e.seq === 'number' && e.seq >= tail.fromSeq && e.type === 'step/start')
  assert.ok(nonRow, '夹具窗口内必须有 step/start 这类非消息行')
  const res = await call('GET', textUrl(SID_TAIL, nonRow.seq))
  assert.equal(res.status, 413)
  assert.match(res.payload.error, /not a message row in the read-only tail window/, '必须说明窗口内取不到的是「非消息行」')
  assert.match(res.payload.error, /raising config\.maxLogBytes/)

  // 不存在的 seq 在尾窗模式下同样 413（避免「消息不存在」的误读）。
  const missing = await call('GET', textUrl(SID_TAIL, 10_000_000))
  assert.equal(missing.status, 413)
  assert.match(missing.payload.error, /not a message row in the read-only tail window/)
})

test('普通会话：/text 无 partial、全量行为一字不变', async t => {
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  resetCaches()
  const userSeq = smallFixture.events.find(e => e.type === 'user/message').seq
  const res = await call('GET', textUrl(SID_SMALL, userSeq))
  assert.equal(res.status, 200)
  assert.equal('partial' in res.payload, false, '未超限会话不得出现 partial')
  assert.equal('partialFromSeq' in res.payload, false)
  assert.equal(res.payload.text, messageTextFull(fullCorpus(smallFixture.file).get(userSeq)))
})

test('live 会话：文件超限且不可读也返回全量、无 partial（不触发尾窗）', async t => {
  _internals.setMaxLogBytes(1024)
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  resetCaches()
  const dir = path.join(ROOT, SID_LIVE)
  fs.mkdirSync(dir, { recursive: true })
  // 磁盘面故意不可读：live 路径必须完全不碰它。
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.from('not-a-zstd-frame'))
  const events = makeEvents(3)
  const session = { id: SID_LIVE, header: undefined, surface: { nodes: [] }, log: events }
  const sessions = { get: id => (id === SID_LIVE ? session : undefined), list: () => [session] }
  const liveCtx = { sessions, get: n => (n === 'sessions' ? sessions : undefined) }

  const userEvent = events.find(e => e.type === 'user/message')
  const meta = {}
  const text = await _internals.opsText(SID_LIVE, userEvent.seq, liveCtx, { tailWindow: true, meta })
  assert.equal(text, messageTextFull(userEvent), 'live 路径返回全量 messageTextFull')
  assert.equal('partial' in meta, false, 'live 路径不得标 partial')
  const list = await _internals.opsList(liveCtx, SID_LIVE, { tailWindow: true })
  assert.equal(list.derivedFrom, 'live')
  assert.equal('partial' in list, false)
})

test('边界：seq 0 → 404、负数/非整数 → 400（既有校验先于尾窗判定）', async t => {
  withSmallLogLimit(t)
  resetCaches()
  assert.equal((await call('GET', textUrl(SID_TAIL, 0))).status, 404)
  assert.equal((await call('GET', textUrl(SID_TAIL, -1))).status, 400)
  assert.equal((await call('GET', textUrl(SID_TAIL, 1.5))).status, 400)
  assert.equal((await call('GET', textUrl(SID_TAIL, 'x'))).status, 400)
  await assert.rejects(() => _internals.opsText(SID_TAIL, 0, plainCtx, { tailWindow: true }), err => err.status === 404)
  await assert.rejects(() => _internals.opsText(SID_TAIL, -3, plainCtx, { tailWindow: true }), err => err.status === 400)
})

test('尾窗不可建立（单帧 > 窗口上限）：标准 413，不是 404/500', async t => {
  resetCaches()
  const SID = 'session-0d0d0d0d-5555-4666-8777-888899990005'
  const events = makeEvents(200)
  const lines = [JSON.stringify(headerOf(SID)), ...events.map(e => JSON.stringify(e))].join('\n') + '\n'
  const single = frameOf(lines)
  const { file } = seedSession(SID, single)
  assert.ok(single.length > 2048, '夹具单帧必须大于窗口上限')
  _internals.setMaxLogBytes(Math.max(1, single.length - 1))
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  const opts = { minWindowBytes: 512, targetWindowBytes: 512, maxWindowBytes: 2048, minMessages: 0 }
  assert.equal((await readSessionTail(file, opts)).unavailable, true)
  await assert.rejects(
    () => _internals.opsText(SID, 3, plainCtx, { tailWindow: true, tailWindowOptions: opts }),
    err => {
      assert.equal(err.status, 413)
      assert.match(err.message, /session log too large to load safely/)
      return true
    },
  )
  // 同会话的缺失 seq 也走标准 413（不是 404）。
  const missing = await call('GET', textUrl(SID, 999_999))
  assert.equal(missing.status, 413)
})

test('torn tail：尾部半帧被丢弃，尾窗内消息仍 200', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const SID = 'session-1e1e1e1e-6666-4777-8888-999900001006'
  const events = makeEvents(8)
  const valid = encodeFrames(headerOf(SID), events, 7)
  const tornFrame = frameOf('{"type":"turn/start","seq":999}\n').subarray(0, 12)
  const { file } = seedSession(SID, Buffer.concat([valid, tornFrame]))
  const tail = await readSessionTail(file)
  assert.equal(tail.tornTail, true)
  const seq = lastMessageSeq(tail)
  assert.ok(Number.isSafeInteger(seq), '尾窗内必须有消息行')
  const res = await call('GET', textUrl(SID, seq))
  assert.equal(res.status, 200)
  assert.equal(res.payload.partial, true)
  assert.equal(res.payload.text, messageTextFull(fullCorpus(file).get(seq)))
})

test('尾窗派生降级（坏 marker）：/text 413 说明没有文本索引，不是 404/500', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const SID = 'session-2f2f2f2f-7777-4888-8999-000011112007'
  const events = makeEvents(12)
  // 超 MAX_SPAN 的 replace 区间：deriveFromEvents 必抛，尾窗降级为原始行（无 texts 索引）。
  const last = events[events.length - 1]
  events.push({
    type: 'system/message',
    seq: last.seq + 1,
    time: last.time + 1,
    data: {
      turn: 12,
      step: 2,
      opsMarker: 'message-ops/v1',
      message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] corrupt marker' }] },
    },
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: 5_000_000 },
  })
  const { file } = seedSession(SID, encodeFrames(headerOf(SID), events, 7))
  const list = await _internals.opsList(plainCtx, SID, { tailWindow: true })
  assert.equal(list.derivedFrom, 'disk-tail')
  assert.ok(list.messages.length > 0, '降级后仍必须列出尾部行')
  const seq = list.messages[0].seq
  await assert.rejects(
    () => _internals.opsText(SID, seq, plainCtx, { tailWindow: true }),
    err => {
      assert.equal(err.status, 413)
      assert.match(err.message, /no text index for this session log \(degraded derive\)/)
      return true
    },
  )
})

test('复用 tailCache：同一超大会话第二次 /text 命中（不重算、不重读盘）', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const tail = await readSessionTail(tailFixture.file)
  const seq = lastMessageSeq(tail)
  const base = statsOf()
  const first = await call('GET', textUrl(SID_TAIL, seq))
  const afterFirst = statsOf()
  assert.equal(first.status, 200)
  assert.equal(afterFirst.computes - base.computes, 1, '首次尾窗计算读一次窗口')
  assert.equal(afterFirst.misses - base.misses, 1)

  const second = await call('GET', textUrl(SID_TAIL, seq))
  const afterSecond = statsOf()
  assert.deepEqual(second.payload, first.payload, '命中缓存后响应逐字段一致')
  assert.equal(afterSecond.computes - afterFirst.computes, 0, '第二次不得再算（复用 tailCache）')
  assert.equal(afterSecond.hits - afterFirst.hits, 1)
})

test('并发 /text 冷请求：只算一次，响应深相等（single-flight）', async t => {
  withSmallLogLimit(t)
  resetCaches()
  const tail = await readSessionTail(tailFixture.file)
  const seq = lastMessageSeq(tail)
  const base = statsOf()
  const results = await Promise.all([1, 2, 3].map(() => call('GET', textUrl(SID_TAIL, seq))))
  const after = statsOf()
  for (const r of results) {
    assert.equal(r.status, 200)
    assert.deepEqual(r.payload, results[0].payload)
  }
  assert.equal(after.computes - base.computes, 1, '3 个并发冷请求只允许一次尾窗计算')
  assert.equal(after.inflightHits - base.inflightHits, 2, '其余两个必须计入 inflightHits')
  assert.equal(after.entries, 1)
  assert.equal(_internals.tailInFlight.size, 0, '结束后在途表必须清空')
})
