/**
 * 0.80.1 遮蔽归属（own / edit / host）服务端契约测试。
 *
 * 三分口径：
 *   - shadowed     = 任一 replace 遮蔽（隐藏语义不变）；
 *   - editShadowed = 本插件编辑 marker 遮蔽（edit 优先）；
 *   - ownShadowed  = 本插件回撤/删除 marker 遮蔽（edit 优先，与 editShadowed 互斥）；
 *   - hostShadowed = 其余宿主 rewrite / compaction（由 shadowed && !editShadowed && !ownShadowed 推导）。
 *
 * 本文件锁住：
 *   1. computeShadowAttribution 的纯函数分类（含 edit 与 host 重叠、edit 优先）；
 *   2. legacy 前缀身份、反向 pair 展开（edit/own/host 统一口径）、MAX_SPAN 404；
 *   3. /messages full + compact 每行 ownShadowed 与三类计数（口径按全部消息行，含 system）；
 *   4. /search 结果带 ownShadowed；
 *   5. deriveFromEvents 返回 ownShadowed Set；
 *   6. 增量派生与全量逐字段一致（pre 含 host replace，批次含 own/edit marker），
 *      且篡改 ownShadowed / editShadowed 必须 NotIncrementalError。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('shadow-attr-')
process.env.DSH_HOME = HOME
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))

const {
  encodeSessionFile,
  computeShadowed,
  computeEditShadowed,
  computeShadowAttribution,
} = await import('../src/session-file.js')
const { OpsError } = await import('../src/ops-core.js')
const { apply, _internals } = await import('../src/index.js')
const { applyDerivedBatch, NotIncrementalError } = await import('../src/derived-incremental.js')

const sorted = set => [...set].sort((a, b) => a - b)

const row = (seq, role = 'user') => ({
  type: role === 'system' ? 'system/message' : role === 'assistant' ? 'assistant/message' : 'user/message',
  seq,
  time: 1000 + seq,
  data:
    role === 'user'
      ? { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'row' + seq }] }
      : role === 'assistant'
        ? {
            turn: 1,
            step: 1,
            stream: [],
            message: {
              id: 'a' + seq,
              role: 'assistant',
              source: { kind: 'model', provider: 'p', model: 'm' },
              content: [{ type: 'text', text: 'row' + seq }],
            },
          }
        : {
            turn: 1,
            step: 1,
            message: {
              id: 's' + seq,
              role: 'system',
              source: { kind: 'system-prompt' },
              content: [{ type: 'text', text: 'sys' + seq }],
            },
          },
  surfaceOp: 'append',
})

const replace = (seq, startSeq, endSeq, opts = {}) => ({
  type: opts.type || 'system/message',
  seq,
  time: 1000 + seq,
  data: {
    turn: 2,
    step: 1,
    message: { id: 'm' + seq, role: 'system', source: { kind: 'system-prompt' }, content: [] },
    ...(opts.opsMarker ? { opsMarker: opts.opsMarker } : {}),
    ...(opts.text ? { text: opts.text } : {}),
  },
  surfaceOp: { op: 'replace', startSeq, endSeq },
  ...(opts.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}),
})

/** 计划中的核心 fixture（附带最小合法 turn/step 窗口，非消息事件不影响遮蔽归属）。 */
const baseEvents = () => [
  { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
  row(2, 'system'),
  row(3),
  row(4, 'assistant'),
  row(5),
  row(6, 'assistant'),
  row(7),
  row(8, 'assistant'),
  row(9),
  { type: 'turn/end', seq: 10, time: 1010, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'turn/start', seq: 11, time: 1011, data: { turn: 2 } },
  { type: 'step/start', seq: 12, time: 1012, data: { turn: 2, step: 1 } },
  replace(20, 3, 4, { opsMarker: 'message-ops/v1', text: '[消息回滚] 测试', sourceEventSeqs: [3, 4] }), // own
  replace(21, 7, 7), // host rewrite（无 opsMarker / 无前缀）
  replace(22, 7, 8, { opsMarker: 'message-ops/edit/v1', text: '[消息编辑] 测试', sourceEventSeqs: [7, 8] }), // edit（与 host 重叠 7）
  replace(23, 9, 9), // host rewrite
  { type: 'turn/end', seq: 24, time: 1024, data: { turn: 2, reason: { kind: 'completed' } } },
]

const headerOf = sid => ({
  type: 'session',
  version: 4,
  id: sid,
  createdAt: 1,
  cwd: '/tmp/shadow-attribution',
  isSeeded: false,
  delegationDepth: 0,
})

function seed(sid, events) {
  const dir = path.join(HOME, 'sessions', 'proj-shadow', sid)
  fs.mkdirSync(dir, { recursive: true })
  const header = headerOf(sid)
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile(header, events))
  return { dir, logPath, header, events }
}

/** 假 webServer + 假 ctx：捕获 apply() 注册的真实路由 handler（复用 edit-independent-line 模式）。 */
function boot() {
  const routes = new Map()
  const host = { register: spec => (routes.set(spec.path, spec.handler), () => {}) }
  const services = {
    webServer: host,
    connection: { requestRejection: () => false },
    sessions: { get: () => undefined, flush: async () => {} },
    agents: { get: () => undefined },
  }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: name => services[name],
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  }
  const log = console.log
  const warn = console.warn
  const error = console.error
  console.log = () => {}
  console.warn = () => {}
  console.error = () => {}
  try {
    apply(ctx)
  } finally {
    console.log = log
    console.warn = warn
    console.error = error
  }
  return { routes, ctx }
}

async function call(routes, method, url, body) {
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, `路由未注册: ${url.split('?')[0]}`)
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3099', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
    },
  }
  const res = {
    status: null,
    body: null,
    text: '',
    writeHead(status) {
      this.status = status
    },
    end(payload) {
      this.text = payload === undefined ? '' : String(payload)
      this.body = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
  await handler(req, res)
  return res
}
const get = (routes, url) => call(routes, 'GET', url)
const listUrl = (sid, extra = '') => `/api/message-ops/messages?sessionId=${encodeURIComponent(sid)}${extra}`

const { routes } = boot()

// ---------------------------------------------------------------------------
// 1 · 纯函数：三分归属
// ---------------------------------------------------------------------------
test('computeShadowAttribution：own/edit/host 三分，host 与 edit 重叠时各自集合保留', () => {
  const attr = computeShadowAttribution(baseEvents())
  assert.deepEqual(sorted(attr.shadowed), [3, 4, 7, 8, 9])
  assert.deepEqual(sorted(attr.ownShadowed), [3, 4])
  assert.deepEqual(sorted(attr.editShadowed), [7, 8])
  assert.deepEqual(sorted(attr.hostShadowed), [7, 9], 'seq 7 同时被 host(21) 与 edit(22) 覆盖：host 集合仍保留 7，API 行按 edit 优先')

  // 既有导出保持可用且语义不变（computeShadowed 覆盖全部 replace，computeEditShadowed 只认 edit）。
  assert.deepEqual(sorted(computeShadowed(baseEvents())), [3, 4, 7, 8, 9])
  assert.deepEqual(sorted(computeEditShadowed(baseEvents())), [7, 8])
})

test('边界：legacy 前缀归属、反向 pair 展开、MAX_SPAN 404', () => {
  const mk = (seq, startSeq, endSeq, data, sourceEventSeqs) => ({
    type: 'system/message',
    seq,
    time: 1000 + seq,
    data: {
      turn: 2,
      step: 1,
      message: { id: 'm' + seq, role: 'system', source: { kind: 'system-prompt' }, content: [] },
      ...data,
    },
    surfaceOp: { op: 'replace', startSeq, endSeq },
    ...(sourceEventSeqs !== undefined ? { sourceEventSeqs } : {}),
  })

  // 旧前缀 own（无 opsMarker）仍归 own
  let attr = computeShadowAttribution([mk(20, 3, 4, { text: '[消息回滚] 旧' })])
  assert.deepEqual(sorted(attr.shadowed), [3, 4])
  assert.deepEqual(sorted(attr.ownShadowed), [3, 4])
  assert.deepEqual(sorted(attr.editShadowed), [])
  assert.deepEqual(sorted(attr.hostShadowed), [])

  // [消息编辑] 前缀（无 opsMarker）归 edit 且不归 own
  attr = computeShadowAttribution([mk(21, 3, 4, { text: '[消息编辑] 旧' })])
  assert.deepEqual(sorted(attr.shadowed), [3, 4])
  assert.deepEqual(sorted(attr.ownShadowed), [])
  assert.deepEqual(sorted(attr.editShadowed), [3, 4])
  assert.deepEqual(sorted(attr.hostShadowed), [])

  // edit 反向 replace + sourceEventSeqs pair：展开为 [5, 6]，进入 shadowed 与 editShadowed
  const reverseEdit = mk(30, 9, 2, { opsMarker: 'message-ops/edit/v1', text: '[消息编辑] 反向' }, [[5, 6]])
  attr = computeShadowAttribution([reverseEdit])
  assert.deepEqual(sorted(attr.shadowed), [5, 6])
  assert.deepEqual(sorted(attr.editShadowed), [5, 6])
  assert.deepEqual(sorted(attr.ownShadowed), [])
  assert.deepEqual(sorted(attr.hostShadowed), [])
  // 反向 pair 口径统一（P2-4）：computeEditShadowed / computeShadowed / attribution 都展开 pair
  assert.deepEqual(sorted(computeEditShadowed([reverseEdit])), [5, 6])
  assert.deepEqual(sorted(computeShadowed([reverseEdit])), [5, 6])

  // 非 edit 反向区间（P2-4）：与 edit/restore 候选同口径，展开 pair 且只收 < e.seq 的条目
  const reverseOwn = mk(31, 9, 2, { opsMarker: 'message-ops/v1', text: '[消息回滚] 反向' }, [[5, 6], 7, 31, 32])
  attr = computeShadowAttribution([reverseOwn])
  assert.deepEqual(sorted(attr.shadowed), [5, 6, 7])
  assert.deepEqual(sorted(attr.ownShadowed), [5, 6, 7])
  assert.deepEqual(sorted(attr.editShadowed), [])
  assert.deepEqual(sorted(attr.hostShadowed), [])
  assert.deepEqual(sorted(computeShadowed([reverseOwn])), [5, 6, 7])

  // 正向区间超过 MAX_SPAN：OpsError 404，与 computeShadowed 同文案
  const huge = mk(2_000_010, 1, 1_000_002, { text: '[消息编辑] 超长' })
  assert.throws(
    () => computeShadowAttribution([huge]),
    err => err instanceof OpsError && err.status === 404 && /exceeds MAX_SPAN/.test(err.message),
  )
})

// ---------------------------------------------------------------------------
// 2 · API：/messages 行字段与三类计数
// ---------------------------------------------------------------------------
test('API /messages：full + compact 每行带 ownShadowed:boolean，三类计数口径正确', async t => {
  const sid = 'session-80000000-0000-4000-8000-000000000001'
  seed(sid, baseEvents())
  t.after(() => fs.rmSync(path.join(HOME, 'sessions', 'proj-shadow', sid), { recursive: true, force: true }))

  const full = await get(routes, listUrl(sid))
  assert.equal(full.status, 200, JSON.stringify(full.body))
  const compact = await get(routes, listUrl(sid, '&view=compact'))
  assert.equal(compact.status, 200, JSON.stringify(compact.body))

  const expectRow = (body, label) => {
    assert.equal(body.shadowedCount, 2, `${label}: shadowedCount 只计回滚/删除（own）`)
    assert.equal(body.editShadowedCount, 2, `${label}: editShadowedCount 计编辑替换`)
    assert.equal(body.hostShadowedCount, 1, `${label}: hostShadowedCount 只计未被 edit/own 覆盖的宿主压缩`)
    assert.equal(typeof body.hostShadowedCount, 'number')
    for (const m of body.messages) {
      assert.equal(typeof m.shadowed, 'boolean', `${label} seq ${m.seq} shadowed:boolean`)
      assert.equal(typeof m.editShadowed, 'boolean', `${label} seq ${m.seq} editShadowed:boolean`)
      assert.equal(typeof m.ownShadowed, 'boolean', `${label} seq ${m.seq} ownShadowed:boolean`)
    }
    const bySeq = new Map(body.messages.map(m => [m.seq, m]))
    const check = (seq, shadowed, ownShadowed, editShadowed) => {
      const m = bySeq.get(seq)
      assert.ok(m, `${label}: seq ${seq} 必须存在`)
      assert.equal(m.shadowed, shadowed, `${label} seq ${seq} shadowed`)
      assert.equal(m.ownShadowed, ownShadowed, `${label} seq ${seq} ownShadowed`)
      assert.equal(m.editShadowed, editShadowed, `${label} seq ${seq} editShadowed`)
    }
    check(2, false, false, false) // system 行未遮蔽
    check(3, true, true, false)
    check(4, true, true, false)
    check(5, false, false, false)
    check(6, false, false, false)
    check(7, true, false, true) // host(21) 与 edit(22) 重叠：edit 优先，不重复计回滚
    check(8, true, false, true)
    check(9, true, false, false) // host(23)
  }
  expectRow(full.body, 'full')
  expectRow(compact.body, 'compact')
})

test('API /messages：计数按全部消息行统计（含 system 行）', async t => {
  const sid = 'session-80000000-0000-4000-8000-000000000002'
  const events = [
    row(2, 'system'),
    row(3),
    replace(4, 2, 3, { opsMarker: 'message-ops/v1', text: '[消息回滚] 含 system 行', sourceEventSeqs: [2, 3] }),
  ]
  seed(sid, events)
  t.after(() => fs.rmSync(path.join(HOME, 'sessions', 'proj-shadow', sid), { recursive: true, force: true }))

  const full = await get(routes, listUrl(sid))
  assert.equal(full.status, 200, JSON.stringify(full.body))
  assert.equal(full.body.shadowedCount, 2, 'system 行与 user 行都计入 shadowedCount')
  assert.equal(full.body.editShadowedCount, 0)
  assert.equal(full.body.hostShadowedCount, 0)
  const sys = full.body.messages.find(m => m.seq === 2)
  assert.equal(sys.role, 'system')
  assert.equal(sys.shadowed, true)
  assert.equal(sys.ownShadowed, true)
  assert.equal(sys.editShadowed, false)
})

test('API /messages：回滚与编辑 marker 覆盖同一 seq 时 edit 优先，不重复计回滚', async t => {
  const sid = 'session-80000000-0000-4000-8000-000000000006'
  const events = [
    row(2, 'system'),
    row(3),
    row(4, 'assistant'),
    replace(20, 3, 4, { opsMarker: 'message-ops/v1', text: '[消息回滚] 重叠', sourceEventSeqs: [3, 4] }),
    replace(21, 3, 4, { opsMarker: 'message-ops/edit/v1', text: '[消息编辑] 重叠', sourceEventSeqs: [3, 4] }),
  ]
  seed(sid, events)
  t.after(() => fs.rmSync(path.join(HOME, 'sessions', 'proj-shadow', sid), { recursive: true, force: true }))

  for (const extra of ['', '&view=compact']) {
    const res = await get(routes, listUrl(sid, extra))
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const label = extra ? 'compact' : 'full'
    assert.equal(res.body.shadowedCount, 0, `${label}: 重叠行只计 edit，不重复计回滚`)
    assert.equal(res.body.editShadowedCount, 2, `${label}: 两行都归编辑替换`)
    assert.equal(res.body.hostShadowedCount, 0, `${label}: 不得误归宿主压缩`)
    for (const seq of [3, 4]) {
      const m = res.body.messages.find(row => row.seq === seq)
      assert.equal(m.shadowed, true, `${label} seq ${seq} shadowed`)
      assert.equal(m.editShadowed, true, `${label} seq ${seq} editShadowed`)
      assert.equal(m.ownShadowed, false, `${label} seq ${seq} ownShadowed 必须被 edit 优先覆盖`)
    }
  }

  const search = await get(routes, `/api/message-ops/search?sessionId=${encodeURIComponent(sid)}&q=row`)
  assert.equal(search.status, 200, JSON.stringify(search.body))
  for (const seq of [3, 4]) {
    const r = search.body.results.find(row => row.seq === seq)
    assert.ok(r, `search seq ${seq} 必须命中`)
    assert.equal(r.shadowed, true)
    assert.equal(r.editShadowed, true)
    assert.equal(r.ownShadowed, false)
  }
})

test('API /search：结果带 ownShadowed:boolean 且分类与 /messages 一致', async t => {
  const sid = 'session-80000000-0000-4000-8000-000000000003'
  seed(sid, baseEvents())
  t.after(() => fs.rmSync(path.join(HOME, 'sessions', 'proj-shadow', sid), { recursive: true, force: true }))

  const res = await get(routes, `/api/message-ops/search?sessionId=${encodeURIComponent(sid)}&q=row`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const bySeq = new Map(res.body.results.map(r => [r.seq, r]))
  for (const seq of [3, 4, 5, 6, 7, 8, 9]) {
    const r = bySeq.get(seq)
    assert.ok(r, `seq ${seq} 必须命中搜索`)
    assert.equal(typeof r.ownShadowed, 'boolean', `search seq ${seq} 必须有 ownShadowed:boolean`)
    assert.equal(typeof r.shadowed, 'boolean')
    assert.equal(typeof r.editShadowed, 'boolean')
  }
  const check = (seq, shadowed, ownShadowed, editShadowed) => {
    const r = bySeq.get(seq)
    assert.equal(r.shadowed, shadowed, `search seq ${seq} shadowed`)
    assert.equal(r.ownShadowed, ownShadowed, `search seq ${seq} ownShadowed`)
    assert.equal(r.editShadowed, editShadowed, `search seq ${seq} editShadowed`)
  }
  check(3, true, true, false)
  check(4, true, true, false)
  check(5, false, false, false)
  check(7, true, false, true)
  check(8, true, false, true)
  check(9, true, false, false)
})

test('deriveFromEvents：返回 ownShadowed Set 且与 attribution 一致', () => {
  const derived = _internals.deriveFromEvents(headerOf('session-80000000-0000-4000-8000-000000000004'), baseEvents())
  assert.ok(Object.hasOwn(derived, 'ownShadowed'), 'derived 必须包含 ownShadowed 字段')
  assert.ok(derived.ownShadowed instanceof Set, 'derived.ownShadowed 必须是 Set')
  assert.deepEqual(sorted(derived.ownShadowed), [3, 4])
  assert.deepEqual(sorted(derived.editShadowed), [7, 8])
  assert.deepEqual(sorted(derived.shadowed), [3, 4, 7, 8, 9])
})

// ---------------------------------------------------------------------------
// 3 · 增量派生 parity + fail-loud
// ---------------------------------------------------------------------------
test('增量派生：pre 含 host replace、批次含 own/edit marker → 与全量逐字段一致；篡改集合 fail-loud', () => {
  const header = headerOf('session-80000000-0000-4000-8000-000000000005')
  const pre = [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
    row(2, 'system'),
    row(3),
    row(4, 'assistant'),
    row(5),
    row(6, 'assistant'),
    row(7),
    row(8, 'assistant'),
    row(9),
    replace(20, 3, 4, { opsMarker: 'message-ops/v1', text: '[消息回滚] 测试', sourceEventSeqs: [3, 4] }), // own（pre）
    replace(21, 7, 7), // host（pre）
  ]
  const batch = [
    replace(22, 7, 8, { opsMarker: 'message-ops/edit/v1', text: '[消息编辑] 测试', sourceEventSeqs: [7, 8] }),
    replace(23, 9, 9, { opsMarker: 'message-ops/v1', text: '[消息回滚] 测试', sourceEventSeqs: [9] }),
  ]
  const fullEvents = [...pre, ...batch]
  const preDerived = _internals.deriveFromEvents(header, pre)
  const fullDerived = _internals.deriveFromEvents(header, fullEvents)
  const inc = applyDerivedBatch(preDerived, batch, {
    events: pre,
    texts: _internals.derivedTexts.get(preDerived),
    register: (next, map) => _internals.derivedTexts.set(next, map),
  })
  assert.deepEqual(inc, fullDerived, '含 host replace 前缀 + own/edit 批次的增量派生必须与全量逐字段一致')
  assert.deepEqual(sorted(inc.shadowed), [3, 4, 7, 8, 9])
  assert.deepEqual(sorted(inc.ownShadowed), [3, 4, 9])
  assert.deepEqual(sorted(inc.editShadowed), [7, 8])

  const trailing = [{ type: 'turn/end', seq: 24, time: 1024, data: { turn: 2, reason: { kind: 'completed' } } }]
  for (const field of ['ownShadowed', 'editShadowed', 'shadowed']) {
    const tampered = { ...fullDerived, [field]: new Set() }
    assert.throws(
      () =>
        applyDerivedBatch(tampered, trailing, {
          events: fullEvents,
          texts: _internals.derivedTexts.get(fullDerived),
        }),
      err => err instanceof NotIncrementalError,
      `篡改 derived.${field} 必须抛 NotIncrementalError`,
    )
  }
})
