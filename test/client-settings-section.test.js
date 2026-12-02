/**
 * 0.64.0 · 设置页「消息操作」分区的真执行用例。
 *
 * 分区是回收站的新家（设置页列表 + 恢复/永久删除）与「显示位置」切换处：
 *   · 位置选项来自 GET /prefs，切换即 POST /prefs（失败要看得见）；
 *   · 「打开回收站」必须先离开设置模态再派发面板 open 事件（否则被宿主的
 *     设置模态盖住）；
 *   · 回收站列表复用 87-trash-shared 的行渲染与网络出口。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const SECTION_ID = 'message-ops-settings'
const OPEN_EVENT = 'dsh-message-ops:open'

const ENTRY = { trashId: 'tS', sessionId: 'session-hold', title: '设置页条目', state: 'trashed', deletedAt: 1, expiresAt: 2 }

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

function makeBackend({ location = 'settings', saveStatus = 200, entries = [ENTRY] } = {}) {
  const state = { location, saveCalls: [], restoreCalls: [], entries: entries.slice() }
  const fetch = async (url, init) => {
    const s = String(url)
    const method = (init && init.method) || 'GET'
    if (s.startsWith('/api/message-ops/prefs')) {
      if (method === 'POST') {
        const body = JSON.parse(init.body || '{}')
        state.saveCalls.push(body)
        if (saveStatus !== 200) return res(saveStatus, { ok: false, error: 'prefs boom' })
        state.location = body.trashLocation || state.location
        return res(200, { ok: true, prefs: { v: 1, trashLocation: state.location } })
      }
      return res(200, { ok: true, prefs: { v: 1, trashLocation: state.location } })
    }
    if (s.startsWith('/api/message-ops/session/trash')) return res(200, { ok: true, entries: state.entries.slice() })
    if (s === '/api/message-ops/session/restore') {
      const body = JSON.parse(init.body || '{}')
      state.restoreCalls.push(body)
      state.entries = state.entries.filter(x => x.trashId !== body.trashId)
      return res(200, { ok: true, sessionId: 'session-hold', title: '设置页条目' })
    }
    return res(200, { ok: true })
  }
  return { state, fetch }
}

async function mountSection(be, props = {}) {
  // 分区里的回收站 hook 有一个 5 分钟兜底定时器；测试不能把它留给事件循环。
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: be.fetch })
  h.__core = { dispose: () => timers.restore() }
  const closed = []
  const opened = []
  h.g.window.addEventListener(OPEN_EVENT, e => opened.push(e.detail))
  h.mount(h.component(SECTION_ID), { close: () => closed.push(true), ...props })
  await h.settle()
  return { h, closed, opened }
}

test('注册与默认位置：settings 选项被选中', async () => {
  const be = makeBackend()
  const { h } = await mountSection(be)
  try {
    assert.match(h.text(), /消息操作|Message ops/, '分区标题必须渲染')
    assert.match(h.text(), /回收站|Trash/, '回收站区块必须渲染')
    const radios = h.findAll(n => n.type === 'input' && n.props.type === 'radio')
    assert.equal(radios.length, 3, '三个显示位置选项')
    const checked = radios.filter(n => n.props.checked === true)
    assert.equal(checked.length, 1, '恰好一个选中')
    assert.equal(checked[0].props.value, 'settings', '默认选中设置页')
  } finally {
    h.dispose()
    h.__core.dispose()
  }
})

test('切换位置：POST /prefs 且只发一次；成功后提示已保存', async () => {
  const be = makeBackend()
  const { h } = await mountSection(be)
  try {
    const radio = h.findAll(n => n.type === 'input' && n.props.type === 'radio').find(n => n.props.value === 'sidebar')
    assert.ok(radio)
    h.change(radio, radio.props.value)
    await h.settle()
    assert.equal(be.state.saveCalls.length, 1, '切换一次只写一次')
    assert.deepEqual(be.state.saveCalls[0], { trashLocation: 'sidebar' })
    assert.match(h.text(), /设置已保存|Preference saved/, '成功必须有可见反馈')
  } finally {
    h.dispose()
    h.__core.dispose()
  }
})

test('保存失败：把原因显示在分区里（不是静默）', async () => {
  const be = makeBackend({ saveStatus: 500 })
  const { h } = await mountSection(be)
  try {
    h.change(h.findAll(n => n.type === 'input' && n.props.type === 'radio').find(n => n.props.value === 'floating'), 'floating')
    await h.settle()
    assert.match(h.text(), /操作失败|保存设置失败|prefs boom/, '失败原因必须可见')
  } finally {
    h.dispose()
    h.__core.dispose()
  }
})

test('回收站列表与空态：条目渲染，恢复后刷新', async () => {
  const be = makeBackend()
  const { h } = await mountSection(be)
  try {
    assert.match(h.text(), /设置页条目/)
    const restore = h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction' && /恢复|Restore/.test(String(n.props['aria-label'] || '')))[0]
    assert.ok(restore, '每条必须有恢复按钮（带标题的可访问名称）')
    h.click(restore)
    await h.settle()
    assert.equal(be.state.restoreCalls.length, 1)
    assert.doesNotMatch(h.text(), /设置页条目/, '恢复成功后条目从列表消失')
  } finally {
    h.dispose()
    h.__core.dispose()
  }
})

test('打开回收站：先 close() 再派发 trashOnly 事件', async () => {
  const be = makeBackend()
  const { h, closed, opened } = await mountSection(be)
  try {
    // 「打开回收站」是 mopsAction primary 的按钮；按可见文案挑，别拿行内恢复/删除按钮。
    const btn = h.findAll(n => n.type === 'button' && /打开回收站|Open trash/.test(h.textOf(n)))[0]
    assert.ok(btn, '必须有打开回收站按钮')
    h.click(btn)
    await new Promise(r => setTimeout(r, 10))
    assert.equal(closed.length, 1, '必须先离开设置面板')
    assert.equal(opened.length, 1, '必须派发一次 open 事件')
    assert.deepEqual(opened[0], { trashOnly: true })
  } finally {
    h.dispose()
    h.__core.dispose()
  }
})
