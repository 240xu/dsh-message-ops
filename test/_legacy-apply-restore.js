/**
 * 旧 live 直写基线（**仅供 parity 测试对照**，0.45.0 从 src/ops-core.js 移出）。
 *
 * 0.34.2 起生产路径统一走 `ops-write.js` 的语义脚本（`materializeDisk` /
 * `applyScriptLive`）；这里保留旧实现的原因只有一条：parity 测试需要一个**独立的
 * 第二实现**来对照「脚本层没有语义漂移」。放进 src/ 会让「写入单点」不变量名存实亡
 * （srv-audit D26），因此它是测试资产，不是生产代码。
 *
 * 与生产实现的口径差异（有意保留，测试里已逐事件对齐）：
 * - notice 最后写（0.40.0 D3 起生产实现同样如此）；
 * - 不写模型不可见的正文进 content（`data.text` 承载）。
 */
import { randomUUID } from 'node:crypto'
import { replayEventData, restoreDiscardText, restoreNoticeText } from '../src/ops-core.js'

/**
 * 把 planRestore 的计划直接 append 到 live session（旧实现）。
 * @param {object} session 宿主会话（append 接口）
 * @param {object} plan 恢复计划（会写入 finalStep）
 * @param {{flush?: Function}} [options] flush 回调
 * @returns {{restoredCount:number, skipped:number, eventSeqs:number[]}} 旧实现的返回结构
 */
export function applyRestore(session, plan, { flush } = {}) {
  const eventSeqs = []
  const notice = plan.discard ? restoreDiscardText(plan) : restoreNoticeText(plan)
  const ts = plan.turnStep && Number.isSafeInteger(plan.turnStep.turn) && plan.turnStep.turn > 0 ? plan.turnStep : { turn: 1, step: 1 }
  let step = ts.step
  let assistantInStep = false
  const advanceStep = () => {
    session.append('step/end', { turn: ts.turn, step })
    step += 1
    session.append('step/start', { turn: ts.turn, step })
    assistantInStep = false
    plan.finalStep = step
  }
  for (const item of plan.discard ? [] : plan.replayable) {
    if (item.role === 'assistant' && assistantInStep) advanceStep()
    const event = session.append(item.type, replayEventData(item, { turn: ts.turn, step }), { surfaceOp: 'append' })
    if (event && event.seq != null) eventSeqs.push(event.seq)
    if (item.role === 'assistant') assistantInStep = true
  }
  plan.finalStep = step
  const noticeEvent = session.append(
    'system/message',
    {
      turn: ts.turn,
      step,
      // 0.66.2：生产实现改为显式 `sections: []`（宿主投影据此**不**重写系统提示，
      // 见 src/ops-core.js messageSource 的注释）。此处同步，否则对拍会因这一个字段
      // 报「语义漂移」——它是有意的格式演进，不是行为漂移。
      message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt', sections: [] }, content: [] },
      text: notice,
      opsMarker: 'message-ops/v1',
      restoresSeq: plan.restoreSeq,
      restoredSourceSeqs: plan.discard ? [] : plan.replayable.map(i => i.seq),
      ...(plan.discard ? { discarded: true } : {}),
    },
    { surfaceOp: 'append' },
  )
  if (noticeEvent && noticeEvent.seq != null) eventSeqs.push(noticeEvent.seq)
  if (flush) {
    try {
      flush()
    } catch {
      /* flush 失败不回滚已接受的事件 */
    }
  }
  return { restoredCount: plan.discard ? 0 : plan.replayable.length, skipped: plan.skipped, eventSeqs }
}
