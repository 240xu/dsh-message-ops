/**
 * 0.59.0 · 面板横幅正文对比度（真机 1.99:1 → AA 的回归锁）。
 *
 * 背景：宿主把 `--dsw-alias-state-warn-primary`（amber-500 #f59e0b）与
 * `--dsw-alias-state-error-primary`（浅色 red-600 #ec1313）直接当**正文色**用。
 * 隔离宿主 0.2.3-alpha.3 + 真实 Chrome 实测（getComputedStyle，非从 CSS 估）：
 *   · 浅色：warn **1.99:1**、err 4.13:1 —— 11px 正文属普通文本，低于 WCAG 2.1 AA 4.5:1；
 *   · 深色：warn 6.93:1、err 4.58:1。
 * 0.59.0 在**同一枚令牌**上向正文色 label-primary 混 55%，真机实测变成
 *   浅色 warn 5.16:1 / err 8.95:1；深色 9.51:1 / 7.59:1，且 padding / font-size /
 *   边框全部未变（视觉只动颜色）。
 *
 * 本文件做两件事：
 *  1. **静态**：从构建产物 `src/client.js` 取出实际 CSS 规则，按宿主主题令牌解析
 *     `var()` / `color-mix()`，用 WCAG 相对亮度公式算浅/深两套主题的对比度；锁住
 *     `@supports` 保护、显式兜底色（不许出现「变量缺失 → 继承色/黑」）与「ok/排版不变」。
 *  2. **真执行**：用最小 React 运行时挂载面板，锁住 warn（running）/ err（动作失败）
 *     两种横幅真的渲染，以及尾窗只读状态下渲染的是 `.mopsPartial` 而非 warn 横幅
 *     （0.58.0 真机结论：`partialReason:'log-too-large'` 不触发 `.mopsBanner.warn`，
 *     它只禁用写动作；warn 横幅的真实触发条件是服务端 `running:true`）。
 *
 * 主题令牌取值来自宿主 `dsh-client-ui-theme/src/styles/design-platform.css`
 * （0.2.3-alpha.3）：`body` 浅色 / `body[data-ds-dark-theme]` 深色两套 alias→static 映射。
 * 测试不 import 宿主包（插件测试必须离线可跑），所以这里是**有出处的常量表**；
 * 宿主改色时这张表与该文件里的实测值一起更新。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-banner1111-2222-4333-8444-555566667777'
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

/** @supports 块里 `.mopsBanner.<kind>` 的声明串。 */
function supportsRule(kind) {
  const hit = supportsBlock().match(new RegExp(`\\.mopsBanner\\.${kind}\\{([^}]*)\\}`))
  assert.ok(hit, `@supports 块里没有 .mopsBanner.${kind} 的覆盖规则`)
  return hit[1]
}

/** 声明串里的某条属性值。 */
function declaration(rule, property) {
  const hit = rule.match(new RegExp(property + ':([^;}]+)'))
  return hit ? hit[1].trim() : null
}

/**
 * 宿主两套主题的 alias 令牌（RGB 数组）。出处见文件头注释。
 * `--dsw-alias-state-warn-primary` 两套都是 amber-500；error 浅色 red-600 / 深色 red-400；
 * label-primary 浅色 bluish-1000 / 深色 bluish-50；bg-layer-1 浅色纯白 / 深色 bluish-875。
 */
const THEMES = {
  light: {
    '--dsw-alias-state-warn-primary': [245, 158, 11],
    '--dsw-alias-state-error-primary': [236, 19, 19],
    '--dsw-alias-label-primary': [15, 17, 21],
    '--dsw-alias-bg-layer-1': [255, 255, 255],
  },
  dark: {
    '--dsw-alias-state-warn-primary': [245, 158, 11],
    '--dsw-alias-state-error-primary': [242, 90, 90],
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

/** 解析一条 `color:` 值：`var()` 或 `color-mix()`；`theme` 为空对象 = 旧宿主（无令牌）。 */
function resolveColor(value, theme) {
  assert.ok(value, 'color 声明缺失')
  const mix = value.match(MIX_RE)
  if (mix) {
    const left = theme[mix[1]] || parseHex(mix[2])
    const right = theme[mix[4]] || parseHex(mix[5])
    const weight = Number(mix[3]) / 100
    return left.map((channel, i) => channel * weight + right[i] * (1 - weight))
  }
  const one = value.match(VAR_RE)
  assert.ok(one, 'color 必须是 var(--token,#fallback) 或 color-mix(...) 形式：' + value)
  return theme[one[1]] || parseHex(one[2])
}

/** 横幅底色：硬编码 rgba wash 叠在面板底（bg-layer-1）上的实际可见色。 */
function bannerBackground(rule, theme) {
  const hit = rule.match(/background:rgba\((\d+),(\d+),(\d+),([\d.]+)\)/)
  assert.ok(hit, '.mopsBanner 底色必须是硬编码 rgba wash（0.57.0 决策：不跟令牌走）')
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

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 浅色主题：裸 host token 不达标 → 混色后达标
// ═══════════════════════════════════════════════════════════════════════════
test('浅色主题：warn 1.99 / err 4.13 都不达 AA；混色后 5.16 / 8.95（真机同值）', () => {
  const light = THEMES.light
  const warnRule = cssRule('mopsBanner.warn')
  const errRule = cssRule('mopsBanner.err')
  const rawWarn = ratioOf(warnRule, declaration(warnRule, 'color'), light)
  const rawErr = ratioOf(errRule, declaration(errRule, 'color'), light)

  // 修复动机：这两条是 0.57.0「与宿主同口径」的真实观感，必须仍能复现出低值 ——
  // 否则说明测试读错了令牌（例如把 label-primary 当成了宿主正文色）。
  assert.ok(
    Math.abs(rawWarn - 1.99) < 0.02,
    `浅色 warn 裸 host token 实测应为 1.99:1（真机值），算得 ${fmt(rawWarn)} —— 令牌表或底色合成错了`,
  )
  assert.ok(Math.abs(rawErr - 4.13) < 0.02, `浅色 err 裸 host token 实测应为 4.13:1，算得 ${fmt(rawErr)}`)
  assert.ok(rawWarn < 4.5 && rawErr < 4.5, '修复前提：裸令牌在浅色主题确实低于 AA 4.5:1')

  const mixWarn = declaration(supportsRule('warn'), 'color')
  const mixErr = declaration(supportsRule('err'), 'color')
  const warn = ratioOf(warnRule, mixWarn, light)
  const err = ratioOf(errRule, mixErr, light)
  assert.ok(warn >= 4.5, `浅色 warn 混色后 ${fmt(warn)} < 4.5:1（AA 普通文本）`)
  assert.ok(err >= 7, `浅色 err 混色后 ${fmt(err)} < 7:1（红色语义更重，按 7:1 锁）`)
  assert.ok(warn < rawWarn + 10 && warn > 4.9 && warn < 5.4, `浅色 warn 实测落在 ${fmt(warn)}（真机 5.16）`)
  assert.ok(err > 8.5 && err < 9.4, `浅色 err 实测落在 ${fmt(err)}（真机 8.95）`)
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · 深色主题：混色只会更亮，仍要 ≥4.5（真机 9.51 / 7.59）
// ═══════════════════════════════════════════════════════════════════════════
test('深色主题：warn 9.51 / err 7.59，混色不能把正文压暗到 AA 以下', () => {
  const dark = THEMES.dark
  const warnRule = cssRule('mopsBanner.warn')
  const errRule = cssRule('mopsBanner.err')
  const rawWarn = ratioOf(warnRule, declaration(warnRule, 'color'), dark)
  const rawErr = ratioOf(errRule, declaration(errRule, 'color'), dark)
  assert.ok(Math.abs(rawWarn - 6.93) < 0.02, `深色 warn 裸 token 实测应为 6.93:1，算得 ${fmt(rawWarn)}`)
  assert.ok(Math.abs(rawErr - 4.58) < 0.02, `深色 err 裸 token 实测应为 4.58:1，算得 ${fmt(rawErr)}`)

  const warn = ratioOf(warnRule, declaration(supportsRule('warn'), 'color'), dark)
  const err = ratioOf(errRule, declaration(supportsRule('err'), 'color'), dark)
  assert.ok(warn >= 4.5, `深色 warn 混色后 ${fmt(warn)} < 4.5:1`)
  assert.ok(err >= 4.5, `深色 err 混色后 ${fmt(err)} < 4.5:1`)
  assert.ok(warn > 9 && warn < 10, `深色 warn 实测落在 ${fmt(warn)}（真机 9.51）`)
  assert.ok(err > 7 && err < 8, `深色 err 实测落在 ${fmt(err)}（真机 7.59）`)
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · @supports 保护 + 显式兜底（旧宿主 / 旧浏览器都不许出现继承色）
// ═══════════════════════════════════════════════════════════════════════════
test('@supports 保护：旧浏览器回落到原始宿主色；旧宿主缺令牌时落到显式色值而非继承/黑', () => {
  // 覆盖必须写在基础规则之后，否则同特异性下基础规则会反向盖掉混色
  assert.ok(
    src.indexOf('@supports (color:color-mix') > src.indexOf("'.mopsBanner.err{"),
    '@supports 覆盖块必须排在 .mopsBanner 基础规则之后（cascade 顺序）',
  )
  assert.match(supportsBlock(), /^@supports \(color:color-mix\(in srgb,red 50%,blue\)\)\{/, '必须是 color-mix 特性查询')

  // 基础规则（@supports 之外）不得含 color-mix：旧浏览器/旧宿主走的就是它
  for (const rule of [cssRule('mopsBanner.warn'), cssRule('mopsBanner.err')]) {
    const color = declaration(rule, 'color')
    assert.doesNotMatch(color, /color-mix/, '基础规则不得使用 color-mix（@supports 之外的回落面）')
    assert.match(color, VAR_RE, '基础规则必须是 var(--token,#fallback)')
  }

  // 显式兜底：混色里每个 var() 都带十六进制兜底；没有任何「裸 var()」
  const mixText = supportsRule('warn') + supportsRule('err')
  const varCalls = mixText.match(/var\(/g) || []
  const fallbackCalls = mixText.match(/var\(--[\w-]+,#[0-9a-fA-F]{3,8}\)/g) || []
  assert.equal(fallbackCalls.length, varCalls.length, '每个 var() 都必须带显式兜底色（否则令牌缺失 → 声明失效 → 继承色）')
  assert.doesNotMatch(mixText, /currentColor|inherit|unset|revert|black\b/i, '兜底不许指向继承色/黑')

  // 旧宿主（完全没有 --dsw-* 令牌）：混色表达式退化成两个显式兜底色的混合 ——
  // 仍是确定的可计算结果，绝不会落到继承色/黑（那会让横幅变成与正文同色）。
  const oldHost = {}
  const mixOf = (x, y) => x.map((channel, i) => channel * 0.55 + y[i] * 0.45)
  const round2 = rgb => rgb.map(channel => Math.round(channel * 100) / 100)
  assert.deepEqual(
    round2(resolveColor(declaration(supportsRule('warn'), 'color'), oldHost)),
    round2(mixOf(parseHex('#9a6500'), parseHex('#0f1115'))),
  )
  assert.deepEqual(
    round2(resolveColor(declaration(supportsRule('err'), 'color'), oldHost)),
    round2(mixOf(parseHex('#c63b32'), parseHex('#0f1115'))),
  )
  assert.notDeepEqual(resolveColor(declaration(supportsRule('warn'), 'color'), oldHost), [0, 0, 0])
  // 基础规则同样可算：旧宿主 → 原宿主兜底色（这就是「旧浏览器的观感」）
  assert.deepEqual(resolveColor(declaration(cssRule('mopsBanner.warn'), 'color'), oldHost), parseHex('#9a6500'))
  assert.deepEqual(resolveColor(declaration(cssRule('mopsBanner.err'), 'color'), oldHost), parseHex('#c63b32'))
  // 旧浏览器（有令牌、不支持 color-mix）：基础规则解析成宿主原色 → 与 0.58.0 完全一致
  assert.deepEqual(resolveColor(declaration(cssRule('mopsBanner.warn'), 'color'), THEMES.light), THEMES.light['--dsw-alias-state-warn-primary'])
  assert.deepEqual(resolveColor(declaration(cssRule('mopsBanner.err'), 'color'), THEMES.light), THEMES.light['--dsw-alias-state-error-primary'])
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · 视觉只动颜色：ok 横幅与排版/字重/内边距冻结
// ═══════════════════════════════════════════════════════════════════════════
test('冻结：.mopsBanner 排版、.mopsBanner.ok 与 warn/err 底色都不变，混色块只许写 color', () => {
  assert.equal(
    cssRule('mopsBanner'),
    'padding:7px 18px;font-size:11px;border-bottom:1px solid var(--dsw-alias-border-l1,#efefef)}',
    '横幅排版（内边距/字号/底边）必须保持不变',
  )
  assert.equal(
    cssRule('mopsBanner.ok'),
    'color:var(--dsw-alias-state-success-primary,#2f7d4a);background:rgba(47,125,74,.06)}',
    '.mopsBanner.ok 不在本任务范围内，必须逐字保持 0.58.0 原样',
  )
  assert.equal(declaration(cssRule('mopsBanner.warn'), 'background'), 'rgba(154,101,0,.06)', 'warn 底色不变')
  assert.equal(declaration(cssRule('mopsBanner.err'), 'background'), 'rgba(198,59,50,.06)', 'err 底色不变')

  // @supports 块里横幅覆盖只允许 color 声明：一旦混进 padding/border/font-* 就是
  // 「视觉不止颜色变了」。0.60.0 起同一块还包含 `.mopsPartial` 的 color 与
  // border-left-color（只读说明条），那条规则由 client-partial-ok-contrast.test.js
  // 单独锁；这里先把它摘掉，只冻结横幅的覆盖面。
  const block = supportsBlock()
  const bannerOnly = block.replace(/\.mopsPartial\{[^}]*\}/g, '')
  for (const kind of ['warn', 'err', 'ok']) {
    const rule = bannerOnly.match(new RegExp(`\\.mopsBanner\\.${kind}\\{([^}]*)\\}`))
    assert.ok(rule, `@supports 块里没有 .mopsBanner.${kind} 的覆盖规则`)
    assert.match(rule[1], /^color:[^;]+$/, `.mopsBanner.${kind} 的覆盖只许一条 color 声明`)
  }
  assert.doesNotMatch(bannerOnly, /font-weight|font-size|padding|border|line-height|opacity/, '@supports 块的横幅覆盖不得改排版/边框/透明度')
  assert.doesNotMatch(cssRule('mopsBanner'), /font-weight/, '横幅不得声明 font-weight（保持宿主默认字重）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · 真执行：两种横幅都真的渲染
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

function backend({ running = false, partial = null, revertStatus = 200 } = {}) {
  const calls = []
  const fetch = async (url, init) => {
    const s = String(url)
    calls.push({ url: s, init })
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: SID, title: 'Banner 会话', confirmTitle: 'Banner 会话' },
        running,
        total: ROWS.length,
        messages: ROWS,
        ...(partial || {}),
      })
    }
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '消息全文' })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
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
const openPanel = h => h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: 'Banner 会话' } }))
const nodeByClass = (h, className) => h.findAll(n => n.props && n.props.className === className)[0]
const banner = (h, kind) => nodeByClass(h, 'mopsBanner ' + kind)
const rowNode = (h, seq) => h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
const buttonByText = (h, re) => h.findAll(n => n.type === 'button' && re.test(h.textOf(n)))[0]

test('真执行：服务端说 running 时渲染 warn 横幅；回滚失败时渲染 role=alert 的 err 横幅', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel({ running: true })
  try {
    await h.settle()
    openPanel(h)
    await h.settle()
    const warn = banner(h, 'warn')
    assert.ok(warn, 'running=true 必须渲染页内 warn 横幅（不能只靠 disabled 按钮暗示）')
    assert.match(h.textOf(warn), /会话正在运行/, 'warn 横幅必须说明为什么不能操作')
    assert.equal(banner(h, 'err'), undefined, '正常状态不得同时出现错误横幅')
    assert.equal(warn.props.disabled, undefined, '横幅不是控件，不得带 disabled')
    assert.equal(warn.props['aria-disabled'], undefined, '横幅不是控件，不得带 aria-disabled')
  } finally {
    h.dispose()
    timers.restore()
  }

  const timers2 = quarantineTimers()
  const { h: h2 } = mountPanel({ revertStatus: 500 })
  try {
    await h2.settle()
    openPanel(h2)
    await h2.settle()
    h2.click(rowNode(h2, 2))
    await h2.settle()
    h2.click(buttonByText(h2, /回滚到此条/))
    await h2.settle()
    h2.click(buttonByText(h2, /确认回滚/))
    await h2.settle()
    const err = banner(h2, 'err')
    assert.ok(err, '动作网络失败必须渲染 err 横幅（页内可见，不是只弹 toast）')
    assert.equal(err.props.role, 'alert', '错误横幅必须是 role=alert（读屏立刻播报）')
    assert.match(h2.textOf(err), /revert boom/, 'err 横幅要带失败原因')
    assert.equal(err.props.disabled, undefined, '横幅不是控件，不得带 disabled')
  } finally {
    h2.dispose()
    timers2.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 6 · 尾窗只读状态：渲染的是 .mopsPartial，不是 warn 横幅（0.58.0 真机结论）
// ═══════════════════════════════════════════════════════════════════════════
test('尾窗只读：渲染 .mopsPartial 说明条并禁用整会话删除，不冒用 warn 横幅', async () => {
  const timers = quarantineTimers()
  const { h } = mountPanel({ partial: { partial: true, partialReason: 'log-too-large', partialWindowBytes: 1965570 } })
  try {
    await h.settle()
    openPanel(h)
    await h.settle()

    const note = nodeByClass(h, 'mopsPartial')
    assert.ok(note, '只读尾窗必须渲染页内说明条（0.52.0 的 .mopsPartial）')
    assert.equal(note.props.role, 'status', '说明条是可播报状态，不是警报')
    assert.match(h.textOf(note), /只读/, '说明条必须说明「只读」')
    assert.equal(banner(h, 'warn'), undefined, '尾窗状态并不渲染 .mopsBanner.warn —— warn 横幅的真实触发条件是 running')

    const del = h.findAll(n => n.type === 'button' && /删除整条会话/.test(h.textOf(n)))[0]
    assert.ok(del, '会话 tab 必须有「删除整条会话」按钮')
    assert.equal(del.props.disabled, true, '只读尾窗下整会话删除必须禁用')
    assert.match(String(del.props.title), /只读模式/, '禁用原因要写进 title（鼠标可见）')
  } finally {
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 7 · disabled 不适用说明（WCAG 1.4.3 豁免只覆盖「非活动的用户界面组件」）
// ═══════════════════════════════════════════════════════════════════════════
test('disabled 不适用：横幅是信息性文本，不是被禁用的控件，豁免不成立', () => {
  // WCAG 2.1 1.4.3 明确豁免「非活动的用户界面组件」。横幅是纯文本容器：
  // 没有任何 disabled / aria-disabled 状态，也没有「变灰」的 opacity 规则 ——
  // 它永远处于活动状态，因此必须满足 4.5:1。这里把这条判定锁成源码断言，
  // 防止有人「用 opacity 压暗横幅来规避对比度门槛」。
  assert.doesNotMatch(cssRule('mopsBanner'), /opacity/, '横幅不得声明 opacity（信息性文本不适用 disabled 豁免）')
  assert.doesNotMatch(cssRule('mopsBanner.warn'), /opacity/, 'warn 横幅不得靠 opacity 压暗')
  assert.doesNotMatch(cssRule('mopsBanner.err'), /opacity/, 'err 横幅不得靠 opacity 压暗')

  // 与「确实被禁用」的控件对照：按钮的禁用态才有 opacity，且它是控件不是正文
  assert.match(cssRule('mopsAction:disabled'), /opacity:/, '控件禁用态才有 opacity 处理（对照项）')
})
