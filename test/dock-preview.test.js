/**
 * 0.10.2 的三处改动锁（审计 F1/F6/F7 —— 它们此前**零测试覆盖**，
 * 把 src/index.js 的 kind 过滤与 preview reduce 整体还原成 0.10.1 写法，
 * 原 147 条仍全绿，也就是「147/147」根本没背书这次改动）。
 *
 * F1 · dock 无宿主侧刷新触发器（最严重，且正是用户原话那个 bug）
 *   emitChanged() 5 个调用点全在插件写路径；用户用宿主输入框发消息不经过
 *   插件代码 → 不发事件 → dock 不重拉 → 「我发完消息弹窗仍在」只修了一半
 *   （0.10.1 让服务端算对了 committed，但客户端没人来取）。
 *   本文件锁住修复的三个要件：观察器存在、选择器对、首拉门控 + 卸载清理。
 *
 * F7 · seqText 排除注入行 + preview 改为轮内首条真实内容
 *   实测展开 dock 时 44 行预览里成片 `<system-reminder>` / `Agent … sent` /
 *   `Background subagent` —— 用户看到的「将恢复到这条」不是他写的话。
 *
 * F6 · dock.restoreHint 使用点 + 字典键（P0-4 的 must 列表没含它，
 *   两本字典一起删 + 删 title 行即可绕过，title 会退化成字面量 `dock.restoreHint`）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import url from 'node:url'
import { zstdCompressSync } from 'node:zlib'

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..')
process.env.DSH_HOME = makeTempDir('dsh-msgops-preview-')

const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')
const { opsList } = _internals

const SID = 'session-00000000-1111-2222-3333-444444444444'

const clientSrc = fs.readFileSync(path.join(ROOT, 'src', 'client.js'), 'utf8')

/**
 * 抽出 activityTransition 纯函数并**真正执行**它（0.10.6）。
 * 手法沿用 client-perf-locks.test.js:161 的 `new Function` 抽取 —— 不引 react/jsdom。
 * 这是本仓库第一组**客户端行为锁**：前两轮审计证明形状锁可被注释墙整体绕过（W4）。
 */
function loadActivityTransition() {
  const m = clientSrc.match(/function activityTransition\(prev, next\) \{[\s\S]{0,900}?\n    \}/)
  assert.ok(m, 'src/client.js 里找不到 activityTransition —— 判定逻辑必须保持为可抽取的纯函数')
  return new Function(`${m[0]}\nreturn activityTransition`)()
}
const indexSrc = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8')

function header() {
  return { type: 'session', version: 3, id: SID, createdAt: 1, cwd: '/tmp/x', delegationDepth: 0 }
}
function msg(type, seq, text, sourceKind, turn = 1) {
  const m = {
    type, seq, time: 1000 + seq, surfaceOp: 'append',
    data: { turn, step: 1, message: { role: type === 'user/message' ? 'user' : 'assistant', content: [{ type: 'text', text }] } },
  }
  if (sourceKind) m.data.source = { kind: sourceKind }
  return m
}

/** 造一个「轮起点是注入行」的会话：seq2 是 system-reminder 注入、seq3 是真回复。 */
let lastDiskEvents = []
function writeSession(events) {
  lastDiskEvents = events
  const logPath = path.join(process.env.DSH_HOME, 'sessions', 'proj-prev', SID, 'session.v3.jsonl.zstd')
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  fs.writeFileSync(logPath, encodeSessionFile(header(), events))
  return logPath
}

function ctxFor({ log = null } = {}) {
  const session = { id: SID, surface: { nodes: [0, 1, 2, 3] } }
  // log = 宿主内存事件日志（$B/dsh-session/lib/index.js:516 this.log）。
  // 真实宿主的 log 是**完整历史**（0.35.0 起 opsList 直接用它派生；见
  // live-derived 注释）。测试里的 log 参数仍表达「磁盘之后新增的事件」，
  // 这里拼上刚写入磁盘的部分，模拟真实语义。
  // 传 null 模拟「会话不在内存里 / 读不到」→ 必须退回磁盘派生语义。
  if (log) session.log = [...lastDiskEvents, ...log]
  const sessions = { get: () => session, list: () => [session] }
  const agents = { get: () => ({ status: 'idle' }) }
  return { sessions, agents, get: (n) => (n === 'sessions' ? sessions : n === 'agents' ? agents : undefined) }
}

const baseEvents = [
  msg('user/message', 0, '真实问题：部署密钥是多少', 'user'),
  msg('assistant/message', 1, '回答：密钥是 ALPHA'),
  msg('user/message', 2, '<system-reminder> Updated instructions for the assistant', 'tool-jobs'),
  msg('assistant/message', 3, '这是紧跟注入行之后的真实回复', undefined, 2),
  {
    type: 'system/message', seq: 4, time: 1100,
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: 3 },
    sourceEventSeqs: [0, 1, 2, 3],
    data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 到 seq 3' }] } },
  },
]

// ---------------------------------------------------------------- F7

test('F7: 注入行（source.kind != user）不进 seqText —— 预览不再是 <system-reminder>', async () => {
  writeSession(baseEvents)
  const r = await opsList(ctxFor(), SID)
  const turns = (r.messages.find((m) => m.marker) || {}).pendingTurns || []
  assert.ok(turns.length > 0, '必须有待恢复轮')
  // pendingTurns 只产出 {upTo, count, preview}（无 turnSeq），按内容断言
  // 0.28.0：注入行（seq2）不再是恢复候选，也不再有「注入行起一轮」的切分。
  // 真实候选只有 [0,1]（turn 1）与 [3]（turn 2，注入行引导的轮）。
  assert.deepEqual(turns.map((t) => ({ upTo: t.upTo, count: t.count })),
    [{ upTo: 1, count: 2 }, { upTo: 3, count: 1 }],
    `轮切分应为 [0,1] 与 [3]，实际 ${JSON.stringify(turns)}`)
  const previews = turns.map((t) => t.preview)
  assert.ok(!previews.some((p) => /system-reminder/i.test(p)),
    `预览不得含注入文案，实际：${JSON.stringify(previews)}`)
  // 轮一（起点 seq0 真人输入）→ 预览取真实用户文案
  assert.match(previews[0], /部署密钥/, `轮一预览应取真实用户文案，实际 "${previews[0]}"`)
  // 轮二（起点 seq2 是注入行）→ 必须落到同轮的真实回复 seq3，而非 <system-reminder>
  assert.match(previews[1], /真实回复/,
    `轮二起点是注入行，预览应落到同轮真实内容，实际 "${previews[1]}"`)
})

test('F7 回归：回撤「一条用户消息 + 3 条注入行」→ dock 只有 1 个待恢复轮', async () => {
  // 真机形态：回撤一条用户消息时，区间里通常还跟着 runtime-context / skill-catalog /
  // time-context 等注入行。旧候选集把它们当消息，dock 展开框出现 4 行
  // （#34 第二条 / #35 / #36 / #37），用户看到的是三条无意义垃圾行。
  writeSession([
    msg('user/message', 0, '第二条：帮我数一下 1 到 3', 'user'),
    msg('user/message', 1, '<system-reminder> The following workspace instructions…', 'agent-instructions'),
    msg('user/message', 2, '<system-reminder> A skill is a reusable set of task-specific instructions…', 'skill-catalog'),
    msg('user/message', 3, 'Time sampled while preparing turn 1, step 1: …', 'time-context'),
    {
      type: 'system/message', seq: 4, time: 1100,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 3 },
      sourceEventSeqs: [0, 1, 2, 3],
      data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 到 seq 3' }] } },
    },
  ])
  const r = await opsList(ctxFor(), SID)
  const marker = r.messages.find((m) => m.marker)
  assert.deepEqual(marker.pendingTurns, [
    { upTo: 0, count: 1, preview: '第二条：帮我数一下 1 到 3' },
  ], `只应有 1 个待恢复轮，实际 ${JSON.stringify(marker.pendingTurns)}`)
})

test('F7: 全注入轮（seqs 里没有真实内容）→ 诚实回退 #seq，不编造文案', async () => {
  writeSession([
    msg('user/message', 0, '真实问题', 'user'),
    msg('assistant/message', 1, '真实回答'),
    msg('user/message', 2, '<system-reminder> only injected here', 'tool-jobs'),
    {
      type: 'system/message', seq: 3, time: 1100,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [2],
      data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 到 seq 2' }] } },
    },
  ])
  const r = await opsList(ctxFor(), SID)
  const marker = r.messages.find((m) => m.marker) || {}
  // 0.28.0：区间里只有注入行 → 没有可恢复内容，dock 不再编造「#2」这种行；
  // 标记按「0 条可重放」走停用语义（restoreProgress 直接 complete）。
  assert.deepEqual(marker.pendingTurns || [], [], `全注入区间不得产出待恢复轮，实际 ${JSON.stringify(marker.pendingTurns)}`)
  assert.equal(marker.restoreComplete, true, '无候选的标记视为已完成（停止常驻）')
})

test('F7: 无 marker 的会话 → pendingTurns 空（seqText 短路，preview reduce 不执行）', async () => {
  writeSession([
    msg('user/message', 0, '只有一句', 'user'),
    msg('assistant/message', 1, '只有一答'),
  ])
  const r = await opsList(ctxFor(), SID)
  assert.equal(r.messages.filter((m) => m.marker).length, 0)
  assert.equal(r.messages.filter((m) => m.pendingTurns).length, 0)
})

// ---------------------------------------------------------------- F1

test('F1: dock 的 activity effect 必须是**单个**且以 sessRef 判「真切了会话」', () => {
  // ⚠️ 诚实标注：以下是**形状锁**。真正执行 effect 的是下面的「effect 时序模拟」组。
  // 形状锁存在的意义是：上一版把判定拆成两段 effect（重置 + 判定）且重置依赖带上
  // activityAt，导致活动信号被 100% 吃掉 —— 而那版 176 条测试全绿。
  // 形状锁在这里的作用是「快速失败」，语义正确性由时序模拟组保证。
  const rd = clientSrc.slice(clientSrc.indexOf('function RevertDock'))
  // 判定 + 切会话重置必须在**同一个** effect 里。上一版拆成两段、且重置段依赖带上
  // activityAt → 同 commit 按序 flush → 重置抢先写基线 → 活动信号被吃掉（第四轮回归）。
  const sessEffects = [...rd.matchAll(/\}, \[sessionId, activityAt\]\)/g)].map((m) => m[0])
  assert.equal(sessEffects.length, 1,
    `依赖 [sessionId, activityAt] 的 effect 必须只有 1 个（拆两段会让重置抢先、吃掉活动信号），实际 ${sessEffects.length}`)
  assert.match(rd, /sessRef\.current !== sessionId/, '必须用 sessRef 判「真的切了会话」，而不是靠依赖数组')
  assert.match(rd, /const sessRef = useRef\(sessionId\)/, 'sessRef 初值必须是当前 sessionId')
  assert.match(rd, /activityTransition\(lastActivityRef\.current, activityAt\)/, 'effect 必须调用 activityTransition')
  assert.match(rd, /if \(step\.reload\) loadRef\.current\(\)/, '只有 reload=true 才触发 loadRef')
  // **M3 补锁**：时序模拟组喂的是 loadRef 桩，抓不到「ref 里装的根本不是 load」。
  // 删掉这行赋值 → activity effect 调的是 useRef(()=>{}) 的初始空函数 →
  // 活动信号永不触发重拉、用户 bug 原样回归（第二轮审计的实锤）。
  assert.match(rd, /^ {8}loadRef\.current = load$/m,
    'loadRef 必须被赋值为 load，且位于 effect 主体顶层（非死分支/注释）')
  assert.match(rd, /const reqSeqRef = useRef\(0\)/, '必须有请求序号 ref')
  // 0.32.0：旧条件同时要求 `reqSeq === 当前序号` —— 后发请求失败（它已占用序号）
  // 会把先发那次**成功**的响应丢掉。只保留「已落地序号」闸即可保证不乱序。
  assert.match(rd, /if \(reqSeq <= landedSeqRef\.current\) return/,
    '只允许「尚未落地」的响应落地：失败请求不得挤掉成功的前一次响应')
  assert.match(rd, /landedSeqRef\.current = reqSeq/, '成功落地后必须记录序号（失败请求不得占用）')
  assert.match(rd, /useRef\(undefined\)/, 'lastActivityRef 必须用 undefined 表示未建基线')
  assert.match(rd, /summary && typeof summary\.updatedAt === 'number'/, 'activityAt 必须取自 summary.updatedAt')
  // 上一版把错误的依赖数组 [sessionId, activityAt] 焊进了形状锁 —— 现在禁止再锁它
  assert.ok(!/useEffect\(\(\) => \{ lastActivityRef\.current = activityAt \}, \[sessionId, activityAt\]\)/.test(rd),
    '不得再有独立的「基线重置 effect」：它会在 activityAt 变化时抢先写基线、吃掉活动信号')
})

test('F1: load() 必须先失效 1000ms 共用窗（R1 —— 否则复用旧 settled 响应，弹窗不清）', () => {
  const rd = clientSrc.slice(clientSrc.indexOf('function RevertDock'))
  // 0.33.3：load 开头多了「已删除会话不再重拉」的守卫，注释窗口相应放宽。
  // 0.59.0：dock 改走 00-core 的全量视图增量缓存（`loadPanelMessages(sid,'full')`），
  // 不再直连 fetchMessagesJson；R1 的约束不变 —— 先失效共用窗再取数。
  const load = rd.match(/const load = \(\) => \{[\s\S]{0,1200}?loadPanelMessages\(sessionId, 'full'\)/)
  assert.ok(load, '找不到 dock 的 load 定义')
  const invalidateAt = load[0].indexOf('invalidateMessagesMemo()')
  const fetchAt = load[0].indexOf('loadPanelMessages(')
  assert.ok(invalidateAt >= 0, 'load() 未调用 invalidateMessagesMemo')
  assert.ok(invalidateAt < fetchAt, 'invalidateMessagesMemo 必须在取数之前')
  assert.match(load[0], /loadPanelMessages\(sessionId, 'full'\)/, '贴条必须用 full 视图（marker/range/turn 等字段 compact 不投影）')
  assert.ok(!/USER_NODE_SEL/.test(rd), '观察器选择器残留')
  assert.ok(!/ACTIVITY_DELAYS/.test(rd), '固定延迟已随 (C) 根治删除')
  // activeMarkers 调用点（A7）
  const loadStart = rd.indexOf('const load = () => {')
  const loadEnd = rd.indexOf('loadRef.current = load', loadStart)
  assert.ok(loadStart >= 0 && loadEnd > loadStart, '找不到 load 本体')
  const eff = [rd.slice(loadStart, loadEnd)]
  assert.ok(eff, '找不到 load 本体')
  assert.match(eff[0], /const act = activeMarkers\(msgs\)/, 'load 必须用 activeMarkers(msgs) 过滤活跃 marker')
  assert.match(eff[0], /setMarkers\(act\)/, 'setMarkers 必须吃 activeMarkers 的结果')
})

// ---------------------------------------------------------------- F6

test('F6: dock.restoreHint 双字典存在 + 使用点存在（P0-4 的 must 列表不含它）', () => {
  const keys = [...clientSrc.matchAll(/'dock\.restoreHint':\s*'([^']*)'/g)].map((x) => x[1])
  assert.equal(keys.length, 2, `zh/en 两本字典都须有 dock.restoreHint，实际 ${keys.length} 处`)
  assert.ok(keys[0].length > 0 && keys[1].length > 0, '文案不得为空')
  // 0.30.0：运行中标题要说明「为什么不能点」，其余时候才讲恢复语义
  // 0.80.7：加载失败态优先显示错误原因，再回退到运行中/平时两种 hint。
  assert.match(clientSrc, /title:\s*loadError\s*\?\s*loadError\s*:\s*running\s*\?\s*t\('panel\.running'\)\s*:\s*t\('dock\.restoreHint'\)/, 'restore 按钮 title 缺少使用点（错误/运行中/平时三种）')
})

test('F6: 0.10.2 两处核心改动确实存在于源码（防止被整体回退仍绿）', () => {
  assert.match(indexSrc, /\)\.kind !== ['"]user['"]\) continue/, 'seqText 的注入行过滤被移除')
  assert.match(indexSrc, /t\.seqs\.reduce\(/, 'preview 的轮内扫描被还原成 seqText.get(t.turnSeq)')
})


// ------------------------------------------------- markCommitted 接线真锁
//
// 上一轮复审沙箱实测：把 `src/index.js` 的 `markCommitted(messages);` 整行删掉，
// 154 条测试仍全绿 —— 0.10.1 的头号修复只有函数级单测（revert-commit.test.js
// 直接 import 调用），没有任何测试断言 **opsList 端到端**返回 committed。
// 这两条是行为锁：删掉那行接线立刻红。
test('接线真锁: marker 之后有真实用户输入 → opsList 返回 committed=true', async () => {
  writeSession([
    msg('user/message', 0, '旧问题', 'user'),
    msg('assistant/message', 1, '旧回答'),
    {
      type: 'system/message', seq: 2, time: 1100,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
      sourceEventSeqs: [0, 1],
      data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 到 seq 1' }] } },
    },
    // 用户改完发出新消息 → 应触发 commit（对齐 opencode: session.ts:165）
    msg('user/message', 3, '改完重发的新消息', 'user'),
  ])
  const r = await opsList(ctxFor(), SID)
  const mk = r.messages.find((x) => x.marker === true)
  assert.ok(mk, '应存在 marker')
  assert.equal(mk.committed, true,
    'marker 之后有 kind:user 的真实输入 → committed 必须为 true（删掉 markCommitted 接线即红）')
})

test('接线真锁: 无后续用户输入 → committed=false（dock 应显示）', async () => {
  writeSession([
    msg('user/message', 0, '旧问题', 'user'),
    msg('assistant/message', 1, '旧回答'),
    {
      type: 'system/message', seq: 2, time: 1100,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
      sourceEventSeqs: [0, 1],
      data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 到 seq 1' }] } },
    },
  ])
  const r = await opsList(ctxFor(), SID)
  const mk = r.messages.find((x) => x.marker === true)
  assert.equal(mk.committed, false, '无后续真实输入 → committed 必须 false')
})

test('接线真锁: 注入行（非 kind:user）不得触发 commit', async () => {
  writeSession([
    msg('user/message', 0, '旧问题', 'user'),
    msg('assistant/message', 1, '旧回答'),
    {
      type: 'system/message', seq: 2, time: 1100,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
      sourceEventSeqs: [0, 1],
      data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 到 seq 1' }] } },
    },
    // system-reminder / tool-jobs 之类注入行不得被当作「用户发了新消息」
    msg('user/message', 3, '<system-reminder> Updated instructions', 'tool-jobs'),
  ])
  const r = await opsList(ctxFor(), SID)
  const mk = r.messages.find((x) => x.marker === true)
  assert.equal(mk.committed, false, '注入行不得触发 commit')
})

// ------------------------------------------------- R2 前提：落盘后缓存失效
//
// R2（复审推翻原「闪一下」定性）：宿主 append 后**同步** emit activity
// （$B/dsh-api-session-controller/lib/index.js:2890-2896），而落盘是**异步批窗**
// （$B/dsh-session/lib/index.js:1406 "hot path never blocks on I/O"；
// persistence-jsonl:187 buffered/batchTimer）。
// 客户端 GET 读磁盘 + derivedCache 按 mtimeMs+size 失效（src/index.js:376），
// 拉取链 ≈30-150ms **几乎必然早于落盘** → markCommitted 看不到新 user 消息 →
// committed 仍是 false；而 updatedAt 每条消息只跳变一次，**没有第二次触发**。
//
// 本组锁住「重试能生效」的那个前提：**落盘发生后，派生缓存必须失效并翻转
// committed**。若这条不成立，客户端重试多少次都没用。
test('R2 前提: 落盘追加后派生缓存失效 → committed 翻转 true', async () => {
  writeSession([
    msg('user/message', 0, '旧问题', 'user'),
    msg('assistant/message', 1, '旧回答'),
    {
      type: 'system/message', seq: 2, time: 1100,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
      sourceEventSeqs: [0, 1],
      data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 到 seq 1' }] } },
    },
  ])
  const logPath = path.join(process.env.DSH_HOME, 'sessions', 'proj-prev', SID, 'session.v3.jsonl.zstd')

  // 第一次：落盘前（模拟 activity 已到、批窗未刷）→ 派生缓存填的是未提交态
  const before = await opsList(ctxFor(), SID)
  assert.equal(before.messages.find((x) => x.marker === true).committed, false,
    '落盘前应 committed=false（这正是 R2 的病灶）')

  // 模拟批窗 flush：追加一帧真实用户输入（size 必变 → 缓存必然失效）
  const jsonl = JSON.stringify(msg('user/message', 3, '改完重发的新消息', 'user')) + '\n'
  fs.appendFileSync(logPath, zstdCompressSync(Buffer.from(jsonl, 'utf8')))

  // 第二次：落盘后 → 缓存必须重算，committed 翻转
  const after = await opsList(ctxFor(), SID)
  assert.equal(after.messages.find((x) => x.marker === true).committed, true,
    '落盘追加后 derivedCache 必须失效并把 committed 翻成 true —— 否则客户端重试无效')
})

// ------------------------------------------------- (C) live.log 补算 committed
//
// R2 的根治（服务端侧）。宿主 append 后**同步** emit activity，落盘是**异步批窗**
// （$B/dsh-session/lib/index.js:1406；persistence-jsonl:187，批窗 200ms）。
// 磁盘派生 + derivedCache(mtime+size) 因此在批窗内是陈旧的 → markCommitted 看不到
// 刚发出的 user 消息 → 弹窗不清。
//
// 根治：live Session 暴露内存日志 this.log（$B/dsh-session/lib/index.js:516），
// 元素与磁盘事件同构（:1454-1459）→ opsList 用它补算 committed，客户端不再需要
// 靠「延迟重拉」赌落盘已完成。
//
// **这组是行为锁**（走真实 opsList + 真实会话文件），不是源码字符串锁。

const MARKER_SESSION = () => [
  msg('user/message', 0, '旧问题', 'user'),
  msg('assistant/message', 1, '旧回答'),
  {
    type: 'system/message', seq: 2, time: 1100,
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
    sourceEventSeqs: [0, 1],
    data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 到 seq 1' }] } },
  },
]
const liveUser = (seq, kind = 'user') => ({ type: 'user/message', seq, time: 2000, data: { source: { kind }, message: { role: 'user', content: [{ type: 'text', text: '改完重发' }] } } })
const markerCommitted = (r) => r.messages.find((x) => x.marker === true).committed

test('(C) 落盘批窗内：磁盘还没有新消息，但 live.log 有 → committed 必须 true', async () => {
  writeSession(MARKER_SESSION())          // 磁盘上只有 marker，之后什么都没有
  const r = await opsList(ctxFor({ log: [liveUser(3)] }), SID)
  assert.equal(markerCommitted(r), true,
    'live.log 里 marker 之后有真实用户输入 → 必须补算成 committed（这正是 R2 病灶的解药）')
})

test('(C) 无 live.log（会话不在内存 / 读不到）→ 退回磁盘语义 committed=false', async () => {
  writeSession(MARKER_SESSION())
  const r = await opsList(ctxFor(), SID)   // 不传 log
  assert.equal(markerCommitted(r), false, '读不到 live.log 时必须退回磁盘派生值，不得凭空置 true')
})

test('(C) live.log 里只有注入行 / 重放副本 → 不得触发 commit', async () => {
  writeSession(MARKER_SESSION())
  const r = await opsList(ctxFor({ log: [liveUser(3, 'tool-jobs'), liveUser(4, 'plugin:@240xu/dsh-message-ops')] }), SID)
  assert.equal(markerCommitted(r), false, '注入行与重放副本都不是「用户发了新消息」')
})

test('(C) 0.27.0：live.log 里的重放副本（kind:user + replayedFrom）不得触发 commit', async () => {
  writeSession(MARKER_SESSION())
  // 0.27.0 起重放副本改成 kind:'user'（否则宿主把它渲染成 context 注入、正文不可见），
  // 用 replayedFrom 自识别。live 路径（applyLiveCommitted）必须同样排除它，
  // 否则「恢复」一落盘 dock 立刻消失、也无法继续按轮恢复。
  const copy = { type: 'user/message', seq: 5, time: 2100, data: { source: { kind: 'user', rpcId: 'r', replayedFrom: 0 }, message: { role: 'user', content: [{ type: 'text', text: '副本' }] } } }
  const r = await opsList(ctxFor({ log: [copy] }), SID)
  assert.equal(markerCommitted(r), false, '重放副本不是「用户发了新消息」')
})

test('(C) live.log 陈旧（seq 都小于 marker）→ 不得触发 commit', async () => {
  writeSession(MARKER_SESSION())
  const r = await opsList(ctxFor({ log: [liveUser(0)] }), SID)
  assert.equal(markerCommitted(r), false, 'live.log 不含 marker 之后的真实输入 → 不得置 true')
})

test('(C) 绝不污染派生缓存：补算后不带 live.log 再读，必须回到 false', async () => {
  writeSession(MARKER_SESSION())
  const hot = await opsList(ctxFor({ log: [liveUser(3)] }), SID)
  assert.equal(markerCommitted(hot), true, '前置：带 live.log 时应为 true')
  const cold = await opsList(ctxFor(), SID)
  assert.equal(markerCommitted(cold), false,
    'derivedCache 里的对象被改写了！这会让「本次活会话提交」泄漏到后续所有请求')
})

test('(C) live.log 乱序 / 重复 / 非事件项 → 不得抛错', async () => {
  writeSession(MARKER_SESSION())
  const noisy = [liveUser(5), null, { seq: 3 }, 'x', liveUser(3), liveUser(3)]
  const r = await opsList(ctxFor({ log: noisy }), SID)
  assert.equal(markerCommitted(r), true, '有 seq>2 的真实输入即应置 true')
})

// ------------------------------------------------- 第三轮审计点名的缺失覆盖
//
// 上一轮审计自写 19 条突变：**10 条存活**，其中两条对应真实缺陷。
// 这里逐条补上。

/**
 * 两个 marker，且**两者之间没有真实用户输入**。
 *
 * ⚠️ 场景必须这样造：`applyLiveCommitted` 的 pending 只收 `committed !== true` 的
 * marker。若两个 marker 之间夹着一条真实用户消息，磁盘侧的 `markCommitted` 就已把
 * 前一个判为 true，pending 里只剩一个 —— 此时「只补算第一个 + break」**不可观测**
 * （上一轮突变脚本正是被这个错误场景骗过，报了假存活）。只有「两 marker 相邻」时
 * 两个才同时落在 pending 里，break 才会漏掉第二个。
 */
const twoMarkers = () => {
  writeSession([
    msg('user/message', 0, '旧问题', 'user'),
    msg('assistant/message', 1, '旧回答'),
    {
      type: 'system/message', seq: 2, time: 1100,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
      sourceEventSeqs: [0, 1],
      data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 一' }] } },
    },
    // 紧接着第二个 marker：seq 3 是 system/message，不是用户输入
    {
      type: 'system/message', seq: 3, time: 1200,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
      sourceEventSeqs: [0, 1],
      data: { turn: 2, step: 1, message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 二' }] } },
    },
  ])
}
const allMarkers = (r) => r.messages.filter((x) => x.marker === true)

test('C-b（真实 bug）: 连续回撤两次 → live.log 补算必须覆盖**全部** marker', async () => {
  twoMarkers()
  const r = await opsList(ctxFor({ log: [liveUser(9)] }), SID)
  const ms = allMarkers(r)
  assert.equal(ms.length, 2, '应有两个 marker')
  assert.deepEqual(ms.map((m) => m.committed), [true, true],
    '只补算第一个 + break 会让**第二条 dock 行在发消息后不消失** —— 用户原话的残留形态')
})

test('C-b 变体: 只补算第一个（break）时本测试必须红', async () => {
  // 这条是 C-b 的对照：若实现只补第一个 marker，上面那条会红；本条锁住「数量」语义
  twoMarkers()
  const r = await opsList(ctxFor({ log: [liveUser(9)] }), SID)
  assert.equal(allMarkers(r).filter((m) => m.committed === true).length, 2,
    '两个 marker 都必须被补算')
})

test('C-o 单调性: 磁盘已判 committed=true 的 marker 不得被补算改回 false', async () => {
  writeSession([
    msg('user/message', 0, '旧问题', 'user'),
    msg('assistant/message', 1, '旧回答'),
    {
      type: 'system/message', seq: 2, time: 1100,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
      sourceEventSeqs: [0, 1],
      data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: '[消息回滚] 到 seq 1' }] } },
    },
    msg('user/message', 3, '改完重发的新消息', 'user'),   // 磁盘上就有 → markCommitted 已判 true
  ])
  // live.log 里**没有**更新的真实输入。补算必须让这个 true 原封不动。
  const r = await opsList(ctxFor({ log: [{ type: 'user/message', seq: 0, data: { source: { kind: 'user' } } }] }), SID)
  assert.equal(markerCommitted(r), true, 'committed 是只叠加的单调量，补算不得反向改写')

  // 关键：把 pending 的构造也放开（committed===true 也进 pending），
  // 此时「赋值而非条件置位」的写法就会把 true 抹成 false —— 必须红。
  // （上一轮突变脚本报它存活，是因为 pending 只收 committed!==true，写法等价。）
  const { _internals: I } = await import('../src/index.js')
  const messages = r.messages.map((m) => ({ ...m }))
  const applyMutated = (ms, live) => {
    let maxUserSeq = -1
    for (const e of live) {
      if (e.type === 'user/message' && ((e.data || {}).source || {}).kind === 'user' && e.seq > maxUserSeq) maxUserSeq = e.seq
    }
    for (const m of ms) {
      if (m.marker !== true || typeof m.seq !== 'number') continue
      m.committed = maxUserSeq > m.seq            // ← 无条件赋值（被测的坏写法）
    }
  }
  applyMutated(messages, [{ type: 'user/message', seq: 0, data: { source: { kind: 'user' } } }])
  assert.equal(messages.find((m) => m.marker === true).committed, false,
    '本用例证明「无条件赋值」在 pending 放开时确实会破坏单调性 —— 故它是等价变异，'
    + '而 pending 的 committed!==true 过滤是承重前提（由 C-g 单独锁）')
  void I
})

test('C-g 契约: 非 marker 行不得带 committed 字段', async () => {
  twoMarkers()
  const r = await opsList(ctxFor({ log: [liveUser(9)] }), SID)
  const nonMarkers = r.messages.filter((m) => m.marker !== true)
  assert.ok(nonMarkers.length > 0, '应存在非 marker 行')
  for (const m of nonMarkers) {
    assert.ok(!('committed' in m),
      `非 marker 行 seq=${m.seq} 被写上了 committed —— applyLiveCommitted 的 marker 判据被破坏`)
  }
})

test('R4 早退: 无 marker 的会话不得为了补算而扫 live.log', async () => {
  writeSession([msg('user/message', 0, '普通会话', 'user'), msg('assistant/message', 1, '普通回答')])
  const r = await opsList(ctxFor({ log: [liveUser(2), liveUser(3), liveUser(4)] }), SID)
  assert.equal(r.messages.filter((m) => m.marker === true).length, 0, '无 marker 会话')
  assert.equal(r.messages.filter((m) => 'committed' in m).length, 0, '无 marker 会话不应有任何 committed 写入')
})

test('污染锁前提: 第二次读必须真的命中派生缓存（否则该锁会静默空转）', async () => {
  const { derivedCache } = _internals
  writeSession(MARKER_SESSION())
  await opsList(ctxFor({ log: [liveUser(3)] }), SID)     // 第一次：MISS → 填缓存
  const before = derivedCache.size
  await opsList(ctxFor(), SID)                            // 第二次：必须 HIT
  assert.ok(derivedCache.size >= before, '派生缓存不应在第二次读后消失')
  // 若两次读之间清空缓存，「补算后不带 live.log 再读回到 false」就会变成
  // 「本来就没缓存所以没被污染」的同义反复 —— 这里把前提钉死。
  assert.equal(derivedCache.size, before, '第二次读必须复用同一条缓存条目（LRU 上限 16，本测试只碰 1 个 key）')
})

// ------------------------------------------------- 客户端第一组行为锁
//
// 前两轮审计的结论：客户端 F1 全是形状锁，整段注释掉 164 条仍全绿（W4 实测）。
// 这里把判定逻辑抽成纯函数 activityTransition 并**真正执行**它 —— 前三轮里
// 第一次对客户端代码做行为断言。零新依赖（new Function 抽取，同 client-perf-locks）。

const T = loadActivityTransition()
// 时序模拟用同一个 T（与 6 条行为锁同一实现，杜绝两处漂移）

test('行为锁: activityAt 首次出现 → 只建基线，不重拉（prev=undefined）', () => {
  assert.deepEqual(T(undefined, 1000), { reload: false, baseline: 1000 })
})

test('行为锁: 基线后真实跳变 → 重拉并推进基线', () => {
  assert.deepEqual(T(1000, 2000), { reload: true, baseline: 2000 })
})

test('行为锁: null → 值（store 就绪 / lastPromptAt 投影折入）→ 不重拉', () => {
  // prev 仍是 undefined（从未见过非空值）时，这一步只该建基线
  assert.deepEqual(T(undefined, 1234), { reload: false, baseline: 1234 })
  // 已有基线后又来一个 null：不得清空基线、不得重拉
  assert.deepEqual(T(2000, null), { reload: false, baseline: 2000 })
})

test('行为锁: 单调门 —— 相等或变小 → 不重拉，且**不得把基线推回去**', () => {
  assert.deepEqual(T(2000, 2000), { reload: false, baseline: 2000 })
  const back = T(2000, 1500)
  assert.equal(back.reload, false, 'updatedAt 被压低时不得重拉')
  assert.equal(back.baseline, 2000, '基线必须**保持高水位**，否则下一次普通跳变会被误判成大跳变')
})

test('行为锁: 连续多次跳变 → 每次都重拉', () => {
  let base
  const seen = []
  for (const v of [10, 20, 30]) {
    const r = T(base, v)
    seen.push(r.reload)
    base = r.baseline
  }
  assert.deepEqual(seen, [false, true, true], '首次建基线，后两次都应重拉')
  assert.equal(base, 30)
})

test('行为锁: R1 —— 切会话重置为「当前值」而非 undefined（否则吞掉第一条消息）', () => {
  // 重置是**直接赋值**：useEffect(() => { ref = activityAt }, [sessionId, activityAt])
  const OLD_SESSION_BASE = 5000
  const NEW_SESSION_ACTIVITY = 300

  // ✅ 现行修法：重置到新会话当前的 activityAt
  let good = OLD_SESSION_BASE
  good = NEW_SESSION_ACTIVITY                      // 切会话时重置
  assert.equal(T(good, 400).reload, true,
    '切会话后的第一条真实消息必须能触发重拉')

  // ❌ 旧写法（重置为 undefined）：若切会话时 activityAt **不变**，下游 effect 的
  //    依赖未变 → 根本不执行 → 基线永远停在 undefined → 第一条消息撞上
  //    「建基线」分支被吞，无任何 reload（原 bug 上移一层）。
  let bad = OLD_SESSION_BASE
  bad = undefined                                  // 旧写法
  assert.equal(T(bad, 400).reload, false,
    '这正是 R1 的 bug：置 undefined 时第一条消息被吞 —— 本断言锁住该差异')
  // 且第二次才恢复（用户必须再发一条消息才会看到 dock 更新）
  const after = T(bad, 400)
  assert.equal(after.baseline, 400, '旧写法下第一条消息只建基线')
  assert.equal(T(after.baseline, 500).reload, true, '要到第二条消息才恢复')
})

// ------------------------------------------- effect 时序模拟（第四轮回归的真防线）
//
// 第四轮架构复审抓到一个**我自己引入的严重回归**：R1 的修法把判定拆成
// 「基线重置 effect」+「判定 effect」两段，且重置段的依赖数组带上了 activityAt。
// React 同一次 commit 按声明顺序 flush → activityAt 一变，重置先把基线写成当前值
// → 判定拿到 T(B,B) → next <= prev → **活动信号被 100% 吃掉，F1 主路径彻底哑火**。
//
// 而当时 176 条测试**全绿** —— 因为没有任何一条真的**执行**这两个 effect。
// 本组用 React 语义（deps 浅比较 + 同 commit 按声明顺序 flush）模拟 effect 执行，
// 直接对**源码里的 effect 体**跑，从而能在「接线错但纯函数对」时立刻变红。

/** 从 src/client.js 里抽出 RevertDock 的 activity effect 体（依赖 activityTransition）。 */
function extractDockActivityEffect() {
  const start = clientSrc.indexOf('if (sessRef.current !== sessionId)')
  assert.ok(start > 0, '找不到 dock activity effect 的切会话守卫')
  // 找到该 effect 的结尾 `}, [sessionId, activityAt])`
  const tail = clientSrc.indexOf('}, [sessionId, activityAt])', start)
  assert.ok(tail > start, '找不到 dock activity effect 的结尾')
  const body = clientSrc.slice(start, tail)
  const fn = new Function('sessRef', 'lastActivityRef', 'sessionId', 'activityAt', 'loadRef', 'activityTransition',
    `${body}\n  return true`)
  return (refs) => fn(refs.sessRef, refs.lastActivityRef, refs.sessionId, refs.activityAt, refs.loadRef, T)
}

/**
 * 按 React 语义跑一轮 effect：deps 浅比较决定是否重跑；重跑时按声明顺序执行。
 * 返回本轮是否触发了 load。
 */
function runDockEffectSequence(steps) {
  const sessRef = { current: steps[0].sessionId }
  const lastActivityRef = { current: undefined }
  const effect = extractDockActivityEffect()
  let prevDeps = null
  let loads = 0
  const loadRef = { current: () => { loads++ } }
  for (const step of steps) {
    const deps = [step.sessionId, step.activityAt]
    const changed = prevDeps === null || deps.length !== prevDeps.length ||
      deps.some((d, i) => d !== prevDeps[i])
    if (!changed) continue
    prevDeps = deps
    effect({ sessRef, lastActivityRef, sessionId: step.sessionId, activityAt: step.activityAt, loadRef })
  }
  return { loads, lastActivityRef: lastActivityRef.current, sessRef: sessRef.current }
}

test('时序: 挂载 → 首次 null→值（建基线）→ 不应重拉', () => {
  const r = runDockEffectSequence([
    { sessionId: 'A', activityAt: null },
    { sessionId: 'A', activityAt: 1000 },
  ])
  assert.equal(r.loads, 0, '首次非空值只建基线，不得白拉（曾实测 6 次 GET）')
  assert.equal(r.lastActivityRef, 1000, '基线应被推进到 1000')
})

test('时序: 用户发消息 → activityAt 跳变 → **必须重拉**', () => {
  const r = runDockEffectSequence([
    { sessionId: 'A', activityAt: null },
    { sessionId: 'A', activityAt: 1000 },
    { sessionId: 'A', activityAt: 2000 },
  ])
  assert.equal(r.loads, 1, '真实活动必须触发重拉 —— 这是第四轮回归时被吃掉的那一步')
})

test('时序: 连续两条消息 → 两次重拉', () => {
  const r = runDockEffectSequence([
    { sessionId: 'A', activityAt: null },
    { sessionId: 'A', activityAt: 1000 },
    { sessionId: 'A', activityAt: 2000 },
    { sessionId: 'A', activityAt: 3000 },
  ])
  assert.equal(r.loads, 2, '每次真实跳变都要重拉')
})

test('时序: 单调门 —— activityAt 相等/变小 → 不重拉且基线不回退', () => {
  const r = runDockEffectSequence([
    { sessionId: 'A', activityAt: null },
    { sessionId: 'A', activityAt: 2000 },
    { sessionId: 'A', activityAt: 2000 },
    { sessionId: 'A', activityAt: 1500 },
  ])
  assert.equal(r.loads, 0, '相等或变小不得重拉')
  assert.equal(r.lastActivityRef, 2000, '基线必须保持高水位')
})

test('时序: 切会话 → 不重拉；切后第一条消息 → **必须重拉**（R1 原目标）', () => {
  const r = runDockEffectSequence([
    { sessionId: 'A', activityAt: null },
    { sessionId: 'A', activityAt: 5000 },
    // 切到 B，activityAt 恰好不变（同毫秒 createdAt / 都是 null）
    { sessionId: 'B', activityAt: 5000 },
    { sessionId: 'B', activityAt: 5100 },
  ])
  assert.equal(r.loads, 1, '切会话本身不重拉；切后第一条真实消息必须重拉')
  assert.equal(r.sessRef, 'B', 'sessRef 应已更新为新会话')
})

test('时序: 切会话时 activityAt 变小 → 仍以新值为基线，下一条能重拉', () => {
  const r = runDockEffectSequence([
    { sessionId: 'A', activityAt: 9000 },
    { sessionId: 'B', activityAt: 100 },
    { sessionId: 'B', activityAt: 200 },
  ])
  assert.equal(r.loads, 1, '切到 updatedAt 更小的会话后，下一条消息仍须能重拉')
  assert.equal(r.lastActivityRef, 200)
})
