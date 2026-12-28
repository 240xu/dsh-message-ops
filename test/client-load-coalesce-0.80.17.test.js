/**
 * 0.80.17：同 key、同代际的在途 /messages 读取合并。
 *
 * 回归背景：回撤后 RevertDock 与注入器（80-inject）几乎同时以 view=full 重拉
 * loadPanelMessages；旧实现第二个请求递增 latestReq 把第一个判 stale，RevertDock
 * 检查 stale===true 后直接放弃 → 服务端 marker 已写入但贴条不出现。
 * 合并后两路共享同一请求与结果，都得到非 stale 数据。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-0c0c0000-1111-4222-8333-444455556666'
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

function basePayload() {
  return okRes({
    session: { id: SID, title: '会话' },
    running: false,
    total: 1,
    cursor: 10,
    messages: [{ seq: 10, role: 'user', visible: true, shadowed: false, snippet: '问题' }],
  })
}
function markerPayload() {
  const messages = [
    { seq: 10, role: 'user', visible: true, shadowed: false, snippet: '问题' },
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
      pendingTurns: [{ upTo: 15, count: 1, preview: '第一轮' }],
      snippet: '[消息回滚]',
    },
  ]
  return okRes({ session: { id: SID }, running: false, full: true, total: messages.length, cursor: 20, messages })
}

test('贴条与注入器并发重拉同 key full：合并为一次请求，贴条拿到非 stale 结果并渲染', async () => {
  const timers = quarantineTimers()
  const gate = deferred()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return basePayload()
      return gate.promise
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    h.mount(h.component(DOCK), { sessionId: SID })
    await h.settle()
    assert.equal(calls, 1, '前置：贴条首拉完成')
    assert.equal(h.tree(), null, '无 marker 时不渲染贴条')

    // 回撤落盘：CHANGED 触发贴条重拉；几乎同时注入器也重拉同 key full。
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID, kind: 'revert' } }))
    await tick()
    const injectorLoad = internals.loadPanelMessages(SID, 'full')
    await tick()
    assert.equal(calls, 2, '同 key 同代际并发读取必须合并为一次网络请求')
    gate.resolve(markerPayload())
    const injected = await injectorLoad
    await h.settle()
    assert.ok(!injected.stale, '合并后的结果对注入器必须是非 stale')
    assert.match(h.text(), /1 轮待恢复/, '贴条必须渲染服务端 marker（不得因并发被 stale 丢弃）')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('写代际变化后的同 key 读取不合并：旧请求 stale、新请求独立发出', async () => {
  const timers = quarantineTimers()
  const gate1 = deferred()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      if (calls === 1) return basePayload()
      if (calls === 2) return gate1.promise
      return markerPayload()
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const internals = internalsOf(h)
    await internals.loadPanelMessages(SID, 'full')
    const p1 = internals.loadPanelMessages(SID, 'full') // since 增量，挂起
    await tick()
    assert.equal(calls, 2)
    internals.dropPanelMessages(SID, 'full') // 写代际 + 清缓存
    const p2 = internals.loadPanelMessages(SID, 'full')
    await tick()
    assert.equal(calls, 3, '代际变化后必须发出独立新请求')
    const r2 = await p2
    assert.ok(!r2.stale)
    gate1.resolve(basePayload())
    const r1 = await p1
    assert.equal(r1.stale, true, '旧代际请求仍必须 stale')
  } finally {
    h.dispose()
    timers.restore()
  }
})
