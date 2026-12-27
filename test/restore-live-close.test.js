/**
 * 0.29.x · live 恢复的**窗口闭合只写一次**（真执行锁）。
 *
 * 背景：opsCommit 在 0.11.3 修过同型 P0 —— postamble 同时写在成功路径和 catch 里，
 * 成功路径自身抛错时 catch 再写一遍 → 日志变成 `step/end, turn/end, step/end, turn/end`，
 * 宿主读盘判 `step/end does not match an open turn and step`，整份会话 corrupt
 * （实测 session-5b49db5b seq 806-809）。opsRestore 当时**没修**。
 *
 * 本文件直接调 `_internals.opsRestore`（真实签名），只伪造 ctx 上的 sessions/agents
 * 与 session.append —— 与前一轮 marker-guard-live.test.js 同一手法。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// ⚠️ 必须在 import src/index.js 之前设 DSH_HOME（findSessionDirs 按它定位日志）。
process.env.DSH_HOME = makeTempDir('dsh-msgops-restore-close-')

const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')

const opsRestore = _internals.opsRestore
const SID = 'session-11111111-2222-3333-4444-555555555555'
const TURN = 2 // 合成窗口的 turn 号（turn 1 已闭合 → 规划器取 2）
const MARKER = 7

/** turn 1 闭合 + 一条遮蔽 [3,4] 的 marker；surface 只剩 [2,7]。 */
function fixtureEvents() {
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  return [
    ev(0, 'turn/start', { turn: 1, reason: { kind: 'user' } }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
    ev(3, 'user/message', { content: [{ type: 'text', text: '第一问' }], source: { kind: 'user' }, role: 'user', id: 'u3' }, { surfaceOp: 'append' }),
    ev(4, 'assistant/message', { turn: 1, step: 1, message: { id: 'a4', role: 'assistant', source: { kind: 'model', provider: 'test', model: 'test' }, content: [{ type: 'text', text: '第一答' }] }, stream: [] }, { surfaceOp: 'append' }),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(
      MARKER,
      'system/message',
      {
        turn: 1,
        step: 1,
        message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '[消息回滚] 已回滚到 seq 3 之后的 2 个节点' }] },
      },
      { sourceEventSeqs: [3, 4], surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 } },
    ),
  ]
}

function writeSessionLog(events) {
  const header = { type: 'session', version: 3, id: SID, createdAt: 1, cwd: '/tmp/restore-close', delegationDepth: 0 }
  const logPath = path.join(process.env.DSH_HOME, 'sessions', 'proj-restore', SID, 'session.v3.jsonl.zstd')
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  fs.writeFileSync(logPath, encodeSessionFile(header, events))
}

writeSessionLog(fixtureEvents())

/**
 * 伪造 live ctx。`failOn` 可注入「第 N 次某类型 append 抛错」。
 * @param {{log: Array, nodes: number[], failOn?: (type: string, data: object) => boolean}} opts
 */
function ctxFor({ log, nodes, failOn }) {
  let cursor = 100
  const attempts = []
  const failing = { count: 0 }
  const session = {
    id: SID,
    surface: { nodes },
    log,
    append(type, data) {
      attempts.push({ type, turn: data && data.turn })
      if (failOn && failOn(type, data || {})) {
        failing.count += 1
        throw new Error('engine rejected ' + type + ' #' + failing.count)
      }
      const event = { type, seq: cursor++, time: 1790000005000 + cursor, data }
      log.push(event)
      return { seq: event.seq }
    },
  }
  const sessions = { get: id => (id === SID ? session : undefined), list: () => [session] }
  // 真实宿主 agent 有 phase/setPhase；对齐成功才说明「合成 turn 不会重号」。
  const agent = { status: 'idle', phase: { kind: 'idle', lastTurn: 1 }, setPhase: next => { agent.phase = next } }
  const agents = { get: () => agent }
  const ctx = { sessions, agents, get: n => (n === 'sessions' ? sessions : n === 'agents' ? agents : undefined) }
  return { ctx, session, attempts, failing }
}

const kindCount = (attempts, type, turn) => attempts.filter(a => a.type === type && a.turn === turn).length
const logKindCount = (log, type, turn) => log.filter(e => e.type === type && e.data && e.data.turn === turn).length

test('① 成功路径：窗口只闭合一次（step/end + turn/end 各一条）', async () => {
  const events = fixtureEvents()
  const { ctx, attempts, session } = ctxFor({ log: events, nodes: [2, MARKER] })
  const out = await opsRestore(ctx, SID, MARKER)
  assert.equal(out.ok, true)
  assert.equal(out.restoredCount, 2, '两条被遮蔽的消息都重放')
  assert.equal('turnAligned' in out, true, 'live 路径独有字段 —— 证明真的走了 session.append 分支')
  assert.equal(kindCount(attempts, 'step/end', TURN), 1, '合成窗口的 step/end 只能写一次')
  assert.equal(kindCount(attempts, 'turn/end', TURN), 1, '合成窗口的 turn/end 只能写一次')
  // 0.34.3：eventSeqs 与磁盘路径同口径 —— 覆盖本次写入的**全部**事件（含窗口开合）。
  assert.equal(out.eventSeqs.length, attempts.length, 'eventSeqs 必须覆盖全部写入事件')
  assert.deepEqual(out.eventSeqs, session.log.slice(session.log.length - attempts.length).map(e => e.seq))
  assert.equal(logKindCount(session.log, 'step/end', TURN), 1)
  assert.equal(logKindCount(session.log, 'turn/end', TURN), 1)
})

test('② 核心写入失败（applyRestore 抛错）：窗口只闭合一次，错误原样上抛', async () => {
  const events = fixtureEvents()
  // 让 applyRestore 里写 notice 的那次 append 抛错 —— 这是旧实现会重复闭合的真实触发点
  const { ctx, attempts } = ctxFor({
    log: events,
    nodes: [2, MARKER],
    failOn: (type, data) => type === 'system/message' && data.restoresSeq != null,
  })
  await assert.rejects(
    () => opsRestore(ctx, SID, MARKER),
    err => {
      assert.match(String(err && err.message), /engine rejected system\/message/, '原始错误必须原样上抛')
      return true
    },
  )
  // 旧实现 catch 里再遍历整段 postamble；新实现只补未写的，且每个事件只尝试一次
  assert.equal(kindCount(attempts, 'step/end', TURN), 1, '窗口闭合只能写一次')
  assert.equal(kindCount(attempts, 'turn/end', TURN), 1, '窗口闭合只能写一次')
})

test('③ postamble 自身被引擎拒：吞掉、不重试、整体仍成功', async () => {
  // 与 opsCommit 的 closeWindow 同语义：postamble 失败不能把已经成功的恢复变成错误，
  // 但也绝不允许重写（重复的 step/end = 整份日志 corrupt）。
  const events = fixtureEvents()
  let thrown = false
  const { ctx, attempts, session } = ctxFor({
    log: events,
    nodes: [2, MARKER],
    failOn: (type, data) => {
      if (thrown) return false
      if (type === 'turn/end' && data.turn === TURN) {
        thrown = true
        return true
      }
      return false
    },
  })
  const out = await opsRestore(ctx, SID, MARKER)
  assert.equal(out.ok, true, 'postamble 失败不影响已经落定的恢复')
  assert.equal(kindCount(attempts, 'turn/end', TURN), 1, '失败的 postamble 不得重试')
  assert.equal(kindCount(attempts, 'step/end', TURN), 1)
  assert.equal(logKindCount(session.log, 'turn/end', TURN), 0, '被拒的那条不在日志里（但也没重试）')
})
