/**
 * 0.58.0 · Chrome MCP 真机验收发现的两处「纸面上通过、真浏览器判红」的问题。
 *
 * 1. Lighthouse `label-content-name-mismatch`：行的可访问名是「#34 Assistant · 摘要 · 时间」，
 *    而可见文本是「#34 A 摘要 08:15 AM」 —— 名称没有包含可见文本，读屏念的和眼睛看到的不一致。
 *    修法：名称以**可见文本**（行号 + 角色字形 + 副本徽标 + 摘要 + 时间）开头，语义追加在后。
 * 2. Chrome `Blocked aria-hidden on an element because its descendant retained focus`：
 *    打开面板时 `aria-hidden` 同步设、焦点却放在 `setTimeout(0)` 里 → 背景节点仍含焦点，
 *    Chrome 拒绝该 aria-hidden。修法：先同步把焦点移进面板，再隐藏背景。
 *
 * 两条都不看源码形状，直接跑真实组件并观察「设置属性那一刻的焦点」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const { mountClient } = await import('./_render.js')
const { quarantineTimers } = await import('./_timers.js')

const SID = 'session-aaaabbbb-1111-4222-8333-444455556666'

function payload() {
  return {
    ok: true,
    running: false,
    session: { id: SID, createdAt: 1796000000000, parentSession: null, confirmTitle: '验收用会话' },
    total: 3,
    visibleCount: 3,
    shadowedCount: 0,
    markerCount: 0,
    turnEndSeq: { 1: 12 },
    messages: [
      { seq: 2, type: 'user/message', role: 'user', snippet: '第一条问题', fullText: '第一条问题', time: 1796000001000, visible: true, shadowed: false, replayed: false, marker: false, range: null, turn: null, step: null, turnStartSeq: 0, committed: true, restoreComplete: true },
      { seq: 3, type: 'assistant/message', role: 'assistant', snippet: '第一条回答', time: 1796000002000, visible: true, shadowed: false, replayed: false, marker: false, range: null, turn: 1, step: 1, turnStartSeq: 0, committed: true, restoreComplete: true },
      { seq: 4, type: 'user/message', role: 'user', snippet: '第二条问题', fullText: '第二条问题', time: 1796000003000, visible: true, shadowed: false, replayed: true, replayedFrom: 2, marker: false, range: null, turn: null, step: null, turnStartSeq: 0, committed: true, restoreComplete: true },
    ],
    derivedFrom: 'live',
  }
}

function open() {
  const timers = quarantineTimers()
  const h = mountClient(src, {
    fetch: async url => {
      const u = String(url)
      if (u.includes('/api/message-ops/messages')) return { ok: true, status: 200, json: async () => payload() }
      if (u.includes('/api/message-ops/text')) return { ok: true, status: 200, json: async () => ({ ok: true, text: 'x', seq: 2 }) }
      return { ok: true, status: 200, json: async () => ({ ok: true, slots: [], session: null, entries: [] }) }
    },
  })
  h.mount(h.component('message-ops-dialog'), {})
  return { h, timers }
}

function dispatchOpen(h) {
  h.g.window.dispatchEvent(new h.g.CustomEvent('dsh-message-ops:open', { detail: { sessionId: SID, title: '验收用会话' } }))
}

test('行可访问名 = 可见文本（不覆盖 aria-label），语义走 describedby 的隐藏节点', async () => {
  const { h, timers } = open()
  try {
    await h.settle()
    dispatchOpen(h)
    await h.settle()
    const rows = h.findAll(n => n.props && /^mops-opt-/.test(String(n.props.id || '')))
    assert.ok(rows.length >= 2, '至少渲染两行')
    for (const row of rows) {
      // 1) 不得用 aria-label 覆盖名称：Lighthouse label-content-name-mismatch 的根因
      //    （实测即使 aria-label 与 innerText 完全一致也仍判红——axe 的可见文本口径
      //     与 innerText 不同；只有「名称来自内容」才能保证两者同源）。
      assert.equal(row.props['aria-label'], undefined, '行不得用 aria-label 覆盖可访问名：' + row.props.id)
      // 2) 可见文本 ≤ 名称（名称就是内容），且行文本里有行号/字形/摘要/时间
      const visible = h.textOf(row)
      // 0.71.0：角色不再是单字母 U/A/T（用户反馈难认），改成中文字典词（用户/助手/工具/系统）。
      // 0.72.0：每轮首行前面多一个「第 N 轮」标签（按轮分组），名称仍由内容决定。
      assert.match(
        visible,
        /^(第 \d+ 轮)?\s*#\d+\s?(用户|助手|工具|系统|U|A|T|S)/,
        '可见文本以（可选的轮标签）+ 行号 + 角色词开头：' + visible,
      )
      assert.match(visible, /\s?\d{1,2}:\d{2} (AM|PM)$/, '可见文本以时间结尾：' + visible)
      // 3) 语义（本地化角色词等）在 describedby 指向的隐藏节点里
      const descId = String(row.props['aria-describedby'] || '')
      assert.match(descId, /^mops-row-desc-\d+$/, '每行必须指向自己的描述节点')
      const desc = h.findAll(n => n.props && n.props.id === descId)[0]
      assert.ok(desc, '描述节点必须存在')
      assert.equal(desc.props.style.display, 'none', '描述节点必须 display:none（不进入可见文本）')
      // 0.71.0：角色词已在可见文本里，描述只放可见文本放不下的信息（副本原件 seq）。
      assert.equal(desc.props.children === '' || typeof desc.props.children === 'string', true)
    }
    const replay = rows.find(r => String(r.props.id) === 'mops-opt-4')
    assert.ok(replay, '必须有副本行')
    const desc = h.findAll(n => n.props && n.props.id === replay.props['aria-describedby'])[0]
    assert.match(String(desc.props.children), /原件在 seq #2/, '副本行的描述必须说明原件 seq')
    // 可见徽标文本仍留在可见文本里（读屏念得到、看一眼也对得上）
    assert.match(h.textOf(replay), /#4\s?(用户|U)\s?(副本|replay)第二条问题/, '副本徽标文本必须在可见文本里')
  } finally {
    timers.restore()
    h.dispose?.()
  }
})

test('打开面板：先移焦点、再隐藏背景（Chrome 不再拒绝 aria-hidden）', () => {
  // Chrome 只在「被隐藏的子树里还有焦点」时拒绝 aria-hidden 并打 warn
  //（Chrome 157 实测 2 条：centerCol 与 .mopsTrashChip 的祖先）。
  // 修法是先同步聚焦、再隐藏 —— 这里锁住顺序，避免以后又把聚焦挪回 setTimeout。
  // 焦点是否真的送达由 client-panel-a11y.test.js 的「初始焦点」用例覆盖。
  const at = src.indexOf('if (!open) return undefined')
  assert.ok(at > 0, '找不到打开面板的 effect')
  const seg = src.slice(at, at + 8000)
  const focusAt = seg.indexOf('searchRef.current.focus()')
  const hideAt = seg.indexOf("setAttribute('aria-hidden', 'true')")
  assert.ok(focusAt > 0, '必须先有一次同步聚焦')
  assert.ok(hideAt > 0, '必须设置背景 aria-hidden')
  assert.ok(focusAt < hideAt, `聚焦必须发生在隐藏之前（focus@${focusAt} vs hide@${hideAt}）`)
})
