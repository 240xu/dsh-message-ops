/**
 * 0.55.1 · 就地编辑链路审计（真实执行，不是源码形状锁）。
 *
 * 审计对象：编辑器 → 独立编辑写入 → 官方 prompt 这条真实用户会踩的链路。每条用例都
 * 通过 `test/_dom.js` 的 DOM 桩 + `loadPlugin` 把 `src/client.js` 的**真组件**
 * 跑起来（`openInlineEdit` / `rehydrateInlineEdit` / `sendEditAndResend`），
 * 断言副作用集合（fetch / 草稿 / 通知 / 焦点），而不是 grep 源码。
 *
 * 覆盖：
 *   A 编辑写入 + 发送的时序（409 / 断网 / 连点 / 编辑成功但发送被拒的半态）
 *   B 本地编辑态与宿主草稿（合并写入、旧格式兼容、取消不写、成功后清理）
 *   C IME / composition（中文候选词的 Enter 与 Esc 不得触发编辑动作）
 *   D 焦点管理（进入编辑 / Esc 归还 / 取消 / 提交成功回 composer / 不抢用户焦点）
 *   E 可访问性最低线（只报告，不改行为）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { El, installDom, loadPlugin, userBlock } from './_dom.js'
import { captureTimers, quarantineTimers } from './_timers.js'

const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))
const DRAFT_KEY = 'dsh.conversation.'
/** 中英文都接受（宿主 locale 缺席时 `__t` 走 navigator.language，测试机是 en）。 */
const either = (zh, en) => new RegExp(zh + '|' + en)

/**
 * 起一个真实编辑器实例。
 *
 * @param {object} [opts] 注入面：sendResult / sendThrows / deferredSend / running /
 *   rowState / rawSid / fullText / stashResult / capture
 * @returns harness（必须调用 dispose()）
 */
function createEditor(opts) {
  const o = opts || {}
  const dom = installDom()
  const timers = o.capture ? captureTimers({ minDelay: 100, maxDelay: 5000 }) : quarantineTimers()
  const g = dom.g
  const { __test } = loadPlugin(g, src)
  const seq = Number.isSafeInteger(o.seq) ? o.seq : 12
  const rawSid = o.rawSid || 'session-95fa'
  const { block, row, actions } = userBlock(seq)
  g.document.body.appendChild(block)
  const calls = { send: [], notify: [], stash: [], live: [] }
  let resolveDeferred = null
  const deferred = new Promise(resolve => {
    resolveDeferred = resolve
  })
  const deps = {
    send: async payload => {
      calls.send.push(payload)
      if (typeof o.sendHook === 'function') o.sendHook(g, payload)
      if (o.deferredSend === true) return deferred
      if (o.sendThrows) throw o.sendThrows
      return typeof o.sendResult === 'function' ? o.sendResult(payload) : o.sendResult || { ok: true, submitted: true }
    },
    notify: (text, level) => calls.notify.push([text, level]),
    running: () => o.running === true,
  }
  if (o.useRealStash !== true) {
    deps.stageDraft = (sid, text) => {
      calls.stash.push([sid, text])
      return o.stashResult === undefined ? true : o.stashResult
    }
  }
  if (typeof o.rowState === 'function') deps.rowState = o.rowState
  const btn = new El('button')
  btn.className = 'mopsUserEdit'
  const focus = { count: 0 }
  btn.focus = () => {
    focus.count += 1
    g.document.activeElement = btn
  }
  actions.appendChild(btn)
  const rowData = { seq, fullText: o.fullText || '第二条的完整原文' }
  __test.openInlineEdit(btn, block, rowData, rawSid, deps)
  const wrapOf = () => block.querySelector('.mopsIeWrap')
  const h = {
    __test,
    g,
    dom,
    timers,
    btn,
    block,
    row,
    actions,
    deps,
    calls,
    focus,
    rawSid,
    seq,
    rowData,
    resolveDeferred,
    wrap: wrapOf,
    ta: () => {
      const wrap = wrapOf()
      return wrap ? wrap.querySelector('.mopsIeText') : null
    },
    status: () => {
      const wrap = wrapOf()
      return wrap ? wrap.querySelector('.mopsIeStatus') : null
    },
    buttons: () => {
      const wrap = wrapOf()
      return wrap ? wrap.querySelectorAll('.mopsIeBtn') : []
    },
    sendBtn: () => (wrapOf() && wrapOf().querySelectorAll('.mopsIeBtn')[1]) || null,
    cancelBtn: () => (wrapOf() && wrapOf().querySelectorAll('.mopsIeBtn')[0]) || null,
    dispose() {
      timers.restore()
      dom.restore()
    },
  }
  return h
}

/** 在隐式声明里登记该会话的 InputActions（staging 的「活编辑器」通道）。 */
function rememberLiveActions(h) {
  h.__test.rememberInputActions(h.rawSid, {
    setDraft: text => h.calls.live.push(text),
    persistDraft() {},
  })
}

// ═══════════════════════════════════════════════════════════════════════════
// A · 编辑写入 + 发送的时序（半态 / 连点）
// ═══════════════════════════════════════════════════════════════════════════
test('A1 编辑写入 409（会话运行中）：编辑器与文本保留，零草稿、零发送、焦点不丢', async () => {
  const h = createEditor({ sendResult: { ok: false, stage: 'edit', reason: 'session is running', status: 409 } })
  try {
    const ta = h.ta()
    ta.value = '改后的文本'
    ta.dispatch('input')
    ta.dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.equal(h.calls.send.length, 1, '409 只尝试一次编辑写入')
    const payload = h.calls.send[0]
    assert.equal(payload.sessionId, '95fa', 'HTTP 用裸 uuid')
    assert.equal(payload.rawSessionId, 'session-95fa', '宿主发送面用 session- 前缀')
    assert.equal(payload.seq, 12)
    assert.equal(payload.text, '改后的文本')
    assert.equal(payload.applied, false, '首次提交必须先写编辑 marker')
    assert.ok(h.wrap(), '409 后编辑器必须还在（否则用户没法改/重试）')
    assert.equal(h.ta().value, '改后的文本', '文本不得丢失')
    assert.equal(h.status().hidden, false, '必须显示失败原因')
    assert.match(h.status().textContent, /session is running/, '服务端原因必须原样带出')
    assert.deepEqual(h.calls.stash, [], '编辑写入失败不得写宿主草稿（会留下「已编辑」的假象）')
    assert.deepEqual(h.calls.notify, [], '失败贴输入框，不另弹 toast')
    assert.equal(h.g.document.activeElement, h.ta(), '焦点仍在编辑框（键盘用户不丢位置）')
    assert.equal(h.g.localStorage.getItem(DRAFT_KEY + h.rawSid), null, '零草稿写入')
  } finally {
    h.dispose()
  }
})

test('A2 编辑写入断网（fetch 拒绝）：sendEditAndResend 返回 stage=edit 且零副作用', async () => {
  const dom = installDom()
  const timers = quarantineTimers()
  try {
    const { __test } = loadPlugin(dom.g, src)
    const calls = []
    const out = await __test.sendEditAndResend({
      sessionId: 'uuid',
      rawSessionId: 'session-uuid',
      seq: 12,
      text: '改后的文本',
      deps: {
        fetch: async () => {
          throw new TypeError('Failed to fetch')
        },
        markRowsShadowedFrom: () => calls.push('markShadowed'),
        emitChanged: () => calls.push('emitChanged'),
        openSessionById: () => calls.push('openSession'),
        writeSessionDraft: () => calls.push('writeDraft'),
        readSessionDraft: () => null,
        prompt: () => calls.push('prompt'),
      },
    })
    assert.equal(out.ok, false)
    assert.equal(out.stage, 'edit')
    assert.match(String(out.reason), /Failed to fetch/)
    assert.deepEqual(calls, [], '断网时不得标遮蔽 / 广播 / 重建视图 / 写草稿 / 发送')
    assert.equal(dom.g.localStorage.getItem(DRAFT_KEY + 'session-uuid'), null)
  } finally {
    timers.restore()
    dom.restore()
  }
})

test('A3 连点/连按：保存中用 Enter + 点击再提交都只发一次编辑写入', async () => {
  const h = createEditor({ deferredSend: true })
  try {
    const ta = h.ta()
    ta.value = '改后的文本'
    ta.dispatch('keydown', { key: 'Enter' })
    ta.dispatch('keydown', { key: 'Enter' })
    h.sendBtn().dispatch('click')
    await tick()
    assert.equal(h.calls.send.length, 1, '在途期间重复提交必须被拦住（否则第二次 409）')
    assert.equal(h.ta().readOnly, true, '保存中编辑框只读')
    assert.equal(h.sendBtn().getAttribute('aria-disabled'), 'true', '保存中发送按钮 aria-disabled')
    h.resolveDeferred({ ok: true, submitted: true })
    await tick()
    assert.equal(h.wrap(), null, '成功后关闭编辑器')
    assert.equal(h.calls.notify.length, 1)
  } finally {
    h.dispose()
  }
})

test('A4 编辑已生效但发送被拒：不写草稿/不碰 composer；独立重试 UI 出现并 warn', async () => {
  const h = createEditor({ sendResult: { ok: false, stage: 'send', reason: 'session-busy' } })
  try {
    rememberLiveActions(h)
    const ta = h.ta()
    ta.value = '改后的文本'
    ta.dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.deepEqual(h.calls.stash, [], 'stage:send 不得调用 stageDraft（不把文本放进 composer/草稿）')
    assert.deepEqual(h.calls.live, [], 'stage:send 不得 setDraft 驱动活着的 composer')
    assert.equal(h.g.localStorage.getItem(DRAFT_KEY + h.rawSid), null, 'stage:send 不得写会话草稿键')
    assert.equal(h.wrap(), null, '编辑已生效，行内编辑器随替换关闭')
    assert.equal(h.calls.notify.length, 1)
    assert.equal(h.calls.notify[0][1], 'warn')
    assert.match(h.calls.notify[0][0], either('编辑已生效', 'The edit was applied'))
    assert.doesNotMatch(h.calls.notify[0][0], /回撤|回滚|撤销|revert/i)
    assert.match(h.calls.notify[0][0], /session-busy/)
    const bar = h.g.document.getElementById('dsh-message-ops-edit-retry')
    assert.ok(bar, '必须出现独立重试 UI（不依赖被隐藏的消息行/composer）')
    assert.equal(bar.parentElement, h.g.document.body)
    assert.match(bar.querySelector('.mopsEditRetryReason').textContent, /session-busy/)
    assert.match(bar.querySelector('[data-mops-edit-retry="retry"]').textContent, either('重试发送', 'Retry sending'))
    assert.match(bar.querySelector('[data-mops-edit-retry="abandon"]').textContent, either('放弃发送', 'Discard sending'))
  } finally {
    h.dispose()
  }
})

test('A5 编辑写入步超时：AbortError 走本地化超时文案，不把英文原文摊给用户', async () => {
  const h = createEditor({ sendResult: { ok: false, stage: 'edit', reason: 'The operation was aborted.' } })
  try {
    const ta = h.ta()
    ta.value = '改后的文本'
    ta.dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.ok(h.wrap(), '编辑器保留')
    assert.match(h.status().textContent, either('请求超时', 'timed out'))
    assert.doesNotMatch(h.status().textContent, /The operation was aborted/)
  } finally {
    h.dispose()
  }
})

test('A6 stage:send 不因旧 stash 失败而保留隐藏编辑器：独立重试 UI 承接，重试只重发不再写编辑', async () => {
  const h = createEditor({
    stashResult: false,
    sendResult: payload => (payload.applied === true ? { ok: true, submitted: true } : { ok: false, stage: 'send', reason: 'session-busy' }),
  })
  try {
    const ta = h.ta()
    ta.value = '改后的文本'
    ta.dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.equal(h.wrap(), null, 'stage:send 必须关闭行内编辑器，改由独立重试 UI 承接')
    assert.deepEqual(h.calls.stash, [], 'stage:send 不得调用 stageDraft')
    assert.equal(h.g.localStorage.getItem(DRAFT_KEY + h.rawSid), null, '不得写草稿键')
    const bar = h.g.document.getElementById('dsh-message-ops-edit-retry')
    assert.ok(bar, '必须出现独立重试 UI')
    assert.equal(h.status(), null, '不得把错误留在已关闭的编辑框状态行里')

    // 重试：编辑已生效，只能重发（同 seq 再编辑必然 409）
    bar.querySelector('[data-mops-edit-retry="retry"]').dispatch('click')
    await tick()
    assert.equal(h.calls.send.length, 2)
    assert.equal(h.calls.send[1].applied, true, '重试必须跳过编辑写入（applied=true）')
    assert.equal(h.g.document.getElementById('dsh-message-ops-edit-retry'), null, '重试成功后关闭重试 UI')
    assert.equal(h.calls.notify.at(-1)[1], undefined, '成功后通知为普通级别')
    assert.match(h.calls.notify.at(-1)[0], either('已编辑，改后的消息已发送', 'Edited; the edited message has been sent'))
  } finally {
    h.dispose()
  }
})

test('A7 编排层：409 返回 stage=edit 且绝不调用 prompt / 视图重建', async () => {
  const dom = installDom()
  const timers = quarantineTimers()
  try {
    const { __test } = loadPlugin(dom.g, src)
    const calls = []
    const out = await __test.sendEditAndResend({
      sessionId: 'uuid',
      rawSessionId: 'session-uuid',
      seq: 12,
      text: '改后的文本',
      deps: {
        fetch: async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: 'session is running' }) }),
        markRowsShadowedFrom: () => calls.push('markShadowed'),
        emitChanged: () => calls.push('emitChanged'),
        openSessionById: () => calls.push('openSession'),
        writeSessionDraft: () => calls.push('writeDraft'),
        readSessionDraft: () => null,
        prompt: () => calls.push('prompt'),
      },
    })
    assert.equal(out.ok, false)
    assert.equal(out.stage, 'edit')
    assert.equal(out.status, 409)
    assert.equal(out.reason, 'session is running', '服务端原因保留（不是笼统 HTTP 409）')
    assert.deepEqual(calls, [])
  } finally {
    timers.restore()
    dom.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// B · 本地编辑态与宿主草稿
// ═══════════════════════════════════════════════════════════════════════════
test('B1 writeSessionDraft 合并写：只换 draft，保住宿主的 view / viewRequest', () => {
  const dom = installDom()
  try {
    const { __test } = loadPlugin(dom.g, src)
    const key = DRAFT_KEY + 'session-abc'
    dom.g.localStorage.setItem(
      key,
      JSON.stringify({ draft: '旧草稿', view: 'diff', viewRequest: { view: 'diff', focus: { kind: 'seq', seq: 3 } } }),
    )
    assert.equal(__test.writeSessionDraft('session-abc', '新文本'), true)
    const parsed = JSON.parse(dom.g.localStorage.getItem(key))
    assert.equal(parsed.draft, '新文本', '宿主 parseStoredDraft 认 string 形态')
    assert.equal(parsed.view, 'diff', '宿主视图偏好不得被静默清掉')
    assert.deepEqual(parsed.viewRequest, { view: 'diff', focus: { kind: 'seq', seq: 3 } })
    assert.equal(__test.writeSessionDraft('', 'x'), false, '空会话 id 返回 false 且不写脏键')
  } finally {
    dom.restore()
  }
})

test('B2 旧格式草稿（纯字符串）与宿主当前快照（{text,references}）都能读回', async () => {
  const dom = installDom()
  const timers = quarantineTimers()
  try {
    const { __test } = loadPlugin(dom.g, src)
    const key = DRAFT_KEY + 'session-uuid'
    const run = async () => {
      const out = await __test.sendEditAndResend({
        sessionId: 'uuid',
        rawSessionId: 'session-uuid',
        seq: 12,
        text: '新文本',
        deps: {
          fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
          markRowsShadowedFrom() {},
          emitChanged() {},
          openSessionById() {},
          prompt: async () => ({ ok: false, unavailable: true, reason: 'no sessions' }),
          // 只拦写入：让 readSessionDraft 走真实实现去读预置的旧格式
          writeSessionDraft: () => true,
        },
      })
      return out
    }
    // ① 旧版纯字符串（宿主 parseStoredDraft 的 string 兼容分支）
    dom.g.localStorage.setItem(key, JSON.stringify({ draft: '旧版纯字符串' }))
    let out = await run()
    assert.equal(out.mode, 'manual')
    assert.equal(out.persisted, false, '回读到旧草稿 ≠ 本次文本 → 如实报 persisted=false')

    // ② 宿主当前语义快照（带 references）
    dom.g.localStorage.setItem(
      key,
      JSON.stringify({ draft: { text: '快照文本', references: [{ source: 's', ref: 'r', offset: 0, length: 1, label: 'l', clipboardText: '快' }] } }),
    )
    out = await run()
    assert.equal(out.persisted, false, '快照里的 draft.text 必须能读回')

    // ③ 真实写入路径：落成 {draft:<string>} 且不破坏视图偏好
    dom.g.localStorage.setItem(key, JSON.stringify({ draft: '', view: 'diff' }))
    out = await __test.sendEditAndResend({
      sessionId: 'uuid',
      rawSessionId: 'session-uuid',
      seq: 12,
      text: '新文本',
      deps: {
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
        markRowsShadowedFrom() {},
        emitChanged() {},
        openSessionById() {},
        prompt: async () => ({ ok: false, unavailable: true, reason: 'no sessions' }),
      },
    })
    assert.equal(out.persisted, true, '回读与写入一致才算落盘成功')
    const parsed = JSON.parse(dom.g.localStorage.getItem(key))
    assert.equal(parsed.draft, '新文本')
    assert.equal(parsed.view, 'diff', '降级写草稿也必须合并')
  } finally {
    timers.restore()
    dom.restore()
  }
})

test('B3 取消（Esc / 取消按钮）：零发送、零草稿、焦点归还铅笔', () => {
  for (const how of ['esc', 'cancel']) {
    const h = createEditor()
    try {
      const ta = h.ta()
      ta.value = '打了字但决定取消'
      ta.dispatch('input')
      if (how === 'esc') ta.dispatch('keydown', { key: 'Escape' })
      else h.cancelBtn().dispatch('click')
      assert.equal(h.wrap(), null, how + ' 应关闭')
      assert.equal(h.calls.send.length, 0)
      assert.deepEqual(h.calls.stash, [])
      assert.equal(h.g.localStorage.getItem(DRAFT_KEY + h.rawSid), null, '取消不得写草稿')
      assert.equal(h.focus.count, 1, '焦点必须回到触发按钮')
      assert.equal(h.g.document.activeElement, h.btn)
    } finally {
      h.dispose()
    }
  }
})

test('B4 发送成功：官方 prompt 路径零草稿写入、零 setDraft', async () => {
  const h = createEditor()
  try {
    rememberLiveActions(h)
    h.ta().value = '改后的文本'
    h.ta().dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.equal(h.calls.send.length, 1)
    assert.deepEqual(h.calls.stash, [], '成功路径不得写草稿（会让文本残留 composer 重复发送）')
    assert.deepEqual(h.calls.live, [])
    assert.equal(h.g.localStorage.getItem(DRAFT_KEY + h.rawSid), null)
    assert.match(h.calls.notify[0][0], either('已编辑，改后的消息已发送', 'Edited; the edited message has been sent'))
    assert.doesNotMatch(h.calls.notify[0][0], /回撤|回滚|撤销|revert/i)
  } finally {
    h.dispose()
  }
})

test('B5 发送成功清理「我们自己放进 composer 的等值草稿」；用户改过的不动', async () => {
  // ① 先制造一次「切会话/目标失效时保留未提交文本」→ 真实 stageDraft 把文本写进宿主草稿键
  const rowState = () => ({ sid: 'session-95fa', rows: [{ seq: 12, shadowed: true }] })
  const first = createEditor({ useRealStash: true, rowState })
  try {
    first.ta().value = '改后的文本'
    first.ta().dispatch('input')
    first.__test.rehydrateInlineEdit()
    assert.equal(first.wrap(), null, '目标失效后关闭编辑器')
    assert.deepEqual(JSON.parse(first.g.localStorage.getItem(DRAFT_KEY + first.rawSid)), { draft: '改后的文本' })
    // ② 重新打开这条消息，改回同样的文本并发送成功 → 那份「待发副本」必须清掉
    first.__test.openInlineEdit(first.btn, first.block, first.rowData, first.rawSid, {
      send: async payload => {
        first.calls.send.push(payload)
        return { ok: true, submitted: true }
      },
      notify: (text, level) => first.calls.notify.push([text, level]),
      running: () => false,
    })
    const ta = first.ta()
    ta.value = '改后的文本'
    ta.dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.equal(JSON.parse(first.g.localStorage.getItem(DRAFT_KEY + first.rawSid)).draft, '', '已发送的同值草稿必须清空')
  } finally {
    first.dispose()
  }

  // ③ 用户把草稿改成别的内容 → 不得顺手清掉用户输入
  const second = createEditor({ useRealStash: true, rowState })
  try {
    second.ta().value = '待发文本'
    second.ta().dispatch('input')
    second.__test.rehydrateInlineEdit()
    const key = DRAFT_KEY + second.rawSid
    second.g.localStorage.setItem(key, JSON.stringify({ draft: '用户新打的' }))
    second.__test.openInlineEdit(second.btn, second.block, second.rowData, second.rawSid, {
      send: async () => ({ ok: true, submitted: true }),
      notify: () => {},
      running: () => false,
    })
    second.ta().value = '待发文本'
    second.ta().dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.equal(JSON.parse(second.g.localStorage.getItem(key)).draft, '用户新打的', '用户改过的草稿绝不能清')
  } finally {
    second.dispose()
  }
})

test('B6 stage:send 不写草稿键也不更新活着的 composer（改走独立重试 UI）', async () => {
  const h = createEditor({ sendResult: { ok: false, stage: 'send', reason: 'busy' }, useRealStash: true })
  try {
    rememberLiveActions(h)
    h.ta().value = '不该放回草稿的文本'
    h.ta().dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.deepEqual(h.calls.live, [], 'stage:send 不得 setDraft 更新活着的编辑器')
    assert.equal(h.g.localStorage.getItem(DRAFT_KEY + h.rawSid), null, 'stage:send 不得写会话草稿键')
    assert.equal(h.wrap(), null, '行内编辑器随替换关闭')
    const bar = h.g.document.getElementById('dsh-message-ops-edit-retry')
    assert.ok(bar, '必须出现独立重试 UI')
    assert.match(bar.querySelector('.mopsEditRetryReason').textContent, /busy/)
    assert.equal(h.g.localStorage.getItem(DRAFT_KEY + h.rawSid), null, '重试 UI 出现后仍零草稿')
  } finally {
    h.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// C · IME / composition
// ═══════════════════════════════════════════════════════════════════════════
test('C1 组词中 Enter（引擎未置 isComposing）不提交', async () => {
  const h = createEditor()
  try {
    const ta = h.ta()
    ta.value = 'ni hao'
    ta.dispatch('compositionstart')
    ta.dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.equal(h.calls.send.length, 0, 'compositionstart 后的 Enter 是选词，不是提交')
    assert.ok(h.wrap(), '编辑器保持打开')
    ta.dispatch('compositionend')
  } finally {
    h.dispose()
  }
})

test('C2 Safari 时序（compositionend 先于 Enter keydown，isComposing=false）不提交；keyup 后恢复', async () => {
  const h = createEditor()
  try {
    const ta = h.ta()
    ta.value = '你好'
    ta.dispatch('compositionend') // 浏览器已结束组词，紧接着才派发 keydown
    ta.dispatch('keydown', { key: 'Enter', isComposing: false })
    await tick()
    assert.equal(h.calls.send.length, 0, 'compositionend 之后的第一次 Enter 仍属于「确认候选」')
    ta.dispatch('keyup') // 释放闸
    ta.dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.equal(h.calls.send.length, 1, '闸只消费一次，下一次 Enter 正常提交')
  } finally {
    h.dispose()
  }
})

test('C3 组词中 Esc 只取消候选，不关闭编辑框；非组词 Esc 才关闭', () => {
  const h = createEditor()
  try {
    const ta = h.ta()
    ta.value = '组词中'
    ta.dispatch('compositionstart')
    ta.dispatch('keydown', { key: 'Escape' })
    assert.ok(h.wrap(), '中文用户按 Esc 收起候选词时不得关闭编辑框（会丢字）')
    ta.dispatch('compositionend')
    ta.dispatch('keyup')
    ta.dispatch('keydown', { key: 'Escape' })
    assert.equal(h.wrap(), null)
    assert.equal(h.focus.count, 1)
  } finally {
    h.dispose()
  }
})

test('C4 显式 isComposing / keyCode 229 的 Enter 不提交（旧引擎兜底）', async () => {
  const h = createEditor()
  try {
    const ta = h.ta()
    ta.value = '候选'
    ta.dispatch('keydown', { key: 'Enter', isComposing: true })
    ta.dispatch('keydown', { key: 'Enter', keyCode: 229 })
    await tick()
    assert.equal(h.calls.send.length, 0)
  } finally {
    h.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// D · 焦点管理
// ═══════════════════════════════════════════════════════════════════════════
test('D1 进入编辑：焦点在编辑框，且打开前先收起旧编辑器', () => {
  const h = createEditor()
  try {
    assert.equal(h.g.document.activeElement, h.ta(), '打开后焦点必须在编辑框')
    const other = userBlock(13)
    h.g.document.body.appendChild(other.block)
    const btn2 = new El('button')
    other.actions.appendChild(btn2)
    h.__test.openInlineEdit(btn2, other.block, { seq: 13, fullText: '另一条' }, h.rawSid, h.deps)
    assert.equal(h.g.document.querySelectorAll('.mopsIeWrap').length, 1, '同屏不得叠两个编辑器')
    assert.equal(h.wrap(), null, '旧编辑器已关闭')
  } finally {
    h.dispose()
  }
})

test('D2 Esc 取消：焦点回到触发按钮（不是 body）', () => {
  const h = createEditor()
  try {
    h.ta().dispatch('keydown', { key: 'Escape' })
    assert.equal(h.focus.count, 1)
    assert.equal(h.g.document.activeElement, h.btn)
  } finally {
    h.dispose()
  }
})

test('D3 提交成功：composer 在视图重建后才出现时，焦点仍必须回去（重试）', async () => {
  // send 期间宿主重建会话视图：焦点元素被卸载（activeElement 归 body），composer 晚挂。
  const h = createEditor({
    capture: true,
    sendHook: g => {
      g.document.activeElement = null
    },
  })
  try {
    h.ta().value = '改后的文本'
    h.ta().dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.deepEqual(h.timers.delays, [120, 400], '必须排焦点重试（单发 focus 打在已卸载的旧 composer 上无效）')
    const seat = new El('div')
    seat.setAttribute('data-composer-seat', '')
    const editor = new El('div')
    editor.setAttribute('contenteditable', 'true')
    seat.appendChild(editor)
    h.g.document.body.appendChild(seat)
    await h.timers.flush()
    assert.equal(h.g.document.activeElement, editor, '焦点必须落到重建后的 composer')
  } finally {
    h.dispose()
  }
})

test('D4 提交成功但用户已把焦点移到别处：不抢焦点', async () => {
  const h = createEditor({ capture: true })
  try {
    const other = new El('button')
    h.g.document.body.appendChild(other)
    other.focus() // 用户在保存期间点了别处
    h.ta().value = '改后的文本'
    h.ta().dispatch('keydown', { key: 'Enter' })
    await tick()
    const seat = new El('div')
    seat.setAttribute('data-composer-seat', '')
    const editor = new El('div')
    editor.setAttribute('contenteditable', 'true')
    seat.appendChild(editor)
    h.g.document.body.appendChild(seat)
    await h.timers.flush()
    assert.equal(h.g.document.activeElement, other, '用户持有焦点时不得被抢走')
  } finally {
    h.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// E · 可访问性最低线（只报告，不改行为）
// ═══════════════════════════════════════════════════════════════════════════
test('E1 编辑框是原生 textarea + aria-label；错误区是 role=alert 的常驻节点', () => {
  const h = createEditor()
  try {
    const ta = h.ta()
    assert.equal(ta.tagName, 'TEXTAREA', 'textarea 自带 textbox 语义（无需 role 覆盖）')
    assert.ok(String(ta.getAttribute('aria-label') || '').trim() !== '', '必须有可读名称（aria-label 已设置）')
    const status = h.status()
    assert.equal(status.getAttribute('role'), 'alert', '失败反馈必须被读屏播报')
    assert.equal(status.hidden, true, '常驻节点默认隐藏（不占屏）')
    // 触发一次真实失败（空文本提交）→ 同一个常驻节点转可见并带文本
    // （role=alert 的 live region 在插入文本时播报；不需要重建节点）
    h.ta().value = '   '
    h.ta().dispatch('keydown', { key: 'Enter' })
    assert.equal(h.status().hidden, false, '失败时必须转可见')
    assert.match(h.status().textContent, either('内容为空', 'empty'), '必须给出可读原因')
    assert.equal(h.status().getAttribute('role'), 'alert')
  } finally {
    h.dispose()
  }
})

test('E1b 编辑框有稳定的 id/name，Chrome 表单字段可访问性检查不把它报成缺名', () => {
  const h = createEditor()
  try {
    const ta = h.ta()
    const id = String(ta.getAttribute('id') || '').trim()
    const name = String(ta.getAttribute('name') || '').trim()
    assert.ok(id !== '' && name !== '', 'textarea 必须带 id 与 name（真实 Chrome 会对无名表单字段报 issue）')
    assert.match(id, /^mops-ie-text-\d+$/, 'id 必须按 seq 唯一，避免多条编辑框冲突')
  } finally {
    h.dispose()
  }
})

test('E2 铅笔按钮 aria-expanded / aria-controls 指向编辑区，关闭后复位', () => {
  const h = createEditor()
  try {
    const wrapId = h.wrap().id
    assert.equal(h.btn.getAttribute('aria-expanded'), 'true')
    assert.equal(h.btn.getAttribute('aria-controls'), wrapId, 'aria-controls 必须指向编辑器容器 id')
    h.ta().dispatch('keydown', { key: 'Escape' })
    assert.equal(h.btn.getAttribute('aria-expanded'), 'false')
    assert.equal(h.btn.hasAttribute('aria-controls'), false, '关闭后不得留下指向已移除节点的 aria-controls')
  } finally {
    h.dispose()
  }
})

test('E3 Esc 处理器 preventDefault（宿主全局快捷键按 defaultPrevented 放行，不抢 Esc）', () => {
  const h = createEditor()
  try {
    const ev = h.ta().dispatch('keydown', { key: 'Escape' })
    assert.equal(ev.prevented, true, '必须 preventDefault：宿主 dsh-client-shortcuts 的 dispatch 见 defaultPrevented 才 pass')
  } finally {
    h.dispose()
  }
})

// ---------------------------------------------------------------------------
// G 组（0.57.0）：跨消息切换丢弃未保存编辑时必须有提示（旧实现静默丢）
// ---------------------------------------------------------------------------
test('G1 跨消息切换：有未保存改动 → 丢弃前发 warn 提示（不再静默）', async () => {
  const h = createEditor({ seq: 12 })
  try {
    const ta = h.ta()
    ta.value = '改到一半的内容'
    const { block, row, actions } = userBlock(20)
    h.g.document.body.appendChild(block)
    const btn2 = new El('button')
    btn2.className = 'mopsUserEdit'
    actions.appendChild(btn2)
    h.__test.openInlineEdit(btn2, block, { seq: 20, fullText: '另一条原文' }, h.rawSid, h.deps)
    const warns = h.calls.notify.filter(([, level]) => level === 'warn')
    assert.equal(warns.length, 1, '必须恰好一次 warn 提示，实际: ' + JSON.stringify(h.calls.notify))
    assert.match(String(warns[0][0]), either('放弃', 'Discarded'))
    assert.equal(h.block.querySelector('.mopsIeWrap'), null, '旧编辑器仍要关闭（丢弃语义不变）')
  } finally {
    h.dispose()
  }
})

test('G2 未改动 / 空白改动：切换时不打扰用户', async () => {
  const h = createEditor({ seq: 12 })
  try {
    // 未改动
    const { block, row, actions } = userBlock(20)
    h.g.document.body.appendChild(block)
    const btn2 = new El('button')
    btn2.className = 'mopsUserEdit'
    actions.appendChild(btn2)
    h.__test.openInlineEdit(btn2, block, { seq: 20, fullText: 'x' }, h.rawSid, h.deps)
    assert.equal(h.calls.notify.filter(([, l]) => l === 'warn').length, 0, '未改动不得提示')
    // 只删成空白（当前编辑器挂在第二个块上，不能再用第一个块的查询器）
    const currentTa = block.querySelector('.mopsIeText')
    assert.ok(currentTa, '第二个编辑器必须已挂载')
    currentTa.value = '   '
    const third = userBlock(30)
    h.g.document.body.appendChild(third.block)
    const btn3 = new El('button')
    btn3.className = 'mopsUserEdit'
    third.actions.appendChild(btn3)
    h.__test.openInlineEdit(btn3, third.block, { seq: 30, fullText: 'y' }, h.rawSid, h.deps)
    assert.equal(h.calls.notify.filter(([, l]) => l === 'warn').length, 0, '空白改动（等价清空）不提示')
  } finally {
    h.dispose()
  }
})
