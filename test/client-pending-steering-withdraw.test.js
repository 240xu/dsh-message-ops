/**
 * 0.79.0 · 待发送插话（pending steering）撤回入口。
 *
 * 官方聊天 UI 用 `data-pending-steering="true"` 渲染 next-step 队列里的用户插话；
 * 宿主的 QueueDock 只给 next-turn 队列项提供删除按钮，pending steering 气泡没有撤回入口。
 * 本插件在气泡的宿主动作行里注入「撤回」按钮，走官方 `session/state` + `session/updateQueue`
 * RPC 移除该项；不改官方文件。
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const SID = 'session-aaaaaaaa-1111-4222-8333-444455556666'
const PENDING_TEXT = '时间线 · 任务控制\n\n待撤回的 steering 消息'

let timers = null
before(() => {
  timers = quarantineTimers()
})
after(() => {
  timers.restore()
})

const jsonRes = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
})

const rpcOk = value => jsonRes(200, { type: 'server-response', rpcId: 'rpc-test', result: { ok: true, value } })
const rpcErr = (code, message = code) =>
  jsonRes(200, { type: 'server-response', rpcId: 'rpc-test', result: { ok: false, error: { code, message, details: {} } } })

/** 普通用户消息块：flowItem(data-chat-node-key, flow-kind) > userRow > actions。 */
function plantUserBubble(h, { key = '13:input-messageA', text = '普通用户消息' } = {}) {
  const doc = h.document
  const block = doc.createElement('div')
  block.setAttribute('class', 'EvIC1a_flowItem')
  block.setAttribute('data-chat-flow-kind', 'user')
  block.setAttribute('data-chat-node-key', key)
  const row = doc.createElement('div')
  row.setAttribute('class', 'Sixlwa_userRow')
  const stack = doc.createElement('div')
  stack.setAttribute('class', 'Sixlwa_userStack')
  const bubble = doc.createElement('div')
  bubble.setAttribute('class', 've6bba_bubble')
  bubble.textContent = text
  stack.appendChild(bubble)
  const actions = doc.createElement('div')
  actions.setAttribute('class', 'xzv4MW_actions')
  actions.setAttribute('data-clock', 'start')
  const copy = doc.createElement('button')
  copy.setAttribute('class', 'xzv4MW_action')
  copy.setAttribute('aria-label', 'Copy')
  actions.appendChild(copy)
  row.appendChild(stack)
  row.appendChild(actions)
  block.appendChild(row)
  doc.body.appendChild(block)
  return { block, row, bubble, actions, copy }
}

/** 官方的 pending steering 气泡：userRow[data-pending-steering] > bubble + actions。 */
function plantPendingBubble(h, text, opts = {}) {
  const doc = h.document
  const row = doc.createElement('div')
  row.setAttribute('class', 'Sixlwa_userRow')
  row.setAttribute('data-pending-steering', 'true')
  if (opts.echo) row.setAttribute('data-submission-echo', 'true')
  const bubble = doc.createElement('div')
  bubble.setAttribute('data-message-bubble', '')
  bubble.setAttribute('class', 've6bba_bubble')
  bubble.textContent = text
  const actions = doc.createElement('div')
  actions.setAttribute('class', 'xzv4MW_actions')
  actions.setAttribute('data-clock', 'start')
  const copy = doc.createElement('button')
  copy.setAttribute('class', 'xzv4MW_action')
  copy.setAttribute('aria-label', 'Copy')
  actions.appendChild(copy)
  row.appendChild(bubble)
  row.appendChild(actions)
  doc.body.appendChild(row)
  return { row, bubble, actions, copy }
}

/** 安装带可控 fetch 的客户端；挂载 dock 以设置 __currentSessionId。 */
function setup(handler = {}) {
  const requests = []
  const toasts = []
  const fetchImpl = async (url, init) => {
    const u = String(url)
    let body = null
    try {
      body = init && typeof init.body === 'string' ? JSON.parse(init.body) : null
    } catch {
      body = null
    }
    requests.push({ url: u, method: init && init.method, body })
    if (u.startsWith('/api/message-ops/messages')) {
      return jsonRes(200, { ok: true, running: false, messages: [], session: { id: SID } })
    }
    if (u === '/api/session/state' && typeof handler.state === 'function') return handler.state(body, requests)
    if (u === '/api/session/updateQueue' && typeof handler.updateQueue === 'function') return handler.updateQueue(body, requests)
    if (u === '/api/session/state') return rpcOk({ cursor: 1, active: true, running: false, queue: [] })
    if (u === '/api/session/updateQueue') return rpcOk({ accepted: true })
    return jsonRes(200, { ok: true })
  }
  const h = mountClient(src, { fetch: fetchImpl })
  h.g.window.__dshDevkit = {
    toast: (msg, options) => toasts.push({ msg, options: options || {} }),
  }
  h.mount(h.component('message-ops-revert-dock'), { sessionId: SID, useSessions: () => ({ byId: {} }) })
  return { h, requests, toasts }
}

async function triggerScan(h) {
  h.g.window.dispatchEvent({ type: 'scroll' })
  return waitFor(() => true, { timeoutMs: 50, stepMs: 5 })
}

async function settleScan(h, mounted = true) {
  await triggerScan(h)
  await new Promise(resolve => setTimeout(resolve, 30))
  if (mounted) await h.settle(4)
}

test('pending steering 气泡注入撤回按钮；不注入不可用的回滚/编辑按钮', async () => {
  const { h } = setup()
  try {
    const pending = plantPendingBubble(h, PENDING_TEXT)
    const user = plantUserBubble(h)
    await settleScan(h)
    await waitFor(() => !!pending.row.querySelector('.mopsPendingWithdraw'), { timeoutMs: 1000 })

    const withdraw = pending.row.querySelector('.mopsPendingWithdraw')
    assert.ok(withdraw, 'pending steering 气泡必须注入撤回按钮')
    assert.equal(withdraw.tagName, 'BUTTON')
    assert.match(String(withdraw.title), /撤回|withdraw/i)
    assert.ok(withdraw.getAttribute('aria-label'))
    assert.equal(pending.row.querySelector('.mopsUserRevert'), null, 'pending 气泡没有日志 seq，不得注入回滚按钮')
    assert.equal(pending.row.querySelector('.mopsUserEdit'), null, 'pending 气泡不得注入编辑按钮')
    assert.equal(pending.row.hasAttribute('data-mops-unmatched'), false, 'pending 气泡不该被打成 unmatched 用户块')

    const revert = user.row.querySelector('.mopsUserRevert')
    assert.ok(revert, '普通用户消息仍应有回滚按钮')
    assert.ok(user.row.querySelector('.mopsUserEdit'), '普通用户消息仍应有编辑按钮')
    assert.equal(user.row.querySelector('.mopsPendingWithdraw'), null, '普通用户消息不该有撤回 pending 按钮')
  } finally {
    h.dispose()
  }
})

test('本地提交回显（data-submission-echo）不注入撤回按钮', async () => {
  const { h } = setup()
  try {
    const echo = plantPendingBubble(h, PENDING_TEXT, { echo: true })
    await settleScan(h)
    assert.equal(echo.row.querySelector('.mopsPendingWithdraw'), null, '本地 echoed 提交还没有 Host 队列项，不能冒充可撤回')
    assert.equal(echo.row.querySelector('.mopsUserRevert'), null, '本地 echoed 提交没有日志 seq，不得注入回滚按钮')
    assert.equal(echo.row.querySelector('.mopsUserEdit'), null, '本地 echoed 提交没有日志 seq，不得注入编辑按钮')
    assert.equal(echo.row.hasAttribute('data-mops-unmatched'), false, '本地 echoed 提交不该被打成 unmatched 用户块')
  } finally {
    h.dispose()
  }
})

test('本地提交回显（data-submission-echo）悬停时也不注入撤回按钮', async () => {
  const { h } = setup()
  try {
    const echo = plantPendingBubble(h, PENDING_TEXT, { echo: true })
    h.document._dispatch('mouseover', { target: echo.bubble })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(echo.row.querySelector('.mopsPendingWithdraw'), null, '悬停路径同样必须跳过本地 echoed 提交')
    assert.equal(echo.row.querySelector('.mopsUserRevert'), null)
    assert.equal(echo.row.querySelector('.mopsUserEdit'), null)
  } finally {
    h.dispose()
  }
})

test('焦点环用高对比主题令牌，不用低对比 border-l2', () => {
  const rule = src.match(/\.mopsPendingWithdraw:focus-visible[^}]*\}/)?.[0] || ''
  assert.ok(rule, '找不到 .mopsPendingWithdraw:focus-visible 规则')
  assert.match(rule, /outline:2px solid var\(--dsw-alias-brand-primary/, '焦点环必须用高对比品牌/前景令牌')
  assert.doesNotMatch(rule, /--dsw-alias-border-l2/, 'border-l2 在浅/深主题下对比度不足 3:1')
})

test('点击撤回：调用官方 session/state + session/updateQueue，匹配 steering 项并 remove', async () => {
  const state = {
    cursor: 3,
    active: true,
    running: false,
    queue: [
      { id: 'queued-1', placement: 'queued', content: [{ type: 'text', text: '下一轮消息' }] },
      { id: 'steer-1', placement: 'steering', rpcId: 'rpc-1', content: [{ type: 'text', text: PENDING_TEXT }] },
    ],
  }
  const { h, requests, toasts } = setup({
    state: () => rpcOk(state),
    updateQueue: () => rpcOk({ accepted: true }),
  })
  try {
    const pending = plantPendingBubble(h, PENDING_TEXT)
    await settleScan(h)
    await waitFor(() => !!pending.row.querySelector('.mopsPendingWithdraw'), { timeoutMs: 1000 })
    const btn = pending.row.querySelector('.mopsPendingWithdraw')
    btn.dispatch('click')
    await waitFor(() => requests.some(r => r.url === '/api/session/updateQueue'), { timeoutMs: 1000 })
    await waitFor(() => toasts.some(t => /已撤回/.test(t.msg)), { timeoutMs: 1000 })

    const stateReq = requests.find(r => r.url === '/api/session/state')
    assert.ok(stateReq, '必须先查询当前 pending 队列')
    assert.equal(stateReq.method, 'POST')
    assert.equal(stateReq.body.type, 'client-request')
    assert.equal(stateReq.body.method, 'session/state')
    assert.equal(stateReq.body.payload.args.request.sessionId, SID, 'sessionId 必须是当前会话（带 session- 前缀）')
    assert.ok(typeof stateReq.body.rpcId === 'string' && stateReq.body.rpcId.length > 0)

    const upd = requests.find(r => r.url === '/api/session/updateQueue')
    assert.ok(upd, '必须调用官方 updateQueue')
    assert.equal(upd.method, 'POST')
    assert.equal(upd.body.type, 'client-request')
    assert.equal(upd.body.method, 'session/updateQueue')
    assert.equal(upd.body.payload.args.request.sessionId, SID)
    assert.equal(upd.body.payload.args.request.itemId, 'steer-1', '只能移除 placement=steering 的那一条')
    assert.deepEqual(upd.body.payload.args.request.action, { kind: 'remove' })
    assert.ok(toasts.some(t => /已撤回/.test(t.msg)), '成功后必须有反馈')
    assert.equal(btn.disabled, false, '请求结束后按钮恢复可用')
    assert.equal(btn.hasAttribute('data-mops-pending-busy'), false)
  } finally {
    h.dispose()
  }
})

test('多条 pending steering：点击哪条就按文本/顺序匹配哪条 itemId', async () => {
  const queue = [
    { id: 'steer-B', placement: 'steering', content: [{ type: 'text', text: '第二轮插话' }] },
    { id: 'steer-A', placement: 'steering', content: [{ type: 'text', text: '第一轮插话' }] },
  ]
  const { h, requests } = setup({
    state: () => rpcOk({ queue }),
    updateQueue: () => rpcOk({ accepted: true }),
  })
  try {
    const row1 = plantPendingBubble(h, '第一轮插话')
    const row2 = plantPendingBubble(h, '第二轮插话')
    await settleScan(h)
    await waitFor(() => !!row1.row.querySelector('.mopsPendingWithdraw') && !!row2.row.querySelector('.mopsPendingWithdraw'), {
      timeoutMs: 1000,
    })
    row1.row.querySelector('.mopsPendingWithdraw').dispatch('click')
    await waitFor(() => requests.some(r => r.url === '/api/session/updateQueue'), { timeoutMs: 1000 })
    let upd = requests.filter(r => r.url === '/api/session/updateQueue').at(-1)
    assert.equal(upd.body.payload.args.request.itemId, 'steer-A', '按气泡文本匹配对应队列项')

    row2.row.querySelector('.mopsPendingWithdraw').dispatch('click')
    await waitFor(() => requests.filter(r => r.url === '/api/session/updateQueue').length >= 2, { timeoutMs: 1000 })
    upd = requests.filter(r => r.url === '/api/session/updateQueue').at(-1)
    assert.equal(upd.body.payload.args.request.itemId, 'steer-B')
  } finally {
    h.dispose()
  }
})

test('渲染文本与队列文本不一致但数量相等时，按 DOM/队列顺序匹配', async () => {
  const queue = [
    { id: 'steer-1', placement: 'steering', content: [{ type: 'text', text: 'wire 文本一' }] },
    { id: 'steer-2', placement: 'steering', content: [{ type: 'text', text: 'wire 文本二' }] },
  ]
  const { h, requests } = setup({
    state: () => rpcOk({ queue }),
    updateQueue: () => rpcOk({ accepted: true }),
  })
  try {
    const r1 = plantPendingBubble(h, '渲染文本一')
    const r2 = plantPendingBubble(h, '渲染文本二')
    await settleScan(h)
    await waitFor(() => !!r2.row.querySelector('.mopsPendingWithdraw'), { timeoutMs: 1000 })
    r2.row.querySelector('.mopsPendingWithdraw').dispatch('click')
    await waitFor(() => requests.some(r => r.url === '/api/session/updateQueue'), { timeoutMs: 1000 })
    const upd = requests.find(r => r.url === '/api/session/updateQueue')
    assert.equal(upd.body.payload.args.request.itemId, 'steer-2', '第二个气泡必须匹配第二条队列项')
  } finally {
    h.dispose()
  }
})

test('找不到对应队列项：提示未匹配，零 updateQueue 请求', async () => {
  const { h, requests, toasts } = setup({
    state: () => rpcOk({ queue: [{ id: 'steer-1', placement: 'steering', content: [{ type: 'text', text: '另一条' }] }] }),
  })
  try {
    const r1 = plantPendingBubble(h, '气泡一')
    const r2 = plantPendingBubble(h, '气泡二')
    await settleScan(h)
    await waitFor(() => !!r1.row.querySelector('.mopsPendingWithdraw'), { timeoutMs: 1000 })
    r1.row.querySelector('.mopsPendingWithdraw').dispatch('click')
    await waitFor(() => toasts.length > 0, { timeoutMs: 1000 })
    assert.equal(requests.filter(r => r.url === '/api/session/updateQueue').length, 0)
    assert.ok(toasts.some(t => /找不到|匹配/.test(t.msg)), '必须告知用户无法匹配队列项')
  } finally {
    h.dispose()
  }
})

test('队列项已不存在（session/queue-item-not-found）：提示已发送/已撤回，按钮恢复可用', async () => {
  const { h, requests, toasts } = setup({
    state: () => rpcOk({ queue: [{ id: 'steer-1', placement: 'steering', content: [{ type: 'text', text: PENDING_TEXT }] }] }),
    updateQueue: () => rpcErr('session/queue-item-not-found', 'queued item is no longer pending'),
  })
  try {
    const pending = plantPendingBubble(h, PENDING_TEXT)
    await settleScan(h)
    await waitFor(() => !!pending.row.querySelector('.mopsPendingWithdraw'), { timeoutMs: 1000 })
    const btn = pending.row.querySelector('.mopsPendingWithdraw')
    btn.dispatch('click')
    await waitFor(() => toasts.length > 0, { timeoutMs: 1000 })
    assert.ok(requests.some(r => r.url === '/api/session/updateQueue'))
    assert.ok(toasts.some(t => /已不存在|已发送|已撤回/.test(t.msg)), 'queue-item-not-found 必须有明确提示')
    assert.equal(btn.disabled, false)
  } finally {
    h.dispose()
  }
})

test('session/state 失败：显示错误反馈，零 updateQueue 请求，按钮恢复可用', async () => {
  const { h, requests, toasts } = setup({
    state: () => jsonRes(500, { error: 'boom' }),
  })
  try {
    const pending = plantPendingBubble(h, PENDING_TEXT)
    await settleScan(h)
    await waitFor(() => !!pending.row.querySelector('.mopsPendingWithdraw'), { timeoutMs: 1000 })
    const btn = pending.row.querySelector('.mopsPendingWithdraw')
    btn.dispatch('click')
    await waitFor(() => toasts.length > 0, { timeoutMs: 1000 })
    assert.equal(requests.filter(r => r.url === '/api/session/updateQueue').length, 0)
    assert.ok(toasts.some(t => /撤回失败|失败/.test(t.msg)))
    assert.equal(btn.disabled, false)
  } finally {
    h.dispose()
  }
})

test('请求进行中：按钮禁用且重复点击不会发出第二个 updateQueue', async () => {
  let releaseUpdate = null
  const { h, requests } = setup({
    state: () => rpcOk({ queue: [{ id: 'steer-1', placement: 'steering', content: [{ type: 'text', text: PENDING_TEXT }] }] }),
    updateQueue: () =>
      new Promise(resolve => {
        releaseUpdate = () => resolve(rpcOk({ accepted: true }))
      }),
  })
  try {
    const pending = plantPendingBubble(h, PENDING_TEXT)
    await settleScan(h)
    await waitFor(() => !!pending.row.querySelector('.mopsPendingWithdraw'), { timeoutMs: 1000 })
    const btn = pending.row.querySelector('.mopsPendingWithdraw')
    btn.dispatch('click')
    await waitFor(() => typeof releaseUpdate === 'function', { timeoutMs: 1000 })
    assert.equal(btn.disabled, true, '在途期间按钮必须禁用（防重复提交）')
    assert.equal(btn.getAttribute('data-mops-pending-busy'), '1')
    btn.dispatch('click')
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(requests.filter(r => r.url === '/api/session/updateQueue').length, 1, '重复点击不得再发 updateQueue')
    releaseUpdate()
    await waitFor(() => btn.disabled === false, { timeoutMs: 1000 })
  } finally {
    h.dispose()
  }
})

test('未挂载 dock 时回退到 [data-conversation-session] 取当前会话 id', async () => {
  const requests = []
  const fetchImpl = async (url, init) => {
    const u = String(url)
    requests.push({ url: u, init })
    if (u === '/api/session/state') {
      return rpcOk({ queue: [{ id: 'steer-1', placement: 'steering', content: [{ type: 'text', text: PENDING_TEXT }] }] })
    }
    if (u === '/api/session/updateQueue') return rpcOk({ accepted: true })
    return jsonRes(200, { ok: true, running: false, messages: [] })
  }
  const h = mountClient(src, { fetch: fetchImpl })
  try {
    // 不挂 dock：__currentSessionId 未被组件写入，只能靠会话容器属性。
    const host = h.document.createElement('div')
    host.setAttribute('data-conversation-session', SID)
    h.document.body.appendChild(host)
    const pending = plantPendingBubble(h, PENDING_TEXT)
    host.appendChild(pending.row)
    // 扫描在无 dock 时因缺 __currentSessionId 早退；悬停路径仍会补按钮，
    // 点击时再用 [data-conversation-session] 兜底取会话 id。
    h.document._dispatch('mouseover', { target: pending.bubble })
    await waitFor(() => !!pending.row.querySelector('.mopsPendingWithdraw'), { timeoutMs: 1000 })
    pending.row.querySelector('.mopsPendingWithdraw').dispatch('click')
    await waitFor(() => requests.some(r => r.url === '/api/session/updateQueue'), { timeoutMs: 1000 })
    const stateReq = requests.find(r => r.url === '/api/session/state')
    assert.equal(stateReq.init.body && JSON.parse(stateReq.init.body).payload.args.request.sessionId, SID)
  } finally {
    h.dispose()
  }
})

test('撤回目标优先取气泡所在的 [data-conversation-session]（多面板/切换瞬间不串会话）', async () => {
  const OTHER = 'session-bbbbbbbb-2222-4333-8444-555566667777'
  const { h, requests } = setup({
    state: () => rpcOk({ queue: [{ id: 'steer-1', placement: 'steering', content: [{ type: 'text', text: PENDING_TEXT }] }] }),
    updateQueue: () => rpcOk({ accepted: true }),
  })
  try {
    const host = h.document.createElement('div')
    host.setAttribute('data-conversation-session', OTHER)
    h.document.body.appendChild(host)
    const pending = plantPendingBubble(h, PENDING_TEXT)
    host.appendChild(pending.row)
    await settleScan(h)
    await waitFor(() => !!pending.row.querySelector('.mopsPendingWithdraw'), { timeoutMs: 1000 })
    pending.row.querySelector('.mopsPendingWithdraw').dispatch('click')
    await waitFor(() => requests.some(r => r.url === '/api/session/updateQueue'), { timeoutMs: 1000 })
    const stateReq = requests.find(r => r.url === '/api/session/state')
    assert.equal(stateReq.body.payload.args.request.sessionId, OTHER, '必须向气泡所属会话发送撤回请求')
    const upd = requests.find(r => r.url === '/api/session/updateQueue')
    assert.equal(upd.body.payload.args.request.sessionId, OTHER)
  } finally {
    h.dispose()
  }
})

test('悬停 pending steering 气泡：按钮被移除后自动补回（宿主只重渲染气泡也能自愈）', async () => {
  const { h } = setup()
  try {
    const pending = plantPendingBubble(h, PENDING_TEXT)
    await settleScan(h)
    await waitFor(() => !!pending.row.querySelector('.mopsPendingWithdraw'), { timeoutMs: 1000 })
    pending.row.querySelector('.mopsPendingWithdraw').remove()
    assert.equal(pending.row.querySelector('.mopsPendingWithdraw'), null)
    h.document._dispatch('mouseover', { target: pending.bubble })
    await waitFor(() => !!pending.row.querySelector('.mopsPendingWithdraw'), { timeoutMs: 1000 })
    assert.ok(pending.row.querySelector('.mopsPendingWithdraw'), '悬停后必须补回撤回按钮')
  } finally {
    h.dispose()
  }
})
