/**
 * 0.80.26 · manager 批量操作并发/卸载：
 *   · 确认按钮在同一帧被触发两次（或忙碌中再次调用）时只允许一个批量任务在途，
 *     避免同一批会话被重复 archive/delete；
 *   · 批量请求在途时关闭设置页（卸载）：必须 abort 在途请求，迟到响应不得再写状态
 *     或触发延迟的 /list 刷新。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'

const src = readSource()
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = value => res(200, { ok: true, value })

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res_, rej_) => { resolve = res_; reject = rej_ })
  return { promise, resolve, reject }
}

const ROWS = [
  { id: 'session-aaaaaaaa-1111-4222-8333-444455556666', title: 'Alpha', createdAt: 1, updatedAt: 1, sizeBytes: 0, archived: false, running: false },
  { id: 'session-bbbbbbbb-1111-4222-8333-444455556666', title: 'Beta', createdAt: 2, updatedAt: 2, sizeBytes: 0, archived: false, running: false },
]

function makeBackend() {
  const state = { archiveCalls: [], pending: [], signals: [], listCalls: 0 }
  const fetch = async (url, init) => {
    const u = String(url)
    const signal = init && init.signal ? init.signal : null
    if (u.endsWith('/agent-tools')) return okRes({ available: true, tools: [] })
    if (u.endsWith('/list')) {
      state.listCalls += 1
      return okRes({ sessions: ROWS.map(r => ({ ...r })) })
    }
    if (u.endsWith('/archive')) {
      const body = init && init.body ? JSON.parse(init.body) : {}
      const d = deferred()
      state.archiveCalls.push(body)
      state.pending.push(d)
      state.signals.push(signal)
      return d.promise
    }
    return okRes({})
  }
  return { state, fetch }
}

const checkboxByLabel = (h, label) =>
  h.findAll(n => n.type === 'input' && n.props && n.props.type === 'checkbox' && n.props['aria-label'] === label)[0]

async function openManager(h) {
  h.document.documentElement = { lang: 'zh-CN' }
  h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
  await h.settle()
}

test('manager 批量归档：同一帧重复触发确认只发送一次批量请求', async () => {
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openManager(h)
    const box = checkboxByLabel(h, 'Alpha')
    assert.ok(box, '应渲染 Alpha 行复选框')
    box.props.onChange({ target: { checked: true } })
    await h.settle()
    const archiveBtn = h.findAll(n => n.type === 'button' && h.textOf(n).trim() === '归档')[0]
    assert.ok(archiveBtn, '应渲染归档按钮')
    archiveBtn.props.onClick({ currentTarget: null })
    await h.settle()
    const confirmBtn = h.findAll(n => n.type === 'button' && h.textOf(n).trim() === '确认')[0]
    assert.ok(confirmBtn, '应渲染确认按钮')
    // 模拟 React 重新渲染禁用态之前的两次触发（双击/键盘重入）。
    confirmBtn.props.onClick({ currentTarget: null })
    confirmBtn.props.onClick({ currentTarget: null })
    await h.settle()
    assert.equal(be.state.archiveCalls.length, 1, '同一批量任务只允许一个在途 archive 请求')
    be.state.pending[0].resolve(okRes({}))
    await h.settle()
  } finally {
    h.dispose()
  }
})

test('manager 批量归档：卸载设置页 abort 在途请求且不再触发迟到 /list', async () => {
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openManager(h)
    checkboxByLabel(h, 'Alpha').props.onChange({ target: { checked: true } })
    await h.settle()
    h.findAll(n => n.type === 'button' && h.textOf(n).trim() === '归档')[0].props.onClick({ currentTarget: null })
    await h.settle()
    h.findAll(n => n.type === 'button' && h.textOf(n).trim() === '确认')[0].props.onClick({ currentTarget: null })
    await h.settle()
    assert.equal(be.state.archiveCalls.length, 1)
    const signal = be.state.signals[0]
    assert.ok(signal && signal.aborted === false, '批量请求应在途且携带 abort signal')
    const listBefore = be.state.listCalls
    h.unmount()
    await h.settle()
    assert.equal(signal.aborted, true, '卸载设置页必须 abort 在途批量请求')
    be.state.pending[0].resolve(okRes({}))
    await h.settle()
    assert.equal(be.state.listCalls, listBefore, '卸载后的迟到结算不得再派发 /list 刷新')
  } finally {
    h.dispose()
  }
})
