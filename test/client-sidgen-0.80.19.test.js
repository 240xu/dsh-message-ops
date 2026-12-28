/**
 * 0.80.19 · 会话级写代际（per-session write generation）。
 *
 * 0.80.18 §1/§6 残余：`__panelMessagesGen` 是全局计数，B 会话的
 * setPanelMessagesStage / dropPanelMessages(sid) 会递增全局代际，导致无关会话 A
 * 的在途 /messages 读取被误判 stale/放弃，RevertDock 恢复后直读也因无关会话写被跳过。
 * 用例：
 *   a) 无关会话 stage/drop 不使 A 在途 load stale，且不破坏 same-flight 合并；
 *   b) 同会话 stage/drop 仍使旧请求 stale（保留 0.80.13-18 语义）；
 *   c) RevertDock 恢复后直读期间：无关会话写不跳过、同会话写仍跳过；
 *   d) 写代际 Map 有界（LRU≤256）且淘汰/重建后旧请求不误通过。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'
import { El, installDom, loadPlugin, userBlock } from './_dom.js'
import { captureTimers } from './_timers.js'

const src = readSource()
const SID = 'session-2a2a0000-1111-4222-8333-444455556666'
const SID_B = 'session-2b2b0000-1111-4222-8333-444455556666'
const DOCK = 'message-ops-revert-dock'
const CHANGED_EVENT = 'dsh-message-ops:changed'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const deferred = () => {
  let resolve, reject
  const promise = new Promise((r, j) => { resolve = r; reject = j })
  return { promise, resolve, reject }
}
const tick = () => new Promise(r => setTimeout(r, 0))
const internalsOf = h => {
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

// ── a · 无关会话写不使本会话在途读取 stale ─────────────────────────────────
test('无关会话 setPanelMessagesStage / dropPanelMessages 不使 A 在途 load stale，且同 key 仍合并', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return gate.promise
      return fullPayload(SID, [row(2, '新数据')])
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    const p1 = internals.loadPanelMessages(SID, 'compact')
    await tick()
    assert.equal(calls, 1, '前置：A 全量请求已发出')
    // B 会话的 stage 更新与缓存作废（无关会话写）。
    internals.setPanelMessagesStage(SID_B, { kind: 'revert', seq: 1, upToSeq: null })
    internals.dropPanelMessages(SID_B, 'compact')
    const p2 = internals.loadPanelMessages(SID, 'compact')
    gate.resolve(fullPayload(SID, [row(1, '旧数据')]))
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(calls, 1, '无关会话写不得破坏 A 的同 key 在途合并')
    assert.ok(!r1.stale && !r2.stale, '无关会话写不得使 A 的在途读取 stale')
    const cached = internals.peekPanelMessages(SID, 'compact')
    assert.ok(cached && cached.rows[0].snippet === '旧数据', 'A 的在途响应必须正常写入缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('无关会话 dropPanelMessages 单独发生时也不影响 A 在途读取', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return gate.promise
      return fullPayload(SID_B, [row(3, 'B')])
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    const p = internals.loadPanelMessages(SID, 'compact')
    await tick()
    assert.equal(calls, 1)
    internals.dropPanelMessages(SID_B)
    gate.resolve(fullPayload(SID, [row(1, 'A 数据')]))
    const r = await p
    assert.ok(!r.stale, 'B 的 dropPanelMessages 不得使 A stale')
    assert.ok(internals.peekPanelMessages(SID, 'compact'), 'A 响应应写入缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ── b · 同会话写仍使旧请求 stale ────────────────────────────────────────────
test('同会话 dropPanelMessages 仍使在途全量读取 stale 且不写缓存', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return gate.promise
      return fullPayload(SID, [row(2, '新数据')])
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    const p = internals.loadPanelMessages(SID, 'compact')
    await tick()
    assert.equal(calls, 1)
    internals.dropPanelMessages(SID, 'compact')
    gate.resolve(fullPayload(SID, [row(1, '旧数据')]))
    const r = await p
    assert.equal(r.stale, true, '本会话写代际变化必须使旧请求 stale')
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null, 'stale 响应不得写缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('同会话 setPanelMessagesStage 仍使在途全量读取 stale 且不写过期 stage', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return gate.promise
      return fullPayload(SID, [row(2, '新数据')])
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    const p = internals.loadPanelMessages(SID, 'compact')
    await tick()
    assert.equal(calls, 1)
    internals.setPanelMessagesStage(SID, { kind: 'revert', seq: 1, upToSeq: null })
    gate.resolve(fullPayload(SID, [row(1, '旧数据')], { stageSupported: true, stage: null }))
    const r = await p
    assert.equal(r.stale, true, '本会话 stage 更新必须使旧全量请求 stale')
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null, '旧请求不得写入过期 stage 缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('dropPanelMessages() 无 sid 仍全局递增并使任意会话在途读取 stale、清空全部缓存', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) return gate.promise
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    const p = internals.loadPanelMessages(SID, 'compact')
    await tick()
    internals.dropPanelMessages()
    gate.resolve(fullPayload(SID, [row(1, '旧数据')]))
    const r = await p
    assert.equal(r.stale, true, '无 sid 全局代际变化必须使在途读取 stale')
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null)
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ── c · RevertDock 恢复后直读守卫 ───────────────────────────────────────────
function markerPayload(sid, preview, markers = true) {
  const messages = [{ seq: 10, role: 'user', visible: true, shadowed: false, snippet: '问题' }]
  if (markers) {
    messages.push(
      { seq: 11, role: 'user', visible: false, shadowed: true, snippet: '旧' },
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
  return okRes({ session: { id: sid }, running: false, total: messages.length, cursor: 20, messages })
}
const restoreButtons = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdRestore')
const headOf = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdHead')[0]

async function mountRestoreDirectRead(duringRead) {
  const gateRestore = deferred()
  let calls = 0
  const fetch = async (url, init) => {
    const s = String(url)
    if (s === '/api/message-ops/restore') return okRes({ restoredCount: 1, skipped: 0 })
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return markerPayload(SID, '第一轮')
      if (calls === 2) return gateRestore.promise
      return markerPayload(SID, '第三轮')
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  h.mount(h.component(DOCK), { sessionId: SID })
  await h.settle()
  assert.match(h.text(), /第一轮/)
  h.click(headOf(h))
  await h.settle()
  h.click(restoreButtons(h)[0])
  await tick()
  await h.settle()
  assert.equal(calls, 2, '前置：恢复成功后的重读已发出')
  duringRead(internalsOf(h))
  gateRestore.resolve(markerPayload(SID, '新标记'))
  await h.settle()
  return h
}

test('RevertDock 恢复后直读：无关会话 stage/drop 不跳过直读，新 markers 落地', async () => {
  const timers = quarantineTimers()
  let h = null
  try {
    h = await mountRestoreDirectRead(internals => {
      internals.setPanelMessagesStage(SID_B, { kind: 'revert', seq: 1, upToSeq: null })
      internals.dropPanelMessages(SID_B, 'full')
    })
    assert.match(h.text(), /新标记/, '无关会话写不得跳过恢复后直读')
  } finally {
    if (h) h.dispose()
    timers.restore()
  }
})

test('RevertDock 恢复后直读：同会话 stage 写仍跳过过期直读', async () => {
  const timers = quarantineTimers()
  let h = null
  try {
    h = await mountRestoreDirectRead(internals => {
      internals.setPanelMessagesStage(SID, { kind: 'revert', seq: 1, upToSeq: null })
    })
    assert.doesNotMatch(h.text(), /新标记/, '同会话写代际变化必须跳过过期直读')
  } finally {
    if (h) h.dispose()
    timers.restore()
  }
})

test('RevertDock 恢复后直读：同会话 dropPanelMessages 仍跳过过期直读', async () => {
  const timers = quarantineTimers()
  let h = null
  try {
    h = await mountRestoreDirectRead(internals => {
      internals.dropPanelMessages(SID, 'full')
    })
    assert.doesNotMatch(h.text(), /新标记/, '同会话 drop 必须跳过过期直读')
  } finally {
    if (h) h.dispose()
    timers.restore()
  }
})

// ── d · 写代际 Map 有界与淘汰安全 ───────────────────────────────────────────
test('会话写代际 Map 有界（LRU≤256）：大量会话写后条目不超过上限且保留最新', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: async () => okRes({}) })
  try {
    const internals = internalsOf(h)
    const base = 'session-wgen00-1111-4222-8333-'
    for (let i = 0; i < 400; i += 1) {
      internals.setPanelMessagesStage(base + String(i).padStart(12, '0'), { kind: 'test', seq: i })
    }
    const stats = internals.getGenerationStats()
    assert.ok(stats, '必须暴露代际统计测试面')
    assert.equal(stats.sidGenMax, 256)
    assert.ok(
      stats.messagesSidWriteGenEntries > 0 && stats.messagesSidWriteGenEntries <= 256,
      `messagesSidWriteGen 必须 ≤ 256，实际 ${stats.messagesSidWriteGenEntries}`,
    )
    assert.equal(internals.peekSidGenerationForTests('messagesWrite', base + String(0).padStart(12, '0')), null, '最旧写代际应被淘汰')
    assert.ok(
      internals.peekSidGenerationForTests('messagesWrite', base + String(399).padStart(12, '0')) !== null,
      '最新写代际应保留',
    )
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('写代际淘汰安全：条目被淘汰后即使同会话再次写，旧在途请求也不得误通过', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) return gate.promise
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    // 先给 SID 建立写代际（v:n），再发起在途读取。
    internals.setPanelMessagesStage(SID, { kind: 'init', seq: 1 })
    const p = internals.loadPanelMessages(SID, 'compact')
    await tick()
    // 大量其它会话写把 SID 挤出上限 Map。
    for (let i = 0; i < 320; i += 1) {
      internals.dropPanelMessages('session-evictw-' + String(i).padStart(12, '0'))
    }
    assert.equal(internals.peekSidGenerationForTests('messagesWrite', SID), null, '前置：SID 写代际已被淘汰')
    // 同会话再次写（若按会话重置计数会回到旧值，旧令牌就会误匹配）。
    internals.dropPanelMessages(SID, 'compact')
    assert.ok(internals.peekSidGenerationForTests('messagesWrite', SID) !== null, '前置：重写后重新登记')
    gate.resolve(fullPayload(SID, [row(1, '旧数据')]))
    const r = await p
    assert.equal(r.stale, true, '淘汰后重建的写代际不得与旧令牌误匹配')
    assert.equal(internals.peekPanelMessages(SID, 'compact'), null, '旧请求不得写回缓存')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ── 60-session · 写后回焦稳健选择（0.80.19 审计）───────────────────────────
test('写后回焦：composerEditor 选择可见 composer，不聚焦隐藏/面板 contenteditable', async () => {
  const dom = installDom()
  const timers = captureTimers({ minDelay: 100, maxDelay: 5000 })
  const g = dom.g
  try {
    const { __test } = loadPlugin(g, src)
    const { block, actions } = userBlock(12)
    g.document.body.appendChild(block)
    const btn = new El('button')
    btn.className = 'mopsUserEdit'
    actions.appendChild(btn)
    const seat = new El('div')
    seat.setAttribute('data-composer-seat', '')
    const hiddenEditor = new El('div')
    hiddenEditor.setAttribute('contenteditable', 'true')
    hiddenEditor.hidden = true
    const panel = new El('div')
    panel.className = 'mopsPanel'
    const panelEditor = new El('div')
    panelEditor.setAttribute('contenteditable', 'true')
    panel.appendChild(panelEditor)
    const editor = new El('div')
    editor.setAttribute('contenteditable', 'true')
    seat.appendChild(hiddenEditor)
    seat.appendChild(panel)
    seat.appendChild(editor)
    g.document.body.appendChild(seat)
    __test.openInlineEdit(btn, block, { seq: 12, fullText: '原文' }, 'session-95fa', {
      send: async () => {
        g.document.activeElement = null
        return { ok: true, submitted: true }
      },
      notify: () => {},
      running: () => false,
      stageDraft: () => true,
    })
    const ta = block.querySelector('.mopsIeWrap').querySelector('.mopsIeText')
    ta.value = '改后的文本'
    ta.dispatch('keydown', { key: 'Enter' })
    await tick()
    await timers.flush()
    assert.equal(g.document.activeElement, editor, '焦点必须落到可见 composer，而非隐藏/面板编辑器')
    assert.notEqual(g.document.activeElement, hiddenEditor)
    assert.notEqual(g.document.activeElement, panelEditor)
  } finally {
    timers.restore()
    dom.restore()
  }
})
