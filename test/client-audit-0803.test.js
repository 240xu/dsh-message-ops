/**
 * 0.80.3 客户端质量审计 · 回归与边界用例（真执行 + 源码行为）。
 *
 * 覆盖：
 *   · RevertDock：确认条打开期间标记被外部刷新清空/重建后，不得带着「已撤防的确认态」
 *     自动重现（也不得在无焦点状态下显示 alertdialog）；
 *   · 面板搜索：跨标签页刷新触发 loadMessages 失败时，当前查询不能永久卡在加载态；
 *   · 回收站共享 store：单飞请求进行中收到强制刷新事件时，不得丢掉强制刷新；
 *   · seqOfBlock：缺失/空串/负数/非整数/非十进制写法都不得被当成合法 seq（0 仍合法）；
 *   · 合并客户端 manager 确认框：独立真执行验证初始焦点、背景隔离/还原、Tab 陷阱、Esc 与归还焦点。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource, blockAt } from './_source.js'
import { quarantineTimers, waitFor, withClockOffset } from './_timers.js'

const src = readSource()
const BARE = '77777777-1111-4222-8333-444455556666'
const SID = 'session-' + BARE
const CHANGED_EVENT = 'dsh-message-ops:changed'
const OPEN_EVENT = 'dsh-message-ops:open'
const DOCK_ID = 'message-ops-revert-dock'
const PANEL_ID = 'message-ops-dialog'
const CHIP_ID = 'message-ops-trash-chip'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

// ═══════════════════════════════════════════════════════════════════════════
// 1 · seqOfBlock 解析健壮性
// ═══════════════════════════════════════════════════════════════════════════
test('seqOfBlock：缺失/空串/负数/小数/指数/十六进制返回 null；0 与正整数合法', () => {
  const block = blockAt(src, 'var seqOfBlock = block =>')
  assert.ok(block, '必须能定位 seqOfBlock 实现')
  const factory = new Function(block + '\nreturn seqOfBlock')
  const seqOfBlock = factory()
  const withAttr = raw => ({ getAttribute: name => (name === 'data-mops-seq' ? raw : null) })
  assert.equal(seqOfBlock(null), null)
  assert.equal(seqOfBlock({}), null)
  assert.equal(seqOfBlock(withAttr(null)), null, '缺失属性不得被当成 0')
  assert.equal(seqOfBlock(withAttr('')), null, '空串不得被当成 0')
  assert.equal(seqOfBlock(withAttr('   ')), null)
  assert.equal(seqOfBlock(withAttr('0')), 0, 'seq 0 本身是合法日志坐标')
  assert.equal(seqOfBlock(withAttr('12')), 12)
  assert.equal(seqOfBlock(withAttr('-1')), null, '负数 seq 非法')
  assert.equal(seqOfBlock(withAttr('1.5')), null, '非整数非法')
  assert.equal(seqOfBlock(withAttr('1.0')), null, '非规范整数写法非法')
  assert.equal(seqOfBlock(withAttr('1e3')), null, '指数写法非法')
  assert.equal(seqOfBlock(withAttr('0x10')), null, '十六进制写法非法')
  assert.equal(seqOfBlock(withAttr('9007199254740993')), null, '超出安全整数范围非法')
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · RevertDock 确认态不得跨「标记清空 → 重建」残留
// ═══════════════════════════════════════════════════════════════════════════
function dockBackend() {
  const state = { markers: true, restoreBodies: [] }
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      const rows = Array.from({ length: 9 }, (_, i) => ({
        seq: 10 + i,
        role: 'user',
        visible: i === 0,
        shadowed: i > 0,
        snippet: '旧' + (10 + i),
      }))
      const messages = state.markers
        ? [
            ...rows,
            {
              seq: 30,
              role: 'system',
              marker: true,
              sourceKind: 'host',
              restoreComplete: false,
              committed: false,
              superseded: false,
              shadowed: false,
              visible: true,
              range: { startSeq: 10, endSeq: 19 },
              pendingTurns: [{ upTo: 12, count: 1, preview: '一轮' }],
              snippet: '[消息回滚]',
            },
          ]
        : rows
      return okRes({ session: { id: SID }, running: false, messages })
    }
    if (s === '/api/message-ops/restore') {
      state.restoreBodies.push(JSON.parse(init.body))
      return okRes({ discarded: true, restoredCount: 0, skipped: 0 })
    }
    return okRes({})
  }
  return { state, fetch }
}

const head = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0]
const discardLink = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdDiscardLink')[0]
const confirmBox = h => h.findAll(n => n.props && n.props.role === 'alertdialog' && n.props.className === 'mopsRdConfirm')[0]

test('RevertDock：确认条打开期间标记清空再重建，不得自动重现确认条（回到折叠未撤防态）', async () => {
  const timers = quarantineTimers()
  const be = dockBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(head(h))
    await h.settle()
    h.click(discardLink(h))
    await h.settle()
    assert.ok(confirmBox(h), '前置：确认条已打开')

    // 外部写盘（如另一标签页提交/恢复）→ 标记消失 → 贴条卸载
    be.state.markers = false
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT))
    await h.settle()
    assert.equal(h.tree(), null, '无 marker 时贴条不渲染')

    // 之后又出现新的待恢复标记 → 贴条应重新出现，但绝不能带着上次未完成的确认态
    be.state.markers = true
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT))
    await h.settle()
    assert.ok(head(h), '新标记出现后贴条回归')
    assert.equal(confirmBox(h), undefined, '不得残留上一次的丢弃确认条')
    assert.equal(head(h).props['aria-expanded'], false, '重建后的贴条应处于折叠态（旧 open 态不得残留）')
    h.click(head(h))
    await h.settle()
    assert.equal(confirmBox(h), undefined, '展开后也不得自动出现确认条')
    assert.ok(discardLink(h), '应显示普通丢弃入口')
    assert.equal(be.state.restoreBodies.length, 0, '全程不得自动发丢弃请求')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 面板搜索：跨页刷新失败时不得永久卡在「搜索中」
// ═══════════════════════════════════════════════════════════════════════════
function makeHub() {
  const channels = new Set()
  const factory = class StubBroadcastChannel {
    constructor(name) {
      this.name = String(name)
      this.closed = false
      this.onmessage = null
      channels.add(this)
    }
    postMessage(data) {
      const payload = typeof structuredClone === 'function' ? structuredClone(data) : JSON.parse(JSON.stringify(data))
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
  return { factory, channels }
}

test('搜索：跨标签页刷新触发 /messages 失败后仍会重跑查询，不永久停在加载态', async () => {
  const timers = quarantineTimers()
  const hub = makeHub()
  const state = { failMessages: false, searchCalls: 0 }
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      if (state.failMessages) return res(500, { ok: false, error: 'messages boom' })
      return okRes({
        session: { id: BARE, title: '搜索面板', confirmTitle: '搜索面板' },
        running: false,
        total: 1,
        messages: [{ seq: 2, role: 'user', visible: true, shadowed: false, snippet: '问题', fullText: '问题', time: 1 }],
      })
    }
    if (s.startsWith('/api/message-ops/search')) {
      state.searchCalls += 1
      return okRes({ results: [{ seq: 2, role: 'user', shadowed: false, snippet: '搜索命中' + state.searchCalls }] })
    }
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    return okRes({})
  }
  const h = mountClient(src, { fetch, broadcastChannel: hub.factory })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '搜索面板' } }))
    await h.settle()
    const input = () => h.findAll(n => n.type === 'input' && n.props.className === 'mopsSearch')[0]
    input().props.onChange({ target: { value: 'alpha' } })
    h.flush()
    assert.equal(await waitFor(async () => {
      await h.settle()
      return state.searchCalls === 1 && /搜索命中1/.test(h.text())
    }, { timeoutMs: 2000 }), true, '前置：首轮搜索已落地')

    // 拨快 1s 越过读合并窗口，保证接下来的 /messages 刷新真的打到会失败的网络路径
    state.failMessages = true
    const sender = new (h.g.window.BroadcastChannel)('dsh-message-ops')
    await withClockOffset(1100, async () => {
      sender.postMessage({ v: 1, type: 'changed', source: 'external-tab', sessionId: BARE, kind: 'revert' })
      assert.equal(await waitFor(async () => {
        await h.settle()
        return state.searchCalls >= 2
      }, { timeoutMs: 2500 }), true, '/messages 刷新失败后必须重跑当前搜索（不能永久停在搜索中）')
    })
    await h.settle()
    assert.match(h.text(), /搜索命中2/, '重跑后的搜索结果应正常显示')
    const list = h.findAll(n => n.props && n.props.className === 'mopsList' && n.props['aria-label'])[0]
    assert.notEqual(list.props['aria-busy'], 'true', '搜索结束后列表不得永久 aria-busy')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · 回收站共享 store：单飞期间的强制刷新不得丢
// ═══════════════════════════════════════════════════════════════════════════
test('回收站共享 store：首次 /trash 请求未落地时收到 CHANGED 强制刷新，落地后必须补一次并显示新条目', async () => {
  const timers = quarantineTimers()
  const state = { entries: [], trashCalls: 0, releaseFirst: null }
  const entry = n => ({ trashId: 'trash-' + n, sessionId: 'session-t' + n, title: '回收站 ' + n, state: 'trashed', deletedAt: 1, expiresAt: 2 })
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/session/trash')) {
      state.trashCalls += 1
      if (state.trashCalls === 1) {
        return await new Promise(resolve => {
          state.releaseFirst = () => resolve(okRes({ entries: [] }))
        })
      }
      return okRes({ entries: state.entries.slice() })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    assert.equal(await waitFor(async () => {
      await h.settle()
      return typeof state.releaseFirst === 'function'
    }, { timeoutMs: 1500 }), true, '前置：首个 /trash 请求在途')

    // 期间另一处删除了会话 → 广播强制刷新；但旧请求仍在途
    state.entries = [entry(1)]
    h.g.window.dispatchEvent(
      new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: 'session-dead', kind: 'session-delete' } }),
    )
    await h.settle()
    state.releaseFirst()
    await h.settle()
    assert.equal(await waitFor(async () => {
      await h.settle()
      return state.trashCalls >= 2
    }, { timeoutMs: 1500 }), true, '在途请求落地后必须补发一次强制刷新，不得把强制刷新吞掉')
    assert.equal(await waitFor(async () => {
      await h.settle()
      return h.findAll(n => n.props && n.props.className === 'mopsTrashChip').length === 1
    }, { timeoutMs: 1500 }), true, '强制刷新后的新条目必须体现在胶囊上')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · 合并客户端 manager Dialog（独立真执行，0.80.3 报告 §5 指出缺失）
// ═══════════════════════════════════════════════════════════════════════════
function captureDocumentKeys(h) {
  const handlers = []
  h.document.addEventListener = (type, fn) => handlers.push({ type, fn })
  h.document.removeEventListener = (type, fn) => {
    const at = handlers.findIndex(x => x.type === type && x.fn === fn)
    if (at >= 0) handlers.splice(at, 1)
  }
  return handlers
}

function pressKey(handlers, key, extra = {}) {
  const event = {
    key,
    prevented: false,
    stopped: false,
    preventDefault() { this.prevented = true },
    stopPropagation() { this.stopped = true },
    ...extra,
  }
  for (const { type, fn } of [...handlers]) if (type === 'keydown') fn(event)
  return event
}

function fakeButton(h, name) {
  return {
    name,
    isConnected: true,
    disabled: false,
    offsetWidth: 24,
    offsetHeight: 24,
    getAttribute: () => null,
    getClientRects: () => [],
    focus() { h.document.activeElement = this },
  }
}

function fakeScope(h, buttons) {
  return {
    buttons,
    focusCount: 0,
    querySelectorAll() { return buttons },
    contains(node) { return buttons.includes(node) },
    focus() {
      this.focusCount += 1
      h.document.activeElement = this
    },
  }
}

function managerDialogBackend() {
  const fetch = async url => {
    const u = String(url)
    if (u.endsWith('/agent-tools')) return okRes({ value: { available: false, tools: [], reason: 'none' } })
    if (u.endsWith('/list')) return okRes({ value: { sessions: [] } })
    return okRes({ value: {} })
  }
  return fetch
}

test('manager 确认 Dialog：初始焦点、背景 inert/aria-hidden、Tab 陷阱、Esc 与归还焦点（真执行）', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: managerDialogBackend() })
  const handlers = captureDocumentKeys(h)
  try {
    const Dialog = h.api.__test.managerDialog
    assert.equal(typeof Dialog, 'function', '合并客户端 manager Dialog 必须可独立真执行')
    let closed = 0
    const props = {
      open: false,
      title: '永久删除所选会话？',
      children: '确认删除这段会话？',
      footer: null,
      onClose: () => {
        closed += 1
        props.open = false
      },
    }
    h.mount(Dialog, props)
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.role === 'dialog').length, 0, 'open=false 时不渲染')

    // 先打开一次拿到稳定的 ref 对象（根组件 hooks 跨渲染保持）；再关闭后填入
    // 「提交阶段后的 DOM 替身」，随后重新打开让 effect 走真实焦点/背景隔离路径。
    props.open = true
    h.flush()
    const dialogNode = h.findAll(n => n.props && n.props.className === 'ssm-dialog' && n.props.role === 'dialog')[0]
    const overlayNode = h.findAll(n => n.props && n.props.className === 'ssm-overlay')[0]
    assert.ok(dialogNode && overlayNode, 'open=true 时必须渲染 overlay/dialog')
    assert.equal(dialogNode.props['aria-modal'], 'true')
    assert.equal(dialogNode.props['aria-label'], '永久删除所选会话？', 'Dialog 必须挂本地化标题')
    assert.equal(typeof dialogNode.props.tabIndex, 'number', '对话框容器必须可编程聚焦（tabIndex=-1）')
    assert.ok(dialogNode.props.ref && overlayNode.props.ref, 'Dialog 需要 dialog/overlay ref 供焦点与背景隔离使用')
    const dRef = dialogNode.props.ref
    const oRef = overlayNode.props.ref

    // Esc 触发 onClose（不直接改 props，由 onClose 回调把 open 置 false 后重渲染）
    const esc0 = pressKey(handlers, 'Escape')
    assert.equal(esc0.stopped, true, 'Esc 必须被 Dialog 消费')
    assert.equal(closed, 1, 'Esc 必须调用 onClose')
    h.flush()
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.role === 'dialog').length, 0, '关闭后不再渲染对话框')

    const b1 = fakeButton(h, 'cancel')
    const b2 = fakeButton(h, 'confirm')
    const scope = fakeScope(h, [b1, b2])
    dRef.current = scope
    const bg1 = h.document.createElement('div')
    bg1.className = 'bg-one'
    const bg2 = h.document.createElement('main')
    bg2.className = 'bg-two'
    h.document.body.appendChild(bg1)
    h.document.body.appendChild(bg2)
    const overlayStub = h.document.createElement('div')
    overlayStub.className = 'overlay-stub'
    h.document.body.appendChild(overlayStub)
    oRef.current = overlayStub
    const trigger = fakeButton(h, 'trigger')
    h.document.activeElement = trigger
    props.open = true
    h.flush()
    await h.settle()

    assert.equal(h.document.activeElement, scope, '打开后初始焦点必须进入对话框容器')
    assert.equal(bg1.getAttribute('inert'), '', '背景节点必须 inert')
    assert.equal(bg1.getAttribute('aria-hidden'), 'true')
    assert.equal(bg2.getAttribute('aria-hidden'), 'true')
    assert.equal(overlayStub.getAttribute('inert'), null, 'overlay 自己不能被隔离')

    let ev = pressKey(handlers, 'Tab')
    assert.equal(ev.prevented, true, '焦点在容器上时 Tab 必须拦截')
    assert.equal(h.document.activeElement, b1, 'Tab 落到首项')
    h.document.activeElement = b2
    ev = pressKey(handlers, 'Tab')
    assert.equal(ev.prevented, true)
    assert.equal(h.document.activeElement, b1, '末项 Tab 回到首项')
    h.document.activeElement = b1
    ev = pressKey(handlers, 'Tab', { shiftKey: true })
    assert.equal(ev.prevented, true)
    assert.equal(h.document.activeElement, b2, '首项 Shift+Tab 回到末项')
    h.document.activeElement = fakeButton(h, 'outside')
    ev = pressKey(handlers, 'Tab')
    assert.equal(ev.prevented, true, '焦点在对话框外时 Tab 必须拉回')
    assert.equal(h.document.activeElement, b1, '外部焦点 Tab 拉回首项')

    ev = pressKey(handlers, 'Escape')
    assert.equal(ev.stopped, true, 'Esc 必须被对话框消费')
    assert.equal(closed, 2)
    h.flush()
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.role === 'dialog').length, 0, 'Esc 关闭确认框')
    assert.equal(bg1.hasAttribute('inert'), false, '关闭后背景 inert 必须还原')
    assert.equal(bg1.hasAttribute('aria-hidden'), false)
    assert.equal(bg2.hasAttribute('inert'), false)
    assert.equal(h.document.activeElement, trigger, '关闭后焦点归还触发元素')
  } finally {
    h.dispose()
    timers.restore()
  }
})
