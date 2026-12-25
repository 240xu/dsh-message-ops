/**
 * 0.80.2 · 编辑成功后的本地乐观遮蔽归属（真执行 + 行缓存模拟）。
 *
 * 0.80.1 的 `markRowsShadowedFrom` 只写 `shadowed = true`，不写
 * `editShadowed` / `ownShadowed`。编辑写 `/edit` 成功、视图尚未重建的窗口里，
 * 行缓存中的命中行会被 `shadowKindOf` 当成「已回滚」（旧 payload）或「宿主压缩」
 * （显式 ownShadowed=false），面板计数/徽标/详情随之错位。
 *
 * 本文件锁：
 *   1. 编辑路径标 `edit`：命中行 `shadowed:true, editShadowed:true, ownShadowed:false`；
 *      面板/计数不把它计为已回滚、也不归宿主压缩；
 *   2. `exactSeqs` 缺省（老服务端）仍按 `>= seq` 兜底，且同样带 edit 归属；
 *   3. 回退/undo/未知 kind 默认保持 revert 语义（`ownShadowed:true, editShadowed:false`）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource, blockAt, flat } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const BARE = '95fa0000-1111-4111-8111-111111111111'
const SID = 'session-' + BARE
const DOCK_ID = 'message-ops-revert-dock'
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

const userMsg = (seq, text, extra = {}) => ({
  seq,
  id: String(seq),
  role: 'user',
  sourceKind: 'user',
  visible: true,
  shadowed: false,
  editShadowed: false,
  ownShadowed: false,
  snippet: text,
  fullText: text,
  time: 1790000000000 + seq,
  ...extra,
})

function fakeSessions(handler) {
  const calls = { using: [], prompts: [] }
  return {
    calls,
    using(target, options, op) {
      calls.using.push([target, options && options.source])
      const reference = {
        sessionId: target,
        ready: Promise.resolve({}),
        binding: {
          session: {
            prompt: (content, mode) => {
              calls.prompts.push([content, mode])
              const out = handler ? handler(content, mode, calls.prompts.length) : null
              return Promise.resolve(out || { ok: true, value: { accepted: true } })
            },
          },
        },
        release() {},
      }
      return Promise.resolve(op(reference))
    },
  }
}

/** 行缓存 + 真实客户端 harness（`/messages` 提供完整用户行表）。 */
function createHarness(opts = {}) {
  const timers = quarantineTimers()
  const messages = opts.messages || [userMsg(11, '第十一条'), userMsg(12, '第十二条'), userMsg(13, '第十三条'), userMsg(14, '第十四条')]
  let panelMessages = messages
  const fetchCalls = []
  const openCalls = []
  const stages = []
  const fetchImpl = async (url, init) => {
    const s = String(url)
    fetchCalls.push({ url: s, init })
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({ running: false, total: panelMessages.length, messages: panelMessages })
    }
    if (s === '/api/message-ops/edit') {
      const response = typeof opts.editResponse === 'function' ? opts.editResponse() : opts.editResponse
      return okRes(response || { mode: 'edit', seq: 12, shadowedSeqs: [12, 13] })
    }
    if (s === '/api/message-ops/stage') {
      const body = init && init.body ? JSON.parse(init.body) : {}
      stages.push(body)
      return okRes({ staged: true, stage: { kind: body.kind || 'revert', seq: body.seq }, shadowedSeqs: [body.seq] })
    }
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    return okRes({})
  }
  const sessions = fakeSessions(opts.prompt)
  const services = {
    sessions,
    uiWorkspace: {
      openSession: id => openCalls.push(id),
    },
    ...(opts.services || {}),
  }
  const h = mountClient(src, { fetch: fetchImpl, services })
  const toasts = []
  h.g.window.__dshDevkit = { toast: (msg, o) => toasts.push({ msg: String(msg), kind: o && o.kind }) }
  const ctx = {
    h,
    timers,
    fetchCalls,
    openCalls,
    stages,
    sessions,
    inputTriggers: opts.services && opts.services.inputTriggers,
    toasts,
    setPanelMessages(next) {
      panelMessages = next
    },
    /** 挂 RevertDock 以推 `__currentSessionId`，再触发 scan 让行缓存落地。 */
    async primeCache(rowCount) {
      h.mount(h.component(DOCK_ID), { sessionId: SID })
      await h.settle(2)
      h.g.window.dispatchEvent({ type: 'scroll' })
      const ok = await waitFor(() => {
        const cache = h.api.__test.peekRowsCache()
        return !!cache && cache.sid === BARE && cache.rows === rowCount
      })
      assert.ok(ok, '行缓存必须落地：' + JSON.stringify(h.api.__test.peekRowsCache()))
      await h.settle(2)
    },
    dispose() {
      timers.restore()
      h.dispose()
    },
  }
  return ctx
}

function rowsBySeq(ctx) {
  const rows = ctx.h.api.__test.peekRowsCacheRows()
  assert.ok(Array.isArray(rows), '必须能观测行缓存行对象')
  return new Map(rows.map(r => [r.seq, r]))
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 编辑成功 → 本地行缓存归 edit，不是 revert / host
// ═══════════════════════════════════════════════════════════════════════════
test('编辑成功未刷新前：命中行归 edit（editShadowed=true / ownShadowed=false），面板/计数不当作已回滚或宿主压缩', async () => {
  const ctx = createHarness()
  let snapshotRows = null
  try {
    await ctx.primeCache(4)
    assert.equal(typeof ctx.h.api.__test.peekRowsCacheRows, 'function')
    const out = await ctx.h.api.__test.sendEditAndResend({
      sessionId: BARE,
      rawSessionId: SID,
      seq: 12,
      text: '改后的第十二条',
    })
    assert.equal(out.ok, true, '编辑 + 官方发送应成功')
    assert.equal(out.stage, 'done')

    const bySeq = rowsBySeq(ctx)
    const r12 = bySeq.get(12)
    const r13 = bySeq.get(13)
    const r14 = bySeq.get(14)
    assert.ok(r12 && r13 && r14, '行缓存必须保留 12/13/14 行')
    for (const r of [r12, r13]) {
      assert.equal(r.shadowed, true, `#${r.seq} 必须被乐观标遮蔽`)
      assert.equal(r.editShadowed, true, `#${r.seq} 必须带 edit 归属（不是 undefined/false）`)
      assert.equal(r.ownShadowed, false, `#${r.seq} 绝不能标成 own（回滚）`)
      assert.equal(ctx.h.api.__test.shadowKindOf(r), 'edit', `#${r.seq} 分类必须是 edit`)
    }
    assert.equal(r14.shadowed, false, '服务端精确集之外的 #14 不得被编辑路径误标')
    assert.notEqual(r14.editShadowed, true)
    snapshotRows = [r12, r13, r14].map(r => ({ ...r }))
  } finally {
    ctx.dispose()
  }

  // 面板/计数（独立 harness，喂入刚才行缓存里的真实标记）：edit 行既不算可见也不算已回滚。
  const timers = quarantineTimers()
  const panelMessages = snapshotRows.map(r => ({
    seq: r.seq,
    role: 'user',
    visible: r.visible !== false,
    shadowed: r.shadowed === true,
    ...(typeof r.editShadowed === 'boolean' ? { editShadowed: r.editShadowed } : {}),
    ...(typeof r.ownShadowed === 'boolean' ? { ownShadowed: r.ownShadowed } : {}),
    snippet: r.raw || r.fullText || '消息' + r.seq,
    fullText: r.fullText || '消息' + r.seq,
    time: 1790000000000 + r.seq,
  }))
  const h = mountClient(src, {
    fetch: async url => {
      const s = String(url)
      if (s.startsWith('/api/message-ops/messages')) {
        return okRes({
          session: { id: SID, title: '编辑归属', confirmTitle: '编辑归属' },
          running: false,
          total: panelMessages.length,
          messages: panelMessages,
        })
      }
      if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
      if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
      if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
      return okRes({})
    },
  })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '编辑归属' } }))
    await h.settle()
    // 编辑标记不是回滚：头部「已回滚」为 0，底部可见 2（#11/#14 之外这里只有 #12/#13/#14）
    assert.match(h.text(), /3 条消息 · 0 条已回滚/, '头部不得把编辑标记计为已回滚')
    assert.doesNotMatch(h.text(), /[1-9]\d* 条已回滚/, '编辑标记绝不能产生非零已回滚计数')
    assert.match(h.text(), /共 3 条 · 可见 1 · 已回滚 0/, '底部：edit 行既不计可见也不计已回滚')
    const toggle = h.findAll(n => n.type === 'input' && n.props.type === 'checkbox')[0]
    h.change(toggle, true)
    await h.settle()
    const row12 = h.findAll(n => n.props && n.props.id === 'mops-opt-12')[0]
    const row13 = h.findAll(n => n.props && n.props.id === 'mops-opt-13')[0]
    assert.ok(row12 && row13, '打开含已隐藏后 edit 行必须出现')
    for (const row of [row12, row13]) {
      assert.match(h.textOf(row), /已编辑替换|Edited/, '必须显示编辑徽标')
      assert.doesNotMatch(h.textOf(row), /已回滚|rolled back/, '不得显示已回滚')
      assert.doesNotMatch(h.textOf(row), /宿主压缩|Compacted/, '不得被误归宿主压缩')
    }
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · exactSeqs 缺省（老服务端）→ >= seq 兜底同样带 edit 归属
// ═══════════════════════════════════════════════════════════════════════════
test('exactSeqs 缺省（老服务端）：编辑路径按 >= seq 兜底，命中行仍归 edit', async () => {
  const ctx = createHarness({
    editResponse: { mode: 'edit', seq: 12 },
  })
  try {
    await ctx.primeCache(4)
    const out = await ctx.h.api.__test.sendEditAndResend({
      sessionId: BARE,
      rawSessionId: SID,
      seq: 12,
      text: '改后的第十二条',
    })
    assert.equal(out.ok, true)
    const bySeq = rowsBySeq(ctx)
    assert.equal(bySeq.get(11).shadowed, false, '#11（< boundary）不得被标')
    for (const seq of [12, 13, 14]) {
      const r = bySeq.get(seq)
      assert.equal(r.shadowed, true, `#${seq} 必须按 >= boundary 兜底遮蔽`)
      assert.equal(r.editShadowed, true, `#${seq} 必须带 edit 归属`)
      assert.equal(r.ownShadowed, false, `#${seq} 不得标 own`)
      assert.equal(ctx.h.api.__test.shadowKindOf(r), 'edit', `#${seq} 分类必须是 edit`)
    }
  } finally {
    ctx.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 回退 / undo / 旧调用默认语义 = revert（own）
// ═══════════════════════════════════════════════════════════════════════════
test('回退/undo/未知 kind 默认保持 revert 语义：命中行 ownShadowed=true / editShadowed=false', async () => {
  const ctx = createHarness({
    services: {
      inputTriggers: {
        sources: [],
        registerSource(source) {
          this.sources.push(source)
          return () => {}
        },
      },
    },
  })
  try {
    await ctx.primeCache(4)
    assert.equal(typeof ctx.h.api.__test.markRowsShadowedFrom, 'function')
    // 旧调用（仅两参）与显式 revert 等价
    ctx.h.api.__test.markRowsShadowedFrom(12, [12])
    let r12 = rowsBySeq(ctx).get(12)
    assert.equal(r12.shadowed, true)
    assert.equal(r12.ownShadowed, true, '旧调用默认必须标 ownShadowed')
    assert.equal(r12.editShadowed, false, '旧调用默认不得标 editShadowed')
    assert.equal(ctx.h.api.__test.shadowKindOf(r12), 'revert')

    // 未知 kind 兼容 revert
    ctx.h.api.__test.markRowsShadowedFrom(13, [13], 'something-unknown')
    const r13 = rowsBySeq(ctx).get(13)
    assert.equal(r13.ownShadowed, true, '未知 kind 必须回退为 revert 语义')
    assert.equal(r13.editShadowed, false)
    assert.equal(ctx.h.api.__test.shadowKindOf(r13), 'revert')

    // 真实 /undo 路径：同样归 revert
    const source = ctx.inputTriggers && ctx.inputTriggers.sources[0]
    assert.ok(source, '夹具必须拿到注册的 /undo source')
    assert.equal(source.matchEnter(null, '/undo'), 'handled')
    const deadline = Date.now() + 1000
    while (Date.now() < deadline && ctx.stages.length === 0) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.ok(ctx.stages.length >= 1, '/undo 必须发出 stage/revert 请求')
    await ctx.h.settle(3)
    const hit = ctx.stages[0]
    const bySeq = rowsBySeq(ctx)
    const target = bySeq.get(hit.seq)
    assert.ok(target, '/undo 目标行必须仍在缓存')
    assert.equal(target.shadowed, true)
    assert.equal(target.ownShadowed, true, '/undo 命中行必须标 ownShadowed')
    assert.equal(target.editShadowed, false, '/undo 命中行不得标 editShadowed')
    assert.equal(ctx.h.api.__test.shadowKindOf(target), 'revert')
  } finally {
    ctx.dispose()
  }
})

test('调用点签名：编辑路径传 edit；行内回退与 /undo 传 revert', () => {
  const send = blockAt(src, 'async function sendEditAndResend')
  assert.ok(send, '找不到 sendEditAndResend')
  assert.match(flat(send), /markShadowed\([^)]*'edit'\s*\)/, '编辑路径必须把 kind=edit 传给 markRowsShadowedFrom')

  const btn = blockAt(src, 'var runUserRevert =')
  assert.ok(btn, '找不到 runUserRevert')
  assert.match(flat(btn), /markRowsShadowedFrom\(row\.seq, [^)]*'revert'\s*\)/, '行内回退必须传 kind=revert')

  const undo = blockAt(src, 'var runUndo =')
  assert.ok(undo, '找不到 runUndo')
  assert.match(flat(undo), /markRowsShadowedFrom\([^)]*'revert'\s*\)/, '/undo 必须传 kind=revert')
})
