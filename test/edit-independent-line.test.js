/**
 * 独立「编辑」线（edit）服务端契约测试。
 *
 * 编辑与回撤/删除共享同一套 surface replace 规划，但写出的事件身份不同：
 *   - revert/delete：data.opsMarker = 'message-ops/v1'，正文前缀 [消息回滚]/[消息删除]
 *   - edit：data.opsMarker = 'message-ops/edit/v1'，正文前缀 [消息编辑]
 *
 * 本文件锁住：
 *   1. edit marker 的事件身份、opsMarker、text、空 content（宿主 P0：不得进 message.content）；
 *   2. POST /api/message-ops/edit（磁盘路径）的响应字段与落盘事件；
 *   3. /messages 全量 + compact 每行 editShadowed / editMarker 与
 *      shadowedCount（只算回撤口径）/ editShadowedCount（edit 口径）分离；
 *   4. /restore 对 edit marker 409 且零写入；edit marker 不进入 activeMarkers 判据；
 *   5. computeEditShadowed / computeShadowed 的凭据、pair、反向、MAX_SPAN 边界；
 *   6. 混合日志（revert + restore copy + edit）旧回撤行为不变；
 *   7. 含 edit marker 的全量派生与增量派生逐字段一致，以及 edit 增量分支 fail-loud。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-edit-line-')
process.env.DSH_HOME = HOME

const {
  encodeSessionFile,
  readSessionFile,
  listMessages,
  markCommitted,
  computeShadowed,
  computeEditShadowed,
  looksLikeOwnMarker,
  looksLikeEditMarker,
  isSessionId: _isSessionId,
  EDIT_MARKER_PREFIX,
  EDIT_OPS_MARKER,
  MARKER_TEXT_PREFIXES,
} = await import('../src/session-file.js')
const {
  OpsError,
  buildMarkerEvent,
  buildRestoreNoticeEvent,
  applySurfaceReplace,
  isMarkerEvent,
  isOwnMarkerEvent,
  planRestore,
  planNoticeWindow,
  planRevert,
  planRevertFromEvents,
  restoreProgress,
  nextSeqFrom,
} = await import('../src/ops-core.js')
const {
  commitNoticeText,
  buildCommitScript,
  buildRestoreScript,
  materializeDisk,
  applyScriptLive,
} = await import('../src/ops-write.js')
const { apply, _internals } = await import('../src/index.js')
const { applyDerivedBatch, NotIncrementalError } = await import('../src/derived-incremental.js')

const BASE = 1790000000000
const MODEL = { kind: 'model', provider: 'edit-test', model: 'edit-test' }
const CWD = '/tmp/edit-independent-line'
const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })

/** 真实 v4 会话：system 头是第一个 surface 事件，N 个完整 turn。 */
function buildEvents(turns = 4) {
  const events = []
  let seq = 0
  const push = (type, data, extra) => events.push(ev(seq++, type, data, extra))
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push(
    'system/message',
    {
      turn: 1,
      step: 1,
      message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'You are a helpful assistant.' }] },
    },
    { surfaceOp: 'append' },
  )
  for (let turn = 1; turn <= turns; turn += 1) {
    push('user/message', { id: 'u' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问' + turn }] }, { surfaceOp: 'append' })
    push(
      'assistant/message',
      {
        turn,
        step: 1,
        stream: [],
        message: { id: 'a' + turn, role: 'assistant', source: MODEL, content: [{ type: 'text', text: '答' + turn }] },
      },
      { surfaceOp: 'append' },
    )
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
    if (turn < turns) {
      push('turn/start', { turn: turn + 1 })
      push('step/start', { turn: turn + 1, step: 1 })
    }
  }
  return events
}

const headerOf = (sid, extra = {}) => ({
  type: 'session',
  version: 4,
  id: sid,
  createdAt: 1,
  cwd: CWD,
  isSeeded: false,
  delegationDepth: 0,
  ...extra,
})

function seed(sid, events = buildEvents(4)) {
  const dir = path.join(HOME, 'sessions', 'proj-edit', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const header = headerOf(sid)
  fs.writeFileSync(logPath, encodeSessionFile(header, events))
  return { dir, logPath, events, header }
}

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

/** 假 webServer + 假 ctx：捕获 apply() 注册的真实路由 handler。 */
function boot() {
  const routes = new Map()
  const host = { register: spec => (routes.set(spec.path, spec.handler), () => {}) }
  const services = {
    webServer: host,
    connection: { requestRejection: () => false },
    sessions: { get: () => undefined, flush: async () => {} },
    agents: { get: () => undefined },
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

const { routes } = boot()

/** surface 消息节点：system 2 + 每轮 user/assistant。turn2 用户从 seq 9 开始。 */
const SURFACE_NODES = [2, 3, 4, 9, 10, 15, 16, 21, 22]

// ---------------------------------------------------------------------------
// 1 · 身份与事件形状
// ---------------------------------------------------------------------------
test('edit marker 身份：opsMarker/text/content 独立于回撤身份，looksLikeOwnMarker 仍只认回撤删除', () => {
  assert.equal(EDIT_MARKER_PREFIX, '[消息编辑]')
  assert.equal(EDIT_OPS_MARKER, 'message-ops/edit/v1')
  assert.equal(MARKER_TEXT_PREFIXES.includes(EDIT_MARKER_PREFIX), false, 'edit 前缀不得混入回撤/删除前缀')

  const marker = buildMarkerEvent({
    seq: 20,
    time: 123,
    turnStep: { turn: 2, step: 1 },
    text: `${EDIT_MARKER_PREFIX} 已编辑 seq 3（含）之后的 2 个节点`,
    startSeq: 3,
    endSeq: 4,
    shadowedSeqs: [3, 4],
    opsMarker: EDIT_OPS_MARKER,
  })
  assert.equal(marker.type, 'system/message')
  assert.equal(marker.data.opsMarker, 'message-ops/edit/v1')
  assert.equal(marker.data.text, '[消息编辑] 已编辑 seq 3（含）之后的 2 个节点')
  assert.deepEqual(marker.data.message.content, [], '宿主 P0：marker 正文不得进 message.content')
  assert.equal(marker.data.message.source.kind, 'system-prompt')
  assert.deepEqual(marker.sourceEventSeqs, [3, 4])
  assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: 3, endSeq: 4 })
  assert.equal(looksLikeEditMarker(marker), true)
  assert.equal(looksLikeOwnMarker(marker), false, 'edit marker 绝不能被判成回撤/删除 marker')
  assert.equal(isMarkerEvent(marker), true)
  assert.equal(isOwnMarkerEvent(marker), false, 'isOwnMarkerEvent 只认回撤/删除身份')
  assert.equal(restoreProgress([marker], marker.seq), null, 'edit marker 不得活跃于回撤恢复进度')

  // 旧前缀身份（无 opsMarker 的历史形态）
  const legacyEdit = { type: 'system/message', seq: 21, data: { text: '[消息编辑] 旧形态' } }
  assert.equal(looksLikeEditMarker(legacyEdit), true)
  assert.equal(looksLikeOwnMarker(legacyEdit), false)

  // 默认 buildMarkerEvent / applySurfaceReplace 仍写回撤身份（旧行为不回归）
  const own = buildMarkerEvent({
    seq: 22,
    time: 124,
    turnStep: { turn: 2, step: 1 },
    text: '[消息回滚] 已回滚到 seq 3（含）之后的 2 个节点',
    startSeq: 3,
    endSeq: 4,
    shadowedSeqs: [3, 4],
  })
  assert.equal(own.data.opsMarker, 'message-ops/v1')
  assert.equal(looksLikeOwnMarker(own), true)
  assert.equal(looksLikeEditMarker(own), false)

  const appended = []
  const fakeSession = {
    append(type, data, opts) {
      const event = { type, seq: appended.length + 1, time: 1, data, ...(opts || {}) }
      appended.push(event)
      return event
    },
  }
  applySurfaceReplace(fakeSession, 3, 4, [3, 4], '[消息编辑] x', { turn: 2, step: 1 }, EDIT_OPS_MARKER)
  applySurfaceReplace(fakeSession, 3, 4, [3, 4], '[消息回滚] x', { turn: 2, step: 1 })
  assert.equal(appended[0].data.opsMarker, 'message-ops/edit/v1')
  assert.equal(appended[1].data.opsMarker, 'message-ops/v1')
  assert.deepEqual(appended[0].data.message.content, [])
})

test('ops-write：edit 文案/脚本/物化/落地都携带独立 opsMarker，restore 脚本不受影响', () => {
  const win = { synthetic: true, turn: 2, step: 1 }
  const plan = { startSeq: 3, endSeq: 4, shadowedSeqs: [3, 4] }
  assert.equal(commitNoticeText('edit', 3, plan), '[消息编辑] 已编辑 seq 3（含）之后的 2 个节点')
  assert.equal(commitNoticeText('revert', 3, plan), '[消息回滚] 已回滚到 seq 3（含）之后的 2 个节点')
  assert.equal(commitNoticeText('delete', 3, plan), '[消息删除] 已遮蔽 seq 3')

  const editScript = buildCommitScript({ mode: 'edit', seq: 3, win, plan })
  assert.equal(editScript.opsMarker, 'message-ops/edit/v1')
  assert.equal(editScript.text, '[消息编辑] 已编辑 seq 3（含）之后的 2 个节点')
  const revertScript = buildCommitScript({ mode: 'revert', seq: 3, win, plan })
  assert.equal(revertScript.opsMarker, 'message-ops/v1')
  assert.equal(buildCommitScript({ mode: 'delete', seq: 3, win, plan }).opsMarker, 'message-ops/v1')

  const materialized = materializeDisk(editScript, { startSeq: 5, baseTime: BASE + 1000, version: 4 })
  const diskMarker = materialized.batch.find(e => e.seq === materialized.markerSeq)
  assert.equal(diskMarker.data.opsMarker, 'message-ops/edit/v1')
  assert.equal(diskMarker.data.text, '[消息编辑] 已编辑 seq 3（含）之后的 2 个节点')
  assert.deepEqual(diskMarker.data.message.content, [])

  const appended = []
  const fakeSession = {
    append(type, data, opts) {
      const event = { type, seq: appended.length + 1, time: 1, data, ...(opts || {}) }
      appended.push(event)
      return event
    },
  }
  applyScriptLive(fakeSession, editScript, {})
  const liveMarker = appended.find(e => e.type === 'system/message' && e.surfaceOp && e.surfaceOp.op === 'replace')
  assert.equal(liveMarker.data.opsMarker, 'message-ops/edit/v1')
  assert.equal(liveMarker.data.text, '[消息编辑] 已编辑 seq 3（含）之后的 2 个节点')
  assert.deepEqual(liveMarker.data.message.content, [])

  // restore 脚本没有 opsMarker，物化出的 notice 不受 edit 影响
  const restorePlan = {
    restoreSeq: 20,
    startSeq: 3,
    endSeq: 4,
    upToSeq: 4,
    replayable: [{ seq: 3, type: 'user/message', role: 'user', text: '问', source: { kind: 'user' } }],
    skipped: 0,
    pendingTurnsAfterCap: 0,
    turnStep: { turn: 2, step: 1 },
  }
  const restoreScript = buildRestoreScript({ win, plan: restorePlan })
  assert.equal(restoreScript.opsMarker, undefined)
  assert.equal(JSON.stringify(restoreScript).includes('message-ops/edit/v1'), false)
})

test('listMessages：edit marker 行带 editMarker:true 且 marker:false/range:null，普通行不加 editMarker 键', () => {
  const normal = ev(3, 'user/message', { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] }, { surfaceOp: 'append' })
  const own = buildMarkerEvent({
    seq: 10,
    time: 1,
    turnStep: { turn: 2, step: 1 },
    text: '[消息回滚] 已回滚到 seq 3（含）之后的 1 个节点',
    startSeq: 3,
    endSeq: 3,
    shadowedSeqs: [3],
  })
  const edit = buildMarkerEvent({
    seq: 11,
    time: 2,
    turnStep: { turn: 2, step: 1 },
    text: '[消息编辑] 已编辑 seq 3（含）之后的 1 个节点',
    startSeq: 3,
    endSeq: 3,
    shadowedSeqs: [3],
    opsMarker: EDIT_OPS_MARKER,
  })
  const messages = markCommitted(listMessages([normal, own, edit]))
  const normalRow = messages.find(m => m.seq === normal.seq)
  const ownRow = messages.find(m => m.seq === own.seq)
  const editRow = messages.find(m => m.seq === edit.seq)
  assert.equal(Object.hasOwn(normalRow, 'editMarker'), false, '非 edit 行不得新增 editMarker:false 键（保持旧行形状）')
  assert.equal(ownRow.marker, true)
  assert.equal(Object.hasOwn(ownRow, 'editMarker'), false)
  assert.equal(editRow.marker, false, 'edit marker 不得被当成回撤 marker')
  assert.equal(editRow.editMarker, true)
  assert.equal(editRow.range, null, 'edit marker 的 range 不得进入回撤逻辑')
  assert.equal(Object.hasOwn(editRow, 'committed'), false, 'markCommitted 不得给 edit marker 打 committed')
})

// ---------------------------------------------------------------------------
// 2 · 独立 edit 提交（HTTP 磁盘路径）+ /messages 投影
// ---------------------------------------------------------------------------
test('POST /edit 磁盘提交：响应同构、事件为 edit 身份，/messages 区分 editShadowed 与 shadowedCount', async t => {
  const sid = 'session-70000000-0000-4000-8000-000000000001'
  const fixture = seed(sid)
  t.after(() => fs.rmSync(path.dirname(path.dirname(fixture.dir)), { recursive: true, force: true }))

  const target = 9 // turn2 用户消息
  const expected = SURFACE_NODES.slice(SURFACE_NODES.indexOf(target)) // [9,10,15,16,21,22]
  const res = await post(routes, '/api/message-ops/edit', { sessionId: sid, seq: target })
  assert.equal(res.status, 200, `edit 必须成功: ${JSON.stringify(res.body)}`)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.mode, 'edit')
  assert.equal(res.body.seq, target)
  assert.equal(res.body.disk, true, '未加载 live 会话应走磁盘路径')
  assert.equal(res.body.syntheticTurn, true)
  assert.equal(res.body.shadowedCount, expected.length)
  assert.deepEqual(res.body.shadowedSeqs, expected)
  assert.equal(res.body.startSeq, target)
  assert.equal(res.body.endSeq, 22)
  assert.equal(Number.isSafeInteger(res.body.eventSeq), true)
  assert.equal(res.body.cursor, res.body.eventSeq)

  const { events } = readSessionFile(fixture.logPath)
  const marker = events.find(e => e.seq === res.body.eventSeq)
  assert.ok(marker, 'marker 事件必须落盘')
  assert.equal(marker.type, 'system/message')
  assert.equal(marker.data.opsMarker, 'message-ops/edit/v1')
  assert.equal(marker.data.text, `[消息编辑] 已编辑 seq ${target}（含）之后的 ${expected.length} 个节点`)
  assert.deepEqual(marker.data.message.content, [])
  assert.equal(marker.data.message.source.kind, 'system-prompt')
  assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: target, endSeq: 22 })
  assert.deepEqual(marker.sourceEventSeqs, expected)
  assert.equal(events.some(e => e.type === 'turn/start' && e.data && e.data.reason === 'message-ops' && e.seq < marker.seq), true, '合成 turn 窗口不变')

  // 全量视图
  const full = await get(routes, listUrl(sid))
  assert.equal(full.status, 200)
  assert.equal(full.body.shadowedCount, 0, '只有 edit 遮蔽时回撤口径 shadowedCount 必须为 0')
  assert.equal(full.body.editShadowedCount, expected.length)
  assert.equal(full.body.hostShadowedCount, 0, '只有 edit 遮蔽时宿主压缩计数必须为 0')
  assert.equal(full.body.markerCount, 0, 'edit marker 不计入 markerCount')
  assert.equal(typeof full.body.editShadowedCount, 'number')
  for (const m of full.body.messages) {
    assert.equal(typeof m.editShadowed, 'boolean', `seq ${m.seq} 必须有 editShadowed:boolean`)
    assert.equal(typeof m.ownShadowed, 'boolean', `seq ${m.seq} 必须有 ownShadowed:boolean`)
  }
  const markerRow = full.body.messages.find(m => m.seq === res.body.eventSeq)
  assert.equal(markerRow.marker, false)
  assert.equal(markerRow.editMarker, true)
  assert.equal(markerRow.range, null)
  assert.equal(markerRow.editShadowed, false)
  assert.equal(markerRow.ownShadowed, false)
  assert.equal(markerRow.shadowed, false)
  for (const seq of expected) {
    const row = full.body.messages.find(m => m.seq === seq)
    assert.equal(row.shadowed, true, `seq ${seq} 仍必须 hidden（shadowed 语义不变）`)
    assert.equal(row.editShadowed, true, `seq ${seq} 必须标 editShadowed`)
    assert.equal(row.ownShadowed, false, `seq ${seq} 是编辑替换，不得计入回滚/删除口径`)
    assert.equal(row.visible, false)
  }
  for (const seq of SURFACE_NODES.slice(0, SURFACE_NODES.indexOf(target))) {
    const row = full.body.messages.find(m => m.seq === seq)
    assert.equal(row.shadowed, false)
    assert.equal(row.editShadowed, false)
    assert.equal(row.ownShadowed, false)
  }

  // compact 视图
  const compact = await get(routes, listUrl(sid, '&view=compact'))
  assert.equal(compact.status, 200)
  assert.equal(compact.body.shadowedCount, full.body.shadowedCount)
  assert.equal(compact.body.editShadowedCount, full.body.editShadowedCount)
  assert.equal(compact.body.hostShadowedCount, full.body.hostShadowedCount)
  assert.equal(compact.body.messages.length, full.body.messages.length)
  for (const m of compact.body.messages) {
    assert.equal(typeof m.editShadowed, 'boolean')
    assert.equal(typeof m.ownShadowed, 'boolean')
  }
  const cMarker = compact.body.messages.find(m => m.seq === res.body.eventSeq)
  assert.equal(cMarker.marker, false)
  assert.equal(cMarker.editMarker, true)
  const cShadow = compact.body.messages.find(m => m.seq === target)
  assert.equal(cShadow.shadowed, true)
  assert.equal(cShadow.editShadowed, true)
  assert.equal(cShadow.ownShadowed, false)
})

test('POST /edit 目标保护与 running 409 沿用回撤规则', async t => {
  const sid = 'session-70000000-0000-4000-8000-000000000002'
  const fixture = seed(sid)
  t.after(() => fs.rmSync(path.dirname(path.dirname(fixture.dir)), { recursive: true, force: true }))

  // 参数非法
  const bad = await post(routes, '/api/message-ops/edit', { sessionId: sid, seq: '9' })
  assert.equal(bad.status, 400)
  assert.deepEqual(bad.body, { ok: false, error: 'invalid seq' })

  // 头节点（system prompt）不能当目标
  const head = await post(routes, '/api/message-ops/edit', { sessionId: sid, seq: 2 })
  assert.equal(head.status, 409)
  assert.match(head.body.error, /system prompt|node 0/i)

  // edit 之后再 edit 同一 seq：目标已被遮蔽 → 409
  const first = await post(routes, '/api/message-ops/edit', { sessionId: sid, seq: 9 })
  assert.equal(first.status, 200)
  const again = await post(routes, '/api/message-ops/edit', { sessionId: sid, seq: 9 })
  assert.equal(again.status, 409)

  // marker 不能当目标（0.80.2 P2-9：edit marker 按 edit 身份给出不可恢复文案，不再误导「restore it instead」）
  const markerTarget = await post(routes, '/api/message-ops/edit', { sessionId: sid, seq: first.body.eventSeq })
  assert.equal(markerTarget.status, 409)
  assert.match(markerTarget.body.error, /edit marker/i)
  assert.match(markerTarget.body.error, /not a message/i)
  assert.doesNotMatch(markerTarget.body.error, /restore it instead/i)
})

// ---------------------------------------------------------------------------
// 3 · /restore 对 edit marker 409；混合日志旧回撤行为不变
// ---------------------------------------------------------------------------
test('/restore 对 edit marker 返回 409 且零字节写入（不重放/不破坏）', async t => {
  const sid = 'session-70000000-0000-4000-8000-000000000003'
  const fixture = seed(sid)
  t.after(() => fs.rmSync(path.dirname(path.dirname(fixture.dir)), { recursive: true, force: true }))

  const edit = await post(routes, '/api/message-ops/edit', { sessionId: sid, seq: 9 })
  assert.equal(edit.status, 200)
  const before = sha256(fixture.logPath)
  const beforeEvents = readSessionFile(fixture.logPath).events.length

  const res = await post(routes, '/api/message-ops/restore', { sessionId: sid, seq: edit.body.eventSeq })
  assert.equal(res.status, 409, `edit marker restore 必须 409: ${JSON.stringify(res.body)}`)
  assert.match(res.body.error, /edit marker/i, '文案应指出这是 edit marker')
  assert.match(res.body.error, /not a message-ops revert marker/)

  const discard = await post(routes, '/api/message-ops/restore', { sessionId: sid, seq: edit.body.eventSeq, discard: true })
  assert.equal(discard.status, 409)

  assert.equal(sha256(fixture.logPath), before, '拒绝必须零字节写入')
  assert.equal(readSessionFile(fixture.logPath).events.length, beforeEvents)
})

test('混合日志（revert → restore 副本 → edit）：旧回撤 marker/恢复进度/副本行为不变', async t => {
  const sid = 'session-70000000-0000-4000-8000-000000000004'
  const fixture = seed(sid)
  t.after(() => fs.rmSync(path.dirname(path.dirname(fixture.dir)), { recursive: true, force: true }))

  const expected = [9, 10, 15, 16, 21, 22]
  const revert = await post(routes, '/api/message-ops/revert', { sessionId: sid, seq: 9 })
  assert.equal(revert.status, 200, JSON.stringify(revert.body))
  assert.equal(revert.body.mode, 'revert')
  const markerSeq = revert.body.eventSeq

  // 旧回撤口径：marker 行标记为 marker，被遮蔽行 editShadowed=false，shadowedCount 计数
  const afterRevert = await get(routes, listUrl(sid))
  assert.equal(afterRevert.status, 200)
  const rMarker = afterRevert.body.messages.find(m => m.seq === markerSeq)
  assert.equal(rMarker.marker, true)
  assert.equal(rMarker.editMarker === true, false)
  assert.equal(rMarker.editShadowed, false)
  assert.equal(afterRevert.body.shadowedCount, expected.length)
  assert.equal(afterRevert.body.editShadowedCount, 0)
  assert.equal(afterRevert.body.hostShadowedCount, 0)
  for (const seq of expected) {
    const row = afterRevert.body.messages.find(m => m.seq === seq)
    assert.equal(row.shadowed, true)
    assert.equal(row.editShadowed, false)
    assert.equal(row.ownShadowed, true, '旧回撤 marker 遮蔽的行归回滚/删除口径')
  }

  // 恢复旧回撤：重放副本落盘
  const restored = await post(routes, '/api/message-ops/restore', { sessionId: sid, seq: markerSeq })
  assert.equal(restored.status, 200, JSON.stringify(restored.body))
  assert.equal(restored.body.restoredCount, expected.length)
  const afterRestore = await get(routes, listUrl(sid))
  assert.equal(afterRestore.status, 200)
  const restoredMarker = afterRestore.body.messages.find(m => m.seq === markerSeq)
  assert.equal(restoredMarker.marker, true)
  assert.equal(restoredMarker.restoreComplete, true)
  assert.equal(restoredMarker.editShadowed, false)
  assert.deepEqual(restoredMarker.range, { startSeq: 9, endSeq: 22 })
  const copies = afterRestore.body.messages.filter(m => m.replayed === true)
  assert.equal(copies.length, 3, '每轮 user 输入各有一条 replayed 副本（assistant 副本不带 replayed 标记）')
  for (const copy of copies) {
    assert.equal(copy.shadowed, false)
    assert.equal(copy.editShadowed, false)
    assert.equal(copy.ownShadowed, false)
    assert.equal(copy.visible, true)
  }
  assert.equal(afterRestore.body.shadowedCount, expected.length, '原回撤遮蔽的行仍计入回撤口径')
  assert.equal(afterRestore.body.editShadowedCount, 0)
  assert.equal(afterRestore.body.hostShadowedCount, 0)

  // 再对恢复副本做 edit：edit 只遮蔽副本及其后的 surface 节点，旧回撤 marker 保持原状
  const copyUserTurn3 = copies.find(m => m.type === 'user/message' && m.replayedFrom === 15)
  assert.ok(copyUserTurn3, '应恢复出 turn3 用户副本')
  const edit = await post(routes, '/api/message-ops/edit', { sessionId: sid, seq: copyUserTurn3.seq })
  assert.equal(edit.status, 200, JSON.stringify(edit.body))
  assert.equal(edit.body.mode, 'edit')
  const afterEdit = await get(routes, listUrl(sid))
  assert.equal(afterEdit.status, 200)
  const oldMarker = afterEdit.body.messages.find(m => m.seq === markerSeq)
  assert.equal(oldMarker.marker, true, '旧 revert marker 仍按回撤 marker 呈现')
  assert.equal(oldMarker.restoreComplete, true)
  assert.equal(oldMarker.editShadowed, false)
  assert.deepEqual(oldMarker.range, { startSeq: 9, endSeq: 22 })
  const editMarkerRow = afterEdit.body.messages.find(m => m.seq === edit.body.eventSeq)
  assert.equal(editMarkerRow.marker, false)
  assert.equal(editMarkerRow.editMarker, true)
  // 副本中从 turn3 开始的节点被 edit 遮蔽
  for (const seq of edit.body.shadowedSeqs) {
    const row = afterEdit.body.messages.find(m => m.seq === seq)
    if (!row) continue // 结构性事件不是消息行
    assert.equal(row.shadowed, true)
    assert.equal(row.editShadowed, true)
    assert.equal(row.ownShadowed, false, 'edit 遮蔽优先于回滚口径')
  }
  // 旧回撤原始目标行仍只被旧回撤遮蔽（不在 edit 范围 / 不在副本范围）
  for (const seq of [9, 10]) {
    const row = afterEdit.body.messages.find(m => m.seq === seq)
    assert.equal(row.shadowed, true)
    assert.equal(row.editShadowed, false)
    assert.equal(row.ownShadowed, true)
  }
  assert.ok(afterEdit.body.shadowedCount >= expected.length, '回撤口径仍统计旧回撤遮蔽的原始行')
  assert.ok(afterEdit.body.editShadowedCount >= 1, 'edit 口径统计本次 edit 遮蔽')
})

// ---------------------------------------------------------------------------
// 4 · computeEditShadowed / computeShadowed 边界
// ---------------------------------------------------------------------------
test('computeEditShadowed：正向区间与 computeShadowed 同口径，反向取 sourceEventSeqs，MAX_SPAN 安全', () => {
  const editEv = (seq, surfaceOp, extra = {}) => ({
    type: 'system/message',
    seq,
    time: BASE + seq,
    data: {
      opsMarker: EDIT_OPS_MARKER,
      text: '[消息编辑] 测试',
      turn: 2,
      step: 1,
      message: { role: 'system', source: { kind: 'system-prompt' }, content: [] },
    },
    surfaceOp,
    ...extra,
  })

  // 正向区间按数值展开（与 computeShadowed 同口径，含区间内非 surface 的 tool/call 行）；
  // sourceEventSeqs 在正向区间下不再缩小遮蔽集（旧实现只取凭据，会把 tool/call 误算成已回滚）
  const withSources = editEv(10, { op: 'replace', startSeq: 3, endSeq: 5 }, { sourceEventSeqs: [[3, 5], 7, 10, 12] })
  assert.deepEqual([...computeEditShadowed([withSources])].sort((a, b) => a - b), [3, 4, 5])

  // 缺 sourceEventSeqs：正向数值区间（与 computeShadowed 同风格）
  const numeric = editEv(10, { op: 'replace', startSeq: 4, endSeq: 6 })
  assert.deepEqual([...computeEditShadowed([numeric])].sort((a, b) => a - b), [4, 5, 6])
  assert.deepEqual([...computeShadowed([numeric])].sort((a, b) => a - b), [4, 5, 6], 'computeShadowed 仍覆盖 edit marker（hidden 生效）')

  // 反向区间无凭据：不猜测、不崩溃、空集
  const reverse = editEv(10, { op: 'replace', startSeq: 8, endSeq: 2 })
  assert.equal(computeEditShadowed([reverse]).size, 0)
  // 反向区间有凭据：按凭据取值
  const reverseSrc = editEv(11, { op: 'replace', startSeq: 8, endSeq: 2 }, { sourceEventSeqs: [[3, 4]] })
  assert.deepEqual([...computeEditShadowed([reverseSrc])].sort((a, b) => a - b), [3, 4])

  // 只有 edit marker 贡献 editShadowed；旧回撤 marker 不计入 edit 口径
  const own = {
    type: 'system/message',
    seq: 12,
    time: BASE + 12,
    data: { opsMarker: 'message-ops/v1', text: '[消息回滚] 已回滚', turn: 2, step: 2, message: { role: 'system', content: [] } },
    surfaceOp: { op: 'replace', startSeq: 20, endSeq: 21 },
    sourceEventSeqs: [20, 21],
  }
  assert.equal(computeEditShadowed([own]).size, 0)
  assert.deepEqual([...computeShadowed([own])].sort((a, b) => a - b), [20, 21])

  // MAX_SPAN 护栏：不卡死事件循环，与 computeShadowed 同文案/状态码
  const huge = editEv(2_000_010, { op: 'replace', startSeq: 1, endSeq: 1_000_002 })
  assert.throws(
    () => computeEditShadowed([huge]),
    err => err instanceof OpsError && err.status === 404 && /exceeds MAX_SPAN/.test(err.message),
  )
  assert.throws(
    () => computeShadowed([huge]),
    err => err instanceof OpsError && err.status === 404 && /exceeds MAX_SPAN/.test(err.message),
  )
})

// ---------------------------------------------------------------------------
// 5 · 全量 vs 增量派生（含 edit marker）
// ---------------------------------------------------------------------------
test('增量派生：含 edit marker 的批次与全量派生逐字段一致，且 buildState/apply 对 edit 分支 fail-loud', () => {
  const header = headerOf('session-70000000-0000-4000-8000-000000000005')
  const pre = buildEvents(4)
  const win = planNoticeWindow(pre)
  const plan = planRevertFromEvents(pre, 9)
  const script = buildCommitScript({ mode: 'edit', seq: 9, win, plan })
  const materialized = materializeDisk(script, { startSeq: nextSeqFrom(pre), baseTime: BASE + 5000, version: 4 })
  const marker = materialized.batch.find(e => e.seq === materialized.markerSeq)
  assert.equal(marker.data.opsMarker, EDIT_OPS_MARKER)

  const fullEvents = [...pre, ...materialized.batch]
  const preDerived = _internals.deriveFromEvents(header, pre)
  const fullDerived = _internals.deriveFromEvents(header, fullEvents)
  const texts = _internals.derivedTexts.get(preDerived)
  const inc = applyDerivedBatch(preDerived, materialized.batch, {
    events: pre,
    texts,
    register: (next, map) => _internals.derivedTexts.set(next, map),
  })
  assert.deepEqual(inc, fullDerived, '含 edit marker 的增量派生必须与全量派生完全一致')
  assert.ok(inc.ownShadowed instanceof Set && inc.ownShadowed.size === 0, '仅 edit 遮蔽时 ownShadowed 为空')
  // 正向区间按数值展开（含区间内 tool/call 等非 surface 行），与 computeShadowed 同口径
  assert.deepEqual([...inc.editShadowed].sort((a, b) => a - b), [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22])

  const row = inc.messages.find(m => m.seq === marker.seq)
  assert.equal(row.marker, false)
  assert.equal(row.editMarker, true)
  assert.equal(Object.hasOwn(row, 'restoreComplete'), false, 'edit marker 不得获得回撤 marker 的恢复进度字段')
  assert.equal(Object.hasOwn(row, 'pendingTurns'), false)
  assert.equal(Object.hasOwn(row, 'committed'), false)
  assert.equal(inc.messages.some(m => m.marker === true), false)

  // buildState 校验 derived.editShadowed 与 events 一致：篡改后必须放弃增量
  const badShadow = { ...fullDerived, editShadowed: new Set() }
  const nextSeq = nextSeqFrom(fullEvents)
  const trailing = ev(nextSeq, 'step/end', { turn: 4, step: 1 })
  assert.throws(
    () => applyDerivedBatch(badShadow, [trailing], { events: fullEvents, texts: _internals.derivedTexts.get(fullDerived) }),
    err => err instanceof NotIncrementalError,
    'derived.editShadowed 与事件流不一致时必须 NotIncrementalError',
  )

  // system/message 无 replace 但看起来像 edit marker（opsMarker 或前缀）→ fail-loud
  const noReplace = ev(
    nextSeq,
    'system/message',
    {
      turn: 4,
      step: 1,
      opsMarker: EDIT_OPS_MARKER,
      text: '[消息编辑] 没有 replace',
      message: { id: 'bad-edit', role: 'system', source: { kind: 'system-prompt' }, content: [] },
    },
    { surfaceOp: 'append' },
  )
  assert.throws(
    () => applyDerivedBatch(fullDerived, [noReplace], { events: fullEvents, texts: _internals.derivedTexts.get(fullDerived) }),
    err => err instanceof NotIncrementalError,
    'edit marker 形状缺 surfaceOp 必须放弃增量（不能静默漏掉一次编辑遮蔽）',
  )

  // edit marker replace 自身合法允许进批次（正向对齐已在上方验证）；旧回撤 marker 与 edit marker 混合仍等价
  const mixedWin = planNoticeWindow(fullEvents)
  const mixedPlan = planRevertFromEvents(fullEvents, 3) // 遮蔽 turn1 后的全部（含 edit marker）
  const mixedScript = buildCommitScript({ mode: 'revert', seq: 3, win: mixedWin, plan: mixedPlan })
  const mixedBatch = materializeDisk(mixedScript, { startSeq: nextSeqFrom(fullEvents), baseTime: BASE + 9000, version: 4 }).batch
  const mixedInc = applyDerivedBatch(inc, mixedBatch, {
    texts: _internals.derivedTexts.get(inc),
    register: (next, map) => _internals.derivedTexts.set(next, map),
  })
  const mixedFull = _internals.deriveFromEvents(header, [...fullEvents, ...mixedBatch])
  assert.deepEqual(mixedInc, mixedFull, 'revert 覆盖 edit marker 的混合批次增量结果必须与全量一致')
})
