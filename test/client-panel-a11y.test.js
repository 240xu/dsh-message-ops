/**
 * 0.56.0 · 面板可访问性（读屏文案 / 对比度 / 减少动效 / 窄屏）**真执行**测试。
 *
 * 真执行部分：面板挂载后断言**渲染出的 vnode 属性与事件处理**（常驻 aria-live
 * 区、成功/失败播报是否只播一次、行可访问名称、IDREF 是否都指向存在的 id、
 * 回收站按钮名称、`aria-selected` 是否为显式布尔、回收站胶囊入口）。
 *
 * 静态部分：配色与布局无法在无布局引擎的 DOM 桩里「真执行」，故从**构建产物**
 * `src/client.js` 里取出实际 CSS 规则，按 WCAG 2.x 相对亮度公式算对比度，并把
 * 断言的数值写进失败信息（改颜色/opacity 会立刻红）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const SID = 'session-a11y1111-2222-4333-8444-555566667777'
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

const userRow = (seq, extra = {}) => ({
  seq,
  role: 'user',
  visible: true,
  shadowed: false,
  snippet: '消息摘要' + seq,
  fullText: '消息全文' + seq,
  time: 1790000000000 + seq,
  ...extra,
})
const assistantRow = (seq, extra = {}) => ({ ...userRow(seq, extra), role: 'assistant' })

const resetRows = () => [
  userRow(2),
  assistantRow(3, { visible: false, shadowed: true }),
  userRow(4, { replayed: true, replayedFrom: 2 }),
]

const TRASH = [
  { trashId: '1790000000001-aaaaaaaa', sessionId: 'session-t1', title: '甲会话', state: 'trashed', deletedAt: 1, expiresAt: 2 },
  { trashId: '1790000000002-bbbbbbbb', sessionId: 'session-t2', title: '乙会话', state: 'trashed', deletedAt: 1, expiresAt: 2 },
]

function backend({ messages = resetRows(), trash = TRASH, revertStatus = 200 } = {}) {
  const calls = []
  const fetch = async (url, init) => {
    const s = String(url)
    calls.push({ url: s, init })
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: SID, title: 'A11y 会话', confirmTitle: 'A11y 会话' },
        running: false,
        total: messages.length,
        messages,
      })
    }
    // 0.64.0：胶囊只在偏好 floating 时渲染。
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '消息全文' })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    if (s.startsWith('/api/message-ops/session/trash')) return okRes({ entries: trash })
    if (s === '/api/message-ops/revert') {
      if (revertStatus !== 200) return res(revertStatus, { ok: false, error: 'revert boom' })
      return okRes({})
    }
    return okRes({})
  }
  return { fetch, calls }
}

function mountPanel(options = {}) {
  const be = backend(options)
  const h = mountClient(src, { fetch: be.fetch })
  h.mount(h.component(PANEL), {})
  return { h, be }
}

function openPanel(h) {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: 'A11y 会话' } }))
}

function captureToasts(h) {
  const toasts = []
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg: String(msg), kind: opts && opts.kind }) }
  return toasts
}

const nodeByClass = (h, className) => h.findAll(n => n.props && n.props.className === className)[0]
const bannerOk = h => h.findAll(n => n.props && n.props.className === 'mopsBanner ok')[0]
const bannerErr = h => h.findAll(n => n.props && n.props.className === 'mopsBanner err')[0]
const liveRegion = h => h.findAll(n => n.props && n.props.className === 'mopsSrOnly' && n.props['aria-live'])[0]
const rowNode = (h, seq) => h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
const optionNodes = h => h.findAll(n => n.props && /^mops-opt-/.test(String(n.props.id || '')))
const buttonByText = (h, re) => h.findAll(n => n.type === 'button' && re.test(h.textOf(n)))[0]
const trashTab = h => h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-trash')[0]
const messagesTab = h => h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-messages')[0]

function assertAllIdrefsResolve(h, label) {
  const ids = new Set(h.findAll(n => n.props && n.props.id).map(n => n.props.id))
  const withRefs = h.findAll(n => n.props && (n.props['aria-labelledby'] || n.props['aria-describedby']))
  for (const node of withRefs) {
    for (const attr of ['aria-labelledby', 'aria-describedby']) {
      const value = node.props[attr]
      if (!value) continue
      for (const id of String(value).split(/\s+/)) {
        assert.ok(ids.has(id), `${label}：${node.props.className || node.type} 的 ${attr}="${id}" 指向树里不存在的 id`)
      }
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 常驻播报区：只在「没有 toast」的成功路径播报一次
// ═══════════════════════════════════════════════════════════════════════════
test('播报：恢复/永久删除只有举报，必须进常驻 polite 区；回滚已有 toast，不得再播一遍', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel()
  try {
    const toasts = captureToasts(h)
    await h.settle()
    openPanel(h)
    await h.settle()

    const live = liveRegion(h)
    assert.ok(live, '面板必须有常驻 aria-live 区（随文案插入的 live region 会被读屏吞掉）')
    assert.equal(live.props.role, 'status', '成功/状态播报用 role=status（礼貌）')
    assert.equal(live.props['aria-live'], 'polite')
    assert.equal(live.props['aria-atomic'], 'true', '整段替换时必须整段播报')
    assert.equal(h.textOf(live), '', '没有状态时不得有残留文案（否则重开面板会重播旧状态）')

    // 回滚：toast 已经播报 → 常驻区不得再写同一句（重复播报）
    h.click(rowNode(h, 2))
    await h.settle()
    h.click(buttonByText(h, /回滚到此条/))
    await h.settle()
    h.click(buttonByText(h, /确认回滚/))
    await h.settle()

    assert.equal(toasts.length, 1, '回滚成功只弹一次 toast')
    assert.equal(toasts[0].msg, '回滚已生效')
    assert.ok(bannerOk(h), '面板内仍要有可见的成功横幅')
    assert.equal(bannerOk(h).props.role, undefined, '成功横幅本身不得是 live region（否则 toast + 横幅播两遍）')
    assert.equal(bannerOk(h).props['aria-live'], undefined, '成功横幅不得声明 aria-live')
    assert.equal(h.textOf(liveRegion(h)), '', 'toast 已播报的结果不得在面板 live 区重复播报')

    // 回收站：恢复 / 永久删除只有面板横幅（0.47.3 不弹 toast）→ 必须由常驻区播报
    h.click(trashTab(h))
    await h.settle()
    const restoreButtons = h.findAll(n => n.type === 'button' && h.textOf(n) === '恢复')
    assert.equal(restoreButtons.length, 2, '前置：两个回收站条目各有一个恢复按钮')
    h.click(restoreButtons[0])
    await h.settle()

    assert.equal(h.textOf(liveRegion(h)), '会话已恢复', '恢复成功必须播报一次')
    assert.equal(toasts.length, 1, '恢复不弹 toast（面板横幅 + live 区是唯一通道），也不得重复播报')

    // 永久删除：第一次点击只撤防，第二次才真删
    const purgeButtons = h.findAll(n => n.type === 'button' && /永久删除/.test(h.textOf(n)))
    assert.equal(purgeButtons.length, 1, '恢复后只剩一个条目')
    h.click(purgeButtons[0])
    await h.settle()
    assert.match(String(buttonByText(h, /再点一次永久删除/).props['aria-label']), /不可撤销/, '撤防态的名称必须说明不可撤销')
    h.click(buttonByText(h, /再点一次永久删除/))
    await h.settle()

    assert.equal(h.textOf(liveRegion(h)), '回收站条目已永久删除', '永久删除成功必须播报一次')
    assert.equal(toasts.length, 1, '永久删除同样不走 toast')
    assert.ok(bannerOk(h), '可见横幅仍在（视觉用户看到的就是播报的那句）')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('播报：动作失败走 role=alert 横幅（断言式），且不重复弹 toast', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel({ revertStatus: 500 })
  try {
    const toasts = captureToasts(h)
    await h.settle()
    openPanel(h)
    await h.settle()

    h.click(rowNode(h, 2))
    await h.settle()
    h.click(buttonByText(h, /回滚到此条/))
    await h.settle()
    h.click(buttonByText(h, /确认回滚/))
    await h.settle()

    const err = bannerErr(h)
    assert.ok(err, '失败必须留在面板内（不能只靠 toast）')
    assert.equal(err.props.role, 'alert', '错误横幅必须是 role=alert（读屏立刻播报）')
    assert.match(h.textOf(err), /revert boom/, '错误横幅要带服务端原因')
    assert.equal(toasts.length, 0, '面板内已有 alert 横幅，错误不得再用 toast 播一遍')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · 行可访问名称 / 装饰元素
// ═══════════════════════════════════════════════════════════════════════════
test('行名称：#seq + 本地化角色 + 摘要；已回滚/副本行在名称里说明；徽标是装饰', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel()
  try {
    await h.settle()
    openPanel(h)
    await h.settle()

    const normal = rowNode(h, 2)
    // 0.58.0（Lighthouse label-content-name-mismatch）：可访问名必须与可见文本一致，所以
    // **不再用 aria-label 覆盖**；语义（本地化角色词 / 已回滚 / 副本原件 seq）走
    // aria-describedby → 行内 display:none 的说明节点（不进入可见文本，accname 仍可引用）。
    assert.equal(normal.props['aria-label'], undefined, '行不得用 aria-label 覆盖名称（会与可见文本不符）')
    const descId = String(normal.props['aria-describedby'] || '')
    assert.equal(descId, 'mops-row-desc-2', '每行必须有自己的描述节点 id')
    assert.ok(/· 用户/.test(descId) === false)
    const descNode = h.findAll(n => n.props && n.props.id === descId)[0]
    assert.ok(descNode, '描述节点必须渲染出来')
    // 0.71.0：角色词已上移到**可见文本**（单字母难认），描述节点只留可见文本放不下的信息；
    // 名称与可见文本同源这条不变量不变。
    assert.match(h.textOf(normal), /用户/, '本地化角色词必须在可见文本里')
    assert.equal(String(descNode.props.children), '', '无补充信息时描述节点为空（不重复念角色）')
    assert.equal(String(descNode.props.style.display), 'none', '描述节点必须 display:none（不进可见文本）')
    assert.match(String(normal.props.title), /^#2 user /, 'title（鼠标悬停）保留原始角色词')

    const copy = rowNode(h, 4)
    assert.equal(copy.props['aria-label'], undefined, '副本行同样不得用 aria-label')
    const copyDesc = h.findAll(n => n.props && n.props.id === copy.props['aria-describedby'])[0]
    assert.ok(copyDesc, '副本行必须有描述节点')
    assert.match(String(copyDesc.props.children), /恢复重放出的副本，原件在 seq #2/, '副本行描述必须说明原件 seq')
    assert.match(String(copy.props.title), /恢复重放出的副本，原件在 seq #2/, 'title 同口径（鼠标悬停也能看到）')
    const badge = h.findAll(n => n.props && n.props.className === 'mopsReplayBadge')[0]
    assert.ok(badge, '副本行必须有可见徽标')
    assert.equal(badge.props['aria-hidden'], 'true', '徽标是装饰：信息已由行名称给出，重复暴露会被读两遍')
    assert.match(String(badge.props.title), /原件在 seq #2/, '徽标 title 仍给鼠标用户')

    // 默认隐藏已回滚行；打开「含已隐藏」后该行出现，名称里带「已回滚」
    assert.equal(rowNode(h, 3), undefined, '默认不渲染已回滚行')
    const toggle = h.findAll(n => n.type === 'input' && n.props.type === 'checkbox')[0]
    assert.ok(toggle, '前置：含已隐藏开关存在')
    toggle.props.onChange({ target: { checked: true } })
    h.flush()

    const shadowed = rowNode(h, 3)
    assert.ok(shadowed, '打开开关后已回滚行必须出现')
    assert.match(String(shadowed.props.className), /mopsRow shadowed/, '已回滚行有 shadowed 类（对比度规则挂在它上面）')
    const shadowedDesc = h.findAll(n => n.props && n.props.id === shadowed.props['aria-describedby'])[0]
    assert.ok(shadowedDesc, '已回滚行必须有描述节点')
    // 0.71.0：改为**可见徽标**说明（比只写在描述里更能让眼睛看到），描述不再重复。
    assert.match(h.textOf(shadowed), /已回滚/, '已回滚行必须在可见文本里说出来，不能只靠变灰')
    assert.match(h.textOf(shadowed), /助手/, '角色词必须是中文字典词（不是英文 assistant），且是可见文本')

    // option 的 aria-selected 必须是显式布尔（缺省会变成「未定义」）
    for (const row of optionNodes(h)) {
      assert.equal(typeof row.props['aria-selected'], 'boolean', `#${row.props.id} 的 aria-selected 必须是 true/false`)
    }
    assert.equal(optionNodes(h).filter(n => n.props['aria-selected'] === true).length, 0, '未选中时不得有 selected=true')

    assertAllIdrefsResolve(h, '消息 tab')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('回收站按钮名称：同名按钮必须带会话标题，撤防态带「不可撤销」', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel()
  try {
    await h.settle()
    openPanel(h)
    await h.settle()
    h.click(trashTab(h))
    await h.settle()

    const restores = h.findAll(n => n.type === 'button' && h.textOf(n) === '恢复')
    const purges = h.findAll(n => n.type === 'button' && h.textOf(n) === '永久删除')
    assert.equal(restores.length, 2)
    assert.equal(purges.length, 2)

    const restoreNames = restores.map(n => String(n.props['aria-label']))
    assert.deepEqual(restoreNames, ['恢复会话「甲会话」', '恢复会话「乙会话」'], '同名按钮必须靠名称区分是哪条会话')
    const purgeNames = purges.map(n => String(n.props['aria-label']))
    assert.deepEqual(purgeNames, ['永久删除会话「甲会话」', '永久删除会话「乙会话」'], '永久删除同理')

    // 撤防态：同一个按钮改名（可见文案 + 名称都要说清是「再点一次」「不可撤销」）
    h.click(purges[1])
    await h.settle()
    const armed = h.findAll(n => n.type === 'button' && /永久删除/.test(String(n.props['aria-label'])))[1]
    assert.match(String(armed.props['aria-label']), /^再次点击永久删除会话「乙会话」（不可撤销）$/, '撤防态名称必须点名「不可撤销」')
    assert.match(h.textOf(armed), /再点一次永久删除/, '可见文案与名称同口径')

    assertAllIdrefsResolve(h, '回收站 tab')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 对比度（从构建产物里取真实 CSS 值计算）
// ═══════════════════════════════════════════════════════════════════════════

/** 取某条类选择器的声明块（`'.name{...}'`）。 */
function cssRule(selector) {
  const marker = `'.${selector}{`
  const at = src.indexOf(marker)
  assert.ok(at >= 0, `构建产物里找不到 .${selector} 的样式（规则被改名/删除？）`)
  const end = src.indexOf("'", at + marker.length)
  assert.ok(end > at, `.${selector} 的样式未闭合`)
  return src.slice(at + marker.length, end)
}

/** 解析 `var(--token,#fallback)` 里的回退色（浅色主题下的实际取值）。 */
function fallbackColor(declaration, property) {
  const re = new RegExp(property + ':var\\(--[\\w-]+,(#[0-9a-fA-F]{3,8})\\)')
  const hit = declaration.match(re)
  assert.ok(hit, `${property} 必须是 var(--token,#fallback) 形式（宿主令牌优先、回退值用于计算）：${declaration}`)
  return parseHex(hit[1])
}

function parseHex(hex) {
  assert.match(hex, /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/u, '对比度计算只处理 3/6 位十六进制色：' + hex)
  const body = hex.slice(1)
  if (body.length === 3) return [...body].map(c => Number.parseInt(c + c, 16))
  return [0, 2, 4].map(i => Number.parseInt(body.slice(i, i + 2), 16))
}

const linear = channel => {
  const c = channel / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
const luminance = rgb => 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])
function contrast(foreground, background) {
  const a = luminance(foreground)
  const b = luminance(background)
  const [hi, lo] = a > b ? [a, b] : [b, a]
  return (hi + 0.05) / (lo + 0.05)
}
/** 不透明度 α 的前景色叠在背景上的实际可见色。 */
const blend = (foreground, background, alpha) => foreground.map((c, i) => c * alpha + background[i] * (1 - alpha))

test('对比度：已回滚行 ≥ 4.5:1（AA），disabled 按钮按 1.4.3 明确豁免但仍锁定实测值', () => {
  const panel = cssRule('mopsPanel')
  const foreground = fallbackColor(panel, 'color')
  const background = fallbackColor(panel, 'background')
  assert.deepEqual(foreground, [15, 17, 21], '面板正文色必须是 label-primary')
  assert.deepEqual(background, [255, 255, 255], '面板底色必须是 bg-layer-1')

  // 已回滚行：整行 opacity 压暗，文字继承面板正文色
  const shadowed = cssRule('mopsRow.shadowed')
  const shadowedMatch = shadowed.match(/opacity:([\d.]+)/)
  assert.ok(shadowedMatch, '.mopsRow.shadowed 必须声明 opacity（这是变灰的唯一手段）')
  const shadowedAlpha = Number.parseFloat(shadowedMatch[1])
  const shadowedRatio = contrast(blend(foreground, background, shadowedAlpha), background)
  assert.ok(
    shadowedRatio >= 4.5,
    `已回滚行正文对比度 ${shadowedRatio.toFixed(2)}:1 < WCAG 2.1 AA 4.5:1（opacity=${shadowedAlpha}，` +
      `实际色 ${blend(foreground, background, shadowedAlpha).map(Math.round).join(',')}）。` +
      '已回滚行仍可选中、是找回原文的唯一线索，不属于「非活动组件」豁免。',
  )
  assert.ok(shadowedRatio < 18.9, '已回滚行必须仍然看得出被压暗（不得与正常行同色）')

  // disabled 按钮：WCAG 1.4.3 对「非活动的用户界面组件」明文豁免对比度要求，
  // 调亮到 4.5 会与可用按钮无法区分（更糟的可用性问题）→ 只锁定实测值，不改设计。
  const disabled = cssRule('mopsAction:disabled')
  const disabledMatch = disabled.match(/opacity:([\d.]+)/)
  assert.ok(disabledMatch, '.mopsAction:disabled 必须声明 opacity')
  const disabledAlpha = Number.parseFloat(disabledMatch[1])
  const disabledRatio = contrast(blend(foreground, background, disabledAlpha), background)
  assert.ok(
    disabledRatio > 2 && disabledRatio < 4.5,
    `disabled 按钮实测 ${disabledRatio.toFixed(2)}:1（opacity=${disabledAlpha}）应落在「刻意压暗且被 1.4.3 豁免」的区间；` +
      '若要满足 4.5:1 就等于把禁用态画得和可用态一样 —— 那才是真问题',
  )
  // 可用态按钮（同一按钮去掉 opacity）必须满足 AA
  const enabledRatio = contrast(foreground, background)
  assert.ok(enabledRatio >= 4.5, `可用按钮正文对比度 ${enabledRatio.toFixed(2)}:1 必须 ≥ 4.5:1`)
})

test('对比度：面板元信息小字在浅色主题下 ≥ 4.5:1（0.79.1 视觉审计）', () => {
  const background = [255, 255, 255]
  for (const cls of ['mopsTurnTag', 'mopsPanelIdChip', 'mopsPanelSubHint', 'mopsSeq', 'mopsClock']) {
    const rule = cssRule(cls)
    const foreground = fallbackColor(rule, 'color')
    const ratio = contrast(foreground, background)
    assert.ok(
      ratio >= 4.5,
      `.${cls} 浅色对比度 ${ratio.toFixed(2)}:1 < WCAG AA 4.5:1（label-tertiary #81858c 在真机浅色下只有 3.71:1）`,
    )
    assert.deepEqual(foreground, [97, 102, 107], `.${cls} 必须使用 label-secondary（#61666b）`)
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · 减少动效
// ═══════════════════════════════════════════════════════════════════════════
test('减少动效：prefers-reduced-motion:reduce 关掉面板/遮罩的全部动画，toast 只在 no-preference 下动', () => {
  assert.match(
    src,
    /@media\(prefers-reduced-motion:reduce\)\{\.mopsPanelScrim,\.mopsPanel\{animation:none\}\}/,
    '缺 reduce 媒体查询：面板打开动画必须能被系统「减少动效」关掉',
  )
  assert.match(src, /@keyframes mopsRise\{/, '面板升起动画仍在（在 no-preference 下才生效）')
  assert.match(src, /@keyframes mopsFade\{/, '遮罩淡入动画仍在')

  // 构建产物里所有「带 animation 的 mops 规则」必须正好是遮罩与面板，且都被 reduce 覆盖
  const animated = []
  const ruleRe = /'(\.[^{']+)\{([^']*)\}'/g
  let hit
  while ((hit = ruleRe.exec(src))) {
    if (/animation:/.test(hit[2])) animated.push(hit[1])
  }
  // 同一选择器可能被后续覆盖层再次声明（0.71.0 的视觉重做就是覆盖层），去重后再比。
  assert.deepEqual([...new Set(animated)].sort(), ['.mopsPanel', '.mopsPanelScrim'], '带 animation 的规则必须只有面板与遮罩（新增动画要同时补 reduce）')

  // toast 用的是反向断言（no-preference），语义等价且不会覆盖宿主动画
  assert.match(
    src,
    /@media\(prefers-reduced-motion:no-preference\)\{\.mopsToast\{animation:mopsToastIn/,
    'toast 动画必须挂在 no-preference 下（默认不动，减少动效用户不受影响）',
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · 窄屏 / 触控目标
// ═══════════════════════════════════════════════════════════════════════════
test('窄屏：≤560px 悬浮卡片不溢出，滚动交给列表/详情区；按钮命中目标 ≥ 24px', () => {
  const panel = cssRule('mopsPanel')
  assert.match(panel, /width:min\(600px,calc\(100vw - 32px\)\)/, '宽度受视口约束（600px 上限）')
  assert.match(panel, /height:min\(720px,calc\(100vh - 32px\)\)/, '高度受视口约束')
  assert.match(panel, /max-height:calc\(100vh - 32px\)/, '需要 max-height 兜底且保留边距')

  // 窄屏保留 12px 外边距与圆角，不再全屏
  const media = src.match(/'@media\(max-width:560px\)\{([^']*)\}'/)
  assert.ok(media, '缺少小屏媒体查询（560px 会溢出）')
  const smallCss = media[1]
  assert.match(smallCss, /\.mopsPanelScrim\{padding:12px\}/, '小屏保留 12px 外边距')
  assert.match(smallCss, /\.mopsPanel\{width:calc\(100vw - 24px\);max-width:calc\(100vw - 24px\)/, '小屏宽度不占满')
  assert.match(smallCss, /border-radius:14px/, '小屏保留圆角')
  assert.doesNotMatch(smallCss, /width:100%|height:100%/, '不得全屏铺满')

  // 溢出必须由内部滚动承接
  const list = cssRule('mopsList')
  assert.match(list, /overflow-y:auto/, '消息列表必须自己滚动')
  assert.match(list, /min-height:0/, 'flex 子项必须 min-height:0 才能真的收缩并出滚动条')
  const detail = cssRule('mopsDetail')
  assert.match(detail, /max-height:37%/, '详情区高度封顶（否则长全文把面板顶出视口）')
  assert.match(detail, /overflow-y:auto/, '详情区自己滚动')
  assert.match(smallCss, /\.mopsDetail\{max-height:40%\}/, '小屏详情区也要封顶')

  // 触控目标：WCAG 2.5.8 最小 24×24 CSS px
  const heightOf = (rule, label) => {
    const m = rule.match(/height:(\d+)px/)
    assert.ok(m, `${label} 必须是固定高度（命中目标要可计算）`)
    return Number(m[1])
  }
  const targets = {
    '.mopsAction': heightOf(cssRule('mopsAction'), '.mopsAction'),
    '.mopsChip': heightOf(cssRule('mopsChip'), '.mopsChip'),
    '.mopsPanelClose': heightOf(cssRule('mopsPanelClose'), '.mopsPanelClose'),
    '.mopsDanger': heightOf(cssRule('mopsDanger'), '.mopsDanger'),
  }
  for (const [name, height] of Object.entries(targets)) {
    assert.ok(height >= 24, `${name} 高 ${height}px < 24px（WCAG 2.5.8 最小目标尺寸）`)
  }
  // tab 没有显式 height：padding 9px 上下 + 12px 字号 × 1.45 行高
  const tab = cssRule('mopsTab')
  assert.match(tab, /padding:9px 12px/, '.mopsTab 的上下内边距参与命中高度计算')
  assert.match(tab, /font-size:12px/)
  const tabHeight = 9 * 2 + 12 * 1.45
  assert.ok(tabHeight >= 24, `.mopsTab 计算高度 ${tabHeight}px < 24px`)

  // 勾选框：<label> 才是点击目标，默认只有 ~16px 高 → 补 min-height 24px
  const toggle = cssRule('mopsToggle')
  const minHeight = toggle.match(/min-height:(\d+)px/)
  assert.ok(minHeight, '.mopsToggle 必须声明 min-height（label 是真实命中目标，不是 13px 的 checkbox）')
  assert.ok(Number(minHeight[1]) >= 24, `.mopsToggle 命中高度 ${minHeight[1]}px < 24px`)
})

// ═══════════════════════════════════════════════════════════════════════════
// 6 · 对话框/确认层的 IDREF 有效性（真执行）
// ═══════════════════════════════════════════════════════════════════════════
test('IDREF：dialog / alertdialog / 动作确认层的 aria-labelledby 与 aria-describedby 都指向存在的 id', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel()
  try {
    await h.settle()
    openPanel(h)
    await h.settle()

    const dialog = h.findAll(n => n.type === 'section' && n.props && n.props.role === 'dialog')[0]
    assert.equal(dialog.props['aria-modal'], 'true', '面板必须是模态对话框')
    assertAllIdrefsResolve(h, '消息 tab')

    // 整会话删除确认层
    h.click(buttonByText(h, /删除整条会话/))
    await h.settle()
    const alert = h.findAll(n => n.props && n.props.role === 'alertdialog')[0]
    assert.ok(alert, '删除确认层必须是 alertdialog')
    assertAllIdrefsResolve(h, '删除确认层')

    // 单条动作确认层
    h.click(buttonByText(h, /取消/))
    await h.settle()
    h.click(rowNode(h, 2))
    await h.settle()
    h.click(buttonByText(h, /回滚到此条/))
    await h.settle()
    assert.ok(nodeByClass(h, 'mopsActionConfirm'), '前置：动作确认层已打开')
    assertAllIdrefsResolve(h, '动作确认层')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 7 · 面板打开时的初始焦点（真执行）
// ═══════════════════════════════════════════════════════════════════════════
test('初始焦点：面板打开后搜索框进入焦点（不在背景元素上）', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel()
  try {
    await h.settle()
    // 先开一次拿到 searchRef（React 提交后才会指向真实输入框），关掉再挂替身重开
    openPanel(h)
    await h.settle()
    const searchRef = h.findAll(n => n.type === 'input' && n.props.className === 'mopsSearch')[0].props.ref
    openPanel(h)
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent('dsh-message-ops:session-changed', { detail: { sessionId: 'session-other' } }))
    await h.settle()
    assert.equal(h.tree(), null, '前置：面板已关闭')

    // React 提交后 ref 指向真实输入框：给替身，确认 effect 真的把焦点送过去
    const fakeInput = {
      tagName: 'INPUT',
      focused: 0,
      focus() {
        this.focused += 1
        h.document.activeElement = this
      },
      getAttribute: () => null,
      querySelectorAll: () => [],
    }
    searchRef.current = fakeInput
    openPanel(h)
    await h.settle()
    const focused = await waitFor(async () => {
      await h.settle()
      return fakeInput.focused > 0
    })
    assert.ok(focused, '打开面板后必须把焦点送进面板（搜索框），而不是留在背景')
    assert.equal(fakeInput.focused, 1, '打开面板后必须把焦点送进面板（搜索框）')
    assert.equal(h.document.activeElement, fakeInput, '焦点确实落在搜索框上')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 8 · 回收站胶囊入口（不是面板本体，但它是回收站唯一的全局入口）
// ═══════════════════════════════════════════════════════════════════════════
test('回收站胶囊：真 button、数量进可访问名称、点击派发 trashOnly 打开事件', async () => {
  const timers = quarantineTimers()
  const be = backend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    const opened = []
    h.g.window.addEventListener(OPEN_EVENT, e => opened.push(e.detail))
    h.mount(h.component('message-ops-trash-chip'), {})
    await h.settle()

    const chip = h.findAll(n => n.type === 'button' && n.props.className === 'mopsTrashChip')[0]
    assert.ok(chip, '回收站非空时必须有胶囊入口')
    assert.equal(chip.props.type, 'button', '入口必须是真 button（键盘可达）')
    assert.match(String(chip.props['aria-label']), /^回收站 · 2$/, '可访问名称必须带上条目数')
    assert.ok(chip.props.title, '鼠标悬停也要说明用途')

    h.click(chip)
    assert.deepEqual(opened, [{ trashOnly: true }], '点击派发 trashOnly（无 sessionId 也要能进回收站）')

    // 命中目标：padding 7px×2 + 12px 字号 × 1.2 行高 + 2px 边框 = 30.4px ≥ 24px
    const chipCss = cssRule('mopsTrashChip')
    assert.match(chipCss, /padding:7px 12px/, '胶囊内边距参与命中高度')
    assert.match(chipCss, /font-size:12px/, '胶囊字号参与命中高度')
    assert.match(chipCss, /line-height:1\.2/, '胶囊行高参与命中高度')
    assert.match(cssRule('mopsTrashChip:focus-visible'), /outline:2px solid/, '键盘聚焦必须有可见轮廓（胶囊在深色/浅色底上都要看得见）')
    const chipHeight = 12 * 1.2 + 7 * 2 + 2
    assert.ok(chipHeight >= 24, `胶囊计算高度 ${chipHeight}px < 24px（WCAG 2.5.8）`)
  } finally {
    h.dispose()
    timers.restore()
  }
})
