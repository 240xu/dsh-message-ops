/**
 * 0.80.1 · 面板遮蔽归属三分法（真执行）。
 *
 * 面板按 `shadowKindOf(m)` 区分三类被 replace 遮蔽的行：
 *   - revert：本插件回滚/删除标记遮蔽（旧 payload 缺 ownShadowed 也回退到这一类）
 *   - edit：本插件编辑替换标记遮蔽（已编辑替换）
 *   - host：其余宿主压缩/系统重写（宿主压缩）
 * 只有 revert 计入「已回滚」；edit/host 既不计可见也不计已回滚。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource, blockAt } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const BARE = '95fa'
const SID = 'session-' + BARE
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

function panelBackend(messages) {
  return async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: SID, title: '归属面板', confirmTitle: '归属面板' },
        running: false,
        total: messages.length,
        messages,
      })
    }
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    return okRes({})
  }
}

const panelRow = (seq, role, extra = {}) => ({
  seq,
  role,
  visible: true,
  shadowed: false,
  editShadowed: false,
  snippet: (role === 'user' ? '用户问题' : '助手回答') + seq,
  fullText: '全文' + seq,
  time: 1790000000000 + seq,
  ...extra,
})

async function mountAndOpen(messages) {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: panelBackend(messages) })
  h.mount(h.component(PANEL), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '归属面板' } }))
  await h.settle()
  return { h, timers }
}

const rowNode = (h, seq) => h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
const toggleInput = h => h.findAll(n => n.type === 'input' && n.props.type === 'checkbox')[0]
const detailMeta = h => h.findAll(n => n.props && n.props.className === 'mopsDetailMeta')[0]

function grabDict(name) {
  const marker = 'const ' + name + ' = {'
  const block = blockAt(src, marker)
  assert.ok(block, `找不到 ${name}`)
  const out = {}
  for (const m of block.matchAll(/'([a-zA-Z][\w.]*)':\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)) {
    out[m[1]] = m[2] ?? m[3]
  }
  return out
}

function dictKeys(name) {
  const block = blockAt(src, 'const ' + name + ' = {')
  assert.ok(block, `找不到 ${name}`)
  return [...block.matchAll(/'([a-zA-Z][\w.]*)':/g)].map(m => m[1])
}

const zhDict = grabDict('zhDict')
const enDict = grabDict('enDict')

test('面板：revert / edit / host / 旧 payload / 可见行按归属显示徽标与计数', async () => {
  const legacy = panelRow(4, 'assistant', { visible: false, shadowed: true })
  delete legacy.editShadowed // 旧 payload 连 editShadowed / ownShadowed 都没有
  const messages = [
    panelRow(1, 'user', { visible: false, shadowed: true, ownShadowed: true, editShadowed: false }),
    panelRow(2, 'assistant', { visible: false, shadowed: true, ownShadowed: false, editShadowed: true }),
    panelRow(3, 'user', { visible: false, shadowed: true, ownShadowed: false, editShadowed: false }),
    legacy,
    panelRow(5, 'user', { visible: true, shadowed: false, ownShadowed: false, editShadowed: false }),
  ]
  const { h, timers } = await mountAndOpen(messages)
  try {
    // 默认隐藏所有 shadowed 行（1-4），只渲染可见行 5
    for (const seq of [1, 2, 3, 4]) {
      assert.equal(rowNode(h, seq), undefined, `默认（含已隐藏关闭）不渲染 shadowed 行 #${seq}`)
    }
    assert.ok(rowNode(h, 5), '可见行 #5 默认渲染')

    // 开关文案：含已隐藏（不再是「含已回滚」）
    const toggle = toggleInput(h)
    assert.ok(toggle, '前置：含已隐藏开关存在')
    const toggleLabel = h.findAll(n => n.props && n.props.className === 'mopsToggle')[0]
    assert.ok(toggleLabel, '开关 label 必须渲染')
    assert.match(h.textOf(toggleLabel), /含已隐藏/, '开关文案必须是「含已隐藏」')
    assert.doesNotMatch(h.textOf(toggleLabel), /含已回滚/, '开关文案不得再写「含已回滚」')

    h.change(toggle, true)
    await h.settle()

    const row1 = rowNode(h, 1)
    const row2 = rowNode(h, 2)
    const row3 = rowNode(h, 3)
    const row4 = rowNode(h, 4)
    assert.ok(row1 && row2 && row3 && row4, '打开「含已隐藏」后四行遮蔽消息都必须出现')

    // 徽标三分 + 旧 payload 回退
    assert.match(h.textOf(row1), /已回滚/, 'revert 行显示「已回滚」')
    assert.match(h.textOf(row2), /已编辑替换/, 'edit 行显示「已编辑替换」')
    assert.match(h.textOf(row3), /宿主压缩/, 'host 行显示「宿主压缩」')
    assert.match(h.textOf(row4), /已回滚/, '缺 ownShadowed 的旧 payload 回退为「已回滚」')

    // 互斥：每一类不得混入其它两类的文案
    assert.doesNotMatch(h.textOf(row1), /已编辑替换|宿主压缩/, 'revert 行不得显示编辑/宿主徽标')
    assert.doesNotMatch(h.textOf(row2), /已回滚|宿主压缩/, 'edit 行不得显示回滚/宿主徽标')
    assert.doesNotMatch(h.textOf(row3), /已回滚|已编辑替换/, 'host 行不得显示回滚/编辑徽标')
    assert.doesNotMatch(h.textOf(row4), /已编辑替换|宿主压缩/, '旧 payload 回退行不得显示编辑/宿主徽标')
    assert.doesNotMatch(h.textOf(rowNode(h, 5)), /已回滚|已编辑替换|宿主压缩/, '可见行不得带遮蔽徽标')

    // 头部 / 底部计数：共 5、可见 1、已回滚 2（仅 revert #1 与旧 payload #4 计入）
    assert.match(h.text(), /5 条消息 · 2 条已回滚/, '头部「已回滚」只数 revert，edit/host 不计')
    assert.match(h.text(), /共 5 条 · 可见 1 · 已回滚 2/, '底部计数：edit/host 既不计可见也不计已回滚')

    // 详情 meta：host 行显示宿主压缩，edit 行显示已编辑替换，revert 行显示已回滚
    h.click(row3)
    await h.settle()
    let meta = detailMeta(h)
    assert.ok(meta, '选中 host 行后详情 meta 必须渲染')
    assert.match(h.textOf(meta), /宿主压缩/, 'host 行详情显示「宿主压缩」')
    assert.doesNotMatch(h.textOf(meta), /已回滚|已编辑替换/, 'host 行详情不得显示其它两类')

    h.click(row2)
    await h.settle()
    meta = detailMeta(h)
    assert.match(h.textOf(meta), /已编辑替换/, 'edit 行详情显示「已编辑替换」')
    assert.doesNotMatch(h.textOf(meta), /已回滚|宿主压缩/, 'edit 行详情不得显示其它两类')

    h.click(row1)
    await h.settle()
    meta = detailMeta(h)
    assert.match(h.textOf(meta), /已回滚/, 'revert 行详情显示「已回滚」')
    assert.doesNotMatch(h.textOf(meta), /已编辑替换|宿主压缩/, 'revert 行详情不得显示其它两类')

    // a11y：host 行的可访问名称/可见文本含「宿主压缩」，且不被 aria-label 覆盖
    assert.equal(row3.props['aria-label'], undefined, '行不得用 aria-label 覆盖可访问名')
    assert.match(h.textOf(row3), /宿主压缩/, '#3 行可访问名称/可见文本含「宿主压缩」')
    const descId = String(row3.props['aria-describedby'] || '')
    assert.ok(descId, '#3 行必须有 aria-describedby')
    assert.ok(h.findAll(n => n.props && n.props.id === descId)[0], '#3 行的描述节点必须存在')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('editShadowed 与 ownShadowed 同时为 true 时 edit 优先，不重复计入已回滚', async () => {
  const messages = [
    panelRow(1, 'user', { visible: false, shadowed: true, ownShadowed: true, editShadowed: true }),
  ]
  const { h, timers } = await mountAndOpen(messages)
  try {
    assert.equal(rowNode(h, 1), undefined, '默认隐藏 shadowed 行')
    h.change(toggleInput(h), true)
    await h.settle()
    const row = rowNode(h, 1)
    assert.ok(row, '打开开关后行出现')
    assert.match(h.textOf(row), /已编辑替换/, 'editShadowed 优先于 ownShadowed 显示「已编辑替换」')
    assert.doesNotMatch(h.textOf(row), /已回滚/, 'edit 优先时不得显示「已回滚」')
    assert.match(h.text(), /1 条消息 · 0 条已回滚/, '重叠行只计 edit，不计 revert')
    assert.match(h.text(), /共 1 条 · 可见 0 · 已回滚 0/, 'edit 行既不计可见也不计已回滚')
    h.click(row)
    await h.settle()
    const meta = detailMeta(h)
    assert.ok(meta, '详情 meta 必须渲染')
    assert.match(h.textOf(meta), /已编辑替换/, '详情 meta 同样 edit 优先')
    assert.doesNotMatch(h.textOf(meta), /已回滚/, '详情 meta 不得把重叠行说成已回滚')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('i18n：hostShadowedBadge 紧跟 editedBadge，includeShadowed 新文案，zh/en 同 key 同序', () => {
  const zhKeys = dictKeys('zhDict')
  const enKeys = dictKeys('enDict')
  assert.deepEqual(zhKeys, enKeys, 'zh / en key 集合与顺序必须完全一致')

  assert.equal(zhDict['panel.editedBadge'], '已编辑替换')
  assert.equal(enDict['panel.editedBadge'], 'Edited')
  assert.equal(zhDict['panel.hostShadowedBadge'], '宿主压缩')
  assert.equal(enDict['panel.hostShadowedBadge'], 'Compacted')
  assert.equal(zhDict['panel.includeShadowed'], '含已隐藏')
  assert.equal(enDict['panel.includeShadowed'], 'Include hidden')

  for (const [name, keys] of [
    ['zhDict', zhKeys],
    ['enDict', enKeys],
  ]) {
    const editedAt = keys.indexOf('panel.editedBadge')
    assert.notEqual(editedAt, -1, name + ' 缺 panel.editedBadge')
    assert.equal(
      keys[editedAt + 1],
      'panel.hostShadowedBadge',
      name + ' 的 panel.hostShadowedBadge 必须紧跟 panel.editedBadge',
    )
    const badgeAt = keys.indexOf('panel.shadowedBadge')
    assert.notEqual(badgeAt, -1, name + ' 缺 panel.shadowedBadge')
    assert.deepEqual(
      keys.slice(badgeAt, badgeAt + 3),
      ['panel.shadowedBadge', 'panel.editedBadge', 'panel.hostShadowedBadge'],
      name + ' 的徽标 key 必须依次相邻：shadowedBadge → editedBadge → hostShadowedBadge',
    )
  }
})
