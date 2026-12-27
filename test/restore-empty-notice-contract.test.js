/**
 * 0.52.0：空重放通知的文案与真实状态必须一致（真执行，不锁源码文本）。
 *
 * 上一轮审计确认的缺陷：`upToSeq` 早于所有候选时，旧实现写「区间无可重放的
 * user/assistant 消息——该回撤标记就此停用」，但同一 marker 的
 * `restoreProgress.complete=false`、`pending>0` —— 用户读文案以为已丢弃，
 * 贴条却还挂着待恢复轮（自相矛盾）。
 *
 * 契约（两种空重放必须可区分）：
 *  (a) 整段真的没有可重放内容、也没有待恢复轮 → 保留「停用」语义；
 *      通知带向后兼容字段 `stopped: true`（只出现在这一种）。
 *  (b) 本次上限（seq ≤ N）之前没有可重放、但仍有待恢复轮 → 文案必须说
 *      「仍待恢复，剩余 M 轮」，且**不得**出现「停用/丢弃」；不带 stopped。
 * 两种情形 notice 的既有字段（restoresSeq / restoredSourceSeqs）不变。
 *
 * 端到端：真跑 `_internals.opsRestore`（磁盘路径），随后不带 upToSeq 的
 * restore 必须能重放全部候选；最终日志用安装版宿主校验器验格式。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('mops-empty-notice-')
const HOME = process.env.DSH_HOME

const { encodeSessionFile, readSessionFileAsync } = await import('../src/session-file.js')
const { restoreProgress, planRestore, restoreNoticeInfo, buildRestoreNoticeEvent } = await import('../src/ops-core.js')
const { applyScriptLive, buildRestoreScript, materializeDisk } = await import('../src/ops-write.js')
const { _internals } = await import('../src/index.js')
const { findHost, loadHostModules } = await import('./_host.js')

// ── 宿主校验器（缺失时相关断言 skip，与 dock-restore-audit / host-gate 同口径）──
const HOST_INFO = findHost()
const HOST_PRESENT = !!(HOST_INFO.root && fs.existsSync(`${HOST_INFO.root}/node_modules/@deepseek-ai/dsh-session/lib/index.js`))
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
const hostSkip = HOST_PRESENT ? false : `host validators not found: ${HOST_INFO.root ?? 'null'} (set DSH_HOST)`

const BASE = 1790000000000
const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })
const user = (seq, text, turn) =>
  ev(
    seq,
    'user/message',
    { id: 'u' + seq, role: 'user', turn, source: { kind: 'user' }, content: [{ type: 'text', text }] },
    { surfaceOp: 'append' },
  )
const assistant = (seq, text, turn, step = 1) =>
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

const header = sid => ({ type: 'session', version: 4, id: sid, createdAt: 1, isSeeded: false, cwd: '/tmp/empty-notice', delegationDepth: 0 })
const idleCtx = () => ({ get: () => undefined })

let seqNo = 0
const nextSid = () => `session-${String(++seqNo).padStart(8, '0')}-aa11-4bb2-8cc3-${'d'.repeat(11)}${seqNo % 10}`

/** 写一份 v4 日志；每个用例独立 project slug + session id，互不影响。 */
function seed(events, tag) {
  const sid = nextSid()
  const dir = path.join(HOME, 'sessions', 'proj-' + (tag || 'notice'), sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile(header(sid), events))
  return { sid, logPath }
}

/**
 * 两轮完整对话，末尾落在合成 turn 3 里的 revert marker（遮蔽 3/4/9/10）。
 * 候选 = 两条 user + 两条 assistant = 两轮（按轮步进的最小复现单元）。
 */
function twoPendingTurns() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, { surfaceOp: 'append' }),
    user(3, '问一', 1),
    assistant(4, '答一', 1),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(7, 'turn/start', { turn: 2 }),
    ev(8, 'step/start', { turn: 2, step: 1 }),
    user(9, '问二', 2),
    assistant(10, '答二', 2),
    ev(11, 'step/end', { turn: 2, step: 1 }),
    ev(12, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ev(13, 'turn/start', { turn: 3 }),
    ev(14, 'step/start', { turn: 3, step: 1 }),
    ev(
      15,
      'system/message',
      {
        turn: 3,
        step: 1,
        opsMarker: 'message-ops/v1',
        text: '[消息回滚] 已回滚到 seq 3（含）之后的 4 个节点',
        message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      },
      { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 10 }, sourceEventSeqs: [3, 4, 9, 10] },
    ),
    ev(16, 'step/end', { turn: 3, step: 1 }),
    ev(17, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
  ]
}

const noticeOf = (events, marker) => events.find(e => e.type === 'system/message' && e.data && e.data.restoresSeq === marker)

test('(b) upTo 早于候选且仍有两轮待恢复：文案说「仍待恢复/剩余 2 轮」，不得出现停用/丢弃', async () => {
  const { sid, logPath } = seed(twoPendingTurns(), 'case-b')
  const ctx = idleCtx()

  const first = await _internals.opsRestore(ctx, sid, 15, 2)
  assert.equal(first.ok, true)
  assert.equal(first.restoredCount, 0, 'upTo=2 把候选全部挡在 cap 之外')

  const { events: afterFirst } = await readSessionFileAsync(logPath)
  const notice = noticeOf(afterFirst, 15)
  assert.ok(notice, '空重放必须写说明 notice（否则 marker 进度判 legacy）')
  const text = String(notice.data.text)
  // ① 文案走 (b)：点明本次上限、仍待恢复、剩余轮数
  assert.match(text, /本次上限/, '文案必须说明是「本次上限」而不是整段结论')
  assert.match(text, /seq ≤ 2/, '文案必须写出本次上限值')
  assert.match(text, /仍待恢复/, 'marker 还有待恢复轮，文案必须如实说')
  assert.match(text, /剩余 2 轮/, '两轮待恢复必须计数正确')
  // ② 不得出现停用/丢弃字样（旧实现正是这里与 complete=false 矛盾）
  assert.doesNotMatch(text, /停用|丢弃/, '仍有待恢复轮时不得写「停用/丢弃」: ' + text)
  // 既有字段结构不变：restoredSourceSeqs 仍是空数组（不得判 legacy）
  assert.deepEqual(notice.data.restoredSourceSeqs, [], '空重放仍写 []（0.35.2 契约不变）')
  // stopped 只属于 (a)：这里必须缺席
  assert.equal('stopped' in notice.data, false, '(b) 通知不得带 stopped:true')

  // ③ 进度与文案一致：pending > 0、complete=false、候选 4 条
  const progress = restoreProgress(afterFirst, 15)
  assert.equal(progress.complete, false, 'marker 仍活跃（与文案一致）')
  assert.deepEqual(progress.pendingSeqs, [3, 4, 9, 10], '四条候选全部仍待恢复')
  assert.equal(progress.candidateCount, 4)

  // ④ marker 仍可用：不带 upToSeq 的 restore 必须重放全部（端到端）
  const second = await _internals.opsRestore(ctx, sid, 15)
  assert.equal(second.ok, true, '空重放之后 marker 不得变成永久 409')
  assert.equal(second.restoredCount, 4, '两轮 4 条候选全部重放')
  assert.deepEqual(second.restoredSourceSeqs, [3, 4, 9, 10])

  const { events: finalEvents } = await readSessionFileAsync(logPath)
  assert.equal(restoreProgress(finalEvents, 15).complete, true, '全部恢复后 marker 完成')
})

test('宿主契约：(b) 空重放并最终恢复后的完整日志通过宿主校验器', { skip: hostSkip }, async () => {
  const { sid, logPath } = seed(twoPendingTurns(), 'host-case-b')
  const ctx = idleCtx()
  const first = await _internals.opsRestore(ctx, sid, 15, 2)
  assert.equal(first.ok, true)
  const second = await _internals.opsRestore(ctx, sid, 15)
  assert.equal(second.ok, true)
  const { events } = await readSessionFileAsync(logPath)
  validateHost(header(sid))(events)
})

test('(a) 整段无可重放内容：保留停用语义并带 stopped:true（且只在这一种出现）', () => {
  // marker 只遮蔽一条 tool/result（不是可重放对象）→ 候选 0、无待恢复轮
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'step/start', { turn: 1, step: 1 }),
    ev(3, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, { surfaceOp: 'append' }),
    ev(4, 'tool/result', { message: {} }, { surfaceOp: 'append' }),
    ev(
      9,
      'system/message',
      {
        turn: 1,
        step: 2,
        opsMarker: 'message-ops/v1',
        text: '[消息删除] 已遮蔽 seq 4',
        message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      },
      { surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 }, sourceEventSeqs: [4] },
    ),
  ]
  const plan = planRestore(events, 9)
  assert.equal(plan.replayable.length, 0, '前置：tool/result 不是可重放候选')
  assert.equal(plan.pendingTurnsAfterCap, 0, '前置：没有任何待恢复轮')

  const info = restoreNoticeInfo(plan)
  assert.equal(info.stopped, true, '整段无可重放 = 停用通知')
  assert.match(info.text, /无可重放/)
  assert.match(info.text, /停用/, '(a) 保留「停用」语义')

  // 结构化字段随脚本落到磁盘 notice：只有 (a) 带 stopped:true
  const script = buildRestoreScript({
    win: { synthetic: true, turn: 2, step: 1 },
    plan: { ...plan, turnStep: { turn: 2, step: 1 } },
  })
  const { batch } = materializeDisk(script, { startSeq: 100, baseTime: BASE, version: 4 })
  const notice = noticeOf(batch, 9)
  assert.ok(notice)
  assert.equal(notice.data.stopped, true)
  assert.deepEqual(notice.data.restoredSourceSeqs, [])

  // live 路径（applyScriptLive）与磁盘路径同源：同样必须带 stopped:true
  const liveEvents = []
  let seq = 500
  const fakeSession = {
    append(type, data, opts) {
      const event = { type, seq: seq++, time: 9000 + seq, data, ...(opts && opts.surfaceOp !== undefined ? { surfaceOp: opts.surfaceOp } : {}) }
      liveEvents.push(event)
      return event
    },
  }
  applyScriptLive(fakeSession, script)
  const liveNotice = noticeOf(liveEvents, 9)
  assert.ok(liveNotice, 'live 路径必须写 notice')
  assert.equal(liveNotice.data.stopped, true, 'live/disk 对 stopped 的判定必须一致')
})

test('(b) 结构化构造：buildRestoreScript 产出的 notice 文案/字段与 plan 状态一致', () => {
  const events = twoPendingTurns()
  const plan = planRestore(events, 15, 2)
  assert.equal(plan.replayable.length, 0)
  assert.equal(plan.pendingTurnsAfterCap, 2)
  plan.turnStep = { turn: 4, step: 1 }
  const script = buildRestoreScript({ win: { synthetic: true, turn: 4, step: 1 }, plan })
  assert.match(script.text, /剩余 2 轮/)
  const noticeStep = script.steps.find(s => s.form === 'notice')
  assert.equal(noticeStep.stopped, false)
  const { batch } = materializeDisk(script, { startSeq: 100, baseTime: BASE, version: 4 })
  const notice = noticeOf(batch, 15)
  assert.equal('stopped' in notice.data, false)
  assert.deepEqual(notice.data.restoredSourceSeqs, [])
})

test('(a)/(b) 判定与「有没有 cap」无关的退化形态：只有 replayable 的旧 plan 仍判停用', () => {
  // 历史调用形态：手写 plan（没有 pendingTurnsAfterCap 字段）走空重放 → 维持旧文案。
  // 这是向后兼容路径（旧测试/旧调用方），不因新字段缺失而崩。
  const info = restoreNoticeInfo({ restoreSeq: 9, startSeq: 3, endSeq: 4, replayable: [], skipped: 0, upToSeq: 4 })
  assert.equal(info.stopped, true)
  assert.match(info.text, /无可重放/)
})

test('宿主校验：带 stopped:true 的停用通知必须通过格式/运行时闸（附加字段向后兼容）', { skip: hostSkip }, () => {
  const events = twoPendingTurns()
  const sid = 'session-00000000-0000-4000-8000-000000000015'
  let seq = 18
  let time = BASE + 1000
  const push = (type, data, extra) => events.push({ type, seq: seq++, time: time++, data, ...(extra || {}) })
  push('turn/start', { turn: 4, reason: 'message-ops' })
  push('step/start', { turn: 4, step: 1 })
  events.push(
    buildRestoreNoticeEvent({
      seq: seq++,
      time: time++,
      turnStep: { turn: 4, step: 1 },
      text: '宿主校验：停用通知', // 文案本身与宿主无关，重点是附加字段
      restoreSeq: 15,
      restoredSourceSeqs: [],
      stopped: true,
    }),
  )
  push('step/end', { turn: 4, step: 1 })
  push('turn/end', { turn: 4, reason: { kind: 'completed' } })
  assert.equal(events.some(e => e.data && e.data.stopped === true), true, '前置：日志里确有 stopped:true')
  validateHost(header(sid))(events)
})

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))
