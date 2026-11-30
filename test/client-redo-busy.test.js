/**
 * 0.51.1（slash-audit）：`/redo` 连按两次会发两个 POST —— 第一个已把 marker 恢复，
 * 第二个必然收到 409（marker already restored / superseded），用户白吃一条错误 toast。
 *
 * 本文件走**真实注册**的斜杠 source（`ctx.inputTriggers.registerSource`）真执行：
 *   · 第一次 /redo：GET /messages → POST /restore（用可控挂起模拟在途）；
 *   · POST 在途时第二次 /redo：直接忽略，不得新增 POST、不得报错；
 *   · 放行第一个 POST 后（`finally` 复位）：再按照常发 POST，证明闸门只挡在途。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const BARE = '67676767-1111-4222-8333-444455556666'
const SID = 'session-' + BARE
const DOCK_ID = 'message-ops-revert-dock'

/** 官方斜杠管线替身：收集 registerSource 调用并暴露 source。 */
function fakeInputTriggers() {
  const sources = []
  return {
    sources,
    registerSource(source) {
      sources.push(source)
      return () => {
        const at = sources.indexOf(source)
        if (at >= 0) sources.splice(at, 1)
      }
    },
  }
}

const rows = [
  { seq: 10, role: 'user', sourceKind: 'user', visible: true, shadowed: false, snippet: '问题十' },
  { seq: 11, role: 'user', sourceKind: 'user', visible: false, shadowed: true, snippet: '旧' },
  {
    seq: 20,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: false,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    range: { startSeq: 10, endSeq: 19 },
    pendingTurns: [{ upTo: 15, count: 1, preview: '一轮' }],
    snippet: '[消息回滚]',
  },
]

/**
 * `/restore` 的响应由用例手动放行：`held` 队列里每一项结算一次 POST。
 * 这样「第一个 POST 仍在途」的窗口是确定的，不靠真实网络时序。
 */
function backend() {
  const state = { restoreCalls: 0, held: [] }
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, session: { id: BARE }, running: false, messages: rows }),
      }
    }
    if (s === '/api/message-ops/restore') {
      assert.equal(init && init.method, 'POST')
      state.restoreCalls += 1
      return new Promise(resolve => {
        state.held.push(() =>
          resolve({ ok: true, status: 200, json: async () => ({ ok: true, restoredCount: 1, skipped: 0 }) }),
        )
      })
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  return { state, fetch }
}

test('/redo 在途去重：连按两次只发一个 POST，复位后可再次触发', async () => {
  const timers = quarantineTimers()
  const be = backend()
  const it = fakeInputTriggers()
  const h = mountClient(src, { fetch: be.fetch, services: { inputTriggers: it } })
  const toasts = []
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg: String(msg), kind: opts && opts.kind }) }
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    const source = it.sources[0]
    assert.ok(source, 'inputTriggers 就绪时必须注册斜杠 source')

    // 第一次：GET /messages → POST /restore（挂起）
    assert.equal(source.matchEnter(null, '/redo'), 'handled')
    await h.settle()
    assert.equal(be.state.restoreCalls, 1, '第一次 /redo 必须发一个 /restore')

    // 第二次：POST 仍在途 → 直接忽略
    assert.equal(source.matchEnter(null, '/redo'), 'handled')
    await h.settle()
    assert.equal(be.state.restoreCalls, 1, '在途期间第二次 /redo 必须被忽略（不得发第二个 POST）')
    assert.equal(toasts.filter(x => x.kind === 'error').length, 0, '在途去重不得产生 409 错误 toast')

    // 放行第一个 POST → finally 复位
    be.state.held.shift()()
    await h.settle()
    assert.equal(toasts.at(-1).msg, '已恢复上一条被回滚的消息', '第一个 POST 成功后反馈照常')

    // 复位后再按：照常发 POST（闸门只挡在途，不是永久封死）
    assert.equal(source.matchEnter(null, '/redo'), 'handled')
    await h.settle()
    assert.equal(be.state.restoreCalls, 2, '复位后再次触发必须照常发 /restore')
    be.state.held.shift()()
    await h.settle()
  } finally {
    h.dispose()
    timers.restore()
  }
})
