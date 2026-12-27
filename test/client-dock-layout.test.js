/**
 * 0.79.x · 回撤贴条（conversation.input.dock）布局回归锁。
 *
 * 真机根因：
 *   1. `conversation.input.dock` 按 priority → order 升序渲染，order 越大越靠近输入卡。
 *      官方/已装 dock：Todo 0、Forge 5、Goal 10、Queue 20、Timeline 20。
 *      贴条曾注册 order:10，结果夹在 Goal 与 Timeline 之间，不在输入卡正上方。
 *   2. 官方独立 dock 卡片统一 `box-sizing:border-box` +
 *      `width:calc(100% - 2*side-clearance - 4*dock-inset)` +
 *      `max-width:calc(card-max-width - 4*dock-inset)`；旧 `.mopsRd` 用
 *      `width:100%` + `max-width:var(--dsh-composer-card-max-width)` 且 content-box，
 *      真机实测比输入卡宽 34px（x=280..707 vs 296..689），390px 窄屏溢出 2px。
 *   3. 贴条移到最末后，紧邻的 QueueDock 自带的负 margin-bottom（原本贴输入卡用）
 *      会让两个卡片重叠 3px，必须在 composer dock 槽内中和。
 *
 * 负控都在 mkdtemp 临时副本上做，不碰工作区真文件；参见 gates-i18n-endpoints.test.js。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { blockAt, flat, readSource } from './_source.js'

const src = readSource()

/** 官方/已装宿主当前已知的 conversation.input.dock 注册 order（Todo/Forge/Goal/Queue/Timeline）。 */
const OFFICIAL_DOCK_ORDERS = Object.freeze([0, 5, 10, 20, 20])
const MAX_OFFICIAL_DOCK_ORDER = Math.max(...OFFICIAL_DOCK_ORDERS)

/** 取出 INPUT_DOCK_SLOT 注册的 options 对象（大括号配平；与缩进/字段顺序无关）。 */
function inputDockOptionsBlock(source) {
  const at = source.indexOf('ctx.slots.inject(INPUT_DOCK_SLOT')
  if (at < 0) return null
  const rest = source.slice(at)
  const brace = rest.indexOf('{')
  if (brace < 0) return null
  return blockAt(rest.slice(brace), '{')
}

/** 从源码里解析贴条注册 order；解析不到返回 null。 */
function inputDockOrder(source) {
  const block = inputDockOptionsBlock(source)
  if (!block) return null
  const m = block.match(/\border\s*:\s*(-?\d+(?:\.\d+)?)/)
  return m ? Number(m[1]) : null
}

/** 贴条是否是输入卡前最后一个 dock：order 必须严格大于所有官方已知 dock。 */
function isClosestDockToInput(order) {
  return typeof order === 'number' && Number.isFinite(order) && order > MAX_OFFICIAL_DOCK_ORDER
}

/** 取出 .mopsRd 规则体（不含类名），空白归一化；找不到返回 ''。 */
function mopsRdRule(source) {
  const m = source.match(/\.mopsRd\s*\{([^}]*)\}/)
  return m ? flat(m[1]) : ''
}

/** 紧邻 .mopsRd 的前一个 slot item 中和 QueueDock 负 margin 的规则体。 */
const QUEUE_ADJACENCY_RULE_RE =
  /\[data-slot=["']conversation\.input\.dock["']\]\s*>\s*\[data-slot-item\]:has\(\s*\+\s*\[data-slot-item\]\s*>\s*\.mopsRd\s*\)\s*>\s*\*\s*\{([^}]*)\}/

function queueAdjacencyRule(source) {
  const m = source.match(QUEUE_ADJACENCY_RULE_RE)
  return m ? flat(m[1]) : ''
}

const MOPS_RD_REQUIRED = [
  ['box-sizing:border-box', /box-sizing\s*:\s*border-box/],
  ['flex:none', /flex\s*:\s*none/],
  [
    'width:calc(100% - 2 * var(--dsh-composer-side-clearance,16px) - 4 * var(--dsh-composer-dock-inset,8px))',
    /width\s*:\s*calc\(\s*100%\s*-\s*2\s*\*\s*var\(--dsh-composer-side-clearance\s*,\s*16px\s*\)\s*-\s*4\s*\*\s*var\(--dsh-composer-dock-inset\s*,\s*8px\s*\)\s*\)/,
  ],
  [
    'max-width:calc(var(--dsh-composer-card-max-width,912px) - 4 * var(--dsh-composer-dock-inset,8px))',
    /max-width\s*:\s*calc\(\s*var\(--dsh-composer-card-max-width\s*,\s*912px\s*\)\s*-\s*4\s*\*\s*var\(--dsh-composer-dock-inset\s*,\s*8px\s*\)\s*\)/,
  ],
  ['margin-inline:auto', /margin-inline\s*:\s*auto/],
  [
    'margin-bottom:calc(1px - var(--dsh-composer-stack-gap,6px))',
    /margin-bottom\s*:\s*calc\(\s*1px\s*-\s*var\(--dsh-composer-stack-gap\s*,\s*6px\s*\)\s*\)/,
  ],
  ['overflow:hidden', /overflow\s*:\s*hidden/],
  ['border:0（去掉占位实 border，hairline 走 elevation）', /(?:^|;)border\s*:\s*0(?=;|$)/],
  ['border-radius:var(--dsw-radius-md,12px)', /border-radius\s*:\s*var\(--dsw-radius-md\s*,\s*12px\s*\)/],
  ['background:var(--dsw-specific-menu,…)', /background\s*:\s*var\(--dsw-specific-menu\s*,/],
  ['backdrop-filter:var(--dsw-menu-backdrop-filter,…)', /backdrop-filter\s*:\s*var\(--dsw-menu-backdrop-filter/],
  ['box-shadow:var(--dsw-elevation-panel,…)', /box-shadow\s*:\s*var\(--dsw-elevation-panel\s*,/],
  [
    '--dsw-elevation-stroke-color:var(--dsw-alias-border-l1,…)',
    /--dsw-elevation-stroke-color\s*:\s*var\(--dsw-alias-border-l1\s*,/,
  ],
  ['--dsh-scrollbar-thumb 主题令牌', /--dsh-scrollbar-thumb\s*:/],
]

const MOPS_RD_FORBIDDEN = [
  ['不得再用 width:100%', /(?:^|;)width\s*:\s*100%\s*(?:;|$)/],
  ['max-width 不得保留无减法的旧写法', /max-width\s*:\s*var\(--dsh-composer-card-max-width\s*\)/],
  ['不得再用实 .5px border 占位', /(?:^|;)border\s*:\s*0*\.5px/],
]

/** 汇总布局回归问题；空数组 = 全部满足。 */
function dockLayoutProblems(source) {
  const problems = []
  const order = inputDockOrder(source)
  if (!isClosestDockToInput(order)) {
    problems.push(`order 必须严格大于 ${MAX_OFFICIAL_DOCK_ORDER}（实际 ${order}）`)
  }
  const rule = mopsRdRule(source)
  if (!rule) {
    problems.push('找不到 .mopsRd 规则')
  } else {
    for (const [label, re] of MOPS_RD_REQUIRED) {
      if (!re.test(rule)) problems.push(`.mopsRd 缺少 ${label}`)
    }
    for (const [label, re] of MOPS_RD_FORBIDDEN) {
      if (re.test(rule)) problems.push(`.mopsRd 命中禁用旧规则：${label}`)
    }
  }
  const adjacency = queueAdjacencyRule(source)
  if (!adjacency) {
    problems.push('缺少 QueueDock 邻接中和规则（[data-slot="conversation.input.dock"] > [data-slot-item]:has(+ [data-slot-item] > .mopsRd) > *）')
  } else if (!/(?:^|;)margin-bottom\s*:\s*0(?=;|$)/.test(adjacency)) {
    problems.push('QueueDock 邻接中和规则必须把 margin-bottom 归零')
  }
  return problems
}

/** 把改坏的源码写进 mkdtemp 副本再从磁盘读回，模拟真实文件（不改工作区真文件）。 */
function mutatedCopy(t, transform) {
  const dir = makeTempDir('mops-dock-layout-')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'client.js')
  const next = transform(src)
  assert.ok(next !== src, 'fixture: 负控必须真的改到源码')
  fs.writeFileSync(file, next)
  return { file, source: fs.readFileSync(file, 'utf8') }
}

test('回撤贴条 order：严格大于官方已知 dock（最靠近输入卡）', () => {
  const order = inputDockOrder(src)
  assert.ok(Number.isFinite(order), '必须能从 INPUT_DOCK_SLOT 注册块解析到数值 order')
  for (const official of OFFICIAL_DOCK_ORDERS) {
    assert.ok(order > official, `order ${order} 必须 > 官方 dock order ${official}（越大越靠近输入卡）`)
  }
  assert.equal(isClosestDockToInput(order), true)
})

test('负控：临时副本把 order 改回 10 → 谓词与布局判定必须失败', t => {
  const block = inputDockOptionsBlock(src)
  assert.ok(block, 'fixture: 找不到 INPUT_DOCK_SLOT 注册块')
  const brokenBlock = block.replace(/\border\s*:\s*\d+(?:\.\d+)?/, 'order: 10')
  assert.ok(brokenBlock !== block, 'fixture: 注册块里没有数值 order')
  const { source } = mutatedCopy(t, text => text.replace(block, brokenBlock))
  assert.equal(inputDockOrder(source), 10, '临时副本里 order 应为 10')
  assert.equal(isClosestDockToInput(inputDockOrder(source)), false, 'order=10 时谓词必须为 false')
  const problems = dockLayoutProblems(source)
  assert.ok(problems.some(p => p.includes('order')), '布局判定必须点名 order 问题：' + problems.join(' | '))
})

test('贴条卡片：宽度/盒模型/外观与官方独立 dock 卡片同源，并带 CSS 变量 fallback', () => {
  const rule = mopsRdRule(src)
  assert.ok(rule, '找不到 .mopsRd 规则')
  assert.deepEqual(dockLayoutProblems(src), [], '布局判定应无问题')
  for (const [label, re] of MOPS_RD_REQUIRED) {
    assert.match(rule, re, `.mopsRd 缺少 ${label}`)
  }
  // fallback 值必须显式写在 var() 第二参里（旧宿主缺变量时仍有 16/8/912/6/12px）
  for (const fallback of [
    /--dsh-composer-side-clearance\s*,\s*16px/,
    /--dsh-composer-dock-inset\s*,\s*8px/,
    /--dsh-composer-card-max-width\s*,\s*912px/,
    /--dsh-composer-stack-gap\s*,\s*6px/,
    /--dsw-radius-md\s*,\s*12px/,
  ]) {
    assert.match(rule, fallback, `.mopsRd 缺 fallback：${fallback}`)
  }
})

test('负控：临时副本恢复旧 .mopsRd（width:100% + 无减法 max-width + content-box）→ 判定报错', t => {
  const oldRule =
    '.mopsRd{width:100%;max-width:var(--dsh-composer-card-max-width);margin-inline:auto;margin-bottom:calc(1px - var(--dsh-composer-stack-gap,6px));overflow:hidden;border-radius:var(--dsw-radius-md,12px);border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));background:var(--dsw-alias-bg-layer-1,#1e1e20)}'
  const current = src.match(/\.mopsRd\s*\{[^}]*\}/)?.[0]
  assert.ok(current, 'fixture: 当前源码里找不到 .mopsRd 规则')
  const { source } = mutatedCopy(t, text => text.replace(current, oldRule))
  const problems = dockLayoutProblems(source)
  assert.ok(problems.some(p => p.includes('box-sizing')), '必须报缺少 box-sizing：' + problems.join(' | '))
  assert.ok(problems.some(p => p.includes('width:calc')), '必须报缺少官方宽度公式：' + problems.join(' | '))
  assert.ok(problems.some(p => p.includes('max-width:calc')), '必须报缺少 max-width 减法：' + problems.join(' | '))
  assert.ok(problems.some(p => p.includes('width:100%')), '必须报禁用 width:100%：' + problems.join(' | '))
  assert.ok(problems.some(p => p.includes('background:var(--dsw-specific-menu')), '必须报缺少菜单表面背景：' + problems.join(' | '))
})

test('QueueDock 邻接：紧邻贴条的前一个 dock 负 margin 被中和', () => {
  const rule = queueAdjacencyRule(src)
  assert.ok(rule, '缺少 QueueDock 邻接中和规则')
  assert.match(rule, /(?:^|;)margin-bottom\s*:\s*0(?=;|$)/, '邻接规则必须把前一个 dock 的 margin-bottom 归零')
})

test('负控：临时副本删掉 QueueDock 邻接中和规则 → 判定报错', t => {
  assert.ok(QUEUE_ADJACENCY_RULE_RE.test(src), 'fixture: 当前源码里找不到邻接中和规则')
  const { source } = mutatedCopy(t, text => text.replace(QUEUE_ADJACENCY_RULE_RE, ''))
  const problems = dockLayoutProblems(source)
  assert.ok(problems.some(p => p.includes('QueueDock')), '必须报缺少 QueueDock 邻接中和：' + problems.join(' | '))
})

test('负控：工作区真源码在负控全程保持不变', t => {
  const file = new URL('../src/client.js', import.meta.url)
  const before = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  const { file: copy } = mutatedCopy(t, text => text.replace(/\.mopsRd\s*\{[^}]*\}/, '.mopsRd{width:100%}'))
  assert.notEqual(copy, file.pathname)
  const after = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  assert.equal(after, before, '负控只改临时副本，不得改工作区真文件')
})
