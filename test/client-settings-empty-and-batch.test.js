/**
 * 0.68.0 · 设置页「一键清空回收站」与批量删除的客户端行为。
 *
 * 清空是不可逆动作：必须「勾选 + 二次点击」两道门，且结果按 purged / deferred /
 * forced / failed 四类如实展示（不能把「延后」说成「已删除」）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const SECTION_ID = 'message-ops-settings'
const ENTRY = { trashId: 'tE', sessionId: 'session-x', title: '待清空', state: 'trashed', deletedAt: 1, expiresAt: 2 }

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

function backend({ entries = [ENTRY], purgeAll = null } = {}) {
  const state = { calls: [], entries: entries.slice(), purgeAllResult: purgeAll }
  const fetch = async (url, init) => {
    const s = String(url)
    const method = (init && init.method) || 'GET'
    if (s.startsWith('/api/message-ops/prefs')) {
      if (method === 'POST') return res(200, { ok: true, prefs: { v: 1, trashLocation: 'settings' } })
      return res(200, { ok: true, prefs: { v: 1, trashLocation: 'settings' } })
    }
    if (s.startsWith('/api/message-ops/session/trash')) {
      return res(200, { ok: true, entries: state.entries.slice() })
    }
    if (s === '/api/message-ops/session/purge-all') {
      state.calls.push({ url: s, body: JSON.parse(init.body || '{}') })
      const out = state.purgeAllResult || { ok: true, total: 1, purged: ['tE'], deferred: [], forced: [], failed: [] }
      state.entries = []
      return res(200, out)
    }
    return res(200, { ok: true })
  }
  return { state, fetch }
}

async function mount(be) {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: be.fetch })
  const closed = []
  h.mount(h.component(SECTION_ID), { close: () => closed.push(true) })
  await h.settle()
  return { h, timers, closed }
}

const btnOf = (h, re) => h.findAll(n => n.type === 'button' && re.test(h.textOf(n)))[0]
const ackOf = h => h.findAll(n => n.type === 'input' && n.props.type === 'checkbox')[0]

test('空回收站时「清空回收站」禁用', async () => {
  const be = backend({ entries: [] })
  const { h, timers } = await mount(be)
  try {
    const btn = btnOf(h, /清空回收站|Empty trash/)
    assert.ok(btn, '必须有清空按钮')
    assert.equal(btn.props.disabled, true, '空回收站时不得可点')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('未勾选不提交；勾选后点一次只展开确认，再点才真正清空（confirm:true）', async () => {
  const be = backend()
  const { h, timers } = await mount(be)
  try {
    h.click(btnOf(h, /清空回收站|Empty trash/))
    await h.settle()
    const confirmBtn = btnOf(h, /确认清空|Empty permanently/)
    assert.ok(confirmBtn, '必须出现确认按钮')
    assert.equal(confirmBtn.props.disabled, true, '未勾选时确认按钮必须 disabled')
    assert.equal(be.state.calls.length, 0, '未勾选不得发请求')

    const ack = ackOf(h)
    assert.ok(ack, '必须有勾选框')
    h.change(ack, true)
    await h.settle()
    const armed = btnOf(h, /确认清空|Empty permanently/)
    assert.equal(armed.props.disabled, false, '勾选后确认按钮可用')
    h.click(armed)
    await h.settle()
    assert.equal(be.state.calls.length, 1, '勾选后点一次即提交')
    assert.deepEqual(be.state.calls[0].body, { confirm: true }, '必须带 confirm:true')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('结果按四类如实展示：延后不能说成「已删除」', async () => {
  const be = backend({
    purgeAll: { ok: true, total: 3, purged: ['a'], deferred: ['b', 'c'], forced: [], failed: [] },
  })
  const { h, timers } = await mount(be)
  try {
    h.click(btnOf(h, /清空回收站|Empty trash/))
    await h.settle()
    h.change(ackOf(h), true)
    await h.settle()
    h.click(btnOf(h, /确认清空|Empty permanently/))
    await h.settle()
    const text = h.text()
    assert.match(text, /已清空 1 条/, '成功数只算真删掉的（forced 也算真删）')
    assert.match(text, /2 条延后/, '延后必须单独说出来')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('有 live 条目（pending-move）时出现「连宿主占用的也删除」，body 带 force:true', async () => {
  const liveEntry = { ...ENTRY, state: 'pending-move' }
  const be = backend({ entries: [liveEntry] })
  const { h, timers } = await mount(be)
  try {
    h.click(btnOf(h, /清空回收站|Empty trash/))
    await h.settle()
    h.change(ackOf(h), true)
    await h.settle()
    const forceBtn = btnOf(h, /连宿主占用的也删除|Also delete ones the host holds/)
    assert.ok(forceBtn, 'live 条目必须提供强删出口')
    h.click(forceBtn)
    await h.settle()
    assert.equal(be.state.calls.length, 1)
    assert.deepEqual(be.state.calls[0].body, { confirm: true, force: true })
  } finally {
    h.dispose()
    timers.restore()
  }
})

/**
 * 会话清理（批量删除）UI：数据来自宿主客户端 sessions 服务。
 * 用假服务注入 `list.getSnapshot()`，验证列表渲染/勾选规则/提交体。
 */
function backendWithSessions(rows) {
  const state = { batch: [] }
  const fetch = async (url, init) => {
    const s = String(url)
    const method = (init && init.method) || 'GET'
    if (s.startsWith('/api/message-ops/prefs')) return res(200, { ok: true, prefs: { v: 1, trashLocation: 'settings' } })
    if (s.startsWith('/api/message-ops/session/trash')) return res(200, { ok: true, entries: [] })
    if (s === '/api/message-ops/session/delete-batch') {
      const body = JSON.parse(init.body || '{}')
      state.batch.push(body)
      const results = body.items.map(it => ({ sessionId: it.sessionId, ok: true, trashId: 't-' + it.sessionId.slice(-2), role: 'root' }))
      return res(200, {
        ok: true,
        results,
        summary: { total: body.items.length, deleted: body.items.length, deferred: 0, failed: 0, skipped: 0, cascaded: 1, forks: 0 },
      })
    }
    return res(200, { ok: true })
  }
  return { state, fetch, rows }
}

async function mountWithSessions(be) {
  const timers = quarantineTimers()
  const h = mountClient(src, {
    fetch: be.fetch,
    services: {
      sessions: {
        list: {
          getSnapshot: () => ({ items: be.rows }),
        },
      },
    },
  })
  h.mount(h.component(SECTION_ID), { close: () => {} })
  await h.settle()
  return { h, timers }
}

test('会话清理：列出会话、运行中不可勾选、全选排除运行中、提交体带 items+cascade', async () => {
  const be = backendWithSessions([
    { sessionId: 'session-11111111-1111-4111-8111-111111111111', title: '可删会话 A', running: false },
    { sessionId: 'session-22222222-2222-4222-8222-222222222222', title: '运行中的会话', running: true },
    { sessionId: 'session-33333333-3333-4333-8333-333333333333', title: '子代理会话', running: false, origin: 'subagent' },
  ])
  const { h, timers } = await mountWithSessions(be)
  try {
    const text = h.text()
    assert.match(text, /会话清理|Session cleanup/, '必须有会话清理块')
    assert.match(text, /可删会话 A/, '必须列出会话')
    assert.match(text, /运行中，不可选|running, not selectable/, '运行中的会话要标明不可选')
    // 子代理会话不该有可勾选的行（它会随父会话级联）—— 按行 checkbox 判断，
    // 不能对整段文本断言（提示文案里本来就写着「子代理会话」）。
    const rowBoxes = h.findAll(n => n.type === 'input' && n.props['data-mops-batch-row'])
    assert.equal(
      rowBoxes.some(n => String(n.props['data-mops-batch-row']).includes('33333333')),
      false,
      '子代理会话不该出现在批量列表里（随父级联）',
    )
    assert.equal(rowBoxes.length, 2, '只列两个可勾选的根会话')
    const running = rowBoxes.find(n => n.props['data-mops-batch-row'].includes('22222222'))
    assert.equal(running.props.disabled, true, '运行中的行必须禁用')

    // 全选：只选中可删的
    const allBox = h.findAll(n => n.type === 'input' && n.props.type === 'checkbox' && !n.props['data-mops-batch-row'])[0]
    h.change(allBox, true)
    await h.settle()
    const deleteBtn = h.findAll(n => n.type === 'button' && /删除所选|Delete selected/.test(h.textOf(n)))[0]
    assert.ok(deleteBtn, '必须有删除所选按钮')
    assert.equal(deleteBtn.props.disabled, false, '有勾选后可点')
    h.click(deleteBtn)
    await h.settle()
    const confirmBtn = h.findAll(n => n.type === 'button' && /确认删除|Delete \d+ sessions/.test(h.textOf(n)))[0]
    assert.ok(confirmBtn, '必须出现确认按钮（二次确认）')
    assert.equal(confirmBtn.props.disabled, true, '未勾选确认项时禁用')
    // 确认项是**最后一个** checkbox（前面依次是：全选、各行、级联）。
    const boxes = h.findAll(n => n.type === 'input' && n.props.type === 'checkbox')
    assert.ok(boxes.length >= 4, '展开确认后应有 4 个以上 checkbox，实际 ' + boxes.length)
    h.change(boxes[boxes.length - 1], true)
    await h.settle()
    h.click(h.findAll(n => n.type === 'button' && /确认删除|Delete \d+ sessions/.test(h.textOf(n)))[0])
    await h.settle()
    assert.equal(be.state.batch.length, 1, '确认后只发一次批量请求')
    const body = be.state.batch[0]
    assert.equal(body.cascade, true, '默认级联开')
    assert.deepEqual(
      body.items.map(x => x.expectedTitle),
      ['可删会话 A'],
      '只提交可勾选的会话，且带服务端期望标题',
    )
  } finally {
    h.dispose()
    timers.restore()
  }
})
