/**
 * 0.54.0：回收站入口（「最后一个会话删掉后没有任何 UI 入口能恢复」的死路）。
 *
 * 旧行为：面板唯一入口是会话头部动作槽（per-session）。用户把工作区最后一个会话
 * 删进回收站后，侧栏空、主区回「选择工作区」，回收站里的会话在 UI 上等于永久丢失
 * （旧宿主 0.2.2-rc.5 实测踩到）。
 *
 * 新行为：`shell.overlay` 常驻一个「回收站 · N」胶囊（回收站非空才出现），
 * 点击打开面板的回收站 tab —— 不需要 sessionId。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const PANEL_ID = 'message-ops-dialog'
const CHIP_ID = 'message-ops-trash-chip'
const OPEN_EVENT = 'dsh-message-ops:open'

const entry = n => ({
  trashId: '1796047000000-' + n,
  sessionId: 'session-trash' + n,
  title: '回收站会话 ' + n,
  expiresAt: 1796651844395,
  state: 'pending-move',
})

function backend({ entries = [], restoreStatus = 200, trashLocation = 'floating' } = {}) {
  const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
  return (url, init) => {
    const u = String(url)
    const method = (init && init.method) || 'GET'
    // 0.64.0：胶囊只在偏好为 floating 时渲染；这些老用例默认切到 floating 保持原断言。
    if (u.includes('/api/message-ops/prefs')) {
      if (method === 'POST') {
        const body = JSON.parse(init.body || '{}')
        return res(200, { ok: true, prefs: { v: 1, trashLocation: body.trashLocation || trashLocation } })
      }
      return res(200, { ok: true, prefs: { v: 1, trashLocation } })
    }
    if (u.includes('/api/message-ops/session/trash') && method === 'GET') return res(200, { ok: true, entries })
    if (u.includes('/api/message-ops/session/restore')) return res(restoreStatus, { ok: true, sessionId: 'session-trash1', title: '回收站会话 1' })
    if (u.includes('/api/message-ops/messages')) return res(200, { ok: true, running: false, session: { id: 'x' }, messages: [] })
    return res(200, { ok: true })
  }
}

const textOf = (h, node) => {
  const out = []
  const visit = n => {
    if (n == null) return
    if (typeof n === 'string' || typeof n === 'number') return void out.push(String(n))
    if (n.type === '#text') return void out.push(String(n.text ?? ''))
    for (const c of n.children || []) visit(c)
  }
  visit(node)
  return out.join(' ')
}

test('回收站入口胶囊：空回收站不渲染', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend({ entries: [] }) })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    const chip = h.findAll(n => n.props && String(n.props.className || '') === 'mopsTrashChip')
    assert.equal(chip.length, 0, '回收站为空时不得出现入口（避免常驻噪音）')
  } finally {
    timers.restore()
    h.dispose()
  }
})

test('回收站入口胶囊：有 N 条时显示计数并广播 trashOnly', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend({ entries: [entry(1), entry(2)] }) })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    const chip = h.findAll(n => n.props && String(n.props.className || '') === 'mopsTrashChip')
    assert.equal(chip.length, 1, '回收站非空时必须出现入口')
    assert.match(textOf(h, chip[0]), /回收站/, '文案走字典（chip.trash）')
    assert.match(String(chip[0].props['aria-label'] || ''), /2/, '必须带上条目数')

    let detail = null
    const onOpen = e => {
      detail = e.detail
    }
    h.g.window.addEventListener(OPEN_EVENT, onOpen)
    h.click(chip[0])
    await h.settle()
    h.g.window.removeEventListener(OPEN_EVENT, onOpen)
    assert.deepEqual(detail, { trashOnly: true }, '点击必须广播 { trashOnly: true }（不需要 sessionId）')
  } finally {
    timers.restore()
    h.dispose()
  }
})

test('面板：trashOnly 打开后落在回收站 tab，且不需要会话也能列出条目', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend({ entries: [entry(1), entry(7)] }) })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { trashOnly: true } }))
    await h.settle()
    await new Promise(r => setTimeout(r, 60))
    await h.settle()

    const dialog = h.findAll(n => n.props && n.props.role === 'dialog')[0]
    assert.ok(dialog, '面板必须打开')
    // 标题回退到「回收站」（而不是崩溃/显示 null）
    assert.doesNotMatch(textOf(h, dialog), /undefined|null/, '无会话时标题不得出现 undefined/null')
    // 回收站 tab 被选中
    const trashTab = h.findAll(n => n.props && n.props.id === 'mops-tab-trash')[0]
    assert.ok(trashTab, '必须有回收站 tab')
    assert.equal(trashTab.props['aria-selected'], true, 'trashOnly 打开时必须选中回收站 tab')
    // 两个条目都被渲染（含恢复按钮）
    const restoreBtns = h.findAll(n => n.type === 'button' && /恢复/.test(textOf(h, n)))
    assert.ok(restoreBtns.length >= 2, '每条回收站条目都要有恢复入口')
  } finally {
    timers.restore()
    h.dispose()
  }
})

test('源码契约：入口注册在 shell.overlay（不是 per-session 槽）', () => {
  assert.match(src, /id: 'message-ops-trash-chip'/, '胶囊必须注册为独立 overlay 项')
  assert.match(src, /mopsTrashChip/, '胶囊必须有样式类')
  assert.match(src, /d\.trashOnly === true/, '面板必须处理 trashOnly 打开方式')
})

// ═══════════════════════════════════════════════════════════════════════════
// 0.64.0 · 位置偏好：默认设置页不渲染胶囊；侧栏底部入口按位置出现
// ═══════════════════════════════════════════════════════════════════════════
const SIDEBAR_ID = 'message-ops-trash'

test('旧偏好 settings → 按浮层胶囊兜底（设置分区已移除）', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend({ entries: [entry(1)], trashLocation: 'settings' }) })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(
      h.findAll(n => n.type === 'button' && n.props.className === 'mopsTrashChip').length,
      1,
      '旧 settings 偏好必须归一为 floating，否则最后一个会话删掉后没有回收站入口',
    )
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('侧栏底部位置：渲染带计数的侧栏入口；窄栏只留图标（可访问名称仍带计数）', async () => {
  const timers = quarantineTimers()
  const be = backend({ entries: [entry(1), entry(2)], trashLocation: 'sidebar' })
  const h = mountClient(src, { fetch: be })
  try {
    const opened = []
    h.g.window.addEventListener(OPEN_EVENT, e => opened.push(e.detail))
    h.mount(h.component(SIDEBAR_ID), { wide: true })
    await h.settle()
    const btn = h.findAll(n => n.type === 'button' && n.props.className === 'mopsTrashShortcut')[0]
    assert.ok(btn, '侧栏位置必须渲染快捷入口')
    assert.match(String(btn.props['aria-label']), /2/, '可访问名称必须带计数')
    assert.equal(h.findAll(n => n.type === 'button' && n.props.className === 'mopsTrashChip').length, 0, '侧栏位置不得再出浮层胶囊')
    h.click(btn)
    assert.deepEqual(opened, [{ trashOnly: true }], '点击必须派发回收站视图事件')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('侧栏窄栏（wide=false）：不渲染可见计数文本，但 aria 仍带计数', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend({ entries: [entry(1)], trashLocation: 'sidebar' }) })
  try {
    h.mount(h.component(SIDEBAR_ID), { wide: false })
    await h.settle()
    const btn = h.findAll(n => n.type === 'button' && n.props.className === 'mopsTrashShortcut')[0]
    assert.ok(btn)
    assert.match(String(btn.props['aria-label']), /1/)
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashShortcutLabel').length, 0, '窄栏不渲染计数文本')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('设置页位置也不渲染侧栏入口（位置互斥）', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: backend({ entries: [entry(1)], trashLocation: 'settings' }) })
  try {
    h.mount(h.component(SIDEBAR_ID), { wide: true })
    await h.settle()
    assert.equal(h.findAll(n => n.type === 'button' && n.props.className === 'mopsTrashShortcut').length, 0)
  } finally {
    h.dispose()
    timers.restore()
  }
})
