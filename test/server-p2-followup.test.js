/**
 * 0.80.2 服务端 P2 收尾（P2-2 / P2-4 / P2-5）契约测试。
 *
 * 隔离目录固定使用 /tmp/iso-srvp2-*，不触碰真实宿主/profile/会话。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('iso-srvp2-')
process.env.DSH_HOME = HOME
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))

const sessionFile = await import('../src/session-file.js')
const {
  encodeSessionFile,
  computeShadowed,
  computeEditShadowed,
  computeShadowAttribution,
} = sessionFile
const { OpsError, planRestore, restoreProgress } = await import('../src/ops-core.js')
const { _internals } = await import('../src/index.js')

const BASE = 1795000000000
const sorted = set => [...set].sort((a, b) => a - b)

const headerOf = sid => ({
  type: 'session',
  version: 4,
  id: sid,
  createdAt: BASE,
  cwd: '/tmp/iso-srvp2',
  delegationDepth: 0,
})

const userMsg = (seq, text, extra = {}) => ({
  type: 'user/message',
  seq,
  time: BASE + seq,
  data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  surfaceOp: 'append',
  ...extra,
})

const assistantMsg = (seq, text, extra = {}) => ({
  type: 'assistant/message',
  seq,
  time: BASE + seq,
  data: {
    turn: 1,
    step: 1,
    stream: [],
    message: {
      id: 'a' + seq,
      role: 'assistant',
      source: { kind: 'model', provider: 'p', model: 'm' },
      content: [{ type: 'text', text }],
    },
  },
  surfaceOp: 'append',
  ...extra,
})

const replaceMarker = (seq, startSeq, endSeq, opts = {}) => ({
  type: 'system/message',
  seq,
  time: BASE + seq,
  data: {
    turn: 2,
    step: 1,
    message: { id: 'm' + seq, role: 'system', source: { kind: 'system' }, content: [] },
    opsMarker: opts.opsMarker ?? 'message-ops/v1',
    text: opts.text ?? '[消息回滚] 测试',
  },
  surfaceOp: { op: 'replace', startSeq, endSeq },
  ...(opts.sourceEventSeqs !== undefined ? { sourceEventSeqs: opts.sourceEventSeqs } : {}),
})

function seed(sid, events) {
  const dir = path.join(HOME, 'sessions', 'proj-p2', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile(headerOf(sid), events))
  return { dir, logPath }
}

const assertBudgetError = (fn, label) => {
  assert.throws(
    fn,
    err =>
      err instanceof OpsError &&
      (err.status === 409 || err.status === 404) &&
      /expansion budget/i.test(err.message),
    `${label} 必须抛 OpsError(409/404) 且说明 expansion budget`,
  )
}

// ---------------------------------------------------------------------------
// P2-2 · 展开去重 + 总预算
// ---------------------------------------------------------------------------
test('P2-2 expandEditSourceSeqs 去重重复 pair / 整数项（保持首次出现顺序）', () => {
  assert.equal(typeof sessionFile.expandEditSourceSeqs, 'function', 'expandEditSourceSeqs 需要可测试导出')
  const expand = sessionFile.expandEditSourceSeqs
  assert.deepEqual(expand([[5, 6], [5, 6], 6, [5, 6], 7, [5, 7], 7, 5]), [5, 6, 7])
  // 重复 pair 不重复展开：5000 个相同区间只应得到 101 项。
  const repeated = Array.from({ length: 5000 }, () => [100, 200])
  const out = expand(repeated)
  assert.equal(out.length, 101)
  assert.equal(out[0], 100)
  assert.equal(out[100], 200)
})

test('P2-2 反向 sourceEventSeqs 展开受单事件预算限制', () => {
  const marker = replaceMarker(2_000_010, 9, 2, {
    opsMarker: 'message-ops/edit/v1',
    text: '[消息编辑] 膨胀',
    // 600001 + 600002 = 1,200,003 项 > 单事件上限（与 MAX_SPAN 对齐：1,000,001）
    sourceEventSeqs: [[0, 600_000], [700_000, 1_300_001]],
  })
  assertBudgetError(() => computeShadowAttribution([marker]), 'computeShadowAttribution 单事件预算')
  assertBudgetError(() => computeEditShadowed([marker]), 'computeEditShadowed 单事件预算')
  assertBudgetError(() => computeShadowed([marker]), 'computeShadowed 单事件预算')
})

test('P2-2 全事件累计展开预算：大量正向 MAX_SPAN marker 抛错', () => {
  const markers = []
  for (let i = 0; i < 5; i += 1) {
    // 每条宽度 1,000,001（end-start=MAX_SPAN，单条合法），累计 5,000,005 > 全事件上限。
    markers.push(
      replaceMarker(3_000_000 + i, 1, 1_000_001, {
        opsMarker: 'message-ops/edit/v1',
        text: '[消息编辑] 超大 ' + i,
      }),
    )
  }
  assertBudgetError(() => computeShadowAttribution(markers), 'computeShadowAttribution 总预算')
  assertBudgetError(() => computeEditShadowed(markers), 'computeEditShadowed 总预算')
  assertBudgetError(() => computeShadowed(markers), 'computeShadowed 总预算')
})

test('P2-2 正常合法事件行为不变：单条 MAX_SPAN 正向区间照常展开；重复 pair 不误触预算', () => {
  const maxSpan = replaceMarker(2_000_002, 1, 1_000_001, {
    opsMarker: 'message-ops/edit/v1',
    text: '[消息编辑] 合法跨度',
  })
  assert.equal(computeShadowAttribution([maxSpan]).editShadowed.size, 1_000_001)
  assert.equal(computeEditShadowed([maxSpan]).size, 1_000_001)

  const repeated = replaceMarker(30, 9, 2, {
    opsMarker: 'message-ops/edit/v1',
    text: '[消息编辑] 重复 pair',
    sourceEventSeqs: Array.from({ length: 5000 }, () => [5, 6]),
  })
  assert.deepEqual(sorted(computeEditShadowed([repeated])), [5, 6])
  assert.deepEqual(sorted(computeShadowAttribution([repeated]).editShadowed), [5, 6])
})

// ---------------------------------------------------------------------------
// P2-4 · 反向 own marker + pair：hidden 集与 restore 候选一致
// ---------------------------------------------------------------------------
test('P2-4 自有反向 marker + sourceEventSeqs pair：hidden 集与 restore 候选逐项一致', () => {
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    userMsg(4, 'reverse-pair hidden user'),
    assistantMsg(5, 'reverse-pair hidden assistant'),
    userMsg(6, 'reverse-pair visible'),
    { type: 'turn/end', seq: 7, time: BASE + 7, data: { turn: 1, reason: { kind: 'completed' } } },
    replaceMarker(20, 9, 2, {
      opsMarker: 'message-ops/v1',
      text: '[消息回滚] 反向 pair',
      sourceEventSeqs: [[4, 5]],
    }),
  ]

  const attr = computeShadowAttribution(events)
  assert.deepEqual(sorted(attr.shadowed), [4, 5], '反向 pair 必须展开进入 hidden 集')
  assert.deepEqual(sorted(attr.ownShadowed), [4, 5])
  assert.deepEqual(sorted(attr.editShadowed), [])
  assert.deepEqual(sorted(attr.hostShadowed), [])
  assert.deepEqual(sorted(computeShadowed(events)), [4, 5], 'computeShadowed 与 attribution 必须同口径')

  const plan = planRestore(events, 20)
  assert.deepEqual(
    plan.replayable.map(item => item.seq),
    [4, 5],
    'restore 候选必须只含 hidden 的可重放行，不得出现未隐藏行或漏掉 hidden 行',
  )
  const progress = restoreProgress(events, 20)
  const hiddenReplayable = events
    .filter(e => attr.shadowed.has(e.seq) && (e.type === 'user/message' || e.type === 'assistant/message'))
    .map(e => e.seq)
    .sort((a, b) => a - b)
  assert.deepEqual(progress.pendingSeqs, hiddenReplayable, 'hidden 集与 pendingSeqs 必须一致')
  assert.deepEqual(progress.pendingSeqs, [4, 5])
  assert.equal(progress.candidateCount, 2)

  const derived = _internals.deriveFromEvents(headerOf('session-p2-0400-0000-4000-8000-000000000001'), events)
  const markerRow = derived.messages.find(m => m.seq === 20)
  assert.ok(markerRow, 'marker 行必须存在')
  assert.equal(markerRow.restoreComplete, false)
  assert.deepEqual(
    markerRow.pendingTurns.map(t => ({ upTo: t.upTo, count: t.count })),
    [{ upTo: 5, count: 2 }],
    '/messages 的待恢复轮必须与 hidden 集一致（同一轮 2 条、最后 seq 5）',
  )
  assert.equal(derived.ownShadowed.has(4), true)
  assert.equal(derived.ownShadowed.has(5), true)
  assert.equal(derived.ownShadowed.has(6), false)
})

// ---------------------------------------------------------------------------
// P2-5 · 尾窗派生 fallback 必须标 degraded，/search 不得伪装全量
// ---------------------------------------------------------------------------
function pseudoRandomText(seedValue, length = 180) {
  let state = seedValue >>> 0
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let out = ''
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    out += alphabet[state % alphabet.length]
  }
  return out
}

function makeTailEvents() {
  const events = []
  let seq = 0
  let time = BASE
  const push = (type, data, extra) => {
    events.push({ type, seq, time, data, ...(extra || {}) })
    seq += 1
    time += 1
  }
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  for (let i = 0; i < 8; i += 1) {
    push(
      'user/message',
      {
        id: 'u' + i,
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: `visible-needle ${i} ` + pseudoRandomText(1000 + i) }],
      },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        stream: [],
        message: {
          id: 'a' + i,
          role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'x'.repeat(220) + ` late-needle ${i}` }],
        },
      },
      { surfaceOp: 'append' },
    )
  }
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return { events, nextSeq: seq }
}

test('P2-5 尾窗派生 fallback 标记 degraded，/search 返回 partial + partialReason=derive-degraded', async t => {
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  _internals.setMaxLogBytes(1024)

  const SID = 'session-a1b2c3d4-1111-4222-8333-000000000001'
  const { events, nextSeq } = makeTailEvents()
  // 畸形 marker：正向区间超 MAX_SPAN，deriveFromEvents 必抛 → 尾窗 fallback。
  events.push(
    replaceMarker(nextSeq, 0, 5_000_000, {
      opsMarker: 'message-ops/edit/v1',
      text: '[消息编辑] corrupt tail marker',
      sourceEventSeqs: [0, 5_000_000],
    }),
  )
  const { logPath } = seed(SID, events)
  assert.ok(fs.statSync(logPath).size > 1024, '夹具压缩后必须超过 maxLogBytes')
  const st = fs.statSync(logPath)

  const built = await _internals.buildTailDerived(logPath, st)
  assert.equal(built.derived.degraded, true, 'fallback 派生必须标记 degraded')
  assert.equal(built.tail.complete, true, '默认 4MB 窗口覆盖整份小文件')

  const ctx = { get: () => undefined }
  // 命中 snippet 前 160 字的词：仍能返回结果，但必须标明 partial/derive-degraded。
  const visible = await _internals.opsSearch(ctx, SID, 'visible-needle', { tailWindow: true })
  assert.equal(visible.ok, true)
  assert.equal(visible.partial, true, 'degraded 派生不得伪装成全量搜索')
  assert.equal(visible.partialReason, 'derive-degraded')
  assert.ok(visible.results.length >= 1, '尾窗内可见的词仍应命中')
  // 只在 160 字 snippet 之外的词：降级语料搜不到 —— 调用方必须能靠 partial 识别局限。
  const late = await _internals.opsSearch(ctx, SID, 'late-needle', { tailWindow: true })
  assert.equal(late.partial, true)
  assert.equal(late.partialReason, 'derive-degraded')
  assert.equal(late.total, 0, '降级派生只有 160 字 snippet 语料')

  // 未降级的正常尾窗不受影响。
  const SID2 = 'session-a1b2c3d4-1111-4222-8333-000000000002'
  const normal = makeTailEvents()
  const { logPath: normalPath } = seed(SID2, normal.events)
  assert.ok(fs.statSync(normalPath).size > 1024)
  const builtNormal = await _internals.buildTailDerived(normalPath, fs.statSync(normalPath))
  assert.notEqual(builtNormal.derived.degraded, true)
  const okSearch = await _internals.opsSearch(ctx, SID2, 'visible-needle', { tailWindow: true })
  assert.equal(okSearch.ok, true)
  assert.equal(okSearch.partial, undefined, '窗口覆盖全文且未降级 → 不得标 partial')
  assert.equal(okSearch.partialReason, undefined)
  assert.ok(okSearch.results.length >= 1)
})

// ---------------------------------------------------------------------------
// P2-4 · /search 结果与语料补 time 字段
// ---------------------------------------------------------------------------
test('P2-4 searchCorpusOf / opsSearch 投影带消息 time（面板搜索时钟列）', async () => {
  const SID = 'session-a1b2c3d4-1111-4222-8333-000000000003'
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    userMsg(2, 'search-time-needle hello'),
    assistantMsg(3, 'search-time-needle answer'),
    { type: 'tool/call', seq: 4, time: BASE + 4, data: { name: 'bash', callId: 'c1', turn: 1, step: 1 } },
  ]
  const { logPath } = seed(SID, events)
  const ctx = { get: () => undefined }
  const derived = await _internals.loadDerived(logPath)
  const corpus = _internals.searchCorpusOf(derived)
  const corpusRow = corpus.find(row => row.seq === 2)
  assert.ok(corpusRow, '语料必须含 seq 2')
  assert.equal(corpusRow.time, BASE + 2, 'corpus 行必须携带消息 time')

  const res = await _internals.opsSearch(ctx, SID, 'search-time-needle')
  const hitUser = res.results.find(row => row.seq === 2)
  const hitAssistant = res.results.find(row => row.seq === 3)
  assert.ok(hitUser && hitAssistant)
  assert.equal(hitUser.time, BASE + 2, 'user 搜索结果必须带 time')
  assert.equal(hitAssistant.time, BASE + 3, 'assistant 搜索结果必须带 time')
  const tool = await _internals.opsSearch(ctx, SID, 'bash', { role: 'tool' })
  assert.equal(tool.results[0].seq, 4)
  assert.equal(tool.results[0].time, BASE + 4, 'tool/call 搜索结果必须带 time')
})
