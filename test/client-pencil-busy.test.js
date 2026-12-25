/**
 * 0.80.2 · 铅笔编辑按钮 busy 门控与请求去重（审计 P2-1）。
 *
 * 点击铅笔后必须同步打 `data-mops-busy="1"` 并禁用；scan 每帧同步按钮状态时
 * 不得在加载中重新启用。单次点击只允许发出 1 次 `/messages`（`ensureAssign(force)`
 * 已经取过数，不能再补一次 `fetchRows(force)`）。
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

const payload = {
  running: false,
  session: { id: BARE, title: 't' },
  cursor: 10,
  messages: [
    {
      seq: 5,
      type: 'user/message',
      role: 'user',
      id: 'A',
      snippet: '消息A',
      fullText: '消息A',
      sourceKind: 'user',
      visible: true,
      shadowed: false,
      ownShadowed: false,
      editShadowed: false,
    },
    {
      seq: 9,
      type: 'assistant/message',
      role: 'assistant',
      id: 'B',
      snippet: '答',
      fullText: '答',
      visible: true,
      shadowed: false,
      turn: 1,
      step: 1,
    },
  ],
}

function buildBlock(document) {
  const block = new El('div')
  block.className = 'EvIC1a_flowItem'
  block.setAttribute('data-chat-flow-kind', 'user')
  block.setAttribute('data-chat-node-key', '13:input-messageA')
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

test('铅笔点击：同步 busy+禁用；scan 期间不重新启用；单次点击只发 1 次 /messages', async () => {
  const timers = quarantineTimers()
  let gate = false
  const pending = []
  const calls = []
  const fetchImpl = async url => {
    const s = String(url)
    calls.push(s)
    if (s.startsWith('/api/message-ops/messages')) {
      const body = s.includes('since=') ? { ok: true, messages: [], total: 2, cursor: 11 } : { ok: true, ...payload }
      if (gate) await new Promise(resolve => pending.push(resolve))
      return { ok: true, status: 200, json: async () => body }
    }
    if (s.startsWith('/api/message-ops/stage/state')) return { ok: true, status: 200, json: async () => ({ ok: true, stage: null }) }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const h = mountClient(src, { fetch: fetchImpl })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID, useSessions: () => ({ byId: {} }) })
    await h.settle()
    const { block, actions } = buildBlock(h.document)
    h.g.window.dispatchEvent({ type: 'scroll' })
    const primed = await waitFor(() => block.getAttribute('data-mops-seq') === '5' && !!actions.querySelector('.mopsUserEdit'))
    assert.ok(primed, '前提：注入器完成打标并注入铅笔按钮')

    const editBtn = actions.querySelector('.mopsUserEdit')
    gate = true
    calls.length = 0
    editBtn.dispatch('click')
    await waitFor(() => pending.length >= 1)
    assert.equal(editBtn.disabled, true, '点击后必须立刻禁用')
    assert.equal(editBtn.getAttribute('data-mops-busy'), '1', '点击后必须同步打 data-mops-busy=1')

    // 加载中触发 scan（scroll → rAF → scan → syncEnabled）：不得重新启用
    h.g.window.dispatchEvent({ type: 'scroll' })
    await new Promise(resolve => setTimeout(resolve, 30))
    await h.settle()
    assert.equal(editBtn.disabled, true, 'scan 期间按钮必须保持禁用')
    assert.equal(editBtn.getAttribute('data-mops-busy'), '1', 'scan 期间 busy 属性必须保留')
    assert.equal(block.querySelector('.mopsIeWrap'), null, '取数尚未返回时不得打开编辑器')

    // 第二次点击（即使事件被程序化派发）也不能再起一条取数链
    editBtn.dispatch('click')
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(calls.filter(u => u.startsWith('/api/message-ops/messages')).length, 1, '重复点击不得发第二次 /messages')
    assert.equal(pending.length, 1, '单次点击只应有 1 个在途 /messages')

    gate = false
    for (const resolve of pending.splice(0)) resolve()
    const opened = await waitFor(() => !!block.querySelector('.mopsIeWrap'))
    await h.settle()
    assert.ok(opened, '取数返回后必须打开编辑器')
    assert.equal(calls.filter(u => u.startsWith('/api/message-ops/messages')).length, 1, '单次点击只发 1 次 /messages')
    assert.equal(editBtn.hasAttribute('data-mops-busy'), false, 'finally 必须清理 busy 属性')
  } finally {
    h.dispose()
    timers.restore()
  }
})
