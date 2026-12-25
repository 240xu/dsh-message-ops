/**
 * 0.80.2 · 就地编辑跨消息保存竞态（审计 P1-3）。
 *
 * 旧实现：A 保存中打开 B 会无条件 `closeInlineEdit()` 关闭 A；A 结算后又调用
 * `closeInlineEdit('sent')` 把 B 关掉，或失败时静默。修复后：
 *   · 保存中拒绝切换编辑器（保留 A 并提示）；
 *   · submit 结算只在 `inlineEdit === self` 时才关闭/还焦点；
 *   · 编辑器已不是自己/已断开时，成功与失败都必须有可见通知且不碰 B。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { El, installDom, loadPlugin } from './_dom.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const tick = () => new Promise(resolve => setImmediate(resolve))
const either = (zh, en) => new RegExp(zh + '|' + en)

function blockOf(g, seq) {
  const b = new El('div')
  b.className = 'EvIC1a_flowItem'
  b.setAttribute('data-chat-flow-kind', 'user')
  b.setAttribute('data-chat-node-key', '13:input-message' + seq)
  b.setAttribute('data-mops-seq', String(seq))
  const row = new El('div')
  row.className = 'Sixlwa_userRow'
  const stack = new El('div')
  stack.className = 'Sixlwa_userStack'
  const acts = new El('div')
  acts.className = 'xzv4MW_actions'
  const btn = new El('button')
  btn.className = 'mopsUserEdit'
  acts.appendChild(btn)
  row.appendChild(stack)
  row.appendChild(acts)
  b.appendChild(row)
  g.document.body.appendChild(b)
  return { b, btn }
}

function setup() {
  const dom = installDom()
  const timers = quarantineTimers()
  const { __test } = loadPlugin(dom.g, src)
  const A = blockOf(dom.g, 12)
  const B = blockOf(dom.g, 13)
  let resolveSend
  const pending = new Promise(resolve => {
    resolveSend = resolve
  })
  const calls = []
  const notesA = []
  const notesB = []
  const depsA = {
    send: async payload => {
      calls.push(payload)
      return await pending
    },
    notify: (text, level) => notesA.push([text, level]),
    running: () => false,
  }
  const depsB = {
    send: async payload => {
      calls.push(payload)
      return { ok: true, submitted: true }
    },
    notify: (text, level) => notesB.push([text, level]),
    running: () => false,
  }
  return {
    dom,
    g: dom.g,
    timers,
    __test,
    A,
    B,
    calls,
    notesA,
    notesB,
    depsA,
    depsB,
    resolveSend,
    dispose() {
      timers.restore()
      dom.restore()
    },
  }
}

function submitA(env, text) {
  env.__test.openInlineEdit(env.A.btn, env.A.b, { seq: 12, fullText: 'A原文' }, 'session-abc', env.depsA)
  const ta = env.A.b.querySelector('.mopsIeText')
  ta.value = text
  ta.dispatch('input')
  ta.dispatch('keydown', { key: 'Enter' })
}

test('A 保存中打开 B：拒绝切换（保留 A、不打开 B、不丢 B 文本），A 成功只收尾自己', async () => {
  const env = setup()
  try {
    submitA(env, 'A改后')
    await tick()
    assert.equal(env.calls.length, 1, 'A 的保存在途')
    assert.ok(env.A.b.querySelector('.mopsIeWrap'), '前提：A 编辑器打开')

    // 保存中打开 B：不得关闭 A、不得叠开 B
    env.__test.openInlineEdit(env.B.btn, env.B.b, { seq: 13, fullText: 'B原文' }, 'session-abc', env.depsB)
    assert.ok(env.A.b.querySelector('.mopsIeWrap'), '保存中的 A 编辑器不得被关闭')
    assert.equal(env.A.b.querySelector('.mopsIeText').value, 'A改后', 'A 文本不得丢')
    assert.equal(env.B.b.querySelector('.mopsIeWrap'), null, '保存中不得打开第二个编辑器')
    assert.ok(env.notesB.some(n => n[1] === 'warn' && either('发送中|稍后|等待', 'sending|wait').test(n[0])), '拒绝切换必须有可见提示：' + JSON.stringify(env.notesB))

    env.resolveSend({ ok: true, submitted: true })
    await tick()
    await tick()
    assert.equal(env.A.b.querySelector('.mopsIeWrap'), null, 'A 成功后收尾自己')
    assert.equal(env.B.b.querySelector('.mopsIeWrap'), null, 'A 结算不得打开/关闭 B')
    assert.ok(env.notesA.some(n => /已编辑|Edited/.test(n[0])), 'A 成功必须通知')

    // A 已结束后再打开 B 正常
    env.__test.openInlineEdit(env.B.btn, env.B.b, { seq: 13, fullText: 'B原文' }, 'session-abc', env.depsB)
    assert.ok(env.B.b.querySelector('.mopsIeWrap'), 'A 结束后 B 可正常打开')
  } finally {
    env.dispose()
  }
})

test('A 保存中被外部关闭且已打开 B：A 成功通知可见，不得关闭 B 或丢 B 文本', async () => {
  const env = setup()
  try {
    submitA(env, 'A改后')
    await tick()
    assert.ok(env.A.b.querySelector('.mopsIeWrap'))
    env.__test.closeInlineEdit() // 外部关闭（会话切换/HMR 等）
    env.__test.openInlineEdit(env.B.btn, env.B.b, { seq: 13, fullText: 'B原文' }, 'session-abc', env.depsB)
    const taB = env.B.b.querySelector('.mopsIeText')
    assert.ok(taB, '前提：B 编辑器已打开')
    taB.value = 'B 未保存'
    taB.dispatch('input')

    env.resolveSend({ ok: true, submitted: true })
    await tick()
    await tick()
    assert.ok(env.B.b.querySelector('.mopsIeWrap'), 'A 结算不得关闭 B 编辑器')
    assert.equal(env.B.b.querySelector('.mopsIeText').value, 'B 未保存', 'B 文本不得丢')
    assert.ok(env.notesA.some(n => /已编辑|Edited/.test(n[0])), 'A 成功仍必须有可见通知：' + JSON.stringify(env.notesA))
  } finally {
    env.dispose()
  }
})

test('A 保存中被外部关闭且已打开 B：A 失败必须有可见错误通知，不得静默、不得关闭 B', async () => {
  const env = setup()
  try {
    submitA(env, 'A改后')
    await tick()
    env.__test.closeInlineEdit()
    env.__test.openInlineEdit(env.B.btn, env.B.b, { seq: 13, fullText: 'B原文' }, 'session-abc', env.depsB)
    const taB = env.B.b.querySelector('.mopsIeText')
    assert.ok(taB, '前提：B 编辑器已打开')
    taB.value = 'B 未保存'
    taB.dispatch('input')

    env.resolveSend({ ok: false, stage: 'edit', reason: 'boom', status: 500 })
    await tick()
    await tick()
    assert.ok(env.B.b.querySelector('.mopsIeWrap'), 'A 失败不得关闭 B 编辑器')
    assert.equal(env.B.b.querySelector('.mopsIeText').value, 'B 未保存', 'B 文本不得丢')
    const errNote = env.notesA.find(n => n[1] === 'error')
    assert.ok(errNote, 'A 失败且编辑器已不在时必须给出可见错误通知（不许静默）：' + JSON.stringify(env.notesA))
    assert.match(String(errNote[0]), /boom/, '错误通知必须带原因')
  } finally {
    env.dispose()
  }
})
