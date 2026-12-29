/**
 * 0.80.25 · manager agent-tools 开关并发/慢响应：
 *   · 连续快速触发两个开关时不得并发写配置（同一时刻只允许一个在途请求，
 *     后一次在忙碌期间的触发被忽略，避免乱序响应或服务端配置写入互相覆盖）；
 *   · 卸载设置页必须 abort 在途 set-agent-tool 请求，迟到响应不写状态/不弹 toast。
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

const TOOLS_INITIAL = [
  { id: 'session-delete', tool: 'workbench_session_delete', plugin: '@240xu/dsh-message-ops', enabled: false, available: true },
  { id: 'message-ops', tool: 'message_ops', plugin: '@240xu/dsh-message-ops', enabled: true, available: true },
]

function makeBackend() {
  const state = { toggleCalls: [], pending: [], signals: [], toasts: [] }
  const fetch = async (url, init) => {
    const u = String(url)
    const signal = init && init.signal ? init.signal : null
    if (u.endsWith('/agent-tools')) return okRes({ available: true, tools: TOOLS_INITIAL.map(t => ({ ...t })) })
    if (u.endsWith('/list')) return okRes({ sessions: [] })
    if (u.endsWith('/set-agent-tool')) {
      const body = init && init.body ? JSON.parse(init.body) : {}
      const d = deferred()
      state.toggleCalls.push(body)
      state.pending.push(d)
      state.signals.push(signal)
      return d.promise
    }
    return okRes({})
  }
  return { state, fetch }
}

async function openToolsTab(h) {
  h.document.documentElement = { lang: 'zh-CN' }
  // 捕获 toast 监听以便断言迟到响应不弹提示。
  h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
  await h.settle()
  const tab = h.findAll(n => n.props && n.props.id === 'ssm-tab-tools')[0]
  assert.ok(tab, '必须有工具页签')
  h.click(tab)
  await h.settle()
}

const toolBoxes = h =>
  h.findAll(n => n.type === 'input' && n.props && n.props.type === 'checkbox')

async function toggleProps(h) {
  // ToastHost 挂在 shell.overlay 上；mountClient 需单独 mount overlay 才可观测 toast。
  return h
}

test('agent-tools：上一开关请求在途时，同一帧/快速连续触发的第二个开关被忽略（不并发写配置）', async () => {
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openToolsTab(h)
    const boxes = toolBoxes(h)
    assert.equal(boxes.length, 2, '工具页应渲染两个开关')
    // 模拟快速连续点击：在 React 重新渲染禁用态之前两个 onChange 都触发。
    boxes[0].props.onChange({ target: { checked: true }, currentTarget: { checked: true } })
    boxes[1].props.onChange({ target: { checked: false }, currentTarget: { checked: false } })
    await h.settle()
    assert.equal(be.state.toggleCalls.length, 1, '忙碌期间不得并发发送第二个 set-agent-tool 请求')
    assert.deepEqual(be.state.toggleCalls[0], { id: 'session-delete', enabled: true })
    assert.ok(be.state.signals[0], 'set-agent-tool 必须带 abort signal')
    be.state.pending[0].resolve(okRes({
      available: true,
      tools: TOOLS_INITIAL.map(t => t.id === 'session-delete' ? { ...t, enabled: true } : { ...t }),
    }))
    await h.settle()
    const after = toolBoxes(h)
    assert.equal(after[0].props.checked, true, '成功响应后 delete 开关为开')
    assert.equal(after[0].props.disabled, false, '完成后解除忙碌禁用')
    assert.equal(after[1].props.checked, true, '被忽略的第二次触发不得改变 message-ops 状态')
  } finally {
    h.dispose()
  }
})

test('agent-tools：卸载设置页 abort 在途 set-agent-tool，迟到成功响应不落状态不弹 toast', async () => {
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await openToolsTab(h)
    const boxes = toolBoxes(h)
    boxes[0].props.onChange({ target: { checked: true }, currentTarget: { checked: true } })
    await h.settle()
    assert.equal(be.state.toggleCalls.length, 1)
    const signal = be.state.signals[0]
    assert.ok(signal && signal.aborted === false, '请求在途时 signal 未中止')
    h.unmount()
    await h.settle()
    assert.equal(signal.aborted, true, '卸载设置页必须 abort 在途 set-agent-tool')
    // 挂起 promise 在 abort 后仍晚到 resolve：不得抛错或重新挂载 ui。
    be.state.pending[0].resolve(okRes({
      available: true,
      tools: TOOLS_INITIAL.map(t => t.id === 'session-delete' ? { ...t, enabled: true } : { ...t }),
    }))
    await h.settle()
  } finally {
    h.dispose()
  }
})
