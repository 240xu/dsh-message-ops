/**
 * 0.80.9 · 长会话面板缓存/派生回归（真执行）。
 *
 *   · loadPanelText 的 400 条上限必须按 LRU 淘汰：命中刷新使用序，写满后
 *     被淘汰的是最久未用的那条，而不是刚命中的那条；
 *   · applyStageToRows 的 stage 叠加/撤销语义保持不变（无 stage 不复制、不污染）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { captureTimers } from './_timers.js'

const src = readSource()
const SID = 'session-77777777-aaaa-4bbb-8ccc-aaaaaaaaaaaa'

test('loadPanelText：命中刷新 LRU 顺序，写满 400 后淘汰最久未用而非刚命中', async () => {
  const clock = captureTimers({ minDelay: 100, maxDelay: 200 })
  const textCalls = []
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/text')) {
      const seq = new URL(s, 'http://x').searchParams.get('seq')
      textCalls.push(Number(seq))
      return { ok: true, status: 200, json: async () => ({ ok: true, seq: Number(seq), text: 'full-' + seq }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const h = mountClient(src, { fetch })
  try {
    const { loadPanelText } = h.api.__test
    // 填满 400 条缓存（key 0..399）。
    for (let i = 0; i < 400; i++) {
      const p = loadPanelText(SID, i)
      await clock.flush()
      assert.equal(await p, 'full-' + i)
    }
    assert.equal(textCalls.length, 400)
    // 命中 0 号（不应发请求，且应把它移到最新）。
    const hit = await loadPanelText(SID, 0)
    assert.equal(hit, 'full-0')
    assert.equal(textCalls.length, 400, '缓存命中不得发请求')
    // 写入第 401 条：此时最久未用的是 1 号，不是刚命中的 0 号。
    const p401 = loadPanelText(SID, 400)
    await clock.flush()
    assert.equal(await p401, 'full-400')
    assert.equal(textCalls.length, 401)
    const again0 = loadPanelText(SID, 0)
    await clock.flush()
    assert.equal(await again0, 'full-0')
    assert.equal(textCalls.length, 401, '刚命中的 0 号不得被淘汰')
    const p1 = loadPanelText(SID, 1)
    await clock.flush()
    assert.equal(await p1, 'full-1')
    assert.equal(textCalls.length, 402, '最久未用的 1 号应被淘汰并重新拉取')
  } finally {
    h.dispose()
    clock.restore()
  }
})

test('applyStageToRows：无 stage 且无本地叠加时返回原数组引用；叠加后撤销恢复原字段', () => {
  const fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })
  const h = mountClient(src, { fetch })
  try {
    const { applyStageToRows } = h.api.__test
    const rows = [
      { seq: 1, role: 'user', visible: true, shadowed: false },
      { seq: 2, role: 'assistant', visible: true, shadowed: false },
    ]
    assert.equal(applyStageToRows(rows, null), rows, '无 stage 不得复制行表')
    const staged = applyStageToRows(rows, { kind: 'revert', seq: 2 })
    assert.notEqual(staged, rows, '有 stage 必须返回新数组')
    assert.equal(rows[1].staged, undefined, '不得污染缓存行对象')
    assert.equal(staged[1].staged, true)
    assert.equal(staged[1].shadowed, true)
    const restored = applyStageToRows(staged, null)
    assert.equal(restored[1].staged, undefined)
    assert.equal(restored[1].shadowed, false)
    assert.equal(restored[1].visible, true)
  } finally {
    h.dispose()
  }
})
