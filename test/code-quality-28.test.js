/**
 * 0.80.28 代码质量回归（静态卫生 + 脚本 CLI 面）。
 *
 * 1. 脚本 CLI 参数错误必须干净退出：`scripts/update-ci-host-lockfiles.mjs` 的
 *    parseArgs 在顶层直接调用，未知参数/缺值会抛未捕获异常（带堆栈、退出码 1），
 *    与同目录其它闸脚本（打印一行错误 + 退出码 2）不一致。
 * 2. 服务端模块不得留未使用的 import（死导入）：旧实现里 index.js 与
 *    merged/manager/session-data.js 各背着若干早已不用的符号。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'update-ci-host-lockfiles.mjs')

function runScript(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: REPO_ROOT, encoding: 'utf8' })
}

test('update-ci-host-lockfiles：未知参数打印单行错误并以 2 退出（无堆栈）', () => {
  const result = runScript(['--bogus'])
  assert.equal(result.status, 2, `未知参数应以 2 退出，实际 ${result.status}`)
  assert.match(result.stderr, /unknown argument: --bogus/)
  assert.doesNotMatch(result.stderr, /^\s+at\s/m, '不应把未捕获异常堆栈打给用户')
})

test('update-ci-host-lockfiles：缺参数值打印单行错误并以 2 退出（无堆栈）', () => {
  const result = runScript(['--leg'])
  assert.equal(result.status, 2, `缺参数值应以 2 退出，实际 ${result.status}`)
  assert.match(result.stderr, /missing value for --leg/)
  assert.doesNotMatch(result.stderr, /^\s+at\s/m, '不应把未捕获异常堆栈打给用户')
})

test('update-ci-host-lockfiles：--help 列出用法并以 0 退出', () => {
  const result = runScript(['--help'])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /usage: node scripts\/update-ci-host-lockfiles\.mjs/)
})

/** 从 import 声明里提取本地绑定名（含默认/命名/别名导入）。 */
function importedBindings(clause) {
  const names = []
  const brace = /\{([\s\S]*?)\}/.exec(clause)
  if (brace) {
    for (const part of brace[1].split(',')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const alias = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(trimmed)
      const local = alias ? alias[1] : trimmed
      if (local) names.push(local)
    }
  }
  const def = clause.replace(/\{[\s\S]*?\}/, '').split(',')[0].trim()
  if (def && !def.startsWith('*')) names.push(def)
  return names
}

/** 服务端模块里「导入后全文件只出现一次」的本地绑定（即未使用）。 */
function unusedImports(file) {
  const text = fs.readFileSync(file, 'utf8')
  const out = []
  const importRe = /import\s+([\s\S]*?)\s+from\s+['"][^'"]+['"]/g
  let match
  while ((match = importRe.exec(text))) {
    for (const name of importedBindings(match[1])) {
      const hits = text.match(new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\b`, 'g')) || []
      if (hits.length < 2) out.push(`${path.relative(REPO_ROOT, file)}: ${name}`)
    }
  }
  return out
}

test('服务端模块（src/*.js + src/merged/**）没有未使用的 import', () => {
  const files = [
    ...fs.readdirSync(path.join(REPO_ROOT, 'src')).filter(name => name.endsWith('.js')).map(name => path.join(REPO_ROOT, 'src', name)),
    ...fs
      .readdirSync(path.join(REPO_ROOT, 'src', 'merged'))
      .flatMap(dir =>
        fs
          .readdirSync(path.join(REPO_ROOT, 'src', 'merged', dir))
          .filter(name => name.endsWith('.js') && name !== 'client.js')
          .map(name => path.join(REPO_ROOT, 'src', 'merged', dir, name)),
      ),
  ]
  const found = files.flatMap(unusedImports)
  assert.deepEqual(found, [], `存在未使用的 import（死导入）:\n${found.join('\n')}`)
})
