/**
 * 0.52.0：会话锁键必须按「两种拼写 = 同一会话」规范化（真执行，不锁源码文本）。
 *
 * 缺陷（上一轮实测）：`withSessionLock` 拿**原始字符串**做键，而客户端常态混用
 * `session-<uuid>` 与裸 uuid。并发请求拼写不同时各拿一把互不相识的锁：
 * restore 与 trash-delete 并发，delete 把日志目录搬走的中途 restore 仍在读盘 →
 * `ENOENT` 500（未观察到数据损坏，但错误码/语义都错）。
 *
 * 契约：
 *  ① 两种拼写并发 restore 同一 marker → 恰好 1 成功 + 1 个 409（不是 500，且不得
 *    双写副本）；
 *  ② 两种拼写并发「restore + trash-delete」→ 串行：不得出现 ENOENT/500，
 *    另一侧要么成功、要么干净的 404/409；
 *  ③ 单拼写行为不变（恢复全部候选，重复请求 409）。
 * 另有一条直接驱动锁入口的确定性用例（改坏规范化必红）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('mops-session-lock-')
const HOME = process.env.DSH_HOME

const { encodeSessionFile, readSessionFileAsync } = await import('../src/session-file.js')
const { withSessionLock } = await import('../src/write-lock.js')
const { restoreProgress } = await import('../src/ops-core.js')
const { _internals } = await import('../src/index.js')
const { deleteSessionToTrash } = await import('../src/session-trash.js')

const BASE = 1790000000000

const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })
const user = (seq, text, turn) =>
  ev(seq, 'user/message', { id: 'u' + seq, role: 'user', turn, source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
const assistant = (seq, text, turn, step = 1) =>
  ev(
    seq,
    'assistant/message',
    {
      turn,
      step,
      stream: [],
      message: { id: 'a' + seq, role: 'assistant', source: { kind: 'model', provider: 'lock', model: 'lock' }, content: [{ type: 'text', text }] },
    },
    { surfaceOp: 'append' },
  )

const header = sid => ({ type: 'session', version: 4, id: sid, createdAt: 1, isSeeded: false, cwd: '/tmp/session-lock', delegationDepth: 0 })

/** 两轮完整对话 + revert marker（遮蔽 3/4/9/10；restore 会重放 4 条）。 */
function twoPendingTurns() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, { surfaceOp: 'append' }),
    user(3, '问一', 1),
    assistant(4, '答一', 1),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(7, 'turn/start', { turn: 2 }),
    ev(8, 'step/start', { turn: 2, step: 1 }),
    user(9, '问二', 2),
    assistant(10, '答二', 2),
    ev(11, 'step/end', { turn: 2, step: 1 }),
    ev(12, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ev(13, 'turn/start', { turn: 3 }),
    ev(14, 'step/start', { turn: 3, step: 1 }),
    ev(
      15,
      'system/message',
      {
        turn: 3,
        step: 1,
        opsMarker: 'message-ops/v1',
        text: '[消息回滚] 已回滚到 seq 3（含）之后的 4 个节点',
        message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      },
      { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 10 }, sourceEventSeqs: [3, 4, 9, 10] },
    ),
    ev(16, 'step/end', { turn: 3, step: 1 }),
    ev(17, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
  ]
}

let seqNo = 0
/** 每个用例独立 session id + project slug（回收站/锁互不影响）。 */
function seed(events, tag) {
  const sid = `session-${String(++seqNo).padStart(8, '0')}-a1b2-4c3d-8e4f-${'f'.repeat(11)}${seqNo % 10}`
  const dir = path.join(HOME, 'sessions', 'proj-' + (tag || 'lock'), sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile(header(sid), events))
  return { sid, logPath }
}

const idleCtx = () => ({ get: () => undefined })

/** 放大规划/写盘之间的竞态窗口（真宿主场景下这个窗口由磁盘 IO 延迟构成）。 */
async function withSlowRead(fn, delay = 40) {
  const orig = fs.promises.readFile
  fs.promises.readFile = async (...args) => {
    await new Promise(r => setTimeout(r, delay))
    return orig.apply(fs.promises, args)
  }
  try {
    return await fn()
  } finally {
    fs.promises.readFile = orig
  }
}

const failureOf = r => (r.status === 'rejected' ? r.reason : null)
const statusOf = err => (err && Number.isInteger(err.status) ? err.status : null)

test('锁入口：两种拼写共用同一把锁（确定性改坏探针）', async () => {
  const order = []
  let release
  const gate = new Promise(r => {
    release = r
  })
  const lockId = 'session-abcdefab-1111-4222-8333-444444444444'
  const bareId = lockId.slice('session-'.length)
  const first = withSessionLock(lockId, async () => {
    order.push('first:start')
    await gate
    order.push('first:end')
  })
  const second = withSessionLock(bareId, async () => {
    order.push('second:start')
  })
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(order, ['first:start'], '裸 uuid 拼写不得绕过 session-<uuid> 持有的锁')
  release()
  await Promise.all([first, second])
  assert.deepEqual(order, ['first:start', 'first:end', 'second:start'], '必须严格串行')
})

test('① 两种拼写并发 restore 同一 marker：恰好一次成功 + 一次 409（无 500/双写）', async () => {
  const { sid, logPath } = seed(twoPendingTurns(), 'race-restore')
  const ctx = idleCtx()
  const bare = sid.slice('session-'.length)
  const settled = await withSlowRead(() => Promise.allSettled([_internals.opsRestore(ctx, sid, 15), _internals.opsRestore(ctx, bare, 15)]))
  const ok = settled.filter(r => r.status === 'fulfilled')
  const failed = settled.filter(r => r.status === 'rejected')
  assert.equal(ok.length, 1, '恰好一个 200: ' + JSON.stringify(settled.map(r => (r.status === 'fulfilled' ? 'ok' : statusOf(r.reason) || String(r.reason)))))
  assert.equal(failed.length, 1, '另一个必须被拒（不得双写副本）')
  assert.equal(statusOf(failureOf(failed[0])), 409, '拒绝方必须是干净的 409，实际: ' + String(failureOf(failed[0]) && failureOf(failed[0]).message))
  const { events: after } = await readSessionFileAsync(logPath)
  assert.equal(after.filter(e => e.data && e.data.restoresSeq === 15).length, 1, '只允许一条记账 notice')
  assert.equal(after.filter(e => e.type === 'user/message' && e.data && e.data.source && e.data.source.replayedFrom).length, 2, '两条用户提问各重放一次')
  assert.equal(restoreProgress(after, 15).complete, true, '恢复完成，marker 不再活跃')
})

test('② 两种拼写并发「restore + trash-delete」：串行，不出现 ENOENT/500', async () => {
  const { sid } = seed(twoPendingTurns(), 'race-trash')
  const ctx = idleCtx()
  const bare = sid.slice('session-'.length)
  // 让 restore 先进入会话锁并在读盘窗口里停住；delete 用另一种拼写紧随其后。
  const settled = await withSlowRead(async () => {
    const restoreP = _internals.opsRestore(ctx, sid, 15)
    await new Promise(r => setTimeout(r, 5))
    const deleteP = deleteSessionToTrash(ctx, bare, '问一')
    return Promise.allSettled([restoreP, deleteP])
  })
  const [restoreResult, deleteResult] = settled
  // 任何一侧失败都只能是干净的业务错误：绝不能是裸 ENOENT / 500
  for (const r of settled) {
    const err = failureOf(r)
    if (!err) continue
    assert.doesNotMatch(String(err.message || err), /ENOENT/, '不得把目录搬移中的裸 ENOENT 抛给 HTTP: ' + String(err.message || err))
    assert.ok(statusOf(err) === 404 || statusOf(err) === 409, '失败必须是干净的 404/409，实际: ' + (statusOf(err) || String(err.message || err)))
  }
  // 规范化后 restore 先拿锁，delete 排在其后 → 两者都应按顺序正常完成
  assert.equal(restoreResult.status, 'fulfilled', 'restore 先拿到会话锁，必须成功: ' + String(failureOf(restoreResult) || ''))
  assert.equal(restoreResult.value.ok, true)
  assert.equal(deleteResult.status, 'fulfilled', 'restore 落盘后 delete 正常搬目录: ' + String(failureOf(deleteResult) || ''))
  assert.equal(deleteResult.value.ok, true)
})

test('③ 单拼写行为不变：恢复全部候选，重复请求 409', async () => {
  const { sid, logPath } = seed(twoPendingTurns(), 'single')
  const ctx = idleCtx()
  const first = await _internals.opsRestore(ctx, sid, 15)
  assert.equal(first.ok, true)
  assert.equal(first.restoredCount, 4)
  assert.deepEqual(first.restoredSourceSeqs, [3, 4, 9, 10])
  await assert.rejects(
    () => _internals.opsRestore(ctx, sid, 15),
    err => err && err.status === 409,
    '单拼写下重复恢复仍必须 409',
  )
  const { events: after } = await readSessionFileAsync(logPath)
  assert.equal(after.filter(e => e.data && e.data.restoresSeq === 15).length, 1, '被拒的重复请求不得追加 notice')
  assert.equal(restoreProgress(after, 15).complete, true)
})

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))
