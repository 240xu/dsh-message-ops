/**
 * 0.80.0 · 编辑（铅笔）独立于回撤的行为锁（真执行）。
 *
 * 旧实现把「编辑」复用回撤链路（POST /revert → 写回撤 marker → 回撤 dock /
 * 面板「已回滚」/ 可恢复）。新契约：编辑写独立 marker（POST /edit）、文案去回撤化、
 * 面板按 editShadowed 区分「已编辑替换」与「已回滚」。
 *
 * 覆盖：
 *   a 编辑提交只 POST /edit（不是 /revert），编辑成功后才调用官方 prompt
 *   b 成功流程：stage done/submitted，toast 用新文案，主路径零草稿 / 零 setDraft
 *   c prompt 被拒：stage send，重试只重发、不再 POST 第二个 /edit
 *   d 编辑写入失败：stage edit，零 prompt / 零草稿 / 零广播 / 零 openSession
 *   e i18n 静态断言：edit.* / slot.edit* 值去回撤化（含负控自证）
 *   f 面板：editShadowed 行显示「已编辑替换」徽标且不计入已回滚；shadowed 行仍「已回滚」
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { userBlock } from './_dom.js'
import { readSource, blockAt } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const BARE = '95fa'
const SID = 'session-' + BARE
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'
const DRAFT_KEY = 'dsh.conversation.'
const CHANGED_EVENT = 'dsh-message-ops:changed'
const ZH_FORBIDDEN = /回撤|回滚|撤销/
const EN_FORBIDDEN = /revert|undo/i
const tick = () => new Promise(resolve => setImmediate(resolve))

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const either = (zh, en) => new RegExp(zh + '|' + en)

/** 假的官方 sessions 服务：记录 using / prompt，并允许用例控制 prompt 结果。 */
function fakeSessions(handler, events) {
  const calls = { using: [], prompts: [] }
  return {
    calls,
    using(target, options, op) {
      calls.using.push([target, options && options.source])
      if (events) events.push(['using', target, options && options.source])
      const reference = {
        sessionId: target,
        ready: Promise.resolve({}),
        binding: {
          session: {
            prompt: (content, mode) => {
              calls.prompts.push([content, mode])
              if (events) events.push(['prompt', content, mode])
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

/**
 * 挂载真客户端（真 apply + 真 __test 面），全局 fetch 记录调用顺序。
 * @param {{editStatus?:number, editError?:string, prompt?:Function, events?:Array}} opts
 */
function createHarness(opts = {}) {
  const timers = quarantineTimers()
  const events = opts.events || []
  const fetchCalls = []
  const openCalls = []
  const fetchImpl = async (url, init) => {
    const s = String(url)
    fetchCalls.push({ url: s, init })
    events.push(['fetch', s])
    if (s === '/api/message-ops/edit') {
      if (opts.editStatus && opts.editStatus !== 200) {
        return res(opts.editStatus, { ok: false, error: opts.editError || 'edit rejected' })
      }
      return okRes({ mode: 'edit', seq: 12, shadowedSeqs: [12, 13] })
    }
    return okRes({})
  }
  const sessions = fakeSessions(opts.prompt, events)
  const services = {
    sessions,
    uiWorkspace: {
      openSession: id => {
        openCalls.push(id)
        events.push(['openSession', id])
      },
    },
  }
  const h = mountClient(src, { fetch: fetchImpl, services })
  const toasts = []
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg: String(msg), kind: opts && opts.kind }) }
  const broadcasts = []
  h.g.window.addEventListener(CHANGED_EVENT, () => broadcasts.push('changed'))
  const live = []
  h.api.__test.rememberInputActions(SID, {
    setDraft: text => live.push(text),
    persistDraft() {},
  })
  const ctx = {
    h,
    timers,
    events,
    fetchCalls,
    openCalls,
    sessions,
    toasts,
    broadcasts,
    live,
    dispose() {
      timers.restore()
      h.dispose()
    },
  }
  return ctx
}

/** 通过真 `openInlineEdit` 打开编辑器（不注入 send，走真实 `sendEditAndResend`）。 */
function openEditor(ctx, opts = {}) {
  const seq = opts.seq || 12
  const rawSid = opts.rawSid || SID
  const { block, actions } = userBlock(seq)
  ctx.h.document.body.appendChild(block)
  const btn = ctx.h.document.createElement('button')
  btn.className = 'mopsUserEdit'
  actions.appendChild(btn)
  const calls = { notify: [], stash: [] }
  const deps = {
    running: () => false,
    ...(opts.deps || {}),
  }
  if (opts.realStash !== true) {
    deps.stageDraft = (sid, text) => {
      calls.stash.push([sid, text])
      return opts.stashResult === undefined ? true : opts.stashResult
    }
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
    deps,
    rawSid,
    seq,
  }
}

function submitText(editor, text) {
  editor.ta.value = text
  editor.ta.dispatch('input')
  editor.ta.dispatch('keydown', { key: 'Enter' })
}

// ═══════════════════════════════════════════════════════════════════════════
// a · 编辑走 /edit，不走 /revert；编辑成功后才 prompt
// ═══════════════════════════════════════════════════════════════════════════
test('a · 点击编辑提交只 POST /api/message-ops/edit（不是 /revert），成功后才官方 prompt', async () => {
  const ctx = createHarness()
  try {
    const editor = openEditor(ctx)
    submitText(editor, '改后的文本')
    await tick()

    const urls = ctx.fetchCalls.map(c => c.url)
    assert.deepEqual(urls, ['/api/message-ops/edit'], '编辑提交只能打 /edit；出现 /revert 即回退到旧链路')
    assert.ok(!urls.some(u => u.includes('/revert')), '编辑不得调用 /api/message-ops/revert')
    const req = ctx.fetchCalls[0]
    assert.equal(req.init.method, 'POST')
    assert.deepEqual(JSON.parse(req.init.body), { sessionId: BARE, seq: 12 }, '请求体只带裸 sessionId + seq')

    // 负控：若改回 /revert，上面的 URL 集合断言必红；这里再显式确认顺序。
    assert.equal(ctx.events.filter(e => e[0] === 'fetch' && e[1] === '/api/message-ops/edit').length, 1)
    const editAt = ctx.events.findIndex(e => e[0] === 'fetch' && e[1] === '/api/message-ops/edit')
    const promptAt = ctx.events.findIndex(e => e[0] === 'prompt')
    assert.ok(promptAt > editAt, '必须 /edit 成功之后才调用官方 prompt')
    assert.equal(ctx.events.filter(e => e[0] === 'prompt').length, 1, '只发送一次')
    const prompt = ctx.sessions.calls.prompts[0]
    assert.equal(prompt[1], 'queue', "prompt 用 'queue' 模式")
    assert.deepEqual(prompt[0], [{ type: 'text', text: '改后的文本' }])
    assert.deepEqual(ctx.sessions.calls.using[0], [SID, 'messageEdit'], '发送面仍是官方 sessions.using + messageEdit source')
  } finally {
    ctx.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// b · 成功流程
// ═══════════════════════════════════════════════════════════════════════════
test('b · 成功流程：stage done/submitted，toast 新文案，主路径不写草稿、不 setDraft', async () => {
  const ctx = createHarness()
  try {
    // ① 编排层返回值
    const directCalls = []
    const out = await ctx.h.api.__test.sendEditAndResend({
      sessionId: BARE,
      rawSessionId: SID,
      seq: 12,
      text: '改后的文本',
      deps: {
        fetch: async (url, init) => {
          directCalls.push(['fetch', url, JSON.parse(init.body)])
          return okRes({ mode: 'edit', seq: 12, shadowedSeqs: [12, 13] })
        },
        markRowsShadowedFrom: (...args) => directCalls.push(['markRowsShadowedFrom', ...args]),
        emitChanged: () => directCalls.push(['emitChanged']),
        openSessionById: () => directCalls.push(['openSessionById']),
        prompt: (text, mode) => {
          directCalls.push(['prompt', text, mode])
          return Promise.resolve({ ok: true, accepted: true })
        },
      },
    })
    assert.equal(out.ok, true)
    assert.equal(out.stage, 'done')
    assert.equal(out.submitted, true)
    assert.equal(out.mode, 'official')
    assert.equal(directCalls[0][1], '/api/message-ops/edit', '编排层第一步必须是 POST /edit')
    assert.equal(directCalls.filter(c => c[0] === 'writeSessionDraft').length, 0, '主路径不得写草稿')
    const markCall = directCalls.find(c => c[0] === 'markRowsShadowedFrom')
    assert.ok(markCall, '成功后必须标遮蔽（防 409 护栏）')
    assert.equal(markCall[1], 12, '标遮蔽仍带目标 seq 作为兜底边界')
    assert.deepEqual(markCall[2], [12, 13], '服务端给了 shadowedSeqs 时优先传精确集')
    assert.equal(markCall[3], 'edit', '编辑路径必须把遮蔽归属标成 edit（不是默认 revert）')

    // ② UI 真执行：成功 toast + 零草稿 + 零 setDraft + 编辑器关闭
    const editor = openEditor(ctx)
    submitText(editor, '改后的文本')
    await tick()
    assert.equal(editor.wrap.isConnected, false, '成功后关闭编辑器')
    assert.equal(ctx.toasts.length, 1, '成功只提示一次')
    assert.equal(ctx.toasts[0].kind || 'ok', 'ok')
    assert.match(
      ctx.toasts[0].msg,
      either('已编辑，改后的消息已发送', 'Edited; the edited message has been sent'),
      'toast 必须用编辑文案，不是回撤文案',
    )
    assert.doesNotMatch(ctx.toasts[0].msg, /回撤|回滚|撤销|revert/i, 'toast 不得再出现回撤语义')
    assert.deepEqual(editor.calls.stash, [], '主路径不得走草稿回退')
    assert.deepEqual(ctx.live, [], '主路径不得 setDraft 驱动 composer')
    const draftKeys = [...ctx.h.g.localStorage._m.keys()].filter(k => k.startsWith(DRAFT_KEY))
    assert.deepEqual(draftKeys, [], '主路径不得写该会话草稿键')
  } finally {
    ctx.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// c · prompt 被拒：重试只重发，不再打第二个 /edit
// ═══════════════════════════════════════════════════════════════════════════
test('c · prompt 被拒：stage send，不写草稿/不回填 composer；独立重试 UI 只重发不再 POST 第二个 /edit', async () => {
  let attempt = 0
  const ctx = createHarness({
    prompt: () => {
      attempt += 1
      return attempt === 1 ? { ok: false, error: { code: 'session-busy' } } : { ok: true, value: { accepted: true } }
    },
  })
  try {
    // ① 编排层 stage='send'
    const out = await ctx.h.api.__test.sendEditAndResend({
      sessionId: BARE,
      rawSessionId: SID,
      seq: 12,
      text: '改后的文本',
      deps: {
        fetch: async () => okRes({ mode: 'edit' }),
        markRowsShadowedFrom() {},
        emitChanged() {},
        openSessionById() {},
        prompt: async () => ({ ok: false, reason: 'session-busy' }),
      },
    })
    assert.equal(out.ok, false)
    assert.equal(out.stage, 'send')
    assert.equal(out.submitted, false)
    assert.equal(out.reason, 'session-busy')

    // ② 编辑器真执行：stage:'send' 不写草稿/不碰 composer，改由独立重试 UI 承接
    attempt = 0
    const editor = openEditor(ctx)
    submitText(editor, '改后的文本')
    const barShown = await waitFor(() => !!ctx.h.document.querySelector('.mopsEditRetry'))
    assert.ok(barShown, '发送被拒后必须出现独立重试 UI（不依赖被隐藏的消息行/composer）')
    await tick()
    assert.equal(ctx.fetchCalls.filter(c => c.url === '/api/message-ops/edit').length, 1, '首次只编辑一次')
    assert.equal(ctx.sessions.calls.prompts.length, 1, '首次发送一次（被拒）')
    assert.equal(editor.wrap.isConnected, false, '编辑已生效/行被重建后关闭行内编辑器')
    assert.deepEqual(editor.calls.stash, [], 'stage:send 不得调用 stageDraft')
    assert.deepEqual(ctx.live, [], 'stage:send 不得 setDraft 驱动 composer')
    const draftKeys = [...ctx.h.g.localStorage._m.keys()].filter(k => k.startsWith(DRAFT_KEY))
    assert.deepEqual(draftKeys, [], 'stage:send 不得写该会话草稿键')
    assert.equal(ctx.toasts.length, 1)
    assert.equal(ctx.toasts[0].kind, 'warn')
    assert.match(
      ctx.toasts[0].msg,
      either('编辑已生效，但发送被拒：', 'The edit was applied, but sending was rejected: '),
      '发送被拒必须如实说「编辑已生效」而不是「回撤已生效」',
    )
    assert.match(ctx.toasts[0].msg, /session-busy/)
    assert.doesNotMatch(ctx.toasts[0].msg, /回撤|回滚|撤销|revert/i)
    const bar = ctx.h.document.querySelector('.mopsEditRetry')
    assert.match(bar.querySelector('.mopsEditRetryReason').textContent, /session-busy/)
    assert.match(bar.querySelector('[data-mops-edit-retry="retry"]').textContent, either('重试发送', 'Retry sending'))
    assert.match(bar.querySelector('[data-mops-edit-retry="abandon"]').textContent, either('放弃发送', 'Discard sending'))

    // 重试：同一编辑已生效，只能重发 prompt（零 /edit、零草稿）
    bar.querySelector('[data-mops-edit-retry="retry"]').dispatch('click')
    const gone = await waitFor(() => !ctx.h.document.querySelector('.mopsEditRetry'))
    await tick()
    assert.ok(gone, '重试成功后关闭重试 UI')
    assert.equal(ctx.fetchCalls.filter(c => c.url === '/api/message-ops/edit').length, 1, '重试不得再 POST /edit')
    assert.equal(ctx.fetchCalls.length, 1, '重试阶段零网络请求')
    assert.equal(ctx.sessions.calls.prompts.length, 2, '重试只重发一次 prompt')
    assert.equal(ctx.sessions.calls.prompts[1][1], 'queue')
    assert.deepEqual(ctx.sessions.calls.prompts[1][0], [{ type: 'text', text: '改后的文本' }])
    assert.deepEqual(ctx.live, [], '重试成功也不得触碰 composer')
    assert.deepEqual([...ctx.h.g.localStorage._m.keys()].filter(k => k.startsWith(DRAFT_KEY)), [])
    assert.equal(ctx.toasts.length, 2)
    assert.match(ctx.toasts[1].msg, either('已编辑，改后的消息已发送', 'Edited; the edited message has been sent'))
  } finally {
    ctx.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// d · 编辑写入失败：零副作用
// ═══════════════════════════════════════════════════════════════════════════
test('d · 编辑写入失败：stage edit，零 prompt / 零草稿 / 零广播 / 零 openSession', async () => {
  const ctx = createHarness({ editStatus: 409, editError: 'session is running' })
  try {
    // ① 编排层返回 stage='edit'
    const side = []
    const out = await ctx.h.api.__test.sendEditAndResend({
      sessionId: BARE,
      rawSessionId: SID,
      seq: 12,
      text: '改后的文本',
      deps: {
        fetch: async () => res(409, { ok: false, error: 'session is running' }),
        markRowsShadowedFrom: () => side.push('markShadowed'),
        emitChanged: () => side.push('emitChanged'),
        openSessionById: () => side.push('openSession'),
        writeSessionDraft: () => side.push('writeDraft'),
        readSessionDraft: () => null,
        prompt: () => side.push('prompt'),
      },
    })
    assert.equal(out.ok, false)
    assert.equal(out.stage, 'edit')
    assert.equal(out.status, 409)
    assert.equal(out.reason, 'session is running')
    assert.deepEqual(side, [], '编辑写入失败时零副作用')

    // ② 编辑器真执行：保留文本、显示失败原因、零 prompt/草稿/广播/openSession
    const editor = openEditor(ctx)
    submitText(editor, '改后的文本')
    await tick()
    assert.equal(ctx.fetchCalls.length, 1)
    assert.equal(ctx.fetchCalls[0].url, '/api/message-ops/edit')
    assert.equal(ctx.sessions.calls.prompts.length, 0, '编辑写入失败绝不许发送')
    assert.equal(ctx.openCalls.length, 0, '编辑写入失败不得重建视图')
    assert.deepEqual(ctx.broadcasts, [], '编辑写入失败不得广播 CHANGED')
    assert.deepEqual(ctx.live, [], '编辑写入失败不得 setDraft')
    const draftKeys = [...ctx.h.g.localStorage._m.keys()].filter(k => k.startsWith(DRAFT_KEY))
    assert.deepEqual(draftKeys, [], '编辑写入失败不得写草稿')
    assert.equal(ctx.toasts.length, 0, '失败贴编辑框，不另弹 toast（当前会话未切走）')
    assert.ok(editor.wrap.isConnected, '编辑写入失败必须保留编辑器')
    assert.equal(editor.ta.value, '改后的文本', '文本不得丢失')
    assert.equal(editor.status.hidden, false)
    assert.match(editor.status.textContent, either('编辑失败：', 'Edit failed: '))
    assert.match(editor.status.textContent, /session is running/)
    assert.doesNotMatch(editor.status.textContent, /回撤|回滚|撤销|revert/i)
  } finally {
    ctx.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// e · i18n 静态断言：编辑文案去回撤化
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
const zhDict = grabDict('zhDict')
const enDict = grabDict('enDict')

function editCopyViolations(zh, en) {
  const problems = []
  for (const key of Object.keys(zh)) {
    if (!/^(edit\.|slot\.edit)/.test(key)) continue
    if (ZH_FORBIDDEN.test(String(zh[key]))) problems.push('zh:' + key)
  }
  for (const key of Object.keys(en)) {
    if (!/^(edit\.|slot\.edit)/.test(key)) continue
    if (EN_FORBIDDEN.test(String(en[key]))) problems.push('en:' + key)
  }
  return problems
}

test('e · i18n：edit.* / slot.edit* 的 zh 不含回撤/回滚/撤销，en 不含 revert/undo', () => {
  const editKeys = Object.keys(zhDict).filter(k => /^(edit\.|slot\.edit)/.test(k))
  assert.ok(editKeys.length >= 19, '编辑 key 集合必须存在')
  for (const key of editKeys) {
    assert.equal(typeof enDict[key], 'string', `en 缺编辑 key: ${key}`)
  }
  assert.deepEqual(editCopyViolations(zhDict, enDict), [], '编辑文案仍在沿用回撤/回滚/撤销措辞')

  // 负控自证：判定函数必须能抓住旧文案（不是恒绿）
  assert.ok(
    editCopyViolations({ ...zhDict, 'edit.send': '撤销并发送' }, enDict).includes('zh:edit.send'),
    '旧 zh「撤销并发送」必须被判红',
  )
  assert.ok(
    editCopyViolations(zhDict, { ...enDict, 'edit.send': 'Undo and send' }).includes('en:edit.send'),
    '旧 en「Undo and send」必须被判红',
  )

  // 新增面板徽标 key：两侧同位置（panel.shadowedBadge → panel.editedBadge → panel.hostShadowedBadge）
  assert.equal(zhDict['panel.editedBadge'], '已编辑替换')
  assert.equal(enDict['panel.editedBadge'], 'Edited')
  assert.equal(zhDict['panel.hostShadowedBadge'], '宿主压缩')
  assert.equal(enDict['panel.hostShadowedBadge'], 'Compacted')
  for (const name of ['zhDict', 'enDict']) {
    const block = blockAt(src, 'const ' + name + ' = {')
    const keys = [...block.matchAll(/'([a-zA-Z][\w.]*)':/g)].map(m => m[1])
    const badgeAt = keys.indexOf('panel.shadowedBadge')
    assert.notEqual(badgeAt, -1, name + ' 缺 panel.shadowedBadge')
    assert.deepEqual(
      keys.slice(badgeAt, badgeAt + 3),
      ['panel.shadowedBadge', 'panel.editedBadge', 'panel.hostShadowedBadge'],
      name + ' 的徽标 key 必须依次相邻：shadowedBadge → editedBadge → hostShadowedBadge',
    )
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// f · 面板：editShadowed 徽标 / 计数 / 详情
// ═══════════════════════════════════════════════════════════════════════════
function panelBackend(messages) {
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: '编辑面板', confirmTitle: '编辑面板' },
        running: false,
        total: messages.length,
        messages,
      })
    }
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    return okRes({})
  }
  return fetch
}

const panelRow = (seq, role, extra = {}) => ({
  seq,
  role,
  visible: true,
  shadowed: false,
  editShadowed: false,
  snippet: (role === 'user' ? '用户问题' : '助手回答') + seq,
  fullText: '全文' + seq,
  time: 1790000000000 + seq,
  ...extra,
})

test('f · 面板：editShadowed 行显示「已编辑替换」且不计入已回滚；shadowed 行仍显示「已回滚」', async () => {
  const timers = quarantineTimers()
  const messages = [
    panelRow(2, 'user'),
    panelRow(3, 'assistant', { visible: false, shadowed: true, editShadowed: false }),
    panelRow(4, 'assistant', { visible: false, shadowed: true, editShadowed: true }),
    panelRow(5, 'user'),
  ]
  const h = mountClient(src, { fetch: panelBackend(messages) })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '编辑面板' } }))
    await h.settle()

    const rowNode = seq => h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
    assert.equal(rowNode(3), undefined, '默认（含已隐藏关闭）不渲染回滚遮蔽行')
    assert.equal(rowNode(4), undefined, '默认（含已隐藏关闭）不渲染 editShadowed 行（过滤仍按 shadowed）')
    const toggle = h.findAll(n => n.type === 'input' && n.props.type === 'checkbox')[0]
    assert.ok(toggle, '前置：含已隐藏开关存在')
    h.change(toggle, true)
    await h.settle()

    const rolled = rowNode(3)
    const edited = rowNode(4)
    assert.ok(rolled && edited, '打开「含已隐藏」后两类隐藏行都必须出现')
    assert.match(h.textOf(rolled), /已回滚/, '回滚遮蔽行仍显示「已回滚」')
    assert.doesNotMatch(h.textOf(rolled), /已编辑替换/)
    assert.match(h.textOf(edited), /已编辑替换/, 'editShadowed 行必须显示「已编辑替换」徽标')
    assert.doesNotMatch(h.textOf(edited), /已回滚/, 'editShadowed 行不得再被标成「已回滚」')
    assert.match(String(edited.props.className), /mopsRow shadowed/, '两类隐藏行都沿用 shadowed 行样式（对比度规则）')

    // 计数：total=4、visible=2、shadowed（仅回滚/删除遮蔽）=1
    assert.match(h.text(), /4 条消息 · 1 条已回滚/, '头部「已回滚」计数只数非编辑遮蔽行')
    assert.match(h.text(), /共 4 条 · 可见 2 · 已回滚 1/, '底部计数同样排除 editShadowed')

    // 详情区：editShadowed 行显示「已编辑替换」，且动作禁用（不可操作）
    h.click(edited)
    await h.settle()
    const meta = h.findAll(n => n.props && n.props.className === 'mopsDetailMeta')[0]
    assert.ok(meta, '详情元信息必须渲染')
    assert.match(h.textOf(meta), /已编辑替换/, '详情区必须区分「已编辑替换」')
    assert.doesNotMatch(h.textOf(meta), /已回滚/, '详情区不得把 editShadowed 说成已回滚')
    const actionButtons = h.findAll(n => n.type === 'button' && n.props && /mopsAction/.test(String(n.props.className || '')))
    const revertBtn = actionButtons.find(b => /回滚到此条/.test(h.textOf(b)))
    const deleteBtn = actionButtons.find(b => /遮蔽此条/.test(h.textOf(b)))
    assert.ok(revertBtn && deleteBtn, '动作按钮必须存在')
    assert.equal(revertBtn.props.disabled, true, '被编辑替换的行不可回滚')
    assert.equal(deleteBtn.props.disabled, true, '被编辑替换的行不可再遮蔽')

    // 回滚行详情仍显示「已回滚」
    h.click(rolled)
    await h.settle()
    const meta2 = h.findAll(n => n.props && n.props.className === 'mopsDetailMeta')[0]
    assert.match(h.textOf(meta2), /已回滚/)
    assert.doesNotMatch(h.textOf(meta2), /已编辑替换/)
  } finally {
    h.dispose()
    timers.restore()
  }
})
