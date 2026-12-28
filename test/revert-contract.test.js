/**
 * 契约测试：revert / restore 写出的事件必须通过 **dsh 官方三层闸**。
 *
 * 三层缺一不可（每一层都真实咬过人）：
 *  1. 格式层  assertV4RowAdmission + restoreReleasedV4Artifact
 *  2. 运行时层 role 匹配 / source.kind 非空 / system/message 必须 system-prompt
 *  3. UI 层   turn/end.data.reason 必填（trajectory 装配器无防护读 reason.kind，
 *             缺字段 → TypeError → 整个会话页白屏）
 *
 * 只查第 1 层会得到「全绿但 UI 崩」的假象（0.8.x 实机踩过）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync, zstdDecompressSync, constants as zlibConstants } from 'node:zlib'
import { existsSync } from 'node:fs'
import { findHost, loadHostModules } from './_host.js'

// Optional local contract fixtures. CI does not ship sessionfix; without them the
// same three-layer gate runs against the installed host validators (test/_host.js).
const SEQ_IMPL = process.env.SESSIONFIX_SEQCORE ?? new URL('../../sessionfix/lib/seqcore.js', import.meta.url).href
const GATE_IMPL = process.env.SESSIONFIX_V4GATE ?? new URL('../../sessionfix/lib/v4gate.mjs', import.meta.url).href
let officialValidate
if (process.env.SESSIONFIX_CONTRACT === '1') {
  try {
    await import(SEQ_IMPL)
    ;({ officialValidate } = await import(GATE_IMPL))
  } catch {
    officialValidate = undefined
  }
}
// 0.33.6：没有 sessionfix 时改用安装版宿主的格式/运行时闸 + UI 层校验。
if (!officialValidate) {
  const HOST_INFO = findHost()
  const HOST = HOST_INFO.root
  const HOST_PRESENT = !!HOST && existsSync(`${HOST}/node_modules/@deepseek-ai/dsh-session/lib/index.js`)
  if (HOST_PRESENT) {
    const { sessionFormatCatalog, restoreReleasedV4Artifact, assertV4RowAdmission, KNOWN_SESSION_EVENT_TYPES, adoptSessionEvent } = await loadHostModules(HOST)
    officialValidate = packed => {
      try {
        // Node 22.20 的 zstdDecompressSync 对多帧拼接只解首帧（Node 24 解全部）；
        // pack() 保留帧边界，逐帧解后拼接，保持「header 单独一帧 + 事件帧」的宿主格式。
        const raw = Array.isArray(packed.frames)
          ? Buffer.concat(packed.frames.map(frame => zstdDecompressSync(frame)))
          : zstdDecompressSync(packed)
        const rows = raw.toString('utf8').split('\n').filter(line => line.length > 0).map(line => JSON.parse(line))
        if (rows.length === 0) throw new Error('empty session log')
        const [header, ...events] = rows
        for (const row of events) assertV4RowAdmission(row, KNOWN_SESSION_EVENT_TYPES)
        const restore = sessionFormatCatalog.createRestore(header, { recovery: 'strict', validation: 'transformed' })
        for (const row of events) restore.decodeRow(row)
        const artifact = restore.finish()
        restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES)
        for (const event of artifact.events) {
          adoptSessionEvent(event)
          if (event.type === 'turn/end' && (!event.data || !event.data.reason || typeof event.data.reason.kind !== 'string')) {
            throw new Error(`turn/end at seq ${event.seq} is missing data.reason.kind`)
          }
        }
        return { ok: true, events: artifact.events.length }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : String(error) }
      }
    }
  }
}
const contractSkip = officialValidate
  ? false
  : 'host validators not found and sessionfix contract fixtures not available'
import {
  planNoticeWindow, noticeWindowPreamble, noticeWindowPostamble,
  buildMarkerEvent, buildRestoreNoticeEvent, buildReplayEvent, planRestore, restoreProgress,
  applySurfaceReplace, expandSourceSeqs, alignLiveTurnCursor,
} from '../src/ops-core.js'
import { applyScriptLive, buildCommitScript, buildRestoreScript } from '../src/ops-write.js'

const HEADER = { type: 'session', version: 4, id: 'contract-test', createdAt: 1, isSeeded: false, delegationDepth: 0 }

const compressFrame = (text) => zstdCompressSync(Buffer.from(text), {
  params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
})

/** 与宿主一致：header 单独一帧（帧 0 恰一行），事件后续帧承载。 */
const pack = (events) => {
  const frames = [
    compressFrame(JSON.stringify(HEADER) + '\n'),
    compressFrame(events.map((e) => JSON.stringify(e)).join('\n') + '\n'),
  ]
  const packed = Buffer.concat(frames)
  packed.frames = frames
  return packed
}

/** 空闲会话骨架：turn 1 已闭合，turn 2 是合成的 notice 窗口 */
function idleSessionBase() {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'system/message', data: { turn: 1, step: 1, message: { id: 'sys0', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, surfaceOp: 'append' },
    { type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问题一' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'contract-test', model: 'contract-test' }, content: [{ type: 'text', text: '答一' }] } }, surfaceOp: 'append' },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ].map((e, i) => ({ ...e, seq: i, time: 1000 + i }))
}

test('契约：合成窗口承载的 revert marker 通过官方三层闸', { skip: contractSkip }, () => {
  const base = idleSessionBase()
  const win = planNoticeWindow(base)
  assert.equal(win.synthetic, true, '空闲会话应规划合成窗口')
  assert.equal(win.turn, 2, '合成 turn 应为 maxTurn+1')

  let cursor = base.length, t = 5000
  const events = [...base]
  for (const pre of noticeWindowPreamble(win)) events.push({ type: pre.kind, seq: cursor++, time: t++, data: pre.data })
  events.push(buildMarkerEvent({
    seq: cursor++, time: t++, turnStep: { turn: win.turn, step: win.step },
    text: '[消息回滚] 测试', version: 4, startSeq: 3, endSeq: 4, shadowedSeqs: [3, 4],
  }))
  for (const post of noticeWindowPostamble(win)) events.push({ type: post.kind, seq: cursor++, time: t++, data: post.data })

  const v = officialValidate(pack(events))
  assert.ok(v.ok, `官方三层闸拒绝：${v.error}`)
  assert.equal(v.events, events.length)
})

test('契约：合成窗口以 completed 收尾，避免 UI 显示“已停止”', { skip: contractSkip }, () => {
  const win = { synthetic: true, turn: 9, step: 1 }
  const post = noticeWindowPostamble(win)
  const turnEnd = post.find((e) => e.kind === 'turn/end')
  assert.ok(turnEnd, '缺少 turn/end 后缀')
  assert.ok(turnEnd.data.reason, 'turn/end 缺 data.reason → UI 装配器崩')
  assert.equal(turnEnd.data.reason.kind, 'completed')
})

test('契约：缺 reason 的 turn/end 会被官方闸拦下（回归证明这条规则有效）', { skip: contractSkip }, () => {
  const base = idleSessionBase()
  const bad = [...base, { type: 'turn/start', seq: base.length, time: 6000, data: { turn: 2 } },
    { type: 'step/start', seq: base.length + 1, time: 6001, data: { turn: 2, step: 1 } },
    { type: 'system/message', seq: base.length + 2, time: 6002, data: { turn: 2, step: 1, message: { id: 'n', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'x' }] } }, surfaceOp: 'append' },
    { type: 'step/end', seq: base.length + 3, time: 6003, data: { turn: 2, step: 1 } },
    { type: 'turn/end', seq: base.length + 4, time: 6004, data: { turn: 2 } }] // ← 缺 reason
  const v = officialValidate(pack(bad))
  assert.equal(v.ok, false, '缺 reason 竟然通过了 —— UI 层规则失效')
  assert.match(v.error, /reason/, `错误信息应指向 reason，实际：${v.error}`)
})

test('契约：完整 restore 链路（notice + 重放）通过官方三层闸', { skip: contractSkip }, () => {
  const base = idleSessionBase()
  let cursor = base.length, t = 5000
  const win = planNoticeWindow(base)
  const afterRevert = [...base]
  for (const pre of noticeWindowPreamble(win)) afterRevert.push({ type: pre.kind, seq: cursor++, time: t++, data: pre.data })
  const marker = buildMarkerEvent({ seq: cursor++, time: t++, turnStep: { turn: win.turn, step: win.step }, text: '[消息回滚]', version: 4, startSeq: 3, endSeq: 4, shadowedSeqs: [3, 4] })
  afterRevert.push(marker)
  for (const post of noticeWindowPostamble(win)) afterRevert.push({ type: post.kind, seq: cursor++, time: t++, data: post.data })
  assert.ok(officialValidate(pack(afterRevert)).ok, 'revert 产物不合法')

  // restore：重新规划窗口（上一个已被占用）
  const win2 = planNoticeWindow(afterRevert)
  const plan = planRestore(afterRevert, marker.seq, undefined, restoreProgress(afterRevert, marker.seq)?.restoredSeqs ?? null)
  plan.turnStep = { turn: win2.turn, step: win2.step }
  const afterRestore = [...afterRevert]
  for (const pre of noticeWindowPreamble(win2)) afterRestore.push({ type: pre.kind, seq: cursor++, time: t++, data: pre.data })
  afterRestore.push(buildRestoreNoticeEvent({ seq: cursor++, time: t++, turnStep: plan.turnStep, version: 4, text: '[消息恢复]', restoreSeq: plan.restoreSeq }))
  let off = 0
  for (const item of plan.replayable) afterRestore.push(buildReplayEvent({ seq: cursor++, time: t + (++off), item, turnStep: plan.turnStep, version: 4 }))
  for (const post of noticeWindowPostamble(win2)) afterRestore.push({ type: post.kind, seq: cursor++, time: t + off + (off++), data: post.data })

  const v = officialValidate(pack(afterRestore))
  assert.ok(v.ok, `restore 产物被官方闸拒绝：${v.error}`)
})

test('契约：buildReplayEvent 缺 turnStep 必须抛错（绝不静默落 1/1）', () => {
  assert.throws(
    () => buildReplayEvent({ seq: 1, time: 1, item: { type: 'assistant/message', role: 'assistant', text: 'z' } }),
    (e) => e.status === 500,
  )
  assert.throws(
    () => buildReplayEvent({ seq: 1, time: 1, turnStep: { turn: 0, step: 1 }, item: { type: 'assistant/message', role: 'assistant', text: 'z' } }),
    (e) => e.status === 500,
  )
})

test('planNoticeWindow：turn 已开但 step 未开时拒绝合成（防重号/防非法嵌套）', () => {
  assert.throws(
    () => planNoticeWindow([{ type: 'turn/start', seq: 0, data: { turn: 7 } }]),
    (e) => e.status === 409 && /between steps/.test(e.message),
  )
  const closed = [{ type: 'turn/start', seq: 0, data: { turn: 7 } }, { type: 'turn/end', seq: 1, data: { turn: 7, reason: { kind: 'completed' } } }]
  assert.equal(planNoticeWindow(closed).turn, 8)
})

test('buildMarkerEvent：区间展开 + 重复去重（保持首次出现顺序）', () => {
  const ev = buildMarkerEvent({
    seq: 20, time: 1, turnStep: { turn: 2, step: 1 }, text: 'x',
    startSeq: 3, endSeq: 9, shadowedSeqs: [[3, 6], 6, 7, 9],
  })
  assert.deepEqual(ev.sourceEventSeqs, [3, 4, 5, 6, 7, 9])
})

test('expandSourceSeqs：拒绝非法区间（宿主 encodeSeqRanges 只写 [start,end]）', () => {
  assert.deepEqual(expandSourceSeqs([[3, 6], 6, 7, 9]), [3, 4, 5, 6, 7, 9])
  assert.deepEqual(expandSourceSeqs([]), [])
  assert.throws(() => expandSourceSeqs([[9]]), (e) => e.status === 500)
  assert.throws(() => expandSourceSeqs([[6, 3]]), (e) => e.status === 500)
  assert.throws(() => expandSourceSeqs([1, 2.5]), (e) => e.status === 500)
})

test('buildMarkerEvent：区间成员必须展开（不能只留端点）', () => {
  const ev = buildMarkerEvent({
    seq: 20, time: 1, turnStep: { turn: 2, step: 1 }, text: 'x',
    startSeq: 3, endSeq: 9, shadowedSeqs: [[3, 6], 6, 7, 9],
  })
  assert.deepEqual(ev.sourceEventSeqs, [3, 4, 5, 6, 7, 9],
    '[3,6] 是宿主 encodeSeqRanges 的闭区间，摊成端点会丢 4、5 → 引擎报 missing')
})

test('applySurfaceReplace：区间成员必须展开且保持首次出现顺序', () => {
  const appended = []
  const session = { append: (type, data, opts) => { appended.push(opts); return { seq: 99 } } }
  applySurfaceReplace(session, 3, 9, [[3, 6], 6, 7], 'x', { turn: 1, step: 1 })
  assert.deepEqual(appended[0].sourceEventSeqs, [3, 4, 5, 6, 7])
})

test('postamble 必须幂等：成功/失败路径都只闭合一次（0.34.2 真执行）', async () => {
  // 复刻 0.11.2 的回归：postamble 在成功路径写入后若 catch 再写一遍，日志会出现
  // step/end,turn/end,step/end,turn/end，宿主判 corrupt。0.34.2 起窗口闭合收敛到
  // ops-write.applyScriptLive 一处；这里用真执行断言成功与失败路径都只写一次。
  const win = { synthetic: true, turn: 5, step: 1 }
  const plan = { startSeq: 3, endSeq: 3, shadowedSeqs: [3] }
  const script = buildCommitScript({ mode: 'delete', seq: 3, win, plan })

  const run = failOn => {
    const types = []
    const session = {
      append(type) {
        types.push(type)
        if (failOn && failOn(type)) throw new Error('injected ' + type)
        return { seq: types.length, type }
      },
    }
    return { types, session }
  }

  const ok = run()
  applyScriptLive(ok.session, script)
  assert.deepEqual(ok.types, ['turn/start', 'step/start', 'system/message', 'step/end', 'turn/end'])

  // 核心写入失败：内部 catch 仍闭合一次，且不会重复
  const bad = run(type => type === 'system/message')
  assert.throws(() => applyScriptLive(bad.session, script), /injected system\/message/)
  assert.deepEqual(bad.types.filter(t => t === 'step/end').length, 1, 'step/end 只能尝试一次')
  assert.deepEqual(bad.types.filter(t => t === 'turn/end').length, 1, 'turn/end 只能尝试一次')
})

test('alignLiveTurnCursor：inject 为空时 ctx.agents 属性不存在，必须走 ctx.get 兜底', async () => {
  // 实况：插件 inject=[] → ctx.agents 恒 undefined。旧实现只看属性，
  // 这条对齐从未执行 → 下一条真实消息复用同一 turn → 日志
  // `turn/start does not open the expected turn`（实测 session-36fb0081 /
  // session-580065fd）。必须回落到 ctx.get("agents")。
  const setPhases = []
  const agent = { phase: { kind: 'idle', lastTurn: 2 }, setPhase: (p) => setPhases.push(p) }
  const ctx = { get: (n) => (n === 'agents' ? { get: () => agent } : undefined) } // 无 ctx.agents 属性
  const aligned = alignLiveTurnCursor(ctx, { id: 'session-x' }, 7)
  assert.equal(aligned, true, 'ctx.agents 缺失时必须用 ctx.get("agents") 找到 agent')
  assert.deepEqual(setPhases, [{ kind: 'idle', lastTurn: 7 }])
})

test('alignLiveTurnCursor：游标已领先时不得回退', () => {
  const setPhases = []
  const agent = { phase: { kind: 'idle', lastTurn: 9 }, setPhase: (p) => setPhases.push(p) }
  const ctx = { get: () => ({ get: () => agent }) }
  assert.equal(alignLiveTurnCursor(ctx, { id: 'session-x' }, 7), false)
  assert.deepEqual(setPhases, [])
})

test('buildRestoreNoticeEvent：必须落 restoredSourceSeqs（否则进度不可见且会重复重放）', () => {
  const ev = buildRestoreNoticeEvent({
    seq: 30, time: 1, turnStep: { turn: 3, step: 1 }, text: 'x',
    restoreSeq: 20, restoredSourceSeqs: [12, 13, 13, 12, 14],
  })
  assert.deepEqual(ev.data.restoredSourceSeqs, [12, 13, 14], '应按首次出现去重')
  assert.equal(ev.data.restoresSeq, 20)
  assert.equal(ev.surfaceOp, 'append')
})

test('buildRestoreNoticeEvent：discard 时调用方传空数组 → 不写该字段', () => {
  const ev = buildRestoreNoticeEvent({
    seq: 31, time: 1, turnStep: { turn: 3, step: 1 }, text: 'x',
    restoreSeq: 20, discard: true, restoredSourceSeqs: [],
  })
  assert.equal(ev.data.discarded, true)
  assert.equal(ev.data.restoredSourceSeqs, undefined, '无重放内容时不写空数组')
})

test('磁盘 restore 路径把 plan.replayable 的 seq 传给 notice（0.34.0 真执行脚本层）', () => {
  // 0.34.0：这条原先锁 index.js 的源码文本；收敛到 ops-write 后改为真执行脚本构造。
  const plan = {
    restoreSeq: 20,
    startSeq: 3,
    endSeq: 4,
    turnStep: { turn: 3, step: 1 },
    replayable: [
      { seq: 3, role: 'user', type: 'user/message', text: 'q' },
      { seq: 4, role: 'assistant', type: 'assistant/message', text: 'a' },
    ],
    discard: false,
    skipped: 0,
  }
  const script = buildRestoreScript({ win: { synthetic: true, turn: 3, step: 1 }, plan })
  const noticeStep = script.steps[script.steps.length - 1]
  assert.equal(noticeStep.form, 'notice', '0.40.0：记账 notice 在最后')
  assert.deepEqual(noticeStep.restoredSourceSeqs, [3, 4],
    '磁盘路径漏写该字段会让 restoreProgress 判 legacy、下一轮重复重放同一批消息')
  const discardScript = buildRestoreScript({ win: { synthetic: true, turn: 3, step: 1 }, plan: { ...plan, discard: true } })
  const discardNotice = discardScript.steps[discardScript.steps.length - 1]
  assert.deepEqual(discardNotice.restoredSourceSeqs, [], 'discard 不写重放来源')
})

test('alignLiveTurnCursor：注入捕获的 agents 优先于 ctx（新宿主 fiber 隔离）', () => {
  // 0.2.3 上插件 fiber 里 ctx.get('agents') 可能恒 undefined（真机日志已证），
  // 调用方用 ctx.inject 预捕获后通过第 4 参传入；有它就不该再走 ctx。
  const setPhases = []
  const capturedAgent = { status: 'idle', phase: { kind: 'idle', lastTurn: 4 }, setPhase: n => setPhases.push(n) }
  const capturedAgents = { get: id => (id === 's-target' ? capturedAgent : undefined) }
  const ctxTouched = []
  const ctx = {
    get: name => {
      ctxTouched.push(name)
      return undefined
    },
  }
  const session = { id: 's-target' }
  assert.equal(alignLiveTurnCursor(ctx, session, 9, capturedAgents), true, '捕获的 agents 必须被使用')
  assert.deepEqual(setPhases, [{ kind: 'idle', lastTurn: 9 }], '游标应推进到 turn 9')
  assert.deepEqual(ctxTouched, [], '已有捕获时不该再碰 ctx.get')

  // 无捕获时保持旧的 ctx.get 兜底
  const viaCtx = { get: () => ({ get: () => ({ status: 'idle', phase: { kind: 'idle', lastTurn: 1 }, setPhase: () => {} }) }) }
  assert.equal(alignLiveTurnCursor(viaCtx, session, 5), true)
})
