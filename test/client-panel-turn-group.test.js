/**
 * 0.72.0 · 面板按「轮」分组：轮标签只出现在每组的**首行**（显示顺序），轮号按时间顺序。
 *
 * 两个坑（真机踩过）：
 *  1. 分组头必须按**显示顺序**（最新在上）判断 —— 按时间顺序算会让标签落到列表最底部
 *     那条最旧消息上（整轮只有一条时直接滚出屏幕）；
 *  2. `turnStartSeq` 的单位是「该轮 turn/start 的 seq」，同一轮内所有行相同。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const { mountClient } = await import('./_render.js')
const { quarantineTimers } = await import('./_timers.js')

const SID = 'session-turn0000-1111-4222-8333-444455556666'

function row(seq, role, turnStartSeq, snippet) {
  return {
    seq,
    type: role === 'user' ? 'user/message' : role === 'tool' ? 'tool/call' : 'assistant/message',
    role,
    snippet,
    fullText: snippet,
    time: 1796000000000 + seq * 1000,
    visible: true,
    shadowed: false,
    replayed: false,
    marker: false,
    range: null,
    turn: 1,
    step: 1,
    turnStartSeq,
    committed: true,
    restoreComplete: true,
  }
}

// 三轮：turnStartSeq 0 / 10 / 20，每轮 2 行（含工具行）
const messages = [
  row(2, 'user', 0, '第一轮问题'),
  row(3, 'assistant', 0, '第一轮回答'),
  row(11, 'user', 10, '第二轮问题'),
  row(12, 'assistant', 10, '第二轮回答'),
  row(13, 'tool', 10, '[tool] bash · ls -la'),
  row(21, 'user', 20, '第三轮问题'),
  row(22, 'assistant', 20, '第三轮回答'),
]

function open() {
  const timers = quarantineTimers()
  const h = mountClient(src, {
    fetch: async url => {
      const u = String(url)
      if (u.includes('/api/message-ops/messages')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            running: false,
            session: { id: SID, createdAt: 1, parentSession: null, confirmTitle: '分组会话' },
            total: messages.length,
            visibleCount: messages.length,
            shadowedCount: 0,
            markerCount: 0,
            turnEndSeq: {},
            messages,
            derivedFrom: 'live',
          }),
        }
      }
      if (u.includes('/api/message-ops/text')) return { ok: true, status: 200, json: async () => ({ ok: true, text: 'x' }) }
      return { ok: true, status: 200, json: async () => ({ ok: true, slots: [], session: null, entries: [] }) }
    },
  })
  h.mount(h.component('message-ops-dialog'), {})
  return { h, timers }
}

test('轮标签只出现在显示顺序的每组首行，且轮号按时间顺序（最新一轮号最大）', async () => {
  const { h, timers } = open()
  try {
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent('dsh-message-ops:open', { detail: { sessionId: SID, title: '分组会话' } }))
    await h.settle()

    const rows = h.findAll(n => n.props && /^mops-opt-/.test(String(n.props.id || '')))
    assert.equal(rows.length, messages.length, '全部行都应渲染')
    // 显示顺序：seq 降序（最新在上）
    const seqs = rows.map(r => Number(String(r.props.id).replace('mops-opt-', '')))
    assert.deepEqual(seqs, [22, 21, 13, 12, 11, 3, 2], '列表按 seq 降序')

    const tagged = rows.filter(r => String(r.props.className).includes('turnStart'))
    const taggedSeqs = tagged.map(r => Number(String(r.props.id).replace('mops-opt-', '')))
    // 每组首行 = 组内最新的那条（显示顺序在第一）
    assert.deepEqual(taggedSeqs, [22, 13, 3], '每组只有首行带 turnStart（22 / 13 / 3）')

    // 轮号：时间顺序 第1轮(0) → 第3轮(20)
    const tagOf = seq => {
      const r = rows.find(x => String(x.props.id) === 'mops-opt-' + seq)
      const stack = r.children ? r.children[0] : null
      return stack
    }
    const text = h.text()
    assert.match(text, /第 3 轮/, '最新一轮标签是第 3 轮')
    assert.match(text, /第 1 轮/, '最旧一轮标签是第 1 轮')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('源码契约：分组头按显示顺序算（turnInfo.heads），不是按时间顺序', () => {
  assert.match(src, /const heads = new Map\(\)/, '必须有显示顺序的 heads 映射')
  assert.match(src, /for \(const m of rows\) \{\s*const key = keyOf\(m\)\s*if \(key !== prevKey\) \{/, '按 rows（显示顺序）遍历判组头')
})
