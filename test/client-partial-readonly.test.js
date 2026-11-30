/**
 * 0.52.0：超大会话的「只读尾窗」在客户端的消费。
 *
 * 服务端对超过 `config.maxLogBytes` 的会话（且宿主没有该会话、必须自己读盘时）
 * 降级为只读尾窗，响应带 `partial:true` + `partialReason:'log-too-large'` +
 * `partialWindowBytes` / `partialFromSeq`；写接口一律 413。客户端必须：
 *   · 面板显示只读横幅（含窗口大小与行数），所有写动作禁用；
 *   · 贴条收起（恢复会被 413 拒绝，残留按钮就是死操作）；
 *   · 会话里的行内动作按钮不注入（否则「点了必失败」）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { waitFor } from './_timers.js'

const src = readSource()
const SID = 'session-52525252-1111-4222-8333-444455556666'
const PANEL_ID = 'message-ops-dialog'
const DOCK_ID = 'message-ops-revert-dock'
const OPEN_EVENT = 'dsh-message-ops:open'

const PARTIAL = {
  partial: true,
  partialReason: 'log-too-large',
  partialWindowBytes: 4 * 1024 * 1024,
  partialFromSeq: 45809,
}

/** 尾窗载荷：只有最近两行，且带 partial 标记。 */
function tailMessages() {
  return [
    { seq: 45819, type: 'user/message', role: 'user', id: 'u1', marker: false, snippet: '尾部问题一', time: 1790000000001, turn: 1, step: 1, turnStartSeq: 45818, visible: true, shadowed: false },
    { seq: 45820, type: 'assistant/message', role: 'assistant', id: 'a1', marker: false, snippet: '尾部回答一', time: 1790000000002, turn: 1, step: 1, turnStartSeq: 45818, visible: true, shadowed: false },
  ]
}

function backend(payload) {
  const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
  const calls = []
  const fetch = url => {
    const u = String(url)
    calls.push(u)
    if (u.includes('/api/message-ops/messages')) return res(200, payload)
    if (u.includes('/api/message-ops/search')) return res(200, { ok: true, query: '', total: 0, truncated: false, results: [] })
    if (u.includes('/api/message-ops/session/trash')) return res(200, { ok: true, entries: [] })
    return res(200, { ok: true })
  }
  fetch.calls = calls
  return fetch
}

const openPanel = h => h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '大会话' } }))

test('面板：partial 响应 → 只读横幅（窗口大小 + 行数）+ 写动作禁用', async () => {
  const h = mountClient(src, { fetch: backend({ ok: true, running: false, session: { id: SID }, messages: tailMessages(), ...PARTIAL }) })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    // 等「只读横幅已渲染」这个可观测不变量，不 sleep 固定 120ms。
    const bannerShown = await waitFor(async () => {
      await h.settle()
      return h.findAll(n => n.props && String(n.props.className || '') === 'mopsPartial').length === 1
    })
    assert.ok(bannerShown, '只读横幅必须在有限时间内渲染（partial 响应）')

    const banner = h.findAll(n => n.props && String(n.props.className || '') === 'mopsPartial')[0]
    assert.ok(banner, '必须渲染只读横幅')
    const text = JSON.stringify(banner).includes('4.0MB') || h.findAll(n => String(n || '').includes('只读')).length > 0
    assert.ok(text, '横幅必须带窗口大小（4.0MB）或「只读」字样')
    // 写动作：全禁用（回滚/删除/编辑/分支/整会话删除）
    const enabled = h.findAll(n => n.type === 'button' && !(n.props && n.props.disabled))
    const dangerEnabled = enabled.filter(n => String((n.props && n.props.className) || '').includes('danger'))
    assert.equal(dangerEnabled.length, 0, '只读模式下不得有可用的破坏性按钮')
    // 0.54.0：分叉与「删除整条会话」同样必须禁用（旧宿主实测这两处仍可点）
    const labels = enabled.map(n => String((n.props && (n.props['aria-label'] || n.props.title)) || ''))
    assert.equal(labels.filter(l => /分叉|fork/i.test(l)).length, 0, '只读模式下分叉必须禁用')
    assert.equal(labels.filter(l => /删除整条会话|delete session/i.test(l)).length, 0, '只读模式下删除整条会话必须禁用')
  } finally {
    h.dispose()
  }
})

test('贴条：partial 响应 → 收起，不渲染任何恢复行', async () => {
  const payload = {
    ok: true,
    running: false,
    session: { id: SID },
    messages: [
      // 即使载荷里带了 marker，也只读模式也不得渲染恢复入口
      { seq: 30, type: 'system/message', role: 'system', marker: true, range: { startSeq: 14, endSeq: 21 }, snippet: '已回滚', time: 1790000000030, turn: null, step: null, turnStartSeq: null, visible: true, shadowed: false },
      ...tailMessages(),
    ],
    ...PARTIAL,
  }
  const be = backend(payload)
  const h = mountClient(src, { fetch: be })
  try {
    h.mount(h.component(DOCK_ID), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent('dsh:session-change', { detail: { sessionId: SID } }))
    // 负向断言（0 个恢复入口）必须先等一个**正向**可观测事件（只读 /messages 已读到），
    // 否则「还没开始加载」也会让 0 恒真（旧写法 sleep(200) 在快机上是假绿、慢机上是假红）。
    const settled = await waitFor(async () => {
      await h.settle()
      return be.calls.some(u => u.includes('/api/message-ops/messages'))
    })
    assert.ok(settled, '贴条必须在有限时间内读到只读 /messages')
    await h.settle()
    const restoreLabels = h.findAll(n => String(n || '').includes('恢复'))
    assert.equal(restoreLabels.length, 0, '只读模式下贴条必须收起（0 个「恢复」入口）')
  } finally {
    h.dispose()
  }
})

test('源码契约：只读模式的三个消费点都存在（面板横幅 / 贴条收起 / 注入器不注入）', () => {
  assert.match(src, /mopsPartial/, '面板必须有只读横幅类名')
  assert.match(
    src,
    /data\.partial === true && data\.partialReason === 'log-too-large'\) \{\s*setMarkers\(\[\]\)/,
    '贴条必须在只读尾窗时收起（裸 partial 是派生省略，不是只读）',
  )
  assert.match(src, /rowsCache\.partial/, '注入器必须记录 partial 标记')
  assert.match(src, /removeUserActions\(document\)/, '注入器在 partial 时必须摘掉动作按钮')
})

test('0.55.0：裸 partial（>500 帧的派生省略，列表完整、写照常允许）不得当成只读', async () => {
  // 服务端两种 partial 语义：`partialReason:'log-too-large'` 才是只读尾窗；
  // 裸 `partial:true` 只是 >500 帧时派生省内存，服务端接受写。
  const payload = {
    ok: true,
    running: false,
    session: { id: SID },
    messages: [
      { seq: 11, type: 'user/message', role: 'user', id: 'u1', marker: false, snippet: '普通问题', time: 1790000000001, turn: 1, step: 1, turnStartSeq: 10, visible: true, shadowed: false },
      { seq: 12, type: 'assistant/message', role: 'assistant', id: 'a1', marker: false, snippet: '普通回答', time: 1790000000002, turn: 1, step: 1, turnStartSeq: 10, visible: true, shadowed: false },
    ],
    partial: true, // 无 partialReason
  }
  const h = mountClient(src, { fetch: backend(payload) })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    await new Promise(r => setTimeout(r, 120))
    await h.settle()
    const banner = h.findAll(n => n.props && String(n.props.className || '') === 'mopsPartial')
    assert.equal(banner.length, 0, '裸 partial 不得显示只读横幅（服务端照常接受写）')
    // 选中一条用户消息后，回滚按钮必须可用
    const row = h.findAll(n => n.props && n.props.id === 'mops-opt-11')[0]
    assert.ok(row, '行必须渲染')
    h.click(row)
    await h.settle()
    const enabled = h.findAll(n => n.type === 'button' && !(n.props && n.props.disabled))
    assert.ok(enabled.length > 0, '裸 partial 下写动作必须可用')
  } finally {
    h.dispose()
  }
})
