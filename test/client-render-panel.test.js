/**
 * 0.37.0：操作面板（OpsPanel）真执行测试：打开事件、消息列表、Tab 切换、
 * 会话切换关闭、加载失败重试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'

const src = readSource()
const SID = 'session-cccccccc-1111-4222-8333-444455556666'
const SID2 = 'session-dddddddd-1111-4222-8333-444455556666'
const PANEL_ID = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'
const SESSION_EVENT = 'dsh-message-ops:session-changed'

const rows = [
  { seq: 2, role: 'user', type: 'user/message', visible: true, shadowed: false, marker: false, snippet: '用户问题', fullText: '用户问题' },
  { seq: 3, role: 'assistant', type: 'assistant/message', visible: true, shadowed: false, marker: false, snippet: '助手回答', fullText: '助手回答' },
  { seq: 4, role: 'system', type: 'system/message', visible: true, shadowed: false, marker: true, snippet: '[消息回滚]', fullText: '[消息回滚]' },
]

function backend({ messagesStatus = 200, trashStatus = 200 } = {}) {
  const calls = []
  const state = { messagesStatus, trashStatus }
  const fetch = async (url, init) => {
    calls.push({ url, init })
    if (url.startsWith('/api/message-ops/messages')) {
      if (state.messagesStatus !== 200) return { ok: false, status: state.messagesStatus, json: async () => ({ ok: false, error: 'messages boom' }) }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, session: { id: SID, title: '面板会话' }, running: false, total: 3, visibleCount: 3, shadowedCount: 0, turnEndSeq: {}, messages: rows }),
      }
    }
    if (url.startsWith('/api/message-ops/session/trash')) {
      if (state.trashStatus !== 200) return { ok: false, status: state.trashStatus, json: async () => ({ ok: false, error: 'trash boom' }) }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, entries: [{ trashId: '1790000000000-abcdef12', sessionId: 'session-eeeeeeee-1111-4222-8333-444455556666', title: '回收站会话', state: 'trashed', deletedAt: 1, expiresAt: 2 }] }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  return { calls, fetch, state }
}

function openPanel(h, sessionId = SID) {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId, title: '面板会话' } }))
}

test('面板真执行：打开事件 → 加载消息行 → 切 Trash → 会话切换自动关闭', async () => {
  const be = backend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    assert.equal(h.tree(), null, '未打开时面板不渲染')

    openPanel(h)
    await h.settle()
    assert.match(h.text(), /面板会话/, '标题显示会话')
    assert.match(h.text(), /用户问题/, '消息行渲染')

    // 切到回收站 tab
    const trashTab = h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-trash')[0]
    assert.ok(trashTab, '必须有 Trash tab')
    h.click(trashTab)
    await h.settle()
    assert.match(h.text(), /回收站会话/, '回收站条目渲染')

    // 会话切换 → 面板关闭
    h.g.window.dispatchEvent(new h.g.CustomEvent(SESSION_EVENT, { detail: { sessionId: SID2 } }))
    await h.settle()
    assert.equal(h.tree(), null, '切会话必须关闭面板')
  } finally {
    h.dispose()
  }
})

test('面板真执行：/messages 500 → 错误态 + 重试按钮，重试成功', async () => {
  const be = backend({ messagesStatus: 500 })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    assert.match(h.text(), /messages boom/, '加载失败必须显示错误')

    const retry = h.findAll(n => n.type === 'button' && /重试|Retry/.test(h.textOf(n)))[0]
    assert.ok(retry, '失败态必须有重试按钮')

    be.state.messagesStatus = 200
    h.click(retry)
    await h.settle()
    assert.match(h.text(), /用户问题/, '重试成功后必须渲染消息行')
    assert.doesNotMatch(h.text(), /messages boom/, '成功后不得残留错误')
  } finally {
    h.dispose()
  }
})
