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

function backend({ entries = [], restoreStatus = 200 } = {}) {
  const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
  return (url, init) => {
    const u = String(url)
    const method = (init && init.method) || 'GET'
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
