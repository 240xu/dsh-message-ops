/**
 * 0.32.0 · 服务端审计修复的行为锁。
 *
 * 来源：srv-audit 子代理用 0.2.2-rc.5 的真实语料 + 官方校验闸跑出来的边界：
 *  - 宿主自己也写 replace 事件（compaction checkpoint / 系统提示改写 / tool 改写），
 *    只按「有 replace op」判定会把压缩前整段历史当回撤标记恢复出去；
 *  - live 合成窗口在 maintenance phase 写完无法推进 lastTurn → 下一轮重号 → 整份日志拒读；
 *  - 恢复副本（replayedFrom）不能作为下一轮恢复候选；
 *  - 已恢复完毕的 marker 再恢复会写一条内容不实的停用说明；
 *  - 尾部半帧不该让所有读路由 500（宿主当作未提交丢弃）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-serverfix-')

const { encodeSessionFile, readSessionFile } = await import('../src/session-file.js')
const { planRestore, isOwnMarkerEvent, planRevertFromEvents, planDeleteFromEvents, livePhaseError } = await import('../src/ops-core.js')
const { _internals } = await import('../src/index.js')

const ev = (seq, type, data, extra) => ({ type, seq, time: 1000 + seq, data, ...(extra || {}) })
const sysText = text => [{ type: 'text', text }]

/** 我们的回撤 marker（自有文案 + system-prompt source + replace op）。 */
function ownMarker(seq, start, end, shadowed) {
  return ev(
    seq,
    'system/message',
    { turn: 1, step: 1, message: { id: 'm' + seq, role: 'system', source: { kind: 'system-prompt' }, content: sysText('[消息回滚] 已回滚到 seq ' + start) } },
    { sourceEventSeqs: shadowed, surfaceOp: { op: 'replace', startSeq: start, endSeq: end } },
  )
}

/** 宿主的 compaction checkpoint：user/message + replace op（不是我们的 marker）。 */
function compactionCheckpoint(seq, start, end, shadowed) {
  return ev(
    seq,
    'user/message',
    { id: 'ck' + seq, role: 'user', source: { kind: 'user' }, content: sysText('已压缩：早前对话摘要') },
    { sourceEventSeqs: shadowed, surfaceOp: { op: 'replace', startSeq: start, endSeq: end } },
  )
}

test('外来 replace（compaction checkpoint）不是我们的 marker：restore/revert/delete 都拒绝', () => {
  const base = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'system/message', { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: sysText('sys') } }, { surfaceOp: 'append' }),
    ev(2, 'user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: sysText('第一问') }, { surfaceOp: 'append' }),
    ev(3, 'assistant/message', { turn: 1, step: 1, message: { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: sysText('第一答') } }, { surfaceOp: 'append' }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const ck = compactionCheckpoint(5, 2, 3, [2, 3])
  const events = [...base, ck]
  assert.equal(isOwnMarkerEvent(ck), false, 'compaction checkpoint 不能被认成自有 marker')
  assert.throws(() => planRestore(events, 5), err => err.status === 409 && /not a message-ops revert marker/.test(err.message))
  assert.throws(() => planRevertFromEvents(events, 5), err => err.status === 409 && /host surface rewrite/.test(err.message))
  assert.throws(() => planDeleteFromEvents(events, 5), err => err.status === 409 && /host surface rewrite/.test(err.message))
})

test('自有 marker（system-prompt + [消息回滚]）仍被接受（新闸不误伤）', () => {
  const base = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'system/message', { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: sysText('sys') } }, { surfaceOp: 'append' }),
    ev(2, 'user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: sysText('第一问') }, { surfaceOp: 'append' }),
    ev(3, 'assistant/message', { turn: 1, step: 1, message: { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: sysText('第一答') } }, { surfaceOp: 'append' }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const mk = ownMarker(5, 2, 3, [2, 3])
  assert.equal(isOwnMarkerEvent(mk), true)
  const plan = planRestore([...base, mk], 5)
  assert.equal(plan.startSeq, 2)
  assert.ok(plan.replayable.length >= 1, '正常 marker 必须有可重放消息')
})

test('livePhaseError：maintenance/running 拒绝，idle 与无 agent 放行', () => {
  const mk = kind => ({ get: () => ({ phase: kind ? { kind, lastTurn: 3 } : undefined }) })
  assert.equal(livePhaseError({ agents: mk('idle') }, { id: 's1' }), null)
  assert.equal(livePhaseError({ agents: mk(undefined) }, { id: 's1' }), null, '没有 phase 信息时不拦')
  assert.equal(livePhaseError({ agents: { get: () => null } }, { id: 's1' }), null, '宿主没跑这个会话')
  const err = livePhaseError({ agents: mk('maintenance') }, { id: 's1' })
  assert.ok(err && err.status === 409 && /maintenance/.test(err.message), 'maintenance 必须拒绝（否则合成 turn 重号）')
})

test('已恢复完毕的 marker 再恢复 → 409，不再写「区间无可重放」的假说明', async () => {
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'p', 'session-11111111-2222-3333-4444-555555555555')
  fs.mkdirSync(dir, { recursive: true })
  const sid = 'session-11111111-2222-3333-4444-555555555555'
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'system/message', { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: sysText('sys') } }, { surfaceOp: 'append' }),
    ev(2, 'user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: sysText('第一问') }, { surfaceOp: 'append' }),
    ev(3, 'assistant/message', { turn: 1, step: 1, message: { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: sysText('第一答') } }, { surfaceOp: 'append' }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ownMarker(5, 2, 3, [2, 3]),
  ]
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/srvfix', delegationDepth: 0 }, events))
  const ctx = { get: () => undefined }
  const first = await _internals.opsRestore(ctx, sid, 5)
  assert.equal(first.ok, true)
  assert.ok(first.restoredCount >= 1)
  await assert.rejects(() => _internals.opsRestore(ctx, sid, 5), err => /already been restored/.test(String(err.message)) || err.status === 409)
})

test('尾部撕裂帧：读取时丢弃最后一帧而不是整份 500', () => {
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'p', 'torn')
  fs.mkdirSync(dir, { recursive: true })
  const header = { type: 'session', version: 4, id: 'torn', createdAt: 1, cwd: '/tmp/torn', delegationDepth: 0 }
  const good = [ev(0, 'turn/start', { turn: 1 }), ev(1, 'turn/end', { turn: 1, reason: { kind: 'completed' } })]
  const p = path.join(dir, 'torn.v4.jsonl.zstd')
  fs.writeFileSync(p, encodeSessionFile(header, good))
  const before = fs.statSync(p).size
  // 截掉最后 5 字节 → 尾部半帧
  fs.truncateSync(p, before - 5)
  const { header: h, events } = readSessionFile(p)
  assert.equal(h.id, 'torn')
  assert.ok(Array.isArray(events), '必须仍能读（宿主把撕裂尾部当未提交）')
})

test('重放多条助手回答：每条单独占一个 step（否则 UI 只显示最后一条）', async () => {
  const { applyRestore } = await import('./_legacy-apply-restore.js')
  const appended = []
  const session = { append: (type, data) => { appended.push({ type, data }); return { seq: appended.length - 1 } } }
  const plan = {
    restoreSeq: 9,
    startSeq: 3,
    endSeq: 6,
    skipped: 0,
    turnStep: { turn: 2, step: 1 },
    replayable: [
      { type: 'user/message', seq: 3, role: 'user', text: '问一', source: { kind: 'user' } },
      { type: 'assistant/message', seq: 4, role: 'assistant', text: '答一', source: { kind: 'model', provider: 'p', model: 'm' } },
      { type: 'user/message', seq: 5, role: 'user', text: '问二', source: { kind: 'user' } },
      { type: 'assistant/message', seq: 6, role: 'assistant', text: '答二', source: { kind: 'model', provider: 'p', model: 'm' } },
    ],
  }
  const out = applyRestore(session, plan)
  const assistants = appended.filter(e => e.type === 'assistant/message')
  assert.equal(assistants.length, 2)
  assert.equal(assistants[0].data.step, 1, '第一条助手用窗口的 step')
  assert.equal(assistants[1].data.step, 2, '第二条助手必须换一个 step（宿主 UI 以 turn:step 作消息 id）')
  const between = appended.findIndex(e => e.type === 'step/end')
  assert.ok(between > 0, '推进 step 前必须先关闭当前 step')
  assert.equal(appended[between + 1].type, 'step/start')
  assert.equal(plan.finalStep, 2, '调用方据此闭合最后一个 step')
  assert.equal(out.restoredCount, 4)
})
