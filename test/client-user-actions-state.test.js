/**
 * 0.80.7 · 官方 user-actions 槽按钮的状态同步与边界（真执行 DOM）。
 *
 * 0.80.6 把回撤/铅笔按钮接到官方 `conversation.chat.user-actions` 槽后，按钮由 React
 * 随官方动作行渲染；这里锁住后续交互细节：
 *   · partial 只读尾窗 / `/messages` 404/500 时槽组件不渲染死按钮，且插件不得摘除
 *     React 持有的槽按钮（只摘自己 DOM 注入的按钮）；
 *   · 槽点击在无 dock / `__currentSessionId` 时能从 DOM 会话容器回退取得 sessionId；
 *   · 写请求在途 busy 的 disabled 同步、失败（500/409）后清理 busy 并恢复可用、重试成功；
 *   · staged/hidden 隐藏时禁用、恢复可见后重新可用；running 时铅笔/回撤保持可点并标注；
 *   · 重复 messageId 不重复按钮/串号；槽按钮静态 SVG、aria、顺序（回撤→铅笔）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { El } from './_dom.js'
import { readSource } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const BARE = 'c0c0c0c0-1111-4222-8333-444455556666'
const SID = 'session-' + BARE
const DOCK_ID = 'message-ops-revert-dock'
const USER_ACTIONS_SLOT = 'conversation.chat.user-actions'
const TOAST_HOST_ID = 'dsh-message-ops-toasts'

const baseMessages = [
  {
    seq: 5,
    type: 'user/message',
    role: 'user',
    id: 'A',
    snippet: '消息A',
    fullText: '消息A',
    sourceKind: 'user',
    visible: true,
    shadowed: false,
    ownShadowed: false,
    editShadowed: false,
  },
  {
    seq: 9,
    type: 'assistant/message',
    role: 'assistant',
    id: 'B',
    snippet: '答',
    fullText: '答',
    visible: true,
    shadowed: false,
    turn: 1,
    step: 1,
  },
]

function payload(extra = {}) {
  return {
    running: false,
    session: { id: BARE, title: 't' },
    cursor: 10,
    total: baseMessages.length,
    messages: baseMessages,
    ...extra,
  }
}

function res(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

function makeFetch(calls, state) {
  return async (url, init) => {
    const s = String(url)
    calls.push({ url: s, init })
    if (s.startsWith('/api/message-ops/messages')) {
      if (state.msgFail) return res(state.msgFail, { ok: false, error: 'boom' })
      return res(200, { ok: true, ...payload(state.payload || {}) })
    }
    if (s.startsWith('/api/message-ops/prefs')) {
      return res(200, { ok: true, prefs: { v: 1, trashLocation: 'floating' } })
    }
    if (s.startsWith('/api/message-ops/stage/state')) return res(200, { ok: true, stage: null })
    if (s.startsWith('/api/message-ops/revert')) {
      if (typeof state.revert === 'function') return state.revert(calls)
      return res(200, { ok: true, marker: true, shadowedSeqs: [5] })
    }
    if (s.startsWith('/api/message-ops/text')) return res(200, { ok: true, text: '消息A' })
    return res(200, { ok: true })
  }
}

function buildBlock(root, opts = {}) {
  const block = new El('div')
  block.className = 'EvIC1a_flowItem'
  block.setAttribute('data-chat-flow-kind', opts.kind || 'user')
  block.setAttribute('data-chat-node-key', opts.key || '13:input-messageA')
  if (opts.pendingSteering) block.setAttribute('data-pending-steering', 'true')
  if (opts.echo) block.setAttribute('data-submission-echo', 'true')
  const row = new El('div')
  row.className = 'Sixlwa_userRow'
  const stack = new El('div')
  stack.className = 'Sixlwa_userStack'
  const bubble = new El('div')
  bubble.className = 've6bba_bubble'
  bubble.textContent = opts.text || '消息A'
  stack.appendChild(bubble)
  row.appendChild(stack)
  block.appendChild(row)
  let actions = null
  if (opts.hasActions !== false) {
    actions = new El('div')
    actions.className = 'xzv4MW_actions'
    actions.setAttribute('data-clock', 'start')
    const copy = new El('button')
    copy.className = 'xzv4MW_action'
    copy.setAttribute('aria-label', '复制')
    actions.appendChild(copy)
    if (opts.slot) {
      const slotWrap = new El('div')
      slotWrap.setAttribute('data-slot', USER_ACTIONS_SLOT)
      slotWrap.style.display = 'contents'
      actions.appendChild(slotWrap)
      actions._slotWrap = slotWrap
    }
    row.appendChild(actions)
  }
  root.appendChild(block)
  return { block, row, stack, bubble, actions }
}

function appendSlotButtons(slotWrap) {
  const revert = new El('button')
  revert.type = 'button'
  revert.className = 'mopsUserRevert'
  revert.setAttribute('data-mops-slot', '1')
  revert.setAttribute('data-mops-first', '1')
  revert.setAttribute('aria-label', '回滚到此条')
  const edit = new El('button')
  edit.type = 'button'
  edit.className = 'mopsUserEdit'
  edit.setAttribute('data-mops-slot', '1')
  edit.setAttribute('aria-label', '编辑并重新发送')
  slotWrap.appendChild(revert)
  slotWrap.appendChild(edit)
  return { revert, edit }
}

async function boot(calls, state = {}, mountDock = true) {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: makeFetch(calls, state) })
  if (mountDock) {
    h.mount(h.component(DOCK_ID), { sessionId: SID, useSessions: () => ({ byId: {} }) })
    await h.settle()
  }
  return { timers, h }
}

function triggerScan(h) {
  h.g.window.dispatchEvent({ type: 'scroll' })
}

function slotButtons(h) {
  return h.findAll(n => n && n.type === 'button')
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · partial 只读：槽组件不渲染按钮；不摘 React 槽按钮
// ═══════════════════════════════════════════════════════════════════════════
test('partial 只读：槽组件不渲染按钮，removeUserActions 只摘插件自有 DOM 按钮', async () => {
  const calls = []
  const state = {
    payload: { partial: true, partialReason: 'log-too-large', partialWindowBytes: 1024, partialFromSeq: 5 },
  }
  const { timers, h } = await boot(calls, state)
  try {
    const { block, actions } = buildBlock(h.document.body, { slot: true })
    const { revert, edit } = appendSlotButtons(actions._slotWrap)
    // DOM fallback 注入的按钮（插件自有）应被摘除；React 槽按钮不应被摘除。
    const domBtn = new El('button')
    domBtn.className = 'mopsUserRevert'
    domBtn.setAttribute('data-mops-dom', '1')
    actions.appendChild(domBtn)

    triggerScan(h)
    const partialLanded = await waitFor(async () => {
      await h.settle()
      return h.api.__test.peekRowsCache() && h.api.__test.peekRowsCache().partial === true
    })
    assert.ok(partialLanded, '前提：partial 响应已落地')
    await h.settle()
    assert.equal(domBtn.isConnected, false, '插件自有 DOM 按钮在 partial 时必须摘掉')
    assert.equal(revert.isConnected, true, 'React 槽按钮不得被 removeUserActions 直接摘除')
    assert.equal(edit.isConnected, true, 'React 槽按钮不得被 removeUserActions 直接摘除')

    const comp = h.componentBySlot(USER_ACTIONS_SLOT, 'message-ops-user-actions')
    assert.ok(comp, '缺 user-actions 槽注册')
    h.mount(comp, { messageId: 'A', sessionId: SID })
    await h.settle()
    assert.equal(slotButtons(h).length, 0, 'partial 只读尾窗的槽组件不得渲染回撤/铅笔按钮')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · /messages 404/500：不显示死按钮；恢复后槽按钮重新出现并打 seq
// ═══════════════════════════════════════════════════════════════════════════
test('/messages 500：槽组件隐藏死按钮，行表恢复后槽按钮重新渲染且块打上 seq', async () => {
  const calls = []
  const state = { msgFail: 500 }
  const { timers, h } = await boot(calls, state)
  try {
    const { block, actions } = buildBlock(h.document.body, { slot: true })
    const { revert } = appendSlotButtons(actions._slotWrap)
    const comp = h.componentBySlot(USER_ACTIONS_SLOT, 'message-ops-user-actions')

    triggerScan(h)
    assert.ok(
      await waitFor(async () => {
        await h.settle()
        return calls.filter(c => c.url.startsWith('/api/message-ops/messages')).length >= 1
      }),
      '前提：/messages 已请求',
    )
    await h.settle()
    h.mount(comp, { messageId: 'A', sessionId: SID })
    await h.settle()
    assert.equal(
      slotButtons(h).length,
      0,
      '/messages 500 不行把回撤/铅笔渲染成可点的死按钮',
    )
    assert.equal(block.getAttribute('data-mops-seq'), null, '未取到行表时块不得伪造 seq')

    // 恢复：行表可读后，已挂载的槽组件应随状态通知重新渲染按钮并完成打标。
    state.msgFail = 0
    triggerScan(h)
    const recovered = await waitFor(async () => {
      await h.settle()
      return block.getAttribute('data-mops-seq') === '5' && slotButtons(h).length === 2
    })
    assert.ok(recovered, '行表恢复后槽组件必须重新渲染 2 个按钮且块打上 seq=5')
    await h.settle()
    assert.equal(slotButtons(h).length, 2)
    assert.equal(revert.disabled, false, '恢复后槽按钮可用')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 槽点击回退 sessionId：无 dock / __currentSessionId 时取 DOM 会话容器
// ═══════════════════════════════════════════════════════════════════════════
test('槽点击：无 dock 时从 DOM 会话容器回退取得 sessionId 并发出 /revert', async () => {
  const calls = []
  const { timers, h } = await boot(calls, {}, false)
  try {
    const host = new El('div')
    host.setAttribute('data-conversation-session', SID)
    h.document.body.appendChild(host)
    const { actions } = buildBlock(host, { slot: true })
    const { revert, edit } = appendSlotButtons(actions._slotWrap)
    const comp = h.componentBySlot(USER_ACTIONS_SLOT, 'message-ops-user-actions')
    h.mount(comp, { messageId: 'A' })
    await h.settle()
    const btns = slotButtons(h)
    assert.equal(btns.length, 2, '槽组件应渲染回撤+铅笔')
    assert.equal(btns[0].props.className, 'mopsUserRevert')
    assert.equal(btns[1].props.className, 'mopsUserEdit')

    calls.length = 0
    btns[0].props.onClick({ currentTarget: revert, preventDefault() {}, stopPropagation() {} })
    const posted = await waitFor(() => calls.some(c => c.url === '/api/message-ops/revert'))
    assert.ok(posted, '无 dock 时槽回撤必须回退 DOM 会话容器取 sid 并 POST /revert')
    const post = calls.find(c => c.url === '/api/message-ops/revert')
    const body = JSON.parse(post.init.body)
    assert.equal(body.sessionId, SID, 'POST 必须带 DOM 容器上的 sessionId')
    assert.equal(body.seq, 5, 'POST 的 seq 必须是 messageId=A 对应的 5')
    await h.settle()
    assert.equal(revert.getAttribute('data-mops-busy'), null, 'busy 必须清理')
    assert.equal(edit.disabled, false)
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · 槽点击 busy / 失败恢复 / 重试
// ═══════════════════════════════════════════════════════════════════════════
test('槽回撤：busy 期间扫描不得重新启用；500 失败后清理 busy 复可用；重试成功；409 提示运行中', async () => {
  const calls = []
  const state = { mode: 'ok', release: null }
  state.revert = async () => {
    if (state.mode === 'gate') {
      await new Promise(resolve => {
        state.release = resolve
      })
    }
    if (state.mode === 'gate' || state.mode === '500') return res(500, { ok: false, error: 'boom' })
    if (state.mode === '409') return res(409, { ok: false, error: 'session is running; stop it first' })
    return res(200, { ok: true, marker: true, shadowedSeqs: [5] })
  }
  const { timers, h } = await boot(calls, state)
  try {
    const { block, actions } = buildBlock(h.document.body, { slot: true })
    const { revert } = appendSlotButtons(actions._slotWrap)
    triggerScan(h)
    assert.ok(await waitFor(() => block.getAttribute('data-mops-seq') === '5'), '前提：完成打标')
    await h.settle()
    const comp = h.componentBySlot(USER_ACTIONS_SLOT, 'message-ops-user-actions')
    h.mount(comp, { messageId: 'A', sessionId: SID })
    await h.settle()

    // 第一次：请求在途（gate）→ busy + disabled；scan 不得重新启用；重复点击不产生第二次 POST。
    state.mode = 'gate'
    calls.length = 0
    slotButtons(h)[0].props.onClick({ currentTarget: revert, preventDefault() {}, stopPropagation() {} })
    assert.ok(
      await waitFor(() => calls.some(c => c.url === '/api/message-ops/revert')),
      '点击必须发出 /revert',
    )
    assert.equal(revert.disabled, true, '点击后必须立刻禁用')
    assert.equal(revert.getAttribute('data-mops-busy'), '1', '点击后必须同步打 data-mops-busy=1')
    triggerScan(h)
    await h.settle()
    assert.equal(revert.disabled, true, 'busy 期间 scan 不得重新启用槽按钮')
    assert.equal(revert.getAttribute('data-mops-busy'), '1')
    slotButtons(h)[0].props.onClick({ currentTarget: revert, preventDefault() {}, stopPropagation() {} })
    await h.settle()
    assert.equal(
      calls.filter(c => c.url === '/api/message-ops/revert').length,
      1,
      'busy 期间重复点击不得再发第二次 /revert',
    )
    state.mode = '500'
    state.release()
    assert.ok(
      await waitFor(async () => {
        await h.settle()
        return revert.getAttribute('data-mops-busy') === null && revert.disabled === false
      }),
      '500 失败后 finally 必须清理 busy 并恢复可用',
    )

    // 重试：500 → 409（服务端运行中兜底）→ 提示运行中且仍恢复可用。
    state.mode = '409'
    calls.length = 0
    slotButtons(h)[0].props.onClick({ currentTarget: revert, preventDefault() {}, stopPropagation() {} })
    const got409 = await waitFor(async () => {
      await h.settle()
      return calls.some(c => c.url === '/api/message-ops/revert') && revert.getAttribute('data-mops-busy') === null
    })
    assert.ok(got409, '409 后必须清理 busy')
    assert.equal(revert.disabled, false, '409 失败后槽按钮必须恢复可用')
    const toastHost = h.document.getElementById(TOAST_HOST_ID)
    const toastText = toastHost
      ? toastHost.children.map(c => c.textContent || '').join('|')
      : ''
    assert.match(toastText, /运行中|running/i, '409 运行中必须给出本地化运行中提示')

    // 重试成功：恢复可用且收尾清理 busy。
    state.mode = 'ok'
    calls.length = 0
    slotButtons(h)[0].props.onClick({ currentTarget: revert, preventDefault() {}, stopPropagation() {} })
    const retried = await waitFor(async () => {
      await h.settle()
      return calls.some(c => c.url === '/api/message-ops/revert') && !revert.hasAttribute('data-mops-busy')
    })
    assert.ok(retried, '失败后重试点击必须成功发出 /revert')
    await h.settle()
    assert.equal(revert.getAttribute('data-mops-busy'), null)
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · hidden/staged/running 状态同步与恢复
// ═══════════════════════════════════════════════════════════════════════════
test('staged/hidden：槽按钮禁用；隐藏解除后重新可用；running 时保持可点并标注运行中', async () => {
  const calls = []
  const state = { payload: { stage: { kind: 'revert', seq: 5, upToSeq: null } } }
  const { timers, h } = await boot(calls, state)
  try {
    const { block, actions } = buildBlock(h.document.body, { slot: true })
    const { revert, edit } = appendSlotButtons(actions._slotWrap)
    triggerScan(h)
    assert.ok(await waitFor(() => block.getAttribute('data-mops-seq') === '5'), '前提：完成打标')
    await h.settle()
    assert.equal(block.getAttribute('hidden'), 'until-found', 'staged 目标块必须 hidden=until-found')
    assert.equal(revert.disabled, true, 'hidden 块的槽回撤按钮必须禁用')
    assert.equal(edit.disabled, true, 'hidden 块的槽铅笔按钮必须禁用')

    // stage 取消（本地读缓存 stage 摘要清空，服务端 stage 已取消）→ 下一次 scan
    // 重新叠加行表并移除 hidden，槽按钮重新可用。
    h.api.__test.setPanelMessagesStage(SID, null)
    triggerScan(h)
    assert.ok(
      await waitFor(async () => {
        await h.settle()
        return (
          block.hasAttribute('hidden') === false &&
          revert.disabled === false &&
          edit.disabled === false
        )
      }),
      'stage 取消后块必须恢复可见且槽按钮重新可用',
    )
  } finally {
    h.dispose()
    timers.restore()
  }

  // running：按红线铅笔/回撤入口都保持可点，仅以 title/aria/data-mops-running 标注。
  const calls2 = []
  const state2 = { payload: { running: true } }
  const { timers: t2, h: h2 } = await boot(calls2, state2)
  try {
    const { block, actions } = buildBlock(h2.document.body, { slot: true })
    const { revert, edit } = appendSlotButtons(actions._slotWrap)
    triggerScan(h2)
    assert.ok(await waitFor(() => block.getAttribute('data-mops-seq') === '5'), '前提：完成打标')
    await h2.settle()
    assert.equal(revert.disabled, false, 'running 时回撤入口仍可点（点击后本地提示先停止）')
    assert.equal(edit.disabled, false, 'running 时铅笔必须可点打开编辑器')
    assert.equal(revert.getAttribute('data-mops-running'), '1')
    assert.equal(edit.getAttribute('data-mops-running'), '1')
    assert.match(revert.getAttribute('aria-label') || '', /运行中|running/i)
    assert.match(edit.getAttribute('aria-label') || '', /运行|running/i)
  } finally {
    h2.dispose()
    t2.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 6 · 重复 messageId / pending steering / 本地回显 / 静态 SVG / 顺序
// ═══════════════════════════════════════════════════════════════════════════
test('重复 messageId 两行各自成对且同 seq；pending steering / 本地回显不注入用户动作', async () => {
  const calls = []
  const { timers, h } = await boot(calls)
  try {
    const one = buildBlock(h.document.body, { slot: true })
    const two = buildBlock(h.document.body, { slot: true, text: '消息A(副本)' })
    const b1 = appendSlotButtons(one.actions._slotWrap)
    const b2 = appendSlotButtons(two.actions._slotWrap)
    triggerScan(h)
    assert.ok(
      await waitFor(
        () =>
          one.block.getAttribute('data-mops-seq') === '5' && two.block.getAttribute('data-mops-seq') === '5',
      ),
      '同 messageId 的两个块都必须映射到 seq=5',
    )
    await h.settle()
    assert.equal(one.block.querySelectorAll('.mopsUserRevert').length, 1, '第一行只保留 1 个槽回撤')
    assert.equal(two.block.querySelectorAll('.mopsUserRevert').length, 1, '第二行只保留 1 个槽回撤')
    assert.equal(one.block.querySelectorAll('.mopsUserEdit').length, 1)
    assert.equal(two.block.querySelectorAll('.mopsUserEdit').length, 1)
    assert.equal(b1.revert.disabled, false)
    assert.equal(b2.revert.disabled, false)

    // pending steering / 本地回显：没有 durable messageId，不得经 DOM fallback 注入按钮。
    const pending = buildBlock(h.document.body, { kind: 'steering', pendingSteering: true, hasActions: false })
    const echo = buildBlock(h.document.body, { kind: 'user', echo: true, hasActions: false })
    triggerScan(h)
    await h.settle()
    assert.equal(pending.block.querySelector('.mopsUserRevert'), null, 'pending steering 不注入回撤')
    assert.equal(pending.block.querySelector('.mopsUserEdit'), null, 'pending steering 不注入铅笔')
    assert.equal(echo.block.querySelector('.mopsUserRevert'), null, '本地回显不注入回撤')
    assert.equal(echo.block.querySelector('.mopsUserEdit'), null, '本地回显不注入铅笔')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('槽按钮顺序/aria/静态 SVG：回撤→铅笔、type=button、dangerouslySetInnerHTML 仅静态 SVG', async () => {
  const calls = []
  const { timers, h } = await boot(calls)
  try {
    const comp = h.componentBySlot(USER_ACTIONS_SLOT, 'message-ops-user-actions')
    h.mount(comp, { messageId: '<img src=x onerror=alert(1)>', sessionId: SID })
    await h.settle()
    const btns = slotButtons(h)
    assert.equal(btns.length, 2)
    assert.equal(btns[0].props.className, 'mopsUserRevert', '顺序：回撤在前')
    assert.equal(btns[1].props.className, 'mopsUserEdit', '铅笔在回撤后')
    for (const b of btns) {
      assert.equal(b.props.type, 'button', '必须显式 type=button（避免表单提交）')
      assert.equal(b.props['data-mops-slot'], '1')
      assert.ok(String(b.props.title || '').length > 0)
      assert.ok(String(b.props['aria-label'] || '').length > 0)
      const html = b.props.dangerouslySetInnerHTML && b.props.dangerouslySetInnerHTML.__html
      assert.equal(typeof html, 'string')
      assert.ok(html.startsWith('<svg'), '图标必须走静态 SVG')
      assert.doesNotMatch(html, /onerror|img src|messageId|<script/i, '图标 HTML 不得夹带 messageId/事件')
    }
    assert.equal(btns[0].props['data-mops-first'], '1', '仅首按钮带分隔标记')
    assert.equal(btns[1].props['data-mops-first'], undefined, '铅笔不重复分隔标记')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('槽铅笔：取数在途 busy+禁用且 scan 不重新启用；请求 500 后清理 busy 并恢复可用', async () => {
  const calls = []
  const state = { gate: false, release: null, fail: false }
  const timers = quarantineTimers()
  const baseFetch = makeFetch(calls, state)
  const fetchImpl = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages') && state.gate) {
      state.gate = false
      await new Promise(resolve => {
        state.release = resolve
      })
      if (state.fail) return res(500, { ok: false, error: 'boom' })
    }
    return baseFetch(url, init)
  }
  const h = mountClient(src, { fetch: fetchImpl })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID, useSessions: () => ({ byId: {} }) })
    await h.settle()
    const { block, actions } = buildBlock(h.document.body, { slot: true })
    const { edit } = appendSlotButtons(actions._slotWrap)
    triggerScan(h)
    assert.ok(await waitFor(() => block.getAttribute('data-mops-seq') === '5'), '前提：完成打标')
    await h.settle()
    const comp = h.componentBySlot(USER_ACTIONS_SLOT, 'message-ops-user-actions')
    h.mount(comp, { messageId: 'A', sessionId: SID })
    await h.settle()

    state.gate = true
    state.fail = true
    calls.length = 0
    slotButtons(h)[1].props.onClick({ currentTarget: edit, preventDefault() {}, stopPropagation() {} })
    assert.equal(edit.disabled, true, '点击后必须立刻禁用槽铅笔')
    assert.equal(edit.getAttribute('data-mops-busy'), '1', '点击后必须同步打 busy')
    triggerScan(h)
    await h.settle()
    assert.equal(edit.disabled, true, 'busy 期间 scan 不得重新启用槽铅笔')
    assert.equal(edit.getAttribute('data-mops-busy'), '1')
    state.release()
    assert.ok(
      await waitFor(async () => {
        await h.settle()
        return (
          calls.some(c => c.url.startsWith('/api/message-ops/messages')) &&
          edit.getAttribute('data-mops-busy') === null &&
          edit.disabled === false
        )
      }),
      '请求 500 后 finally 必须清理 busy 并恢复槽铅笔',
    )
  } finally {
    h.dispose()
    timers.restore()
  }
})
