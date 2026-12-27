/**
 * 0.33.1 live 失败路径回归（真执行）。
 *
 * 三条都是「日志已经写了合成 turn，但宿主游标没对齐」的变体：
 *   ① commit 在 replace 阶段抛错 → 必须闭合窗口**且**把 lastTurn 推到该 turn，
 *      否则宿主下一轮用旧游标重号，整份日志被关系闸拒绝；
 *   ② restore 在规划阶段就抛错（一个字都没落）→ **不得**推进游标；
 *   ③ flush 返回 rejected promise（fsync EIO / 磁盘满）→ 不能变成
 *      unhandled rejection 打死进程，也不能把已成功的写改成失败。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-live-align-')

const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')

const opsCommit = _internals.opsCommit
const opsRestore = _internals.opsRestore
const SID = 'session-12121212-3434-4565-8787-909090909090'

const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
const userMsg = (seq, text) =>
  ev(seq, 'user/message', { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: 'u' + seq }, { surfaceOp: 'append' })
const asstMsg = (seq, text) =>
  ev(
    seq,
    'assistant/message',
    { turn: 1, step: 1, message: { id: 'a' + seq, role: 'assistant', source: { kind: 'model', provider: 't', model: 't' }, content: [{ type: 'text', text }] }, stream: [] },
    { surfaceOp: 'append' },
  )

/** turn1 闭合；turn2 里有一条自有 marker（遮蔽 3..4）并已闭合。 */
function fixtureEvents() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
    userMsg(3, '第一问'),
    asstMsg(4, '第一答'),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(7, 'turn/start', { turn: 2, reason: 'message-ops' }),
    ev(8, 'step/start', { turn: 2, step: 1 }),
    ev(
      9,
      'system/message',
      {
        turn: 2,
        step: 1,
        opsMarker: 'message-ops/v1',
        text: '[消息回滚] 已回滚到 seq 3 之后的 2 个节点',
        message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      },
      { sourceEventSeqs: [3, 4], surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 } },
    ),
    ev(10, 'step/end', { turn: 2, step: 1 }),
    ev(11, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
}

const LOG_DIR = path.join(process.env.DSH_HOME, 'sessions', 'proj-live', SID)
fs.mkdirSync(LOG_DIR, { recursive: true })
// pickSessionDir / findSessionDirs 只认存在的日志文件（内容由各测试的 live log 决定）。
fs.writeFileSync(
  path.join(LOG_DIR, 'session.v4.jsonl.zstd'),
  encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/live-align', delegationDepth: 0 }, fixtureEvents()),
)

/** 只伪造 opsCommit/opsRestore 真正会碰的服务面。 */
function ctxFor({ log, nodes, failOn, flushError } = {}) {
  let cursor = 200
  const appended = []
  const session = {
    id: SID,
    surface: { nodes },
    log,
    append(type, data, opts) {
      if (failOn && failOn(type, data)) throw new Error('injected engine failure: ' + type)
      const event = { type, seq: cursor++, time: cursor, data, ...(opts && opts.surfaceOp !== undefined ? { surfaceOp: opts.surfaceOp } : {}) }
      appended.push(event)
      if (Array.isArray(this.log)) this.log.push(event)
      return event
    },
  }
  const phases = []
  const agent = {
    status: 'idle',
    phase: { kind: 'idle', lastTurn: 2 },
    setPhase(next) {
      phases.push(next)
      agent.phase = next
    },
  }
  const sessions = {
    get: id => (id === SID ? session : undefined),
    list: () => [session],
    flush: async () => {
      if (flushError) { await Promise.resolve(); throw flushError }
    },
  }
  const agents = { get: id => (id === SID ? agent : undefined) }
  const ctx = { sessions, agents, get: n => (n === 'sessions' ? sessions : n === 'agents' ? agents : undefined) }
  return { ctx, session, appended, phases }
}

test('commit 失败路径：窗口闭合一次且 lastTurn 推进到合成 turn', async () => {
  const events = fixtureEvents()
  const h = ctxFor({ log: events, nodes: [2, 9, 14], failOn: type => type === 'system/message' })
  await assert.rejects(() => opsCommit(h.ctx, 'revert', SID, 14), /injected engine failure/)
  const kinds = h.appended.map(e => e.type)
  assert.deepEqual(kinds, ['turn/start', 'step/start', 'step/end', 'turn/end'], '失败后必须恰好闭合一次（turn3）')
  assert.equal(h.phases.length, 1, '必须推进宿主游标，否则下一轮 turn 重号')
  assert.equal(h.phases[0].lastTurn, 3, 'lastTurn 应等于已写入的合成 turn')
})

test('commit 失败路径：preamble 都没写成时不得推进游标', async () => {
  const events = fixtureEvents()
  const h = ctxFor({ log: events, nodes: [2, 9, 14], failOn: type => type === 'turn/start' })
  await assert.rejects(() => opsCommit(h.ctx, 'revert', SID, 14))
  assert.equal(h.phases.length, 0, '一个字都没落盘就推进游标 = 把游标跳到不存在的 turn')
})

test('restore 规划阶段失败：零 append、不得推进游标', async () => {
  const events = fixtureEvents()
  // 让 marker 已被恢复完毕：在 9 之后追加一条 notice，plan 会判 complete → 409
  events.push(
    ev(12, 'turn/start', { turn: 3, reason: 'message-ops' }),
    ev(13, 'step/start', { turn: 3, step: 1 }),
    ev(14, 'system/message', { turn: 3, step: 1, restoresSeq: 9, restoredSourceSeqs: [3, 4], message: { id: 'n', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, { surfaceOp: 'append' }),
    ev(15, 'step/end', { turn: 3, step: 1 }),
    ev(16, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
  )
  const h = ctxFor({ log: events, nodes: [2, 9] })
  await assert.rejects(() => opsRestore(h.ctx, SID, 9), e => e.status === 409)
  assert.deepEqual(h.appended, [], '规划失败必须零写入')
  assert.equal(h.phases.length, 0, '没开窗口就推进游标会让下一轮 turn 号错位')
})

test('agents 服务缺失：告警但照写（本机 profile 恒缺失，硬拒绝会堵死所有写操作）', async () => {
  const events = fixtureEvents()
  const h = ctxFor({ log: events, nodes: [2, 9, 14] })
  // 去掉 agents 服务（模拟本机 profile / 老宿主）
  h.ctx.get = n => (n === 'sessions' ? h.ctx.sessions : undefined)
  delete h.ctx.agents
  const out = await opsCommit(h.ctx, 'delete', SID, 14)
  assert.equal(out.ok, true, 'agents 缺失不得阻断写路径')
  assert.equal(out.turnAligned, false, '推不动游标要如实报告')
  assert.ok(h.appended.some(e => e.type === 'turn/end'), '合成窗口仍要闭合')
})

test('restore 执行阶段失败：窗口闭合一次且游标推进', async () => {
  const events = fixtureEvents()
  const h = ctxFor({ log: events, nodes: [2, 9], failOn: type => type === 'user/message' })
  await assert.rejects(() => opsRestore(h.ctx, SID, 9))
  const kinds = h.appended.map(e => e.type)
  assert.equal(kinds.filter(k => k === 'turn/end').length, 1, 'turn/end 只能写一次')
  assert.equal(kinds[kinds.length - 1], 'turn/end', '失败后必须把合成窗口闭合')
  assert.equal(h.phases.length, 1, 'preamble 已落盘 → 必须推进游标')
})

test('flush 返回 rejected promise：不产生 unhandled rejection，也不把成功改成失败', async () => {
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const events = fixtureEvents()
    const h = ctxFor({ log: events, nodes: [2, 9, 14], flushError: new Error('injected: disk full') })
    const out = await opsCommit(h.ctx, 'delete', SID, 14)
    assert.equal(out.ok, true, 'flush 失败不回滚已接受的事件')
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(unhandled, [], '不得留下 unhandled rejection（Node 24 会直接退进程）')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
