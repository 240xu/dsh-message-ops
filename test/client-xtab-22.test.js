/**
 * 0.80.22 · 跨标签页 / 合并删除 / 管理端一致性审计（先 RED 后 GREEN）。
 *
 * 覆盖：
 *   · 合并删除客户端绕过 emitChanged 直接派发 CHANGED_EVENT 时，仍须向其它
 *     标签页广播 session-delete（否则其它标签页面板/回收站/管理端不刷新）；
 *   · xtab 协议支持 sessionIds 多 id（两种拼写归一），面板只在自己的会话被删时关闭；
 *   · 防抖窗口内 session-delete 与其它 kind 合并时不得丢掉删除语义；
 *   · 会话管理端收到本页/其它标签页 session-delete 后刷新列表。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { captureTimers, quarantineTimers } from './_timers.js'

const src = readSource()
const BARE_A = '61111111-1111-4222-8333-444455556666'
const BARE_B = '62222222-1111-4222-8333-444455556666'
const BARE_C = '63333333-1111-4222-8333-444455556666'
const SID_A = 'session-' + BARE_A
const SID_B = 'session-' + BARE_B
const SID_C = 'session-' + BARE_C
const CHANNEL = 'dsh-message-ops'
const CHANGED_EVENT = 'dsh-message-ops:changed'
const OPEN_EVENT = 'dsh-message-ops:open'
const PANEL_ID = 'message-ops-dialog'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

const row = seq => ({
  seq,
  role: 'user',
  snippet: '用户消息' + seq,
  time: 1790000000000 + seq,
  visible: true,
  shadowed: false,
  marker: false,
  range: null,
  id: 'm' + seq,
  turnStartSeq: null,
  restoreComplete: false,
  committed: false,
  superseded: false,
  replayed: false,
  replayedFrom: null,
})

function makeHub() {
  const channels = new Set()
  const sent = []
  const factory = page =>
    class StubBroadcastChannel {
      constructor(name) {
        this.name = String(name)
        this.page = page
        this.closed = false
        this.onmessage = null
        channels.add(this)
      }
      postMessage(data) {
        const payload = typeof structuredClone === 'function' ? structuredClone(data) : data
        sent.push({ page: this.page, data: payload })
        for (const other of Array.from(channels)) {
          if (other === this || other.closed || other.name !== this.name) continue
          if (typeof other.onmessage === 'function') other.onmessage({ data: payload })
        }
      }
      close() {
        this.closed = true
        channels.delete(this)
      }
    }
  return { factory, channels, sent }
}

const otherTabSender = hub => new (hub.factory('other'))(CHANNEL)

function panelFetch(calls) {
  return async url => {
    const u = String(url)
    calls.push(u)
    if (u.startsWith('/api/message-ops/messages')) {
      const sidParam = new URL('http://x' + u).searchParams.get('sessionId') || BARE_A
      return okRes({
        session: { id: sidParam.replace(/^session-/, ''), title: '会话', confirmTitle: '会话' },
        running: false,
        total: 1,
        cursor: 1,
        messages: [row(1)],
      })
    }
    if (u.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (u.startsWith('/api/message-ops/session/trash')) return okRes({ entries: [] })
    return okRes({})
  }
}

const panelEls = h => h.findAll(n => n.props && n.props.className === 'mopsPanel')

async function openPanel(h, sid = SID_A) {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: sid, title: '会话' } }))
  await h.settle()
}

// ── 1 · 合并删除客户端直接派发的 CHANGED_EVENT 必须跨页广播 ──────────────────
test('直接派发 CHANGED_EVENT（合并删除客户端路径）向其它标签页广播 session-delete', async () => {
  const timers = quarantineTimers()
  const hub = makeHub()
  const h = mountClient(src, {
    fetch: panelFetch([]),
    broadcastChannel: hub.factory('A'),
  })
  try {
    h.g.window.dispatchEvent(
      new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID_A, kind: 'session-delete' } }),
    )
    const hit = hub.sent.find(m => m.page === 'A' && m.data && m.data.kind === 'session-delete')
    assert.ok(hit, '合并删除客户端直接派发 CHANGED_EVENT 也必须向其它标签页广播')
    assert.equal(hit.data.sessionId, BARE_A, '广播 sessionId 归一为裸 uuid')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ── 2 · sessionIds 多 id + 两种拼写：只关闭/清理命中的会话 ──────────────────
test('xtab session-delete 带 sessionIds（含 session- 拼写）：只清命中会话缓存，不关闭无关面板', async () => {
  const timers = captureTimers({ minDelay: 200, maxDelay: 300 })
  const hub = makeHub()
  const calls = []
  const h = mountClient(src, {
    fetch: panelFetch(calls),
    broadcastChannel: hub.factory('B'),
  })
  try {
    const internals = h.api.__test.loadPanelText.__internals
    h.mount(h.component(PANEL_ID), {})
    await openPanel(h, SID_A)
    await internals.loadPanelMessages(SID_B, 'compact')
    await internals.loadPanelMessages(SID_C, 'compact')
    assert.ok(internals.peekPanelMessages(SID_A, 'compact'), '前置：A 有缓存')
    assert.ok(internals.peekPanelMessages(SID_B, 'compact'), '前置：B 有缓存')
    assert.ok(internals.peekPanelMessages(SID_C, 'compact'), '前置：C 有缓存')
    assert.equal(panelEls(h).length, 1, '前置：面板已打开')

    otherTabSender(hub).postMessage({
      v: 1,
      type: 'changed',
      source: 'tab-x',
      kind: 'session-delete',
      sessionIds: [SID_B, BARE_C],
    })
    await timers.flush()
    await h.settle()

    assert.equal(internals.peekPanelMessages(SID_B, 'compact'), null, '命中的 session- 拼写必须清理缓存')
    assert.equal(internals.peekPanelMessages(SID_C, 'compact'), null, '命中的裸 uuid 必须清理缓存')
    assert.ok(internals.peekPanelMessages(SID_A, 'compact'), '未命中的会话缓存必须保留')
    assert.equal(panelEls(h).length, 1, '删除的不是当前面板会话，面板不得被误关')
  } finally {
    h.unmount()
    h.dispose()
    timers.restore()
  }
})

// ── 3 · 防抖合并不得丢掉 session-delete 语义 ────────────────────────────────
test('防抖窗口内 session-delete 后紧跟 revert：合并投递仍关闭被删会话面板', async () => {
  const timers = captureTimers({ minDelay: 200, maxDelay: 300 })
  const hub = makeHub()
  const h = mountClient(src, {
    fetch: panelFetch([]),
    broadcastChannel: hub.factory('B'),
  })
  try {
    h.mount(h.component(PANEL_ID), {})
    await openPanel(h, SID_A)
    assert.equal(panelEls(h).length, 1, '前置：面板已打开')

    const sender = otherTabSender(hub)
    sender.postMessage({ v: 1, type: 'changed', source: 'tab-x', sessionId: SID_A, kind: 'session-delete' })
    sender.postMessage({ v: 1, type: 'changed', source: 'tab-x', sessionId: SID_A, kind: 'revert' })
    await timers.flush()
    await h.settle()

    assert.equal(panelEls(h).length, 0, '合并后仍必须保留 session-delete 语义（关闭面板）')
  } finally {
    h.unmount()
    h.dispose()
    timers.restore()
  }
})

// ── 4 · 会话管理端在 xtab session-delete 后刷新列表 ─────────────────────────
test('会话管理端收到另一标签页的 session-delete 广播后重拉 /list', async () => {
  const timers = captureTimers({ minDelay: 200, maxDelay: 300 })
  const hub = makeHub()
  let listCalls = 0
  const fetch = async url => {
    const u = String(url)
    if (u.endsWith('/session-manager/api/agent-tools')) {
      return okRes({ value: { available: false, tools: [], reason: 'none' } })
    }
    if (u.endsWith('/session-manager/api/list')) {
      listCalls += 1
      return okRes({
        value: { sessions: [{ id: 'session-' + BARE_A, title: '会话 A', archived: false, createdAt: 1, cwd: '/tmp' }] },
      })
    }
    return okRes({ value: {} })
  }
  const h = mountClient(src, { fetch, broadcastChannel: hub.factory('B') })
  try {
    h.document.documentElement = { lang: 'zh-CN' }
    h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
    await h.settle()
    assert.equal(listCalls, 1, '前置：管理端首拉 /list')

    otherTabSender(hub).postMessage({ v: 1, type: 'changed', source: 'tab-x', sessionId: SID_A, kind: 'session-delete' })
    await timers.flush()
    await h.settle()
    assert.equal(listCalls, 2, '收到跨页 session-delete 后管理端必须重拉 /list')
  } finally {
    h.unmount()
    h.dispose()
    timers.restore()
  }
})
