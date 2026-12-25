/**
 * 0.80.2（P2-4 可选）：rehydrate 的两个残留缺陷。
 *   1. steering 块与 user 块都要能重挂编辑区（旧选择器只看 user）；
 *   2. ensureAssign 打上 data-mops-seq 后立即 rehydrate，不必等下一次 scan。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { El, installDom, loadPlugin } from './_dom.js'
import { readSource } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()

function makeBlock(g, kind, seq, withSeq, id = 'X') {
  const block = new El('div')
  block.className = 'EvIC1a_flowItem'
  block.setAttribute('data-chat-flow-kind', kind)
  block.setAttribute('data-chat-node-key', '13:input-message' + id)
  if (withSeq) block.setAttribute('data-mops-seq', String(seq))
  const row = new El('div')
  row.className = 'Sixlwa_userRow'
  const stack = new El('div')
  stack.className = 'Sixlwa_userStack'
  const actions = new El('div')
  actions.className = 'xzv4MW_actions'
  row.appendChild(stack)
  row.appendChild(actions)
  block.appendChild(row)
  g.document.body.appendChild(block)
  return { block, actions }
}

test('rehydrate：steering 块宿主重建后也按 seq 重挂编辑区', () => {
  const dom = installDom()
  const timers = quarantineTimers()
  try {
    const { __test } = loadPlugin(dom.g, src)
    const first = makeBlock(dom.g, 'steering', 12, true)
    __test.openInlineEdit(null, first.block, { seq: 12, fullText: '原文' }, 'session-abc', { rowState: () => null })
    assert.ok(first.block.querySelector('.mopsIeWrap'), '前提：编辑器已打开')
    first.block.remove()
    const fresh = makeBlock(dom.g, 'steering', 12, true)
    __test.rehydrateInlineEdit()
    assert.ok(fresh.block.querySelector('.mopsIeWrap'), 'steering 块重建后必须重挂编辑区')
    __test.closeInlineEdit()
  } finally {
    timers.restore()
    dom.restore()
  }
})

test('ensureAssign 打上 data-mops-seq 后立即 rehydrate：首次 scan 就挂回新块', async () => {
  const timers = quarantineTimers()
  const BARE = 'aaaaaaaa-1111-4222-8333-444455556666'
  const SID = 'session-' + BARE
  const payload = {
    running: false,
    session: { id: BARE, title: 't' },
    cursor: 10,
    messages: [
      {
        seq: 5,
        type: 'user/message',
        role: 'user',
        id: 'A',
        snippet: '消息A',
        fullText: '消息A',
        sourceKind: 'user',
        visible: true,
        shadowed: false,
        ownShadowed: false,
        editShadowed: false,
      },
    ],
  }
  const h = mountClient(src, {
    fetch: async url => {
      const s = String(url)
      if (s.startsWith('/api/message-ops/messages')) return { ok: true, status: 200, json: async () => ({ ok: true, ...payload }) }
      if (s.startsWith('/api/message-ops/stage/state')) return { ok: true, status: 200, json: async () => ({ ok: true, stage: null }) }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    },
  })
  try {
    h.mount(h.component('message-ops-revert-dock'), { sessionId: SID, useSessions: () => ({ byId: {} }) })
    await h.settle()
    const first = makeBlock(h.g, 'user', 5, true, 'A')
    h.api.__test.openInlineEdit(null, first.block, { seq: 5, fullText: '消息A' }, SID, { rowState: () => null })
    assert.ok(first.block.querySelector('.mopsIeWrap'), '前提：编辑区在旧块上打开')
    first.block.remove()
    const second = makeBlock(h.g, 'user', 5, false, 'A') // 宿主重建块：尚无 data-mops-seq
    h.g.window.dispatchEvent({ type: 'scroll' })
    const ok = await waitFor(
      () => second.block.getAttribute('data-mops-seq') === '5' && !!second.block.querySelector('.mopsIeWrap'),
    )
    await h.settle()
    assert.ok(ok, '首次 scan（ensureAssign 完成后）就必须挂回新块，不能等第二次 scan')
    h.api.__test.closeInlineEdit()
  } finally {
    h.dispose()
    timers.restore()
  }
})
