/**
 * 0.80.4 服务端审计：反向/孤立 replace 的 sourceEventSeqs 凭据口径统一。
 *
 * 隔离目录固定使用 /tmp/iso-srv4-*，不触碰真实宿主/profile/会话。
 * 锁四件事：
 *  1. 端点缺失 + 反向 pair 凭据：fold / hidden / planRestore / restoreProgress /
 *     deriveFromEvents / derived-incremental / log-index merge 逐项一致；
 *  2. 畸形凭据条目与读侧同口径忽略（不再让 /messages 因真实 hidden 已忽略的条目 500）；
 *  3. 正向孤立 marker 的候选集按数值区间（与 hidden 一致），不被凭据缩小/扩大；
 *  4. 单事件展开预算在 fold / planRestore / restoreProgress / hidden 同为 409。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('iso-srv4-unify-')
process.env.DSH_HOME = HOME
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))

const sf = await import('../src/session-file.js')
const core = await import('../src/ops-core.js')
const indexModule = await import('../src/log-index-cache.js')
const { _internals } = await import('../src/index.js')
const { applyDerivedBatch, derivedTextsOf } = await import('../src/derived-incremental.js')

const BASE = 1796000000000
const sorted = iterable => [...iterable].sort((a, b) => a - b)
const HEADER = id => ({ type: 'session', version: 4, id, createdAt: BASE, cwd: '/tmp/iso-srv4', delegationDepth: 0 })

const userMsg = (seq, text) => ({
  type: 'user/message',
  seq,
  time: BASE + seq,
  data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  surfaceOp: 'append',
})
const assistantMsg = (seq, text) => ({
  type: 'assistant/message',
  seq,
  time: BASE + seq,
  data: {
    turn: 1,
    step: 1,
    stream: [],
    message: { id: 'a' + seq, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text }] },
  },
  surfaceOp: 'append',
})
const marker = (seq, startSeq, endSeq, sourceEventSeqs) => ({
  type: 'system/message',
  seq,
  time: BASE + seq,
  data: {
    turn: 2,
    step: 1,
    message: { id: 'm' + seq, role: 'system', source: { kind: 'system' }, content: [] },
    text: '[消息回滚] srv4 凭据',
    opsMarker: 'message-ops/v1',
  },
  surfaceOp: { op: 'replace', startSeq, endSeq },
  ...(sourceEventSeqs !== undefined ? { sourceEventSeqs } : {}),
})

const baseEvents = () => [
  { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
  userMsg(2, 'reverse-pair hidden user'),
  assistantMsg(3, 'reverse-pair hidden assistant'),
  userMsg(4, 'visible tail user'),
  { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
]

const writeLog = (id, events) => {
  const dir = path.join(HOME, 'sessions', 'proj-srv4', id)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, sf.encodeSessionFile(HEADER(id), events))
  return logPath
}

test('反向 pair + 端点缺失：fold / hidden / planRestore / restoreProgress / derived 增量 / log-index 一致', async () => {
  const events = [...baseEvents(), marker(20, 9, 2, [[2, 3]])]
  const attr = sf.computeShadowAttribution(events)
  assert.deepEqual(sorted(attr.shadowed), [2, 3], 'hidden 必须展开 [2,3]')
  assert.deepEqual(sorted(attr.ownShadowed), [2, 3])
  assert.deepEqual(core.diskSurfaceNodes(events), [4, 20], 'fold 必须移除 pair 展开的 2、3（旧实现只消费整数）')
  assert.deepEqual(core.diskVisibleNodes(events), [4, 20], 'visible 节点与 hidden 集一致（marker 自身在 surface 上）')

  const plan = core.planRestore(events, 20)
  assert.deepEqual(plan.replayable.map(i => i.seq), [2, 3])
  const progress = core.restoreProgress(events, 20)
  assert.deepEqual(progress.pendingSeqs, [2, 3])
  assert.equal(progress.candidateCount, 2)

  const id = 'session-9a9a0001-1111-4222-8333-000000000001'
  const derived = _internals.deriveFromEvents(HEADER(id), events)
  assert.deepEqual(derived.ownShadowed, new Set([2, 3]))
  const markerRow = derived.messages.find(m => m.seq === 20)
  assert.deepEqual(markerRow.pendingTurns.map(t => ({ upTo: t.upTo, count: t.count })), [{ upTo: 3, count: 2 }])

  // 增量派生：marker 在批次里，结果必须与全量派生逐字段一致
  const pre = baseEvents()
  const preDerived = _internals.deriveFromEvents(HEADER(id), pre)
  const inc = applyDerivedBatch(preDerived, [marker(20, 9, 2, [[2, 3]])], {
    events: pre,
    texts: _internals.derivedTexts.get(preDerived),
    register: (next, texts) => _internals.derivedTexts.set(next, texts),
  })
  assert.deepEqual(inc, derived, '增量派生与全量派生必须一致')
  assert.deepEqual(derivedTextsOf(inc), _internals.derivedTexts.get(derived))

  // 写路径 log-index：前缀建索引 → 追加宿主反向 pair marker → merge 后的节点表必须与全量折叠一致
  const logPath = writeLog(id, pre)
  assert.equal(
    await indexModule.rememberLogIndex(logPath, { stat: fs.statSync(logPath), header: HEADER(id), events: pre }),
    true,
    '前缀索引应能建立',
  )
  await _internals.diskAppend(logPath, [marker(6, 9, 2, [[2, 3]])])
  const fullEvents = sf.readSessionFile(logPath).events
  const fullNodes = core.diskSurfaceNodes(fullEvents)
  const hit = await indexModule.readFromIndex(logPath, fs.statSync(logPath))
  assert.equal(hit.indexed, true, '追加后索引应增量合并命中')
  assert.deepEqual(hit.index.nodes, fullNodes, 'mergeEntry 的节点表必须与 diskSurfaceNodes 一致')
  assert.deepEqual(fullNodes, [4, 6])
})

test('畸形凭据条目：读侧按可用条目展开（与 hidden 一致），不得整份 /messages 500', () => {
  // 可展开 pair + 畸形条目混用：hidden 只认 [2,3]
  const mixed = [...baseEvents(), marker(20, 9, 2, [[2, 3], [4], [3, 2], 'x', -1, [5, 6, 7]])]
  assert.deepEqual(sorted(sf.computeShadowAttribution(mixed).shadowed), [2, 3])
  assert.deepEqual(core.planRestore(mixed, 20).replayable.map(i => i.seq), [2, 3])
  assert.deepEqual(core.restoreProgress(mixed, 20).pendingSeqs, [2, 3])
  assert.deepEqual(core.diskSurfaceNodes(mixed), [4, 20])

  // 完全畸形的凭据：hidden 视为空，restore 也不得抛 500
  const bad = [...baseEvents(), marker(20, 9, 2, [[2, 3, 4]])]
  assert.deepEqual(sorted(sf.computeShadowAttribution(bad).shadowed), [])
  assert.doesNotThrow(() => core.planRestore(bad, 20))
  assert.deepEqual(core.planRestore(bad, 20).replayable.map(i => i.seq), [])
  assert.doesNotThrow(() => core.restoreProgress(bad, 20))
  assert.deepEqual(core.restoreProgress(bad, 20).pendingSeqs, [])
  assert.deepEqual(core.diskSurfaceNodes(bad), [2, 3, 4, 20])
  assert.doesNotThrow(() => _internals.deriveFromEvents(HEADER('session-9a9a0002-1111-4222-8333-000000000002'), bad))
})

test('正向孤立 marker：restore 候选按数值区间，与 hidden 一致（不被凭据缩小）', () => {
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    userMsg(3, 'forward orphan user three'),
    assistantMsg(4, 'forward orphan assistant four'),
    userMsg(5, 'outside range five'),
    marker(10, 2, 4, [4]),
  ]
  const attr = sf.computeShadowAttribution(events)
  assert.deepEqual(sorted(attr.shadowed), [2, 3, 4])
  const hiddenReplayable = events
    .filter(e => attr.shadowed.has(e.seq) && (e.type === 'user/message' || e.type === 'assistant/message'))
    .map(e => e.seq)
  assert.deepEqual(hiddenReplayable, [3, 4])
  assert.deepEqual(core.diskSurfaceNodes(events), [5, 10], 'fold 数值回退移除 3、4，保留区间外 5')
  assert.deepEqual(core.planRestore(events, 10).replayable.map(i => i.seq), hiddenReplayable, '不得只恢复凭据里的 [4]')
  assert.deepEqual(core.restoreProgress(events, 10).pendingSeqs, hiddenReplayable)

  const id = 'session-9a9a0003-1111-4222-8333-000000000003'
  const pre = events.slice(0, 5)
  const fullDerived = _internals.deriveFromEvents(HEADER(id), events)
  const preDerived = _internals.deriveFromEvents(HEADER(id), pre)
  const inc = applyDerivedBatch(preDerived, [events[5]], {
    events: pre,
    texts: _internals.derivedTexts.get(preDerived),
    register: (next, texts) => _internals.derivedTexts.set(next, texts),
  })
  assert.deepEqual(inc, fullDerived, '增量候选口径必须与全量一致')
  assert.deepEqual(
    fullDerived.messages.find(m => m.seq === 10).pendingTurns.map(t => ({ upTo: t.upTo, count: t.count })),
    [{ upTo: 4, count: 2 }],
  )
})

test('单事件展开预算：fold / hidden / planRestore / restoreProgress 同为 409，重复 pair 不误触', () => {
  const dup = [...baseEvents(), marker(20, 9, 2, Array.from({ length: 5000 }, () => [2, 3]))]
  assert.deepEqual(sorted(sf.computeShadowAttribution(dup).shadowed), [2, 3])
  assert.deepEqual(core.diskSurfaceNodes(dup), [4, 20])
  assert.deepEqual(core.planRestore(dup, 20).replayable.map(i => i.seq), [2, 3])
  assert.deepEqual(core.restoreProgress(dup, 20).pendingSeqs, [2, 3])

  const huge = [...baseEvents(), marker(20, 9, 2, [[0, 600_000], [0, 600_001]])]
  const isBudget = err => err instanceof sf.OpsError && err.status === 409 && /expansion budget/i.test(err.message)
  assert.throws(() => sf.computeShadowAttribution(huge), isBudget, 'hidden')
  assert.throws(() => core.diskSurfaceNodes(huge), isBudget, 'fold')
  assert.throws(() => core.planRestore(huge, 20), isBudget, 'planRestore')
  assert.throws(() => core.restoreProgress(huge, 20), isBudget, 'restoreProgress')
})

test('工具 search：derive-degraded 必须提示结果不完整（不得只对 log-too-large 提示）', async () => {
  const { createMessageOpsTool } = await import('../src/index.js')
  let spec
  createMessageOpsTool({
    defineTool: d => (spec = d),
    ctx: { get: () => undefined },
    authorizeTarget: async () => {},
    ops: {
      search: async () => ({
        ok: true,
        total: 1,
        results: [{ seq: 2, role: 'user', snippet: 'needle', shadowed: false }],
        partial: true,
        partialReason: 'derive-degraded',
        partialWindowBytes: 4096,
        partialFromSeq: 1,
      }),
    },
  })
  const rendered = await spec.execute({ action: 'search', sessionId: 'session-9a9a0004-1111-4222-8333-000000000004', query: 'needle' }, {})
  assert.match(rendered, /partial|degraded|incomplete/i, 'degraded 搜索结果必须告知模型结果不完整')
})
