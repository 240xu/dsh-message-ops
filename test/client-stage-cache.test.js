/**
 * 0.80.2 · 面板读缓存命中时不丢 stage 摘要（审计 P1-2）。
 *
 * `loadPanelMessages` 的 `__panelMessages` 缓存条目必须保存 `stage`；注入器
 * `fetchRows` / `__refreshSurface` 缓存命中分支不能依赖不存在的 `cached.data.stage`。
 * stage/cancel 本地变化后缓存必须同步更新，避免命中旧摘要把 staged 行放出来
 * 或注入可用按钮。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { El } from './_dom.js'
import { readSource } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const BARE = 'aaaaaaaa-1111-4222-8333-444455556666'
const SID = 'session-' + BARE
const DOCK_ID = 'message-ops-revert-dock'
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const userRow = (seq, id, extra = {}) => ({
  seq,
  type: 'user/message',
  role: 'user',
  id,
  sourceKind: 'user',
  visible: true,
  shadowed: false,
  ownShadowed: false,
  editShadowed: false,
  snippet: '问' + seq,
  fullText: '问' + seq,
  time: 1790000000000 + seq,
  ...extra,
})

function buildBlock(document, id) {
  const block = new El('div')
  block.className = 'EvIC1a_flowItem'
  block.setAttribute('data-chat-flow-kind', 'user')
  block.setAttribute('data-chat-node-key', '13:input-message' + id)
  const row = new El('div')
  row.className = 'Sixlwa_userRow'
  const stack = new El('div')
  stack.className = 'Sixlwa_userStack'
  const actions = new El('div')
  actions.className = 'xzv4MW_actions'
  const copy = new El('button')
  copy.className = 'copyBtn'
  copy.textContent = 'Copy'
  actions.appendChild(copy)
  row.appendChild(stack)
  row.appendChild(actions)
  block.appendChild(row)
  document.body.appendChild(block)
  return { block, actions }
}

const messageCalls = h => h.fetchCalls.filter(c => String(c.url).startsWith('/api/message-ops/messages'))

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 缓存命中仍应用 stage：staged 行隐藏，不注入可用按钮
// ═══════════════════════════════════════════════════════════════════════════
test('缓存命中保留 stage：staged 行仍隐藏且动作按钮不可用（零额外 /messages 请求）', async () => {
  const timers = quarantineTimers()
  const serverStage = { kind: 'revert', seq: 4, upToSeq: null, createdAt: 1, commitAt: 2, expiresAt: 3 }
  const payload = {
    running: false,
    session: { id: BARE, title: 't' },
    cursor: 10,
    stageSupported: true,
    stage: serverStage,
    messages: [userRow(1, 'A'), userRow(4, 'B')],
  }
  const h = mountClient(src, {
    fetch: async url => {
      const s = String(url)
      if (s.startsWith('/api/message-ops/messages')) return okRes(payload)
      if (s.startsWith('/api/message-ops/stage/state')) return okRes({ stage: serverStage })
      return okRes({})
    },
  })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID, useSessions: () => ({ byId: {} }) })
    await h.settle()
    const before = messageCalls(h).length
    assert.equal(before, 1, '前提：贴条首拉已把 full 行表与 stage 写入读缓存')

    const { block, actions } = buildBlock(h.document, 'B')
    h.g.window.dispatchEvent({ type: 'scroll' })
    const hiddenOk = await waitFor(() => block.getAttribute('hidden') === 'until-found')
    await h.settle()
    assert.ok(hiddenOk, '缓存命中必须按缓存的 stage 把 staged 行隐藏；hidden=' + block.getAttribute('hidden'))
    assert.equal(messageCalls(h).length, before, '缓存命中不得额外重拉 /messages')

    // 不注入可用按钮：存在也必须禁用（隐藏块上的按钮不可操作）
    for (const sel of ['.mopsUserRevert', '.mopsUserEdit']) {
      const btn = actions.querySelector(sel)
      if (btn) assert.equal(btn.disabled, true, `${sel} 在 staged/hidden 行上必须不可用`)
    }
    assert.equal(block.querySelector('.mopsIeWrap'), null, 'staged 行不得挂载编辑器')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · stage / cancel 更新缓存 stage（不把旧 stage 留在 full 缓存里）
// ═══════════════════════════════════════════════════════════════════════════
test('本地 stage/cancel 更新读缓存 stage：缓存命中隐藏 staged 行，撤销后恢复可见', async () => {
  const timers = quarantineTimers()
  const state = { stage: null, posts: [] }
  const rows = () => [
    userRow(1, 'A'),
    userRow(4, 'B', state.stage ? {} : {}),
  ]
  const fetchImpl = async (url, init) => {
    const s = String(url)
    const method = (init && init.method) || 'GET'
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: 't', confirmTitle: 't' },
        running: false,
        total: 2,
        cursor: 10,
        stageSupported: true,
        stage: state.stage,
        messages: rows(),
      })
    }
    if (s.startsWith('/api/message-ops/stage/state')) return okRes({ stage: state.stage })
    if (s === '/api/message-ops/stage' && method === 'POST') {
      const body = JSON.parse(init.body)
      state.posts.push(body)
      state.stage = { kind: body.kind, seq: body.seq, upToSeq: null, createdAt: 1, commitAt: 2, expiresAt: 3 }
      return okRes({ stage: state.stage })
    }
    if (s === '/api/message-ops/stage/cancel') {
      state.posts.push({ cancel: true })
      state.stage = null
      return okRes({ cancelled: true })
    }
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    return okRes({})
  }
  const h = mountClient(src, { fetch: fetchImpl })
  try {
    // 先挂 dock 建立 __currentSessionId + full 缓存（stage:null）
    h.mount(h.component(DOCK_ID), { sessionId: SID, useSessions: () => ({ byId: {} }) })
    await h.settle()
    // 再挂面板（单根 runtime 替换；__currentSessionId 保留）打开会话
    h.mount(h.component(PANEL), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: 't' } }))
    await h.settle()

    // 面板里对 #4 执行 stage revert
    const row4 = h.findAll(n => n.props && n.props.id === 'mops-opt-4')[0]
    assert.ok(row4, '面板必须渲染 #4')
    h.click(row4)
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && /回滚到此条|Revert to here/.test(h.textOf(n)))[0])
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && /确认回滚|Confirm revert/.test(h.textOf(n)))[0])
    await h.settle(15)
    assert.equal(state.stage && state.stage.seq, 4, '前提：stage 已建立')

    const { block, actions } = buildBlock(h.document, 'B')
    h.g.window.dispatchEvent({ type: 'scroll' })
    const hiddenOk = await waitFor(() => block.getAttribute('hidden') === 'until-found')
    await h.settle()
    assert.ok(hiddenOk, '本地 stage 后缓存命中也必须隐藏 staged 行；hidden=' + block.getAttribute('hidden'))
    for (const sel of ['.mopsUserRevert', '.mopsUserEdit']) {
      const btn = actions.querySelector(sel)
      if (btn) assert.equal(btn.disabled, true, `${sel} 在 staged 行上必须不可用`)
    }

    // 撤销 stage → 缓存 stage 必须同步清空，行恢复可见
    h.click(h.findAll(n => n.type === 'button' && /撤销|Undo/.test(h.textOf(n)))[0])
    await h.settle(15)
    assert.equal(state.stage, null, '前提：stage 已撤销')
    h.g.window.dispatchEvent({ type: 'scroll' })
    const shownOk = await waitFor(() => !block.hasAttribute('hidden'))
    await h.settle()
    assert.ok(shownOk, '撤销 stage 后缓存 stage 必须清空，行恢复可见；hidden=' + block.getAttribute('hidden'))
  } finally {
    h.dispose()
    timers.restore()
  }
})
