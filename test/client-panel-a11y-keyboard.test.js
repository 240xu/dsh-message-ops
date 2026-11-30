/**
 * 0.56.0 · 面板可访问性（键盘 / 焦点）**真执行**测试。
 *
 * 与既有 `panel-layout.test.js`（对 `src/client.js` 做文本断言）不同，本文件把
 * `OpsPanel` 真的挂载起来执行：打开事件、effect 注册、state 更新、事件回调全部
 * 真跑，只对**触摸不到的 DOM 提交**做最小替身：
 *   · `ref.current` 由 React 提交阶段赋值，本仓库的渲染器不提交 DOM →
 *     测试从 vnode 的 `props.ref` 取到同一个 ref 对象再挂上测试节点（等价于提交）；
 *   · `document.addEventListener` 在 DOM 桩里是 no-op → 测试换成捕获函数，把
 *     面板真正注册的 `keydown` 处理器拿在手里，再按浏览器语义派发；
 *   · 焦点目标只需 `offsetWidth/getAttribute/getClientRects/focus` 这几个生产代码
 *     实际用到的面，直接给对象替身，不引入布局引擎。
 *
 * 覆盖：焦点陷阱（Tab 循环 / Shift+Tab 反向 / 确认层作用域 / 无焦点项兜底 / 关闭
 * 解绑）、背景 inert 隔离与还原、焦点归还触发元素、Esc 分层（搜索词 → 确认层 →
 * 动作层 → 关面板，busy 忽略）、tabs 的 roving tabindex/方向键/aria-controls
 * 有效性、消息列表的 ↑/↓/Home/End/PageUp/PageDown/Enter 与 aria-activedescendant
 * 有效性。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'
import { El } from './_dom.js'

const src = readSource()
const SID = 'session-a11y0000-1111-4222-8333-444455556666'
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

/** 8 条消息（seq 2..9）：全部落在虚拟列表首屏窗口内，键盘目标都能断言到。 */
function makeRows(count = 8) {
  return Array.from({ length: count }, (_, i) => ({
    seq: i + 2,
    role: i % 2 === 1 ? 'assistant' : 'user',
    visible: true,
    shadowed: false,
    snippet: '消息摘要' + (i + 2),
    fullText: '消息全文' + (i + 2),
    time: 1790000000000 + i,
  }))
}

function backend(rows, overrides = {}) {
  const calls = []
  const fetch = async (url, init) => {
    const s = String(url)
    calls.push({ url: s, init })
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: SID, title: 'A11y 会话', confirmTitle: 'A11y 会话' },
        running: false,
        total: rows.length,
        messages: rows,
      })
    }
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '消息全文' })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    if (s.startsWith('/api/message-ops/session/trash')) return okRes({ entries: overrides.trash || [] })
    if (overrides.pending && s.includes(overrides.pending)) return new Promise(() => {})
    return okRes({})
  }
  return { fetch, calls }
}

function mountPanel(options = {}) {
  const rows = options.rows || makeRows()
  const be = backend(rows, options.overrides)
  const h = mountClient(src, { fetch: be.fetch })
  h.mount(h.component(PANEL), {})
  return { h, be }
}

function openPanel(h) {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: 'A11y 会话' } }))
}

/** 捕获面板注册到 document 上的 keydown（DOM 桩的 addEventListener 是 no-op）。 */
function captureDocumentKeydown(h) {
  const handlers = []
  h.document.addEventListener = (type, fn) => handlers.push({ type, fn })
  h.document.removeEventListener = (type, fn) => {
    const at = handlers.findIndex(x => x.type === type && x.fn === fn)
    if (at >= 0) handlers.splice(at, 1)
  }
  return handlers
}

/** 按浏览器语义派发一次 document 级 keydown，返回事件对象（含 prevented 结果）。 */
function pressTab(handlers, shiftKey) {
  const ev = { key: 'Tab', shiftKey: !!shiftKey, prevented: false, preventDefault() { this.prevented = true } }
  for (const { type, fn } of handlers) if (type === 'keydown') fn(ev)
  return ev
}

/** 派发 window 级 keydown（面板的 Esc `/` 处理器注册在 window 上）。 */
function pressWindowKey(h, key, extra = {}) {
  const ev = {
    key,
    prevented: false,
    stopped: false,
    preventDefault() { this.prevented = true },
    stopPropagation() { this.stopped = true },
    ...extra,
  }
  for (const fn of h.g.window._listeners.get('keydown') || []) fn(ev)
  return ev
}

const nodeByClass = (h, className) => h.findAll(n => n.props && n.props.className === className)[0]
const panelSection = h => h.findAll(n => n.type === 'section' && n.props && n.props.className === 'mopsPanel')[0]
const panelRefOf = h => panelSection(h).props.ref
const scrimRefOf = h => nodeByClass(h, 'mopsPanelScrim').props.ref
const messagesList = h => h.findAll(n => n.props && n.props.className === 'mopsList' && n.props['aria-label'])[0]
const optionNodes = h => h.findAll(n => n.props && /^mops-opt-/.test(String(n.props.id || '')))
const tabs = h => h.findAll(n => n.props && n.props.role === 'tab')
const tabpanelIds = h => new Set(h.findAll(n => n.props && n.props.role === 'tabpanel').map(n => n.props.id))
const searchInput = h => h.findAll(n => n.type === 'input' && n.props.className === 'mopsSearch')[0]

/** 真实 DOM 按钮的最小替身：只实现 `focusablesIn` 与 `contains` 用到的面。 */
function fakeButton(h, name) {
  return {
    tagName: 'BUTTON',
    name,
    offsetWidth: 24,
    offsetHeight: 24,
    getAttribute: () => null,
    getClientRects: () => [{ width: 24, height: 24 }],
    focus() {
      h.document.activeElement = this
    },
  }
}

/** 真实 <section class=mopsPanel> 的最小替身：只回答「里面有哪些可聚焦项」。 */
function fakeScope(h, buttons) {
  return {
    buttons,
    queried: 0,
    focusCount: 0,
    querySelectorAll(selector) {
      this.queried += 1
      assert.match(String(selector), /button:not\(\[disabled\]\)/, 'focusablesIn 必须按可聚焦选择器查询')
      return buttons
    },
    contains(node) {
      return buttons.includes(node)
    },
    focus() {
      this.focusCount += 1
      h.document.activeElement = this
    },
  }
}

/** 事件对象：导航键只需要 key/preventDefault。 */
function keyEvent(key) {
  return { key, prevented: false, preventDefault() { this.prevented = true } }
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 焦点陷阱
// ═══════════════════════════════════════════════════════════════════════════
test('焦点陷阱：打开后 Tab 在面板内循环，Shift+Tab 反向，关闭后解绑', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel()
  try {
    const handlers = captureDocumentKeydown(h)
    await h.settle()
    openPanel(h)
    await h.settle()

    assert.equal(handlers.filter(x => x.type === 'keydown').length, 1, '面板打开时必须注册且只注册一个 document keydown 陷阱')

    const b1 = fakeButton(h, 'b1')
    const b2 = fakeButton(h, 'b2')
    const b3 = fakeButton(h, 'b3')
    const scope = fakeScope(h, [b1, b2, b3])
    panelRefOf(h).current = scope

    // 焦点还在面板外（打开前焦点在触发元素上，或没有焦点）→ Tab 落到第一个可聚焦项
    h.document.activeElement = null
    let ev = pressTab(handlers, false)
    assert.equal(ev.prevented, true, '焦点在面板外时 Tab 必须被拦截（否则会跑到背景）')
    assert.equal(h.document.activeElement, b1, 'Tab 应把焦点送进面板第一项')

    // 最后一项 Tab → 第一项
    h.document.activeElement = b3
    ev = pressTab(handlers, false)
    assert.equal(ev.prevented, true, '从末项 Tab 必须被拦截并回到首项')
    assert.equal(h.document.activeElement, b1, '末项 Tab 循环到首项')

    // 首项 Shift+Tab → 最后一项
    h.document.activeElement = b1
    ev = pressTab(handlers, true)
    assert.equal(ev.prevented, true, '从首项 Shift+Tab 必须被拦截并回到末项')
    assert.equal(h.document.activeElement, b3, 'Shift+Tab 反向循环到末项')

    // 中间项正常移动：不拦截（交给浏览器）
    h.document.activeElement = b2
    ev = pressTab(handlers, false)
    assert.equal(ev.prevented, false, '中间项 Tab 不应被拦截')
    assert.equal(h.document.activeElement, b2, '中间项 Tab 由浏览器移动，陷阱不改焦点')

    // 焦点容器本身（section tabIndex=-1）→ Tab 落到首项
    h.document.activeElement = scope
    ev = pressTab(handlers, false)
    assert.equal(ev.prevented, true)
    assert.equal(h.document.activeElement, b1)

    // 没有可聚焦项 → 拦截并把焦点压在容器上
    const empty = fakeScope(h, [])
    panelRefOf(h).current = empty
    ev = pressTab(handlers, false)
    assert.equal(ev.prevented, true, '无可聚焦项时也必须拦截 Tab（否则焦点逃出模态）')
    assert.equal(empty.focusCount, 1, '兜底焦点落在面板容器上')
    assert.equal(h.document.activeElement, empty)

    // 关闭 → 陷阱必须解绑（effect cleanup）
    pressWindowKey(h, 'Escape')
    await h.settle()
    assert.equal(handlers.length, 0, '面板关闭后必须移除 document keydown 陷阱')
    h.document.activeElement = b1
    ev = pressTab(handlers, false)
    assert.equal(ev.prevented, false, '关闭后不得再拦截 Tab')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · 背景隔离 + 焦点归还
// ═══════════════════════════════════════════════════════════════════════════
test('模态隔离：背景节点 inert/aria-hidden，关闭后精确还原，焦点回到触发元素', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel()
  try {
    await h.settle()
    const trigger = new El('button')
    trigger.setAttribute('data-test', 'trigger')
    h.document.body.appendChild(trigger)

    // 第一次打开：拿到 scrimRef（React 提交后才会指向真实节点，这里手工挂）
    h.document.activeElement = trigger
    openPanel(h)
    await h.settle()
    const scrimRef = scrimRefOf(h)
    pressWindowKey(h, 'Escape')
    await h.settle()
    await new Promise(r => setTimeout(r, 10))

    // 第二次打开：scrim 的真实节点已在 body 里，会走 0.11.8 的 body 兄弟隔离逻辑
    const background = new El('div')
    background.className = 'session-list'
    h.document.body.appendChild(background)
    const scrim = new El('div')
    h.document.body.appendChild(scrim)
    scrimRef.current = scrim
    h.document.activeElement = trigger
    openPanel(h)
    await h.settle()

    assert.equal(background.getAttribute('inert'), '', '背景必须 inert（不可聚焦/点击）')
    assert.equal(background.getAttribute('aria-hidden'), 'true', '背景必须对读屏隐藏')
    assert.equal(trigger.getAttribute('aria-hidden'), 'true', '触发元素在模态期间也属于背景')

    pressWindowKey(h, 'Escape')
    await h.settle()
    await new Promise(r => setTimeout(r, 10))

    assert.equal(background.getAttribute('inert'), null, '关闭后 inert 必须移除（否则界面永久不可交互）')
    assert.equal(background.getAttribute('aria-hidden'), null, '关闭后 aria-hidden 必须移除')
    assert.equal(trigger.getAttribute('inert'), null)
    assert.equal(h.document.activeElement, trigger, '关闭后焦点必须还给打开面板的触发元素')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · Esc 分层
// ═══════════════════════════════════════════════════════════════════════════
test('Esc 分层：有搜索词先清空（不关面板），再按一次才关闭', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel()
  try {
    await h.settle()
    openPanel(h)
    await h.settle()

    const input = searchInput(h)
    input.props.onChange({ target: { value: '助手' } })
    h.flush()
    assert.equal(searchInput(h).props.value, '助手', '前置：搜索词已写入')

    const ev = pressWindowKey(h, 'Escape')
    await h.settle()
    assert.equal(ev.prevented, false, 'Esc 不需要 preventDefault（不拦截宿主默认行为）')
    assert.equal(searchInput(h).props.value, '', '第一层：清空搜索词')
    assert.ok(panelSection(h), '第一层 Esc 不得关闭面板')

    pressWindowKey(h, 'Escape')
    await h.settle()
    assert.equal(h.tree(), null, '第二层：面板关闭')

    assert.equal(
      h.api.__test.panelEscapeAction({ busy: false, confirmDelete: false, confirmAction: null, query: '助手' }),
      'clearQuery',
      '真执行路径必须与 panelEscapeAction 的判定一致',
    )
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('Esc 分层：整会话确认层 / 单条动作确认层各自先退，焦点还给触发按钮', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel()
  try {
    const handlers = captureDocumentKeydown(h)
    await h.settle()
    openPanel(h)
    await h.settle()

    // ① 整会话删除确认层
    const deleteBtn = h.findAll(n => n.type === 'button' && /删除整条会话/.test(h.textOf(n)))[0]
    assert.ok(deleteBtn, '前置：删除整条会话按钮存在')
    assert.equal(deleteBtn.props.disabled, false, '标题就绪时该按钮可用')
    const deleteBtnRef = deleteBtn.props.ref
    h.click(deleteBtn)
    await h.settle()
    assert.ok(h.findAll(n => n.props && n.props.role === 'alertdialog').length === 1, '确认层已打开')

    const dialog = h.findAll(n => n.props && n.props.role === 'alertdialog')[0]
    assert.equal(dialog.props['aria-modal'], 'true', '确认层必须是模态 alertdialog')
    assert.ok(panelSection(h), '确认层打开时面板仍在')

    // 确认层打开时，焦点陷阱的作用域必须切到确认层（而不是整个面板）
    const confirmButtons = [fakeButton(h, 'cancel'), fakeButton(h, 'confirm')]
    const confirmScope = fakeScope(h, confirmButtons)
    dialog.props.ref.current = confirmScope
    const panelButtons = [fakeButton(h, 'panelA')]
    panelRefOf(h).current = fakeScope(h, panelButtons)
    h.document.activeElement = null
    let ev = pressTab(handlers, false)
    assert.equal(ev.prevented, true)
    assert.equal(h.document.activeElement, confirmButtons[0], '确认层打开时 Tab 只能落在确认层内')
    h.document.activeElement = confirmButtons[1]
    ev = pressTab(handlers, false)
    assert.equal(ev.prevented, true, '确认层末项 Tab 必须回卷')
    assert.equal(h.document.activeElement, confirmButtons[0], '确认层内 Tab 也要循环')

    // 焦点归还目标：deleteBtnRef 在真实提交后指向那个按钮
    const fakeDeleteBtn = fakeButton(h, 'deleteSession')
    deleteBtnRef.current = fakeDeleteBtn
    pressWindowKey(h, 'Escape')
    await h.settle()
    await new Promise(r => setTimeout(r, 10))
    assert.equal(h.findAll(n => n.props && n.props.role === 'alertdialog').length, 0, '第一层 Esc 退确认层')
    assert.ok(panelSection(h), '退确认层不得关闭面板')
    assert.equal(h.document.activeElement, fakeDeleteBtn, '退确认层后焦点回到打开它的按钮')
    // 陷阱作用域随之回到面板（否则 Tab 会被锁在已经关掉的确认层）
    ev = pressTab(handlers, false)
    assert.equal(h.document.activeElement, panelButtons[0], '退确认层后焦点陷阱回到面板作用域')

    // ② 单条动作确认层（回滚）
    const row = h.findAll(n => n.props && n.props.id === 'mops-opt-2')[0]
    h.click(row)
    await h.settle()
    const revertBtn = h.findAll(n => n.type === 'button' && /回滚到此条/.test(h.textOf(n)))[0]
    const revertBtnRef = revertBtn.props.ref
    h.click(revertBtn)
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsActionConfirm').length, 1, '动作确认层已打开')

    const fakeRevertBtn = fakeButton(h, 'revert')
    revertBtnRef.current = fakeRevertBtn
    pressWindowKey(h, 'Escape')
    await h.settle()
    await new Promise(r => setTimeout(r, 10))
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsActionConfirm').length, 0, '第一层 Esc 退动作确认层')
    assert.ok(panelSection(h), '退动作确认层不得关闭面板')
    assert.equal(h.document.activeElement, fakeRevertBtn, '退动作确认层后焦点回到「回滚到此条」')

    pressWindowKey(h, 'Escape')
    await h.settle()
    assert.equal(h.tree(), null, '最后才关面板')

    const pure = h.api.__test.panelEscapeAction
    assert.equal(pure({ busy: false, confirmDelete: true, confirmAction: null, query: '' }), 'closeConfirm')
    assert.equal(pure({ busy: false, confirmDelete: false, confirmAction: 'revert', query: '' }), 'cancelAction')
    assert.equal(pure({ busy: false, confirmDelete: false, confirmAction: null, query: '' }), 'close')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('Esc 分层：busy 期间忽略 Esc（与 panelEscapeAction 的 ignore 一致）', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel({ overrides: { pending: '/api/message-ops/revert' } })
  try {
    await h.settle()
    openPanel(h)
    await h.settle()

    h.click(h.findAll(n => n.props && n.props.id === 'mops-opt-2')[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && /回滚到此条/.test(h.textOf(n)))[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && /确认回滚/.test(h.textOf(n)))[0])
    await h.settle()

    assert.equal(h.api.__test.panelEscapeAction({ busy: 'revert', confirmDelete: false, confirmAction: 'revert', query: '' }), 'ignore')

    pressWindowKey(h, 'Escape')
    await h.settle()
    assert.ok(panelSection(h), 'busy 期间 Esc 不得关面板')
    assert.equal(
      h.findAll(n => n.props && n.props.className === 'mopsActionConfirm').length,
      1,
      'busy 期间 Esc 也不得退确认层（写请求在途，界面不许看起来可以走）',
    )
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · tabs：roving tabindex / 方向键 / aria-controls 有效性
// ═══════════════════════════════════════════════════════════════════════════
test('tabs：左右/Home/End 切换并更新 roving tabindex，aria-controls 只指向存在的 tabpanel', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel()
  try {
    await h.settle()
    openPanel(h)
    await h.settle()

    /** 每个 tab 的 aria-controls（若有）必须指向当前树里存在的 tabpanel。 */
    const assertIdrefs = label => {
      const ids = tabpanelIds(h)
      for (const tab of tabs(h)) {
        const controls = tab.props['aria-controls']
        if (controls === undefined) continue
        assert.ok(ids.has(controls), `${label}：${tab.props.id} 的 aria-controls=${controls} 指向不存在的 tabpanel`)
      }
    }

    let [messagesTab, trashTab] = tabs(h)
    assert.equal(messagesTab.props['aria-selected'], true)
    assert.equal(messagesTab.props.tabIndex, 0, '选中 tab 必须可 Tab 到达')
    assert.equal(trashTab.props['aria-selected'], false)
    assert.equal(trashTab.props.tabIndex, -1, '未选中 tab 必须移出 Tab 序列')
    assert.deepEqual([...tabpanelIds(h)], ['mops-tabpanel-messages'])
    assertIdrefs('初始')

    // ArrowRight → 切到回收站（自动激活 + 焦点移位）
    let ev = keyEvent('ArrowRight')
    messagesTab.props.onKeyDown(ev)
    h.flush()
    assert.equal(ev.prevented, true, '方向键必须拦截默认滚动')
    ;[messagesTab, trashTab] = tabs(h)
    assert.equal(trashTab.props['aria-selected'], true)
    assert.equal(trashTab.props.tabIndex, 0)
    assert.equal(messagesTab.props.tabIndex, -1)
    assert.deepEqual([...tabpanelIds(h)], ['mops-tabpanel-trash'])
    assertIdrefs('切到回收站后')

    // Home → 第一个 tab
    ev = keyEvent('Home')
    trashTab.props.onKeyDown(ev)
    h.flush()
    assert.equal(tabs(h)[0].props['aria-selected'], true)
    assertIdrefs('Home 后')

    // End → 最后一个 tab
    ev = keyEvent('End')
    tabs(h)[0].props.onKeyDown(ev)
    h.flush()
    assert.equal(tabs(h)[1].props['aria-selected'], true)
    assert.equal(tabs(h)[1].props.tabIndex, 0)
    assertIdrefs('End 后')

    // ArrowLeft → 回消息 tab
    ev = keyEvent('ArrowLeft')
    tabs(h)[1].props.onKeyDown(ev)
    h.flush()
    assert.equal(tabs(h)[0].props['aria-selected'], true)
    assertIdrefs('ArrowLeft 后')

    // 两个 tab 的 aria-selected 必须是显式布尔（读屏靠它判断选中项）
    for (const tab of tabs(h)) assert.equal(typeof tab.props['aria-selected'], 'boolean')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · 消息列表键盘导航
// ═══════════════════════════════════════════════════════════════════════════
test('列表：↑/↓/Home/End/PageUp/PageDown 移动活动项，aria-activedescendant 始终指向已渲染选项', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel()
  try {
    await h.settle()
    openPanel(h)
    await h.settle()

    const rows = optionNodes(h)
    assert.equal(rows.length, 8, '前置：8 条消息全部渲染（首屏窗口内）')
    assert.equal(messagesList(h).props.role, 'listbox', '虚拟列表必须是 listbox')
    assert.equal(messagesList(h).props.tabIndex, 0, 'listbox 自己进 Tab 序列')
    assert.equal(messagesList(h).props['aria-activedescendant'], undefined, '未选中时不得有 activedescendant')
    for (const row of rows) assert.equal(row.props.tabIndex, -1, '选项不得各自进 Tab 序列（roving 交给容器）')

    const idSet = () => new Set(optionNodes(h).map(n => n.props.id))
    const activeId = () => messagesList(h).props['aria-activedescendant']
    const selected = () => optionNodes(h).filter(n => n.props['aria-selected'] === true)
    const press = key => {
      const ev = keyEvent(key)
      messagesList(h).props.onKeyDown(ev)
      h.flush()
      return ev
    }
    const assertActive = (expectedSeq, label) => {
      assert.equal(activeId(), 'mops-opt-' + expectedSeq, `${label}：aria-activedescendant 应指向 #${expectedSeq}`)
      assert.ok(idSet().has(activeId()), `${label}：aria-activedescendant 必须指向树里存在的选项`)
      const picked = selected()
      assert.equal(picked.length, 1, `${label}：有且只有一行 aria-selected=true`)
      assert.equal(picked[0].props.id, 'mops-opt-' + expectedSeq)
    }

    // 降序：seq 9 在顶部
    assert.equal(rows[0].props.id, 'mops-opt-9')
    let ev = press('ArrowDown')
    assert.equal(ev.prevented, true, '↓ 必须拦截默认滚动')
    assertActive(9, '首次 ↓')
    press('ArrowDown')
    assertActive(8, '第二次 ↓')
    press('ArrowUp')
    assertActive(9, '↑')
    press('ArrowUp')
    assertActive(9, '顶部再 ↑ 夹在首项（不越界）')
    press('End')
    assertActive(2, 'End 到末项')
    press('Home')
    assertActive(9, 'Home 回首项')
    press('PageDown')
    assertActive(2, 'PageDown 越过页长时夹到末项')
    press('PageUp')
    assertActive(9, 'PageUp 越过页长时夹到首项')

    // 位置信息：setsize/posinset 必须完整（读屏据此播报第几条/共几条）
    const opts = optionNodes(h)
    const sizes = new Set(opts.map(n => n.props['aria-setsize']))
    assert.deepEqual([...sizes], [8], 'aria-setsize 必须是总条数')
    assert.deepEqual(
      opts.map(n => n.props['aria-posinset']),
      [1, 2, 3, 4, 5, 6, 7, 8],
      'aria-posinset 必须是 1..n 的可见顺序',
    )

    // Enter 激活当前项：走与鼠标同一条取全文路径
    ev = press('Enter')
    assert.equal(ev.prevented, true, 'Enter 必须拦截（避免宿主默认行为）')
    const opened = await waitFor(async () => {
      await h.settle()
      return h.text().includes('消息全文')
    })
    assert.ok(opened, 'Enter 应打开当前项的全文（与鼠标点击同一条 /text 路径）')
  } finally {
    h.dispose()
    timers.restore()
  }
})
