/**
 * 宿主校验器契约：edit marker（opsMarker = message-ops/edit/v1）必须通过
 * DSH 宿主的格式层 / 运行时层 / 模型层校验，且 marker 正文仍不得进入 message.content。
 *
 * 宿主由 test/_host.js 探测（DSH_HOST 优先，其次 /opt/dsh-*）；只校验当前宿主，
 * 多宿主由 CI matrix 分别设置 DSH_HOST 各跑一遍。宿主缺失时显式 skip，CI 的
 * host-contract job 断言 skip=0。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { buildMarkerEvent } from '../src/ops-core.js'
import { findHost, loadHostModules, restoreDetachedSession } from './_host.js'

const HOST_INFO = findHost()
const HOST = HOST_INFO.root
const hostSkip =
  HOST && existsSync(`${HOST}/node_modules/@deepseek-ai/dsh-session/lib/index.js`)
    ? false
    : `host checkout not found: ${HOST ?? 'null'} (set DSH_HOST)`

const HEADER = { type: 'session', version: 4, id: 'host-gate-edit', createdAt: 1, isSeeded: false, delegationDepth: 0 }
const TEXT = 'You are a helpful assistant.'

function validate(host, events) {
  for (const row of events) host.assertV4RowAdmission(row, host.KNOWN_SESSION_EVENT_TYPES)
  const restore = host.sessionFormatCatalog.createRestore(HEADER, { recovery: 'strict', validation: 'transformed' })
  for (const row of events) restore.decodeRow(row)
  const artifact = restore.finish()
  host.restoreReleasedV4Artifact(artifact, host.KNOWN_SESSION_EVENT_TYPES)
  for (const event of artifact.events) host.adoptSessionEvent(event)
  const folded = host.foldSurface(artifact.events)
  const session = restoreDetachedSession(host, artifact.header, artifact.events, artifact.inheritedEventCount)
  return { artifact, folded, derived: session.deriveMessages() }
}

function idleBase() {
  return [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
    {
      type: 'system/message',
      seq: 2,
      time: 1002,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: TEXT }] },
      },
    },
    {
      type: 'user/message',
      seq: 3,
      time: 1003,
      surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问题一' }] },
    },
    {
      type: 'assistant/message',
      seq: 4,
      time: 1004,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: {
          id: 'a1',
          role: 'assistant',
          source: { kind: 'model', provider: 'host-gate', model: 'host-gate' },
          content: [{ type: 'text', text: '答一' }],
        },
      },
    },
    { type: 'step/end', seq: 5, time: 1005, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 6, time: 1006, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

/** 在 idleBase 后追加合成 turn 2 的 body（组件自行分配 seq）。 */
function synthetic(body) {
  let seq = 7
  const events = idleBase()
  for (const kind of ['turn/start', 'step/start']) {
    events.push({
      type: kind,
      seq: seq++,
      time: 2000 + seq,
      data: kind === 'turn/start' ? { turn: 2, reason: 'message-ops' } : { turn: 2, step: 1 },
    })
  }
  for (const event of body) events.push({ ...event, seq: seq++, time: 2000 + seq })
  events.push({ type: 'step/end', seq: seq++, time: 2000 + seq, data: { turn: 2, step: 1 } })
  events.push({ type: 'turn/end', seq: seq++, time: 2000 + seq, data: { turn: 2, reason: { kind: 'completed' } } })
  return events
}

function editMarker() {
  return buildMarkerEvent({
    seq: 0,
    time: 0,
    turnStep: { turn: 2, step: 1 },
    text: '[消息编辑] 已编辑 seq 3（含）之后的 2 个节点',
    startSeq: 3,
    endSeq: 4,
    shadowedSeqs: [3, 4],
    opsMarker: 'message-ops/edit/v1',
  })
}

function assertEditMarkerPasses(host) {
  const built = editMarker()
  assert.equal(built.data.opsMarker, 'message-ops/edit/v1')
  assert.equal(built.data.text, '[消息编辑] 已编辑 seq 3（含）之后的 2 个节点')
  assert.deepEqual(built.data.message.content, [], '宿主 P0：正文必须放 data.text，message.content 为空')
  assert.equal(built.data.message.source.kind, 'system-prompt')
  assert.deepEqual(built.sourceEventSeqs, [3, 4])
  assert.deepEqual(built.surfaceOp, { op: 'replace', startSeq: 3, endSeq: 4 })

  const events = synthetic([built])
  const { folded, artifact, derived } = validate(host, events)
  assert.ok(folded.nodes.includes(9), 'edit marker 必须是存活 surface 节点')
  assert.equal(folded.nodes.includes(3), false, '被 edit 遮蔽的 user 节点必须离开 surface')
  assert.equal(folded.nodes.includes(4), false, '被 edit 遮蔽的 assistant 节点必须离开 surface')
  const persisted = artifact.events.find(e => e.seq === 9)
  assert.deepEqual(persisted.sourceEventSeqs, [3, 4])
  assert.equal(persisted.data.opsMarker, 'message-ops/edit/v1')
  assert.equal(persisted.data.text, '[消息编辑] 已编辑 seq 3（含）之后的 2 个节点')
  assert.deepEqual(persisted.data.message.content, [])

  // 空 content 的 edit marker 不得进入模型历史（与回撤 marker 同口径）
  const baseDerived = validate(host, idleBase()).derived
  assert.equal(JSON.stringify(derived).includes('[消息编辑]'), false, 'edit marker 文案不得进入模型历史')
  assert.equal(
    derived.length,
    baseDerived.length - 2,
    '被 edit 遮蔽的 user/assistant 离开模型历史，marker 自身不得作为系统提示进入 deriveMessages',
  )

  // 反向对照：受保护 system 头被多节点遮蔽必须仍被宿主拒绝（证明该测试确实走了宿主规则）
  const bad = buildMarkerEvent({
    seq: 0,
    time: 0,
    turnStep: { turn: 2, step: 1 },
    text: '[消息编辑] 坏目标',
    startSeq: 2,
    endSeq: 4,
    shadowedSeqs: [2, 3, 4],
    opsMarker: 'message-ops/edit/v1',
  })
  assert.throws(() => validate(host, synthetic([bad])), /protected system head/)
}

test('host gate: edit marker 通过当前宿主 0.3+ 格式/运行时/模型三层校验', { skip: hostSkip }, async () => {
  const host = await loadHostModules(HOST)
  assertEditMarkerPasses(host)
})
