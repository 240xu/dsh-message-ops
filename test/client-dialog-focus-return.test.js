/**
 * 0.80.10 · 合并 manager / delete 确认弹窗焦点归还回归。
 *
 * 真机 0.80.9 观察到：manager 删除确认弹窗 Esc 关闭后焦点停在列表 checkbox，
 * 而不是打开弹窗的触发按钮。根因是 Dialog 在 effect 里取 `document.activeElement`
 * 作为归还目标：若点击由脚本触发、或鼠标/浏览器未把焦点放到按钮上，捕获到的
 * 就是之前的焦点元素。这里锁住「以实际触发元素为归还目标」以及触发元素被卸载
 * 后的安全回退（row / tab）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

function captureDocumentKeys(h) {
  const handlers = []
  h.document.addEventListener = (type, fn) => handlers.push({ type, fn })
  h.document.removeEventListener = (type, fn) => {
    const at = handlers.findIndex(x => x.type === type && x.fn === fn)
    if (at >= 0) handlers.splice(at, 1)
  }
  return handlers
}

function pressKey(handlers, key, extra = {}) {
  const event = {
    key,
    prevented: false,
    stopped: false,
    preventDefault() { this.prevented = true },
    stopPropagation() { this.stopped = true },
    ...extra,
  }
  for (const { type, fn } of [...handlers]) if (type === 'keydown') fn(event)
  return event
}

function fakeFocusable(h, name) {
  return {
    name,
    isConnected: true,
    disabled: false,
    offsetWidth: 24,
    offsetHeight: 24,
    getAttribute: () => null,
    getClientRects: () => [],
    focus() { h.document.activeElement = this },
  }
}

function managerBackend(rows) {
  return async url => {
    const u = String(url)
    if (u.endsWith('/agent-tools')) return okRes({ value: { available: false, tools: [], reason: 'none' } })
    if (u.endsWith('/list')) return okRes({ value: { sessions: rows } })
    return okRes({ value: {} })
  }
}

const sampleRows = [
  {
    id: 'session-a',
    title: 'Session A',
    archived: false,
    createdAt: Date.UTC(2026, 0, 2, 3, 4, 5),
    sizeBytes: 12,
    cwd: '/tmp',
  },
]

async function openManagerDeleteConfirm(h) {
  h.document.documentElement = { lang: 'en-US' }
  h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
  await h.settle()
  const selectAll = h.findAll(n => n.type === 'input' && n.props.type === 'checkbox' && n.props.checked === false)
    .find(n => typeof n.props.onChange === 'function')
  assert.ok(selectAll, '必须渲染 select-all checkbox')
  selectAll.props.onChange({ target: { checked: true } })
  h.flush()
  await h.settle()
  const deleteBtn = h.findAll(n => n.type === 'button' && n.props.className === 'ssm-btn ssm-danger')[0]
  assert.ok(deleteBtn, '必须渲染 Delete selected 按钮')
  return deleteBtn
}

test('manager 确认弹窗：Esc 归还焦点到实际触发按钮（即使 activeElement 停在 checkbox）', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: managerBackend(sampleRows) })
  const handlers = captureDocumentKeys(h)
  try {
    const deleteBtn = await openManagerDeleteConfirm(h)
    const checkbox = fakeFocusable(h, 'select-all-checkbox')
    const trigger = fakeFocusable(h, 'delete-trigger')
    h.document.activeElement = checkbox
    deleteBtn.props.onClick({ currentTarget: trigger })
    h.flush()
    await h.settle()
    const dialogVNode = h.findAll(n => n.props && n.props.role === 'dialog')[0]
    assert.ok(dialogVNode, '确认弹窗应打开')
    // manager 把点击事件的实际 currentTarget（而不是 activeElement）存入状态/ref 交给 Dialog。
    assert.ok(
      h.hooks().some(value => value && typeof value === 'object' && value.kind === 'delete' && value.trigger === trigger),
      'manager 必须记录实际触发按钮以交给 Dialog 归还焦点',
    )
    // 轻量 harness 不维护嵌套函数组件的 hook fiber，故用 root 挂载 Dialog 验证归还契约。
    const Dialog = h.api.__test.managerDialog
    let closed = 0
    const props = {
      open: false,
      title: 'Delete selected sessions?',
      children: 'confirm',
      footer: null,
      onClose: () => { closed += 1; props.open = false },
      returnFocus: trigger,
    }
    h.mount(Dialog, props)
    h.document.activeElement = checkbox
    props.open = true
    h.flush()
    assert.equal(closed, 0)
    pressKey(handlers, 'Escape')
    assert.equal(closed, 1, 'Esc 必须调用 onClose')
    h.flush()
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.role === 'dialog').length, 0, 'Esc 应关闭弹窗')
    assert.equal(h.document.activeElement, trigger, 'Esc 后焦点应归还触发按钮，而不是列表 checkbox')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('manager 确认弹窗：Cancel 关闭同样归还焦点到实际触发按钮', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: managerBackend(sampleRows) })
  const handlers = captureDocumentKeys(h)
  try {
    const Dialog = h.api.__test.managerDialog
    const trigger = fakeFocusable(h, 'delete-trigger')
    const prior = fakeFocusable(h, 'select-all-checkbox')
    let closed = 0
    const props = {
      open: true,
      title: 'Delete selected sessions?',
      children: 'confirm',
      footer: null,
      onClose: () => { closed += 1; props.open = false },
      returnFocus: trigger,
    }
    h.mount(Dialog, props)
    h.document.activeElement = prior
    h.flush()
    await h.settle()
    // 取消按钮走 onClose；这里直接触发关闭并验证归还。
    props.open = false
    h.flush()
    await h.settle()
    assert.equal(closed, 0)
    assert.equal(h.findAll(n => n.props && n.props.role === 'dialog').length, 0, '关闭后不再渲染')
    assert.equal(h.document.activeElement, trigger, '关闭后焦点应归还触发按钮')
    assert.equal(handlers.filter(x => x.type === 'keydown').length, 0, '关闭后 keydown 监听应清理')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('manager 确认弹窗：触发按钮关闭时已失能则回退到当前 tab', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: managerBackend(sampleRows) })
  const handlers = captureDocumentKeys(h)
  try {
    const Dialog = h.api.__test.managerDialog
    const tab = fakeFocusable(h, 'tab-all')
    const trigger = fakeFocusable(h, 'delete-trigger')
    trigger.disabled = true
    let closed = 0
    const props = {
      open: true,
      title: 'Delete selected sessions?',
      children: 'confirm',
      footer: null,
      onClose: () => { closed += 1; props.open = false },
      returnFocus: trigger,
      fallbackFocus: () => tab,
    }
    h.mount(Dialog, props)
    h.flush()
    await h.settle()
    pressKey(handlers, 'Escape')
    h.flush()
    await h.settle()
    assert.equal(closed, 1)
    assert.equal(h.document.activeElement, tab, '触发按钮失能时焦点应回退到当前 tab')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('DeleteSessionDialog：菜单项被卸载后 Esc/Cancel 焦点回退到对应会话行', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: async () => okRes({}) })
  h.document.documentElement = { lang: 'en-US' }
  const handlers = captureDocumentKeys(h)
  try {
    const row = h.document.createElement('div')
    row.setAttribute('data-row-key', 'session:session-x')
    row.setAttribute('tabindex', '0')
    h.document.body.appendChild(row)
    const menuItemEl = h.document.createElement('button')
    menuItemEl.setAttribute('role', 'menuitem')
    h.document.body.appendChild(menuItemEl)
    const closeMenu = () => menuItemEl.remove()
    const menu = h.componentBySlot('sidebar.workspaces.session.menu.item', 'session-delete')
    const dialog = h.componentBySlot('shell.overlay', 'session-delete-dialog')
    assert.ok(menu && dialog, 'sidebar 删除菜单与弹窗组件必须注册')
    h.mountMany([
      [menu, {
        sessionId: 'session-x',
        displayTitle: 'Session X',
        useSessions: selector => selector({ byId: { 'session-x': { title: 'Session X', running: false } } }),
        useMenuOpenState: () => [true, closeMenu],
      }],
      [dialog, {}],
    ])
    await h.settle()
    const item = h.findAll(n => n.type === 'button' && n.props.className === 'sdel-menuItem')[0]
    assert.ok(item, '必须渲染删除菜单项')
    const priorFocus = fakeFocusable(h, 'prior-focus')
    h.document.activeElement = priorFocus
    item.props.onClick({ currentTarget: menuItemEl })
    h.flush()
    await h.settle()
    assert.equal(menuItemEl.isConnected, false, '菜单关闭后菜单项应已卸载')
    assert.ok(h.findAll(n => n.props && n.props.role === 'dialog').length === 1, '删除弹窗应打开')
    pressKey(handlers, 'Escape')
    h.flush()
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.role === 'dialog').length, 0, 'Esc 应关闭弹窗')
    assert.equal(h.document.activeElement, row, '菜单项卸载后焦点应回退到该会话行，而不是 body/旧焦点')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('DeleteSessionDialog：触发元素仍在时 Cancel 归还焦点到菜单项而非 prior focus', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: async () => okRes({}) })
  h.document.documentElement = { lang: 'en-US' }
  const handlers = captureDocumentKeys(h)
  try {
    const menuItemEl = h.document.createElement('button')
    menuItemEl.setAttribute('role', 'menuitem')
    h.document.body.appendChild(menuItemEl)
    const menu = h.componentBySlot('sidebar.workspaces.session.menu.item', 'session-delete')
    const dialog = h.componentBySlot('shell.overlay', 'session-delete-dialog')
    h.mountMany([
      [menu, {
        sessionId: 'session-x',
        displayTitle: 'Session X',
        useSessions: selector => selector({ byId: { 'session-x': { title: 'Session X', running: false } } }),
        useMenuOpenState: () => [true, () => {}],
      }],
      [dialog, {}],
    ])
    await h.settle()
    const item = h.findAll(n => n.type === 'button' && n.props.className === 'sdel-menuItem')[0]
    const priorFocus = fakeFocusable(h, 'prior-focus')
    h.document.activeElement = priorFocus
    item.props.onClick({ currentTarget: menuItemEl })
    h.flush()
    await h.settle()
    const cancel = h.findAll(n => n.type === 'button' && n.props.className === 'sdel-btn')
      .find(n => h.textOf(n) === 'Cancel')
    assert.ok(cancel, '必须渲染 Cancel 按钮')
    cancel.props.onClick({})
    h.flush()
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.role === 'dialog').length, 0, 'Cancel 应关闭弹窗')
    assert.equal(h.document.activeElement, menuItemEl, 'Cancel 后焦点应归还触发菜单项，而不是旧焦点')
    assert.equal(handlers.filter(x => x.type === 'keydown').length, 0, '关闭后 keydown 监听应清理')
  } finally {
    h.dispose()
    timers.restore()
  }
})
