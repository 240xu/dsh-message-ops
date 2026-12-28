/**
 * 0.80.11 · 客户端缓存审计补测（00-core 字节预算 / stage 尺寸 / 元数据同步）。
 *
 *   · 条数上限淘汰文本缓存条目时，对应 `__panelTextMeta` 必须同步删除，
 *     不得为已淘汰条目保留过期 partial 标记；
 *   · 行表估算必须计入 `turnEndSeq` 与 `stage` 等缓存条目字段，否则长期驻留
 *     内存不受字节预算约束；
 *   · `setPanelMessagesStage` 更新 stage 摘要后必须刷新估算字节并按预算裁剪。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { captureTimers, quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-0c0c0000-1111-4222-8333-444455556666'
const SID_B = 'session-0b0b0000-1111-4222-8333-444455556666'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

function cacheInternals(h) {
  const loadPanelText = h.api.__test && h.api.__test.loadPanelText
  assert.equal(typeof loadPanelText, 'function')
  const internals = loadPanelText.__internals
  assert.ok(internals && typeof internals === 'object')
  return internals
}

test('文本缓存条数淘汰：__panelTextMeta 必须同步清理，不保留已淘汰条目的 partial 标记', async () => {
  const clock = captureTimers({ minDelay: 100, maxDelay: 200 })
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/text')) {
      const seq = Number(new URL(s, 'http://x').searchParams.get('seq'))
      return okRes({ seq, text: 'x', partial: true, partialFromSeq: 1 })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = cacheInternals(h)
    const { loadPanelText, clearPanelTextCache, panelTextMetaOf } = h.api.__test
    clearPanelTextCache()
    const load = async seq => {
      const p = loadPanelText(SID, seq)
      await clock.flush()
      return p
    }
    for (let seq = 0; seq < internals.PANEL_TEXT_CACHE_MAX; seq += 1) {
      assert.equal(await load(seq), 'x')
    }
    assert.ok(panelTextMetaOf(SID, 0), '前置：第 0 条应有 partial 元数据')
    assert.equal(internals.getStats().textEntries, internals.PANEL_TEXT_CACHE_MAX)
    // 第 401 条触发条数上限淘汰第 0 条；其 partial 元数据必须一起被清掉。
    assert.equal(await load(internals.PANEL_TEXT_CACHE_MAX), 'x')
    const stats = internals.getStats()
    assert.equal(stats.textEntries, internals.PANEL_TEXT_CACHE_MAX, '文本缓存条数保持上限')
    assert.equal(panelTextMetaOf(SID, 0), null, '已淘汰条目的 partial 元数据不得残留')
    assert.ok(panelTextMetaOf(SID, internals.PANEL_TEXT_CACHE_MAX), '新写入条目的 partial 元数据应保留')
  } finally {
    h.dispose()
    clock.restore()
  }
})

test('行表估算：计入 turnEndSeq 与 stage 字段，避免预算外内存无界增长', () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: async () => okRes({}) })
  try {
    const internals = cacheInternals(h)
    const base = internals.estimatePanelMessagesEntryBytes({ rows: [] })
    const turns = {}
    for (let i = 0; i < 1000; i += 1) turns[i] = i * 3
    const withTurns = internals.estimatePanelMessagesEntryBytes({ rows: [], turnEndSeq: turns })
    assert.ok(
      withTurns - base > 1000 * 24,
      `turnEndSeq 必须计入估算（base=${base} withTurns=${withTurns}）`,
    )
    const withStage = internals.estimatePanelMessagesEntryBytes({
      rows: [],
      stage: { kind: 'revert', seq: 1, count: 's'.repeat(2000) },
    })
    assert.ok(withStage - base > 4000, `stage 字符串字段必须计入估算（base=${base} withStage=${withStage}）`)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('行表缓存：setPanelMessagesStage 后刷新估算字节并按预算裁剪', async () => {
  const timers = quarantineTimers()
  const row = seq => ({ seq, role: 'user', snippet: '问', fullText: '答' })
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      const sid = new URL(s, 'http://x').searchParams.get('sessionId') || ''
      return okRes({
        session: { id: sid.replace(/^session-/, ''), title: 'T' },
        running: false,
        total: 1,
        cursor: 1,
        messages: [row(1)],
      })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = cacheInternals(h)
    const small = internals.estimatePanelMessagesEntryBytes({ rows: [row(1)] })
    internals.setBudgetsForTests({ messagesMaxBytes: small * 2 })
    try {
      await internals.loadPanelMessages(SID, 'compact')
      await internals.loadPanelMessages(SID_B, 'compact')
      assert.equal(internals.getStats().messageEntries, 2)
      const before = internals.getStats().messageBytes
      // A 的 stage 摘要携带大字段：更新后估算必须随之增长并触发预算裁剪（B 最旧被淘汰）。
      internals.setPanelMessagesStage(SID, { kind: 'revert', seq: 1, count: 's'.repeat(4000) })
      const entryA = internals.peekPanelMessages(SID, 'compact')
      const entryB = internals.peekPanelMessages(SID_B, 'compact')
      const stats = internals.getStats()
      const expectedA = internals.estimatePanelMessagesEntryBytes(entryA)
      assert.ok(expectedA > small * 2, '前置：带大 stage 的条目估算应超预算')
      assert.equal(stats.messageEntries, 1, 'stage 变大后超预算必须裁剪其它条目')
      assert.ok(entryA && entryA.stage && entryA.stage.kind === 'revert', '被更新的条目保留')
      assert.equal(entryB, null, '最久未用的 B 应被淘汰')
      assert.equal(stats.messageBytes, expectedA, 'getStats 必须反映 stage 更新后的估算字节')
      assert.ok(stats.messageBytes > before, 'stage 更新后 messageBytes 必须增长')
    } finally {
      internals.dropPanelMessages()
      internals.resetBudgetsForTests()
    }
  } finally {
    h.dispose()
    timers.restore()
  }
})
