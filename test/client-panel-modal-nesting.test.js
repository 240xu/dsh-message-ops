/**
 * 0.57.0 · 嵌套确认层的模态隔离（真执行）。
 *
 * 背景（0.56.0 审计未修项 8）：面板是 `role=dialog aria-modal=true`，打开时把 body
 * 其余内容设 `inert` + `aria-hidden`。但面板内还有两层确认层（整会话删除 / 单条动作）：
 * 旧实现只把 **Tab** 关在确认层作用域里，读屏的浏览模式（虚拟光标）不受 Tab 约束，
 * 仍能读到背后的消息列表、详情区、页脚 —— 模态在可访问性树上失效。
 *
 * 修法：面板渲染分两层 —— 内容容器 `.mopsPanelBody` + 确认层容器 `.mopsConfirmLayer`。
 *   ① 整会话删除确认层（覆盖层）→ 隐藏内容容器这一层（单个 aria-hidden 子树）；
 *   ② 单条动作确认层（详情区里的行内块）→ 沿「确认框 → 内容容器」祖先链逐层隐藏
 *      兄弟节点（内容容器本身不能隐藏，否则确认框一起废掉），布局零变化。
 * 关闭（确认/取消/Esc/切会话）时逐节点还原原值：原本没有的属性移除，原本显式的
 * 值原样写回。
 *
 * 本文件真挂载 `OpsPanel` 并驱动真实状态机；DOM 侧只给 effect 真正用到的面：
 * `panelRef` 指向一棵与真实结构同形的伪 DOM（panel > body / confirmLayer），
 * 断言都落在伪 DOM 的属性上（React 在本仓库渲染器里不提交 DOM，既有测试同样
 * 手工挂 ref —— 见 client-panel-a11y-keyboard.test.js 的说明）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'
import { El } from './_dom.js'

const src = readSource()
const SID = 'session-nested0000-1111-4222-8333-444455556666'
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'
const OPEN_PANEL = { sessionId: SID, title: '嵌套确认层会话' }

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

function makeRows(count = 4) {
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

function backend(rows) {
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: SID, title: '嵌套确认层会话', confirmTitle: '嵌套确认层会话' },
        running: false,
        total: rows.length,
        messages: rows,
      })
    }
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '消息全文' })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    if (s.startsWith('/api/message-ops/session/trash')) return okRes({ entries: [] })
    return okRes({})
  }
  return { fetch }
}

function mountPanel() {
  const be = backend(makeRows())
  const h = mountClient(src, { fetch: be.fetch })
  h.mount(h.component(PANEL), {})
  return h
}

function openPanel(h) {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { ...OPEN_PANEL } }))
}

const nodeByClass = (h, className) => h.findAll(n => n.props && n.props.className === className)[0]
const panelSection = h => h.findAll(n => n.type === 'section' && n.props && n.props.className === 'mopsPanel')[0]
const buttonByText = (h, re) => h.findAll(n => n.type === 'button' && re.test(h.textOf(n)))[0]
const rowNode = (h, seq) => h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
const deleteButton = h => buttonByText(h, /删除整条会话/)
const alertDialogs = h => h.findAll(n => n.props && n.props.role === 'alertdialog')

/** 取构建产物里某条类选择器的声明块（`'.name{...}'`）。 */
function cssRule(selector) {
  const marker = `'.${selector}{`
  const at = src.indexOf(marker)
  assert.ok(at >= 0, `构建产物里找不到 .${selector} 的样式（规则被改名/删除？）`)
  const end = src.indexOf("'", at + marker.length)
  assert.ok(end > at, `.${selector} 的样式未闭合`)
  return src.slice(at + marker.length, end)
}

/** 派发 window 级 keydown（面板的 Esc 处理器注册在 window 上）。 */
function pressWindowKey(h, key) {
  const ev = { key, prevented: false, stopped: false, preventDefault() {}, stopPropagation() {} }
  for (const fn of h.g.window._listeners.get('keydown') || []) fn(ev)
  return ev
}

/**
 * 伪 DOM：与 `30-panel.js` 的渲染结构同形（唯一目的是承载 effect 的 querySelector
 * 与属性读写）。`panelRef` 是生产代码定位面板根的 ref，测试在这里等价于 React
 * 提交阶段把 DOM 节点挂上去。
 */
function attachPanelDom(h) {
  const panel = new El('section')
  panel.className = 'mopsPanel'
  const body = new El('div')
  body.className = 'mopsPanelBody'
  const layer = new El('div')
  layer.className = 'mopsConfirmLayer'
  panel.appendChild(body)
  panel.appendChild(layer)

  const header = new El('header')
  header.className = 'mopsPanelHead'
  const tabs = new El('div')
  tabs.className = 'mopsTabs'
  const tabpanel = new El('div')
  tabpanel.className = 'mopsTabPanel'
  body.appendChild(header)
  body.appendChild(tabs)
  body.appendChild(tabpanel)

  const list = new El('div')
  list.className = 'mopsList'
  const detail = new El('div')
  detail.className = 'mopsDetail'
  const footer = new El('footer')
  footer.className = 'mopsPanelFoot'
  tabpanel.appendChild(list)
  tabpanel.appendChild(detail)
  tabpanel.appendChild(footer)

  const meta = new El('div')
  meta.className = 'mopsDetailMeta'
  const actions = new El('div')
  actions.className = 'mopsActions'
  const actionConfirm = new El('div')
  actionConfirm.className = 'mopsActionConfirm'
  detail.appendChild(meta)
  detail.appendChild(actions)
  detail.appendChild(actionConfirm)

  const confirm = new El('div')
  confirm.className = 'mopsConfirm'
  layer.appendChild(confirm)

  panelSection(h).props.ref.current = panel
  return { panel, body, layer, header, tabs, tabpanel, list, detail, footer, meta, actions, actionConfirm, confirm }
}

/** 沿 vnode 树找 target 的祖先路径（找不到返回 null）。 */
function trailTo(root, target, trail) {
  const path = trail || []
  if (!root || typeof root !== 'object') return null
  if (Array.isArray(root)) {
    for (const node of root) {
      const hit = trailTo(node, target, path)
      if (hit) return hit
    }
    return null
  }
  if (root === target) return path
  if (root.children) return trailTo(root.children, target, [...path, root])
  return null
}

/** 真实 DOM 按钮的最小替身：只实现 closeConfirm/cancelAction 用到的 focus。 */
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

/** 真实 <section class=mopsPanel> 的最小替身：只回答焦点陷阱用到的面。 */
function fakeScope(h, buttons) {
  return {
    buttons,
    queryCount: 0,
    querySelectorAll() {
      this.queryCount += 1
      return buttons
    },
    contains(node) {
      return buttons.includes(node)
    },
    focus() {
      h.document.activeElement = this
    },
  }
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

function pressTab(handlers, shiftKey) {
  const ev = { key: 'Tab', shiftKey: !!shiftKey, prevented: false, preventDefault() { this.prevented = true } }
  for (const { type, fn } of handlers) if (type === 'keydown') fn(ev)
  return ev
}

async function openDeleteConfirm(h, dom) {
  const button = deleteButton(h)
  assert.ok(button, '前置：删除整条会话按钮存在')
  h.click(button)
  await h.settle()
  assert.equal(alertDialogs(h).length, 1, '前置：整会话确认层已打开')
  return dom
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 两层结构 + 整会话确认层隐藏内容容器
// ═══════════════════════════════════════════════════════════════════════════
test('整会话确认层：内容容器 inert + aria-hidden=true，确认层容器本身不受影响', async () => {
  const timers = quarantineTimers()
  const h = mountPanel()
  try {
    await h.settle()
    openPanel(h)
    await h.settle()
    const dom = attachPanelDom(h)

    // 渲染结构前置：内容容器 / 确认层容器是面板根下的兄弟两层
    const bodyNode = nodeByClass(h, 'mopsPanelBody')
    const layerNode = nodeByClass(h, 'mopsConfirmLayer')
    assert.ok(bodyNode, '面板内容必须包在 .mopsPanelBody 内容容器里（否则没有可整体隔离的一层）')
    assert.ok(layerNode, '确认层必须挂在独立的 .mopsConfirmLayer 容器里')
    const section = panelSection(h)
    assert.equal(section.props.children.length, 2, '面板根下必须正好两层：内容容器 + 确认层容器')

    await openDeleteConfirm(h, dom)

    assert.equal(dom.body.getAttribute('aria-hidden'), 'true', '确认层打开时内容容器必须对读屏隐藏（浏览模式能读到 = 模态失效）')
    assert.equal(dom.body.getAttribute('inert'), '', '内容容器必须 inert（Tab/点击都进不去背景）')
    assert.equal(dom.layer.getAttribute('aria-hidden'), null, '确认层容器不得被隐藏，否则确认层自己也进不了可访问树')
    assert.equal(dom.layer.getAttribute('inert'), null, '确认层容器不得 inert')
    assert.equal(dom.confirm.getAttribute('aria-hidden'), null, '确认框本身必须保持可读')
    assert.equal(dom.confirm.hasAttribute('inert'), false, '确认框本身必须可交互')

    // 真实 vnode 结构：确认层不能嵌在内容容器里（否则一起被隔离）
    const confirmNode = nodeByClass(h, 'mopsConfirm')
    const confirmTrail = trailTo(h.tree(), confirmNode)
    assert.ok(confirmTrail, '渲染树里必须能找到确认框')
    assert.ok(
      confirmTrail.some(n => n.props && n.props.className === 'mopsConfirmLayer'),
      '确认框必须在 .mopsConfirmLayer 容器内',
    )
    assert.equal(
      confirmTrail.some(n => n.props && n.props.className === 'mopsPanelBody'),
      false,
      '确认框不得位于内容容器内（隐藏内容容器会连确认层一起废掉）',
    )
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · 关闭后精确还原（原本没有 → 移除；原本显式 → 原值写回）
// ═══════════════════════════════════════════════════════════════════════════
test('关闭确认层后精确还原：原本没有的属性不残留，原本显式的值原样写回', async () => {
  const timers = quarantineTimers()
  const h = mountPanel()
  try {
    await h.settle()
    openPanel(h)
    await h.settle()
    const dom = attachPanelDom(h)

    // ① 原本没有 inert / aria-hidden
    await openDeleteConfirm(h, dom)
    pressWindowKey(h, 'Escape')
    await h.settle()
    assert.equal(alertDialogs(h).length, 0, '前置：Esc 已退确认层')
    assert.ok(panelSection(h), '退确认层不得关闭面板')
    assert.equal(dom.body.getAttribute('inert'), null, '原本没有 inert → 关闭后必须移除（否则内容永久不可交互）')
    assert.equal(dom.body.getAttribute('aria-hidden'), null, '原本没有 aria-hidden → 关闭后不得残留')

    // ② 原本就带显式值（aria-hidden="false" / inert="inert"）→ 必须恢复原值，而不是一律删除/一律 true
    dom.body.setAttribute('aria-hidden', 'false')
    dom.body.setAttribute('inert', 'inert')
    await openDeleteConfirm(h, dom)
    assert.equal(dom.body.getAttribute('aria-hidden'), 'true', '打开后仍是隐藏态')
    assert.equal(dom.body.getAttribute('inert'), '', '打开后仍是 inert 态')
    pressWindowKey(h, 'Escape')
    await h.settle()
    assert.equal(dom.body.getAttribute('aria-hidden'), 'false', '原本 aria-hidden="false" → 关闭后写回原值')
    assert.equal(dom.body.getAttribute('inert'), 'inert', '原本 inert="inert" → 关闭后写回原字符串值')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 单条动作确认层（行内块）：沿祖先链隐藏兄弟，自身可用，关闭还原
// ═══════════════════════════════════════════════════════════════════════════
test('单条动作确认层：沿祖先链隐藏兄弟（列表/详情/页脚/头部），确认框自身可用', async () => {
  const timers = quarantineTimers()
  const h = mountPanel()
  try {
    await h.settle()
    openPanel(h)
    await h.settle()
    const dom = attachPanelDom(h)

    h.click(rowNode(h, 2))
    await h.settle()
    h.click(buttonByText(h, /回滚到此条/))
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsActionConfirm').length, 1, '前置：动作确认层已打开')

    // 详情区里的兄弟（详情元信息 / 动作按钮行）、列表、页脚、头部 / tabs 全部隔离
    for (const [name, node] of Object.entries({
      详情元信息: dom.meta,
      详情动作行: dom.actions,
      消息列表: dom.list,
      页脚: dom.footer,
      头部: dom.header,
      tabs: dom.tabs,
    })) {
      assert.equal(node.getAttribute('aria-hidden'), 'true', `${name}在动作确认层打开时必须 aria-hidden`)
      assert.equal(node.getAttribute('inert'), '', `${name}在动作确认层打开时必须 inert`)
    }
    assert.equal(dom.actionConfirm.getAttribute('aria-hidden'), null, '确认框自身必须保持可读')
    assert.equal(dom.actionConfirm.hasAttribute('inert'), false, '确认框自身必须保持可交互')
    assert.equal(dom.body.getAttribute('aria-hidden'), null, '内容容器本身不得隐藏（行内确认框在它里面）')
    assert.equal(dom.body.hasAttribute('inert'), false, '内容容器本身不得 inert（行内确认框在它里面）')

    // 两种关闭通道（取消按钮 / Esc）都必须还原
    pressWindowKey(h, 'Escape')
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsActionConfirm').length, 0, '前置：Esc 已退动作确认层')
    for (const [name, node] of Object.entries({
      详情元信息: dom.meta,
      详情动作行: dom.actions,
      消息列表: dom.list,
      页脚: dom.footer,
      头部: dom.header,
      tabs: dom.tabs,
    })) {
      assert.equal(node.getAttribute('aria-hidden'), null, `${name}关闭后 aria-hidden 必须移除（不得残留）`)
      assert.equal(node.getAttribute('inert'), null, `${name}关闭后 inert 必须移除`)
    }
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · aria-modal 语义：嵌套时内层是唯一模态对话框，关闭后外层恢复
// ═══════════════════════════════════════════════════════════════════════════
test('aria-modal：嵌套时恰好一个 aria-modal=true（内层），关闭后外层恢复 true', async () => {
  const timers = quarantineTimers()
  const h = mountPanel()
  try {
    await h.settle()
    openPanel(h)
    await h.settle()
    const dom = attachPanelDom(h)

    const modalTrues = () => h.findAll(n => n.props && n.props['aria-modal'] === 'true')
    const panelModal = () => panelSection(h).props['aria-modal']

    assert.equal(panelModal(), 'true', '面板打开时自身是模态对话框')
    assert.equal(modalTrues().length, 1, '没有嵌套层时只有一个 aria-modal=true')

    // 整会话删除确认层：外层降级，内层是唯一模态
    await openDeleteConfirm(h, dom)
    assert.equal(panelModal(), 'false', '嵌套确认层打开时外层面板必须降级（aria-modal=false）')
    assert.equal(modalTrues().length, 1, '嵌套时必须恰好一个 aria-modal=true')
    assert.equal(modalTrues()[0].props.role, 'alertdialog', '唯一模态必须是内层 alertdialog')
    assert.equal(modalTrues()[0].props.className, 'mopsConfirm')
    pressWindowKey(h, 'Escape')
    await h.settle()
    assert.equal(panelModal(), 'true', '退确认层后外层必须恢复 aria-modal=true')
    assert.equal(modalTrues().length, 1)
    assert.equal(modalTrues()[0].props.role, 'dialog', '恢复后唯一模态是面板本身')

    // 单条动作确认层：同样只有内层是模态
    h.click(rowNode(h, 2))
    await h.settle()
    h.click(buttonByText(h, /回滚到此条/))
    await h.settle()
    assert.equal(panelModal(), 'false', '动作确认层打开时外层面板同样降级')
    assert.equal(modalTrues().length, 1, '动作确认层嵌套时也必须恰好一个 aria-modal=true')
    assert.equal(modalTrues()[0].props.role, 'alertdialog', '动作确认层按模态 alertdialog 暴露')
    assert.equal(modalTrues()[0].props.className, 'mopsActionConfirm')
    pressWindowKey(h, 'Escape')
    await h.settle()
    assert.equal(panelModal(), 'true', '退动作确认层后外层恢复')
    assert.equal(modalTrues().length, 1)
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · Esc 分层 / 焦点归还（沿用既有逻辑，不得因隔离而回退）
// ═══════════════════════════════════════════════════════════════════════════
test('Esc 分层：先退确认层（面板仍在、内容容器还原、焦点回触发按钮），再按才关面板', async () => {
  const timers = quarantineTimers()
  const h = mountPanel()
  try {
    await h.settle()
    openPanel(h)
    await h.settle()
    const panelRefObj = panelSection(h).props.ref
    const dom = attachPanelDom(h)

    const trigger = fakeButton(h, 'delete-session-trigger')
    deleteButton(h).props.ref.current = trigger
    await openDeleteConfirm(h, dom)
    assert.equal(dom.body.getAttribute('aria-hidden'), 'true', '前置：内容容器已被隔离')

    pressWindowKey(h, 'Escape')
    await h.settle()
    await new Promise(r => setTimeout(r, 10))
    assert.equal(alertDialogs(h).length, 0, '第一层 Esc 退确认层')
    assert.ok(panelSection(h), '退确认层不得关闭面板')
    assert.equal(h.document.activeElement, trigger, '退确认层后焦点必须回到打开它的按钮')
    assert.equal(dom.body.getAttribute('aria-hidden'), null, '退确认层时隔离必须同时撤销')

    pressWindowKey(h, 'Escape')
    await h.settle()
    assert.equal(h.tree(), null, '第二层 Esc 才关闭面板')

    // 动作确认层同样先退一层
    // 面板已关：真实 DOM 提交阶段会把 panelRef 置空，这里等价还原，避免打开事件
    // 的「焦点是否已在面板内」判断拿到已卸载的伪节点。
    panelRefObj.current = null
    openPanel(h)
    await h.settle()
    const dom2 = attachPanelDom(h)
    h.click(rowNode(h, 2))
    await h.settle()
    const revertBtn = buttonByText(h, /回滚到此条/)
    revertBtn.props.ref.current = fakeButton(h, 'revert-trigger')
    h.click(revertBtn)
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsActionConfirm').length, 1)
    pressWindowKey(h, 'Escape')
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsActionConfirm').length, 0, '第一层 Esc 退动作确认层')
    assert.ok(panelSection(h), '退动作确认层不得关闭面板')
    assert.equal(dom2.body.getAttribute('aria-hidden'), null)

    // 触发按钮已卸载（ref 被 React 置空）→ 焦点回退到面板根 section，而不是丢在 body
    h.click(rowNode(h, 4))
    await h.settle()
    const revertBtn2 = buttonByText(h, /回滚到此条/)
    revertBtn2.props.ref.current = null
    h.click(revertBtn2)
    await h.settle()
    pressWindowKey(h, 'Escape')
    await h.settle()
    await new Promise(r => setTimeout(r, 10))
    assert.equal(h.document.activeElement, dom2.panel, '触发按钮已卸载时焦点必须回退到面板根 section')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 6 · Tab 陷阱作用域仍随确认层切换（既有行为不得回退）
// ═══════════════════════════════════════════════════════════════════════════
test('Tab 陷阱：确认层打开时只在确认层内循环，关闭后作用域回到面板', async () => {
  const timers = quarantineTimers()
  const h = mountPanel()
  try {
    const handlers = captureDocumentKeydown(h)
    await h.settle()
    openPanel(h)
    await h.settle()
    const dom = attachPanelDom(h)
    const trapHandlers = () => handlers.filter(x => x.type === 'keydown')
    assert.equal(trapHandlers().length, 1, '前置：面板打开时注册了一个 document keydown 陷阱')

    await openDeleteConfirm(h, dom)
    const confirmButtons = [fakeButton(h, 'cancel'), fakeButton(h, 'confirm')]
    const confirmScope = fakeScope(h, confirmButtons)
    const confirmNode = alertDialogs(h)[0]
    confirmNode.props.ref.current = confirmScope

    h.document.activeElement = null
    let ev = pressTab(trapHandlers(), false)
    assert.equal(ev.prevented, true, '确认层打开时 Tab 必须被拦截')
    assert.equal(h.document.activeElement, confirmButtons[0], 'Tab 只能落到确认层第一项')
    h.document.activeElement = confirmButtons[1]
    ev = pressTab(trapHandlers(), false)
    assert.equal(ev.prevented, true, '确认层末项 Tab 必须回卷')
    assert.equal(h.document.activeElement, confirmButtons[0], '确认层内 Tab 循环')

    // 关闭后作用域回到面板（内容容器已解除隔离，面板按钮重新可用）
    pressWindowKey(h, 'Escape')
    await h.settle()
    const panelButtons = [fakeButton(h, 'panelA'), fakeButton(h, 'panelB')]
    panelSection(h).props.ref.current = fakeScope(h, panelButtons)
    h.document.activeElement = null
    ev = pressTab(trapHandlers(), false)
    assert.equal(ev.prevented, true)
    assert.equal(h.document.activeElement, panelButtons[0], '退确认层后 Tab 陷阱作用域回到面板')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 7 · 包装层不改布局（静态 CSS 契约）
// ═══════════════════════════════════════════════════════════════════════════
test('包装层不改布局：内容容器与 .mopsTabPanel 同构，确认层容器是零高度子项', () => {
  const declarations = rule =>
    rule
      .split(';')
      .map(part => part.trim())
      .filter(Boolean)
      .sort()

  const bodyCss = cssRule('mopsPanelBody')
  assert.deepEqual(
    declarations(bodyCss),
    declarations(cssRule('mopsTabPanel')),
    '内容容器必须与 tabpanel 包装层同构（多一层分组不能改变纵向 flex 布局）',
  )
  assert.match(bodyCss, /flex:1/, '内容容器要吃掉面板剩余高度')
  assert.match(bodyCss, /min-height:0/, '缺 min-height:0 时列表无法收缩，滚动条会被顶没')
  assert.match(bodyCss, /flex-direction:column/, '保持面板原有的纵向 flex 流')

  // 确认层容器不声明任何样式：空的零高度 flex 子项不改变面板布局。
  assert.equal(src.includes("'.mopsConfirmLayer{"), false, '确认层容器不应有样式规则（一旦有尺寸/定位就会改变面板布局）')

  // .mopsConfirm 仍是相对面板根（position:relative）的绝对定位覆盖层 —— 从 tabpanel
  // 挪到面板根的兄弟层后，定位基准与尺寸完全不变（覆盖整块面板）。
  assert.match(cssRule('mopsConfirm'), /position:absolute/, '整会话确认层必须仍是覆盖层')
  assert.match(cssRule('mopsConfirm'), /inset:0/, '覆盖层必须铺满面板')
  assert.match(src.replace(/\s+/g, ' '), /style: \{ position: 'relative' \}/, '面板根必须保留定位基准')
})
