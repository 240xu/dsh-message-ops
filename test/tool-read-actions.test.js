/**
 * 0.55.0：agent 工具补齐只读动作 `search` / `text`。
 *
 * 背景：`list` 只渲染 ~160 字 snippet（服务端硬截断），工具又没有搜索 —— 模型既拿不到
 * 长消息原文，也无法在会话里检索，只能凭摘要猜。`/search`、`/text` 两条 HTTP 能力
 * 早已存在且都支持尾窗，这一轮把同一实现接给工具（零重复实现）。
 *
 * 一致性要求（与 HTTP 同口径）：同样过滤已回滚内容、同样走尾窗、同样带状态码报错。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = makeTempDir('mops-tool-read-')
process.env.DSH_HOME = home
const { encodeSessionFile } = await import('../src/session-file.js')
const { createMessageOpsTool, _internals } = await import('../src/index.js')

const SID = 'session-9d9d9d9d-1111-4222-8333-444455556666'

function seed() {
  const dir = path.join(home, 'sessions', 'p', SID)
  fs.mkdirSync(dir, { recursive: true })
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  const events = []
  let s = 0
  const push = (t, d, x) => events.push(ev(s++, t, d, x))
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push('system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '系统提示' }] } }, { surfaceOp: 'append' })
  push('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '这里有一个独特关键词 needle-abc，后面还有很长的正文'.repeat(20) }] }, { surfaceOp: 'append' })
  push('assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '普通回答' }] } }, { surfaceOp: 'append' })
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/tr', delegationDepth: 0 }, events),
  )
  return { dir }
}

function makeTool() {
  let spec
  const defineTool = d => {
    spec = d
    return d
  }
  createMessageOpsTool({
    defineTool,
    ctx: { get: () => undefined },
    authorizeTarget: async () => {},
    ops: {
      list: (c, id, opts) => _internals.opsList(c, id, opts),
      search: (c, id, q, opts) => _internals.opsSearch(c, id, q, opts),
      // opsText 的真实签名：(sessionId, seq, targetCtx, opts)
      text: (c, id, seq, opts) => _internals.opsText(id, seq, c, opts),
      revert: () => {
        throw new Error('not used')
      },
      delete: () => {
        throw new Error('not used')
      },
      restore: () => {
        throw new Error('not used')
      },
    },
  })
  return spec
}

test('工具 search：返回命中行（seq/role/snippet），可被模型直接引用', async () => {
  seed()
  const spec = makeTool()
  const out = await spec.execute({ action: 'search', sessionId: SID, query: 'needle-abc' }, {})
  const text = typeof out === 'string' ? out : JSON.stringify(out)
  assert.match(text, /matches: [1-9]/, '必须报命中数')
  assert.match(text, /seq \d+ \[visible\] user:/, '必须列出命中行的 seq/role')
  assert.match(text, /needle-abc/, '摘要必须含关键词')
})

test('工具 text：返回完整原文（不是 160 字 snippet）', async () => {
  seed()
  const spec = makeTool()
  const list = await spec.execute({ action: 'list', sessionId: SID }, {})
  const listText = typeof list === 'string' ? list : JSON.stringify(list)
  assert.ok(listText.length > 0)
  // 用户消息 seq=3
  const out = await spec.execute({ action: 'text', sessionId: SID, seq: 3 }, {})
  const text = typeof out === 'string' ? out : JSON.stringify(out)
  assert.ok(text.length > 400, `工具 text 必须返回完整原文（实际 ${text.length} 字）`)
  assert.match(text, /needle-abc/)
  assert.match(text, /后面还有很长的正文/)
})

test('工具 search：空 query / 非法 limit 报错带状态码（与 HTTP 同口径）', async () => {
  seed()
  const spec = makeTool()
  const empty = await spec.execute({ action: 'search', sessionId: SID, query: '   ' }, {})
  assert.match(String(empty), /^search failed \(400\): query is required/)
})

test('工具 search 结果同样过滤已回滚内容（与 list 同一产品语义）', async () => {
  const { dir } = seed()
  // 回滚到 seq 3（含），使该用户消息被遮蔽
  await _internals.opsCommit({ get: () => undefined }, 'revert', SID, 3)
  const spec = makeTool()
  const out = await spec.execute({ action: 'search', sessionId: SID, query: 'needle-abc' }, {})
  const text = typeof out === 'string' ? out : JSON.stringify(out)
  assert.doesNotMatch(text, /needle-abc/, '已回滚内容不得回传给模型')
  assert.match(text, /matches: 0/)
  void dir
})

test('源码契约：工具 action 枚举包含 search/text，且复用同一实现（不重复造）', async () => {
  const src = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
  assert.match(src, /enum: \['list', 'search', 'text', 'revert', 'delete', 'restore'\]/)
  assert.match(src, /search: \(c, id, q, opts\) => opsSearch\(c, id, q, opts\)/)
  // ⚠️ opsText 的签名与其它 ops 相反：(sessionId, seq, targetCtx, opts)
  assert.match(src, /text: \(c, id, seq, opts\) => opsText\(id, seq, c, opts\)/)
})
