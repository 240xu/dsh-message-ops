/**
 * 0.42.0（srv-audit D9/D10）：回收站异常态条目的 UI 语义。
 *
 * 服务端现在把 `state=moving`（删除中断、仅存副本留作人工恢复）与
 * `state=corrupt`（清单损坏，只能永久删除）列出来给用户，且 restore 会 409。
 * 面板若仍摆一个「恢复」按钮，就是必错交互 —— 这里锁「不给 Restore、给说明、
 * 仍可 Purge」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'

const src = readSource()
const SID = 'session-11112222-3333-4444-8555-666677778888'
const PANEL_ID = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

function backend(entries) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, method: (init && init.method) || 'GET' })
    if (url.startsWith('/api/message-ops/messages')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, session: { id: SID }, running: false, total: 0, visibleCount: 0, shadowedCount: 0, messages: [] }) }
    }
    if (url.startsWith('/api/message-ops/session/trash')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, entries }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  return { calls, fetch }
}

function openPanel(h) {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '异常态回收站' } }))
}

async function openTrashTab(h) {
  h.mount(h.component(PANEL_ID), {})
  await h.settle()
  openPanel(h)
  await h.settle()
  const tab = h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-trash')[0]
  h.click(tab)
  await h.settle()
}

const TRASHED = { trashId: '1790000000000-abcdef12', sessionId: SID, title: '正常会话', state: 'trashed', deletedAt: 1, expiresAt: 2 }
const MOVING = { trashId: '1790000000000-12345678', sessionId: 'session-99999999-9999-4999-8999-999999999999', title: '中断会话', state: 'moving', deletedAt: 1, expiresAt: 2 }
const CORRUPT = { trashId: '1790000000000-deadbeef', corrupt: true, state: 'corrupt', sessionId: null, title: null, deletedAt: 1, expiresAt: 2 }

test('正常条目：仍有 Restore + Purge', async () => {
  const be = backend([TRASHED])
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    assert.match(h.text(), /正常会话/)
    const restore = h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction' && /恢复|Restore/i.test(h.textOf(n)))
    assert.equal(restore.length >= 1, true, '正常条目必须有恢复按钮')
  } finally {
    h.dispose()
  }
})

test('moving / corrupt：不渲染 Restore，给出说明，仍可 Purge', async () => {
  const be = backend([TRASHED, MOVING, CORRUPT])
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    const restoreButtons = h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction' && /^(恢复|Restore)$/.test(h.textOf(n).trim()))
    assert.equal(restoreButtons.length, 1, '只有正常条目有 Restore（实际 ' + restoreButtons.length + '）')
    assert.match(h.text(), /需人工处理/, 'corrupt 条目 sessionId 为空时必须显示人工处理标记')
    const notes = h.findAll(n => n.props && n.props.className === 'mopsTrashNote').map(n => h.textOf(n))
    assert.equal(notes.length, 2, '两条异常态各有一行说明')
    assert.ok(notes.some(x => /仅存副本|manual recovery/.test(x)), 'moving 说明: ' + JSON.stringify(notes))
    // 0.47.3：moving 永不自动清理 → meta 不得显示到期时间（真机复核 finding #2）
    const metaTexts = h.findAll(n => n.props && n.props.className === 'mopsTrashMeta').map(n => h.textOf(n))
    const movingMeta = metaTexts.find(x => /不会自动清理|never auto-purged/.test(String(x)))
    assert.ok(movingMeta, 'moving meta 必须写「不会自动清理」: ' + JSON.stringify(metaTexts))
    assert.equal(/到期|expires/i.test(String(movingMeta)), false, 'moving meta 不得显示到期时间')
    assert.ok(notes.some(x => /清单损坏|corrupt/.test(x)), 'corrupt 说明: ' + JSON.stringify(notes))
    const purgeButtons = h.findAll(n => n.type === 'button' && /永久删除|Delete forever/.test(h.textOf(n)))
    assert.equal(purgeButtons.length, 3, '三条都仍可 Purge（含 lighting 兜底）')
  } finally {
    h.dispose()
  }
})

test('点击异常态条目的 Purge：仍然发 POST purge（服务端按 id 清理）', async () => {
  const be = backend([MOVING])
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    const purge = h.findAll(n => n.type === 'button' && /永久删除|Delete forever/.test(h.textOf(n)))[0]
    h.click(purge) // 第一次点：进入确认态（不立即请求）
    await h.settle()
    // 二次确认是**同一个按钮**改文案（panel.purgeConfirm = 「再点一次永久删除」）
    const confirm = h.findAll(n => n.type === 'button' && /再点一次|Click again/i.test(h.textOf(n)))[0]
    assert.ok(confirm, '第一下必须只进入确认态，不发请求')
    h.click(confirm)
    await h.settle()
    const posted = be.calls.filter(c => c.method === 'POST' && c.url.includes('/session/purge'))
    assert.ok(posted.length >= 1, '必须发 purge 请求')
  } finally {
    h.dispose()
  }
})
