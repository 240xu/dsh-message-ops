/**
 * 增量派生（audit D6）的等价性矩阵：写批次并入旧派生 vs 全量重算。
 *
 * 锁定：
 *   1. 每一类写批次（revert/delete/restore 整段/按轮/多 assistant/discard/零可重放/
 *      superseded/连续两次/committed）都与 `deriveFromEvents(header, [...pre, ...batch])`
 *      逐字段 deepEqual；
 *   2. 旧派生对象、旧文本索引**不被改写**；新派生不持有 raw events、键契约不变；
 *   3. 连续两次 apply（第二次不再传 ctx.events）仍等价；同一 base 的分支 apply 互不影响；
 *   4. 任何无法证明等价的输入（未知类型、非自有 replace、批次 seq 不连续、事件对不上
 *      派生）都抛 NotIncrementalError，调用方据此退回全量重建。
 *
 * 「全量」一侧直接落两份真实日志：prefix 一份、prefix+batch 一份（或用 diskAppend 同款
 * 写法追加一帧），再用 index.js 的 loadDerived 读出来对照 —— 对照的是 deriveFromEvents
 * 的真实输出（含 frameCount/partial/sessionTitle），不是测试自造的期望。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'

process.env.DSH_HOME = makeTempDir('dsh-msgops-incr-')

const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')
const { NotIncrementalError, applyDerivedBatch, derivedTextsOf, primeDerivedIncremental } = await import('../src/derived-incremental.js')
const { buildCommitScript, buildRestoreScript, materializeDisk } = await import('../src/ops-write.js')
const {
  nextSeqFrom,
  planDeleteFromEvents,
  planNoticeWindow,
  planRestore,
  planRevertFromEvents,
  restoreProgress,
} = await import('../src/ops-core.js')

const BASE = 1790000000000
const HEADER = {
  type: 'session',
  version: 4,
  id: 'session-00000000-1111-2222-3333-444444444444',
  createdAt: 1234,
  cwd: '/tmp/derived-incremental',
  delegationDepth: 0,
  isSeeded: false,
}
const MODEL = { kind: 'model', provider: 'incr', model: 'incr' }

/** 事件工厂（time 只影响行上的 time 字段，两侧必须同源）。 */
function ev(seq, type, data, extra) {
  return { type, seq, time: BASE + seq, data, ...(extra || {}) }
}

/**
 * 正常多轮对话：每轮 turn/start → step/start → user → assistant → tool/call →
 * tool/result → step/end → turn/end（8 事件/轮，turn 递增、结尾闭合）。
 * @param {{turns?:number}} [options] 轮数
 * @returns {Array} 事件流
 */
function conversation({ turns = 3 } = {}) {
  const events = []
  let seq = 0
  const push = (type, data, extra) => events.push(ev(seq++, type, data, extra))
  for (let turn = 1; turn <= turns; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push(
      'user/message',
      { id: `u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `问题${turn}：第 ${turn} 轮提问` }] },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      {
        turn,
        step: 1,
        stream: [],
        message: { id: `a${turn}`, role: 'assistant', source: MODEL, content: [{ type: 'text', text: `回答${turn}：第 ${turn} 轮回答` }] },
      },
      { surfaceOp: 'append' },
    )
    push('tool/call', { turn, step: 1, callId: `c${turn}`, name: 'bash' })
    push('tool/result', { turn, step: 1, callId: `c${turn}`, content: [{ type: 'text', text: `结果${turn}` }] }, { surfaceOp: 'append' })
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return events
}

/** 会话最后一个 turn 仍开着（turn/start + step/start + user + assistant）。 */
function openTurnTail(events, turn) {
  const out = events.slice()
  const push = (type, data, extra) => out.push(ev(nextSeqFrom(out), type, data, extra))
  push('turn/start', { turn })
  push('step/start', { turn, step: 1 })
  push(
    'user/message',
    { id: `u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `问题${turn}：开着的轮` }] },
    { surfaceOp: 'append' },
  )
  push(
    'assistant/message',
    { turn, step: 1, stream: [], message: { id: `a${turn}`, role: 'assistant', source: MODEL, content: [{ type: 'text', text: `回答${turn}：开着的轮` }] } },
    { surfaceOp: 'append' },
  )
  return out
}

/** 只遮蔽不可重放节点的流：system/developer/tool/result（revert 目标是 system/message）。 */
function nonReplayableStream() {
  const events = []
  let seq = 0
  const push = (type, data, extra) => events.push(ev(seq++, type, data, extra))
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push(
    'user/message',
    { id: 'u0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问题0：系统提示之前的提问' }] },
    { surfaceOp: 'append' },
  )
  push(
    'system/message',
    { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '系统提示' }] } },
    { surfaceOp: 'append' },
  )
  push(
    'developer/message',
    { turn: 1, step: 1, message: { id: 'dev', role: 'developer', source: { kind: 'developer' }, content: [{ type: 'tool-addition', toolName: 'bash' }] } },
    { surfaceOp: 'append' },
  )
  push('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash' })
  push('tool/result', { turn: 1, step: 1, callId: 'c1', content: [] }, { surfaceOp: 'append' })
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return events
}

let logCounter = 0
/**
 * 写一份真实会话日志（header 帧 + 单事件帧）。
 * @param {Array} events 事件
 * @returns {string} 日志路径
 */
function writeLog(events) {
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-incr')
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, `session-${String(logCounter++).padStart(4, '0')}.v4.jsonl.zstd`)
  fs.writeFileSync(logPath, encodeSessionFile(HEADER, events))
  return logPath
}

/** diskAppend 的同款写法：整批事件一个 frame（bodyFrames +1）。 */
function appendFrame(logPath, batch) {
  const jsonl = batch.map(e => JSON.stringify(e)).join('\n') + '\n'
  fs.appendFileSync(logPath, zstdCompressSync(Buffer.from(jsonl, 'utf8')))
}

/**
 * 造 commit（revert/delete）批次：与 runDiskWrite 完全同一条物化路径。
 * @param {Array} events 当前事件流
 * @param {number} targetSeq 目标 seq
 * @param {'revert'|'delete'} [mode] 操作
 * @returns {{batch:Array, markerSeq:number|null, win:object, plan:object}} 批次
 */
function commitBatch(events, targetSeq, mode = 'revert') {
  const win = planNoticeWindow(events)
  const plan = mode === 'delete' ? planDeleteFromEvents(events, targetSeq) : planRevertFromEvents(events, targetSeq)
  const script = buildCommitScript({ mode, seq: targetSeq, win, plan })
  const materialized = materializeDisk(script, { startSeq: nextSeqFrom(events), baseTime: BASE + 5000, version: 4 })
  return { batch: materialized.batch, markerSeq: materialized.markerSeq, win, plan }
}

/**
 * 造 restore 批次（含 discard / 按轮 / 零可重放）。
 * @param {Array} events 当前事件流（含 marker）
 * @param {number} restoreSeq marker seq
 * @param {number|undefined} upToSeq 按轮步进上限
 * @param {boolean} [discard] 停用
 * @returns {{batch:Array, win:object, plan:object}} 批次
 */
function restoreBatch(events, restoreSeq, upToSeq, discard = false) {
  const win = planNoticeWindow(events)
  const progress = restoreProgress(events, restoreSeq)
  const plan = planRestore(events, restoreSeq, upToSeq, progress ? progress.restoredSeqs : null)
  plan.turnStep = { turn: win.turn, step: win.step }
  if (discard) plan.discard = true
  const script = buildRestoreScript({ win, plan })
  const materialized = materializeDisk(script, { startSeq: nextSeqFrom(events), baseTime: BASE + 9000, version: 4 })
  return { batch: materialized.batch, win, plan }
}

/** 取事件流里第一条自有 replace marker 的 seq。 */
function markerSeqOf(events) {
  return events.find(e => e && e.type === 'system/message' && e.surfaceOp && e.surfaceOp.op === 'replace').seq
}

/**
 * 做一次 parity：prefix 派生 + apply(batch) 必须与全量派生逐字段相等。
 * @param {string} name 场景名（断言信息用）
 * @param {Array} prefixEvents 批次之前的事件
 * @param {Array} batch 批次
 * @param {{appendFrame?:boolean, prime?:boolean, texts?:Map}} [options]
 * @returns {Promise<object>} 增量派生
 */
async function parity(name, prefixEvents, batch, options = {}) {
  let prefixDerived
  let fullDerived
  let framesAdded
  if (options.appendFrame) {
    // 与生产同形：同一份文件追加一帧 → 全量侧 frameCount 也会 +1。
    const logPath = writeLog(prefixEvents)
    prefixDerived = await _internals.loadDerived(logPath)
    appendFrame(logPath, batch)
    fullDerived = await _internals.loadDerived(logPath)
    framesAdded = 1
  } else {
    prefixDerived = await _internals.loadDerived(writeLog(prefixEvents))
    fullDerived = await _internals.loadDerived(writeLog(prefixEvents.concat(batch)))
  }
  const prefixTexts = options.texts instanceof Map ? options.texts : _internals.derivedTexts.get(prefixDerived)
  const fullTexts = _internals.derivedTexts.get(fullDerived)
  assert.ok(prefixTexts instanceof Map, `${name}: prefix 派生没有文本索引`)
  if (options.prime) assert.equal(primeDerivedIncremental(prefixDerived, prefixEvents), true, `${name}: prime 失败`)
  const derivedSnapshot = structuredClone(prefixDerived)
  const textsSnapshot = new Map(prefixTexts)
  const inc = applyDerivedBatch(prefixDerived, batch, {
    events: options.noEvents ? undefined : prefixEvents,
    texts: prefixTexts,
    ...(framesAdded !== undefined ? { framesAdded } : {}),
    register: (next, texts) => _internals.derivedTexts.set(next, texts),
  })
  assert.deepEqual(prefixDerived, derivedSnapshot, `${name}: 入参派生对象被改写了`)
  assert.deepEqual(prefixTexts, textsSnapshot, `${name}: 入参文本索引被改写了`)
  assert.deepEqual(inc, fullDerived, `${name}: 增量派生与全量派生不等价`)
  assert.deepEqual(derivedTextsOf(inc), fullTexts, `${name}: 文本索引与全量派生不等价`)
  assert.equal(_internals.derivedTexts.get(inc), derivedTextsOf(inc), `${name}: register 未登记新派生的文本索引`)
  assert.deepEqual(Object.keys(inc).sort(), Object.keys(fullDerived).sort(), `${name}: 派生对象的键契约变了`)
  assert.ok(!('events' in inc), `${name}: 派生对象不得持有 raw events`)
  return inc
}

test('1 · 普通 revert 批次（合成 turn + 多节点 replace）', async () => {
  const prefix = conversation({ turns: 3 })
  const target = prefix.find(e => e.type === 'user/message' && e.data.id === 'u2').seq
  const { batch, markerSeq } = commitBatch(prefix, target)
  const inc = await parity('revert', prefix, batch)
  const marker = inc.messages.find(m => m.seq === markerSeq)
  assert.equal(marker.marker, true)
  assert.deepEqual(marker.range, { startSeq: target, endSeq: 21 })
  assert.equal(marker.restoreComplete, false)
  assert.equal(marker.pendingTurns.length, 2, 'pending 应覆盖 turn2 + turn3 两轮')
  assert.ok(marker.superseded === undefined)
  // 遮蔽集必须覆盖区间内的 tool/result（0.8.2 的整份日志拒绝事故）
  for (const seq of [13, 21]) assert.ok(inc.shadowed.has(seq), `tool/result seq ${seq} 应被遮蔽`)
})

test('2 · delete 批次（单节点 replace）', async () => {
  const prefix = conversation({ turns: 2 })
  const target = prefix.find(e => e.type === 'user/message' && e.data.id === 'u1').seq
  const { batch, markerSeq } = commitBatch(prefix, target, 'delete')
  const inc = await parity('delete', prefix, batch)
  assert.deepEqual(inc.messages.find(m => m.seq === markerSeq).range, { startSeq: target, endSeq: target })
})

test('3 · 会话 turn 开着时 revert（无合成 turn 的批次）', async () => {
  const prefix = openTurnTail(conversation({ turns: 2 }), 3)
  const target = prefix.filter(e => e.type === 'user/message').at(-1).seq
  const { batch } = commitBatch(prefix, target)
  assert.equal(batch.length, 1, '窗口已开着 → 批次只有 marker 一条')
  const inc = await parity('open-turn revert', prefix, batch)
  const marker = inc.messages.at(-1)
  assert.equal(marker.turn, 3)
  assert.equal(marker.syntheticTurn, undefined, '真实 turn 不是合成 turn')
  assert.equal(marker.turnStartSeq, prefix.find(e => e.type === 'turn/start' && e.data.turn === 3).seq)
})

test('4 · 整段恢复（逐条重放 + 按 step 推进 + notice）', async () => {
  const prefix = conversation({ turns: 3 })
  const target = prefix.find(e => e.type === 'user/message' && e.data.id === 'u2').seq
  const committed = prefix.concat(commitBatch(prefix, target).batch)
  const markerSeq = markerSeqOf(committed)
  const { batch } = restoreBatch(committed, markerSeq)
  const inc = await parity('restore full', committed, batch)
  const marker = inc.messages.find(m => m.seq === markerSeq)
  assert.equal(marker.restoreComplete, true)
  assert.deepEqual(marker.pendingTurns, [])
  // 恢复副本：user 副本仍 kind:'user' 且带 replayedFrom；assistant 走 advance 多 step
  // `replayed` 只标注 user 副本（assistant 副本按原 source 重放，界面上仍是助手回答）。
  const userCopies = inc.messages.filter(m => m.replayed === true)
  assert.equal(userCopies.length, 2, '两轮各一条用户提问副本')
  assert.equal(userCopies[0].replayedFrom, target)
  assert.equal(inc.messages.filter(m => m.role === 'assistant' && m.seq > markerSeq).length, 2)
})

test('5 · 按轮恢复（marker 仍 pending，pendingTurns 只减不多）', async () => {
  const prefix = conversation({ turns: 3 })
  const target = prefix.find(e => e.type === 'user/message' && e.data.id === 'u2').seq
  const committed = prefix.concat(commitBatch(prefix, target).batch)
  const markerSeq = markerSeqOf(committed)
  const progress = restoreProgress(committed, markerSeq)
  // upTo 落在第一轮的 assistant：这一轮（user+assistant）全部重放，下一轮仍 pending。
  const upTo = progress.pendingSeqs[1]
  const { batch } = restoreBatch(committed, markerSeq, upTo)
  const inc = await parity('restore by turn', committed, batch)
  const marker = inc.messages.find(m => m.seq === markerSeq)
  assert.equal(marker.restoreComplete, false, '还有下一轮没恢复')
  assert.equal(marker.pendingTurns.length, 1)
  assert.equal(marker.pendingTurns[0].upTo, progress.pendingSeqs.at(-1))
})

test('6 · 多 assistant 恢复（advance/多 step）', async () => {
  const prefix = conversation({ turns: 3 })
  const target = prefix.find(e => e.type === 'user/message' && e.data.id === 'u1').seq
  const committed = prefix.concat(commitBatch(prefix, target).batch)
  const markerSeq = markerSeqOf(committed)
  const progress = restoreProgress(committed, markerSeq)
  const assistants = committed.filter(e => e.type === 'assistant/message' && progress.pendingSeqs.includes(e.seq))
  assert.ok(assistants.length >= 3, '本场景应有多个助手回复')
  const { batch } = restoreBatch(committed, markerSeq)
  const inc = await parity('restore multi-assistant', committed, batch)
  const marker = inc.messages.find(m => m.seq === markerSeq)
  assert.equal(marker.restoreComplete, true)
  assert.equal(marker.pendingTurns.length, 0)
})

test('7 · discard 批次（不重放、仅停用）', async () => {
  const prefix = conversation({ turns: 3 })
  const target = prefix.find(e => e.type === 'user/message' && e.data.id === 'u2').seq
  const committed = prefix.concat(commitBatch(prefix, target).batch)
  const markerSeq = markerSeqOf(committed)
  const { batch } = restoreBatch(committed, markerSeq, undefined, true)
  const inc = await parity('discard', committed, batch)
  const marker = inc.messages.find(m => m.seq === markerSeq)
  assert.equal(marker.restoreComplete, true, 'discard 也算完成（标记停用）')
  assert.ok(inc.messages.some(m => m.restoresSeq === markerSeq && m.seq > markerSeq), 'discard 必须落 notice')
  assert.equal(inc.messages.filter(m => m.replayed === true).length, 0, 'discard 不得产生重放副本')
})

test('8 · 零可重放 notice（区间只有 system/developer/tool 事件）', async () => {
  const prefix = nonReplayableStream()
  const target = prefix.find(e => e.type === 'system/message').seq
  const committed = prefix.concat(commitBatch(prefix, target).batch)
  const markerSeq = markerSeqOf(committed)
  const { batch, plan } = restoreBatch(committed, markerSeq)
  assert.equal(plan.replayable.length, 0)
  const inc = await parity('empty replayable', committed, batch)
  const marker = inc.messages.find(m => m.seq === markerSeq)
  assert.equal(marker.restoreComplete, true)
  assert.deepEqual(marker.pendingTurns, [])
  assert.ok(inc.messages.some(m => m.restoresSeq === markerSeq && m.seq > markerSeq), '空重放也必须落 notice')
})

test('9 · replace 覆盖已存在 marker（superseded）', async () => {
  const prefix = conversation({ turns: 3 })
  const firstTarget = prefix.find(e => e.type === 'user/message' && e.data.id === 'u3').seq
  const afterFirst = prefix.concat(commitBatch(prefix, firstTarget).batch)
  const marker1 = markerSeqOf(afterFirst)
  const secondTarget = prefix.find(e => e.type === 'user/message' && e.data.id === 'u1').seq
  const { batch } = commitBatch(afterFirst, secondTarget)
  const inc = await parity('superseded', afterFirst, batch)
  const first = inc.messages.find(m => m.seq === marker1)
  assert.equal(first.superseded, true, '旧 marker 被后续回撤遮蔽 → superseded')
  const second = inc.messages.at(-1)
  assert.equal(second.marker, true)
  assert.ok(second.superseded === undefined, '新 marker 不能被更早的事件取代')
})

test('10 · 连续两次 apply（第二次不再传 ctx.events，且帧数连续记账）', async () => {
  const prefix = conversation({ turns: 3 })
  const target = prefix.find(e => e.type === 'user/message' && e.data.id === 'u2').seq
  const firstBatch = commitBatch(prefix, target).batch
  const firstInc = await parity('two-step/1', prefix, firstBatch)
  const committed = prefix.concat(firstBatch)
  const markerSeq = markerSeqOf(committed)
  const secondBatch = restoreBatch(committed, markerSeq).batch
  // 全量侧：先写 committed 日志，再按 diskAppend 追加第二帧。
  const logPath = writeLog(committed)
  appendFrame(logPath, secondBatch)
  const full2 = await _internals.loadDerived(logPath)
  const inc2 = applyDerivedBatch(firstInc, secondBatch, {
    framesAdded: 1,
    texts: derivedTextsOf(firstInc),
    register: (next, texts) => _internals.derivedTexts.set(next, texts),
  })
  assert.deepEqual(inc2, full2, '第二次（无 ctx.events）apply 与全量不等价')
  assert.deepEqual(derivedTextsOf(inc2), _internals.derivedTexts.get(full2))
  assert.equal(inc2.frameCount, 2, '两次 apply 的帧数应与磁盘真实帧数一致')
  assert.equal(inc2.messages.find(m => m.seq === markerSeq).restoreComplete, true)
})

test('11 · 同一 base 派生被两个分支 apply：互不影响', async () => {
  const prefix = conversation({ turns: 3 })
  const targetA = prefix.find(e => e.type === 'user/message' && e.data.id === 'u2').seq
  const targetB = prefix.find(e => e.type === 'user/message' && e.data.id === 'u1').seq
  const batchA = commitBatch(prefix, targetA).batch
  const batchB = commitBatch(prefix, targetB).batch
  const base = await _internals.loadDerived(writeLog(prefix))
  const baseTexts = _internals.derivedTexts.get(base)
  const fullA = await _internals.loadDerived(writeLog(prefix.concat(batchA)))
  const fullB = await _internals.loadDerived(writeLog(prefix.concat(batchB)))
  const incA = applyDerivedBatch(base, batchA, { events: prefix, texts: baseTexts })
  const incB = applyDerivedBatch(base, batchB, { events: prefix, texts: baseTexts })
  assert.deepEqual(incA, fullA)
  assert.deepEqual(incB, fullB)
  // B 之后再从同一个 base 重做 A：状态不能被 B 污染
  const againA = applyDerivedBatch(base, batchA, { events: prefix, texts: baseTexts })
  assert.deepEqual(againA, fullA, 'base 的增量状态被另一个分支污染了')
})

test('12 · 新真实用户输入把旧 marker 翻成 committed', async () => {
  const prefix = conversation({ turns: 1 })
  const target = prefix.find(e => e.type === 'user/message').seq
  const committed = prefix.concat(commitBatch(prefix, target).batch)
  const markerSeq = markerSeqOf(committed)
  const batch = [
    ev(
      nextSeqFrom(committed),
      'user/message',
      { id: 'u-new', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '新问题' }] },
      { surfaceOp: 'append' },
    ),
  ]
  const inc = await parity('committed by new user input', committed, batch)
  assert.equal(inc.messages.find(m => m.seq === markerSeq).committed, true)
})

test('13 · session/title 批次：标题折叠到最后一条非空', async () => {
  const prefix = conversation({ turns: 1 })
  const seq = nextSeqFrom(prefix)
  const batch = [
    ev(seq, 'session/title', { title: '第一标题' }),
    ev(seq + 1, 'session/title', { title: '   ' }),
    ev(seq + 2, 'session/title', { title: '最终标题' }),
  ]
  const inc = await parity('session title', prefix, batch)
  assert.equal(inc.sessionTitle, '最终标题')
})

test('14 · 写盘帧记账：追加一帧后 frameCount/partial 与全量读盘一致', async () => {
  const prefix = conversation({ turns: 2 })
  const target = prefix.find(e => e.type === 'user/message').seq
  const { batch } = commitBatch(prefix, target)
  const inc = await parity('framesAdded', prefix, batch, { appendFrame: true })
  assert.equal(inc.frameCount, 2, 'body 帧数 = 1 + 本次追加的 1 帧')
  assert.equal(inc.partial, false)
})

test('15 · prime 之后不带 ctx.events 也能 apply，且 prime 幂等', async () => {
  const prefix = conversation({ turns: 2 })
  const target = prefix.find(e => e.type === 'user/message').seq
  const { batch } = commitBatch(prefix, target)
  const derived = await _internals.loadDerived(writeLog(prefix))
  assert.equal(primeDerivedIncremental(derived, prefix), true)
  assert.equal(primeDerivedIncremental(derived, prefix), true, 'prime 必须幂等')
  const inc = applyDerivedBatch(derived, batch, { texts: _internals.derivedTexts.get(derived) })
  const full = await _internals.loadDerived(writeLog(prefix.concat(batch)))
  assert.deepEqual(inc, full)
})

test('16 · 不可增量的输入一律抛 NotIncrementalError（调用方退回全量重建）', async () => {
  const prefix = conversation({ turns: 2 })
  const derived = await _internals.loadDerived(writeLog(prefix))
  const texts = _internals.derivedTexts.get(derived)
  const next = nextSeqFrom(prefix)
  const step = () => [ev(next, 'step/end', { turn: 1, step: 1 })]
  const assertBail = (label, fn) => {
    assert.throws(fn, error => {
      assert.equal(error instanceof NotIncrementalError, true, label + ' 应抛 NotIncrementalError')
      assert.equal(error.name, 'NotIncrementalError')
      return true
    }, label)
  }
  // 无状态且无 events：用一个**未 prime 过**的派生（loadDerived 现在会在读盘时预热状态，
  // 所以这里显式构造一份裸派生来覆盖「无状态」分支）
  const bare = (() => {
    const dup = JSON.parse(JSON.stringify(derived))
    return dup
  })()
  assertBail('无状态/无 events', () => applyDerivedBatch(bare, step(), { texts }))
  // prime 之后缺文本索引
  assert.equal(primeDerivedIncremental(derived, prefix), true)
  assertBail('缺 texts', () => applyDerivedBatch(derived, step()))
  // 未知事件类型
  assertBail('未知类型', () => applyDerivedBatch(derived, [ev(next, 'model/usage', {})], { texts }))
  // 非自有 replace（缺 opsMarker 与正文前缀）
  assertBail('非自有 replace', () =>
    applyDerivedBatch(
      derived,
      [ev(next, 'system/message', { turn: 1, step: 1, message: { role: 'system', content: [] } }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } })],
      { texts },
    ),
  )
  // marker 形状但缺 surfaceOp（被宿主剥掉）→ 不能当成普通系统消息静默漏掉一次回撤
  assertBail('marker 缺 surfaceOp', () =>
    applyDerivedBatch(
      derived,
      [
        ev(
          next,
          'system/message',
          { turn: 1, step: 1, opsMarker: 'message-ops/v1', text: '[消息回滚] 已回滚到 seq 1', message: { role: 'system', content: [] } },
          { surfaceOp: 'append' },
        ),
      ],
      { texts },
    ),
  )
  // replace 打在 user/message 上
  assertBail('user replace', () =>
    applyDerivedBatch(derived, [ev(next, 'user/message', { id: 'x', role: 'user', content: [] }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } })], { texts }),
  )
  // 批次 seq 不在派生之后
  assertBail('seq 不追加', () => applyDerivedBatch(derived, [ev(0, 'step/end', { turn: 1, step: 1 })], { texts }))
  // 批次内 seq 非严格递增
  assertBail('seq 乱序', () =>
    applyDerivedBatch(derived, [ev(next + 1, 'step/end', { turn: 1, step: 1 }), ev(next, 'step/start', { turn: 1, step: 1 })], { texts }),
  )
  // events 与派生对不上（行数不同）→ 只在**没有状态**的派生上才会校验 events
  // （loadDerived 现在读盘时预热状态；状态建好后 events 参数被忽略，这是设计）。
  const fresh = JSON.parse(JSON.stringify(derived))
  assertBail('events 对不上', () =>
    applyDerivedBatch(fresh, step(), { events: prefix.slice(0, 3), texts: _internals.derivedTexts.get(derived) }),
  )
})

test('17 · 增量状态跟着派生对象走（第二次 apply 仍可继续增量）', async () => {
  const prefix = conversation({ turns: 1 })
  const target = prefix.find(e => e.type === 'user/message').seq
  const { batch } = commitBatch(prefix, target)
  const first = await _internals.loadDerived(writeLog(prefix))
  const inc1 = applyDerivedBatch(first, batch, { events: prefix, texts: _internals.derivedTexts.get(first) })
  assert.equal(derivedTextsOf(inc1) instanceof Map, true)
  const seq = nextSeqFrom(prefix.concat(batch))
  const secondBatch = [ev(seq, 'step/end', { turn: 1, step: 1 })]
  const inc2 = applyDerivedBatch(inc1, secondBatch, { texts: derivedTextsOf(inc1) })
  const full = await _internals.loadDerived(writeLog(prefix.concat(batch, secondBatch)))
  assert.deepEqual(inc2, full)
})

test('18 · live 派生形状（无 frameCount/partial）：apply 后仍不带这两个键', async () => {
  const prefix = conversation({ turns: 2 })
  const target = prefix.find(e => e.type === 'user/message').seq
  const { batch } = commitBatch(prefix, target)
  const prefixDerived = await _internals.loadDerived(writeLog(prefix))
  const fullDerived = await _internals.loadDerived(writeLog(prefix.concat(batch)))
  // live 派生（deriveFromLive）与磁盘派生的差别就是这两个读取规模字段。
  const asLive = source => {
    const copy = { ...source }
    delete copy.frameCount
    delete copy.partial
    return copy
  }
  const prefixLive = asLive(prefixDerived)
  const fullLive = asLive(fullDerived)
  const texts = _internals.derivedTexts.get(prefixDerived)
  const inc = applyDerivedBatch(prefixLive, batch, { events: prefix, texts })
  assert.deepEqual(inc, fullLive, 'live 形状的派生增量结果与全量派生不等价')
  assert.equal('frameCount' in inc, false, 'live 派生本来没有 frameCount，不得凭空多出来')
  assert.equal('partial' in inc, false)
})

test('19 · 批次只关闭开着的 turn（turn/end）', async () => {
  const prefix = openTurnTail(conversation({ turns: 2 }), 3)
  const seq = nextSeqFrom(prefix)
  const batch = [
    ev(seq, 'step/end', { turn: 3, step: 1 }),
    ev(seq + 1, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
  ]
  const inc = await parity('turn close', prefix, batch)
  assert.equal(inc.turnEndSeq[3], seq + 1, 'turnEndSeq 应改用 turn/end 的 seq')
  assert.equal(inc.messages.at(-1).turnStartSeq, prefix.find(e => e.type === 'turn/start' && e.data.turn === 3).seq)
})

test('20 · 恢复批次被拆成「只有副本」+「只有 notice」两步（跨批次累积候选）', async () => {
  const prefix = conversation({ turns: 3 })
  const target = prefix.find(e => e.type === 'user/message' && e.data.id === 'u2').seq
  const committed = prefix.concat(commitBatch(prefix, target).batch)
  const markerSeq = markerSeqOf(committed)
  const { batch: restoreAll } = restoreBatch(committed, markerSeq)
  const noticeAt = restoreAll.findIndex(e => e.type === 'system/message' && e.data && e.data.restoresSeq === markerSeq)
  assert.ok(noticeAt > 0)
  const batchA = restoreAll.slice(0, noticeAt)
  const batchB = restoreAll.slice(noticeAt)
  const afterA = committed.concat(batchA)
  const inc1 = await parity('split restore/1', committed, batchA)
  // 第二步不传 ctx.events：候选/进度状态必须从第一次 apply 的派生里继续
  const logPath = writeLog(afterA)
  appendFrame(logPath, batchB)
  const full2 = await _internals.loadDerived(logPath)
  const inc2 = applyDerivedBatch(inc1, batchB, {
    framesAdded: 1,
    texts: derivedTextsOf(inc1),
    register: (next, texts) => _internals.derivedTexts.set(next, texts),
  })
  assert.deepEqual(inc2, full2, '拆分后的第二次 apply 与全量不等价')
  assert.equal(inc2.messages.find(m => m.seq === markerSeq).restoreComplete, true)
  assert.ok(inc2.messages.some(m => m.replayed === true), '第一批的副本行必须保留')
})

test('21 · 预览口径：无 source 的用户消息（#seq 兜底）与超长多行文本（折叠后前 80 字符）', async () => {
  const events = []
  let seq = 0
  const push = (type, data, extra) => events.push(ev(seq++, type, data, extra))
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  // 旧日志/夹具形态：user/message 没有 source —— 是重放候选，但 deriveFromEvents 的
  // seqText 不收它（预览只能退回 #seq）。空文本 assistant 不是候选。
  push('user/message', { id: 'legacy', role: 'user', content: [{ type: 'text', text: '  只有提问  ' }] }, { surfaceOp: 'append' })
  push('assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'empty', role: 'assistant', source: MODEL, content: [] } }, { surfaceOp: 'append' })
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  push('turn/start', { turn: 2 })
  push('step/start', { turn: 2, step: 1 })
  const long = '第一段文字\n\n第二段文字  ' + 'x'.repeat(120)
  push('user/message', { id: 'long', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: long }] }, { surfaceOp: 'append' })
  push('assistant/message', { turn: 2, step: 1, stream: [], message: { id: 'al', role: 'assistant', source: MODEL, content: [{ type: 'text', text: '短回答' }] } }, { surfaceOp: 'append' })
  push('step/end', { turn: 2, step: 1 })
  push('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const target = events.find(e => e.data && e.data.id === 'legacy').seq
  const { batch, markerSeq } = commitBatch(events, target)
  const inc = await parity('preview', events, batch)
  const marker = inc.messages.find(m => m.seq === markerSeq)
  assert.equal(marker.pendingTurns.length, 2, '无 source 的 user 与第二轮 user 各起一轮')
  assert.equal(marker.pendingTurns[0].preview, '#' + target, '没有 seqText 覆盖的候选必须退回 #seq')
  assert.equal(marker.pendingTurns[1].preview, long.replace(/\s+/g, ' ').trim().slice(0, 80))
})

test('22 · 回撤 → 恢复 → 再回撤：三次 apply 的候选/节点/进度累积', async () => {
  const prefix = conversation({ turns: 3 })
  const target1 = prefix.find(e => e.type === 'user/message' && e.data.id === 'u2').seq
  const b1 = commitBatch(prefix, target1).batch
  const inc1 = await parity('chain/1', prefix, b1)
  const after1 = prefix.concat(b1)
  const marker1 = markerSeqOf(after1)
  const b2 = restoreBatch(after1, marker1).batch
  const inc2 = await parity('chain/2', after1, b2)
  const after2 = after1.concat(b2)
  // 再回撤到恢复副本里的第一条（副本是候选，也是可见消息）
  const copy = after2.find(e => e.type === 'user/message' && e.seq > marker1 && e.data.source && e.data.source.replayedFrom)
  assert.ok(copy, '恢复批次应产生用户副本')
  const b3 = commitBatch(after2, copy.seq).batch
  const inc3 = await parity('chain/3', after2, b3)
  assert.equal(inc2.messages.find(m => m.seq === marker1).restoreComplete, true, '整段恢复后 marker1 应完成')
  // 第三个 marker 的待恢复轮必须包含刚恢复出来的副本（候选跨 apply 累积的证据）
  const marker3 = after2
    .concat(b3)
    .filter(e => e.type === 'system/message' && e.surfaceOp && e.surfaceOp.op === 'replace')
    .at(-1).seq
  const row3 = inc3.messages.find(m => m.seq === marker3)
  assert.equal(row3.marker, true)
  assert.equal(row3.restoreComplete, false)
  assert.ok(row3.pendingTurns.some(t => t.count > 0), '新 marker 应有待恢复轮（含恢复副本）')
  // 旧 marker 仍在节点表上（副本在它之后），所以不被取代
  assert.equal(inc3.messages.find(m => m.seq === marker1).superseded, undefined)
})

test('23 · 一个批次里两条语义脚本（两个 marker + 两次合成窗口）', async () => {
  const prefix = conversation({ turns: 3 })
  const targetA = prefix.find(e => e.type === 'user/message' && e.data.id === 'u3').seq
  const scriptA = commitBatch(prefix, targetA).batch
  const afterA = prefix.concat(scriptA)
  const targetB = prefix.find(e => e.type === 'user/message' && e.data.id === 'u1').seq
  const scriptB = commitBatch(afterA, targetB).batch
  const batch = scriptA.concat(scriptB)
  const inc = await parity('two scripts one batch', prefix, batch)
  const markers = inc.messages.filter(m => m.marker === true)
  assert.equal(markers.length, 2)
  assert.equal(markers[0].superseded, true, '第二个回撤覆盖了第一个 marker → superseded')
  assert.equal(markers[1].superseded, undefined)
})
