/**
 * 0.80.13 · 客户端在途读取/缓存守卫（先 RED 后 GREEN）。
 *
 *   · 全量 /messages 晚到（写代际变化 / 会话删除 / 切会话）不得写回面板行缓存；
 *   · 增量 since 晚到与错误回退全量晚到同样不得污染缓存或清掉新数据；
 *   · /text 在途或防抖中的请求遇到 session-delete / 切会话时取消且不回填缓存/meta；
 *   · 正常读取不受影响；
 *   · RevertDock 重试成功但 markers 全部消失时，焦点在合理条件下归还 composer，
 *     不抢用户正在输入；没有可控目标时保留现状。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { captureTimers, quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-0f0f0000-1111-4222-8333-444455556666'
const SID_B = 'session-0e0e0000-1111-4222-8333-444455556666'
const OPEN_EVENT = 'dsh-message-ops:open'
const SESSION_EVENT = 'dsh-message-ops:session-changed'
const CHANGED_EVENT = 'dsh-message-ops:changed'
const PANEL = 'message-ops-dialog'
const DOCK = 'message-ops-revert-dock'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

function deferred() {
  let resolve, reject
  const promise = new Promise((r, j) => { resolve = r; reject = j })
  return { promise, resolve, reject }
}

function internalsOf(h) {
  const loadPanelText = h.api.__test && h.api.__test.loadPanelText
  assert.equal(typeof loadPanelText, 'function')
  return loadPanelText.__internals
}

const row = (seq, snippet = '消息' + seq) => ({
  seq,
  role: 'user',
  visible: true,
  shadowed: false,
  snippet,
  fullText: snippet,
  time: 1790000000000 + seq,
})

const fullPayload = (rows, cursor = rows.length) =>
  okRes({
    session: { id: SID, title: '在途会话' },
    running: false,
    total: rows.length,
    cursor,
    messages: rows,
  })

const deleteEvent = (h, id = SID) => {
  h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { kind: 'session-delete', sessionId: id } }))
}

const switchEvent = (h, id = SID_B) => {
  h.g.window.dispatchEvent(new h.g.CustomEvent(SESSION_EVENT, { detail: { sessionId: id } }))
}

// ── 1 · 全量 /messages 晚到守卫 ──────────────────────────────────────────────
test('全量 /messages 晚到：会话删除后不得写回缓存', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return gate.promise
      return fullPayload([row(2, '新数据')])
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    const p = internals.loadPanelMessages(SID, 'compact')
    await new Promise(r => setTimeout(r, 0))
    assert.equal(calls, 1, '前置：全量请求已发出')
    deleteEvent(h)
    await h.settle()
    gate.resolve(fullPayload([row(1, '旧数据')]))
    await p
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null, '删除后晚到的全量响应不得写回缓存')
    assert.equal(internals.getStats().messageEntries, 0, '删除后缓存条目必须保持 0')
    // 正常请求不受影响
    await internals.loadPanelMessages(SID, 'compact')
    const fresh = internals.peekPanelMessages(SID, 'compact')
    assert.ok(fresh && fresh.rows[0].snippet === '新数据', '删除事件之后的新请求仍应正常写入缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('全量 /messages 晚到：写操作代际变化不覆盖新缓存 / 不写旧响应', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return gate.promise
      return fullPayload([row(2, '新数据')])
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    const p = internals.loadPanelMessages(SID, 'compact')
    await new Promise(r => setTimeout(r, 0))
    // 模拟 await 期间发生写操作：代际递增并清掉旧缓存。
    internals.dropPanelMessages()
    gate.resolve(fullPayload([row(1, '旧数据')]))
    await p
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null, '代际变化后旧全量响应不得写回缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('全量 /messages 晚到：切会话后旧响应不得写回缓存', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return gate.promise
      return fullPayload([row(2, '新数据')])
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    const p = internals.loadPanelMessages(SID, 'compact')
    await new Promise(r => setTimeout(r, 0))
    switchEvent(h, SID_B)
    await h.settle()
    gate.resolve(fullPayload([row(1, '旧数据')]))
    await p
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null, '切会话后旧全量响应不得写回缓存')
    await internals.loadPanelMessages(SID, 'compact')
    assert.ok(internals.peekPanelMessages(SID, 'compact'), '切会话后的新请求仍正常写缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('增量 since 晚到：会话删除后丢弃旧增量、不回退全量、不写缓存', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (new URL(s, 'http://x').searchParams.get('since') === null) {
        return fullPayload([row(1, '初始')], 1)
      }
      return gate.promise
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    await internals.loadPanelMessages(SID, 'compact')
    assert.equal(calls, 1, '前置：先建立增量基线')
    const p = internals.loadPanelMessages(SID, 'compact')
    await new Promise(r => setTimeout(r, 0))
    assert.equal(calls, 2, '前置：增量请求已发出')
    deleteEvent(h)
    await h.settle()
    gate.resolve(okRes({ running: false, total: 2, cursor: 2, messages: [row(2, '旧增量')] }))
    await p
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null, '删除后晚到增量不得写回')
    assert.equal(calls, 2, '会话已删除，不得再发起全量回退请求')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('错误回退全量晚到：删除后不得写回缓存', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (new URL(s, 'http://x').searchParams.get('since') === null) {
        if (calls === 1) return fullPayload([row(1, '初始')], 1)
        return gate.promise
      }
      return res(400, { ok: false, error: 'invalid since' })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    await internals.loadPanelMessages(SID, 'compact')
    const p = internals.loadPanelMessages(SID, 'compact')
    await new Promise(r => setTimeout(r, 0))
    assert.equal(calls, 3, '前置：增量 400 后回退全量已发出')
    deleteEvent(h)
    await h.settle()
    gate.resolve(fullPayload([row(1, '旧回退')]))
    await p
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null, '错误回退全量晚到也不得污染已删除会话')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ── 2 · /text 与在途读取消 ───────────────────────────────────────────────────
test('/text 在途遇到 session-delete：取消且不写缓存/meta', async () => {
  const clock = captureTimers({ minDelay: 100, maxDelay: 200 })
  const gate = deferred()
  let textCalls = 0
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/text')) {
      textCalls += 1
      return gate.promise
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const { loadPanelText, panelTextMetaOf } = h.api.__test
    const internals = internalsOf(h)
    const p = loadPanelText(SID, 7)
    await clock.flush()
    assert.equal(textCalls, 1, '前置：/text 已发出')
    deleteEvent(h)
    await h.settle()
    gate.resolve(okRes({ text: '删除前全文', partial: true, partialFromSeq: 1 }))
    await p
    assert.equal(internals.getStats().textEntries, 0, '删除后晚到全文不得写回缓存')
    assert.equal(panelTextMetaOf(SID, 7), null, '删除后晚到全文不得写回 meta')
  } finally {
    h.dispose()
    clock.restore()
  }
})

test('/text 防抖期间遇到 session-delete：撤销请求且不写缓存', async () => {
  const clock = captureTimers({ minDelay: 100, maxDelay: 200 })
  let textCalls = 0
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/text')) {
      textCalls += 1
      return okRes({ text: 'x' })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const { loadPanelText } = h.api.__test
    const internals = internalsOf(h)
    const p = loadPanelText(SID, 8)
    deleteEvent(h)
    await h.settle()
    await clock.flush()
    await p
    assert.equal(textCalls, 0, '已删除会话的待发 /text 请求必须被撤销')
    assert.equal(internals.getStats().textEntries, 0)
  } finally {
    h.dispose()
    clock.restore()
  }
})

test('/text 在途遇到切会话：旧响应不得写回缓存/meta', async () => {
  const clock = captureTimers({ minDelay: 100, maxDelay: 200 })
  const gate = deferred()
  let textCalls = 0
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/text')) {
      textCalls += 1
      return gate.promise
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const { loadPanelText, panelTextMetaOf } = h.api.__test
    const internals = internalsOf(h)
    const p = loadPanelText(SID, 9)
    await clock.flush()
    assert.equal(textCalls, 1)
    switchEvent(h, SID_B)
    await h.settle()
    gate.resolve(okRes({ text: '旧会话全文' }))
    await p
    assert.equal(internals.getStats().textEntries, 0, '切会话后旧 /text 响应不得写回缓存')
    assert.equal(panelTextMetaOf(SID, 9), null, '切会话后旧 /text 响应不得写回 meta')
  } finally {
    h.dispose()
    clock.restore()
  }
})

test('/text 正常请求不受影响：成功写缓存与 meta、命中零请求', async () => {
  const clock = captureTimers({ minDelay: 100, maxDelay: 200 })
  let textCalls = 0
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/text')) {
      textCalls += 1
      return okRes({ text: '正常全文', partial: true, partialFromSeq: 3 })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const { loadPanelText, panelTextMetaOf } = h.api.__test
    const internals = internalsOf(h)
    const p = loadPanelText(SID, 10)
    await clock.flush()
    assert.equal(await p, '正常全文')
    assert.equal(textCalls, 1)
    assert.equal(internals.getStats().textEntries, 1)
    assert.ok(panelTextMetaOf(SID, 10), 'normal partial meta 应保留')
    assert.equal(await loadPanelText(SID, 10), '正常全文')
    assert.equal(textCalls, 1, '缓存命中不得重发')
  } finally {
    h.dispose()
    clock.restore()
  }
})

test('面板打开 A 选行后切到 B：A 的 /text 晚到不渲染到当前面板、不写缓存', async () => {
  const clock = captureTimers({ minDelay: 100, maxDelay: 500 })
  const gate = deferred()
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      const sid = new URL(s, 'http://x').searchParams.get('sessionId') || ''
      const bare = sid.replace(/^session-/, '')
      const snippet = bare === SID.replace(/^session-/, '') ? 'A会话消息' : 'B会话消息'
      return okRes({
        session: { id: bare, title: '会话', confirmTitle: '会话' },
        running: false,
        total: 1,
        cursor: 1,
        messages: [{ ...row(2, snippet) }],
      })
    }
    if (s.startsWith('/api/message-ops/stage/state')) return okRes({ stage: null })
    if (s.startsWith('/api/message-ops/text')) return gate.promise
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: 'A' } }))
    await h.settle()
    const optionA = h.findAll(n => n.props && n.props.id === 'mops-opt-2')[0]
    assert.ok(optionA, '前置：A 的消息行已渲染')
    h.click(optionA)
    h.flush()
    await clock.flush()
    // 切到 B（同一个面板覆写 target，旧 A 的 /text 仍在途）
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID_B, title: 'B' } }))
    await h.settle()
    assert.match(h.text(), /B会话消息/, '前置：面板已切到 B')
    gate.resolve(okRes({ text: 'A会话旧全文', partial: true, partialFromSeq: 1 }))
    await h.settle()
    assert.doesNotMatch(h.text(), /A会话旧全文/, '旧会话全文不得渲染到当前 B 面板')
    assert.equal(internalsOf(h).getStats().textEntries, 0, '旧会话 /text 晚到不得写回缓存')
    assert.equal(h.api.__test.panelTextMetaOf(SID, 2), null, '旧会话 /text 晚到不得写回 meta')
  } finally {
    h.dispose()
    clock.restore()
  }
})

// ── 3 · RevertDock 重试成功但 markers 消失时的焦点归宿 ──────────────────────
function markerPayload(sid, markers = true) {
  const messages = [{ seq: 10, role: 'user', visible: true, shadowed: false, snippet: '问题' }]
  if (markers) {
    messages.push(
      ...Array.from({ length: 3 }, (_, i) => ({ seq: 11 + i, role: 'user', visible: false, shadowed: true, snippet: '旧' })),
      {
        seq: 20,
        role: 'system',
        marker: true,
        sourceKind: 'host',
        restoreComplete: false,
        committed: false,
        superseded: false,
        shadowed: false,
        visible: true,
        range: { startSeq: 10, endSeq: 19 },
        pendingTurns: [{ upTo: 15, count: 1, preview: '第一轮' }],
        snippet: '[消息回滚]',
      },
    )
  }
  return okRes({ session: { id: sid }, running: false, total: messages.length, cursor: 20, messages })
}

const headOf = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdHead')[0]
const alertOf = h => h.findAll(n => n.props && n.props.role === 'alert')[0]
const retryOf = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdRetry')[0]

function fakeFocusable(h, name) {
  return {
    name,
    focused: 0,
    focus() {
      this.focused += 1
      h.document.activeElement = this
    },
  }
}

function composerTextarea(h) {
  const el = h.document.createElement('textarea')
  el.className = 'composer'
  h.document.body.appendChild(el)
  const orig = el.focus.bind(el)
  el.focused = 0
  el.focus = () => {
    el.focused += 1
    orig()
  }
  return el
}

test('RevertDock 重试成功但 markers 全部消失：焦点归还 composer textarea', async () => {
  const timers = quarantineTimers()
  const state = { mode: 'ok', markers: true }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      if (state.mode === '500') return res(500, { ok: false, error: 'boom' })
      return markerPayload(SID, state.markers)
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(DOCK), { sessionId: SID })
    await h.settle()
    assert.ok(headOf(h), '前置：初始有 markers')
    state.mode = '500'
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID, kind: 'restore' } }))
    await h.settle()
    assert.ok(alertOf(h), '前置：错误横幅出现')
    const retry = retryOf(h)
    const fakeRetry = fakeFocusable(h, 'retry')
    retry.props.ref.current = fakeRetry
    fakeRetry.focus()
    const composer = composerTextarea(h)
    state.mode = 'ok'
    state.markers = false
    h.click(retryOf(h))
    await h.settle()
    assert.equal(alertOf(h), undefined, '重试成功错误横幅消失')
    assert.equal(headOf(h), undefined, 'markers 全部消失后头部卸载')
    assert.equal(h.document.activeElement, composer, '焦点应归还 composer textarea，不丢在已卸载的按钮/body')
    assert.equal(composer.focused, 1, '只聚焦一次')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('RevertDock 重试成功 markers 消失：用户已在输入时不抢焦点', async () => {
  const timers = quarantineTimers()
  const state = { mode: 'ok', markers: true, hold: null }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      if (state.mode === '500') return res(500, { ok: false, error: 'boom' })
      if (state.hold) return state.hold.promise
      return markerPayload(SID, state.markers)
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(DOCK), { sessionId: SID })
    await h.settle()
    state.mode = '500'
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID, kind: 'restore' } }))
    await h.settle()
    const retry = retryOf(h)
    const fakeRetry = fakeFocusable(h, 'retry')
    retry.props.ref.current = fakeRetry
    fakeRetry.focus()
    const composer = composerTextarea(h)
    const gate = deferred()
    state.hold = gate
    state.mode = 'ok'
    state.markers = false
    h.click(retryOf(h))
    await h.settle()
    // 请求在途时用户回到 composer 输入
    composer.focus()
    assert.equal(h.document.activeElement, composer)
    const focusedBefore = composer.focused
    gate.resolve(markerPayload(SID, false))
    await h.settle()
    assert.equal(alertOf(h), undefined)
    assert.equal(headOf(h), undefined)
    assert.equal(h.document.activeElement, composer, '用户输入中的焦点不得被抢走')
    assert.equal(composer.focused, focusedBefore, '不得再次调用 composer.focus()')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('RevertDock 重试成功 markers 消失且无 composer：保留现状不强行聚焦', async () => {
  const timers = quarantineTimers()
  const state = { mode: 'ok', markers: true }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      if (state.mode === '500') return res(500, { ok: false, error: 'boom' })
      return markerPayload(SID, state.markers)
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(DOCK), { sessionId: SID })
    await h.settle()
    state.mode = '500'
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID, kind: 'restore' } }))
    await h.settle()
    const retry = retryOf(h)
    const fakeRetry = fakeFocusable(h, 'retry')
    retry.props.ref.current = fakeRetry
    fakeRetry.focus()
    state.mode = 'ok'
    state.markers = false
    h.click(retryOf(h))
    await h.settle()
    assert.equal(alertOf(h), undefined)
    assert.equal(headOf(h), undefined)
    assert.doesNotThrow(() => h.settle())
    assert.equal(h.document.activeElement, fakeRetry, '没有可控目标时不强行把焦点移到别处')
  } finally {
    h.dispose()
    timers.restore()
  }
})
