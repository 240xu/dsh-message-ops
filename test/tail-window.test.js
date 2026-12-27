/**
 * 只读尾窗降级（0.52.0）。
 *
 * 真实事故面：0.51.0 的 `maxLogBytes` 闸把超大会话整条拒成 413 —— 用户连最近消息
 * 都看不到。契约：`GET /messages` 在**磁盘路径**上超过上限时只读日志尾部有界窗口
 * （zstd 帧边界定位 + 只解压尾部帧），响应带
 *   partial:true / partialReason:'log-too-large' / partialWindowBytes / partialFromSeq
 *   / derivedFrom:'disk-tail'
 * 且 seq 保留真实值；`/search` 降级为尾窗内检索并标 partial（0.53.0），`/text` 只给
 * 尾窗内的消息行（其余 413，见 test/text-tail-window.test.js），`/revert`、`/delete`、
 * `/restore` 维持 413；不超限的普通会话行为一字不变。
 *
 * 夹具用**真机事件形状**（turn/start→step/start→request/header{header:{config,
 * tools:[非空]}}→system/user/assistant→step/end→turn/end），多帧 + 把 maxLogBytes
 * 压到小值（比构造 >64MB 真实日志更实际）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync, constants } from 'node:zlib'

const home = makeTempDir('mops-tail-window-')
process.env.DSH_HOME = home

const { apply, _internals } = await import('../src/index.js')
const { readSessionTail, readSessionFile } = await import('../src/session-file.js')

const ROOT = path.join(home, 'sessions', 'tail-proj')
const SID_TAIL = 'session-a1a1a1a1-2222-4333-8444-555566667777'
const SID_SMALL = 'session-b2b2b2b2-3333-4444-8555-666677778888'
const FRAME_PARAMS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

/** 一个 zstd 帧（与宿主一致：带 checksum）。 */
function frameOf(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), FRAME_PARAMS)
}

/** 真机形状的会话头。 */
function headerOf(sid) {
  return { type: 'session', version: 4, id: sid, createdAt: 1792000000000, cwd: '/tmp/tail-window', delegationDepth: 0 }
}

/**
 * 生成 n 轮的**真机形状**事件（seq 从 0 连续递增，`seqStep` 可造缺口）。
 * tools 刻意非空 —— 真实 `request/header` 的工具清单永远不会是 `[]`。
 */
function makeEvents(turns, { seqStep = 1 } = {}) {
  const events = []
  let seq = 0
  let time = 1792000000000
  const push = (type, data, extra) => {
    events.push({ type, seq, time: time++, data, ...(extra || {}) })
    seq += seqStep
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

/** 多帧编码：帧 0 = header 行，其后按 `perFrame` 拆事件帧。 */
function encodeFrames(header, events, perFrame) {
  const parts = [frameOf(JSON.stringify(header) + '\n')]
  for (let i = 0; i < events.length; i += perFrame) {
    parts.push(frameOf(events.slice(i, i + perFrame).map(e => JSON.stringify(e)).join('\n') + '\n'))
  }
  return Buffer.concat(parts)
}

/** 单帧编码（旧格式 session.jsonl.zstd：header 与事件同帧）。 */
function encodeSingleFrame(header, events) {
  const lines = [JSON.stringify(header), ...events.map(e => JSON.stringify(e))]
  return frameOf(lines.join('\n') + '\n')
}

let seededSeq = 0
function seedSession(sid, buffer, { name = 'session.v4.jsonl.zstd' } = {}) {
  const dir = path.join(ROOT, sid)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, buffer)
  seededSeq += 1
  return { dir, file }
}

const plainCtx = { get: () => undefined }

/** 超限夹具：30 轮 / 31 帧的多帧日志（约 10KB 压缩，maxLogBytes 压到 1024 即超限）。 */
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

/** 小窗口注入：只读尾部、排除 header 帧，用于「只含尾部 seq」断言。 */
const SMALL_WINDOW = { minWindowBytes: 4096, targetWindowBytes: 4096, maxWindowBytes: 4096, minMessages: 0 }

function withSmallLogLimit(t) {
  _internals.setMaxLogBytes(1024)
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
}

/** 假 webServer + 假 ctx：捕获 apply() 注册的真实路由 handler（同 route-contract 用法）。 */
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

function call(method, url, { headers = {}, body } = {}) {
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3099', ...headers },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
    },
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

test('普通会话：/messages 不出现 partial / partialReason / disk-tail（行为一字不变）', async t => {
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  const res = await call('GET', `/api/message-ops/messages?sessionId=${SID_SMALL}`)
  assert.equal(res.status, 200)
  assert.equal(res.payload.ok, true)
  assert.equal(res.payload.derivedFrom, 'disk')
  assert.equal('partial' in res.payload, false)
  assert.equal('partialReason' in res.payload, false)
  assert.equal('partialWindowBytes' in res.payload, false)
  assert.equal('partialFromSeq' in res.payload, false)
  // 即便显式带 tailWindow 选项，未超限也走普通全量磁盘派生。
  const list = await _internals.opsList(plainCtx, SID_SMALL, { tailWindow: true })
  assert.equal(list.derivedFrom, 'disk')
  assert.equal('partial' in list, false)
})

test('超大 → partial:true / disk-tail，messages 只含尾部 seq（真实 seq，不重编号）', async t => {
  withSmallLogLimit(t)
  const full = readSessionFile(tailFixture.file)
  const list = await _internals.opsList(plainCtx, SID_TAIL, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  assert.equal(list.ok, true)
  assert.equal(list.partial, true)
  assert.equal(list.partialReason, 'log-too-large')
  assert.equal(list.derivedFrom, 'disk-tail')
  assert.ok(Number.isSafeInteger(list.partialWindowBytes) && list.partialWindowBytes > 0)
  assert.ok(Number.isSafeInteger(list.partialFromSeq), `partialFromSeq 必须是真实 seq，实际 ${list.partialFromSeq}`)
  assert.ok(list.messages.length > 0, '尾窗必须至少给出一行')
  assert.ok(list.messages.length < full.events.length, '尾窗只覆盖尾部，不能等于全量')
  const fullSeqs = new Set(full.events.filter(e => typeof e.seq === 'number').map(e => e.seq))
  for (const m of list.messages) {
    assert.ok(m.seq >= list.partialFromSeq, `行 seq ${m.seq} 必须落在尾窗内`)
    assert.ok(fullSeqs.has(m.seq), `行 seq ${m.seq} 必须是日志里的真实 seq`)
  }
  // 与直接读尾窗的结果一致（同一窗口参数 → 同一 fromSeq）。
  const tail = await readSessionTail(tailFixture.file, SMALL_WINDOW)
  assert.equal(list.partialFromSeq, tail.fromSeq)
  assert.equal(list.partialWindowBytes, tail.windowBytes)
  assert.ok(tail.windowStart > 0, '窗口必须从文件中间开始（header 帧在窗口之外）')
  // 日志头在尾窗之外：session 字段仍来自廉价头读取。
  assert.equal(list.session.id, SID_TAIL)
})

test('尾窗字节上限生效：窗口内第一帧完整、逐帧可解压（无半帧）', async t => {
  withSmallLogLimit(t)
  // minBytes 故意落在文件中间；maxBytes=minBytes 强制单次窗口 → 必须从帧界开始。
  const st = fs.statSync(tailFixture.file)
  const probeBytes = 2345
  assert.ok(st.size > probeBytes * 2, '夹具必须足够大，让窗口起点落在日志中部')
  const opts = { minWindowBytes: probeBytes, targetWindowBytes: probeBytes, maxWindowBytes: probeBytes, minMessages: 0 }
  const tail = await readSessionTail(tailFixture.file, opts)
  assert.equal(tail.windowBytes, probeBytes)
  assert.ok(tail.windowStart > 0)
  assert.equal(tail.complete, false)
  assert.ok(tail.frames >= 1)
  assert.ok(tail.events.length > 0)
  // 每个事件都必须来自完整帧，且与全量读逐字段一致（半帧会解压失败或产生垃圾行）。
  const full = readSessionFile(tailFixture.file)
  const bySeq = new Map(full.events.filter(e => typeof e.seq === 'number').map(e => [e.seq, e]))
  for (const e of tail.events) {
    const want = bySeq.get(e.seq)
    assert.ok(want, `尾窗事件 seq ${e.seq} 不在全量日志里（半帧解压）`)
    assert.deepEqual(e, want)
  }
  // 窗口确实跳过了被截断的头部帧：首个事件 seq 晚于日志首事件。
  assert.ok(tail.events[0].seq > full.events[0].seq)
})

test('窗口不足时按 4MB→8MB 规则翻倍（小值注入）并停在硬上限', async t => {
  withSmallLogLimit(t)
  const list = await _internals.opsList(plainCtx, SID_TAIL, {
    tailWindow: true,
    tailWindowOptions: { minWindowBytes: 1024, targetWindowBytes: 2048, maxWindowBytes: 8192, minMessages: 9999 },
  })
  assert.equal(list.partial, true)
  assert.equal(list.partialWindowBytes, 8192, '必须在硬上限处停止，且报告实际读取字节')
  const tail = await readSessionTail(tailFixture.file, {
    minWindowBytes: 1024,
    targetWindowBytes: 2048,
    maxWindowBytes: 8192,
    minMessages: 9999,
  })
  assert.equal(tail.windowBytes, 8192)
  assert.equal(tail.windowStart, fs.statSync(tailFixture.file).size - 8192)
})

test('derive 在缺上下文时不抛：超 MAX_SPAN 的 replace 区间降级为原始尾部行', async t => {
  withSmallLogLimit(t)
  const SID = 'session-c3c3c3c3-4444-4555-8666-777788889999'
  const events = makeEvents(12)
  // 一条真实形状的「回滚 marker」，但区间宽度超 MAX_SPAN（1e6）—— computeShadowed 必抛。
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
  assert.throws(() => _internals.deriveFromEvents(headerOf(SID), events), /MAX_SPAN|span too large/)
  const file = seedSession(SID, encodeFrames(headerOf(SID), events, 7)).file
  // 窗口覆盖整个（小）文件 → 坏 marker 一定在尾窗内，derived 必走降级分支。
  const list = await _internals.opsList(plainCtx, SID, { tailWindow: true })
  assert.equal(list.ok, true)
  assert.equal(list.partial, true)
  assert.equal(list.derivedFrom, 'disk-tail')
  assert.ok(list.messages.length > 0, '降级后仍必须列出尾部原始消息行')
  for (const m of list.messages) {
    assert.equal(typeof m.seq, 'number')
    assert.equal(typeof m.type, 'string')
    assert.equal(typeof m.role, 'string')
    assert.equal(typeof m.snippet, 'string')
    assert.equal(typeof m.ownShadowed, 'boolean', '降级派生必须仍给出 ownShadowed:boolean')
    assert.equal(typeof m.editShadowed, 'boolean')
    assert.equal(typeof m.shadowed, 'boolean')
  }
  // 降级派生按空遮蔽集处理：三类计数都为 0，不因缺 ownShadowed 崩溃或误计。
  assert.equal(list.shadowedCount, 0)
  assert.equal(list.editShadowedCount, 0)
  assert.equal(list.hostShadowedCount, 0)
  // 降级只作用于尾窗：普通全量派生路径对同一份日志仍然抛（语义没有被偷偷改掉）。
  _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  await assert.rejects(() => _internals.loadDerived(file), /MAX_SPAN|span too large/)
})

test('写入仍 413：/revert /delete /restore（磁盘面与 live 面同一道闸）', async t => {
  withSmallLogLimit(t)
  for (const mode of ['revert', 'delete']) {
    await assert.rejects(
      () => _internals.opsCommit(plainCtx, mode, SID_TAIL, 3),
      err => {
        assert.equal(err.status, 413)
        assert.match(err.message, /session log too large to load safely/)
        assert.match(err.message, /config\.maxLogBytes/)
        return true
      },
      `${mode} 必须 413`,
    )
  }
  await assert.rejects(() => _internals.opsRestore(plainCtx, SID_TAIL, 5), err => {
    assert.equal(err.status, 413)
    return true
  })
  // HTTP 路由同口径
  const body = JSON.stringify({ sessionId: SID_TAIL, seq: 3 })
  for (const route of ['revert', 'delete']) {
    const res = await call('POST', `/api/message-ops/${route}`, { headers: { 'content-type': 'application/json' }, body })
    assert.equal(res.status, 413, `${route} 路由必须 413`)
  }
  const restored = await call('POST', '/api/message-ops/restore', { headers: { 'content-type': 'application/json' }, body })
  assert.equal(restored.status, 413)
})

test('0.53.0：/search 降级为「尾窗内检索」并标 partial；/text 只给尾窗内消息行', async t => {
  withSmallLogLimit(t)
  // 不带 tailWindow 的调用（如内部直调、工具）仍是 413 —— 闸还在。
  await assert.rejects(() => _internals.opsSearch(plainCtx, SID_TAIL, '用户'), err => {
    assert.equal(err.status, 413)
    assert.match(err.message, /session log too large to load safely/)
    return true
  })
  // HTTP 路由传 tailWindow=true → 只在尾窗内检索（不再 413）。
  // 0.56.0：窗口恰好覆盖整份日志时内容并没有缺，**不标 partial**（真机实测 1.19MB
  // 会话被标 partial 且全部消息都在窗口内，用户会以为被截断）。这里的夹具小于
  // 默认 4MB 窗口 → complete=true → 不标 partial，但仍是 disk-tail 路径。
  const search = await call('GET', `/api/message-ops/search?sessionId=${SID_TAIL}&q=用户`)
  assert.equal(search.status, 200)
  assert.equal(search.payload.partial, undefined, '窗口覆盖全文时不得标 partial')
  assert.ok(search.payload.results.length >= 1, '尾窗内的命中必须能查到')
  // `/text`：尾窗内的消息行可取（partial），窗口内但非消息行 / 窗口外仍是 413。
  // 该夹具的默认 4MB 窗口覆盖整份小文件，窗口内消息行（seq 4 = 首轮 user/message）。
  const textOk = await call('GET', `/api/message-ops/text?sessionId=${SID_TAIL}&seq=4`)
  assert.equal(textOk.status, 200)
  assert.equal(textOk.payload.partial, true)
  assert.equal(textOk.payload.text, '用户第 1 轮：请检查构建状态')
  // seq 9 是 step/start（窗口内非消息行）→ 413，不是 404。
  const text = await call('GET', `/api/message-ops/text?sessionId=${SID_TAIL}&seq=9`)
  assert.equal(text.status, 413)
  assert.match(text.payload.error, /read-only tail window/)
  assert.match(text.payload.error, /raising config\.maxLogBytes/)
})

test('torn tail：尾部半帧被丢弃，不抛 500', async t => {
  withSmallLogLimit(t)
  const SID = 'session-d4d4d4d4-5555-4666-8777-888899990000'
  const events = makeEvents(8)
  const valid = encodeFrames(headerOf(SID), events, 7)
  const tornFrame = frameOf('{"type":"turn/start","seq":999}\n').subarray(0, 12)
  const file = seedSession(SID, Buffer.concat([valid, tornFrame])).file
  const tail = await readSessionTail(file)
  assert.equal(tail.tornTail, true)
  assert.ok(tail.frames >= 2)
  const list = await _internals.opsList(plainCtx, SID, { tailWindow: true })
  assert.equal(list.ok, true)
  assert.equal(list.partial, true)
  assert.ok(list.messages.length > 0)

  // 完整帧之后的 1–3 字节残魔数（readSessionFile 的既有语义：保留完整帧，不算 torn）
  const SID2 = 'session-e5e5e5e5-6666-4777-8888-999900001111'
  const events2 = makeEvents(8)
  const file2 = seedSession(SID2, Buffer.concat([encodeFrames(headerOf(SID2), events2, 7), Buffer.from([0x28, 0xb5])])).file
  const tail2 = await readSessionTail(file2)
  assert.equal(tail2.tornTail, false)
  assert.ok(tail2.events.length > 0)
  const list2 = await _internals.opsList(plainCtx, SID2, { tailWindow: true })
  assert.equal(list2.ok, true)
  assert.equal(list2.partial, true)
})

test('单帧日志（header 与事件同帧）也走尾窗且不崩', async t => {
  withSmallLogLimit(t)
  const SID = 'session-f6f6f6f6-7777-4888-8999-000011112222'
  const events = makeEvents(6)
  const file = seedSession(SID, encodeSingleFrame(headerOf(SID), events), { name: 'session.jsonl.zstd' }).file
  const tail = await readSessionTail(file)
  assert.equal(tail.complete, true)
  assert.equal(tail.windowStart, 0)
  assert.equal(tail.header.id, SID)
  assert.ok(tail.events.length > 0)
  const list = await _internals.opsList(plainCtx, SID, { tailWindow: true })
  assert.equal(list.ok, true)
  assert.equal(list.partial, true)
  assert.equal(list.partialFromSeq, tail.fromSeq)
  assert.equal(list.session.id, SID)
  assert.ok(list.messages.length > 0)
})

test('seq 不连续（有缺口）时尾窗仍给真实 seq，不抛', async t => {
  withSmallLogLimit(t)
  const SID = 'session-07070707-8888-4999-8aaa-bbbbccccdddd'
  const events = makeEvents(16, { seqStep: 3 })
  const file = seedSession(SID, encodeFrames(headerOf(SID), events, 7)).file
  const full = readSessionFile(file)
  const list = await _internals.opsList(plainCtx, SID, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  assert.equal(list.partial, true)
  assert.ok(Number.isSafeInteger(list.partialFromSeq) && list.partialFromSeq % 3 === 0, '缺口日志的 seq 必须保留真实值')
  const fullSeqs = new Set(full.events.filter(e => typeof e.seq === 'number').map(e => e.seq))
  for (const m of list.messages) {
    assert.ok(m.seq >= list.partialFromSeq)
    assert.ok(fullSeqs.has(m.seq))
  }
})

test('尾窗恰好落在 marker 区间中间：窗口外的 replace 起点不影响行，窗口内的区间照常遮蔽', async t => {
  withSmallLogLimit(t)
  const SID = 'session-18181818-9999-4aaa-8bbb-ccccddddeeee'
  const events = makeEvents(16)
  // 把 marker 放在尾部窗口内（倒数第 2 帧的位置），区间起点在窗口之外（seq 0）。
  const insertAt = events.length - 8
  const markerSeq = events[insertAt].seq
  // marker 占住插入点的 seq，其后事件整体顺延 +1 —— 保持宿主要求的 seq 连续。
  for (let i = insertAt; i < events.length; i += 1) {
    events[i].seq += 1
    events[i].time += 1
  }
  events.splice(insertAt, 0, {
    type: 'system/message',
    seq: markerSeq,
    time: events[insertAt].time - 1,
    data: {
      turn: 15,
      step: 1,
      opsMarker: 'message-ops/v1',
      message: { role: 'system', content: [{ type: 'text', text: `[消息回滚] 已回滚到 seq 0（含）之后的节点` }] },
    },
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: markerSeq - 1 },
  })
  const file = seedSession(SID, encodeFrames(headerOf(SID), events, 7)).file
  const tail = await readSessionTail(file, SMALL_WINDOW)
  assert.ok(tail.fromSeq > 0, '窗口起点必须在 marker 区间起点之后')
  const list = await _internals.opsList(plainCtx, SID, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  assert.equal(list.ok, true)
  assert.equal(list.partial, true)
  // 窗口内、区间覆盖到的行按 replace 语义遮蔽；不抛 500 即满足契约。
  const inRange = list.messages.filter(m => m.seq < markerSeq)
  assert.ok(inRange.length > 0)
  assert.ok(inRange.every(m => m.shadowed === true))
  assert.ok(inRange.every(m => m.ownShadowed === true && m.editShadowed === false), '自有 marker 遮蔽的行归 own')
  assert.ok(list.shadowedCount >= inRange.length)
  assert.equal(list.hostShadowedCount, 0, '自有 marker 不得被算作宿主压缩')
})

test('GET /messages 路由：超大会话走尾窗并返回固定契约字段', async t => {
  withSmallLogLimit(t)
  const res = await call('GET', `/api/message-ops/messages?sessionId=${SID_TAIL}`)
  assert.equal(res.status, 200)
  const body = res.payload
  assert.equal(body.ok, true)
  assert.equal(body.partial, true)
  assert.equal(body.partialReason, 'log-too-large')
  assert.equal(body.derivedFrom, 'disk-tail')
  assert.ok(Number.isSafeInteger(body.partialWindowBytes) && body.partialWindowBytes > 0)
  assert.ok(Number.isSafeInteger(body.partialFromSeq))
  assert.ok(Number.isSafeInteger(body.frames) && body.frames > 0)
  for (const key of ['session', 'running', 'total', 'visibleCount', 'shadowedCount', 'editShadowedCount', 'hostShadowedCount', 'markerCount', 'turnEndSeq', 'messages', 'frames']) {
    assert.ok(key in body, `尾窗响应必须保留原有字段 ${key}`)
  }
  assert.equal(body.total, body.messages.length)
  // compact 视图同样可用（客户端面板按 compact 拉取）。
  const compact = await call('GET', `/api/message-ops/messages?sessionId=${SID_TAIL}&view=compact`)
  assert.equal(compact.status, 200)
  assert.equal(compact.payload.partial, true)
  assert.equal(compact.payload.messages[0].role != null, true)
})

test('整份日志是单帧且大于窗口上限：尾窗不可建立 → 退回标准 413（不抛 500）', async t => {
  withSmallLogLimit(t)
  const SID = 'session-29292929-aaaa-4bbb-8ccc-ddddeeeeffff'
  // 200 轮 → 单帧压缩后 > 2KB（zstd 对重复文本压缩率很高，用足够多的真实形状事件撑大）。
  const events = makeEvents(200)
  const file = seedSession(SID, encodeSingleFrame(headerOf(SID), events), { name: 'session.jsonl.zstd' }).file
  const size = fs.statSync(file).size
  // maxWindowBytes 小于单帧大小 → 窗口永远只能落在帧中间，必须明确 413。
  const opts = { minWindowBytes: 512, targetWindowBytes: 512, maxWindowBytes: 2048, minMessages: 0 }
  assert.ok(size > 2048, '夹具单帧必须大于窗口上限')
  const tail = await readSessionTail(file, opts)
  assert.equal(tail.unavailable, true)
  await assert.rejects(
    () => _internals.opsList(plainCtx, SID, { tailWindow: true, tailWindowOptions: opts }),
    err => {
      assert.equal(err.status, 413)
      assert.match(err.message, /session log too large to load safely/)
      return true
    },
  )
})
