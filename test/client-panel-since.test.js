/**
 * 0.58.0 · 面板增量读缓存（`GET /messages?since=`）的**真执行**用例。
 *
 * 用 `test/_render.js` 的极小 hooks 运行时真跑 `message-ops-dialog`，假 fetch 记录
 * 每次请求的 URL 并回放协议响应（不锁源码形状）：
 *  1. 第二次打开同一会话必须带 `since=<cursor>`，且不再拉全量；
 *  2. 增量 append：旧行 + 新行 = 完整行表；
 *  3. `full:true`：整表替换（不是叠加）；
 *  4. 400 `invalid since`：降级为**一次**不带 since 的全量（不循环）；
 *  5. 关闭再打开（会话未变）：只发 1 发增量、0 行新增，面板行仍是全量；
 *  6. 服务端不发行游标（`cursor:null`，尾窗只读降级）：下一次仍全量、不带 since；
 *  7. `total` 对不上（合并后行数失配）：一次全量兜底，绝不停在半新半旧的行集上。
 */
import test, { after as afterAll, before } from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

let fileTimers = null
before(() => {
  fileTimers = quarantineTimers()
})
afterAll(() => {
  fileTimers.restore()
})

const src = readSource()
const SID = 'session-58585858-1111-4222-8333-444455556666'
const OPEN_EVENT = 'dsh-message-ops:open'
const PANEL_ID = 'message-ops-dialog'

const row = (seq, role, snippet, extra = {}) => ({
  seq,
  role,
  snippet,
  time: 1790000000000 + seq,
  visible: true,
  shadowed: false,
  marker: false,
  range: null,
  id: 'm' + seq,
  turnStartSeq: null,
  restoreComplete: false,
  committed: false,
  superseded: false,
  replayed: false,
  replayedFrom: null,
  ...extra,
})

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

/** 面板行（虚拟列表的每行 id 形如 `mops-opt-<seq>`）。 */
const panelRowSeqs = h =>
  h
    .findAll(n => n.props && /^mops-opt-/.test(String(n.props.id || '')))
    .map(n => Number(String(n.props.id).slice('mops-opt-'.length)))
    .sort((a, b) => a - b)

function pressWindowKey(h, key) {
  const ev = { key, prevented: false, stopped: false, preventDefault() { this.prevented = true }, stopPropagation() { this.stopped = true } }
  for (const fn of h.g.window._listeners.get('keydown') || []) fn(ev)
  return ev
}

const openPanel = (h, sid = SID) =>
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: sid, title: '增量会话' } }))

/**
 * 可编排的假后端：维护「服务端当前行表 + cursor」，按 URL 里的 since 决定
 * 回全量还是增量，并记录每次请求（`calls`）。
 * @param {{rows:Array, cursor:number}} init 初始状态
 * @returns {{fetch:Function, calls:Array, state:object, script:object}}
 */
function backend(init) {
  const state = { rows: init.rows.slice(), cursor: init.cursor, mode: 'auto', forceTotal: null, overrideDelta: null, forceFull: false }
  const calls = []
  const fetchImpl = async url => {
    const u = String(url)
    calls.push(u)
    const since = new URL('http://x' + u).searchParams.get('since')
    const full = since === null || state.mode === 'always-full' || state.forceFull === true
    const body = {
      ok: true,
      session: { id: SID, title: '增量会话', confirmTitle: '增量会话' },
      running: false,
      total: Number.isSafeInteger(state.forceTotal) ? state.forceTotal : state.rows.length,
      cursor: state.cursor,
    }
    if (full) {
      body.full = true
      body.messages = state.rows.slice()
      return res(200, body)
    }
    if (state.mode === 'invalid-since') return res(400, { ok: false, error: 'invalid since' })
    body.messages = Array.isArray(state.overrideDelta) ? state.overrideDelta.slice() : state.rows.filter(r => r.seq > Number(since))
    return res(200, body)
  }
  return { fetch: fetchImpl, calls, state }
}

function mount(be) {
  const h = mountClient(src, { fetch: be.fetch })
  h.mount(h.component(PANEL_ID), {})
  return h
}

async function openSettle(h) {
  openPanel(h)
  await h.settle()
  await new Promise(r => setTimeout(r, 20))
  await h.settle()
}

// ---------------------------------------------------------------------------
// 1. 第二次打开带 since；关闭再打开不重复全量
// ---------------------------------------------------------------------------
test('关闭再打开同一会话：第二次带 since=<cursor>，只发增量、面板仍是完整行表', async () => {
  const rows = [row(1, 'user', '问题一'), row(2, 'assistant', '回答一'), row(3, 'user', '问题二'), row(4, 'assistant', '回答二')]
  const be = backend({ rows, cursor: 11 })
  const h = mount(be)
  await openSettle(h)
  assert.deepEqual(panelRowSeqs(h), [1, 2, 3, 4], '首拉全量渲染全部行')
  assert.equal(/since=/.test(be.calls[0]), false, '第一次打开不得带 since')

  pressWindowKey(h, 'Escape')
  await h.settle()
  await openSettle(h)

  const messagesCalls = be.calls.filter(u => u.startsWith('/api/message-ops/messages'))
  assert.equal(messagesCalls.length, 2, `两次打开只允许两发 /messages（实际 ${messagesCalls.length}）`)
  assert.match(messagesCalls[1], /[?&]since=11(&|$)/, '第二次打开必须带 since=<cursor>')
  assert.deepEqual(panelRowSeqs(h), [1, 2, 3, 4], '无新增时面板行必须仍是完整行表（增量 0 行不能清空列表）')
  h.dispose()
})

// ---------------------------------------------------------------------------
// 2. 增量 append
// ---------------------------------------------------------------------------
test('宿主写入新消息后打开：增量行 append 到旧行之后（不重复、不乱序）', async () => {
  const rows = [row(1, 'user', '问题一'), row(2, 'assistant', '回答一')]
  const be = backend({ rows, cursor: 5 })
  const h = mount(be)
  await openSettle(h)
  pressWindowKey(h, 'Escape')
  await h.settle()

  // 宿主写入：服务端多两行、cursor 前进
  be.state.rows.push(row(6, 'user', '新问题'), row(7, 'assistant', '新回答'))
  be.state.cursor = 9
  await openSettle(h)

  const messagesCalls = be.calls.filter(u => u.startsWith('/api/message-ops/messages'))
  assert.equal(messagesCalls.length, 2)
  assert.match(messagesCalls[1], /since=5/)
  assert.deepEqual(panelRowSeqs(h), [1, 2, 6, 7], '旧行 + 新增行按 seq 合并')
  h.dispose()
})

// ---------------------------------------------------------------------------
// 3. full:true 整表替换
// ---------------------------------------------------------------------------
test('服务端回 full:true（非追加变更）：整表替换，旧行不得残留（不额外多发请求）', async () => {
  const rows = [row(1, 'user', '旧问题一'), row(2, 'assistant', '旧回答一'), row(3, 'user', '旧问题二')]
  const be = backend({ rows, cursor: 5 })
  const h = mount(be)
  await openSettle(h)
  // 越过 fetchMessagesJson 的 1s 读合并窗：让第二发一定是真网络，请求数才有判别力
  await new Promise(r => setTimeout(r, 1100))
  pressWindowKey(h, 'Escape')
  await h.settle()

  // 重写后的新一代行表：**行数变少**（seq 3 没了）。整表替换 → [1,2]；若错当增量叠加 → [1,2,3]
  be.state.rows = [row(1, 'user', '重写后的问题'), row(2, 'assistant', '重写后的回答')]
  be.state.cursor = 2
  // 服务端契约：游标不可验证（日志被重写/截断）→ full:true
  be.state.forceFull = true
  await openSettle(h)

  const messagesCalls = be.calls.filter(u => u.startsWith('/api/message-ops/messages'))
  assert.equal(messagesCalls.length, 2, `full:true 必须就地替换，不得再补一发全量（实际 ${messagesCalls.length} 发）`)
  assert.deepEqual(panelRowSeqs(h), [1, 2], 'full:true 必须是替换语义（旧行 seq 3 不得残留）')
  assert.match(h.text(), /重写后的问题/, '渲染的必须是新一代内容')
  h.dispose()
})

// ---------------------------------------------------------------------------
// 4. 400 回退全量（一次，不循环）
// ---------------------------------------------------------------------------
test('增量请求 400 invalid since：丢掉游标后重试一次全量，成功即停（不循环）', async () => {
  const rows = [row(1, 'user', '问题一'), row(2, 'assistant', '回答一')]
  const be = backend({ rows, cursor: 5 })
  const h = mount(be)
  await openSettle(h)
  pressWindowKey(h, 'Escape')
  await h.settle()

  be.state.mode = 'invalid-since'
  await openSettle(h)
  const messagesCalls = be.calls.filter(u => u.startsWith('/api/message-ops/messages'))
  assert.equal(messagesCalls.length, 3, `首拉全量 + 400 增量 + 一次全量重试 = 3 发（实际 ${messagesCalls.length}）`)
  assert.match(messagesCalls[1], /since=5/)
  assert.equal(/since=/.test(messagesCalls[2]), false, '重试必须是不带 since 的全量')
  assert.deepEqual(panelRowSeqs(h), [1, 2], '降级后仍要渲染完整行表')
  h.dispose()
})

// ---------------------------------------------------------------------------
// 5. cursor:null（尾窗只读降级）→ 不缓存游标
// ---------------------------------------------------------------------------
test('服务端 cursor:null（只读尾窗）：不缓存游标，下一次仍全量且不带 since', async () => {
  const rows = [row(100, 'user', '窗口内问题'), row(101, 'assistant', '窗口内回答')]
  const be = backend({ rows, cursor: 101 })
  be.state.mode = 'always-full'
  be.state.cursor = null // 尾窗：不可续传
  const h = mount(be)
  await openSettle(h)
  // 越过 fetchMessagesJson 的 1s 读合并窗，保证第二次打开是**真网络**请求
  await new Promise(r => setTimeout(r, 1100))
  pressWindowKey(h, 'Escape')
  await h.settle()
  await openSettle(h)

  const messagesCalls = be.calls.filter(u => u.startsWith('/api/message-ops/messages'))
  assert.equal(messagesCalls.length, 2, 'cursor:null 时两次打开都必须全量')
  assert.equal(/since=/.test(messagesCalls[1]), false, '不得把 null 游标写成 since')
  assert.deepEqual(panelRowSeqs(h), [100, 101])
  h.dispose()
})

// ---------------------------------------------------------------------------
// 6. total 失配 → 一次全量兜底
// ---------------------------------------------------------------------------
test('合并后行数与 total 不符（游标对不上）：一次全量兜底，不停在半新半旧的行集上', async () => {
  const rows = [row(1, 'user', '问题一'), row(2, 'assistant', '回答一')]
  const be = backend({ rows, cursor: 5 })
  const h = mount(be)
  await openSettle(h)
  pressWindowKey(h, 'Escape')
  await h.settle()

  // 服务端说「一共 4 行」，但增量只给 1 行、旧缓存 2 行 → 合并 3 ≠ 4 → 视为失配
  be.state.rows = [row(1, 'user', '问题一'), row(2, 'assistant', '回答一'), row(6, 'user', '新增'), row(7, 'assistant', '新增答')]
  be.state.cursor = 9
  be.state.forceTotal = 4
  // 让这一发增量只回 1 行（少一行）以制造失配：2 旧行 + 1 新行 = 3 ≠ total 4
  be.state.overrideDelta = [row(6, 'user', '新增')]
  await openSettle(h)
  const messagesCalls = be.calls.filter(u => u.startsWith('/api/message-ops/messages'))
  assert.equal(messagesCalls.length, 3, `首拉 + 失配增量 + 一次全量 = 3 发（实际 ${messagesCalls.length}）`)
  assert.equal(/since=/.test(messagesCalls[2]), false, '失配后的兜底必须是不带 since 的全量')
  assert.deepEqual(panelRowSeqs(h), [1, 2, 6, 7], '兜底全量必须完整渲染')
  h.dispose()
})
