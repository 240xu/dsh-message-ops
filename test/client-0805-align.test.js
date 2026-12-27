/**
 * 0.80.5 · 客户端对齐回归（报告 §5 遗留）。
 *
 * 覆盖：
 *   1. `useUiPrefs` 只对 `prefs` / 无 kind 的 CHANGED 事件重读 `/prefs`；
 *   2. 面板 `partialInfo` 在切会话/关闭/重新加载失败时清空；
 *   3. 合并 `DeleteSessionDialog` 请求超时与成功广播 `kind:'session-delete'`；
 *   4. `/search` 的 `partialReason:'derive-degraded'` 专属文案与 i18n 键序；
 *   5. 同模块重复 apply 的共享资源引用计数释放（双 apply / 单 ctx 卸载 / 双卸载）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource, blockAt } from './_source.js'
import { quarantineTimers, captureTimers, withClockOffset } from './_timers.js'

const src = readSource()
const CHANGED_EVENT = 'dsh-message-ops:changed'
const OPEN_EVENT = 'dsh-message-ops:open'
const CHIP_ID = 'message-ops-trash-chip'
const PANEL = 'message-ops-dialog'
const BARE_A = '11111111-2222-4333-8444-555566667777'
const BARE_B = '99999999-8888-4777-8666-555544443333'
const SID_A = 'session-' + BARE_A
const SID_B = 'session-' + BARE_B

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

const row = (seq, role, snippet) => ({
  seq,
  role,
  visible: true,
  shadowed: false,
  snippet,
  fullText: snippet,
  time: 1790000000000 + seq,
})

// ═══════════════════════════════════════════════════════════════════════════
// 1 · useUiPrefs CHANGED 过滤
// ═══════════════════════════════════════════════════════════════════════════
test('useUiPrefs：删会话/回滚等 CHANGED 不重读 /prefs；prefs 与无 kind 旧事件仍重读', async () => {
  const timers = quarantineTimers()
  const state = { prefsCalls: 0 }
  const h = mountClient(src, {
    fetch: async url => {
      const u = String(url)
      if (u.startsWith('/api/message-ops/prefs')) {
        state.prefsCalls += 1
        return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
      }
      if (u.startsWith('/api/message-ops/session/trash')) return okRes({ entries: [] })
      return okRes({})
    },
  })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(state.prefsCalls, 1, '挂载时读一次 /prefs')

    const send = async detail => {
      h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail }))
      await h.settle()
    }
    await send({ kind: 'session-delete', sessionId: SID_A })
    await send({ kind: 'revert', sessionId: SID_A })
    await send({ kind: 'restore', sessionId: SID_A })
    await send({ kind: 'session-purge' })
    await send({ kind: 'edit', sessionId: SID_A })
    assert.equal(state.prefsCalls, 1, '非 prefs 的 CHANGED 事件不得重读 /prefs')

    await send({ kind: 'prefs' })
    assert.equal(state.prefsCalls, 2, 'prefs 变更仍应重读 /prefs')
    await send(null)
    assert.equal(state.prefsCalls, 3, '无 detail 的旧 CHANGED 事件（兼容）应重读 /prefs')
    await send({ sessionId: SID_A })
    assert.equal(state.prefsCalls, 4, '无 kind 的旧事件（兼容）应重读 /prefs')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · 面板 partialInfo 重置
// ═══════════════════════════════════════════════════════════════════════════
function partialRow(seq) {
  return row(seq, 'user', '消息' + seq)
}

function panelBackend({ partialA = true, onMessages } = {}) {
  const state = { fail: false, hangB: false, resolves: [] }
  const fetch = async (url, init) => {
    const u = String(url)
    if (u.startsWith('/api/message-ops/messages')) {
      const p = new URL('http://x' + u).searchParams
      const sid = String(p.get('sessionId') || '')
      if (typeof onMessages === 'function') return onMessages({ sid, params: p, state, init })
      if (state.fail) return res(500, { ok: false, error: 'boom' })
      if (sid.includes(BARE_B) && state.hangB) {
        return new Promise((resolve, reject) => {
          state.resolves.push({ resolve, reject })
        })
      }
      const body = {
        session: { id: sid.replace(/^session-/, ''), title: '会话', confirmTitle: '会话' },
        running: false,
        total: 2,
        messages: [partialRow(1), partialRow(2)],
      }
      if (partialA && sid.includes(BARE_A)) {
        body.partial = true
        body.partialReason = 'log-too-large'
        body.partialWindowBytes = 2 * 1048576
      }
      return okRes(body)
    }
    if (u.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (u.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (u.startsWith('/api/message-ops/session/trash')) return okRes({ entries: [] })
    return okRes({})
  }
  return { state, fetch }
}

const partialBanner = h => h.findAll(n => n.props && n.props.className === 'mopsPartial')[0]

test('面板 partialInfo：切到新会话（加载中/失败）不得把上个会话的只读尾窗横幅带过来', async () => {
  const timers = quarantineTimers()
  const be = panelBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID_A, title: '会话 A' } }))
    await h.settle()
    assert.ok(partialBanner(h), '前置：会话 A 渲染只读尾窗横幅')

    be.state.hangB = true
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID_B, title: '会话 B' } }))
    await h.settle()
    assert.equal(partialBanner(h), undefined, '切到会话 B 加载中不得显示 A 的 partial 横幅')
    assert.equal(be.state.resolves.length, 1)

    be.state.resolves[0].reject(new Error('boom'))
    await h.settle()
    assert.equal(partialBanner(h), undefined, '会话 B 加载失败后也不得残留 A 的 partial 横幅')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('面板 partialInfo：重新加载失败后清空旧 partial 横幅', async () => {
  const timers = captureTimers({ minDelay: 200, maxDelay: 300 })
  const be = panelBackend()
  const channels = new Set()
  const factory = class StubBroadcastChannel {
    constructor(name) {
      this.name = String(name)
      this.closed = false
      this.onmessage = null
      channels.add(this)
    }
    postMessage(data) {
      const payload = typeof structuredClone === 'function' ? structuredClone(data) : data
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
  const h = mountClient(src, { fetch: be.fetch, broadcastChannel: factory })
  try {
    h.document.documentElement = { lang: 'zh-CN' }
    h.mount(h.component(PANEL), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID_A, title: '会话 A' } }))
    await new Promise(r => setTimeout(r, 0))
    await h.settle()
    assert.ok(partialBanner(h), '前置：会话 A 渲染只读尾窗横幅')

    // 读合并窗口（MSG_COALESCE_MS=1000）已结算的 /messages 会复用缓存；拨快时钟越过窗口，
    // 广播触发的静默重拉才会真的发请求并命中失败。
    be.state.fail = true
    // 另一标签页广播触发本面板的静默重拉；重拉失败必须清掉旧 partial 状态。
    const sender = new factory('dsh-message-ops')
    await withClockOffset(1050, async () => {
      sender.postMessage({ v: 1, type: 'changed', source: 'other-tab', sessionId: BARE_A, kind: 'edit' })
      await timers.flush()
      await h.settle()
    })
    assert.equal(partialBanner(h), undefined, '重新加载失败后不得残留旧的 partial 横幅')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 合并 DeleteSessionDialog 超时与成功广播
// ═══════════════════════════════════════════════════════════════════════════
function openDeleteDialog(h, sid = 'session-x') {
  h.g.window.dispatchEvent(
    new h.g.CustomEvent('session-manager:delete-session', {
      detail: { sessionId: sid, title: '待删会话', running: false },
    }),
  )
}

const confirmButton = h =>
  h.findAll(n => n.type === 'button' && /^(删除|Delete|移入归档|Move to archive)$/.test(h.textOf(n))).at(-1)

test('DeleteSessionDialog：请求超时使用本地化超时文案', async () => {
  const timers = captureTimers({ minDelay: 14000, maxDelay: 16000 })
  let signalSeen = false
  const h = mountClient(src, {
    fetch: (url, init) => {
      const signal = init && init.signal
      if (signal) signalSeen = true
      return new Promise((resolve, reject) => {
        if (signal && typeof signal.addEventListener === 'function') {
          signal.addEventListener('abort', () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          })
        }
      })
    },
  })
  try {
    h.document.documentElement = { lang: 'zh-CN' }
    h.mount(h.component('session-delete-dialog'), {})
    await h.settle()
    openDeleteDialog(h)
    await h.settle()
    h.click(confirmButton(h))
    await h.settle()
    assert.equal(signalSeen, true, '删除/归档请求必须带超时取消信号')
    await timers.flush()
    await h.settle()
    const alert = h.findAll(n => n.props && n.props.role === 'alert')[0]
    assert.ok(alert, '超时应显示错误提示')
    assert.match(h.textOf(alert), /请求超时/, '超时文案必须本地化')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('DeleteSessionDialog：归档/删除成功后广播 kind:session-delete', async () => {
  for (const [label, permanent, expectPath] of [
    ['归档', false, '/session-manager/api/archive'],
    ['删除', true, '/session-manager/api/delete'],
  ]) {
    const timers = quarantineTimers()
    const calls = []
    const events = []
    const h = mountClient(src, {
      fetch: async (url, init) => {
        calls.push({ url: String(url), init })
        return okRes({})
      },
    })
    h.g.window.addEventListener(CHANGED_EVENT, e => events.push(e.detail))
    try {
      h.document.documentElement = { lang: 'zh-CN' }
      h.mount(h.component('session-delete-dialog'), {})
      await h.settle()
      openDeleteDialog(h, 'session-abc')
      await h.settle()
      if (permanent) {
        const box = h.findAll(n => n.type === 'input' && n.props.type === 'checkbox')[0]
        assert.ok(box, '永久删除需勾选确认框')
        h.change(box, true)
      }
      h.click(confirmButton(h))
      await h.settle()
      assert.equal(calls.at(-1).url, expectPath, label + ' 应打到对应端点')
      const hit = events.find(d => d && d.kind === 'session-delete')
      assert.ok(hit, label + ' 成功后必须广播 session-delete')
      assert.equal(hit.sessionId, 'session-abc', '广播必须带会话 id')
    } finally {
      h.dispose()
      timers.restore()
    }
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · /search derive-degraded 客户端 UI
// ═══════════════════════════════════════════════════════════════════════════
function grabDict(name) {
  const block = blockAt(src, 'const ' + name + ' = {')
  assert.ok(block, `找不到 ${name}`)
  const out = {}
  for (const m of block.matchAll(/'([a-zA-Z][\w.]*)':\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)) {
    out[m[1]] = m[2] ?? m[3]
  }
  return out
}
function dictKeys(name) {
  const block = blockAt(src, 'const ' + name + ' = {')
  assert.ok(block, `找不到 ${name}`)
  return [...block.matchAll(/'([a-zA-Z][\w.]*)':/g)].map(m => m[1])
}

test('i18n：panel.searchDegraded zh/en 同 key 同序且为中文/英文', () => {
  const zh = grabDict('zhDict')
  const en = grabDict('enDict')
  const zhKeys = dictKeys('zhDict')
  const enKeys = dictKeys('enDict')
  assert.deepEqual(zhKeys, enKeys, 'zh / en key 序列必须一致')
  assert.equal(typeof zh['panel.searchDegraded'], 'string', 'zh 缺 panel.searchDegraded')
  assert.equal(typeof en['panel.searchDegraded'], 'string', 'en 缺 panel.searchDegraded')
  assert.match(zh['panel.searchDegraded'], /[\u3400-\u9fff]/, 'zh 文案必须是中文')
  assert.doesNotMatch(en['panel.searchDegraded'], /[\u3400-\u9fff]/, 'en 文案不得含中文')
})

test('搜索面板：partialReason:derive-degraded 展示专属降级文案，普通结果不显示', async () => {
  const timers = quarantineTimers()
  const state = { degraded: true }
  const h = mountClient(src, {
    fetch: async url => {
      const u = String(url)
      if (u.startsWith('/api/message-ops/messages')) {
        return okRes({
          session: { id: BARE_A, title: '搜索面板', confirmTitle: '搜索面板' },
          running: false,
          total: 2,
          messages: [row(1, 'user', '问题一'), row(2, 'assistant', '回答二')],
        })
      }
      if (u.startsWith('/api/message-ops/search')) {
        return okRes({
          results: [{ seq: 1, role: 'user', snippet: '命中片段' }],
          ...(state.degraded ? { partial: true, partialReason: 'derive-degraded' } : {}),
        })
      }
      if (u.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
      if (u.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
      return okRes({})
    },
  })
  try {
    h.document.documentElement = { lang: 'zh-CN' }
    h.mount(h.component(PANEL), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID_A, title: '搜索面板' } }))
    await h.settle()
    const input = h.findAll(n => n.type === 'input' && n.props.className === 'mopsSearch')[0]
    input.props.onChange({ target: { value: '命中' } })
    h.flush()
    await new Promise(r => setTimeout(r, 260))
    await h.settle()
    const zh = grabDict('zhDict')
    assert.match(h.text(), /命中片段/, '前置：结果已渲染')
    assert.ok(h.text().includes(zh['panel.searchDegraded']), 'derive-degraded 必须显示专属降级文案')

    // 普通（非 partial）搜索结果不得显示降级文案
    const input2 = h.findAll(n => n.type === 'input' && n.props.className === 'mopsSearch')[0]
    state.degraded = false
    input2.props.onChange({ target: { value: '命中2' } })
    h.flush()
    await new Promise(r => setTimeout(r, 260))
    await h.settle()
    assert.ok(!h.text().includes(zh['panel.searchDegraded']), '非 partial 搜索结果不得显示降级文案')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · 同模块重复 apply 共享资源引用计数
// ═══════════════════════════════════════════════════════════════════════════
function makeExtraCtx() {
  const disposers = []
  const ctx = {
    get() {
      return undefined
    },
    inject() {},
    on() {
      return () => {}
    },
    effect(fn) {
      const out = typeof fn === 'function' ? fn() : fn
      if (typeof out === 'function') disposers.push(out)
      return out
    },
    slots: {
      inject(_name, fn) {
        fn()
      },
      register() {
        return () => {}
      },
    },
  }
  return {
    ctx,
    unload() {
      for (const fn of disposers.splice(0).reverse()) fn()
    },
  }
}

test('重复 apply：单 ctx 卸载不释放共享注入器/草稿表；最后一个卸载才释放', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: async () => okRes({}) })
  try {
    h.document.documentElement = { lang: 'zh-CN' }
    h.api.__test.stageDraft(SID_A, '待发文本')
    assert.equal(h.api.__test.peekStagedDrafts().count, 1, '前置：草稿追踪表有内容')
    const installBefore = h.g.window.__MOPS_USER_REVERT_INSTALLED
    assert.ok(installBefore, '前置：注入器已安装')

    // 同模块第二次 apply（另一 ctx）
    const extra = makeExtraCtx()
    h.api.apply(extra.ctx)
    assert.equal(h.g.window.__MOPS_USER_REVERT_INSTALLED, installBefore, '重复 apply 复用同一安装记录')

    // 卸载第一个 ctx：仍有一个 active apply，共享资源不得释放
    h.unload()
    assert.equal(h.g.window.__MOPS_USER_REVERT_INSTALLED, installBefore, '单 ctx 卸载不得 dispose 共享注入器')
    assert.equal(h.api.__test.peekStagedDrafts().count, 1, '单 ctx 卸载不得清空共享草稿表')

    // 卸载最后一个 ctx：共享资源才释放
    extra.unload()
    assert.equal(h.g.window.__MOPS_USER_REVERT_INSTALLED, undefined, '最后一个 apply 卸载后注入器标记应清空')
    assert.equal(h.api.__test.peekStagedDrafts().count, 0, '最后一个 apply 卸载后草稿表应清理')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('同 ctx 重复 apply 两次后单次卸载：两个 apply 一起卸载，共享资源释放', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: async () => okRes({}) })
  try {
    h.api.__test.stageDraft(SID_A, '待发文本')
    const extra = makeExtraCtx()
    h.api.apply(extra.ctx)
    h.api.apply(extra.ctx)
    h.unload()
    extra.unload()
    assert.equal(h.g.window.__MOPS_USER_REVERT_INSTALLED, undefined, '全部 apply 卸载后注入器应释放')
    assert.equal(h.api.__test.peekStagedDrafts().count, 0, '全部 apply 卸载后草稿表应清理')
  } finally {
    h.dispose()
    timers.restore()
  }
})
