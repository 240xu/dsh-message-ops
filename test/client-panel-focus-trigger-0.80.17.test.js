/**
 * 0.80.17 · 面板关闭焦点归还：open 事件必须携带实际触发元素。
 *
 * 真机 0.80.16 观察：移动端触摸点击头部按钮 / 回收站胶囊时，浏览器不一定把
 * 焦点交给按钮（activeElement 常停在 composer 或 body）。面板原先把打开瞬间的
 * `document.activeElement` 当作归还目标，导致 Esc / 关闭按钮后焦点落到 composer，
 * 而不是用户刚点的入口。
 *
 * 契约：
 *   · 入口（OpsButton / TrashChip / 侧栏回收站快捷入口）在 open 事件 detail 里带
 *     `trigger`（实际事件 currentTarget）；
 *   · 面板优先采用 detail.trigger（必须已连接、未失能、可聚焦且可见），否则回退
 *     activeElement；旧事件 detail 无 trigger 时行为不变；
 *   · 关闭时触发元素若已卸载/隐藏，不再把焦点强塞给它（不抢焦点）；
 *   · 兼容既有测试的 `h.click()`（currentTarget 空对象）不产生多余 detail 字段。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const PANEL_ID = 'message-ops-dialog'
const CHIP_ID = 'message-ops-trash-chip'
const SIDEBAR_ID = 'message-ops-trash'
const BUTTON_ID = 'message-ops'
const OPEN_EVENT = 'dsh-message-ops:open'
const SID = 'session-u17b0000-1111-4222-8333-444455556666'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

const trashEntry = n => ({
  trashId: '1796047000000-' + n,
  sessionId: 'session-trash' + n,
  title: '回收站会话 ' + n,
  expiresAt: 1796651844395,
  state: 'pending-move',
})

function backend({ trash = [], trashLocation = 'floating' } = {}) {
  return async (url, init) => {
    const u = String(url)
    const method = (init && init.method) || 'GET'
    if (u.startsWith('/api/message-ops/prefs')) {
      if (method === 'POST') {
        const body = JSON.parse((init && init.body) || '{}')
        return okRes({ prefs: { v: 1, trashLocation: body.trashLocation || trashLocation } })
      }
      return okRes({ prefs: { v: 1, trashLocation } })
    }
    if (u.startsWith('/api/message-ops/session/trash') && method === 'GET') return okRes({ entries: trash })
    if (u.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: SID, title: '焦点会话' },
        running: false,
        total: 1,
        messages: [{ seq: 2, role: 'user', visible: true, shadowed: false, snippet: '问', fullText: '问' }],
      })
    }
    if (u.startsWith('/api/message-ops/text')) return okRes({ text: '问' })
    return okRes({})
  }
}

function fakeButton(h, name, patch = {}) {
  return {
    tagName: 'BUTTON',
    name,
    isConnected: true,
    disabled: false,
    hidden: false,
    offsetWidth: 24,
    offsetHeight: 24,
    getAttribute: () => null,
    getClientRects: () => [{ width: 24, height: 24 }],
    focusCount: 0,
    focus() {
      this.focusCount += 1
      h.document.activeElement = this
    },
    ...patch,
  }
}

function pressWindowKey(h, key) {
  const ev = {
    key,
    prevented: false,
    stopped: false,
    preventDefault() { this.prevented = true },
    stopPropagation() { this.stopped = true },
  }
  for (const fn of h.g.window._listeners.get('keydown') || []) fn(ev)
  return ev
}

function openEvent(h, detail) {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail }))
}

async function waitFocusTimer() {
  await new Promise(r => setTimeout(r, 10))
}

function mountPanel(h) {
  h.mount(h.component(PANEL_ID), {})
  return h
}

test('关闭回焦：open detail.trigger 优先于 activeElement（移动端点按未聚焦按钮）', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend() })
  try {
    await mountPanel(h).settle()
    const trigger = fakeButton(h, 'header-trigger')
    const composer = fakeButton(h, 'composer')
    h.document.activeElement = composer
    openEvent(h, { sessionId: SID, title: '焦点会话', trigger })
    await h.settle()
    pressWindowKey(h, 'Escape')
    await h.settle()
    await waitFocusTimer()
    assert.equal(h.document.activeElement, trigger, '关闭后焦点必须回到 detail.trigger，而不是 activeElement(composer)')
    assert.equal(trigger.focusCount, 1)
    assert.equal(composer.focusCount, 0, 'composer 不应被误聚焦')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('关闭回焦：trashOnly 打开也采用 detail.trigger 并归还焦点', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend({ trash: [trashEntry(1)] }) })
  try {
    await mountPanel(h).settle()
    const trigger = fakeButton(h, 'trash-chip')
    const composer = fakeButton(h, 'composer')
    h.document.activeElement = composer
    openEvent(h, { trashOnly: true, trigger })
    await h.settle()
    pressWindowKey(h, 'Escape')
    await h.settle()
    await waitFocusTimer()
    assert.equal(h.document.activeElement, trigger, '回收站视图关闭后焦点必须回到胶囊/快捷入口')
    assert.equal(trigger.focusCount, 1)
    assert.equal(composer.focusCount, 0)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('关闭回焦：detail.trigger 已断开连接时回退 activeElement', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend() })
  try {
    await mountPanel(h).settle()
    const stale = fakeButton(h, 'stale-trigger', { isConnected: false })
    const active = fakeButton(h, 'active-trigger')
    h.document.activeElement = active
    openEvent(h, { sessionId: SID, title: '焦点会话', trigger: stale })
    await h.settle()
    pressWindowKey(h, 'Escape')
    await h.settle()
    await waitFocusTimer()
    assert.equal(h.document.activeElement, active, '断开连接/无效的 trigger 必须回退到 activeElement')
    assert.equal(stale.focusCount, 0)
    assert.equal(active.focusCount, 1)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('关闭回焦：detail.trigger 失能/不可见/无 focus 时回退 activeElement', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend() })
  try {
    await mountPanel(h).settle()
    const invalidCases = [
      { label: 'disabled', patch: { disabled: true } },
      { label: 'hidden', patch: { hidden: true } },
      { label: 'zero-box', patch: { offsetWidth: 0, offsetHeight: 0, getClientRects: () => [] } },
      { label: 'no-focus', patch: { focus: undefined } },
    ]
    for (const { label, patch } of invalidCases) {
      const invalid = fakeButton(h, 'invalid-' + label, patch)
      const active = fakeButton(h, 'active-' + label)
      h.document.activeElement = active
      openEvent(h, { sessionId: SID, title: '焦点会话', trigger: invalid })
      await h.settle()
      pressWindowKey(h, 'Escape')
      await h.settle()
      await waitFocusTimer()
      assert.equal(h.document.activeElement, active, `${label} trigger 必须回退 activeElement`)
      assert.equal(active.focusCount, 1, `${label}: activeElement 应被聚焦`)
    }
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('关闭回焦：旧事件 detail 无 trigger 时仍兼容 activeElement', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend() })
  try {
    await mountPanel(h).settle()
    const trigger = fakeButton(h, 'legacy-active')
    h.document.activeElement = trigger
    openEvent(h, { sessionId: SID, title: '焦点会话' })
    await h.settle()
    pressWindowKey(h, 'Escape')
    await h.settle()
    await waitFocusTimer()
    assert.equal(h.document.activeElement, trigger, '旧事件无 trigger 时仍按 activeElement 归还')
    assert.equal(trigger.focusCount, 1)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('关闭回焦：触发元素在面板打开期间卸载/隐藏时不抢焦点（不回焦旧元素/不拉 composer）', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend() })
  try {
    await mountPanel(h).settle()
    const trigger = fakeButton(h, 'ephemeral-trigger')
    const composer = fakeButton(h, 'composer')
    h.document.activeElement = composer
    openEvent(h, { sessionId: SID, title: '焦点会话', trigger })
    await h.settle()
    trigger.isConnected = false
    trigger.hidden = true
    pressWindowKey(h, 'Escape')
    await h.settle()
    await waitFocusTimer()
    assert.equal(trigger.focusCount, 0, '已卸载/隐藏的触发元素不得再被聚焦')
    assert.equal(composer.focusCount, 0, '不得把焦点强塞给 composer（避免移动端误弹键盘）')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('OpsButton：点击事件把 currentTarget 作为 trigger 带入 open detail', () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend() })
  try {
    const dispatched = []
    h.g.window.addEventListener(OPEN_EVENT, e => dispatched.push(e.detail))
    const Button = h.component(BUTTON_ID)
    assert.equal(typeof Button, 'function')
    const useSessions = selector => selector({ byId: { [SID]: { title: '焦点会话', running: false } } })
    h.mount(Button, { sessionId: SID, useSessions })
    const btn = h.findAll(n => n.type === 'button')[0]
    const trigger = fakeButton(h, 'ops-button')
    btn.props.onClick({ currentTarget: trigger })
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0].trigger, trigger, 'OpsButton 必须传实际点击按钮')
    assert.equal(dispatched[0].sessionId, SID)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('TrashChip 与侧栏快捷入口：点击把 currentTarget 作为 trigger 带入 open detail', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend({ trash: [trashEntry(1)] }) })
  try {
    const opened = []
    h.g.window.addEventListener(OPEN_EVENT, e => opened.push(e.detail))
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    const chip = h.findAll(n => n.props && n.props.className === 'mopsTrashChip')[0]
    assert.ok(chip, '回收站非空必须渲染胶囊')
    const chipTrigger = fakeButton(h, 'trash-chip')
    chip.props.onClick({ currentTarget: chipTrigger })
    assert.equal(opened.length, 1)
    assert.equal(opened[0].trashOnly, true)
    assert.equal(opened[0].trigger, chipTrigger, 'TrashChip 必须传实际胶囊按钮')
  } finally {
    h.dispose()
    timers.restore()
  }

  const timers2 = quarantineTimers()
  const h2 = mountClient(src, { fetch: backend({ trash: [trashEntry(1)], trashLocation: 'sidebar' }) })
  try {
    const opened = []
    h2.g.window.addEventListener(OPEN_EVENT, e => opened.push(e.detail))
    h2.mount(h2.component(SIDEBAR_ID), { wide: true })
    await h2.settle()
    const btn = h2.findAll(n => n.type === 'button' && n.props.className === 'mopsTrashShortcut')[0]
    assert.ok(btn, '侧栏位置必须渲染快捷入口')
    const shortcutTrigger = fakeButton(h2, 'trash-shortcut')
    btn.props.onClick({ currentTarget: shortcutTrigger })
    assert.equal(opened.length, 1)
    assert.equal(opened[0].trashOnly, true)
    assert.equal(opened[0].trigger, shortcutTrigger, '侧栏快捷入口必须传实际按钮')
  } finally {
    h2.dispose()
    timers2.restore()
  }
})
