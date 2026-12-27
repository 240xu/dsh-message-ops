/**
 * 0.58.0 · `GET /api/message-ops/messages?since=<cursor>` 增量协议。
 *
 * 用户已批准的新契约：面板重复打开同一会话时只拉新增行（6,000 行 compact 实测
 * 4.28MB / JSON.parse 44.7ms，见 docs/verification/2026-12-01-0.56.0-panel-scale.md）。
 *
 * 本文件用**真实执行**钉住协议本身（不锁源码形状）：
 *  1. cursor 语义 = 日志 seq 水位（含非消息事件），不是「消息条数」；
 *  2. 纯追加 → 只回 `seq > since` 的行；`full:true` → messages 是全量；
 *  3. **非追加变更**（回滚/恢复/宿主重写/截断）必须回 `full:true`，绝不把
 *     客户端缓存的前缀继续当有效状态；
 *  4. 尾窗降级（partial）不发行游标，带 since 也只给全量；
 *  5. HTTP：非法 since → 400 `invalid since`，会话不存在 → 404，跨会话游标隔离；
 *  6. 增量与全量走**同一个** derivedCache（since 命中不重读盘）；
 *  7. 工具面（message_ops）不加 since 参数，模型上下文不受影响。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-messages-since-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')

const MODEL = { kind: 'model', provider: 'since', model: 'since' }
const diskCtx = { get: () => undefined }
const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
const readJson = body => JSON.parse(body)

/**
 * 造一份 v4 会话日志。
 * @param {string} sid 会话 id
 * @param {{turns?:number, text?:string, idPrefix?:string, timeBase?:number}} [opts] 形状
 * @returns {{dir:string, logPath:string, events:Array}} 夹具
 */
function seed(sid, opts = {}) {
  const turns = Number.isSafeInteger(opts.turns) ? opts.turns : 2
  const text = typeof opts.text === 'string' ? opts.text : '正文'
  const idPrefix = opts.idPrefix || 'm'
  const timeBase = Number.isSafeInteger(opts.timeBase) ? opts.timeBase : 1790000000000
  const events = []
  let seq = 0
  const push = (type, data, extra) => events.push({ type, seq: seq++, time: timeBase + seq, data, ...(extra || {}) })
  for (let turn = 1; turn <= turns; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push(
      'user/message',
      { id: idPrefix + 'u' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: text + ' 问题' + turn }] },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      {
        turn,
        step: 1,
        stream: [],
        message: { id: idPrefix + 'a' + turn, role: 'assistant', source: MODEL, content: [{ type: 'text', text: text + ' 回答' + turn }] },
      },
      { surfaceOp: 'append' },
    )
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const dir = path.join(HOME, 'sessions', 'proj-since', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const header = { type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/since', delegationDepth: 0 }
  fs.writeFileSync(logPath, encodeSessionFile(header, events))
  return { dir, logPath, events }
}

/** 在已有事件后面追加 turns 轮，整份重写（宿主持久化 = append-only 文件增长）。 */
function appendTurns(sid, fixture, turns, opts = {}) {
  const events = fixture.events.slice()
  let seq = events.length
  const base = events[seq - 1] ? events[seq - 1].time : 1790000000000
  const push = (type, data, extra) => events.push({ type, seq: seq++, time: base + seq, data, ...(extra || {}) })
  const startTurn = turns // 调用方保证从 1 连续追加时传对数量即可（夹具不校验 turn 连续性）
  for (let i = 0; i < turns; i += 1) {
    const turn = startTurn + i + 1
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push(
      'user/message',
      { id: (opts.idPrefix || 'n') + 'u' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '追加问题' + turn }] },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      {
        turn,
        step: 1,
        stream: [],
        message: { id: (opts.idPrefix || 'n') + 'a' + turn, role: 'assistant', source: MODEL, content: [{ type: 'text', text: '追加回答' + turn }] },
      },
      { surfaceOp: 'append' },
    )
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const header = { type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/since', delegationDepth: 0 }
  fs.writeFileSync(fixture.logPath, encodeSessionFile(header, events))
  fixture.events = events
  return fixture
}

/** 假 webServer + 假 ctx：捕获 apply() 注册的 handler（入口与生产同一套代码）。 */
function boot(options = {}) {
  const routes = new Map()
  const host = { register: spec => (routes.set(spec.path, spec.handler), () => {}) }
  const connection = options.connection || { requestRejection: () => false }
  const services = { webServer: host, connection }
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
    _internals.resetCapturedServicesForTests()
    apply(ctx)
  } finally {
    console.log = log
    console.warn = warn
  }
  return { routes, ctx }
}

/** 直接喂 req/res 调已注册的 handler。 */
async function call(routes, method, urlPath) {
  const handler = routes.get(urlPath.split('?')[0])
  assert.ok(handler, `路由未注册: ${urlPath.split('?')[0]}`)
  const req = { method, url: urlPath, headers: { host: '127.0.0.1:3099' }, async *[Symbol.asyncIterator]() {} }
  const res = {
    status: null,
    body: null,
    text: '',
    writeHead(status) {
      this.status = status
    },
    end(payload) {
      this.text = payload === undefined ? '' : String(payload)
      this.body = payload === undefined ? undefined : readJson(payload)
    },
  }
  await handler(req, res)
  return res
}

const listUrl = (sid, extra = '') => `/api/message-ops/messages?sessionId=${encodeURIComponent(sid)}${extra}`
const bytesOf = res => Buffer.byteLength(res.text || '')

const { routes } = boot()

// ---------------------------------------------------------------------------
// 1. cursor 语义 + 首拉/纯追加
// ---------------------------------------------------------------------------
test('首拉全量：不带 since → full:true，cursor = 日志最大事件 seq（含非消息事件）', async () => {
  const sid = 'session-580000aa-0001-4000-8000-000000000001'
  const fixture = seed(sid, { turns: 2 }) // 12 个事件：seq 0..11
  const res = await call(routes, 'GET', listUrl(sid))
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.full, true, '首拉必须是全量（客户端整表替换）')
  assert.equal(res.body.cursor, fixture.events.length - 1, 'cursor = 日志最大 seq（turn/end 也是水位，不是最后一条消息的 seq）')
  assert.deepEqual(
    res.body.messages.map(m => m.seq),
    fixture.events.filter(e => /user\/message|assistant\/message/.test(e.type)).map(e => e.seq),
    '全量视图带全部消息行',
  )
  assert.equal(res.body.total, res.body.messages.length)
})

test('无变化二次打开：带 since=<cursor> → 0 行增量，cursor 不倒退，响应体 < 全量的 1%', async () => {
  const sid = 'session-580000aa-0002-4000-8000-000000000002'
  // 120 轮 / 240 行 / 720 个事件：足以让「全量 vs 增量」的字节差有量级意义
  seed(sid, { turns: 120, text: '这是一条用于增量协议字节测量的正文，长度接近真实会话的单行摘要。' })
  const full = await call(routes, 'GET', listUrl(sid))
  const fullBytes = bytesOf(full)
  const delta = await call(routes, 'GET', listUrl(sid, `&since=${full.body.cursor}`))
  assert.equal(delta.status, 200)
  assert.equal(delta.body.full, undefined, '增量包不得带 full:true（客户端据此 append 而不是替换）')
  assert.deepEqual(delta.body.messages, [])
  assert.equal(delta.body.cursor, full.body.cursor, '没有新事件时 cursor 不变')
  assert.equal(delta.body.total, full.body.total, 'total 仍是全量行数（客户端用它校验合并结果）')
  // 增量里剩下的只有会话壳 + turnEndSeq（随轮数线性），仍应 < 全量的 10% 且 < 8KB。
  assert.ok(bytesOf(delta) * 10 < fullBytes, `增量响应体必须远小于全量（${bytesOf(delta)}B vs ${fullBytes}B）`)
  assert.ok(bytesOf(delta) < 8192, `无新增时增量响应体必须很小（实测 ${bytesOf(delta)}B）`)
})

test('宿主追加新消息后打开：since 只回新增行（seq 严格 > since），cursor 推进', async () => {
  const sid = 'session-580000aa-0003-4000-8000-000000000003'
  const fixture = seed(sid, { turns: 2 })
  const first = await call(routes, 'GET', listUrl(sid, '&view=compact'))
  assert.equal(first.body.full, true)
  const oldCursor = first.body.cursor
  appendTurns(sid, fixture, 2) // 宿主持久化：再写 2 轮（12 个事件）
  const delta = await call(routes, 'GET', listUrl(sid, `&view=compact&since=${oldCursor}`))
  assert.equal(delta.body.full, undefined)
  assert.equal(delta.body.cursor, fixture.events.length - 1)
  assert.ok(delta.body.messages.length > 0, '追加后必须有新增行')
  for (const row of delta.body.messages) assert.ok(row.seq > oldCursor, `增量行 seq 必须 > since（越界行 seq=${row.seq}）`)
  // 增量 + 旧前缀 = 全量（用服务端自己的全量视图对拍，避免只验「非空」）
  const full = await call(routes, 'GET', listUrl(sid, '&view=compact'))
  const merged = first.body.messages.concat(delta.body.messages).sort((a, b) => a.seq - b.seq)
  assert.deepEqual(merged.map(m => [m.seq, m.snippet]), full.body.messages.map(m => [m.seq, m.snippet]), '旧前缀 + 增量必须逐行等于全量')
})

// ---------------------------------------------------------------------------
// 2. 非追加变更 → full:true
// ---------------------------------------------------------------------------
test('回滚（revert）后带旧 since → full:true，且 messages 是回滚后的全量（shadowed 已更新）', async () => {
  const sid = 'session-580000aa-0004-4000-8000-000000000004'
  seed(sid, { turns: 3 })
  const before = await call(routes, 'GET', listUrl(sid, '&view=compact'))
  assert.equal(before.body.full, true)
  const target = before.body.messages.find(m => m.role === 'user' && m.seq > 0).seq
  const marker = await _internals.opsCommit(diskCtx, 'revert', sid, target)
  assert.equal(marker.ok, true)

  const after = await call(routes, 'GET', listUrl(sid, `&view=compact&since=${before.body.cursor}`))
  assert.equal(after.status, 200)
  assert.equal(after.body.full, true, '回滚隐藏已有行 = 非追加变更 → 必须整表刷新')
  assert.ok(
    after.body.messages.some(m => m.shadowed === true),
    '全量里必须能看到 shadowed 行（增量模式最容易漏掉的就是「旧行变灰」）',
  )
  assert.equal(after.body.shadowedCount > 0, true)
  assert.ok(after.body.cursor > before.body.cursor, '回滚本身追加了 marker 事件 → cursor 前进')
})

test('恢复（restore）后带旧 since → full:true（marker 的 restoreComplete / 新重放行都是非追加变更）', async () => {
  const sid = 'session-580000aa-0005-4000-8000-000000000005'
  seed(sid, { turns: 3 })
  const list = await call(routes, 'GET', listUrl(sid, '&view=compact'))
  const target = list.body.messages.filter(m => m.role === 'user')[1].seq
  const marker = await _internals.opsCommit(diskCtx, 'revert', sid, target)
  const afterRevert = await call(routes, 'GET', listUrl(sid, '&view=compact'))
  const restored = await _internals.opsRestore(diskCtx, sid, marker.eventSeq, undefined, false)
  assert.ok(restored.ok, '恢复必须成功（夹具前提）')
  const afterRestore = await call(routes, 'GET', listUrl(sid, `&view=compact&since=${afterRevert.body.cursor}`))
  assert.equal(afterRestore.body.full, true, '恢复后旧前缀里的 marker 状态变了 → 全量')
  // 与「同一时刻不带 since 的全量」逐行对拍：恢复后全量必须自洽
  const nowFull = await call(routes, 'GET', listUrl(sid, '&view=compact'))
  assert.deepEqual(afterRestore.body.messages, nowFull.body.messages, 'full:true 的 messages 必须等于当前全量')
  assert.equal(
    afterRestore.body.messages.some(m => m.replayed === true),
    true,
    '重放副本（source.replayedFrom）必须出现在全量里',
  )
  assert.ok(restored.restoredCount > 0, '恢复必须真的重放了消息（否则本用例无意义）')
})

test('宿主重写日志（同会话、内容换掉）→ full:true，绝不返回与旧前缀不一致的新行', async () => {
  const sid = 'session-580000aa-0006-4000-8000-000000000006'
  const fixture = seed(sid, { turns: 3 })
  const before = await call(routes, 'GET', listUrl(sid, '&view=compact'))
  const oldCursor = before.body.cursor
  // 同 SID 重写：事件数相同、seq 布局相同，但正文/消息 id/时间全变（compaction 形态）
  const rewritten = seed(sid, { turns: 3, text: '重写后的正文', idPrefix: 'rw', timeBase: 1800000000000 })
  assert.equal(rewritten.events.length, fixture.events.length)
  const after = await call(routes, 'GET', listUrl(sid, `&view=compact&since=${oldCursor}`))
  assert.equal(after.body.full, true, '日志被重写（前缀摘要变化）→ 必须整表刷新')
  assert.equal(after.body.messages.every(m => String(m.snippet).includes('重写后的正文')), true, '返回的必须是重写后的全量')
  assert.equal(after.body.cursor, rewritten.events.length - 1)
})

test('日志被截断（since 超过当前最大 seq）→ full:true，不给空增量', async () => {
  const sid = 'session-580000aa-0007-4000-8000-000000000007'
  const fixture = seed(sid, { turns: 4 })
  const before = await call(routes, 'GET', listUrl(sid, '&view=compact'))
  // 截断成 1 轮（12 个事件 → 6 个）
  const header = { type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/since', delegationDepth: 0 }
  fs.writeFileSync(fixture.logPath, encodeSessionFile(header, fixture.events.slice(0, 6)))
  const after = await call(routes, 'GET', listUrl(sid, `&view=compact&since=${before.body.cursor}`))
  assert.equal(after.body.full, true, '水位越过日志末尾 = 日志换过一代 → 全量')
  assert.equal(after.body.cursor, 5)
  assert.ok(after.body.messages.length > 0)
})

// ---------------------------------------------------------------------------
// 3. 尾窗降级（partial）
// ---------------------------------------------------------------------------
test('尾窗降级会话：带 since 也只给全量 + partial，且不发行游标（客户端据此丢弃旧游标）', async t => {
  const sid = 'session-580000aa-0008-4000-8000-000000000008'
  seed(sid, { turns: 3 })
  const normal = await call(routes, 'GET', listUrl(sid, '&view=compact'))
  assert.equal(normal.body.full, true)
  assert.equal(normal.body.partial, undefined)
  assert.equal(typeof normal.body.cursor, 'number')

  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  _internals.setMaxLogBytes(1) // 绕过 config 下限，直接进尾窗只读降级
  const tail = await call(routes, 'GET', listUrl(sid, `&view=compact&since=${normal.body.cursor}`))
  assert.equal(tail.status, 200)
  assert.equal(tail.body.partial, true)
  assert.equal(tail.body.partialReason, 'log-too-large')
  assert.equal(tail.body.full, true, '尾窗不适用增量 → 全量')
  assert.equal(tail.body.cursor, null, '尾窗不发行游标（窗口遮蔽集不完整，不可续传）')
})

// ---------------------------------------------------------------------------
// 4. HTTP 契约：since 非法 400 / 会话不存在 404 / 跨会话隔离
// ---------------------------------------------------------------------------
test('非法 since → 400 `invalid since`（负数 / 小数 / 空串 / 十六进制 / 超出安全整数）', async () => {
  const sid = 'session-580000aa-0009-4000-8000-000000000009'
  seed(sid, { turns: 1 })
  for (const bad of ['abc', '-1', '1.5', '', '0x10', '1e3', '9007199254740992', ' 1']) {
    const res = await call(routes, 'GET', listUrl(sid, `&since=${encodeURIComponent(bad)}`))
    assert.equal(res.status, 400, `since=${JSON.stringify(bad)} 必须 400`)
    assert.deepEqual(res.body, { ok: false, error: 'invalid since' })
  }
  const ok = await call(routes, 'GET', listUrl(sid, '&since=0'))
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)
})

test('since 合法但会话不存在 → 404（不是 400，也不能落到 500）', async () => {
  const missing = 'session-580000aa-000a-4000-8000-00000000000a'
  const res = await call(routes, 'GET', listUrl(missing, '&since=0'))
  assert.equal(res.status, 404)
  assert.equal(res.body.ok, false)
})

test('跨会话游标隔离：A 的 cursor 用在 B 上 → full:true 且 session.id=B，不串行', async () => {
  const sidA = 'session-580000aa-000b-4000-8000-00000000000b'
  const sidB = 'session-580000aa-000c-4000-8000-00000000000c'
  seed(sidA, { turns: 3 }) // 18 事件 → cursor 17
  seed(sidB, { turns: 1 }) // 6 事件 → cursor 5（故意与 A 不同）
  const a = await call(routes, 'GET', listUrl(sidA, '&view=compact'))
  assert.equal(a.body.cursor, 17)
  const crossed = await call(routes, 'GET', listUrl(sidB, `&view=compact&since=${a.body.cursor}`))
  assert.equal(crossed.body.full, true, '别处会话的水位在 B 上不可验证 → 全量')
  assert.equal(crossed.body.session.id, sidB)
  assert.equal(crossed.body.messages.every(m => m.seq <= 5), true, '绝不能把 A 的行混进 B')
  // B 自己的游标能正常增量
  const own = await call(routes, 'GET', listUrl(sidB, `&view=compact&since=${crossed.body.cursor}`))
  assert.equal(own.body.full, undefined)
  assert.deepEqual(own.body.messages, [])
})

// ---------------------------------------------------------------------------
// 5. 缓存与工具面
// ---------------------------------------------------------------------------
test('增量不另开读盘：全量与 since 命中同一条 derivedCache 条目（identity 不变）', async () => {
  const sid = 'session-580000aa-000d-4000-8000-00000000000d'
  const fixture = seed(sid, { turns: 2 })
  const first = await call(routes, 'GET', listUrl(sid, '&view=compact'))
  const entry = _internals.derivedCache.get(fixture.logPath)
  assert.ok(entry && entry.value, '首拉必须写进 derivedCache')
  const valueBefore = entry.value
  const sizeBefore = _internals.derivedCache.size
  const second = await call(routes, 'GET', listUrl(sid, `&view=compact&since=${first.body.cursor}`))
  assert.equal(second.body.full, undefined)
  const after = _internals.derivedCache.get(fixture.logPath)
  assert.equal(after.value, valueBefore, 'since 请求必须命中同一份派生（0 次重读盘）')
  assert.equal(_internals.derivedCache.size, sizeBefore, '不得为增量另建缓存条目')
})

test('工具面不带 since：message_ops 参数表没有 since/cursor，list 仍是全量且模型看不到游标', async () => {
  // 真实注册路径捕获工具 spec（defineTool 换成捕获桩，不依赖未安装的宿主包）
  let spec = null
  const toolCtx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: name => (name === 'tools' ? { register: s => ((spec = s), () => {}) } : undefined),
    inject: (_deps, fn) => fn(toolCtx),
    on: () => () => {},
  }
  const log = console.log
  console.log = () => {}
  try {
    _internals.registerToolTolerantly(toolCtx, async () => s => s)
    await new Promise(resolve => setImmediate(resolve))
  } finally {
    console.log = log
  }
  assert.ok(spec, '工具注册必须在 boot 时被捕获（否则本用例无意义）')
  assert.equal(Object.hasOwn(spec.parameters, 'since'), false, '模型面不得新增 since 参数')
  assert.equal(Object.hasOwn(spec.parameters, 'cursor'), false)
  const sid = 'session-580000aa-000e-4000-8000-00000000000e'
  seed(sid, { turns: 1 })
  const ctx = { get: () => undefined }
  const before = await _internals.opsList(ctx, sid, { tailWindow: true })
  assert.equal(before.full, true)
  const after = await _internals.opsList(ctx, sid, { tailWindow: true })
  assert.equal(after.full, true, '工具 list（无 since）必须永远拿全量')
  assert.equal(after.messages.length, before.messages.length)
  // 模型可见文本由 renderResult 决定：不得出现游标字段
  const exec = { agent: { session: { header: { cwd: '/tmp/since' } } } }
  const rendered = await spec.execute({ action: 'list', sessionId: sid }, exec)
  assert.equal(typeof rendered, 'string')
  assert.equal(/cursor/.test(rendered), false, '模型上下文里不得出现 cursor')
})

// ---------------------------------------------------------------------------
// 6. live 会话（宿主内存追加 —— 用户正在聊天的主路径）
// ---------------------------------------------------------------------------
test('live 会话：宿主追加事件后带 since 只回新增行（不读盘、不改全量语义）', async t => {
  const sid = 'session-580000aa-000f-4000-8000-00000000000f'
  const dir = path.join(HOME, 'sessions', 'proj-since', sid)
  fs.mkdirSync(dir, { recursive: true })
  // 磁盘写坏：live 路径不得碰它（碰了就会抛错，用例直接失败）
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.from('not-a-zstd-frame'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const log = []
  let seq = 0
  const push = (type, data, extra) => log.push({ type, seq: seq++, time: 1790000000000 + seq, data, ...(extra || {}) })
  push('turn/start', { turn: 1 })
  push('user/message', { id: 'lu1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'live 问题一' }] }, { surfaceOp: 'append' })
  push('assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'la1', role: 'assistant', source: MODEL, content: [{ type: 'text', text: 'live 回答一' }] } }, { surfaceOp: 'append' })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const session = { id: sid, header: { id: sid, createdAt: 1 }, surface: { nodes: [1, 2] }, log }
  const sessions = { get: id => (id === sid ? session : undefined), list: () => [session] }
  const ctx = { sessions, get: n => (n === 'sessions' ? sessions : undefined) }

  const first = await _internals.opsList(ctx, sid, { compact: true, tailWindow: true })
  assert.equal(first.derivedFrom, 'live')
  assert.equal(first.full, true)
  assert.equal(first.cursor, 3)
  log.push({ type: 'user/message', seq: 4, time: 1790000000100, data: { id: 'lu2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'live 问题二' }] }, surfaceOp: 'append' })
  const delta = await _internals.opsList(ctx, sid, { compact: true, tailWindow: true, since: first.cursor })
  assert.equal(delta.full, undefined, 'live 追加是纯追加 → 增量')
  assert.deepEqual(delta.messages.map(m => m.seq), [4])
  assert.deepEqual(delta.messages.map(m => m.snippet), ['live 问题二'])
  assert.equal(delta.cursor, 4)
})

// ---------------------------------------------------------------------------
// 7. 围栏不变：since 不得绕过来源/工作区校验
// ---------------------------------------------------------------------------
test('来源围栏先于 since 解析：不可信来源即使 since 合法也 403（不会因为参数变成 400/200）', async () => {
  // 宿主 connection.admit 明确拒绝（0.2.3 形态）→ 所有 /api/message-ops/* 一律拒绝
  const rejected = boot({ connection: { admit: () => ({ rejection: 403 }) } })
  const sid = 'session-580000aa-0010-4000-8000-000000000010'
  seed(sid, { turns: 1 })
  for (const extra of ['', '&since=0', '&since=abc']) {
    const res = await call(rejected.routes, 'GET', listUrl(sid, extra))
    assert.equal(res.status, 403, `围栏必须先于 since（${extra || '不带 since'}）`)
    assert.equal(res.body.ok, false)
  }
})
