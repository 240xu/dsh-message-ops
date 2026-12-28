/**
 * 0.80.14 · 客户端尾项：per-session 代际 Map 有界与淘汰安全、composer 回焦选择稳健化、
 * stage 更新与在途 /messages 写入竞态。
 *
 *   · 大量不同会话的 session-delete 不会让删除/文本代际 Map 无限增长（LRU 上限）；
 *   · 代际条目被淘汰后，旧在途 /messages、/text 响应仍不会写回缓存/meta；
 *   · 正常会话首次加载、被淘汰会话的新请求、缓存命中与增量均不受影响；
 *   · session-delete 清理 latestReq 记录（不残留已删除会话 key）；
 *   · RevertDock 重试成功回焦跳过隐藏/禁用/面板/对话框/aria-hidden/inert 的 textarea，
 *     优先真实 composer 区域；无可用目标时不强行聚焦；
 *   · 本地 stage 更新作废在途行表读取，旧 stage 响应不得覆盖新 stage 缓存。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { captureTimers, quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-0a0a0000-1111-4222-8333-444455556666'
const SID_B = 'session-0b0b0000-1111-4222-8333-444455556666'
const CHANGED_EVENT = 'dsh-message-ops:changed'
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

const fullPayload = (sid, rows, extra = {}) =>
  okRes({
    session: { id: sid, title: '会话' },
    running: false,
    total: rows.length,
    cursor: rows.length ? rows[rows.length - 1].seq : 0,
    messages: rows,
    ...extra,
  })

const deleteEvent = (h, id) => {
  h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { kind: 'session-delete', sessionId: id } }))
}

// ── 1 · per-session 代际 Map 有界 + 淘汰安全 ────────────────────────────────
test('代际 Map 有界：大量 session-delete 后文本/删除代际条目不超过上限，保留最新会话', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: async () => okRes({}) })
  try {
    const internals = internalsOf(h)
    const max = 256
    const base = 'session-gen0000-1111-4222-8333-'
    for (let i = 0; i < 400; i += 1) deleteEvent(h, base + String(i).padStart(12, '0'))
    const stats = internals.getGenerationStats()
    assert.ok(stats, '必须暴露代际 Map 统计测试面')
    assert.equal(stats.sidGenMax, max, 'SID 代际上限应为 256')
    assert.ok(stats.textSidGenEntries > 0 && stats.textSidGenEntries <= max, `textSidGen 必须 ≤ ${max}，实际 ${stats.textSidGenEntries}`)
    assert.ok(
      stats.messagesSidDeleteGenEntries > 0 && stats.messagesSidDeleteGenEntries <= max,
      `messagesSidDeleteGen 必须 ≤ ${max}，实际 ${stats.messagesSidDeleteGenEntries}`,
    )
    assert.equal(internals.peekSidGenerationForTests('text', base + String(0).padStart(12, '0')), null, '最旧文本代际应被淘汰')
    assert.ok(
      internals.peekSidGenerationForTests('text', base + String(399).padStart(12, '0')) !== null,
      '最新文本代际应保留',
    )
    assert.equal(
      internals.peekSidGenerationForTests('messagesDelete', base + String(0).padStart(12, '0')),
      null,
      '最旧删除代际应被淘汰',
    )
    assert.ok(
      internals.peekSidGenerationForTests('messagesDelete', base + String(399).padStart(12, '0')) !== null,
      '最新删除代际应保留',
    )
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('删除代际淘汰安全：被淘汰会话的旧在途 /messages 响应不得写回，新请求正常', async () => {
  const timers = quarantineTimers()
  const victimGate = deferred()
  let victimCalls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      const sid = new URL(s, 'http://x').searchParams.get('sessionId') || ''
      if (sid.replace(/^session-/, '') === SID.replace(/^session-/, '')) {
        victimCalls += 1
        if (victimCalls === 1) return victimGate.promise
        return fullPayload(sid, [row(2, '新数据')])
      }
      return fullPayload(sid, [])
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    const p = internals.loadPanelMessages(SID, 'compact')
    await new Promise(r => setTimeout(r, 0))
    assert.equal(victimCalls, 1, '前置：旧全量请求已发出')
    // 删除该会话（产生删除代际），再用大量其它会话删除把它挤出有界 Map。
    deleteEvent(h, SID)
    for (let i = 0; i < 320; i += 1) deleteEvent(h, 'session-evict-' + String(i).padStart(12, '0'))
    await h.settle()
    assert.equal(internals.peekSidGenerationForTests('messagesDelete', SID), null, '前置：受害者删除代际已被淘汰')
    victimGate.resolve(fullPayload(SID, [row(1, '旧数据')]))
    await p
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null, '代际被淘汰后旧在途响应也不得写回缓存')
    assert.equal(internals.getStats().messageEntries, 0)
    // 被淘汰会话的新请求 + 正常会话首次加载都不受影响。
    await internals.loadPanelMessages(SID, 'compact')
    const fresh = internals.peekPanelMessages(SID, 'compact')
    assert.ok(fresh && fresh.rows[0].snippet === '新数据', '淘汰后新请求应正常写缓存')
    await internals.loadPanelMessages(SID_B, 'compact')
    assert.ok(internals.peekPanelMessages(SID_B, 'compact'), '正常会话首次加载不应受影响')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('文本代际淘汰安全：被淘汰会话的旧在途 /text 响应不得写回缓存/meta，新请求正常', async () => {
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
    // 先给该会话建立文本代际记录（删除事件会取消在途请求，所以在发起读取前删）。
    deleteEvent(h, SID)
    await h.settle()
    const p = loadPanelText(SID, 5)
    await clock.flush()
    assert.equal(textCalls, 1, '前置：/text 已发出')
    for (let i = 0; i < 320; i += 1) deleteEvent(h, 'session-textevict-' + String(i).padStart(12, '0'))
    await h.settle()
    assert.equal(internals.peekSidGenerationForTests('text', SID), null, '前置：受害者文本代际已被淘汰')
    gate.resolve(okRes({ text: '旧全文', partial: true, partialFromSeq: 1 }))
    const out = await p
    assert.equal(internals.getStats().textEntries, 0, '代际被淘汰后旧在途全文不得写回缓存')
    assert.equal(panelTextMetaOf(SID, 5), null, '代际被淘汰后旧在途全文不得写回 meta')
    assert.notEqual(out, '旧全文')
    // 正常会话的新请求仍然可用。
    const fetch2 = async url => {
      if (String(url).startsWith('/api/message-ops/text')) return okRes({ text: '正常全文', partial: true, partialFromSeq: 2 })
      return okRes({})
    }
    h.dispose()
    const h2 = mountClient(src, { fetch: fetch2 })
    try {
      const p2 = h2.api.__test.loadPanelText(SID_B, 6)
      await clock.flush()
      assert.equal(await p2, '正常全文')
      assert.ok(h2.api.__test.panelTextMetaOf(SID_B, 6))
    } finally {
      h2.dispose()
    }
  } finally {
    h.dispose()
    clock.restore()
  }
})

test('session-delete 清理 latestReq 记录：已删除会话不残留请求序号 key', async () => {
  const timers = quarantineTimers()
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) return fullPayload(SID, [row(1)])
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    await internals.loadPanelMessages(SID, 'compact')
    assert.ok(internals.getGenerationStats().messagesLatestReqEntries >= 1, '前置：读取记录了一个 latestReq key')
    deleteEvent(h, SID)
    await h.settle()
    assert.equal(internals.getGenerationStats().messagesLatestReqEntries, 0, '删除会话应清掉它的 latestReq 记录')
    await internals.loadPanelMessages(SID, 'compact')
    assert.ok(internals.peekPanelMessages(SID, 'compact'), '清理后重新加载仍应正常缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ── 2 · stage 更新与在途 /messages 竞态 ────────────────────────────────────
test('stage 更新作废在途增量读取：晚到旧 stage 响应不得覆盖新 stage 缓存', async () => {
  const timers = quarantineTimers()
  const state = { stage: null, gate: null, sinceCalls: 0, fullCalls: 0 }
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      const since = new URL(s, 'http://x').searchParams.get('since')
      if (since !== null) {
        state.sinceCalls += 1
        return state.gate.promise
      }
      state.fullCalls += 1
      return fullPayload(SID, [row(1)], { stageSupported: true, stage: state.stage })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    await internals.loadPanelMessages(SID, 'compact')
    assert.equal(internals.peekPanelMessages(SID, 'compact').stage, null)
    state.gate = deferred()
    const p = internals.loadPanelMessages(SID, 'compact')
    await new Promise(r => setTimeout(r, 0))
    assert.equal(state.sinceCalls, 1, '前置：增量请求已发出')
    // 本地 stage 成功：服务端也已有 stage，缓存 stage 立即更新。
    state.stage = { kind: 'revert', seq: 1, upToSeq: null }
    internals.setPanelMessagesStage(SID, { kind: 'revert', seq: 1, upToSeq: null })
    assert.equal(internals.peekPanelMessages(SID, 'compact').stage.kind, 'revert')
    // 写前发起的增量响应晚到，不带 stage。
    state.gate.resolve(okRes({ running: false, total: 1, cursor: 1, messages: [] }))
    await p
    const entry = internals.peekPanelMessages(SID, 'compact')
    assert.ok(entry, 'stage 更新后的重新加载应保留缓存')
    assert.ok(entry.stage && entry.stage.kind === 'revert', '晚到旧 stage 响应不得把新 stage 覆盖为 null')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('stage 更新作废在途全量读取：无缓存时晚到的旧全量响应不得写入过期 stage', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return gate.promise
      return fullPayload(SID, [row(1)], { stageSupported: true, stage: { kind: 'revert', seq: 1, upToSeq: null } })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    const p = internals.loadPanelMessages(SID, 'compact')
    await new Promise(r => setTimeout(r, 0))
    assert.equal(calls, 1, '前置：全量请求已发出')
    internals.setPanelMessagesStage(SID, { kind: 'revert', seq: 1, upToSeq: null })
    gate.resolve(fullPayload(SID, [row(1)], { stageSupported: true, stage: null }))
    await p
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null, 'stage 更新后，写前发起的全量响应不得写入缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ── 3 · RevertDock 重试成功回焦选择稳健化 ───────────────────────────────────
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
function attachTextarea(h, parent, opts = {}) {
  const el = h.document.createElement('textarea')
  if (opts.className) el.className = opts.className
  if (opts.disabled) el.disabled = true
  if (opts.hidden) el.hidden = true
  if (opts.style) Object.assign(el.style, opts.style)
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
function div(h, parent, opts = {}) {
  const el = h.document.createElement('div')
  if (opts.className) el.className = opts.className
  if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) el.setAttribute(k, v)
  parent.appendChild(el)
  return el
}
async function mountRetryDock(state, buildDecoys) {
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      if (state.mode === '500') return res(500, { ok: false, error: 'boom' })
      return markerPayload(SID, state.markers)
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  h.mount(h.component(DOCK), { sessionId: SID })
  await h.settle()
  state.mode = '500'
  h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID, kind: 'restore' } }))
  await h.settle()
  assert.ok(alertOf(h), '前置：错误横幅出现')
  const retry = retryOf(h)
  const fakeRetry = fakeFocusable(h, 'retry')
  retry.props.ref.current = fakeRetry
  fakeRetry.focus()
  const decoys = buildDecoys(h)
  state.mode = 'ok'
  state.markers = false
  h.click(retryOf(h))
  await h.settle()
  assert.equal(alertOf(h), undefined, '重试成功错误横幅消失')
  return { h, fakeRetry, decoys }
}

test('回焦跳过隐藏/禁用/面板/对话框/aria-hidden/inert 候选，优先命中真实 composer 区域', async () => {
  const timers = quarantineTimers()
  const state = { mode: 'ok', markers: true }
  let out = null
  try {
    out = await mountRetryDock(state, h => {
      const body = h.document.body
      const hidden = attachTextarea(h, body, { hidden: true })
      const hiddenStyle = attachTextarea(h, body, { style: { display: 'none' } })
      const disabled = attachTextarea(h, body, { disabled: true })
      const panelTextarea = attachTextarea(h, div(h, body, { className: 'mopsPanel' }))
      const dialogTextarea = attachTextarea(h, div(h, body, { attrs: { role: 'dialog' } }))
      const ariaHiddenTextarea = attachTextarea(h, div(h, body, { attrs: { 'aria-hidden': 'true' } }))
      const inertTextarea = attachTextarea(h, div(h, body, { attrs: { inert: '' } }))
      // 普通可用 textarea 在 composer 区域之前：不应优先于真实 composer。
      const plainEarlier = attachTextarea(h, body, { className: 'other-plugin-input' })
      const seat = div(h, body, { attrs: { 'data-composer-seat': '' } })
      const composer = attachTextarea(h, seat, { className: 'composer' })
      return {
        hidden,
        hiddenStyle,
        disabled,
        panelTextarea,
        dialogTextarea,
        ariaHiddenTextarea,
        inertTextarea,
        plainEarlier,
        composer,
      }
    })
  } finally {
    timers.restore()
  }
  try {
    const { h, decoys } = out
    assert.equal(h.document.activeElement, decoys.composer, '焦点必须回到真实 composer 区域内的 textarea')
    assert.equal(decoys.composer.focused, 1, '只聚焦 composer 一次')
    for (const key of [
      'hidden',
      'hiddenStyle',
      'disabled',
      'panelTextarea',
      'dialogTextarea',
      'ariaHiddenTextarea',
      'inertTextarea',
      'plainEarlier',
    ]) {
      assert.equal(decoys[key].focused, 0, `${key} 不得被聚焦`)
    }
  } finally {
    out.h.dispose()
  }
})

test('回焦无可用候选（全部隐藏/禁用/面板/对话框内）时保留现状不强行聚焦', async () => {
  const timers = quarantineTimers()
  const state = { mode: 'ok', markers: true }
  let out = null
  try {
    out = await mountRetryDock(state, h => {
      const body = h.document.body
      const hidden = attachTextarea(h, body, { hidden: true })
      const disabled = attachTextarea(h, body, { disabled: true })
      const panelTextarea = attachTextarea(h, div(h, body, { className: 'mopsPanel' }))
      const dialogTextarea = attachTextarea(h, div(h, body, { attrs: { role: 'dialog' } }))
      const ariaHidden = attachTextarea(h, div(h, body, { attrs: { 'aria-hidden': 'true' } }))
      const inert = attachTextarea(h, div(h, body, { attrs: { inert: '' } }))
      return { hidden, disabled, panelTextarea, dialogTextarea, ariaHidden, inert }
    })
  } finally {
    timers.restore()
  }
  try {
    const { h, fakeRetry, decoys } = out
    assert.equal(h.document.activeElement, fakeRetry, '无可用 composer 时不强行把焦点移到不可用控件')
    for (const el of Object.values(decoys)) assert.equal(el.focused, 0)
  } finally {
    out.h.dispose()
  }
})
