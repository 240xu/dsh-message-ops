/**
 * scripts/clean-test-residue.mjs 的前缀覆盖回归测试。
 *
 * 0.80.2：仓库测试实际使用的临时目录前缀包括 `mops-`、`dsh-msgops-`、
 * `shadow-attr-`（以及历史前缀 `dsh-message-ops-`/`message-ops-`），
 * 旧脚本只清了三种，`/tmp` 里堆了 600+ 个 `dsh-msgops-*` 夹具。
 *
 * 用 TMPDIR 指向隔离目录后真跑脚本（不碰真实 /tmp 的其它条目），断言：
 *   · 已覆盖前缀的旧目录被删；
 *   · 未覆盖前缀（无关目录）保持不动；
 *   · `--dry-run` 不删任何东西。
 *
 * 同时静态守卫 test/ 源码：临时目录只能通过 makeTempDir 或
 * `fs.mkdtempSync(path.join(os.tmpdir(), …))` 创建，禁止硬编码 `/tmp/…` 作为
 * 临时目录（会话 header 的 cwd、纯路径解析数据等字符串夹具不受影响）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { PREFIXES } from '../scripts/clean-test-residue.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(repoRoot, 'scripts', 'clean-test-residue.mjs')

function makeTemp(t) {
  const dir = makeTempDir('iso-compatfix-residue-')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function seedDir(root, name) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'fixture.txt'), 'x')
  return dir
}

function runClean(tmp, args = []) {
  return spawnSync(process.execPath, [script, '--older-ms', '0', ...args], {
    env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    encoding: 'utf8',
  })
}

test('清理脚本覆盖 dsh-msgops- 与 shadow-attr- 前缀，且不误删无关目录', (t) => {
  const tmp = makeTemp(t)
  const covered = [
    seedDir(tmp, 'dsh-msgops-deferred-abc123'),
    seedDir(tmp, 'dsh-msgops-abc123'),
    seedDir(tmp, 'shadow-attr-abc123'),
    seedDir(tmp, 'mops-cascade-abc123'),
    seedDir(tmp, 'dsh-message-ops-old123'),
    seedDir(tmp, 'message-ops-old123'),
    seedDir(tmp, 'dsh-xproc-lock-abc123'),
    seedDir(tmp, 'iso-h9-home-abc123'),
    seedDir(tmp, 'iso-se11-edge-abc123'),
    seedDir(tmp, 'iso-xh10-lock-abc123'),
    seedDir(tmp, 'iso-sa13-audit-abc123'),
  ]
  const unrelated = seedDir(tmp, 'not-ours-abc123')
  const result = runClean(tmp)
  assert.equal(result.status, 0, `脚本退出码异常: ${result.stderr}`)
  for (const dir of covered) assert.equal(fs.existsSync(dir), false, `应清理 ${path.basename(dir)}`)
  assert.equal(fs.existsSync(unrelated), true, '无关目录不得被清理')
})

test('--dry-run 只报告不删除', (t) => {
  const tmp = makeTemp(t)
  const dir = seedDir(tmp, 'dsh-msgops-dryrun-abc123')
  const result = runClean(tmp, ['--dry-run'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /removed 1 dir/, 'dry-run 仍应统计候选数')
  assert.equal(fs.existsSync(dir), true, 'dry-run 不得真的删除')
})

function tempPrefixesInSource(src) {
  const used = new Set()
  for (const m of src.matchAll(/(?:makeTempDir\s*\(|mkdtempSync\(path\.join\(os\.tmpdir\(\),)\s*[\x27"]([^\x27"]+)[\x27"]/g)) used.add(m[1])
  for (const m of src.matchAll(/tempDir\(t,\s*prefix\s*=\s*[\x27"]([^\x27"]+)[\x27"]/g)) used.add(m[1])
  return used
}

function uncoveredPrefixes(used) {
  return [...used].filter(prefix => !PREFIXES.some(p => prefix.startsWith(p)))
}

/**
 * 找出测试源码里硬编码 `/tmp` 作为临时目录创建的写法。
 * 只检查临时目录创建调用与 path.join('/tmp') 夹具路径，不检查作为字符串数据的
 * 会话 cwd/日志路径字面量。
 */
function hardcodedTmpViolations(src) {
  const hits = []
  const patterns = [
    // 目录/临时目录 API 直接或 path.join/resolve 传字面量 /tmp
    /(?:mkdtemp(?:Sync|DisposableSync)?|mkdir(?:Sync)?)\s*\(\s*(?:path\.(?:join|resolve)\(\s*)?['"`]\/tmp(?:[\/'"`]|$)/g,
    // 所有 mkdtemp 调用都必须走 path.join(os.tmpdir(), …)
    /mkdtemp(?:Sync|DisposableSync)?\s*\(\s*(?!path\.join\(\s*os\.tmpdir\(\s*\)\s*,)/g,
    // makeTempDir 的 prefix 只能是相对前缀
    /\bmakeTempDir\s*\(\s*['"`](?:\/|~)/g,
  ]
  for (const re of patterns) for (const m of src.matchAll(re)) hits.push(m[0])
  for (const line of src.split('\n')) {
    if (/\bassert\./.test(line)) continue
    if (/path\.(?:join|resolve)\(\s*['"`]\/tmp(?:[\/'"`]|$)/.test(line)) hits.push(line.trim())
  }
  return hits
}

test('清理前缀覆盖 test/ 下所有临时目录夹具前缀（防止新增前缀漏清）', () => {
  const testDir = path.join(repoRoot, 'test')
  const used = new Set()
  for (const name of fs.readdirSync(testDir)) {
    if (!name.endsWith('.js') || name === 'clean-test-residue.test.js') continue
    const src = fs.readFileSync(path.join(testDir, name), 'utf8')
    for (const prefix of tempPrefixesInSource(src)) used.add(prefix)
  }
  assert.deepEqual(uncoveredPrefixes(used), [], 'test/ 使用了未登记在 clean-test-residue PREFIXES 里的临时目录前缀')
})

test('未登记的临时目录前缀会被前缀守卫抓住（负控）', () => {
  const used = tempPrefixesInSource("const d = makeTempDir('iso-tmp16-unregistered-' + suffix)\n")
  assert.deepEqual(uncoveredPrefixes(used), ['iso-tmp16-unregistered-'])
})

test('test/ 源码不得硬编码 /tmp 创建临时目录（负控：拒绝非法写法、放行合法数据）', () => {
  const violations = []
  const testDir = path.join(repoRoot, 'test')
  for (const name of fs.readdirSync(testDir)) {
    if (!name.endsWith('.js') || name === 'clean-test-residue.test.js') continue
    const src = fs.readFileSync(path.join(testDir, name), 'utf8')
    for (const hit of hardcodedTmpViolations(src)) violations.push(`${name}: ${hit}`)
  }
  assert.deepEqual(violations, [], 'test/ 存在硬编码 /tmp 的临时目录创建；请改用 makeTempDir 或 os.tmpdir()')

  const rejected = [
    "const HOME = fs.mkdtempSync('/tmp/iso-xh10-x-')\n",
    "const HOME = fs.mkdtempSync(path.join('/tmp', 'iso-se11-x-'))\n",
    'const HOME = fs.mkdtempSync(`/tmp/${prefix}`)\n',
    "fs.mkdirSync('/tmp/iso-h9-dir-', { recursive: true })\n",
    "const HOME = makeTempDir('/tmp/iso-h9-')\n",
    "const HOME = path.join('/tmp', 'iso-sa13-x')\n",
  ]
  for (const src of rejected) assert.notDeepEqual(hardcodedTmpViolations(src), [], `应拒绝：${src.trim()}`)

  const accepted = [
    "const HOME = makeTempDir('iso-tmp16-ok-')\n",
    "const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-tmp16-ok-'))\n",
    "const header = { cwd: '/tmp/iso-proj', delegationDepth: 0 }\n",
    "const CWD = '/tmp/iso-sa13-audit'\n",
    "assert.equal(first, path.join('/tmp/iso-stfix-first', 'sessions'))\n",
  ]
  for (const src of accepted) assert.deepEqual(hardcodedTmpViolations(src), [], `不应误报：${src.trim()}`)
})
