/**
 * 0.80.24 · 合并删除对话框：慢响应/失败不得串到后来打开的新目标（故障注入）。
 *
 * 场景：对会话 A 点「移入归档」/「删除」后请求在途（网络慢），此时又打开会话 B
 * 的删除对话框。旧实现没有请求代次守卫：
 *   · A 的成功响应会把 B 的对话框关掉（setTarget(null)）；
 *   · A 的失败响应会把错误文案显示在 B 的对话框上；
 *   · A 的 finally 还会清掉 B 在途请求的 busy 防重锁。
 * A 的删除/归档本身已经成功时，仍应照常广播 CHANGED_EVENT 并刷新列表。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const EVENT = 'session-manager:delete-session'
const CHANGED_EVENT = 'dsh-message-ops:changed'
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

function deferred() {
  let resolve, reject
  const promise = new Promise((r, j) => { resolve = r; reject = j })
  return { promise, resolve, reject }
}

const openDialog = async (h, sessionId, title) => {
  h.g.window.dispatchEvent(
    new h.g.CustomEvent(EVENT, { detail: { sessionId, title, running: false } }),
  )
  await h.settle()
}

const confirmButton = h =>
  h.findAll(n => n.type === 'button' && /删除|Delete|移入归档|Move to archive/.test(h.textOf(n))).at(-1)

const dialogOf = h => h.findAll(n => n.props && n.props.role === 'dialog')[0]

test('慢响应：A 在途时打开 B，A 成功不得关闭 B 的对话框，且仍广播 A 的删除事件', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return gate.promise
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component('session-delete-dialog'), {})
    await h.settle()
    let deletedA = 0
    h.g.window.addEventListener(CHANGED_EVENT, e => {
      if (e && e.detail && e.detail.sessionId === 'session-A') deletedA += 1
    })
    await openDialog(h, 'session-A', '会话 A')
    h.click(confirmButton(h))
    await h.settle()
    assert.equal(calls.length, 1, 'A 的请求已发出')
    // A 在途期间打开 B。
    await openDialog(h, 'session-B', '会话 B')
    assert.ok(dialogOf(h), 'B 对话框已打开')
    assert.match(h.textOf(dialogOf(h)), /会话 B/)
    // A 的成功响应迟到。
    gate.resolve(okRes({ archived: true }))
    await h.settle()
    const dialog = dialogOf(h)
    assert.ok(dialog, 'B 的对话框不得被 A 的迟到成功关闭')
    assert.match(h.textOf(dialog), /会话 B/, '对话框内容必须仍是会话 B')
    assert.equal(deletedA, 1, 'A 确实已归档/删除，仍应广播一次其变更事件')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('慢响应失败：A 在途失败不得把错误文案覆盖到 B 的对话框上', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let n = 0
  const fetch = async () => {
    n += 1
    if (n === 1) return gate.promise
    // B 的请求保持挂起（检查它不会被 A 的 finally 清掉 busy 防重锁）。
    return new Promise(() => {})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component('session-delete-dialog'), {})
    await h.settle()
    await openDialog(h, 'session-A', '会话 A')
    h.click(confirmButton(h))
    await h.settle()
    await openDialog(h, 'session-B', '会话 B')
    h.click(confirmButton(h))
    await h.settle()
    assert.equal(n, 2, 'B 的请求已发出')
    // A 的失败响应迟到。
    gate.resolve(res(500, { ok: false, error: 'A failed' }))
    await h.settle()
    const dialog = dialogOf(h)
    assert.ok(dialog, 'B 对话框仍在')
    const alert = h.findAll(node => node.props && node.props.role === 'alert')[0]
    assert.equal(alert, undefined, 'A 的失败不得在 B 的对话框显示 alert')
    // A 的 finally 不得清掉 B 在途的 busy 防重锁：再次点击 B 的确认不能发第三发请求。
    const confirmBtn = h
      .findAll(node => node.type === 'button' && String(node.props.className || '').includes('sdel-btn'))
      .at(-1)
    assert.ok(confirmBtn, '仍需可定位到 B 的确认按钮')
    h.click(confirmBtn)
    await h.settle()
    assert.equal(n, 2, 'B 在途时 A 的 finally 不得解锁 busyRef 导致重复提交')
  } finally {
    h.dispose()
    timers.restore()
  }
})
