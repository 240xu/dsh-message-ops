/**
 * 0.80.15 · Trash 胶囊错误态文案与自动重试自愈。
 *
 * 背景：`/session/trash` 瞬时失败（404/HMR/500）且 entries=0 时，胶囊原用
 * `panel.loadFail`（「读取失败：」）作为可见标签，看起来像空错误；失败后也只在
 * 5 分钟兜底或回焦时才重试，可能长时间停在错误胶囊。
 *
 * 期望：
 *   · entries=0 且 error → 简短新 key（「回收站读取失败」），title/aria 仍带错误详情；
 *   · 有旧 entries → 保留「回收站 · N」+ 可见警告（0.80.7 语义）；
 *   · 有订阅者时失败排程一次 10s 重试（单 timer、不叠加），成功/卸载/无订阅者清除；
 *   · 不与 5min 兜底或 3s 回焦节流共用 timer。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { captureTimers } from './_timers.js'

const src = readSource()
const CHIP_ID = 'message-ops-trash-chip'
const CHANGED_EVENT = 'dsh-message-ops:changed'
const RETRY_MS = 10000

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

const entry = n => ({
  trashId: 'trash-' + n,
  sessionId: 'session-trash' + n,
  title: '回收站会话 ' + n,
  expiresAt: 1796651844395,
  state: 'trashed',
})

function makeBackend({ entries = [], fail = false } = {}) {
  const state = { entries: entries.slice(), calls: 0, fail }
  const fetch = async url => {
    const u = String(url)
    if (u.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (u.startsWith('/api/message-ops/session/trash')) {
      state.calls += 1
      if (state.fail) return res(500, { ok: false, error: 'trash down' })
      return okRes({ entries: state.entries.slice() })
    }
    return okRes({})
  }
  return { state, fetch }
}

const chipOf = h =>
  h.findAll(n => n.props && String(n.props.className || '').includes('mopsTrashChip'))[0]
const warnCount = h =>
  h.findAll(n => n.props && n.props.className === 'mopsTrashWarn').length
const focusEvent = h => h.g.window.dispatchEvent(new h.g.CustomEvent('focus'))
async function fireRetry(timers, h) {
  const retry = timers.live.find(e => e.delay === RETRY_MS)
  assert.ok(retry, '应存在一个待触发的 10s 自动重试')
  retry.cleared = true
  retry.fn()
  await new Promise(r => setTimeout(r, 0))
  await h.settle()
}

test('entries=0 且失败：胶囊用简短新文案，aria/title 仍带错误详情（不是「读取失败：」）', async () => {
  const timers = captureTimers({ minDelay: 5000, maxDelay: 12000 })
  const be = makeBackend({ entries: [], fail: true })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    const chip = chipOf(h)
    assert.ok(chip, '失败且无旧条目时也必须显示错误入口')
    const label = String(chip.props['aria-label'] || '')
    assert.match(label, /回收站读取失败/, '可见/可访问名称必须使用简短新 key')
    assert.match(label, /trash down/, 'aria-label 必须继续带错误详情')
    assert.doesNotMatch(label, /读取失败：/, '不得继续使用带冒号的 panel.loadFail')
    assert.match(String(chip.props.title || ''), /trash down/, 'title 暴露错误详情')
    assert.equal(String(chip.props['data-stale']), 'true')
    const text = h.textOf(chip)
    assert.match(text, /回收站读取失败/)
    assert.doesNotMatch(text, /回收站 · 0/, '没有旧条目时不应显示 0 计数')
    assert.equal(warnCount(h), 0, '零条目错误态由文案本身表达，不再叠加空错误警告标记')
  } finally {
    h.unmount()
    timers.restore()
    h.dispose()
  }
})

test('已有旧 entries 时保持「回收站 · N」+ 警告，并自动重试恢复后更新计数清除警告', async () => {
  const timers = captureTimers({ minDelay: 5000, maxDelay: 12000 })
  const be = makeBackend({ entries: [entry(1), entry(2)], fail: false })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.match(String(chipOf(h).props['aria-label']), /回收站 · 2/)
    assert.equal(warnCount(h), 0)

    be.state.fail = true
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { kind: 'restore' } }))
    await h.settle()
    let chip = chipOf(h)
    assert.ok(chip, '失败时保留旧条目入口')
    assert.match(String(chip.props['aria-label']), /回收站 · 2 · .*trash down/, '旧计数 + 错误详情保留')
    assert.equal(String(chip.props['data-stale']), 'true')
    assert.equal(warnCount(h), 1, '有旧条目时仍显示可见警告')

    // 自动重试：推进 10s 定时器，backend 恢复后计数更新、警告清除。
    be.state.fail = false
    be.state.entries = [entry(1), entry(2), entry(3)]
    const before = be.state.calls
    await fireRetry(timers, h)
    assert.equal(be.state.calls, before + 1, '失败后必须自动重试一次 /session/trash')
    chip = chipOf(h)
    assert.match(String(chip.props['aria-label']), /回收站 · 3/, '恢复后计数更新')
    assert.equal(warnCount(h), 0, '成功后警告清除')
    assert.equal(String(chip.props['data-stale'] || ''), '')
  } finally {
    h.unmount()
    timers.restore()
    h.dispose()
  }
})

test('自动重试是单 timer 不叠加：连续失败刷新只保留一个 10s 定时器', async () => {
  const timers = captureTimers({ minDelay: 5000, maxDelay: 12000 })
  const be = makeBackend({ entries: [], fail: true })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    const afterMount = timers.live.filter(e => e.delay === RETRY_MS)
    assert.equal(afterMount.length, 1, '失败后应排程恰好一个 10s 重试')
    for (let i = 0; i < 4; i += 1) {
      h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { kind: 'restore' } }))
      await h.settle()
      assert.equal(timers.live.filter(e => e.delay === RETRY_MS).length, 1, '多次失败不得叠加重试定时器')
    }
    // 自动重试仍失败时会排程下一次（仍只有一个），不会丢失自愈能力。
    await fireRetry(timers, h)
    assert.equal(timers.live.filter(e => e.delay === RETRY_MS).length, 1, '重试失败后仍只保留一个下一次重试')
  } finally {
    h.unmount()
    timers.restore()
    h.dispose()
  }
})

test('卸载/无订阅者清除自动重试定时器，不再发起请求', async () => {
  const timers = captureTimers({ minDelay: 5000, maxDelay: 12000 })
  const be = makeBackend({ entries: [], fail: true })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(timers.live.filter(e => e.delay === RETRY_MS).length, 1)
    const callsBefore = be.state.calls
    h.unmount()
    await h.settle()
    assert.equal(timers.live.filter(e => e.delay === RETRY_MS).length, 0, '卸载必须清除自动重试 timer')
    focusEvent(h)
    await h.settle()
    assert.equal(be.state.calls, callsBefore, '卸载后不得因重试/回焦再请求')
  } finally {
    h.unmount()
    timers.restore()
    h.dispose()
  }
})

test('成功加载清除尚未触发的失败重试定时器', async () => {
  const timers = captureTimers({ minDelay: 5000, maxDelay: 12000 })
  const be = makeBackend({ entries: [], fail: true })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(timers.live.filter(e => e.delay === RETRY_MS).length, 1)
    // 用户点击/事件触发一次成功刷新，应清除失败重试 timer。
    be.state.fail = false
    be.state.entries = [entry(1)]
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { kind: 'restore' } }))
    await h.settle()
    assert.match(String(chipOf(h).props['aria-label']), /回收站 · 1/)
    assert.equal(timers.live.filter(e => e.delay === RETRY_MS).length, 0, '成功后必须清除重试定时器')
  } finally {
    h.unmount()
    timers.restore()
    h.dispose()
  }
})
