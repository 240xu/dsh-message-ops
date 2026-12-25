/**
 * 对抗审计（0.35.0）：applyScriptLive 的**失败原子性**真执行锁。
 *
 * 失败注入点：replace / notice / replay / advance / postamble（step/end、turn/end）。
 * 每个用例都检查：
 *   (a) 窗口闭合调用只发生一次；
 *   (b) state.windowOpened / state.closed 与真实落盘一致；
 *   (c) 原始错误原样上抛（不被 postamble 的 catch 覆盖）；
 *   (d) catch 里不会二次写同一个事件。
 *
 * 0.35.2 起另含两条缺陷回归（带真实宿主校验器）：
 *   - BUG-1：失败闭合必须用**实际打开的 step**（旧实现写 script.finalStep）；
 *   - BUG-2：窗口未打开时不得写任何闭合事件。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { _resetReplaceShape, planNoticeWindow } from '../src/ops-core.js'
import { applyScriptLive, buildCommitScript, buildRestoreScript } from '../src/ops-write.js'
import { findHost, loadHostModules } from './_host.js'

const HOST_INFO = findHost()
const HOST = HOST_INFO.root
const HOST_PRESENT = !!HOST && existsSync(`${HOST}/node_modules/@deepseek-ai/dsh-session/lib/index.js`)

let validateHost = null
if (HOST_PRESENT) {
  const { sessionFormatCatalog, restoreReleasedV4Artifact, assertV4RowAdmission, KNOWN_SESSION_EVENT_TYPES, adoptSessionEvent, foldSurface } = await loadHostModules(HOST)
  const HEADER = { type: 'session', version: 4, id: 'audit-window', createdAt: 1, isSeeded: false, delegationDepth: 0 }
  validateHost = events => {
    for (const row of events) assertV4RowAdmission(row, KNOWN_SESSION_EVENT_TYPES)
    const restore = sessionFormatCatalog.createRestore(HEADER, { recovery: 'strict', validation: 'transformed' })
    for (const row of events) restore.decodeRow(row)
    const artifact = restore.finish()
    restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES)
    for (const event of artifact.events) adoptSessionEvent(event)
    return foldSurface(artifact.events)
  }
}
const hostSkip = HOST_PRESENT ? false : `host checkout not found: ${HOST ?? 'null'} (set DSH_HOST)`

const WIN = { synthetic: true, turn: 2, step: 1 }
const MODEL = { kind: 'model', provider: 'audit', model: 'audit' }

/** 合法空闲夹具（turn 1 完全闭合）：宿主校验器的前缀。 */
function idleBase() {
  return [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
    {
      type: 'system/message',
      seq: 2,
      time: 1002,
      data: { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } },
      surfaceOp: 'append',
    },
    {
      type: 'user/message',
      seq: 3,
      time: 1003,
      data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q' }] },
      surfaceOp: 'append',
    },
    {
      type: 'assistant/message',
      seq: 4,
      time: 1004,
      data: { turn: 1, step: 1, stream: [], message: { id: 'a', role: 'assistant', source: MODEL, content: [{ type: 'text', text: 'a' }] } },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 5, time: 1005, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 6, time: 1006, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

/** 把 live 实际落盘的事件接在合法前缀后，用真实宿主校验器验。 */
function validateAppended(emitted) {
  const events = idleBase()
  let seq = events.length
  for (const e of emitted) {
    const row = { type: e.type, seq: seq++, time: 2000 + seq, data: e.data }
    if (e.surfaceOp !== undefined) row.surfaceOp = e.surfaceOp
    if (e.sourceEventSeqs !== undefined) row.sourceEventSeqs = e.sourceEventSeqs
    events.push(row)
  }
  return validateHost(events)
}

const restorePlan = () => ({
  restoreSeq: 20,
  startSeq: 3,
  endSeq: 4,
  turnStep: { turn: WIN.turn, step: WIN.step },
  replayable: [
    { seq: 3, role: 'user', type: 'user/message', text: '问一', source: { kind: 'user' } },
    { seq: 4, role: 'assistant', type: 'assistant/message', text: '答一', source: MODEL },
    { seq: 5, role: 'user', type: 'user/message', text: '问二', source: { kind: 'user' } },
    { seq: 6, role: 'assistant', type: 'assistant/message', text: '答二', source: MODEL },
  ],
  skipped: 0,
  discard: false,
})

/**
 * 假引擎：failOn(type, data) 命中的 append 抛错（不落盘）。
 * @returns {{session:object, attempts:Array, log:Array}}
 */
function makeSession(failOn) {
  let seq = 100
  const attempts = []
  const log = []
  const session = {
    append(type, data, opts) {
      const drop = failOn ? !!failOn(type, data) : false
      attempts.push({ type, step: data && data.step, drop })
      if (drop) throw new Error('engine rejected ' + type)
      const event = { type, seq: seq++, time: 5000 + seq, data }
      if (opts && opts.surfaceOp !== undefined) event.surfaceOp = opts.surfaceOp
      if (opts && opts.sourceEventSeqs !== undefined) event.sourceEventSeqs = opts.sourceEventSeqs
      log.push(event)
      return event
    },
  }
  return { session, attempts, log }
}

function run(script, failOn) {
  _resetReplaceShape()
  const { session, attempts, log } = makeSession(failOn)
  const state = { windowOpened: false, closed: false, emitted: [] }
  let error = null
  try {
    applyScriptLive(session, script, state)
  } catch (e) {
    error = e
  }
  return { state, attempts, log, error }
}

const commitScript = () =>
  buildCommitScript({
    mode: 'revert',
    seq: 3,
    win: WIN,
    plan: { startSeq: 3, endSeq: 4, shadowedSeqs: [3, 4] },
  })

test('(a)(b)(c)(d) replace 抛错：窗口恰好闭合一次，state 正确，原始错误上抛', () => {
  const { state, attempts, log, error } = run(commitScript(), (type, data) => type === 'system/message' && data && data.opsMarker)
  assert.equal(error && error.message, 'engine rejected system/message', '原始错误必须原样上抛')
  assert.equal(state.windowOpened, true)
  assert.equal(state.closed, true)
  assert.equal(attempts.filter(a => a.type === 'step/end').length, 1, '闭合只能写一次')
  assert.equal(attempts.filter(a => a.type === 'turn/end').length, 1, '闭合只能写一次')
  assert.deepEqual(log.map(e => e.type), ['turn/start', 'step/start', 'step/end', 'turn/end'], '失败后只剩一个合法空窗口')
})

test('宿主契约：replace 抛错后的合法空窗口通过宿主校验器', { skip: hostSkip }, () => {
  const { log } = run(commitScript(), (type, data) => type === 'system/message' && data && data.opsMarker)
  assert.doesNotThrow(() => validateAppended(log))
})

test('(a)(b)(c)(d) restore notice 抛错：闭合一次、原始错误、无二次写', () => {
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const { state, attempts, log, error } = run(script, (type, data) => type === 'system/message' && data && data.restoresSeq === 20)
  assert.equal(error && error.message, 'engine rejected system/message')
  assert.equal(state.windowOpened, true)
  assert.equal(state.closed, true)
  // notice 是最后一步：引擎拒绝它时重放已落盘。失败记账 notice 也会被同一引擎拒绝，
  // 因此必须留下可诊断状态（accountingFailed），而不是静默。
  assert.equal(state.accountingWritten, false, '记账未成功必须如实标记')
  assert.ok(state.accountingFailed, '记账失败原因必须可读: ' + state.accountingFailed)
  assert.ok(state.replayedSeqs.length >= 1, '实际落盘的重放副本数要记账（fixture 有 4 条候选）')
  assert.ok(attempts.filter(a => a.type === 'turn/end').length <= 1, 'turn/end 至多一次')
})

test('(a)(b)(c)(d) restore replay 抛错：notice 已落、后续重放停止、闭合一次', () => {
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const { state, attempts, log, error } = run(script, type => type === 'assistant/message')
  assert.equal(error && error.message, 'engine rejected assistant/message')
  assert.equal(state.closed, true)
  assert.equal(attempts.filter(a => a.type === 'step/end').length, 1)
  assert.equal(attempts.filter(a => a.type === 'turn/end').length, 1)
  assert.equal(log.filter(e => e.type === 'assistant/message').length, 0, '被拒的 replay 不得落盘')
})

test('(a) advance 的 step/start 抛错：只写 advance 的一次 step/end，闭合只补 turn/end', () => {
  // 0.35.2：advance 的 step/end 已成功 → 此时没有打开的 step，闭合不能补 step/end。
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const { state, attempts, log, error } = run(script, (type, data) => type === 'step/start' && data && data.step === 2)
  assert.equal(error && error.message, 'engine rejected step/start')
  assert.equal(state.closed, true)
  assert.equal(state.stepOpened, null, 'step/start 失败后没有打开的 step')
  assert.equal(attempts.filter(a => a.type === 'step/end').length, 1, 'advance 的 step/end 一次；闭合不得再写')
  // 0.52.1（disk-audit）：此前的重放副本已落盘，但 step 没开就写不了记账 notice。
  // 唯一合法的补救是重开刚刚被拒的那个 step（同一个 step 号）→ 至多重试一次；
  // 引擎持续拒绝时如实记 accountingFailed，不伪造新 step 号。
  assert.equal(
    attempts.filter(a => a.type === 'step/start' && a.step === 2).length,
    2,
    '失败的 step/start 只允许为补记账重试一次',
  )
  assert.equal(state.accountingWritten, false, 'step 打不开就不能写记账 notice')
  assert.ok(state.accountingFailed, '重开失败必须留下可诊断原因')
  assert.equal(attempts.filter(a => a.type === 'step/start' && a.step === 3).length, 0, '不得伪造新的 step 号')
  assert.equal(attempts.filter(a => a.type === 'turn/end').length, 1)
})

test('宿主契约：advance 的 step/start 抛错后闭合窗口通过宿主校验器（turn/end 可在无 open step 时闭合）', { skip: hostSkip }, () => {
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const { log } = run(script, (type, data) => type === 'step/start' && data && data.step === 2)
  assert.doesNotThrow(() => validateAppended(log), 'turn/end 可在无 open step 时闭合')
})

test('0.52.1：advance 的 step/start 瞬时失败 → 重开 step 补记账，重试不再重复重放', { skip: hostSkip }, () => {
  // disk-audit 构造：此前的重放副本已落盘，但 advance 的 step/start 被拒 → 没有打开的
  // step 就写不了 system/message 记账 notice。旧实现直接放弃记账，下一次 restore 的
  // restoredSeqs 为空 → 把同一批消息再重放一遍（重复副本）。修复：按刚刚失败的那个
  // step 号重开一次（step/end 之后引擎期望的正是它），补记账后正常闭合。
  _resetReplaceShape()
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const { session, attempts, log } = makeSession()
  const realAppend = session.append
  let failedOnce = false
  session.append = (type, data, opts) => {
    if (type === 'step/start' && data && data.step === 2 && !failedOnce) {
      failedOnce = true
      throw new Error('transient flush failure')
    }
    return realAppend(type, data, opts)
  }
  const state = { windowOpened: false, closed: false, emitted: [] }
  assert.throws(() => applyScriptLive(session, script, state), /transient flush failure/, '原始错误必须原样上抛')
  assert.equal(state.closed, true, '补记账后窗口必须正常闭合')
  assert.equal(state.accountingWritten, true, '重开 step 成功 → 记账 notice 必须落盘')
  assert.equal(state.accountingFailed, undefined)
  const notice = log.find(e => e.type === 'system/message' && e.data.restoresSeq === 20)
  assert.ok(notice, '必须有记账 notice')
  assert.deepEqual(notice.data.restoredSourceSeqs, [3, 4, 5], '只记账实际落盘的三条副本')
  assert.equal(notice.data.step, 2, '记账写在重开的 step')
  assert.equal(attempts.filter(a => a.type === 'step/start').length, 2, '重开恰好一次')
  assert.equal(attempts.filter(a => a.type === 'step/end').length, 2, 'advance 的 step/end + 闭合重开 step')
  assert.equal(attempts.filter(a => a.type === 'turn/end').length, 1, '闭合只写一次')
  assert.doesNotThrow(() => validateAppended(log), '宿主校验器必须接受「重开 step + 记账 + 闭合」的日志')
})

test('(d) postamble step/end 被拒：吞掉、不重试、整体不抛，但**不得谎报 closed**', () => {
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const { state, attempts, error } = run(script, (type, data) => type === 'step/end' && data && data.step === 2)
  assert.equal(error, null, 'postamble 失败不能把成功的核心写入改成错误')
  // 0.39.5（srv-audit D2）：窗口没闭合必须如实记账（旧实现恒 closed=true，
  // 调用方据此推进游标 → 宿主下一轮后整份日志不可加载）。
  assert.equal(state.closed, false, '有闭合失败时 closed 必须为 false')
  assert.deepEqual(state.closeFailures.map(f => f.kind), ['step/end'], '失败明细要能定位')
  assert.equal(attempts.filter(a => a.type === 'step/end').length, 2, 'advance 的 step/end + 失败一次的 postamble step/end')
  assert.equal(attempts.filter(a => a.type === 'turn/end').length, 1, 'turn/end 仍要尝试（且只一次）')
})

test('(d) postamble turn/end 被拒：吞掉、不重试、整体不抛，但**不得谎报 closed**', () => {
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const { state, attempts, error } = run(script, type => type === 'turn/end')
  assert.equal(error, null)
  assert.equal(state.closed, false, 'turn/end 未落盘 → 窗口未闭合')
  assert.deepEqual(state.closeFailures.map(f => f.kind), ['turn/end'])
  assert.equal(attempts.filter(a => a.type === 'turn/end').length, 1, '失败的 turn/end 不得重试')
})

test('BUG-2 回归：turn/start 被拒后不得写任何闭合事件', () => {
  // 0.35.2 修复：closeWindow 入口先判 windowOpened；否则会落出无窗口的
  // step/end + turn/end，宿主判 `step/end does not match an open turn and step`。
  const { state, attempts, log, error } = run(commitScript(), type => type === 'turn/start')
  assert.equal(error && error.message, 'engine rejected turn/start')
  assert.equal(state.windowOpened, false, 'turn/start 没落盘 → windowOpened=false')
  assert.deepEqual(log, [], '窗口从未打开 → 一个事件都不该落盘')
  assert.equal(attempts.filter(a => a.type === 'step/end' || a.type === 'turn/end').length, 0, '不得尝试闭合')
})

test('BUG-1 回归：restore 中途失败按**实际打开的 step** 闭合，宿主接受', { skip: hostSkip }, () => {
  // 0.35.2 修复：closeWindow 用 state.stepOpened，而不是 script.finalStep。
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  assert.equal(script.finalStep, 2, '前置：两条助手 → finalStep=2')
  const { log } = run(script, (type, data) => type === 'system/message' && data && data.restoresSeq === 20)
  const stepEnd = log.find(e => e.type === 'step/end')
  assert.equal(stepEnd.data.step, 1, '实际只开到 step 1，就必须闭合到 step 1')
  assert.doesNotThrow(() => validateAppended(log), '宿主校验器必须接受（整份会话可加载）')
})

test('失败路径只闭合到实际打开的 step（0.35.2 回归）', { skip: hostSkip }, () => {
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const { log } = run(script, (type, data) => type === 'system/message' && data && data.restoresSeq === 20)
  assert.doesNotThrow(() => validateAppended(log))
})

test('新宿主契约（0.2.3）：重放的 user/assistant 事件必须被 adoptSessionEvent 接受', { skip: hostSkip }, () => {
  // 0.2.3-alpha.3 收紧 assertMessageEventShape：user/message 的消息本体就是 data，
  // 必须有 id/role/source/content；assistant 需 model source + provider/model。
  // 重放副本由 buildReplayEvent 生成，这里用真实宿主校验整条链路（含 id）。
  const script = buildRestoreScript({ win: WIN, plan: restorePlan() })
  const emitted = []
  const session = {
    append(type, data, opts) {
      const event = { type, seq: 100 + emitted.length, time: 3000 + emitted.length, data }
      if (opts && opts.surfaceOp !== undefined) event.surfaceOp = opts.surfaceOp
      if (opts && opts.sourceEventSeqs !== undefined) event.sourceEventSeqs = opts.sourceEventSeqs
      emitted.push(event)
      return event
    },
  }
  applyScriptLive(session, script)
  const f = () => validateAppended(emitted)
  assert.doesNotThrow(f, '宿主必须接受重放副本（id/role/source/content 齐全）')
  const replayIds = emitted
    .filter(e => e.type === 'user/message' || e.type === 'assistant/message')
    .map(e => (e.type === 'user/message' ? e.data.id : e.data.message && e.data.message.id))
  assert.equal(replayIds.length, script.steps.filter(x => x.form === 'replay').length, '每条 replay 一步')
  assert.ok(replayIds.every(id => typeof id === 'string' && id.length > 0), '每条重放副本都必须带非空 message id')
})
