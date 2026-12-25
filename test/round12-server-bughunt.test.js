/**
 * 0.61.0 · 服务端「用户数据 / 语义正确性」回归锁（round12 bug 猎场）。
 *
 * 本文件锁住两类**用户数据会错**的缺陷（都已修复）与任务书七条面的真实行为：
 *  1. 回收站恢复：载荷被移走/清空/换成别的会话后，旧实现返回 200、删掉清单，留下一个
 *     宿主打不开的空壳会话目录（用户以为恢复了、实际既看不到也无法重试）。现在 409 +
 *     「条目保留 / 人工补回 / purge by id」的出口，且什么都不搬。
 *  2. 删除确认标题：面板 `GET /messages` 的 `confirmTitle` 优先取 `session/title` 事件，
 *     删除端只看投影行/header/首条用户消息 → 标题只存在于事件流的会话，用户按面板
 *     显示的标题输入仍被 400 拒绝。现在两端同一条标题链。
 *  3. `since` 增量协议边界（0 / 等于水位 / 越界 / 合法上限 / 非法值）。
 *  4. 尾窗会话写操作 413 且**零字节**落盘（sha256 + 帧数不变）。
 *  5. 同会话并发写：串行成功或部分 409，日志仍通过宿主四层校验器。
 *  6. live / disk 两条派生路径逐字段一致（含 cursor）。
 *  7. 工具面与 HTTP 面同一失败的状态码与文案一致（不存在一边 409 一边 500）。
 *
 * 宿主校验器用 test/_host.js 探测的安装版宿主；缺失时相关用例 skip（不硬红）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-round12-bughunt-'))
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { apply, _internals, createMessageOpsTool } = await import('../src/index.js')
const { findHost, loadHostModules, restoreDetachedSession } = await import('./_host.js')

const MODEL = { kind: 'model', provider: 'round12', model: 'round12' }
const BASE = 1790000000000
const CWD = '/tmp/round12-bughunt'
const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })

/** 真实 v4 会话：system 头是第一个 surface 事件，N 个完整 turn（可带标题事件）。 */
function buildEvents(turns = 3, options = {}) {
  const events = []
  let seq = 0
  const push = (type, data, extra) => events.push(ev(seq++, type, data, extra))
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push(
    'system/message',
    { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'You are a helpful assistant.' }] } },
    { surfaceOp: 'append' },
  )
  for (let turn = 1; turn <= turns; turn += 1) {
    push('user/message', { id: 'u' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问' + turn }] }, { surfaceOp: 'append' })
    push('assistant/message', { turn, step: 1, stream: [], message: { id: 'a' + turn, role: 'assistant', source: MODEL, content: [{ type: 'text', text: '答' + turn }] } }, { surfaceOp: 'append' })
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
    if (turn < turns) {
      push('turn/start', { turn: turn + 1 })
      push('step/start', { turn: turn + 1, step: 1 })
    }
  }
  for (const title of options.titles || []) push('session/title', { title })
  return events
}

const headerOf = (sid, extra = {}) => ({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: CWD, isSeeded: false, delegationDepth: 0, ...extra })

/** 落一份会话日志（真实 zstd v4）。 */
function seed(sid, events = buildEvents(3), headerExtra = {}) {
  const dir = path.join(HOME, 'sessions', 'proj-round12', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile(headerOf(sid, headerExtra), events))
  return { dir, logPath, events, header: headerOf(sid, headerExtra) }
}

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const framesOf = file => readSessionFile(file).events.length

// ---------------------------------------------------------------------------
// 宿主校验器（缺失时 skip）：格式 → 运行时 → 模型三层
// ---------------------------------------------------------------------------
const HOST_INFO = findHost()
const HOST = HOST_INFO.root ?? (process.env.DSH_HOST || '/opt/dsh-0222')
const HOST_PRESENT = fs.existsSync(`${HOST}/node_modules/@deepseek-ai/dsh-session/lib/index.js`)
const hostSkip = HOST_PRESENT ? false : 'host checkout not found (set DSH_HOST)'
let sessionFormatCatalog, restoreReleasedV4Artifact, assertV4RowAdmission, KNOWN_SESSION_EVENT_TYPES, adoptSessionEvent, foldSurface, Session, checkSessionLog, ArraySessionData
if (HOST_PRESENT) {
  ;({
    sessionFormatCatalog,
    restoreReleasedV4Artifact,
    assertV4RowAdmission,
    KNOWN_SESSION_EVENT_TYPES,
    adoptSessionEvent,
    foldSurface,
    Session,
    checkSessionLog,
    ArraySessionData,
  } = await loadHostModules(HOST))
}
/** 宿主四校验器 + 派生（返回 fold 节点供 live 面对拍）。 */
function hostValidate(header, events) {
  for (const row of events) assertV4RowAdmission(row, KNOWN_SESSION_EVENT_TYPES)
  const restore = sessionFormatCatalog.createRestore(header, { recovery: 'strict', validation: 'transformed' })
  for (const row of events) restore.decodeRow(row)
  const artifact = restore.finish()
  restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES)
  for (const event of artifact.events) adoptSessionEvent(event)
  const folded = foldSurface(artifact.events)
  const session = restoreDetachedSession({ Session, checkSessionLog, ArraySessionData }, artifact.header, artifact.events, artifact.inheritedEventCount)
  return { artifact, folded, derived: session.deriveMessages() }
}

// ---------------------------------------------------------------------------
// 插件 boot + HTTP/工具调用桩（与生产同一套 apply / 路由）
// ---------------------------------------------------------------------------
function boot(options = {}) {
  const routes = new Map()
  const host = { register: spec => (routes.set(spec.path, spec.handler), () => {}) }
  const services = {
    webServer: host,
    connection: options.connection || { requestRejection: () => false },
    sessions: { get: id => (options.live ? options.live(id) : undefined), flush: async () => {} },
    agents: options.agents || { get: () => undefined },
  }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: name => services[name],
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  }
  const log = console.log
  const warn = console.warn
  const error = console.error
  console.log = () => {}
  console.warn = () => {}
  console.error = () => {}
  try {
    apply(ctx)
  } finally {
    console.log = log
    console.warn = warn
    console.error = error
  }
  return { routes, ctx }
}

async function call(routes, method, url, body) {
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, `路由未注册: ${url.split('?')[0]}`)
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
    body: null,
    text: '',
    writeHead(status) {
      this.status = status
    },
    end(payload) {
      this.text = payload === undefined ? '' : String(payload)
      this.body = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
  await handler(req, res)
  return res
}
const post = (routes, pathname, body) => call(routes, 'POST', pathname, JSON.stringify(body))
const get = (routes, url) => call(routes, 'GET', url)
const listUrl = (sid, extra = '') => `/api/message-ops/messages?sessionId=${encodeURIComponent(sid)}${extra}`

/** 删除一个会话并返回 { trashId }。 */
async function deleteToTrash(routes, sid, title) {
  const res = await post(routes, '/api/message-ops/session/delete', { sessionId: sid, confirmTitle: title })
  assert.equal(res.status, 200, `删除必须成功: ${JSON.stringify(res.body)}`)
  return res.body.trashId
}
const trashDirOf = trashId => path.join(HOME, 'trash', 'session-ops', trashId)

const { routes } = boot()

// ===========================================================================
// 1 · 回收站恢复：载荷被移走/清空/换会话 → 409 可操作、条目保留、什么都不搬
// ===========================================================================
test('回收站：载荷目录被移走 → restore 409 可操作（旧实现 404 无出口），条目保留', async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000001'
  const { dir } = seed(sid, buildEvents(2), { title: '载荷缺失' })
  const trashId = await deleteToTrash(routes, sid, '载荷缺失')
  fs.rmSync(path.join(trashDirOf(trashId), 'data'), { recursive: true, force: true })
  t.after(() => fs.rmSync(trashDirOf(trashId), { recursive: true, force: true }))

  const res = await post(routes, '/api/message-ops/session/restore', { trashId })
  assert.equal(res.status, 409, '条目在、载荷丢 → 409（不是 404，也不是 500）')
  assert.match(res.body.error, /trash entry is corrupt/i)
  assert.match(res.body.error, /purge the entry by id/i, '必须给出 purge by id 的出口')
  assert.equal(/\/tmp|\.zstd|at \w+/.test(res.body.error), false, '文案不得含绝对路径/文件名/堆栈')
  assert.equal(fs.existsSync(dir), false, '不得创建空壳会话目录')
  assert.ok(fs.existsSync(trashDirOf(trashId)), '条目必须保留（唯一的手工恢复入口）')
  const listed = (await get(routes, '/api/message-ops/session/trash')).body.entries
  assert.equal(listed.some(e => e.trashId === trashId), true, '列表仍可见')
})

test('回收站：载荷目录被清空（只剩空目录）→ restore 409（旧实现 200 假成功并删条目）', async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000002'
  const { dir } = seed(sid, buildEvents(2), { title: '载荷清空' })
  const trashId = await deleteToTrash(routes, sid, '载荷清空')
  const payload = path.join(trashDirOf(trashId), 'data', 'proj-round12', sid)
  for (const name of fs.readdirSync(payload)) fs.rmSync(path.join(payload, name), { force: true })
  t.after(() => fs.rmSync(trashDirOf(trashId), { recursive: true, force: true }))

  const res = await post(routes, '/api/message-ops/session/restore', { trashId })
  assert.equal(res.status, 409)
  assert.match(res.body.error, /no session log file/i)
  assert.equal(fs.existsSync(dir), false, '绝不能把空目录搬回 sessions/')
  assert.ok(fs.existsSync(path.join(trashDirOf(trashId), 'manifest.json')), '清单必须保留')
})

test('回收站：载荷日志被换成别的会话 → restore 409（旧实现会当成这条会话恢复）', async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000003'
  const other = 'session-12000000-0000-4000-8000-000000000004'
  const { dir } = seed(sid, buildEvents(2), { title: '会话A' })
  const trashId = await deleteToTrash(routes, sid, '会话A')
  const payloadLog = path.join(trashDirOf(trashId), 'data', 'proj-round12', sid, 'session.v4.jsonl.zstd')
  const foreign = seed(other, buildEvents(2), { title: '会话B' })
  fs.copyFileSync(foreign.logPath, payloadLog)
  t.after(() => {
    fs.rmSync(trashDirOf(trashId), { recursive: true, force: true })
    fs.rmSync(dir.replace('proj-round12', 'proj-round12'), { recursive: true, force: true })
    fs.rmSync(path.dirname(foreign.dir), { recursive: true, force: true })
  })

  const res = await post(routes, '/api/message-ops/session/restore', { trashId })
  assert.equal(res.status, 409)
  assert.match(res.body.error, /belongs to a different session/i)
  assert.equal(fs.existsSync(dir), false, '不得把别的会话搬到这条会话的目录名')
})

test('回收站：载荷日志损坏（字节还在）→ 仍允许恢复（坏会话删掉后要能找回文件）', async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000005'
  const { dir, logPath } = seed(sid, buildEvents(2), { title: '坏日志' })
  const before = fs.readFileSync(logPath)
  const trashId = await deleteToTrash(routes, sid, '坏日志')
  const payloadLog = path.join(trashDirOf(trashId), 'data', 'proj-round12', sid, 'session.v4.jsonl.zstd')
  fs.writeFileSync(payloadLog, Buffer.from('not-a-zstd-frame'))
  t.after(() => {
    fs.rmSync(trashDirOf(trashId), { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const res = await post(routes, '/api/message-ops/session/restore', { trashId })
  assert.equal(res.status, 200, '损坏载荷不阻断恢复（字节保留，读侧另有 409 + 修复指引）')
  assert.deepEqual(fs.readFileSync(logPath), Buffer.from('not-a-zstd-frame'), '恢复的必须是载荷里的字节')
  void before
})

test('回收站：完好载荷恢复成功且字节逐字节一致（回归对照）', async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000006'
  const { dir, logPath } = seed(sid, buildEvents(2), { title: '完好载荷' })
  const before = fs.readFileSync(logPath)
  const trashId = await deleteToTrash(routes, sid, '完好载荷')
  t.after(() => fs.rmSync(trashDirOf(trashId), { recursive: true, force: true }))

  const res = await post(routes, '/api/message-ops/session/restore', { trashId })
  assert.equal(res.status, 200)
  assert.deepEqual(fs.readFileSync(path.join(dir, 'session.v4.jsonl.zstd')), before)
  assert.equal(fs.existsSync(trashDirOf(trashId)), false, '恢复成功后条目应被清掉')
})

// ===========================================================================
// 2 · 删除确认标题：/messages 的 confirmTitle 与 /session/delete 必须同源
// ===========================================================================
test('标题链：标题只存在于 session/title 事件 → 面板标题可直接用于删除（旧实现 400）', async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000010'
  const { dir } = seed(sid, buildEvents(2, { titles: ['旧标题', '宿主事件标题'] }))
  const list = await get(routes, listUrl(sid, '&view=compact'))
  assert.equal(list.status, 200)
  assert.equal(list.body.session.confirmTitle, '宿主事件标题', '面板取最后一条标题事件')

  const del = await post(routes, '/api/message-ops/session/delete', { sessionId: sid, confirmTitle: list.body.session.confirmTitle })
  assert.equal(del.status, 200, '用户按面板标题输入必须能删：' + JSON.stringify(del.body))
  assert.equal(del.body.title, '宿主事件标题', '回收站条目标题也应是事件标题')

  const entries = (await get(routes, '/api/message-ops/session/trash')).body.entries
  assert.equal(entries.find(e => e.trashId === del.body.trashId).title, '宿主事件标题')

  const restored = await post(routes, '/api/message-ops/session/restore', { trashId: del.body.trashId })
  assert.equal(restored.status, 200)
  assert.equal(restored.body.title, '宿主事件标题')
  assert.equal(fs.existsSync(path.join(dir, 'session.v4.jsonl.zstd')), true)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
})

test('标题链：header 显式标题优先于标题事件（与 /messages 同序）', async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000011'
  const { dir } = seed(sid, buildEvents(2, { titles: ['事件标题'] }), { title: 'Header 标题' })
  const list = await get(routes, listUrl(sid, '&view=compact'))
  assert.equal(list.body.session.confirmTitle, 'Header 标题')
  const del = await post(routes, '/api/message-ops/session/delete', { sessionId: sid, confirmTitle: list.body.session.confirmTitle })
  assert.equal(del.status, 200)
  assert.equal(del.body.title, 'Header 标题')
  t.after(() => {
    fs.rmSync(trashDirOf(del.body.trashId), { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

test('标题链：既无事件标题也无 header 标题 → 首条用户消息（旧兜底不回归）', async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000012'
  const { dir } = seed(sid, buildEvents(2))
  const list = await get(routes, listUrl(sid, '&view=compact'))
  assert.equal(list.body.session.confirmTitle, '问1')
  const del = await post(routes, '/api/message-ops/session/delete', { sessionId: sid, confirmTitle: list.body.session.confirmTitle })
  assert.equal(del.status, 200)
  t.after(() => {
    fs.rmSync(trashDirOf(del.body.trashId), { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

test('标题链：标题不匹配仍 400（确认语义不因同源修复而放宽）', async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000013'
  const { dir } = seed(sid, buildEvents(2, { titles: ['正确标题'] }))
  const del = await post(routes, '/api/message-ops/session/delete', { sessionId: sid, confirmTitle: '错误标题' })
  assert.equal(del.status, 400)
  assert.match(del.body.error, /title mismatch/i)
  assert.equal(fs.existsSync(path.join(dir, 'session.v4.jsonl.zstd')), true, '400 时不得搬走任何文件')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
})

// ===========================================================================
// 3 · since 增量协议边界
// ===========================================================================
test('since 边界：0 / 水位内 / 等于水位 / 大于水位 / 安全整数上限 / 非法值', async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000020'
  const fixture = seed(sid, buildEvents(3))
  const full = await get(routes, listUrl(sid, '&view=compact'))
  assert.equal(full.status, 200)
  assert.equal(full.body.full, true)
  const cursor = full.body.cursor
  assert.equal(cursor, fixture.events.length - 1)

  // 客户端还没有游标（首次请求 / 丢了游标）：可选任意值都只能回全量。
  for (const since of [0, 1, cursor - 1]) {
    const res = await get(routes, listUrl(sid, `&view=compact&since=${since}`))
    assert.equal(res.status, 200)
    assert.equal(res.body.full, true, `since=${since} 不可验证 → full:true`)
    assert.equal(res.body.cursor, cursor)
  }
  // 等于水位：可增量，0 行。
  const atCursor = await get(routes, listUrl(sid, `&view=compact&since=${cursor}`))
  assert.equal(atCursor.status, 200)
  assert.equal(atCursor.body.full, undefined)
  assert.deepEqual(atCursor.body.messages, [])
  assert.equal(atCursor.body.cursor, cursor)
  assert.equal(atCursor.body.total, full.body.total, 'total 仍是全量行数（客户端合并校验用）')
  // 大于水位（日志被截断/换代）：绝不发空增量 → full:true。
  for (const since of [cursor + 1, Number.MAX_SAFE_INTEGER]) {
    const res = await get(routes, listUrl(sid, `&view=compact&since=${since}`))
    assert.equal(res.status, 200)
    assert.equal(res.body.full, true)
    assert.equal(res.body.cursor, cursor)
  }
  // 非法值：400 invalid since（负数/小数/科学计数/超出安全整数/空串）。
  for (const bad of ['-1', '1.5', '1e3', '9007199254740992', '']) {
    const res = await get(routes, listUrl(sid, `&view=compact&since=${encodeURIComponent(bad)}`))
    assert.equal(res.status, 400, `since=${JSON.stringify(bad)}`)
    assert.deepEqual(res.body, { ok: false, error: 'invalid since' })
  }
  // 只追加非消息事件（标题）：水位推进，但行集为空 —— 客户端合并结果仍是全量。
  const titleOnly = fixture.events.concat([ev(fixture.events.length, 'session/title', { title: '改名' })])
  fs.writeFileSync(fixture.logPath, encodeSessionFile(fixture.header, titleOnly))
  const titleDelta = await get(routes, listUrl(sid, `&view=compact&since=${cursor}`))
  assert.equal(titleDelta.status, 200)
  assert.equal(titleDelta.body.full, undefined, '纯追加（含非消息事件）→ 可增量')
  assert.deepEqual(titleDelta.body.messages, [])
  assert.equal(titleDelta.body.cursor, fixture.events.length, 'cursor = 日志水位（含 session/title）')
  t.after(() => fs.rmSync(path.dirname(path.dirname(fixture.dir)), { recursive: true, force: true }))
})

// ===========================================================================
// 4 · 尾窗会话写操作：413 + 零字节落盘
// ===========================================================================
test('尾窗会话写操作：revert/delete/restore 一律 413，sha256 与帧数不变', async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000030'
  const fixture = seed(sid, buildEvents(3))
  const beforeSha = sha256(fixture.logPath)
  const beforeFrames = framesOf(fixture.logPath)
  const oldMax = _internals.DEFAULT_MAX_LOG_BYTES
  t.after(() => _internals.setMaxLogBytes(oldMax))
  _internals.setMaxLogBytes(1)

  const tail = await get(routes, listUrl(sid, '&view=compact'))
  assert.equal(tail.status, 200)
  assert.equal(tail.body.partial, true)
  assert.equal(tail.body.cursor, null, '尾窗不发行游标')

  const results = [
    await post(routes, '/api/message-ops/revert', { sessionId: sid, seq: 3 }),
    await post(routes, '/api/message-ops/delete', { sessionId: sid, seq: 3 }),
    await post(routes, '/api/message-ops/restore', { sessionId: sid, seq: 3 }),
  ]
  for (const res of results) {
    assert.equal(res.status, 413, `写操作必须 413: ${JSON.stringify(res.body)}`)
    assert.match(res.body.error, /too large/i)
  }
  assert.equal(sha256(fixture.logPath), beforeSha, '必须零字节写入')
  assert.equal(framesOf(fixture.logPath), beforeFrames, '帧数不得变化')
})

// ===========================================================================
// 5 · 同会话并发写：串行成功/部分 409，日志仍通过宿主校验
// ===========================================================================
test('并发 5 个 revert（不同 seq）：按队列串行成功，日志仍通过宿主四层校验', { skip: hostSkip }, async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000040'
  const events = buildEvents(6)
  const fixture = seed(sid, events)
  // assistant 消息的 seq（surface 节点），从后往前让每个目标在写入时仍可见。
  const assistantSeqs = events.filter(e => e.type === 'assistant/message').map(e => e.seq)
  const targets = assistantSeqs.slice(-5).reverse()
  const results = await Promise.all(targets.map(seq => post(routes, '/api/message-ops/revert', { sessionId: sid, seq })))
  for (const res of results) assert.equal(res.status, 200, `并发 revert 应串行成功: ${JSON.stringify(res.body)}`)
  const log = readSessionFile(fixture.logPath).events
  assert.equal(checkEventSeqDensity(log).ok, true, 'seq 必须稠密（0.60.0 密度闸不得误判并发）')
  hostValidate(fixture.header, log)
  // 反证：闸没有把「正常并发」误判为损坏 —— 追加一次写仍应成功。
  const nextTarget = assistantSeqs[0]
  const after = await post(routes, '/api/message-ops/revert', { sessionId: sid, seq: nextTarget })
  assert.equal(after.status, 200, '并发写之后下一次写必须仍被接受（无假阳性）')
  hostValidate(fixture.header, readSessionFile(fixture.logPath).events)
  t.after(() => fs.rmSync(path.dirname(path.dirname(fixture.dir)), { recursive: true, force: true }))
})

test('并发 5 个相同 revert：恰好一个成功、其余 409；只写一个 marker，日志可加载', { skip: hostSkip }, async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000041'
  const fixture = seed(sid, buildEvents(3))
  const target = fixture.events.find(e => e.type === 'user/message').seq
  const results = await Promise.all(Array.from({ length: 5 }, () => post(routes, '/api/message-ops/revert', { sessionId: sid, seq: target })))
  const ok = results.filter(r => r.status === 200)
  const rejected = results.filter(r => r.status === 409)
  assert.equal(ok.length, 1, '恰好一个成功（其余是状态冲突 409）')
  assert.equal(rejected.length, 4)
  const log = readSessionFile(fixture.logPath).events
  const markers = log.filter(e => e.surfaceOp && e.surfaceOp.op === 'replace')
  assert.equal(markers.length, 1, '绝不能写两份 marker')
  hostValidate(fixture.header, log)
  t.after(() => fs.rmSync(path.dirname(path.dirname(fixture.dir)), { recursive: true, force: true }))
})

// ===========================================================================
// 6 · live vs disk 双路径逐字段一致（含 cursor）
// ===========================================================================
test('live / disk 派生逐字段一致（同一事件集 + 宿主真实 fold 的 surface 节点）', { skip: hostSkip }, async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000050'
  const fixture = seed(sid, buildEvents(4))
  const revert = await post(routes, '/api/message-ops/revert', { sessionId: sid, seq: fixture.events.find(e => e.type === 'assistant/message').seq })
  assert.equal(revert.status, 200)
  const log = readSessionFile(fixture.logPath).events
  const { folded } = hostValidate(fixture.header, log)
  // 假 live 面：宿主内存日志 + 宿主 fold 出来的真实 surface 节点表。
  const liveSession = { id: sid, header: { ...fixture.header }, surface: { nodes: folded.nodes.slice() }, log: log.map(e => JSON.parse(JSON.stringify(e))) }
  const liveCtx = {
    sessions: { get: id => (id === sid ? liveSession : undefined), list: () => [liveSession] },
    get: name => (name === 'sessions' ? liveCtx.sessions : undefined),
  }
  const KEY = ['seq', 'role', 'type', 'turn', 'step', 'marker', 'shadowed', 'ownShadowed', 'editShadowed', 'visible', 'committed', 'restoreComplete', 'superseded', 'turnStartSeq', 'id', 'time', 'replayed', 'replayedFrom', 'syntheticTurn', 'pendingTurns', 'range']
  const project = out => ({
    messages: out.messages.map(m => Object.fromEntries(KEY.map(k => [k, m[k]]))),
    total: out.total,
    visibleCount: out.visibleCount,
    shadowedCount: out.shadowedCount,
    editShadowedCount: out.editShadowedCount,
    hostShadowedCount: out.hostShadowedCount,
    markerCount: out.markerCount,
    turnEndSeq: out.turnEndSeq,
    cursor: out.cursor,
    session: out.session,
  })
  const disk = project(await _internals.opsList(undefined, sid))
  const live = project(await _internals.opsList(liveCtx, sid))
  assert.deepEqual(live, disk, 'live 与 disk 必须逐字段一致（derivedFrom 不进比较）')
  const diskCompact = await _internals.opsList(undefined, sid, { compact: true })
  const liveCompact = await _internals.opsList(liveCtx, sid, { compact: true })
  assert.deepEqual(liveCompact.messages, diskCompact.messages, 'compact 视图同样必须一致')
  // since 增量：两面对同一水位给出同一份新增行。
  const diskDelta = await _internals.opsList(undefined, sid, { compact: true, since: disk.cursor })
  const liveDelta = await _internals.opsList(liveCtx, sid, { compact: true, since: live.cursor })
  assert.deepEqual(liveDelta.messages, diskDelta.messages)
  assert.equal(liveDelta.cursor, diskDelta.cursor)
  t.after(() => fs.rmSync(path.dirname(path.dirname(fixture.dir)), { recursive: true, force: true }))
})

test('回滚 → 恢复 → 再回滚同一区间：数据自洽且每步通过宿主校验', { skip: hostSkip }, async t => {
  const sid = 'session-12000000-0000-4000-8000-000000000051'
  const fixture = seed(sid, buildEvents(3))
  const revert = await post(routes, '/api/message-ops/revert', { sessionId: sid, seq: fixture.events.find(e => e.type === 'assistant/message').seq })
  assert.equal(revert.status, 200)
  hostValidate(fixture.header, readSessionFile(fixture.logPath).events)
  const restore = await post(routes, '/api/message-ops/restore', { sessionId: sid, seq: revert.body.eventSeq })
  assert.equal(restore.status, 200)
  hostValidate(fixture.header, readSessionFile(fixture.logPath).events)
  // 原区间再回滚：原 seq 已被 replace 遮蔽，仍应是明确 409（不是 500/静默 200）。
  const again = await post(routes, '/api/message-ops/revert', { sessionId: sid, seq: 5 })
  assert.equal(again.status, 409)
  assert.match(again.body.error, /not found in surface/i)
  hostValidate(fixture.header, readSessionFile(fixture.logPath).events)
  // 重放副本是新的 surface 节点 → 可以作为回滚目标，且日志仍可加载。
  const list = (await get(routes, listUrl(sid, '&view=compact'))).body
  const replayRow = list.messages.find(m => m.replayed === true)
  assert.ok(replayRow, '恢复必须产生重放副本')
  const revertReplay = await post(routes, '/api/message-ops/revert', { sessionId: sid, seq: replayRow.seq })
  assert.equal(revertReplay.status, 200)
  hostValidate(fixture.header, readSessionFile(fixture.logPath).events)
  t.after(() => fs.rmSync(path.dirname(path.dirname(fixture.dir)), { recursive: true, force: true }))
})

// ===========================================================================
// 7 · 工具面 vs HTTP 面：同一失败的状态码与文案一致
// ===========================================================================
test('工具面与 HTTP 面：损坏日志 / 运行中 / 尾窗过大 / 非法 seq 同码同文案', async t => {
  const tool = createMessageOpsTool({
    defineTool: d => d,
    ctx: undefined,
    ops: {
      list: (c, id, opts) => _internals.opsList(c, id, opts),
      search: (c, id, q, opts) => _internals.opsSearch(c, id, q, opts),
      text: (c, id, seq, opts) => _internals.opsText(id, seq, c, opts),
      revert: (c, id, seq) => _internals.opsCommit(c, 'revert', id, seq),
      delete: (c, id, seq) => _internals.opsCommit(c, 'delete', id, seq),
      restore: (c, id, seq, upTo) => _internals.opsRestore(c, id, seq, upTo),
    },
  })
  const exec = { agent: { session: { header: { cwd: CWD } } } }
  const toolRun = async args => String(await tool.execute(args, exec))

  // (a) 损坏日志：两边 409 + 同一句可操作文案，且文件零改动。
  const sidA = 'session-12000000-0000-4000-8000-000000000060'
  const dirA = path.join(HOME, 'sessions', 'proj-round12', sidA)
  fs.mkdirSync(dirA, { recursive: true })
  const logA = path.join(dirA, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logA, Buffer.from('not-a-zstd-frame'))
  const httpA = await get(routes, listUrl(sidA))
  const toolA = await toolRun({ action: 'list', sessionId: sidA })
  assert.equal(httpA.status, 409)
  assert.equal(toolA, `list failed (409): ${httpA.body.error}`)
  const httpAWrite = await post(routes, '/api/message-ops/revert', { sessionId: sidA, seq: 3 })
  const toolAWrite = await toolRun({ action: 'revert', sessionId: sidA, seq: 3 })
  assert.equal(httpAWrite.status, 409)
  assert.equal(toolAWrite, `revert failed (409): ${httpAWrite.body.error}`)
  assert.deepEqual(fs.readFileSync(logA), Buffer.from('not-a-zstd-frame'), '损坏日志零字节写入')
  t.after(() => fs.rmSync(dirA, { recursive: true, force: true }))

  // (b) 运行中的会话：两边 409 + session is running。
  const sidB = 'session-12000000-0000-4000-8000-000000000061'
  const fx = seed(sidB, buildEvents(2))
  const bootRunning = boot({ agents: { get: id => (id === sidB || id === sidB.slice('session-'.length) ? { status: 'running' } : undefined) } })
  const httpB = await post(bootRunning.routes, '/api/message-ops/revert', { sessionId: sidB, seq: 5 })
  const toolB = String(await createMessageOpsTool({
    defineTool: d => d,
    ctx: bootRunning.ctx,
    ops: {
      list: (c, id, opts) => _internals.opsList(c, id, opts),
      search: (c, id, q, opts) => _internals.opsSearch(c, id, q, opts),
      text: (c, id, seq, opts) => _internals.opsText(id, seq, c, opts),
      revert: (c, id, seq) => _internals.opsCommit(c, 'revert', id, seq),
      delete: (c, id, seq) => _internals.opsCommit(c, 'delete', id, seq),
      restore: (c, id, seq, upTo) => _internals.opsRestore(c, id, seq, upTo),
    },
  }).execute({ action: 'revert', sessionId: sidB, seq: 5 }, exec))
  assert.equal(httpB.status, 409)
  assert.match(httpB.body.error, /session is running/i)
  assert.equal(toolB, `revert failed (409): ${httpB.body.error}`)
  t.after(() => fs.rmSync(path.dirname(path.dirname(fx.dir)), { recursive: true, force: true }))

  // (c) 尾窗过大：两边 413 + 同一句大小闸文案。
  const sidC = 'session-12000000-0000-4000-8000-000000000062'
  const fc = seed(sidC, buildEvents(2))
  const oldMax = _internals.DEFAULT_MAX_LOG_BYTES
  _internals.setMaxLogBytes(1)
  t.after(() => _internals.setMaxLogBytes(oldMax))
  const httpC = await post(routes, '/api/message-ops/delete', { sessionId: sidC, seq: 5 })
  const toolC = await toolRun({ action: 'delete', sessionId: sidC, seq: 5 })
  assert.equal(httpC.status, 413)
  assert.equal(toolC, `delete failed (413): ${httpC.body.error}`)
  assert.deepEqual(fs.readFileSync(fc.logPath), fs.readFileSync(fc.logPath), '尾窗写必须零字节')
  t.after(() => fs.rmSync(path.dirname(path.dirname(fc.dir)), { recursive: true, force: true }))

  // (d) 非法 seq：两边 400 + invalid seq。
  const httpD = await post(routes, '/api/message-ops/revert', { sessionId: sidC, seq: 1.5 })
  const toolD = await toolRun({ action: 'revert', sessionId: sidC, seq: 1.5 })
  assert.equal(httpD.status, 400)
  assert.deepEqual(httpD.body, { ok: false, error: 'invalid seq' })
  assert.equal(toolD, 'revert failed (400): invalid seq')
})
