/**
 * 安装文档闸的测试接入 + 「改坏必红」自证。
 *
 * 闸本身是独立脚本（`npm run verify:install`），校验逻辑同时导出为纯函数
 * （`findInstallDocProblems`），本测试既跑 CLI（验证退出码），也直接调纯函数
 * （验证判定规则，不碰文件系统）。
 *
 * 「改坏必红」的改坏动作**在临时目录的副本上**做，不碰工作区真文件：
 * `node --test` 会并行跑测试文件，临时改真文件会与其它读同一文件的测试竞态。
 * 副本上改坏 → 闸退出码 1 → 还原后 sha256 与原文件一致并复绿；
 * 同时断言真文件 sha256 全程不变。
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { makeTempDir } from './_tmp.js'
import { fileURLToPath } from 'node:url'

import { findInstallDocProblems } from '../scripts/verify-install-docs.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const GATE = path.join(ROOT, 'scripts', 'verify-install-docs.mjs')
const README = path.join(ROOT, 'README.md')
const PACKAGE_JSON = path.join(ROOT, 'package.json')
/**
 * 闸是纯扫描，空闲机约 0.1s；高负载下进程启动与扫描都会按 CPU 争用变慢，
 * 旧 2000ms 硬预算与 i18n/端点闸同属过紧的墙钟预算。改为跑 3 次取中位数
 * （单次调度抖动不判红），上限 10s 仍能抓住 O(n²)/sleep 这类明显退化。
 */
const GATE_BUDGET_MS = 10_000
const GATE_SAMPLES = 3
const GATE_SPAWN_TIMEOUT_MS = 30_000
const VERSION = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')).version
const PKG = '@240xu/dsh-message-ops'
const DEFAULT_CMD = `dsh plugin --profile web add ${PKG}@${VERSION}`

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

/** 跑一次闸 CLI，返回退出码与输出（非 0 退出不抛异常）。 */
function runGate(args = []) {
  const startedAt = process.hrtime.bigint()
  try {
    const stdout = execFileSync(process.execPath, [GATE, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GATE_SPAWN_TIMEOUT_MS,
    })
    return { code: 0, stdout, stderr: '', elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1e6 }
  } catch (err) {
    return {
      code: typeof err.status === 'number' ? err.status : -1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
      elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
    }
  }
}

/** 连跑多次闸 CLI，返回中位耗时与任一失败结果；全 0 时取最后一次输出。 */
function runGateMedian(args = []) {
  const runs = []
  for (let i = 0; i < GATE_SAMPLES; i += 1) runs.push(runGate(args))
  const failed = runs.find(r => r.code !== 0)
  const sorted = runs.map(r => r.elapsedMs).sort((a, b) => a - b)
  return { run: failed || runs[runs.length - 1], medianMs: sorted[Math.floor(sorted.length / 2)], runs }
}

/**
 * 构造一份合法 README fixture：安装章节、正确命令、三条验收、反例说明、
 * npm 误装迁移、卸载与重启提示齐全。`installCommand` 可替换成待测写法。
 */
function validReadme({ installCommand = DEFAULT_CMD, migrationAdd = `dsh plugin --profile web add ${PKG}@${VERSION}`, extra = '' } = {}) {
  return [
    `# ${PKG}`,
    '',
    '## 10 秒速查',
    '',
    '```sh',
    installCommand,
    '```',
    '',
    '## 安装（必须用 dsh plugin，不要用 npm）',
    '',
    '```sh',
    installCommand,
    '```',
    '',
    '装完重启 DSH 进程。',
    '',
    '### 验收',
    '',
    '```sh',
    "node -e \"console.log(require('./package.json').dsh.profile.bundles)\"",
    'ls -d node_modules/@deepseek-ai/* 2>/dev/null | wc -l',
    'dsh --profile web --dump-config | grep "^# =="',
    '```',
    '',
    '### 为什么不能用 npm 装',
    '',
    '**不要**用 `npm install` 装插件：会出现双 Cordis 实例。',
    '',
    '### 已经用 npm 装过？',
    '',
    '```sh',
    'rm -rf node_modules package-lock.json',
    'dsh plugin --profile web install',
    `dsh plugin --profile web remove ${PKG}`,
    migrationAdd,
    '```',
    '',
    '本包发布到 npm 只是**分发载体**（registry.npmjs.org）。',
    '',
    extra,
    '',
  ].join('\n')
}

/** 建一个只含闸所需文件的临时仓库副本，返回根目录。 */
function makeSandbox(t) {
  const root = makeTempDir('mops-install-gate-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.copyFileSync(README, path.join(root, 'README.md'))
  fs.copyFileSync(PACKAGE_JSON, path.join(root, 'package.json'))
  return root
}

/** 在 README 文本里把安装章节内第一条正确安装命令换成 `replacement`。 */
function replaceInstallCommand(readmeText, replacement) {
  const lines = readmeText.split('\n')
  const headingIndex = lines.findIndex(line => /^##\s+.*安装/.test(line))
  assert.ok(headingIndex >= 0, 'fixture drifted: README 里找不到安装章节')
  const index = lines.findIndex((line, i) => i > headingIndex && line.includes(`dsh plugin --profile web add ${PKG}@`))
  assert.ok(index > headingIndex, 'fixture drifted: 安装章节里找不到 `dsh plugin --profile web add` 命令')
  lines[index] = replacement
  return { text: lines.join('\n'), index }
}

test('安装闸：当前仓库通过（退出码 0），且不修改被扫描文件', () => {
  const before = [sha256(README), sha256(PACKAGE_JSON)]
  const { run: res, medianMs, runs } = runGateMedian()
  assert.equal(res.code, 0, `安装闸应当通过，实际退出码 ${res.code}\n${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /结果：PASS/, res.stdout)
  assert.ok(
    medianMs < GATE_BUDGET_MS,
    `安装闸中位耗时 ${medianMs.toFixed(0)}ms（${GATE_SAMPLES} 次：${runs.map(r => r.elapsedMs.toFixed(0)).join('/')}ms），超过 ${GATE_BUDGET_MS}ms 预算`,
  )
  assert.deepEqual([sha256(README), sha256(PACKAGE_JSON)], before, '闸不得修改 README / package.json')
})

test('安装闸：合法 fixture 通过；缺 `dsh plugin --profile … add` 命令报错', () => {
  const clean = findInstallDocProblems({ readmeText: validReadme(), packageVersion: VERSION })
  assert.equal(clean.ok, true, `合法 fixture 不应报错：${JSON.stringify(clean.errors)}`)
  assert.deepEqual(clean.errors, [])

  const missing = findInstallDocProblems({
    readmeText: validReadme({ installCommand: '# 安装命令缺失', migrationAdd: '# 已装过的包先 remove 再 add' }),
    packageVersion: VERSION,
  })
  assert.equal(missing.ok, false)
  assert.ok(
    missing.errors.some(e => e.kind === 'install-command-missing'),
    `缺安装命令应报 install-command-missing：${JSON.stringify(missing.errors)}`,
  )
})

test('安装闸：把 npm 安装当插件安装方式报错（npm i / npm add / yarn / pnpm 同判）', () => {
  for (const command of [`npm install ${PKG}`, `npm i ${PKG}`, `npm add ${PKG}`, `yarn add ${PKG}`, `pnpm add ${PKG}`]) {
    const report = findInstallDocProblems({ readmeText: validReadme({ installCommand: command }), packageVersion: VERSION })
    assert.equal(report.ok, false, `\`${command}\` 不应通过`)
    assert.ok(
      report.errors.some(e => e.kind === 'npm-install-as-plugin-method'),
      `\`${command}\` 应报 npm-install-as-plugin-method：${JSON.stringify(report.errors)}`,
    )
  }
})

test('安装闸：反例放行（行内 ✗ / 「不要」引导句 / 反例小节标题）', () => {
  const cases = {
    '行内 ✗': [`\`npm install ${PKG}\` ✗ 插件不会生效`],
    '「不要」引导句': ['**错误示范（不要这样做）：**', '', '```sh', `npm install ${PKG}`, '```'],
    '反例小节标题': ['### 反例：不要用 npm 装', '', '```sh', `npm install ${PKG}`, '```'],
  }
  for (const [label, extra] of Object.entries(cases)) {
    const report = findInstallDocProblems({ readmeText: validReadme({ extra: extra.join('\n') }), packageVersion: VERSION })
    assert.equal(report.ok, true, `${label} 应放行：${JSON.stringify(report.errors)}`)
  }
})

test('安装闸：三条验收命令缺一条就报错', () => {
  const base = validReadme()
  const cases = [
    ["node -e \"console.log(require('./package.json').dsh.profile.bundles)\"", 'acceptance-bundles-missing'],
    ['ls -d node_modules/@deepseek-ai/* 2>/dev/null | wc -l', 'acceptance-peer-count-missing'],
    ['dsh --profile web --dump-config | grep "^# =="', 'acceptance-dump-config-missing'],
  ]
  for (const [line, kind] of cases) {
    const report = findInstallDocProblems({ readmeText: base.replace(line, ''), packageVersion: VERSION })
    assert.equal(report.ok, false, `缺 ${kind} 应失败`)
    assert.ok(
      report.errors.some(e => e.kind === kind),
      `缺 ${kind} 应报 ${kind}：${JSON.stringify(report.errors)}`,
    )
  }
})

test('安装闸：--profile 写在 add 之后报错；反例行放行', () => {
  const wrong = findInstallDocProblems({
    readmeText: validReadme({ installCommand: `dsh plugin add ${PKG} --profile web` }),
    packageVersion: VERSION,
  })
  assert.ok(
    wrong.errors.some(e => e.kind === 'install-command-profile-position'),
    `--profile 位置错误应报 install-command-profile-position：${JSON.stringify(wrong.errors)}`,
  )

  const negative = findInstallDocProblems({
    readmeText: validReadme({ extra: `\`dsh plugin add <包> --profile web\` ✗ 会报 required option` }),
    packageVersion: VERSION,
  })
  assert.equal(negative.ok, true, `反例行应放行：${JSON.stringify(negative.errors)}`)
})

test('安装闸：未写确切版本 / 版本与 package.json 不一致只告警', () => {
  const unpinned = findInstallDocProblems({
    readmeText: validReadme({ installCommand: `dsh plugin --profile web add ${PKG}` }),
    packageVersion: VERSION,
  })
  assert.equal(unpinned.ok, true, `未写版本不应失败：${JSON.stringify(unpinned.errors)}`)
  assert.ok(unpinned.warnings.some(w => w.kind === 'install-version-unpinned'), JSON.stringify(unpinned.warnings))

  const stale = findInstallDocProblems({
    readmeText: validReadme({ installCommand: `dsh plugin --profile web add ${PKG}@0.0.1` }),
    packageVersion: VERSION,
  })
  assert.equal(stale.ok, true, `版本过期不应失败：${JSON.stringify(stale.errors)}`)
  assert.ok(stale.warnings.some(w => w.kind === 'install-version-stale'), JSON.stringify(stale.warnings))
})

test('安装闸 CLI：--json 输出 {ok, errors, warnings}', () => {
  const res = runGate(['--json'])
  assert.equal(res.code, 0, `--json 模式应当通过\n${res.stdout}\n${res.stderr}`)
  const report = JSON.parse(res.stdout)
  assert.equal(report.ok, true)
  assert.deepEqual(report.errors, [])
  assert.ok(Array.isArray(report.warnings), 'warnings 必须是数组')
})

test('改坏必红：删掉安装命令 → 闸退出码 1，还原后 sha256 一致并复绿', t => {
  const root = makeSandbox(t)
  const readmeFile = path.join(root, 'README.md')
  const original = fs.readFileSync(readmeFile, 'utf8')
  const originalSha = sha256(readmeFile)
  const realSha = sha256(README)

  const clean = runGate(['--root', root])
  assert.equal(clean.code, 0, `副本基线应当通过\n${clean.stdout}\n${clean.stderr}`)

  const lines = original.split('\n')
  const headingIndex = lines.findIndex(line => /^##\s+.*安装/.test(line))
  let sectionEnd = lines.length
  for (let i = headingIndex + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      sectionEnd = i
      break
    }
  }
  const kept = lines.filter(
    (line, i) => !(i > headingIndex && i < sectionEnd && line.includes('dsh plugin --profile web add')),
  )
  assert.ok(kept.length < lines.length, 'fixture drifted: 安装章节里找不到安装命令')
  fs.writeFileSync(readmeFile, kept.join('\n'))

  const broken = runGate(['--root', root])
  assert.equal(broken.code, 1, `删掉安装命令后闸应当失败\n${broken.stdout}`)
  assert.match(broken.stdout, /结果：FAIL/, broken.stdout)
  assert.match(broken.stdout, /没有 `dsh plugin --profile/, broken.stdout)

  fs.writeFileSync(readmeFile, original)
  assert.equal(sha256(readmeFile), originalSha, '还原后副本 sha256 必须与改坏前一致')
  assert.equal(sha256(README), realSha, '改坏验证不得触碰工作区真 README')

  const recovered = runGate(['--root', root])
  assert.equal(recovered.code, 0, `还原后闸应复绿\n${recovered.stdout}`)
})

test('改坏必红：把安装命令改成 npm install → 闸退出码 1，还原后 sha256 一致并复绿', t => {
  const root = makeSandbox(t)
  const readmeFile = path.join(root, 'README.md')
  const original = fs.readFileSync(readmeFile, 'utf8')
  const originalSha = sha256(readmeFile)
  const realSha = sha256(README)

  const clean = runGate(['--root', root])
  assert.equal(clean.code, 0, `副本基线应当通过\n${clean.stdout}\n${clean.stderr}`)

  const { text } = replaceInstallCommand(original, `npm install ${PKG}`)
  fs.writeFileSync(readmeFile, text)

  const broken = runGate(['--root', root])
  assert.equal(broken.code, 1, `改成 npm 安装后闸应当失败\n${broken.stdout}`)
  assert.match(broken.stdout, /结果：FAIL/, broken.stdout)
  assert.match(broken.stdout, /当作安装方式/, broken.stdout)

  fs.writeFileSync(readmeFile, original)
  assert.equal(sha256(readmeFile), originalSha, '还原后副本 sha256 必须与改坏前一致')
  assert.equal(sha256(README), realSha, '改坏验证不得触碰工作区真 README')

  const recovered = runGate(['--root', root])
  assert.equal(recovered.code, 0, `还原后闸应复绿\n${recovered.stdout}`)
})
