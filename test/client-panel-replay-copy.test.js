/**
 * 0.50.0（replayed UI）：面板必须把「恢复重放出的副本」与真人这次的发言分开。
 *
 * 服务端 0.49.0 起全量 / compact 两条视图都投影 `replayed` / `replayedFrom`
 * （`source.replayedFrom` 原消息 seq），`revertRowsOf` 也已透传；但面板行此前
 * 与真人发言**完全一样** —— 用户会把副本当成自己刚说的话，误删/误回滚。
 *
 * 本文件用 `_render.js` 极小 hooks 运行时**真执行** OpsPanel / RevertDock：
 *   · 副本行有行内徽标（文案走字典）与 title / aria 说明，普通行没有；
 *   · 详情区解释「恢复重放出的副本，原件在 seq N」；
 *   · 徽标不改变虚拟行高（PANEL_ROW_H = 46，spacer = 行数 × 46）；
 *   · 徽标不可聚焦（不新增 Tab 停靠点）；
 *   · zh / en 两本字典都有文案；en 端用假 locale 真执行验证不是硬编码；
 *   · 搜索态行按已加载 compact 行补齐副本标记（/search 投影没有该字段）；
 *   · 贴条（RevertDock）的待恢复行只来自 marker.pendingTurns，副本不造成重复/错序。
 */
import test, { after as afterAll, before } from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

// 文件级定时器隔离：mount 时排出的 toast（3.5s）/ dock note（4s）定时器不是断言对象，
// 留着只会让测试进程等满 4s 才退出（实测每个文件白付 ~3.9s）。
let fileTimers = null
before(() => {
  fileTimers = quarantineTimers()
})
afterAll(() => {
  fileTimers.restore()
})

const src = readSource()
const SID = 'session-12121212-1111-4222-8333-444455556666'
const PANEL_ID = 'message-ops-dialog'
const DOCK_ID = 'message-ops-revert-dock'
const OPEN_EVENT = 'dsh-message-ops:open'
// 与 src/client/20-host-state.js 的 PANEL_ROW_H 同步：改行高必须显式改这里并复核滚动定位。
const ROW_H = 46

/** 从源码里截出 `const <name> = { … }` 的对象字面量并求值（引号内跳过花括号）。 */
function grabDict(name) {
  const marker = `const ${name} = {`
  const i = src.indexOf(marker)
  assert.ok(i >= 0, `源码里找不到 ${name}`)
  const start = src.indexOf('{', i)
  let depth = 0
  let quote = null
  let esc = false
  let j = start
  for (; j < src.length; j++) {
    const c = src[j]
    if (quote) {
      if (esc) {
        esc = false
        continue
      }
      if (c === '\\') {
        esc = true
        continue
      }
      if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        j++
        break
      }
    }
  }
  assert.equal(depth, 0, `${name} 对象字面量没闭合`)
  return new Function(`return (${src.slice(start, j)})`)()
}

const zh = grabDict('zhDict')
const en = grabDict('enDict')
const CJK = /[\u3400-\u9fff]/
/** 与 __t 的占位符替换同口径。 */
const fill = (text, vars) =>
  Object.keys(vars || {}).reduce((out, k) => out.split('{' + k + '}').join(String(vars[k])), String(text))
const zhFrom = from => fill(zh['panel.replayedFrom'], { seq: from })
const enFrom = from => fill(en['panel.replayedFrom'], { seq: from })

function res(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

const panelMessages = [
  { seq: 2, role: 'user', visible: true, shadowed: false, snippet: '原件问题' },
  { seq: 9, role: 'user', visible: true, shadowed: false, snippet: '副本问题', replayed: true, replayedFrom: 2 },
  { seq: 10, role: 'assistant', visible: true, shadowed: false, snippet: '正常回答' },
  { seq: 11, role: 'user', visible: true, shadowed: false, snippet: '新问题' },
]

/** /messages 只回本用例关心的行；/text 按 seq 回全文（详情区不拿摘要冒充原文）。 */
function panelBackend({ messages = panelMessages } = {}) {
  return async url => {
    const u = String(url)
    if (u.startsWith('/api/message-ops/messages')) {
      return res(200, { ok: true, session: { id: SID, title: '面板会话' }, running: false, total: messages.length, messages })
    }
    if (u.startsWith('/api/message-ops/text')) {
      const seq = Number(new URL('http://x' + u).searchParams.get('seq'))
      return res(200, { ok: true, seq, text: '全文' + seq })
    }
    if (u.startsWith('/api/message-ops/search')) {
      const q = new URL('http://x' + u).searchParams.get('q') || ''
      const results = messages
        .filter(m => String(m.snippet || '').includes(q))
        .map(m => ({ seq: m.seq, role: m.role, snippet: m.snippet, shadowed: false }))
      return res(200, { ok: true, query: q, total: results.length, truncated: false, results })
    }
    return res(200, { ok: true })
  }
}

function openPanel(h) {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '面板会话' } }))
}
const rowNode = (h, seq) => h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
const rows = h => h.findAll(n => n.props && /^mops-opt-/.test(String(n.props.id || '')))
/** 只在该行的子树里找徽标（mini-render 的 vnode 没有 parent 指针，必须向下走）。 */
const badgesOf = (h, node) => {
  const out = []
  const visit = n => {
    if (!n) return
    if (Array.isArray(n)) {
      for (const c of n) visit(c)
      return
    }
    if (n.props && String(n.props.className || '') === 'mopsReplayBadge') out.push(n)
    for (const c of n.children || []) visit(c)
  }
  for (const c of (node && node.children) || []) visit(c)
  return out
}
const detailReplay = h => h.findAll(n => n.props && String(n.props.className || '') === 'mopsReplayInfo')[0]
const focusables = h =>
  h.findAll(
    n =>
      (n.type === 'button' && !(n.props && n.props.disabled)) ||
      (n.props && Number.isSafeInteger(n.props.tabIndex) && n.props.tabIndex >= 0),
  )
// 等「详情区真的渲染出该 seq 的全文」这一可观测事件，而不是 sleep(220) 赌 150ms 防抖。
const waitText = (h, needle) =>
  waitFor(async () => {
    await h.settle()
    return h.text().includes(needle)
  })

function mountPanel(opts) {
  return mountClient(src, opts)
}

test('行标识：replayed 行有「副本」徽标，普通行没有；title / aria 说明原件 seq', async () => {
  const h = mountPanel({ fetch: panelBackend() })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    openPanel(h)
    await h.settle()

    const copyRow = rowNode(h, 9)
    const originalRow = rowNode(h, 2)
    const normalRow = rowNode(h, 11)
    const assistantRow = rowNode(h, 10)
    assert.ok(copyRow && originalRow && normalRow && assistantRow, '四行都必须渲染')

    // 徽标：副本行恰好一个，其余行零个
    assert.equal(badgesOf(h, copyRow).length, 1, '副本行必须有且只有一个徽标')
    assert.equal(badgesOf(h, originalRow).length, 0, '真人发言不得有副本徽标')
    assert.equal(badgesOf(h, normalRow).length, 0, '普通用户行不得有副本徽标')
    assert.equal(badgesOf(h, assistantRow).length, 0, '助手行不得有副本徽标')

    // 文案来自字典（不是硬编码）：与 zhDict 同值
    const badge = badgesOf(h, copyRow)[0]
    assert.equal(h.textOf(badge), zh['panel.replayed'], '徽标文案必须等于 zhDict[panel.replayed]')
    assert.equal(badge.type, 'span', '徽标必须是 span（没有交互语义）')
    assert.equal(badge.props['aria-hidden'], 'true', '徽标是装饰：读屏由行 aria-label 统一说明，避免重复播报')

    // title / aria-label：行本身说明「这是副本 + 原件在 seq 2」
    assert.match(String(copyRow.props.title), new RegExp(zhFrom(2)), '副本行 title 必须带原件 seq 说明')
    // 0.58.0：语义改走 aria-describedby（aria-label 会与可见文本不符，Lighthouse 判红）
    const copyDesc = h.findAll(n => n.props && n.props.id === copyRow.props['aria-describedby'])[0]
    assert.ok(copyDesc, '副本行必须有描述节点')
    assert.match(String(copyDesc.props.children), new RegExp(zhFrom(2)), '副本行描述必须带原件 seq 说明')
    assert.doesNotMatch(String(normalRow.props.title), /副本|原件/, '普通行 title 不得出现副本说明')
    const normalDesc = h.findAll(n => n.props && n.props.id === normalRow.props['aria-describedby'])[0]
    assert.ok(normalDesc, '普通行必须有描述节点')
    assert.doesNotMatch(String(normalDesc.props.children), /副本|原件/, '普通行描述不得出现副本说明')

    // 原件是 knowable 的：徽标自身 title 同样带说明（鼠标悬停可得）
    assert.equal(badge.props.title, zhFrom(2), '徽标 title 必须说明原件 seq')
  } finally {
    h.dispose()
  }
})

test('行高不变：徽标内联，虚拟行仍是 46px、spacer = 行数 × 46', async () => {
  const h = mountPanel({ fetch: panelBackend() })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    openPanel(h)
    await h.settle()

    const all = rows(h)
    assert.equal(all.length, 4, '四行都渲染')
    for (const node of all) {
      assert.equal(node.props.style.height, ROW_H, node.props.id + ' 行高必须仍是 PANEL_ROW_H')
      assert.equal(node.props.style.top, all.indexOf(node) * ROW_H, node.props.id + ' 行 top 必须按 PANEL_ROW_H 排列')
    }
    const spacer = h.findAll(n => n.props && n.props.style && n.props.style.height === all.length * ROW_H && n.props.style.position === 'relative')[0]
    assert.ok(spacer, '虚拟列表 spacer 高度必须 = 行数 × PANEL_ROW_H')

    const badge = badgesOf(h, rowNode(h, 9))[0]
    assert.ok(badge, '副本行必须有徽标')
    assert.equal(badge.props.style.position, undefined, '徽标不得用绝对定位（会脱离行高/滚动对齐）')
    assert.equal(badge.props.style.height, undefined, '徽标不得声明高度（行高由 PANEL_ROW_H 独占）')
    assert.equal(badge.props.style.display, 'inline-block', '徽标必须内联在行内')
    assert.equal(badge.props.style.fontSize, 10, '徽标字号沿用面板既有 10px 刻度')
    // 颜色/边框只允许 --dsw-* 令牌（与既有类同源），不得引入新色值
    for (const prop of ['color', 'border']) {
      const value = String(badge.props.style[prop] || '')
      assert.match(value, /var\(--dsw-/, `徽标 ${prop} 必须复用 --dsw-* 令牌：${value}`)
    }
    // 文案不得硬编码：徽标/说明区间里不许出现字典值的字符串字面量（注释提到「副本」不算）。
    const panelCode = src.slice(src.indexOf('function replayCopyText'), src.indexOf('function OpsPanel(props)'))
    assert.ok(panelCode.length > 0, '必须能在产物里定位到副本文案辅助函数')
    for (const key of ['panel.replayed', 'panel.replayedFrom', 'panel.replayedUnknown']) {
      assert.ok(!panelCode.includes("'" + zh[key] + "'"), key + ' 的文案不得硬编码在面板代码里')
    }
  } finally {
    h.dispose()
  }
})

test('详情区：选中副本行解释「恢复重放出的副本，原件在 seq N」，普通行不解释', async () => {
  const h = mountPanel({ fetch: panelBackend() })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    openPanel(h)
    await h.settle()

    h.click(rowNode(h, 9))
    assert.ok(await waitText(h, '全文9'), '副本行详情必须在有限时间内取到全文')
    const info = detailReplay(h)
    assert.ok(info, '副本行详情必须有一行副本说明')
    assert.equal(h.textOf(info), zhFrom(2), '说明必须等于 zhDict[panel.replayedFrom]（含原件 seq 2）')
    assert.match(h.text(), /#9/, '详情仍显示副本自己的 seq')

    h.click(rowNode(h, 11))
    assert.ok(await waitText(h, '全文11'), '切到普通行后详情必须取到该行全文')
    assert.equal(detailReplay(h), undefined, '普通行详情不得有副本说明')
    assert.doesNotMatch(h.text(), new RegExp(zhFrom(2)), '切到普通行后不得残留副本文案')
  } finally {
    h.dispose()
  }
})

test('键盘：徽标不可聚焦，Tab 停靠点与无副本时完全一致', async () => {
  // A：有副本行；B：同样结构但去掉副本（行表少一行）——可聚焦元素数量必须相同。
  const withoutCopy = panelMessages.filter(m => m.seq !== 9)
  const a = mountPanel({ fetch: panelBackend() })
  const b = mountPanel({ fetch: panelBackend({ messages: withoutCopy }) })
  try {
    a.mount(a.component(PANEL_ID), {})
    b.mount(b.component(PANEL_ID), {})
    await a.settle()
    await b.settle()
    openPanel(a)
    openPanel(b)
    await a.settle()
    await b.settle()

    const badge = badgesOf(a, rowNode(a, 9))[0]
    assert.ok(badge, '副本行必须有徽标')
    assert.equal(badge.props.tabIndex, undefined, '徽标不得有 tabIndex（否则 Tab 多停一站）')
    assert.equal(badge.props.onClick, undefined, '徽标不得可点击（点击应落到整行）')
    assert.equal(badge.props.onKeyDown, undefined, '徽标不得有键盘处理')
    assert.equal(badge.props.role, undefined, '徽标不得声明交互 role')
    assert.equal(rowNode(a, 9).props.tabIndex, -1, '行仍走 aria-activedescendant（不在 Tab 序列里）')
    assert.equal(focusables(a).length, focusables(b).length, '副本徽标不得新增 Tab 停靠点')
  } finally {
    a.dispose()
    b.dispose()
  }
})

test('i18n：副本文案 zh / en 两本字典都有；en 端真执行不是硬编码', async () => {
  for (const key of ['panel.replayed', 'panel.replayedFrom', 'panel.replayedUnknown']) {
    assert.ok(key in zh, 'zhDict 缺 ' + key)
    assert.ok(key in en, 'enDict 缺 ' + key)
    assert.equal(Object.keys(zh).indexOf(key), Object.keys(en).indexOf(key), key + ' 在两侧的插入位置必须一致')
    assert.ok(CJK.test(zh[key]), 'zhDict[' + key + '] 必须是中文：' + zh[key])
    assert.ok(!CJK.test(en[key]), 'enDict[' + key + '] 不得混入中文：' + en[key])
    const names = s => (String(s).match(/\{[a-zA-Z]+\}/g) || []).sort().join()
    assert.equal(names(zh[key]), names(en[key]), key + ' 占位符集合两侧必须一致')
  }

  // 假 locale 用 enDict 翻译 —— 真执行时徽标/说明必须跟着变，证明文案来自字典而非源码字面量。
  const locale = {
    translate: (_ns, key) => (Object.hasOwn(en, key) ? en[key] : key),
    subscribe: () => () => {},
  }
  const h = mountPanel({ fetch: panelBackend(), services: { locale } })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    const copyRow = rowNode(h, 9)
    const badge = badgesOf(h, copyRow)[0]
    assert.ok(badge, 'en 端副本行同样要有徽标')
    assert.equal(h.textOf(badge), en['panel.replayed'], 'en 徽标文案必须等于 enDict[panel.replayed]')
    assert.doesNotMatch(h.textOf(badge), CJK, 'en 徽标不得显示中文')
    assert.equal(badge.props.title, enFrom(2), 'en 徽标 title 必须是 enDict 文案')
    assert.match(String(copyRow.props.title), new RegExp(enFrom(2).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'en 行 title 必须带 en 说明')

    h.click(copyRow)
    assert.ok(await waitText(h, '全文9'), 'en 端详情必须在有限时间内取到全文')
    const info = detailReplay(h)
    assert.ok(info, 'en 端详情同样要有副本说明')
    assert.equal(h.textOf(info), enFrom(2), 'en 详情说明必须等于 enDict[panel.replayedFrom]')
  } finally {
    h.dispose()
  }
})

test('搜索态：/search 命中行也带副本标识（按已加载 compact 行补齐）', async () => {
  const h = mountPanel({ fetch: panelBackend() })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    openPanel(h)
    await h.settle()

    const input = h.findAll(n => n.type === 'input' && n.props.className === 'mopsSearch')[0]
    input.props.onChange({ target: { value: '问题' } })
    h.flush()
    const searched = await waitFor(async () => {
      await h.settle()
      return !!rowNode(h, 9)
    })
    assert.ok(searched, '搜索结果必须在有限时间内渲染（200ms 防抖 + /search）')

    const searchRow = rowNode(h, 9)
    assert.ok(searchRow, '搜索结果必须渲染副本 seq 的行')
    assert.equal(badgesOf(h, searchRow).length, 1, '搜索态的副本行同样要有徽标')
    assert.equal(badgesOf(h, rowNode(h, 2)).length, 0, '搜索态真人发言不得有徽标')
  } finally {
    h.dispose()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 贴条一致性：恢复候选/待恢复行只来自 marker.pendingTurns
// ═══════════════════════════════════════════════════════════════════════════

function marker(seq, pendingTurns) {
  return {
    seq,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: pendingTurns.length === 0,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    range: { startSeq: 3, endSeq: 16 },
    pendingTurns,
    snippet: '[消息回滚]',
  }
}

function dockBackend() {
  const restoreBodies = []
  const messages = [
    { seq: 3, role: 'user', visible: false, shadowed: true, snippet: '原件问题' },
    // 恢复重放出的副本（visible、非 marker）—— 绝不会出现在待恢复列表里
    { seq: 15, role: 'user', visible: true, shadowed: false, snippet: '原件问题', replayed: true, replayedFrom: 3 },
    { seq: 16, role: 'assistant', visible: true, shadowed: false, snippet: '原件回答' },
    marker(20, [
      { upTo: 15, count: 1, preview: '原件问题' },
      { upTo: 16, count: 1, preview: '原件回答' },
    ]),
  ]
  const fetch = async (url, init) => {
    const u = String(url)
    if (u.startsWith('/api/message-ops/messages')) {
      return res(200, { ok: true, session: { id: SID }, running: false, total: messages.length, messages })
    }
    if (u === '/api/message-ops/restore') {
      restoreBodies.push(JSON.parse(init.body))
      return res(200, { ok: true, restoredCount: 1, skipped: 0 })
    }
    return res(200, { ok: true })
  }
  return { fetch, restoreBodies, messages }
}

test('贴条：副本不进待恢复列表，行序与 pendingTurns 一致、无重复', async () => {
  const be = dockBackend()
  const h = mountPanel({ fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()

    // 副本行不是 marker：activeMarkers 必须只留下 marker（99-副本 不会变成一行）
    const act = h.api.__test.activeMarkers(be.messages)
    assert.equal(act.length, 1, '只有 marker 是恢复候选，副本/普通消息都不是')
    assert.equal(act[0].seq, 20)

    // 展开贴条：行数 = pendingTurns 数（不是消息数），顺序与 pendingTurns 一致
    const head = h.findAll(n => n.type === 'button' && String(n.props.className || '').includes('mopsRdHead'))[0]
    assert.ok(head, 'dock 头部必须渲染')
    h.click(head)
    await h.settle()
    const rowEls = h.findAll(n => n.props && String(n.props.className || '') === 'mopsRdRow')
    assert.equal(rowEls.length, 2, '待恢复行数必须等于 pendingTurns 数（副本不额外成行）')
    const texts = rowEls.map(n => h.textOf(n))
    assert.equal(new Set(texts).size, texts.length, '待恢复行不得重复：' + JSON.stringify(texts))
    assert.match(texts[0], /#15/, '第一行按 pendingTurns 顺序是 upTo 15')
    assert.match(texts[1], /#16/, '第二行按 pendingTurns 顺序是 upTo 16')

    // 恢复请求仍只带 marker seq + 该轮 upToSeq（副本不改变「恢复到哪」）
    const btns = h.findAll(n => n.type === 'button' && String(n.props.className || '') === 'mopsRdRestore')
    h.click(btns[0])
    await h.settle()
    assert.deepEqual(
      (({ sessionId, seq, upToSeq }) => ({ sessionId, seq, upToSeq }))(be.restoreBodies[0]),
      { sessionId: SID, seq: 20, upToSeq: 15 },
    )
    assert.equal(typeof be.restoreBodies[0].opId, 'string', '恢复请求必须带 opId')
    assert.ok(be.restoreBodies[0].opId.length > 0)
  } finally {
    h.dispose()
  }
})
