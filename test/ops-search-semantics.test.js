/**
 * `/search` 语义审计（实现 ↔ README 承诺逐条锁死）。
 *
 * README 的两条承诺：
 *  - 端点表：「服务端全文检索（含已回滚消息之外的全部文本），返回 query 对齐片段」
 *    （README 第 188 行；本文件把可执行语义钉在下面「匹配范围」小节）；
 *  - 0.11.0：「`GET /search` 提供 500 字符上限的服务端全文检索」（README 第 255 行）。
 *
 * 本文件锁的语义（与实现逐条核对后的口径）：
 *  1. 匹配范围 = `listMessages` 的**全部行**（user/assistant/system/developer/tool/call）：
 *     - 已回滚（shadowed）行**会**被搜到，并带 `shadowed: true`（面板「含已回滚」开关
 *       需要该字段；这是既有契约，0.11.x 起就是服务端返回全部行）；
 *     - 自有 marker 文案、恢复 notice 文案、系统提示正文都参与匹配；
 *     - tool/result 的正文**不**参与（它不是消息行，见 index.js 0.25.0 取舍）；
 *       tool/call 只有 `[tool] <name>` 摘要参与（语料 text 为空时退回 snippet）；
 *  2. 大小写不敏感（两侧同时 toLowerCase）；中文按字面子串匹配；无正则语义；
 *  3. `limit` 语义：默认 50、夹取到 [1,100]；`total` 是**过 role 过滤后的全部命中数**，
 *     与 limit 无关；`results.length === min(limit, total)`；`truncated === total > results.length`
 *     （恰好等于 limit 时不截断）；
 *  4. `role` 白名单 user/assistant/system/tool（developer 行只能不带 role 搜到）；
 *  5. snippet：命中词对齐、≤160 字；**小写化改变文本长度时（'İ' → 'i̇'）偏移必须映射回原文**
 *     —— 旧实现对 'İ' 之前的命中会整体右移窗口，片段里连命中词都不剩（本文件回归锁）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-search-semantics-')

const { _internals } = await import('../src/index.js')
const { encodeSessionFile } = await import('../src/session-file.js')

const SID = 'session-99999999-aaaa-4bbb-8ccc-000000000001'
const BASE = 1790000000000
const CTX = { get: () => undefined }

/** 事件工厂（v4 形状；字段按 src/session-file.js 的 listMessages 读法构造）。 */
const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })
const userEvent = (seq, text, sourceKind = 'user') =>
  ev(seq, 'user/message', { id: `u${seq}`, role: 'user', source: { kind: sourceKind }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
const assistantEvent = (seq, text, moreSegments = []) =>
  ev(
    seq,
    'assistant/message',
    {
      turn: 1,
      step: 1,
      stream: [],
      message: {
        id: `a${seq}`,
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text }, ...moreSegments.map(segment => ({ type: 'text', text: segment }))],
      },
    },
    { surfaceOp: 'append' },
  )
const systemEvent = (seq, text, extra = {}) =>
  ev(
    seq,
    'system/message',
    { turn: 1, step: 1, message: { id: `s${seq}`, role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] } },
    { surfaceOp: 'append', ...extra },
  )

const LONG_ANSWER = 'B'.repeat(220) + ' NEEDLE-LATE ' + 'C'.repeat(120)
const IDOT_PREFIX = 'a'.repeat(45) + 'İ'.repeat(60) + ' needle-align'

const EVENTS = [
  ev(0, 'turn/start', { turn: 1 }),
  ev(1, 'step/start', { turn: 1, step: 1 }),
  userEvent(2, 'Hello World 你好世界 alpha'),
  assistantEvent(3, LONG_ANSWER, ['第二部分 answer']),
  ev(4, 'tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'bash' }),
  ev(5, 'tool/result', { turn: 1, step: 1, callId: 'call-1', content: [{ type: 'text', text: 'tool-result-only-secret' }] }, { surfaceOp: 'append' }),
  ev(
    6,
    'developer/message',
    {
      turn: 1,
      step: 1,
      message: {
        id: 'dev-6',
        role: 'developer',
        source: { kind: 'developer' },
        content: [{ type: 'tool-addition', toolName: 'web_search' }],
      },
    },
    { surfaceOp: 'append' },
  ),
  systemEvent(7, 'SYSTEM-PROMPT-MARKER 系统提示'),
  userEvent(8, 'shadowed-row 已回滚内容'),
  assistantEvent(9, '被遮蔽的助手回答 shadowed-answer'),
  // 自有回撤 marker：遮蔽 seq 8..9。
  ev(
    10,
    'system/message',
    {
      turn: 1,
      step: 1,
      message: { id: 'mk-10', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      text: '[消息回滚] 已回滚到 seq 8 之后的 2 个节点',
      opsMarker: 'message-ops/v1',
    },
    { surfaceOp: { op: 'replace', startSeq: 8, endSeq: 9 }, sourceEventSeqs: [8, 9] },
  ),
  // 恢复 notice。
  ev(
    11,
    'system/message',
    {
      turn: 1,
      step: 1,
      message: { id: 'nt-11', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      text: '[消息恢复] 重放 1 条',
      opsMarker: 'message-ops/v1',
      restoresSeq: 10,
      restoredSourceSeqs: [8],
    },
    { surfaceOp: 'append' },
  ),
  // 小写化改变长度：'İ'.toLowerCase() 是两个码元。命中词在 60 个 İ 之后。
  userEvent(12, IDOT_PREFIX),
  ev(13, 'session/title', { title: '搜索语义' }),
  // 字面匹配（无正则语义）与 bulk 分页样本。
  userEvent(14, 'literal a.b [bracket] (paren)'),
]
for (let i = 0; i < 60; i += 1) EVENTS.push(userEvent(15 + i, `bulk-token 第${i}条`))

const LOG_DIR = path.join(process.env.DSH_HOME, 'sessions', '--tmp-project--', SID)
fs.mkdirSync(LOG_DIR, { recursive: true })
fs.writeFileSync(
  path.join(LOG_DIR, 'session.v4.jsonl.zstd'),
  encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/search-semantics' }, EVENTS),
)

/** 跑一次 opsSearch；seq 集合按升序返回便于断言。 */
async function search(query, opts) {
  const result = await _internals.opsSearch(CTX, SID, query, opts || {})
  return { ...result, seqs: result.results.map(row => row.seq) }
}

test('匹配范围：已回滚行 / marker 文案 / notice 文案 / 系统提示都搜得到', async () => {
  const shadowedUser = await search('shadowed-row')
  assert.deepEqual(shadowedUser.seqs, [8])
  assert.equal(shadowedUser.results[0].shadowed, true, '已回滚行必须被搜到且带 shadowed:true（面板「含已回滚」开关依赖它）')
  assert.equal(shadowedUser.results[0].role, 'user')

  const shadowedAssistant = await search('shadowed-answer')
  assert.deepEqual(shadowedAssistant.seqs, [9])
  assert.equal(shadowedAssistant.results[0].shadowed, true)

  const marker = await search('已回滚到')
  assert.deepEqual(marker.seqs, [10], '自有 marker 的 `data.text` 文案必须参与匹配')
  assert.equal(marker.results[0].marker, true)
  assert.equal(marker.results[0].role, 'system')

  const notice = await search('消息恢复')
  assert.deepEqual(notice.seqs, [11], '恢复 notice 文案必须参与匹配')
  assert.equal(notice.results[0].marker, false)

  const systemPrompt = await search('SYSTEM-PROMPT-MARKER')
  assert.deepEqual(systemPrompt.seqs, [7])

  const developer = await search('web_search')
  assert.deepEqual(developer.seqs, [6], 'developer/message 的 tool-addition 摘要参与匹配')
  assert.equal(developer.results[0].role, 'developer', 'developer 行可被搜到（role 过滤白名单不含 developer，见下一条测试）')
})

test('匹配范围边界：tool/result 正文不参与（只搜消息行），tool/call 的摘要参与', async () => {
  const toolResult = await search('tool-result-only-secret')
  assert.equal(toolResult.total, 0, 'tool/result 不是 listMessages 行，语料不覆盖它的正文（0.25.0 的明确取舍）')
  const toolCall = await search('bash', { role: 'tool' })
  assert.deepEqual(toolCall.seqs, [4], 'tool/call 的 `[tool] bash` 摘要参与匹配（text 为空时退回 snippet）')
  assert.equal(toolCall.results[0].snippet, '[tool] bash')
})

test('大小写不敏感；中文按字面子串匹配', async () => {
  const upper = await search('NEEDLE')
  const lower = await search('needle')
  const mixed = await search('NeEdLe')
  assert.deepEqual(upper.seqs, lower.seqs, '大小写不同的 query 必须同一命中集')
  assert.deepEqual(mixed.seqs, lower.seqs)
  assert.deepEqual([...lower.seqs].sort((a, b) => a - b), [3, 12], '应命中长回答第二段（第 3 条）与 İ 前缀行（第 12 条）')
  assert.deepEqual((await search('你好')).seqs, [2])
  assert.deepEqual((await search('第二部分')).seqs, [3])
})

test('无正则语义：query 里的元字符按字面匹配', async () => {
  assert.deepEqual((await search('a.b')).seqs, [14], '. 只能匹配字面点号（不得当通配符）')
  assert.deepEqual((await search('[bracket]')).seqs, [14], '[ ] 按字面处理（不抛正则错误）')
  assert.deepEqual((await search('(')).seqs, [14])
  const nothing = await search('[a-z]+')
  assert.equal(nothing.total, 0, '正则字符类不应被解释')
})

test('limit / truncated 语义：total 与 limit 无关，truncated ⇔ total > 返回数', async () => {
  const defaults = await search('bulk-token')
  assert.equal(defaults.total, 60)
  assert.equal(defaults.limit, 50, '默认 limit=50')
  assert.equal(defaults.results.length, 50)
  assert.equal(defaults.truncated, true)

  const exact = await search('bulk-token', { limit: 60 })
  assert.equal(exact.limit, 60)
  assert.equal(exact.total, 60)
  assert.equal(exact.results.length, 60)
  assert.equal(exact.truncated, false, '恰好等于 limit 不算截断')

  const small = await search('bulk-token', { limit: 5 })
  assert.equal(small.results.length, 5)
  assert.equal(small.truncated, true)

  const clampedHigh = await search('bulk-token', { limit: 1000 })
  assert.equal(clampedHigh.limit, 100, 'limit 上限 100（实现夹取，README 未声明上限）')
  assert.equal(clampedHigh.results.length, 60)
  assert.equal(clampedHigh.truncated, false)

  const clampedLow = await search('bulk-token', { limit: 0 })
  assert.equal(clampedLow.limit, 1, 'limit 下限 1')
  assert.equal(clampedLow.results.length, 1)
  assert.equal(clampedLow.truncated, true)

  const roleScoped = await search('bulk-token', { role: 'user', limit: 10 })
  assert.equal(roleScoped.total, 60, 'total 是 role 过滤后的命中数')
  assert.equal(roleScoped.results.length, 10)
  assert.equal(roleScoped.truncated, true)
})

test('role 过滤：白名单 user/assistant/system/tool；total 随之重算', async () => {
  const all = await search('shadowed')
  assert.equal(all.total, 2)
  assert.deepEqual((await search('shadowed', { role: 'user' })).seqs, [8])
  assert.deepEqual((await search('shadowed', { role: 'assistant' })).seqs, [9])
  assert.equal((await search('shadowed', { role: 'system' })).total, 0)
  assert.equal((await search('shadowed', { role: 'tool' })).total, 0)
  const limited = await search('shadowed', { limit: 1 })
  assert.equal(limited.total, 2)
  assert.equal(limited.results.length, 1)
  assert.equal(limited.truncated, true)

  // developer 行存在（上面测过能搜到），但 role 白名单不含 developer —— 明确契约边界。
  await assert.rejects(() => search('web_search', { role: 'developer' }), error => error.status === 400)
  await assert.rejects(() => search('x', { role: 'bogus' }), error => error.status === 400)
})

test('query 校验：去首尾空白后再判空/判长；上限 500', async () => {
  const padded = await search('  bulk-token  ')
  assert.equal(padded.total, 60)
  assert.equal(padded.query, 'bulk-token', '响应回显的是 trim 后的 query')
  assert.equal(padded.role, null)

  await assert.rejects(() => search(''), error => error.status === 400)
  await assert.rejects(() => search('   \t\n '), error => error.status === 400)
  await assert.rejects(() => search('x'.repeat(501)), error => error.status === 400)
  const maxLength = await search('z'.repeat(500))
  assert.equal(maxLength.total, 0, '500 字符是允许的上限')
  const paddedMax = await search('z'.repeat(500) + '   ')
  assert.equal(paddedMax.total, 0, '500 字符 + 首尾空白合法（先 trim 再判长）')
})

test('snippet：命中词对齐且 ≤160 字；160 字以外的命中也能给出片段', async () => {
  const late = await search('NEEDLE-LATE')
  assert.equal(late.total, 1)
  assert.ok(late.results[0].snippet.includes('NEEDLE-LATE'), 'snippet 必须包含命中词（全文命中但片段截断丢词 = 用户无法定位）')
  assert.ok(late.results[0].snippet.length <= 160, `snippet 超长：${late.results[0].snippet.length}`)
  assert.ok(late.results[0].snippet.startsWith('…'), '命中在 220 字之后，片段应带前置省略号')

  const head = await search('bulk-token', { limit: 1 })
  assert.ok(head.results[0].snippet.includes('bulk-token'))
  assert.ok(head.results[0].snippet.length <= 160)
})

test('结果保留消息 time（面板搜索时钟列，P2-4）', async () => {
  const hit = await search('Hello World')
  assert.equal(hit.results[0].seq, 2)
  assert.equal(hit.results[0].time, BASE + 2, 'user 结果必须带事件 time')
  const assistant = await search('NEEDLE-LATE')
  assert.equal(assistant.results[0].seq, 3)
  assert.equal(assistant.results[0].time, BASE + 3, 'assistant 结果必须带事件 time')
  const tool = await search('bash', { role: 'tool' })
  assert.equal(tool.results[0].seq, 4)
  assert.equal(tool.results[0].time, BASE + 4, 'tool/call 结果必须带事件 time')
})

test('snippet 偏移必须映射回原文：小写化改变长度（İ）后仍能标出命中', async () => {
  // 'İ'.toLowerCase() 是 'i' + U+0307（两个码元）：旧实现直接拿 lower.indexOf 的下标去
  // slice 原文，60 个 İ 之后偏移多出 60 → 片段窗口越过命中词，只剩「…」。
  const result = await search('needle-align')
  assert.equal(result.total, 1)
  assert.deepEqual(result.seqs, [12])
  assert.ok(
    result.results[0].snippet.includes('needle-align'),
    `İ 前缀下 snippet 丢掉了命中词：${JSON.stringify(result.results[0].snippet)}`,
  )
  assert.ok(result.results[0].snippet.length <= 160)
})
