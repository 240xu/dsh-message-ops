/**
 * 0.80.13 · 直连/外部删除会话后回收站胶囊刷新（回焦 / 回页 / pageshow）。
 *
 * 背景：面板删除走 `emitChanged({kind:'session-delete'})`，共享 store 立即重拉；
 * 但外部/直连 `POST /api/message-ops/session/delete` 不经过插件事件总线，只能等
 * 5 分钟兜底。用户在别处删完切回标签页时，胶囊应通过公开的窗口恢复信号
 * （focus / visibilitychange(visible) / pageshow）强制刷新 `/session/trash`：
 *   · 只在共享 store 有订阅者时绑定，最后一个订阅者释放时解绑；
 *   · 用最小间隔节流（2–5s）防止焦点风暴 / 标签页抖动；
 *   · 失败保留旧条目并显示 stale 警告（与既有语义一致）；
 *   · 不改变 CHANGED_EVENT / XTAB / 5 分钟兜底。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const CHIP_ID = 'message-ops-trash-chip'
const SIDEBAR_ID = 'message-ops-trash'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

const entry = n => ({
  trashId: 'trash-' + n,
  sessionId: 'session-trash' + n,
  title: '回收站会话 ' + n,
  expiresAt: 1796651844395,
  state: 'trashed',
})

function makeBackend({ entries = [entry(1)], location = 'floating' } = {}) {
  const state = { entries: entries.slice(), calls: 0, fail: false, gate: null }
  const fetch = async url => {
    const u = String(url)
    if (u.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: location } })
    if (u.startsWith('/api/message-ops/session/trash')) {
      state.calls += 1
      if (state.gate) await state.gate
      if (state.fail) return res(500, { ok: false, error: 'trash down' })
      return okRes({ entries: state.entries.slice() })
    }
    return okRes({})
  }
  return { state, fetch }
}

const chipOf = h =>
  h.findAll(n => n.props && String(n.props.className || '').includes('mopsTrashChip'))[0]

const fireFocus = h => h.g.window.dispatchEvent(new h.g.CustomEvent('focus'))
const firePageshow = h => h.g.window.dispatchEvent(new h.g.CustomEvent('pageshow'))
const fireVisibility = (h, state) => {
  h.document.visibilityState = state
  h.document._dispatch('visibilitychange')
}

test('直连删除后窗口重新聚焦（focus）：无需插件事件，胶囊重拉并更新计数', async () => {
  const timers = quarantineTimers()
  const be = makeBackend({ entries: [entry(1)] })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(be.state.calls, 1, '挂载只拉一次 /session/trash')
    assert.match(String(chipOf(h).props['aria-label']), /1/)

    // 外部直连 POST /session/delete 新增一条回收站条目（不派发 CHANGED_EVENT）
    be.state.entries = [entry(1), entry(2)]
    fireFocus(h)
    await h.settle()
    assert.equal(be.state.calls, 2, 'focus 必须强制重拉一次 /session/trash')
    assert.match(String(chipOf(h).props['aria-label']), /2/, '胶囊计数必须更新为 2')
  } finally {
    timers.restore()
    h.dispose()
  }
})

test('切回页面（visibilitychange → visible）刷新；隐藏时不请求', async () => {
  const timers = quarantineTimers()
  const be = makeBackend({ entries: [entry(1)] })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(be.state.calls, 1)

    be.state.entries = [entry(1), entry(2)]
    fireVisibility(h, 'hidden')
    await h.settle()
    assert.equal(be.state.calls, 1, '页面隐藏时不得请求')

    fireVisibility(h, 'visible')
    await h.settle()
    assert.equal(be.state.calls, 2, '回到可见时必须重拉')
    assert.match(String(chipOf(h).props['aria-label']), /2/)
  } finally {
    timers.restore()
    h.dispose()
  }
})

test('bfcache 恢复（pageshow）同样触发刷新', async () => {
  const timers = quarantineTimers()
  const be = makeBackend({ entries: [entry(1)] })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    be.state.entries = [entry(1), entry(2), entry(3)]
    firePageshow(h)
    await h.settle()
    assert.equal(be.state.calls, 2)
    assert.match(String(chipOf(h).props['aria-label']), /3/)
  } finally {
    timers.restore()
    h.dispose()
  }
})

test('焦点风暴节流：窗口内 focus+visibilitychange+pageshow 只刷新一次，过窗口后再次聚焦可刷新', async () => {
  const timers = quarantineTimers()
  const realNow = Date.now
  let now = 1_800_000_000_000
  Date.now = () => now
  const be = makeBackend({ entries: [entry(1)] })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(be.state.calls, 1)

    be.state.entries = [entry(1), entry(2)]
    fireFocus(h)
    fireVisibility(h, 'visible')
    firePageshow(h)
    fireFocus(h)
    await h.settle()
    assert.equal(be.state.calls, 2, '同一节流窗口内多个恢复信号必须合并成一次请求')

    now += 3001
    be.state.entries = [entry(1), entry(2), entry(3)]
    fireFocus(h)
    await h.settle()
    assert.equal(be.state.calls, 3, '超过节流窗口后允许再次刷新')
    assert.match(String(chipOf(h).props['aria-label']), /3/)
  } finally {
    Date.now = realNow
    timers.restore()
    h.dispose()
  }
})

test('卸载后解绑恢复监听：focus/visibilitychange/pageshow 不再请求', async () => {
  const timers = quarantineTimers()
  const be = makeBackend({ entries: [entry(1)] })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(be.state.calls, 1)
    h.unmount()
    const before = be.state.calls
    fireFocus(h)
    fireVisibility(h, 'visible')
    firePageshow(h)
    await h.settle()
    assert.equal(be.state.calls, before, '无订阅者时恢复信号不得触发请求')
  } finally {
    timers.restore()
    h.dispose()
  }
})

test('侧栏入口同样享有回焦刷新（按偏好 sidebar 时）', async () => {
  const timers = quarantineTimers()
  const be = makeBackend({ entries: [entry(1)], location: 'sidebar' })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(SIDEBAR_ID), { wide: true })
    await h.settle()
    assert.equal(be.state.calls, 1)
    be.state.entries = [entry(1), entry(2)]
    fireFocus(h)
    await h.settle()
    assert.equal(be.state.calls, 2)
    const btn = h.findAll(n => n.type === 'button' && String(n.props.className || '').includes('mopsTrashShortcut'))[0]
    assert.match(String(btn.props['aria-label']), /2/)
  } finally {
    timers.restore()
    h.dispose()
  }
})

test('回焦刷新失败：保留旧条目但无警告/错误态；下次恢复成功后更新计数', async () => {
  const timers = quarantineTimers()
  const realNow = Date.now
  let now = 1_800_000_000_000
  Date.now = () => now
  const be = makeBackend({ entries: [entry(1), entry(2)] })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(be.state.calls, 1)
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashWarn').length, 0)

    be.state.fail = true
    fireFocus(h)
    await h.settle()
    assert.equal(be.state.calls, 2)
    const chip = chipOf(h)
    assert.ok(chip, '失败时保留旧条目入口')
    assert.match(String(chip.props['aria-label']), /2/, '旧计数仍显示')
    assert.equal(chip.props['data-stale'], undefined, '不再标记 stale 错误态')
    assert.doesNotMatch(String(chip.props.title || ''), /trash down|读取失败/)
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashWarn').length, 0, '不显示失败警告')

    be.state.fail = false
    be.state.entries = [entry(1), entry(2), entry(3)]
    now += 3001
    fireFocus(h)
    await h.settle()
    assert.equal(be.state.calls, 3)
    const recovered = chipOf(h)
    assert.match(String(recovered.props['aria-label']), /3/)
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashWarn').length, 0, '成功后警告清除')
  } finally {
    Date.now = realNow
    timers.restore()
    h.dispose()
  }
})

test('首次加载在途时恢复信号不叠加第二次请求；加载完成后回焦仍可刷新', async () => {
  const timers = quarantineTimers()
  const realNow = Date.now
  let now = 1_800_000_000_000
  Date.now = () => now
  let release
  const gate = new Promise(resolve => { release = resolve })
  const be = makeBackend({ entries: [entry(1)] })
  be.state.gate = gate
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(be.state.calls, 1, '首次加载已发出')
    fireFocus(h)
    await h.settle()
    assert.equal(be.state.calls, 1, '首次加载未完成时不得因 focus 再叠一次请求')
    be.state.gate = null
    release()
    await h.settle()
    assert.equal(be.state.calls, 1)
    assert.match(String(chipOf(h).props['aria-label']), /1/)
    now += 3001
    fireFocus(h)
    await h.settle()
    assert.equal(be.state.calls, 2, '加载完成后回焦恢复刷新')
  } finally {
    Date.now = realNow
    timers.restore()
    h.dispose()
  }
})
