/**
 * `message_ops` 工具契约：描述必须与真实返回一致。
 *
 * 0.51.0 修的是**描述**：旧描述声称「list 不返回已回滚消息的正文」，而
 * `opsList` 对用户消息始终带 `fullText`（shadowed 行也一样，客户端回填与面板
 * 详情都依赖它）。错的描述会诱导模型认为拿不到原文，进而做出错误的下一步动作。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = makeTempDir('mops-tool-contract-')
process.env.DSH_HOME = home
const { encodeSessionFile } = await import('../src/session-file.js')
const { createMessageOpsTool, _internals } = await import('../src/index.js')

const SID = 'session-7e7e7e7e-1111-4bbb-8ccc-dddddddd3333'
function seed() {
  const dir = path.join(home, 'sessions', 'p', SID)
  fs.mkdirSync(dir, { recursive: true })
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  const events = []
  let s = 0
  const push = (t, d, x) => events.push(ev(s++, t, d, x))
  for (let turn = 1; turn <= 3; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push('user/message', { id: 'cu' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '契约问题 ' + turn }] }, { surfaceOp: 'append' })
    push('assistant/message', { turn, step: 1, stream: [], message: { id: 'ca' + turn, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '回答 ' + turn }] } }, { surfaceOp: 'append' })
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/c', delegationDepth: 0 }, events))
}

function makeTool() {
  const captured = {}
  const defineTool = spec => {
    captured.spec = spec
    return spec
  }
  createMessageOpsTool({ defineTool, ops: {}, ctx: { get: () => undefined }, authorizeTarget: async () => {} })
  return captured.spec
}

test('工具描述不再声称「隐藏行没有正文」（与真实行为相反）', () => {
  const spec = makeTool()
  assert.doesNotMatch(String(spec.description), /excludes rolled-back/i, '旧描述的错误断言必须消失')
  // 0.55.0：描述与实现对齐 —— 工具路径经 withoutShadowed 过滤，不回已回滚原文。
  assert.match(String(spec.description), /rolled-back rows are omitted/i, '必须明确 list 不回已回滚行')
  assert.match(String(spec.description), /search\/text/i, '必须指引模型用 search/text 读更长内容')
  // 工具输出没有 fullText（只渲染 snippet）—— 描述不得再承诺它（这就是被修掉的谎）
  assert.doesNotMatch(String(spec.description), /fullText/, '不得承诺工具输出含 fullText')
  assert.match(String(spec.description), /snippet/, '必须点明 list 只给 snippet')
  assert.match(String(spec.parameters.seq.description), /marker event/, 'restore 的 seq 语义必须写清（marker 而不是消息 seq）')
})

test('行为锁定：回滚后的用户行仍带 fullText（客户端回填依赖它）', async () => {
  seed()
  const ctx = { get: () => undefined }
  await _internals.opsCommit(ctx, 'revert', SID, 8)
  const list = await _internals.opsList(ctx, SID)
  const hidden = list.messages.filter(m => m.role === 'user' && m.shadowed)
  assert.ok(hidden.length >= 2, '必须存在被回滚的用户行')
  for (const row of hidden) {
    assert.equal(typeof row.fullText, 'string', `seq ${row.seq} 的全文必须保留`)
    assert.ok(row.fullText.length > 0)
    assert.equal(row.visible, false)
  }
})
