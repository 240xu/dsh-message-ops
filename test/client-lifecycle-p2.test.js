/**
 * client-ui-hunter P2-8 · 客户端生命周期 / 内存 / 共享请求真执行回归。
 *
 * 覆盖：
 *   · `__stagedDrafts` 跟踪表有界：TTL、条数上限、会话删除、草稿清空/变更、插件卸载；
 *   · 回收站两个入口同时挂载时只发一份 `/prefs` / `/session/trash`，
 *     仅有当前位置的入口订阅数据，位置切换后自愈且复用共享结果；
 *   · 5 分钟兜底刷新在每次重拉后续约（旧实现单次 setTimeout 不续约）；
 *   · 同一会话多个 `MsgSlotActions` 共享同一个 InputActions 时，卸载任一实例不得清空登记。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers, captureTimers } from './_timers.js'

const src = readSource()
const CHIP_ID = 'message-ops-trash-chip'
const SIDEBAR_ID = 'message-ops-trash'
const CHANGED_EVENT = 'dsh-message-ops:changed'
const NEWSID = 'session-11111111-1111-4222-8333-444455556666'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

function trashBackend({ entries = [], location = 'floating' } = {}) {
  const state = { entries: entries.slice(), location, prefsCalls: 0, trashCalls: 0 }
  const fetch = async url => {
    const u = String(url)
    if (u.startsWith('/api/message-ops/prefs')) {
      state.prefsCalls += 1
      return okRes({ prefs: { v: 1, trashLocation: state.location } })
    }
    if (u.startsWith('/api/message-ops/session/trash')) {
      state.trashCalls += 1
      return okRes({ entries: state.entries.slice() })
    }
    return okRes({})
  }
  return { state, fetch }
}

const entry = n => ({
  trashId: 'trash-' + n,
  sessionId: 'session-trash' + n,
  title: '回收站会话 ' + n,
  expiresAt: 1796651844395,
  state: 'pending-move',
})

// ═══════════════════════════════════════════════════════════════════════════
// 1 · __stagedDrafts 生命周期
// ═══════════════════════════════════════════════════════════════════════════
test('__stagedDrafts：TTL 过期后只清理追踪表，不清掉用户草稿', () => {
  const h = mountClient(src, { fetch: async () => okRes({}) })
  const api = h.api.__test
  const realNow = Date.now
  let now = 1_700_000_000_000
  Date.now = () => now
  try {
    assert.equal(api.stageDraft(NEWSID, '很长很长'.repeat(100)), true, 'stageDraft 写入真实草稿')
    assert.equal(api.peekStagedDrafts().count, 1)
    now += api.STAGED_DRAFT_TTL_MS + 1
    api.pruneStagedDrafts()
    assert.equal(api.peekStagedDrafts().count, 0, '过期条目必须从追踪表清掉')
    const stored = JSON.parse(h.g.localStorage.getItem('dsh.conversation.' + NEWSID))
    assert.equal(stored.draft, '很长很长'.repeat(100), '用户草稿仍然保留（不能在 TTL 后擅自删除）')
    assert.equal(api.clearStagedDraft(NEWSID, '很长很长'.repeat(100)), false, '过期后不再替用户清草稿')
  } finally {
    Date.now = realNow
    h.dispose()
  }
})

test('__stagedDrafts：条数封顶，淘汰最旧会话；最新条目仍能正常清理', () => {
  const h = mountClient(src, { fetch: async () => okRes({}) })
  const api = h.api.__test
  try {
    const max = api.STAGED_DRAFT_MAX
    assert.ok(Number.isSafeInteger(max) && max > 0, '必须导出可用的上限常量')
    for (let i = 0; i <= max; i += 1) {
      const sid = 'session-' + i
      assert.equal(api.stageDraft(sid, 'text-' + i), true)
    }
    assert.equal(api.peekStagedDrafts().count, max, '追踪表不得超过上限')
    const oldest = 'session-0'
    assert.equal(api.clearStagedDraft(oldest, 'text-0'), false, '最旧条目已被淘汰（不再自动清草稿）')
    assert.equal(JSON.parse(h.g.localStorage.getItem('dsh.conversation.' + oldest)).draft, 'text-0')
    const newest = 'session-' + max
    assert.equal(api.clearStagedDraft(newest, 'text-' + max), true, '最新条目仍在追踪，可正常清理')
    assert.equal(JSON.parse(h.g.localStorage.getItem('dsh.conversation.' + newest)).draft, '')
  } finally {
    h.dispose()
  }
})

test('__stagedDrafts：会话删除事件 / 草稿被清空后清理追踪', () => {
  const h = mountClient(src, { fetch: async () => okRes({}) })
  const api = h.api.__test
  try {
    api.stageDraft(NEWSID, '待发文本')
    assert.equal(api.peekStagedDrafts().count, 1)
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: NEWSID, kind: 'session-delete' } }))
    assert.equal(api.peekStagedDrafts().count, 0, '会话被删除后追踪条目必须清掉')
    assert.equal(JSON.parse(h.g.localStorage.getItem('dsh.conversation.' + NEWSID)).draft, '待发文本', '不删用户草稿本体')

    // 草稿被清空（用户在输入框里删空）→ 下一次 prune 清掉追踪，避免长文本继续驻留。
    api.stageDraft(NEWSID, '还有一份')
    h.g.localStorage.setItem('dsh.conversation.' + NEWSID, JSON.stringify({ draft: '' }))
    api.pruneStagedDrafts()
    assert.equal(api.peekStagedDrafts().count, 0, '本地草稿已空 → 追踪条目应被清理')
  } finally {
    h.dispose()
  }
})

test('__stagedDrafts：插件卸载清理追踪表（不泄漏长文本）', () => {
  const h = mountClient(src, { fetch: async () => okRes({}) })
  try {
    h.api.__test.stageDraft(NEWSID, '卸载前文本')
    assert.equal(h.api.__test.peekStagedDrafts().count, 1)
    h.unload()
    assert.equal(h.api.__test.peekStagedDrafts().count, 0, '卸载后不得继续持有会话文本')
  } finally {
    h.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · 回收站入口共享请求 / 按需订阅 / 5 分钟续约
// ═══════════════════════════════════════════════════════════════════════════
test('回收站两个入口同时挂载：只发一份 /prefs 与 /trash，仅当前位置入口订阅', async () => {
  const timers = quarantineTimers()
  const be = trashBackend({ entries: [entry(1), entry(2)], location: 'floating' })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mountMany([
      [h.component(CHIP_ID), {}],
      [h.component(SIDEBAR_ID), { wide: true }],
    ])
    await h.settle()
    assert.equal(be.state.prefsCalls, 1, '两个入口同时挂载只能发一份 /prefs')
    assert.equal(be.state.trashCalls, 1, '只有 floating 入口应拉取 /session/trash')
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashChip').length, 1)
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashShortcut').length, 0)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('回收站位置偏好切换：对应入口自愈出现，且复用共享条目（不重复请求）', async () => {
  const timers = quarantineTimers()
  const be = trashBackend({ entries: [entry(1)], location: 'floating' })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mountMany([
      [h.component(CHIP_ID), {}],
      [h.component(SIDEBAR_ID), { wide: true }],
    ])
    await h.settle()
    assert.equal(be.state.trashCalls, 1)

    be.state.location = 'sidebar'
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { kind: 'prefs' } }))
    await h.settle()
    assert.equal(be.state.prefsCalls, 2, '偏好变更后重读一次（两个入口的刷新合并为一发）')
    assert.equal(be.state.trashCalls, 1, '位置切换复用共享结果，不得重复拉取 /session/trash')
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashChip').length, 0, '旧位置入口消失')
    const shortcut = h.findAll(n => n.props && n.props.className === 'mopsTrashShortcut')
    assert.equal(shortcut.length, 1, '新位置入口自愈出现')
    assert.match(String(shortcut[0].props['aria-label']), /1/)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('回收站：初始偏好为 sidebar 时不得先按默认 floating 白拉一次 /trash', async () => {
  const timers = quarantineTimers()
  const be = trashBackend({ entries: [entry(1)], location: 'sidebar' })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mountMany([
      [h.component(CHIP_ID), {}],
      [h.component(SIDEBAR_ID), { wide: true }],
    ])
    await h.settle()
    assert.equal(be.state.prefsCalls, 1)
    assert.equal(be.state.trashCalls, 1, '偏好未落定前不应按默认值拉取，最终只应拉一次')
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashShortcut').length, 1)
    assert.equal(h.findAll(n => n.props && n.props.className === 'mopsTrashChip').length, 0)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('回收站：5 分钟兜底刷新在重拉后续约（旧实现单次 setTimeout 不续约）', async () => {
  const clean = quarantineTimers()
  const cap = captureTimers({ minDelay: 300000, maxDelay: 300000 })
  const be = trashBackend({ entries: [entry(1)], location: 'floating' })
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(CHIP_ID), {})
    await h.settle()
    assert.equal(be.state.trashCalls, 1)
    assert.equal(cap.live.length, 1, '应排程一个 5 分钟兜底定时器')
    const first = cap.live[0]
    first.cleared = true
    await first.fn()
    await h.settle()
    assert.equal(be.state.trashCalls, 2, '5 分钟到点必须重拉一次')
    assert.equal(cap.live.length, 1, '重拉后必须续约下一个 5 分钟兜底（不能只排一次）')
    const second = cap.live[0]
    second.cleared = true
    await second.fn()
    await h.settle()
    assert.equal(be.state.trashCalls, 3, '第二个 5 分钟到点仍应继续重拉')
    assert.equal(cap.live.length, 1, '持续续约')
  } finally {
    cap.restore()
    clean.restore()
    h.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · InputActions 多实例登记
// ═══════════════════════════════════════════════════════════════════════════
test('InputActions：同会话多个 MsgSlotActions 卸载任一不得清掉共享登记', () => {
  const h = mountClient(src, { fetch: async () => okRes({}) })
  const api = h.api.__test
  try {
    const ia = { setDraft() {}, persistDraft() {}, submit() {} }
    api.rememberInputActions(NEWSID, ia)
    api.rememberInputActions(NEWSID, ia) // 第二条 AI 消息的 MsgSlotActions 实例
    api.forgetInputActions(NEWSID, ia) // 卸载其中一条
    assert.equal(api.inputActionsFor(NEWSID), ia, '另一个实例仍挂载：登记必须保留')
    api.forgetInputActions(NEWSID, ia)
    assert.equal(api.inputActionsFor(NEWSID), null, '最后一个实例也卸载后才移除')
  } finally {
    h.dispose()
  }
})

test('InputActions：同会话不同实例依次挂载时，卸载最新实例回退到仍在挂载的旧实例', () => {
  const h = mountClient(src, { fetch: async () => okRes({}) })
  const api = h.api.__test
  try {
    const oldIa = { setDraft() {}, name: 'old' }
    const newIa = { setDraft() {}, name: 'new' }
    api.rememberInputActions(NEWSID, oldIa)
    api.rememberInputActions(NEWSID, newIa)
    assert.equal(api.inputActionsFor(NEWSID), newIa, '最新实例优先')
    api.forgetInputActions(NEWSID, newIa)
    assert.equal(api.inputActionsFor(NEWSID), oldIa, '最新卸载后仍有旧实例存活，不得变成 null')
    api.forgetInputActions(NEWSID, oldIa)
    assert.equal(api.inputActionsFor(NEWSID), null)
  } finally {
    h.dispose()
  }
})
