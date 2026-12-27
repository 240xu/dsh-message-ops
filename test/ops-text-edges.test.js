/**
 * `/text` 与 `messageTextFull` 的口径一致性（边界矩阵）。
 *
 * 口径事实（实现单点：src/session-file.js 的 `textSegments` / `messageText` /
 * `messageTextFull`，消费方：src/index.js 的 `deriveFromEvents` 文本索引与 `opsText`）：
 *  - 段选择器只有一条：`type === 'text'` 且 `text.trim()` 非空；developer 的
 *    `tool-addition` / `tool-removal` 折算成 `+name` / `-name`；
 *  - `messageText` = 第一个合格段（banner/snippet 口径）；`messageTextFull` = **全部**
 *    合格段按 `'\n\n'` 接回（/text、listMessages.fullText、search 语料口径）；
 *  - `system/message` 若没有任何合格段，退回 `data.text`（插件把说明正文放在这里）；
 *    该兜底**不 trim**（纯空白 `data.text` 原样返回，见下）；
 *  - `opsText` 命中派生索引时返回 `messageTextFull` 的缓存值，冷路径现读日志后同样调用
 *    `messageTextFull` —— 两条路径必须逐字一致；非消息行（tool/result）走冷路径也一致；
 *  - **唯一有意分歧**：`seq 0` 恒 404（日志头结构区哨兵，既有测试锁定），故本夹具把
 *    消息放在 seq ≥ 1。
 *
 * 本文件锁：空文本、纯空白、超长单行、`\r\n`、孤立代理项（lone surrogate）、多 text
 * 段拼接、legacy `data.text`、v3 嵌套形状、非消息行、冷/热路径一致性。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-text-edges-')

const { _internals } = await import('../src/index.js')
const { encodeSessionFile, readSessionFileAsync, listMessages, messageText, messageTextFull } = await import('../src/session-file.js')

const SID = 'session-77777777-bbbb-4ccc-8ddd-000000000002'
const BASE = 1790000000000
const CTX = { get: () => undefined }

const EMPTY_TEXT = ''
const WHITESPACE_ONLY = '   \t\n  '
const LONG_LINE = 'L'.repeat(200_000) + '单行结尾'
const CRLF = 'line1\r\nline2\r\nline3'
const LONE_SURROGATE = 'A\uD800B\uDFFFC'
const MULTI_SEG_JOINED = '第一段\n\n第二段\r\n换行\n\n第三段'
const LEGACY_TEXT = 'legacy 系统正文（data.text 兜底）'
const DEVELOPER_JOINED = '+web_search\n\n-old_tool'

const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })
const userMessage = (seq, content) =>
  ev(seq, 'user/message', { id: `u${seq}`, role: 'user', source: { kind: 'user' }, content }, { surfaceOp: 'append' })

const EVENTS = [
  // seq 0 是日志头结构区（turn/start 不是消息）：/text 对 seq 0 恒 404 的哨兵位置。
  ev(0, 'turn/start', { turn: 1 }),
  ev(1, 'step/start', { turn: 1, step: 1 }),
  userMessage(2, []),
  userMessage(3, [{ type: 'text', text: WHITESPACE_ONLY }]),
  userMessage(4, [{ type: 'text', text: LONG_LINE }]),
  userMessage(5, [{ type: 'text', text: CRLF }]),
  userMessage(6, [{ type: 'text', text: LONE_SURROGATE }]),
  ev(
    7,
    'assistant/message',
    {
      turn: 1,
      step: 1,
      stream: [],
      message: {
        id: 'a7',
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [
          { type: 'text', text: '第一段' },
          { type: 'text', text: '   ' },
          { type: 'text', text: '第二段\r\n换行' },
          { type: 'reasoning', text: '过程不应进全文' },
          { type: 'text', text: '' },
          { type: 'text', text: '第三段' },
        ],
      },
    },
    { surfaceOp: 'append' },
  ),
  ev(
    8,
    'system/message',
    { turn: 1, step: 1, text: LEGACY_TEXT, message: { id: 's8', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
    { surfaceOp: 'append' },
  ),
  ev(9, 'tool/result', { turn: 1, step: 1, callId: 'c9', content: [{ type: 'text', text: 'tool 结果文本' }] }, { surfaceOp: 'append' }),
  ev(
    10,
    'developer/message',
    {
      turn: 1,
      step: 1,
      message: {
        id: 'dev10',
        role: 'developer',
        source: { kind: 'developer' },
        content: [
          { type: 'tool-addition', toolName: 'web_search' },
          { type: 'tool-removal', toolName: 'old_tool' },
        ],
      },
    },
    { surfaceOp: 'append' },
  ),
  // v3/旧日志形状：内容在 data.message.content。
  ev(11, 'user/message', { id: 'u11', message: { role: 'user', content: [{ type: 'text', text: 'v3 嵌套内容' }] } }, { surfaceOp: 'append' }),
  // legacy system 的 data.text 是纯空白：兜底不 trim（与 messageText/messageTextFull 一致）。
  ev(
    12,
    'system/message',
    { turn: 1, step: 1, text: '   ', message: { id: 's12', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
    { surfaceOp: 'append' },
  ),
  // 全部是空白段的助手消息 → 空全文。
  ev(
    13,
    'assistant/message',
    {
      turn: 1,
      step: 1,
      stream: [],
      message: { id: 'a13', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '   ' }] },
    },
    { surfaceOp: 'append' },
  ),
  // 真实用户的多段输入：listMessages.fullText 必须与 /text 同口径（全段拼接）。
  userMessage(15, [
    { type: 'text', text: 'u1' },
    { type: 'text', text: '   ' },
    { type: 'text', text: 'u2' },
  ]),
]

const LOG_DIR = path.join(process.env.DSH_HOME, 'sessions', '--tmp-project--', SID)
fs.mkdirSync(LOG_DIR, { recursive: true })
const LOG_PATH = path.join(LOG_DIR, 'session.v4.jsonl.zstd')
fs.writeFileSync(LOG_PATH, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/text-edges' }, EVENTS))

/** 事件 seq → 读回的事件（磁盘 roundtrip 后的真值，孤立代理项走 JSON 转义应保真）。 */
const bySeq = new Map((await readSessionFileAsync(LOG_PATH)).events.map(event => [event.seq, event]))

const EXPECTED_FULL = new Map([
  [2, EMPTY_TEXT],
  [3, EMPTY_TEXT],
  [4, LONG_LINE],
  [5, CRLF],
  [6, LONE_SURROGATE],
  [7, MULTI_SEG_JOINED],
  [8, LEGACY_TEXT],
  [9, 'tool 结果文本'],
  [10, DEVELOPER_JOINED],
  [11, 'v3 嵌套内容'],
  [12, '   '],
  [13, EMPTY_TEXT],
  [15, 'u1\n\nu2'],
])

test('opsText 与 messageTextFull 逐字一致（热路径）', async () => {
  for (const [seq, expected] of EXPECTED_FULL) {
    const text = await _internals.opsText(SID, seq, CTX)
    assert.equal(text, expected, `seq ${seq} 的 /text 与期望全文不一致`)
    assert.equal(text, messageTextFull(bySeq.get(seq)), `seq ${seq} 的 /text 与 messageTextFull 不一致`)
  }
})

test('冷路径一致：清空派生缓存后 /text 仍与 messageTextFull 逐字一致', async () => {
  _internals.derivedCache.clear()
  assert.equal(_internals.derivedCache.size, 0)
  for (const [seq, expected] of EXPECTED_FULL) {
    const text = await _internals.opsText(SID, seq, CTX)
    assert.equal(text, expected, `seq ${seq} 冷路径全文不一致`)
    assert.equal(text, messageTextFull(bySeq.get(seq)))
  }
})

test('空文本 / 纯空白：段选择器按 trim 过滤，全文为空串', async () => {
  for (const seq of [2, 3, 13]) {
    assert.equal(await _internals.opsText(SID, seq, CTX), '', `seq ${seq}（空/纯空白）必须返回空串`)
    assert.equal(messageText(bySeq.get(seq)), '')
    assert.equal(messageTextFull(bySeq.get(seq)), '')
  }
  // legacy data.text 的兜底不 trim：纯空白原样返回（messageText 与 Full 同判）。
  assert.equal(await _internals.opsText(SID, 12, CTX), '   ')
  assert.equal(messageText(bySeq.get(12)), '   ')
  assert.equal(messageTextFull(bySeq.get(12)), '   ')
})

test('超长单行：/text 不截断（与 snippet 的 160 字口径分离）', async () => {
  const text = await _internals.opsText(SID, 4, CTX)
  assert.equal(text.length, LONG_LINE.length)
  assert.equal(text, LONG_LINE)
  const full = await _internals.opsList(CTX, SID)
  const row = full.messages.find(message => message.seq === 4)
  assert.equal(row.fullText, LONG_LINE, 'listMessages 的 fullText（user 行）同样不截断')
  assert.equal(row.snippet.length, 160, 'snippet 仍是短摘要（160 字）')
  assert.ok(LONG_LINE.startsWith(row.snippet))
})

test('CRLF 原样保留；snippet 才做空白折叠', async () => {
  const text = await _internals.opsText(SID, 5, CTX)
  assert.equal(text, CRLF)
  assert.ok(text.includes('\r\n'), '\\r\\n 不得被归一化')
  const full = await _internals.opsList(CTX, SID)
  const row = full.messages.find(message => message.seq === 5)
  assert.equal(row.fullText, CRLF)
  assert.ok(!row.snippet.includes('\r') && !row.snippet.includes('\n'), 'snippet 折叠空白（列表不换行）')
})

test('孤立代理项（lone surrogate）逐码元保真', async () => {
  const text = await _internals.opsText(SID, 6, CTX)
  assert.equal(text, LONE_SURROGATE)
  assert.deepEqual(
    [...text].map(char => char.codePointAt(0)),
    [...LONE_SURROGATE].map(char => char.codePointAt(0)),
    '孤立代理项不得被替换成 U+FFFD（JSON stdout 走 \\uD800 转义）',
  )
  assert.equal(bySeq.get(6).data.content[0].text, LONE_SURROGATE, '磁盘 roundtrip 后事件本体保真')
})

test('多 text 段拼接：全部合格段按 \\n\\n 接回；空白段/非 text 段/空段跳过', async () => {
  assert.equal(await _internals.opsText(SID, 7, CTX), MULTI_SEG_JOINED)
  assert.equal(messageTextFull(bySeq.get(7)), MULTI_SEG_JOINED)
  // messageText 只取第一个合格段 —— 与 Full 的差异仅此一处。
  assert.equal(messageText(bySeq.get(7)), '第一段')
  assert.notEqual(messageText(bySeq.get(7)), messageTextFull(bySeq.get(7)))
})

test('legacy data.text 与 v3 嵌套形状：/text 取到正文', async () => {
  assert.equal(await _internals.opsText(SID, 8, CTX), LEGACY_TEXT)
  assert.equal(messageTextFull(bySeq.get(8)), LEGACY_TEXT)
  assert.equal(await _internals.opsText(SID, 11, CTX), 'v3 嵌套内容')
  assert.equal(messageTextFull(bySeq.get(11)), 'v3 嵌套内容')
})

test('developer 工具清单变更折算 +name / -name（与 messageTextFull 同口径）', async () => {
  assert.equal(await _internals.opsText(SID, 10, CTX), DEVELOPER_JOINED)
  assert.equal(messageTextFull(bySeq.get(10)), DEVELOPER_JOINED)
  assert.equal(messageText(bySeq.get(10)), '+web_search')
})

test('非消息行（tool/result）走冷路径仍与 messageTextFull 一致', async () => {
  const rowSeqs = new Set(listMessages(EVENTS).map(row => row.seq))
  assert.equal(rowSeqs.has(9), false, 'tool/result 不是 listMessages 行（不进全文索引）')
  assert.equal(await _internals.opsText(SID, 9, CTX), 'tool 结果文本')
  assert.equal(messageTextFull(bySeq.get(9)), 'tool 结果文本')
})

test('listMessages 的 fullText 与 /text 同口径（user 行）；非 user 行 fullText 恒 null', async () => {
  const full = await _internals.opsList(CTX, SID)
  for (const row of full.messages) {
    if (row.type === 'user/message') {
      assert.equal(row.fullText, await _internals.opsText(SID, row.seq, CTX), `user 行 seq ${row.seq} 的 fullText 与 /text 不一致`)
    } else {
      assert.equal(row.fullText, null, `非 user 行 seq ${row.seq} 不挂 fullText（契约）`)
    }
  }
})

test('错误语义：seq 0 哨兵 404、不存在的 seq 404、非法参数 400', async () => {
  await assert.rejects(() => _internals.opsText(SID, 0, CTX), error => error.status === 404, 'seq 0 是日志头结构区哨兵（既有契约）')
  await assert.rejects(() => _internals.opsText(SID, 999_999, CTX), error => error.status === 404)
  await assert.rejects(() => _internals.opsText('not-a-session', 4, CTX), error => error.status === 400)
  await assert.rejects(() => _internals.opsText(SID, -1, CTX), error => error.status === 400)
  await assert.rejects(() => _internals.opsText(SID, 1.5, CTX), error => error.status === 400)
})
