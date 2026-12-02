/**
 * 0.64.0 · 面板回收站的「强制删除」交互。
 *
 * 默认（不 force）时服务端返回 `deferred:true`（文件等宿主重启后删）；面板必须：
 *   · 保留条目，显示「重启后自动删除」的横幅；
 *   · 在横幅里给出「仍然立即删除」，第一次点击只进确认态，第二次才 POST force:true；
 *   · 成功后摘行并显示已强制删除。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-50505050-1111-4222-8333-444455556666'
const PANEL_ID = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'
const ENTRY = { trashId: 'tF', sessionId: 'session-hold', title: '仍被占用', state: 'pending-move', deletedAt: 1, expiresAt: 2 }

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

function makeBackend({ deferred = true } = {}) {
  const state = { entries: [ENTRY], purgeCalls: [], forcedDone: false }
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/prefs')) return res(200, { ok: true, prefs: { v: 1, trashLocation: 'settings' } })
    if (s.startsWith('/api/message-ops/messages')) {
      return res(200, { ok: true, session: { id: SID, title: '面板会话', confirmTitle: '面板会话' }, running: false, total: 0, visibleCount: 0, shadowedCount: 0, messages: [] })
    }
    if (s.startsWith('/api/message-ops/session/trash')) return res(200, { ok: true, entries: state.entries.slice() })
    if (s === '/api/message-ops/session/purge') {
      const body = JSON.parse(init.body || '{}')
      state.purgeCalls.push(body)
      if (body.force === true) {
        state.forcedDone = true
        state.entries = state.entries.filter(x => x.trashId !== body.trashId)
        return res(200, { ok: true, trashId: body.trashId, forced: true })
      }
      if (deferred) {
        state.entries = state.entries.map(x => (x.trashId === body.trashId ? { ...x, purgePending: true } : x))
        return res(200, { ok: true, trashId: body.trashId, deferred: true, reason: 'session is still loaded in the host' })
      }
      state.entries = state.entries.filter(x => x.trashId !== body.trashId)
      return res(200, { ok: true, trashId: body.trashId })
    }
    return res(200, { ok: true })
  }
  return { state, fetch }
}

const purgeBtns = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction danger' && /永久删除|Delete permanently|再次点击|Click again/.test(h.textOf(n)))

async function openTrashTab(h) {
  h.mount(h.component(PANEL_ID), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '面板会话' } }))
  await h.settle()
  h.click(h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-trash')[0])
  await h.settle()
}

test('deferred：横幅出现强制按钮；两次点击才 POST force:true，成功后摘行', async () => {
  const timers = quarantineTimers()
  const be = makeBackend({ deferred: true })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    h.click(purgeBtns(h)[0])
    await h.settle()
    h.click(purgeBtns(h)[0])
    await h.settle()
    assert.deepEqual(be.state.purgeCalls[0], { trashId: 'tF' }, '第一次提交不带 force')
    assert.match(h.text(), /重启宿主后自动删除|重启后自动删除|after the host restarts/, '必须提示延后语义')
    const forceBtn = h.findAll(n => n.type === 'button' && /仍然立即删除|Delete now anyway/.test(h.textOf(n)))[0]
    assert.ok(forceBtn, '延后后必须出现强制按钮')
    h.click(forceBtn)
    await h.settle()
    assert.equal(be.state.purgeCalls.length, 1, '强制按钮第一次点击只进确认态')
    const confirmBtn = h.findAll(n => n.type === 'button' && /再次点击确认|Click again to force/.test(h.textOf(n)))[0]
    assert.ok(confirmBtn, '第二次点击前按钮文案必须变成确认')
    h.click(confirmBtn)
    await h.settle()
    assert.equal(be.state.purgeCalls.length, 2)
    assert.deepEqual(be.state.purgeCalls[1], { trashId: 'tF', force: true })
    assert.doesNotMatch(h.text(), /仍被占用/, '强制成功后条目必须摘行')
    assert.match(h.text(), /已强制删除|Force-deleted/, '必须有成功反馈')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('非 deferred：不出现强制按钮（普通永久删除直接摘行）', async () => {
  const timers = quarantineTimers()
  const be = makeBackend({ deferred: false })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    h.click(purgeBtns(h)[0])
    await h.settle()
    h.click(purgeBtns(h)[0])
    await h.settle()
    assert.equal(be.state.purgeCalls.length, 1)
    assert.equal(h.findAll(n => n.type === 'button' && /仍然立即删除|Delete now anyway/.test(h.textOf(n))).length, 0)
    assert.doesNotMatch(h.text(), /仍被占用/)
  } finally {
    h.dispose()
    timers.restore()
  }
})
