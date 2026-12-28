/**
 * 0.80.8 · RevertDock 残余竞态：
 *   · RESTORE_IN_FLIGHT 防重集合跨会话按 sessionId 隔离（A 在途不阻塞 B 同 seq/upTo）；
 *   · 旧请求失败晚到（新请求在途）不得显示错误横幅覆盖当前态；
 *   · 丢弃动作同一在途周期只发一次 POST（同步防重）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const DOCK_ID = 'message-ops-revert-dock'
const CHANGED_EVENT = 'dsh-message-ops:changed'
const SID_A = 'session-11111111-aaaa-4bbb-8ccc-aaaaaaaaaaaa'
const SID_B = 'session-22222222-aaaa-4bbb-8ccc-bbbbbbbbbbbb'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

function deferred() {
  let resolve, reject
  const promise = new Promise((res_, rej_) => { resolve = res_; reject = rej_ })
  return { promise, resolve, reject }
}

function marker(seq = 20) {
  return {
    seq,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: false,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    range: { startSeq: 10, endSeq: 19 },
    pendingTurns: [{ upTo: 15, count: 1, preview: '第一轮' }],
    snippet: '[消息回滚]',
  }
}

function messagesPayload(sid) {
  return okRes({
    session: { id: sid },
    running: false,
    messages: [
      { seq: 10, role: 'user', visible: true, shadowed: false, snippet: '问题' },
      ...[11, 12, 13, 14, 15, 16, 17, 18, 19].map(seq => ({
        seq,
        role: 'user',
        visible: false,
        shadowed: true,
        snippet: '旧' + seq,
      })),
      marker(20),
    ],
  })
}

const headOf = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdHead')[0]
const restoresOf = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdRestore')

test('RevertDock：会话 A 恢复在途时，会话 B 同 seq/upTo 恢复不得被模块级防重集合吞掉', async () => {
  const timers = quarantineTimers()
  const restoreCalls = []
  const releases = []
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      const sid = new URL(String(url), 'http://x').searchParams.get('sessionId') || ''
      return messagesPayload(sid)
    }
    if (String(url) === '/api/message-ops/restore') {
      const body = JSON.parse(init.body)
      restoreCalls.push(body)
      return new Promise(resolve => {
        releases.push(() => resolve(okRes({ restoredCount: 1, skipped: 0 })))
      })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID_A })
    await h.settle()
    h.click(headOf(h))
    await h.settle()
    h.click(restoresOf(h)[0])
    await new Promise(r => setTimeout(r, 0))
    assert.equal(restoreCalls.length, 1)
    assert.equal(restoreCalls[0].sessionId, SID_A)
    assert.equal(restoreCalls[0].seq, 20)
    assert.equal(restoreCalls[0].upToSeq, 15)

    // 切到会话 B（重新挂载根组件），A 的恢复仍挂起；B 同 seq/upTo 必须能发自己的请求。
    h.mount(h.component(DOCK_ID), { sessionId: SID_B })
    await h.settle()
    h.click(headOf(h))
    await h.settle()
    h.click(restoresOf(h)[0])
    await new Promise(r => setTimeout(r, 0))
    assert.equal(restoreCalls.length, 2, '跨会话同 seq/upTo 不得被 A 的在途集合阻塞')
    assert.equal(restoreCalls[1].sessionId, SID_B, 'B 的请求必须带 B 的 sessionId')
    assert.equal(restoreCalls[1].seq, 20)
    assert.equal(restoreCalls[1].upToSeq, 15)
    for (const release of releases) release()
    await new Promise(r => setTimeout(r, 0))
    await h.settle()
  } finally {
    for (const release of releases) {
      try { release() } catch { /* 已释放 */ }
    }
    h.dispose()
    timers.restore()
  }
})

test('RevertDock：旧请求失败晚到但新请求仍在途时不得显示错误横幅', async () => {
  const timers = quarantineTimers()
  const d2 = deferred()
  const d3 = deferred()
  let messageCalls = 0
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      messageCalls += 1
      if (messageCalls === 1) return messagesPayload(SID_A)
      if (messageCalls === 2) return d2.promise
      if (messageCalls === 3) return d3.promise
      return messagesPayload(SID_A)
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID_A })
    await h.settle()
    assert.ok(headOf(h), '首次加载成功应出现贴条')

    // 发起请求 2（挂起）再发起请求 3（挂起）
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID_A, kind: 'restore' } }))
    await new Promise(r => setTimeout(r, 0))
    // 0.80.17：同 key 同代际的并发读取会合并；模拟一次写代际变化（drop 缓存）
    // 让第二次 CHANGED 真正发出独立请求 3，以继续验证「旧请求 2 失败晚到」。
    const internals = h.api.__test.loadPanelText.__internals
    internals.dropPanelMessages(SID_A, 'full')
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID_A, kind: 'restore' } }))
    await new Promise(r => setTimeout(r, 0))
    assert.ok(messageCalls >= 3, '两次 CHANGED 都应触发新请求，实际: ' + messageCalls)

    // 请求 2 失败晚到：此时请求 3 仍在途，不应显示错误横幅。
    d2.resolve(res(500, { ok: false, error: 'stale 500' }))
    await new Promise(r => setTimeout(r, 0))
    await h.settle()
    assert.equal(
      h.findAll(n => n.props && n.props.role === 'alert').length,
      0,
      '旧请求失败不得在新请求在途时覆盖当前态',
    )

    // 请求 3 成功落地：仍无错误、贴条正常。
    d3.resolve(messagesPayload(SID_A))
    await new Promise(r => setTimeout(r, 0))
    await h.settle()
    assert.equal(h.findAll(n => n.props && n.props.role === 'alert').length, 0)
    assert.ok(headOf(h), '最新请求成功后贴条保持可见')
  } finally {
    h.dispose()
    timers.restore()
  }
})
