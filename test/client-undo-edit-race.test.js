/**
 * 0.55.1 · 就地编辑的并发/竞态审计（真实执行）。
 *
 * 就地编辑器是**跨帧存在**的 DOM 家具：宿主会重建消息块、用户会切会话、
 * 别处会回滚/删除同一条消息，而一次「编辑并发送」在途时上面三件事都可能发生。
 * 本文件用 `test/_render.js` 的 mountClient 跑**真组件**（含真实注入器闭包与
 * RevertDock 的会话切换），断言编辑器的存续、草稿落点与焦点归属。
 *
 * 覆盖：
 *   F1 切会话：关闭编辑器 + 改后文本落到**原会话**草稿；未改不写
 *   F2 该消息被别处回滚（行仍在 DOM 但 shadowed）：关闭 + 保住文本 + 提示
 *   F3 该消息被删除（行表里整条消失）：关闭 + 提示（无改动不写草稿）
 *   F4 宿主重建块（行仍有效）：重挂且文本不丢
 *   F5 保存在途时切会话：不得提前 stage（否则成功发送后留下重复草稿）/ 不抢新会话焦点
 *   F6 保存在途时该行被遮蔽：不得提前 stage，结算后自行关闭
 *   F7 跨消息切换编辑器：同屏只有一个编辑器
 *   F8 别的会话的行缓存不得误杀当前编辑器
 *   F9 保存失败且用户已切走：失败必须播报（编辑器是隐藏的）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { userBlock } from './_dom.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const DOCK_ID = 'message-ops-revert-dock'
const DRAFT_KEY = 'dsh.conversation.'
const SID_A = 'session-aaaaaaaa-1111-4111-8111-111111111111'
const SID_B = 'session-bbbbbbbb-2222-4222-8222-222222222222'
const SID_OTHER = 'session-cccccccc-3333-4333-8333-333333333333'
const tick = () => new Promise(resolve => setImmediate(resolve))

/** 起一个真插件 + 真注入器；默认 fetch 只服务 /messages（空行表）。 */
function createHarness(options) {
  const o = options || {}
  const timers = quarantineTimers()
  const defaultFetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, running: false, messages: [] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const h = mountClient(src, { fetch: o.fetch || defaultFetch, services: o.services })
  const calls = { notify: [], stash: [], send: [] }
  const harness = {
    h,
    calls,
    /** 把 `__currentSessionId` 推到某个会话（真实路径：RevertDock 渲染时赋值）。 */
    async setSession(sid) {
      h.mount(h.component(DOCK_ID), { sessionId: sid })
      await h.settle(2)
    },
    addComposer() {
      const seat = h.document.createElement('div')
      seat.setAttribute('data-composer-seat', '')
      const editor = h.document.createElement('div')
      editor.setAttribute('contenteditable', 'true')
      seat.appendChild(editor)
      h.document.body.appendChild(seat)
      return editor
    },
    /** 宿主块就位后等一轮 scan（滚动 → rAF → scan → 取数 → 打标）。 */
    async scan() {
      h.g.window.dispatchEvent({ type: 'scroll' })
      await h.settle(4)
      await new Promise(resolve => setTimeout(resolve, 30))
      await h.settle(2)
    },
    /** 打开编辑器（真实 `openInlineEdit`），返回 DOM 句柄。 */
    open(sid, deps, seq = 12) {
      const { block, actions } = userBlock(seq)
      h.document.body.appendChild(block)
      const btn = h.document.createElement('button')
      btn.className = 'mopsUserEdit'
      actions.appendChild(btn)
      h.api.__test.openInlineEdit(btn, block, { seq, fullText: '原文全文' }, sid, deps)
      const wrap = block.querySelector('.mopsIeWrap')
      return { block, btn, wrap, ta: wrap.querySelector('.mopsIeText') }
    },
    /** 标准注入面：send/notify/stageDraft/running/rowState 全部可观测。 */
    deps(overrides) {
      const o = overrides || {}
      return {
        send: async payload => {
          calls.send.push(payload)
          if (o.deferredSend === true) return o.pending
          return o.sendResult || { ok: true, submitted: true }
        },
        notify: (text, level) => calls.notify.push([text, level]),
        stageDraft: (sid, text) => {
          calls.stash.push([sid, text])
          return true
        },
        running: () => false,
        ...(o.rowState ? { rowState: o.rowState } : {}),
      }
    },
    deferred() {
      let resolve = null
      const pending = new Promise(r => {
        resolve = r
      })
      return { pending, resolve }
    },
    drafts() {
      return [...h.g.localStorage._m.entries()].filter(([key]) => key.startsWith(DRAFT_KEY))
    },
    dispose() {
      timers.restore()
      h.dispose()
    },
  }
  return harness
}

test('F1 切会话：关闭编辑器，改后文本落到原会话草稿；未改则一个字都不写', async () => {
  const env = createHarness()
  try {
    await env.setSession(SID_B) // 当前会话已是 B
    const edit = env.open(SID_A, env.deps())
    edit.ta.value = 'A 会话改到一半'
    env.h.api.__test.rehydrateInlineEdit()
    assert.equal(env.h.document.body.querySelectorAll('.mopsIeWrap').length, 0, '编辑器必须关闭（块已不在当前会话视图）')
    assert.deepEqual(env.drafts(), [[DRAFT_KEY + SID_A, JSON.stringify({ draft: 'A 会话改到一半' })]], '文本必须落回**原会话**草稿')
    assert.deepEqual(env.calls.notify, [], '切会话保字不打扰用户（静默保存）')

    // 未改文本 → 不得凭空写草稿
    env.h.g.localStorage.removeItem(DRAFT_KEY + SID_A)
    env.open(SID_A, env.deps(), 14)
    env.h.api.__test.rehydrateInlineEdit()
    assert.deepEqual(env.drafts(), [], '没改过的编辑器关闭时不得写草稿')
  } finally {
    env.dispose()
  }
})

test('F2 该消息被别处回滚（行仍在 DOM，但已 shadowed）：关闭 + 保住文本 + 提示', async () => {
  const env = createHarness()
  try {
    await env.setSession(SID_A)
    const composer = env.addComposer()
    const rowState = () => ({ sid: SID_A, rows: [{ seq: 12, shadowed: true, fullText: '原文全文' }] })
    const edit = env.open(SID_A, env.deps({ rowState }), 12)
    edit.ta.value = '被打断的修改'
    env.h.api.__test.rehydrateInlineEdit()
    assert.equal(env.h.document.body.querySelectorAll('.mopsIeWrap').length, 0, '被回滚的消息不能继续挂着编辑器')
    assert.equal(env.h.g.localStorage.getItem(DRAFT_KEY + SID_A), JSON.stringify({ draft: '被打断的修改' }), '文本必须保住')
    assert.equal(env.calls.notify.length, 1, '必须告诉用户编辑框为什么消失')
    assert.equal(env.calls.notify[0][1], 'warn')
    assert.match(env.calls.notify[0][0], /replaced by an edit or deleted|已被编辑替换或删除/)
    assert.match(env.calls.notify[0][0], /composer|输入框/)
    assert.ok(composer, 'composer 存在')
  } finally {
    env.dispose()
  }
})

test('F3 该消息被删除（行表里整条消失）：关闭 + 提示；没改动就不写草稿', async () => {
  const env = createHarness()
  try {
    await env.setSession(SID_A)
    env.addComposer()
    const rowState = () => ({ sid: SID_A, rows: [] })
    env.open(SID_A, env.deps({ rowState }), 12)
    env.h.api.__test.rehydrateInlineEdit()
    assert.equal(env.h.document.body.querySelectorAll('.mopsIeWrap').length, 0)
    assert.deepEqual(env.drafts(), [], '没有改动时不得写草稿')
    assert.equal(env.calls.notify.length, 1)
    assert.match(env.calls.notify[0][0], /closed|已关闭/)
  } finally {
    env.dispose()
  }
})

test('F4 宿主重建消息块（行仍有效）：编辑器按 seq 重挂，文本不丢', async () => {
  const env = createHarness()
  try {
    await env.setSession(SID_A)
    const rowState = () => ({ sid: SID_A, rows: [{ seq: 12, shadowed: false, fullText: '原文全文' }] })
    const edit = env.open(SID_A, env.deps({ rowState }), 12)
    edit.ta.value = '写到一半'
    // 宿主重渲染：旧块整体摘掉，换一个同 seq 的新块
    edit.wrap.remove()
    edit.block.remove()
    const fresh = userBlock(12)
    env.h.document.body.appendChild(fresh.block)
    env.h.api.__test.rehydrateInlineEdit()
    const moved = fresh.block.querySelector('.mopsIeWrap')
    assert.ok(moved, '必须挂回新块（否则用户打到一半的文本消失）')
    assert.equal(moved.querySelector('.mopsIeText').value, '写到一半', '文本随元素保留')
    assert.deepEqual(env.drafts(), [], '重建不是关闭，不得写草稿')
  } finally {
    env.dispose()
  }
})

test('F5 保存在途时切会话：不得提前 stage（否则成功后留重复草稿），且不抢新会话焦点', async () => {
  const env = createHarness()
  try {
    await env.setSession(SID_A)
    const composerB = env.addComposer()
    const def = env.deferred()
    const edit = env.open(SID_A, env.deps({ deferredSend: true, pending: def.pending }), 12)
    edit.ta.value = '即将发出的文本'
    edit.ta.dispatch('keydown', { key: 'Enter' })
    await tick()
    // 保存尚未结算，用户切到会话 B（真实路径：另一个 dock 实例渲染）
    await env.setSession(SID_B)
    env.h.api.__test.rehydrateInlineEdit()
    assert.deepEqual(env.drafts(), [], '保存在途时不得把「即将发出的文本」提前塞回草稿（否则会与已发消息重复）')
    assert.equal(env.h.document.body.querySelectorAll('.mopsIeWrap').length, 1, '结算前不摘编辑器（等这一发落定）')
    // 结算成功
    def.resolve({ ok: true, submitted: true })
    await tick()
    await tick()
    assert.equal(env.h.document.body.querySelectorAll('.mopsIeWrap').length, 0, '结算后编辑器自行关闭')
    assert.deepEqual(env.drafts(), [], '成功后不得留下任何草稿')
    assert.equal(env.calls.notify.length, 1)
    assert.notEqual(env.h.document.activeElement, composerB, '不得把焦点抢到用户已经切过去的会话（B）的 composer')
  } finally {
    env.dispose()
  }
})

test('F6 保存在途时该行被遮蔽：不提前 stage，结算后自行关闭、无残留草稿', async () => {
  const env = createHarness()
  try {
    await env.setSession(SID_A)
    const def = env.deferred()
    const rowState = () => ({ sid: SID_A, rows: [{ seq: 12, shadowed: true }] })
    const edit = env.open(SID_A, env.deps({ deferredSend: true, pending: def.pending, rowState }), 12)
    edit.ta.value = '即将发出的文本'
    edit.ta.dispatch('keydown', { key: 'Enter' })
    await tick()
    env.h.api.__test.rehydrateInlineEdit() // 自己这次回撤已把该行标成 shadowed
    assert.deepEqual(env.drafts(), [], '保存中不得 stage（成功路径会重复）')
    assert.equal(env.h.document.body.querySelectorAll('.mopsIeWrap').length, 1)
    def.resolve({ ok: true, submitted: true })
    await tick()
    await tick()
    assert.equal(env.h.document.body.querySelectorAll('.mopsIeWrap').length, 0)
    assert.deepEqual(env.drafts(), [])
  } finally {
    env.dispose()
  }
})

test('F7 跨消息切换编辑器：同屏只有一个编辑区（旧的不留孤儿）', async () => {
  const env = createHarness()
  try {
    await env.setSession(SID_A)
    const first = env.open(SID_A, env.deps(), 12)
    const second = env.open(SID_A, env.deps(), 13)
    assert.equal(env.h.document.body.querySelectorAll('.mopsIeWrap').length, 1, '不得叠两个编辑器')
    assert.equal(first.block.querySelector('.mopsIeWrap'), null, '旧编辑器必须被收起')
    assert.ok(second.block.querySelector('.mopsIeWrap'), '新编辑器挂在第二条消息上')
  } finally {
    env.dispose()
  }
})

test('F8 别的会话的行缓存不得误杀当前编辑器', async () => {
  const env = createHarness()
  try {
    await env.setSession(SID_A)
    const staleOther = () => ({ sid: SID_OTHER, rows: [] })
    env.open(SID_A, env.deps({ rowState: staleOther }), 12)
    env.h.api.__test.rehydrateInlineEdit()
    assert.equal(env.h.document.body.querySelectorAll('.mopsIeWrap').length, 1, '行缓存属于别的会话时必须不猜（宁可晚一帧）')
  } finally {
    env.dispose()
  }
})

test('F8b 只读尾窗（partial）行表不完整：缺行不得当成「已删除」而误关编辑器', async () => {
  const env = createHarness()
  try {
    await env.setSession(SID_A)
    const partialCache = () => ({ sid: SID_A, partial: true, rows: [{ seq: 99, shadowed: false }] })
    env.open(SID_A, env.deps({ rowState: partialCache }), 12)
    env.h.api.__test.rehydrateInlineEdit()
    assert.equal(env.h.document.body.querySelectorAll('.mopsIeWrap').length, 1, '尾窗行表缺行 ≠ 消息被删，绝不能据此关编辑器')
  } finally {
    env.dispose()
  }
})

test('F9 保存失败且用户已切走：失败必须播报（编辑器已不在用户眼前）', async () => {
  const env = createHarness()
  try {
    await env.setSession(SID_B) // 用户已在 B
    const edit = env.open(SID_A, env.deps({ sendResult: { ok: false, stage: 'edit', reason: 'session is running' } }), 12)
    edit.ta.value = '改后的文本'
    edit.ta.dispatch('keydown', { key: 'Enter' })
    await tick()
    assert.equal(env.calls.notify.length, 1, '隐藏编辑器里的失败不能静默')
    assert.equal(env.calls.notify[0][1], 'error')
    assert.match(env.calls.notify[0][0], /session is running/)
    // 下一帧扫描：切会话分支把文本落回原会话草稿并关闭（失败也是改过的文本）
    env.h.api.__test.rehydrateInlineEdit()
    assert.equal(env.h.g.localStorage.getItem(DRAFT_KEY + SID_A), JSON.stringify({ draft: '改后的文本' }))
    assert.equal(env.h.document.body.querySelectorAll('.mopsIeWrap').length, 0)
  } finally {
    env.dispose()
  }
})

test('F10 端到端（不注入 rowState）：/undo 回滚后，注入器行缓存让默认路径关掉编辑器', async () => {
  const userMsg = {
    seq: 12,
    id: '12',
    role: 'user',
    sourceKind: 'user',
    visible: true,
    shadowed: false,
    snippet: '原文全文',
    fullText: '原文全文',
  }
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, running: false, messages: [userMsg] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  // 假的官方斜杠管线：/undo 的 matchEnter 走**真实** runUndo（它会把行缓存标成 shadowed）
  const sources = []
  const inputTriggers = {
    registerSource(source) {
      sources.push(source)
      return () => {}
    },
  }
  const env = createHarness({ fetch, services: { inputTriggers } })
  try {
    await env.setSession(SID_A)
    env.addComposer()
    const { block } = userBlock(12)
    env.h.document.body.appendChild(block)
    await env.scan()
    assert.ok(env.h.api.__test.peekRowsCache(), '注入器行缓存必须已就绪（夹具自检）')
    assert.equal(sources.length, 1, '/undo 必须注册到官方斜杠管线（夹具自检）')

    // 打开编辑并改字（**不注入 rowState**：走生产默认的 __peekRowsCache）
    const editBtn = env.h.document.createElement('button')
    env.h.api.__test.openInlineEdit(editBtn, block, { seq: 12, fullText: '原文全文' }, SID_A, env.deps())
    const wrap = block.querySelector('.mopsIeWrap')
    const ta = wrap.querySelector('.mopsIeText')
    ta.value = '改到一半'
    // 别处（/undo 斜杠命令）回滚了这条 ⋯ 真实 runUndo 把行缓存标成 shadowed
    assert.equal(sources[0].matchEnter(null, '/undo'), 'handled')
    await new Promise(resolve => setTimeout(resolve, 40))
    await env.h.settle(4)
    // 下一帧 scan 调用的清理（直接调与 scan 同一入口，避免赌 rAF 时机）
    env.h.api.__test.rehydrateInlineEdit()
    assert.equal(block.querySelector('.mopsIeWrap'), null, '生产默认路径必须关掉指向已回滚消息的编辑器')
    assert.equal(
      env.h.g.localStorage.getItem(DRAFT_KEY + SID_A),
      JSON.stringify({ draft: '改到一半' }),
      '文本必须落回草稿（不能静默丢字）',
    )
    const last = env.calls.notify.at(-1)
    assert.ok(last, '必须有提示')
    assert.match(last[0], /replaced by an edit or deleted|已被编辑替换或删除/)
  } finally {
    env.dispose()
  }
})
