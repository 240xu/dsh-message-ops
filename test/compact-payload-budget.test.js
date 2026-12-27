/**
 * 0.56.0：`view=compact` 载荷预算（面板在大会话下的下行/解析成本）。
 *
 * 背景：面板列表是虚拟滚动的（DOM 只渲染视口 23 行，`bench/panel-scale.mjs` 实测
 * 200→12000 行面板渲染耗时基本不变），真正的规模成本在**载荷**：6000 行 compact
 * 4.3MB / 12000 行 8.6MB（≈715B/行），浏览器要下载并解析它。
 *
 * 所以这里锁两件事：
 *   ① compact 视图**不得**带 `fullText` 这类重字段（一旦混进来，载荷会翻数倍）；
 *   ② 每行平均字节有上限（给未来字段增长留余量，但挡住数量级回归）。
 * 用合成夹具（300 行，正文 ~300 字符）测量，结果与真实会话同量级。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = makeTempDir('mops-compact-budget-')
process.env.DSH_HOME = home
const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')

const SID = 'session-3b3b3b3b-1111-4222-8333-444455556666'
const ROWS = 300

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
  const text = '正文' + 'x'.repeat(280) + '结束'
  for (let i = 0; i < ROWS; i += 1) {
    push('user/message', { id: 'u' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
  }
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/cb', delegationDepth: 0 }, events),
  )
}

test('compact 视图不带 fullText，且每行平均字节受预算约束', async t => {
  seed()
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const ctx = { get: () => undefined }
  const compact = await _internals.opsList(ctx, SID, { compact: true })
  const full = await _internals.opsList(ctx, SID)
  const compactBytes = Buffer.byteLength(JSON.stringify(compact))
  const fullBytes = Buffer.byteLength(JSON.stringify(full))
  const rows = compact.messages.length
  assert.ok(rows >= ROWS, `夹具应产出至少 ${ROWS} 行（实际 ${rows}）`)

  // ① 重字段不得出现在 compact 行里
  const heavy = new Set()
  for (const m of compact.messages) {
    for (const key of ['fullText', 'toolCalls', 'thinking']) if (Object.hasOwn(m, key)) heavy.add(key)
  }
  assert.equal(heavy.size, 0, 'compact 不得带重字段：' + Array.from(heavy).join(', '))
  // 全量视图必须仍带 fullText（客户端回填/分叉依赖）
  assert.ok(full.messages.some(m => Object.hasOwn(m, 'fullText')), '全量视图必须带 fullText')

  // ② 每行平均字节预算（当前实测 ~590B/行；上限 900B 留余量但挡住「混入正文」）
  const perRow = compactBytes / rows
  assert.ok(perRow < 900, `compact 每行 ${perRow.toFixed(0)}B 超预算（上限 900B；混入 fullText 会到 1.5KB+）`)
  // ③ compact 必须显著小于 full（当前 ~0.66；上限 0.85）
  assert.ok(compactBytes < fullBytes * 0.85, `compact/full = ${(compactBytes / fullBytes).toFixed(2)} 必须 < 0.85`)
})
