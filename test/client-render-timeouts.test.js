/**
 * 0.39.3：读路径超时口径（client-cov 审计 P3-3）。
 *
 * 原先只有写路径走 fetchWithTimeout；后端挂起时列表/搜索/详情/回收站会永久
 * loading（搜索还没有重试入口）。这里用注入的短超时验证「挂起的读请求会被中止
 * 并按超时文案报错」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { waitFor } from './_timers.js'

const src = readSource()
const SID = 'session-11111111-2222-4333-8444-555566667777'
const PANEL_ID = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

/** 永不 resolve 的 fetch：模拟后端挂起（但保留 abort 语义）。 */
function hangingFetch() {
  const calls = []
  const fetch = (url, init) => {
    calls.push({ url, init })
    return new Promise((resolve, reject) => {
      const signal = init && init.signal
      if (signal) signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })
  }
  return { calls, fetch }
}

test('列表读超时：/messages 挂起 → 超时错误态 + 重试按钮（不再永久 loading）', async () => {
  const be = hangingFetch()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    assert.equal(typeof h.api.__test.setReadTimeoutForTests, 'function', '必须有超时注入面')
    h.api.__test.setReadTimeoutForTests(40)
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '超时会话' } }))
    await h.settle() // 先让 effect 发出请求（超时计时从这一刻才开始）
    // 等「错误态 + 重试入口」这个可观测不变量（注入 40ms 超时），不 sleep 固定 120ms：
    // 慢机上 40ms 定时器晚触发会让固定等待假红。
    const errored = await waitFor(async () => {
      await h.settle()
      return (
        /超时|timed out|timeout|读取|失败/i.test(h.text()) &&
        h.findAll(n => n.type === 'button' && /重试|Retry/i.test(h.textOf(n))).length > 0
      )
    })
    assert.ok(errored, '挂起的读请求必须在有限时间内报错并给出重试入口，实际: ' + h.text().slice(0, 120))
    assert.ok(h.findAll(n => n.type === 'button' && /重试|Retry/i.test(h.textOf(n)))[0], '必须有重试入口')
    assert.ok(be.calls[0].init && be.calls[0].init.signal, '/messages 请求必须带 abort signal')
  } finally {
    h.dispose()
  }
})

test('搜索读超时：/search 挂起 → 错误文案（不静默空结果）', async () => {
  const be = hangingFetch()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.api.__test.setReadTimeoutForTests(40)
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    // 先让列表读也超时（同一 fetch 桩），再输入搜索词触发 /search
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '超时会话' } }))
    await h.settle() // 先让 effect 发出请求（超时计时从这一刻才开始）
    await waitFor(async () => {
      await h.settle()
      return /超时|timed out|timeout|读取|失败/i.test(h.text())
    })
    const input = h.findAll(n => n.type === 'input' || n.type === 'textarea')[0]
    assert.ok(input, '必须有搜索输入框')
    input.props.onChange({ target: { value: '要找的内容' }, currentTarget: { value: '要找的内容' } })
    await h.settle()
    const searchSent = await waitFor(async () => {
      await h.settle()
      return be.calls.filter(c => c.url.includes('/api/message-ops/search')).length === 1
    })
    assert.ok(searchSent, '输入后必须在有限时间内发出 1 次 /search（200ms 防抖 + 40ms 超时）')
    await h.settle()
    const searchCalls = be.calls.filter(c => c.url.includes('/api/message-ops/search'))
    assert.equal(searchCalls.length, 1, '输入后只发一次 /search（200ms 防抖）')
    assert.ok(searchCalls[0].init && searchCalls[0].init.signal, '/search 也必须带 abort signal')
    assert.match(h.text(), /超时|timed out|搜索|失败/i, '搜索超时必须报错')
  } finally {
    h.dispose()
  }
})
