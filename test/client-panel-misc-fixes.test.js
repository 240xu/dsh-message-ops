/**
 * 0.80.3 · 面板/贴条小项回归（真执行 + 源码形态）：
 *   · 复制会话 ID 必须 await/catch clipboard 失败，失败报本地化错误、不谎报成功；
 *   · 行 vnode props 不得重复 `title` 键；
 *   · 409 有限重查定时器的上限/引用清理，以及关面板时撤销待触发重查；
 *   · 贴条 restore / discard 与 /redo 的 /restore 改用 postWithLockRetry（503 重试）
 *     且每次动作带稳定 opId。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { captureTimers, quarantineTimers } from './_timers.js'

const src = readSource()
const panelSrc = readSource('../src/client/30-panel.js')
const BARE = '99999999-1111-4222-8333-444455556666'
const SID = 'session-' + BARE
const PANEL = 'message-ops-dialog'
const DOCK_ID = 'message-ops-revert-dock'
const OPEN_EVENT = 'dsh-message-ops:open'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const row = (seq, role, extra = {}) => ({
  seq,
  role,
  visible: true,
  shadowed: false,
  snippet: (role === 'user' ? '用户问题' : '助手回答') + seq,
  fullText: '全文' + seq,
  time: 1790000000000 + seq,
  ...extra,
})
const panelRows = () => [row(2, 'user'), row(3, 'assistant'), row(4, 'user'), row(5, 'assistant')]
const captureToasts = h => {
  const toasts = []
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg: String(msg), kind: opts && opts.kind }) }
  return toasts
}

function basicPanelBackend() {
  const fetch = async (url, init) => {
    const s = String(url)
    const method = (init && init.method) || 'GET'
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: '面板会话', confirmTitle: '面板会话' },
        running: false,
        total: 4,
        messages: panelRows(),
      })
    }
    if (s === '/api/message-ops/revert' && method === 'POST') return okRes({ shadowedSeqs: [4, 5] })
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    return okRes({})
  }
  return { fetch }
}

async function openPanel(h) {
  h.mount(h.component(PANEL), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '面板会话' } }))
  await h.settle()
}

const chip = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsPanelIdChip')[0]

test('复制会话 ID 成功：await clipboard.writeText 后 toast 成功', async () => {
  const timers = quarantineTimers()
  const be = basicPanelBackend()
  const h = mountClient(src, { fetch: be.fetch })
  const toasts = captureToasts(h)
  try {
    await openPanel(h)
    const writes = []
    h.g.window.navigator = {
      clipboard: {
        writeText: async text => {
          writes.push(text)
        },
      },
    }
    h.click(chip(h))
    await h.settle()
    assert.deepEqual(writes, [SID], '必须把完整会话 id 写入剪贴板')
    assert.equal(toasts.length, 1)
    assert.equal(toasts[0].msg, '已复制会话 ID')
    assert.equal(toasts[0].kind, 'ok')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('复制会话 ID 失败：clipboard 拒绝 / 不可用时报本地化错误，不谎报成功', async () => {
  const timers = quarantineTimers()
  const be = basicPanelBackend()
  const h = mountClient(src, { fetch: be.fetch })
  const toasts = captureToasts(h)
  try {
    await openPanel(h)
    h.g.window.navigator = {
      clipboard: {
        writeText: async () => {
          throw new Error('clipboard denied')
        },
      },
    }
    h.click(chip(h))
    await h.settle()
    assert.equal(toasts.length, 1, '失败也必须给反馈，不能静默')
    assert.equal(toasts[0].kind, 'error', '失败 Toast 必须是 error 级别')
    assert.equal(toasts[0].msg, '复制会话 ID 失败，请手动复制', '失败必须给本地化错误文案')
    assert.notEqual(toasts[0].msg, '已复制会话 ID', '不得谎报成功')

    // 剪贴板 API 不存在：同样明确失败
    toasts.length = 0
    h.g.window.navigator = {}
    h.click(chip(h))
    await h.settle()
    assert.equal(toasts.length, 1)
    assert.equal(toasts[0].kind, 'error')
    assert.equal(toasts[0].msg, '复制会话 ID 失败，请手动复制')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('消息行 vnode props 不得重复 title 键', () => {
  const at = panelSrc.indexOf('key: m.seq')
  assert.ok(at > 0, '必须能定位消息行 vnode 定义')
  const next = panelSrc.indexOf('React.createElement', at)
  assert.ok(next > at)
  const propsChunk = panelSrc.slice(at, next)
  const titleKeys = (propsChunk.match(/(?:^|[\s,{])title\s*:/g) || []).length
  assert.equal(titleKeys, 1, '同一 vnode props 对象里只能有一个 title 键（重复键会被后者覆盖）')
})

test('409 有限重查：重复调度不累积旧定时器，关面板撤销待触发重查', async () => {
  const clean = quarantineTimers()
  const capture = captureTimers({ minDelay: 950, maxDelay: 8200 })
  const state = { running: false, revertPosts: 0 }
  const rows = panelRows()
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: '面板会话', confirmTitle: '面板会话' },
        running: state.running,
        total: rows.length,
        messages: rows,
      })
    }
    if (s === '/api/message-ops/revert') {
      state.revertPosts += 1
      state.running = true
      return res(409, { ok: false, error: 'session is running; stop it first' })
    }
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  captureToasts(h)
  const pickAndRevert = async () => {
    const picked = h.findAll(n => n.props && n.props.id === 'mops-opt-2')[0]
    assert.ok(picked, '消息行 #2 必须已渲染')
    h.click(picked)
    await h.settle()
    const revert = h.findAll(n => n.type === 'button' && /回滚到此条/.test(h.textOf(n)))[0]
    assert.ok(revert)
    h.click(revert)
    await h.settle()
    const confirm = h.findAll(n => n.type === 'button' && /确认回滚/.test(h.textOf(n)))[0]
    assert.ok(confirm)
    h.click(confirm)
    await h.settle(20)
  }
  try {
    await openPanel(h)
    await pickAndRevert()
    assert.equal(state.revertPosts, 1)
    const delays = () => capture.live.map(e => e.delay).sort((a, b) => a - b)
    assert.deepEqual(delays(), [1000, 3000, 8000], '首次 409 必须排 1s/3s/8s 三次重查')

    // 退出确认层，让服务端在 1s 重查时报告已停止 → 面板解锁后再次触发 409
    const cancel = h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction' && h.textOf(n) === '取消')[0]
    assert.ok(cancel, '动作确认层必须有取消按钮')
    h.click(cancel)
    await h.settle()
    const oldTimers = capture.live.slice()
    const first = capture.live.find(e => e.delay === 1000)
    assert.ok(first, '应有 1s 重查定时器')
    state.running = false
    first.cleared = true
    first.fn()
    await h.settle(15)
    assert.match(h.text(), /用户问题2/, '服务端 running=false 后重查应把列表同步回可操作')

    // 第二次 409：重排定时器前必须清掉上一批未触发的 3s/8s（上限 3 个）
    await pickAndRevert()
    assert.equal(state.revertPosts, 2)
    assert.deepEqual(delays(), [1000, 3000, 8000], '重复调度后仍只允许 3 个待触发重查')
    assert.ok(
      oldTimers.filter(e => e.delay !== 1000).every(e => e.cleared === true),
      '上一批未触发的 3s/8s 定时器必须被清掉（不得累积）',
    )

    // 关闭面板：清理所有待触发重查
    const closeBtn = h.findAll(n => n.type === 'button' && n.props.className === 'mopsPanelClose')[0]
    assert.ok(closeBtn)
    h.click(closeBtn)
    await h.settle()
    assert.equal(capture.live.length, 0, '关闭面板后不得残留待触发的 running 重查定时器')
  } finally {
    h.dispose()
    capture.restore()
    clean.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// /restore / discard：postWithLockRetry（503 一次退避）+ 稳定 opId
// ═══════════════════════════════════════════════════════════════════════════
const markerRow = (seq, extra = {}) => ({
  seq,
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
  ...extra,
})
const dockRows = () => [
  row(10, 'user', { visible: true, shadowed: false, snippet: '旧0' }),
  ...Array.from({ length: 9 }, (_, i) => row(11 + i, 'user', { visible: false, shadowed: true, snippet: '旧' + (11 + i) })),
  markerRow(20),
]

function retryBackend({ restoreOk = { restoredCount: 1, skipped: 0 } } = {}) {
  const state = { restoreBodies: [], restoreCalls: 0, responses: [], discarded: false }
  state.responses = [
    () => res(503, { ok: false, error: 'another write operation is still running' }),
    () => okRes(restoreOk),
  ]
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE },
        running: false,
        messages: dockRows().map(m => (m.seq === 20 ? { ...m, restoreComplete: state.discarded === true } : m)),
      })
    }
    if (s === '/api/message-ops/restore') {
      const body = JSON.parse(init.body)
      state.restoreBodies.push(body)
      const idx = Math.min(state.restoreCalls, state.responses.length - 1)
      state.restoreCalls += 1
      if (idx === 1 && body.discard === true) state.discarded = true
      return state.responses[idx]()
    }
    return okRes({})
  }
  return { state, fetch }
}

test('贴条丢弃：503 一次退避重试且两次请求复用同一个 opId', async () => {
  const clean = quarantineTimers()
  const capture = captureTimers({ minDelay: 550, maxDelay: 620 })
  const be = retryBackend({ restoreOk: { discarded: true, restoredCount: 0, skipped: 0 } })
  const h = mountClient(src, { fetch: be.fetch })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdDiscardLink')[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdDanger')[0])
    await h.settle()
    assert.equal(be.state.restoreBodies.length, 1, '第一次请求返回 503，进入 600ms 退避')
    assert.equal(capture.live.length, 1, '503 后必须等待一次 600ms 退避重试')
    assert.equal(capture.live[0].delay, 600)
    await capture.flush()
    await h.settle()
    assert.equal(be.state.restoreBodies.length, 2, '退避后必须重试一次')
    assert.deepEqual(be.state.restoreBodies.map(b => ({ sessionId: b.sessionId, seq: b.seq, discard: b.discard })), [
      { sessionId: SID, seq: 20, discard: true },
      { sessionId: SID, seq: 20, discard: true },
    ])
    const ids = be.state.restoreBodies.map(b => b.opId)
    assert.ok(ids.every(id => typeof id === 'string' && id.length > 0), '重试请求必须带 opId')
    assert.equal(ids[0], ids[1], '重试必须复用同一个 opId（服务端幂等）')
    assert.equal(h.tree(), null, '重试成功后贴条消失')
    assert.ok(toasts.some(t => t.kind === 'ok' && /已丢弃/.test(t.msg)), '重试成功给出成功反馈')
  } finally {
    h.dispose()
    capture.restore()
    clean.restore()
  }
})

test('贴条按轮恢复：503 一次退避重试且复用同一 opId；带 upToSeq', async () => {
  const clean = quarantineTimers()
  const capture = captureTimers({ minDelay: 550, maxDelay: 620 })
  const be = retryBackend()
  const h = mountClient(src, { fetch: be.fetch })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdRestore')[0])
    await h.settle()
    assert.equal(be.state.restoreBodies.length, 1)
    assert.equal(capture.live.length, 1, '503 后必须进入 600ms 退避')
    await capture.flush()
    await h.settle()
    assert.equal(be.state.restoreBodies.length, 2, '退避后必须重试一次')
    for (const body of be.state.restoreBodies) {
      assert.equal(body.sessionId, SID)
      assert.equal(body.seq, 20)
      assert.equal(body.upToSeq, 15)
      assert.equal(typeof body.opId, 'string')
      assert.ok(body.opId.length > 0)
    }
    assert.equal(be.state.restoreBodies[0].opId, be.state.restoreBodies[1].opId, '重试复用同一 opId')
    assert.ok(toasts.some(t => t.kind === 'ok' && /恢复完成/.test(t.msg)), '重试成功后反馈恢复完成')
  } finally {
    h.dispose()
    capture.restore()
    clean.restore()
  }
})

test('/redo 的 /restore：503 一次退避重试且复用同一 opId', async () => {
  const clean = quarantineTimers()
  const capture = captureTimers({ minDelay: 550, maxDelay: 620 })
  const be = retryBackend()
  const sources = []
  const inputTriggers = {
    registerSource(source) {
      sources.push(source)
      return () => {}
    },
  }
  const h = mountClient(src, { fetch: be.fetch, services: { inputTriggers } })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    const source = sources[0]
    assert.ok(source, 'inputTriggers 就绪时必须注册斜杠 source')
    assert.equal(source.matchEnter(null, '/redo'), 'handled')
    await h.settle()
    assert.equal(be.state.restoreBodies.length, 1)
    assert.equal(capture.live.length, 1, '503 后必须进入 600ms 退避')
    await capture.flush()
    await h.settle()
    assert.equal(be.state.restoreBodies.length, 2, '退避后必须重试一次')
    const bodies = be.state.restoreBodies
    assert.deepEqual(bodies.map(b => ({ sessionId: b.sessionId, seq: b.seq })), [
      { sessionId: BARE, seq: 20 },
      { sessionId: BARE, seq: 20 },
    ])
    assert.ok(bodies.every(b => typeof b.opId === 'string' && b.opId.length > 0), '/redo 的 /restore 必须带 opId')
    assert.equal(bodies[0].opId, bodies[1].opId, '重试复用同一 opId')
    assert.ok(toasts.some(t => t.kind === 'ok' && /已恢复上一条被回滚的消息/.test(t.msg)), '重试成功给出成功反馈')
  } finally {
    h.dispose()
    capture.restore()
    clean.restore()
  }
})
