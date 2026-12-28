/**
 * 客户端作废响应语义 / RevertDock 焦点 / composer 输入目标选择回归。
 *
 *   · `loadPanelMessages` 对被取代、删除、切会话、写代际作废的响应返回
 *     `{ stale: true, data, rows }`，不改写缓存；正常响应 shape 不变；
 *   · 面板与 RevertDock 显式忽略 stale 响应（不更新状态/不报错误）；
 *   · RevertDock 重试成功且 markers 仍在时，用户已在其它控件输入不得被抢焦点；
 *   · 回焦优先选择宿主 composer 的 contenteditable 区域，而非消息区/其它 textarea。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { captureTimers, quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-0a0a0000-1111-4222-8333-444455556666'
const PANEL = 'message-ops-dialog'
const DOCK = 'message-ops-revert-dock'
const OPEN_EVENT = 'dsh-message-ops:open'
const SESSION_EVENT = 'dsh-message-ops:session-changed'
const CHANGED_EVENT = 'dsh-message-ops:changed'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const tick = () => new Promise(r => setTimeout(r, 0))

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

const fullPayload = (rows, extra = {}) =>
  okRes({
    session: { id: SID, title: '会话' },
    running: false,
    total: rows.length,
    cursor: rows.length ? rows[rows.length - 1].seq : 0,
    messages: rows,
    ...extra,
  })

const deleteEvent = (h, id = SID) => {
  h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { kind: 'session-delete', sessionId: id } }))
}

// ── 1 · loadPanelMessages stale 语义与缓存保护 ───────────────────────────────
test('在途增量被新请求取代：返回 stale 且不覆盖新缓存，正常响应 shape 不变', async () => {
  const timers = quarantineTimers()
  const gate1 = deferred()
  let fullCalls = 0
  let sinceCalls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      if (new URL(s, 'http://x').searchParams.get('since') !== null) {
        sinceCalls += 1
        return gate1.promise
      }
      fullCalls += 1
      if (fullCalls === 1) return fullPayload([row(1, '初始')], { cursor: 1 })
      return fullPayload([row(2, '新数据')])
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    await internals.loadPanelMessages(SID, 'compact')
    assert.equal(fullCalls, 1, '前置：建立增量基线')
    const p1 = internals.loadPanelMessages(SID, 'compact')
    await tick()
    assert.equal(sinceCalls, 1, '前置：增量请求已发出')
    // 写代际作废并清缓存，让第二次同 key 请求改走全量（独立 URL，不共享读合并）。
    internals.dropPanelMessages(SID, 'compact')
    const p2 = internals.loadPanelMessages(SID, 'compact')
    await tick()
    assert.equal(fullCalls, 2, '前置：新全量请求已发出')
    const r2 = await p2
    assert.ok(!r2.stale, '正常响应不得标记 stale')
    assert.equal(r2.rows[0].snippet, '新数据')
    assert.equal(internals.peekPanelMessages(SID, 'compact').rows[0].snippet, '新数据')
    gate1.resolve(okRes({ running: false, full: true, total: 1, cursor: 9, messages: [row(9, '旧增量')] }))
    const r1 = await p1
    assert.equal(r1.stale, true, '被取代的旧增量响应必须标记 stale')
    assert.equal(r1.rows[0].snippet, '旧增量', 'stale 结果仍保留 data/rows 以兼容旧调用方')
    assert.equal(r1.data.ok, true)
    assert.equal(internals.peekPanelMessages(SID, 'compact').rows[0].snippet, '新数据', 'stale 响应不得覆盖新缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('增量响应被删除/切会话作废：返回 stale，不回退全量也不写缓存', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (new URL(s, 'http://x').searchParams.get('since') === null) return fullPayload([row(1, '初始')], { cursor: 1 })
      return gate.promise
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    await internals.loadPanelMessages(SID, 'compact')
    const p = internals.loadPanelMessages(SID, 'compact')
    await tick()
    assert.equal(calls, 2, '前置：增量已发出')
    deleteEvent(h)
    await h.settle()
    gate.resolve(okRes({ running: false, total: 2, cursor: 2, messages: [row(2, '旧增量')] }))
    const r = await p
    assert.equal(r.stale, true, '会话删除后旧增量必须标记 stale')
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null)
    assert.equal(calls, 2, 'stale 增量不得再回退全量')
    // 切会话同样标记 stale。
    const gate2 = deferred()
    let calls2 = 0
    const fetch2 = async url => {
      const s = String(url)
      if (s.startsWith('/api/message-ops/messages')) {
        calls2 += 1
        if (new URL(s, 'http://x').searchParams.get('since') === null) return fullPayload([row(1, '初始')], { cursor: 1 })
        return gate2.promise
      }
      return okRes({})
    }
    const h2 = mountClient(src, { fetch: fetch2 })
    try {
      const internals2 = internalsOf(h2)
      await internals2.loadPanelMessages(SID, 'compact')
      const p2 = internals2.loadPanelMessages(SID, 'compact')
      await tick()
      h2.g.window.dispatchEvent(new h2.g.CustomEvent(SESSION_EVENT, { detail: { sessionId: 'session-0b0b0000-1111-4222-8333-444455556666' } }))
      await h2.settle()
      gate2.resolve(okRes({ running: false, total: 2, cursor: 2, messages: [row(2, '切会话旧增量')] }))
      const r2 = await p2
      assert.equal(r2.stale, true, '切会话后旧增量必须标记 stale')
      assert.equal(
        internals2.peekPanelMessages(SID, 'compact').rows[0].snippet,
        '初始',
        '切会话后旧增量不得写回缓存',
      )
      assert.equal(calls2, 2, '切会话后 stale 增量不得再回退全量')
    } finally {
      h2.dispose()
    }
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ── 2 · 自有调用方显式忽略 stale ─────────────────────────────────────────────
test('面板忽略作废响应：写代际作废后旧全量响应不得渲染/更新状态/报错', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return gate.promise
      return fullPayload([row(2, '新数据')])
    }
    if (s.startsWith('/api/message-ops/stage/state')) return okRes({ stage: null })
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    h.mount(h.component(PANEL), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '会话' } }))
    await h.settle()
    assert.equal(calls, 1, '前置：面板全量请求已发出')
    // 写操作代际作废（emitChanged 同款）。
    internals.dropPanelMessages()
    gate.resolve(fullPayload([row(1, '旧数据')]))
    await h.settle()
    assert.doesNotMatch(h.text(), /旧数据/, '面板不得渲染 stale 响应行')
    assert.doesNotMatch(h.text(), /读取失败/, 'stale 不得触发错误态')
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null, 'stale 响应不得写回缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

function markerMessages(preview, markers = true) {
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
        pendingTurns: [{ upTo: 15, count: 1, preview }],
        snippet: '[消息回滚]',
      },
    )
  }
  return messages
}
function markerPayload(preview, markers = true) {
  const messages = markerMessages(preview, markers)
  return okRes({ session: { id: SID }, running: false, total: messages.length, cursor: 20, messages })
}

test('RevertDock 忽略作废响应：被取代的旧刷新不得覆盖当前贴条，也不报错误', async () => {
  const timers = quarantineTimers()
  const gateOld = deferred()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return markerPayload('第一轮')
      if (calls === 2) return gateOld.promise
      return markerPayload('第三轮', false)
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    h.mount(h.component(DOCK), { sessionId: SID })
    await h.settle()
    assert.match(h.text(), /第一轮/)
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID, kind: 'restore' } }))
    await h.settle()
    assert.equal(calls, 2, '前置：贴条刷新请求已发出')
    // 删除该会话的 full 缓存槽，让另一路全量读取发出（走不带 since 的 URL，
    // 不共享 1s 读合并 promise），并先落地。
    internals.dropPanelMessages(SID, 'full')
    const newer = await internals.loadPanelMessages(SID, 'full')
    assert.ok(!newer.stale)
    assert.equal(internals.peekPanelMessages(SID, 'full').rows.some(r => r && r.marker === true), false)
    // 旧的刷新响应晚到：data ok 且带旧 marker（第二旧），但已被新请求取代。
    const oldRows = markerMessages('第二旧的')
    gateOld.resolve(okRes({ session: { id: SID }, running: false, full: true, total: oldRows.length, cursor: 20, messages: oldRows }))
    await h.settle()
    assert.doesNotMatch(h.text(), /第二旧的/, 'stale 响应不得覆盖贴条内容')
    assert.match(h.text(), /第一轮/, '保留当前贴条状态')
    assert.equal(h.findAll(n => n.props && n.props.role === 'alert').length, 0, 'stale 不得显示错误横幅')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ── 3 · RevertDock 重试成功焦点与 composer 目标选择 ─────────────────────────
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
const alertOf = h => h.findAll(n => n.props && n.props.role === 'alert')[0]
const headOf = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdHead')[0]
const retryOf = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdRetry')[0]

function attachElement(h, parent, tag, opts = {}) {
  const el = h.document.createElement(tag)
  if (opts.className) el.className = opts.className
  if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) el.setAttribute(k, v)
  const orig = el.focus.bind(el)
  el.focused = 0
  el.focus = () => {
    el.focused += 1
    orig()
  }
  parent.appendChild(el)
  return el
}

async function mountRetry(state, buildDecoys) {
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      if (state.mode === '500') return res(500, { ok: false, error: 'boom' })
      if (state.hold) return state.hold.promise
      return markerPayload('第一轮', state.markers)
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  h.mount(h.component(DOCK), { sessionId: SID })
  await h.settle()
  state.mode = '500'
  h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID, kind: 'restore' } }))
  await h.settle()
  const retry = retryOf(h)
  const fakeRetry = fakeFocusable(h, 'retry')
  retry.props.ref.current = fakeRetry
  fakeRetry.focus()
  const decoys = buildDecoys(h)
  state.mode = 'ok'
  return { h, fakeRetry, decoys }
}

test('重试成功且 markers 仍在：用户已在 composer 输入时不得把焦点抢回头部按钮', async () => {
  const timers = quarantineTimers()
  const state = { mode: 'ok', markers: true, hold: null }
  const out = await mountRetry(state, h => {
    const headRef = headOf(h).props.ref
    const fakeHead = fakeFocusable(h, 'head')
    headRef.current = fakeHead
    const composer = attachElement(h, h.document.body, 'textarea', { className: 'composer' })
    return { fakeHead, composer }
  })
  try {
    const { h, decoys } = out
    const gate = deferred()
    state.hold = gate
    h.click(retryOf(h))
    await h.settle()
    decoys.composer.focus()
    const before = decoys.composer.focused
    gate.resolve(markerPayload('第一轮', true))
    await h.settle()
    assert.equal(alertOf(h), undefined, '重试成功错误横幅消失')
    assert.equal(h.document.activeElement, decoys.composer, '焦点应留在用户正在输入的 composer')
    assert.equal(decoys.composer.focused, before, '不得再次调用 composer.focus()')
    assert.equal(decoys.fakeHead.focused, 0, '不得把焦点从用户输入抢回头部按钮')
  } finally {
    out.h.dispose()
    timers.restore()
  }
})

test('重试成功贴条卸载：优先聚焦宿主 composer 的 contenteditable，跳过消息区 textarea', async () => {
  const timers = quarantineTimers()
  const state = { mode: 'ok', markers: true, hold: null }
  const out = await mountRetry(state, h => {
    const body = h.document.body
    const content = attachElement(h, body, 'div', { attrs: { 'data-conversation-content': '' } })
    const messageTextarea = attachElement(h, content, 'textarea', { className: 'msg-edit' })
    const seat = attachElement(h, body, 'div', { attrs: { 'data-composer-seat': '' } })
    const composer = attachElement(h, seat, 'div', {
      attrs: { contenteditable: 'true', 'data-composer-input': '', role: 'textbox' },
    })
    const disabledComposerWrap = attachElement(h, body, 'div', { attrs: { 'data-composer-seat': '' } })
    const disabledComposer = attachElement(h, disabledComposerWrap, 'div', {
      attrs: { contenteditable: 'false', 'data-composer-input': '' },
    })
    return { messageTextarea, composer, disabledComposer }
  })
  try {
    const { h, decoys } = out
    state.markers = false
    const gate = deferred()
    state.hold = gate
    h.click(retryOf(h))
    await h.settle()
    gate.resolve(markerPayload('第一轮', false))
    await h.settle()
    assert.equal(alertOf(h), undefined)
    assert.equal(headOf(h), undefined, '前置：贴条卸载')
    assert.equal(h.document.activeElement, decoys.composer, '焦点应回到 composer contenteditable')
    assert.equal(decoys.composer.focused, 1)
    assert.equal(decoys.messageTextarea.focused, 0, '消息区 textarea 不得被当作 composer')
    assert.equal(decoys.disabledComposer.focused, 0, 'contenteditable=false 的禁用 composer 不得被聚焦')
  } finally {
    out.h.dispose()
    timers.restore()
  }
})
