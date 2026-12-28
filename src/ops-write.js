/**
 * 服务端写路径的单一编排层（M1/M2，0.34.0）。
 *
 * 背景：`opsCommit` / `opsRestore` 的 live 与 disk 两条路径各自拼事件序列，
 * seq/time 分配、窗口开合、重放 step 分配三处逻辑重复（见 docs/revert-restore-audit.md
 * 「服务端 single-service」债务）。这里把**与落地方式无关**的那部分收敛为
 * 「语义脚本」：
 *
 *   buildCommitScript / buildRestoreScript  →  steps（replace / notice / replay / advance）
 *   materializeDisk(script, env)            →  磁盘 batch（唯一的 seq/time 分配实现）
 *
 * 物化仍只经 ops-core 的 `buildMarkerEvent` / `buildRestoreNoticeEvent` /
 * `buildReplayEvent`，不在这里自拼 surfaceOp（写端拼写探测是 ops-core 的模块级状态）。
 * live 路径暂保持原实现，下一轮把同一份脚本接到 live surface 上。
 * @module dsh-message-ops/ops-write
 */

import {
  restoreNoticeInfo,
  restoreDiscardText,
  noticeWindowPreamble,
  noticeWindowPostamble,
  buildMarkerEvent,
  buildRestoreNoticeEvent,
  buildReplayEvent,
  applySurfaceReplace,
  EDIT_OPS_MARKER,
} from './ops-core.js'

/**
 * 回撤/删除/编辑的说明文案（commit 与 tool 渲染共用）。
 * @param {'revert'|'delete'|'edit'} mode 操作
 * @param {number} seq 目标 seq
 * @param {{shadowedSeqs:number[]}} plan 规划结果
 * @returns {string} 说明正文
 */
export function commitNoticeText(mode, seq, plan) {
  const n = Array.isArray(plan && plan.shadowedSeqs) ? plan.shadowedSeqs.length : 0
  if (mode === 'delete') return `[消息删除] 已遮蔽 seq ${seq}`
  if (mode === 'edit') return `[消息编辑] 已编辑 seq ${seq}（含）之后的 ${n} 个节点`
  return `[消息回滚] 已回滚到 seq ${seq}（含）之后的 ${n} 个节点`
}

/**
 * 构造 commit 的语义脚本。
 * @param {{mode:'revert'|'delete'|'edit', seq:number, win:{synthetic:boolean,turn:number,step:number}, plan:{startSeq:number,endSeq:number,shadowedSeqs:number[]}}} input
 * @returns {{kind:'commit', win:object, plan:object, text:string, opsMarker:string, steps:Array}} 脚本
 */
export function buildCommitScript({ mode, seq, win, plan }) {
  return {
    kind: 'commit',
    win,
    plan,
    text: commitNoticeText(mode, seq, plan),
    opsMarker: mode === 'edit' ? EDIT_OPS_MARKER : 'message-ops/v1',
    steps: [
      {
        form: 'replace',
        startSeq: plan.startSeq,
        endSeq: plan.endSeq,
        shadowedSeqs: plan.shadowedSeqs,
        turnStep: { turn: win.turn, step: win.step },
      },
    ],
  }
}

/**
 * 构造 restore 的语义脚本，并把「多助手独占 step」预先算进脚本。
 *
 * 宿主 UI 以 `(turn, step)` 作 assistant 消息 id，同一步只保留最后一条；所以每条
 * 助手重放前若当前 step 已有助手，必须先 `advance` 到新 step。
 * @param {{win:{synthetic:boolean,turn:number,step:number}, plan:object}} input 窗口与恢复计划
 * @returns {{kind:'restore', win:object, plan:object, text:string, steps:Array, finalStep:number}} 脚本
 */
export function buildRestoreScript({ win, plan }) {
  // 0.52.0：空重放的文案/停用标记由 `restoreNoticeInfo` 单点给出 ——
  // (a) 整段无可重放 → 停用语义 + `stopped:true`；(b) 上限之前无可重放但仍有
  // 待恢复轮 → 文案明说「仍待恢复」，绝不带 stopped（旧实现两者共用停用文案）。
  const notice = plan.discard ? { text: restoreDiscardText(plan), stopped: false } : restoreNoticeInfo(plan)
  // 0.40.0（srv-audit D3）：记账 notice 必须**最后**写 —— 旧实现把它放在最前面并
  // 按计划记账（`restoredSourceSeqs = 全部计划`），若中途重放失败，日志会谎称
  // 全部恢复完（restoreProgress.complete=true），剩余消息永久 409 且区间仍遮蔽。
  // 现在：先重放，全部成功后才写「完成」notice；失败路径由 applyScriptLive 按
  // **实际成功的副本**补一条记账 notice（见其 catch）。
  const steps = []
  let step = plan.turnStep.step
  let assistantInStep = false
  const replays = plan.discard ? [] : plan.replayable
  for (const item of replays) {
    if (item.role === 'assistant' && assistantInStep) {
      steps.push({ form: 'advance', turn: plan.turnStep.turn, fromStep: step, toStep: step + 1 })
      step += 1
      assistantInStep = false
    }
    steps.push({ form: 'replay', item, turnStep: { turn: plan.turnStep.turn, step } })
    if (item.role === 'assistant') assistantInStep = true
  }
  steps.push({
    form: 'notice',
    text: notice.text,
    restoreSeq: plan.restoreSeq,
    discard: plan.discard === true,
    restoredSourceSeqs: plan.discard ? [] : plan.replayable.map(i => i.seq),
    stopped: notice.stopped === true,
    turnStep: { turn: plan.turnStep.turn, step },
  })
  return { kind: 'restore', win, plan, text: notice.text, steps, finalStep: step }
}

/**
 * 把语义脚本物化为磁盘事件 batch（seq/time 在此统一分配）。
 *
 * 时间口径与旧内联实现一致：preamble 从 baseTime 递增，notice/marker 紧随其后，
 * 重放与 postamble 继续递增，保证同一批事件的 time 严格递增。
 * @param {object} script buildCommitScript / buildRestoreScript 的结果
 * @param {{startSeq:number, baseTime:number, version?:number}} env 起始 seq、基准时间、目标格式版本
 * @returns {{batch:Array, markerSeq:(number|null), endStep:number}} 物化结果
 */
export function materializeDisk(script, { startSeq, baseTime, version = 4 }) {
  let cursor = startSeq
  let time = baseTime
  const batch = []
  const push = (type, data) => {
    batch.push({ type, seq: cursor++, time: time++, data })
  }
  for (const pre of noticeWindowPreamble(script.win)) push(pre.kind, pre.data)
  let markerSeq = null
  for (const step of script.steps) {
    switch (step.form) {
      case 'replace': {
        const event = buildMarkerEvent({
          seq: cursor++,
          time: time++,
          turnStep: step.turnStep,
          text: script.text,
          version,
          startSeq: step.startSeq,
          endSeq: step.endSeq,
          shadowedSeqs: step.shadowedSeqs,
          opsMarker: script.opsMarker,
        })
        batch.push(event)
        markerSeq = event.seq
        break
      }
      case 'notice':
        batch.push(
          buildRestoreNoticeEvent({
            seq: cursor++,
            time: time++,
            turnStep: step.turnStep,
            version,
            text: step.text,
            restoreSeq: step.restoreSeq,
            discard: step.discard,
            restoredSourceSeqs: step.restoredSourceSeqs,
            stopped: step.stopped === true,
          }),
        )
        break
      case 'advance':
        push('step/end', { turn: step.turn, step: step.fromStep })
        push('step/start', { turn: step.turn, step: step.toStep })
        break
      case 'replay':
        batch.push(buildReplayEvent({ seq: cursor++, time: time++, version, item: step.item, turnStep: step.turnStep }))
        break
      default:
        throw new Error(`materializeDisk: unknown step form ${String(step.form)}`)
    }
  }
  const endStep = script.kind === 'restore' ? script.finalStep : script.win.step
  for (const post of noticeWindowPostamble({ ...script.win, step: endStep })) push(post.kind, post.data)
  return { batch, markerSeq, endStep }
}


/**
 * 把同一份语义脚本落到 live 引擎（0.34.2 M3）。
 *
 * 与 materializeDisk 的区别只有「怎么落地」：live 由引擎分配 seq/time，
 * replace 必须走 applySurfaceReplace（写端 surfaceOp 拼写探测的唯一所有者），
 * 其余步骤用 ops-core 的 builder 生成 data 再 `session.append`。
 *
 * 不变式：**要么没开窗口，要么窗口恰好闭合一次**。失败时内部先闭合再抛出，
 * 调用方据 `state.windowOpened` 决定是否推进宿主 turn 游标。
 * @param {object} session 宿主会话（append 接口）
 * @param {object} script buildCommitScript / buildRestoreScript 的结果
 * @param {{windowOpened?:boolean, closed?:boolean, emitted?:Array, pendingStep?:{turn:number,step:number}|null,
 *   stepOpened?:number|null, replayedSeqs?:number[], accountingWritten?:boolean}} [state] 跨 catch 读取的落盘状态
 * @returns {{windowOpened:boolean, closed:boolean, emitted:Array}} 状态（与入参同一对象）
 */
export function applyScriptLive(session, script, state = {}) {
  if (!state || typeof state !== 'object') throw new TypeError('applyScriptLive: state must be an object')
  if (!Array.isArray(state.emitted)) state.emitted = []
  if (typeof state.windowOpened !== 'boolean') state.windowOpened = false
  if (typeof state.closed !== 'boolean') state.closed = false
  // 0.35.2（BUG-1/2）：记录**实际打开**的 step；失败时只能按它闭合。
  // null = 没有打开的 step（preamble 未执行 / step/start 抛错 / advance 的 step/end 已写）。
  if (!('stepOpened' in state)) state.stepOpened = null
  // 0.52.1（disk-audit）：最后一次「已发 step/end、待开 step」的坐标。advance 的
  // step/start 失败时 stepOpened 已是 null，但失败前落盘的重放副本仍需记账；
  // 宿主只接受带**打开 step** 的 system/message，所以 catch 会按这个坐标重开一次。
  if (!('pendingStep' in state)) state.pendingStep = null
  // 0.80.19：非合成窗口（会话已有打开的真实 turn/step）没有 preamble 的 step/start，
  // stepOpened 必须从计划里的初始 step 起算 —— 否则中途失败时记账 notice 无从取得
  // 开放 step，已落盘的重放副本不会被记账（重试会重复重放）。
  if (
    state.stepOpened === null &&
    script.kind === 'restore' &&
    script.win &&
    script.win.synthetic === false &&
    script.plan &&
    script.plan.turnStep &&
    typeof script.plan.turnStep.step === 'number'
  ) {
    state.stepOpened = script.plan.turnStep.step
  }
  // 0.39.5（srv-audit D2）：postamble 被引擎拒绝时不能谎报 closed=true —— 日志会停在
  // 「turn/step 开、无闭合」，宿主下一次真实轮次后整份日志不可加载。失败明细进
  // state.closeFailures，调用方据此**不推进 turn 游标**并向上报 partial。
  if (!Array.isArray(state.closeFailures)) state.closeFailures = []
  // 0.40.0（srv-audit D3）：记录**实际成功落盘**的重放源 seq —— 失败时据此补
  // 记账 notice，进度才不会因为「按计划记账」而谎报全部恢复。
  if (!Array.isArray(state.replayedSeqs)) state.replayedSeqs = []
  if (!('accountingWritten' in state)) state.accountingWritten = false
  const emit = (kind, data, opts) => {
    const event = session.append(kind, data, opts)
    if (event) state.emitted.push(event)
    return event
  }
  const closeWindow = () => {
    if (state.closed) return
    // BUG-2：turn/start 都没写成功时绝不能闭合（否则落出无窗口的 step/end、turn/end）。
    if (!state.windowOpened) {
      state.closed = true
      return
    }
    // BUG-1：只能用**实际打开的** step 闭合。写死 script.finalStep 会在
    // 「notice/replay 抛错、advance 只走到一半」时落成 step/end@2 而日志只开到
    // step 1，宿主判 `step/end does not match an open turn and step`（整份会话不可加载）。
    const step = typeof state.stepOpened === 'number' ? state.stepOpened : null
    const postamble = noticeWindowPostamble({ ...script.win, ...(step == null ? {} : { step }) })
    for (const post of postamble) {
      if (step == null && post.kind === 'step/end') continue
      try {
        emit(post.kind, post.data)
      } catch (error) {
        // 不让它覆盖已经成功的核心写入，但**必须记账**：窗口没闭合是真实状态。
        state.closeFailures.push({ kind: post.kind, message: String((error && error.message) || error).slice(0, 200) })
      }
    }
    state.closed = state.closeFailures.length === 0
  }
  try {
    for (const pre of noticeWindowPreamble(script.win)) {
      emit(pre.kind, pre.data)
      if (pre.kind === 'turn/start') state.windowOpened = true
      else if (pre.kind === 'step/start') state.stepOpened = pre.data && pre.data.step
    }
    for (const step of script.steps) {
      switch (step.form) {
        case 'replace': {
          const event = applySurfaceReplace(
            session,
            step.startSeq,
            step.endSeq,
            step.shadowedSeqs,
            script.text,
            step.turnStep,
            script.opsMarker,
          )
          if (event) state.emitted.push(event)
          break
        }
        case 'notice': {
          const built = buildRestoreNoticeEvent({
            seq: 0,
            time: 0,
            turnStep: step.turnStep,
            version: 4,
            text: step.text,
            restoreSeq: step.restoreSeq,
            discard: step.discard,
            restoredSourceSeqs: step.restoredSourceSeqs,
            stopped: step.stopped === true,
          })
          emit(built.type, built.data, { surfaceOp: built.surfaceOp })
          break
        }
        case 'advance':
          emit('step/end', { turn: step.turn, step: step.fromStep })
          state.stepOpened = null // step/end 已落，尚未开新 step
          state.pendingStep = { turn: step.turn, step: step.toStep }
          emit('step/start', { turn: step.turn, step: step.toStep })
          state.pendingStep = null
          state.stepOpened = step.toStep
          break
        case 'replay': {
          const built = buildReplayEvent({ seq: 0, time: 0, version: 4, item: step.item, turnStep: step.turnStep })
          emit(built.type, built.data, { surfaceOp: built.surfaceOp })
          if (Number.isSafeInteger(step.item && step.item.seq)) state.replayedSeqs.push(step.item.seq)
          break
        }
        default:
          throw new Error(`applyScriptLive: unknown step form ${String(step.form)}`)
      }
    }
    closeWindow()
    return state
  } catch (error) {
    // 失败记账：重放已经落盘的副本必须被记录，否则进度会按「计划全部恢复」或
    // 「全未恢复」两头都错（前者剩余轮永久 409，后者重试产生重复副本）。
    let accountingStep = typeof state.stepOpened === 'number' ? state.stepOpened : null
    // 0.52.1（disk-audit）：advance 的 step/end 已落、step/start 被拒时 stepOpened=null，
    // 而此前已有重放副本落盘 —— 旧实现因此**一条记账 notice 都不写**，下一次 restore
    // 把同一批消息再重放一遍（真执行构造：3 条副本已落盘、进度 restoredSeqs=[]，
    // 重试计划重放全部 4 条）。这里重试刚刚失败的那一次 step/start（step/end 之后
    // 引擎期望的正是同一个 step 号），成功则补记账并正常闭合，失败则如实记录原因。
    if (
      script.kind === 'restore' &&
      accountingStep === null &&
      (state.windowOpened || (script.win && script.win.synthetic === false)) &&
      state.replayedSeqs.length > 0 &&
      !state.accountingWritten &&
      state.pendingStep
    ) {
      const retry = state.pendingStep
      try {
        emit('step/start', { turn: retry.turn, step: retry.step })
        state.pendingStep = null
        state.stepOpened = retry.step
        accountingStep = retry.step
      } catch (reopenError) {
        state.accountingFailed = String((reopenError && reopenError.message) || reopenError).slice(0, 200)
      }
    }
    if (script.kind === 'restore' && accountingStep !== null && state.replayedSeqs.length > 0 && !state.accountingWritten) {
      try {
        const pl = script.plan || {}
        const partialText =
          `[消息恢复] 恢复中断：已重放 ${state.replayedSeqs.length} 条，` +
          `seq ${pl.startSeq}..${pl.endSeq} 区间其余消息仍可继续恢复`
        const built = buildRestoreNoticeEvent({
          seq: 0,
          time: 0,
          turnStep: { turn: script.win.turn, step: accountingStep },
          version: 4,
          text: partialText,
          restoreSeq: pl.restoreSeq,
          discard: false,
          restoredSourceSeqs: state.replayedSeqs.slice(),
        })
        emit(built.type, built.data, { surfaceOp: built.surfaceOp })
        state.accountingWritten = true
      } catch (accountingError) {
        state.accountingFailed = String((accountingError && accountingError.message) || accountingError).slice(0, 200)
      }
    }
    closeWindow()
    throw error
  }
}
