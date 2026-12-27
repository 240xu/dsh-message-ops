/**
 * 端点文档闸 · 合并路由覆盖（0.80.4 §5 对齐）。
 *
 * 合并后的 `/session-manager/api` 不走 `host.register({kind:'exact'})`，而是
 * `webServer.register({kind:'prefix', path:'/session-manager/api'})` + 文件内
 * `API_METHODS` 白名单 + 路径末尾方法分发。闸必须把每条白名单方法纳入覆盖，
 * 否则删除 README 说明或新增方法都会静默漂移。
 *
 * 「改坏必红」在临时副本（前缀 `iso-compat5-`）上执行，不碰工作区真文件。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { makeTempDir } from './_tmp.js'
import { fileURLToPath } from 'node:url'

import { findEndpointDocProblems } from '../scripts/verify-endpoint-docs.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENDPOINT_GATE = path.join(ROOT, 'scripts', 'verify-endpoint-docs.mjs')

const MANAGER_SOURCE = [
  "const API_METHODS = new Set(['list', 'details', 'archive', 'unarchive', 'delete', 'delete-file', 'open-folder', 'folder-path', 'session-file-path', 'agent-tools', 'set-agent-tool'])",
  'async function handleRequest(ctx, req, res) {',
  "  if (req.method !== 'POST') return res.end()",
  "  const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname",
  "  const method = pathname.startsWith('/session-manager/api/') ? pathname.slice('/session-manager/api/'.length) : ''",
  '  if (!API_METHODS.has(method)) return res.end()',
  '}',
  'function apply(ctx) {',
  "  ctx.inject(['webServer'], (sub) => {",
  '    sub.effect(() => sub.webServer.register({',
  "      kind: 'prefix',",
  "      path: '/session-manager/api',",
  '      handler: async (req, res) => { await handleRequest(ctx, req, res) },',
  '    }))',
  '  })',
  '}',
  'export { apply }',
  '',
].join('\n')

const MERGED_ROW =
  '| POST | `/session-manager/api` | 会话管理器（方法写在路径末尾）：`list`、`details`、`archive`、`unarchive`、`delete`、`delete-file`、`open-folder`、`folder-path`、`session-file-path`、`agent-tools`、`set-agent-tool` |'

const BASE_ROW = '| GET | `/api/x/health` | 健康检查 |'
const README = ['## 端点', '', '| 方法 | 路径 | 说明 |', '|---|---|---|', BASE_ROW, MERGED_ROW, ''].join('\n')

const INDEX_SOURCE = [
  'function registerHttp(host) {',
  '  host.register({',
  "    kind: 'exact',",
  "    path: '/api/x/health',",
  "    handler: async (req, res) => { if (req.method !== 'GET') return res.end() },",
  '  })',
  '}',
  '',
].join('\n')

const mergedSources = [
  { file: 'src/merged/manager/index.js', text: MANAGER_SOURCE },
  { file: 'src/merged/delete/index.js', text: 'export const name = "dsh-session-delete"\n' },
]

test('合并路由纯函数：README 记录 `/session-manager/api` 与方法白名单时通过', () => {
  const clean = findEndpointDocProblems({ readmeText: README, indexSource: INDEX_SOURCE, mergedSources })
  assert.deepEqual(clean.errors, [], `合法合并路由 fixture 不应报错：${JSON.stringify(clean.errors)}`)
  assert.ok(clean.stats.mergedRoutes >= 1, `stats 应报告合并路由数：${JSON.stringify(clean.stats)}`)
})

test('合并路由纯函数：删掉 README 的 `/session-manager/api` 行 → 报 registered-route-undocumented', () => {
  const withoutRow = README.replace(MERGED_ROW + '\n', '')
  const report = findEndpointDocProblems({ readmeText: withoutRow, indexSource: INDEX_SOURCE, mergedSources })
  const hit = report.errors.find(e => e.kind === 'registered-route-undocumented' && /\/session-manager\/api/.test(e.message))
  assert.ok(hit, `应报合并路由未记录：${JSON.stringify(report.errors)}`)
})

test('合并路由纯函数：README 漏掉某个方法（delete-file）→ 报 merged-method-undocumented', () => {
  const report = findEndpointDocProblems({
    readmeText: README.replace('`delete-file`、', ''),
    indexSource: INDEX_SOURCE,
    mergedSources,
  })
  const hit = report.errors.find(e => e.kind === 'merged-method-undocumented' && /delete-file/.test(e.message))
  assert.ok(hit, `应点名缺失方法 delete-file：${JSON.stringify(report.errors)}`)
})

test('合并路由纯函数：源码 API_METHODS 新增方法但 README 未写 → 报错点名新方法', () => {
  const grown = MANAGER_SOURCE.replace("'set-agent-tool']", "'set-agent-tool', 'new-method']")
  const report = findEndpointDocProblems({
    readmeText: README,
    indexSource: INDEX_SOURCE,
    mergedSources: [{ file: 'src/merged/manager/index.js', text: grown }],
  })
  const hit = report.errors.find(e => e.kind === 'merged-method-undocumented' && /new-method/.test(e.message))
  assert.ok(hit, `应点名缺失方法 new-method：${JSON.stringify(report.errors)}`)
})

test('合并路由纯函数：README 方法不符（GET 而非 POST）→ 报 method-mismatch', () => {
  const report = findEndpointDocProblems({
    readmeText: README.replace('| POST | `/session-manager/api` |', '| GET | `/session-manager/api` |'),
    indexSource: INDEX_SOURCE,
    mergedSources,
  })
  const hit = report.errors.find(e => e.kind === 'method-mismatch' && /\/session-manager\/api/.test(e.message))
  assert.ok(hit, `应报方法不一致：${JSON.stringify(report.errors)}`)
})

test('合并路由纯函数：非 webServer 的 register 调用（如 ctx.tools.register）不误报为路由', () => {
  const deleteSource = [
    'function apply(ctx) {',
    '  ctx.tools.register({ name: "x", handler: async () => {} })',
    '  ctx.slots.register({ name: "slot" })',
    '}',
    '',
  ].join('\n')
  const report = findEndpointDocProblems({
    readmeText: README,
    indexSource: INDEX_SOURCE,
    mergedSources: [
      { file: 'src/merged/manager/index.js', text: MANAGER_SOURCE },
      { file: 'src/merged/delete/index.js', text: deleteSource },
    ],
  })
  assert.deepEqual(report.errors, [], `tools/slots register 不得被当成 HTTP 路由：${JSON.stringify(report.errors)}`)
})

/** 建只含闸所需文件的临时副本。 */
function makeSandbox(t) {
  const root = makeTempDir('iso-compat5-gate-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'src', 'merged', 'manager'), { recursive: true })
  fs.mkdirSync(path.join(root, 'src', 'merged', 'delete'), { recursive: true })
  fs.copyFileSync(path.join(ROOT, 'src', 'index.js'), path.join(root, 'src', 'index.js'))
  fs.copyFileSync(
    path.join(ROOT, 'src', 'merged', 'manager', 'index.js'),
    path.join(root, 'src', 'merged', 'manager', 'index.js'),
  )
  fs.copyFileSync(
    path.join(ROOT, 'src', 'merged', 'delete', 'index.js'),
    path.join(root, 'src', 'merged', 'delete', 'index.js'),
  )
  fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(root, 'README.md'))
  return root
}

function runGate(root) {
  try {
    const stdout = execFileSync(process.execPath, [ENDPOINT_GATE, '--root', root], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    })
    return { code: 0, stdout, stderr: '' }
  } catch (err) {
    return { code: typeof err.status === 'number' ? err.status : -1, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }
  }
}

test('合并路由 CLI 改坏必红：删掉 README `/session-manager/api` 行 → 退出码 1，还原后 PASS', t => {
  const root = makeSandbox(t)
  const readmeFile = path.join(root, 'README.md')
  const original = fs.readFileSync(readmeFile, 'utf8')
  const lines = original.split('\n')
  // 只认端点表行（README 正文/变更摘要也可能提到 `/session-manager/api`）。
  const index = lines.findIndex(line => line.trim().startsWith('|') && line.includes('`/session-manager/api`'))
  assert.ok(index >= 0, 'fixture drifted: README 里找不到 `/session-manager/api` 端点行')

  const clean = runGate(root)
  assert.equal(clean.code, 0, `副本基线应当通过\n${clean.stdout}\n${clean.stderr}`)

  lines.splice(index, 1)
  fs.writeFileSync(readmeFile, lines.join('\n'))
  const broken = runGate(root)
  assert.equal(broken.code, 1, `删掉合并端点行后闸应当失败\n${broken.stdout}`)
  assert.match(broken.stdout, /session-manager\/api/, '失败报告必须点名合并端点')
  assert.match(broken.stdout, /已注册但 README 未记录/, broken.stdout)

  fs.writeFileSync(readmeFile, original)
  const restored = runGate(root)
  assert.equal(restored.code, 0, `还原后应当通过\n${restored.stdout}`)
})
