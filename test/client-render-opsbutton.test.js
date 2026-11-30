/**
 * 0.38.0：头栏按钮（OpsButton）与贴条 404/折叠分支的真执行测试。
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

// 文件级定时器隔离：mount 时排出的 toast（3.5s）/ dock note（4s）定时器不是断言对象，
// 留着只会让测试进程等满 4s 才退出（实测每个文件白付 ~3.9s）。
let fileTimers = null
before(() => {
  fileTimers = quarantineTimers()
})
after(() => {
  fileTimers.restore()
})

const src = readSource()
const SID = 'session-eeeeeeee-1111-4222-8333-444455556666'
const BUTTON_ID = 'message-ops'
const DOCK_ID = 'message-ops-revert-dock'
const OPEN_EVENT = 'dsh-message-ops:open'

function withSessions(summary, onOpen) {
  return {
    useSessions: selector => {
      const state = { byId: summary ? { [SID]: summary } : {} }
      return selector(state)
    },
    services: {},
    onOpen,
  }
}

test('OpsButton：渲染按钮、点击派发 open 事件（带 sessionId/title/running）', () => {
  const dispatched = []
  const h = mountClient(src)
  try {
    h.g.window.addEventListener(OPEN_EVENT, e => dispatched.push(e.detail))
    const Button = h.component(BUTTON_ID)
    assert.equal(typeof Button, 'function', '头栏按钮槽必须注册')
    h.mount(Button, { sessionId: SID, useSessions: withSessions({ title: '会话标题', running: true }).useSessions })
    const btn = h.findAll(n => n.type === 'button')[0]
    assert.ok(btn, '必须渲染 button')
    assert.equal(btn.props.type, 'button')
    assert.match(String(btn.props.title), /消息操作|Message ops/)
    assert.ok(btn.props['aria-label'], '必须有 aria-label')
    h.click(btn)
    assert.deepEqual(dispatched, [{ sessionId: SID, title: '会话标题', running: true }])
  } finally {
    h.dispose()
  }
})

test('OpsButton：会话无 summary 时 title 为 null、running=false（不编造）', () => {
  const dispatched = []
  const h = mountClient(src)
  try {
    h.g.window.addEventListener(OPEN_EVENT, e => dispatched.push(e.detail))
    h.mount(h.component(BUTTON_ID), { sessionId: SID, useSessions: withSessions(undefined).useSessions })
    h.click(h.findAll(n => n.type === 'button')[0])
    assert.deepEqual(dispatched, [{ sessionId: SID, title: null, running: false }])
  } finally {
    h.dispose()
  }
})

function markerBackend({ restoreStatus = 200, pending = 2, shadowed = 5 } = {}) {
  const state = { restoreStatus, pending, shadowed, restoreBodies: [] }
  const fetch = async (url, init) => {
    if (url.startsWith('/api/message-ops/messages')) {
      // 会话已被删/不存在时，宿主的列表接口同样 404 —— 刷新不能「复活」贴条
      if (state.sessionGone) return { ok: false, status: 404, json: async () => ({ ok: false, error: 'gone' }) }
      const rows = Array.from({ length: 10 }, (_, i) => ({
        seq: 10 + i,
        role: 'user',
        visible: i < 1,
        shadowed: i >= 1,
        snippet: '旧' + (10 + i),
      }))
      const pendingRows = Array.from({ length: state.pending }, (_, i) => ({ upTo: 12 + i, count: 1, preview: '第 ' + (i + 1) + ' 轮' }))
      rows.push({
        seq: 30,
        role: 'system',
        marker: true,
        sourceKind: 'host',
        superseded: state.superseded === true,
        restoreComplete: state.pending === 0,
        committed: false,
        shadowed: false,
        visible: true,
        range: { startSeq: 10, endSeq: 19 },
        pendingTurns: pendingRows,
        snippet: '[消息回滚]',
      })
      return { ok: true, status: 200, json: async () => ({ ok: true, session: { id: SID }, running: false, shadowedCount: state.shadowed, messages: rows }) }
    }
    if (url === '/api/message-ops/restore') {
      state.restoreBodies.push(JSON.parse(init.body))
      if (state.restoreStatus === 404) {
        state.sessionGone = true
        return { ok: false, status: 404, json: async () => ({ ok: false, error: 'session not found' }) }
      }
      if (state.restoreStatus === 409) {
        state.superseded = true
        return { ok: false, status: 409, json: async () => ({ ok: false, error: 'marker already superseded' }) }
      }
      if (state.restoreStatus !== 200) return { ok: false, status: state.restoreStatus, json: async () => ({ ok: false, error: 'boom' }) }
      state.pending = Math.max(0, state.pending - 1)
      return { ok: true, status: 200, json: async () => ({ ok: true, restoredCount: 1, skipped: 0 }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  return { state, fetch }
}

test('贴条折叠/展开：aria-expanded 与列表可见性成对变化', async () => {
  const be = markerBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    const head = h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0]
    assert.equal(head.props['aria-expanded'], false)
    assert.equal(h.findAll(n => n.props.className === 'mopsRdList').length, 0, '折叠态不渲染列表')
    h.click(head)
    await h.settle()
    assert.equal(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0].props['aria-expanded'], true)
    assert.equal(h.findAll(n => n.props.className === 'mopsRdList').length, 1, '展开后渲染列表')
    assert.equal(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdRestore').length, 2)
  } finally {
    h.dispose()
  }
})

test('恢复 404：摘行并隐藏 dock（0.36.2 回归），不再留死按钮', async () => {
  const be = markerBackend({ restoreStatus: 404 })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdRestore')[0])
    await h.settle()
    assert.equal(h.tree(), null, '会话已不存在（404）→ dock 必须消失')
  } finally {
    h.dispose()
  }
})

test('恢复 409（标记已被后续回撤取代）：toast 报失效，重拉后贴条消失', async () => {
  const be = markerBackend({ restoreStatus: 409 })
  const toasts = []
  const h = mountClient(src, { fetch: be.fetch })
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg, kind: opts && opts.kind }) }
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdRestore')[0])
    await h.settle()
    // 409 的反馈走 toast（贴条本身随即摘行消失，正文没必要再看）——
    // 这条断言同时锁住 opsError 必须挂 status：没有 status 就会落到通用错误文案。
    const stale = toasts.find(x => /后续回撤取代|superseded/i.test(String(x.msg)))
    assert.ok(stale, '409 必须走「标记已失效」toast，实际: ' + JSON.stringify(toasts))
    assert.equal(stale.kind, 'error', '失效提示按错误色')
    assert.equal(h.tree(), null, '被后续回撤遮蔽的 marker 重拉后不再活跃 → 贴条消失')
  } finally {
    h.dispose()
  }
})
