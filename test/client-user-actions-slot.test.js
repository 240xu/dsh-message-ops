/**
 * 0.80.6 · 用户消息「回撤 / 铅笔」按钮走官方 `conversation.chat.user-actions` 槽，
 * 以及旧宿主上的 DOM 注入 fallback 迁移锁。
 *
 * 背景：DSH 0.3.0-rc.3 的 `MessageIconActions` 在 Copy 与 Branch 之间渲染
 * `extraActions`，来源是 `UserMessageNodeView` 的
 * `renderSlot('conversation.chat.user-actions', { messageId })`。旧实现只在
 * 200ms 扫描后用 DOM append 往官方 `.actions` 行塞按钮：官方行先出现、按钮晚到，
 * 且当自建 `.mopsUserActionsRow` 先于官方行创建时，官方行晚到会留下两行/重复按钮。
 * 这里锁两条路径：
 *   1. 官方槽可用时按钮由 React 随官方栏同步渲染（同层同级、不晚加载、不重复）；
 *   2. 旧宿主/无槽宿主仍走 DOM 注入；官方行晚到或重渲染后迁移已有按钮并移除空自建行。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { El } from './_dom.js'
import { readSource } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const BARE = 'b0b0b0b0-1111-4222-8333-444455556666'
const SID = 'session-' + BARE
const DOCK_ID = 'message-ops-revert-dock'
const USER_ACTIONS_SLOT = 'conversation.chat.user-actions'

const rowPayload = {
  running: false,
  session: { id: BARE, title: 't' },
  cursor: 10,
  total: 2,
  messages: [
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
  ],
}

function makeFetch(calls) {
  return async (url, init) => {
    const s = String(url)
    calls.push({ url: s, init })
    if (s.startsWith('/api/message-ops/messages')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, ...rowPayload }) }
    }
    if (s.startsWith('/api/message-ops/prefs')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, prefs: { v: 1, trashLocation: 'floating' } }) }
    }
    if (s.startsWith('/api/message-ops/stage/state')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, stage: null }) }
    }
    if (s.startsWith('/api/message-ops/revert')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, marker: true, shadowedSeqs: [5] }) }
    }
    if (s.startsWith('/api/message-ops/text')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, text: '消息A' }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
}

function buildBlock(document, opts = {}) {
  const block = new El('div')
  block.className = 'EvIC1a_flowItem'
  block.setAttribute('data-chat-flow-kind', opts.kind || 'user')
  block.setAttribute('data-chat-node-key', opts.key || '13:input-messageA')
  const row = new El('div')
  row.className = opts.rowClass || 'Sixlwa_userRow'
  const stack = new El('div')
  stack.className = 'Sixlwa_userStack'
  const bubble = new El('div')
  bubble.className = 've6bba_bubble'
  bubble.textContent = '消息A'
  stack.appendChild(bubble)
  row.appendChild(stack)
  block.appendChild(row)
  let actions = null
  if (opts.hasActions !== false) {
    actions = new El('div')
    actions.className = opts.actionsClass || 'xzv4MW_actions'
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
  document.body.appendChild(block)
  return { block, row, stack, bubble, actions }
}

function appendSlotButtons(slotWrap, opts = {}) {
  const revert = new El('button')
  revert.className = 'mopsUserRevert'
  revert.setAttribute('data-mops-slot', '1')
  revert.setAttribute('data-mops-first', '1')
  revert.setAttribute('aria-label', '回滚到此条')
  const edit = new El('button')
  edit.className = 'mopsUserEdit'
  edit.setAttribute('data-mops-slot', '1')
  edit.setAttribute('aria-label', '编辑并重新发送')
  revert.disabled = opts.disabled === true
  edit.disabled = opts.disabled === true
  slotWrap.appendChild(revert)
  slotWrap.appendChild(edit)
  return { revert, edit }
}

async function boot(calls) {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: makeFetch(calls) })
  h.mount(h.component(DOCK_ID), { sessionId: SID, useSessions: () => ({ byId: {} }) })
  await h.settle()
  return { timers, h }
}

function triggerScan(h) {
  h.g.window.dispatchEvent({ type: 'scroll' })
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 官方槽注册与渲染：与 Copy 同一行，顺序 回撤 → 铅笔，不靠 DOM 扫描
// ═══════════════════════════════════════════════════════════════════════════
test('官方 slot：注册 conversation.chat.user-actions，渲染回撤→铅笔且带 data-mops-slot', async () => {
  const calls = []
  const { timers, h } = await boot(calls)
  try {
    const comp = h.componentBySlot(USER_ACTIONS_SLOT, 'message-ops-user-actions')
    assert.ok(comp, '必须注册 conversation.chat.user-actions（id=message-ops-user-actions）')

    h.mount(comp, { messageId: 'A', sessionId: SID })
    await h.settle()
    const buttons = h.findAll(n => n && n.type === 'button')
    assert.equal(buttons.length, 2, '一条用户消息只渲染回撤 + 铅笔两个按钮')
    assert.equal(buttons[0].props.className, 'mopsUserRevert', '顺序：回撤在前')
    assert.equal(buttons[1].props.className, 'mopsUserEdit', '铅笔在回撤之后')
    for (const b of buttons) {
      assert.equal(b.props['data-mops-slot'], '1', '槽按钮必须标记 data-mops-slot=1（DOM 注入据此不与它重复）')
      assert.ok(String(b.props['aria-label'] || '').length > 0, 'aria-label 不得为空')
      assert.ok(String(b.props.title || '').length > 0, 'title 不得为空')
    }
    assert.equal(buttons[0].props['data-mops-first'], '1', '首按钮（回撤）带分隔标记')
    assert.equal(typeof buttons[0].props.onClick, 'function')
    assert.equal(typeof buttons[1].props.onClick, 'function')

    // 没有 durable messageId（pending/合成行）不渲染动作按钮
    h.mount(comp, { sessionId: SID })
    await h.settle()
    assert.equal(h.findAll(n => n && n.type === 'button').length, 0, '无 messageId 时槽条目必须返回空')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('官方 slot 按钮点击：回撤走 /revert 且 seq 正确；铅笔走就地编辑打开 .mopsIeWrap', async () => {
  const calls = []
  const { timers, h } = await boot(calls)
  try {
    const comp = h.componentBySlot(USER_ACTIONS_SLOT, 'message-ops-user-actions')
    assert.ok(comp, '缺 user-actions 槽注册')
    const { block, actions } = buildBlock(h.document, { slot: true })
    const { revert, edit } = appendSlotButtons(actions._slotWrap)

    // 从槽组件拿真实 onClick（不经 DOM 注入的 addEventListener）
    h.mount(comp, { messageId: 'A', sessionId: SID })
    await h.settle()
    const buttons = h.findAll(n => n && n.type === 'button')
    assert.equal(buttons.length, 2)

    // 回撤：未扫描打标也行——点击路径必须强制 ensureAssign 拿到 seq
    const ev = { currentTarget: revert, preventDefault() {}, stopPropagation() {} }
    buttons[0].props.onClick(ev)
    await waitFor(() => calls.some(c => c.url.startsWith('/api/message-ops/revert')))
    const post = calls.find(c => c.url.startsWith('/api/message-ops/revert'))
    assert.ok(post, '点击回撤必须 POST /revert')
    assert.equal(JSON.parse(post.init.body).seq, 5, 'POST 的 seq 必须是 messageId=A 对应的 5')
    await h.settle()
    assert.equal(revert.getAttribute('data-mops-busy'), null, 'busy 最终必须清理')

    // 铅笔：走 runUserEdit → 就地编辑区（不是回填 composer）
    const ev2 = { currentTarget: edit, preventDefault() {}, stopPropagation() {} }
    buttons[1].props.onClick(ev2)
    const opened = await waitFor(() => !!block.querySelector('.mopsIeWrap'))
    assert.ok(opened, '点击铅笔必须打开就地编辑区')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · 槽按钮与 DOM 注入不重复：已有槽按钮时 scan 只同步状态/属性
// ═══════════════════════════════════════════════════════════════════════════
test('槽渲染的按钮存在时：scan 不新增 DOM 按钮/自建行，只同步 aria/title/seq', async () => {
  const calls = []
  const { timers, h } = await boot(calls)
  try {
    const { block, actions } = buildBlock(h.document, { slot: true })
    const { revert, edit } = appendSlotButtons(actions._slotWrap)
    triggerScan(h)
    const ready = await waitFor(() => block.getAttribute('data-mops-seq') === '5')
    assert.ok(ready, 'scan 必须给块打上 seq')
    await h.settle()

    assert.equal(block.querySelectorAll('.mopsUserRevert').length, 1, '回撤按钮不得重复')
    assert.equal(block.querySelectorAll('.mopsUserEdit').length, 1, '铅笔按钮不得重复')
    assert.equal(block.querySelectorAll('.mopsUserActionsRow').length, 0, '有官方槽时不得出现自建行')
    assert.equal(actions.querySelectorAll('.mopsUserRevert')[0], revert, '必须继续复用槽按钮节点')
    assert.equal(actions.querySelectorAll('.mopsUserEdit')[0], edit, '必须继续复用槽按钮节点')
    assert.equal(revert.disabled, false, '配对成功后回撤按钮可用')
    assert.equal(edit.disabled, false, '配对成功后铅笔按钮可用')
    assert.match(revert.getAttribute('aria-label') || '', /回滚|Revert/i)
    assert.match(edit.getAttribute('aria-label') || '', /编辑|Edit/i)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('官方槽容器已挂载、槽按钮尚未提交时：DOM 注入不抢跑，不创建 DOM 按钮/自建行', async () => {
  const calls = []
  const { timers, h } = await boot(calls)
  try {
    const { block, actions } = buildBlock(h.document, { slot: true })
    triggerScan(h)
    const ready = await waitFor(() => block.getAttribute('data-mops-seq') === '5')
    assert.ok(ready, 'scan 仍应正常打 seq')
    await h.settle()
    assert.equal(actions.querySelectorAll('.mopsUserRevert').length, 0, '槽已接管时 DOM 注入不得抢先创建回撤按钮')
    assert.equal(actions.querySelectorAll('.mopsUserEdit').length, 0, '槽已接管时 DOM 注入不得抢先创建铅笔按钮')
    assert.equal(block.querySelectorAll('.mopsUserActionsRow').length, 0, '槽已接管时不得创建自建动作行')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 旧宿主 fallback：官方行晚到 → 迁移已有按钮到官方行并移除空自建行
// ═══════════════════════════════════════════════════════════════════════════
test('DOM fallback：官方 Copy 行晚到，已有自建行按钮迁移进官方行且不留自建行/重复', async () => {
  const calls = []
  const { timers, h } = await boot(calls)
  try {
    // 初始：用户块已出现但官方动作行还没挂载（模拟懒挂载/晚渲染）
    const { block, row } = buildBlock(h.document, { hasActions: false })
    triggerScan(h)
    const fallback = await waitFor(() => !!block.querySelector('.mopsUserActionsRow') && !!block.querySelector('.mopsUserRevert'))
    assert.ok(fallback, '无官方行时必须先建自建行 fallback')
    const oldRevert = block.querySelector('.mopsUserRevert')
    const oldEdit = block.querySelector('.mopsUserEdit')
    assert.ok(oldRevert && oldEdit)
    assert.equal(block.querySelectorAll('.mopsUserActionsRow').length, 1)
    const seqOk = await waitFor(() => block.getAttribute('data-mops-seq') === '5')
    assert.ok(seqOk, 'fallback 按钮也要能拿到 seq')

    // 官方 Copy 动作行晚到（插在 userRow 里）
    const actions = new El('div')
    actions.className = 'xzv4MW_actions'
    actions.setAttribute('data-clock', 'start')
    const copy = new El('button')
    copy.className = 'xzv4MW_action'
    copy.setAttribute('aria-label', '复制')
    actions.appendChild(copy)
    row.appendChild(actions)

    // 宿主加入动作行后触发重扫（真实环境由 MutationObserver / hover / scroll）
    triggerScan(h)
    const migrated = await waitFor(
      () =>
        actions.querySelectorAll('.mopsUserRevert').length === 1 &&
        actions.querySelectorAll('.mopsUserEdit').length === 1 &&
        block.querySelectorAll('.mopsUserActionsRow').length === 0,
    )
    assert.ok(migrated, '官方行晚到后必须把已有按钮迁移进官方行并移除自建行')
    assert.equal(block.querySelectorAll('.mopsUserRevert').length, 1, '全块只能有 1 个回撤按钮（无重复）')
    assert.equal(block.querySelectorAll('.mopsUserEdit').length, 1, '全块只能有 1 个铅笔按钮（无重复）')
    assert.equal(actions.querySelector('.mopsUserRevert'), oldRevert, '迁移应复用原按钮节点（不丢监听/状态）')
    assert.equal(actions.querySelector('.mopsUserEdit'), oldEdit, '迁移应复用原按钮节点')
    const order = actions.children.map(c => c.className)
    assert.ok(order.indexOf('mopsUserRevert') >= 0 && order.indexOf('mopsUserEdit') > order.indexOf('mopsUserRevert'), '顺序：回撤在铅笔之前')
    assert.equal(actions.querySelectorAll('.mopsUserRevert')[0].parentElement, actions, '与 Copy 同级同层')

    // 迁移后的按钮必须仍可点击
    calls.length = 0
    oldRevert.dispatch('click')
    await waitFor(() => calls.some(c => c.url.startsWith('/api/message-ops/revert')))
    const post = calls.find(c => c.url.startsWith('/api/message-ops/revert'))
    assert.ok(post, '迁移后的回撤按钮必须仍可点击')
    assert.equal(JSON.parse(post.init.body).seq, 5)
    await h.settle()
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('DOM fallback：无官方行宿主持续扫描/悬停也不重复创建（保留自建行 fallback）', async () => {
  const calls = []
  const { timers, h } = await boot(calls)
  try {
    const { block } = buildBlock(h.document, { hasActions: false })
    triggerScan(h)
    assert.ok(await waitFor(() => !!block.querySelector('.mopsUserActionsRow')))
    for (let i = 0; i < 4; i += 1) {
      triggerScan(h)
      h.document._dispatch('mouseover', { target: block.querySelector('.mopsUserRevert') || block })
      await h.settle()
    }
    assert.equal(block.querySelectorAll('.mopsUserActionsRow').length, 1, '自建行必须只有一行')
    assert.equal(block.querySelectorAll('.mopsUserRevert').length, 1, '回撤按钮不得重复')
    assert.equal(block.querySelectorAll('.mopsUserEdit').length, 1, '铅笔按钮不得重复')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · 官方行被 React 重渲染替换/清空后按钮不丢
// ═══════════════════════════════════════════════════════════════════════════
test('React 重渲染替换官方动作行：新行重新拿到回撤/铅笔，无残留旧节点', async () => {
  const calls = []
  const { timers, h } = await boot(calls)
  try {
    const { block, row, actions } = buildBlock(h.document)
    triggerScan(h)
    assert.ok(await waitFor(() => !!actions.querySelector('.mopsUserRevert') && !!actions.querySelector('.mopsUserEdit')))

    // React 卸载旧动作行、挂载新动作行（节点被替换）
    row.removeChild(actions)
    const next = new El('div')
    next.className = 'xzv4MW_actions'
    next.setAttribute('data-clock', 'start')
    const copy = new El('button')
    copy.className = 'xzv4MW_action'
    copy.setAttribute('aria-label', '复制')
    next.appendChild(copy)
    row.appendChild(next)

    triggerScan(h)
    const ready = await waitFor(
      () => next.querySelectorAll('.mopsUserRevert').length === 1 && next.querySelectorAll('.mopsUserEdit').length === 1,
    )
    assert.ok(ready, '重渲染替换后的官方行动作行必须重新注入按钮')
    assert.equal(block.querySelectorAll('.mopsUserRevert').length, 1)
    assert.equal(block.querySelectorAll('.mopsUserEdit').length, 1)
    assert.equal(block.querySelectorAll('.mopsUserActionsRow').length, 0)
    assert.equal(next.querySelector('.mopsUserRevert').getAttribute('data-mops-first'), '1', '首按钮分隔标记必须补回')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('React 重渲染清空官方行动作行子节点（同节点仍在）：按钮补回且不重复', async () => {
  const calls = []
  const { timers, h } = await boot(calls)
  try {
    const { block, actions } = buildBlock(h.document)
    triggerScan(h)
    assert.ok(await waitFor(() => !!actions.querySelector('.mopsUserRevert')))

    // 仅保留官方 Copy（模拟 React 清掉非受控子节点）
    for (const child of actions.children.slice()) {
      if (!String(child.className || '').includes('xzv4MW_action')) actions.removeChild(child)
    }
    triggerScan(h)
    const ready = await waitFor(
      () => actions.querySelectorAll('.mopsUserRevert').length === 1 && actions.querySelectorAll('.mopsUserEdit').length === 1,
    )
    assert.ok(ready, '官方行被清空后必须补回按钮')
    assert.equal(block.querySelectorAll('.mopsUserRevert').length, 1)
    assert.equal(block.querySelectorAll('.mopsUserEdit').length, 1)
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · 非用户行（steering / question / turn-tail）不误注入用户动作
// ═══════════════════════════════════════════════════════════════════════════
test('steering 仍走 DOM fallback；question-reply / turn-tail 不注入用户动作', async () => {
  const calls = []
  const { timers, h } = await boot(calls)
  try {
    const steering = buildBlock(h.document, { kind: 'steering', key: '13:input-messageA' })
    const qr = buildBlock(h.document, { kind: 'question-reply', key: '13:input-messageQ' })
    const tail = buildBlock(h.document, {
      kind: 'turn-tail',
      key: '18:turn-tail1',
      rowClass: 'TS9iAW_root',
    })
    triggerScan(h)
    assert.ok(await waitFor(() => !!steering.actions.querySelector('.mopsUserRevert')))
    assert.equal(steering.actions.querySelector('.mopsUserRevert').parentElement, steering.actions, 'steering 无槽容器时走 DOM fallback 注入官方行')
    assert.equal(qr.block.querySelector('.mopsUserRevert'), null, 'question-reply 不是用户消息')
    assert.equal(tail.block.querySelector('.mopsUserRevert'), null, 'turn-tail 不是用户消息')
  } finally {
    h.dispose()
    timers.restore()
  }
})
