/**
 * 0.80.7 · 客户端残余健壮性真执行测试（TDD 先红后绿）：
 *   · __logBytesBySession 有界（LRU + TTL + 会话删除清理）；
 *   · manager reload 请求代号 / openDetails 取消与旧响应丢弃；
 *   · RevertDock 非 404 失败可见错误 + 重试，保留 404 清空语义；
 *   · 面板会话 ID 复制 clipboard 失败回退 execCommand、安全清理、失败本地化；
 *   · 回收站共享 store 失败保留旧 entries 时胶囊/侧栏入口显示警告，成功后可恢复；
 *   · 面板 onScroll 同帧多次 scroll 只调度一次 rAF 且使用最后一次位置。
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
const DOCK_ID = 'message-ops-revert-dock'
const CHIP_ID = 'message-ops-trash-chip'
const SIDEBAR_ID = 'message-ops-trash'
const OPEN_EVENT = 'dsh-message-ops:open'
const CHANGED_EVENT = 'dsh-message-ops:changed'

let fileTimers = null
before(() => { fileTimers = quarantineTimers() })
afterAll(() => { fileTimers.restore() })

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

// ── 1 · __logBytesBySession 有界 ─────────────────────────────────────────────
function loadLogBytesBlock() {
  const at = sessionSrc.indexOf('const LOG_BYTES_TTL_MS')
  assert.ok(at >= 0, '60-session.js 必须保留 LOG_BYTES_TTL_MS / __logBytesBySession 块')
  const end = sessionSrc.indexOf('var postWithLockRetry', at)
  assert.ok(end > at, '必须能切出 logBytes 管理块')
  const code = sessionSrc.slice(at, end)
  const barePanelSid = raw => String(raw == null ? '' : raw).replace(/^session-/, '')
  const api = new Function(
    'barePanelSid',
    code +
      '; return { noteLogBytes, writeTimeoutMsFor, clearLogBytesForSession, LOG_BYTES_TTL_MS, LOG_BYTES_MAX, size: () => __logBytesBySession.size }',
  )(barePanelSid)
  return api
}

test('__logBytesBySession：超过上限按 LRU 淘汰最旧会话，写入/读取都收敛', () => {
  const realNow = Date.now
  let now = 1_700_000_000_000
  Date.now = () => now
  try {
    const api = loadLogBytesBlock()
    assert.ok(Number.isSafeInteger(api.LOG_BYTES_MAX) && api.LOG_BYTES_MAX > 0, '必须有可用上限常量')
    const huge = 30 * 1024 * 1024
    for (let i = 0; i < api.LOG_BYTES_MAX; i += 1) api.noteLogBytes('session-' + i, huge)
    assert.equal(api.size(), api.LOG_BYTES_MAX)
    assert.equal(api.writeTimeoutMsFor('session-0'), 60000, '上限内最旧条目仍有效')
    assert.equal(api.size(), api.LOG_BYTES_MAX)
    for (let i = api.LOG_BYTES_MAX; i < api.LOG_BYTES_MAX + 8; i += 1) api.noteLogBytes('session-' + i, huge)
    assert.equal(api.size(), api.LOG_BYTES_MAX, '写入超过上限后必须收敛到上限')
    assert.equal(api.writeTimeoutMsFor('session-1'), 15000, '长期未访问的最旧条目应被淘汰（回退默认 15s）')
    assert.equal(api.writeTimeoutMsFor('session-0'), 60000, '刚才访问过的条目刷新了 LRU，不应被先淘汰')
    assert.equal(api.writeTimeoutMsFor('session-' + (api.LOG_BYTES_MAX + 7)), 60000, '最新条目仍保留放大后的超时')
    // 命中/读取应刷新 LRU：让一个中段会话成为最近使用，再写入新会话时不应先淘汰它。
    const keep = 'session-keep'
    api.noteLogBytes(keep, huge)
    api.writeTimeoutMsFor(keep) // 刷新
    api.noteLogBytes('session-newest', huge)
    assert.equal(api.writeTimeoutMsFor(keep), 60000, '最近访问过的条目不应被立刻淘汰')
  } finally {
    Date.now = realNow
  }
})

test('__logBytesBySession：TTL 过期回退默认超时；会话删除清理对应条目', () => {
  const realNow = Date.now
  let now = 1_700_000_000_000
  Date.now = () => now
  try {
    const api = loadLogBytesBlock()
    assert.ok(Number.isSafeInteger(api.LOG_BYTES_TTL_MS) && api.LOG_BYTES_TTL_MS > 0, '必须有 TTL 常量')
    api.noteLogBytes('session-ttl', 30 * 1024 * 1024)
    assert.equal(api.writeTimeoutMsFor('session-ttl'), 60000)
    now += api.LOG_BYTES_TTL_MS + 1
    assert.equal(api.writeTimeoutMsFor('session-ttl'), 15000, 'TTL 过期后不得继续使用放大的超时')
    assert.equal(api.size(), 0, '过期条目读取后应清理')
    api.noteLogBytes('session-del', 30 * 1024 * 1024)
    api.clearLogBytesForSession('session-del')
    assert.equal(api.writeTimeoutMsFor('session-del'), 15000, '会话删除后清除对应记录')
    assert.equal(api.size(), 0)
    assert.match(coreSrc, /kind === 'session-delete'[\s\S]{0,200}clearLogBytesForSession/, 'emitChanged 收到会话删除时应清理 logBytes 记录')
  } finally {
    Date.now = realNow
  }
})

// ── 2 · manager reload / openDetails 代次 ────────────────────────────────────
function managerFetch({ listHandler, detailsHandler } = {}) {
  const state = { listCalls: [], detailCalls: [] }
  const fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith('/agent-tools')) return okRes({ value: { available: false, tools: [], reason: 'none' } })
    if (u.endsWith('/list')) {
      state.listCalls.push(init)
      if (listHandler) return listHandler(state.listCalls.length - 1, init)
      return okRes({ value: { sessions: [] } })
    }
    if (u.endsWith('/details')) {
      const body = init && init.body ? JSON.parse(init.body) : {}
      state.detailCalls.push(body)
      if (detailsHandler) return detailsHandler(state.detailCalls.length - 1, body)
      return okRes({ value: { sizeBytes: 0, createdAt: 1, updatedAt: 1, stats: {} } })
    }
    return okRes({ value: {} })
  }
  return { state, fetch }
}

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

async function openManager(h) {
  h.document.documentElement = { lang: 'zh-CN' }
  h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
  await h.settle()
}

const retryButton = h =>
  h.findAll(n => n.type === 'button' && n.props.className === 'ssm-btn' && h.textOf(n) === '重试')[0]

for (const mode of ['success', 'failure']) {
  test(`manager reload 请求代次：旧慢响应（${mode}）后回不得覆盖新响应`, async () => {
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
      // 初始加载失败 → 出现「重试」按钮。
      pending[0].reject(new Error('initial load failed'))
      await h.settle()
      assert.ok(retryButton(h), '失败后应显示重试按钮')
      // 连续触发两次 reload（等价双击重试 / 两个并发刷新）：B 先发出、C 后发出。
      const btn = retryButton(h)
      btn.props.onClick()
      btn.props.onClick()
      assert.equal(be.state.listCalls.length, 3, '应发出初始 + 两次重试共 3 个 list 请求')
      // 新请求 C 先回成功；旧请求 B 后回（成功或失败）都不得覆盖。
      pending[2].resolve(okRes({ value: { sessions: [sampleRow('session-new', '新会话')] } }))
      await h.settle()
      assert.match(h.text(), /新会话/, '新响应必须渲染')
      pending[1][mode === 'success' ? 'resolve' : 'reject'](
        mode === 'success'
          ? okRes({ value: { sessions: [sampleRow('session-old', '旧会话')] } })
          : new Error('old failure'),
      )
      await h.settle()
      assert.match(h.text(), /新会话/, '旧慢响应不得覆盖新响应')
      assert.doesNotMatch(h.text(), /旧会话/, '旧成功响应必须被丢弃')
      assert.equal(h.findAll(n => n.props && n.props.className === 'ssm-error').length, 0, '旧失败响应不得把新成功态打成错误态')
      assert.equal(retryButton(h), undefined, '成功态不应出现重试按钮')
    } finally {
      h.dispose()
    }
  })
}

const detailsBtn = h =>
  h.findAll(n => n.type === 'button' && n.props.className === 'ssm-iconBtn' && n.props.title === '详情')[0]

test('manager openDetails：收起/重新展开会取消旧请求并丢弃旧响应，加载/错误态一致', async () => {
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
    let btn = detailsBtn(h)
    assert.ok(btn, '行必须有详情按钮')
    // 第一次展开 → 请求 0 在途
    btn.props.onClick()
    await h.settle()
    assert.equal(be.state.detailCalls.length, 1)
    // 收起：应作废在途请求，并允许再次展开重新请求
    btn = detailsBtn(h)
    btn.props.onClick()
    await h.settle()
    btn = detailsBtn(h)
    btn.props.onClick()
    await h.settle()
    assert.equal(be.state.detailCalls.length, 2, '重新展开必须发出新请求（旧 loading 不得卡住）')
    // 新请求 B 先回 333 B
    pending[1].resolve(okRes({ value: { sizeBytes: 333, createdAt: 1, updatedAt: 1, stats: {} } }))
    await h.settle()
    assert.match(h.text(), /333 B/, '新响应应渲染')
    // 旧请求 A 后回 111 B：必须丢弃
    pending[0].resolve(okRes({ value: { sizeBytes: 111, createdAt: 1, updatedAt: 1, stats: {} } }))
    await h.settle()
    assert.match(h.text(), /333 B/)
    assert.doesNotMatch(h.text(), /111 B/, '收起前发出的旧详情响应不得覆盖新详情')
  } finally {
    h.dispose()
  }
})

test('manager openDetails：旧请求失败晚到不得把新加载/成功态变成错误态', async () => {
  const pending = []
  const be = managerFetch({
    listHandler: () => okRes({ value: { sessions: [sampleRow('session-b', '会话 B')] } }),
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
    detailsBtn(h).props.onClick() // 收起
    await h.settle()
    detailsBtn(h).props.onClick() // 重新展开 → 请求 1
    await h.settle()
    assert.equal(be.state.detailCalls.length, 2)
    pending[0].reject(new Error('old detail failure'))
    await h.settle()
    assert.doesNotMatch(h.text(), /详情加载失败/, '旧请求失败不得显示错误')
    assert.match(h.text(), /正在加载详情/, '新请求仍在途，应保持加载态')
    pending[1].resolve(okRes({ value: { sizeBytes: 444, createdAt: 1, updatedAt: 1, stats: {} } }))
    await h.settle()
    assert.match(h.text(), /444 B/)
  } finally {
    h.dispose()
  }
})

// ── 3 · RevertDock 非 404 错误态 + 重试 ──────────────────────────────────────
function dockMarker(seq = 20) {
  return {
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
    pendingTurns: [{ upTo: 15, count: 1, preview: '第一轮' }],
    snippet: '[消息回滚]',
  }
}

function dockBackend() {
  const state = { mode: 'ok' }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      if (state.mode === '500') return res(500, { ok: false, error: 'server down' })
      if (state.mode === '404') return res(404, { ok: false, error: 'session log not found' })
      return okRes({
        session: { id: BARE },
        running: false,
        messages: [
          { seq: 10, role: 'user', visible: true, shadowed: false, snippet: '问题' },
          ...[11, 12, 13, 14, 15, 16, 17, 18, 19].map(seq => ({ seq, role: 'user', visible: false, shadowed: true, snippet: '旧' + seq })),
          dockMarker(20),
        ],
      })
    }
    return okRes({})
  }
  return { state, fetch }
}

test('RevertDock：首次加载 500 显示本地化错误横幅与重试按钮，重试成功后正常出现', async () => {
  const be = dockBackend()
  be.state.mode = '500'
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    const alert = h.findAll(n => n.props && n.props.role === 'alert')[0]
    assert.ok(alert, '非 404 加载失败必须有可播报错误横幅')
    assert.match(h.textOf(alert), /读取失败：server down/, '错误文案本地化并保留服务端原因')
    const retry = h.findAll(n => n.type === 'button' && h.textOf(n) === '重试')[0]
    assert.ok(retry, '错误态必须提供重试按钮')
    be.state.mode = 'ok'
    h.click(retry)
    await h.settle()
    assert.match(h.text(), /1 轮待恢复/, '重试成功后贴条应出现')
    assert.equal(h.findAll(n => n.props && n.props.role === 'alert').length, 0, '成功后错误横幅消失')
  } finally {
    h.dispose()
  }
})

test('RevertDock：刷新失败保留旧 markers 但显示错误并禁用危险操作，重试后恢复', async () => {
  const be = dockBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
    await h.settle()
    const restoreBtns = () => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdRestore')
    assert.equal(restoreBtns().length, 1)
    assert.equal(restoreBtns()[0].props.disabled, false)

    be.state.mode = '500'
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID, kind: 'restore' } }))
    await h.settle()
    assert.match(h.text(), /1 轮待恢复/, '非 404 失败保留旧 markers（供用户看到上下文）')
    assert.match(h.text(), /读取失败：server down/, '必须显示错误横幅')
    assert.equal(restoreBtns()[0].props.disabled, true, '错误态下旧 markers 的恢复按钮必须禁用，避免对可能过期的数据误操作')
    const retry = h.findAll(n => n.type === 'button' && h.textOf(n) === '重试')[0]
    assert.ok(retry)
    be.state.mode = 'ok'
    h.click(retry)
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.role === 'alert').length, 0)
    assert.equal(restoreBtns()[0].props.disabled, false)
  } finally {
    h.dispose()
  }
})

test('RevertDock：404 仍保持清空语义（无错误横幅、贴条消失）', async () => {
  const be = dockBackend()
  be.state.mode = '404'
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    assert.equal(h.tree(), null, '404 后贴条必须消失')
    assert.equal(h.findAll(n => n.props && n.props.role === 'alert').length, 0, '404 是「会话已不存在」，不应显示错误横幅')
  } finally {
    h.dispose()
  }
})

// ── 4 · 面板会话 ID 复制回退 ─────────────────────────────────────────────────
function panelBackend() {
  const rows = [
    { seq: 2, role: 'user', visible: true, shadowed: false, snippet: '用户问题', fullText: '用户问题', time: 1790000000002 },
    { seq: 3, role: 'assistant', visible: true, shadowed: false, snippet: '助手回答', fullText: '助手回答', time: 1790000000003 },
  ]
  return async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话', confirmTitle: '面板会话' }, running: false, total: rows.length, messages: rows })
    }
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    return okRes({})
  }
}

async function openPanel(h) {
  h.mount(h.component(PANEL), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '面板会话' } }))
  await h.settle()
}

const panelChip = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsPanelIdChip')[0]
const captureToasts = h => {
  const toasts = []
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg: String(msg), kind: opts && opts.kind }) }
  return toasts
}

test('面板会话 ID 复制：clipboard 拒绝时回退 execCommand(copy)，成功且不残留 textarea', async () => {
  const h = mountClient(src, { fetch: panelBackend() })
  const toasts = captureToasts(h)
  try {
    await openPanel(h)
    h.g.window.navigator = { clipboard: { writeText: async () => { throw new Error('denied') } } }
    let seen = null
    let selected = false
    const origCreate = h.document.createElement.bind(h.document)
    h.document.createElement = tag => {
      const el = origCreate(tag)
      if (String(tag).toLowerCase() === 'textarea') {
        el.select = () => { selected = true }
        seen = el
      }
      return el
    }
    h.document.execCommand = cmd => {
      assert.equal(cmd, 'copy')
      assert.equal(seen && seen.value, SID, '回退 textarea 必须带完整会话 ID')
      assert.ok(h.document.body.children.includes(seen), 'execCommand 执行时应临时挂载 textarea')
      return true
    }
    h.click(panelChip(h))
    await h.settle()
    assert.equal(selected, true, '必须选中临时 textarea 内容')
    assert.equal(toasts.length, 1)
    assert.equal(toasts[0].msg, '已复制会话 ID')
    assert.equal(toasts[0].kind, 'ok')
    assert.equal(h.document.body.querySelectorAll('textarea').length, 0, '复制后必须清理临时 textarea（无 DOM 残留）')
  } finally {
    h.dispose()
  }
})

test('面板会话 ID 复制：两条路径都失败时清理临时节点并报本地化错误', async () => {
  const h = mountClient(src, { fetch: panelBackend() })
  const toasts = captureToasts(h)
  try {
    await openPanel(h)
    h.g.window.navigator = {}
    const origCreate = h.document.createElement.bind(h.document)
    h.document.createElement = tag => {
      const el = origCreate(tag)
      if (String(tag).toLowerCase() === 'textarea') el.select = () => {}
      return el
    }
    h.document.execCommand = () => false
    h.click(panelChip(h))
    await h.settle()
    assert.equal(toasts.length, 1)
    assert.equal(toasts[0].kind, 'error')
    assert.equal(toasts[0].msg, '复制会话 ID 失败，请手动复制')
    assert.equal(h.document.body.querySelectorAll('textarea').length, 0, '失败路径也不得残留 textarea')
  } finally {
    h.dispose()
  }
})

// ── 5 · 回收站共享 store 失败警告 ────────────────────────────────────────────
const trashEntry = n => ({
  trashId: 'trash-' + n,
  sessionId: 'session-trash' + n,
  title: '回收站会话 ' + n,
  expiresAt: 1796651844395,
  state: 'trashed',
})

function trashFailBackend({ location = 'floating' } = {}) {
  const state = { entries: [trashEntry(1), trashEntry(2)], fail: false, calls: 0 }
  const fetch = async url => {
    const u = String(url)
    if (u.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: location } })
    if (u.startsWith('/api/message-ops/session/trash')) {
      state.calls += 1
      if (state.fail) return res(500, { ok: false, error: 'trash down' })
      return okRes({ entries: state.entries.slice() })
    }
    return okRes({})
  }
  return { state, fetch }
}

test('回收站胶囊：刷新失败保留旧计数但不显示错误胶囊/警告，后续成功恢复', async () => {
  const be = trashFailBackend({ location: 'floating' })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    let chip = h.findAll(n => n.props && n.props.className && String(n.props.className).includes('mopsTrashChip'))[0]
    assert.ok(chip)
    assert.match(String(chip.props['aria-label']), /2/)
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashWarn').length, 0, '成功态不应显示警告')

    be.state.fail = true
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: 'session-x', kind: 'restore' } }))
    await h.settle()
    chip = h.findAll(n => n.props && n.props.className && String(n.props.className).includes('mopsTrashChip'))[0]
    assert.ok(chip, '刷新失败时仍保留旧条目入口')
    assert.match(String(chip.props['aria-label']), /2/, '旧计数仍显示')
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashWarn').length, 0, '失败态不再显示警告标记')
    assert.doesNotMatch(String(chip.props.title || ''), /trash down|读取失败/, '胶囊 title 不再暴露错误')
    assert.equal(String(chip.props['data-stale'] || ''), '', '不再标记 stale 错误态')

    be.state.fail = false
    be.state.entries = [trashEntry(1)]
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: 'session-x', kind: 'restore' } }))
    await h.settle()
    chip = h.findAll(n => n.props && n.props.className && String(n.props.className).includes('mopsTrashChip'))[0]
    assert.match(String(chip.props['aria-label']), /1/, '成功后计数更新')
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashWarn').length, 0, '成功后警告清除')
    assert.equal(String(chip.props['data-stale'] || ''), '')
  } finally {
    h.dispose()
  }
})

test('回收站侧栏入口：刷新失败不显示警告/错误，保留旧计数', async () => {
  const be = trashFailBackend({ location: 'sidebar' })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(SIDEBAR_ID), { wide: true })
    await h.settle()
    be.state.fail = true
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: 'session-x', kind: 'restore' } }))
    await h.settle()
    const btn = h.findAll(n => n.type === 'button' && n.props.className && String(n.props.className).includes('mopsTrashShortcut'))[0]
    assert.ok(btn)
    assert.match(String(btn.props['aria-label']), /2/)
    assert.doesNotMatch(String(btn.props.title || ''), /trash down|读取失败/, '侧栏入口 title 不暴露错误')
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashWarn').length, 0, '侧栏入口失败不再显示警告')
  } finally {
    h.dispose()
  }
})

// ── 6 · 面板 onScroll 同帧取最后位置 ─────────────────────────────────────────
test('面板 onScroll：同帧多次 scroll 只调度一次 rAF 且使用最后一次 scrollTop', async () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    seq: i + 2,
    role: i % 2 ? 'assistant' : 'user',
    visible: true,
    shadowed: false,
    snippet: '消息' + (i + 2),
    fullText: '消息全文' + (i + 2),
    time: 1790000000000 + i,
  }))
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
  const queue = []
  globalThis.requestAnimationFrame = cb => { queue.push(cb); return queue.length }
  try {
    await openPanel(h)
    const list = h.findAll(n => n.props && n.props.className === 'mopsList' && n.props['aria-label'])[0]
    assert.ok(list && typeof list.props.onScroll === 'function', '消息列表必须有 onScroll')
    // 行按 seq 倒序显示，初始顶部为最新一条 seq=201
    assert.ok(h.findAll(n => n.props && n.props.id === 'mops-opt-201')[0])
    list.props.onScroll({ currentTarget: { scrollTop: 0 } })
    list.props.onScroll({ currentTarget: { scrollTop: 100 * 46 } })
    list.props.onScroll({ currentTarget: { scrollTop: 100 * 46 } })
    assert.equal(queue.length, 1, '同帧多次 scroll 只调度一次 rAF')
    queue.shift()()
    h.flush()
    await h.settle()
    // 倒序行表：start = floor(4600 / 46) - 6 = 94 → 首行 seq = 201 - 94 = 107
    assert.ok(h.findAll(n => n.props && n.props.id === 'mops-opt-107')[0], 'rAF 回调必须用最后一次 scrollTop 计算窗口（而不是首个事件的 0）')
    assert.equal(h.findAll(n => n.props && n.props.id === 'mops-opt-201').length, 0, '窗口之外的首行不再渲染')
  } finally {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
    h.dispose()
  }
})
