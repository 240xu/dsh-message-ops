/**
 * 0.80.26 server-search-26：`/messages` 与 `/search` 片段不得切坏 UTF-16 代理对。
 *
 * 可证实缺陷（修复前）：
 *  1. `collapsedSnippet(text, 160)` 按 160 个 UTF-16 码元硬截断：
 *     `'a'.repeat(159) + '😀'` → 末尾只剩高代理项 U+D83D（JSON 里是孤立 `\ud83d`）；
 *  2. `searchSnippet` 的窗口起点/终点（命中 ±45）以及 `raw.slice(0,158)` 同样可能
 *     落在代理对中间：`/search` 返回以孤立低代理项开头、或末尾孤立高代理项的片段。
 *
 * 语义约束：必须是**合法代理对**才回退一个码元；文本本身的孤立代理项原样保留
 * （`ops-text-edges` 锁定 /text 逐码元保真）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const HOME = makeTempDir('iso-ss26-')
process.env.DSH_HOME = HOME

const { _internals } = await import('../src/index.js')
const { encodeSessionFile, collapsedSnippet } = await import('../src/session-file.js')

const SID = 'session-26262626-1111-4222-8333-444455556666'
const CTX = { get: () => undefined }
const BASE = 1790000000000
const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })
const userEvent = (seq, text) =>
  ev(seq, 'user/message', { id: `u${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })

/** 片段里存在未配对的代理项（高后无低 / 低前无高）时为 true。 */
function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

const SNIPPET_HEAD_CUT = 'a'.repeat(159) + '😀' + 'tail'
const SEARCH_START_CUT = 'x' + '😀'.repeat(60) + 'ALIGNME' + '😀'.repeat(60)
const SEARCH_END_CUT = 'x' + '😀'.repeat(60) + ' ALIGNME ' + '😀'.repeat(60)
const LONG_QUERY = 'Q'.repeat(69)
const SEARCH_RAW_CUT = 'x' + '😀'.repeat(30) + LONG_QUERY + 'Z' + '😀'.repeat(40)

const events = [
  ev(0, 'turn/start', { turn: 1 }),
  ev(1, 'step/start', { turn: 1, step: 1 }),
  userEvent(2, SNIPPET_HEAD_CUT),
  userEvent(3, SEARCH_START_CUT),
  userEvent(4, SEARCH_END_CUT),
  userEvent(5, SEARCH_RAW_CUT),
]
const dir = path.join(HOME, 'sessions', 'iso-ss26-proj', SID)
fs.mkdirSync(dir, { recursive: true })
fs.writeFileSync(
  path.join(dir, 'session.v4.jsonl.zstd'),
  encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/iso-ss26' }, events),
)

test('collapsedSnippet 在 160 码元边界不切坏合法代理对', () => {
  const snippet = collapsedSnippet(SNIPPET_HEAD_CUT, 160)
  assert.equal(hasLoneSurrogate(snippet), false, `片段含孤立代理项: ${JSON.stringify(snippet.slice(-3))}`)
  assert.equal(snippet.length, 159, '回退一个码元，保留完整前缀（不得拼上后面的非连续字符）')
  assert.equal(snippet, 'a'.repeat(159))
  // 文本本身是孤立代理项时不得被替换/丢弃（只处理「合法高+低」）。
  const lone = 'a'.repeat(159) + '\uD800'
  assert.equal(collapsedSnippet(lone, 160), lone)
})

test('/messages compact snippet 不切坏代理对', async () => {
  const payload = await _internals.opsList(CTX, SID, { compact: true, tailWindow: true })
  const row = payload.messages.find(m => m.seq === 2)
  assert.ok(row, '夹具消息行必须存在')
  assert.equal(hasLoneSurrogate(row.snippet), false, `compact snippet 含孤立代理项: ${JSON.stringify(row.snippet.slice(-3))}`)
  assert.equal(row.snippet.length, 159)
})

test('/search 片段窗口起点/终点/158 截断都不切坏代理对', async () => {
  for (const [query, seq] of [
    ['ALIGNME', 3],
    ['ALIGNME', 4],
    [LONG_QUERY, 5],
  ]) {
    const res = await _internals.opsSearch(CTX, SID, query, { tailWindow: true })
    const hit = res.results.find(r => r.seq === seq)
    assert.ok(hit, `seq ${seq} 必须命中 query=${JSON.stringify(query.slice(0, 12))}…`)
    assert.equal(hasLoneSurrogate(hit.snippet), false, `seq ${seq} snippet 含孤立代理项: ${JSON.stringify(hit.snippet.slice(0, 3))}…${JSON.stringify(hit.snippet.slice(-3))}`)
    assert.ok(hit.snippet.includes(query), `seq ${seq} snippet 必须包含命中词`)
    assert.ok(hit.snippet.length <= 160, `seq ${seq} snippet 超长: ${hit.snippet.length}`)
  }
})
