/**
 * 0.63.0 · 回收站里「永久删除」遇到宿主仍加载会话时的 UI 语义。
 *
 * 服务端不再 409，而是 200 + `{deferred:true}`（文件等宿主重启后由 apply 期
 * sweep 删除）。面板必须：
 *   · 不把条目从列表里摘掉（它还在回收站，只是标了「重启后删除」）；
 *   · 用横幅/播报说明「重启宿主后自动删除」；
 *   · 条目行提前标出 `pending-move` 状态（用户点之前就知道文件还被占用）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'

const src = readSource()
const SID = 'session-40404040-1111-4222-8333-444455556666'
const PANEL_ID = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'
const PENDING = { trashId: 'tP', sessionId: 'session-hold-1', title: '仍被占用', state: 'pending-move', deletedAt: 1, expiresAt: 2, purgePending: false }
const NORMAL = { trashId: 'tN', sessionId: 'session-other-2', title: '普通条目', state: 'trashed', deletedAt: 1, expiresAt: 2 }

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

function makeBackend(purgeBody = { ok: true, trashId: PENDING.trashId, deferred: true, reason: 'session is still loaded in the host; its files are removed when the host next starts' }) {
  const state = { entries: [PENDING, NORMAL], purgeBodies: [] }
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return res(200, { ok: true, session: { id: SID, title: '面板会话', confirmTitle: '面板会话' }, running: false, total: 0, visibleCount: 0, shadowedCount: 0, messages: [] })
    }
    if (s.startsWith('/api/message-ops/session/trash')) return res(200, { ok: true, entries: state.entries.slice() })
    if (s === '/api/message-ops/session/purge') {
      state.purgeBodies.push(JSON.parse(init.body))
      return res(200, purgeBody)
    }
    return res(200, { ok: true })
  }
  return { state, fetch }
}

const purgeBtns = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction danger')

async function openTrashTab(h) {
  h.mount(h.component(PANEL_ID), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '面板会话' } }))
  await h.settle()
  h.click(h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-trash')[0])
  await h.settle()
}

test('pending-move 条目行必须提前标出「文件仍被占用」', async () => {
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    assert.match(h.text(), /仍被占用/)
    // 两行都在：pending-move 的提示文字与普通条目的标题同时存在
    assert.match(h.text(), /文件仍被宿主占用|Files are still held by the host/, 'pending-move 行必须说明文件被占用')
    assert.match(h.text(), /普通条目/)
  } finally {
    h.dispose()
  }
})

test('永久删除返回 deferred：不摘行、横幅说「重启后自动删除」、条目转为已标记', async () => {
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    const pick = () => purgeBtns(h).find(b => /仍被占用/.test(b.props['aria-label'] || '')) || purgeBtns(h)[0]
    h.click(pick()) // 第一次：进入二次确认
    await h.settle()
    assert.equal(be.state.purgeBodies.length, 0)
    // 二次确认会重建按钮（aria-label 带「再次点击」），必须重新取节点再点。
    h.click(pick())
    await h.settle()
    assert.equal(be.state.purgeBodies.length, 1, '必须恰好一次 POST /session/purge')
    assert.deepEqual(be.state.purgeBodies[0], { trashId: 'tP' })
    // 条目仍在列表里（服务端只标记，未删除）
    assert.match(h.text(), /仍被占用/, 'deferred 不得把条目从列表里摘掉')
    assert.match(h.text(), /重启宿主后自动删除|deletion after the host restarts|after the host restarts/, '必须说明重启后生效')
  } finally {
    h.dispose()
  }
})
