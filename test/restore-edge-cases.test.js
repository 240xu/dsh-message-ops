/**
 * 0.33.2 恢复边界回归（真执行）。
 *
 * ① 零候选 marker（只遮蔽 tool/result 等不可重放节点）：restore 与 discard
 *    都必须可执行并写停用 notice；旧实现判 complete → 永久 409，而 dock 又按
 *    restoreComplete 隐藏它，标记再也清不掉。
 * ② 已全部恢复的 marker：discard 仍可执行（停用是幂等的清理动作）。
 * ③ 损坏 marker 的数值回退必须受 MAX_SPAN 约束，不能卡死 /messages。
 * ④ live 路径不得把宿主的 surface 改写（compaction checkpoint）当删除目标。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-restore-edge-')

const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')
const { restoreProgress } = await import('../src/ops-core.js')

const opsRestore = _internals.opsRestore
const opsCommit = _internals.opsCommit
const SID = 'session-33333333-4444-4555-8666-777777777777'
const LOG_DIR = path.join(process.env.DSH_HOME, 'sessions', 'proj-edge', SID)
fs.mkdirSync(LOG_DIR, { recursive: true })

const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })

function baseEvents({ withMarker = true, restored = false } = {}) {
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
    ev(3, 'user/message', { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] }, { surfaceOp: 'append' }),
    ev(4, 'tool/result', { message: { id: 't4', role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'T' }] }, toolCallId: 'c1' }, { surfaceOp: 'append' }),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  if (withMarker) {
    events.push(
      ev(7, 'turn/start', { turn: 2, reason: 'message-ops' }),
      ev(8, 'step/start', { turn: 2, step: 1 }),
      ev(
        9,
        'system/message',
        {
          turn: 2,
          step: 1,
          opsMarker: 'message-ops/v1',
          text: '[消息删除] 已遮蔽 seq 4',
          message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [] },
        },
        { sourceEventSeqs: [4], surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 } },
      ),
      ev(10, 'step/end', { turn: 2, step: 1 }),
      ev(11, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    )
  }
  if (restored) {
    events.push(
      ev(12, 'turn/start', { turn: 3, reason: 'message-ops' }),
      ev(13, 'step/start', { turn: 3, step: 1 }),
      ev(14, 'system/message', { turn: 3, step: 1, restoresSeq: 9, restoredSourceSeqs: [4], message: { id: 'n', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, { surfaceOp: 'append' }),
      ev(15, 'step/end', { turn: 3, step: 1 }),
      ev(16, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
    )
  }
  return events
}

function ctxFor(log) {
  let cursor = 100
  const appended = []
  const session = {
    id: SID,
    surface: { nodes: [2, 3, 9] },
    log,
    append(type, data, opts) {
      const event = { type, seq: cursor++, time: cursor, data, ...(opts && opts.surfaceOp !== undefined ? { surfaceOp: opts.surfaceOp } : {}) }
      appended.push(event)
      log.push(event)
      return event
    },
  }
  const sessions = { get: id => (id === SID ? session : undefined), list: () => [session], flush: async () => {} }
  const agents = { get: id => (id === SID ? { status: 'idle', phase: { kind: 'idle', lastTurn: 3 }, setPhase() {} } : undefined) }
  const ctx = { sessions, agents, get: n => (n === 'sessions' ? sessions : n === 'agents' ? agents : undefined) }
  return { ctx, appended }
}

fs.writeFileSync(
  path.join(LOG_DIR, 'session.v4.jsonl.zstd'),
  encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/edge', delegationDepth: 0 }, baseEvents()),
)

test('零候选 marker：restore 可执行（0 重放 + 停用 notice），不再 409 死锁', async () => {
  const log = baseEvents()
  const { ctx, appended } = ctxFor(log)
  const progress = restoreProgress(log, 9)
  assert.equal(progress.candidateCount, 0, 'tool/result 不是可重放候选')
  assert.equal(progress.complete, true)
  const out = await opsRestore(ctx, SID, 9)
  assert.equal(out.ok, true)
  assert.equal(out.restoredCount, 0)
  const notice = appended.find(e => e.data && e.data.restoresSeq === 9)
  assert.ok(notice, '必须写停用 notice（dock 才会移除该行）')
  assert.match(String(notice.data.text), /无可重放/)
})

test('零候选 marker：discard 可执行', async () => {
  const log = baseEvents()
  const { ctx, appended } = ctxFor(log)
  const out = await opsRestore(ctx, SID, 9, undefined, true)
  assert.equal(out.ok, true)
  assert.equal(out.discarded, true)
  const notice = appended.find(e => e.data && e.data.discarded === true)
  assert.ok(notice)
})

test('已全部恢复的 marker：discard 仍可执行（清理动作幂等）', async () => {
  const log = baseEvents({ restored: true })
  const { ctx, appended } = ctxFor(log)
  const out = await opsRestore(ctx, SID, 9, undefined, true)
  assert.equal(out.ok, true)
  assert.ok(appended.some(e => e.data && e.data.discarded === true))
})

test('损坏 marker 的大区间：restoreProgress 受 MAX_SPAN 约束，快速失败且是 409（不是 404）', () => {
  const events = [
    ev(0, 'user/message', { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] }, { surfaceOp: 'append' }),
    ev(1, 'system/message', { turn: 1, step: 1, text: '[消息回滚] 损坏区间', message: { id: 'm', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2_000_000 } }),
  ]
  const startedCpu = process.cpuUsage()
  const started = Date.now()
  // 0.57.0（error-surface）：404 → 409。
  //  - 404 的语义是「目标不存在」，而这里会话/事件都在，坏的是**日志内容**（marker 区间
  //    超上限）；客户端对 404 走「已删除/已失效」分支（实测 dock 会永久隐藏该会话），
  //    把一次可修复的日志损坏误报成「会话没了」；
  //  - 同族的损坏日志（corrupt session log 等）一律 409 + 宿主修复指引，这里必须同码；
  //  - 旧断言锁的是 404，那是把「日志损坏」当「目标不存在」的错误映射。
  assert.throws(
    () => restoreProgress(events, 1),
    e => e.status === 409 && /MAX_SPAN/.test(e.message) && /repair/.test(e.message),
  )
  const cpu = process.cpuUsage(startedCpu)
  const cpuMs = (cpu.user + cpu.system) / 1000
  // CPU 时间不受高负载调度延迟影响；墙钟上限只作挂死兜底。
  assert.ok(cpuMs < 500 && Date.now() - started < 5000, `必须立即失败，不能展开百万级区间（CPU ${cpuMs.toFixed(0)}ms）`)
})

test('live 路径：宿主 compaction checkpoint（user/message + replace）不得作为删除目标', async () => {
  // 0.66.0：live 写前会校验「磁盘不领先于宿主内存」。本文件默认把 baseEvents()
  // 写进磁盘，而这里的宿主内存只有 7 条 —— 属于夹具不一致，先把磁盘对齐到同一份
  // 事件流，再验证真正的断言（compaction checkpoint 不能当删除目标）。
  const log = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
    ev(3, 'user/message', { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'a' }] }, { surfaceOp: 'append' }),
    ev(4, 'user/message', { id: 'rewind', role: 'user', source: { kind: 'user' }, content: [] }, { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 } }),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  fs.writeFileSync(
    path.join(LOG_DIR, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/edge', delegationDepth: 0 }, log),
  )
  const { ctx } = ctxFor(log)
  await assert.rejects(
    () => opsCommit(ctx, 'delete', SID, 4),
    e => e.status === 409 && /host surface rewrite/.test(e.message),
  )
})

test('重复同一 upToSeq（已恢复过一段、后续仍 pending）→ 409 且不写事件（srv-audit D11）', async () => {
  // 需要「多个可重放候选」的 marker：先按第一轮 upTo 恢复，再重复同一 upTo。
  const SID_MULTI = 'session-55555555-6666-4777-8888-999999999999'
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-edge', SID_MULTI)
  fs.mkdirSync(dir, { recursive: true })
  const e = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  const events = [
    e(0, 'turn/start', { turn: 1 }),
    e(1, 'step/start', { turn: 1, step: 1 }),
    e(2, 'user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮问题' }] }, { surfaceOp: 'append' }),
    e(3, 'assistant/message', { turn: 1, step: 1, message: { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '第一轮回答' }] } }, { surfaceOp: 'append' }),
    e(4, 'step/end', { turn: 1, step: 1 }),
    e(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    e(6, 'turn/start', { turn: 2 }),
    e(7, 'step/start', { turn: 2, step: 1 }),
    e(8, 'user/message', { id: 'u8', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮问题' }] }, { surfaceOp: 'append' }),
    e(9, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    e(10, 'turn/start', { turn: 3, reason: 'message-ops' }),
    e(11, 'step/start', { turn: 3, step: 1 }),
    e(
      12,
      'system/message',
      {
        turn: 3,
        step: 1,
        opsMarker: 'message-ops/v1',
        text: '[消息回滚] 已回滚到 seq 2',
        message: { id: 'mk2', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      },
      { sourceEventSeqs: [2, 3, 8], surfaceOp: { op: 'replace', startSeq: 2, endSeq: 9 } },
    ),
  ]
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile({ type: 'session', version: 4, id: SID_MULTI, createdAt: 1, cwd: '/tmp/edge', delegationDepth: 0 }, events))
  const ctx = { get: () => undefined }
  // 第一轮：upTo=3 → 只重放 seq 2/3，seq 8 仍 pending
  const first = await opsRestore(ctx, SID_MULTI, 12, 3)
  assert.equal(first.ok, true)
  assert.deepEqual(first.restoredSourceSeqs, [2, 3])
  const { events: afterFirst } = await (await import('../src/session-file.js')).readSessionFileAsync(path.join(dir, 'session.v4.jsonl.zstd'))
  // 同一请求再来一次：旧实现 200 + 「区间无可重放…就此停用」的误导 notice
  await assert.rejects(() => opsRestore(ctx, SID_MULTI, 12, 3), err => err && err.status === 409, '必须 409')
  const { events: afterSecond } = await (await import('../src/session-file.js')).readSessionFileAsync(path.join(dir, 'session.v4.jsonl.zstd'))
  assert.equal(afterSecond.length, afterFirst.length, '被拒的重复请求不得写任何事件')
  // 剩余轮仍可继续恢复（用各自的 upToSeq）
  const rest = await opsRestore(ctx, SID_MULTI, 12, 8)
  assert.equal(rest.ok, true)
  assert.deepEqual(rest.restoredSourceSeqs, [8], '剩余一轮必须能单独恢复')
})

test('discard 幂等：重复丢弃 → 409，不叠加 notice（srv-audit D12）', async () => {
  const log = baseEvents()
  const { ctx, appended } = ctxFor(log)
  const first = await opsRestore(ctx, SID, 9, undefined, true)
  assert.equal(first.ok, true)
  assert.equal(first.discarded, true)
  const noticesAfterFirst = appended.filter(e => e.data && e.data.restoresSeq === 9).length
  await assert.rejects(() => opsRestore(ctx, SID, 9, undefined, true), err => err && err.status === 409, '第二次必须 409')
  assert.equal(appended.filter(e => e.data && e.data.restoresSeq === 9).length, noticesAfterFirst, '不得追加 notice')
})

// ── 0.68.3（极端条件审计 D3）：restore 必须与读路径**同一把闸** ────────────────
test('伪造 marker 的超大区间（超过 MAX_SPAN）：restore 409 且零写入、且快速失败', async () => {
  const SID_HUGE = 'session-66666666-7777-4888-9999-aaaaaaaaaaaa'
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-edge', SID_HUGE)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'user/message', { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] }, { surfaceOp: 'append' }),
    ev(3, 'step/end', { turn: 1, step: 1 }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    // 伪造 marker：区间 0..5_000_000（远超 MAX_SPAN），带 provenance（旧实现凭据分支直接放行）
    ev(
      5,
      'system/message',
      { turn: 1, step: 1, opsMarker: 'message-ops/v1', text: '[消息回滚] 伪造', message: { id: 'm', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
      { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 5_000_000 }, sourceEventSeqs: [2] },
    ),
  ]
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 4, id: SID_HUGE, createdAt: 1, cwd: '/tmp/edge', delegationDepth: 0 }, events))
  const before = fs.readFileSync(file)
  const startedCpu = process.cpuUsage()
  const started = Date.now()
  const { ctx } = ctxFor(events)
  await assert.rejects(
    () => opsRestore(ctx, SID_HUGE, 5),
    e => e.status === 409 && /MAX_SPAN|span too large|corrupt/.test(String(e.message)),
  )
  const cpu = process.cpuUsage(startedCpu)
  const cpuMs = (cpu.user + cpu.system) / 1000
  assert.ok(cpuMs < 1000 && Date.now() - started < 5000, `必须快速失败（不得展开百万级区间；CPU ${cpuMs.toFixed(0)}ms）`)
  assert.deepEqual(fs.readFileSync(file), before, '被拒时日志必须逐字节不变')
})

test('伪造 marker 的负/非整数边界：restore 409 且零写入', async () => {
  const SID_BAD = 'session-66666666-7777-4888-9999-bbbbbbbbbbbb'
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-edge', SID_BAD)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'user/message', { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] }, { surfaceOp: 'append' }),
    ev(3, 'step/end', { turn: 1, step: 1 }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(
      5,
      'system/message',
      { turn: 1, step: 1, opsMarker: 'message-ops/v1', text: 'x', message: { id: 'm', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
      { surfaceOp: { op: 'replace', startSeq: -5, endSeq: 2 }, sourceEventSeqs: [2] },
    ),
  ]
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 4, id: SID_BAD, createdAt: 1, cwd: '/tmp/edge', delegationDepth: 0 }, events))
  const before = fs.readFileSync(file)
  const { ctx } = ctxFor(events)
  await assert.rejects(
    () => opsRestore(ctx, SID_BAD, 5),
    e => e.status === 409,
    '负边界必须 409',
  )
  assert.deepEqual(fs.readFileSync(file), before)
})

// ── 0.68.3（极端条件审计 D4）：零进展的重复恢复必须幂等 ─────────────────────
test('同一 upToSeq（早于候选）连发 5 次：1 次 200 + 4 次 409，日志不再膨胀', async () => {
  const SID_Z = 'session-66666666-7777-4888-9999-cccccccccccc'
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-edge', SID_Z)
  fs.mkdirSync(dir, { recursive: true })
  // 造一个遮蔽了「后续轮」的 marker：候选都在 upToSeq 之后 → 本次零重放
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一问' }] }, { surfaceOp: 'append' }),
    ev(3, 'assistant/message', { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'p' }, content: [{ type: 'text', text: '答一' }] } }, { surfaceOp: 'append' }),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(6, 'turn/start', { turn: 2 }),
    ev(7, 'step/start', { turn: 2, step: 1 }),
    ev(8, 'user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第二问' }] }, { surfaceOp: 'append' }),
    ev(9, 'assistant/message', { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'p' }, content: [{ type: 'text', text: '答二' }] } }, { surfaceOp: 'append' }),
    ev(10, 'step/end', { turn: 2, step: 1 }),
    ev(11, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    // marker 遮蔽 seq 2..9（两轮）
    ev(
      12,
      'system/message',
      { turn: 2, step: 1, opsMarker: 'message-ops/v1', text: '[消息回滚] 已回滚', message: { id: 'm', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
      { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 9 }, sourceEventSeqs: [2, 3, 8, 9] },
    ),
  ]
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 4, id: SID_Z, createdAt: 1, cwd: '/tmp/edge', delegationDepth: 0 }, events))
  const { ctx } = ctxFor(events)
  // upToSeq = 1：早于所有候选 → 本次零重放（有意写一条空进度 notice）
  const first = await opsRestore(ctx, SID_Z, 12, 1)
  assert.equal(first.ok, true)
  assert.equal(first.restoredCount, 0, '本次确实零重放')
  const sizeAfterFirst = fs.statSync(file).size
  for (let i = 0; i < 4; i++) {
    await assert.rejects(
      () => opsRestore(ctx, SID_Z, 12, 1),
      e => e.status === 409,
      '第 ' + (i + 2) + ' 次重复必须 409（不得再写事件）',
    )
  }
  assert.equal(fs.statSync(file).size, sizeAfterFirst, '重复请求不得让日志膨胀')
})
