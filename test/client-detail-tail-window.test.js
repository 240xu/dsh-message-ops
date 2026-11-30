/**
 * 0.55.0：面板详情「来自只读尾窗」的提示。
 *
 * 0.54.0 的 `/text` 尾窗让超大会话里的消息也能取到全文（200 + partial），但那只
 * 保证「这条消息在窗口内」—— 会话上下文并不完整。旧界面把全文当成完整原文展示，
 * 用户会以为上下文都在。现在详情区显式标注来源。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'

const src = readSource()
const SID = 'session-61616161-1111-4222-8333-444455556666'
const PANEL_ID = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const MSG = {
  seq: 46467,
  type: 'user/message',
  role: 'user',
  id: 'u1',
  marker: false,
  snippet: '尾窗里的问题',
  time: 1790000000000,
  turn: 1,
  step: 1,
  turnStartSeq: 46466,
  visible: true,
  shadowed: false,
}

function backend({ textPartial }) {
  const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
  return url => {
    const u = String(url)
    if (u.includes('/api/message-ops/text')) {
      return res(
        200,
        textPartial
          ? { ok: true, seq: MSG.seq, text: '尾窗里的完整问题原文', partial: true, partialFromSeq: 45809 }
          : { ok: true, seq: MSG.seq, text: '尾窗里的完整问题原文' },
      )
    }
    if (u.includes('/api/message-ops/messages')) {
      return res(200, { ok: true, running: false, session: { id: SID }, messages: [MSG] })
    }
    return res(200, { ok: true })
  }
}

async function openAndPick(h) {
  h.mount(h.component(PANEL_ID), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '大会话' } }))
  await h.settle()
  await new Promise(r => setTimeout(r, 80))
  await h.settle()
  const row = h.findAll(n => n.props && n.props.id === 'mops-opt-' + MSG.seq)[0]
  assert.ok(row, '面板必须渲染该行')
  h.click(row)
  // /text 有 120ms 尾随防抖：等「详情正文已落地」这个可观测不变量（不赌固定墙钟）。
  for (let i = 0; i < 80; i += 1) {
    await new Promise(r => setTimeout(r, 25))
    await h.settle()
    const pre = h.findAll(n => String((n.props && n.props.className) || '') === 'mopsDetailText')[0]
    const text = pre && JSON.stringify(pre)
    if (text && text.includes('尾窗里的完整问题原文')) return
  }
  assert.fail('详情正文未在超时前落地：' + JSON.stringify(h.fetchCalls.map(c => c.url)))
}

const notes = h => h.findAll(n => String((n.props && n.props.className) || '') === 'mopsDetailNote')

test('详情来自只读尾窗 → 显示来源提示', async () => {
  const h = mountClient(src, { fetch: backend({ textPartial: true }) })
  try {
    await openAndPick(h)
    const all = notes(h).map(n => JSON.stringify(n)).join('\n')
    assert.match(all, /只读尾窗/, '必须出现「只读尾窗」提示')
  } finally {
    h.dispose()
  }
})

test('普通会话取全文 → 不出现尾窗提示（不能把正常路径也说成受限）', async () => {
  const h = mountClient(src, { fetch: backend({ textPartial: false }) })
  try {
    await openAndPick(h)
    const all = notes(h).map(n => JSON.stringify(n)).join('\n')
    assert.doesNotMatch(all, /只读尾窗/, '普通会话不得出现尾窗提示')
  } finally {
    h.dispose()
  }
})

test('源码契约：partial 标记通过旁路元数据传递，不改 loadPanelText 返回类型', () => {
  assert.match(src, /panelTextMetaOf/, '必须有旁路元数据读取口')
  assert.match(src, /if \(r\.data\.partial === true\)/, '取数时必须记录 partial 元数据')
  // 分叉要求纯文本：loadPanelText 的返回值语义不能被破坏
  assert.doesNotMatch(src, /return \{[^}]*text[^}]*partial/, '不得把 loadPanelText 返回值改成对象（分叉依赖纯文本）')
})
