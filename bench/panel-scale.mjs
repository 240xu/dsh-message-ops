#!/usr/bin/env node
/**
 * 面板/注入器在大会话下的规模代价（0.56.0 基线测量）。
 *
 * 问题：面板列表是虚拟滚动的（只渲染视口内的行），但**数据层**仍要处理全部行：
 * `/messages` 的 JSON 体积、`revertRowsOf`（行归一 + 索引）、`buildIndex`（node-key 查表）。
 * 大会话（数千行）下这些是 O(n) 的固定成本，需要给出数字而不是猜。
 *
 * 用法：node bench/panel-scale.mjs [行数...]（默认 200 / 2000 / 6000）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mountClient } from '../test/_render.js'
import { readSource } from '../test/_source.js'

const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')

const counts = process.argv.slice(2).map(Number).filter(n => Number.isSafeInteger(n) && n > 0)
const sizes = counts.length ? counts : [200, 2000, 6000]

const src = readSource()
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-panel-scale-'))
process.env.DSH_HOME = home
const ctx = { get: () => undefined }

function seed(rows) {
  // 必须是合法 uuid 形式：session-<8 hex>-<4>-4xxx-8xxx-<12 hex>
  const rid = String(rows).padStart(8, '0').slice(0, 8).replace(/[^0-9a-f]/g, '0')
  const sid = `session-5ca1e${rid.slice(0, 3)}-1111-4222-8333-444455556666`
  const dir = path.join(home, 'sessions', 'p', sid)
  fs.mkdirSync(dir, { recursive: true })
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  const events = []
  let s = 0
  const push = (t, d, x) => events.push(ev(s++, t, d, x))
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push('system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '系统提示' }] } }, { surfaceOp: 'append' })
  const text = '这是一个用于规模测量的消息正文，长度约一百五十字符，包含中文与 English words 以模拟真实会话。'.repeat(2)
  for (let i = 0; i < rows; i += 1) {
    push('user/message', { id: 'u' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Q' + i + ' ' + text }] }, { surfaceOp: 'append' })
    push('assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'a' + i, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'A' + i + ' ' + text }] } }, { surfaceOp: 'append' })
  }
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/scale', delegationDepth: 0 }, events))
  return { sid, file, events: events.length }
}

function heap() {
  global.gc?.()
  return Math.round(process.memoryUsage().heapUsed / 1048576)
}

/** 用真实客户端组件跑一次面板渲染（假 fetch 直接回放真实 payload）。 */
async function renderPanel(payload) {
  const res = (status, body) => ({ ok: status < 300, status, json: async () => body })
  const h = mountClient(src, {
    fetch: async url => {
      const u = String(url)
      if (u.includes('/api/message-ops/messages')) return res(200, payload)
      if (u.includes('/api/message-ops/text')) return res(200, { ok: true, seq: payload.messages[0].seq, text: 'x' })
      return res(200, { ok: true })
    },
  })
  const t0 = performance.now()
  h.mount(h.component('message-ops-dialog'), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent('dsh-message-ops:open', { detail: { sessionId: payload.session.id, title: 'scale' } }))
  await h.settle()
  await new Promise(r => setTimeout(r, 60))
  await h.settle()
  const ms = performance.now() - t0
  const rows = h.findAll(n => n.props && /^mops-opt-/.test(String(n.props.id || ''))).length
  h.dispose()
  return { ms, rendered: rows }
}

// 基线：不含消息的同一路径，用来分离「bundle 求值 + mount + 首次 fetch」固定成本。
const baseline = await (async () => {
  const empty = { ok: true, running: false, session: { id: 'session-00000000-1111-4222-8333-444455556666' }, messages: [], total: 0, visibleCount: 0, shadowedCount: 0, markerCount: 0, turnEndSeq: null }
  return renderPanel(empty)
})()

const out = [{ baselinePanelMs: +baseline.ms.toFixed(1) }]
for (const rows of sizes) {
  const { sid, file, events } = seed(rows)
  const tList = performance.now()
  const full = await _internals.opsList(ctx, sid)
  const fullMs = performance.now() - tList
  const tCompact = performance.now()
  const compact = await _internals.opsList(ctx, sid, { compact: true })
  const compactMs = performance.now() - tCompact
  const fullBytes = JSON.stringify({ ok: true, ...full }).length
  const compactBytes = JSON.stringify(compact).length
  const before = heap()
  const payload = { ok: true, ...full }
  const payloadJson = JSON.stringify(payload)
  const tParse = performance.now()
  for (let i = 0; i < 3; i += 1) JSON.parse(payloadJson)
  const parseMs = (performance.now() - tParse) / 3
  const runs = []
  for (let i = 0; i < 3; i += 1) runs.push(await renderPanel(payload))
  runs.sort((a, b) => a.ms - b.ms)
  const render = runs[1]
  const after = heap()
  out.push({
    rows,
    events,
    logMB: +(fs.statSync(file).size / 1048576).toFixed(2),
    fullMs: +fullMs.toFixed(1),
    compactMs: +compactMs.toFixed(1),
    fullKB: Math.round(fullBytes / 1024),
    compactKB: Math.round(compactBytes / 1024),
    panelMs: +render.ms.toFixed(1),
    parseMs: +parseMs.toFixed(2),
    renderedRows: render.rendered,
    heapDeltaMB: after - before,
  })
}

console.log(JSON.stringify(out, null, 2))
fs.rmSync(home, { recursive: true, force: true })
