/**
 * 用安装版宿主校验器（默认 /opt/dsh-0222）替代 sessionfix 夹具的官方闸契约。
 *
 * 三层口径：
 *   1. 格式层  assertV4RowAdmission + sessionFormatCatalog.restore + restoreReleasedV4Artifact
 *   2. 运行时层 adoptSessionEvent + foldSurface + Session.fromRestore
 *   3. 模型层  deriveMessages（模型实际收到的历史）
 *
 * 另锁 0.33.0 的 P0：marker/notice 正文必须 `content: []` + `data.text`，
 * 否则宿主 SystemPromptProjection 会把正文当系统提示（追加重复 prompt / 改写成空）。
 * 宿主缺失时整文件跳过（不硬红 CI）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { buildMarkerEvent, buildRestoreNoticeEvent, buildReplayEvent } from '../src/ops-core.js'
import { findHost } from './_host.js'

const HOST_INFO = findHost()
const HOST = HOST_INFO.root ?? (process.env.DSH_HOST || '/opt/dsh-0222')
const HOST_PRESENT = existsSync(`${HOST}/node_modules/@deepseek-ai/dsh-session/lib/index.js`)
const hostSkip = HOST_PRESENT ? false : `host checkout not found: ${HOST} (set DSH_HOST)`

const load = rel => import(pathToFileURL(`${HOST}/node_modules/@deepseek-ai/${rel}`).href)
let sessionFormatCatalog, restoreReleasedV4Artifact, assertV4RowAdmission
let KNOWN_SESSION_EVENT_TYPES, adoptSessionEvent, foldSurface, Session
if (HOST_PRESENT) {
  ;({ sessionFormatCatalog } = await load('dsh-session-format-catalog/lib/index.js'))
  ;({ restoreReleasedV4Artifact, assertV4RowAdmission } = await load('dsh-session-format-v3-to-v4/lib/index.js'))
  ;({ KNOWN_SESSION_EVENT_TYPES, adoptSessionEvent, foldSurface, Session } = await load('dsh-session/lib/index.js'))
}

const HEADER = { type: 'session', version: 4, id: 'host-gate', createdAt: 1, isSeeded: false, delegationDepth: 0 }
const TEXT = 'You are a helpful assistant.'

function validate(events) {
  for (const row of events) assertV4RowAdmission(row, KNOWN_SESSION_EVENT_TYPES)
  const restore = sessionFormatCatalog.createRestore(HEADER, { recovery: 'strict', validation: 'transformed' })
  for (const row of events) restore.decodeRow(row)
  const artifact = restore.finish()
  restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES)
  for (const event of artifact.events) adoptSessionEvent(event)
  const folded = foldSurface(artifact.events)
  const session = Session.fromRestore(artifact.header.id, artifact.events, artifact.header, artifact.inheritedEventCount, 'detached')
  return { artifact, folded, session, derived: session.deriveMessages() }
}

let n = 0
const msgId = () => `m-${++n}`
const sys = (seq, text) => ({
  type: 'system/message',
  seq,
  time: 1000 + seq,
  data: { turn: 1, step: 1, message: { id: msgId(), role: 'system', source: { kind: 'system-prompt' }, content: text === '' ? [] : [{ type: 'text', text }] } },
  surfaceOp: 'append',
})
const user = (seq, text = `question ${seq}`) => ({
  type: 'user/message',
  seq,
  time: 1000 + seq,
  data: { id: msgId(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  surfaceOp: 'append',
})
const assistant = (seq, text = `answer ${seq}`, turn = 1, step = 1) => ({
  type: 'assistant/message',
  seq,
  time: 1000 + seq,
  data: { turn, step, stream: [], message: { id: msgId(), role: 'assistant', source: { kind: 'model', provider: 'host-gate', model: 'host-gate' }, content: [{ type: 'text', text }] } },
  surfaceOp: 'append',
})

function idleBase() {
  return [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
    sys(2, TEXT),
    user(3),
    assistant(4, 'answer', 1, 1),
    { type: 'step/end', seq: 5, time: 1005, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 6, time: 1006, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

/** 在 idleBase 之后追加合成 turn 2 的 body（组件自行分配 seq）。 */
function synthetic(body, endStep = 1) {
  let seq = 7
  const events = idleBase()
  for (const kind of ['turn/start', 'step/start']) {
    events.push({ type: kind, seq: seq++, time: 2000 + seq, data: kind === 'turn/start' ? { turn: 2, reason: 'message-ops' } : { turn: 2, step: 1 } })
  }
  for (const event of body) events.push({ ...event, seq: seq++, time: 2000 + seq })
  events.push({ type: 'step/end', seq: seq++, time: 2000 + seq, data: { turn: 2, step: endStep } })
  events.push({ type: 'turn/end', seq: seq++, time: 2000 + seq, data: { turn: 2, reason: { kind: 'completed' } } })
  return events
}

const marker = (startSeq, endSeq, shadowedSeqs, text = '[消息回滚] 测试') =>
  buildMarkerEvent({ seq: 0, time: 0, turnStep: { turn: 2, step: 1 }, text, startSeq, endSeq, shadowedSeqs })
const notice = (text, restoreSeq = 9, restoredSourceSeqs = [3, 4]) =>
  buildRestoreNoticeEvent({ seq: 0, time: 0, turnStep: { turn: 2, step: 1 }, text, restoreSeq, restoredSourceSeqs })

test('host gate: 多节点 revert marker 通过格式/运行时/模型三层', { skip: hostSkip }, () => {
  const events = synthetic([marker(3, 4, [3, 4])])
  const { folded, artifact } = validate(events)
  assert.ok(folded.nodes.includes(9), 'marker 必须是存活 surface 节点')
  assert.deepEqual(artifact.events.find(e => e.seq === 9).sourceEventSeqs, [3, 4])
})

test('host gate: 单节点 delete marker 通过', { skip: hostSkip }, () => {
  const { folded } = validate(synthetic([marker(3, 3, [3], '[消息删除] 测试')]))
  assert.ok(folded.nodes.includes(9))
})

test('host gate: 多节点遮蔽受保护 system 头必须被拒', { skip: hostSkip }, () => {
  assert.throws(() => validate(synthetic([marker(2, 4, [2, 3, 4])])), /protected system head/)
})

test('host gate: marker/notice 正文不得进 content（0.33.0 P0 锁）', { skip: hostSkip }, () => {
  const builtMarker = marker(3, 4, [3, 4])
  const builtNotice = notice('[消息恢复] 测试')
  assert.deepEqual(builtMarker.data.message.content, [], 'marker 正文必须放 data.text')
  assert.deepEqual(builtNotice.data.message.content, [], 'notice 正文必须放 data.text')
  assert.equal(builtMarker.data.text, '[消息回滚] 测试')
  assert.equal(builtMarker.data.opsMarker, 'message-ops/v1')
  // 空 content 的 system 消息不会被 deriveMessages 当作系统提示内容
  const base = validate(idleBase()).derived.length
  const { derived } = validate(synthetic([builtNotice]))
  assert.equal(derived.length, base, 'empty content 的 notice 不得进入模型历史')
})

test('host gate: restore（notice + 多 assistant 独占 step）通过两层闸且 UI key 不折叠', { skip: hostSkip }, () => {
  const body = [notice('[消息恢复] 测试')]
  body.push(buildReplayEvent({ seq: 0, time: 0, item: { type: 'user/message', id: msgId(), text: 'replayed question', source: { kind: 'user' } }, turnStep: { turn: 2, step: 1 } }))
  body.push({ type: 'step/end', data: { turn: 2, step: 1 } })
  body.push({ type: 'step/start', data: { turn: 2, step: 2 } })
  body.push(buildReplayEvent({ seq: 0, time: 0, item: { type: 'assistant/message', id: msgId(), text: 'replayed answer 1', source: { kind: 'model', provider: 'host-gate', model: 'host-gate' } }, turnStep: { turn: 2, step: 2 } }))
  body.push({ type: 'step/end', data: { turn: 2, step: 2 } })
  body.push({ type: 'step/start', data: { turn: 2, step: 3 } })
  body.push(buildReplayEvent({ seq: 0, time: 0, item: { type: 'assistant/message', id: msgId(), text: 'replayed answer 2', source: { kind: 'model', provider: 'host-gate', model: 'host-gate' } }, turnStep: { turn: 2, step: 3 } }))
  const { artifact, derived } = validate(synthetic(body, 3))
  const keys = artifact.events
    .filter(e => e.type === 'assistant/message' && String(e.data.message.content[0]?.text || '').startsWith('replayed answer'))
    .map(e => `${e.data.turn}:${e.data.step}`)
  assert.equal(new Set(keys).size, keys.length, '每条重放助手必须独占 step')
  assert.equal(derived.filter(m => m.role === 'assistant' && String(m.content[0]?.text || '').startsWith('replayed answer')).length, 2)
})
