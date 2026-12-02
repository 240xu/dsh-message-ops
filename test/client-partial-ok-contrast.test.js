/**
 * 0.60.0 · 只读尾窗说明条（`.mopsPartial`）与成功横幅（`.mopsBanner.ok`）对比度。
 *
 * 背景（0.59.0 隔离宿主真机测量）：
 *  1. 超大会话的只读尾窗渲染 `.mopsPartial`，但 `20-host-state.js` 里**没有任何
 *     `.mopsPartial` 规则** → 它继承面板正文色：浅色 `rgb(15,17,21)` on 白底
 *     18.90:1、深色 15.03:1。数值很高，但**形态是普通文本**（13px、padding 0、
 *     无边框、无底色），和「所有写操作被禁用」的严重程度不匹配，没有任何警示层级。
 *  2. `.mopsBanner.ok`（成功横幅）不在 0.59.0 的 warn/err 混色范围内：浅色
 *     正文 `#22c55e` on 6% 绿 wash 实测 **2.11:1**（AA 不达标），深色 6.53:1。
 *
 * 本文件锁住两条修复：
 *  - `.mopsPartial`：横幅级形态（3px warn 左边框 + 6% warn 底色 + warn 混色正文），
 *    文案/i18n 键与 DOM 不变；混色后浅色 5.16:1 / 深色 9.51:1（与 0.59.0 的 warn
 *    横幅同一枚令牌、同一比例，真机实测同值）。
 *  - `.mopsBanner.ok`：同法混 55% 后浅色 5.38:1 / 深色 9.09:1。
 *
 * 数值来源：宿主 `design-platform.css`（0.2.3-alpha.3）的两套 alias→static 映射，
 * 真机 `getComputedStyle` 已核对（见 `docs/verification/2026-12-02-0.60.0-partial-ok-contrast.md`）。
 * 测试不 import 宿主包（插件测试必须离线可跑），所以这里是**有出处的常量表**。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-partial1111-2222-4333-8444-555566667777'
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

// ═══════════════════════════════════════════════════════════════════════════
// 0 · 构建产物里的真实 CSS 规则 + 宿主主题令牌
// ═══════════════════════════════════════════════════════════════════════════

/** 取产物里第一条 `'.<selector>{...}` 声明串（基础规则在 @supports 之前）。 */
function cssRule(selector) {
  const marker = `'.${selector}{`
  const at = src.indexOf(marker)
  assert.ok(at >= 0, `构建产物里找不到 .${selector} 的样式（规则被改名/删除？）`)
  const end = src.indexOf("'", at + marker.length)
  assert.ok(end > at, `.${selector} 的样式字符串未闭合`)
  return src.slice(at + marker.length, end)
}

/** `@supports (color:color-mix(...)){...}` 整块（整条规则是产物里的一个字符串）。 */
function supportsBlock() {
  const hit = src.match(/'(@supports \(color:color-mix[^']*\)\{[^']*\})'/)
  assert.ok(hit, '构建产物里找不到 @supports (color:color-mix(...)) 保护块')
  return hit[1]
}

/** @supports 块里指定选择器的声明串（选择器里的 `.` 需转义）。 */
function supportsRule(selector) {
  const pattern = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\./g, '\\.')
  const hit = supportsBlock().match(new RegExp(pattern + '\\{([^}]*)\\}'))
  assert.ok(hit, `@supports 块里没有 .${selector} 的覆盖规则`)
  return hit[1]
}

/** 声明串里的某条属性值（属性名精确匹配，避免 `color` 命中 `border-left-color`）。 */
function declaration(rule, property) {
  const hit = rule.match(new RegExp('(?:^|;)' + property + ':([^;}]+)'))
  return hit ? hit[1].trim() : null
}

/**
 * 宿主两套主题的 alias 令牌（RGB 数组）。出处见文件头注释。
 * 0.2.3-alpha.3 实测：warn 两套都是 amber-500；success 两套都是 green-500；
 * label-primary 浅色 bluish-1000 / 深色 bluish-50；bg-layer-1 浅色纯白 / 深色 bluish-875。
 */
const THEMES = {
  light: {
    '--dsw-alias-state-warn-primary': [245, 158, 11],
    '--dsw-alias-state-error-primary': [236, 19, 19],
    '--dsw-alias-state-success-primary': [34, 197, 94],
    '--dsw-alias-label-primary': [15, 17, 21],
    '--dsw-alias-bg-layer-1': [255, 255, 255],
  },
  dark: {
    '--dsw-alias-state-warn-primary': [245, 158, 11],
    '--dsw-alias-state-error-primary': [242, 90, 90],
    '--dsw-alias-state-success-primary': [34, 197, 94],
    '--dsw-alias-label-primary': [249, 250, 251],
    '--dsw-alias-bg-layer-1': [35, 35, 36],
  },
}

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/
function parseHex(hex) {
  assert.match(hex, HEX, '兜底色必须是 3/6 位十六进制（不许 currentColor/inherit）' + hex)
  const body = hex.slice(1)
  if (body.length === 3) return [...body].map(c => Number.parseInt(c + c, 16))
  return [0, 2, 4].map(i => Number.parseInt(body.slice(i, i + 2), 16))
}

const VAR_RE = /^var\((--[\w-]+),(#[0-9a-fA-F]{3,8})\)$/
const MIX_RE =
  /^color-mix\(in srgb,var\((--[\w-]+),(#[0-9a-fA-F]{3,8})\) ([\d.]+)%,var\((--[\w-]+),(#[0-9a-fA-F]{3,8})\)\)$/

/** 解析一条 `color:`/`border-left-color:` 值；`theme` 为空对象 = 旧宿主（无令牌）。 */
function resolveColor(value, theme) {
  assert.ok(value, '颜色声明缺失')
  const mix = value.match(MIX_RE)
  if (mix) {
    const left = theme[mix[1]] || parseHex(mix[2])
    const right = theme[mix[4]] || parseHex(mix[5])
    const weight = Number(mix[3]) / 100
    return left.map((channel, i) => channel * weight + right[i] * (1 - weight))
  }
  const one = value.match(VAR_RE)
  assert.ok(one, '颜色必须是 var(--token,#fallback) 或 color-mix(...) 形式：' + value)
  return theme[one[1]] || parseHex(one[2])
}

/** 横幅/说明条底色：硬编码 rgba wash 叠在面板底（bg-layer-1）上的实际可见色。 */
function bannerBackground(rule, theme) {
  const hit = rule.match(/background:rgba\((\d+),(\d+),(\d+),([\d.]+)\)/)
  assert.ok(hit, '.mopsBanner / .mopsPartial 底色必须是硬编码 rgba wash（0.57.0 决策）')
  const wash = [Number(hit[1]), Number(hit[2]), Number(hit[3])]
  const alpha = Number(hit[4])
  const base = theme['--dsw-alias-bg-layer-1']
  return wash.map((channel, i) => channel * alpha + base[i] * (1 - alpha))
}

const linear = channel => {
  const c = channel / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
const luminance = rgb => 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])
/** WCAG 2.x 对比度。 */
function contrast(foreground, background) {
  const a = luminance(foreground)
  const b = luminance(background)
  const [hi, lo] = a > b ? [a, b] : [b, a]
  return (hi + 0.05) / (lo + 0.05)
}

const ratioOf = (rule, colorValue, theme) => contrast(resolveColor(colorValue, theme), bannerBackground(rule, theme))
const fmt = n => n.toFixed(2) + ':1'
const round2 = rgb => rgb.map(channel => Math.round(channel * 100) / 100)

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 只读说明条：浅色（基础规则 1.99 → 混色 5.16）
// ═══════════════════════════════════════════════════════════════════════════
test('浅色：只读说明条基础规则回落宿主 warn 原色（1.99:1），混色后 5.16:1 过 AA', () => {
  const rule = cssRule('mopsPartial')
  assert.equal(declaration(rule, 'padding'), '7px 18px', '说明条复用横幅级内边距（与 .mopsBanner 一致）')
  assert.equal(declaration(rule, 'font-size'), '11px', '说明条复用横幅级字号（与 .mopsBanner 一致）')
  assert.equal(
    declaration(rule, 'border-left'),
    '3px solid var(--dsw-alias-state-warn-primary,#9a6500)',
    '左侧 3px warn 色边框是警示层级的装饰载体（旧引擎回落到显式兜底色）',
  )
  assert.equal(declaration(rule, 'background'), 'rgba(154,101,0,.06)', 'warn 底色 tint 与 .mopsBanner.warn 同一枚 wash')

  // 基础规则（@supports 之外）必须可解析：旧浏览器/旧宿主走它，绝不能是继承色/黑
  const rawColor = declaration(rule, 'color')
  assert.match(rawColor, VAR_RE, '基础规则必须是 var(--token,#fallback)')
  assert.doesNotMatch(rawColor, /color-mix/, '基础规则不得使用 color-mix（@supports 之外的回落面）')
  const raw = ratioOf(rule, rawColor, THEMES.light)
  assert.ok(
    Math.abs(raw - 1.99) < 0.02,
    `浅色基础规则（宿主 warn 原色）实测应为 1.99:1（与 0.59.0 warn 横幅同值），算得 ${fmt(raw)}`,
  )

  // 混色后正文过 AA（普通文本 4.5:1），真机值 5.16
  const mix = declaration(supportsRule('mopsPartial'), 'color')
  const mixed = ratioOf(rule, mix, THEMES.light)
  assert.ok(mixed >= 4.5, `浅色混色正文 ${fmt(mixed)} < 4.5:1（AA 普通文本）`)
  assert.ok(mixed > 5.0 && mixed < 5.4, `浅色混色正文应落在 ${fmt(mixed)}（真机 5.16）`)

  // 3px 边框用同一混色：非文本 3:1 门槛也过（1.99 → 5.16）
  const border = declaration(supportsRule('mopsPartial'), 'border-left-color')
  assert.deepEqual(resolveColor(border, THEMES.light), resolveColor(mix, THEMES.light), '边框与正文同一混色')
  assert.ok(ratioOf(rule, border, THEMES.light) >= 3, '浅色 warn 边框对底色必须 ≥3:1（WCAG 1.4.11 非文本）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · 只读说明条：深色（混色 9.51）
// ═══════════════════════════════════════════════════════════════════════════
test('深色：只读说明条混色 9.51:1，边框同值过 3:1，不能把正文压暗到 AA 以下', () => {
  const rule = cssRule('mopsPartial')
  const raw = ratioOf(rule, declaration(rule, 'color'), THEMES.dark)
  assert.ok(Math.abs(raw - 6.93) < 0.02, `深色基础规则（宿主 warn 原色）实测应为 6.93:1，算得 ${fmt(raw)}`)

  const mix = declaration(supportsRule('mopsPartial'), 'color')
  const mixed = ratioOf(rule, mix, THEMES.dark)
  assert.ok(mixed >= 4.5, `深色混色正文 ${fmt(mixed)} < 4.5:1`)
  assert.ok(mixed > 9 && mixed < 10, `深色混色正文应落在 ${fmt(mixed)}（真机 9.51）`)
  assert.ok(ratioOf(rule, declaration(supportsRule('mopsPartial'), 'border-left-color'), THEMES.dark) >= 3)
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 成功横幅：浅色 2.11 → 5.38
// ═══════════════════════════════════════════════════════════════════════════
test('浅色：.mopsBanner.ok 裸 success 令牌 2.11:1 不达 AA，混 55% 后 5.38:1', () => {
  const rule = cssRule('mopsBanner.ok')
  assert.equal(
    rule,
    'color:var(--dsw-alias-state-success-primary,#2f7d4a);background:rgba(47,125,74,.06)}',
    '.mopsBanner.ok 基础规则必须逐字保持 0.59.0 原样（只在 @supports 里加混色）',
  )
  const raw = ratioOf(rule, declaration(rule, 'color'), THEMES.light)
  assert.ok(Math.abs(raw - 2.11) < 0.02, `浅色 ok 裸令牌实测应为 2.11:1，算得 ${fmt(raw)} —— 令牌表或底色合成错了`)
  assert.ok(raw < 4.5, '修复前提：裸 success 令牌在浅色主题确实低于 AA 4.5:1')

  const mix = declaration(supportsRule('mopsBanner.ok'), 'color')
  const mixed = ratioOf(rule, mix, THEMES.light)
  assert.ok(mixed >= 4.5, `浅色 ok 混色后 ${fmt(mixed)} < 4.5:1（AA 普通文本）`)
  assert.ok(mixed > 5.2 && mixed < 5.6, `浅色 ok 混色后应落在 ${fmt(mixed)}（真机 5.38）`)
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · 成功横幅：深色 6.53 → 9.09
// ═══════════════════════════════════════════════════════════════════════════
test('深色：.mopsBanner.ok 裸令牌 6.53:1，混色后 9.09:1', () => {
  const rule = cssRule('mopsBanner.ok')
  const raw = ratioOf(rule, declaration(rule, 'color'), THEMES.dark)
  assert.ok(Math.abs(raw - 6.53) < 0.02, `深色 ok 裸令牌实测应为 6.53:1，算得 ${fmt(raw)}`)

  const mix = declaration(supportsRule('mopsBanner.ok'), 'color')
  const mixed = ratioOf(rule, mix, THEMES.dark)
  assert.ok(mixed >= 4.5, `深色 ok 混色后 ${fmt(mixed)} < 4.5:1`)
  assert.ok(mixed > 8.9 && mixed < 9.3, `深色 ok 混色后应落在 ${fmt(mixed)}（真机 9.09）`)
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · @supports 保护 + 顺序 + 显式兜底（旧宿主 / 旧浏览器都不许出现继承色）
// ═══════════════════════════════════════════════════════════════════════════
test('@supports 保护：覆盖块在基础规则之后；旧宿主落到显式兜底色（且仍过 AA），不继承/不变黑', () => {
  // 覆盖必须写在所有基础规则之后，否则同特异性下基础规则会反向盖掉混色
  const supportsAt = src.indexOf('@supports (color:color-mix')
  for (const selector of ['mopsPartial', 'mopsBanner.ok', 'mopsBanner.warn', 'mopsBanner.err']) {
    assert.ok(
      supportsAt > src.indexOf(`'.${selector}{`),
      `@supports 覆盖块必须排在 .${selector} 基础规则之后（cascade 顺序）`,
    )
  }
  assert.match(supportsBlock(), /^@supports \(color:color-mix\(in srgb,red 50%,blue\)\)\{/, '必须是 color-mix 特性查询')

  // 基础规则（@supports 之外）不得含 color-mix：旧浏览器/旧宿主走的就是它
  for (const selector of ['mopsPartial', 'mopsBanner.ok', 'mopsBanner.warn', 'mopsBanner.err']) {
    assert.doesNotMatch(declaration(cssRule(selector), 'color'), /color-mix/, `.${selector} 基础规则不得使用 color-mix`)
  }

  // 显式兜底：混色里每个 var() 都带十六进制兜底；没有任何「裸 var()」
  const mixText = supportsRule('mopsPartial') + supportsRule('mopsBanner.ok')
  const varCalls = mixText.match(/var\(/g) || []
  const fallbackCalls = mixText.match(/var\(--[\w-]+,#[0-9a-fA-F]{3,8}\)/g) || []
  assert.equal(fallbackCalls.length, varCalls.length, '每个 var() 都必须带显式兜底色（否则令牌缺失 → 声明失效 → 继承色）')
  assert.doesNotMatch(mixText, /currentColor|inherit|unset|revert|black\b/i, '兜底不许指向继承色/黑')

  // 旧宿主（完全没有 --dsw-* 令牌）：基础规则与混色都退化成显式色值
  const oldHost = {}
  const mixOf = (x, y) => x.map((channel, i) => channel * 0.55 + y[i] * 0.45)
  assert.deepEqual(resolveColor(declaration(cssRule('mopsPartial'), 'color'), oldHost), parseHex('#9a6500'))
  assert.deepEqual(
    round2(resolveColor(declaration(supportsRule('mopsPartial'), 'color'), oldHost)),
    round2(mixOf(parseHex('#9a6500'), parseHex('#0f1115'))),
  )
  assert.notDeepEqual(resolveColor(declaration(supportsRule('mopsPartial'), 'color'), oldHost), [0, 0, 0])
  assert.deepEqual(resolveColor(declaration(cssRule('mopsBanner.ok'), 'color'), oldHost), parseHex('#2f7d4a'))
  assert.deepEqual(
    round2(resolveColor(declaration(supportsRule('mopsBanner.ok'), 'color'), oldHost)),
    round2(mixOf(parseHex('#2f7d4a'), parseHex('#0f1115'))),
  )
  assert.notDeepEqual(resolveColor(declaration(supportsRule('mopsBanner.ok'), 'color'), oldHost), [0, 0, 0])

  // 旧宿主的兜底色本身就是 AA 可读的（#9a6500 4.59:1 / #2f7d4a 4.68:1），
  // 不是「先变黑再等新浏览器」。旧宿主缺 bg-layer-1，按浅色白底合成。
  const legacyBg = { '--dsw-alias-bg-layer-1': [255, 255, 255] }
  assert.ok(ratioOf(cssRule('mopsPartial'), declaration(cssRule('mopsPartial'), 'color'), legacyBg) >= 4.5)
  assert.ok(ratioOf(cssRule('mopsBanner.ok'), declaration(cssRule('mopsBanner.ok'), 'color'), legacyBg) >= 4.5)

  // 旧浏览器（有令牌、不支持 color-mix）：基础规则解析成宿主原色 → 与 0.59.0 完全一致
  assert.deepEqual(
    resolveColor(declaration(cssRule('mopsBanner.ok'), 'color'), THEMES.light),
    THEMES.light['--dsw-alias-state-success-primary'],
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 6 · 排版/尺寸冻结：横幅排版与 0.59.0 一致，说明条复用同一套横幅级排版
// ═══════════════════════════════════════════════════════════════════════════
test('冻结：.mopsBanner 排版与 .mopsBanner.ok 基础规则不变；.mopsPartial 复用横幅级 padding/font-size', () => {
  const banner = cssRule('mopsBanner')
  assert.equal(
    banner,
    'padding:7px 18px;font-size:11px;border-bottom:1px solid var(--dsw-alias-border-l1,#efefef)}',
    '横幅排版（内边距/字号/底边）必须保持 0.59.0 原样',
  )
  const partial = cssRule('mopsPartial')
  assert.equal(declaration(partial, 'padding'), declaration(banner, 'padding'), '说明条内边距 = 横幅内边距')
  assert.equal(declaration(partial, 'font-size'), declaration(banner, 'font-size'), '说明条字号 = 横幅字号')
  assert.doesNotMatch(partial, /font-weight|opacity/, '说明条不得声明字重/透明度（不靠压暗规避对比度）')

  // @supports 块里：横幅覆盖只许写 color；说明条只许写 color / border-left-color
  const block = supportsBlock()
  for (const kind of ['warn', 'err', 'ok']) {
    const decls = [...supportsRule('mopsBanner.' + kind).matchAll(/(?:^|;)([a-z-]+):/g)].map(m => m[1])
    assert.deepEqual(decls, ['color'], `.mopsBanner.${kind} 的 @supports 覆盖只许写 color`)
  }
  const partialDecls = [...supportsRule('mopsPartial').matchAll(/(?:^|;)([a-z-]+):/g)].map(m => m[1])
  assert.deepEqual(partialDecls, ['color', 'border-left-color'], '.mopsPartial 的 @supports 覆盖只许写正文色与边框色')
  assert.doesNotMatch(block, /font-weight|font-size|padding|line-height|opacity/, '@supports 块不得改排版/透明度')
})

// ═══════════════════════════════════════════════════════════════════════════
// 7 · 真执行：只读尾窗渲染 .mopsPartial 且写操作仍全部禁用（行为不变）
// ═══════════════════════════════════════════════════════════════════════════
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const row = (seq, role, extra = {}) => ({
  seq,
  role,
  visible: true,
  shadowed: false,
  snippet: '消息摘要' + seq,
  fullText: '消息全文' + seq,
  time: 1790000000000 + seq,
  ...extra,
})
const ROWS = [row(2, 'user'), row(3, 'assistant'), row(4, 'user')]

function backend({ partial = null } = {}) {
  const calls = []
  const fetch = async (url, init) => {
    const s = String(url)
    calls.push({ url: s, init })
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: SID, title: '尾窗会话', confirmTitle: '尾窗会话' },
        running: false,
        total: ROWS.length,
        messages: ROWS,
        ...(partial || {}),
      })
    }
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '消息全文' })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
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
const openPanel = h => h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '尾窗会话' } }))
const nodeByClass = (h, className) => h.findAll(n => n.props && n.props.className === className)[0]
const banner = (h, kind) => nodeByClass(h, 'mopsBanner ' + kind)
const rowNode = (h, seq) => h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
const buttonByText = (h, re) => h.findAll(n => n.type === 'button' && re.test(h.textOf(n)))[0]

test('真执行：只读尾窗渲染 .mopsPartial（status/polite），写按钮仍 disabled、不冒用 warn 横幅', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel({ partial: { partial: true, partialReason: 'log-too-large', partialWindowBytes: 2050528 } })
  try {
    await h.settle()
    openPanel(h)
    await h.settle()

    const note = nodeByClass(h, 'mopsPartial')
    assert.ok(note, '只读尾窗必须渲染页内说明条（.mopsPartial）')
    assert.equal(note.props.role, 'status', '说明条是可播报状态，不是警报')
    assert.equal(note.props['aria-live'], 'polite', '说明条保持 polite 播报（0.52.0 契约）')
    assert.match(h.textOf(note), /只读/, '说明条必须说明「只读」；文案/i18n 键不变')
    assert.match(h.textOf(note), /2\.0MB/, '说明条仍带实际窗口大小（{size} 插值不变）')

    // 行为不变：只读下「删除整条会话」与行级写动作全部 disabled
    const del = buttonByText(h, /删除整条会话/)
    assert.ok(del, '会话 tab 必须有「删除整条会话」按钮')
    assert.equal(del.props.disabled, true, '只读尾窗下整会话删除必须禁用')
    assert.match(String(del.props.title), /只读模式/, '禁用原因要写进 title（鼠标可见）')

    h.click(rowNode(h, 2))
    await h.settle()
    const revert = buttonByText(h, /回滚到此条/)
    assert.ok(revert, '选中行后应出现行级回滚按钮')
    assert.equal(revert.props.disabled, true, '只读尾窗下行级回滚必须禁用（行为不变）')

    assert.equal(banner(h, 'warn'), undefined, '尾窗状态不渲染 .mopsBanner.warn —— warn 的真实触发条件是 running')
    assert.equal(banner(h, 'ok'), undefined, '只读状态不渲染成功横幅')
  } finally {
    h.dispose()
    timers.restore()
  }
})
