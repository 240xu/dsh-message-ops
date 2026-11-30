/**
 * 0.49.0 · 派生缓存「按规模淘汰」的行为契约。
 *
 * 锁四件事：
 *  1. 缓存预算 = 派生估算字节 + 搜索语料估算字节；超预算时淘汰最久未用的条目。
 *  2. 永远不会把缓存裁空 —— 单条超预算的大会话必须保留（否则每次请求都冷读）。
 *  3. 条数上限 48 仍然生效（小会话为主时不会因预算放宽）。
 *  4. `/search` 的语料（小写副本）确实计入预算，不是「预算外的第二份内存」。
 *
 * 这些断言不构造 96MB 真实派生（太慢），而是用 `_internals.derivedBytes`
 * 测试钩子给假条目打上指定字节数，再驱动真实的 `trimDerivedCache`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-cache-budget-'))

const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')
const { deriveFromEvents } = _internals
const { derivedCache, derivedBytes, trimDerivedCache, derivedCacheBytes, derivedBytesOf, derivedCorpusBytesOf } = _internals

const SID = 'session-b16f0000-0000-4000-8000-000000000840'
const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-budget', SID)
const LOG = path.join(dir, 'session.v4.jsonl.zstd')
fs.mkdirSync(dir, { recursive: true })

/** 最小事件流：user/assistant + 一条回声 marker（让 pendingTurns 预览走 seqText 路径）。 */
function events() {
  const text = '  第一段   有 很多   空白   ' + 'x'.repeat(300)
  return [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 3,
      surfaceOp: 'append',
      data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 4,
      surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { id: 'a3', role: 'assistant', content: [{ type: 'text', text: '答复' }] } },
    },
    { type: 'step/end', seq: 4, time: 5, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: 6, data: { turn: 1, reason: { kind: 'completed' } } },
    {
      type: 'system/message',
      seq: 6,
      time: 7,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 },
      sourceEventSeqs: [2, 3],
      data: { turn: 1, step: 1, message: { id: 'm6', role: 'system', content: [] }, text: '[消息回滚] 到 seq 2', opsMarker: 'message-ops/v1' },
    },
  ]
}
fs.writeFileSync(LOG, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/budget' }, events()))

const ctx = { get: () => undefined }
const fakeDerived = () => ({ header: {}, messages: [], shadowed: new Set(), turnEndSeq: {}, sessionTitle: null })
const fakeEntry = (derived, key) => {
  derivedCache.set(key, { mtimeMs: 0, size: 0, promise: Promise.resolve(derived), value: derived })
}

test('估算口径：空派生有壳成本，行/文本索引/遮蔽集都会增加估算', () => {
  const empty = fakeDerived()
  const emptyBytes = _internals.estimateDerivedBytes(empty, new Map())
  assert.ok(emptyBytes > 0 && emptyBytes < 1024, '空派生只该有对象壳成本，实际 ' + emptyBytes)
  const oneRow = { ...fakeDerived(), messages: [{ seq: 1, type: 'user/message', role: 'user', snippet: 'x'.repeat(100), fullText: 'x'.repeat(160), sourceKind: 'user' }] }
  const oneRowBytes = _internals.estimateDerivedBytes(oneRow, new Map())
  assert.ok(oneRowBytes > emptyBytes + 160, '一行 160 字符文本至少该多算 2 字节/字符')
  const withTexts = _internals.estimateDerivedBytes(oneRow, new Map([[1, 'y'.repeat(1000)]]))
  assert.ok(withTexts > oneRowBytes + 1000, '全文索引条目必须计入估算')
  assert.ok(_internals.estimateDerivedBytes(oneRow, undefined) <= oneRowBytes, '无文本索引时不应凭空加字节')
})

test('超字节预算：按 LRU 从最旧条目开始淘汰，保留最近条目', () => {
  derivedCache.clear()
  const entries = []
  for (let i = 0; i < 5; i += 1) {
    const derived = fakeDerived()
    derivedBytes.set(derived, 40 * 1024 * 1024) // 5 × 40MB = 200MB > 96MB 预算
    fakeEntry(derived, 'fake-' + i)
    entries.push(derived)
  }
  assert.ok(derivedCacheBytes() > _internals.DERIVED_CACHE_MAX_BYTES)
  trimDerivedCache('fake-4')
  assert.ok(derivedCacheBytes() <= _internals.DERIVED_CACHE_MAX_BYTES, '裁剪后必须回到预算内')
  assert.ok(derivedCache.has('fake-4'), '最新条目（pinKey）必须保留')
  assert.ok(!derivedCache.has('fake-0'), '最旧条目应被淘汰（LRU 顺序）')
  assert.ok(derivedCache.size >= 2, '应保留最近若干条，而不是只留一条')
  derivedCache.clear()
})

test('单条超预算也保留（不把缓存裁空，避免大会话每次请求都冷读）', () => {
  derivedCache.clear()
  const huge = fakeDerived()
  derivedBytes.set(huge, _internals.DERIVED_CACHE_MAX_BYTES * 2)
  fakeEntry(huge, 'huge')
  trimDerivedCache('huge')
  assert.equal(derivedCache.size, 1, '单条超预算必须保留')
  assert.equal(derivedCacheBytes(), _internals.DERIVED_CACHE_MAX_BYTES * 2)
  derivedCache.clear()
})

test('条数上限仍是 48（预算之外的第一道闸）', async () => {
  derivedCache.clear()
  const deriveds = []
  for (let i = 0; i < 60; i += 1) {
    const derived = fakeDerived()
    derivedBytes.set(derived, 1024)
    fakeEntry(derived, 'tiny-' + i)
    deriveds.push(derived)
  }
  trimDerivedCache('tiny-59')
  assert.equal(derivedCache.size, 48)
  assert.equal(derivedCache.has('tiny-0'), false)
  derivedCache.clear()
})

test('搜索语料（小写副本）计入同一个缓存预算', async () => {
  derivedCache.clear()
  const listed = await _internals.opsList(ctx, SID)
  assert.equal(listed.ok, true)
  const derived = [...derivedCache.values()][0].value
  const before = derivedCacheBytes()
  assert.equal(derivedCorpusBytesOf(derived), undefined, '未搜索过的派生不应有语料成本')
  const result = await _internals.opsSearch(ctx, SID, '第一段')
  assert.equal(result.ok, true)
  assert.ok(result.total >= 1, '搜索应命中 user 消息全文')
  const after = derivedCacheBytes()
  assert.ok(after > before, `语料必须计入预算：before=${before} after=${after}`)
  const corpusBytes = derivedCorpusBytesOf(derived)
  assert.ok(Number.isSafeInteger(corpusBytes) && corpusBytes > 0, '语料估算必须是正整数字节')
  assert.equal(after - before, corpusBytes, '缓存预算增量必须恰为语料估算（派生条目自身未变）')
  derivedCache.clear()
})

test('seqText 预览与旧实现逐字等价（marker 的 pendingTurns.preview）', () => {
  const list = events()
  const derived = deriveFromEvents({ id: SID, createdAt: 1 }, list)
  const marker = derived.messages.find(row => row.marker === true)
  assert.ok(marker, '用例里应有 marker 行')
  assert.ok(Array.isArray(marker.pendingTurns) && marker.pendingTurns.length > 0, 'marker 应有待恢复轮')
  const userText = list.find(event => event.seq === 2).data.content[0].text
  const legacyPreview = userText.trim().replace(/\s+/g, ' ').slice(0, 80)
  assert.equal(marker.pendingTurns[0].preview, legacyPreview, '预览必须与 0.48 的 trim/replace/slice 公式逐字相等')
  assert.ok(marker.pendingTurns[0].preview.length <= 80)
})

test('估算字节随规模单调（用于「按规模淘汰」的判据）', () => {
  const make = (rows, textChars) => {
    const messages = []
    const texts = new Map()
    for (let i = 0; i < rows; i += 1) {
      messages.push({ seq: i, type: 'user/message', role: 'user', snippet: 'x'.repeat(160), fullText: null, sourceKind: 'user' })
      texts.set(i, 'x'.repeat(textChars))
    }
    return { derived: { ...fakeDerived(), messages, shadowed: new Set(), turnEndSeq: {} }, texts }
  }
  const small = make(10, 160)
  const large = make(100, 1600)
  const smallBytes = _internals.estimateDerivedBytes(small.derived, small.texts)
  const largeBytes = _internals.estimateDerivedBytes(large.derived, large.texts)
  assert.ok(largeBytes > smallBytes * 10, `估算应随行数/文本量显著增长：${smallBytes} vs ${largeBytes}`)
  assert.ok(derivedBytesOf({ ...fakeDerived() }) === undefined, '未登记的派生没有估算值')
})
