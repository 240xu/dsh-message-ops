/**
 * 0.28.0 · 就地编辑（替代 0.26 的浮动编辑层）行为测试。
 *
 * 为什么重写：官方 `useAnchoredPosition` 在 0.2.2-rc.5 的宿主产物里已不存在
 * （只剩 `useAnchoredMaxHeight`），旧实现的 `|| (() => null)` 静默降级 →
 * 铅笔点开的是 `visibility:hidden`、坐标 (0,0) 的不可见面板（真机复现）。
 *
 * 新契约：编辑器直接挂进这条消息自己的行（气泡下、动作行上），不计算任何坐标；
 * 保存 = 独立编辑写入 + 官方 prompt（仍由 `sendEditAndResend` 单一编排）。
 *
 * 本文件既跑编辑器真 DOM 行为（test/_dom.js），也保留官方发送面（promptEditedText）
 * 的既有真执行契约 —— 后者与编辑器解耦，换 UI 不该丢这些锁。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { El, withDom, loadPlugin, userBlock } from './_dom.js'

const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))

/** 打开编辑器，返回 DOM 句柄与注入面的调用记录。 */
function openEditor(opts) {
  const o = opts || {}
  let handles = null
  withDom(g => {
    const { __test } = loadPlugin(g, src)
    const { block, row, actions } = userBlock(12)
    g.document.body.appendChild(block)
    const calls = { send: [], notify: [], stash: [] }
    const deps = {
      send: async payload => {
        calls.send.push(payload)
        if (o.sendThrows) throw o.sendThrows
        return o.sendResult || { ok: true, submitted: true }
      },
      notify: (text, level) => calls.notify.push([text, level]),
      stageDraft: (sid, text) => calls.stash.push([sid, text]),
      running: () => o.running === true,
    }
    const rowData = { seq: 12, fullText: '第二条的完整原文', snippet: '第二条的完整原文'.slice(0, 5) }
    // 铅笔按钮：关闭后焦点必须回到它（键盘用户不能掉到 body）
    const btn = new El('button')
    btn.className = 'mopsUserEdit'
    let focusCount = 0
    btn.focus = () => {
      focusCount += 1
    }
    actions.appendChild(btn)
    __test.openInlineEdit(btn, block, rowData, 'session-95fa', deps)
    handles = {
      __test,
      g,
      block,
      row,
      actions,
      btn,
      focusCount: () => focusCount,
      calls,
      deps,
      wrap: () => block.querySelector('.mopsIeWrap'),
    }
    // 让 withDom 的 finally 不提前拆环境：把断言留在回调外
    return handles
  })
  return handles
}

const textareaOf = wrap => wrap.querySelector('.mopsIeText')
const sendBtnOf = wrap => wrap.querySelector('.mopsIePrimary')
const statusOf = wrap => wrap.querySelector('.mopsIeStatus')

// ── A · 挂载与预填 ────────────────────────────────────────────────────────
test('A1 编辑器挂在这条消息的行里：气泡之后、宿主动作行之前（无绝对定位）', () => {
  const h = openEditor()
  const wrap = h.wrap()
  assert.ok(wrap, '必须出现 .mopsIeWrap')
  assert.equal(wrap.parentElement, h.row, '挂载点是消息自己的 userRow')
  assert.equal(wrap.style.position, undefined, '不得使用绝对/固定定位')
  const order = h.row.children.map(c => c.className || c.tagName)
  assert.deepEqual(order, ['Sixlwa_userStack', 'mopsIeWrap', 'xzv4MW_actions'], '顺序：气泡 → 编辑器 → 动作行')
})

test('A2 预填全文（fullText），绝不拿 snippet 兜底', () => {
  const h = openEditor()
  assert.equal(textareaOf(h.wrap()).value, '第二条的完整原文')
})

test('A3 D-3 告知仍在：编辑器下方必须写明「不是删除 / 原文仍在」', () => {
  const h = openEditor()
  const hint = h.wrap().querySelector('.mopsIeHint')
  assert.ok(hint, '缺少 hint')
  // 文案随 locale（测试环境未 adoptLocale → 英文）；两种语言都接受
  assert.match(hint.textContent, /not deletion|不是删除/i, 'D-3 的诚实告知不得删除')
  assert.match(hint.textContent, /local session file|本地会话文件/i, '必须说明原文仍在本地会话文件里')
})

// ── B · 提交 ─────────────────────────────────────────────────────────────
test('B1 Enter 只提交一次：send 收到裸 sid / rawSid / seq / 改后文本', async () => {
  const h = openEditor()
  const ta = textareaOf(h.wrap())
  ta.value = '改后的第二条'
  ta.dispatch('input')
  ta.dispatch('keydown', { key: 'Enter' })
  await tick()
  assert.equal(h.calls.send.length, 1)
  // 0.32.2：编排层通过 deps.fetch 注入 15s 超时（sendEditAndResend 不许依赖
  // 模块级 helper），因此 payload 多一个 deps 字段；字段值本身不变。
  const payload = h.calls.send[0]
  assert.equal(payload.sessionId, '95fa')
  assert.equal(payload.rawSessionId, 'session-95fa')
  assert.equal(payload.seq, 12)
  assert.equal(payload.text, '改后的第二条')
  assert.equal(typeof payload.deps.fetch, 'function', '编辑写入步必须带超时 fetch')
})

test('B2 成功后关闭编辑器（视图会被编辑替换重建，不留孤儿节点）', async () => {
  const h = openEditor()
  const wrap = h.wrap()
  textareaOf(wrap).dispatch('keydown', { key: 'Enter' })
  await tick()
  assert.equal(wrap.isConnected, false, '成功后编辑器必须从消息行里移除')
  assert.equal(h.focusCount(), 0, '发送成功后行会被重建，不得把焦点还给已消失的按钮')
})

test('B3 Shift+Enter 是换行不是提交', async () => {
  const h = openEditor()
  textareaOf(h.wrap()).dispatch('keydown', { key: 'Enter', shiftKey: true })
  await tick()
  assert.equal(h.calls.send.length, 0)
  assert.equal(h.wrap().isConnected, true)
})

test('B4 空文本不提交并给出提示', async () => {
  const h = openEditor()
  const ta = textareaOf(h.wrap())
  ta.value = '   '
  ta.dispatch('input')
  ta.dispatch('keydown', { key: 'Enter' })
  await tick()
  assert.equal(h.calls.send.length, 0)
  assert.equal(statusOf(h.wrap()).hidden, false)
})

test('B5 中文输入法组词中的 Enter 不提交（isComposing / keyCode 229）', async () => {
  const h = openEditor()
  const ta = textareaOf(h.wrap())
  ta.dispatch('keydown', { key: 'Enter', isComposing: true })
  ta.dispatch('keydown', { key: 'Enter', keyCode: 229 })
  await tick()
  assert.equal(h.calls.send.length, 0)
})

// ── C · 取消与失败 ───────────────────────────────────────────────────────
test('C1 Esc 关闭且零副作用（不 send、不写草稿）', async () => {
  const h = openEditor()
  textareaOf(h.wrap()).dispatch('keydown', { key: 'Escape' })
  await tick()
  assert.equal(h.calls.send.length, 0)
  assert.equal(h.calls.stash.length, 0)
  assert.equal(h.wrap(), null)
  assert.equal(h.focusCount(), 1, 'Esc 关闭后焦点必须回到铅笔按钮（不能掉到 body）')
})

test('C2 编辑写入失败：编辑器与文本都保留，并显示失败原因', async () => {
  const h = openEditor({ sendResult: { ok: false, stage: 'edit', reason: 'boom', status: 500 } })
  const ta = textareaOf(h.wrap())
  ta.value = '用户改到一半'
  ta.dispatch('input')
  ta.dispatch('keydown', { key: 'Enter' })
  await tick()
  const wrap = h.wrap()
  assert.ok(wrap && wrap.isConnected, '编辑写入失败不得关闭编辑器')
  assert.equal(textareaOf(wrap).value, '用户改到一半', '文本必须原样保留')
  assert.equal(statusOf(wrap).hidden, false)
  assert.match(statusOf(wrap).textContent, /boom/)
})

test('C3 编辑已生效但发送被拒：不写草稿/不回填 composer；出现独立重试 UI', async () => {
  const h = openEditor({ sendResult: { ok: false, stage: 'send', reason: 'session-busy' } })
  textareaOf(h.wrap()).value = '改后的文本'
  textareaOf(h.wrap()).dispatch('keydown', { key: 'Enter' })
  await tick()
  assert.deepEqual(h.calls.stash, [], '不得把改后文本回填到该会话草稿/composer')
  assert.equal(h.calls.notify.length, 1)
  assert.equal(h.calls.notify[0][1], 'warn')
  assert.equal(h.wrap(), null, '编辑器关闭（所在行已被编辑替换重建）')
  const bar = h.g.document.getElementById('dsh-message-ops-edit-retry')
  assert.ok(bar, '必须出现独立于消息行/composer 的重试 UI')
  assert.match(bar.querySelector('.mopsEditRetryReason').textContent, /session-busy/)
  assert.match(bar.querySelector('[data-mops-edit-retry="retry"]').textContent, /重试发送|Retry sending/)
  assert.match(bar.querySelector('[data-mops-edit-retry="abandon"]').textContent, /放弃发送|Discard sending/)
  assert.equal(h.g.localStorage.getItem('dsh.conversation.session-95fa'), null, '不得写会话草稿键')
})

// ── D · 运行态 / 重挂 ────────────────────────────────────────────────────
test('D1 会话运行中：仍可编辑，发送按钮禁用并说明原因', () => {
  const h = openEditor({ running: true })
  const btn = sendBtnOf(h.wrap())
  // 0.32.0：保存/运行中不再 disabled（disabled 会让元素立刻失焦），改 aria-disabled。
  assert.equal(btn.getAttribute('aria-disabled'), 'true')
  assert.match(btn.title, /running|运行/i, '运行中必须说明「要等它停下来」')
  assert.equal(textareaOf(h.wrap()).disabled, false, '编辑本身不拦（纯本地）')
})

test('D2 宿主重建消息块后，编辑器按 seq 挂回新块且文本不丢', () => {
  const h = openEditor()
  const ta = textareaOf(h.wrap())
  ta.value = '写到一半'
  const wrap = h.wrap()
  // 模拟宿主重渲染：旧块整体摘掉，换一个同 seq 的新块
  wrap.remove()
  h.block.remove()
  const fresh = userBlock(12)
  h.g.document.body.appendChild(fresh.block)
  h.__test.rehydrateInlineEdit()
  const moved = fresh.block.querySelector('.mopsIeWrap')
  assert.ok(moved, '必须挂回新块')
  assert.equal(textareaOf(moved).value, '写到一半', '用户已输入的内容不得丢失')
  assert.equal(fresh.row.children[1], moved, '仍插在气泡与动作行之间')
})

test('D3 同一条消息再点铅笔 = 收起（不会叠两个编辑器）', () => {
  const h = openEditor()
  const rowData = { seq: 12, fullText: '第二条的完整原文' }
  h.__test.openInlineEdit(null, h.block, rowData, 'session-95fa', h.deps)
  assert.equal(h.block.querySelectorAll('.mopsIeWrap').length, 0, '再点一次应收起')
})

// ── E · 旧浮层彻底删除（回归锁）──────────────────────────────────────────
test('E1 不再依赖 useAnchoredPosition / 不再有浮层组件', () => {
  assert.doesNotMatch(src, /useAnchoredPosition\s*\(/, '宿主 0.2.2 已移除该导出，禁止再调用（注释里说明历史原因不算）')
  assert.doesNotMatch(src, /__primitives/, '不再引入 primitives 依赖（浮层是唯一消费者）')
  assert.doesNotMatch(src, /function EditResendOverlay/, '浮层组件必须删除')
  assert.doesNotMatch(src, /EDIT_EVENT/, '事件派发打开浮层的旧路径必须删除')
})

// ── F · 官方发送面（与编辑器解耦的既有契约）──────────────────────────────
function fakeSessions(opts) {
  const o = opts || {}
  const calls = { released: 0, retained: 0, prompts: [] }
  return {
    calls,
    using(target, options, op) {
      calls.retained += 1
      calls.target = target
      calls.source = options && options.source
      const reference = {
        sessionId: target,
        ready: Promise.resolve({}),
        binding: {
          session: {
            prompt: (content, mode) => {
              calls.prompts.push([content, mode])
              if (o.throws) throw o.throws
              return Promise.resolve(o.promptResult || { ok: true, value: { accepted: true } })
            },
          },
        },
        release() {
          calls.released += 1
        },
      }
      return Promise.resolve(op(reference))
    },
  }
}

test('F1 真执行：官方 using + prompt([{type:text}], queue)，source 为 messageEdit', async () => {
  let out = null
  await withDom(g => {
    const { __test } = loadPlugin(g, src)
    const fake = fakeSessions()
    return __test
      .promptEditedText('改后文本', { rawSessionId: 'session-uuid', sessions: fake })
      .then(r => {
        out = r
        assert.equal(fake.calls.prompts.length, 1, '必须恰好调用一次 prompt')
        const [content, mode] = fake.calls.prompts[0]
        assert.equal(mode, 'queue')
        assert.deepEqual(content, [{ type: 'text', text: '改后文本' }])
        assert.equal(fake.calls.target, 'session-uuid')
        assert.equal(fake.calls.source, __test.EDIT_SOURCE)
        assert.equal(__test.EDIT_SOURCE, 'messageEdit')
      })
  })
  assert.equal(out.ok, true)
})

test('F2 真执行：prompt 拒收 / 抛错 / 服务缺席 都不吞', async () => {
  await withDom(g => {
    const { __test } = loadPlugin(g, src)
    return __test
      .promptEditedText('x', { rawSessionId: 'session-uuid', sessions: fakeSessions({ promptResult: { ok: false, error: { code: 'session-busy' } } }) })
      .then(r => {
        assert.equal(r.ok, false)
        assert.match(String(r.reason), /session-busy/)
      })
      .then(() => __test.promptEditedText('x', { rawSessionId: 'session-uuid', sessions: fakeSessions({ throws: new Error('prompt boom') }) }))
      .then(r => {
        assert.equal(r.ok, false)
        assert.match(String(r.reason), /prompt boom/)
      })
      .then(() => __test.promptEditedText('x', { rawSessionId: 'session-uuid', sessions: null }))
      .then(r => {
        assert.equal(r.ok, false)
        assert.equal(r.unavailable, true)
      })
  })
})
