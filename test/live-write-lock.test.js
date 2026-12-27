/**
 * 0.40.1（srv-audit D4）：live 写分支与磁盘分支共用同一 per-logPath 串行队列。
 *
 * 旧实现 live 无锁；当`sessionLogOf(session)` 拿不到事件本体时，规划会 `await`
 * 读盘 —— 两个并发 restore 都基于同一份快照规划，各写一遍 notice+重放
 * （实测：2 次 200 + 2 份副本）。
 *
 * 做法：假 live 面（无 .log）+ 慢速读盘 + 并发两个 opsRestore，断言：
 * 第二个请求在第一个落盘后被重新规划（不 200 双写），或直接 409。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('mops-live-lock-')
const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')

const SID = 'session-aa11bb22-cc33-4d44-8e55-ff6677889900'
const MARKER = 20

function writeLog() {
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-live-lock', SID)
  fs.mkdirSync(dir, { recursive: true })
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问题一' }] }, { surfaceOp: 'append' }),
    ev(3, 'assistant/message', { turn: 1, step: 1, message: { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '回答一' }] } }, { surfaceOp: 'append' }),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(6, 'turn/start', { turn: 2, reason: 'message-ops' }),
    ev(7, 'step/start', { turn: 2, step: 1 }),
    ev(
      MARKER,
      'system/message',
      { turn: 2, step: 1, opsMarker: 'message-ops/v1', text: '[消息回滚]', message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
      { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [2, 3] },
    ),
    ev(21, 'step/end', { turn: 2, step: 1 }),
    ev(22, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/live-lock', delegationDepth: 0 }, events))
  return path.join(dir, 'session.v4.jsonl.zstd')
}

/** live 面：有 surface + append，但**没有** .log（拿不到事件本体 → 规划回退读盘）。 */
function fakeLiveFace(logPath) {
  const appended = []
  let seq = 500
  const face = {
    id: SID,
    surface: { nodes: [{ seq: 2 }, { seq: 3 }, { seq: MARKER }] },
    appended,
    append(type, data, opts) {
      // 模拟宿主落盘批窗：写事件 + 同步追加到磁盘（用真实 diskAppend 路径容易绕过锁，
      // 这里直接给事件打上 seq，不落盘 —— 只要断言「只写一份」即可）
      const event = { type, seq: seq++, time: 9000 + seq, data, ...(opts && opts.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}) }
      appended.push(event)
      return event
    },
  }
  void logPath
  return face
}

test('并发 restore（live 无内存日志、规划回退读盘）：只允许写一份副本', async () => {
  const logPath = writeLog()
  let reads = 0
  const origRead = fs.promises.readFile
  // 慢速读盘：放大「规划 → 写」之间的竞态窗口
  fs.promises.readFile = async (...args) => {
    reads += 1
    await new Promise(r => setTimeout(r, 25))
    return origRead.apply(fs.promises, args)
  }
  const agents = { get: () => ({ status: 'idle', phase: { kind: 'idle', lastTurn: 5 }, setPhase: () => {} }) }
  const sessions = { get: () => fakeLiveFace(logPath), flush: async () => {} }
  const ctx = { get: n => undefined, inject: (deps, fn) => fn({ agents, sessions }), on: () => () => {} }
  _internals.captureServices(ctx)
  try {
    const results = await Promise.allSettled([_internals.opsRestore(ctx, SID, MARKER), _internals.opsRestore(ctx, SID, MARKER)])
    const ok = results.filter(r => r.status === 'fulfilled' && r.value && r.value.ok === true)
    const rejected = results.filter(r => r.status === 'rejected')
    // 串行化后第二个请求会看到「已全部恢复」→ 409；关键断言是**不能两个都 200**
    assert.ok(!(ok.length === 2 && rejected.length === 0), '不得两个并发请求都成功（双写副本）')
    assert.equal(ok.length, 1, '恰好一个成功')
    assert.ok(reads >= 2, '两个请求都经历了规划读盘（证明竞态窗口真实存在）')
  } finally {
    fs.promises.readFile = origRead
  }
})
