/**
 * 0.80.16 · 回收站错误态重挂载保留 10s 重试 + 注入器忽略 stale 行表。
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

function makeBackend() {
  const state = { entries: [entry(1)], calls: 0, fail: false }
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
const warnCount = h => h.findAll(n => n.props && n.props.className === 'mopsTrashWarn').length

test('失败态卸载后 5s 内重挂载：保留普通计数并补回 10s 自动重试，恢复后更新计数', async () => {
  const timers = captureTimers({ minDelay: 5000, maxDelay: 12000 })
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.match(String(chipOf(h).props['aria-label']), /回收站 · 1/)

    be.state.fail = true
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { kind: 'restore' } }))
    await h.settle()
    assert.equal(chipOf(h).props['data-stale'], undefined, '不再显示 stale 错误态')
    assert.equal(warnCount(h), 0, '不再显示警告徽标')
    assert.equal(timers.live.filter(e => e.delay === RETRY_MS).length, 1)

    h.unmount()
    await h.settle()
    assert.equal(timers.live.filter(e => e.delay === RETRY_MS).length, 0, '卸载清理旧重试定时器')
    const callsBefore = be.state.calls

    // 5s 新鲜窗口内重挂载：命中 error 快照、不发请求，但必须重新排程 10s 重试。
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(be.state.calls, callsBefore, '5s 新鲜窗口内不重复请求')
    assert.equal(chipOf(h).props['data-stale'], undefined, '仍保持普通入口状态')
    assert.match(String(chipOf(h).props['aria-label']), /回收站 · 1/)
    assert.doesNotMatch(String(chipOf(h).props['aria-label']), /trash down|读取失败/)
    assert.equal(warnCount(h), 0)
    const retry = timers.live.find(e => e.delay === RETRY_MS)
    assert.ok(retry, '重挂载后必须补回 10s 自动重试定时器')

    be.state.fail = false
    be.state.entries = [entry(1), entry(2)]
    retry.cleared = true
    retry.fn()
    await new Promise(r => setTimeout(r, 0))
    await h.settle()
    assert.equal(be.state.calls, callsBefore + 1, '重试必须重新请求 /session/trash')
    assert.match(String(chipOf(h).props['aria-label']), /回收站 · 2/)
    assert.equal(warnCount(h), 0)
  } finally {
    h.unmount()
    timers.restore()
    h.dispose()
  }
})

test('fetchRows 忽略 stale:true 响应：不 adopt 旧行表，返回原 rowsCache', async () => {
  const at = src.indexOf('var fetchRows = (sidIn, opts) => {')
  const end = src.indexOf('// ═══ 0.9.1 宿主 node-key', at)
  assert.ok(at >= 0 && end > at, '找不到 fetchRows 闭包')
  const make = new Function(
    'bareSessionId',
    'rowsCache',
    'peekPanelMessages',
    'stageKeyOf',
    'anchorsMissingFromIndex',
    '__surfaceChangeAt',
    'adoptSurfaceRows',
    'invalidateMessagesMemo',
    'loadPanelMessages',
    'rowsFailureSid',
    'surfaceIdxRev',
    'refreshSlotBlocked',
    'missingForce',
    `${src.slice(at, end)}; return fetchRows`,
  )
  const run = async stale => {
    let adopted = 0
    let invalidated = 0
    const rowsCache = { sid: null, rows: null, at: 0 }
    const fetchRows = make(
      id => String(id || '').replace(/^session-/, ''),
      rowsCache,
      () => null,
      () => '',
      () => false,
      0,
      () => {
        adopted += 1
      },
      () => {
        invalidated += 1
      },
      async () => ({ stale, data: { stage: null }, rows: [{ seq: 99 }] }),
      null,
      0,
      () => {},
      {},
    )
    const result = await fetchRows('session-abc', { force: true })
    return { adopted, invalidated, result, rowsCache }
  }

  const stale = await run(true)
  assert.equal(stale.adopted, 0, 'stale 响应不得 adoptSurfaceRows')
  assert.equal(stale.result, stale.rowsCache, 'stale 时返回原行缓存')
  const fresh = await run(false)
  assert.equal(fresh.adopted, 1, '非 stale 响应必须正常 adopt')
})

test('refreshSurface 忽略 stale:true 响应：不 adopt、不重算隐藏、不触发 scan', async () => {
  const at = src.indexOf('var refreshTimer = null')
  const end = src.indexOf('var scan = () =>', at)
  assert.ok(at >= 0 && end > at, '找不到 refreshSurface 闭包')
  const run = async stale => {
    let adopted = 0
    let applied = 0
    let scanned = 0
    const rowsCache = { sid: null, rows: null, at: 0 }
    let scheduled = null
    const make = new Function(
      'rowsCache',
      'bareSessionId',
      '__currentSessionId',
      'peekPanelMessages',
      'loadPanelMessages',
      '__surfaceChangeAt',
      'adoptSurfaceRows',
      'applySurfaceVisibility',
      'scan',
      'document',
      'setTimeout',
      'clearTimeout',
      `${src.slice(at, end)}; return __refreshSurface`,
    )
    const refresh = make(
      rowsCache,
      id => String(id || '').replace(/^session-/, ''),
      'session-abc',
      () => null,
      async () => ({ stale, data: { stage: null }, rows: [{ seq: 99 }] }),
      0,
      () => {
        adopted += 1
      },
      () => {
        applied += 1
      },
      () => {
        scanned += 1
      },
      { body: {} },
      fn => {
        scheduled = fn
        return scheduled
      },
      () => {},
    )
    refresh('session-abc')
    assert.equal(typeof scheduled, 'function', '尾随定时器已排程')
    scheduled()
    await new Promise(r => setTimeout(r, 0))
    await new Promise(r => setTimeout(r, 0))
    return { adopted, applied, scanned }
  }

  const stale = await run(true)
  assert.equal(stale.adopted, 0, 'stale 响应不得 adoptSurfaceRows')
  assert.equal(stale.applied, 0, 'stale 响应不得 applySurfaceVisibility')
  assert.equal(stale.scanned, 0, 'stale 响应不得触发 scan')
  const fresh = await run(false)
  assert.equal(fresh.adopted, 1)
  assert.equal(fresh.applied, 1)
  assert.equal(fresh.scanned, 1)
})
