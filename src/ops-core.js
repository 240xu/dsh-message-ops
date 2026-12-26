import { randomUUID } from 'node:crypto'

/** OpsError 单点在 session-file.js（computeShadowed 护栏也在那里抛它）；此处转出保持既有导入面。 */
export { OpsError } from './session-file.js'
import { OpsError } from './session-file.js'
/**
 * dsh-message-ops — 可复用操作核心（纯逻辑，无 HTTP、无 dsh-tools 依赖）。
 *
 * HTTP 路由（src/index.js）与 Agent 工具 message_ops 共用这里的函数，
 * 保证两条入口的行为（规划 / 校验 / 错误语义）完全一致。
 *
 * 引擎能力查证（来自安装的运行时 @deepseek-ai/dsh-session/lib/types/surface.js）：
 *   - SurfaceOp 只有 'append' 与 'replace' 两个变体，不存在「解除遮蔽」
 *     操作；surface replace 是 append-only 的永久遮蔽。
 *   - 运行时引擎的 replace 形状是 { op:'replace', startSeq, endSeq }
 *     （dsh-src 仓库较新副本已改名为 start/end；本插件面向安装的运行时，
 *     写入用 startSeq/endSeq，读取端两种拼写都兼容以便前向迁移）。
 *   - 因此「回滚恢复」只能实现为「重放」（replay）：把被遮蔽区间的
 *     user/assistant 消息文本重新 append 为新事件（0.6.0：干净文本无前缀，对齐 opencode），
 *     而不是取消遮蔽。语义差异见 README。
 * @module dsh-message-ops/ops-core
 */

import {
  readReplaceOp,
  messageText,
  messageTextFull,
  computeShadowed,
  looksLikeOwnMarker,
  looksLikeEditMarker,
  MAX_EVENT_SOURCE_EXPANSION,
  expandEditSourceSeqs,
  createExpansionBudget,
  chargeForwardShadowRange,
  MARKER_TEXT_PREFIXES,
  EDIT_MARKER_PREFIX,
  EDIT_OPS_MARKER,
} from './session-file.js'
// 0.57.0（error-surface）：损坏 marker 区间的错误构造与文案单点在 errors.js。
import { corruptReplaceSpanError } from './errors.js'

// messageText 的单点实现在 session-file.js（listMessages 同用）；此处转出保持
// 既有导入面兼容（ops-core 的 messageText 调用方不受影响）。
export { messageText }

/** 带语义状态码的操作错误（单点已迁至 session-file.js，此处仅转出）。 */

/** planRevert：回撤语义 = 遮蔽 targetSeq 及其之后全部可见节点（连续到末尾）。 */
/**
 * 该 seq 是否是一条**回撤/删除 marker**（surfaceOp=replace 的 system/message）？
 *
 * 0.14.0 护栏：marker 是账本，不是对话。允许拿 marker 当回滚目标会产生一种
 * 自噬记录 —— 新 marker 遮蔽旧 marker，`content` 为空、`startSeq===endSeq`，
 * 界面上表现为「恢复之后又多出一条『回滚后的节点』」。实测语料里已经出现过
 * 5 次（seq 3424/3658/3689/3721/3746），全部由 dock 用 `mk.seq` 当目标造成。
 */
export { MARKER_TEXT_PREFIXES, EDIT_MARKER_PREFIX, EDIT_OPS_MARKER }

/** 任何带 well-formed replace surfaceOp 的 system/message（含宿主的系统提示改写）。 */
export function isMarkerEvent(e) {
  return !!e && e.type === 'system/message' && readReplaceOp(e) !== null
}

/**
 * 本插件写的回撤/删除标记（而不是宿主的 compaction checkpoint / 系统提示改写 / tool 改写）。
 *
 * 宿主自己也写 replace 事件（语料：compaction checkpoint 5 条、system 改写 137 条、
 * tool 改写 182 条）；它们同样是 `system/message` 或 user/message + replace op。
 * 只按「有 replace op」判定会把压缩前的整段历史当回撤标记恢复出去（上下文回涨）。
 */
export function isOwnMarkerEvent(e) {
  if (!isMarkerEvent(e)) return false
  if (e.type !== 'system/message') return false
  const src = e.data && e.data.message && e.data.message.source
  // 只认 system 消息（compaction checkpoint 是 user/message，tool 改写是 tool/result）。
  if (src && (typeof src.kind !== 'string' || !src.kind.startsWith('system'))) return false
  // 0.33.0（宿主契约）：身份判据改为**正向**证据 —— data.opsMarker 或正文前缀。
  // 旧的「sources 含字面量 0」守卫在真实日志里恒不命中（surface 头节点是 seq 5/6），
  // 于是宿主的单节点系统提示改写也被当成自有 marker（语料 227/234 条）。
  return looksLikeOwnMarker(e)
}

/**
 * 「marker 不能作为写目标」的统一 409 文案（0.80.2，P2-9）。
 *
 * edit marker 不可恢复（/restore 拒绝它），因此旧文案「restore it instead」对 edit
 * marker 是误导；按 edit 身份明确说明不可恢复，并说明它也不能作为目标。回撤/删除
 * marker 仍保留原有「restore it instead」指引。
 * @param {number} seq 目标 seq
 * @param {object} event 目标事件
 * @param {'revert'|'delete'|'edit'} action 正在执行的动作
 * @returns {string} 409 文案
 */
export function markerTargetRejection(seq, event, action = 'revert') {
  if (looksLikeEditMarker(event)) {
    return (
      `seq ${seq} is an edit marker, not a message — edit markers cannot be restored (they are not revert markers) ` +
      'and cannot be a revert/delete/edit target'
    )
  }
  const verb = action === 'delete' ? 'deleting' : action === 'edit' ? 'editing' : 'reverting'
  return `seq ${seq} is a revert/delete marker, not a message — restore it instead of ${verb} it`
}

export function planRevert(surface, targetSeq) {
  const nodes = surface && Array.isArray(surface.nodes) ? surface.nodes : []
  const startIdx = nodes.indexOf(targetSeq)
  if (startIdx === -1) throw new OpsError(`surface replace: start seq ${targetSeq} not found in surface`, 409)
  const shadowedSeqs = nodes.slice(startIdx)
  if (shadowedSeqs.length === 0) throw new OpsError('nothing to revert', 409)
  // 0.26.0：节点 0 保护面（宿主 assertSystemHeadRewrite，见 systemHeadRejection 的
  // 长注释）。0.80.2（P1-3）：与磁盘 systemHeadRejection 同判 —— 单节点遮蔽
  // system prompt 同样不可逆（restore 只能重放消息，无法把系统提示放回 surface），
  // 旧实现只拦多节点（`shadowedSeqs.length !== 1`），live `/revert`、`/edit` 会
  // 在单头节点上放行并真的写事件。单/多节点一律 409。
  if (startIdx === 0) {
    const headEvent = surfaceHeadEventOf(surface)
    if (headEvent && headEvent.type === 'system/message') {
      const tail =
        shadowedSeqs.length > 1
          ? `回滚它会把系统提示连同后面 ${shadowedSeqs.length - 1} 个节点一起遮蔽 —— 宿主会整份拒绝该日志`
          : `遮蔽它之后系统提示不在 surface 上，恢复（重放）无法把它放回来 —— 这是不可逆的`
      throw new OpsError(
        'surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node' +
          `（目标 seq ${targetSeq} 是 surface 头节点；${tail}）`,
        409,
      )
    }
  }
  return {
    startSeq: targetSeq,
    endSeq: shadowedSeqs[shadowedSeqs.length - 1],
    shadowedSeqs,
  }
}

/**
 * live surface 对象的头事件（宿主 `SurfaceManager` 只暴露 `nodes`，不带事件本体）。
 *
 * 无事件可查时按**保守**口径处理：live surface 的节点 0 在真实会话里恒为
 * system prompt（语料 240/240 份如此），故把「头节点 + 多节点遮蔽」一律拒绝，
 * 而不是放行后让宿主把整份日志拒掉（后者用户无法自救）。
 */
function surfaceHeadEventOf(surface) {
  const events = surface && Array.isArray(surface.events) ? surface.events : null
  if (events) {
    const seq = surface.nodes[0]
    return events.find(e => e && e.seq === seq) || { type: 'system/message' }
  }
  return { type: 'system/message', assumed: true }
}

/** planDelete：单条遮蔽，要求 seq 仍在当前 surface 上可见。 */
export function planDelete(surface, seq) {
  const nodes = surface && Array.isArray(surface.nodes) ? surface.nodes : []
  if (!nodes.includes(seq)) {
    const all = surface && Array.isArray(surface.allNodes) ? surface.allNodes : null
    // live 面没有全量事件（只有 surface.nodes）：无法判定「不存在」时保持 409
    if (all && !all.includes(seq)) throw new OpsError(`seq ${seq} not found in this session surface`, 404)
    throw new OpsError(`seq ${seq} not visible on current surface`, 409)
  }
  // 0.68.3（极端条件审计 D1）：头节点若就是目标 → 拒绝，与磁盘路径（planDeleteFromEvents）
  // 同判。单节点遮蔽「写得进去」不等于「回得来」：restore 只能重放消息，无法把系统提示
  // 放回 surface（实测 restore 返回 restoredCount:0 而 UI 报成功）。live 面拿不到事件本体
  // 时无法判断类型，此时按保守口径拒绝 —— 头节点就是系统提示在真实会话里恒成立。
  const surfaceEvents = surface && Array.isArray(surface.events) ? surface.events : null
  const headSeq = nodes[0]
  if (seq === headSeq) {
    const head = surfaceEvents ? surfaceEvents.find(e => e && e.seq === headSeq) : null
    const isSystemHead = head ? head.type === 'system/message' : true
    if (isSystemHead) {
      throw new OpsError(
        `surface replace: node 0 holds the system prompt and may not be deleted` +
          `（目标 seq ${headSeq} 是 surface 头节点；遮蔽它之后系统提示不在 surface 上，恢复无法把它放回来 —— 这是不可逆的）`,
        409,
      )
    }
  }
  // marker 仍不得当目标（与磁盘路径同判，planDeleteFromEvents 侧有事件本体可判，
  // 这条在 live 路径由调用方给事件，见 opsCommit 的 isMarkerEvent 闸）。
  return { startSeq: seq, endSeq: seq, shadowedSeqs: [seq] }
}

// 写端 replace 拼写（前向兼容雷，评审 P1）：当前运行时引擎
// （@deepseek-ai/dsh-session/lib/types/surface.js 的 isReplaceOp）要求
// {op:'replace', startSeq, endSeq} 且恰好 3 个键；dsh-src 较新副本已改名
// {op:'replace', start, end}（同样恰好 3 个键）。写端做一次运行时探测：
// 先按当前 cohort 的 startSeq/endSeq 形状写，若引擎报
// "invalid replace surfaceOp"（validateNext 在事件入 log 前抛出，失败不落
// 状态、无半写风险），降级用 {start,end} 重试一次并记住结果。读端
// （readReplaceOp/computeShadowed/planRestore）两种拼写始终兼容。
let replaceShape = null // null=未探测 | "legacy"=startSeq/endSeq | "new"=start/end

function replaceOpFor(shape, startSeq, endSeq) {
  return shape === 'new' ? { op: 'replace', start: startSeq, end: endSeq } : { op: 'replace', startSeq, endSeq }
}

/** 测试专用：重置写端拼写探测缓存。 */
export function _resetReplaceShape() {
  replaceShape = null
}

/**
 * v4 消息归属（producer-owned source）构造。
 *
 * 0.8.1 P0 实机事故：dsh 0.2.0 收紧 v4 准入后，本插件写的每条消息都缺
 * `message.source` → `format v4 message requires a producer-owned source kind`
 * → **整份日志被拒绝，20 个会话在 UI 打不开**（v4 要求 kind 非空且非
 * "plugin"；v3 反过来要求 system/message 的 kind==="plugin"，两边都不
 * 接受缺失）。
 *
 * 形状必须**同时满足 v3 与迁移后的 v4**（实测踩出来的）：
 *  - v3（v2-to-v3 `assertV3RowAdmission`）要求 `system/message` 的
 *    `message.source.kind === "plugin"`，否则报 `system message requires
 *    plugin source`。而插件的 `findSessionDirs` 会 v4 → v3 → 旧单帧逐级回退，
 *    24 个 v3 日志是活靶子。
 *  - v4 的 `source()` 只拒绝**字面量** `"plugin"`（v3-to-v4:126），而
 *    `producerKind()` 对未知插件返回 `plugin:<name>` —— 该值 v4 接受。
 *  → `{kind:"plugin", plugin:"<name>"}` 是唯一两边都合法的形状：迁移时
 *    `rewritePluginSource` → `producerKind` → `plugin:@240xu/dsh-message-ops`。
 *
 * ⚠️ 不要改成 `{kind:"message-ops"}`：它在 v3 直接非法（实测 FAIL）。
 */
const PLUGIN_NAME = '@240xu/dsh-message-ops'
const PRODUCER_KIND = `plugin:${PLUGIN_NAME}` // 迁移后的 v4 形态

/**
 * 按**目标代**构造消息 source —— v3 与 v4 的合法形状互斥（实测）：
 *
 *   source                                  v3 日志      v4 日志
 *   {kind:"plugin", plugin:<name>}          PASS ✅      FAIL ✗（拒字面量 "plugin"）
 *   {kind:"plugin:<name>"}（producerKind）  FAIL ✗      PASS ✅
 *   {kind:"message-ops"}                    FAIL ✗      PASS ✅
 *
 * 根因：v3 的 `assertV3RowAdmission` 要求 system 类消息 `source.kind==="plugin"`；
 * v4 的 `source()` 只拒绝**字面量** "plugin"，而 `producerKind()` 对未知插件产出
 * `plugin:<name>`，该值 v4 接���。
 * 插件的 `findSessionDirs` 会 v4 → v3 → 旧单帧逐级回退（语料里 24 个 v3 日志），
 * 所以**必须按写到哪里决定形状**，不能一刀切。
 *
 * @param {number|undefined} version 目标日志的 header.version（4 = v4；其余按 v3 形状）
 */
function messageSource(role, version) {
  const r = role ?? 'system'
  // ⚠️ role=system 只能写 "system-prompt"：Session 运行时层（dsh-session/lib/index.js:1206）
  // 对 `system/message` 要求 kind **严格等于** "system-prompt"，比 v4 格式闸更严，
  // 任何 producer-owned kind（含 plugin:<name>）都会被加载端拒���：
  //   `session event at seq N message must have system-prompt source`
  //
  // 0.66.2（缓存稳定 + 宿主投影）：必须显式带 `sections: []`。
  // 宿主的 system-prompt 投影（`dsh-system-prompt/lib/index.js` apply）：
  //   `source.sections === undefined` → 把状态清成 `{sections: [], needsRebuild: true}`
  //   → 下一次装配会**重写整个 system prompt 节点**（`rebuildSystemPrompt`，replace 头部）；
  //   `source.sections === []` 且无 `reset` → 直接 `return state`（**零改动**）。
  // 旧写法（只给 kind）等于每次回滚都逼宿主重写系统提示：多一条头部 replace，
  // 且一旦任何 section 被丢弃，提示前缀变化会连带**打掉模型侧 prompt 缓存**。
  // 格式合法性：`assertSystemSectionMetadata` 对空数组放行（要求 content 为 text 块，
  // 我们写的是 `content: []`，无引用需要校验）。
  if (r === 'system') return { kind: 'system-prompt', sections: [] }
  if (version === 4) return { kind: PRODUCER_KIND, role: r }
  return { kind: 'plugin', plugin: PLUGIN_NAME, role: r }
}

/**
 * 重放副本的 source —— 必须保持 `kind: 'user'`。
 *
 * 宿主 `messageDefinition.start`（dsh-client-ui-chat）只把 `source.kind === 'user'`
 * 的 user/message 渲染成用户气泡；其余 kind 一律降级成 context 注入，落进
 * 「过程」折叠区、正文不显示。旧实现用 `plugin:<name>` 区分副本，直接后果是
 * **恢复出来的提问在界面上消失**（真机实测：只剩助手回答）。
 *
 * 副本用 `replayedFrom` 自识别：`markCommitted` / `applyLiveCommitted` 据此排除，
 * 否则"恢复"会立刻被当成"用户又说了话"而提交 marker，dock 一恢复就消失。
 *
 * @param {{seq?:number}} item 重放项（`seq` 是原消息 seq）
 * @returns {object} v3/v4 都合法的 source：真人输入为 `{kind:'user', rpcId, replayedFrom}`，
 *   注入行保留原 kind 与其它字段并附加 `replayedFrom`
 */
function userReplaySource(item) {
  const from = item && item.seq
  const replayedFrom = Number.isSafeInteger(from) ? from : null
  const original = item && item.source
  const kind = original && typeof original.kind === 'string' && original.kind ? original.kind : 'user'
  // 真人输入：新 rpcId（副本不是那次发送）、kind 必须仍是 user。
  if (kind === 'user') return { kind: 'user', rpcId: randomUUID(), replayedFrom }
  // 注入行（time-context / tool-jobs / agent-instructions / runtime-context …）：
  // 保留原 kind —— 宿主仍把它渲染成注入上下文，不会伪造出一条"用户发言"。
  // 真机实测：旧实现把 time-context 副本写成 plugin:* → 恢复后以用户消息形态出现。
  return { ...original, kind, replayedFrom }
}

function assistantReplaySource(item, version) {
  const source = item && item.source
  if (version === 4) {
    if (
      !source ||
      source.kind !== 'model' ||
      typeof source.provider !== 'string' ||
      !source.provider ||
      typeof source.model !== 'string' ||
      !source.model
    ) {
      // 0.57.0（error-surface）：这是**日志数据**问题（v4 的 assistant/message 缺少
      // model source，多来自旧版插件/外部损坏），不是内部缺陷 —— 旧实现抛 500 被脱敏成
      // 「internal error」，用户既不知道为什么恢复不了，也不知道还能怎么办。恢复是可
      // 回退的操作：其它轮次仍可恢复，整段可改用 discard 停用，所以 409 + 明确出口。
      throw new OpsError(
        'cannot replay this assistant message: its log entry has no model source (provider/model), which v4 requires; ' +
          'restore the other turns, or discard this revert marker to stop restoring it — open the session once in the dsh host to repair the log if it persists',
        409,
      )
    }
    return { ...source }
  }
  if (source && typeof source === 'object' && typeof source.kind === 'string' && source.kind) {
    return { ...source }
  }
  return messageSource('assistant', version)
}

/**
 * 重放事件的 data 形状 —— **按事件类型分派**。
 *
 * 0.8.1 P0 实机事故（第二处）：`user/message` 的 v4 契约里**消息本体字段
 * 直接摊在 data 上**（`data.id` / `data.role` / `data.source` /
 * `data.content`），而 `assistant/message` 才包一层 `data.message`
 * （并带 turn/step）。旧代码对两者一律写 `{ message: {...} }` →
 * user/message 被双重包裹成 `data.message.role`，且丢 id、丢 source。
 * 正确形状见 `dsh-session-format-v2-to-v3/lib/index.js:264-271`。
 */
export function replayEventData(item, ts, version = 4) {
  if (item.type === 'user/message') {
    return {
      id: item.id ?? randomUUID(),
      role: 'user',
      source: userReplaySource(item),
      content: [{ type: 'text', text: item.text }],
    }
  }
  if (!ts || !Number.isSafeInteger(ts.turn) || ts.turn <= 0 || !Number.isSafeInteger(ts.step) || ts.step <= 0) {
    throw new OpsError('replayEventData: assistant/message 需要打开的 turn/step，拒绝写出注定无法加载的事件', 500)
  }
  return {
    turn: ts.turn,
    step: ts.step,
    message: {
      id: item.id ?? randomUUID(),
      role: 'assistant',
      source: assistantReplaySource(item, version),
      content: [{ type: 'text', text: item.text }],
    },
    // ⚠️ v4 契约 `stream: AssistantStreamRecord[]` **非可选**
    // （SessionEventMap，见 dsh-agent-preset-registry/lib/typert.host.js:647）。
    //
    // 缺它的后果不是「格式闸拒绝」——格式闸对 stream 只有 Array.isArray 守卫，
    // 会放行——而是**运行期炸在投影层**：
    //   dsh-token-meter/lib/types/usage-projection.js:65  usageOf()
    //     → data.usage === undefined 时回落到
    //   dsh-llm/lib/index.js:1412  lastAssistantStreamChunk(stream, 'usage')
    //     → `for (index = stream.length - 1; ...)` ← stream 是 undefined
    //     → TypeError: Cannot read properties of undefined (reading 'length')
    // 抛出点没有 try/catch：
    //   - 历史加载  → dsh-session-query/lib/index.js:482 → UI「Failed to load history」→ **正文 0 行**
    //   - 控制流基线 → dsh-api-session-controller/lib/index.js:1178 → 逸出 async* →
    //     `[session-controller] control stream failed`（一个坏会话打死全站控制流）
    //
    // `stream: []` 是**已实测安全**的取值：
    //   expandAssistantStream([]) → [] → assertCurrentAssistantStreams 里 timed.length===0 直接 continue，
    //   跳过 content/usage/replayState 的 deepStrictEqual 校验；UI 走 message.content 渲染，不依赖 stream。
    // ⚠️ 反面教材：不要写「半填充流」（如只放 message-end/usage chunk）——
    //   一旦 timed.length !== 0，宿主要求 blocks()/usage/replayState 与 message 全部深等，做不全就是新的写坏。
    stream: [],
  }
}

/**
 * surface replace 落定：append 一条承载 replace 的 system/message。
 * sourceEventSeqs 必须覆盖被遮蔽的全部 surface 节点（引擎
 * assertProvenance 强校验，缺失即抛错）。
 */
/**
 * deriveTurnStep：从事件流尾部回溯最近的正整数 turn/step 坐标。
 *
 * 0.5.4（实机 P0）：dsh 0.2.0 收紧 v4 准入（assertV4SystemMessageFields）——
 * 每个 system/message 的 data 必须带正整数 turn/step。缺失时持久层
 * encodeEventBatch 抛出的 SessionFormatError **未被任何层捕获 → 打死整个 dsh
 * 进程**（包装实测 exit=1，栈：assertV4SystemMessageFields ← encodeEventBatch
 * ← cordis apply）。通知事件复用最近一次活动的坐标（row-admission 只做
 * positive 校验，无状态机匹配要求）；空/旧日志兜底 1/1。
 */
export function deriveTurnStep(events) {
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i--) {
      const d = events[i] && events[i].data
      if (d && Number.isSafeInteger(d.turn) && d.turn > 0 && Number.isSafeInteger(d.step) && d.step > 0) {
        return { turn: d.turn, step: d.step }
      }
    }
  }
  return { turn: 1, step: 1 }
}

/**
 * 规划承载 notice 的 turn/step 窗口。
 *
 * v4 关系状态机要求 `system/message` 的 `data.turn/step` 匹配**当前打开**的
 * turn+step（`assertReleasedV4Relationships` → `requireStep`）。但用户恰恰在会话
 * **空闲**时想回滚消息，而正常会话都以 `turn/end` 收尾 —— 实测 364 个日志里
 * **340 个（93%）空闲时 turn+step 是关闭的**。若此时拒绝，功能等于不存在。
 *
 * 出路：引擎 append-only（Session 公开方法里确无 insert/splice），所以把 notice
 * 包进一个**自足的合成 turn**：turn/start → step/start → notice → step/end → turn/end。
 * 这正是 dsh 自己的崩溃恢复（`openTurnClosers`���用同一手法合��闭合事件。
 * 已对官方校验闸实测四种情形全部通过：append 型 / 单节点 replace / 多节点 replace /
 * 遮蔽受保护头（正确拒绝）。
 *
 * 合成 turn 带 `reason:"message-ops"`，UI 与审计可据此识别，不与真实模型轮次混淆。
 *
 * @returns {{synthetic: boolean, turn: number, step: number,
 *            preamble?: Array, postamble?: Array}}
 */
/** 合成 turn 落盘后，把宿主 idle agent 的 turn 游标对齐到该 turn（否则下一条真实消息会重号）。 */
/** 取 live 会话对应的宿主动机（属性优先、ctx.get 兜底；两者都没有返回 null）。 */
export function liveAgentOf(ctx, session, agentsOverride) {
  if (!session || typeof session.id !== 'string') return null
  // 0.39.4：宿主 0.2.3 的 fiber 隔离下插件 fiber 里 `ctx.get('agents')` 可能恒
  // undefined；调用方用 `ctx.inject` 预捕获后从第 3 参传入（与
  // alignLiveTurnCursor 同口径）。srv-audit D1：运行中闸门曾因此在真机形态下失效。
  let agents = null
  if (agentsOverride && typeof agentsOverride.get === 'function') agents = agentsOverride
  try {
    if (agents) {
      /* 已用捕获实例 */
    } else if (ctx && ctx.agents) agents = ctx.agents
  } catch {
    /* getter threw */
  }
  if (!agents) {
    try {
      agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : null
    } catch {
      /* absent */
    }
  }
  try {
    return agents && typeof agents.get === 'function' ? agents.get(session.id) : null
  } catch {
    return null
  }
}

/**
 * 合成 turn 前置闸：宿主动机不是 idle（running / maintenance…）时**不要写**合成窗口。
 *
 * 为什么必须拒绝而不是写完再对齐：`alignLiveTurnCursor` 只在 `phase.kind === 'idle'`
 * 时推进 `lastTurn`；maintenance 结束会用**进入前的** lastTurn 还原。写进去的
 * turn/start(N) 就会和宿主下一轮使用的 N 重号，加载端关系闸拒绝整份日志
 * （`turn/start does not open the expected turn`）→ 会话直接打不开。
 */
export function livePhaseError(ctx, session, agentsOverride) {
  const agent = liveAgentOf(ctx, session, agentsOverride)
  if (!agent) return null
  const phase = agent.phase
  const kind = phase && typeof phase.kind === 'string' ? phase.kind : null
  if (kind && kind !== 'idle') return new OpsError(`session is busy (agent phase ${kind}); stop it and retry`, 409)
  return null
}

export function alignLiveTurnCursor(ctx, session, turn, agentsOverride) {
  if (!Number.isSafeInteger(turn) || turn < 1 || !session || typeof session.id !== 'string') return false
  // 0.11.4：插件 `inject` 故意留空（tools 是可选增强），因此 `ctx.agents`
  // **属性访问恒为 undefined** —— 旧实现只写 `ctx.agents`，这条对齐从来没执行过。
  // 实测 `ctx.get("agents")` 在 HTTP 请求期可解析（同 resolveSession 的取法），
  // 故属性优先、ctx.get 兜底。
  // 0.37.4：宿主 0.2.3 上首两种取法都可能拿不到（fiber 隔离），调用方可通过
  // `ctx.inject(['agents'])` 预捕获服务并从这里传入。
  let agents = null
  try {
    if (agentsOverride) agents = agentsOverride
  } catch {
    /* override getter threw */
  }
  try {
    if (ctx && ctx.agents) agents = ctx.agents
  } catch {
    /* getter threw */
  }
  if (!agents) {
    try {
      agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : null
    } catch {
      /* absent */
    }
  }
  let agent = null
  try {
    agent = agents && typeof agents.get === 'function' ? agents.get(session.id) : null
  } catch {
    /* registry miss */
  }
  if (!agent || agent.phase?.kind !== 'idle' || typeof agent.setPhase !== 'function') return false
  const lastTurn = Number.isSafeInteger(agent.phase.lastTurn) ? agent.phase.lastTurn : 0
  if (lastTurn >= turn) return false
  agent.setPhase({ kind: 'idle', lastTurn: turn })
  return true
}

export function sessionLogOf(session) {
  if (!session) return null
  if (Array.isArray(session.log)) return session.log
  if (Array.isArray(session.events)) return session.events
  if (typeof session.events === 'function') {
    try {
      const log = session.events()
      return Array.isArray(log) ? log : null
    } catch {
      return null
    }
  }
  return null
}

export function planNoticeWindow(events) {
  let turn = null,
    step = null,
    maxTurn = 0
  for (const e of events ?? []) {
    const d = e?.data
    if (Number.isSafeInteger(d?.turn) && d.turn > maxTurn) maxTurn = d.turn
    switch (e?.type) {
      case 'turn/start':
        turn = d?.turn ?? null
        step = null
        break
      case 'step/start':
        step = d?.step ?? null
        break
      case 'step/end':
        step = null
        break
      case 'turn/end':
        turn = null
        step = null
        break
      default:
        break
    }
  }
  // 会话正开着 turn+step（例如上一轮被中断）→ 直接用现成窗口，不造合成 turn
  if (turn !== null && step !== null) return { synthetic: false, turn, step }
  if (turn !== null) throw new OpsError('session is between steps; retry after the current turn settles', 409)
  const nextTurn = maxTurn + 1
  return { synthetic: true, turn: nextTurn, step: 1 }
}

/** 合成窗口的前缀事件（seq/time 由调用方分配）。 */
export function noticeWindowPreamble(win) {
  if (!win.synthetic) return []
  return [
    { kind: 'turn/start', data: { turn: win.turn, reason: 'message-ops' } },
    { kind: 'step/start', data: { turn: win.turn, step: win.step } },
  ]
}

/** 合成窗口的后缀事件。 */
export function noticeWindowPostamble(win) {
  if (!win.synthetic) return []
  return [
    { kind: 'step/end', data: { turn: win.turn, step: win.step } },
    // ⚠️ turn/end.data.reason 是**必填契约**（types.d.ts:271-276），引擎自己也这么写
    // （dsh-session/lib/index.js:783-786）。UI 的 trajectory 装配器无防护地读
    // `match.event.data.reason.kind`（dsh-client-ui-trajectory/lib/client.js:997-998）
    // → 缺字段会让整个会话页白屏（ConversationNodeAssembler.replayContext 抛 TypeError）。
    // 用 "completed"：这是成功的记账 turn；用 "interrupted" 会被聊天 UI 渲染成“已停止”。
    { kind: 'turn/end', data: { turn: win.turn, reason: { kind: 'completed' } } },
  ]
}

/**
 * 展开 `sourceEventSeqs` 的存储形态为宿主内存态整数序列。
 *
 * ⚠️ 宿主把**连续 ≥3 个** seq 无损压缩成 `[start, end]` 闭区间对
 * （dsh-session/lib/index.js `encodeSeqRanges`，读盘 `decodeSeqRanges` 再展开）。
 * 因此 `[[780, 782]]` 表示 **780、781、782 三个**节点，不是「两个端点」。
 * 早期版本用 `flat(Infinity)` 处理 —— 会把 `[3, 6]` 变成 `3, 6`，
 * 丢掉区间内的 4、5，写出的 marker 被引擎判 `sourceEventSeqs must include
 * every shadowed surface node; missing 4, 5` 而 500/409。
 * P2-2（0.80.2）：重复的 pair / 整数只展开一次；单次调用展开量受
 * `MAX_EVENT_SOURCE_EXPANSION` 限制（超出抛 OpsError(409)），防止畸形反向
 * marker 用重复 pair 把展开循环放大成 CPU/内存 DoS。与 session-file 的
 * `expandEditSourceSeqs` 同口径，恢复候选与隐藏集因此保持一致（P2-4）。
 *
 * @param {unknown} value 存储形态（整数与/或 `[start, end]` 闭区间）
 * @returns {number[]} 去重后保持首次出现顺序的整数序列
 */
/** 与 session-file.computeShadowed 同值的区间上限（单条 marker 最多展开多少 seq）。 */
export const MAX_SPAN = 1_000_000

/** 展开预算超限（与 session-file.sourceExpansionBudgetError 同款文案/状态码）。 */
function sourceExpansionBudgetError(detail) {
  return new OpsError(
    `surface replace source expansion budget exceeded (${detail}): refusing to materialize (corrupt or hostile replace marker?)`,
    409,
  )
}

export function expandSourceSeqs(value) {
  const out = []
  const seen = new Set()
  const seenRanges = new Set()
  let used = 0
  const charge = (count, detail) => {
    if (used + count > MAX_EVENT_SOURCE_EXPANSION) {
      throw sourceExpansionBudgetError(`${detail} ${used + count} > ${MAX_EVENT_SOURCE_EXPANSION}`)
    }
    used += count
  }
  const push = seq => {
    if (!Number.isSafeInteger(seq)) throw new OpsError('surface replace sources must be integer seqs', 500)
    if (seen.has(seq)) return
    seen.add(seq)
    out.push(seq)
  }
  for (const entry of Array.isArray(value) ? value : []) {
    if (Array.isArray(entry)) {
      if (entry.length !== 2) throw new OpsError('surface replace source ranges must be [start, end] pairs', 500)
      const [start, end] = entry
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) {
        throw new OpsError('surface replace source ranges require integer start <= end', 500)
      }
      if (end - start > MAX_SPAN) {
        throw corruptReplaceSpanError(`[${start}..${end}]`)
      }
      const key = start + ':' + end
      if (seenRanges.has(key)) continue
      seenRanges.add(key)
      charge(end - start + 1, `range [${start}..${end}]`)
      for (let seq = start; seq <= end; seq += 1) push(seq)
    } else {
      if (!Number.isSafeInteger(entry)) throw new OpsError('surface replace sources must be integer seqs', 500)
      if (seen.has(entry)) continue
      charge(1, `seq ${entry}`)
      push(entry)
    }
  }
  return out
}

export function applySurfaceReplace(session, startSeq, endSeq, sourceEventSeqs, noticeText, turnStep, opsMarker = 'message-ops/v1') {
  const ts = turnStep && Number.isSafeInteger(turnStep.turn) && turnStep.turn > 0 ? turnStep : { turn: 1, step: 1 }
  const sources = expandSourceSeqs(sourceEventSeqs)
  const data = {
    turn: ts.turn,
    step: ts.step,
    // 0.33.0（宿主 P0）：正文**不写进 content**。宿主 SystemPromptProjection 把
    // 每个非空 system/message 当系统提示节点：append 型会追加重复 prompt 并让正文
    // 进模型上下文，replace 型会在下一 series 被改写成空。记账文案放 data.text，
    // 宿主格式闸与运行时闸均 PASS（实测），模型不再可见。
    message: { id: randomUUID(), role: 'system', source: messageSource('system', 4), content: [] },
    text: noticeText,
    opsMarker,
  }
  if (replaceShape) {
    return session.append('system/message', data, { surfaceOp: replaceOpFor(replaceShape, startSeq, endSeq), sourceEventSeqs: sources })
  }
  try {
    const event = session.append('system/message', data, { surfaceOp: replaceOpFor('legacy', startSeq, endSeq), sourceEventSeqs: sources })
    replaceShape = 'legacy'
    return event
  } catch (err) {
    if (!/invalid replace surfaceOp/.test(String(err && err.message))) throw err
    const event = session.append('system/message', data, { surfaceOp: replaceOpFor('new', startSeq, endSeq), sourceEventSeqs: sources })
    replaceShape = 'new'
    return event
  }
}

/**
 * planRestore：从磁盘事件流规划「回滚恢复」。
 *
 * @param {Array} events 磁盘全量事件（readSessionFile 的返回）
 * @param {number} restoreSeq 一次 revert/delete 落定的 system/message 事件的
 *   seq（其 surfaceOp 为 replace、sourceEventSeqs 记录了被遮蔽节点）
 * @param {number} [upToSeq] 按轮步进上限（含）；缺省 = 整段
 * @param {number[]} [excludeSeqs] 先前轮次已重放的源 seq（不得重复重放）
 * @returns {{restoreSeq:number,startSeq:number,endSeq:number,upToSeq:number,
 *   replayable:Array,skipped:number,pendingTurnsAfterCap:number}}
 *   `pendingTurnsAfterCap` 是 upToSeq 之后仍未重放的轮数：文案用它区分
 *   「整段无可重放（标记停用）」与「本次上限之前没有、后面还有待恢复」。
 */
export function planRestore(events, restoreSeq, upToSeq, excludeSeqs) {
  if (!Array.isArray(events)) throw new OpsError('restore: events must be an array', 500)
  if (!Number.isSafeInteger(restoreSeq) || restoreSeq < 0) throw new OpsError('invalid seq', 400)
  const ev = events.find(e => e && e.seq === restoreSeq)
  if (!ev) throw new OpsError(`restore: event seq ${restoreSeq} not found in log`, 404)
  if (looksLikeEditMarker(ev)) {
    throw new OpsError(
      `restore: seq ${restoreSeq} is not a message-ops revert marker (it is an edit marker) — edit markers cannot be restored`,
      409,
    )
  }
  // 0.80.5：fold 现在对正向超 span marker 抛 OpsError(404)（与 computeShadowed
  // 同判）；read/restore 直接调用沿用历史 409 + 可操作文案，先于 fold 收敛。
  {
    const earlyRange = readReplaceOp(ev)
    if (earlyRange && earlyRange.startSeq <= earlyRange.endSeq && earlyRange.endSeq - earlyRange.startSeq > MAX_SPAN) {
      throw corruptReplaceSpanError(`[${earlyRange.startSeq}..${earlyRange.endSeq}]`)
    }
  }
  // 0.27.0：已被后续回撤取代的 marker **不再是可恢复对象**。
  //
  // 真机复现：回撤到第二条（M1）→ 再回撤到第一条（M2，区间覆盖 M1）→ dock 里
  // M1 仍在待恢复列表；点恢复把「第二条/第三条」重放回末尾，而这三条正是用户
  // 刚刚回撤掉的。语义上 M1 已被 M2 取代，恢复它等于绕过 M2。
  // 判据见 supersededByMarker（排除了只覆盖 marker 自己的「自噬」记录）。
  let fold
  try {
    fold = foldSurfaceNodes(events)
  } catch (error) {
    if (error instanceof OpsError && error.status === 404 && /exceeds MAX_SPAN/.test(String(error.message))) {
      throw corruptReplaceSpanError(error.message)
    }
    throw error
  }
  const superseder = supersededByMarker(fold, restoreSeq)
  if (superseder !== null) {
    const supersederEvent = events.find(e => e && e.seq === superseder)
    const laterKind = supersederEvent && looksLikeEditMarker(supersederEvent) ? 'edit' : 'revert'
    throw new OpsError(
      `restore: marker seq ${restoreSeq} is shadowed by a later ${laterKind} (seq ${superseder}) — restore that later marker first` +
        `（该回撤标记已被后续回撤遮蔽；先恢复后一次回撤，否则会把已经回撤掉的内容重新放出来）`,
      409,
    )
  }
  // 读取端拼写统一走 session-file 的 readReplaceOp（双拼写兼容的单点）。
  const range = readReplaceOp(ev)
  if (!range) {
    throw new OpsError(`restore: seq ${restoreSeq} is not a revert/delete marker event (no well-formed replace surfaceOp)`, 409)
  }
  if (!isOwnMarkerEvent(ev)) {
    throw new OpsError(
      `restore: seq ${restoreSeq} is not a message-ops revert marker (it is a host surface rewrite such as a compaction checkpoint) — refusing to replay its shadowed history`,
      409,
    )
  }
  const { startSeq, endSeq } = range
  // 0.8.0 按轮步进：upToSeq 给定则只重放到该 seq（含），后续仍保持遮蔽；
  // excludeSeqs = 已重放过（先前轮次 notice 的 restoredSourceSeqs 并集），
  // **必须排除，否则每轮都从区间头重放 → 消息副本刷屏**（0.8.0 实测 B1）。
  //
  // 0.26.0（根因修正）：候选集必须是**该 marker 真正遮蔽的节点**，不是数值区间。
  // 宿主 foldSurface 用节点索引 splice，数值区间会**连带把早先 marker 已遮蔽的
  // 节点算进来** → 重放用户根本没回滚过的消息。实测 session-ab6f marker 1197：
  // 区间 89..1191 里数值候选 151 条，宿主遮蔽集只有 `[89, 90, 1191]` —— 旧实现会把
  // 149 条早已被遮蔽的历史消息当作"恢复对象"重放出去（复原的是别人回滚掉的内容）。
  // 0.68.3（极端条件审计 D3）：**读路径的闸，写路径也要有**。
  // `computeShadowed`（/messages）对畸形 marker 区间会 409 快速失败：整数、start>=0、
  // start<=end、end-start<=MAX_SPAN。但 `planRestore` 之前只走 `markerShadowedSeqs`
  // 的数值回退分支才校验，且**有 sourceEventSeqs 凭据时完全不看区间** —— 于是
  // `restore` 能在一份「读都读不了」的伪造日志上返回 200 并写入合成 turn+notice。
  // 这里在**取候选之前**统一过闸，与读路径同判、同文案、同状态码。
  for (const bound of [startSeq, endSeq]) {
    if (!Number.isSafeInteger(bound) || bound < 0) {
      throw corruptReplaceSpanError(`[${startSeq}..${endSeq}] (non-integer or negative boundary)`)
    }
  }
  // ⚠️ 反向区间**不在这里拒绝**：0.26.0 起已有明确决策（见 computeShadowed 的 M2′
  // 注释与 test ⑦）—— 宿主 fold 是节点索引区间，数值反向在无 provenance 时
  // 「无法等价推导」，此时**不出候选也不 throw**，让用户还能用 discard 停用该标记；
  // 抛错会让这类历史/损坏 marker 变成点了就报错的死按钮。
  if (endSeq - startSeq > MAX_SPAN) {
    throw corruptReplaceSpanError(`[${startSeq}..${endSeq}]`)
  }
  const shadowed = markerShadowedSeqs(events, ev, fold)
  // 数值区间仅用于「无法判定遮蔽集」的历史/损坏 marker（markerShadowedSeqs 返回 null）。
  // 反向区间（start > end）在数值口径下**没有语义**（宿主是节点索引区间）——
  // 猜 min..max 会重放用户根本没回滚过的消息，故此时一律不出候选（与
  // `computeShadowed` 对无凭据反向 marker 的历史约定一致：视为未遮蔽任何东西）。
  const numericOnly = shadowed == null && startSeq <= endSeq
  const top = Math.max(startSeq, endSeq)
  const numericLo = Math.min(startSeq, endSeq)
  // shadowed == null 且反向区间 → 空集（不猜）。numericOnly 时此集不参与判定。
  const shadowedSet = shadowed == null ? new Set() : new Set(shadowed.filter(q => Number.isSafeInteger(q)))
  const stepCap = Number.isSafeInteger(upToSeq) ? upToSeq : null
  const excluded = Array.isArray(excludeSeqs) ? new Set(excludeSeqs.filter(q => Number.isSafeInteger(q))) : null
  const replayable = []
  // 0.52.0：upToSeq 之后**仍可重放**的候选（按轮步进尚未处理的部分）。只用于文案
  // 区分「整段真的没有可重放内容（标记停用）」与「本次上限之前没有、后面还有
  // 待恢复轮（标记仍活跃）」——旧实现两种情形共用同一句「就此停用」，与
  // `restoreProgress.complete=false` 自相矛盾。
  const replayableBeyondCap = []
  let skipped = 0
  for (const e of events) {
    if (!e || typeof e.seq !== 'number') continue
    if (numericOnly) {
      if (e.seq < numericLo || e.seq > top) continue
    } else {
      if (!shadowedSet.has(e.seq)) continue
    }
    if (stepCap !== null && e.seq > stepCap) {
      // 按轮步进：落在 upToSeq 之后的候选仍保持遮蔽（不计 skipped，它们不是"跳过"）
      if (isReplayableMessage(e) && !(excluded && excluded.has(e.seq)) && messageTextFull(e).trim()) {
        replayableBeyondCap.push(e)
      }
      continue
    }
    if (isReplayableMessage(e)) {
      if (excluded && excluded.has(e.seq)) continue
      // 0.23.0（深挖 S-1）：重放必须取**全段**。宿主把长文本拆成多个 content
      // 段（compaction checkpoint 实测 321+7954+20 三段），旧实现用 messageText
      // 只取首段 → 恢复副本永久丢掉后半段。实测 898 条多段消息受影响、
      // 累计丢 175 万字符，其中 133 条是真人输入。
      const text = messageTextFull(e)
      if (!text.trim()) {
        skipped++
        continue
      }
      replayable.push({
        seq: e.seq,
        type: e.type,
        role: e.type === 'user/message' ? 'user' : 'assistant',
        text,
        // user 反向也带 source：注入行要按原 kind 重放（见 userReplaySource）。
        source:
          e.type === 'assistant/message'
            ? e.data && e.data.message
              ? e.data.message.source
              : undefined
            : e.data && e.data.source
              ? e.data.source
              : undefined,
      })
    } else {
      // tool/*、system/* 与注入行（非真实用户输入）都不是重放对象：跳过并计数
      skipped++
    }
  }
  // 0.5.6：区间无可重放消息（如只遮蔽了 tool/system 事件）不再 409 ——
  // dock 会为这类标记常驻显示恢复按钮，409 死按钮 = 永远清不掉（实测 8 连 409）。
  // 改为返回空计划：ops-write 的脚本仍会追加说明 notice（含 restoresSeq）→ 标记停用、
  // dock 计数递减；语义如实：0 条重放 + 文案说明区间无 user/assistant 内容。
  const effectiveUpTo = stepCap === null ? top : Math.min(stepCap, top)
  // 「剩余几轮」与进度面板同粒度：真实用户输入开一轮，其后到下一个 user 前的
  // assistant 回复并入同轮（`groupPendingTurns` 单点口径）。
  const pendingTurnsAfterCap = groupPendingTurns(
    replayableBeyondCap.map(e => e.seq),
    new Map(replayableBeyondCap.map(e => [e.seq, e])),
  ).length
  return {
    restoreSeq,
    startSeq,
    endSeq,
    upToSeq: effectiveUpTo,
    replayable,
    skipped,
    pendingTurnsAfterCap,
  }
}

/**
 * 停用（discard）文案：live append 与磁盘路径共用，避免两处各写一份、改一处漏一处。
 * @param {object} plan 恢复计划（planRestore 的返回值）
 * @returns {string} 说明文本
 */
export function restoreDiscardText(plan) {
  return (
    `[消息操作] 回撤标记 seq ${plan.restoreSeq} 已停用（丢弃）：区间内容保持遮蔽、未重放；` +
    `日志原文仍在，可搜索`
  )
}

/**
 * 恢复说明文案 + 本次通知是否停用标记（live append 与磁盘路径共用）。
 *
 * 0.52.0：空可重放分两种语义，旧实现共用一句「该回撤标记就此停用」——
 * 其中第二种与 `restoreProgress.complete=false` 直接矛盾（用户读文案以为已丢弃，
 * 贴条却仍显示待恢复轮）：
 *  (a) 整段真的没有可重放内容（marker 只遮蔽 tool/system/注入行/空文本）：
 *      本次通知就是停用通知，标记不再活跃 → `stopped: true`；
 *  (b) 本次 `upToSeq` 之前没有可重放内容、但上限之后仍有待恢复轮：
 *      标记**仍活跃**，本次只是记账 → 文案不得出现「停用/丢弃」，`stopped` 缺省。
 *
 * @param {object} plan planRestore 的返回值（也接受只有 replayable/upToSeq 的旧调用形态）
 * @returns {{text:string, stopped:boolean}} 说明正文与被停用标记
 */
export function restoreNoticeInfo(plan) {
  const replayable = Array.isArray(plan.replayable) ? plan.replayable : []
  const pendingTurns = Number.isSafeInteger(plan.pendingTurnsAfterCap) ? plan.pendingTurnsAfterCap : 0
  if (replayable.length > 0) {
    return {
      text:
        `[消息恢复] 重放 seq ${plan.startSeq}..${plan.upToSeq != null ? plan.upToSeq : plan.endSeq} 的 ${replayable.length} 条消息` +
        (plan.upToSeq != null && plan.upToSeq < plan.endSeq ? `（按轮步进：seq ${plan.upToSeq + 1}..${plan.endSeq} 仍遮蔽）` : '') +
        (plan.skipped > 0 ? `（另有 ${plan.skipped} 条不可重放事件已跳过）` : '') +
        `；原区间仍处于遮蔽状态，恢复为重放而非解除遮蔽`,
      stopped: false,
    }
  }
  if (pendingTurns > 0 && Number.isSafeInteger(plan.upToSeq)) {
    return {
      text:
        `[消息恢复] 本次上限（seq ≤ ${plan.upToSeq}）之前没有可重放内容；` +
        `回撤标记仍待恢复，剩余 ${pendingTurns} 轮（用更大的 upToSeq 继续，或不带 upToSeq 一次恢复全部）`,
      stopped: false,
    }
  }
  return {
    text:
      `[消息恢复] seq ${plan.startSeq}..${plan.endSeq} 区间无可重放的 user/assistant 消息（` +
      `内容为 tool/system 事件或空文本）——该回撤标记就此停用，区间保持遮蔽`,
    stopped: true,
  }
}

/** 恢复说明文案（仅文本；`restoreNoticeInfo` 的向后兼容包装）。 */
export function restoreNoticeText(plan) {
  return restoreNoticeInfo(plan).text
}

/**
 * 0.8.0：计算一次 revert/delete 标记的「恢复进度」。
 *
 * @param {Array} events 全量事件（含标记与其后的恢复 notice）
 * @param {number} markerSeq 标记事件 seq
 * @returns {{ startSeq:number, endSeq:number, restoredSeqs:number[], pendingSeqs:number[], complete:boolean, legacy:boolean }}
 *   - restoredSeqs：已被重放过的源 seq（来自各 notice 的 restoredSourceSeqs）
 *   - pendingSeqs：仍未重放的、可重放的源 seq（贴条按行展示用）
 *   - complete：是否已全部恢复（标记不再活跃）
 *   - legacy：旧通知（无 restoredSourceSeqs 字段）→ 视为整段已恢复
 */
/**
 * 可重放候选 = 真实用户输入 + 助手回复。
 *
 * 注入行（runtime-context / system-reminder / time-context / skill-catalog …）虽然
 * 也是 user/message 且带文本，但它们**不是对话内容**：宿主下一轮会重新注入，
 * 重放只会把内部提示再发一遍，并在 dock 里生成「#35」这种无意义行 ——
 * 真机实测：回撤一条用户消息，展开框出现 4 行，其中 3 行是 #35/#36/#37。
 *
 * @param {object} e 会话事件
 * @returns {boolean} 是否可作为恢复（重放）对象
 */
function isReplayableMessage(e) {
  if (!e) return false
  if (e.type === 'assistant/message') return true
  if (e.type !== 'user/message') return false
  const d = e.data
  // v4 把消息本体摊在 data 上；v3/旧日志包在 data.message 里（两套读法都要认）。
  const source =
    d && d.source && typeof d.source === 'object'
      ? d.source
      : d && d.message && d.message.source && typeof d.message.source === 'object'
        ? d.message.source
        : null
  // 没有 source 的旧日志 / 夹具：按用户内容处理（真实 v4 注入行一定带 kind）
  if (!source) return true
  // 0.33.2：恢复副本（带 replayedFrom）**可以**成为候选 —— 候选集只包含「被更晚的
  // marker 遮蔽」的节点，那正是副本被再次回撤的场景；排除它会导致
  // 「回撤 → 恢复 → 再回撤 → 恢复」永久丢掉被回撤的用户提问（有答无问，
  // restoredSourceSeqs 也少一条）。重复重放由 excludeSeqs/restoredSeqs 去重。
  return source.kind === 'user'
}

/**
 * 「该 marker 的可重放候选集」单点口径（restoreProgress 直算版与索引版共用）。
 *
 * 0.26.0：候选取**宿主遮蔽集**（`markerShadowedSeqs`），不再取数值区间。
 * 与 `planRestore` 的候选集同源，二者因此不会再出现「进度说还有 151 条待恢复、
 * 实际只能恢复 2 条」的分裂。空文本消息仍然不算候选（重放不出内容）。
 *
 * 兜底：抹蔽集无法判定（历史损坏 marker）时退回数值区间，与旧行为一致。
 *
 * @param {Array} events 全量事件
 * @param {object} marker 标记事件
 * @param {{startSeq:number,endSeq:number}} range marker 的 replace 区间
 * @returns {number[]} 候选 seq（升序）
 */
function restoreCandidates(events, marker, range, fold = null) {
  const shadowed = markerShadowedSeqs(events, marker, fold)
  const candidates = []
  if (shadowed) {
    const set = new Set(shadowed.filter(q => Number.isSafeInteger(q)))
    for (const e of events) {
      if (!e || typeof e.seq !== 'number' || !set.has(e.seq)) continue
      if (!isReplayableMessage(e)) continue
      if (!messageTextFull(e).trim()) continue
      candidates.push(e.seq)
    }
    // 升序：宿主遮蔽集按**节点序**（compaction checkpoint 的反向区间会得到非升序
    // 数组），而贴条按行展示与 step 步进都假定升序（旧实现天然升序）。
    return candidates.sort((a, b) => a - b)
  }
  const lo = Math.min(range.startSeq, range.endSeq)
  const hi = Math.max(range.startSeq, range.endSeq)
  // 反向区间（start > end）且遮蔽集无法判定（无凭据、折叠也定位不到端点）→
  // 与 `computeShadowed` 的历史约定一致：**视为未遮蔽任何东西**，不拿 min..max
  // 去猜。数值区间对反向 marker 没有语义（宿主是节点索引区间），瞎猜会重放
  // 用户根本没回滚过的消息。
  if (range.startSeq > range.endSeq) return []
  for (const e of events) {
    if (!e || typeof e.seq !== 'number' || e.seq < lo || e.seq > hi) continue
    if (!isReplayableMessage(e)) continue
    if (!messageTextFull(e).trim()) continue
    candidates.push(e.seq)
  }
  return candidates
}

export function restoreProgress(events, markerSeq) {
  const list = Array.isArray(events) ? events : []
  const marker = list.find(e => e && e.seq === markerSeq)
  if (!marker) return null
  const range = readReplaceOp(marker)
  if (!range) return null
  // 宿主的 replace 事件（compaction checkpoint / 系统提示改写）不是回撤标记：
  // 不产生「待恢复轮」，否则 dock 会列出压缩前的整段历史并可点恢复。
  if (!isOwnMarkerEvent(marker)) return null
  const { startSeq, endSeq } = range
  if (startSeq <= endSeq && endSeq - startSeq > MAX_SPAN) {
    throw corruptReplaceSpanError(`[${startSeq}..${endSeq}]`)
  }
  let candidates
  try {
    candidates = restoreCandidates(list, marker, range)
  } catch (error) {
    if (error instanceof OpsError && error.status === 404 && /exceeds MAX_SPAN/.test(String(error.message))) {
      throw corruptReplaceSpanError(error.message)
    }
    throw error
  }
  const notices = list.filter(e => e && e.data && e.data.restoresSeq === markerSeq)
  const restored = new Set()
  let legacy = false
  let discarded = false
  for (const n of notices) {
    // 0.8.1：显式丢弃（不重放内容、仅停用标记）也算完成——
    // 用户场景"我都没回滚过，清掉测试遗留条"，2709 条重放是另一种污染。
    if (n.data.discarded === true) {
      discarded = true
      continue
    }
    const seqs = n.data && Array.isArray(n.data.restoredSourceSeqs) ? n.data.restoredSourceSeqs : null
    if (!seqs) {
      legacy = true
      continue
    }
    for (const q of seqs) if (Number.isSafeInteger(q)) restored.add(q)
  }
  const pending = candidates.filter(q => !restored.has(q))
  return {
    startSeq,
    endSeq,
    restoredSeqs: Array.from(restored).sort((a, b) => a - b),
    pendingSeqs: pending,
    // 0.33.2：区分「全部恢复完」与「本来就没有可恢复内容」。两者 complete 都是
    // true，但只有前者该拒绝再次恢复；后者必须允许写停用 notice（0.5.6 语义）。
    candidateCount: candidates.length,
    complete: legacy || discarded ? true : pending.length === 0,
    legacy,
    discarded,
  }
}

/**
 * 恢复进度索引（`buildDerived` 每份日志建一次）。
 *
 * 0.26.0 新增 `candidateTexts`：索引版候选集必须与直算版**同源同判据**
 * （遮蔽集 + `messageTextFull` 非空）。旧实现建索引时用 `messageText`（首段）
 * 判非空、按数值区间选候选 —— 与 `planRestore` 三处口径分裂，实测 457 条
 * 前向 marker 里 17 条候选集与宿主真值不符（16 条 compact-checkpoint、
 * 1 条 system-prompt）。现在把「节点序遮蔽集」一并缓存进索引：`buildDerived`
 * 每份日志只折叠一次 surface，标记越多越省。
 */
export function buildRestoreIndex(events) {
  const bySeq = new Map()
  const noticesByMarker = new Map()
  const candidates = []
  const textBySeq = new Map()
  for (const e of events) {
    if (!e || typeof e.seq !== 'number') continue
    bySeq.set(e.seq, e)
    if (isReplayableMessage(e)) {
      // 0.26.0：判据与 planRestore 对齐 —— 首段为空但后段有内容的也算候选
      // （实测 0 条「首段空而全文非空」，但口径必须一处，否则未来必分裂）。
      // 0.49.0：只取一次全文 —— 多段消息的 messageTextFull 会 join 出新串，
      // 旧实现调用两次等于白算一次（100k 合成事件上约 10ms 级）。
      const text = messageTextFull(e)
      if (text.trim()) {
        candidates.push(e.seq)
        textBySeq.set(e.seq, text)
      }
    }
    const markerSeq = e.data && e.data.restoresSeq
    if (Number.isSafeInteger(markerSeq)) {
      const list = noticesByMarker.get(markerSeq)
      if (list) list.push(e)
      else noticesByMarker.set(markerSeq, [e])
    }
  }
  const fold = foldSurfaceNodes(events)
  return { bySeq, noticesByMarker, candidates, textBySeq, fold }
}

export function restoreProgressFromIndex(index, markerSeq) {
  const marker = index.bySeq.get(markerSeq)
  if (!marker) return null
  const range = readReplaceOp(marker)
  if (!range) return null
  if (!isOwnMarkerEvent(marker)) return null
  const { startSeq, endSeq } = range
  // 0.26.0：候选集走与 restoreProgress 完全相同的单点口径（遮蔽集，非数值区间）。
  const shadowed = markerShadowedSeqs([], marker, index.fold)
  const candidates = []
  if (shadowed) {
    const set = new Set(shadowed.filter(q => Number.isSafeInteger(q)))
    for (const q of index.candidates) if (set.has(q)) candidates.push(q)
  } else if (startSeq <= endSeq) {
    const lo = Math.min(startSeq, endSeq)
    const hi = Math.max(startSeq, endSeq)
    for (const q of index.candidates) if (q >= lo && q <= hi) candidates.push(q)
  }
  // 反向区间且遮蔽集无法判定（无凭据）→ 与直算版 restoreCandidates 同口径：视为
  // 未遮蔽任何东西（不拿 min..max 瞎猜）。旧索引版会在这里退回数值区间，导致
  // /messages 的 marker 行显示「仍有 4 条待恢复」，而 restore 直算认为已完成。
  const notices = index.noticesByMarker.get(markerSeq) || []
  const restored = new Set()
  let legacy = false
  let discarded = false
  for (const n of notices) {
    if (n.data.discarded === true) {
      discarded = true
      continue
    }
    const seqs = n.data && Array.isArray(n.data.restoredSourceSeqs) ? n.data.restoredSourceSeqs : null
    if (!seqs) {
      legacy = true
      continue
    }
    for (const q of seqs) if (Number.isSafeInteger(q)) restored.add(q)
  }
  const pending = candidates.filter(q => !restored.has(q))
  return {
    startSeq,
    endSeq,
    restoredSeqs: Array.from(restored).sort((a, b) => a - b),
    pendingSeqs: pending,
    // 0.33.2：区分「全部恢复完」与「本来就没有可恢复内容」。两者 complete 都是
    // true，但只有前者该拒绝再次恢复；后者必须允许写停用 notice（0.5.6 语义）。
    candidateCount: candidates.length,
    complete: legacy || discarded ? true : pending.length === 0,
    legacy,
    discarded,
  }
}

/**
 * 把待恢复 seq 按「轮」分组：真实用户输入开一轮，其后的助手回复并入同轮；
 * 换 turn 号的助手回复单起一轮（注入行引导的轮没有真实用户消息）。
 *
 * 0.28.0：注入行已不在候选集里（见 isReplayableMessage），旧实现「user 就开新轮」
 * 会把一条用户消息后面的助手回复按 user 切分，恢复面板出现同一轮拆成多行。
 *
 * @param {number[]} seqs 升序待恢复 seq
 * @param {Map<number, object>} bySeq seq → 事件
 * @returns {Array<{turnSeq:number, turn:number|null, seqs:number[]}>} 按轮分组
 */
function groupPendingTurns(seqs, bySeq) {
  const turns = []
  let current = null
  for (const q of seqs) {
    const e = bySeq.get(q)
    if (!e) continue
    const turn = e.data && Number.isSafeInteger(e.data.turn) ? e.data.turn : null
    if (e.type === 'user/message') {
      current = { turnSeq: q, turn: turn, seqs: [q] }
      turns.push(current)
      continue
    }
    const sameTurn = current !== null && (current.turn === null || turn === null || current.turn === turn)
    if (sameTurn) {
      if (current.turn === null) current.turn = turn
      current.seqs.push(q)
      continue
    }
    current = { turnSeq: q, turn: turn, seqs: [q] }
    turns.push(current)
  }
  return turns
}

export function pendingRestoreTurnsFromIndex(index, markerSeq, progress) {
  if (!progress || progress.pendingSeqs.length === 0) return []
  return groupPendingTurns(progress.pendingSeqs, index.bySeq).map(t => ({ turnSeq: t.turnSeq, seqs: t.seqs }))
}

/**
 * 0.8.0：贴条按行展示用 —— 列出该标记仍未重放的「轮」（一个 user 消息及其后
 * 到下一个 user 之前的 assistant 回复算一轮，对齐 opencode 按轮步进恢复）。
 *
 * @param {Array} events 全量事件
 * @param {number} markerSeq 标记事件 seq
 * @param {{pendingSeqs:number[]}=} progress **可选**：调用方已经算好的
 *   restoreProgress(events, markerSeq) 结果。原先这里内部再调一次
 *   restoreProgress —— 对同一 marker 是 O(events) 的纯重复扫描（每次都要
 *   全量遍历 + messageText 提取），而 opsList 对每个 marker 都要先算一遍
 *   progress 再问「待恢复轮」，等于每标记白扫两遍。传入已算好的 prog 即可
 *   省掉；不传则维持原行为（内部自算），既有调用方/测试不受影响。
 * @returns {Array<{ turnSeq:number, seqs:number[] }>} 按 seq 升序
 */
export function pendingRestoreTurns(events, markerSeq, progress = null) {
  const prog = progress || restoreProgress(events, markerSeq)
  if (!prog || prog.pendingSeqs.length === 0) return []
  const list = Array.isArray(events) ? events : []
  const bySeq = new Map()
  for (const e of list) if (e && typeof e.seq === 'number') bySeq.set(e.seq, e)
  return groupPendingTurns(prog.pendingSeqs, bySeq).map(t => ({ turnSeq: t.turnSeq, seqs: t.seqs }))
}

// ---------------------------------------------------------------------------
// HTTP 信任围栏 / 浏览器 cookie 鉴权 —— 0.28.0 拆到 auth.js（单一职责）。
// 这里只做转出，保持既有导入面（index.js 与测试都从 ops-core 取）。
// ---------------------------------------------------------------------------
export {
  isTrustedApiRequest,
  isJsonContentType,
  browserAuthPayload,
  loadBrowserAuthSecret,
  _setWebAuthSecret,
  _resetWebAuth,
  webAuthGate,
} from './auth.js'

// ---------------------------------------------------------------------------
// 0.5.7 · 磁盘路径（lazy-view 会话不进对象层时的回退）
// ---------------------------------------------------------------------------
// store-miss 时**直接向日志追加 zstd 帧**（字段逐项镜像引擎金标准），磁盘会话的
// 视图按帧重读、追加即可见；live 会话仍走引擎路径。复盘见 README「0.5.7」。

/** 事件类型是否为 surface 节点（message 类；step/end、turn/end 等结构性事件不是）。 */
export function isSurfaceMessageType(type) {
  return type === 'user/message' || type === 'assistant/message' || type === 'system/message' || type === 'developer/message'
}

/** 磁盘可见节点：按事件流推导的 message 类 seq（剔除既有遮蔽）。 */
/**
 * 当前 surface 上的**全部**节点（v4 的 5 种 surface 类型），已剔除被遮蔽的。
 *
 * ⚠️ 与 `diskVisibleNodes` 的区别是关键的（0.8.2 实机事故）：
 * `diskVisibleNodes` 只收 4 种**消息**类型（UI 列表用），而 v4 的 surface 还包含
 * `tool/result`。surface replace 的 `sourceEventSeqs` 必须覆盖**被遮蔽的每一个
 * surface 节点**（`foldSurface`：`sourceEventSeqs must include every shadowed
 * surface node`）—— 用消息集合当溯源会漏掉区间内的 tool/result，**整份日志被
 * 加载端拒绝**。这正是历史上 14 个打不开的会话的真正成因（不是区间压缩编码问题）。
 *
 * ── 0.26.0 根因修正 ────────────────────────────────────────────────────────
 * 旧实现用 `computeShadowed` 的**数值区间**语义（`startSeq..endSeq` 里所有 seq
 * 都算被遮蔽），宿主用的是**节点索引**语义（`nodes.indexOf(startSeq)` /
 * `nodes.indexOf(endSeq)` 定位后 `splice`）。两者在「区间内还有别人先遮蔽掉的
 * 节点」时**不等价**：数值语义会连带把早先标记已遮蔽的节点重复算进去，节点序
 * 语义只消费当时仍在表上的节点。
 *
 * 实测（263 份可折叠语料，与安装的 `foldSurface` 逐份对拍）：
 *   - 节点数组与本实现一致：**新 263/263、旧 216/263**（旧实现 47 份分歧）；
 *   - replace 的 `shadowedSeqs`：本实现 263/263 完全一致（0 分歧）；
 *   - 用宿主闸复验回滚目标（每份日志全部可见节点）：**旧实现 13787 个目标里
 *     2495 个被宿主拒绝（18.1%：`start seq not found in surface` 2285、
 *     `node 0 holds the system prompt` 195、`sourceEventSeqs missing shadowed`
 *     15）；新实现 11323 个目标 0 拒绝**。
 *
 * 反向区间（`startSeq > endSeq`，语料 afcc0453 共 9 条 compact-checkpoint）在
 * 宿主是**合法的节点序区间**（索引 start < 索引 end）；节点序实现天然支持，
 * 数值实现只能退回「凭据」近似。故本实现统一走节点序，端点解析不了时才回落
 * 到旧数值口径（损坏/伪造日志不因此炸掉整份读取）。
 *
 * @param {Array} events 全量事件
 * @returns {{ nodes:number[], shadowedByMarker:Map<number,number[]>, bySeq:Map<number,object>, fallbacks:number, expansionUsed:number }}
 */
export function foldSurfaceNodes(events) {
  const nodes = []
  const shadowedByMarker = new Map()
  const bySeq = new Map()
  let fallbacks = 0
  // 0.80.5：与 computeShadowed / computeShadowAttribution 同一全事件预算，正向区间
  // 宽度与反向凭据展开量都计入（按事件顺序、每事件去重规则同 expandEditSourceSeqs）；
  // 正向超 span 同样抛 404（与 hidden 同判、HTTP 409）。
  const expansionBudget = createExpansionBudget()
  const list = Array.isArray(events) ? events : []
  for (const e of list) if (e && Number.isSafeInteger(e.seq)) bySeq.set(e.seq, e)
  for (const e of list) {
    if (!e || !Number.isSafeInteger(e.seq)) continue
    const range = readReplaceOp(e)
    let credential = null
    if (range) {
      if (range.startSeq <= range.endSeq) {
        chargeForwardShadowRange(range.startSeq, range.endSeq, expansionBudget)
      } else {
        // 反向区间在节点序实现下恒走凭据回退；先按读侧统一口径展开（pair/去重/单事件与
        // 全事件预算），使预算错误与 hidden 集（computeShadowAttribution）同判同码。
        credential = expandEditSourceSeqs(e.sourceEventSeqs, expansionBudget)
      }
    }
    if (!isSurfaceType(e.type)) continue
    if (!range) {
      nodes.push(e.seq)
      continue
    }
    const startIdx = nodes.indexOf(range.startSeq)
    const endIdx = nodes.indexOf(range.endSeq)
    if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
      const shadowed = nodes.slice(startIdx, endIdx + 1)
      shadowedByMarker.set(e.seq, shadowed)
      nodes.splice(startIdx, endIdx - startIdx + 1, e.seq)
      continue
    }
    // 端点不在当前节点表上（历史损坏/伪造 marker）：退回旧数值口径，绝不 throw —
    // 读取路径必须能打开日志，规划路径由下面的显式校验（409）负责拒绝。
    fallbacks += 1
    let kept
    if (range.startSeq <= range.endSeq) {
      kept = nodes.filter(q => q < range.startSeq || q > range.endSeq)
    } else {
      // 与 computeShadowAttribution / markerShadowedSeqs 同口径：展开 pair、去重、
      // 只消费 < marker.seq 的凭据（hidden 只把更早的节点算作被遮蔽）。
      const removed = new Set()
      for (const s of credential || []) if (s < e.seq) removed.add(s)
      kept = nodes.filter(q => !removed.has(q))
    }
    kept.push(e.seq)
    nodes.length = 0
    nodes.push(...kept)
  }
  return { nodes, shadowedByMarker, bySeq, fallbacks, expansionUsed: expansionBudget.used }
}

/**
 * 某个 marker「真正遮蔽了哪些 surface 节点」。
 *
 * 优先级：宿主节点序折叠结果 → `sourceEventSeqs` 凭据 → 旧数值区间。
 * 实测 485 条 replace 中 452 条凭据与宿主遮蔽集**完全相等**、33 条为超集
 * （多为同一 turn 内顺带列出的结构性 seq），**0 条缺失** —— 所以凭据是可靠的
 * 次优来源；数值区间是最后兜底（历史 marker 无凭据时）。
 *
 * @returns {number[]|null} null = 完全无法判定（无区间也无凭据）
 */
function markerShadowedSeqs(events, marker, fold = null) {
  if (!marker) return null
  const state = fold || foldSurfaceNodes(events)
  const known = state.shadowedByMarker.get(marker.seq)
  if (known) return known
  const range = readReplaceOp(marker)
  if (!range) return null
  // 正向区间：与 computeShadowed / computeShadowAttribution 同口径按数值区间展开
  // （凭据只描述宿主节点序消费的节点，不能缩小/扩大正向数值遮蔽集）。
  if (range.startSeq <= range.endSeq) {
    // 0.33.2：数值回退必须与 computeShadowed 同一上限，否则一条损坏/伪造 marker
    // （end-start 可达 1e9）就能把 /messages 的事件循环卡死（实测 8s 超时）。
    if (range.endSeq - range.startSeq > MAX_SPAN) {
      throw corruptReplaceSpanError(`[${range.startSeq}..${range.endSeq}]`)
    }
    const out = []
    for (let q = range.startSeq; q <= range.endSeq; q += 1) out.push(q)
    return out
  }
  // 反向区间：数值方向无意义，唯一等价推导源是 sourceEventSeqs；读侧与 hidden 同用
  // 宽松展开（忽略畸形条目、pair 展开、去重、单事件预算；span 超限 404）。
  const src = Array.isArray(marker.sourceEventSeqs) ? expandEditSourceSeqs(marker.sourceEventSeqs) : null
  if (src && src.length > 0) return src.filter(q => q < marker.seq)
  return null
}

export function diskSurfaceNodes(events) {
  return foldSurfaceNodes(events).nodes
}

/**
 * 该 marker 是否已被**后续真正回撤**取代（于是不可再恢复）。
 *
 * 判据 = 存在 seq 更大的 replace marker，其节点序遮蔽集包含本 marker，
 * **且该集合不止一个节点**。
 *
 * 为什么要求 `shadowed.length > 1`：历史上存在「自噬 marker」——旧 dock 拿 marker
 * 自己当目标写出的 `startSeq === endSeq === 前一 marker seq`、content 为空 的记录。
 * 它只覆盖前一条 marker 本身，不代表用户又回撤了一次；此时恢复前一条 marker
 * 恰恰是唯一的挽回路径（否则该回撤永远无法撤销）。
 *
 * 真机复现的负例：回撤到第二条（M1）→ 再回撤到第一条（M2，遮蔽集 = [第一条,
 * 第一条的答复, M1]）→ 恢复 M1 会把用户已回撤掉的第二、三条重新放回会话末尾。
 *
 * @param {{shadowedByMarker: Map<number, number[]>}} fold foldSurfaceNodes 的结果
 * @param {number} markerSeq 待判定 marker 的 seq
 * @returns {number|null} 取代它的 marker seq；null = 未被取代
 */
export function supersededByMarker(fold, markerSeq) {
  if (!fold || !(fold.shadowedByMarker instanceof Map)) return null
  let hit = null
  for (const [laterSeq, shadowed] of fold.shadowedByMarker) {
    if (!Number.isSafeInteger(laterSeq) || laterSeq <= markerSeq) continue
    if (!Array.isArray(shadowed) || shadowed.length <= 1) continue
    if (shadowed.includes(markerSeq)) hit = hit === null ? laterSeq : Math.min(hit, laterSeq)
  }
  return hit
}

/**
 * 一次折叠算出「哪些 marker 已被后续回撤取代」。
 *
 * `/messages` 的派生缓存用它给每行打 `superseded`（客户端 dock 据此隐藏），
 * 与 `planRestore` 的 409 闸共用同一条语义（`supersededByMarker`）。
 *
 * @param {Array} events 全量事件
 * @param {{shadowedByMarker: Map<number, number[]>}|null} [fold] 已经折叠过的
 *   surface 节点表（可选）。deriveFromEvents 手里有 buildRestoreIndex 的 fold，
 *   传进来可省掉一次 foldSurfaceNodes 全量扫描（20k 事件约 6ms、100k 约 74ms）。
 * @returns {Map<number, number>} marker seq → 取代它的 marker seq
 */
export function supersededMarkers(events, fold = null) {
  const state = fold || foldSurfaceNodes(events)
  const out = new Map()
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || !Number.isSafeInteger(e.seq)) continue
    if (!readReplaceOp(e)) continue
    const superseder = supersededByMarker(state, e.seq)
    if (superseder !== null) out.set(e.seq, superseder)
  }
  return out
}

function isSurfaceType(type) {
  return isSurfaceMessageType(type) || type === 'tool/result'
}

export function diskVisibleNodes(events) {
  const state = foldSurfaceNodes(events)
  return state.nodes.filter(seq => {
    const e = state.bySeq.get(seq)
    return e && isSurfaceMessageType(e.type)
  })
}

/**
 * 宿主保护面：surface 节点 0 承载 system prompt。
 *
 * `surface.js` `assertSystemHeadRewrite`（安装版 0.2.0-rc.2，385-394 行）：
 * 当 `startIdx === 0` 且该节点是 `system/message` 时，replace **必须**本身是
 * `system/message` 且只遮蔽那一个节点，否则整份日志被加载端拒绝：
 *   `surface replace: node 0 holds the system prompt and may be rewritten only
 *    by a system/message over exactly that node`
 *
 * 实测：243 份无 compaction 日志里 27 个「可见的头节点」回滚目标，旧规划器
 * **全部放行**（把头节点之后全部遮蔽 = 多节点），宿主**全部拒绝**；在 6112 个
 * 目标上以宿主闸复验，「节点序 + 本护栏」的判定与宿主 0 分歧。
 *
 * @param {Array} surfaceNodes 节点序 surface（已剔除遮蔽）
 * @param {number} startIdx 目标在节点表上的索引
 * @param {number} shadowedCount 本次将遮蔽的节点数
 * @returns {string|null} 拒绝理由；null = 通过
 */
/**
 * 禁止把 surface 头节点（system prompt）当成回撤/删除目标（0.68.3）。
 *
 * 0.26.0 起这里只拦「多节点」情形（`shadowedCount > 1`），单节点遮蔽放行 —— 理由是
 * 「宿主要求 replace 事件本身是 system/message，delete 写的就是 system/message，故单节点
 * 头删除合法」。**这个理由只覆盖「写得进去」，没覆盖「能不能回来」**：
 * 极端条件审计实测（D1）：单节点遮蔽 system 头之后，`restore` 返回
 * `{ok:true, restoredCount:0, skipped:1}` —— 系统提示从此不在 surface 上，
 * derived 里再也算不出它，插件**没有任何手段把它恢复回去**，而 UI 报的是成功。
 * 这是不可逆的数据丢失 + 静默错误，因此单节点与多节点一律拒绝。
 *
 * @param {Array} events 事件流
 * @param {number[]} surfaceNodes 折叠后的 surface 节点 seq 列表
 * @param {number} startIdx 目标节点在 surface 里的下标
 * @param {number} shadowedCount 本次会遮蔽多少个节点
 * @returns {string|null} 拒绝原因（null = 放行）
 */
function systemHeadRejection(events, surfaceNodes, startIdx, shadowedCount) {
  if (startIdx !== 0) return null
  const headSeq = surfaceNodes[0]
  const head = (events ?? []).find(e => e && e.seq === headSeq)
  if (!head || head.type !== 'system/message') return null
  const tail =
    shadowedCount > 1
      ? `回滚它会把系统提示连同后面 ${shadowedCount - 1} 个节点一起遮蔽 —— 宿主会整份拒绝该日志`
      : `遮蔽它之后系统提示不在 surface 上，恢复（重放）无法把它放回来 —— 这是不可逆的`
  return (
    `surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node` +
    `（目标 seq ${headSeq} 是 surface 头节点；${tail}）`
  )
}

/** 磁盘版 planRevert：target 必须可见，遮蔽 target 之后（含）全部可见节点。 */
export function planRevertFromEvents(events, targetSeq) {
  // 0.14.0 护栏：marker 不是对话，不能被回滚（否则产生自噬的空 replace 记录）。
  const targetEvent = (events ?? []).find(e => e && e.seq === targetSeq)
  if (isMarkerEvent(targetEvent)) {
    throw new OpsError(markerTargetRejection(targetSeq, targetEvent, 'revert'), 409)
  }
  if (readReplaceOp(targetEvent) !== null) {
    // 宿主自己的 replace 事件（compaction checkpoint / 系统提示改写 / tool 改写）
    // 不是可回滚的消息：遮蔽它会让模型同时看不到摘要与原文。
    throw new OpsError(`seq ${targetSeq} is a host surface rewrite, not a message — refusing to revert it`, 409)
  }
  // 一次折叠同时产出「全部 surface 节点」与「message 节点」（旧实现折叠两遍，
  // 大日志上 planRevertFromEvents 实测 141.4 ms，其中一半是白重算）。
  const state = foldSurfaceNodes(events)
  const nodes = state.nodes.filter(seq => {
    const e = state.bySeq.get(seq)
    return e && isSurfaceMessageType(e.type)
  })
  const startIdx = nodes.indexOf(targetSeq)
  if (startIdx === -1) throw new OpsError(`surface replace: start seq ${targetSeq} not found in surface`, 409)
  // 目标用「消息」集合（回滚对象是消息），溯源用「全部 surface」集合（0.8.2 修正）
  const surfaceIdx = state.nodes.indexOf(targetSeq)
  if (surfaceIdx === -1) throw new OpsError(`surface replace: start seq ${targetSeq} not found in surface`, 409)
  const shadowedSeqs = state.nodes.slice(surfaceIdx)
  if (shadowedSeqs.length === 0) throw new OpsError('nothing to revert', 409)
  const headReject = systemHeadRejection(events, state.nodes, surfaceIdx, shadowedSeqs.length)
  if (headReject) throw new OpsError(headReject, 409)
  return { startSeq: targetSeq, endSeq: shadowedSeqs[shadowedSeqs.length - 1], shadowedSeqs }
}

/**
 * 磁盘版 planDelete：单条可见遮蔽。
 *
 * 0.26.0 补齐两道旧实现缺失的护栏（与 `planRevertFromEvents` 对齐）：
 *   1. **marker 不能当删除目标** —— 旧实现只在 revert 侧拦，delete 侧放行；
 *      实测 session-645bd9 的 marker seq 21：`revert` → 409 DENY，`delete`
 *      → **ALLOW**，落定即「遮蔽 marker 自己」的自噬空记录（语料 3424/3658/
 *      3689/3721/3746/7252/7524/7525/7526/8954… 共 51 条空 content marker 就是这么来的）。
 *   2. **节点 0 保护** —— delete 虽是单节点，但若目标就是头节点且头节点是
 *      `system/message`，宿主要求 replace 事件本身必须是 `system/message`
 *      （delete 写的就是 system/message，故单节点头删除**合法**）；这里仍显式
 *      校验以免未来改成别的写法时静默失效。
 */
export function planDeleteFromEvents(events, seq) {
  const targetEvent = (events ?? []).find(e => e && e.seq === seq)
  // 0.41.3（srv-audit D19）：seq 根本不存在 → 404（与 /text 口径一致）；
  // 存在但被遮蔽/非消息 → 409。旧实现两者都报 409「not visible」。
  if (!targetEvent) throw new OpsError(`seq ${seq} not found in this session log`, 404)
  if (isMarkerEvent(targetEvent)) {
    throw new OpsError(markerTargetRejection(seq, targetEvent, 'delete'), 409)
  }
  if (readReplaceOp(targetEvent) !== null) {
    throw new OpsError(`seq ${seq} is a host surface rewrite, not a message — refusing to delete it`, 409)
  }
  const state = foldSurfaceNodes(events)
  const visible = state.nodes.filter(q => {
    const e = state.bySeq.get(q)
    return e && isSurfaceMessageType(e.type)
  })
  if (!visible.includes(seq) || !state.nodes.includes(seq)) {
    throw new OpsError(`seq ${seq} not visible on current surface`, 409)
  }
  // 0.68.3（极端条件审计 D1）：头节点是 system prompt 时一律拒绝 —— 单节点遮蔽同样
  // 不可恢复（restore 只能重放消息，无法把系统提示放回 surface）。见 systemHeadRejection。
  const headReject = systemHeadRejection(events, state.nodes, state.nodes.indexOf(seq), 1)
  if (headReject) throw new OpsError(headReject, 409)
  // 单节点遮蔽：溯源就是它自己（0.8.2：也走完整 surface 判定，避免非 surface 节点）
  return { startSeq: seq, endSeq: seq, shadowedSeqs: [seq] }
}

/** 下一个可用 seq（全量事件 max+1；结构性事件也占 seq）。 */
export function nextSeqFrom(events) {
  let max = -1
  for (const e of events) if (e && Number.isSafeInteger(e.seq) && e.seq > max) max = e.seq
  return max + 1
}

/** 磁盘回撤/删除标记事件（字段镜像引擎金标准：type/seq/time/data/sourceEventSeqs/surfaceOp）。 */
export function buildMarkerEvent({ seq, time, turnStep, text, startSeq, endSeq, shadowedSeqs, version = 4, opsMarker = 'message-ops/v1' }) {
  const sources = expandSourceSeqs(shadowedSeqs)
  return {
    type: 'system/message',
    seq,
    time,
    data: {
      turn: turnStep.turn,
      step: turnStep.step,
      message:
        version === 4
          ? { id: randomUUID(), role: 'system', source: messageSource('system', version), content: [] }
          : { id: randomUUID(), role: 'system', source: messageSource('system', version), content: [{ type: 'text', text }] },
      // v4：正文放 data（宿主透传额外字段），模型不可见；v3 的精确键校验会拒绝额外
      // 字段，而 v3 写入已由磁盘路径整体拒绝（见 index.js），这里只为历史夹具保留。
      ...(version === 4 ? { text, opsMarker } : {}),
    },
    sourceEventSeqs: sources,
    surfaceOp: { op: 'replace', startSeq, endSeq },
  }
}

/**
 * 磁盘恢复说明事件（restoresSeq → dock 移除该行；surfaceOp 恒 "append"）。
 *
 * 0.11.4：必须写入 `restoredSourceSeqs`。`restoreProgress` 靠它累计「已重放哪些
 * 源 seq」来算 pending/complete；旧实现只写 `restoresSeq`，于是每次恢复都被判
 * `legacy`（`complete:true` 但 `restoredSeqs` 恒空）→ 进度不可见，且下一轮
 * `excludeSeqs` 为空 → 同一区间被**反复重放**（实测 008f3759 两轮各 209 条）。
 *
 * 0.52.0：`stopped:true` 只出现在「整段无可重放内容、本次通知停用标记」的通知上
 *（`restoreNoticeInfo().stopped`）。它是附加字段，旧读端忽略；用来把 (a) 停用与
 * (b) 仍有待恢复轮的空重放区分开 —— 后者绝不能带 stopped。
 */
export function buildRestoreNoticeEvent({ seq, time, turnStep, text, restoreSeq, discard, restoredSourceSeqs, stopped = false, version = 4 }) {
  const restored = Array.isArray(restoredSourceSeqs) ? [...new Set(restoredSourceSeqs.filter(q => Number.isSafeInteger(q)))] : []
  return {
    type: 'system/message',
    seq,
    time,
    data: {
      turn: turnStep.turn,
      step: turnStep.step,
      message:
        version === 4
          ? { id: randomUUID(), role: 'system', source: messageSource('system', version), content: [] }
          : { id: randomUUID(), role: 'system', source: messageSource('system', version), content: [{ type: 'text', text }] },
      ...(version === 4 ? { text, opsMarker: 'message-ops/v1' } : {}),
      restoresSeq: restoreSeq,
      // 0.35.2：非 discard 时即使为空也要写 []。restoreProgress 把「字段缺失」
      // 判成 legacy（complete=true）→ 一次空重放通知会让 marker 永久 409。
      ...(discard ? {} : { restoredSourceSeqs: restored }),
      ...(discard ? { discarded: true } : {}),
      // v3 的精确键校验会拒绝额外 data 字段（v3 写入本就整体拒绝），只给 v4 加。
      ...(stopped === true && version === 4 ? { stopped: true } : {}),
    },
    surfaceOp: 'append',
  }
}

/**
 * 磁盘重放事件（镜像引擎：干净文本无前缀（0.6.0 对齐 opencode）、surfaceOp "append"）。
 *
 * turnStep 由调用方传**打开的** turn/step（index.js 的 `plan.turnStep`，由
 * `requireOpenTurnStep` 校验）。曾经硬编码 {turn:1,step:1} —— 那是同一类事故的
 * "修了一半"版本：notice 用了正确坐标、replay 仍写死 1/1，一旦会话当前打开的
 * turn ≠ 1，`assertReleasedV4Relationships` 报
 * `assistant/message does not match an open turn and step` → **整份日志被拒**，
 * 而 `diskAppend` 是裸 zstd 写、零校验，拦不住。
 */
export function buildReplayEvent({ seq, time, item, turnStep, version = 4 }) {
  const ts =
    turnStep && Number.isSafeInteger(turnStep.turn) && turnStep.turn > 0 && Number.isSafeInteger(turnStep.step) && turnStep.step > 0
      ? turnStep
      : (() => {
          throw new OpsError('buildReplayEvent: 缺少合法的打开 turn/step，拒绝写出注定无法加载的事件', 500)
        })()
  return {
    type: item.type,
    seq,
    time,
    data: replayEventData(item, ts, version),
    surfaceOp: 'append',
  }
}
