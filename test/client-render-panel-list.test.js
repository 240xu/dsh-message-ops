/**
 * 0.39.0：操作面板的搜索 / Tab 隔离 / 回收站 / 全文详情（真执行）。
 *
 * 已有 client-render-panel.test.js 覆盖消息列表与回收站加载、加载失败重试；
 * 本文件补：
 *   · 搜索框：200ms 尾随防抖（连打只发最后一次）、URL 契约（sessionId/q/role/limit）、
 *     aria-busy、空结果与失败文案
 *   · Tab 切换后两个面板的数据互不串（messages / trash 各自的请求与可见行）
 *   · 回收站：永久删除的二次确认、恢复会撤防永久删除、请求体与 toast
 *   · 选中行 → GET /text 拉全文：loading 文案、URL 契约、同 seq 缓存（零重复请求）、
 *     失败时回退 snippet 并显式标注「这不是全文」
 *   · 0.46.0 写操作作废在途 /text（emitChanged 清缓存）：不得误报「读取失败」；
 *     超时单独给超时文案；只有真失败才走 snippetOnly 警示
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const BARE = '33333333-4444-4555-8666-777777777777'
const SID = 'session-' + BARE
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'
const SEARCH_DEBOUNCE_MS = 200
const TEXT_DEBOUNCE_MS = 150

function res(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}
const okRes = body => res(200, { ok: true, ...body })

function captureToasts(h) {
  const toasts = []
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg: String(msg), kind: opts && opts.kind }) }
  return toasts
}

function openPanel(h, detail = {}) {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '面板会话', ...detail } }))
}

/** 等一段真实时间让防抖计时器触发，并把状态刷进 vnode 树。 */
async function after(h, ms) {
  await new Promise(r => setTimeout(r, ms))
  await h.settle()
}

const userRow = (seq, extra = {}) => ({ seq, role: 'user', visible: true, shadowed: false, snippet: '用户问题' + seq, fullText: '用户全文' + seq, ...extra })
const assistantRow = (seq, extra = {}) => ({ seq, role: 'assistant', visible: true, shadowed: false, snippet: '助手回答' + seq, ...extra })

const searchInput = h => h.findAll(n => n.type === 'input' && n.props.className === 'mopsSearch')[0]
const messagesList = h => h.findAll(n => n.props && n.props.className === 'mopsList' && n.props['aria-label'])[0]
const detailText = h => h.findAll(n => n.props && n.props.className === 'mopsDetailText')[0]
const pickRow = (h, seq) => {
  const node = h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
  assert.ok(node, '消息行 #' + seq + ' 必须已渲染')
  h.click(node)
  h.flush()
}
const searchCalls = h => h.fetchCalls.filter(c => c.url.startsWith('/api/message-ops/search'))
const textCalls = h => h.fetchCalls.filter(c => c.url.startsWith('/api/message-ops/text'))
const urlParams = url => new URL('http://x' + url).searchParams
const detailNotes = h => h.findAll(n => n.props && n.props.className === 'mopsDetailNote')
const actionButton = (h, className, re) =>
  h.findAll(n => n.type === 'button' && n.props.className === className && re.test(h.textOf(n)))[0]

/** 真执行一次回滚写操作：面板确认层 → POST /revert → emitChanged 清空全文缓存。 */
async function revertWrite(h) {
  h.click(actionButton(h, 'mopsAction primary', /回滚到此条/))
  h.click(actionButton(h, 'mopsAction danger', /确认回滚/))
  await h.settle()
}

/**
 * /text 请求受测试控制（先挂起，由用例手动结算），并接受真实回滚 POST：
 * 复现「防抖窗口内 / 请求在途时发生写操作，emitChanged 清空全文缓存」这条 P3-1 路径。
 */
function writeBackend(messages) {
  const waiters = []
  const posts = []
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话' }, running: false, messages })
    }
    if (s.startsWith('/api/message-ops/text')) return new Promise((resolve, reject) => waiters.push({ url: s, resolve, reject }))
    if (s === '/api/message-ops/revert') {
      posts.push(JSON.parse(init.body))
      return okRes({})
    }
    return okRes({})
  }
  return { fetch, waiters, posts }
}

/** /text 永远挂起，但保留 abort 语义（注入短读超时后由 fetchWithTimeout 中止）。 */
function hangingTextBackend(messages) {
  const fetch = (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return Promise.resolve(okRes({ session: { id: BARE, title: '面板会话' }, running: false, messages }))
    }
    if (s.startsWith('/api/message-ops/text')) {
      return new Promise((resolve, reject) => {
        const signal = init && init.signal
        if (signal) signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      })
    }
    return Promise.resolve(okRes({}))
  }
  return { fetch }
}

function searchBackend(spec) {
  const state = { results: spec.results || [], status: 200 }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) return okRes({ session: { id: BARE, title: '面板会话' }, running: false, messages: spec.messages })
    if (String(url).startsWith('/api/message-ops/search')) {
      if (state.status !== 200) return res(state.status, { ok: false, error: 'search boom' })
      return okRes({ results: state.results })
    }
    return okRes({})
  }
  return { state, fetch }
}

test('搜索：200ms 尾随防抖只发最后一次；URL 带 q/role/limit；搜索中 aria-busy', async () => {
  const timers = quarantineTimers()
  const be = searchBackend({
    messages: [userRow(2), assistantRow(3)],
    results: [{ seq: 2, role: 'user', snippet: '命中：用户问题2' }],
  })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    const input = searchInput(h)
    assert.equal(input.props.value, '', '打开面板时搜索框为空')

    input.props.onChange({ target: { value: 'q1' } })
    h.flush()
    assert.equal(messagesList(h).props['aria-busy'], 'true', '搜索请求在途时列表 aria-busy')
    await after(h, SEARCH_DEBOUNCE_MS + 100)

    assert.equal(searchCalls(h).length, 1, '一次输入只发一次搜索')
    const p1 = urlParams(searchCalls(h)[0].url)
    assert.equal(p1.get('sessionId'), SID, '搜索用面板会话 id（带 session- 前缀）')
    assert.equal(p1.get('q'), 'q1')
    assert.equal(p1.get('limit'), '100', 'limit 与 PANEL_SEARCH_LIMIT 一致')
    assert.equal(p1.get('role'), null, 'role=all 时不带 role 参数')
    assert.match(h.text(), /命中：用户问题2/, '搜索命中行替换消息列表')
    assert.equal(messagesList(h).props['aria-busy'], undefined, '落地后不再 busy')

    // 防抖：连打两次只保留最后输入
    input.props.onChange({ target: { value: 'q2' } })
    h.flush()
    input.props.onChange({ target: { value: 'q2x' } })
    h.flush()
    await after(h, SEARCH_DEBOUNCE_MS + 100)
    assert.equal(searchCalls(h).length, 2, '连打两次只多一次请求（前一次被防抖取消）')
    assert.equal(urlParams(searchCalls(h)[1].url).get('q'), 'q2x')

    // 角色过滤 chip 会改变下一次请求的 role
    h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsChip' && h.textOf(n) === '用户')[0])
    await after(h, SEARCH_DEBOUNCE_MS + 100)
    assert.equal(searchCalls(h).length, 3)
    assert.equal(urlParams(searchCalls(h)[2].url).get('role'), 'user')
    assert.equal(urlParams(searchCalls(h)[2].url).get('q'), 'q2x')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('搜索：空结果报「没有匹配结果」，500 报「搜索失败」且下一次成功会清掉错误', async () => {
  const timers = quarantineTimers()
  const be = searchBackend({ messages: [userRow(2)], results: [] })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    const input = searchInput(h)

    input.props.onChange({ target: { value: 'zzz' } })
    h.flush()
    assert.match(h.text(), /搜索中…/, '防抖窗口里先报「搜索中…」')
    await after(h, SEARCH_DEBOUNCE_MS + 100)
    assert.match(h.text(), /没有匹配结果。/, '结果为空且已落地 → noMatch 文案')

    be.state.status = 500
    input.props.onChange({ target: { value: 'qqq' } })
    h.flush()
    await after(h, SEARCH_DEBOUNCE_MS + 100)
    assert.match(h.text(), /搜索失败：search boom/, '搜索失败必须点名原因')
    assert.equal(messagesList(h).props['aria-busy'], undefined, '失败落地后不得永久 busy')

    be.state.status = 200
    be.state.results = [{ seq: 2, role: 'user', snippet: '命中2' }]
    input.props.onChange({ target: { value: 'hit' } })
    h.flush()
    await after(h, SEARCH_DEBOUNCE_MS + 100)
    assert.match(h.text(), /命中2/)
    assert.doesNotMatch(h.text(), /搜索失败/, '成功后不得残留错误')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('Tab 隔离：messages 与 trash 各自的数据/请求互不串，切回后消息列表仍在', async () => {
  const timers = quarantineTimers()
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话' }, running: false, messages: [userRow(2, { snippet: '消息区内容' })] })
    }
    if (String(url).startsWith('/api/message-ops/session/trash')) {
      return okRes({
        entries: [{ trashId: 't1', sessionId: 'session-other', title: '回收站条目A', state: 'trashed', deletedAt: 1, expiresAt: 2 }],
      })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    const messageGets = () => h.fetchCalls.filter(c => c.url.startsWith('/api/message-ops/messages')).length
    const trashGets = () => h.fetchCalls.filter(c => c.url.startsWith('/api/message-ops/session/trash')).length

    assert.match(h.text(), /消息区内容/)
    assert.doesNotMatch(h.text(), /回收站条目A/, '未打开回收站 Tab 时不得出现回收站数据')
    assert.equal(trashGets(), 0, '未打开回收站 Tab 前不请求回收站')
    assert.equal(messageGets(), 1)

    const trashTab = () => h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-trash')[0]
    h.click(trashTab())
    await h.settle()
    assert.match(h.text(), /回收站条目A/)
    assert.doesNotMatch(h.text(), /消息区内容/, '回收站 Tab 不得残留消息列表行')
    assert.equal(trashTab().props['aria-selected'], true)
    assert.equal(trashGets(), 1, '进入回收站只拉一次')
    assert.equal(messageGets(), 1, '切 Tab 不得重新拉消息列表')

    h.click(h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-messages')[0])
    await h.settle()
    assert.match(h.text(), /消息区内容/, '切回消息 Tab 数据仍在')
    assert.doesNotMatch(h.text(), /回收站条目A/, '回收站数据不得串到消息 Tab')
    assert.equal(messageGets(), 1)
    assert.equal(trashGets(), 1)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('回收站：永久删除需二次确认；恢复会撤防永久删除（不会下一次点击就真删）', async () => {
  const timers = quarantineTimers()
  const trash = [
    { trashId: 'tA', sessionId: 'session-other', title: '条目A', state: 'trashed', deletedAt: 1, expiresAt: 2 },
    { trashId: 'tB', sessionId: 'session-other', title: '条目B', state: 'trashed', deletedAt: 1, expiresAt: 2 },
  ]
  const posts = []
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话' }, running: false, messages: [userRow(2)] })
    }
    if (String(url).startsWith('/api/message-ops/session/trash')) return okRes({ entries: trash })
    if (url === '/api/message-ops/session/restore' || url === '/api/message-ops/session/purge') {
      const body = JSON.parse(init.body)
      posts.push({ url, body })
      const at = trash.findIndex(x => x.trashId === body.trashId)
      if (at >= 0) trash.splice(at, 1)
      return okRes({})
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-trash')[0])
    await h.settle()

    const purgeBtns = () => h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction danger')
    const restoreBtns = () => h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction' && h.textOf(n) === '恢复')
    const purgePosts = () => posts.filter(p => p.url.endsWith('/purge'))

    h.click(purgeBtns()[0]) // 条目A：第一次只进入二次确认
    h.flush()
    assert.deepEqual(purgeBtns().map(n => h.textOf(n)), ['再点一次永久删除', '永久删除'], '第一次点击只改成确认文案')
    assert.equal(purgePosts().length, 0, '二次确认前不得真删')

    // 恢复条目B：必须先撤防 A 的永久删除
    h.click(restoreBtns()[1])
    await h.settle()
    assert.deepEqual(posts, [{ url: '/api/message-ops/session/restore', body: { trashId: 'tB' } }], '恢复只提交 trashId')
    // 0.47.3（真机复核 finding #1）：回收站动作只有面板内横幅，不再叠同文案 toast。
    assert.equal(toasts.length, 0, '恢复成功不得再弹重复 toast')
    assert.match(h.text(), /会话已恢复/, '面板内横幅仍要显示')
    assert.deepEqual(purgeBtns().map(n => h.textOf(n)), ['永久删除'], '恢复后留下的条目的永久删除必须撤防')

    h.click(purgeBtns()[0]) // 再次点 A：只撤防，不算确认
    h.flush()
    assert.deepEqual(purgeBtns().map(n => h.textOf(n)), ['再点一次永久删除'])
    assert.equal(purgePosts().length, 0)
    h.click(purgeBtns()[0]) // 第二次才真删
    await h.settle()
    assert.deepEqual(purgePosts(), [{ url: '/api/message-ops/session/purge', body: { trashId: 'tA' } }])
    assert.equal(toasts.length, 0, '永久删除成功同样只保留横幅')
    assert.doesNotMatch(h.text(), /条目A/, '永久删除后从列表移除')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('详情全文：loading 文案 → GET /text 契约 → 同 seq 重选命中缓存零请求', async () => {
  const timers = quarantineTimers()
  const state = { texts: { 2: '正文二', 3: '正文三' } }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话' }, running: false, messages: [userRow(2, { snippet: '摘要二' }), assistantRow(3, { snippet: '摘要三' })] })
    }
    if (String(url).startsWith('/api/message-ops/text')) {
      const seq = urlParams(url).get('seq')
      return okRes({ text: state.texts[seq] })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()

    pickRow(h, 2)
    assert.equal(h.textOf(detailText(h)), '正在读取全文…', '选中瞬间立即给 loading 文案（不冒充摘要）')
    await after(h, TEXT_DEBOUNCE_MS + 100)
    assert.equal(textCalls(h).length, 1, '停下后只发一条全文请求')
    const p = urlParams(textCalls(h)[0].url)
    assert.equal(p.get('sessionId'), SID, '/text 用面板会话 id（带 session- 前缀）')
    assert.equal(p.get('seq'), '2')
    assert.equal(h.textOf(detailText(h)), '正文二', '全文替换掉 loading')

    // 连续划过：只请求最后停下的那条
    pickRow(h, 3)
    await after(h, TEXT_DEBOUNCE_MS + 100)
    assert.equal(textCalls(h).length, 2)
    assert.equal(h.textOf(detailText(h)), '正文三')

    // 回看同一 seq：缓存命中，不得重复请求
    pickRow(h, 2)
    await after(h, TEXT_DEBOUNCE_MS + 100)
    assert.equal(textCalls(h).length, 2, '同 sessionId|seq 命中缓存 → 零额外请求')
    assert.equal(h.textOf(detailText(h)), '正文二')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('详情全文失败：回退 snippet 并显式标注「这不是全文」（MED-5 红线）', async () => {
  const timers = quarantineTimers()
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话' }, running: false, messages: [userRow(4, { snippet: '摘要四' })] })
    }
    if (String(url).startsWith('/api/message-ops/text')) return res(500, { ok: false, error: 'text boom' })
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()

    pickRow(h, 4)
    assert.equal(h.textOf(detailText(h)), '正在读取全文…')
    await after(h, TEXT_DEBOUNCE_MS + 100)
    assert.equal(h.textOf(detailText(h)), '摘要四', '取全文失败时只能回退到摘要')
    const note = h.findAll(n => n.props && n.props.className === 'mopsDetailNote')
    assert.equal(note.length, 1, '失败必须显式标注，不能让用户以为摘要就是全文')
    assert.equal(h.textOf(note[0]), '原文读取失败，这里只是前 160 字摘要，不是完整消息。')
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsDetailText').length, 1)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('键盘导航：ArrowDown/Enter 与鼠标走同一条 pick + 全文取数路径（含缓存）', async () => {
  const timers = quarantineTimers()
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话' }, running: false, messages: [userRow(2, { snippet: '摘要二' }), assistantRow(3, { snippet: '摘要三' })] })
    }
    if (String(url).startsWith('/api/message-ops/text')) {
      const seq = urlParams(url).get('seq')
      return okRes({ text: '正文' + seq })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    const list = messagesList(h)
    assert.equal(list.props.role, 'listbox', '就绪且有行时列表是可聚焦 listbox')
    assert.equal(list.props.tabIndex, 0)

    const key = (k, extra = {}) => {
      // 每次都重新取节点：React 每次渲染都会换新 vnode，旧的闭包里 activeIndex 是旧值
      messagesList(h).props.onKeyDown({ key: k, preventDefault() {}, ...extra })
      h.flush()
    }
    // rows 按 seq 降序：第一条是 #3
    key('ArrowDown')
    assert.equal(messagesList(h).props['aria-activedescendant'], 'mops-opt-3', '方向键把活动项指向第一条')
    assert.equal(h.textOf(detailText(h)), '正在读取全文…', '键盘选中同样先 loading，与鼠标同一 pick 路径')
    await after(h, TEXT_DEBOUNCE_MS + 100)
    assert.equal(textCalls(h).length, 1)
    assert.equal(urlParams(textCalls(h)[0].url).get('seq'), '3')
    assert.equal(h.textOf(detailText(h)), '正文3')

    key('ArrowDown')
    await after(h, TEXT_DEBOUNCE_MS + 100)
    assert.equal(messagesList(h).props['aria-activedescendant'], 'mops-opt-2')
    assert.equal(textCalls(h).length, 2)
    assert.equal(h.textOf(detailText(h)), '正文2')

    // Enter 在当前活动项上再次 pick：命中全文缓存，零额外请求
    key('Enter')
    await after(h, TEXT_DEBOUNCE_MS + 100)
    assert.equal(textCalls(h).length, 2, 'Enter 重选同一 seq 命中缓存')
    assert.equal(h.textOf(detailText(h)), '正文2')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 0.46.0（client-cov P3-1）：写操作作废在途 /text ≠ 读取失败
// ═══════════════════════════════════════════════════════════════════════════
// 改前：`clearPanelTextCache` 把防抖/in-flight 的全文请求一律 `resolve(null)`，
// 而 pick 把 null 一律当作「读取失败」→ 在 150ms 防抖窗口内确认回滚/遮蔽后，
// 详情区显示「原文读取失败…」，而实测 /text 一次都没发过（不是网络失败）。
// 现在 loadPanelText 有四态：全文 / null（真失败）/ CANCELLED / TIMEOUT。
// 取消（写操作作废缓存）保持「正在读取」并重取一次，不报失败；超时单独给
// 超时文案；只有真失败才回退 snippet 并标注「这不是全文」（MED-5）。

test('详情全文：防抖窗口内确认回滚（写操作）只作废缓存，不误报「原文读取失败」', async () => {
  const timers = quarantineTimers()
  const be = writeBackend([userRow(4, { snippet: '摘要四' })])
  const changes = []
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.g.window.addEventListener('dsh-message-ops:changed', () => changes.push(1))
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    pickRow(h, 4)
    assert.equal(h.textOf(detailText(h)), '正在读取全文…', '选中即 loading（不冒充摘要）')
    assert.equal(textCalls(h).length, 0, '150ms 防抖窗口内按设计还没发 /text')

    // 窗口内确认执行回滚 → 成功路径 emitChanged 清空全文缓存（原缺陷的触发点）
    await revertWrite(h)
    assert.deepEqual(be.posts, [{ sessionId: SID, seq: 4 }], '确认回滚真的发出了写请求')
    assert.equal(changes.length, 1, '写操作确实广播了 CHANGED')
    assert.equal(textCalls(h).length, 0, '取消发生时 /text 仍未发出（原缺陷的实测条件）')
    assert.equal(detailNotes(h).length, 0, '取消不是失败：不得出现「原文读取失败」警示')
    assert.equal(h.textOf(detailText(h)), '正在读取全文…', '取消后保持「正在读取」')

    // 缓存已清 → 自动重取一次（拿到的是写后原文），而不是拿摘要冒充
    await after(h, TEXT_DEBOUNCE_MS + 100)
    assert.equal(textCalls(h).length, 1, '取消后重取 /text（不是失败，也不是零请求挂死）')
    assert.equal(detailNotes(h).length, 0, '重取在途同样不得报失败')
    be.waiters[0].resolve(okRes({ text: '写后全文' }))
    await h.settle()
    assert.equal(h.textOf(detailText(h)), '写后全文', '重取拿到写后全文')
    assert.equal(detailNotes(h).length, 0)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('详情全文：/text 在途时确认回滚作废缓存 → 旧结果不落地，重取后显示写后全文', async () => {
  const timers = quarantineTimers()
  const be = writeBackend([userRow(4, { snippet: '摘要四' })])
  const changes = []
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.g.window.addEventListener('dsh-message-ops:changed', () => changes.push(1))
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    pickRow(h, 4)
    await after(h, TEXT_DEBOUNCE_MS + 100)
    assert.equal(textCalls(h).length, 1, '/text 已在途（挂起）')
    assert.equal(h.textOf(detailText(h)), '正在读取全文…')

    await revertWrite(h)
    assert.deepEqual(be.posts, [{ sessionId: SID, seq: 4 }], '在途期间真的完成了一次写操作')
    assert.equal(changes.length, 1, '写操作确实广播了 CHANGED')
    assert.equal(detailNotes(h).length, 0, '在途作废不是失败：不得出现「原文读取失败」警示')
    assert.equal(h.textOf(detailText(h)), '正在读取全文…')
    // 被作废的旧请求晚到的全文不许落地（可能是写操作前的旧数据，也不许回填缓存）
    be.waiters[0].resolve(okRes({ text: '写前旧文' }))
    await h.settle()
    assert.equal(h.textOf(detailText(h)), '正在读取全文…', '被作废的旧结果必须丢弃')

    await after(h, TEXT_DEBOUNCE_MS + 100)
    assert.equal(textCalls(h).length, 2, '作废后在途重取一次 /text')
    assert.equal(detailNotes(h).length, 0)
    be.waiters[1].resolve(okRes({ text: '写后全文' }))
    await h.settle()
    assert.equal(h.textOf(detailText(h)), '写后全文')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('详情全文真失败（fetch reject）：仍回退 snippet 并标注「这不是全文」', async () => {
  const timers = quarantineTimers()
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话' }, running: false, messages: [userRow(4, { snippet: '摘要四' })] })
    }
    if (String(url).startsWith('/api/message-ops/text')) throw new Error('network down')
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    pickRow(h, 4)
    await after(h, TEXT_DEBOUNCE_MS + 100)
    assert.equal(h.textOf(detailText(h)), '摘要四', '真失败时回退 snippet')
    assert.equal(detailNotes(h).length, 1, '真失败必须显式标注')
    assert.equal(h.textOf(detailNotes(h)[0]), '原文读取失败，这里只是前 160 字摘要，不是完整消息。')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('详情全文超时：注入短读超时 → 超时文案（不是「原文读取失败」）', async () => {
  const timers = quarantineTimers()
  const be = hangingTextBackend([userRow(4, { snippet: '摘要四' })])
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.api.__test.setReadTimeoutForTests(50)
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    pickRow(h, 4)
    await after(h, TEXT_DEBOUNCE_MS + 150)
    assert.equal(textCalls(h).length, 1, '/text 已发出并被超时中止')
    assert.equal(h.textOf(detailText(h)), '摘要四', '超时同样只能回退 snippet')
    assert.equal(detailNotes(h).length, 1, '超时必须有警示（不能伪造成全文）')
    assert.equal(h.textOf(detailNotes(h)[0]), '读取全文超时，这里只是前 160 字摘要，不是完整消息。')
    assert.doesNotMatch(h.text(), /原文读取失败/, '超时不是「读取失败」：不得误报同一句')
  } finally {
    h.dispose()
    timers.restore()
  }
})
