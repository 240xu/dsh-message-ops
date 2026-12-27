/**
 * 贴条（dock）/ 恢复语义审计（0.50.1 · dock-audit）。
 *
 * 覆盖四组问题（全部真执行，不锁源码文本）：
 *   A. 恢复的幂等与竞态：同一 marker 重复/并发、两个 marker 并发、恢复与回滚并发；
 *   B. `upToSeq` 语义：按轮上限、越界封顶、与 `pendingTurns` 分组的一致性；
 *   C. 恢复后的可见性：`/messages` 的 visible/shadowed 与**生产藏行判据**
 *      （从 client.js 抽 `applySurfaceVisibility` 真执行）一致；
 *   D. 回收站与恢复交叉：删除→回收站→还原后 marker 仍可恢复；purge 后 404；
 *      恢复请求在途遇到 404 时贴条清空（不留死行）。
 *
 * 每条用例都对应一句可证伪的行为契约；失败信息写清「期望 vs 实际」。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-dock-audit-')
const HOME = process.env.DSH_HOME

const { encodeSessionFile, readSessionFile, computeShadowed } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')
const { restoreProgress, pendingRestoreTurns, supersededMarkers } = await import('../src/ops-core.js')
const { deleteSessionToTrash, restoreTrash, purgeTrash, listTrash } = await import('../src/session-trash.js')
const { findHost, loadHostModules } = await import('./_host.js')
const { readSource, blockAt } = await import('./_source.js')
const { mountClient } = await import('./_render.js')
const { quarantineTimers } = await import('./_timers.js')

// ── 宿主校验器（缺失时相关用例 skip，与 host-gate.test.js 同口径）────────────
const HOST_INFO = findHost()
const HOST_PRESENT = !!(HOST_INFO.root && fs.existsSync(`${HOST_INFO.root}/node_modules/@deepseek-ai/dsh-session/lib/index.js`))
const hostSkip = HOST_PRESENT ? false : `host validators not found: ${HOST_INFO.root ?? 'null'} (set DSH_HOST)`
let validateHost = null
if (HOST_PRESENT) {
  const { sessionFormatCatalog, restoreReleasedV4Artifact, assertV4RowAdmission, KNOWN_SESSION_EVENT_TYPES, adoptSessionEvent } = await loadHostModules(HOST_INFO.root)
  validateHost = header => events => {
    for (const row of events) assertV4RowAdmission(row, KNOWN_SESSION_EVENT_TYPES)
    const restore = sessionFormatCatalog.createRestore(header, { recovery: 'strict', validation: 'transformed' })
    for (const row of events) restore.decodeRow(row)
    restoreReleasedV4Artifact(restore.finish(), KNOWN_SESSION_EVENT_TYPES)
    for (const event of events) adoptSessionEvent(event)
  }
}

// ── 夹具 ────────────────────────────────────────────────────────────────────
const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
const user = (seq, text) => ev(seq, 'user/message', { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
const asst = (seq, text, turn, step = 1) =>
  ev(
    seq,
    'assistant/message',
    {
      turn,
      step,
      stream: [],
      message: { id: 'a' + seq, role: 'assistant', source: { kind: 'model', provider: 'audit', model: 'audit' }, content: [{ type: 'text', text }] },
    },
    { surfaceOp: 'append' },
  )

/**
 * 三轮合法会话（每轮 turn/start + step/start + 收尾；首节点是 system/message）。
 * 第一轮 seq 0..6：user 3 / assistant 4；第二轮 7..12：user 9 / assistant 10；
 * 第三轮 13..18：user 15 / assistant 16。
 * @returns {Array} 事件
 */
function threeTurns() {
  const events = []
  events.push(ev(0, 'turn/start', { turn: 1 }), ev(1, 'step/start', { turn: 1, step: 1 }))
  events.push(ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, { surfaceOp: 'append' }))
  events.push(user(3, '问一'), asst(4, '答一', 1), ev(5, 'step/end', { turn: 1, step: 1 }), ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))
  events.push(ev(7, 'turn/start', { turn: 2 }), ev(8, 'step/start', { turn: 2, step: 1 }))
  events.push(user(9, '问二'), asst(10, '答二', 2), ev(11, 'step/end', { turn: 2, step: 1 }), ev(12, 'turn/end', { turn: 2, reason: { kind: 'completed' } }))
  events.push(ev(13, 'turn/start', { turn: 3 }), ev(14, 'step/start', { turn: 3, step: 1 }))
  events.push(user(15, '问三'), asst(16, '答三', 3), ev(17, 'step/end', { turn: 3, step: 1 }), ev(18, 'turn/end', { turn: 3, reason: { kind: 'completed' } }))
  return events
}

/**
 * 只遮蔽 tool/result（不可重放）的会话：marker 的候选集为空。
 * 手写 marker（tool/result 不是 /delete 的合法目标：它不在「消息」集合里）。
 */
function zeroCandidateEvents() {
  const events = []
  events.push(ev(0, 'turn/start', { turn: 1 }), ev(1, 'step/start', { turn: 1, step: 1 }))
  events.push(ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, { surfaceOp: 'append' }))
  events.push(user(3, '问'), ev(4, 'tool/result', { message: { id: 't4', role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'T' }] }, toolCallId: 'c1' }, { surfaceOp: 'append' }))
  events.push(ev(5, 'step/end', { turn: 1, step: 1 }), ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))
  events.push(ev(7, 'turn/start', { turn: 2, reason: 'message-ops' }), ev(8, 'step/start', { turn: 2, step: 1 }))
  events.push(
    ev(
      9,
      'system/message',
      {
        turn: 2,
        step: 1,
        opsMarker: 'message-ops/v1',
        text: '[消息删除] 已遮蔽 seq 4',
        message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      },
      { surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 }, sourceEventSeqs: [4] },
    ),
  )
  events.push(ev(10, 'step/end', { turn: 2, step: 1 }), ev(11, 'turn/end', { turn: 2, reason: { kind: 'completed' } }))
  return events
}

const header = sid => ({ type: 'session', version: 4, id: sid, createdAt: 1, isSeeded: false, cwd: '/tmp/dock-audit', delegationDepth: 0 })
let seqNo = 0

/**
 * 写一份 v4 日志（每个用例独立 project slug + session id，互不影响）。
 * @param {Array} events 事件
 * @param {string} [tag] 会话 id 后缀（默认自增）
 * @returns {{sid:string, dir:string, logPath:string}}
 */
function seed(events, tag) {
  const sid = `session-${String(++seqNo).padStart(8, '0')}-aaaa-4bbb-8ccc-${'0'.repeat(11)}${seqNo % 10}`
  const dir = path.join(HOME, 'sessions', 'proj-' + (tag || 'audit'), sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile(header(sid), events))
  return { sid, dir, logPath }
}

const readEvents = async logPath => (await readSessionFile(logPath)).events
/** marker 事件（自有 replace 标记；notice 带 restoresSeq 不算）。 */
const markerSeqs = events =>
  events.filter(e => e && e.type === 'system/message' && e.data && e.data.opsMarker === 'message-ops/v1' && !Number.isSafeInteger(e.data.restoresSeq)).map(e => e.seq)

/** 恢复副本：user 副本带 source.replayedFrom；assistant 副本没有该字段。 */
const userCopies = events => events.filter(e => e.type === 'user/message' && e.data && e.data.source && Number.isSafeInteger(e.data.source.replayedFrom)).map(e => e.data.source.replayedFrom)

/** 挂起一个「慢读盘」窗口，把并发请求的规划竞态窗口真实放大。 */
async function withSlowRead(fn, delay = 20) {
  const orig = fs.promises.readFile
  fs.promises.readFile = async (...args) => {
    await new Promise(r => setTimeout(r, delay))
    return orig.apply(fs.promises, args)
  }
  try {
    return await fn()
  } finally {
    fs.promises.readFile = orig
  }
}

const idleCtx = () => ({ get: () => undefined })

// ── HTTP 路由夹具（真实注册表 + 真实 handler，不启服务器）─────────────────────
let __routes = null
function routesOf() {
  if (__routes) return __routes
  const routes = new Map()
  const host = { register: spec => { routes.set(spec.path, spec.handler); return () => {} } }
  const connection = { requestRejection: () => false }
  const log = console.log
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: n => (n === 'webServer' ? host : n === 'connection' ? connection : undefined),
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  }
  console.log = () => {}
  try {
    apply(ctx)
  } finally {
    console.log = log
  }
  __routes = routes
  return routes
}

async function call(method, url, body) {
  const routes = routesOf()
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3099', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    },
  }
  const res = {
    status: null,
    payload: null,
    writeHead(status) { this.status = status },
    end(payload) { this.payload = payload === undefined ? undefined : JSON.parse(payload) },
  }
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, '路由未注册: ' + url)
  await handler(req, res)
  return res
}

const getMessages = async sid => (await call('GET', `/api/message-ops/messages?sessionId=${sid}`)).payload

// ══ A. 恢复的幂等与竞态 ═════════════════════════════════════════════════════

test('A1 同一 marker 连续两次 POST /restore：第二次 409，日志不多写一份副本', async () => {
  const { sid, logPath } = seed(threeTurns(), 'idem')
  await _internals.opsCommit(idleCtx(), 'revert', sid, 9) // 遮蔽 9..16
  const marker = markerSeqs(await readEvents(logPath))[0]
  const first = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker })
  assert.equal(first.status, 200, '第一次恢复必须 200: ' + JSON.stringify(first.payload))
  assert.equal(first.payload.restoredCount, 4)
  assert.deepEqual(first.payload.restoredSourceSeqs, [9, 10, 15, 16])

  const mid = await readEvents(logPath)
  const notices = mid.filter(e => e.data && e.data.restoresSeq === marker)
  assert.equal(notices.length, 1, '一次恢复只写一条 notice')
  assert.deepEqual(userCopies(mid).sort((a, b) => a - b), [9, 15], 'user 副本各一条')
  const countAfterFirst = mid.length

  const second = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker })
  assert.equal(second.status, 409, '同一 marker 的第二次恢复必须 409（不得 200 空转）')
  assert.match(String(second.payload && second.payload.error), /already .*restored|no pending turns/i)
  const after = await readEvents(logPath)
  assert.equal(after.length, countAfterFirst, '被拒绝的请求不得写任何事件（否则每次重试都追加合成 turn）')
  assert.equal(after.filter(e => e.data && e.data.restoresSeq === marker).length, 1, 'notice 仍只有一条')
})

test('A2 零候选 marker 的「停用」必须幂等：第二次 409，不再追加合成 turn/notice', async () => {
  const { sid, logPath } = seed(zeroCandidateEvents(), 'zero')
  const marker = markerSeqs(await readEvents(logPath))[0] // 只遮蔽 tool/result → 候选 0
  const progress = restoreProgress(await readEvents(logPath), marker)
  assert.equal(progress.candidateCount, 0, '夹具必须真的是零候选')

  const first = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker })
  assert.equal(first.status, 200, '零候选 marker 第一次恢复必须可执行（0.5.6 逃生路：写停用 notice 才能清掉贴条）')
  assert.equal(first.payload.restoredCount, 0)
  const mid = await readEvents(logPath)
  assert.equal(mid.filter(e => e.data && e.data.restoresSeq === marker).length, 1, '第一次写一条停用 notice')
  const countAfterFirst = mid.length

  const second = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker })
  assert.equal(second.status, 409, '已停用的零候选 marker 再恢复必须 409；旧实现每次 200 并追加 5 个事件')
  const refused = await readEvents(logPath)
  assert.equal(refused.length, countAfterFirst, '被拒绝的重复请求不得写事件')
  assert.equal(refused.filter(e => e.data && e.data.restoresSeq === marker).length, 1, '不得出现第二条 notice')

  // discard 仍允许（停用是幂等清理动作），之后再 restore 必须 409（不得把已丢弃内容又写一条 notice）。
  const discard = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker, discard: true })
  assert.equal(discard.status, 200, '零候选 marker 的 discard 仍可执行')
  const third = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker })
  assert.equal(third.status, 409, '已丢弃的 marker 恢复必须 409')
})

test('A3 并发两次恢复同一 marker（磁盘路径、慢读盘放大竞态）：恰好一次 200 + 一次 409，只写一份', async () => {
  const { sid, logPath } = seed(threeTurns(), 'race-same')
  await _internals.opsCommit(idleCtx(), 'revert', sid, 9)
  const ctx = idleCtx()
  const marker = markerSeqs(await readEvents(logPath))[0]
  const settled = await withSlowRead(() => Promise.allSettled([_internals.opsRestore(ctx, sid, marker), _internals.opsRestore(ctx, sid, marker)]))
  const ok = settled.filter(r => r.status === 'fulfilled')
  const rejected = settled.filter(r => r.status === 'rejected')
  assert.equal(ok.length, 1, '并发同一 marker 只允许一个成功（否则重放副本出现两份）: ' + JSON.stringify(settled.map(r => r.status)))
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].reason.status, 409, '另一个必须以 409 拒绝')
  const events = await readEvents(logPath)
  assert.equal(events.filter(e => e.data && e.data.restoresSeq === marker).length, 1, '只允许一条 notice')
  assert.deepEqual(userCopies(events).sort((a, b) => a - b), [9, 15], '每个源 seq 只重放一次')
})

test('A3 宿主契约：并发同 marker 恢复后的日志通过宿主校验', { skip: hostSkip }, async () => {
  const { sid, logPath } = seed(threeTurns(), 'host-race-same')
  await _internals.opsCommit(idleCtx(), 'revert', sid, 9)
  const ctx = idleCtx()
  const marker = markerSeqs(await readEvents(logPath))[0]
  await withSlowRead(() => Promise.allSettled([_internals.opsRestore(ctx, sid, marker), _internals.opsRestore(ctx, sid, marker)]))
  validateHost(header(sid))(await readEvents(logPath))
})

test('A4 并发恢复两个互不取代的 marker：各自记账、无重复副本', async () => {
  const { sid, logPath } = seed(threeTurns(), 'race-two')
  const ctx = idleCtx()
  await _internals.opsCommit(ctx, 'revert', sid, 9) // M1 遮蔽 9,10,15,16
  await _internals.opsCommit(ctx, 'delete', sid, 3) // M2 只遮蔽 3（不取代 M1）
  const events = await readEvents(logPath)
  const [m1, m2] = markerSeqs(events)
  const prog1 = restoreProgress(events, m1)
  const prog2 = restoreProgress(events, m2)
  assert.deepEqual(prog1.pendingSeqs, [9, 10, 15, 16], 'M1 仍有 4 条待恢复')
  assert.deepEqual(prog2.pendingSeqs, [3], 'M2 仍有 1 条待恢复')
  assert.equal(supersededMarkers(events).has(m1), false, '夹具前提：两个 marker 互不取代')

  const settled = await withSlowRead(() => Promise.allSettled([_internals.opsRestore(ctx, sid, m1), _internals.opsRestore(ctx, sid, m2)]))
  assert.ok(settled.every(r => r.status === 'fulfilled'), '两个独立 marker 的恢复都应成功: ' + JSON.stringify(settled.map(r => (r.status === 'fulfilled' ? 'ok' : r.reason.status))))

  const after = await readEvents(logPath)
  const noticeOf = seq => after.find(e => e.data && e.data.restoresSeq === seq)
  assert.deepEqual(noticeOf(m1).data.restoredSourceSeqs, [9, 10, 15, 16], 'M1 的 notice 只记自己的源 seq')
  assert.deepEqual(noticeOf(m2).data.restoredSourceSeqs, [3], 'M2 的 notice 只记自己的源 seq（不得互相覆盖）')
  assert.deepEqual(userCopies(after).sort((a, b) => a - b), [3, 9, 15], '三个 user 源各重放一次')
  assert.equal(after.filter(e => e.type === 'assistant/message' && e.data && e.data.stream).length, 5, '原 3 条 + 重放 2 条 assistant')
})

test('A4 宿主契约：并发恢复两个 marker 后的日志通过宿主校验', { skip: hostSkip }, async () => {
  const { sid, logPath } = seed(threeTurns(), 'host-race-two')
  const ctx = idleCtx()
  await _internals.opsCommit(ctx, 'revert', sid, 9)
  await _internals.opsCommit(ctx, 'delete', sid, 3)
  const [m1, m2] = markerSeqs(await readEvents(logPath))
  await withSlowRead(() => Promise.allSettled([_internals.opsRestore(ctx, sid, m1), _internals.opsRestore(ctx, sid, m2)]))
  validateHost(header(sid))(await readEvents(logPath))
})

test('A5 恢复在途时用户回滚：两种次序都自洽（不出现「既恢复又回滚」的错乱）', async () => {
  // 次序 1：restore 先拿到会话锁 → revert 排队在其后（真实并发，用慢读盘放大恢复在途窗口）。
  {
    const { sid, logPath } = seed(threeTurns(), 'race-rv1')
    const ctx = idleCtx()
    await _internals.opsCommit(ctx, 'revert', sid, 9)
    const marker = markerSeqs(await readEvents(logPath))[0]
    const settled = await withSlowRead(async () => {
      const pRestore = _internals.opsRestore(ctx, sid, marker)
      const pRevert = _internals.opsCommit(ctx, 'revert', sid, 3) // 3 在 surface 上
      return Promise.allSettled([pRestore, pRevert])
    })
    assert.ok(settled.every(r => r.status === 'fulfilled'), '恢复与回滚都必须成功（按调用次序串行）: ' + JSON.stringify(settled.map(r => (r.status === 'fulfilled' ? 'ok' : r.reason.status))))
    const after = await readEvents(logPath)
    const hostile = supersededMarkers(after)
    assert.equal(hostile.has(marker), true, '恢复之后来的回滚必须把该 marker 判为已被取代（dock 隐藏它，不能既恢复又继续显示）')
    const shadowed = computeShadowed(after)
    const replayCopies = after.filter(e => e.seq > marker && (e.type === 'user/message' || e.type === 'assistant/message'))
    assert.equal(replayCopies.length, 4, '次序 1 下恢复应写入 4 条副本（2 user + 2 assistant）')
    for (const copy of replayCopies) {
      assert.ok(shadowed.has(copy.seq), '后一次回滚必须同时遮蔽恢复副本 seq ' + copy.seq + '（副本不得露出回滚边界之外）')
    }
  }

  // 次序 2：revert 先落盘 → 恢复必须 409（被后来回滚取代），且一个副本都不写。
  {
    const { sid, logPath } = seed(threeTurns(), 'race-rv2')
    const ctx = idleCtx()
    await _internals.opsCommit(ctx, 'revert', sid, 9)
    const marker = markerSeqs(await readEvents(logPath))[0]
    await _internals.opsCommit(ctx, 'revert', sid, 3)
    const before = (await readEvents(logPath)).length
    await assert.rejects(
      () => _internals.opsRestore(ctx, sid, marker),
      e => e.status === 409 && /shadowed by a later revert/.test(e.message),
      '回滚已落盘后恢复旧 marker 必须 409（否则会把刚回滚的内容重新放出来）',
    )
    const after = await readEvents(logPath)
    assert.equal(after.length, before, '被拒绝的恢复不得写事件')
    assert.deepEqual(userCopies(after), [], '不得产生任何重放副本')
  }
})

test('A5 宿主契约：恢复在途叠加回滚后的日志通过宿主校验', { skip: hostSkip }, async () => {
  const { sid, logPath } = seed(threeTurns(), 'host-race-rv1')
  const ctx = idleCtx()
  await _internals.opsCommit(ctx, 'revert', sid, 9)
  const marker = markerSeqs(await readEvents(logPath))[0]
  await withSlowRead(async () => {
    const pRestore = _internals.opsRestore(ctx, sid, marker)
    const pRevert = _internals.opsCommit(ctx, 'revert', sid, 3)
    return Promise.allSettled([pRestore, pRevert])
  })
  validateHost(header(sid))(await readEvents(logPath))
})

// ══ B. upToSeq 语义 ═════════════════════════════════════════════════════════

test('B1 discard 与 upToSeq 互斥：同时传必须 400，不得静默丢弃整段', async () => {
  const { sid, logPath } = seed(threeTurns(), 'discard-up')
  await _internals.opsCommit(idleCtx(), 'revert', sid, 9)
  const events = await readEvents(logPath)
  const marker = markerSeqs(events)[0]
  const turns = pendingRestoreTurns(events, marker)
  assert.equal(turns.length, 2, '夹具应有 2 个待恢复轮')
  const count = events.length
  const res = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker, upToSeq: turns[0].seqs[turns[0].seqs.length - 1], discard: true })
  assert.equal(res.status, 400, 'discard 不接受 upToSeq（旧实现静默忽略 → 整段永久丢弃）: ' + JSON.stringify(res.payload))
  const after = await readEvents(logPath)
  assert.equal(after.length, count, '被拒绝的请求不得写事件')
  assert.equal(restoreProgress(after, marker).discarded, false, '标记不得被悄悄丢弃')

  // 只带 discard 仍然允许：停用整条标记、零重放。
  const okDiscard = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker, discard: true })
  assert.equal(okDiscard.status, 200)
  assert.equal(okDiscard.payload.discarded, true)
  assert.equal(okDiscard.payload.restoredCount, 0)
})

test('B2 upToSeq 超出 marker 区间：按区间上界封顶（整段恢复），响应回传实际生效值', async () => {
  const { sid, logPath } = seed(threeTurns(), 'cap')
  await _internals.opsCommit(idleCtx(), 'revert', sid, 9)
  const events = await readEvents(logPath)
  const marker = markerSeqs(events)[0]
  const range = events.find(e => e.seq === marker).surfaceOp
  const top = Math.max(range.startSeq, range.endSeq)
  const res = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker, upToSeq: 999999 })
  assert.equal(res.status, 200, '越界 upTo 不报错，而是按区间上界封顶')
  assert.equal(res.payload.upToSeq, top, '响应必须回传实际生效的 upTo（调用方不能以为 999999 生效了）')
  assert.equal(res.payload.restoredCount, 4, '封顶 = 整段恢复')
})

test('B3 按轮 upToSeq 与服务端 pendingTurns 同源：每次刚好恢复该轮的 seq 集合', async () => {
  const { sid, logPath } = seed(threeTurns(), 'turns')
  await _internals.opsCommit(idleCtx(), 'revert', sid, 9)
  const events = await readEvents(logPath)
  const marker = markerSeqs(events)[0]
  const groups = pendingRestoreTurns(events, marker).map(t => ({
    upTo: t.seqs[t.seqs.length - 1],
    seqs: t.seqs.slice(),
  }))
  assert.deepEqual(groups, [{ upTo: 10, seqs: [9, 10] }, { upTo: 16, seqs: [15, 16] }], '服务端分组口径')

  let payload = await getMessages(sid)
  let row = payload.messages.find(m => m.seq === marker)
  assert.deepEqual(row.pendingTurns.map(t => t.upTo), [10, 16], '/messages 的 pendingTurns.upTo = 每轮最后一个 seq（dock 原样回传）')
  assert.equal(row.restoreComplete, false)

  for (let i = 0; i < groups.length; i++) {
    const res = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker, upToSeq: groups[i].upTo })
    assert.equal(res.status, 200, '第 ' + (i + 1) + ' 轮恢复必须 200')
    assert.deepEqual(res.payload.restoredSourceSeqs, groups[i].seqs, '恢复到 upTo 必须恰好重放该轮的候选 seq（不多不少）')
    payload = await getMessages(sid)
    row = payload.messages.find(m => m.seq === marker)
    assert.deepEqual(row.pendingTurns.map(t => t.upTo), groups.slice(i + 1).map(g => g.upTo), '剩余待恢复轮必须与分组一致')
  }
  assert.equal(row.restoreComplete, true, '全部轮恢复完 → dock 隐藏该 marker')
  const after = await readEvents(logPath)
  assert.deepEqual(userCopies(after).sort((a, b) => a - b), [9, 15], '每轮的用户提问只重放一次')
})

test('B3 宿主契约：按轮 upToSeq 恢复后的日志通过宿主校验', { skip: hostSkip }, async () => {
  const { sid, logPath } = seed(threeTurns(), 'host-turns')
  await _internals.opsCommit(idleCtx(), 'revert', sid, 9)
  const events = await readEvents(logPath)
  const marker = markerSeqs(events)[0]
  const groups = pendingRestoreTurns(events, marker).map(t => ({ upTo: t.seqs[t.seqs.length - 1] }))
  for (const group of groups) {
    const res = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker, upToSeq: group.upTo })
    assert.equal(res.status, 200)
  }
  validateHost(header(sid))(await readEvents(logPath))
})

// ══ C. 恢复后的可见性 ═══════════════════════════════════════════════════════

/** 从生产 client.js 抽 4 个函数：解析 node-key、建索引、查表、藏行。 */
function loadClientVisibility() {
  const src = readSource()
  const parseNodeKey = new Function(blockAt(src, 'var parseNodeKey = ') + '; return parseNodeKey')()
  const seqOfNodeKey = new Function('parseNodeKey', blockAt(src, 'var seqOfNodeKey = ') + '; return seqOfNodeKey')(parseNodeKey)
  const buildIndex = new Function(blockAt(src, 'var buildIndex = ') + '; return buildIndex')()
  const applySurfaceVisibility = new Function(
    'seqOfNodeKey',
    'document',
    blockAt(src, 'var applySurfaceVisibility = ') + '; return applySurfaceVisibility',
  )(seqOfNodeKey, { querySelectorAll: () => [] })
  return { parseNodeKey, seqOfNodeKey, buildIndex, applySurfaceVisibility }
}

/** 极简 DOM 行桩：只有 applySurfaceVisibility 真正消费的 4 个属性方法。 */
function domRow(key) {
  const attrs = new Map([['data-chat-node-key', key]])
  return {
    key,
    getAttribute: name => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => attrs.set(name, String(value)),
    removeAttribute: name => attrs.delete(name),
    hasAttribute: name => attrs.has(name),
  }
}

test('C1 恢复完成后 /messages：原区间仍遮蔽、副本可见；生产藏行判据藏原件露副本', async () => {
  const { sid, logPath } = seed(threeTurns(), 'visibility')
  await _internals.opsCommit(idleCtx(), 'revert', sid, 9)
  const beforeEvents = await readEvents(logPath)
  const marker = markerSeqs(beforeEvents)[0]
  const res = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker })
  assert.equal(res.status, 200)

  const payload = await getMessages(sid)
  const bySeq = new Map(payload.messages.map(m => [m.seq, m]))
  // 原区间：仍 shadowed（恢复是重放，不是解除遮蔽）；副本：visible + 非 shadowed。
  for (const seq of [9, 10, 15, 16]) {
    assert.equal(bySeq.get(seq).shadowed, true, '原件 seq ' + seq + ' 必须仍被遮蔽')
    assert.equal(bySeq.get(seq).visible, false, '原件 seq ' + seq + ' 不在模型 surface 上')
  }
  const copies = payload.messages.filter(m => m.replayed === true)
  assert.deepEqual(copies.map(m => m.replayedFrom).sort((a, b) => a - b), [9, 15], '两条用户提问各有一条可见副本')
  for (const copy of copies) {
    assert.equal(copy.visible, true, '恢复副本必须在 surface 上')
    assert.equal(copy.shadowed, false, '恢复副本不得被算作已回滚')
  }
  const copyAssistants = payload.messages.filter(m => m.type === 'assistant/message' && m.seq > marker)
  assert.equal(copyAssistants.length, 2, '两条助手回答也被重放')
  for (const copy of copyAssistants) {
    assert.equal(copy.visible, true)
    assert.equal(copy.shadowed, false)
  }

  // 生产藏行判据（从 client.js 抽真实现）：宿主行的 node-key → seq → shadowed。
  const { buildIndex, applySurfaceVisibility } = loadClientVisibility()
  const idx = buildIndex(payload)
  assert.ok(idx.shadowed.has(9) && idx.shadowed.has(16), '索引的 shadowed 必须包含原区间')
  for (const copy of copies) assert.equal(idx.shadowed.has(copy.seq), false, '副本 seq 不得进 shadowed')

  const rows = []
  for (const m of payload.messages) {
    if (m.type === 'user/message' && m.id) rows.push(domRow('13:input-message' + m.id))
    if (m.type === 'assistant/message' && m.turn != null && m.step != null) rows.push(domRow('14:assistant-step' + m.turn + ':' + m.step))
  }
  // 回合 chrome：turn 1 仍可见；turn 2/3 全被遮蔽 → 隐藏；新副本所在 turn 可见。
  const copyTurn = copyAssistants[0].turn
  for (const turn of [1, 2, 3]) rows.push(domRow('9:turn-tail' + turn))
  rows.push(domRow('9:turn-tail' + copyTurn))
  const outcome = applySurfaceVisibility(rows, idx)
  const hiddenOf = key => rows.find(r => r.key === key).hasAttribute('hidden')

  // 用户原件：3（turn1）可见，9/15（已遮蔽）隐藏。
  const userIns = payload.messages.filter(m => m.type === 'user/message' && m.id)
  const orig9 = userIns.find(m => m.seq === 9)
  const orig3 = userIns.find(m => m.seq === 3)
  assert.equal(hiddenOf('13:input-message' + orig3.id), false, '未回滚的 turn1 用户消息必须可见')
  assert.equal(hiddenOf('13:input-message' + orig9.id), true, '被回滚的原件必须隐藏')
  // 用户副本：可见。
  for (const copy of copies) assert.equal(hiddenOf('13:input-message' + copy.id), false, '恢复副本必须显示（否则「恢复后看不见」）')
  // 回合 chrome。
  assert.equal(hiddenOf('9:turn-tail1'), false, 'turn1 有可见消息 → chrome 显示')
  assert.equal(hiddenOf('9:turn-tail2'), true, 'turn2 全被遮蔽 → chrome 隐藏')
  assert.equal(hiddenOf('9:turn-tail' + copyTurn), false, '副本所在 turn 有可见消息 → chrome 显示')
  assert.ok(outcome.shown > 0 && outcome.hidden > 0, '藏/露两侧都必须真实发生: ' + JSON.stringify(outcome))
})

// ══ D. 回收站与恢复交叉 ═════════════════════════════════════════════════════

test('D1 删除进回收站后 marker 状态保留；还原后仍可恢复；purge 后 404 且回收站清空', async () => {
  const { sid, logPath } = seed(threeTurns(), 'trash')
  const ctx = idleCtx()
  await _internals.opsCommit(ctx, 'revert', sid, 9)
  const marker = markerSeqs(await readEvents(logPath))[0]

  const listed = await _internals.opsList(ctx, sid)
  const del = await deleteSessionToTrash(ctx, sid, listed.session.confirmTitle)
  assert.equal(del.ok, true)
  assert.equal(fs.existsSync(logPath), false, '删除 = 搬走目录，sessions 下不得残留')
  const gone = await call('GET', `/api/message-ops/messages?sessionId=${sid}`)
  assert.equal(gone.status, 404, '回收站里的会话对 /messages 必须有 404（dock 才能隐藏）')
  const entries = await listTrash(ctx)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].sessionId, sid)
  assert.equal(entries[0].state, 'trashed')

  const restored = await restoreTrash(ctx, del.trashId)
  assert.equal(restored.ok, true)
  const afterRestore = await readEvents(logPath)
  const progress = restoreProgress(afterRestore, marker)
  assert.deepEqual(progress.pendingSeqs, [9, 10, 15, 16], '回收站往返必须保留 marker/恢复状态')
  const restoredOut = await call('POST', '/api/message-ops/restore', { sessionId: sid, seq: marker })
  assert.equal(restoredOut.status, 200, '从回收站还原后仍可恢复')
  assert.equal(restoredOut.payload.restoredCount, 4)

  // 再删一次 + 永久清理：会话目录/回收站条目/view 全部消失，dock 侧拿到 404。
  const listed2 = await _internals.opsList(ctx, sid)
  const del2 = await deleteSessionToTrash(ctx, sid, listed2.session.confirmTitle)
  const purge = await purgeTrash(ctx, del2.trashId)
  assert.equal(purge.ok, true)
  assert.equal(fs.existsSync(path.dirname(logPath)), false, 'purge 必须删除会话目录')
  assert.deepEqual(await listTrash(ctx), [], 'purge 后回收站不得残留条目（否则面板显示指向已删除会话的死行）')
  const goneAgain = await call('GET', `/api/message-ops/messages?sessionId=${sid}`)
  assert.equal(goneAgain.status, 404, 'purge 后 /messages 必须 404')
})

test('D2 恢复请求撞上会话已被删除/移走（404）：贴条清空隐藏，不留可点的死行', async () => {
  const timers = quarantineTimers()
  const src = readSource()
  const SID = 'session-12345678-aaaa-4bbb-8ccc-999999999999'
  const DOCK_ID = 'message-ops-revert-dock'
  const marker = {
    seq: 20,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: false,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    snippet: '[消息回滚]',
    range: { startSeq: 10, endSeq: 19 },
    pendingTurns: [{ upTo: 15, count: 1, preview: '第一轮' }],
  }
  // 恢复请求在途时会话目录被移走/日志被替换（插件侧看到的是 404）。之后的权威重拉
  // 挂起不返回，用来观察「POST 404 后贴条自己清空」——不依赖下一次 GET 的 404 兜底。
  let hangMessages = false
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      if (hangMessages) return new Promise(() => {})
      return { ok: true, status: 200, json: async () => ({ ok: true, session: { id: SID }, running: false, shadowedCount: 9, turnEndSeq: {}, messages: [{ seq: 11, role: 'user', visible: false, shadowed: true, snippet: '旧' }, marker] }) }
    }
    assert.equal(url, '/api/message-ops/restore')
    const restoreBody = JSON.parse(init.body)
    assert.equal(restoreBody.sessionId, SID)
    assert.equal(restoreBody.seq, 20)
    assert.equal(restoreBody.upToSeq, 15, 'dock 按轮恢复必须带该轮 upToSeq')
    assert.equal(typeof restoreBody.opId, 'string', '0.80.3：restore 走 postWithLockRetry，带稳定 opId')
    hangMessages = true
    return { ok: false, status: 404, json: async () => ({ ok: false, error: 'restore: event seq 20 not found in log' }) }
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    const buttons = h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdRestore')
    assert.equal(buttons.length, 1, '夹具前提：展开后有一行可恢复')
    h.click(buttons[0])
    await h.settle()
    assert.equal(h.tree(), null, '恢复请求 404（会话已被 purge/移走）后贴条必须整块消失，不得留下点了就报错的死行')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('D3 会话被外部删除/移走（404）后的重拉：贴条必须立刻清空，不留陈旧行', async () => {
  const timers = quarantineTimers()
  const src = readSource()
  const SID = 'session-12345678-bbbb-4bbb-8ccc-999999999999'
  const DOCK_ID = 'message-ops-revert-dock'
  let gone = false
  const marker = {
    seq: 20,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: false,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    snippet: '[消息回滚]',
    range: { startSeq: 10, endSeq: 19 },
    pendingTurns: [{ upTo: 15, count: 1, preview: '第一轮' }],
  }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      if (gone) return { ok: false, status: 404, json: async () => ({ ok: false, error: 'session log not found' }) }
      return { ok: true, status: 200, json: async () => ({ ok: true, session: { id: SID }, running: false, shadowedCount: 9, turnEndSeq: {}, messages: [{ seq: 11, role: 'user', visible: false, shadowed: true, snippet: '旧' }, marker] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    assert.equal(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdRestore').length, 1, '夹具前提：贴条已渲染一行可恢复')

    // 会话在别处被删进回收站并被 purge（或目录被移走）→ 下一次权威重拉 404。
    gone = true
    h.g.window.dispatchEvent(new h.g.CustomEvent('dsh-message-ops:changed'))
    await h.settle()
    assert.equal(h.tree(), null, '404 之后贴条必须消失（旧实现只关重拉闸门、保留可点的恢复死行）')
    assert.equal(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdRestore').length, 0, '不得残留指向已删除会话的恢复按钮')
  } finally {
    h.dispose()
    timers.restore()
  }
})
