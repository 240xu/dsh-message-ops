/**
 * 0.51.1（panel-audit）：面板「回收站」列表是**快照** —— 条目可能已被别的客户端
 * 先恢复 / 永久删除。本端再点 restore/purge 会收到 404/409（服务端若改用 Gone
 * 语义则是 410）；旧实现只在横幅报错、**不重拉列表**，于是死行一直留着，用户
 * 反复点都失败。
 *
 * 本文件用 `_render.js` 真执行 OpsPanel：
 *   · 404 / 409 → 重拉一次 GET /session/trash，列表被替换（旧行消失、新数据渲染）；
 *   · 500 → 不重拉（列表本身仍然有效）；
 *   · 重拉失败 → 不崩，操作横幅仍在（另有回收站加载错误态）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'

const src = readSource()
const SID = 'session-30303030-1111-4222-8333-444455556666'
const PANEL_ID = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const ENTRY_A = { trashId: 'tA', sessionId: 'session-other-a', title: '条目A', state: 'trashed', deletedAt: 1, expiresAt: 2 }
const ENTRY_B = { trashId: 'tB', sessionId: 'session-other-b', title: '条目B', state: 'trashed', deletedAt: 1, expiresAt: 2 }

function res(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

/**
 * 有状态后端：`onAction` 在 restore/purge POST 到达时执行，用来模拟「别的客户端
 * 已经处理掉了这个条目」；`actionStatus` 决定本次 POST 的响应。
 */
function makeBackend({ actionStatus = 404, actionError = 'trash entry not found' } = {}) {
  const state = {
    entries: [ENTRY_A, ENTRY_B],
    trashStatus: 200,
    actionStatus,
    actionError,
    onAction: null,
  }
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return res(200, {
        ok: true,
        session: { id: SID, title: '面板会话', confirmTitle: '面板会话' },
        running: false,
        total: 0,
        visibleCount: 0,
        shadowedCount: 0,
        messages: [],
      })
    }
    if (s.startsWith('/api/message-ops/session/trash')) {
      if (state.trashStatus !== 200) return res(state.trashStatus, { ok: false, error: 'trash boom' })
      return res(200, { ok: true, entries: state.entries.slice() })
    }
    if (s === '/api/message-ops/session/restore' || s === '/api/message-ops/session/purge') {
      if (typeof state.onAction === 'function') state.onAction()
      if (state.actionStatus !== 200) return res(state.actionStatus, { ok: false, error: state.actionError })
      const body = JSON.parse(init.body)
      state.entries = state.entries.filter(x => x.trashId !== body.trashId)
      return res(200, { ok: true })
    }
    return res(200, { ok: true })
  }
  return { state, fetch }
}

const trashGets = h => h.fetchCalls.filter(c => c.url.startsWith('/api/message-ops/session/trash')).length
const purgeBtns = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction danger')
const restoreBtns = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction' && /^(恢复|Restore)$/.test(h.textOf(n).trim()))

/** 打开面板 → 切回收站 Tab（进入时自带一次 GET /session/trash）。 */
async function openTrashTab(h) {
  h.mount(h.component(PANEL_ID), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '面板会话' } }))
  await h.settle()
  h.click(h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-trash')[0])
  await h.settle()
}

test('purge 回 404：重拉回收站，陈旧行被新列表替换；横幅保留服务端原因', async () => {
  const be = makeBackend({ actionStatus: 404 })
  // 别的客户端先把条目A 永久删除了
  be.state.onAction = () => {
    be.state.entries = be.state.entries.filter(x => x.trashId !== 'tA')
  }
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    assert.equal(trashGets(h), 1, '进入回收站只拉一次')
    assert.match(h.text(), /条目A/)
    assert.match(h.text(), /条目B/)

    h.click(purgeBtns(h)[0]) // 第一次点：进入二次确认（不发请求）
    await h.settle()
    assert.equal(h.fetchCalls.filter(c => c.url === '/api/message-ops/session/purge').length, 0)

    h.click(purgeBtns(h)[0]) // 第二次点：真的 POST → 404
    await h.settle()
    assert.equal(trashGets(h), 2, '404 必须重拉一次 GET /session/trash')
    assert.doesNotMatch(h.text(), /条目A/, '陈旧行必须随重拉结果消失')
    assert.match(h.text(), /条目B/, '重拉后的新数据必须渲染')
    assert.match(h.text(), /操作失败：trash entry not found/, '横幅必须保留服务端原因')
  } finally {
    h.dispose()
  }
})

test('restore 回 409：同样重拉，死行消失（409 = 条目已不可操作）', async () => {
  const be = makeBackend({ actionStatus: 409, actionError: 'trash entry is corrupt; purge it by id' })
  be.state.onAction = () => {
    be.state.entries = be.state.entries.filter(x => x.trashId !== 'tA')
  }
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    assert.equal(trashGets(h), 1)
    assert.equal(restoreBtns(h).length, 2, '两条正常条目都有恢复按钮')

    h.click(restoreBtns(h)[0])
    await h.settle()
    assert.equal(trashGets(h), 2, '409 必须重拉一次 GET /session/trash')
    assert.doesNotMatch(h.text(), /条目A/, '死行必须摘掉')
    assert.match(h.text(), /条目B/)
    assert.match(h.text(), /操作失败：trash entry is corrupt/, '横幅必须保留服务端原因')
  } finally {
    h.dispose()
  }
})

test('purge 回 410（Gone 语义）：同样按「条目已失效」重拉', async () => {
  const be = makeBackend({ actionStatus: 410, actionError: 'trash entry gone' })
  be.state.onAction = () => {
    be.state.entries = be.state.entries.filter(x => x.trashId !== 'tA')
  }
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    assert.equal(trashGets(h), 1)
    h.click(purgeBtns(h)[0])
    await h.settle()
    h.click(purgeBtns(h)[0])
    await h.settle()
    assert.equal(trashGets(h), 2, '410 必须重拉一次 GET /session/trash')
    assert.doesNotMatch(h.text(), /条目A/, '死行必须摘掉')
    assert.match(h.text(), /操作失败：trash entry gone/, '横幅必须保留服务端原因')
  } finally {
    h.dispose()
  }
})

test('purge 回 500：不重拉（列表仍有效），只报横幅', async () => {
  const be = makeBackend({ actionStatus: 500, actionError: 'server boom' })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    assert.equal(trashGets(h), 1)

    h.click(purgeBtns(h)[0])
    await h.settle()
    h.click(purgeBtns(h)[0])
    await h.settle()
    assert.equal(trashGets(h), 1, '500 是暂时性错误：不得重拉回收站')
    assert.match(h.text(), /操作失败：server boom/, '横幅必须显示错误')
    assert.match(h.text(), /条目A/, '列表不得被换成错误态')
    assert.match(h.text(), /条目B/)
  } finally {
    h.dispose()
  }
})

test('404 后重拉自身失败：不崩，操作横幅仍在（回收站落到错误态可重试）', async () => {
  const be = makeBackend({ actionStatus: 404 })
  be.state.onAction = () => {
    // 别的客户端已删条目A，同时这次刷新撞上服务端 500
    be.state.entries = be.state.entries.filter(x => x.trashId !== 'tA')
    be.state.trashStatus = 500
  }
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openTrashTab(h)
    assert.equal(trashGets(h), 1)

    h.click(purgeBtns(h)[0])
    await h.settle()
    h.click(purgeBtns(h)[0])
    await h.settle()
    assert.equal(trashGets(h), 2, '仍然要尝试重拉一次')
    assert.ok(h.tree(), '重拉失败不得让面板崩溃')
    assert.match(h.text(), /操作失败：trash entry not found/, '操作横幅必须仍在')
    assert.match(h.text(), /读取失败：trash boom/, '回收站自身的错误态单独可见')
    const retry = h.findAll(n => n.type === 'button' && /重试|Retry/.test(h.textOf(n)))
    assert.equal(retry.length >= 1, true, '重拉失败后必须可重试')
  } finally {
    h.dispose()
  }
})

test('恢复父条目时成组恢复 cascadeOf 子代理条目（走 restore-batch）', async () => {
  const parent = { trashId: 'tP', sessionId: 'session-parent', title: '父会话', state: 'trashed', deletedAt: 1, expiresAt: 2 }
  const child = { trashId: 'tC', sessionId: 'session-child', title: '子代理会话', state: 'trashed', deletedAt: 1, expiresAt: 2, cascadeOf: 'session-parent' }
  const calls = []
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return res(200, {
        ok: true,
        session: { id: SID, title: '面板会话', confirmTitle: '面板会话' },
        running: false,
        total: 0,
        visibleCount: 0,
        shadowedCount: 0,
        messages: [],
      })
    }
    if (s.startsWith('/api/message-ops/session/trash')) return res(200, { ok: true, entries: [parent, child] })
    if (s === '/api/message-ops/session/restore-batch') {
      const body = JSON.parse(init.body)
      calls.push(body)
      return res(200, { ok: true, restored: body.trashIds, failed: [] })
    }
    if (s === '/api/message-ops/session/restore') {
      calls.push({ single: true })
      return res(200, { ok: true })
    }
    return res(200, { ok: true })
  }
  const h = mountClient(src, { fetch })
  try {
    await openTrashTab(h)
    assert.match(h.text(), /子代理会话（随父会话删除）/, '子代理条目要有说明')
    h.click(restoreBtns(h)[0]) // 第一行是父会话
    await h.settle()
    assert.deepEqual(calls, [{ trashIds: ['tP', 'tC'] }], '必须通过 restore-batch 同时恢复父与子')
    assert.doesNotMatch(h.text(), /父会话/)
    assert.doesNotMatch(h.text(), /子代理会话/)
  } finally {
    h.dispose()
  }
})
