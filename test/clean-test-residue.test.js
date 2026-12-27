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

test('清理前缀覆盖 test/ 下所有临时目录夹具前缀（防止新增前缀漏清）', () => {
  const testDir = path.join(repoRoot, 'test')
  const used = new Set()
  for (const name of fs.readdirSync(testDir)) {
    if (!name.endsWith('.js')) continue
    const src = fs.readFileSync(path.join(testDir, name), 'utf8')
    for (const m of src.matchAll(/(?:makeTempDir|mkdtempSync\(path\.join\(os\.tmpdir\(\),)\s*[\x27"]([^\x27"]+)[\x27"]/g)) used.add(m[1])
    for (const m of src.matchAll(/tempDir\(t,\s*prefix\s*=\s*[\x27"]([^\x27"]+)[\x27"]/g)) used.add(m[1])
  }
  const uncovered = [...used].filter(prefix => !PREFIXES.some(p => prefix.startsWith(p)))
  assert.deepEqual(uncovered, [], 'test/ 使用了未登记在 clean-test-residue PREFIXES 里的临时目录前缀')
})
