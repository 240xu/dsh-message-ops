/**
 * 0.80.2 · 面板本地写入 / stage 叠加的遮蔽归属与 stagedCount（真执行）。
 *
 * 审计 P1-1：面板直接 revert/delete、本地 stage、stage commit 以及服务端 stage
 * 首次加载时，命中行必须带 `ownShadowed:true, editShadowed:false`，否则
 * `shadowKindOf` 会把它们判成 host（宿主压缩），头部计数/徽标/详情全部错位；
 * `applyStageToRows` 叠加后 `shadowed=true` 还会让旧 `stagedCount` 恒为 0。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const BARE = '22222222-3333-4444-8555-aaaaaaaaaaaa'
const SID = 'session-' + BARE
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const panelRow = (seq, role, extra = {}) => ({
  seq,
  role,
  visible: true,
  shadowed: false,
  editShadowed: false,
  ownShadowed: false,
  snippet: (role === 'user' ? '用户问题' : '助手回答') + seq,
  fullText: '全文' + seq,
  time: 1790000000000 + seq,
  ...extra,
})
const baseRows = () => [
  panelRow(1, 'user'),
  panelRow(2, 'assistant'),
  panelRow(3, 'user'),
  panelRow(4, 'assistant'),
]

async function openPanel(h) {
  h.mount(h.component(PANEL), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '归属面板' } }))
  await h.settle()
}
const rowNode = (h, seq) => h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
const btnByText = (h, re) => h.findAll(n => n.type === 'button' && re.test(h.textOf(n)))[0]
const bodyTextOf = (h, cls) => {
  const n = h.findAll(n => n.props && n.props.className === cls)[0]
  return n ? h.textOf(n) : ''
}
function toggleHidden(h) {
  const toggle = h.findAll(n => n.type === 'input' && n.props.type === 'checkbox')[0]
  assert.ok(toggle, '含已隐藏开关必须存在')
  h.change(toggle, true)
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 直接 revert 成功
// ═══════════════════════════════════════════════════════════════════════════
test('面板直接 revert 成功：命中行 ownShadowed=true / editShadowed=false，显示已回滚且计数正确', async () => {
  const timers = quarantineTimers()
  const fetchImpl = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: '归属面板', confirmTitle: '归属面板' },
        running: false,
        total: 4,
        stageSupported: false,
        messages: baseRows(),
      })
    }
    if (s === '/api/message-ops/revert') {
      assert.equal(JSON.parse(init.body).sessionId, SID)
      return okRes({ shadowedSeqs: [3, 4] })
    }
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    return okRes({})
  }
  const h = mountClient(src, { fetch: fetchImpl })
  try {
    await openPanel(h)
    h.click(rowNode(h, 3))
    await h.settle()
    h.click(btnByText(h, /^回滚到此条/))
    await h.settle()
    h.click(btnByText(h, /^确认回滚$/))
    await h.settle(15)

    // header / footer 计数必须把本次回滚计入「已回滚」
    assert.match(bodyTextOf(h, 'mopsPanelSubHint'), /4 条消息 · 2 条已回滚/, '头部必须计 2 条已回滚')
    assert.match(bodyTextOf(h, 'mopsCount'), /共 4 条 · 可见 2 · 已回滚 2/, '底部计数必须正确')
    toggleHidden(h)
    await h.settle()
    for (const seq of [3, 4]) {
      const row = rowNode(h, seq)
      assert.ok(row, `含已隐藏后 #${seq} 必须渲染`)
      assert.match(h.textOf(row), /已回滚/, `#${seq} 必须显示「已回滚」`)
      assert.doesNotMatch(h.textOf(row), /宿主压缩|Compacted/, `#${seq} 不得被误归宿主压缩`)
      assert.doesNotMatch(h.textOf(row), /已编辑替换/, `#${seq} 不得被误归编辑替换`)
    }
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · 本地 stage 叠加
// ═══════════════════════════════════════════════════════════════════════════
test('面板本地 stage revert：命中行归 own，横幅显示准确条数（不因 shadowed=true 退化成裸文案）', async () => {
  const timers = quarantineTimers()
  const state = { posts: [], stage: null }
  const fetchImpl = async (url, init) => {
    const s = String(url)
    const method = (init && init.method) || 'GET'
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: '归属面板', confirmTitle: '归属面板' },
        running: false,
        total: 4,
        stageSupported: true,
        stage: state.stage,
        messages: baseRows(),
      })
    }
    if (s.startsWith('/api/message-ops/stage/state')) return okRes({ stage: state.stage })
    if (s === '/api/message-ops/stage' && method === 'POST') {
      const body = JSON.parse(init.body)
      state.posts.push(body)
      state.stage = { kind: body.kind, seq: body.seq, upToSeq: null, createdAt: 1, commitAt: 2, expiresAt: 3 }
      return okRes({ stage: state.stage })
    }
    if (s === '/api/message-ops/stage/commit' && method === 'POST') {
      state.stage = null
      return okRes({ staged: true, shadowedSeqs: [3, 4], cursor: 77 })
    }
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    return okRes({})
  }
  const h = mountClient(src, { fetch: fetchImpl })
  try {
    await openPanel(h)
    h.click(rowNode(h, 3))
    await h.settle()
    h.click(btnByText(h, /^回滚到此条/))
    await h.settle()
    h.click(btnByText(h, /^确认回滚$/))
    await h.settle(20)
    assert.equal(state.posts.length, 1)
    // stage 分支 act 的是 /stage 元数据请求；横幅必须给出 2 条，而不是无计数的「回撤中」
    assert.match(bodyTextOf(h, 'mopsBanner warn'), /已回撤 2 条/, '待提交横幅必须显示已回撤 2 条')
    assert.match(bodyTextOf(h, 'mopsPanelSubHint'), /4 条消息 · 2 条已回滚/, '头部计数必须把 staged 行归为已回滚')
    assert.match(bodyTextOf(h, 'mopsCount'), /共 4 条 · 可见 2 · 已回滚 2/, '底部计数正确')
    toggleHidden(h)
    await h.settle()
    for (const seq of [3, 4]) {
      const row = rowNode(h, seq)
      assert.ok(row, `含已隐藏后 #${seq} 必须渲染`)
      assert.match(h.textOf(row), /已回滚/, `staged #${seq} 必须显示「已回滚」`)
      assert.doesNotMatch(h.textOf(row), /宿主压缩|已编辑替换/, `staged #${seq} 不得归宿主/编辑`)
    }
    // 提交成功：命中行仍是 own（不回退成宿主压缩/编辑替换）
    h.click(btnByText(h, /^立即提交$/))
    await h.settle(20)
    assert.match(bodyTextOf(h, 'mopsPanelSubHint'), /4 条消息 · 2 条已回滚/, '提交后头部计数仍正确')
    assert.match(bodyTextOf(h, 'mopsCount'), /共 4 条 · 可见 2 · 已回滚 2/, '提交后底部计数仍正确')
    for (const seq of [3, 4]) {
      const row = rowNode(h, seq)
      assert.ok(row, `提交后含已隐藏仍渲染 #${seq}`)
      assert.match(h.textOf(row), /已回滚/, `提交后 #${seq} 必须仍是已回滚`)
      assert.doesNotMatch(h.textOf(row), /宿主压缩|已编辑替换/, `提交后 #${seq} 不得归宿主/编辑`)
    }
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 服务端 stage 重新加载（首次打开）
// ═══════════════════════════════════════════════════════════════════════════
test('服务端 stage 首次加载：staged 行归 own，stagedCount/计数正确', async () => {
  const timers = quarantineTimers()
  const serverStage = { kind: 'revert', seq: 3, upToSeq: null, createdAt: 1, commitAt: 2, expiresAt: 3 }
  const fetchImpl = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: '归属面板', confirmTitle: '归属面板' },
        running: false,
        total: 4,
        full: true,
        cursor: 10,
        stageSupported: true,
        stage: serverStage,
        messages: baseRows(),
      })
    }
    if (s.startsWith('/api/message-ops/stage/state')) return okRes({ stage: serverStage })
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    return okRes({})
  }
  const h = mountClient(src, { fetch: fetchImpl })
  try {
    await openPanel(h)
    await h.settle(15)
    assert.match(bodyTextOf(h, 'mopsBanner warn'), /已回撤 2 条/, '重载后横幅也必须显示 2 条')
    assert.match(bodyTextOf(h, 'mopsPanelSubHint'), /4 条消息 · 2 条已回滚/, '头部计数正确')
    assert.match(bodyTextOf(h, 'mopsCount'), /共 4 条 · 可见 2 · 已回滚 2/, '底部计数正确')
    toggleHidden(h)
    await h.settle()
    for (const seq of [3, 4]) {
      const row = rowNode(h, seq)
      assert.ok(row, `含已隐藏后 #${seq} 必须渲染`)
      assert.match(h.textOf(row), /已回滚/, `重载 staged #${seq} 必须显示「已回滚」`)
      assert.doesNotMatch(h.textOf(row), /宿主压缩|已编辑替换/, `重载 staged #${seq} 不得归宿主/编辑`)
    }
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · applyStageToRows 纯函数：归属 + 撤销还原原有字段 + restore 不破坏
// ═══════════════════════════════════════════════════════════════════════════
test('applyStageToRows：叠加归 own、撤销精确还原原字段、restore 不改动归属', () => {
  const timers = quarantineTimers()
  const h = mountClient(src)
  try {
    const apply = h.api.__test.applyStageToRows
    assert.equal(typeof apply, 'function', '__test.applyStageToRows 必须导出（测试面）')
    const rows = [
      { seq: 1, role: 'user', visible: true, shadowed: false, ownShadowed: false, editShadowed: false },
      { seq: 2, role: 'user', visible: false, shadowed: true, ownShadowed: false, editShadowed: true },
      { seq: 3, role: 'assistant', visible: false, shadowed: true, ownShadowed: true, editShadowed: false },
      { seq: 4, role: 'user', visible: true, shadowed: false, ownShadowed: false, editShadowed: false },
    ]
    const snapshot = rows.map(r => ({ ...r }))
    const over = apply(rows, { kind: 'revert', seq: 2 })
    assert.deepEqual(over[0], rows[0], '未命中的 #1 不变')
    for (const seq of [2, 3, 4]) {
      const r = over.find(x => x.seq === seq)
      assert.equal(r.staged, true, `#${seq} 必须标 staged`)
      assert.equal(r.shadowed, true, `#${seq} 必须 shadowed`)
      assert.equal(r.visible, false, `#${seq} 必须不可见`)
      assert.equal(r.ownShadowed, true, `#${seq} 叠加归属必须是 own`)
      assert.equal(r.editShadowed, false, `#${seq} 叠加不得带 edit 归属`)
    }
    // restore 是追加语义，不改变既有行的归属/叠加态
    assert.deepEqual(apply(over, { kind: 'restore', seq: 2 }), over, 'restore 不得破坏既有归属/staged 叠加')

    // 撤销（stage=null）精确还原叠加前字段
    const restored = apply(over, null)
    assert.deepEqual(restored, snapshot, '撤销后必须逐字段还原原始遮蔽/归属/可见性')
  } finally {
    h.dispose()
    timers.restore()
  }
})
