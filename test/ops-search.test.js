/**
 * Compact payload + per-session search contract (TDD).
 *
 * The panel must not download fullText for every row (190 KB for 543 rows),
 * but search must still match text beyond the 160-char list snippet.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { _internals } from '../src/index.js'
import { encodeSessionFile } from '../src/session-file.js'

const SID = 'session-33333333-3333-4333-8333-333333333333'

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-search-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const dir = path.join(home, 'sessions', '--tmp-project--', SID)
  fs.mkdirSync(dir, { recursive: true })
  const header = { type: 'session', id: SID, version: 4, createdAt: 1790000000000 }
  const events = [
    {
      type: 'user/message', seq: 1, time: 1,
      data: { id: 'u1', source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text: 'hello world' }] } },
    },
    {
      type: 'assistant/message', seq: 2, time: 2,
      data: { id: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'A'.repeat(300) }, { type: 'text', text: 'needle-inside the long answer' }] } },
    },
    { type: 'tool/call', seq: 3, time: 3, data: { name: 'web_search', callId: 'c1' } },
    {
      type: 'system/message', seq: 4, time: 4,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 },
      data: { id: 'm1', opsMarker: 'message-ops/v1', message: { role: 'system', content: [] } },
    },
  ]
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile(header, events))

  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  return { ctx: { get: () => undefined } }
}

test('compact view drops heavy fields but keeps visibility state and counts', async (t) => {
  const { ctx } = setup(t)
  const full = await _internals.opsList(ctx, SID)
  const compact = await _internals.opsList(ctx, SID, { compact: true })

  assert.equal(full.ok, true)
  assert.equal(compact.ok, true)
  assert.equal(compact.messages.length, 4)
  assert.equal(typeof full.messages[0].fullText, 'string')
  assert.equal(compact.messages[0].fullText, undefined, 'compact must not carry fullText')
  assert.equal(compact.messages[0].turn, undefined, 'compact must not carry turn')
  assert.equal(compact.messages[0].step, undefined, 'compact must not carry step')
  // 0.14.0：range / marker 从「重字段」改为**必需字段** —— dock 靠它们区分
  // 「这行是 marker」并显示它遮蔽的区间。不带的话客户端只能拿 marker 自己的
  // seq 当恢复目标，产生自噬记录（实测 5 条）。它们是小对象/布尔，不属重字段。
  assert.ok('range' in compact.messages[0], 'compact must carry range for marker rows (dock target fix)')
  assert.ok('marker' in compact.messages[0], 'compact must carry the marker flag (dock filtering)')
  assert.equal(compact.messages[0].sourceKind, undefined, 'compact must not carry sourceKind')
  // 0.15.0：id 从「重字段」改为**必需** —— 客户端用它拼 data-chat-node-key
  // 反查 seq，是 developer/message（工具清单变更）遮蔽同步的唯一锚点。
  // 没有 id → byMessageId 查不到 → 那行「+49 tools」回滚后仍然显示。
  assert.ok('id' in compact.messages[0], 'compact must carry message id (node-key lookup)')
  assert.equal(compact.messages[0].type, undefined, 'compact must not carry event type')
  assert.equal(compact.messages[0].marker, false, '非 marker 行必须是显式 false（不是 undefined）')
  assert.equal(compact.messages[0].restoresSeq, undefined, 'compact must not carry per-row restore pointers')
  // 0.12.0：分叉边界要按轮切，所以 compact 必须带 turnStartSeq 字段。
  // 该 fixture 没有 turn/start 事件 → 值必须是显式 null（不是 undefined），
  // 让客户端能区分「没有这个字段」与「这条消息不在任何 turn 里」。
  assert.ok('turnStartSeq' in compact.messages[0], 'compact 必须带 turnStartSeq，否则客户端只能退回 seq-1')
  assert.equal(compact.messages[0].turnStartSeq, null, '无 turn 结构时必须是 null，不能是 undefined')
  assert.equal(compact.messages[1].shadowed, true)
  assert.equal(compact.messages[2].shadowed, true)
  assert.equal(compact.shadowedCount, 2)
  assert.equal(compact.markerCount, 1)
  assert.equal(compact.visibleCount, 2)
  // 0.37.5：未打开／无标题的会话改为「首条真实用户消息」做确认标题（宿主同语义），
  // 不再只给一串 id —— 删除确认时用户能认清删的是哪条。
  assert.equal(compact.session.confirmTitle, 'hello world', 'untitled sessions confirm by first user message')
})

test('search matches full text beyond the 160-char snippet', async (t) => {
  const { ctx } = setup(t)
  const result = await _internals.opsSearch(ctx, SID, 'needle-inside')
  assert.equal(result.ok, true)
  assert.equal(result.total, 1)
  assert.equal(result.results[0].seq, 2)
  assert.equal(result.results[0].role, 'assistant')
  assert.equal(result.results[0].shadowed, true)
  assert.ok(result.results[0].snippet.includes('needle-inside'))
  assert.ok(result.results[0].snippet.length <= 160)
})

test('search supports role filtering and limit metadata', async (t) => {
  const { ctx } = setup(t)
  const assistant = await _internals.opsSearch(ctx, SID, 'needle', { role: 'assistant' })
  const user = await _internals.opsSearch(ctx, SID, 'needle', { role: 'user' })
  assert.equal(assistant.total, 1)
  assert.equal(user.total, 0)
  const limited = await _internals.opsSearch(ctx, SID, 'A', { limit: 1 })
  assert.equal(limited.results.length, 1)
  assert.equal(limited.truncated, true)
})

test('search rejects empty and overlong queries', async (t) => {
  const { ctx } = setup(t)
  await assert.rejects(() => _internals.opsSearch(ctx, SID, '  '), (e) => e.status === 400)
  await assert.rejects(() => _internals.opsSearch(ctx, SID, 'x'.repeat(501)), (e) => e.status === 400)
})

test('compact 的 turnStartSeq 精确指向该消息所在 turn 的 turn/start', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-turn-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  const dir = path.join(home, 'sessions', '--tmp-project--', SID)
  fs.mkdirSync(dir, { recursive: true })
  const header = { type: 'session', id: SID, version: 4, createdAt: 1790000000000 }
  // 真实形状：turn/start → agent/inbox/spliced → step/start → system/message → user/message
  const events = [
    { type: 'turn/start', seq: 4, time: 4, data: { turn: 1 } },
    { type: 'agent/inbox/spliced', seq: 5, time: 5, data: {} },
    { type: 'step/start', seq: 6, time: 6, data: { turn: 1, step: 1 } },
    { type: 'system/message', seq: 7, time: 7, data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
    { type: 'user/message', seq: 8, time: 8, data: { id: 'u1', turn: 1, source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } } },
    { type: 'turn/end', seq: 9, time: 9, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 10, time: 10, data: { turn: 2 } },
    { type: 'step/start', seq: 11, time: 11, data: { turn: 2, step: 1 } },
    { type: 'user/message', seq: 12, time: 12, data: { id: 'u2', turn: 2, source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text: 'again' }] } } },
  ]
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile(header, events))
  const ctx = { get: () => undefined }
  const compact = await _internals.opsList(ctx, SID, { compact: true })
  const u1 = compact.messages.find((m) => m.seq === 8)
  const u2 = compact.messages.find((m) => m.seq === 12)
  assert.equal(u1.turnStartSeq, 4, 'turn 1 的消息必须指向 seq 4 的 turn/start')
  assert.equal(u2.turnStartSeq, 10, 'turn 2 的消息必须指向 seq 10 的 turn/start')
  // 边界 = turnStartSeq - 1 → 切在上一轮 turn/end（seq 9），不是 turn 内部
  assert.equal(u2.turnStartSeq - 1, 9, '按轮切：turn 2 的分叉边界应落在 turn 1 的 turn/end')
})

test('标题口径：`session/title` 事件优先于「首条用户消息」启发式（srv-audit D24）', async (t) => {
  // 宿主把标题落成 session/title 事件并由投影折叠最后一条；插件此前只认
  // 投影行/header/首条用户消息 → 未打开过的会话标题与侧栏不一致。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-title-events-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  const SID_T = 'session-77777777-8888-4999-8aaa-bbbbbbcccccc'
  const dir = path.join(home, 'sessions', '--tmp-project--', SID_T)
  fs.mkdirSync(dir, { recursive: true })
  const ev = (seq, type, data) => ({ type, seq, time: 1 + seq, data })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: SID_T, createdAt: 1, cwd: '/tmp/project', delegationDepth: 0 }, [
      ev(0, 'user/message', { id: 'u0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我需要你分配多项专家子代理，核对实际情况，继续推进' }] }),
      ev(1, 'session/title', { title: '分配专家子代理并推进' }),
      ev(2, 'session/title', { title: '分配专家子代理并推进（改）' }),
    ]),
  )
  const out = await _internals.opsList({ get: () => undefined }, SID_T)
  assert.equal(out.session.confirmTitle, '分配专家子代理并推进（改）', '必须取**最后一条** session/title（宿主同源）')
})

test('compact 投影带 replayed / replayedFrom（面板识别恢复副本，0.49.0）', async (t) => {
  // 全量视图一直有这两个字段；compact 漏投影 → 面板无法区分「恢复副本」与真人发言。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-compact-replayed-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  const SID = 'session-7e91a4ed-2222-4333-8444-555566667777'
  const dir = path.join(home, 'sessions', '--tmp-cr--', SID)
  fs.mkdirSync(dir, { recursive: true })
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '原件问题' }] }, { surfaceOp: 'append' }),
    ev(3, 'step/end', { turn: 1, step: 1 }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    // 恢复重放出的副本：source 带 replayedFrom
    ev(5, 'turn/start', { turn: 2, reason: 'message-ops' }),
    ev(6, 'step/start', { turn: 2, step: 1 }),
    ev(
      7,
      'user/message',
      { id: 'u2-copy', role: 'user', source: { kind: 'user', replayedFrom: 2 }, content: [{ type: 'text', text: '副本问题' }] },
      { surfaceOp: 'append' },
    ),
    ev(8, 'step/end', { turn: 2, step: 1 }),
    ev(9, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/cr', delegationDepth: 0 }, events),
  )
  const full = await _internals.opsList({ get: () => undefined }, SID)
  const compact = await _internals.opsList({ get: () => undefined }, SID, { view: 'compact' })
  const copyFull = full.messages.find(m => m.seq === 7)
  const copyCompact = compact.messages.find(m => m.seq === 7)
  assert.equal(copyFull.replayed, true, '全量视图必须标出副本')
  assert.equal(copyCompact.replayed, true, 'compact 视图也要标出副本')
  assert.equal(copyCompact.replayedFrom, 2)
  // 原件不是副本
  assert.equal(full.messages.find(m => m.seq === 2).replayed, false)
  assert.equal(compact.messages.find(m => m.seq === 2).replayedFrom, null)
})

test('搜索结果带 replayed / replayedFrom（副本在搜索里也能被识别，0.50.0）', async t => {
  // 副本行在 /messages 早就有这两个字段；/search 的结果投影之前漏了 →
  // 同一副本在列表里有徽标、在搜索结果里与真人发言无法区分。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-search-replayed-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  const SID = 'session-5ea2c4ed-2222-4333-8444-555566667777'
  const dir = path.join(home, 'sessions', '--tmp-sr--', SID)
  fs.mkdirSync(dir, { recursive: true })
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '关键词原件 alpha' }] }, { surfaceOp: 'append' }),
    ev(3, 'step/end', { turn: 1, step: 1 }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(5, 'user/message', { id: 'u2-copy', role: 'user', source: { kind: 'user', replayedFrom: 2 }, content: [{ type: 'text', text: '关键词副本 alpha' }] }, { surfaceOp: 'append' }),
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/sr', delegationDepth: 0 }, events),
  )
  const ctx = { get: () => undefined }
  const res = await _internals.opsSearch(ctx, SID, 'alpha', { limit: 10 })
  const copy = res.results.find(r => r.seq === 5)
  const orig = res.results.find(r => r.seq === 2)
  assert.ok(copy && orig, '两条都要命中')
  assert.equal(copy.replayed, true, '搜索结果必须标出副本')
  assert.equal(copy.replayedFrom, 2)
  assert.equal(orig.replayed, false)
  assert.equal(orig.replayedFrom, null)
})
