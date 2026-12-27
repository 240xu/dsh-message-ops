/**
 * 0.39.0：回撤贴条（RevertDock）剩余分支的真执行测试。
 *
 * 已有 client-render-dock.test.js 覆盖：加载/展开/按轮恢复/500/切会话。
 * 本文件补：恢复成功的 toast/note、恢复中禁点、批量（每轮各自的 upToSeq）、
 * 无可恢复行不渲染、自噬 marker 过滤、运行中禁点、标题三态、头部 ARIA 契约。
 *
 * 断言口径是**行为契约**（请求体、文案、disabled/aria、计数、DOM 是否渲染），
 * 不是「渲染了一个 div」。所有用例注入 devkit toast 捕获并隔离定时器，
 * 不依赖调度巧合（真实计时只用于等 0 宏任务让位于 promise 续体）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const BARE = '11111111-2222-4333-8444-555555555555'
const SID = 'session-' + BARE
const DOCK_ID = 'message-ops-revert-dock'
const LIST_ID = 'dsh-message-ops-revert-list'

/** 2xx/非 2xx 的 fetch 响应桩（`ok` 与 HTTP 状态一致）。 */
function res(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

const okRes = body => res(200, { ok: true, ...body })

function captureToasts(h) {
  const toasts = []
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg: String(msg), kind: opts && opts.kind }) }
  return toasts
}

/** 一条仍在活跃的回撤 marker（服务端 /messages 的权威字段）。 */
function marker(seq, extra = {}) {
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
    snippet: '[消息回滚]',
    ...extra,
  }
}

/** 被遮蔽的旧消息行（范围内、visible=false → 计入标题的「仍被回撤」）。 */
function shadowRow(seq) {
  return { seq, role: 'user', visible: false, shadowed: true, snippet: '旧' + seq }
}

/**
 * 贴条后端：`messages(state)` 给出当前 /messages 行表；`onRestore(body, state)`
 * 决定 POST /restore 的响应（默认成功且用 `pendingKey` 推进内部待恢复轮）。
 * @param {{messages: Function, running?: boolean, onRestore?: Function, messagesStatus?: number}} spec
 */
function dockBackend(spec) {
  const state = { calls: [], posts: [], running: spec.running === true, release: null }
  const fetch = async (url, init) => {
    state.calls.push(String(url))
    if (String(url).startsWith('/api/message-ops/messages')) {
      if (spec.messagesStatus && spec.messagesStatus !== 200) return res(spec.messagesStatus, { ok: false, error: 'session log not found' })
      return okRes({ session: { id: BARE }, running: state.running, messages: spec.messages(state) })
    }
    if (url === '/api/message-ops/restore') {
      const body = JSON.parse(init.body)
      state.posts.push(body)
      return spec.onRestore ? spec.onRestore(body, state) : okRes({ restoredCount: 1, skipped: 0 })
    }
    return okRes({})
  }
  return { state, fetch }
}

const restoreButtons = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdRestore')
const expand = async h => {
  h.click(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0])
  await h.settle()
}

test('恢复成功：toast 文案与 kind、dock 内 note、按轮计数递减', async () => {
  const timers = quarantineTimers()
  const be = dockBackend({
    messages: state => {
      const pendingTurns = state.pending.map(upTo => ({ upTo, count: 1, preview: '第 ' + upTo + ' 轮' }))
      return [shadowRow(10), ...Array.from({ length: 9 }, (_, i) => shadowRow(11 + i)), marker(20, { range: { startSeq: 10, endSeq: 19 }, pendingTurns })]
    },
    onRestore: (body, state) => {
      state.pending = state.pending.filter(upTo => upTo !== body.upToSeq)
      return okRes({ restoredCount: 2, skipped: 1 })
    },
  })
  be.state.pending = [15, 19]
  const h = mountClient(src, { fetch: be.fetch })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    assert.match(h.text(), /2 轮待恢复（共 10 条仍被回撤）/, '标题按轮报，遮蔽数另计')
    await expand(h)
    assert.equal(restoreButtons(h).length, 2)

    h.click(restoreButtons(h)[0])
    await h.settle()

    assert.deepEqual(
      be.state.posts.map(p => ({ sessionId: p.sessionId, seq: p.seq, upToSeq: p.upToSeq })),
      [{ sessionId: SID, seq: 20, upToSeq: 15 }],
      '按轮恢复必须带 upToSeq',
    )
    assert.ok(be.state.posts.every(p => typeof p.opId === 'string' && p.opId.length > 0), '恢复请求必须带 opId')
    assert.equal(toasts.length, 1, '成功只报一次 toast')
    assert.equal(toasts[0].msg, '恢复完成：重放 2 条，跳过不可重放 1 条', 'toast 用服务端 restoredCount/skipped 填模板')
    assert.equal(toasts[0].kind, 'ok', '成功用 ok 色')
    const note = h.findAll(n => n.props && n.props.className === 'mopsRdNote')
    assert.equal(note.length, 1, 'dock 内同时留一行可见反馈')
    assert.equal(h.textOf(note[0]), toasts[0].msg, 'dock note 与 toast 同文案')
    assert.equal(note[0].props.role, 'status', '行内反馈是读屏可播报的 status')
    assert.match(h.text(), /1 轮待恢复（共 10 条仍被回撤）/, '恢复一轮后计数递减')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('恢复中：按钮 disabled + 「恢复中…」，期间重复点击不再发请求', async () => {
  const timers = quarantineTimers()
  const be = dockBackend({
    messages: _state => [
      shadowRow(11),
      marker(20, { range: { startSeq: 10, endSeq: 19 }, pendingTurns: [{ upTo: 15, count: 1, preview: '第一轮' }] }),
    ],
    onRestore: (_body, state) =>
      new Promise(resolve => {
        state.release = () => resolve(okRes({ restoredCount: 1, skipped: 0 }))
      }),
  })
  const h = mountClient(src, { fetch: be.fetch })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    await expand(h)
    h.click(restoreButtons(h)[0])
    await new Promise(r => setTimeout(r, 0)) // 让 restoreRow 的 promise 链真正发出请求
    const [during] = restoreButtons(h)
    assert.equal(h.textOf(during), '恢复中…', '在途时按钮文案说明正在做什么')
    assert.equal(during.props.disabled, true, '在途期间按钮必须禁用（否则连点会重复重放）')
    assert.equal(be.state.posts.length, 1, '点击到挂起之间只发一次 POST')

    h.click(during) // 桩不模拟 disabled 的点击拦截：直接证明 restoreRow 自己会早退
    await new Promise(r => setTimeout(r, 0))
    assert.equal(be.state.posts.length, 1, '在途期间第二次点击不得产生第二个 POST')

    be.state.release()
    await h.settle()
    assert.equal(h.textOf(restoreButtons(h)[0]), '恢复', '落地后文案复位')
    assert.equal(restoreButtons(h)[0].props.disabled, false, '落地后按钮可再点（重拉窗口由 finally 控制）')
    assert.equal(toasts.length, 1)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('批量恢复：两次不同轮次 → 两次请求体各自带自己的 upToSeq；全部恢复后 dock 消失', async () => {
  const timers = quarantineTimers()
  const be = dockBackend({
    messages: state => {
      const pendingTurns = state.pending.map(upTo => ({ upTo, count: 1, preview: '第 ' + upTo + ' 轮' }))
      return [
        shadowRow(11),
        marker(20, { range: { startSeq: 10, endSeq: 19 }, pendingTurns, restoreComplete: state.pending.length === 0 }),
      ]
    },
    onRestore: (body, state) => {
      state.pending = state.pending.filter(upTo => upTo !== body.upToSeq)
      return okRes({ restoredCount: 1, skipped: 0 })
    },
  })
  be.state.pending = [15, 19]
  const h = mountClient(src, { fetch: be.fetch })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    await expand(h)
    assert.equal(restoreButtons(h).length, 2)

    h.click(restoreButtons(h)[0])
    await h.settle()
    assert.equal(restoreButtons(h).length, 1, '恢复一轮后只剩下一轮')

    h.click(restoreButtons(h)[0])
    await h.settle()
    assert.deepEqual(
      be.state.posts.map(p => ({ sessionId: p.sessionId, seq: p.seq, upToSeq: p.upToSeq })),
      [
        { sessionId: SID, seq: 20, upToSeq: 15 },
        { sessionId: SID, seq: 20, upToSeq: 19 },
      ],
      '两轮各自带自己的 upToSeq，不得复用/覆盖',
    )
    assert.ok(be.state.posts.every(p => typeof p.opId === 'string' && p.opId.length > 0), '每次恢复动作必须带 opId')
    assert.equal(toasts.filter(t => /恢复完成/.test(t.msg)).length, 2)
    assert.equal(h.tree(), null, '待恢复轮清零 → marker restoreComplete → 整个贴条消失')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('无可恢复行：没有 range/没有待恢复轮的老 marker 不渲染空盒子', async () => {
  const timers = quarantineTimers()
  const be = dockBackend({
    messages: state => [
      { seq: 10, role: 'user', visible: true, shadowed: false, snippet: '问题' },
      marker(20, { snippet: '[消息回滚] 旧版 notice，没有区间也没有待恢复轮' }),
    ],
  })
  be.state.pending = []
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    assert.equal(h.tree(), null, 'dockRows 为空时整个贴条返回 null（否则用户点开是空盒子）')
    assert.doesNotMatch(h.text(), /已回撤|待恢复/)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('自噬 marker 过滤：range 单点且目标是另一条 marker → 不列成真实回撤行', async () => {
  const timers = quarantineTimers()
  const be = dockBackend({
    messages: state => {
      const rows = [{ seq: 10, role: 'user', visible: true, shadowed: false, snippet: '问题' }]
      for (let i = 11; i <= 15; i++) rows.push(shadowRow(i))
      rows.push(marker(20, { range: { startSeq: 10, endSeq: 15 }, pendingTurns: [] }))
      // 旧版 dock 拿 marker 当目标留下的残迹：range 恰好只覆盖 seq 20 这条 marker
      rows.push(marker(21, { range: { startSeq: 20, endSeq: 20 }, pendingTurns: [], snippet: '[消息回滚]' }))
      return rows
    },
  })
  be.state.pending = []
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    assert.match(h.text(), /已回撤 5 条消息/)
    await expand(h)
    const rowTexts = h.findAll(n => n.props && n.props.className === 'mopsRdRowText').map(n => h.textOf(n))
    assert.deepEqual(rowTexts, ['seq 10..15'], '只剩真实区间行；自噬 marker 不得出现')
    assert.doesNotMatch(h.text(), /#20/, '不得把另一条 marker 自己的 seq 当成一轮对话')
    assert.equal(restoreButtons(h).length, 1)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('运行中：恢复按钮禁用且 title 说明原因；点它也不会发请求', async () => {
  const timers = quarantineTimers()
  const be = dockBackend({
    messages: _state => [
      shadowRow(11),
      marker(20, { range: { startSeq: 10, endSeq: 19 }, pendingTurns: [{ upTo: 15, count: 1, preview: '第一轮' }] }),
    ],
  })
  const h = mountClient(src, { fetch: be.fetch })
  const toasts = captureToasts(h)
  const useSessions = selector => selector({ byId: { [SID]: { running: true, title: '会话' } } })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID, useSessions })
    await h.settle()
    await expand(h)
    const [btn] = restoreButtons(h)
    assert.equal(btn.props.disabled, true, '运行中必须禁用恢复')
    assert.equal(btn.props.title, '会话正在运行：回滚、删除、分支需先停止。', 'title 讲「为什么不能点」，不是恢复语义')
    h.click(btn)
    await h.settle()
    assert.equal(be.state.posts.length, 0, '运行中点击不得发 POST')
    assert.equal(toasts.length, 0)

    const head = () => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0]
    assert.equal(head().props['aria-expanded'], true)
    h.click(head())
    await h.settle()
    assert.equal(head().props['aria-expanded'], false, '运行中仍可展开/收起（纯视图操作）')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('标题三态：有 pending 报轮次、否则报遮蔽数、都为零报记录数', async () => {
  const timers = quarantineTimers()
  // 三态分别由三个独立 marker 场景驱动；这里跑「都为零」那一态（titleTurns）
  const be = dockBackend({
    messages: _state => {
      const rows = Array.from({ length: 10 }, (_, i) => ({ seq: 10 + i, role: 'user', visible: true, shadowed: false, snippet: '问题' + i }))
      rows.push(marker(20, { range: { startSeq: 10, endSeq: 19 }, pendingTurns: [] }))
      return rows
    },
  })
  be.state.pending = []
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    assert.match(h.text(), /已回撤 1 条记录/, '无待恢复轮且遮蔽数为 0 → 报记录数')
    const region = h.findAll(n => n.props && n.props.role === 'region')[0]
    assert.equal(region.props['aria-label'], '已回撤 1 条记录', 'region 的 aria-label 与可见标题同文案')
    await expand(h)
    const rowTexts = h.findAll(n => n.props && n.props.className === 'mopsRdRowText').map(n => h.textOf(n))
    assert.deepEqual(rowTexts, ['seq 10..19'], '整段行标签用被遮蔽区间，而不是 marker 自己的 seq')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('折叠/展开契约：aria-expanded/aria-controls 与列表 id 配对，预览是被遮蔽的第一轮内容', async () => {
  const timers = quarantineTimers()
  const be = dockBackend({
    messages: _state => [
      shadowRow(11),
      marker(20, {
        range: { startSeq: 10, endSeq: 19 },
        pendingTurns: [{ upTo: 15, count: 2, preview: '第一轮问题' }],
      }),
    ],
  })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    const head = () => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0]
    assert.equal(head().props['aria-expanded'], false)
    assert.equal(head().props['aria-controls'], undefined, '折叠态列表未挂载 → 不得输出悬空 aria-controls')
    assert.equal(h.findAll(n => n.props && n.props.id === LIST_ID).length, 0, '折叠态不渲染列表')
    assert.match(h.text(), /第一轮问题/, '折叠态预览取第一条待恢复轮（不是 marker 自己的 notice）')
    assert.equal(h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdRestore').length, 0, '折叠态不得有恢复按钮')

    h.click(head())
    await h.settle()
    const list = h.findAll(n => n.props && n.props.id === LIST_ID)[0]
    assert.ok(list, '展开后列表存在')
    assert.equal(list.props.className, 'mopsRdList')
    assert.equal(head().props['aria-expanded'], true)
    assert.equal(head().props['aria-controls'], LIST_ID, '展开后 aria-controls 指向列表 id')
    const rowTexts = h.findAll(n => n.props && n.props.className === 'mopsRdRowText').map(n => h.textOf(n))
    assert.deepEqual(rowTexts, ['#15 · 第一轮问题 (+1)'], '行标签 = 本轮 upTo + 预览（含剩余计数后缀）')
  } finally {
    h.dispose()
    timers.restore()
  }
})

const CHANGED_EVENT = 'dsh-message-ops:changed'
const messageGets = h => h.fetchCalls.filter(c => c.url.startsWith('/api/message-ops/messages')).length
const emitChanged = h => h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT))

test('404 重拉闸（0.39.1）：真实服务端文案（session log not found）后 CHANGED 不再打 GET', async () => {
  const timers = quarantineTimers()
  // 真实服务端对「会话日志不存在」回的就是这句文案（src/index.js:632），不含 "404"；
  // 0.39.1 起 goneRef 判据先读 reason.status，所以闸门能真正置位。
  const be = dockBackend({ messages: () => [], messagesStatus: 404 })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    assert.equal(messageGets(h), 1)
    assert.equal(h.tree(), null, '404 会话不渲染贴条')

    emitChanged(h)
    await h.settle()
    assert.equal(messageGets(h), 1, '已确认会话不存在（status 404）→ CHANGED 不得再重拉')
    emitChanged(h)
    await h.settle()
    assert.equal(messageGets(h), 1, '多次 CHANGED 也不得打穿闸门')

    // 闸门是**按会话**的：换会话必须重新探测一次（不能跨会话永久关闭）
    h.mount(h.component(DOCK_ID), { sessionId: 'session-99999999-aaaa-4bbb-8ccc-dddddddddddd' })
    await h.settle()
    assert.equal(messageGets(h), 2, '切会话 → goneRef 重置 → 重新拉一次')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('5xx 不关闸（负向对照）：普通错误不得把重拉闸门永久关闭，恢复后贴条能回来', async () => {
  const timers = quarantineTimers()
  const state = { status: 500, attempts: 0 }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      state.attempts += 1
      if (state.status !== 200) return res(state.status, { ok: false, error: 'server blew up' })
      return okRes({
        session: { id: BARE },
        running: false,
        messages: [
          shadowRow(11),
          marker(20, { range: { startSeq: 10, endSeq: 19 }, pendingTurns: [{ upTo: 15, count: 1, preview: '第一轮' }] }),
        ],
      })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    assert.equal(state.attempts, 1, '首拉 500')
    // 0.80.7：非 404 失败不再静默 —— 没有 markers 时也必须显示可重试的错误横幅。
    assert.match(h.text(), /读取失败：server blew up/, '首拉 500 必须显示本地化错误横幅')
    assert.equal(h.findAll(n => n.props && n.props.role === 'alert').length, 1, '首拉 500 必须有可播报错误横幅')
    assert.equal(restoreButtons(h).length, 0, '失败时不得渲染可点的恢复行')

    emitChanged(h)
    await h.settle()
    assert.equal(state.attempts, 2, '500 不是「会话不存在」→ 必须允许重拉（闸门不得置位）')

    state.status = 200
    emitChanged(h)
    await h.settle()
    assert.equal(state.attempts, 3)
    assert.match(h.text(), /1 轮待恢复（共 1 条仍被回撤）/, '瞬时错误恢复后贴条必须回来')
    await expand(h)
    assert.equal(restoreButtons(h).length, 1)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('写后广播（CHANGED）：贴条按权威数据重拉，不停留在切会话时的快照', async () => {
  const timers = quarantineTimers()
  const be = dockBackend({
    messages: state => {
      const pendingTurns = state.pending.map(upTo => ({ upTo, count: 1, preview: '第 ' + upTo + ' 轮' }))
      return [shadowRow(11), marker(20, { range: { startSeq: 10, endSeq: 19 }, pendingTurns })]
    },
  })
  be.state.pending = [15, 19]
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    assert.match(h.text(), /2 轮待恢复/)

    // 别处完成了一轮（真实写操作后 emitChanged 会广播 CHANGED）
    be.state.pending = [19]
    emitChanged(h)
    await h.settle()
    assert.equal(messageGets(h), 2, 'CHANGED 必须作废读缓存并重新拉权威数据')
    assert.match(h.text(), /1 轮待恢复/, '贴条计数按新数据更新（0.5.2 P2 的广播契约）')
  } finally {
    h.dispose()
    timers.restore()
  }
})
