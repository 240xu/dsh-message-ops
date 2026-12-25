/**
 * 0.39.0：贴条「放弃恢复（丢弃）」入口 —— 服务端 discard 早已支持，UI 此前没有入口。
 * 真执行：展开 → 点丢弃 → 二次确认 → POST {discard:true} → 贴条消失 + toast。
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
const SID = 'session-dddddddd-2222-4333-8444-555566667777'
const DOCK_ID = 'message-ops-revert-dock'

function backend({ discardStatus = 200, markers = 1 } = {}) {
  const state = { discardStatus, markers, restoreBodies: [], pending: 2 }
  const fetch = async (url, init) => {
    if (url.startsWith('/api/message-ops/messages')) {
      // range 是 10..19：被遮蔽行必须覆盖到 19，否则 shadowCount 会少 1（标题口径按 range 内行数）
      const rows = Array.from({ length: 10 }, (_, i) => ({ seq: 10 + i, role: 'user', visible: i === 0, shadowed: i > 0, snippet: '旧' + (10 + i) }))
      const ms = Array.from({ length: state.markers }, (_, k) => ({
        seq: 30 + k * 10,
        role: 'system',
        marker: true,
        sourceKind: 'host',
        restoreComplete: state.pending === 0,
        committed: false,
        superseded: false,
        shadowed: false,
        visible: true,
        range: { startSeq: 10 + k, endSeq: 19 + k },
        pendingTurns: [{ upTo: 12 + k, count: 1, preview: '第 ' + (k + 1) + ' 轮' }],
        snippet: '[消息回滚]',
      }))
      return { ok: true, status: 200, json: async () => ({ ok: true, session: { id: SID }, shadowedCount: 9, messages: [...rows, ...ms] }) }
    }
    if (url === '/api/message-ops/restore') {
      const body = JSON.parse(init.body)
      state.restoreBodies.push(body)
      if (state.discardStatus !== 200) return { ok: false, status: state.discardStatus, json: async () => ({ ok: false, error: 'boom' }) }
      if (body.discard === true) state.pending = 0
      return { ok: true, status: 200, json: async () => ({ ok: true, discarded: true, restoredCount: 0, skipped: 0 }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  return { state, fetch }
}

const parts = h => ({
  link: h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdDiscardLink')[0],
  yes: h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdDanger')[0],
  cancel: h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdCancel')[0],
})

test('丢弃入口：折叠态不显示；展开后出现 quiet 文字链（带不可撤销提示）', async () => {
  const be = backend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    assert.equal(parts(h).link, undefined, '折叠态不渲染底部动作')
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    assert.ok(parts(h).link, '展开后必须出现丢弃入口')
    assert.match(String(parts(h).link.props.title), /不可撤销|cannot be undone/i, '入口必须说明后果')
  } finally {
    h.dispose()
  }
})

test('丢弃：二次确认 → POST discard:true（不带 upToSeq）→ 贴条消失 + toast', async () => {
  const be = backend()
  const toasts = []
  const h = mountClient(src, { fetch: be.fetch })
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg, kind: opts && opts.kind }) }
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    h.click(parts(h).link)
    await h.settle()
    assert.ok(parts(h).yes, '必须二次确认才允许丢弃')
    assert.match(h.text(), /所有回撤记录（共 9 条已回撤消息）/, '确认文案必须说明「所有」与条数')

    h.click(parts(h).yes)
    await h.settle()
    assert.deepEqual(be.state.restoreBodies.map(b => ({ seq: b.seq, discard: b.discard })), [{ seq: 30, discard: true }], '丢弃请求必须带 discard:true 且不带 upToSeq')
    assert.equal(h.tree(), null, '丢弃后贴条必须消失')
    assert.ok(toasts.some(x => /已丢弃|Discarded/.test(String(x.msg))), '必须有成功反馈: ' + JSON.stringify(toasts))
  } finally {
    h.dispose()
  }
})

test('丢弃取消：不发请求、确认条撤回', async () => {
  const be = backend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    h.click(parts(h).link)
    await h.settle()
    h.click(parts(h).cancel)
    await h.settle()
    assert.equal(be.state.restoreBodies.length, 0, '取消不得发请求')
    assert.ok(parts(h).link, '确认条必须撤回、文字链回归')
  } finally {
    h.dispose()
  }
})

test('丢弃失败（500）：toast 报错、贴条保留可重试', async () => {
  const be = backend({ discardStatus: 500 })
  const toasts = []
  const h = mountClient(src, { fetch: be.fetch })
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg, kind: opts && opts.kind }) }
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    h.click(parts(h).link)
    await h.settle()
    h.click(parts(h).yes)
    await h.settle()
    assert.ok(toasts.some(x => x.kind === 'error' && /失败|failed/i.test(String(x.msg))), '失败必须走 error toast')
    assert.ok(parts(h).link, '失败后贴条必须还在')
  } finally {
    h.dispose()
  }
})

test('多 marker：丢弃按 marker 逐个下 POST（各自的 seq）', async () => {
  const be = backend({ markers: 2 })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    h.click(parts(h).link)
    await h.settle()
    h.click(parts(h).yes)
    await h.settle()
    assert.deepEqual(be.state.restoreBodies.map(b => b.seq), [30, 40], '两个 marker 各一次 POST')
    assert.ok(be.state.restoreBodies.every(b => b.discard === true))
    assert.ok(be.state.restoreBodies.every(b => typeof b.opId === 'string' && b.opId.length > 0), '丢弃请求必须带 opId')
    assert.equal(new Set(be.state.restoreBodies.map(b => b.opId)).size, 2, '不同 marker 的丢弃动作必须使用不同 opId')
  } finally {
    h.dispose()
  }
})
