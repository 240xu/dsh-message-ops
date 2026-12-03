/**
 * 0.66.0 · 「先 stage、后提交」的面板交互（opencode 级回撤）。
 *
 * 用户点回撤时只发 `POST /stage`（服务端写一个元数据文件，~1ms），界面**立刻**
 * 隐藏行并显示「已回撤 N 条 · 尚未写入日志」横幅；真正的日志写只在
 * 「立即提交」/ 发消息前（`agent/pre-step`）/ 自动提交定时器 三种时机发生。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const BARE = '22222222-3333-4444-8555-999999999999'
const SID = 'session-' + BARE
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const row = (seq, role) => ({ seq, role, visible: true, shadowed: false, snippet: (role === 'user' ? '问' : '答') + seq, fullText: '全文' + seq })

function backend() {
  const state = { posts: [], stage: null }
  const fetch = async (url, init) => {
    const s = String(url)
    const method = (init && init.method) || 'GET'
    if (s.startsWith('/api/message-ops/messages')) {
      return res(200, {
        ok: true,
        stageSupported: true,
        stage: state.stage,
        session: { id: BARE, title: '面板会话', confirmTitle: '面板会话' },
        running: false,
        total: 4,
        visibleCount: 4,
        shadowedCount: 0,
        messages: [row(2, 'user'), row(3, 'assistant'), row(4, 'user'), row(5, 'assistant')],
      })
    }
    if (s === '/api/message-ops/stage/state') return res(200, { ok: true, stage: state.stage })
    if (s === '/api/message-ops/stage' && method === 'POST') {
      const body = JSON.parse(init.body)
      state.posts.push({ url: s, body })
      state.stage = { kind: body.kind, seq: body.seq, upToSeq: null, createdAt: 1, commitAt: 2, expiresAt: 3 }
      return res(200, { ok: true, stage: state.stage })
    }
    if (s === '/api/message-ops/stage/commit') {
      state.posts.push({ url: s, body: JSON.parse(init.body) })
      state.stage = null
      return res(200, { ok: true, staged: true, shadowedSeqs: [4, 5], cursor: 77 })
    }
    if (s === '/api/message-ops/stage/cancel') {
      state.posts.push({ url: s, body: JSON.parse(init.body) })
      state.stage = null
      return res(200, { ok: true, cancelled: true })
    }
    return res(200, { ok: true })
  }
  return { state, fetch }
}

async function openPanel(h) {
  h.mount(h.component(PANEL), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '面板会话' } }))
  await h.settle()
}

async function stageRevert(h) {
  h.click(h.findAll(n => n.props && n.props.id === 'mops-opt-4')[0])
  await h.settle()
  h.click(h.findAll(n => n.type === 'button' && /回滚到此条/.test(h.textOf(n)))[0])
  await h.settle()
  h.click(h.findAll(n => n.type === 'button' && /确认回滚/.test(h.textOf(n)))[0])
  await h.settle()
}

test('点回撤：只发 /stage（不发 /revert），行立刻隐藏并出现待提交横幅', async () => {
  const timers = quarantineTimers()
  const be = backend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openPanel(h)
    await stageRevert(h)
    assert.equal(be.state.posts.length, 1, '只发一次请求')
    assert.equal(be.state.posts[0].url, '/api/message-ops/stage', '必须走 stage（不是直接写）')
    assert.deepEqual(be.state.posts[0].body, { sessionId: SID, kind: 'revert', seq: 4 })
    assert.match(h.text(), /尚未写入日志/, '必须提示「还没写进日志」')
    assert.doesNotMatch(h.text(), /答5/, '目标及之后的行必须立刻隐藏')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('撤销：POST /stage/cancel，行恢复可见，横幅消失', async () => {
  const timers = quarantineTimers()
  const be = backend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openPanel(h)
    await stageRevert(h)
    const cancel = h.findAll(n => n.type === 'button' && /撤销/.test(h.textOf(n)))[0]
    assert.ok(cancel, '待提交横幅必须有撤销按钮')
    h.click(cancel)
    await h.settle()
    const last = be.state.posts[be.state.posts.length - 1]
    assert.equal(last.url, '/api/message-ops/stage/cancel')
    assert.doesNotMatch(h.text(), /尚未写入日志/, '撤销后横幅消失')
    assert.match(h.text(), /答5/, '撤销后行必须重新可见（日志未被改动）')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('提交：POST /stage/commit，按服务端精确集合落定，横幅换成已提交', async () => {
  const timers = quarantineTimers()
  const be = backend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openPanel(h)
    await stageRevert(h)
    const commit = h.findAll(n => n.type === 'button' && /立即提交/.test(h.textOf(n)))[0]
    assert.ok(commit, '待提交横幅必须有提交按钮')
    h.click(commit)
    await h.settle()
    const last = be.state.posts[be.state.posts.length - 1]
    assert.equal(last.url, '/api/message-ops/stage/commit')
    assert.match(h.text(), /已提交/, '提交后必须有成功反馈')
    assert.doesNotMatch(h.text(), /尚未写入日志/)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('真实服务端载荷：行上已带 staged（但 shadowed:false）也必须被隐藏', async () => {
  const timers = quarantineTimers()
  // 模拟 0.66 服务端：stage 存在时行带 `staged:true`，但**不设** shadowed。
  const stagedRows = [
    { seq: 2, role: 'user', visible: true, shadowed: false, snippet: '问2', fullText: '问2' },
    { seq: 3, role: 'assistant', visible: true, shadowed: false, snippet: '答3' },
    { seq: 4, role: 'user', visible: true, shadowed: false, snippet: '问4', fullText: '问4', staged: true },
    { seq: 5, role: 'assistant', visible: true, shadowed: false, snippet: '答5', staged: true },
  ]
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return res(200, {
        ok: true,
        stageSupported: true,
        stage: { kind: 'revert', seq: 4, upToSeq: null, createdAt: 1, commitAt: 2, expiresAt: 3 },
        session: { id: BARE, title: '面板会话', confirmTitle: '面板会话' },
        running: false,
        total: 4,
        visibleCount: 4,
        shadowedCount: 0,
        messages: stagedRows,
      })
    }
    if (s.startsWith('/api/message-ops/stage/state')) return res(200, { ok: true, stage: { kind: 'revert', seq: 4 } })
    return res(200, { ok: true })
  }
  const h = mountClient(src, { fetch })
  try {
    await openPanel(h)
    assert.match(h.text(), /问2/, '目标之前的行必须可见')
    assert.doesNotMatch(h.text(), /问4/, '带 staged 标记的行必须按截断语义隐藏')
    assert.doesNotMatch(h.text(), /答5/)
    assert.match(h.text(), /尚未写入日志/, '必须显示待提交横幅')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('F7：迟到的 /stage/state（stage:null）不得擦掉本地刚建立的横幅', async () => {
  const timers = quarantineTimers()
  const state = { postCalls: [] }
  let releaseProbe
  const probeGate = new Promise(r => { releaseProbe = r })
  const fetch = async (url, init) => {
    const s = String(url)
    const method = (init && init.method) || 'GET'
    if (s.startsWith('/api/message-ops/messages')) {
      return res(200, {
        ok: true,
        stageSupported: true,
        stage: null,
        session: { id: BARE, title: '面板会话', confirmTitle: '面板会话' },
        running: false,
        total: 4,
        visibleCount: 4,
        shadowedCount: 0,
        messages: [row(2, 'user'), row(3, 'assistant'), row(4, 'user'), row(5, 'assistant')],
      })
    }
    if (s.startsWith('/api/message-ops/stage/state')) {
      await probeGate // 故意迟到：等用户已经点了回撤再返回「没有 stage」
      return res(200, { ok: true, stage: null })
    }
    if (s === '/api/message-ops/stage' && method === 'POST') {
      state.postCalls.push(JSON.parse(init.body))
      return res(200, { ok: true, stage: { kind: 'revert', seq: 4 } })
    }
    return res(200, { ok: true })
  }
  const h = mountClient(src, { fetch })
  try {
    await openPanel(h)
    // 探测还挂着 → 用户登记回撤 → 横幅出现
    h.click(h.findAll(n => n.props && n.props.id === 'mops-opt-4')[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && /回滚到此条/.test(h.textOf(n)))[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && /确认回滚/.test(h.textOf(n)))[0])
    await h.settle()
    assert.match(h.text(), /尚未写入日志/, '登记后必须出现待提交横幅')
    releaseProbe()
    await h.settle()
    await h.settle()
    assert.match(h.text(), /尚未写入日志/, '迟到的「没有 stage」响应不得擦掉横幅')
    assert.equal(state.postCalls.length, 1)
  } finally {
    releaseProbe()
    h.dispose()
    timers.restore()
  }
})

test('F12：提交返回 404（已提交/已被撤销）→ 当已收尾，不再报错、横幅清除', async () => {
  const timers = quarantineTimers()
  const fetch = async (url, init) => {
    const s = String(url)
    const method = (init && init.method) || 'GET'
    if (s.startsWith('/api/message-ops/messages')) {
      return res(200, {
        ok: true,
        stageSupported: true,
        stage: null,
        session: { id: BARE, title: '面板会话', confirmTitle: '面板会话' },
        running: false,
        total: 4,
        visibleCount: 4,
        shadowedCount: 0,
        messages: [row(2, 'user'), row(3, 'assistant'), row(4, 'user'), row(5, 'assistant')],
      })
    }
    if (s.startsWith('/api/message-ops/stage/state')) return res(200, { ok: true, stage: null })
    if (s === '/api/message-ops/stage' && method === 'POST') return res(200, { ok: true, stage: { kind: 'revert', seq: 4 } })
    if (s === '/api/message-ops/stage/commit') return res(404, { ok: false, error: 'no staged action for this session' })
    return res(200, { ok: true })
  }
  const h = mountClient(src, { fetch })
  try {
    await openPanel(h)
    h.click(h.findAll(n => n.props && n.props.id === 'mops-opt-4')[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && /回滚到此条/.test(h.textOf(n)))[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && /确认回滚/.test(h.textOf(n)))[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && /立即提交/.test(h.textOf(n)))[0])
    await h.settle()
    assert.match(h.text(), /已不存在/, '404 必须如实说明「已不存在」，而不是错误')
    assert.doesNotMatch(h.text(), /尚未写入日志/, '横幅必须清除')
  } finally {
    h.dispose()
    timers.restore()
  }
})
