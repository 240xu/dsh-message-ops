/**
 * client-ui-hunter P2-7 · 合并客户端（会话删除 / 会话管理）可访问性与 i18n 回归。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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

function fakeButton(h, name) {
  return {
    name,
    isConnected: true,
    offsetWidth: 24,
    offsetHeight: 24,
    getAttribute: () => null,
    getClientRects: () => [],
    focus() { h.document.activeElement = this },
  }
}

function fakeScope(h, buttons) {
  return {
    buttons,
    focusCount: 0,
    querySelectorAll() { return buttons },
    contains(node) { return buttons.includes(node) },
    focus() {
      this.focusCount += 1
      h.document.activeElement = this
    },
  }
}

/** 给模态测试准备真实 DOM 背景兄弟与 overlay 节点（只用于背景隔离断言）。 */
function plantBackground(h, overlayRef) {
  const bg1 = h.document.createElement('div')
  bg1.className = 'bg-one'
  const bg2 = h.document.createElement('main')
  bg2.className = 'bg-two'
  h.document.body.appendChild(bg1)
  h.document.body.appendChild(bg2)
  const overlay = h.document.createElement('div')
  overlay.className = 'overlay-stub'
  h.document.body.appendChild(overlay)
  overlayRef.current = overlay
  return { bg1, bg2, overlay }
}

test('DeleteSessionDialog：初始焦点、背景 inert/aria-hidden、Tab 陷阱、Esc 与归还焦点', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: async () => okRes({}) })
  const handlers = captureDocumentKeys(h)
  try {
    h.mount(h.component('session-delete-dialog'), {})
    await h.settle()
    const open = async () => {
      h.g.window.dispatchEvent(
        new h.g.CustomEvent('session-manager:delete-session', {
          detail: { sessionId: 'session-x', title: '会话一', running: false },
        }),
      )
      await h.settle()
    }
    await open()
    let dialogNode = h.findAll(n => n.props && n.props.role === 'dialog')[0]
    assert.ok(dialogNode, '对话框应打开')
    const overlayNode = h.findAll(n => n.props && n.props.className === 'sdel-overlay')[0]
    const dialogRef = dialogNode.props.ref
    const overlayRef = overlayNode.props.ref
    assert.ok(dialogRef && overlayRef, '对话框需要 ref 供焦点/背景隔离使用')

    // 关闭一次，让 ref 指向测试替身（模拟 React 提交阶段），然后再打开。
    pressKey(handlers, 'Escape')
    await h.settle()
    const b1 = fakeButton(h, 'cancel')
    const b2 = fakeButton(h, 'confirm')
    const scope = fakeScope(h, [b1, b2])
    dialogRef.current = scope
    const { bg1, bg2, overlay } = plantBackground(h, overlayRef)
    const trigger = fakeButton(h, 'trigger')
    h.document.activeElement = trigger
    await open()

    assert.equal(h.document.activeElement, scope, '打开后初始焦点必须进入对话框容器')
    assert.equal(bg1.getAttribute('inert'), '', '背景节点必须 inert')
    assert.equal(bg1.getAttribute('aria-hidden'), 'true')
    assert.equal(bg2.getAttribute('aria-hidden'), 'true')
    assert.equal(overlay.getAttribute('inert'), null, 'overlay 自己不能被隔离')

    h.document.activeElement = scope
    let ev = pressKey(handlers, 'Tab')
    assert.equal(ev.prevented, true, '焦点不在可聚焦项时 Tab 必须拦截')
    assert.equal(h.document.activeElement, b1, 'Tab 落到首项')
    h.document.activeElement = b2
    ev = pressKey(handlers, 'Tab')
    assert.equal(ev.prevented, true)
    assert.equal(h.document.activeElement, b1, '末项 Tab 回到首项')
    h.document.activeElement = b1
    ev = pressKey(handlers, 'Tab', { shiftKey: true })
    assert.equal(ev.prevented, true)
    assert.equal(h.document.activeElement, b2, '首项 Shift+Tab 回到末项')

    ev = pressKey(handlers, 'Escape')
    assert.equal(ev.stopped, true, 'Esc 必须被对话框消费')
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.role === 'dialog').length, 0, 'Esc 关闭对话框')
    assert.equal(bg1.hasAttribute('inert'), false, '关闭后背景 inert 必须还原')
    assert.equal(bg1.hasAttribute('aria-hidden'), false)
    assert.equal(bg2.hasAttribute('inert'), false)
    assert.equal(h.document.activeElement, trigger, '关闭后焦点归还触发元素')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('DeleteSessionDialog：HTTP 失败提示走本地化文案（zh / en）', async () => {
  for (const [lang, expect] of [['zh-CN', '请求失败（HTTP 500）'], ['en-US', 'Request failed (HTTP 500)']]) {
    const timers = quarantineTimers()
    const h = mountClient(src, {
      fetch: async () => res(500, { ok: false }),
    })
    h.document.documentElement = { lang: lang }
    try {
      h.mount(h.component('session-delete-dialog'), {})
      await h.settle()
      h.g.window.dispatchEvent(
        new h.g.CustomEvent('session-manager:delete-session', {
          detail: { sessionId: 'session-x', title: 'T', running: false },
        }),
      )
      await h.settle()
      const confirm = h.findAll(n => n.type === 'button' && /删除|Delete|移入归档|Move to archive/.test(h.textOf(n))).at(-1)
      assert.ok(confirm)
      h.click(confirm)
      await h.settle()
      const alert = h.findAll(n => n.props && n.props.role === 'alert')[0]
      assert.ok(alert, '失败必须有 alert')
      assert.match(h.textOf(alert), new RegExp(expect.replace(/[()]/g, '\\$&')), `${lang} 应显示本地化 HTTP 错误`)
    } finally {
      h.dispose()
      timers.restore()
    }
  }
})

function managerBackend({ rows = [], fail, timeout } = {}) {
  const fetch = async url => {
    const u = String(url)
    if (timeout && u.endsWith('/list')) {
      const err = new Error('aborted')
      err.name = 'AbortError'
      throw err
    }
    if (u.endsWith('/agent-tools')) return okRes({ value: { available: false, tools: [], reason: 'none' } })
    if (u.endsWith('/list')) {
      if (fail) return res(fail, { ok: false })
      return okRes({ value: { sessions: rows } })
    }
    return okRes({ value: {} })
  }
  return fetch
}

const sampleRows = [
  {
    id: 'session-a',
    title: '会话 A',
    archived: false,
    createdAt: Date.UTC(2026, 0, 2, 3, 4, 5),
    sizeBytes: 12,
    cwd: '/tmp',
  },
]

test('manager 设置页 tabs：roving tabindex / 方向键 / aria-controls 与 tabpanel 关联；view 切换 aria-pressed', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: managerBackend({ rows: sampleRows }) })
  try {
    h.document.documentElement = { lang: 'en-US' }
    h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
    await h.settle()
    let tabs = h.findAll(n => n.props && n.props.role === 'tab')
    assert.equal(tabs.length, 3)
    assert.deepEqual(tabs.map(t => t.props.id), ['ssm-tab-all', 'ssm-tab-archived', 'ssm-tab-tools'])
    assert.deepEqual(tabs.map(t => t.props.tabIndex), [0, -1, -1], 'roving tabindex 只让选中 tab 进 Tab 序列')
    assert.deepEqual(tabs.map(t => t.props['aria-selected']), [true, false, false])
    const panel = h.findAll(n => n.props && n.props.role === 'tabpanel')[0]
    assert.ok(panel, '必须有 tabpanel')
    assert.equal(panel.props.id, 'ssm-tabpanel')
    assert.equal(panel.props['aria-labelledby'], 'ssm-tab-all')
    for (const tab of tabs) assert.equal(tab.props['aria-controls'], panel.props.id, 'aria-controls 必须指向存在的 tabpanel')

    const refs = {}
    for (const tab of tabs) {
      const key = tab.props.id.slice('ssm-tab-'.length)
      const node = fakeButton(h, key)
      refs[key] = node
      tab.props.ref(node)
    }
    let ev = { key: 'ArrowRight', prevented: false, preventDefault() { this.prevented = true } }
    tabs[0].props.onKeyDown(ev)
    h.flush()
    assert.equal(ev.prevented, true)
    tabs = h.findAll(n => n.props && n.props.role === 'tab')
    assert.deepEqual(tabs.map(t => t.props['aria-selected']), [false, true, false])
    assert.deepEqual(tabs.map(t => t.props.tabIndex), [-1, 0, -1])
    assert.equal(h.findAll(n => n.props && n.props.role === 'tabpanel')[0].props['aria-labelledby'], 'ssm-tab-archived')
    assert.equal(h.document.activeElement, refs.archived, '方向键切换后焦点跟随到新 tab')
    ev = { key: 'End', prevented: false, preventDefault() { this.prevented = true } }
    tabs[1].props.onKeyDown(ev)
    h.flush()
    tabs = h.findAll(n => n.props && n.props.role === 'tab')
    assert.deepEqual(tabs.map(t => t.props['aria-selected']), [false, false, true])
    ev = { key: 'Home', prevented: false, preventDefault() { this.prevented = true } }
    tabs[2].props.onKeyDown(ev)
    h.flush()
    tabs = h.findAll(n => n.props && n.props.role === 'tab')
    assert.deepEqual(tabs.map(t => t.props['aria-selected']), [true, false, false])

    const viewBtns = h.findAll(n => n.type === 'button' && typeof n.props['aria-pressed'] === 'boolean')
    assert.equal(viewBtns.length, 2, '两个视图切换按钮都要有 aria-pressed')
    assert.equal(viewBtns[0].props['aria-pressed'], true)
    assert.equal(viewBtns[1].props['aria-pressed'], false)
    h.click(viewBtns[1])
    const viewAfter = h.findAll(n => n.type === 'button' && typeof n.props['aria-pressed'] === 'boolean')
    assert.equal(viewAfter[0].props['aria-pressed'], false)
    assert.equal(viewAfter[1].props['aria-pressed'], true)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('manager：绝对时间跟随 UI locale；错误文案本地化（request timed out / HTTP 500）', async () => {
  const timers = quarantineTimers()
  try {
    for (const [lang, tag] of [['zh-CN', 'zh-CN'], ['en-US', 'en-US']]) {
      const h = mountClient(src, { fetch: managerBackend({ rows: sampleRows }) })
      try {
        h.document.documentElement = { lang }
        h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
        await h.settle()
        const timeNode = h.findAll(n => n.props && n.props.className === 'ssm-time' && typeof n.props.title === 'string')[0]
        assert.ok(timeNode, '行必须渲染时间')
        const expected = new Date(sampleRows[0].createdAt).toLocaleString(tag)
        assert.equal(timeNode.props.title, expected, `${lang} 时间格式必须跟随 UI locale`)
      } finally {
        h.dispose()
      }
    }
    for (const [lang, opts, expect] of [
      ['zh-CN', { timeout: true }, '请求超时'],
      ['en-US', { timeout: true }, 'Request timed out'],
      ['zh-CN', { fail: 500 }, '请求失败（HTTP 500）'],
      ['en-US', { fail: 500 }, 'Request failed (HTTP 500)'],
    ]) {
      const h = mountClient(src, { fetch: managerBackend(opts) })
      try {
        h.document.documentElement = { lang }
        h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
        await h.settle()
        const errorNode = h.findAll(n => n.props && n.props.className === 'ssm-error')[0]
        assert.ok(errorNode, `${lang} 失败必须显示错误`)
        assert.equal(h.textOf(errorNode), expect)
      } finally {
        h.dispose()
      }
    }
  } finally {
    timers.restore()
  }
})

test('SidebarDeleteMenuItem：可选 hook 由固定包装组件无条件调用（不在同一组件条件调 hook）', () => {
  const text = readFileSync(new URL('../src/merged/delete/client.js', import.meta.url), 'utf8')
  const bodyOf = name => {
    const start = text.indexOf('function ' + name + '(')
    assert.ok(start >= 0, `找不到 ${name}`)
    const next = text.indexOf('\n    function ', start + 10)
    return text.slice(start, next < 0 ? text.length : next)
  }
  const root = bodyOf('SidebarDeleteMenuItem')
  assert.doesNotMatch(root, /useSessions\s*\(|useMenuOpenState\s*\(/, 'slot 组件本身不得条件调用可选 hooks')
  assert.match(bodyOf('SidebarDeleteMenuWithSessions'), /props\.useSessions\(/, '有 sessions 的固定包装组件无条件调用')
  assert.match(bodyOf('SidebarDeleteMenuWithMenu'), /props\.useMenuOpenState\(/, '有 menu 的固定包装组件无条件调用')
  const noSessions = bodyOf('SidebarDeleteMenuWithoutSessions')
  assert.doesNotMatch(noSessions, /useSessions\s*\(/, '无 sessions 包装组件不得调用缺失的 hook')
})

test('manager：标题按钮名称覆盖可见会话 id；选中 tab 与 Current 徽标文字满足 AA 对比度', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: managerBackend({ rows: sampleRows }) })
  try {
    h.document.documentElement = { lang: 'en-US' }
    h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
    await h.settle()
    const cells = h.findAll(n => n.props && n.props.className === 'ssm-titleCell')
    assert.ok(cells.length > 0, '必须渲染会话标题按钮')
    for (const cell of cells) {
      const label = cell.props['aria-label']
      assert.ok(label === undefined || label.includes('session-a'), 'aria-label 不得省略可见会话 id（避免 label-content-name-mismatch）')
    }
    const mgr = readFileSync(new URL('../src/merged/manager/client.js', import.meta.url), 'utf8')
    assert.match(mgr, /\.ssm-tab\.on\{color:var\(--dsw-alias-label-primary,#0f1115\);border-bottom-color:var\(--dsw-accent-strong,#4d6bfe\)/, '选中 tab 文字需用 label-primary（#4d6bfe on #fff 仅 4.33:1）')
    assert.match(mgr, /\.ssm-badge\.current\{border-color:var\(--dsw-accent-strong,#4d6bfe\);color:var\(--dsw-alias-label-primary,#0f1115\)\}/, 'Current 徽标文字需用 label-primary（AA 4.5:1）')
  } finally {
    h.dispose()
    timers.restore()
  }
})
