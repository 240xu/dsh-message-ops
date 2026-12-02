/**
 * 0.65.0 · 面板按**服务端回传的遮蔽集**打补丁，不再按 `seq >= picked.seq` 猜。
 *
 * 用户真机：点第 3 条回撤，界面却把第 1 条也标成已回滚。根因之一是客户端
 * 自己算遮蔽范围，与服务端规划（surface 节点集 / 头节点保护 / marker 跳过）
 * 不一致。本用例构造「服务端集合 ≠ 客户端猜测」的响应，锁住以服务端为准。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { captureTimers } from './_timers.js'

const src = readSource()
const BARE = '22222222-3333-4444-8555-777777777777'
const SID = 'session-' + BARE
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const row = (seq, role) => ({ seq, role, visible: true, shadowed: false, snippet: (role === 'user' ? '用户问题' : '助手回答') + seq, fullText: '全文' + seq })

test('服务端只遮蔽第 5 条时，面板不得把第 4 条（被点的行）也标成已回滚', async () => {
  const timers = captureTimers()
  const posts = []
  let messagesGets = 0
  const fetch = async (url, init) => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      messagesGets += 1
      return res(200, {
        ok: true,
        session: { id: BARE, title: '面板会话', confirmTitle: '面板会话' },
        running: false,
        total: 4,
        visibleCount: 4,
        shadowedCount: 0,
        messages: [row(2, 'user'), row(3, 'assistant'), row(4, 'user'), row(5, 'assistant')],
      })
    }
    if (s === '/api/message-ops/delete') {
      posts.push(JSON.parse(init.body))
      // 故意回一个**不等于** `seq >= 4` 的集合：只有 5。
      return res(200, { ok: true, mode: 'delete', seq: 4, shadowedCount: 1, shadowedSeqs: [5], eventSeq: 90, cursor: 90 })
    }
    return res(200, { ok: true })
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '面板会话' } }))
    await h.settle()

    const pick = h.findAll(n => n.props && n.props.id === 'mops-opt-4')[0]
    assert.ok(pick, '第 4 条必须渲染')
    h.click(pick)
    await h.settle()

    const danger = h.findAll(n => n.type === 'button' && /遮蔽此条|Hide this/.test(h.textOf(n)))[0]
    assert.ok(danger, '选中用户消息后应有删除按钮')
    h.click(danger)
    await h.settle()
    const confirm = h.findAll(n => n.type === 'button' && /确认遮蔽|Confirm hide/.test(h.textOf(n)))[0]
    assert.ok(confirm, '需要第二次确认')
    h.click(confirm)
    await h.settle()

    assert.equal(posts.length, 1, '只发一次删除请求')
    assert.match(h.text(), /用户问题4/, '被点的第 4 条不得被标成已回滚（服务端集合里没有它）')
    assert.doesNotMatch(h.text(), /助手回答5/, '第 5 条必须按服务端集合隐藏')

    // 0.65.0（快回撤）：已有精确遮蔽集时不再补一次整表重拉（旧实现 650ms 后必拉）。
    const getsBefore = messagesGets
    await timers.flush()
    assert.equal(messagesGets, getsBefore, '精确补丁后不得再发 /messages 全量重拉')
  } finally {
    h.dispose()
    timers.restore()
  }
})
