/**
 * 写入目标护栏（test-quality 补漏）：磁盘路径对「不能被回滚/删除的目标」必须硬拒且零写入。
 *
 * 覆盖两条此前 0 用例的 serve 端分支：
 *   1. `tool/result` 不是消息行（`isSurfaceMessageType` 不含它）。对它 revert/delete 若放行，
 *      会写出一条遮蔽 tool/result 的 replace —— assistant 的 tool-call 失去配对，
 *      下一次模型请求被宿主整份拒绝。live 路径有显式 409（index.js），磁盘路径靠
 *      消息集合过滤（这里锁住「拒绝 + 文件一个字节都不多」）。
 *   2. 恢复重放 assistant 消息时，v4 要求 `source` 必须是原 model source；缺失时
 *      必须 500 且不落盘（旧实现会写出一条无法被宿主加载的副本）。
 *
 * 手法：真写 zstd 会话日志 → 走 `_internals.opsCommit` / `opsRestore` 真执行。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('mops-write-targets-')

const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')

const ctx = { get: () => undefined }
const BASE = 1790000000000

const ev = (seq, type, data, extra) => ({ type, seq, time: BASE + seq, data, ...(extra || {}) })
const user = (seq, text) =>
  ev(seq, 'user/message', { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
const assistant = (seq, text, source) =>
  ev(
    seq,
    'assistant/message',
    {
      turn: 1,
      step: 1,
      stream: [],
      message: { id: 'a' + seq, role: 'assistant', ...(source ? { source } : {}), content: [{ type: 'text', text }] },
    },
    { surfaceOp: 'append' },
  )

/** 写一份真实 v4 会话日志，返回 { sid, log, size() }。 */
function seed(sid, events) {
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-targets', sid)
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(log, encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/targets', delegationDepth: 0 }, events))
  return { sid, log, size: () => fs.statSync(log).size }
}

test('磁盘路径：revert/delete 指向 tool/result → 409，且日志一个字节都不写', async () => {
  const sid = 'session-7a1c0000-0000-4000-8000-000000000001'
  const fx = seed(sid, [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    user(2, '问一'),
    assistant(3, '答一', { kind: 'model', provider: 'p', model: 'm' }),
    ev(4, 'tool/result', { turn: 1, step: 1, callId: 'c1', content: [{ type: 'text', text: '工具输出' }] }, { surfaceOp: 'append' }),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ])
  const before = fx.size()
  for (const mode of ['revert', 'delete']) {
    await assert.rejects(
      () => _internals.opsCommit(ctx, mode, sid, 4),
      err => {
        assert.equal(err.status, 409, `${mode} 指向 tool/result 必须 409（实际 ${err.status}: ${err.message}）`)
        return true
      },
      `${mode} 必须拒绝 tool/result 目标`,
    )
    assert.equal(fx.size(), before, `${mode} 被拒后日志不得有任何写入（大小变化 = 落了半截脚本）`)
  }
  // 对照：同一份日志对真实消息 seq 2 的 revert 必须成功（证明拒绝不是「什么都不能写」）。
  const ok = await _internals.opsCommit(ctx, 'revert', sid, 2)
  assert.equal(ok.ok, true)
  assert.ok(fx.size() > before, '对照 revert 必须真的落盘（否则本用例的 409 是假阳性）')
})

test('磁盘路径：恢复重放缺 model source 的 assistant 消息 → 409 可操作，且日志不变', async () => {
  const sid = 'session-7a1c0000-0000-4000-8000-000000000002'
  const fx = seed(sid, [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    user(2, '被回滚的问题'),
    // v4 的 assistant 消息必须带 model source；这里**故意缺失**，模拟外部损坏的日志。
    assistant(3, '被回滚的回答', null),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    {
      type: 'system/message',
      seq: 6,
      time: BASE + 6,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 },
      sourceEventSeqs: [2, 3],
      data: {
        turn: 1,
        step: 1,
        opsMarker: 'message-ops/v1',
        message: { id: 'm6', role: 'system', content: [] },
        text: '[消息回滚] 已回滚到 seq 2 之后的 2 个节点',
      },
    },
  ])
  const before = fx.size()
  await assert.rejects(
    () => _internals.opsRestore(ctx, sid, 6),
    err => {
      // 0.57.0（error-surface）：500 → 409。
      //  - 这是**日志数据**问题（v4 的 assistant/message 缺 model source），不是内部缺陷；
      //    旧 500 会被脱敏成「internal error (details in the dsh server log)」，用户看不到
      //    为什么恢复不了、也不知道还能怎么办；
      //  - 恢复本身可回退：其它轮次仍可恢复、整段可 discard 停用 —— 409（状态冲突）+
      //    「为什么 + 怎么办」才是这个失败面的正确报告。
      assert.equal(err.status, 409, `缺 model source 的重放必须 409（实际 ${err.status}: ${err.message}）`)
      assert.match(err.message, /cannot replay this assistant message/)
      assert.match(err.message, /discard this revert marker/, '必须给出可回退的下一步')
      return true
    },
    '缺 model source 的 assistant 重放必须拒绝',
  )
  assert.equal(fx.size(), before, '重放被拒后日志不得有任何写入（否则留下无法加载的半截副本）')
})
