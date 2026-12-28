/**
 * 0.80.3 · 面板搜索竞态 / 失败 / 跨页刷新（真执行）。
 *
 * 旧实现的问题：
 *   · query / role 变化后到防抖请求落地前，列表继续显示上一轮 hits；
 *   · 响应只靠 effect cleanup 的 cancelled，无法按查询戳阻止更晚到达的旧响应
 *     （或旧错误）写入；
 *   · 失败时旧 hits 仍在列表里；
 *   · 跨标签页 / 本页写操作广播 / 数据刷新后，当前查询的 hits 从不再取。
 *
 * 本文件用 `_render.js` 真执行 OpsPanel：
 *   1. query / role 一变立即清空旧命中并进入加载态；
 *   2. 旧查询的成功/失败响应晚到都不得写入，也不得提前结束新查询的 loading；
 *   3. 最新查询失败时清空旧命中选择错误态，成功后再清掉错误；
 *   4. 本页 CHANGED 广播与跨标签页广播都会失效并重跑当前查询。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const BARE = '33333333-4444-4555-8666-888888888888'
const SID = 'session-' + BARE
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'
const CHANGED_EVENT = 'dsh-message-ops:changed'
const SEARCH_DEBOUNCE_MS = 200

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const urlParams = url => new URL('http://x' + url).searchParams

const row = (seq, role, snippet) => ({
  seq,
  role,
  visible: true,
  shadowed: false,
  snippet,
  fullText: snippet,
  time: 1790000000000 + seq,
})

function makeBackend() {
  const state = { searchRequests: [], pending: [], onSearch: null }
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: '搜索面板', confirmTitle: '搜索面板' },
        running: false,
        total: 2,
        messages: [row(2, 'user', '用户问题2'), row(3, 'assistant', '助手回答3')],
      })
    }
    if (s.startsWith('/api/message-ops/search')) {
      const p = urlParams(s)
      const entry = { q: p.get('q'), role: p.get('role'), url: s }
      state.searchRequests.push(entry)
      if (typeof state.onSearch === 'function') return state.onSearch(entry, state)
      return okRes({ results: [] })
    }
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    return okRes({})
  }
  return { state, fetch }
}

const searchInput = h => h.findAll(n => n.type === 'input' && n.props.className === 'mopsSearch')[0]
const messagesList = h => h.findAll(n => n.props && n.props.className === 'mopsList' && n.props['aria-label'])[0]
const roleChip = (h, label) =>
  h.findAll(n => n.type === 'button' && n.props.className === 'mopsChip' && h.textOf(n) === label)[0]

async function openPanel(h) {
  h.mount(h.component(PANEL), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '搜索面板' } }))
  await h.settle()
}

async function typeQuery(h, value) {
  searchInput(h).props.onChange({ target: { value } })
  h.flush()
}

async function waitDebounce(h, ms = SEARCH_DEBOUNCE_MS + 40) {
  await new Promise(resolve => setTimeout(resolve, ms))
  await h.settle()
}

/** 跨标签页广播桩（单个页面实例与一个外部发送端）。 */
function makeHub() {
  const channels = new Set()
  const factory = class StubBroadcastChannel {
    constructor(name) {
      this.name = String(name)
      this.closed = false
      this.onmessage = null
      channels.add(this)
    }
    postMessage(data) {
      const payload = typeof structuredClone === 'function' ? structuredClone(data) : JSON.parse(JSON.stringify(data))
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
  return { factory, channels }
}

test('query/role 变化立即清空旧命中并显示搜索中，不再等防抖结束才替换', async () => {
  const timers = quarantineTimers()
  const be = makeBackend()
  be.state.onSearch = entry => {
    if (entry.q === 'first') return okRes({ results: [{ seq: 2, role: 'user', snippet: '第一波命中' }] })
    if (entry.role === 'user') return okRes({ results: [{ seq: 2, role: 'user', snippet: '角色过滤命中' }] })
    return okRes({ results: [{ seq: 2, role: 'user', snippet: '第二波命中' }] })
  }
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openPanel(h)
    await typeQuery(h, 'first')
    await waitDebounce(h)
    assert.match(h.text(), /第一波命中/, '前置：第一轮搜索已落地')
    assert.equal(be.state.searchRequests.length, 1)

    // query 变化：同步清空旧 hits 并进入加载态（防抖窗口里也不能继续显示旧命中）
    await typeQuery(h, 'second')
    assert.doesNotMatch(h.text(), /第一波命中/, 'query 一变旧 hits 必须立刻消失')
    assert.match(h.text(), /搜索中…/, '清空后立即显示搜索中')
    assert.equal(messagesList(h).props['aria-busy'], 'true', '加载态必须反映在列表 aria-busy')
    assert.equal(be.state.searchRequests.length, 1, '防抖窗口内尚未发出新请求')
    await waitDebounce(h)
    assert.match(h.text(), /第二波命中/)

    // role 变化：同样立即清空旧 hits 并进入加载态
    const beforeRole = be.state.searchRequests.length
    roleChip(h, '用户').props.onClick({ preventDefault() {}, stopPropagation() {} })
    h.flush()
    assert.doesNotMatch(h.text(), /第二波命中/, 'role 一变旧 hits 必须立刻消失')
    assert.match(h.text(), /搜索中…/, 'role 变化后立即显示搜索中')
    await waitDebounce(h)
    assert.equal(be.state.searchRequests.length, beforeRole + 1)
    assert.equal(be.state.searchRequests.at(-1).role, 'user')
    assert.match(h.text(), /角色过滤命中/)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('搜索竞态：慢的旧查询成功/失败都不得覆盖新查询，也不得提前结束新查询 loading', async () => {
  const timers = quarantineTimers()
  const be = makeBackend()
  be.state.onSearch = entry =>
    new Promise(resolve => {
      be.state.pending.push({ entry, resolve })
    })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openPanel(h)
    await typeQuery(h, 'q-old')
    await waitDebounce(h)
    assert.equal(be.state.pending.length, 1)
    assert.equal(be.state.pending[0].entry.q, 'q-old')

    await typeQuery(h, 'q-new')
    await waitDebounce(h)
    assert.equal(be.state.pending.length, 2)
    assert.equal(be.state.pending[1].entry.q, 'q-new')

    // 旧查询先落地：既不得写入结果，也不得结束新查询的加载态
    be.state.pending[0].resolve(okRes({ results: [{ seq: 2, role: 'user', snippet: '旧命中' }] }))
    await h.settle()
    assert.doesNotMatch(h.text(), /旧命中/, '旧查询结果不得写入')
    assert.equal(messagesList(h).props['aria-busy'], 'true', '旧响应不得提前结束新查询 loading')

    // 新查询落地
    be.state.pending[1].resolve(okRes({ results: [{ seq: 3, role: 'assistant', snippet: '新命中' }] }))
    await h.settle()
    assert.match(h.text(), /新命中/, '最新查询结果写入')
    assert.doesNotMatch(h.text(), /旧命中/)
    assert.equal(messagesList(h).props['aria-busy'], undefined, '最新查询落地后不再 busy')

    // 旧查询失败晚到：不得显示错误，也不得覆盖已落地的新结果
    await typeQuery(h, 'q-will-fail')
    await waitDebounce(h)
    await typeQuery(h, 'q-ok')
    await waitDebounce(h)
    const failEntry = be.state.pending[2]
    const okEntry = be.state.pending[3]
    okEntry.resolve(okRes({ results: [{ seq: 2, role: 'user', snippet: '稳定命中' }] }))
    await h.settle()
    assert.match(h.text(), /稳定命中/)
    failEntry.resolve(res(500, { ok: false, error: '旧查询爆炸' }))
    await h.settle()
    assert.doesNotMatch(h.text(), /旧查询爆炸/, '旧查询失败不得显示错误')
    assert.doesNotMatch(h.text(), /搜索失败/, '旧查询失败不得进入错误态')
    assert.match(h.text(), /稳定命中/, '旧查询失败不得擦掉新结果')

    // 最新查询失败：清空旧结果、只显示错误
    await typeQuery(h, 'q-fail')
    await waitDebounce(h)
    be.state.pending[4].resolve(res(500, { ok: false, error: '最新爆炸' }))
    await h.settle()
    assert.doesNotMatch(h.text(), /稳定命中/, '错误态不得保留旧结果')
    assert.match(h.text(), /搜索失败：最新爆炸/, '最新查询失败必须报告错误')
    assert.equal(messagesList(h).props['aria-busy'], undefined, '失败落地后不得永久 busy')

    // 下一次成功清掉错误
    await typeQuery(h, 'q-recover')
    await waitDebounce(h)
    be.state.pending[5].resolve(okRes({ results: [{ seq: 2, role: 'user', snippet: '恢复命中' }] }))
    await h.settle()
    assert.match(h.text(), /恢复命中/)
    assert.doesNotMatch(h.text(), /搜索失败/, '成功后不得残留搜索错误')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('本页 CHANGED 广播：立即失效旧 hits 并重跑当前查询', async () => {
  const timers = quarantineTimers()
  const be = makeBackend()
  let call = 0
  be.state.onSearch = () => {
    call += 1
    return okRes({
      results: [{ seq: 2, role: 'user', snippet: call === 1 ? '旧搜索命中' : '刷新搜索命中' }],
    })
  }
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openPanel(h)
    await typeQuery(h, 'alpha')
    await waitDebounce(h)
    assert.match(h.text(), /旧搜索命中/)
    assert.equal(be.state.searchRequests.length, 1)

    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT))
    h.flush()
    assert.doesNotMatch(h.text(), /旧搜索命中/, 'CHANGED 到达后旧 hits 必须立即失效')
    assert.match(h.text(), /搜索中…/, '失效后进入加载态')
    await waitDebounce(h)
    assert.equal(be.state.searchRequests.length, 2, 'CHANGED 后必须重跑当前查询')
    assert.equal(be.state.searchRequests[1].q, 'alpha')
    assert.match(h.text(), /刷新搜索命中/)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('跨标签页广播：刷新数据后当前搜索会重跑（即使 /messages 命中缓存也要失效 hits）', async () => {
  const timers = quarantineTimers()
  const hub = makeHub()
  const be = makeBackend()
  let call = 0
  be.state.onSearch = () => {
    call += 1
    return okRes({
      results: [{ seq: 2, role: 'user', snippet: call === 1 ? '跨页旧命中' : '跨页新命中' }],
    })
  }
  const h = mountClient(src, { fetch: be.fetch, broadcastChannel: hub.factory })
  try {
    await openPanel(h)
    await typeQuery(h, 'beta')
    await waitDebounce(h)
    assert.match(h.text(), /跨页旧命中/)
    assert.equal(be.state.searchRequests.length, 1)

    const sender = new (h.g.window.BroadcastChannel)('dsh-message-ops')
    sender.postMessage({ v: 1, type: 'changed', source: 'external-tab', sessionId: BARE, kind: 'revert' })
    // 等跨标签页总线 250ms 尾随防抖投递刷新：轮询可观测状态，不赌固定 300ms 墙钟。
    const invalidated = await waitFor(
      async () => {
        await h.settle()
        return !/跨页旧命中/.test(h.text())
      },
      { timeoutMs: 5000, stepMs: 25 },
    )
    assert.equal(invalidated, true, '跨页刷新后旧 hits 必须失效')
    const rerun = await waitFor(
      async () => {
        await h.settle()
        return be.state.searchRequests.length === 2 && /跨页新命中/.test(h.text())
      },
      { timeoutMs: 5000, stepMs: 25 },
    )
    assert.equal(rerun, true, '跨页刷新后必须重跑当前查询')
    assert.equal(be.state.searchRequests[1].q, 'beta')
    assert.match(h.text(), /跨页新命中/)
  } finally {
    h.dispose()
    timers.restore()
  }
})
