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
  restoreNoticeText,
  restoreDiscardText,
  noticeWindowPreamble,
  noticeWindowPostamble,
  buildMarkerEvent,
  buildRestoreNoticeEvent,
  buildReplayEvent,
} from './ops-core.js'

/**
 * 回撤/删除的说明文案（commit 与 tool 渲染共用）。
 * @param {'revert'|'delete'} mode 操作
 * @param {number} seq 目标 seq
 * @param {{shadowedSeqs:number[]}} plan 规划结果
 * @returns {string} 说明正文
 */
export function commitNoticeText(mode, seq, plan) {
  const n = Array.isArray(plan && plan.shadowedSeqs) ? plan.shadowedSeqs.length : 0
  return mode === 'delete' ? `[消息删除] 已遮蔽 seq ${seq}` : `[消息回滚] 已回滚到 seq ${seq}（含）之后的 ${n} 个节点`
}

/**
 * 构造 commit 的语义脚本。
 * @param {{mode:'revert'|'delete', seq:number, win:{synthetic:boolean,turn:number,step:number}, plan:{startSeq:number,endSeq:number,shadowedSeqs:number[]}}} input
 * @returns {{kind:'commit', win:object, plan:object, text:string, steps:Array}} 脚本
 */
export function buildCommitScript({ mode, seq, win, plan }) {
  return {
    kind: 'commit',
    win,
    plan,
    text: commitNoticeText(mode, seq, plan),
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
  const text = plan.discard ? restoreDiscardText(plan) : restoreNoticeText(plan)
  const steps = [
    {
      form: 'notice',
      text,
      restoreSeq: plan.restoreSeq,
      discard: plan.discard === true,
      restoredSourceSeqs: plan.discard ? [] : plan.replayable.map(i => i.seq),
      turnStep: plan.turnStep,
    },
  ]
  let step = plan.turnStep.step
  let assistantInStep = false
  for (const item of plan.discard ? [] : plan.replayable) {
    if (item.role === 'assistant' && assistantInStep) {
      steps.push({ form: 'advance', turn: plan.turnStep.turn, fromStep: step, toStep: step + 1 })
      step += 1
      assistantInStep = false
    }
    steps.push({ form: 'replay', item, turnStep: { turn: plan.turnStep.turn, step } })
    if (item.role === 'assistant') assistantInStep = true
  }
  return { kind: 'restore', win, plan, text, steps, finalStep: step }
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
