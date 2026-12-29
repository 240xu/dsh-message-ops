/**
 * 0.80.27 · manager 批量操作：单在途保护覆盖尾部列表刷新。
 *
 * 批量归档完成但尾部 reload(/list) 仍在途时，界面必须保持 busy（按钮禁用），
 * 不得在刷新窗口内启动第二次批量；刷新完成后释放 pending，可正常开始下一批。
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
  const state = { archiveCalls: [], listCalls: 0 }
  const firstArchive = deferred()
  const reloadList = deferred()
  let archiveIndex = 0
  const fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith('/agent-tools')) return okRes({ available: true, tools: [] })
    if (u.endsWith('/list')) {
      state.listCalls += 1
      if (state.listCalls === 1) return okRes({ sessions: ROWS.map(r => ({ ...r })) })
      if (state.listCalls === 2) return reloadList.promise
      return okRes({ sessions: ROWS.map(r => ({ ...r })) })
    }
    if (u.endsWith('/archive')) {
      const body = init && init.body ? JSON.parse(init.body) : {}
      state.archiveCalls.push(body)
      archiveIndex += 1
      return archiveIndex === 1 ? firstArchive.promise : okRes({})
    }
    return okRes({})
  }
  return { state, fetch, firstArchive, reloadList }
}

const checkboxByLabel = (h, label) =>
  h.findAll(n => n.type === 'input' && n.props && n.props.type === 'checkbox' && n.props['aria-label'] === label)[0]

const buttonByText = (h, text) =>
  h.findAll(n => n.type === 'button' && n.props && h.textOf(n).trim() === text)[0]

async function openManager(h) {
  h.document.documentElement = { lang: 'zh-CN' }
  h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
  await h.settle()
}

test('manager 批量归档：尾部 /list 刷新期间保持 busy，完成后才允许下一批', async () => {
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openManager(h)
    checkboxByLabel(h, 'Alpha').props.onChange({ target: { checked: true } })
    await h.settle()
    buttonByText(h, '归档').props.onClick({ currentTarget: null })
    await h.settle()
    buttonByText(h, '确认').props.onClick({ currentTarget: null })
    await h.settle()
    assert.equal(be.state.archiveCalls.length, 1)

    // 归档请求成功，尾部 /list reload 挂起
    be.firstArchive.resolve(okRes({}))
    await h.settle()
    assert.equal(be.state.listCalls, 2, '前置：批量成功后应发起 /list 刷新')

    // 刷新窗口内：尝试勾选 Alpha，批量按钮必须保持禁用（busy 未释放）
    const box = checkboxByLabel(h, 'Alpha')
    if (box) box.props.onChange({ target: { checked: true } })
    await h.settle()
    const busyArchive = buttonByText(h, '归档中…')
    assert.ok(busyArchive, '刷新窗口内应保持「归档中…」busy 状态')
    assert.equal(busyArchive.props.disabled, true, '刷新窗口内归档按钮必须禁用（单在途覆盖 reload）')
    assert.equal(be.state.archiveCalls.length, 1, '刷新窗口内不得启动第二次批量')

    // 刷新完成：busy 清除，条目可再次操作
    be.reloadList.resolve(okRes({ sessions: ROWS.map(r => ({ ...r })) }))
    await h.settle()
    assert.equal(buttonByText(h, '归档中…'), undefined, '刷新完成后 busy 必须复位')
    assert.ok(buttonByText(h, '归档'), '刷新完成后恢复「归档」按钮')

    checkboxByLabel(h, 'Alpha').props.onChange({ target: { checked: true } })
    await h.settle()
    buttonByText(h, '归档').props.onClick({ currentTarget: null })
    await h.settle()
    buttonByText(h, '确认').props.onClick({ currentTarget: null })
    await h.settle()
    assert.equal(be.state.archiveCalls.length, 2, '刷新完成后应允许开始下一批')
  } finally {
    h.dispose()
  }
})
