/**
 * 两道仓库一致性闸的测试接入 + 「改坏必红」自证。
 *
 * 闸本身是独立脚本（`npm run verify:i18n` / `npm run verify:endpoints`），
 * 校验逻辑同时导出为纯函数（`findI18nProblems` / `findEndpointDocProblems`），
 * 本测试既跑 CLI（验证退出码），也直接调纯函数（验证判定规则，不碰文件系统）。
 *
 * 「改坏必红」的改坏动作**在临时目录的副本上**做，不碰工作区真文件：
 * `node --test` 会并行跑测试文件，临时改真文件会与其它读同一文件的测试竞态。
 * 副本上改坏 → 闸退出码 1 → 还原后 sha256 与原文件一致；同时断言真文件 sha256 全程不变。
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

import { findEndpointDocProblems } from '../scripts/verify-endpoint-docs.mjs'
import { findI18nProblems } from '../scripts/verify-i18n-keys.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const I18N_GATE = path.join(ROOT, 'scripts', 'verify-i18n-keys.mjs')
const ENDPOINT_GATE = path.join(ROOT, 'scripts', 'verify-endpoint-docs.mjs')
/**
 * 闸是纯扫描，空闲机约 0.4–0.7s（i18n）/ 0.2–0.4s（端点）；高负载（CI 并行、
 * 双跑、loadavg 8–21）实测可到 3–5s，旧 2000ms 硬预算会在极端争用下假红。
 * 改为既跑 3 次取中位数（单次调度抖动/CPU 抢占不判红），又把上限放到 10s
 * （仍能抓住 O(n²) 或 sleep 这类明显退化）。退出码/输出/文件不变断言保持严格。
 */
const GATE_BUDGET_MS = 10_000
const GATE_SAMPLES = 3
const GATE_SPAWN_TIMEOUT_MS = 30_000

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

/** 跑一次闸 CLI，返回退出码与输出（非 0 退出不抛异常）。 */
function runGate(script, args = []) {
  const startedAt = process.hrtime.bigint()
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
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
function runGateMedian(script, args = []) {
  const runs = []
  for (let i = 0; i < GATE_SAMPLES; i += 1) runs.push(runGate(script, args))
  const failed = runs.find(r => r.code !== 0)
  const sorted = runs.map(r => r.elapsedMs).sort((a, b) => a - b)
  return { run: failed || runs[runs.length - 1], medianMs: sorted[Math.floor(sorted.length / 2)], runs }
}

/** 建一个只含闸所需文件的临时仓库副本，返回根目录。 */
function makeSandbox(t) {
  const root = makeTempDir('mops-gates-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'src', 'client'), { recursive: true })
  const clientDir = path.join(ROOT, 'src', 'client')
  for (const name of fs.readdirSync(clientDir)) {
    if (name.endsWith('.js')) fs.copyFileSync(path.join(clientDir, name), path.join(root, 'src', 'client', name))
  }
  fs.copyFileSync(path.join(ROOT, 'src', 'index.js'), path.join(root, 'src', 'index.js'))
  fs.mkdirSync(path.join(root, 'src', 'merged', 'manager'), { recursive: true })
  fs.mkdirSync(path.join(root, 'src', 'merged', 'delete'), { recursive: true })
  fs.copyFileSync(path.join(ROOT, 'src', 'merged', 'manager', 'index.js'), path.join(root, 'src', 'merged', 'manager', 'index.js'))
  fs.copyFileSync(path.join(ROOT, 'src', 'merged', 'delete', 'index.js'), path.join(root, 'src', 'merged', 'delete', 'index.js'))
  fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(root, 'README.md'))
  return root
}

test('i18n 闸：当前仓库通过（退出码 0）', () => {
  const dictFile = path.join(ROOT, 'src', 'client', '10-i18n.js')
  const before = sha256(dictFile)
  const { run: res, medianMs, runs } = runGateMedian(I18N_GATE)
  assert.equal(res.code, 0, `i18n 闸应当通过，实际退出码 ${res.code}\n${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /结果：PASS/, res.stdout)
  assert.ok(
    medianMs < GATE_BUDGET_MS,
    `i18n 闸中位耗时 ${medianMs.toFixed(0)}ms（${GATE_SAMPLES} 次：${runs.map(r => r.elapsedMs.toFixed(0)).join('/')}ms），超过 ${GATE_BUDGET_MS}ms 预算`,
  )
  assert.equal(sha256(dictFile), before, '闸不得修改被扫描的源文件')
})

test('端点闸：当前仓库通过（退出码 0）', () => {
  const files = [path.join(ROOT, 'README.md'), path.join(ROOT, 'src', 'index.js')]
  const before = files.map(sha256)
  const { run: res, medianMs, runs } = runGateMedian(ENDPOINT_GATE)
  assert.equal(res.code, 0, `端点闸应当通过，实际退出码 ${res.code}\n${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /结果：PASS/, res.stdout)
  assert.ok(
    medianMs < GATE_BUDGET_MS,
    `端点闸中位耗时 ${medianMs.toFixed(0)}ms（${GATE_SAMPLES} 次：${runs.map(r => r.elapsedMs.toFixed(0)).join('/')}ms），超过 ${GATE_BUDGET_MS}ms 预算`,
  )
  assert.deepEqual(files.map(sha256), before, '闸不得修改 README / src/index.js')
})

test('改坏必红：删掉一条 zh 字典键 → i18n 闸退出码 1，还原后 sha256 一致', t => {
  const root = makeSandbox(t)
  const dictFile = path.join(root, 'src', 'client', '10-i18n.js')
  const original = fs.readFileSync(dictFile, 'utf8')
  const originalSha = sha256(dictFile)

  const clean = runGate(I18N_GATE, ['--root', root])
  assert.equal(clean.code, 0, `副本基线应当通过\n${clean.stdout}\n${clean.stderr}`)

  const lines = original.split('\n')
  const index = lines.findIndex(line => line.includes("'dock.stale'"))
  assert.ok(index >= 0, 'fixture drifted: 副本里找不到 dock.stale 键')
  lines.splice(index, 1)
  fs.writeFileSync(dictFile, lines.join('\n'))

  const broken = runGate(I18N_GATE, ['--root', root])
  assert.equal(broken.code, 1, `删掉 zh 键后闸应当失败\n${broken.stdout}`)
  assert.match(broken.stdout, /dock\.stale/, '失败报告必须点名被删的 key')
  assert.match(broken.stdout, /结果：FAIL/, broken.stdout)

  fs.writeFileSync(dictFile, original)
  assert.equal(sha256(dictFile), originalSha, '还原后副本 sha256 必须与改坏前一致')
})

test('改坏必红：从 README 删一行端点 → 端点闸退出码 1，还原后 sha256 一致', t => {
  const root = makeSandbox(t)
  const readmeFile = path.join(root, 'README.md')
  const original = fs.readFileSync(readmeFile, 'utf8')
  const originalSha = sha256(readmeFile)

  const clean = runGate(ENDPOINT_GATE, ['--root', root])
  assert.equal(clean.code, 0, `副本基线应当通过\n${clean.stdout}\n${clean.stderr}`)

  const lines = original.split('\n')
  const index = lines.findIndex(line => line.includes('`/api/message-ops/session/purge`'))
  assert.ok(index >= 0, 'fixture drifted: README 里找不到 /session/purge 端点行')
  lines.splice(index, 1)
  fs.writeFileSync(readmeFile, lines.join('\n'))

  const broken = runGate(ENDPOINT_GATE, ['--root', root])
  assert.equal(broken.code, 1, `删掉 README 端点行后闸应当失败\n${broken.stdout}`)
  assert.match(broken.stdout, /session\/purge/, '失败报告必须点名被删的端点')
  assert.match(broken.stdout, /已注册但 README 未记录/, broken.stdout)

  fs.writeFileSync(readmeFile, original)
  assert.equal(sha256(readmeFile), originalSha, '还原后副本 sha256 必须与改坏前一致')
})

test('i18n 纯函数：同一字典内重复键报错并给两处行号；zh / en 各一份不算重复', () => {
  const fixture = extraZhEntry => [
    'const zhDict = {',
    "  'a.one': '一 {n}',",
    "  'a.two': '二',",
    ...(extraZhEntry ? [extraZhEntry] : []),
    '}',
    'const enDict = {',
    "  'a.one': 'one {n}',",
    "  'a.two': 'two',",
    '}',
    "const t = (props && props.t) || __t",
    "const x = t('a.one', { n: 1 })",
    '',
  ].join('\n')

  // 两本字典各有一份 'a.one' 是正常形态，不得报重复
  const clean = findI18nProblems([{ file: 'fixture.js', text: fixture('') }])
  assert.deepEqual(clean.errors, [], `合法 fixture 不应报错：${JSON.stringify(clean.errors)}`)

  // zh 字典里插了重复键（lead 踩过的真实缺陷：后者覆盖前者，页面直接显示英文）
  const duplicated = findI18nProblems([{ file: 'fixture.js', text: fixture("  'a.two': '二（重复）',") }])
  const dup = duplicated.errors.find(e => e.kind === 'duplicate-key')
  assert.ok(dup, `应报 duplicate-key：${JSON.stringify(duplicated.errors)}`)
  assert.match(dup.message, /'a\.two'/, dup.message)
  assert.match(dup.message, /第 3 行/, dup.message)
  assert.match(dup.message, /第 4 行/, dup.message)
})

test('i18n 纯函数：键集不一致 / 引用缺失 / 占位符不一致分别报错', () => {
  const base = [
    'const zhDict = {',
    "  'a.one': '一 {n}',",
    "  'a.two': '二',",
    '}',
    'const enDict = {',
    "  'a.one': 'one {n}',",
    "  'a.two': 'two',",
    '}',
    "const t = (props && props.t) || __t",
    "const x = t('a.one', { n: 1 })",
    '',
  ].join('\n')

  const kinds = text => findI18nProblems([{ file: 'fixture.js', text }]).errors.map(e => e.kind)

  assert.ok(
    kinds(base.replace("  'a.two': 'two',\n", '')).includes('key-set-mismatch'),
    'en 缺 key 应报 key-set-mismatch',
  )
  assert.ok(
    kinds(base.replace("t('a.one', { n: 1 })", "t('a.three')")).includes('missing-key'),
    '引用不存在的 key 应报 missing-key',
  )
  assert.ok(
    kinds(base.replace("'one {n}'", "'one'")).includes('placeholder-mismatch'),
    'zh/en 占位符不一致应报 placeholder-mismatch',
  )
})

test('端点纯函数：README 行 / 注册路由 / 查询参数三类漂移都能定位', () => {
  const readme = [
    '## 端点',
    '',
    '| 方法 | 路径 | 说明 |',
    '|---|---|---|',
    '| GET | `/api/x/list?sessionId=<id>` | 列表 |',
    '| POST | `/api/x/act` | 动作 |',
    '',
  ].join('\n')
  const indexSource = [
    'function registerHttp(host) {',
    '  host.register({',
    "    kind: 'exact',",
    "    path: '/api/x/list',",
    '    handler: async (req, res) => {',
    "      if (req.method !== 'GET') return res.end()",
    "      const url = new URL(req.url, 'http://localhost')",
    "      url.searchParams.get('sessionId')",
    '    },',
    '  })',
    '  host.register({',
    "    kind: 'exact',",
    "    path: '/api/x/act',",
    '    handler: async (req, res) => {',
    "      if (req.method !== 'POST') return res.end()",
    '    },',
    '  })',
    '}',
    '',
  ].join('\n')

  const clean = findEndpointDocProblems({ readmeText: readme, indexSource })
  assert.deepEqual(clean.errors, [], `合法 fixture 不应报错：${JSON.stringify(clean.errors)}`)

  const removedRow = findEndpointDocProblems({
    readmeText: readme.replace(/^\| POST \| `\/api\/x\/act`.*\n/m, ''),
    indexSource,
  })
  assert.ok(removedRow.errors.some(e => e.kind === 'registered-route-undocumented'), JSON.stringify(removedRow.errors))

  const fakeRow = findEndpointDocProblems({
    readmeText: readme.replace('| POST | `/api/x/act` |', '| POST | `/api/x/nope` | x |\n| POST | `/api/x/act` |'),
    indexSource,
  })
  assert.ok(fakeRow.errors.some(e => e.kind === 'readme-route-missing'), JSON.stringify(fakeRow.errors))

  const undeclaredParam = findEndpointDocProblems({
    readmeText: readme.replace('?sessionId=<id>', ''),
    indexSource,
  })
  assert.ok(undeclaredParam.errors.some(e => e.kind === 'read-param-undocumented'), JSON.stringify(undeclaredParam.errors))

  const unreadParam = findEndpointDocProblems({
    readmeText: readme.replace('| 列表 |', '| 列表 `view=` |').replace('?sessionId=<id>', '?sessionId=<id>&view='),
    indexSource,
  })
  assert.ok(unreadParam.errors.some(e => e.kind === 'declared-param-not-read'), JSON.stringify(unreadParam.errors))
})
