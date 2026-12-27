/**
 * 0.58.0（xproc-lock）· 坏 seq 日志的**最小拒写**回归锁（真执行，不 mock 盘）。
 *
 * 事故面（见 docs/verification/2026-12-01-0.58.0-xproc-lock-probe.md）：
 * 同一 `DSH_HOME` 允许两个宿主进程并存；宿主自己的 JSONL 持久层有跨进程
 * `session.lock`（kernel flock），但插件的 lazy-view 磁盘追加路径既不取也不看。
 * 两个写者各自基于同一份 `max seq` 合成同一段 seq、各追一帧：帧层全部完好
 * （`tornTail=false` / `tornRecords=0`），宿主却在 `released v2 row N has seq gap`
 * 处 fail-closed —— 两边 UI 都提示成功，会话从此在宿主里打不开（实测 14/15）。
 *
 * 本轮只做**最小拒写**（不实现跨进程锁）：
 *  - 追加前用**同一次请求已读入**的 events 复核 seq 是否从 0 严格递增且稠密；
 *  - 重复 seq / 缺口 → 409 + 可操作文案（另一个实例写坏 / 宿主已打不开 / 别继续写）；
 *  - 撕裂尾（半帧）保持**既有语义**：读侧忽略、写侧仍按老闸 409 —— 密度闸不得
 *    把「读少一条」误判成缺口（任务书 ④ 的「仍允许写」与仓库既有契约冲突，
 *    见 docs/verification 报告「取舍」一节）；
 *  - 读接口 `/messages` `/search` `/text` 对已损坏日志保持 200（能读多少读多少），
 *    写接口（HTTP 与工具面）一律 409。
 *
 * 隔离：独立 `DSH_HOME`；每例新建会话；断言文件 sha256/帧数/大小不变。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'

process.env.DSH_HOME = makeTempDir('mops-corrupt-guard-')
const HOME = process.env.DSH_HOME

const { encodeSessionFile, readSessionFile, readSessionFileAsync, scanZstdFrames, checkEventSeqDensity } = await import(
  '../src/session-file.js'
)
const { apply, _internals, createMessageOpsTool } = await import('../src/index.js')

const emptyCtx = { get: () => undefined }
const CWD = '/tmp/corrupt-log-guard'
const BASE = 1_790_000_000_000

const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })
const userMsg = (seq, text) =>
  ev(seq, 'user/message', { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
const assistantMsg = (seq, text) =>
  ev(
    seq,
    'assistant/message',
    {
      turn: 1,
      step: 1,
      stream: [],
      message: { id: 'a' + seq, role: 'assistant', source: { kind: 'model', provider: 'guard', model: 'guard' }, content: [{ type: 'text', text }] },
    },
    { surfaceOp: 'append' },
  )

/** 一份可写的 v4 会话：turn 1 完整闭合，seq 0..5 稠密。 */
function baseEvents() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    userMsg(2, '第一问'),
    assistantMsg(3, '第一答'),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

function frame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
}

let counter = 0
function freshSid() {
  counter += 1
  return `session-${String(counter).padStart(8, '0')}-1111-4222-8333-${String(counter).padStart(12, '0')}`
}

function header(sid) {
  return { type: 'session', version: 4, id: sid, createdAt: 1, cwd: CWD, delegationDepth: 0 }
}

/** 落一份会话日志，返回 { sid, dir, log, events }。 */
function seed(events = baseEvents(), sid = freshSid()) {
  const dir = path.join(HOME, 'sessions', 'proj-guard', sid)
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(log, encodeSessionFile(header(sid), events))
  return { sid, dir, log, events }
}

/** 在合法日志尾部追加一帧（模拟「另一个实例基于同一快照写出的那一段」）。 */
function appendFrame(log, events) {
  fs.appendFileSync(log, frame(events.map(e => JSON.stringify(e)).join('\n') + '\n'))
  return fs.readFileSync(log)
}

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex')
const denseSeqs = events => events.map(e => e && e.seq)
function assertDense(log, label) {
  const read = readSessionFile(log)
  assert.deepEqual(denseSeqs(read.events), [...read.events.keys()], label + ': seq 必须稠密 0..n-1')
  assert.equal(checkEventSeqDensity(read.events).ok, true, label + ': 密度校验必须通过')
}

// ---------------------------------------------------------------------------
// 假宿主：一次 apply() 注册真实 HTTP 路由（与 test/error-surface.test.js 同手法）。
// ---------------------------------------------------------------------------
const routes = new Map()
const host = {
  register(spec) {
    routes.set(spec.path, spec.handler)
    return () => {}
  },
}
const services = { sessions: { get: () => undefined }, agents: { get: () => undefined } }
const pluginCtx = {
  get(name) {
    if (name === 'connection') return { requestRejection: () => false }
    if (name === 'webServer') return host
    return services[name]
  },
  effect: fn => (typeof fn === 'function' ? fn() : fn),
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

/** 直接喂注册好的 handler（method/url/headers/body 与真实 HTTP 同形）。 */
async function call(method, url, { body } = {}) {
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3099', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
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
  assert.ok(handler, '路由未注册: ' + url)
  await handler(req, res)
  return { status: res.status, payload: res.payload, error: res.payload && res.payload.error, body: res.payload === null ? '' : JSON.stringify(res.payload) }
}
const post = (url, body) => call('POST', url, { body: JSON.stringify(body) })

// 工具面：与生产同形的 ops 绑定 + 真实 authorizeTarget（不注入 stub）。
const tool = createMessageOpsTool({
  defineTool: d => d,
  ctx: emptyCtx,
  ops: {
    list: (c, id, opts) => _internals.opsList(c, id, opts),
    search: (c, id, q, opts) => _internals.opsSearch(c, id, q, opts),
    text: (c, id, seq, opts) => _internals.opsText(id, seq, c, opts),
    revert: (c, id, seq) => _internals.opsCommit(c, 'revert', id, seq),
    delete: (c, id, seq) => _internals.opsCommit(c, 'delete', id, seq),
    restore: (c, id, seq, upToSeq) => _internals.opsRestore(c, id, seq, upToSeq),
  },
})
const runTool = async args => String(await tool.execute(args, { agent: { session: { header: { cwd: CWD } } } }))

/** 响应体/工具文案不得泄露内部路径、日志文件名或堆栈。 */
function assertNoInternalPaths(text, label) {
  assert.doesNotMatch(String(text), /(^|[\s"'(])\/(?:tmp|home|opt|mnt|var)\//, label + ' 不得含绝对路径: ' + text)
  assert.doesNotMatch(String(text), /\.zstd|\.jsonl/, label + ' 不得含日志文件名: ' + text)
  assert.doesNotMatch(String(text), /\n\s+at\s/, label + ' 不得含堆栈: ' + text)
}

/** 文案必须可操作：为什么 + 后果 + 至少一条下一步。 */
function assertActionableCopy(text, label) {
  assert.match(String(text), /concurrent write from another DSH instance/, label + ' 必须说明并发写坏: ' + text)
  assert.match(String(text), /dsh host can no longer open this session/, label + ' 必须说明宿主已打不开: ' + text)
  assert.match(String(text), /quit the other DSH instance/, label + ' 必须给出「退出另一个实例」: ' + text)
  assert.match(String(text), /export or repair the log, or delete and recreate the session/, label + ' 必须给出修复/重建下一步: ' + text)
  assert.match(String(text), /do not keep writing/, label + ' 必须警告不要继续写: ' + text)
}

/** 损坏日志：合法前缀 + 一帧「重复 seq」事件（模拟跨进程并发写的产物）。 */
function duplicateLog() {
  const seeded = seed()
  const dup = {
    ...assistantMsg(3, '第二条第一答（同一 seq 被写了两遍）'),
    time: BASE + 6,
  }
  const before = appendFrame(seeded.log, [dup])
  return { ...seeded, before }
}

/** 损坏日志：seq 缺口（删掉一条完整事件，帧层仍然完好）。 */
function gapLog() {
  const events = baseEvents().filter(e => e.seq !== 3)
  const seeded = seed(events)
  return { ...seeded, before: fs.readFileSync(seeded.log) }
}

// ═══════════════════════════════════════════════════════════════════════════
// ① 对照组：稠密日志 → 三种写全部成功（证明闸没有误杀正常会话）
// ═══════════════════════════════════════════════════════════════════════════
test('① 对照组：seq 稠密的日志 → revert / delete / restore 全部成功且结果稠密', async () => {
  const revertCase = seed()
  const reverted = await _internals.opsCommit(emptyCtx, 'revert', revertCase.sid, 2)
  assert.equal(reverted.disk, true, 'lazy-view 会话必须走磁盘路径')
  assertDense(revertCase.log, 'revert 之后')

  const deleteCase = seed()
  const deleted = await _internals.opsCommit(emptyCtx, 'delete', deleteCase.sid, 2)
  assert.equal(deleted.disk, true)
  assertDense(deleteCase.log, 'delete 之后')

  // restore 需要真实 marker：先删一条拿到 marker seq，再恢复它。
  const restoreCase = seed()
  const marker = await _internals.opsCommit(emptyCtx, 'delete', restoreCase.sid, 2)
  const restored = await _internals.opsRestore(emptyCtx, restoreCase.sid, marker.eventSeq)
  assert.equal(restored.disk, true)
  assert.equal(restored.restoredCount, 1, '重放必须恢复被遮蔽的那一条')
  assertDense(restoreCase.log, 'restore 之后')
})

// ═══════════════════════════════════════════════════════════════════════════
// ② 重复 seq → 三个写入口全 409、文案可操作、日志字节零变化
// ═══════════════════════════════════════════════════════════════════════════
test('② 重复 seq：revert / delete / restore 全部 409，文案点名重复 seq 与下一步，日志 sha256 不变', async () => {
  const { sid, log, before } = duplicateLog()
  const digest = sha256(before)
  const size = fs.statSync(log).size

  for (const [path, body] of [
    ['/api/message-ops/revert', { sessionId: sid, seq: 2 }],
    ['/api/message-ops/delete', { sessionId: sid, seq: 2 }],
    ['/api/message-ops/restore', { sessionId: sid, seq: 2 }],
  ]) {
    const res = await post(path, body)
    assert.equal(res.status, 409, path + ' 必须 409（损坏日志是状态冲突，不是 500/404）')
    assert.match(res.error, /duplicate seq 3/, path + ' 必须点名重复的 seq: ' + res.error)
    assertActionableCopy(res.error, path)
    assertNoInternalPaths(res.body, path)
  }

  assert.equal(sha256(fs.readFileSync(log)), digest, '被拒时日志 sha256 必须不变')
  assert.equal(fs.statSync(log).size, size, '被拒时文件大小必须不变（一个字节都没追加）')
})

// ═══════════════════════════════════════════════════════════════════════════
// ③ seq 缺口 → 409 + 文案含缺口区间
// ═══════════════════════════════════════════════════════════════════════════
test('③ seq 缺口：409 且文案写明缺口区间（expected→got），日志不变', async () => {
  const { sid, log, before } = gapLog()
  const digest = sha256(before)

  const res = await post('/api/message-ops/delete', { sessionId: sid, seq: 2 })
  assert.equal(res.status, 409)
  assert.match(res.error, /seq gap 3→4/, '必须给出缺口区间: ' + res.error)
  assertActionableCopy(res.error, 'gap')
  assertNoInternalPaths(res.body, 'gap')
  assert.equal(sha256(fs.readFileSync(log)), digest, '被拒时日志 sha256 必须不变')

  // restore / revert 走同一条写闸（同一个 runDiskWrite 编排）
  for (const path of ['/api/message-ops/restore', '/api/message-ops/revert']) {
    const r = await post(path, { sessionId: sid, seq: 2 })
    assert.equal(r.status, 409, path + ' 必须 409')
    assert.match(r.error, /seq gap 3→4/)
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// ④ 尾部撕裂帧：既有语义不变（读侧忽略、写侧 409），密度闸不得误伤
// ═══════════════════════════════════════════════════════════════════════════
test('④ 尾部撕裂帧：读侧忽略半帧、完整前缀判为稠密；写侧仍按既有撕裂尾闸 409（零字节）', async () => {
  const seeded = seed()
  // 模拟写入中被杀：完整帧只落了一半。
  const pending = frame(JSON.stringify(userMsg(6, '半帧')) + '\n')
  fs.appendFileSync(seeded.log, pending.subarray(0, pending.length - 7))
  const before = fs.readFileSync(seeded.log)

  const read = await readSessionFileAsync(seeded.log)
  assert.equal(read.tornTail, true, '半帧必须被识别成 torn tail')
  assert.deepEqual(denseSeqs(read.events), [0, 1, 2, 3, 4, 5], '撕裂尾之前的完整帧全部可读')
  assert.equal(checkEventSeqDensity(read.events).ok, true, '半帧按既有语义忽略，不得被密度闸误判成缺口')

  const res = await post('/api/message-ops/delete', { sessionId: seeded.sid, seq: 2 })
  assert.equal(res.status, 409, '撕裂尾仍是既有 409（写闸第一条，语义不变）')
  assert.match(res.error, /torn tail/, '必须仍是「撕裂尾」文案，而不是被新闸改写成「并发写坏」: ' + res.error)
  assert.doesNotMatch(res.error, /duplicate seq|seq gap|concurrent write/, '密度闸不得顶替既有撕裂尾判定')
  assert.deepEqual(fs.readFileSync(seeded.log), before, '被拒时日志逐字节不变')
})

// ═══════════════════════════════════════════════════════════════════════════
// ⑤ 拒绝写不得产生新的 zstd 帧（大小 + 帧数 + sha256 三重不变）
// ═══════════════════════════════════════════════════════════════════════════
test('⑤ 校验失败不产生新 zstd 帧：文件大小、帧数、sha256 全部不变', async () => {
  const { sid, log } = duplicateLog()
  const bytes = fs.readFileSync(log)
  const framesBefore = scanZstdFrames(bytes).frames.length
  const digest = sha256(bytes)

  for (const op of [() => _internals.opsCommit(emptyCtx, 'revert', sid, 2), () => _internals.opsRestore(emptyCtx, sid, 2), () => _internals.opsCommit(emptyCtx, 'delete', sid, 2)]) {
    await assert.rejects(op, err => err.status === 409 && err.code === 'CORRUPT_LOG_SEQ', '必须 409 + code=CORRUPT_LOG_SEQ')
  }

  const after = fs.readFileSync(log)
  assert.equal(scanZstdFrames(after).frames.length, framesBefore, '不得新增 zstd 帧')
  assert.equal(after.length, bytes.length, '不得追加字节')
  assert.equal(sha256(after), digest, 'sha256 必须不变')
})

// ═══════════════════════════════════════════════════════════════════════════
// ⑥ 读侧不变：同一份损坏日志，/messages /search /text 仍 200（记录既有行为）
// ═══════════════════════════════════════════════════════════════════════════
test('⑥ 读接口对两份损坏日志仍 200（能读多少读多少；本轮有意不改读侧）', async () => {
  for (const [label, make] of [
    ['duplicate', duplicateLog],
    ['gap', gapLog],
  ]) {
    const { sid } = make()
    const list = await call('GET', '/api/message-ops/messages?sessionId=' + sid)
    assert.equal(list.status, 200, label + ': GET /messages 必须仍 200')
    assert.equal(list.payload.ok, true)
    const search = await call('GET', '/api/message-ops/search?sessionId=' + sid + '&q=' + encodeURIComponent('问'))
    assert.equal(search.status, 200, label + ': GET /search 必须仍 200')
    const text = await call('GET', '/api/message-ops/text?sessionId=' + sid + '&seq=2')
    assert.equal(text.status, 200, label + ': GET /text 必须仍 200')
    assert.equal(text.payload.text, '第一问', label + ': 能读到的内容照常返回')
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// ⑦ 错误面：无绝对路径/无堆栈；HTTP 与工具面同码同文案
// ═══════════════════════════════════════════════════════════════════════════
test('⑦ 错误响应无绝对路径/无栈；工具面与 HTTP 面同一句文案', async () => {
  const { sid } = duplicateLog()
  const res = await post('/api/message-ops/revert', { sessionId: sid, seq: 2 })
  assert.equal(res.status, 409)
  assertNoInternalPaths(res.body, 'HTTP')
  assert.doesNotMatch(res.body, new RegExp(sid), '响应体不得出现完整会话 id')
  assertActionableCopy(res.error, 'HTTP')

  const toolText = await runTool({ action: 'revert', sessionId: sid, seq: 2 })
  assert.equal(toolText, 'revert failed (409): ' + res.error, '工具面必须与 HTTP 面同码同文案（0.57.0 契约）')
  assertNoInternalPaths(toolText, 'tool')
})

// ═══════════════════════════════════════════════════════════════════════════
// ⑧ 并发：健康日志恰好一个成功 + 一个 409；损坏日志两个都拒且零字节
// ═══════════════════════════════════════════════════════════════════════════
test('⑧ 并发两请求：健康日志一成功一 409（进程内串行），损坏日志两拒且零字节', async () => {
  // 进程内 per-session/per-log 锁保证同目标并发只写一次：第二个看到已遮蔽 → 409。
  const healthy = seed()
  const settled = await Promise.allSettled([
    _internals.opsCommit(emptyCtx, 'delete', healthy.sid, 2),
    _internals.opsCommit(emptyCtx, 'delete', healthy.sid, 2),
  ])
  assert.equal(settled.filter(r => r.status === 'fulfilled').length, 1, '恰好一个写成功')
  const rejected = settled.find(r => r.status === 'rejected')
  assert.ok(rejected, '另一个必须被拒')
  assert.equal(rejected.reason.status, 409, '被拒方必须是 409（不是 500）')
  assertDense(healthy.log, '并发写之后')

  // 损坏日志：并发请求不得有一个侥幸写进去。
  const corrupt = duplicateLog()
  const digest = sha256(corrupt.before)
  const both = await Promise.allSettled([
    _internals.opsCommit(emptyCtx, 'revert', corrupt.sid, 2),
    _internals.opsCommit(emptyCtx, 'delete', corrupt.sid, 2),
  ])
  assert.deepEqual(both.map(r => r.status), ['rejected', 'rejected'], '损坏日志上两个并发写都必须被拒')
  for (const r of both) assert.equal(r.reason.status, 409)
  assert.equal(sha256(fs.readFileSync(corrupt.log)), digest, '两个都拒时日志 sha256 不变')
})

// ═══════════════════════════════════════════════════════════════════════════
// ⑨ 留痕：console.warn 有脱敏 session id（前 8 位）+ 违规位置；响应体不含
// ═══════════════════════════════════════════════════════════════════════════
test('⑨ 拒绝写必须 console.warn 留痕（脱敏 id 前 8 位 + 违规位置），响应体不含路径', async () => {
  const { sid } = duplicateLog()
  const realWarn = console.warn
  const warnings = []
  console.warn = (...args) => warnings.push(args.map(a => String(a)).join(' '))
  let res
  try {
    res = await post('/api/message-ops/delete', { sessionId: sid, seq: 2 })
  } finally {
    console.warn = realWarn
  }
  assert.equal(res.status, 409)
  const joined = warnings.join('\n')
  const body = sid.startsWith('session-') ? sid.slice('session-'.length) : sid
  assert.match(joined, /refused append to a corrupt session log/, '必须有结构化 warn: ' + joined)
  assert.ok(joined.includes('session-' + body.slice(0, 8)), '必须含脱敏 session id 前 8 位: ' + joined)
  assert.match(joined, /duplicate seq 3/, '必须含具体违规 seq: ' + joined)
  assert.match(joined, /event position 6/, '必须含违规位置: ' + joined)
  // 排障信息（路径）只进日志，不进响应体。
  assert.doesNotMatch(res.body, /proj-guard|session\.v4\.jsonl\.zstd|sessions\//, '响应体不得含内部路径: ' + res.body)
})

// ═══════════════════════════════════════════════════════════════════════════
// ⑩ 一次请求只读一次日志：密度校验复用已读入的 events，不额外读盘
// ═══════════════════════════════════════════════════════════════════════════
test('⑩ 一次请求只读一次日志，不为密度校验多读一遍', async () => {
  const { sid } = duplicateLog()
  const real = fs.promises.readFile
  let reads = 0
  fs.promises.readFile = async (...args) => {
    reads += 1
    return real(...args)
  }
  try {
    const res = await post('/api/message-ops/revert', { sessionId: sid, seq: 2 })
    assert.equal(res.status, 409)
  } finally {
    fs.promises.readFile = real
  }
  assert.equal(reads, 1, `一次被拒绝的写只允许读 1 次盘（实际 ${reads} 次）`)
})

// ═══════════════════════════════════════════════════════════════════════════
// ⑪ 纯函数分类：稠密 / 重复 / 缺口 / 非整数 / 空日志，且不修改入参
// ═══════════════════════════════════════════════════════════════════════════
test('⑪ checkEventSeqDensity：四类判定与空日志，且纯函数不改入参', () => {
  const dense = baseEvents()
  assert.deepEqual(checkEventSeqDensity(dense), { ok: true, count: 6 })
  assert.deepEqual(checkEventSeqDensity([]), { ok: true, count: 0 }, 'header-only 会话（无事件）是合法的')

  const duplicate = [...dense, dense[3]]
  assert.deepEqual(checkEventSeqDensity(duplicate), { ok: false, kind: 'duplicate', index: 6, expected: 6, seq: 3 })

  const gap = dense.filter(e => e.seq !== 3)
  assert.deepEqual(checkEventSeqDensity(gap), { ok: false, kind: 'gap', index: 3, expected: 3, seq: 4 })

  const bad = dense.map(e => ({ ...e }))
  bad[2].seq = '2'
  assert.deepEqual(checkEventSeqDensity(bad), { ok: false, kind: 'invalid', index: 2, expected: 2, seq: '2' })

  // 纯函数：不得修改调用方的事件数组/对象（写路径后续还要用同一份 events 规划）。
  const snapshot = JSON.stringify(dense)
  checkEventSeqDensity(dense)
  assert.equal(JSON.stringify(dense), snapshot, '校验不得修改入参')
})
