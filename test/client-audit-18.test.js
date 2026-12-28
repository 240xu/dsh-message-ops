/**
 * 0.80.18 · 客户端并发/回撤审计（same-flight 新鲜度、内部回退合并、恢复后过期覆盖）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-1a1a0000-1111-4222-8333-444455556666'
const DOCK = 'message-ops-revert-dock'
const CHANGED_EVENT = 'dsh-message-ops:changed'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const deferred = () => {
  let resolve, reject
  const promise = new Promise((r, j) => { resolve = r; reject = j })
  return { promise, resolve, reject }
}
const tick = () => new Promise(r => setTimeout(r, 0))
const internalsOf = h => {
  const loadPanelText = h.api.__test && h.api.__test.loadPanelText
  assert.equal(typeof loadPanelText, 'function')
  return loadPanelText.__internals
}

const markerMessages = (preview, markers = true) => {
  const messages = [{ seq: 10, role: 'user', visible: true, shadowed: false, snippet: '问题' }]
  if (markers) {
    messages.push(
      { seq: 11, role: 'user', visible: false, shadowed: true, snippet: '旧' },
      {
        seq: 20,
        role: 'system',
        marker: true,
        sourceKind: 'host',
        restoreComplete: false,
        committed: false,
        superseded: false,
        shadowed: false,
        visible: true,
        range: { startSeq: 10, endSeq: 19 },
        pendingTurns: [{ upTo: 15, count: 1, preview }],
        snippet: '[消息回滚]',
      },
    )
  }
  return messages
}
const markerPayload = (preview, markers = true) => {
  const messages = markerMessages(preview, markers)
  return okRes({ session: { id: SID }, running: false, total: messages.length, cursor: 20, messages })
}
const restoreButtons = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdRestore')
const headOf = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdHead')[0]

test('invalidateMessagesMemo 后的同 key 读取不得加入失效前的在途请求', async () => {
  const timers = quarantineTimers()
  const gateOld = deferred()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return markerPayload('第一轮')
      if (calls === 2) return gateOld.promise
      return markerPayload('第三轮')
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    h.mount(h.component(DOCK), { sessionId: SID })
    await h.settle()
    assert.match(h.text(), /第一轮/)
    // 旧读请求在途（增量），尚未返回。
    const oldLoad = internals.loadPanelMessages(SID, 'full')
    await tick()
    assert.equal(calls, 2, '前置：旧读已在途')
    // CHANGED 路径会先 invalidateMessagesMemo() 再取数：不得复用旧在途 promise。
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID, kind: 'restore' } }))
    await h.settle()
    assert.equal(calls, 3, 'invalidate 之后必须发出新的新鲜请求')
    assert.match(h.text(), /第三轮/, '贴条必须显示新请求结果')
    gateOld.resolve(markerPayload('第二旧'))
    await h.settle()
    assert.ok((await oldLoad).stale === true, '失效前在途请求必须 stale')
    assert.match(h.text(), /第三轮/, '失效前响应不得覆盖新结果')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('增量失败回退全量期间，新调用方合并到同一恢复请求且原调用方不 stale', async () => {
  const timers = quarantineTimers()
  const gateInc = deferred()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return markerPayload('初始')
      if (calls === 2) return gateInc.promise
      return gate.promise
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    await internals.loadPanelMessages(SID, 'full')
    const p1 = internals.loadPanelMessages(SID, 'full')
    const p2 = internals.loadPanelMessages(SID, 'full')
    await tick()
    assert.equal(calls, 2, '前置：同 key 增量合并')
    gateInc.resolve(res(400, { ok: false, error: 'invalid since' }))
    await tick()
    assert.equal(calls, 3, '前置：400 后恢复全量已发出')
    const p3 = internals.loadPanelMessages(SID, 'full')
    await tick()
    assert.equal(calls, 3, '恢复全量期间的新调用方必须合并，不得再发请求')
    const freshRows = markerMessages('恢复后')
    gate.resolve(okRes({ session: { id: SID }, running: false, full: true, total: freshRows.length, cursor: 20, messages: freshRows }))
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    assert.ok(!r1.stale && !r2.stale && !r3.stale, '合并的所有调用方都必须拿到非 stale 结果')
    assert.equal(r3.rows.length, freshRows.length)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('恢复成功后的直读晚到：期间发生新写后不得覆盖新 markers', async () => {
  const timers = quarantineTimers()
  const gateRestoreRead = deferred()
  let calls = 0
  const fetch = async (url, init) => {
    const s = String(url)
    if (s === '/api/message-ops/restore') {
      return okRes({ restoredCount: 1, skipped: 0 })
    }
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return markerPayload('第一轮')
      if (calls === 2) return gateRestoreRead.promise
      return markerPayload('第三轮')
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    h.mount(h.component(DOCK), { sessionId: SID })
    await h.settle()
    h.click(headOf(h))
    await h.settle()
    h.click(restoreButtons(h)[0])
    await tick()
    await h.settle()
    assert.equal(calls, 2, '前置：恢复成功后的重读已发出')
    // 期间发生第二次写：代际递增并重拉，新结果先落地。
    internals.dropPanelMessages(SID, 'full')
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID, kind: 'restore' } }))
    await h.settle()
    assert.equal(calls, 3, '前置：新写后的刷新已发出并返回')
    assert.match(h.text(), /第三轮/)
    // 恢复路径的旧直读晚到：不得把整个行表覆盖回旧 markers。
    gateRestoreRead.resolve(markerPayload('第二旧'))
    await h.settle()
    assert.match(h.text(), /第三轮/, '过期直读不得覆盖新 markers')
    assert.doesNotMatch(h.text(), /第二旧/)
  } finally {
    h.dispose()
    timers.restore()
  }
})
