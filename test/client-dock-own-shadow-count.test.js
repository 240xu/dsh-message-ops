/**
 * 0.80.2 · 贴条标题 shadowCount 只统计 own（回滚/删除）遮蔽（审计 P2-6）。
 *
 * 旧实现按 `visible === false` 统计，会把编辑替换 / 宿主压缩行也算进「已回撤」。
 * 新实现按 `shadowKindOf(m) === 'revert'`：ownShadowed===true 或旧 payload 缺字段
 * 回退；显式 editShadowed / host（ownShadowed:false）不计。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-aaaaaaaa-1111-4222-8333-444455556666'
const DOCK_ID = 'message-ops-revert-dock'

const row = (seq, role, extra = {}) => ({
  seq,
  role,
  visible: true,
  shadowed: false,
  ownShadowed: false,
  editShadowed: false,
  snippet: '消息' + seq,
  fullText: '消息' + seq,
  ...extra,
})

test('贴条标题 shadowCount 只计 own 遮蔽：排除编辑替换与宿主压缩，旧 payload 兼容回退', async () => {
  const timers = quarantineTimers()
  const marker = {
    seq: 20,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: false,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    range: { startSeq: 2, endSeq: 9 },
    pendingTurns: [{ upTo: 6, count: 1, preview: '第 1 轮问题' }],
    snippet: '[消息回滚]',
  }
  const messages = [
    row(2, 'user', { visible: false, shadowed: true, ownShadowed: true, editShadowed: false }),
    row(3, 'assistant', { visible: false, shadowed: true, ownShadowed: false, editShadowed: true }),
    row(4, 'assistant', { visible: false, shadowed: true, ownShadowed: false, editShadowed: false }),
    // 旧 payload：没有 ownShadowed/editShadowed → 按 revert 兼容回退，计入 own
    (() => {
      const old = row(5, 'assistant', { visible: false, shadowed: true })
      delete old.ownShadowed
      delete old.editShadowed
      return old
    })(),
    row(6, 'user', { visible: true, shadowed: false }),
    marker,
  ]
  const fetchImpl = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          session: { id: SID },
          running: false,
          total: messages.length,
          visibleCount: 1,
          shadowedCount: 1,
          turnEndSeq: {},
          messages,
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  const h = mountClient(src, { fetch: fetchImpl })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID, useSessions: () => ({ byId: {} }) })
    await h.settle()
    assert.match(h.text(), /1 轮待恢复（共 2 条仍被回撤）/, '只计入 own 行（#2 own + #5 旧 payload），排除 edit #3 与 host #4')
    assert.doesNotMatch(h.text(), /共 4 条仍被回撤/, '不得把编辑/宿主压缩行算进已回撤')
  } finally {
    h.dispose()
    timers.restore()
  }
})
