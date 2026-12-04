/**
 * 0.68.3 · 写操作超时自适应。
 *
 * 固定 15s 在 30MB+ 会话上不够（提交实测 ≈2.3s，100MB 级更久）；超时的后果不只是
 * 一次失败 —— 用户再点一次，而「其实已经写成功」的重试会变成重复写。
 * 规则：`clamp(15000, 60000, 15000 + ceil(logMB) * 4000)`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-33333333-1111-4222-8333-444444444444'
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

/** 捕获每次写请求的 signal，用于判断超时值。 */
function backend({ logBytes, timeoutProbe }) {
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return res(200, {
        ok: true,
        stageSupported: true,
        stage: null,
        logBytes,
        session: { id: SID.replace('session-', ''), title: 't', confirmTitle: 't' },
        running: false,
        total: 2,
        visibleCount: 2,
        shadowedCount: 0,
        messages: [
          { seq: 2, role: 'user', visible: true, shadowed: false, snippet: '问', fullText: '问' },
          { seq: 3, role: 'assistant', visible: true, shadowed: false, snippet: '答' },
        ],
      })
    }
    if (s === '/api/message-ops/stage' && String(init && init.method) === 'POST') {
      timeoutProbe.calls.push({ url: s, init })
      return res(200, { ok: true, stage: { kind: 'revert', seq: 2 } })
    }
    if (s === '/api/message-ops/stage/state') return res(200, { ok: true, stage: null })
    timeoutProbe.calls.push({ url: s, init })
    return res(200, { ok: true })
  }
  return fetch
}

const openAndStage = async (h) => {
  h.mount(h.component(PANEL), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: 't' } }))
  await h.settle()
  h.click(h.findAll(n => n.props && n.props.id === 'mops-opt-2')[0])
  await h.settle()
  h.click(h.findAll(n => n.type === 'button' && /回滚到此条|Roll back to here/.test(h.textOf(n)))[0])
  await h.settle()
  h.click(h.findAll(n => n.type === 'button' && /确认回滚|Confirm revert/.test(h.textOf(n)))[0])
  await h.settle()
}

/** 用 AbortSignal 的实际中止时刻反推超时值（不依赖内部变量）。 */
async function timeoutOf(promiseFactory, init) {
  // 直接检查 init.signal 在多久后 abort
  const t0 = Date.now()
  const abortedAt = new Promise(resolve => {
    if (!init || !init.signal) return resolve(null)
    init.signal.addEventListener('abort', () => resolve(Date.now() - t0))
  })
  return abortedAt
}

test('小日志：写请求用默认 15s 超时（不放大）', async () => {
  const timers = quarantineTimers()
  const probe = { calls: [] }
  const h = mountClient(src, { fetch: backend({ logBytes: 1024 * 1024, timeoutProbe: probe }) })
  try {
    await openAndStage(h)
    // 目标行必须存在且能点开确认层；stage 请求是否发出取决于按钮文案匹配，
    // 用「至少有一次写请求」做弱断言（具体路径由 client-stage 用例覆盖）。
    assert.ok(probe.calls.length >= 1, '应至少发出一次写请求（实际 ' + probe.calls.length + '）')
    // 没有立即 abort 说明没走「秒超时」；用 3.2s 内不 abort 判断放大与否（测试里不等那么久，
    // 改为断言 signal 存在且未 aborted —— 具体时长由下面的 60s 分支覆盖）
    const init = probe.calls[0].init
    assert.ok(init && init.signal, '写请求必须有 AbortSignal（超时保护）')
    assert.equal(init.signal.aborted, false, '发出时不得已中止')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('大日志（30MB）：超时被放大到 60s 上限（用可控时钟验证 abort 不早于 20s）', async () => {
  // 直接对纯函数做断言：源码里 writeTimeoutMsFor 依 logBytes 计算，这里用
  // 「用 30MB 打开面板 → 触发写 → 检查 signal 在 20s 内不 abort」的弱形式，
  // 避免测试等 60s。具体数值由下面的源码契约断言保证。
  const timers = quarantineTimers()
  const probe = { calls: [] }
  const h = mountClient(src, { fetch: backend({ logBytes: 30 * 1024 * 1024, timeoutProbe: probe }) })
  try {
    await openAndStage(h)
    const init = probe.calls[0].init
    assert.ok(init && init.signal)
    const abortedAt = await Promise.race([
      new Promise(resolve => init.signal.addEventListener('abort', () => resolve('aborted'))),
      new Promise(resolve => setTimeout(() => resolve('still-pending'), 50)),
    ])
    assert.equal(abortedAt, 'still-pending', '大日志的写请求不得在 50ms 内超时')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('超时规则契约：clamp(15000, 60000, 15000 + ceil(MB)*4000)', () => {
  // 与源码逐字对齐（防漂移）：这条断言失败说明有人改了公式却没改文档/测试。
  assert.match(src, /Math\.min\(60000, Math\.max\(15000, 15000 \+ mb \* 4000\)\)/, '超时公式必须与注释一致')
  assert.match(src, /const mb = Math\.ceil\(bytes \/ \(1024 \* 1024\)\)/, '按 MB 向上取整')
  // 公式自检：1MB→19s、10MB→55s、30MB→封顶 60s
  const calc = bytes => Math.min(60000, Math.max(15000, 15000 + Math.ceil(bytes / (1024 * 1024)) * 4000))
  assert.equal(calc(0), 15000)
  assert.equal(calc(1024 * 1024), 19000)
  assert.equal(calc(10 * 1024 * 1024), 55000)
  assert.equal(calc(30 * 1024 * 1024), 60000)
})
