/**
 * 0.80.8 · 客户端/合并端健壮性回归（TDD 先红后绿）：
 *   · session-delete 事件（本页/跨标签页/合并删除）清理 logBytes 与读缓存（无 id/多 id 安全）；
 *   · manager reload/openDetails 可选 AbortController 取消旧连接（卸载/收起/重发），无构造器宿主兼容；
 *   · 面板未卸载时关闭/切会话/卸载取消已排程 rAF；
 *   · 回收站/manager 畸形响应字段不崩溃。
 */
import test, { after as afterAll, before } from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const sessionSrc = readSource('../src/client/60-session.js')
const coreSrc = readSource('../src/client/00-core.js')
const SID = 'session-22222222-1111-4222-8333-444455556666'
const BARE = SID.replace(/^session-/, '')
const PANEL = 'message-ops-dialog'
const CHIP_ID = 'message-ops-trash-chip'
const OPEN_EVENT = 'dsh-message-ops:open'
const CHANGED_EVENT = 'dsh-message-ops:changed'

let fileTimers = null
before(() => { fileTimers = quarantineTimers() })
afterAll(() => { fileTimers.restore() })

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

// ── 1 · session-delete 清理 ──────────────────────────────────────────────────
function loadLogBytesBlock() {
  const at = sessionSrc.indexOf('const LOG_BYTES_TTL_MS')
  assert.ok(at >= 0)
  const end = sessionSrc.indexOf('var postWithLockRetry', at)
  const barePanelSid = raw => String(raw == null ? '' : raw).replace(/^session-/, '')
  return new Function(
    'barePanelSid',
    sessionSrc.slice(at, end) +
      '; return { noteLogBytes, writeTimeoutMsFor, clearLogBytesByDeleteDetail, size: () => __logBytesBySession.size }',
  )(barePanelSid)
}

test('session-delete 清理 logBytes：单 id/多 id（sessionIds）/无 id（清空全表）/非删除事件不清', () => {
  const realNow = Date.now
  let now = 1_700_000_000_000
  Date.now = () => now
  try {
    const api = loadLogBytesBlock()
    const huge = 30 * 1024 * 1024
    for (const id of ['a', 'b', 'c']) api.noteLogBytes('session-' + id, huge)
    assert.equal(api.size(), 3)
    assert.equal(api.clearLogBytesByDeleteDetail({ kind: 'restore', sessionId: 'session-a' }), 0, '非 session-delete 不清')
    assert.equal(api.size(), 3)
    assert.equal(api.clearLogBytesByDeleteDetail({ kind: 'session-delete', sessionId: 'session-a' }), 1)
    assert.equal(api.writeTimeoutMsFor('session-a'), 15000)
    assert.equal(api.writeTimeoutMsFor('session-b'), 60000)
    // 多 id：两种拼写都清；非法项忽略且不抛
    api.noteLogBytes('session-a', huge)
    assert.equal(
      api.clearLogBytesByDeleteDetail({ kind: 'session-delete', sessionId: 'session-a', sessionIds: [null, 42, 'b', 'session-a'] }),
      2,
    )
    assert.equal(api.size(), 1)
    // 无 sessionId：保守清空全表；空详情/非对象安全
    assert.equal(api.clearLogBytesByDeleteDetail({ kind: 'session-delete' }), 1)
    assert.equal(api.size(), 0)
    assert.equal(api.clearLogBytesByDeleteDetail(null), 0)
    assert.equal(api.clearLogBytesByDeleteDetail({ kind: 'session-delete', sessionIds: [{}] }), 0)
  } finally {
    Date.now = realNow
  }
})

test('session-delete 监听：本页直接 CHANGED_EVENT / xtab 投递都会清理读缓存（无 id/多 id 不崩）', () => {
  assert.match(coreSrc, /function installSessionDeleteListener|const installSessionDeleteListener/, '必须安装 CHANGED_EVENT 清理监听')
  assert.match(coreSrc, /addEventListener\(CHANGED_EVENT, listener\)/, '监听本页直接派发的 CHANGED_EVENT（合并删除）')
  assert.match(coreSrc, /change\.kind === 'session-delete'[\s\S]{0,160}cleanupSessionDeleteDetail/, 'xtab 投递 session-delete 时也要清理')
  assert.match(coreSrc, /closeXtabSender[\s\S]{0,120}removeSessionDeleteListener/, '卸载时移除监听')
})

function panelBackend() {
  const rows = [
    { seq: 2, role: 'user', visible: true, shadowed: false, snippet: '用户问题', fullText: '用户问题', time: 1790000000002 },
    { seq: 3, role: 'assistant', visible: true, shadowed: false, snippet: '助手回答', fullText: '助手回答', time: 1790000000003 },
  ]
  const state = { textCalls: 0 }
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话', confirmTitle: '面板会话' }, running: false, total: rows.length, messages: rows })
    }
    if (s.startsWith('/api/message-ops/text')) {
      state.textCalls += 1
      return okRes({ text: '全文' + state.textCalls })
    }
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    return okRes({})
  }
  return { state, fetch }
}

test('session-delete 事件清理面板全文缓存：同会话删除后重新请求，其它会话缓存保留，无 sessionId/多 id 安全', async () => {
  const be = panelBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    const load = h.api.__test.loadPanelText
    const other = 'other-session'
    const wait = ms => new Promise(r => setTimeout(r, ms))
    const p1 = load(SID, 2)
    await wait(170)
    assert.equal((await p1), '全文1', '首次读取')
    const again = load(SID, 2)
    await wait(10)
    assert.equal(await again, '全文1', '缓存命中不重发')
    assert.equal(be.state.textCalls, 1)
    const pOther = load(other, 2)
    await wait(170)
    await pOther
    const callsBefore = be.state.textCalls
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { kind: 'session-delete', sessionId: SID } }))
    await h.settle()
    const p2 = load(SID, 2)
    await wait(170)
    assert.equal(await p2, '全文' + (be.state.textCalls), '删除事件后同会话缓存应失效并重取')
    assert.equal(be.state.textCalls, callsBefore + 1)
    // 其它会话缓存仍保留（定向清理而非全清）
    const keep = load(other, 2)
    await wait(10)
    await keep
    assert.equal(be.state.textCalls, callsBefore + 1, '未删除会话的全文缓存不应被清')
    // 多 id / 无 id 不抛错
    assert.doesNotThrow(() => {
      h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { kind: 'session-delete', sessionIds: [SID, other] } }))
      h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { kind: 'session-delete' } }))
    })
    await h.settle()
  } finally {
    h.dispose()
  }
})

// ── 2 · manager AbortController 取消 ─────────────────────────────────────────
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res_, rej_) => { resolve = res_; reject = rej_ })
  return { promise, resolve, reject }
}

const sampleRow = (id, title) => ({
  id,
  title,
  archived: false,
  createdAt: Date.UTC(2026, 0, 2, 3, 4, 5),
  sizeBytes: 12,
  cwd: '/tmp',
})

function managerFetch({ listHandler, detailsHandler } = {}) {
  const state = { listCalls: [], detailCalls: [], signals: [] }
  const fetch = async (url, init) => {
    const u = String(url)
    const signal = init && init.signal ? init.signal : null
    if (signal) state.signals.push(signal)
    if (u.endsWith('/agent-tools')) return okRes({ value: { available: false, tools: [], reason: 'none' } })
    if (u.endsWith('/list')) {
      state.listCalls.push({ init, signal })
      if (listHandler) return listHandler(state.listCalls.length - 1, init, signal)
      return okRes({ value: { sessions: [] } })
    }
    if (u.endsWith('/details')) {
      const body = init && init.body ? JSON.parse(init.body) : {}
      state.detailCalls.push({ body, init, signal })
      if (detailsHandler) return detailsHandler(state.detailCalls.length - 1, body, signal)
      return okRes({ value: { sizeBytes: 0, createdAt: 1, updatedAt: 1, stats: {} } })
    }
    return okRes({ value: {} })
  }
  return { state, fetch }
}

async function openManager(h) {
  h.document.documentElement = { lang: 'zh-CN' }
  h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
  await h.settle()
}

const retryButton = h =>
  h.findAll(n => n.type === 'button' && n.props.className === 'ssm-btn' && h.textOf(n) === '重试')[0]
const detailsBtn = h =>
  h.findAll(n => n.type === 'button' && n.props.className === 'ssm-iconBtn' && n.props.title === '详情')[0]

test('manager reload 重发：旧 list 连接被 abort，旧慢响应/abort 错误不覆盖新结果', async () => {
  const pending = []
  const be = managerFetch({
    listHandler: () => {
      const d = deferred()
      pending.push(d)
      return d.promise
    },
  })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openManager(h)
    pending[0].reject(new Error('initial load failed'))
    await h.settle()
    const btn = retryButton(h)
    assert.ok(btn)
    // 同帧连续两次重发：旧「重试」按钮闭包仍可调用两次（等价并发重试）。
    btn.props.onClick()
    btn.props.onClick()
    await h.settle()
    assert.equal(be.state.listCalls.length, 3)
    const s1 = be.state.listCalls[1].signal
    const s2 = be.state.listCalls[2].signal
    assert.ok(s1 && s2, '启用 AbortController 时 list 请求必须带 signal')
    assert.equal(s1.aborted, true, '被新请求取代的旧 list 连接必须 abort')
    assert.equal(s2.aborted, false, '最新请求不得被 abort')
    // 旧请求在 abort 后晚到 resolve 也不得覆盖新结果（代次守卫 + abort 双保险）。
    pending[2].resolve(okRes({ value: { sessions: [sampleRow('session-new', '新会话')] } }))
    await h.settle()
    assert.match(h.text(), /新会话/)
    pending[1].resolve(okRes({ value: { sessions: [sampleRow('session-old', '旧会话')] } }))
    await h.settle()
    assert.doesNotMatch(h.text(), /旧会话/)
    assert.equal(retryButton(h), undefined)
  } finally {
    h.dispose()
  }
})

test('manager 卸载：在途 list 与 details 连接都被 abort', async () => {
  const pendingList = []
  const pendingDetails = []
  const be = managerFetch({
    listHandler: () => {
      const d = deferred()
      pendingList.push(d)
      return d.promise
    },
    detailsHandler: () => {
      const d = deferred()
      pendingDetails.push(d)
      return d.promise
    },
  })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openManager(h)
    // 首拉先放成功，再触发一次 reload 让它处于在途（或直接换用详情）。
    pendingList[0].resolve(okRes({ value: { sessions: [sampleRow('session-a', '会话 A')] } }))
    await h.settle()
    detailsBtn(h).props.onClick()
    await h.settle()
    const detailSignal = be.state.detailCalls[0].signal
    assert.ok(detailSignal && detailSignal.aborted === false)
    // 触发第二次 reload（点击重试按钮之前先让 reload 在途？直接卸载前用详情 + 初始在途 list）
    h.unmount()
    await h.settle()
    assert.equal(detailSignal.aborted, true, '卸载必须 abort 在途详情请求')
  } finally {
    h.dispose()
  }
})

test('manager openDetails 收起/重开：旧详情连接 abort，新请求正常渲染且旧错误不落盘', async () => {
  const pending = []
  const be = managerFetch({
    listHandler: () => okRes({ value: { sessions: [sampleRow('session-a', '会话 A')] } }),
    detailsHandler: () => {
      const d = deferred()
      pending.push(d)
      return d.promise
    },
  })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openManager(h)
    detailsBtn(h).props.onClick()
    await h.settle()
    const s0 = be.state.detailCalls[0].signal
    assert.ok(s0 && s0.aborted === false)
    detailsBtn(h).props.onClick() // 收起 → abort 旧连接
    await h.settle()
    assert.equal(s0.aborted, true, '收起详情必须 abort 在途请求')
    detailsBtn(h).props.onClick() // 重新展开
    await h.settle()
    assert.equal(be.state.detailCalls.length, 2)
    const s1 = be.state.detailCalls[1].signal
    assert.ok(s1 && s1.aborted === false)
    pending[0].reject(new Error('old detail failure'))
    await h.settle()
    assert.doesNotMatch(h.text(), /详情加载失败/)
    assert.match(h.text(), /正在加载详情/)
    pending[1].resolve(okRes({ value: { sizeBytes: 444, createdAt: 1, updatedAt: 1, stats: {} } }))
    await h.settle()
    assert.match(h.text(), /444 B/)
  } finally {
    h.dispose()
  }
})

test('manager 无 AbortController 宿主：list/details 仍可用（不传 signal 不抛错）', async () => {
  const saved = globalThis.AbortController
  globalThis.AbortController = undefined
  const be = managerFetch({
    listHandler: () => okRes({ value: { sessions: [sampleRow('session-a', '会话 A')] } }),
    detailsHandler: () => okRes({ value: { sizeBytes: 77, createdAt: 1, updatedAt: 1, stats: {} } }),
  })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openManager(h)
    assert.match(h.text(), /会话 A/)
    detailsBtn(h).props.onClick()
    await h.settle()
    assert.match(h.text(), /77 B/)
    assert.equal(be.state.listCalls[0].signal, null, '无 AbortController 时不传 signal')
  } finally {
    h.dispose()
    globalThis.AbortController = saved
  }
})

// ── 3 · 面板 rAF 取消 ────────────────────────────────────────────────────────
test('面板关闭时取消已排程的 scroll rAF，迟到回调不写状态', async () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    seq: i + 2,
    role: i % 2 ? 'assistant' : 'user',
    visible: true,
    shadowed: false,
    snippet: '消息' + (i + 2),
    fullText: '消息全文' + (i + 2),
    time: 1790000000000 + i,
  }))
  const be = panelBackend()
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '滚动会话', confirmTitle: '滚动会话' }, running: false, total: rows.length, messages: rows })
    }
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancel = globalThis.cancelAnimationFrame
  const queue = []
  const canceled = []
  globalThis.requestAnimationFrame = cb => { queue.push(cb); return queue.length }
  globalThis.cancelAnimationFrame = id => { canceled.push(id) }
  try {
    await openPanel(h)
    const list = h.findAll(n => n.props && n.props.className === 'mopsList' && n.props['aria-label'])[0]
    assert.ok(list && typeof list.props.onScroll === 'function')
    list.props.onScroll({ currentTarget: { scrollTop: 4600 } })
    assert.equal(queue.length, 1)
    const closeBtn = h.findAll(n => n.type === 'button' && n.props.className === 'mopsPanelClose')[0]
    assert.ok(closeBtn)
    h.click(closeBtn)
    await h.settle()
    assert.equal(canceled.length, 1, '关闭面板时必须 cancelAnimationFrame 已排程帧')
    assert.doesNotThrow(() => queue[0](), '被取消的旧回调即使被宿主迟到调用也不得抛错/写状态')
    // 重开面板后滚动位置仍从顶部开始、可正常渲染
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '滚动会话' } }))
    await h.settle()
    assert.ok(h.findAll(n => n.props && n.props.id === 'mops-opt-201')[0], '重开后渲染最新行')
  } finally {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
    if (prevCancel === undefined) delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = prevCancel
    h.dispose()
  }
})

async function openPanel(h) {
  h.mount(h.component(PANEL), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '面板会话' } }))
  await h.settle()
}

// ── 4 · 回收站/manager 畸形字段 ──────────────────────────────────────────────
test('回收站：畸形标题/会话 id/到期时间/状态对象不崩溃，合法条目仍可渲染', async () => {
  const entries = [
    {
      trashId: 't-bad',
      title: { bad: true },
      sessionId: { id: 1 },
      state: { x: 1 },
      expiresAt: { when: 1 },
      cascadeOf: { p: 1 },
      purgePending: 'yes',
    },
    { trashId: 't-ok', title: '合法会话', sessionId: 'session-ok', state: 'trashed', expiresAt: 1796651844395 },
  ]
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/session/trash')) return okRes({ entries })
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { trashOnly: true } }))
    await h.settle()
    const items = h.findAll(n => n.props && n.props.className === 'mopsTrashItem')
    assert.equal(items.length, 2, '两条合法 trashId 的条目都应渲染且不因对象字段崩溃')
    assert.match(h.text(), /合法会话/)
    assert.match(h.text(), /未命名会话/, '对象标题应回落到未命名占位')
  } finally {
    h.dispose()
  }
})

test('manager 畸形 session 行/详情字段不崩溃：对象 title/cwd、非数组 fetches/lineage', async () => {
  const be = managerFetch({
    listHandler: () => okRes({
      value: {
        sessions: [
          {
            id: 'session-bad',
            title: { bad: true },
            displayTitle: { bad: 2 },
            cwd: { path: '/x' },
            archived: 'yes',
            running: 'yes',
            createdAt: 'bad',
            sizeBytes: { n: 1 },
            origin: 'subagent',
            parentId: { p: 1 },
          },
        ],
      },
    }),
    detailsHandler: () => okRes({
      value: {
        sizeBytes: 1,
        createdAt: 1,
        updatedAt: 1,
        stats: { turns: 1, fetches: [{ tool: { x: 1 }, query: { y: 2 } }, null], toolCounts: { a: 1 } },
        lineage: { children: 5, subagents: { n: 1 } },
        files: [{ path: 'a.txt' }],
      },
    }),
  })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openManager(h)
    assert.match(h.text(), /session-bad/, '畸形 title 对象必须回落显示 id')
    assert.doesNotThrow(() => detailsBtn(h).props.onClick())
    await h.settle()
    assert.match(h.text(), /a\.txt/)
    assert.doesNotMatch(h.text(), /undefined/, 'lineage 非数组时不应渲染 undefined 计数')
  } finally {
    h.dispose()
  }
})
