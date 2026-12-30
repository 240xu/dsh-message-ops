/**
 * 0.80.31 · 静态代码质量门禁（scripts/verify-code-quality.mjs）。
 *
 * 锁住门禁「能抓真问题、不误报合法写法」：
 *  - 当前仓库扫描 0 error（warning 不失败）；
 *  - 未使用 import（注释/字符串不算引用；默认/命名/别名/命名空间/模板插值/副作用 import）；
 *  - scripts/**、bench/** 与 test/** 同样做未使用 import 检查（test 不套用其余规则）；
 *  - 未使用顶层 const/let/function（导出/跨文件引用/模板插值/简写等不误报）；
 *  - debugger / TODO / 硬编码 /tmp/ / eval / new Function / 裸 console.log；
 *  - 客户端 CSP 卫生（data:image/svg+xml、SVG 缺 aria-hidden）；
 *  - i18n 死键 panel.purgedDirect、保留 panel.all；
 *  - manager 死图标常量（error）与 TRASH_PATH 同名不同定义（warning）；
 *  - CLI：--help 退出 0、未知参数退出 2、负样本退出 1、--json 可解析。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { makeTempDir } from './_tmp.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'verify-code-quality.mjs')
const { scanCodeQuality } = await import('../scripts/verify-code-quality.mjs')

/** 在临时目录里放一个最小仓库（package.json 声明 ESM，便于 node --check）。 */
function makeFixture(files) {
  const root = makeTempDir('iso-qg32-')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8')
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  return root
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: REPO_ROOT, encoding: 'utf8' })
}

const rulesOf = report => report.errors.map(v => v.rule)

test('当前仓库扫描通过（0 error），且全仓扫描耗时合理', async () => {
  const started = performance.now()
  const result = runCli([])
  const elapsed = performance.now() - started
  assert.equal(result.status, 0, `当前仓库应通过质量门禁：\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /\[quality\] summary: 0 error/)
  assert.ok(elapsed < 9000, `全仓扫描应 < 9s（并行测试/高负载下仍留余量；独立 CLI 约 2–3s），实际 ${Math.round(elapsed)}ms`)

  const report = await scanCodeQuality({ root: REPO_ROOT })
  assert.deepEqual(report.errors, [], `scanCodeQuality 当前仓库应无 error：\n${JSON.stringify(report.errors, null, 2)}`)
})

test('未使用 import：注释/字符串不算引用；支持默认/命名/别名/命名空间/模板/副作用 import', async () => {
  const root = makeFixture({
    'src/mod.js': `import fs from 'node:fs'
import deadImport from 'node:path'
import { used as renamed, unusedNamed } from './dep.js'
import * as ns from './ns.js'
import './side-effect.js'
import { templated } from './t.js'

export const value = [fs.constants, renamed, ns.x, \`\${templated}\`]
// deadImport unusedNamed 只出现在注释里
export const words = 'deadImport unusedNamed'
`,
    'src/dep.js': 'export const used = 1\nexport const unusedNamed = 2\n',
    'src/ns.js': 'export const x = 1\n',
    'src/t.js': 'export const templated = 1\n',
  })
  const report = await scanCodeQuality({ root })
  assert.deepEqual(rulesOf(report), ['unused-import', 'unused-import'])
  assert.deepEqual(report.errors.map(v => v.file), ['src/mod.js', 'src/mod.js'])
  assert.match(report.errors[0].message, /\bdeadImport\b/)
  assert.match(report.errors[1].message, /\bunusedNamed\b/)
})

test('未使用 import 扫描覆盖 scripts/** 与 bench/**', async () => {
  const root = makeFixture({
    'scripts/tool.mjs': `import path from 'node:path'
import { used } from './dep.mjs'
export const value = used
`,
    'scripts/dep.mjs': 'export const used = 1\n',
    'bench/bench.mjs': `import fs from 'node:fs'
const x = 1
console.warn(x)
`,
  })
  const report = await scanCodeQuality({ root })
  assert.deepEqual(rulesOf(report).sort(), ['unused-import', 'unused-import'])
  assert.deepEqual(report.errors.map(v => v.file).sort(), ['bench/bench.mjs', 'scripts/tool.mjs'])
  assert.ok(report.errors.some(v => v.message.includes('path')))
  assert.ok(report.errors.some(v => v.message.includes('fs')))
})

test('未使用 import 扫描覆盖 test/**，但不把其他规则延伸到测试夹具', async () => {
  const root = makeFixture({
    'test/sample.test.js': `import used from 'node:path'
import unused from 'node:os'
// TODO: fixture marker
debugger
const p = '/tmp/fixture'
eval('1')
console.log('fixture')
export const value = [used, p]
`,
  })
  const report = await scanCodeQuality({ root })
  assert.deepEqual(rulesOf(report), ['unused-import'])
  assert.equal(report.errors[0].file, 'test/sample.test.js')
  assert.match(report.errors[0].message, /\bunused\b/)
})

test('未使用顶层声明：检出确无引用的 const/let/function，不误报导出/跨文件/模板/简写', async () => {
  const root = makeFixture({
    'src/mod.js': `const deadConst = 1
let deadLet = 2
function deadFn() {}
const usedConst = 3
let usedLet = 4
function usedFn() {}
export const exportedConst = 5
export function exportedFn() {}
export async function exportedAsync() {}
export default function exportedDefault() {}
const exportedLater = 10
export { exportedLater }
const crossFile = 6
const templated = 7
const shorthand = 9
export const out = [usedConst, usedLet, usedFn(), \`x \${templated}\`, { shorthand }]
// deadConst 只出现在注释里
export const words = 'deadLet deadFn'
`,
    'scripts/use.mjs': 'export const seen = crossFile\n',
  })
  const report = await scanCodeQuality({ root })
  assert.deepEqual(rulesOf(report), ['unused-declaration', 'unused-declaration', 'unused-declaration'])
  assert.deepEqual(report.errors.map(v => v.file), ['src/mod.js', 'src/mod.js', 'src/mod.js'])
  assert.deepEqual(report.errors.map(v => v.message), [
    '未使用的顶层声明：deadConst',
    '未使用的顶层声明：deadLet',
    '未使用的顶层声明：deadFn',
  ])
})

test('debugger / TODO / /tmp/ / eval / new Function / 裸 console.log 均被检出', async () => {
  const root = makeFixture({
    'src/bad.js': `debugger
// TODO: clean me
const p = '/tmp/mops-something'
eval('1 + 1')
const f = new Function('return 1')
console.log('debug output')
`,
  })
  const report = await scanCodeQuality({ root })
  const rules = rulesOf(report)
  for (const rule of ['no-debugger', 'todo-marker', 'no-tmp-path', 'no-eval', 'no-console-log']) {
    assert.ok(rules.includes(rule), `应检出 ${rule}，实际：${rules.join(', ')}`)
  }
  assert.equal(rules.filter(r => r === 'no-eval').length, 2, 'eval 与 new Function 各报一条')
  assert.ok(report.errors.some(v => v.rule === 'no-debugger' && v.line === 1))
  assert.ok(report.errors.some(v => v.rule === 'todo-marker' && v.line === 2))
  assert.ok(report.errors.some(v => v.rule === 'no-tmp-path' && v.line === 3))
  assert.ok(report.errors.some(v => v.rule === 'no-console-log' && v.line === 6))
})

test('注释/字符串里的 debugger、console.log、eval、TODO 不误报；对应崩溃日志不受影响', async () => {
  const root = makeFixture({
    'src/clean.js': `// debugger console.log eval /tmp/foo
/* debugger eval console.log */
const words = 'debugger console.log eval TODO'
export { words }
`,
  })
  const report = await scanCodeQuality({ root })
  assert.deepEqual(report.errors, [])
})

test('客户端卫生：data:image/svg+xml、SVG 缺 aria-hidden 被检出；合规 SVG 放行', async () => {
  const root = makeFixture({
    'src/client/90-apply.js': `const badSvg = '<svg width="14" height="14"><path d="M0 0"/></svg>'
const goodSvg = '<svg aria-hidden="true" focusable="false"><path d="M0 0"/></svg>'
const uri = 'data:image/svg+xml;utf8,<svg aria-hidden="true"></svg>'
export { badSvg, goodSvg, uri }
`,
  })
  const report = await scanCodeQuality({ root })
  assert.deepEqual(rulesOf(report).sort(), ['svg-aria-hidden', 'svg-data-uri'])
  assert.ok(report.errors.some(v => v.file === 'src/client/90-apply.js'))
})

test('i18n：panel.purgedDirect 死键被检出；缺少 panel.all 被检出；两者齐全则放行', async () => {
  const deadRoot = makeFixture({
    'src/client/10-i18n.js': `const zhDict = { 'panel.all': '全部', 'panel.purgedDirect': '死键' }
const enDict = { 'panel.all': 'All', 'panel.purgedDirect': 'Dead' }
export { zhDict, enDict }
`,
  })
  const deadReport = await scanCodeQuality({ root: deadRoot })
  assert.deepEqual([...rulesOf(deadReport)], ['i18n-dead-key', 'i18n-dead-key'])

  const missingRoot = makeFixture({
    'src/client/10-i18n.js': `const zhDict = { 'panel.other': '其他' }
const enDict = { 'panel.other': 'Other' }
export { zhDict, enDict }
`,
  })
  const missingReport = await scanCodeQuality({ root: missingRoot })
  assert.deepEqual(rulesOf(missingReport), ['i18n-missing-key'])

  const okRoot = makeFixture({
    'src/client/10-i18n.js': `const zhDict = { 'panel.all': '全部' }
const enDict = { 'panel.all': 'All' }
export { zhDict, enDict }
`,
  })
  const okReport = await scanCodeQuality({ root: okRoot })
  assert.deepEqual(okReport.errors, [])
})

test('manager 死图标常量报 error；TRASH_PATH 同名不同定义只报 warning 不失败', async () => {
  const root = makeFixture({
    'src/merged/manager/client.js': `const ICON_TRASH = 'dead'
const ICON_CHECK = 'dead'
export { ICON_TRASH, ICON_CHECK }
`,
    'src/client/20-host-state.js': `const TRASH_PATH = 'a'\nexport { TRASH_PATH }\n`,
    'src/merged/delete/client.js': `const TRASH_PATH = 'b'\nexport { TRASH_PATH }\n`,
  })
  const report = await scanCodeQuality({ root })
  assert.deepEqual(rulesOf(report).sort(), ['dead-icon-constant', 'dead-icon-constant'])
  assert.equal(report.warnings.filter(w => w.rule === 'trash-path-duplicate').length, 1)
  assert.equal(report.ok, false)

  const warnOnly = makeFixture({
    'src/client/20-host-state.js': `const TRASH_PATH = 'a'\nexport { TRASH_PATH }\n`,
    'src/merged/delete/client.js': `const TRASH_PATH = 'b'\nexport { TRASH_PATH }\n`,
  })
  const warnReport = await scanCodeQuality({ root: warnOnly })
  assert.deepEqual(warnReport.errors, [])
  assert.equal(warnReport.warnings.length, 1)
  assert.equal(warnReport.ok, true)
  const cli = runCli(['--root', warnOnly])
  assert.equal(cli.status, 0, `只有 warning 应退出 0：\n${cli.stdout}\n${cli.stderr}`)
  assert.match(cli.stdout, /warning/)
})

test('语法错误由 node --check 检出并指向行列', async () => {
  const root = makeFixture({
    'src/broken.js': 'const = 1\n',
  })
  const report = await scanCodeQuality({ root })
  assert.ok(report.errors.some(v => v.rule === 'syntax' && v.file === 'src/broken.js'), JSON.stringify(report.errors))
  const cli = runCli(['--root', root])
  assert.equal(cli.status, 1)
  assert.match(cli.stdout, /\[quality\] src\/broken\.js:\d+ syntax: /)
})

test('CLI：--help 退出 0；未知参数/缺值退出 2 且无堆栈；--json 可解析；负样本退出 1', () => {
  const help = runCli(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /usage: node scripts\/verify-code-quality\.mjs/)

  const bad = runCli(['--bad-flag'])
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /unknown argument: --bad-flag/)
  assert.doesNotMatch(bad.stderr, /^\s+at\s/m)

  const missing = runCli(['--root'])
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /missing value for --root/)

  const root = makeFixture({
    'src/bad.js': 'debugger\n',
  })
  const json = runCli(['--root', root, '--json'])
  assert.equal(json.status, 1)
  const parsed = JSON.parse(json.stdout)
  assert.equal(parsed.ok, false)
  assert.ok(parsed.errors.some(v => v.rule === 'no-debugger'))

  const text = runCli(['--root', root])
  assert.equal(text.status, 1)
  assert.match(text.stdout, /\[quality\] src\/bad\.js:1 no-debugger: /)
})
