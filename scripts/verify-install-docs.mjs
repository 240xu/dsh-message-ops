#!/usr/bin/env node
/**
 * 安装文档闸。
 *
 * 背景：DSH 插件只能用 `dsh plugin --profile <profile> add <包名>` 安装。`dsh plugin`
 * 是 pnpm 的专用外壳，会在下载前做 `engines.dsh` 兼容性预检、失败回滚
 * `package.json` + `pnpm-lock.yaml`、并自动把包追加进 `dsh.profile.bundles`。
 * 用 npm 装则相反：自动装 peer 依赖导致双 Cordis 实例、静默丢失 profile 的
 * `patchedDependencies`、不追加 bundles（插件层根本不加载），且没有预检/回滚。
 * README 是用户唯一的安装说明，因此把「必须 dsh plugin / 禁止 npm 装 / 三条验收」
 * 做成可执行闸，避免文档回退成 npm 教程。
 *
 * 判定规则（退出码：有 error → 1；只有 warning → 0）：
 *   ① ERROR  README 必须存在顶层「## 安装…」章节。
 *   ② ERROR  该章节必须有 `dsh plugin --profile <p> add <包>` 形式的命令；
 *            出现 `dsh plugin add`（缺 --profile，或 --profile 写在子命令之后）报错，
 *            除非该行处于反例上下文。
 *   ③ ERROR  全文不得把 npm install / npm i / npm add（含 yarn / pnpm 的同义写法）
 *            当作插件安装方式。反例放行：命中行本身、所在段落、代码块的引导段落、
 *            代码块内紧邻的标记行，或所在 `###` 及更深小节标题含 ✗ / 不要 / 错误 /
 *            禁止 / 反例 等标记。
 *   ④ ERROR  三条验收命令齐全：bundles 列表、`@deepseek-ai/*` 副本计数、
 *            `--dump-config | grep "^# =="`。
 *   ⑤ WARN   安装命令没写确切版本、版本与 package.json 不一致、缺卸载/迁移/重启/
 *            分发载体说明、缺「`@deepseek-ai/cordis` 不能有副本」这条验收判据
 *            —— 只告警不失败，供人判断。
 *
 * 用法：
 *   node scripts/verify-install-docs.mjs [--root <dir>] [--json]
 *
 * 测试通过 `findInstallDocProblems({ readmeText, packageVersion })` 直接调用纯函数。
 *
 * @module scripts/verify-install-docs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 顶层安装章节：`## 安装` / `## 安装（必须用 dsh plugin，不要用 npm）`。 */
const INSTALL_HEADING_RE = /^##\s+.*安装/

/** 下一个顶层章节（`###` 不算，安装章节内允许有子标题）。 */
const NEXT_TOP_HEADING_RE = /^##\s+/

/** 反例标记：出现这些词的行/段落/代码块视为「不要这样做」示范，不判 npm 违规。 */
const NEGATIVE_RE =
  /✗|✘|❌|⛔|不要|不能|不可|禁止|错误|反例|别用|勿用|不生效|无效|\bwrong\b|\bincorrect\b|\bdon'?t\b|\bdo not\b|\bavoid\b/i

/** npm / yarn / pnpm 的安装子命令；`npm test`、`npm run` 不匹配。 */
const NPM_INSTALL_RE = /\b(?:npm|yarn|pnpm)\s+(?:install|i|add)\b/i

/** 正确的插件安装命令（`--profile` 必须在 `add` 之前）。 */
const CORRECT_ADD_RE = /dsh\s+plugin\s+--profile\s+\S+\s+add\s+(\S+)/

/** 缺 `--profile` 或 `--profile` 写在 `add` 之后的错误形态。 */
const WRONG_ADD_RE = /\bdsh\s+plugin\s+add\b/

/** 三条验收命令的判据（在全文里找，不限定章节）。 */
const ACCEPTANCE_CHECKS = [
  {
    kind: 'acceptance-bundles-missing',
    label: 'bundles 验收（`dsh.profile.bundles`）',
    test: text => /dsh\.profile\.bundles/.test(text),
  },
  {
    kind: 'acceptance-peer-count-missing',
    label: '宿主副本计数验收（`node_modules/@deepseek-ai/*` + `wc -l`）',
    test: text => /node_modules\/@deepseek-ai\/\*/.test(text) && /\bwc\s+-l\b/.test(text),
  },
  {
    kind: 'acceptance-dump-config-missing',
    label: '配置层验收（`--dump-config | grep "^# =="`）',
    test: text => /--dump-config/.test(text) && /grep\s+["']\^# ==["']/.test(text),
  },
]

/**
 * @typedef {{kind: string, message: string, file?: string, line?: number}} InstallProblem
 * @typedef {{ok: boolean, errors: InstallProblem[], warnings: InstallProblem[], stats: object}} InstallReport
 */

/** 是否含反例标记。 */
function hasNegativeMarker(text) {
  return NEGATIVE_RE.test(String(text))
}

/** 是否是 markdown 代码围栏行（``` / ~~~，可带语言）。 */
function isFence(line) {
  return /^\s*(```|~~~)/.test(String(line))
}

/** 是否是 markdown 标题行。 */
function isHeading(line) {
  return /^#{1,6}\s/.test(String(line))
}

/**
 * 计算「反例上下文」行号集合（0-based）。
 *
 * 判定优先级从局部到整体：
 *   1. 代码块紧邻的引导段落（跳过空行，标题行不算引导）含标记 → 整个代码块放行；
 *   2. 代码块内标记行只放行自身与紧邻行（典型 `# ✗ 不要这样` 注释），
 *      不整块豁免 —— 正确命令块里也可能有「不要…」注释；
 *   3. 段落（连续非空、非围栏行）内任意一行含标记 → 整段放行；
 *   4. `###` 及更深标题含标记 → 该小节直到同级/更高级标题前全部放行。
 *      顶层 `##` 标题不产生放行区：安装章节标题本身写着「不要用 npm」，
 *      若按标题放行会连正确的 npm 禁令都失效。
 *
 * @param {string[]} lines
 * @returns {Set<number>}
 */
export function findNegativeContextLines(lines) {
  const negative = new Set()

  // 1) 代码围栏区间
  const fences = []
  for (let i = 0; i < lines.length; i++) {
    if (!isFence(lines[i])) continue
    const start = i
    let end = lines.length - 1
    for (let j = i + 1; j < lines.length; j++) {
      if (isFence(lines[j])) {
        end = j
        break
      }
    }
    fences.push([start, end])
    i = end
  }

  for (const [start, end] of fences) {
    let p = start - 1
    while (p >= 0 && lines[p].trim() === '') p--
    let introHasMarker = false
    if (p >= 0 && !isHeading(lines[p])) {
      let introStart = p
      while (introStart > 0 && lines[introStart - 1].trim() !== '' && !isHeading(lines[introStart - 1]) && !isFence(lines[introStart - 1])) {
        introStart--
      }
      introHasMarker = lines.slice(introStart, p + 1).some(hasNegativeMarker)
    }
    if (introHasMarker) {
      for (let k = start; k <= end; k++) negative.add(k)
      continue
    }
    // 代码块内只按「命中行自身或紧邻行」放行（典型 `# ✗ 不要这样` 注释）：
    // 不能因为块里别处有一句「不要…」就豁免整块——正确的安装命令块里也可能有这类注释。
    for (let k = start + 1; k < end; k++) {
      if (!hasNegativeMarker(lines[k])) continue
      for (const n of [k - 1, k, k + 1]) if (n > start && n < end) negative.add(n)
    }
  }

  // 2) 围栏外的段落
  let i = 0
  while (i < lines.length) {
    if (isFence(lines[i])) {
      let j = i + 1
      while (j < lines.length && !isFence(lines[j])) j++
      i = j + 1
      continue
    }
    if (lines[i].trim() === '') {
      i++
      continue
    }
    let end = i
    while (end + 1 < lines.length && lines[end + 1].trim() !== '' && !isFence(lines[end + 1])) end++
    if (lines.slice(i, end + 1).some(hasNegativeMarker)) {
      for (let k = i; k <= end; k++) negative.add(k)
    }
    i = end + 1
  }

  // 3) `###` 及更深的反例小节（顶层 `##` 不参与）
  let scoped = false
  let scopeLevel = 0
  for (let k = 0; k < lines.length; k++) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(lines[k])
    if (heading) {
      const level = heading[1].length
      if (scoped && level <= scopeLevel) scoped = false
      if (level >= 3 && hasNegativeMarker(heading[2])) {
        scoped = true
        scopeLevel = level
      }
      continue
    }
    if (scoped) negative.add(k)
  }

  return negative
}

/**
 * 纯函数：给定 README 文本（与可选 package.json 版本），返回安装文档问题清单。
 *
 * @param {{readmeText?: string, readmeFile?: string, packageVersion?: string|null}} [input]
 * @returns {InstallReport} `ok` 为 true 表示没有 error
 */
export function findInstallDocProblems(input = {}) {
  const readmeText = String(input.readmeText ?? '')
  const readmeFile = String(input.readmeFile ?? 'README.md')
  const packageVersion = input.packageVersion ? String(input.packageVersion) : null
  const lines = readmeText.split('\n')
  const negative = findNegativeContextLines(lines)
  const errors = []
  const warnings = []

  // ① 安装章节
  const headingIndex = lines.findIndex(line => INSTALL_HEADING_RE.test(line))
  let sectionEnd = lines.length
  if (headingIndex >= 0) {
    for (let i = headingIndex + 1; i < lines.length; i++) {
      if (NEXT_TOP_HEADING_RE.test(lines[i])) {
        sectionEnd = i
        break
      }
    }
  }

  const stats = {
    readmeFile,
    lines: lines.length,
    installSectionLine: headingIndex >= 0 ? headingIndex + 1 : 0,
    npmInstallMentions: 0,
    acceptance: {},
  }

  let installCommand = null
  if (headingIndex < 0) {
    errors.push({
      kind: 'install-section-missing',
      file: readmeFile,
      message: 'README 缺少顶层「## 安装…」章节；安装方式必须写在这个章节里',
    })
  } else {
    // ② 正确命令
    for (let i = headingIndex; i < sectionEnd; i++) {
      const match = CORRECT_ADD_RE.exec(lines[i])
      if (!match) continue
      installCommand = { line: i + 1, spec: match[1], text: lines[i].trim() }
      break
    }
    if (!installCommand) {
      errors.push({
        kind: 'install-command-missing',
        file: readmeFile,
        line: headingIndex + 1,
        message: '安装章节没有 `dsh plugin --profile <profile> add <包名>` 形式的命令（--profile 必须写在 add 之前）',
      })
    }

    // ② 反例之外的错误写法：缺 --profile / --profile 写在后面
    for (let i = headingIndex; i < sectionEnd; i++) {
      if (!WRONG_ADD_RE.test(lines[i])) continue
      if (negative.has(i)) continue
      errors.push({
        kind: 'install-command-profile-position',
        file: readmeFile,
        line: i + 1,
        message: `第 ${i + 1} 行写成 \`dsh plugin add …\`：--profile 必须放在子命令 add 之前（反例请加 ✗ / 不要 标记）`,
      })
    }

    if (installCommand) {
      const at = installCommand.spec.lastIndexOf('@')
      const version = at > 0 ? installCommand.spec.slice(at + 1) : ''
      const isLocalPath = /^(?:\.{0,2}\/|[A-Za-z]:[\\/])/.test(installCommand.spec)
      // 本地目录安装没有版本号可言，跳过版本检查
      if (!isLocalPath) {
        if (!/^\d+\.\d+\.\d+/.test(version)) {
          warnings.push({
            kind: 'install-version-unpinned',
            file: readmeFile,
            line: installCommand.line,
            message: `安装命令没有写确切版本（${installCommand.spec}）；@latest 不一定是要的版本，pnpm 还会把版本存成 ^`,
          })
        } else if (packageVersion && version !== packageVersion) {
          warnings.push({
            kind: 'install-version-stale',
            file: readmeFile,
            line: installCommand.line,
            message: `安装命令写的是 ${version}，package.json 是 ${packageVersion}（发版时同步 README）`,
          })
        }
      }
    }
  }

  // ③ 禁止把 npm 安装当插件安装方式（全文）
  for (let i = 0; i < lines.length; i++) {
    const match = NPM_INSTALL_RE.exec(lines[i])
    if (!match) continue
    stats.npmInstallMentions++
    if (negative.has(i)) continue
    errors.push({
      kind: 'npm-install-as-plugin-method',
      file: readmeFile,
      line: i + 1,
      message: `第 ${i + 1} 行把 \`${match[0]}\` 当作安装方式；DSH 插件必须用 dsh plugin（反例请用 ✗ / 不要 / 错误 标记）`,
    })
  }

  // ④ 三条验收命令
  for (const check of ACCEPTANCE_CHECKS) {
    const present = check.test(readmeText)
    stats.acceptance[check.kind] = present
    if (!present) {
      errors.push({
        kind: check.kind,
        file: readmeFile,
        message: `缺少验收命令：${check.label}`,
      })
    }
  }
  if (!/node_modules\/@deepseek-ai\/cordis/.test(readmeText)) {
    warnings.push({
      kind: 'acceptance-cordis-hint-missing',
      file: readmeFile,
      message: '验收说明缺少关键判据：`@deepseek-ai/cordis` 不能出现副本（第三方插件可能让 @deepseek-ai/* 计数非零，双实例的真正判据是 cordis 本体）',
    })
  }

  // ⑤ 只告警的完整性检查
  if (!/dsh\s+plugin\s+--profile\s+\S+\s+remove\s+\S+/.test(readmeText)) {
    warnings.push({ kind: 'uninstall-missing', file: readmeFile, message: '没有写卸载命令（`dsh plugin --profile <p> remove <包>`）' })
  }
  if (!/remove[\s\S]{0,400}?add/.test(readmeText)) {
    warnings.push({
      kind: 'migration-missing',
      file: readmeFile,
      message: '没有写「已装过的包必须 remove 再 add」的迁移步骤（install / 重复 add 都不会补进 bundles）',
    })
  }
  if (!/重启/.test(readmeText)) {
    warnings.push({ kind: 'restart-missing', file: readmeFile, message: '没有提醒安装后重启 DSH 进程（JS 模块代换不热加载）' })
  }
  if (!/registry\.npmjs\.org|分发载体/.test(readmeText)) {
    warnings.push({ kind: 'carrier-missing', file: readmeFile, message: '没有说明 npm 包只是分发载体（发布到 registry.npmjs.org 不等于支持 npm 安装）' })
  }

  return { ok: errors.length === 0, errors, warnings, stats }
}

/** 默认仓库根目录（脚本上一级）。 */
function defaultRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

/** 渲染可读报告。 */
export function formatInstallDocReport(report) {
  const lines = []
  const { errors, warnings, stats } = report
  const mark = ok => (ok ? '✓' : '✗')
  const byKind = kind => errors.filter(e => e.kind === kind)
  const hasError = kind => byKind(kind).length > 0

  lines.push('安装文档闸')
  lines.push(
    stats.installSectionLine
      ? `安装章节：${stats.readmeFile}:${stats.installSectionLine}`
      : `安装章节：未找到（${stats.readmeFile}）`,
  )
  lines.push('')

  lines.push(`${mark(!hasError('install-section-missing'))} 存在顶层「## 安装…」章节`)
  for (const e of byKind('install-section-missing')) lines.push(`  - ${e.message}`)

  lines.push(`${mark(!hasError('install-command-missing'))} 安装章节有 \`dsh plugin --profile <p> add <包>\` 命令`)
  for (const e of byKind('install-command-missing')) lines.push(`  - ${e.message}`)

  lines.push(`${mark(!hasError('install-command-profile-position'))} \`--profile\` 位置正确（在子命令 add 之前）`)
  for (const e of byKind('install-command-profile-position')) lines.push(`  - ${e.file}:${e.line} ${e.message}`)

  lines.push(`${mark(!hasError('npm-install-as-plugin-method'))} 没有把 npm 安装当作插件安装方式（反例段落除外）`)
  for (const e of byKind('npm-install-as-plugin-method')) lines.push(`  - ${e.file}:${e.line} ${e.message}`)

  const acceptanceErrors = errors.filter(e => e.kind.startsWith('acceptance-'))
  lines.push(`${mark(acceptanceErrors.length === 0)} 三条验收命令齐全（bundles / 副本计数 / dump-config）`)
  for (const e of acceptanceErrors) lines.push(`  - ${e.message}`)

  if (warnings.length) {
    lines.push('')
    lines.push(`⚠ 完整性提示：${warnings.length} 条（警告，不失败）`)
    for (const w of warnings) lines.push(`  - ${w.message}`)
  }

  lines.push('')
  lines.push(
    errors.length === 0
      ? `结果：PASS（0 error / ${warnings.length} warning）`
      : `结果：FAIL（${errors.length} error / ${warnings.length} warning）`,
  )
  return lines.join('\n')
}

/** 解析 `--root <dir>` / `--json`。 */
function parseArgs(argv) {
  const out = { root: defaultRoot(), json: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') out.root = path.resolve(argv[++i] ?? '.')
    else if (argv[i] === '--json') out.json = true
    else if (argv[i] === '--help' || argv[i] === '-h') out.help = true
    else throw new Error(`未知参数：${argv[i]}`)
  }
  return out
}

/** CLI 入口。 */
function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(String(err && err.message ? err.message : err))
    process.exit(2)
  }
  if (args.help) {
    console.log('用法：node scripts/verify-install-docs.mjs [--root <dir>] [--json]')
    return
  }

  let readmeText
  try {
    readmeText = fs.readFileSync(path.join(args.root, 'README.md'), 'utf8')
  } catch (err) {
    console.error(`✗ 读取 README.md 失败：${err && err.message ? err.message : err}`)
    process.exit(1)
  }
  let packageVersion = null
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(args.root, 'package.json'), 'utf8'))
    packageVersion = typeof pkg.version === 'string' ? pkg.version : null
  } catch {
    // package.json 缺失/损坏只影响「版本是否过期」这条 warning，不影响闸的判定
    packageVersion = null
  }

  const report = findInstallDocProblems({ readmeText, packageVersion })
  if (args.json) console.log(JSON.stringify(report, null, 2))
  else console.log(formatInstallDocReport(report))
  process.exit(report.ok ? 0 : 1)
}

const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (invokedDirectly) main()
