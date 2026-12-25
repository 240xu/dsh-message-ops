/**
 * 0.80.2 · 编辑发送被拒后的独立重试 UX（真执行/渲染）。
 *
 * 用户明确要求：铅笔编辑是独立的一条线，失败时也不得把改后文本塞回 composer /
 * 写宿主草稿。编辑已写入（/edit 成功）但官方 prompt 被拒（stage:'send'）时：
 *   · 不得调用 stageDraft / setDraft、不写 localStorage 草稿、不碰 composer；
 *   · 必须出现独立于消息行与 composer 的重试界面（错误原因 + 「重试发送」「放弃」）；
 *   · 重试只调用官方 prompt（applied:true，不再次 POST /edit）；
 *   · 重试成功清理状态并通知/刷新；仍失败保持重试 UI；放弃保留已编辑状态并刷新；
 *   · 按会话隔离、同会话保留最近一条待重试；dispose 清理；
 *   · 旧宿主（session.prompt 缺席）仍走原有手动草稿降级，不混入新重试 UX。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { userBlock } from './_dom.js'
import { readSource, blockAt } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const BARE = '95fa0000-2222-4211-8211-222222222222'
const SID = 'session-' + BARE
const BARE_B = '95fa0000-3333-4311-8311-333333333333'
const SID_B = 'session-' + BARE_B
const DOCK_ID = 'message-ops-revert-dock'
const RETRY_ID = 'dsh-message-ops-edit-retry'
const DRAFT_KEY = 'dsh.conversation.'
const CHANGED_EVENT = 'dsh-message-ops:changed'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const either = (zh, en) => new RegExp(zh + '|' + en)
const tick = () => new Promise(resolve => setImmediate(resolve))
async function settleAsync(rounds = 4) {
  for (let i = 0; i < rounds; i++) await tick()
}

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

/** 假的官方 sessions 服务：每次调用 prompt 都记录；handler 控制结果。 */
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
              const out = handler ? handler(content, mode, calls.prompts.length, target) : null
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

/**
 * 挂载真客户端（真 apply + 真 `__test`），假 fetch 只服务 `/messages` 与 `/edit`。
 * @param {{messages?:Array, prompt?:Function, noSessions?:boolean, editStatus?:number,
 *   editError?:string, shadowedSeqs?:Array}} opts
 */
function createHarness(opts = {}) {
  const timers = quarantineTimers()
  const fetchCalls = []
  const openCalls = []
  const broadcasts = []
  const toasts = []
  const messages = opts.messages || []
  const sessions = opts.noSessions ? null : fakeSessions(opts.prompt)
  const fetchImpl = async (url, init) => {
    const s = String(url)
    fetchCalls.push({ url: s, init })
    if (s === '/api/message-ops/edit') {
      if (opts.editStatus && opts.editStatus !== 200) {
        return res(opts.editStatus, { ok: false, error: opts.editError || 'edit rejected' })
      }
      return okRes({ mode: 'edit', seq: 12, shadowedSeqs: opts.shadowedSeqs || [12, 13] })
    }
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({ running: false, total: messages.length, messages })
    }
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    return okRes({})
  }
  const services = {
    ...(sessions ? { sessions } : {}),
    uiWorkspace: { openSession: id => openCalls.push(id) },
    ...(opts.services || {}),
  }
  const h = mountClient(src, { fetch: fetchImpl, services })
  h.g.window.__dshDevkit = { toast: (msg, o) => toasts.push({ msg: String(msg), kind: o && o.kind }) }
  h.g.window.addEventListener(CHANGED_EVENT, () => broadcasts.push('changed'))
  const live = []
  h.api.__test.rememberInputActions(SID, {
    setDraft: text => live.push(['a', text]),
    persistDraft() {},
  })
  h.api.__test.rememberInputActions(SID_B, {
    setDraft: text => live.push(['b', text]),
    persistDraft() {},
  })
  const ctx = {
    h,
    timers,
    fetchCalls,
    openCalls,
    broadcasts,
    sessions,
    toasts,
    live,
    messages,
    async showSession(sid) {
      h.mount(h.component(DOCK_ID), { sessionId: sid })
      await h.settle(2)
    },
    async primeCache(rowCount) {
      h.g.window.dispatchEvent({ type: 'scroll' })
      const ok = await waitFor(() => {
        const cache = h.api.__test.peekRowsCache()
        return !!cache && cache.sid === BARE && cache.rows === rowCount
      })
      assert.ok(ok, '行缓存必须落地：' + JSON.stringify(h.api.__test.peekRowsCache()))
      await h.settle(2)
    },
    drafts() {
      return [...h.g.localStorage._m.keys()].filter(k => k.startsWith(DRAFT_KEY))
    },
    draftsFor(sid) {
      return [...h.g.localStorage._m.entries()].filter(([k]) => k.startsWith(DRAFT_KEY + sid))
    },
    dispose() {
      timers.restore()
      h.dispose()
    },
  }
  return ctx
}

/** 通过真 `openInlineEdit` 打开编辑器（不注入 send，走真实 sendEditAndResend）。 */
function openEditor(ctx, opts = {}) {
  const seq = opts.seq || 12
  const rawSid = opts.rawSid || SID
  const { block, actions } = userBlock(seq)
  ctx.h.document.body.appendChild(block)
  const btn = ctx.h.document.createElement('button')
  btn.className = 'mopsUserEdit'
  actions.appendChild(btn)
  const calls = { stash: [], notify: [] }
  const deps = {
    running: () => false,
    ...(opts.deps || {}),
  }
  if (opts.stashSpy === true) {
    deps.stageDraft = (sid, text) => {
      calls.stash.push([sid, text])
      return opts.stashResult === undefined ? true : opts.stashResult
    }
  }
  if (opts.notifySpy === true) {
    deps.notify = (text, level) => calls.notify.push([text, level])
  }
  ctx.h.api.__test.openInlineEdit(btn, block, { seq, fullText: opts.fullText || '这条消息的完整原文' }, rawSid, deps)
  const wrap = block.querySelector('.mopsIeWrap')
  assert.ok(wrap, '编辑器必须打开')
  return {
    block,
    btn,
    wrap,
    ta: wrap.querySelector('.mopsIeText'),
    status: wrap.querySelector('.mopsIeStatus'),
    sendBtn: wrap.querySelectorAll('.mopsIeBtn')[1],
    calls,
    rawSid,
    seq,
  }
}

function submitText(editor, text) {
  editor.ta.value = text
  editor.ta.dispatch('input')
  editor.ta.dispatch('keydown', { key: 'Enter' })
}

function retryBar(ctx) {
  return ctx.h.document.getElementById(RETRY_ID) || ctx.h.document.body.querySelector('.mopsEditRetry') || null
}
function retryBtn(bar) {
  return bar.querySelector('[data-mops-edit-retry="retry"]')
}
function abandonBtn(bar) {
  return bar.querySelector('[data-mops-edit-retry="abandon"]')
}
function reasonOf(bar) {
  return bar.querySelector('.mopsEditRetryReason').textContent
}
async function waitBar(ctx) {
  const ok = await waitFor(() => !!retryBar(ctx))
  assert.ok(ok, '重试界面必须出现')
  return retryBar(ctx)
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · stage:'send'：不写草稿 / 不碰 composer；出现独立重试 UI
// ═══════════════════════════════════════════════════════════════════════════
test('stage:send：不调用 stageDraft/setDraft、不写草稿、不塞回 composer；出现含原因与重试/放弃的独立 UI', async () => {
  const ctx = createHarness({
    prompt: (content, mode, n) => (n === 1 ? { ok: false, error: { code: 'session-busy' } } : { ok: true, value: { accepted: true } }),
  })
  try {
    const editor = openEditor(ctx)
    submitText(editor, '改后的文本')
    const bar = await waitBar(ctx)
    await settleAsync()

    assert.equal(ctx.fetchCalls.filter(c => c.url === '/api/message-ops/edit').length, 1, '首次只写一次 /edit')
    assert.equal(ctx.sessions.calls.prompts.length, 1, '首次只调用一次官方 prompt')
    assert.deepEqual(editor.calls.stash, [], 'stage:send 不得调用 stageDraft')
    assert.deepEqual(ctx.live, [], 'stage:send 不得调用 setDraft 驱动 composer')
    assert.deepEqual(ctx.drafts(), [], 'stage:send 不得写任何会话草稿键')
    assert.equal(editor.wrap.isConnected, false, '编辑已写入/行被替换后关闭行内编辑器')
    assert.equal(ctx.h.document.body.querySelectorAll('.mopsIeWrap').length, 0, '不得把编辑框留在行里')

    // 独立重试 UI：挂在 body 下（不依赖被隐藏的消息行，也不在 composer 里）
    assert.equal(bar.parentElement, ctx.h.document.body, '重试 UI 必须独立挂载，不依附消息行/composer')
    assert.equal(bar.closest('[data-composer-seat]'), null, '重试 UI 不得放进 composer')
    assert.match(
      bar.querySelector('.mopsEditRetryTitle').textContent,
      either('编辑已生效，但新消息尚未发送', 'The edit was applied, but the new message was not sent'),
      '标题必须如实说编辑已生效但未发送',
    )
    assert.match(reasonOf(bar), /session-busy/, '必须显示被拒原因')
    assert.match(reasonOf(bar), either('发送被拒', 'rejected'), '原因前必须有发送被拒说明')
    assert.match(retryBtn(bar).textContent, either('重试发送', 'Retry sending'), '必须有「重试发送」')
    assert.match(abandonBtn(bar).textContent, either('放弃发送', 'Discard sending'), '必须有「放弃」')
    assert.doesNotMatch(bar.querySelector('.mopsEditRetryTitle').textContent + reasonOf(bar), /回撤|回滚|撤销|revert/i, '重试 UI 文案不得带撤回/回滚语义')

    // 通知仍如实说明（D-3/警告），且没有把文本放进 composer
    const warn = ctx.toasts.find(t => t.kind === 'warn' && /session-busy/.test(t.msg))
    assert.ok(warn, '发送被拒必须有 warn 通知')

    assert.equal(typeof ctx.h.api.__test.peekEditRetry, 'function')
    const pending = ctx.h.api.__test.peekEditRetry(SID)
    assert.ok(pending, '待重试编辑必须按会话登记')
    assert.equal(pending.seq, 12)
    assert.equal(pending.text, '改后的文本')
    assert.match(String(pending.reason), /session-busy/)
  } finally {
    ctx.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · 点击重试：只调用官方 prompt（不再次 POST /edit），成功收尾
// ═══════════════════════════════════════════════════════════════════════════
test('重试发送：只调用官方 prompt（零第二次 /edit），成功后清理 UI、清草稿、通知并刷新视图', async () => {
  let calls = 0
  const ctx = createHarness({
    prompt: () => {
      calls += 1
      return calls === 1 ? { ok: false, error: { code: 'session-busy' } } : { ok: true, value: { accepted: true } }
    },
  })
  try {
    const editor = openEditor(ctx)
    submitText(editor, '改后的文本')
    const bar = await waitBar(ctx)
    await settleAsync()

    const fetchBefore = ctx.fetchCalls.length
    const openBefore = ctx.openCalls.length
    const broadcastsBefore = ctx.broadcasts.length

    retryBtn(bar).dispatch('click')
    const gone = await waitFor(() => !retryBar(ctx))
    await settleAsync()
    assert.ok(gone, '重试成功后重试 UI 必须关闭')

    assert.equal(ctx.fetchCalls.filter(c => c.url === '/api/message-ops/edit').length, 1, '重试不得再次 POST /edit')
    assert.equal(ctx.fetchCalls.length, fetchBefore, '重试阶段零网络请求')
    assert.equal(ctx.sessions.calls.prompts.length, 2, '重试只调用官方 prompt 一次')
    assert.deepEqual(ctx.sessions.calls.prompts[1][0], [{ type: 'text', text: '改后的文本' }])
    assert.equal(ctx.sessions.calls.prompts[1][1], 'queue', "prompt 仍用 'queue'")
    assert.deepEqual(ctx.live, [], '重试不得写 composer')
    assert.deepEqual(ctx.drafts(), [], '重试不得写草稿')
    assert.equal(ctx.h.api.__test.peekEditRetry(SID), null, '成功后必须清理待重试状态')
    assert.ok(ctx.openCalls.length > openBefore, '成功后必须刷新视图（openSession）')
    assert.ok(ctx.broadcasts.length > broadcastsBefore, '成功后必须广播 CHANGED 刷新')
    const last = ctx.toasts.at(-1)
    assert.ok(last && last.kind !== 'error' && /已编辑|Edited/.test(last.msg) && /已发送|has been sent/.test(last.msg), '成功后必须通知已编辑并发送')
  } finally {
    ctx.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 重试仍失败：保持重试 UI，可再次重试
// ═══════════════════════════════════════════════════════════════════════════
test('重试仍失败：保持重试 UI、更新原因、零草稿零 /edit；再次重试可成功', async () => {
  let calls = 0
  const ctx = createHarness({
    prompt: () => {
      calls += 1
      if (calls === 1) return { ok: false, error: { code: 'busy-1' } }
      if (calls === 2) return { ok: false, error: { code: 'busy-2' } }
      return { ok: true, value: { accepted: true } }
    },
  })
  try {
    const editor = openEditor(ctx)
    submitText(editor, '改后的文本')
    let bar = await waitBar(ctx)
    await settleAsync()
    assert.match(reasonOf(bar), /busy-1/)

    retryBtn(bar).dispatch('click')
    const updated = await waitFor(() => {
      const b = retryBar(ctx)
      return !!b && /busy-2/.test(reasonOf(b))
    })
    await settleAsync()
    assert.ok(updated, '重试仍失败必须保留重试 UI 并更新失败原因')
    bar = retryBar(ctx)
    assert.ok(bar, '重试 UI 不得消失')
    assert.equal(retryBtn(bar).disabled, false, '失败后按钮必须恢复可点（可再次重试）')
    assert.equal(abandonBtn(bar).disabled, false, '放弃按钮必须可用')
    assert.equal(ctx.fetchCalls.filter(c => c.url === '/api/message-ops/edit').length, 1, '重试失败也不得重发 /edit')
    assert.equal(ctx.sessions.calls.prompts.length, 2)
    assert.deepEqual(ctx.live, [])
    assert.deepEqual(ctx.drafts(), [])
    const pending = ctx.h.api.__test.peekEditRetry(SID)
    assert.ok(pending && /busy-2/.test(String(pending.reason)), '待重试状态原因必须更新')
    assert.equal(pending.busy, false)

    // 再次重试成功
    retryBtn(bar).dispatch('click')
    assert.ok(await waitFor(() => !retryBar(ctx)), '再次重试成功后关闭重试 UI')
    await settleAsync()
    assert.equal(ctx.fetchCalls.filter(c => c.url === '/api/message-ops/edit').length, 1)
    assert.equal(ctx.sessions.calls.prompts.length, 3)
    assert.equal(ctx.h.api.__test.peekEditRetry(SID), null)
    assert.deepEqual(ctx.drafts(), [])
  } finally {
    ctx.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · 放弃：保留已编辑遮蔽状态、不发送、不写 composer、刷新到已编辑状态
// ═══════════════════════════════════════════════════════════════════════════
test('放弃发送：保留已生效编辑（行缓存仍遮蔽）、不发送新消息、不写 composer、刷新并清 UI', async () => {
  const ctx = createHarness({
    messages: [userMsg(11, '十一条'), userMsg(12, '十二条'), userMsg(13, '十三条'), userMsg(14, '十四条')],
    prompt: () => ({ ok: false, error: { code: 'session-busy' } }),
  })
  try {
    await ctx.showSession(SID)
    await ctx.primeCache(4)
    const editor = openEditor(ctx)
    submitText(editor, '改后的第十二条')
    const bar = await waitBar(ctx)
    await settleAsync()

    // 前提：编辑写入成功后本地行缓存已按 edit 归属遮蔽（0.80.2）
    let rows = new Map(ctx.h.api.__test.peekRowsCacheRows().map(r => [r.seq, r]))
    for (const seq of [12, 13]) {
      assert.equal(rows.get(seq).shadowed, true, `#${seq} 前提：编辑已乐观遮蔽`)
      assert.equal(rows.get(seq).editShadowed, true, `#${seq} 前提：归 edit`)
      assert.equal(rows.get(seq).ownShadowed, false)
    }

    const openBefore = ctx.openCalls.length
    const broadcastsBefore = ctx.broadcasts.length
    abandonBtn(bar).dispatch('click')
    assert.ok(await waitFor(() => !retryBar(ctx)), '放弃后重试 UI 必须关闭')
    await settleAsync()

    assert.equal(ctx.fetchCalls.filter(c => c.url === '/api/message-ops/edit').length, 1, '放弃不得再次写 /edit')
    assert.ok(
      ctx.fetchCalls.every(c => !/\/revert|\/restore|\/delete/.test(c.url)),
      '放弃不得写入回撤/恢复/删除请求（没有回撤语义）',
    )
    assert.equal(ctx.sessions.calls.prompts.length, 1, '放弃不得再发送新消息')
    assert.deepEqual(ctx.live, [], '放弃不得写 composer')
    assert.deepEqual(ctx.drafts(), [], '放弃不得写草稿')
    assert.equal(ctx.h.api.__test.peekEditRetry(SID), null, '放弃后清理待重试状态')
    assert.equal(ctx.h.document.body.querySelectorAll('.mopsIeWrap').length, 0)

    // 旧消息保持遮蔽（已生效编辑不被回滚）
    rows = new Map(ctx.h.api.__test.peekRowsCacheRows().map(r => [r.seq, r]))
    for (const seq of [12, 13]) {
      assert.equal(rows.get(seq).shadowed, true, `放弃后 #${seq} 仍保持遮蔽`)
      assert.equal(rows.get(seq).editShadowed, true, `放弃后 #${seq} 仍归 edit`)
      assert.equal(rows.get(seq).ownShadowed, false, `放弃后 #${seq} 仍不归 revert`)
    }
    assert.equal(rows.get(14).shadowed, false, '精确集外的 #14 不受影响')

    assert.ok(ctx.openCalls.length > openBefore, '放弃后必须刷新到已编辑状态（openSession）')
    assert.ok(ctx.broadcasts.length > broadcastsBefore, '放弃后必须广播 CHANGED')
    const last = ctx.toasts.at(-1)
    assert.ok(last && last.kind !== 'error', '放弃必须有提示')
    assert.match(
      last.msg,
      either('已放弃发送新消息；编辑保持生效', 'Discarded sending the new message; the edit stays applied'),
      '放弃文案必须说明编辑保持生效、不发送新消息',
    )
    assert.doesNotMatch(last.msg, /回撤|回滚|撤销|revert/i)
  } finally {
    ctx.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · 正常成功 / stage:'edit' 失败 / 旧宿主降级 不回归
// ═══════════════════════════════════════════════════════════════════════════
test('正常成功路径不回归：单次 /edit + 单次 prompt、零草稿、无重试 UI', async () => {
  const ctx = createHarness()
  try {
    const editor = openEditor(ctx)
    submitText(editor, '改后的文本')
    const done = await waitFor(() => ctx.toasts.some(t => /已编辑|Edited/.test(t.msg) && /已发送|has been sent/.test(t.msg)))
    await settleAsync()
    assert.ok(done, '正常成功必须通知已发送')
    assert.equal(ctx.fetchCalls.filter(c => c.url === '/api/message-ops/edit').length, 1)
    assert.equal(ctx.sessions.calls.prompts.length, 1)
    assert.equal(retryBar(ctx), null, '正常成功不得出现重试 UI')
    assert.equal(ctx.h.api.__test.peekEditRetry(SID), null)
    assert.equal(editor.wrap.isConnected, false)
    assert.deepEqual(ctx.live, [])
    assert.deepEqual(ctx.drafts(), [])
  } finally {
    ctx.dispose()
  }
})

test("stage:'edit' 失败：保留编辑框与文本、显示原因、零 prompt/零重试 UI/零草稿", async () => {
  const ctx = createHarness({ editStatus: 409, editError: 'session is running' })
  try {
    const editor = openEditor(ctx)
    submitText(editor, '改后的文本')
    await waitFor(() => editor.status.hidden === false)
    await settleAsync()
    assert.equal(editor.wrap.isConnected, true, '编辑写入失败必须保留编辑框')
    assert.equal(editor.ta.value, '改后的文本', '文本不得丢失')
    assert.match(editor.status.textContent, /session is running/)
    assert.match(editor.status.textContent, either('编辑失败：', 'Edit failed: '))
    assert.equal(retryBar(ctx), null, '编辑写入失败不得出现发送重试 UI')
    assert.equal(ctx.sessions.calls.prompts.length, 0, '编辑写入失败绝不许发送')
    assert.equal(ctx.fetchCalls.filter(c => c.url === '/api/message-ops/edit').length, 1)
    assert.deepEqual(ctx.live, [])
    assert.deepEqual(ctx.drafts(), [])
    assert.equal(ctx.h.api.__test.peekEditRetry(SID), null)
  } finally {
    ctx.dispose()
  }
})

test('旧宿主降级（session.prompt 缺席）：保留手动草稿回退与文案，不显示新重试 UI', async () => {
  const ctx = createHarness({ noSessions: true })
  try {
    const editor = openEditor(ctx)
    submitText(editor, '改后的文本')
    const done = await waitFor(() => ctx.toasts.some(t => /输入框|composer/.test(t.msg)))
    await settleAsync()
    assert.ok(done, '旧宿主降级必须提示按回车发送')
    assert.equal(retryBar(ctx), null, '旧宿主降级属于宿主能力缺失，不走发送重试 UI')
    assert.equal(ctx.h.api.__test.peekEditRetry(SID), null, '旧宿主降级不得登记待重试编辑')
    assert.equal(editor.wrap.isConnected, false)
    const draft = ctx.draftsFor(SID)
    assert.equal(draft.length, 1, '旧宿主降级仍写该会话草稿键')
    assert.equal(JSON.parse(draft[0][1]).draft, '改后的文本')
    assert.deepEqual(ctx.live, [], '降级路径写草稿键，不驱动活编辑器 setDraft')
    assert.match(
      ctx.toasts.at(-1).msg,
      either('已编辑，改后的文本已放进输入框——请按回车发送', 'Edited; the edited text is in the composer — press Enter to send'),
    )
  } finally {
    ctx.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 6 · 状态生命周期：按会话隔离 / 同会话最近一条 / 后续成功清理 / dispose
// ═══════════════════════════════════════════════════════════════════════════
test('按会话隔离：切会话隐藏不串；切回恢复；放弃只清当前会话', async () => {
  const okTexts = new Set()
  const ctx = createHarness({
    prompt: content => {
      const text = content[0] && content[0].text
      if (okTexts.has(text)) return { ok: true, value: { accepted: true } }
      return { ok: false, error: { code: 'busy-' + text } }
    },
  })
  try {
    await ctx.showSession(SID)
    const editorA = openEditor(ctx, { rawSid: SID, seq: 12 })
    submitText(editorA, 'A-edit')
    let bar = await waitBar(ctx)
    await settleAsync()
    assert.match(reasonOf(bar), /busy-A-edit/)
    assert.ok(ctx.h.api.__test.peekEditRetry(SID))

    // 切到 B：A 的重试 UI 不得跟到 B
    await ctx.showSession(SID_B)
    assert.equal(retryBar(ctx), null, '切会话后不得显示其它会话的重试 UI')
    assert.ok(ctx.h.api.__test.peekEditRetry(SID), 'A 的待重试状态仍按会话保存')

    // 在 B 制造另一条待重试
    const editorB = openEditor(ctx, { rawSid: SID_B, seq: 22 })
    submitText(editorB, 'B-edit')
    bar = await waitBar(ctx)
    await settleAsync()
    assert.match(reasonOf(bar), /busy-B-edit/)
    assert.ok(ctx.h.api.__test.peekEditRetry(SID_B))

    // 切回 A：只显示 A 自己的原因
    await ctx.showSession(SID)
    bar = await waitBar(ctx)
    assert.match(reasonOf(bar), /busy-A-edit/, '切回 A 必须恢复 A 的原因')
    assert.doesNotMatch(reasonOf(bar), /busy-B-edit/, '不得串显示 B 的原因')

    // 放弃 A：只清 A，B 仍保留
    abandonBtn(bar).dispatch('click')
    assert.ok(await waitFor(() => !retryBar(ctx)))
    await settleAsync()
    assert.equal(ctx.h.api.__test.peekEditRetry(SID), null, '放弃 A 必须清理 A 的状态')
    assert.ok(ctx.h.api.__test.peekEditRetry(SID_B), '放弃 A 不得清掉 B 的状态')

    // 切回 B：B 的重试 UI 仍在
    await ctx.showSession(SID_B)
    bar = await waitBar(ctx)
    assert.match(reasonOf(bar), /busy-B-edit/)
  } finally {
    ctx.dispose()
  }
})

test('同一会话多次编辑失败：只保留最近一条待重试编辑', async () => {
  const seen = new Map()
  const ctx = createHarness({
    prompt: content => {
      const text = content[0] && content[0].text
      const n = (seen.get(text) || 0) + 1
      seen.set(text, n)
      if (text === 'second' && n >= 2) return { ok: true, value: { accepted: true } }
      return { ok: false, error: { code: 'busy-' + text } }
    },
  })
  try {
    const first = openEditor(ctx, { seq: 12 })
    submitText(first, 'first')
    let bar = await waitBar(ctx)
    await settleAsync()
    assert.match(reasonOf(bar), /busy-first/)
    assert.equal(ctx.h.api.__test.peekEditRetry(SID).text, 'first')

    const second = openEditor(ctx, { seq: 13 })
    submitText(second, 'second')
    const updated = await waitFor(() => {
      const rec = ctx.h.api.__test.peekEditRetry(SID)
      return !!rec && rec.text === 'second'
    })
    await settleAsync()
    assert.ok(updated, '同会话新失败必须替换旧待重试')
    bar = retryBar(ctx)
    assert.ok(bar, '仍只显示一个重试 UI')
    assert.equal(ctx.h.document.body.querySelectorAll('.mopsEditRetry').length, 1, '同屏只能有一个重试 UI')
    assert.match(reasonOf(bar), /busy-second/, 'UI 必须显示最近一次失败原因')
    const rec = ctx.h.api.__test.peekEditRetry(SID)
    assert.equal(rec.seq, 13)
    assert.equal(rec.text, 'second')
    assert.equal(ctx.sessions.calls.prompts.length, 2, '两次首次提交各失败一次')
    assert.equal(ctx.fetchCalls.filter(c => c.url === '/api/message-ops/edit').length, 2)

    retryBtn(bar).dispatch('click')
    assert.ok(await waitFor(() => !retryBar(ctx)))
    await settleAsync()
    assert.equal(ctx.fetchCalls.filter(c => c.url === '/api/message-ops/edit').length, 2, '重试只重发最近一条，不重发 /edit')
    assert.equal(ctx.sessions.calls.prompts.length, 3)
    assert.deepEqual(ctx.sessions.calls.prompts[2][0], [{ type: 'text', text: 'second' }])
    assert.equal(ctx.h.api.__test.peekEditRetry(SID), null)
  } finally {
    ctx.dispose()
  }
})

test('后续新编辑成功：清理该会话遗留的待重试状态', async () => {
  let calls = 0
  const ctx = createHarness({
    prompt: () => {
      calls += 1
      return calls === 1 ? { ok: false, error: { code: 'busy-first' } } : { ok: true, value: { accepted: true } }
    },
  })
  try {
    const first = openEditor(ctx, { seq: 12 })
    submitText(first, 'first')
    await waitBar(ctx)
    await settleAsync()
    assert.ok(ctx.h.api.__test.peekEditRetry(SID), '前提：已有一条待重试')

    const second = openEditor(ctx, { seq: 13 })
    submitText(second, 'followup')
    const cleared = await waitFor(() => ctx.h.api.__test.peekEditRetry(SID) === null)
    await settleAsync()
    assert.ok(cleared, '新编辑成功后必须清理旧待重试状态')
    assert.equal(retryBar(ctx), null, '旧重试 UI 必须随状态清理关闭')
    assert.equal(ctx.sessions.calls.prompts.length, 2, '只发送了旧失败一次 + 新成功一次，不重发旧文本')
    assert.deepEqual(ctx.sessions.calls.prompts[1][0], [{ type: 'text', text: 'followup' }])
  } finally {
    ctx.dispose()
  }
})

test('dispose（HMR/卸载）：移除重试 UI、清状态、不留定时器', async () => {
  const ctx = createHarness({
    prompt: () => ({ ok: false, error: { code: 'session-busy' } }),
  })
  try {
    const editor = openEditor(ctx)
    submitText(editor, '改后的文本')
    await waitBar(ctx)
    await settleAsync()
    assert.ok(ctx.h.api.__test.peekEditRetry(SID))
    const install = ctx.h.g.window.__MOPS_USER_REVERT_INSTALLED
    assert.ok(install && typeof install.dispose === 'function', '注入器安装记录必须暴露 dispose')
    install.dispose()
    assert.equal(retryBar(ctx), null, 'dispose 必须移除重试 UI')
    assert.equal(ctx.h.api.__test.peekEditRetry(SID), null, 'dispose 必须清理待重试状态')
    assert.equal(ctx.timers.pending.size, 0, '失败重试路径不得泄漏定时器')
  } finally {
    ctx.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 7 · i18n：新 key 中英同序、无回撤措辞、占位符一致
// ═══════════════════════════════════════════════════════════════════════════
function grabDict(name) {
  const marker = 'const ' + name + ' = {'
  const block = blockAt(src, marker)
  assert.ok(block, `找不到 ${name}`)
  const out = {}
  for (const m of block.matchAll(/'([a-zA-Z][\w.]*)':\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)) {
    out[m[1]] = m[2] ?? m[3]
  }
  return out
}
function dictKeys(name) {
  const block = blockAt(src, 'const ' + name + ' = {')
  assert.ok(block, `找不到 ${name}`)
  return [...block.matchAll(/'([a-zA-Z][\w.]*)':/g)].map(m => m[1])
}

test('i18n：重试界面新增 key 两侧齐全、同 key 同序、zh 中文/en 非中文、占位符一致且无回撤措辞', () => {
  const zh = grabDict('zhDict')
  const en = grabDict('enDict')
  const zhKeys = dictKeys('zhDict')
  const enKeys = dictKeys('enDict')
  assert.deepEqual(zhKeys, enKeys, 'zh/en key 序列必须一致')

  const keys = [
    'edit.retryTitle',
    'edit.retryReason',
    'edit.retrySend',
    'edit.retrySending',
    'edit.retryAbandon',
    'edit.retryAbandonHint',
    'edit.retryAbandoned',
    'edit.retryNote',
  ]
  const cjk = /[\u3400-\u9fff]/
  const placeholders = s => (String(s).match(/\{[a-zA-Z]+\}/g) || []).sort()
  for (const key of keys) {
    assert.equal(typeof zh[key], 'string', 'zh 缺 ' + key)
    assert.equal(typeof en[key], 'string', 'en 缺 ' + key)
    assert.ok(cjk.test(zh[key]), `zh ${key} 必须是中文：${zh[key]}`)
    assert.ok(!cjk.test(en[key]), `en ${key} 不得混入中文：${en[key]}`)
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), `占位符不一致：${key}`)
    assert.doesNotMatch(zh[key], /回撤|回滚|撤销/, `zh ${key} 不得带撤回/回滚措辞`)
    assert.doesNotMatch(en[key], /revert|undo/i, `en ${key} 不得带 revert/undo 措辞`)
  }
  // 新 key 必须成块紧跟 edit.shortcut（实现中的顺序）
  for (const [name, all] of [
    ['zhDict', zhKeys],
    ['enDict', enKeys],
  ]) {
    const at = all.indexOf('edit.shortcut')
    assert.notEqual(at, -1, name + ' 缺 edit.shortcut')
    assert.deepEqual(all.slice(at + 1, at + 1 + keys.length), keys, name + ' 新 key 必须紧随 edit.shortcut 成块同序')
  }
  // 占位符自证：reason 模板必须带 {reason}
  assert.ok(zh['edit.retryReason'].includes('{reason}'))
  assert.ok(en['edit.retryReason'].includes('{reason}'))
})
