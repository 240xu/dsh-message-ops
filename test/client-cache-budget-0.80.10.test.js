/**
 * 0.80.10 · 客户端缓存字节预算 / 关闭回焦定时器 / 共享行表引用契约回归。
 *
 *   · `__panelTextCache` 与 `__panelMessages` 在条数上限之外增加字节预算，
 *     超预算按 LRU 淘汰最久未用条目、保留最新/当前条目（单条超预算也不裁空）；
 *   · 命中（读取/再次加载）刷新 LRU 顺序，小缓存与条数上限行为不变；
 *   · 估算只按字符串长度/行数 O(n) 单趟扫描，不反复序列化；
 *   · 面板关闭 cleanup 的回焦定时器纳入 `panelTimersRef`，卸载/重开时取消，
 *     不再出现卸载后的延迟聚焦；
 *   · `loadPanelMessages` 返回行表与缓存共享引用（只读契约）：
 *     `applyStageToRows` 等只读消费不得污染缓存条目。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { captureTimers, quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-0b0d0000-1111-4222-8333-444455556666'
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

function cacheInternals(h) {
  const loadPanelText = h.api.__test && h.api.__test.loadPanelText
  assert.equal(typeof loadPanelText, 'function', '前置：__test.loadPanelText 必须导出')
  const internals = loadPanelText.__internals
  assert.ok(internals && typeof internals === 'object', 'loadPanelText.__internals 必须导出缓存预算测试面')
  return internals
}

// ── 1 · 字节预算阈值与文本缓存 ──────────────────────────────────────────────
test('缓存字节预算：默认阈值在约定区间，文本缓存超预算按 LRU 淘汰且保留最新', async () => {
  const clock = captureTimers({ minDelay: 100, maxDelay: 200 })
  const textCalls = []
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/text')) {
      const seq = Number(new URL(s, 'http://x').searchParams.get('seq'))
      textCalls.push(seq)
      return okRes({ seq, text: 'x'.repeat(400) })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = cacheInternals(h)
    const textBudget = internals.PANEL_TEXT_CACHE_MAX_BYTES
    const msgBudget = internals.PANEL_MESSAGES_CACHE_MAX_BYTES
    assert.ok(textBudget >= 32 * 1024 * 1024 && textBudget <= 64 * 1024 * 1024, '文本缓存字节预算应在 32–64MB，实际 ' + textBudget)
    assert.ok(msgBudget >= 64 * 1024 * 1024 && msgBudget <= 128 * 1024 * 1024, '行表缓存字节预算应在 64–128MB，实际 ' + msgBudget)
    assert.equal(internals.PANEL_TEXT_CACHE_MAX, 400)
    assert.equal(internals.PANEL_MESSAGES_CACHE_MAX, 8)

    const { loadPanelText, clearPanelTextCache } = h.api.__test
    clearPanelTextCache()
    // 每条 400 字符 ≈ 864 估算字节；预算 1800 恰好容纳 2 条。
    internals.setBudgetsForTests({ textMaxBytes: 1800 })
    try {
      const load = async seq => {
        const p = loadPanelText(SID, seq)
        await clock.flush()
        return p
      }
      assert.equal(await load(0), 'x'.repeat(400))
      assert.equal(await load(1), 'x'.repeat(400))
      assert.equal(internals.getStats().textEntries, 2)
      // 命中 0：不发请求，且把 0 刷新为最近使用。
      assert.equal(await load(0), 'x'.repeat(400))
      assert.equal(textCalls.length, 2, '缓存命中不得发请求')
      // 写入第 3 条：超预算 → 淘汰最久未用的 1，0/2 保留。
      assert.equal(await load(2), 'x'.repeat(400))
      assert.equal(textCalls.length, 3)
      const stats = internals.getStats()
      assert.equal(stats.textEntries, 2, '文本缓存必须按字节预算收敛到 2 条')
      assert.ok(stats.textBytes <= 1800, '估算字节必须回到预算内，实际 ' + stats.textBytes)
      assert.equal(await load(0), 'x'.repeat(400))
      assert.equal(textCalls.length, 3, '刚命中的 0 不得被淘汰')
      assert.equal(await load(2), 'x'.repeat(400))
      assert.equal(textCalls.length, 3, '最新写入的 2 不得被淘汰')
      assert.equal(await load(1), 'x'.repeat(400))
      assert.equal(textCalls.length, 4, '最久未用的 1 应被淘汰并重新拉取')

      // 单条超预算仍保留（不把缓存裁空 → 避免每条都冷读）。
      internals.setBudgetsForTests({ textMaxBytes: 100 })
      assert.equal(await load(9), 'x'.repeat(400))
      const single = internals.getStats()
      assert.equal(single.textEntries, 1, '单条超预算仍保留最近一条')
      assert.ok(single.textBytes > 100, '单条超预算估算值高于预算仍被保留')
    } finally {
      internals.resetBudgetsForTests()
    }
  } finally {
    h.dispose()
    clock.restore()
  }
})

// ── 2 · 行表缓存字节预算 + LRU ───────────────────────────────────────────────
test('行表缓存：超字节预算按 LRU 淘汰，保留最新会话；大行表与 snippet/fullText 计入估算', async () => {
  const timers = quarantineTimers()
  const calls = []
  let bigRows = null
  const row = (seq, chars) => ({
    seq,
    role: 'user',
    visible: true,
    shadowed: false,
    snippet: 's'.repeat(chars),
    fullText: 'f'.repeat(chars),
  })
  const fetch = async url => {
    const s = String(url)
    calls.push(s)
    if (s.startsWith('/api/message-ops/messages')) {
      const sid = new URL(s, 'http://x').searchParams.get('sessionId')
      const bare = sid.replace(/^session-/, '')
      if (bigRows) {
        const gc = Number(new URL(s, 'http://x').searchParams.get('since'))
        const rows = bigRows
        if (Number.isSafeInteger(gc)) {
          return okRes({
            session: { id: bare, title: 'T' },
            running: false,
            total: rows.length,
            cursor: rows.length,
            messages: rows.filter(r => r.seq > gc),
          })
        }
        return okRes({ session: { id: bare, title: 'T' }, running: false, total: rows.length, cursor: rows.length, messages: rows })
      }
      const rows = [{ seq: 1, ...row(1, 60) }]
      return okRes({
        session: { id: bare, title: 'T' },
        running: false,
        total: 1,
        cursor: 1,
        messages: rows,
      })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = cacheInternals(h)
    // 估算口径：单行 fullText+snippet 计 2 字节/字符，行数与文本都计入。
    const oneSmall = internals.estimatePanelMessagesEntryBytes({ rows: [row(1, 10)] })
    const oneBig = internals.estimatePanelMessagesEntryBytes({ rows: [row(1, 500)] })
    assert.ok(oneBig > oneSmall + 1900, `snippet/fullText 必须计入估算：${oneSmall} vs ${oneBig}`)
    const manyRows = Array.from({ length: 100 }, (_, i) => ({ seq: i + 1, snippet: 'a', fullText: 'b' }))
    const manyBytes = internals.estimatePanelMessagesEntryBytes({ rows: manyRows })
    const singleRowBytes = internals.estimatePanelMessagesEntryBytes({ rows: manyRows.slice(0, 1) })
    assert.ok(manyBytes > singleRowBytes * 20, '行数必须计入估算')

    const sidA = 'session-aaaa0000-1111-4222-8333-444455556666'
    const sidB = 'session-bbbb0000-1111-4222-8333-444455556666'
    const sidC = 'session-cccc0000-1111-4222-8333-444455556666'
    const entryBytes = internals.estimatePanelMessagesEntryBytes({ rows: [{ seq: 1, ...row(1, 60) }] })
    // 预算恰好容纳 2 条（含一点余量），第 3 条触发淘汰。
    internals.setBudgetsForTests({ messagesMaxBytes: entryBytes * 2 + 64 })
    try {
      await internals.loadPanelMessages(sidA, 'compact')
      await internals.loadPanelMessages(sidB, 'compact')
      assert.equal(internals.getStats().messageEntries, 2)
      // 命中 A（peek 刷新 LRU）→ 再写 C 时应淘汰 B，保留 A 与 C。
      assert.ok(internals.peekPanelMessages(sidA, 'compact'), 'A 应存在')
      await internals.loadPanelMessages(sidC, 'compact')
      const stats = internals.getStats()
      assert.equal(stats.messageEntries, 2, '行表缓存必须按字节预算收敛到 2 条')
      assert.ok(stats.messageBytes <= entryBytes * 2 + 64, '行表估算字节必须回到预算内')
      assert.ok(internals.peekPanelMessages(sidA, 'compact'), '命中过的 A 不得被淘汰')
      assert.ok(internals.peekPanelMessages(sidC, 'compact'), '最新的 C 不得被淘汰')
      assert.equal(internals.peekPanelMessages(sidB, 'compact'), null, '最久未用的 B 应被淘汰')
      const before = calls.length
      await internals.loadPanelMessages(sidA, 'compact')
      assert.equal(calls.length, before + 1)
      assert.match(calls[calls.length - 1], /since=1/, 'A 命中缓存时必须走 since 增量，而不是全量')
      await internals.loadPanelMessages(sidB, 'compact')
      assert.equal(calls.length, before + 2)
      assert.doesNotMatch(calls[calls.length - 1], /[?&]since=/, '被淘汰的 B 只能重新全量加载')

      // 大行表：100 行 × 2 字段文本 ≈ 数十 KB，远超 2000 字节预算 → 只保留最新一条。
      internals.dropPanelMessages()
      internals.setBudgetsForTests({ messagesMaxBytes: 2000 })
      bigRows = Array.from({ length: 100 }, (_, i) => row(i + 1, 120))
      try {
        await internals.loadPanelMessages(sidA, 'compact')
        assert.ok(internals.getStats().messageBytes > 2000, '单条大行表估算必须超预算')
        await internals.loadPanelMessages(sidB, 'compact')
        assert.equal(internals.getStats().messageEntries, 1, '大行表超预算时旧会话必须被淘汰，只保留最新')
        assert.ok(internals.peekPanelMessages(sidB, 'compact'), '最新大行表会话应保留')
        assert.equal(internals.peekPanelMessages(sidA, 'compact'), null, '旧大行表会话应被淘汰')
      } finally {
        bigRows = null
      }
    } finally {
      internals.dropPanelMessages()
      internals.resetBudgetsForTests()
    }
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('行表缓存：默认预算下小缓存与 8 条上限行为不变', async () => {
  const timers = quarantineTimers()
  const fetch = async url => {
    const s = String(url)
    if (!s.startsWith('/api/message-ops/messages')) return okRes({})
    const sid = new URL(s, 'http://x').searchParams.get('sessionId')
    return okRes({ session: { id: sid, title: 'T' }, running: false, total: 1, cursor: 1, messages: [{ seq: 1, role: 'user', snippet: '小', fullText: '小' }] })
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = cacheInternals(h)
    for (let i = 0; i < 8; i += 1) await internals.loadPanelMessages('session-small-' + i, 'compact')
    assert.equal(internals.getStats().messageEntries, 8, '8 条以内全部保留')
    await internals.loadPanelMessages('session-small-8', 'compact')
    assert.equal(internals.getStats().messageEntries, 8, '超过 8 条仍按条数上限淘汰')
    assert.ok(internals.peekPanelMessages('session-small-8', 'compact'), '最新条目必须保留')
    assert.equal(internals.peekPanelMessages('session-small-0', 'compact'), null, '最旧条目应被淘汰')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ── 3 · 估算开销回归（不序列化、线性单趟）────────────────────────────────────
test('估算开销：3000 行行表估算不调用 JSON.stringify，单次耗时低', () => {
  const fetch = async () => okRes({})
  const h = mountClient(src, { fetch })
  try {
    const internals = cacheInternals(h)
    const rows = Array.from({ length: 3000 }, (_, i) => ({
      seq: i + 1,
      role: i % 2 ? 'assistant' : 'user',
      snippet: '摘要'.repeat(40),
      fullText: '全文'.repeat(300),
      pendingTurns: i % 50 === 0 ? [{ upTo: i, count: 1, preview: 'p'.repeat(60) }] : undefined,
    }))
    const entry = { rows }
    const original = JSON.stringify
    let stringifyCalls = 0
    JSON.stringify = (...args) => {
      stringifyCalls += 1
      return original(...args)
    }
    let bytes = 0
    try {
      bytes = internals.estimatePanelMessagesEntryBytes(entry)
      for (let i = 0; i < 20; i += 1) internals.estimatePanelMessagesEntryBytes(entry)
    } finally {
      JSON.stringify = original
    }
    assert.equal(stringifyCalls, 0, '字节估算不得依赖 JSON.stringify 序列化整表')
    assert.ok(bytes > 3000 * 128, '估算值应随行数/文本增长')
    const estimate = internals.estimatePanelMessagesEntryBytes
    // 纯内存微基准在高负载（loadavg≈20 双跑）下单次 200 连跑平均偶超 5ms（实测 5.16ms）。
    // 改为 5 轮交替采样取中位数（单轮被抢占不判红），并用同进程同负载的「同形行表长度扫描」
    // 做校准：预算下限保留 5ms（空闲机严格度不变），高负载时随基线成比例放大。
    // 退化仍会被抓住：改成 JSON.stringify 估算约 24ms（且上方另有 stringifyCalls=0 断言）。
    const scanBaseline = () => {
      let n = 0
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]
        n += row.snippet.length + row.fullText.length
        if (row.pendingTurns) {
          for (let j = 0; j < row.pendingTurns.length; j += 1) n += row.pendingTurns[j].preview.length
        }
      }
      return n
    }
    const measurePerCall = (fn, loops) => {
      const started = process.hrtime.bigint()
      for (let i = 0; i < loops; i += 1) fn()
      return Number(process.hrtime.bigint() - started) / 1e6 / loops
    }
    const median = samples => {
      const sorted = [...samples].sort((a, b) => a - b)
      return sorted[Math.floor(sorted.length / 2)]
    }
    for (let i = 0; i < 20; i += 1) {
      estimate(entry)
      scanBaseline()
    }
    const estimateSamples = []
    const baselineSamples = []
    for (let round = 0; round < 5; round += 1) {
      baselineSamples.push(measurePerCall(scanBaseline, 200))
      estimateSamples.push(measurePerCall(() => estimate(entry), 40))
    }
    const perCall = median(estimateSamples)
    const baselinePerCall = median(baselineSamples)
    const budgetMs = Math.max(5, baselinePerCall * 100)
    assert.ok(
      perCall < budgetMs,
      `3000 行估算单次中位 ${perCall.toFixed(3)}ms 超过预算 ${budgetMs.toFixed(3)}ms（5 轮样本 ${estimateSamples.map(v => v.toFixed(3)).join('/')}ms；校准基线中位 ${baselinePerCall.toFixed(3)}ms）`,
    )
    // 文本估算也是 O(1) 长度计算。
    const text = 'x'.repeat(10000)
    assert.equal(internals.estimatePanelTextBytes(text), internals.estimatePanelTextBytes(text))
    assert.ok(internals.estimatePanelTextBytes(text) >= 20000)
  } finally {
    h.dispose()
  }
})

// ── 4 · 关闭回焦定时器纳入取消面 ─────────────────────────────────────────────
function panelFetch() {
  return async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: SID, title: 'T' },
        running: false,
        total: 1,
        messages: [{ seq: 2, role: 'user', visible: true, shadowed: false, snippet: '问', fullText: '问' }],
      })
    }
    if (s.startsWith('/api/message-ops/stage/state')) return okRes({ stage: null })
    return okRes({})
  }
}

function pressWindowKey(h, key) {
  const ev = { key, preventDefault() {}, stopPropagation() {} }
  for (const fn of h.g.window._listeners.get('keydown') || []) fn(ev)
}

function mountPanelForFocus(h) {
  h.mount(h.component(PANEL), {})
  return h
}

test('关闭回焦：正常关闭仍归还焦点；卸载后挂起的回焦定时器必须被取消', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: panelFetch() })
  try {
    mountPanelForFocus(h)
    await h.settle()
    let focusCount = 0
    const trigger = {
      tagName: 'BUTTON',
      getAttribute: () => null,
      focus() {
        focusCount += 1
        h.document.activeElement = this
      },
    }
    // 第一次打开/关闭：焦点正常归还触发元素。
    h.document.activeElement = trigger
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: 'T' } }))
    await h.settle()
    pressWindowKey(h, 'Escape')
    await h.settle()
    await new Promise(r => setTimeout(r, 10))
    assert.equal(h.document.activeElement, trigger, '正常关闭后焦点必须归还触发元素')
    assert.equal(focusCount, 1)

    // 第二次打开/关闭：关闭后、回焦定时器尚未触发前卸载组件 → 不得再延迟聚焦。
    h.document.activeElement = trigger
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: 'T' } }))
    await h.settle()
    pressWindowKey(h, 'Escape')
    h.flush() // 关闭已提交、cleanup 已排程 setTimeout(0) 回焦
    const sentinel = { tagName: 'DIV', focus() { h.document.activeElement = this } }
    h.document.activeElement = sentinel
    h.unmount()
    await new Promise(r => setTimeout(r, 10))
    assert.equal(focusCount, 1, '卸载后不得再执行延迟回焦')
    assert.equal(h.document.activeElement, sentinel, '卸载后焦点不得被旧面板抢走')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('关闭回焦：关闭后立即重新打开面板时旧回焦定时器被取消', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: panelFetch() })
  try {
    mountPanelForFocus(h)
    await h.settle()
    let focusCount = 0
    const trigger = {
      tagName: 'BUTTON',
      getAttribute: () => null,
      focus() {
        focusCount += 1
        h.document.activeElement = this
      },
    }
    h.document.activeElement = trigger
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: 'T' } }))
    await h.settle()
    pressWindowKey(h, 'Escape')
    h.flush() // cleanup 排程旧回焦
    // 同一帧内重新打开：打开处理应先清掉上一轮挂起的回焦定时器。
    const sentinel = { tagName: 'DIV', focus() { h.document.activeElement = this } }
    h.document.activeElement = sentinel
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: 'T' } }))
    h.flush()
    await new Promise(r => setTimeout(r, 10))
    assert.equal(focusCount, 0, '重新打开后不得再执行上一轮关闭的延迟回焦')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ── 5 · loadPanelMessages 共享行表引用契约（只读消费不得污染缓存）───────────
test('行表缓存只读契约：applyStageToRows 不污染共享缓存行，面板加载后缓存仍为原始行', async () => {
  const timers = quarantineTimers()
  const rows = [
    { seq: 1, role: 'user', visible: true, shadowed: false, ownShadowed: false, editShadowed: false, snippet: '一', fullText: '一' },
    { seq: 2, role: 'assistant', visible: true, shadowed: false, ownShadowed: false, editShadowed: false, snippet: '二', fullText: '二' },
  ]
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: SID, title: 'T' }, running: false, total: rows.length, cursor: 2, messages: rows })
    }
    if (s.startsWith('/api/message-ops/stage/state')) return okRes({ stage: null })
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = cacheInternals(h)
    const loaded = await internals.loadPanelMessages(SID, 'compact')
    const entry = internals.peekPanelMessages(SID, 'compact')
    assert.ok(entry && Array.isArray(entry.rows), '缓存条目应有行表')
    assert.equal(loaded.rows, entry.rows, '契约：返回行表与缓存共享同一数组引用（不整表拷贝）')
    const { applyStageToRows } = h.api.__test
    const staged = applyStageToRows(loaded.rows, { kind: 'revert', seq: 2 })
    assert.notEqual(staged, loaded.rows, '有 stage 必须返回新数组')
    assert.equal(staged[1].staged, true)
    const cached = internals.peekPanelMessages(SID, 'compact').rows
    assert.equal(cached[1].staged, undefined, 'applyStageToRows 不得把 staged 写回缓存行')
    assert.equal(cached[1].shadowed, false, '缓存行原始 shadowed 不得被改动')
    assert.equal(cached[1].visible, true)
    // 无 stage 且缓存无本地 staged 行：返回原引用，不制造整表拷贝。
    assert.equal(applyStageToRows(cached, null), cached, '无 stage 时不得复制整表')
    // setPanelMessagesStage 只更新条目 stage 摘要，不改行表。
    internals.setPanelMessagesStage(SID, { kind: 'delete', seq: 1 })
    const afterStage = internals.peekPanelMessages(SID, 'compact')
    assert.equal(afterStage.rows, cached, 'setPanelMessagesStage 不得替换/改写行表引用')
    assert.equal(afterStage.stage.kind, 'delete')
    assert.equal(afterStage.rows[0].staged, undefined)
  } finally {
    h.dispose()
    timers.restore()
  }
})
