/**
 * 0.80.8 服务端 fuzz 回归：增量日志索引与增量派生的边界分歧。
 *
 * 1. 索引版 revert 规划曾允许 `tool/result` 当目标（全量版只接受 4 种消息类型），
 *    且 edit marker 的拒绝文案被当成 revert/delete marker。
 * 2. 增量派生在旧 marker 的正向数值回退区间覆盖「未来」seq 时，后续批次新追加的
 *    可重放消息不会进入旧 marker 的 pendingTurns（全量派生会算进去）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-fuzz-server-')

const { _internals } = await import('../src/index.js')
const { applyDerivedBatch, derivedTextsOf } = await import('../src/derived-incremental.js')
const core = await import('../src/ops-core.js')
const { buildEntry, planDeleteFromIndex, planRevertFromIndex } = await import('../src/log-index-cache.js')

const HEADER = {
  type: 'session',
  version: 4,
  id: 'session-f0f0f0f0-1111-4222-8333-444444444444',
  createdAt: 1234,
}
const STAT = { dev: 1, ino: 1, size: 1024, mtimeMs: 1 }

function indexOf(events) {
  const entry = buildEntry({ stat: STAT, header: HEADER, events, window: null })
  assert.ok(entry, 'index entry should be built')
  return entry
}

function rejectOf(fn) {
  try {
    const plan = fn()
    return { ok: true, plan }
  } catch (error) {
    return { ok: false, status: error.status, message: error.message }
  }
}

test('索引版与全量版在 tool/result 目标上同判：revert 必须 409 拒绝', () => {
  const events = [
    {
      type: 'system/message',
      seq: 0,
      time: 0,
      data: {
        turn: 1,
        step: 1,
        message: { id: 's0', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] },
      },
    },
    {
      type: 'user/message',
      seq: 1,
      time: 1,
      data: { turn: 1, step: 1, id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
    },
    {
      type: 'tool/result',
      seq: 2,
      time: 2,
      data: { turn: 1, step: 1, callId: 'c', content: [{ type: 'text', text: 'res' }] },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 3,
      data: {
        turn: 1,
        step: 1,
        message: { id: 'a3', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'yo' }] },
      },
    },
  ]
  const entry = indexOf(events)
  const viaEvents = rejectOf(() => core.planRevertFromEvents(events, 2))
  const viaIndex = rejectOf(() => planRevertFromIndex(entry, 2))
  assert.equal(viaEvents.ok, false)
  assert.equal(viaEvents.status, 409)
  assert.deepEqual(viaIndex, viaEvents)
})

test('索引版与全量版对 edit marker 的拒绝文案一致（revert 与 delete）', () => {
  const events = [
    {
      type: 'system/message',
      seq: 0,
      time: 0,
      data: {
        turn: 1,
        step: 1,
        message: { id: 's0', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] },
      },
    },
    {
      type: 'user/message',
      seq: 1,
      time: 1,
      data: { turn: 1, step: 1, id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
    },
    {
      type: 'system/message',
      seq: 2,
      time: 2,
      data: {
        turn: 1,
        step: 1,
        message: { id: 'e2', role: 'system', source: { kind: 'system-prompt' }, content: [] },
        text: '[消息编辑] edited',
        opsMarker: 'message-ops/edit/v1',
      },
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
      sourceEventSeqs: [1],
    },
  ]
  const entry = indexOf(events)
  const revertEvents = rejectOf(() => core.planRevertFromEvents(events, 2))
  const revertIndex = rejectOf(() => planRevertFromIndex(entry, 2))
  assert.deepEqual(revertIndex, revertEvents)
  const deleteEvents = rejectOf(() => core.planDeleteFromEvents(events, 2))
  const deleteIndex = rejectOf(() => planDeleteFromIndex(entry, 2))
  assert.deepEqual(deleteIndex, deleteEvents)
})

test('增量派生：旧 marker 的数值回退区间覆盖未来 seq 时，新批次可重放消息进入 pendingTurns', () => {
  const marker = {
    type: 'system/message',
    seq: 1,
    time: 101,
    data: {
      turn: 1,
      step: 1,
      message: { id: 'm1', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      text: '[消息回滚] x',
      opsMarker: 'message-ops/v1',
    },
    surfaceOp: { op: 'replace', startSeq: 0, endSeq: 10 },
    sourceEventSeqs: [0, 10],
  }
  const user = (seq, text) => ({
    type: 'user/message',
    seq,
    time: 100 + seq,
    data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    surfaceOp: 'append',
  })
  const events = [user(0, 'hello'), marker, user(2, 'future')]
  const full = _internals.deriveFromEvents(HEADER, events)
  const empty = _internals.deriveFromEvents(HEADER, [])
  let texts = _internals.derivedTexts.get(empty)
  const register = (next, map) => _internals.derivedTexts.set(next, map)
  let derived = applyDerivedBatch(empty, events.slice(0, 2), { events: [], texts, register })
  derived = applyDerivedBatch(derived, events.slice(2), { texts: derivedTextsOf(derived), register })
  const fullRow = full.messages.find(m => m.marker === true)
  const incRow = derived.messages.find(m => m.marker === true)
  assert.deepEqual(incRow, fullRow)
})
