/**
 * 0.59.0 · 跨标签页失效同步（BroadcastChannel）的**真执行**用例。
 *
 * 用 `test/_render.js` 的 `mountClient` 各跑一次得到**两个独立的 client bundle
 * 实例**（两份模块闭包、两份 `window` 桩），共用一个 BroadcastChannel 桩 hub
 * 模拟两个标签页：
 *
 *   · hub 复刻浏览器语义：发送 channel 自己的 `onmessage` 不触发，其它 channel
 *     （**同页的接收 channel 也算**）同步收到 `{data}`；
 *   · 每个 `window.BroadcastChannel` 由 hub 按标签页名分配，`channel.page` 记录
 *     归属，测试据此断言「谁收到了 / 谁 close 了」；
 *   · 300ms 内的多次广播由总线做尾随防抖，用 `captureTimers({minDelay:200,
 *     maxDelay:260})` 只捕获 250ms 防抖，其它定时器仍走真实时间（由
 *     `quarantineTimers` 收尾清理）。
 *
 * 覆盖：跨页刷新（带 since）/ 面板未打开不请求 / 后台标签页延后到可见 /
 * 自己发的广播不去重自己 / 去重合并 / 旧环境降级 / 坏消息忽略 / 关闭即退订不泄漏 /
 * 贴条与回收站胶囊重读。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { userBlock } from './_dom.js'
import { readSource } from './_source.js'
import { captureTimers, quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const BARE = '59595959-1111-4222-8333-444455556666'
const SID = 'session-' + BARE
const OPEN_EVENT = 'dsh-message-ops:open'
const PANEL_ID = 'message-ops-dialog'
const DOCK_ID = 'message-ops-revert-dock'
const CHIP_ID = 'message-ops-trash-chip'
const CHANNEL = 'dsh-message-ops'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const bare = id => String(id || '').replace(/^session-/, '')

/** 面板行（补齐宿主真实字段；虚拟列表行 id 形如 `mops-opt-<seq>`）。 */
const row = (seq, role, extra = {}) => ({
  seq,
  role,
  snippet: (role === 'user' ? '用户问题' : '助手回答') + seq,
  time: 1790000000000 + seq,
  visible: true,
  shadowed: false,
  marker: false,
  range: null,
  id: 'm' + seq,
  turnStartSeq: null,
  restoreComplete: false,
  committed: false,
  superseded: false,
  replayed: false,
  replayedFrom: null,
  ...extra,
})

/**
 * BroadcastChannel 桩 hub（共享给两个 bundle 实例）。
 * @returns {{factory: (page: string) => Function, channels: Set, sent: Array}}
 */
function makeHub() {
  const channels = new Set()
  const sent = []
  const factory = page =>
    class StubBroadcastChannel {
      constructor(name) {
        this.name = String(name)
        this.page = page
        this.closed = false
        this.onmessage = null
        channels.add(this)
      }
      postMessage(data) {
        assert.equal(this.closed, false, '已 close 的 channel 不得再 postMessage')
        // 结构化克隆语义：接收方拿到的是副本，不共享引用。
        const payload = typeof structuredClone === 'function' ? structuredClone(data) : data
        sent.push({ page: this.page, data: payload })
        for (const other of Array.from(channels)) {
          if (other === this || other.closed || other.name !== this.name) continue
          if (typeof other.onmessage === 'function') other.onmessage({ data: payload })
        }
      }
      close() {
        this.closed = true
        channels.delete(this)
      }
    }
  return { factory, channels, sent }
}

/** 页面上属于某个标签页的活跃 channel。 */
const channelsOf = (hub, page) => Array.from(hub.channels).filter(ch => ch.page === page)

/**
 * 一个假服务端：两个标签页共用同一份状态（回滚真的改行表），调用按标签页记录。
 *
 * 增量判据与真服务端同语义：每个 `cursor` 在响应时登记「当时的前缀状态版本」，
 * 之后的 `since=<cursor>` 只有在该版本未变时才允许增量，否则回 `full:true`。
 * 任何改已有行/追加事件的写都会把 `version` 推进（`mutate()` 同样）。
 * `readOnlyTail` 模拟超大会话的只读尾窗：`cursor:null` + `partial` → 恒全量。
 * @param {{sid: string, rows: Array, cursor: number|null, trash?: Array, readOnlyTail?: boolean}} init
 * @returns {{state: object, calls: {A: Array, B: Array}, fetchFor: Function}}
 */
function makeServer(init) {
  const state = {
    rows: init.rows.map(r => ({ ...r })),
    cursor: Number.isSafeInteger(init.cursor) ? init.cursor : null,
    trash: (init.trash || []).map(e => ({ ...e })),
    readOnlyTail: init.readOnlyTail === true,
    version: 0,
    digests: new Map(),
    posts: [],
  }
  /** 模拟一次改行/追加（版本推进 → 旧增量基线作废）。 */
  state.mutate = rows => {
    state.rows = rows.map(r => ({ ...r }))
    state.version += 1
    // 真服务端的 cursor 是「日志最大事件 seq」：写操作总会追加事件 → 游标前进。
    if (Number.isSafeInteger(state.cursor)) state.cursor += 1
  }
  const calls = { A: [], B: [] }
  const handle = async (url, request) => {
    const u = String(url)
    const method = (request && request.method) || 'GET'
    // 0.64.0：胶囊只在偏好 floating 时渲染（老用例保持原形态）。
    if (u.startsWith('/api/message-ops/prefs')) {
      return res(200, { ok: true, prefs: { v: 1, trashLocation: 'floating' } })
    }
    if (u.startsWith('/api/message-ops/messages')) {
      const sinceParam = new URL('http://x' + u).searchParams.get('since')
      const since = sinceParam === null ? null : Number(sinceParam)
      const body = {
        ok: true,
        session: { id: bare(init.sid), title: '跨页会话', confirmTitle: '跨页会话' },
        running: false,
        total: state.rows.length,
        cursor: state.cursor,
      }
      if (state.readOnlyTail) {
        // 尾窗降级：遮蔽集不完整 → 不发行游标、恒全量。
        body.full = true
        body.partial = true
        body.partialReason = 'log-too-large'
        body.cursor = null
        body.messages = state.rows.map(r => ({ ...r }))
        return res(200, body)
      }
      const incremental = since !== null && state.digests.get(since) === state.version
      if (!incremental) {
        body.full = true
        body.messages = state.rows.map(r => ({ ...r }))
      } else {
        body.messages = state.rows.filter(r => r.seq > since).map(r => ({ ...r }))
      }
      if (Number.isSafeInteger(state.cursor)) state.digests.set(state.cursor, state.version)
      return res(200, body)
    }
    if (u.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (u.startsWith('/api/message-ops/session/trash') && method === 'GET') {
      return okRes({ entries: state.trash.map(e => ({ ...e })) })
    }
    if (u === '/api/message-ops/revert' || u === '/api/message-ops/delete' || u === '/api/message-ops/restore') {
      const body = JSON.parse(request.body || '{}')
      state.posts.push({ url: u, body })
      const seq = Number(body.seq)
      if (u === '/api/message-ops/restore') {
        state.rows = state.rows.map(r => (r.seq >= seq ? { ...r, visible: true, shadowed: false } : r))
        state.version += 1
        if (Number.isSafeInteger(state.cursor)) state.cursor += 1
      } else {
        state.rows = state.rows.map(r =>
          (u === '/api/message-ops/revert' ? r.seq >= seq : r.seq === seq) ? { ...r, visible: false, shadowed: true } : r,
        )
        // 写操作改的是已有行（不是纯追加）→ 增量前缀基线失效，服务端会回 full:true。
        state.version += 1
        if (Number.isSafeInteger(state.cursor)) state.cursor += 1
      }
      return okRes({})
    }
    if (u === '/api/message-ops/session/restore' || u === '/api/message-ops/session/purge') {
      const body = JSON.parse(request.body || '{}')
      state.posts.push({ url: u, body })
      state.trash = state.trash.filter(e => e.trashId !== body.trashId)
      return okRes({})
    }
    return okRes({})
  }
  const fetchFor = tab => async (url, request) => {
    calls[tab].push({ url: String(url), init: request })
    return handle(url, request)
  }
  return { state, calls, fetchFor }
}

const messageCalls = calls => calls.filter(c => c.url.startsWith('/api/message-ops/messages'))
const trashCalls = calls => calls.filter(c => c.url.startsWith('/api/message-ops/session/trash'))
const panelRowSeqs = h =>
  h
    .findAll(n => n.props && /^mops-opt-/.test(String(n.props.id || '')))
    .map(n => Number(String(n.props.id).slice('mops-opt-'.length)))
    .sort((a, b) => a - b)

/**
 * 两个独立 bundle 实例 = 两个标签页。
 * @param {object} server `makeServer` 的返回值
 * @returns {{A: object, B: object, hub: object, dispose: Function}}
 */
function twoTabs(server) {
  const hub = makeHub()
  const A = mountClient(src, { fetch: server.fetchFor('A') })
  A.g.window.BroadcastChannel = hub.factory('A')
  const B = mountClient(src, { fetch: server.fetchFor('B') })
  B.g.window.BroadcastChannel = hub.factory('B')
  return {
    A,
    B,
    hub,
    dispose() {
      // 逆序卸载：installDom 是栈式的（后装的先恢复）
      B.dispose()
      A.dispose()
    },
  }
}

/**
 * 单标签页（贴条/胶囊/注入器用例只需要一个页面）。
 * @param {object} server makeServer 的返回值
 * @param {string} [page] 页面名（决定调用记录的桶）
 * @param {{injectChannel?: boolean}} [opts] `injectChannel` 时在 apply 之前就把
 *   BroadcastChannel 桩装进 window —— 注入器在 `apply()` 期订阅跨标签页通道，
 *   装晚了它永远收不到广播（那样的用例会是假绿）。
 */
function oneTab(server, page = 'B', opts = {}) {
  const hub = makeHub()
  const h = mountClient(src, {
    fetch: server.fetchFor(page),
    ...(opts.injectChannel ? { broadcastChannel: hub.factory(page) } : {}),
  })
  if (!opts.injectChannel) h.g.window.BroadcastChannel = hub.factory(page)
  return { h, hub, dispose: () => h.dispose() }
}

const openPanel = async (h, sid = SID) => {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: sid, title: '跨页会话' } }))
  await h.settle()
  await new Promise(r => setTimeout(r, 20))
  await h.settle()
}

const pressWindowKey = (h, key) => {
  const ev = { key, preventDefault() {}, stopPropagation() {} }
  for (const fn of h.g.window._listeners.get('keydown') || []) fn(ev)
}

/** 面板回滚一条（点行 → 回滚到此条 → 确认）——写成功的唯一判据是服务端收到 POST。 */
async function revertViaPanel(h, seq, server) {
  const before = server.state.posts.length
  const rowNode = h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
  assert.ok(rowNode, `面板必须渲染行 #${seq}`)
  h.click(rowNode)
  await h.settle()
  const revertBtn = h.findAll(
    n => n.type === 'button' && n.props.className === 'mopsAction primary' && /回滚到此条/.test(h.textOf(n)),
  )[0]
  assert.ok(revertBtn, '必须有「回滚到此条」')
  h.click(revertBtn)
  await h.settle()
  const confirm = h.findAll(
    n => n.type === 'button' && n.props.className === 'mopsAction danger' && /确认回滚/.test(h.textOf(n)),
  )[0]
  assert.ok(confirm, '必须进入确认层')
  h.click(confirm)
  await h.settle()
  assert.equal(server.state.posts.length, before + 1, '回滚必须真的落一次 POST（否则广播用例是空跑）')
}

/** 其它标签页的发送端（模拟第三个页面发广播）。 */
const otherTabSender = hub => new (hub.factory('C'))(CHANNEL)

/**
 * 给注入器造一个「宿主消息块」，并把桩 DOM 不支持的 bare 属性选择器补上。
 *
 * `applySurfaceVisibility` 用 `document.querySelectorAll('[data-chat-node-key]')`
 * 遍历 transcript 行；`test/_dom.js` 只实现 `[attr="value"]` 形态，bare 属性
 * 选择器恒返回空 —— 不补这一层，「注入器真的重算了隐藏」在测试里就不可观测
 *（只能观测到「它没多发请求」，那是假绿）。
 * @param {object} h mountClient 返回的 harness
 * @param {string} nodeKey 宿主 node-key（`<kindLen>:<kind><id>`）
 * @returns {object} 宿主行元素（断言 `hidden` 属性用）
 */
function plantTranscriptRow(h, nodeKey) {
  const el = h.document.createElement('div')
  el.setAttribute('data-chat-node-key', nodeKey)
  el.setAttribute('data-chat-flow-kind', 'user')
  h.document.body.appendChild(el)
  const orig = h.document.querySelectorAll
  h.document.querySelectorAll = sel => (String(sel) === '[data-chat-node-key]' ? [el] : orig(sel))
  return el
}

/** 可见性驱动：桩 DOM 的 document.addEventListener 是 no-op，测试按需接管。 */
function patchVisibility(h) {
  const listeners = new Set()
  const doc = h.document
  const origAdd = doc.addEventListener
  const origRemove = doc.removeEventListener
  doc.addEventListener = (type, fn) => {
    if (type === 'visibilitychange') listeners.add(fn)
  }
  doc.removeEventListener = (type, fn) => {
    if (type === 'visibilitychange') listeners.delete(fn)
  }
  return {
    hide() {
      doc.hidden = true
    },
    show() {
      doc.hidden = false
      for (const fn of Array.from(listeners)) fn({ type: 'visibilitychange' })
    },
    listenerCount: () => listeners.size,
    restore() {
      doc.addEventListener = origAdd
      doc.removeEventListener = origRemove
      delete doc.hidden
    },
  }
}

/**
 * 定时器：真实清理 + 只捕获刷新类尾随任务。
 * 默认区间 200–400ms：盖住总线防抖（250ms）与注入器兜底刷新（300ms），
 * 不碰面板全文防抖（150ms，真实计时即可）与 toast（3.5s）。
 */
function debounceTimers({ minDelay = 200, maxDelay = 400 } = {}) {
  const clean = quarantineTimers()
  const capture = captureTimers({ minDelay, maxDelay })
  return {
    capture,
    restore() {
      capture.restore()
      clean.restore()
    },
  }
}

// ---------------------------------------------------------------------------
// ① 跨标签页：A 回滚 → B 已打开的面板重走一发 /messages，且带 since
// ---------------------------------------------------------------------------
test('① A 回滚 → B 的面板触发一次 /messages，且命中面板增量缓存（带 since）', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant'), row(3, 'user'), row(4, 'assistant')], cursor: 11 })
  const tabs = twoTabs(server)
  try {
    tabs.A.mount(tabs.A.component(PANEL_ID), {})
    tabs.B.mount(tabs.B.component(PANEL_ID), {})
    await openPanel(tabs.A)
    await openPanel(tabs.B)
    assert.equal(messageCalls(server.calls.B).length, 1, 'B 首拉一发全量')
    assert.equal(/since=/.test(messageCalls(server.calls.B)[0].url), false, '首拉不得带 since')

    await revertViaPanel(tabs.A, 2, server)
    // A 自己那发广播必须被 source 去重（否则 A 也会排一个投递）；只剩 B 的一条。
    assert.equal(timers.capture.live.length, 1, '只应有 B 的一条防抖投递')
    await timers.capture.flush()
    await tabs.B.settle()

    const callsB = messageCalls(server.calls.B)
    assert.equal(callsB.length, 2, `B 只多发一发 /messages（实际 ${callsB.length}）`)
    assert.match(callsB[1].url, /[?&]since=11(&|$)/, 'B 的跨页刷新必须带 since（能增量就增量）')
    assert.deepEqual(panelRowSeqs(tabs.B), [1], 'B 的列表按服务端 full:true 换成写后行表（2..4 已遮蔽）')
  } finally {
    tabs.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ② 面板没打开 → 不请求；打开之后才响应
// ---------------------------------------------------------------------------
test('② B 未打开面板时收到广播不请求；打开后再广播才请求', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant'), row(3, 'user'), row(4, 'assistant')], cursor: 11 })
  const tabs = twoTabs(server)
  try {
    tabs.A.mount(tabs.A.component(PANEL_ID), {})
    tabs.B.mount(tabs.B.component(PANEL_ID), {})
    await openPanel(tabs.A)

    await revertViaPanel(tabs.A, 2, server)
    assert.equal(timers.capture.live.length, 0, 'B 没订阅（面板未打开）→ 连防抖任务都不该有')
    await timers.capture.flush()
    await tabs.B.settle()
    assert.equal(messageCalls(server.calls.B).length, 0, 'B 未打开面板 → 零请求')
    assert.equal(channelsOf(tabs.hub, 'B').length, 0, '未打开面板不得创建接收 channel')

    await openPanel(tabs.B)
    assert.equal(messageCalls(server.calls.B).length, 1, '打开面板拉一次全量')

    await revertViaPanel(tabs.A, 1, server)
    assert.equal(timers.capture.live.length, 1, '打开后收到广播 → 排一个防抖投递')
    await timers.capture.flush()
    await tabs.B.settle()
    const callsB = messageCalls(server.calls.B)
    assert.equal(callsB.length, 2, `打开后只多发一发（实际 ${callsB.length}）`)
    // B 的面板是在第一次回滚之后才打开的 → 它的游标 = 11+1 = 12（写操作推进日志水位）。
    assert.match(callsB[1].url, /[?&]since=12(&|$)/, '增量刷新带 since')
  } finally {
    tabs.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ③ 后台标签页：不立刻拉，切可见后补一次
// ---------------------------------------------------------------------------
test('③ document.hidden 时收到广播不立刻请求；visibilitychange 变可见后补一次', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant'), row(3, 'user')], cursor: 7 })
  const tabs = twoTabs(server)
  const vis = patchVisibility(tabs.B)
  try {
    tabs.A.mount(tabs.A.component(PANEL_ID), {})
    tabs.B.mount(tabs.B.component(PANEL_ID), {})
    await openPanel(tabs.A)
    await openPanel(tabs.B)
    assert.equal(vis.listenerCount(), 1, '面板打开时应挂一个 visibilitychange 监听')
    const before = messageCalls(server.calls.B).length

    vis.hide()
    await revertViaPanel(tabs.A, 2, server)
    assert.equal(timers.capture.live.length, 0, '后台标签页不得排请求（先挂起）')
    await tabs.B.settle()
    assert.equal(messageCalls(server.calls.B).length, before, '不可见时零请求')

    vis.show()
    assert.equal(timers.capture.live.length, 1, '变可见后补投一次（仍走防抖）')
    await timers.capture.flush()
    await tabs.B.settle()
    const callsB = messageCalls(server.calls.B)
    assert.equal(callsB.length, before + 1, '变可见后补一发')
    assert.match(callsB[callsB.length - 1].url, /[?&]since=7(&|$)/, '补的那发同样带 since')
  } finally {
    vis.restore()
    tabs.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ④ 自己发的广播不触发自己刷新（source 去重）
// ---------------------------------------------------------------------------
test('④ 自己发的广播不触发自己的面板刷新（source 实例 id 去重）', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant'), row(3, 'user')], cursor: 7 })
  const tabs = twoTabs(server)
  try {
    tabs.A.mount(tabs.A.component(PANEL_ID), {})
    tabs.B.mount(tabs.B.component(PANEL_ID), {})
    await openPanel(tabs.A)
    await openPanel(tabs.B)
    const beforeA = messageCalls(server.calls.A).length

    await revertViaPanel(tabs.A, 2, server)
    await timers.capture.flush()
    await tabs.A.settle()
    await tabs.B.settle()

    const callsA = messageCalls(server.calls.A)
    assert.equal(callsA.length, beforeA, `A 自己不得因自己的广播刷新（实际 ${callsA.length}）`)
    assert.equal(callsA.filter(c => /since=/.test(c.url)).length, 0, 'A 不得出现任何 since 刷新')
    assert.equal(timers.capture.live.length, 0, 'A 侧没有待投递的防抖任务')
    // B 侧证明广播确实发出去了（不是「什么都没发生」）
    assert.equal(messageCalls(server.calls.B).length, 2, 'B 侧仍应收到并刷新一次')
  } finally {
    tabs.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑤ 去重：一个防抖窗口内 5 条广播 → 1 次请求
// ---------------------------------------------------------------------------
test('⑤ 300ms 内 5 条广播合并成 1 次请求', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant')], cursor: 5 })
  const tab = oneTab(server)
  try {
    tab.h.mount(tab.h.component(PANEL_ID), {})
    await openPanel(tab.h)
    const before = messageCalls(server.calls.B).length
    const sender = otherTabSender(tab.hub)
    for (let i = 0; i < 5; i++) {
      sender.postMessage({ v: 1, type: 'changed', source: 'tab-c', sessionId: SID, kind: 'revert' })
    }
    assert.equal(timers.capture.live.length, 1, '5 条广播必须合并成 1 个防抖投递（不是 5 个）')
    await timers.capture.flush()
    await tab.h.settle()
    assert.equal(messageCalls(server.calls.B).length, before + 1, '5 条广播只发 1 次请求')
  } finally {
    tab.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑥ 旧环境：没有 BroadcastChannel → 静默降级，写操作照常完成
// ---------------------------------------------------------------------------
test('⑥ 旧环境无 window.BroadcastChannel：不抛错、写操作照常、不产生跨页请求', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant')], cursor: 5 })
  const A = mountClient(src, { fetch: server.fetchFor('A') }) // 不注入 BroadcastChannel
  const B = mountClient(src, { fetch: server.fetchFor('B') })
  try {
    assert.equal(A.g.window.BroadcastChannel, undefined, '前提：旧环境没有该接口')
    A.mount(A.component(PANEL_ID), {})
    B.mount(B.component(PANEL_ID), {})
    await openPanel(A)
    await openPanel(B)
    await revertViaPanel(A, 2, server) // 不得抛错
    await timers.capture.flush()
    await B.settle()
    assert.equal(messageCalls(server.calls.B).length, 1, '旧环境不得凭空产生跨页刷新请求')
    assert.match(B.text(), /没有可显示的消息|可见/, '旧环境面板照常渲染')
    assert.equal(server.state.posts.length, 1, '写操作本身不受影响')
    assert.equal(A.g.window.BroadcastChannel, undefined, '降级路径不得自行安装全局接口')
  } finally {
    B.dispose()
    A.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑦ 坏消息：未知 type / 未知版本 / 非对象 / 缺字段 → 忽略且不崩
// ---------------------------------------------------------------------------
test('⑦ 未知 type / 未知版本 / 坏 JSON（字符串）消息忽略且不崩，监听器仍存活', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant')], cursor: 5 })
  const tab = oneTab(server)
  try {
    tab.h.mount(tab.h.component(PANEL_ID), {})
    await openPanel(tab.h)
    const before = messageCalls(server.calls.B).length
    const sender = otherTabSender(tab.hub)
    const bad = [
      'not-json-at-all', // 非对象（结构化克隆里最接近「坏 JSON」的形态）
      '{"v":1,"type":"changed","source":"x"}', // 字符串 JSON —— 也不许当消息解析
      null,
      { v: 1, type: 'future-type', source: 'tab-c', sessionId: SID },
      { v: 99, type: 'changed', source: 'tab-c', sessionId: SID },
      { v: 1, type: 'changed', sessionId: SID }, // 缺 source
    ]
    for (const data of bad) sender.postMessage(data)
    assert.equal(timers.capture.live.length, 0, '坏消息不得排任何防抖投递')
    await timers.capture.flush()
    await tab.h.settle()
    assert.equal(messageCalls(server.calls.B).length, before, '坏消息不得触发请求')
    assert.ok(tab.h.tree(), '坏消息不得把面板打崩')

    // 监听器仍然存活：一条合法消息照常生效（证明上一条不是「监听器已死」的假绿）
    sender.postMessage({ v: 1, type: 'changed', source: 'tab-c', sessionId: SID, kind: 'delete' })
    assert.equal(timers.capture.live.length, 1, '合法消息仍能排一次投递')
    await timers.capture.flush()
    await tab.h.settle()
    assert.equal(messageCalls(server.calls.B).length, before + 1, '合法消息照常刷新')
  } finally {
    tab.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑧ 关闭/卸载即 close 通道；重复开合不泄漏
// ---------------------------------------------------------------------------
test('⑧ 面板关闭后 channel 被 close 且不再响应；重复开合不泄漏', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant')], cursor: 5 })
  const tab = oneTab(server)
  try {
    tab.h.mount(tab.h.component(PANEL_ID), {})
    await openPanel(tab.h)
    const mine = channelsOf(tab.hub, 'B')
    assert.equal(mine.length, 1, '打开面板创建一条接收 channel')

    pressWindowKey(tab.h, 'Escape')
    await tab.h.settle()
    assert.equal(mine[0].closed, true, '卸载必须 close 通道')
    assert.equal(channelsOf(tab.hub, 'B').length, 0, '关闭后不得残留 channel')

    const before = messageCalls(server.calls.B).length
    otherTabSender(tab.hub).postMessage({ v: 1, type: 'changed', source: 'tab-c', sessionId: SID })
    assert.equal(timers.capture.live.length, 0, '关闭后不得再排投递')
    await timers.capture.flush()
    await tab.h.settle()
    assert.equal(messageCalls(server.calls.B).length, before, '关闭后不再响应广播')

    // 反复开合：每次都是「旧的 close、新的建一条」，不累积。
    for (let i = 0; i < 3; i++) {
      await openPanel(tab.h)
      assert.equal(channelsOf(tab.hub, 'B').length, 1, `第 ${i + 1} 次打开仍只有一条 channel`)
      pressWindowKey(tab.h, 'Escape')
      await tab.h.settle()
      assert.equal(channelsOf(tab.hub, 'B').length, 0, `第 ${i + 1} 次关闭后不得残留`)
    }
  } finally {
    tab.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑨ 贴条（RevertDock）：收到广播重读；异会话广播不白刷
// ---------------------------------------------------------------------------
test('⑨ 贴条收到广播后重读（marker 消失即收起）；异会话广播不触发', async () => {
  const timers = debounceTimers()
  const marker = {
    seq: 20,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: false,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    snippet: '[消息回滚]',
    range: { startSeq: 10, endSeq: 19 },
    pendingTurns: [{ upTo: 15, count: 1, preview: '第一轮' }],
  }
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant'), marker], cursor: 20 })
  const tab = oneTab(server)
  try {
    tab.h.mount(tab.h.component(DOCK_ID), { sessionId: SID })
    await tab.h.settle()
    assert.ok(tab.h.tree(), '有 marker 时贴条必须出现')
    const before = messageCalls(server.calls.B).length

    // 异会话广播：本贴条不刷新（不白打网络）
    otherTabSender(tab.hub).postMessage({ v: 1, type: 'changed', source: 'tab-c', sessionId: 'session-other', kind: 'restore' })
    await timers.capture.flush()
    await tab.h.settle()
    assert.equal(messageCalls(server.calls.B).length, before, '异会话广播不得刷新本贴条')

    // 同会话广播：服务端已无 marker → 贴条重读后收起
    server.state.mutate([row(1, 'user'), row(2, 'assistant')])
    otherTabSender(tab.hub).postMessage({ v: 1, type: 'changed', source: 'tab-c', sessionId: SID, kind: 'restore' })
    await timers.capture.flush()
    await tab.h.settle()
    assert.ok(
      await waitFor(() => tab.h.tree() === null, { timeoutMs: 1500 }),
      '贴条重读后应收到空 marker → 收起（而非停在旧行）',
    )
    assert.ok(messageCalls(server.calls.B).length >= before + 1, '贴条必须真的重读一次')
  } finally {
    tab.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑩ 回收站胶囊：收到广播重读计数（归零后消失）
// ---------------------------------------------------------------------------
test('⑩ 回收站胶囊收到广播后重读；条目归零则消失', async () => {
  const timers = debounceTimers()
  const entry = { trashId: 't1', sessionId: 'session-other', title: '条目', state: 'trashed', deletedAt: 1, expiresAt: 2 }
  const server = makeServer({ sid: SID, rows: [], cursor: 0, trash: [entry] })
  const tab = oneTab(server)
  try {
    tab.h.mount(tab.h.component(CHIP_ID), {})
    await tab.h.settle()
    assert.match(tab.h.text(), /回收站/, '有回收站条目时胶囊出现')
    assert.equal(trashCalls(server.calls.B).length, 1, 'mount 时读一次')

    server.state.trash = []
    otherTabSender(tab.hub).postMessage({ v: 1, type: 'changed', source: 'tab-c', kind: 'session-restore' })
    // 0.64.0：胶囊自己订阅了两件事 —— 回收站条目（`useTrashEntries`）与入口偏好
    // （`useUiPrefs`）。两条订阅各有一个防抖定时器（偏好那条只在 kind==='prefs' 时
    // 真的重读，这里不计请求）。因此“有投递”的判据从 1 放宽到 1..2，但仍必须投递。
    const deliveries = timers.capture.live.length
    assert.ok(deliveries >= 1 && deliveries <= 2, `胶囊也要有防抖投递（实际 ${deliveries}）`)
    await timers.capture.flush()
    await tab.h.settle()
    assert.equal(trashCalls(server.calls.B).length, 2, '广播后重读一次回收站')
    assert.equal(tab.h.tree(), null, '条目归零后胶囊消失')
  } finally {
    tab.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑪ 广播驱动刷新走增量：贴条与注入器共用「全量视图」增量缓存
//    改前：一次广播 = 贴条整表 GET + 注入器整表 GET（2 发全量）；
//    改后：贴条那发带 since（前缀变化时服务端才回 full:true），注入器零请求复用。
// ---------------------------------------------------------------------------
test('⑪ 广播驱动刷新走增量：一次广播最多 1 发 /messages 且带 since（注入器复用贴条的全量视图缓存）', async () => {
  const timers = debounceTimers()
  const marker = {
    seq: 9,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: false,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    snippet: '[消息回滚]',
    range: { startSeq: 4, endSeq: 8 },
  }
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant'), row(3, 'user'), marker], cursor: 9 })
  // 注入器（apply 期订阅）+ 贴条（mount 时订阅）：两者都要用**全量视图**行表
  //（贴条要 marker/range/turn；注入器要 type/turn/step）。
  const tab = oneTab(server, 'B', { injectChannel: true })
  // 注入器可见性效果的可观测面：一条 seq=3 的宿主消息块（刷新后应被藏）。
  const rowEl = plantTranscriptRow(tab.h, '13:input-messagem3')
  try {
    tab.h.mount(tab.h.component(DOCK_ID), { sessionId: SID })
    await tab.h.settle()
    const first = messageCalls(server.calls.B)
    assert.equal(first.length, 1, '贴条 mount 首拉 1 发（建立游标）')
    assert.equal(/since=/.test(first[0].url), false, '首拉不得带 since')
    assert.equal(/view=compact/.test(first[0].url), false, '贴条/注入器必须用全量视图（compact 缺 type/turn/step）')
    const before = first.length
    assert.equal(rowEl.getAttribute('hidden'), null, '刷新前宿主行必须是可见的（对照）')

    // 另一个标签页写盘成功：marker 被恢复、seq 3 被遮蔽 → 行表变、旧前缀失效
    server.state.mutate([row(1, 'user'), row(2, 'assistant'), row(3, 'user', { visible: false, shadowed: true })])
    otherTabSender(tab.hub).postMessage({ v: 1, type: 'changed', source: 'tab-c', sessionId: SID, kind: 'restore' })
    assert.ok(timers.capture.live.length >= 2, '贴条与注入器都应排到一次防抖投递')
    await timers.capture.flush()
    await tab.h.settle()

    const calls = messageCalls(server.calls.B)
    assert.equal(calls.length, before + 1, `一次广播只允许 1 发 /messages（实际 ${calls.length - before} 发）`)
    assert.match(calls[before].url, /[?&]since=9(&|$)/, '唯一那一发必须是增量请求（带 since）')
    assert.ok(await waitFor(() => tab.h.tree() === null, { timeoutMs: 1500 }), '贴条按增量结果重读后收起')
    // 注入器侧的正向证据：它真的把广播后的行表吃进了索引并把遮蔽传播到 transcript，
    // 只是没有再发请求 —— 否则「零额外请求」可能只是「它根本没刷新」的假绿。
    assert.equal(rowEl.getAttribute('hidden'), 'until-found', '注入器必须把广播后的遮蔽传播到 transcript（零请求复用）')
  } finally {
    tab.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑫ 只读尾窗（cursor:null）才允许全量：广播后仍然只 1 发、且不伪造 since
// ---------------------------------------------------------------------------
test('⑫ cursor:null（只读尾窗）时才允许全量：广播后 1 发且不带 since', async () => {
  const timers = debounceTimers()
  const marker = {
    seq: 9,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: false,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    snippet: '[消息回滚]',
    range: { startSeq: 4, endSeq: 8 },
  }
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant'), marker], cursor: null, readOnlyTail: true })
  const tab = oneTab(server, 'B', { injectChannel: true })
  try {
    tab.h.mount(tab.h.component(DOCK_ID), { sessionId: SID })
    await tab.h.settle()
    const before = messageCalls(server.calls.B).length
    assert.equal(before, 1, '尾窗首拉 1 发（无游标可记）')

    server.state.mutate([row(1, 'user'), row(2, 'assistant')])
    otherTabSender(tab.hub).postMessage({ v: 1, type: 'changed', source: 'tab-c', sessionId: SID, kind: 'restore' })
    await timers.capture.flush()
    await tab.h.settle()

    const calls = messageCalls(server.calls.B)
    assert.equal(calls.length, before + 1, `无游标时允许（且只允许）1 次全量（实际 ${calls.length - before} 发）`)
    assert.equal(/since=/.test(calls[before].url), false, 'cursor:null 时不得带 since')
  } finally {
    tab.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑬ 面板打开时的真实组合：面板走 compact 增量、贴条走 full 增量、注入器复用贴条
//    的 full 缓存 → 广播只新增 2 发，注入器 0 发（不再有第二发全量视图请求）。
// ---------------------------------------------------------------------------
test('⑬ 面板+贴条+注入器同页：广播只新增 2 发（compact 增量 + full 增量），注入器 0 发', async () => {
  const timers = debounceTimers()
  const marker = {
    seq: 9,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: false,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    snippet: '[消息回滚]',
    range: { startSeq: 4, endSeq: 8 },
  }
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant'), row(3, 'user'), marker], cursor: 9 })
  const tab = oneTab(server, 'B', { injectChannel: true })
  const rowEl = plantTranscriptRow(tab.h, '13:input-messagem3')
  try {
    tab.h.mount(tab.h.component(DOCK_ID), { sessionId: SID })
    await tab.h.settle()
    tab.h.mount(tab.h.component(PANEL_ID), {})
    await openPanel(tab.h)
    const before = messageCalls(server.calls.B).length
    assert.ok(before >= 2, `面板与贴条各有一发首拉（实际 ${before}）`)
    assert.equal(rowEl.getAttribute('hidden'), null, '刷新前宿主行必须是可见的（对照）')

    server.state.mutate([row(1, 'user'), row(2, 'assistant'), row(3, 'user', { visible: false, shadowed: true })])
    otherTabSender(tab.hub).postMessage({ v: 1, type: 'changed', source: 'tab-c', sessionId: SID, kind: 'restore' })
    await timers.capture.flush()
    await tab.h.settle()

    const fresh = messageCalls(server.calls.B).slice(before)
    assert.equal(fresh.length, 2, `广播只允许新增 2 发（面板 compact + 贴条 full），实际 ${fresh.length} 发`)
    assert.equal(fresh.filter(c => /view=compact/.test(c.url) && /since=/.test(c.url)).length, 1, '面板必须走 compact 增量')
    assert.equal(fresh.filter(c => !/view=compact/.test(c.url) && /since=/.test(c.url)).length, 1, '贴条必须走 full 视图增量（注入器复用它）')
    // 注入器侧正向证据：吃到广播后的 full 视图行表并把遮蔽落到 transcript，且没有再发请求。
    assert.equal(rowEl.getAttribute('hidden'), 'until-found', '注入器必须消费广播后的 full 视图行表（零请求复用）')
  } finally {
    tab.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑭ 刷新后选中行消失：面板必须清掉选中与详情，不能留一个「看不见的选中」
// ---------------------------------------------------------------------------
test('⑭ 广播刷新把选中行移出可见列表后，面板清掉选中与详情', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant'), row(3, 'user')], cursor: 7 })
  const tab = oneTab(server)
  try {
    tab.h.mount(tab.h.component(PANEL_ID), {})
    await openPanel(tab.h)
    const rowNode = tab.h.findAll(n => n.props && n.props.id === 'mops-opt-3')[0]
    assert.ok(rowNode, '面板必须渲染行 #3')
    tab.h.click(rowNode)
    await tab.h.settle()
    assert.ok(tab.h.text().includes('#3'), '选中后详情区必须显示 #3')

    // 其它标签页回滚 #3：默认列表隐藏已回滚行 → 选中的那一行从可见列表消失
    server.state.mutate([row(1, 'user'), row(2, 'assistant'), row(3, 'user', { visible: false, shadowed: true })])
    otherTabSender(tab.hub).postMessage({ v: 1, type: 'changed', source: 'tab-c', sessionId: SID, kind: 'revert' })
    await timers.capture.flush()
    await tab.h.settle()

    const selected = tab.h.findAll(n => n.props && String(n.props.className || '').includes('mopsRow on'))
    assert.equal(selected.length, 0, '行已被移出可见列表，不得继续高亮一个不存在的行')
    assert.ok(/选择一条消息/.test(tab.h.text()), '详情区必须回到「选择一条消息」空态，而不是留着一条幽灵选中消息')
  } finally {
    tab.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑮ 其它标签页删除整个会话：面板必须关闭，不能留下指向已删除会话的旧行
// ---------------------------------------------------------------------------
test('⑮ 广播 session-delete 命中本面板会话时，面板关闭且不再重拉', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant')], cursor: 5 })
  const tab = oneTab(server)
  try {
    tab.h.mount(tab.h.component(PANEL_ID), {})
    await openPanel(tab.h)
    const before = messageCalls(server.calls.B).length

    otherTabSender(tab.hub).postMessage({ v: 1, type: 'changed', source: 'tab-c', sessionId: SID, kind: 'session-delete' })
    await timers.capture.flush()
    await tab.h.settle()

    assert.equal(tab.h.findAll(n => n.props && n.props.className === 'mopsPanel').length, 0, '删除广播后不得留下面板浮层')
    assert.equal(messageCalls(server.calls.B).length, before, '面板已关闭，不得再为已删除会话重拉 /messages')
  } finally {
    tab.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑰ 插件卸载：发送端 BroadcastChannel 必须 close 并置空（不泄漏）
// ---------------------------------------------------------------------------
test('⑰ 插件卸载：sender BroadcastChannel 被 close；组件卸载 + ctx 清理后本页零残留通道', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant'), row(3, 'user')], cursor: 7 })
  const tab = oneTab(server)
  try {
    tab.h.mount(tab.h.component(PANEL_ID), {})
    await openPanel(tab.h)
    await revertViaPanel(tab.h, 2, server)
    assert.ok(channelsOf(tab.hub, 'B').length > 0, '前置：面板/注入器已建立接收通道，落盘应建立 sender 通道')
    tab.h.unmount()
    tab.h.unload()
    assert.equal(channelsOf(tab.hub, 'B').length, 0, '卸载后本页 sender 与所有接收通道都必须 close')
  } finally {
    tab.dispose()
    timers.restore()
  }
})

// ---------------------------------------------------------------------------
// ⑯ 广播刷新后必须自己跑 scan：被回滚的就地编辑器要当场关闭并保存文本，
//    不能藏在 hidden 块里等下一次用户滚动/hover 才结算
// ---------------------------------------------------------------------------
test('⑯ 跨标签页回滚后，就地编辑器无需用户再触发 scan 即关闭并落草稿', async () => {
  const timers = debounceTimers()
  const server = makeServer({ sid: SID, rows: [row(1, 'user'), row(2, 'assistant'), row(3, 'user')], cursor: 7 })
  const tab = oneTab(server, 'B', { injectChannel: true })
  const { block, actions } = userBlock(3)
  tab.h.document.body.appendChild(block)
  const orig = tab.h.document.querySelectorAll
  tab.h.document.querySelectorAll = sel =>
    String(sel) === '[data-chat-node-key]' ? [block] : orig(sel)
  const notes = []
  const staged = []
  try {
    tab.h.mount(tab.h.component(DOCK_ID), { sessionId: SID })
    await tab.h.settle()

    const btn = new (block.constructor)('button')
    btn.className = 'mopsUserEdit'
    actions.appendChild(btn)
    tab.h.api.__test.openInlineEdit(btn, block, { seq: 3, fullText: '第二条的完整原文' }, SID, {
      send: async () => ({ ok: true, submitted: true }),
      notify: (text, level) => notes.push([text, level]),
      running: () => false,
      stageDraft: (sid, text) => {
        staged.push([sid, text])
        return true
      },
    })
    const wrap = block.querySelector('.mopsIeWrap')
    assert.ok(wrap, '前提：编辑器已打开')
    const ta = wrap.querySelector('.mopsIeText')
    ta.value = '改了但还没提交的文本'

    // 其它标签页回滚 seq>=3：目标行被遮蔽；本页只收到广播
    server.state.mutate([row(1, 'user'), row(2, 'assistant'), row(3, 'user', { visible: false, shadowed: true })])
    otherTabSender(tab.hub).postMessage({ v: 1, type: 'changed', source: 'tab-c', sessionId: SID, kind: 'revert' })
    await timers.capture.flush()
    await tab.h.settle()

    assert.equal(block.querySelector('.mopsIeWrap'), null, '广播刷新后编辑器必须被收掉（不能留在 hidden 块里）')
    assert.ok(notes.some(n => /回滚|roll|删除|gone|closed|edit/i.test(n[0])), '必须提示用户「目标已被回滚/删除，改动已放回输入框」')
    const draft = tab.h.g.localStorage.getItem('dsh.conversation.' + SID)
    assert.ok(draft && draft.includes('改了但还没提交的文本'), '未提交的改动必须落回该会话草稿：' + draft)
  } finally {
    tab.dispose()
    timers.restore()
  }
})
