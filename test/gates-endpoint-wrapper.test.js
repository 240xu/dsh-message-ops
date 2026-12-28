/**
 * 端点文档闸 · 0.80.10 wrapper 调用解析回归。
 *
 * 主插件路由经 `registerRoute({ kind, path, handler })` 包一层，部分路由再由
 * `sessionAction(path, action)` 间接调用 `registerRoute`。闸必须：
 *   · 从 wrapper 调用点的对象字面量解析 path，从 handler 解析 methods/params；
 *   · 从 `sessionAction('/api/…', …)` 调用点还原嵌套 helper 的 path/methods/params；
 *   · 抑制 wrapper 声明内部 `host.register({...spec})` 的动态路径告警，但同文件
 *     其它 wrapper 调用点无法还原为非字面量路径时仍要告警；
 *   · README 记录但 wrapper 未注册的路径报错。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { makeTempDir } from './_tmp.js'
import { findEndpointDocProblems, parseRegisteredRoutes } from '../scripts/verify-endpoint-docs.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENDPOINT_GATE = path.join(ROOT, 'scripts', 'verify-endpoint-docs.mjs')

const WRAPPER_INDEX = [
  'function registerHttp(host, targetCtx) {',
  '  const registerRoute = spec =>',
  '    host.register({',
  '      ...spec,',
  '      handler:',
  '        spec && typeof spec.handler === "function"',
  '          ? async (req, res) => {',
  '              guardBodylessRequest(req, res)',
  '              return spec.handler(req, res)',
  '            }',
  '          : spec && spec.handler,',
  '    })',
  '',
  '  const sessionAction = (path, action) =>',
  '    targetCtx.effect(() =>',
  '      registerRoute({',
  '        kind: "exact",',
  '        path,',
  '        handler: async (req, res) => {',
  '          if (req.method !== "POST") return sendJson(res, 405, { ok: false })',
  '          const body = await readFencedBody(req, res)',
  '          return action(targetCtx, body, {})',
  '        },',
  '      }),',
  '    )',
  '',
  '  const prefsHandler = async (req, res) => {',
  '    if (req.method !== "GET" && req.method !== "POST") return',
  '    return sendJson(res, 200, { ok: true })',
  '  }',
  '',
  '  targetCtx.effect(() =>',
  '    registerRoute({',
  '      kind: "exact",',
  '      path: "/api/x/messages",',
  '      handler: async (req, res) => {',
  '        if (req.method !== "GET") return',
  '        const url = new URL(req.url, "http://localhost")',
  '        url.searchParams.get("sessionId")',
  '        url.searchParams.get("since")',
  '      },',
  '    }),',
  '  )',
  '',
  '  targetCtx.effect(() =>',
  '    registerRoute({',
  '      kind: "exact",',
  '      path: "/api/x/prefs",',
  '      handler: prefsHandler,',
  '    }),',
  '  )',
  '',
  '  sessionAction("/api/x/session/purge", (c, b) => b)',
  '}',
  '',
].join('\n')

const WRAPPER_README = [
  '## 端点',
  '',
  '| 方法 | 路径 | 说明 |',
  '|---|---|---|',
  '| GET | `/api/x/messages?sessionId=<id>&since=` | 消息列表 |',
  '| GET | `/api/x/prefs` | 偏好读取 |',
  '| POST | `/api/x/prefs` | 偏好写入 |',
  '| POST | `/api/x/session/purge` | 清空回收站 |',
  '',
].join('\n')

const routeByPath = parsed => new Map(parsed.routes.map(route => [route.path, route]))

test('wrapper 纯函数：registerRoute({path,handler}) 与嵌套 sessionAction 解析 path/methods/params，且无动态告警', () => {
  const parsed = parseRegisteredRoutes(WRAPPER_INDEX)
  assert.deepEqual(parsed.dynamic, [], `wrapper 内 host.register 的动态告警应被调用点还原抑制：${JSON.stringify(parsed.dynamic)}`)
  assert.equal(parsed.routes.length, 3, `应解析到 3 条路由：${JSON.stringify(parsed.routes)}`)

  const routes = routeByPath(parsed)
  const messages = routes.get('/api/x/messages')
  assert.ok(messages, '应解析到 wrapper 直接注册的 /api/x/messages')
  assert.equal(messages.kind, 'wrapper-call')
  assert.deepEqual(messages.methods, ['GET'])
  assert.deepEqual([...messages.params].sort(), ['sessionId', 'since'])

  const prefs = routes.get('/api/x/prefs')
  assert.ok(prefs, '应解析到 handler 具名常量的 /api/x/prefs')
  assert.equal(prefs.kind, 'wrapper-call')
  assert.deepEqual(prefs.methods, ['GET', 'POST'])
  assert.deepEqual(prefs.params, [])

  const purge = routes.get('/api/x/session/purge')
  assert.ok(purge, '应解析到嵌套 helper sessionAction 的 /api/x/session/purge')
  assert.equal(purge.kind, 'helper-call')
  assert.deepEqual(purge.methods, ['POST'])
  assert.deepEqual(purge.params, [])
})

test('wrapper 纯函数：README 与 wrapper/sessionAction 路由一致时 0 error / 0 warning', () => {
  const report = findEndpointDocProblems({ readmeText: WRAPPER_README, indexSource: WRAPPER_INDEX })
  assert.deepEqual(report.errors, [], `合法 wrapper fixture 不应报错：${JSON.stringify(report.errors)}`)
  assert.deepEqual(report.warnings, [], `合法 wrapper fixture 不应告警：${JSON.stringify(report.warnings)}`)
  assert.equal(report.stats.indexRoutes, 3)
})

test('wrapper 纯函数：README 记录但 wrapper 未注册路径 → readme-route-missing；注册未记录 → registered-route-undocumented', () => {
  const renamed = WRAPPER_INDEX.replace('"/api/x/session/purge"', '"/api/x/session/sweep"')
  const report = findEndpointDocProblems({ readmeText: WRAPPER_README, indexSource: renamed })
  const missing = report.errors.find(e => e.kind === 'readme-route-missing' && /\/api\/x\/session\/purge/.test(e.message))
  assert.ok(missing, `README 记录的 wrapper 路径未注册必须报错：${JSON.stringify(report.errors)}`)
  const undocumented = report.errors.find(
    e => e.kind === 'registered-route-undocumented' && /\/api\/x\/session\/sweep/.test(e.message),
  )
  assert.ok(undocumented, `wrapper 新路径未写 README 必须报错：${JSON.stringify(report.errors)}`)

  const missingRow = WRAPPER_README.split('\n')
    .filter(line => !line.includes('/api/x/messages'))
    .join('\n')
  const undocumentedReport = findEndpointDocProblems({ readmeText: missingRow, indexSource: WRAPPER_INDEX })
  const hit = undocumentedReport.errors.find(
    e => e.kind === 'registered-route-undocumented' && /\/api\/x\/messages/.test(e.message),
  )
  assert.ok(hit, `删除 README 的 wrapper 路由行应报 registered-route-undocumented：${JSON.stringify(undocumentedReport.errors)}`)
})

test('wrapper 纯函数：README 方法写错 → method-mismatch（方法取自 wrapper handler）', () => {
  const wrong = WRAPPER_README.replace('| POST | `/api/x/session/purge` |', '| GET | `/api/x/session/purge` |')
  const report = findEndpointDocProblems({ readmeText: wrong, indexSource: WRAPPER_INDEX })
  const hit = report.errors.find(
    e => e.kind === 'method-mismatch' && /\/api\/x\/session\/purge/.test(e.message) && /POST/.test(e.message),
  )
  assert.ok(hit, `sessionAction 只接受 POST，README 写 GET 应报 method-mismatch：${JSON.stringify(report.errors)}`)
})

test('wrapper 纯函数：同文件有字面量调用时，非字面量 wrapper 调用仍报 dynamic-route-path 且不被掩盖', () => {
  const dynamicIndex = WRAPPER_INDEX.replace(
    '      path: "/api/x/messages",',
    '      path: dynamicPath,',
  )
  assert.notEqual(dynamicIndex, WRAPPER_INDEX, 'fixture drifted: 替换 path 失败')
  const parsed = parseRegisteredRoutes(dynamicIndex)
  assert.equal(routeByPath(parsed).has('/api/x/messages'), false, '非字面量路径不得解析成固定路由')
  const callIndex = dynamicIndex.lastIndexOf('registerRoute', dynamicIndex.indexOf('path: dynamicPath'))
  const callLine = dynamicIndex.slice(0, callIndex).split('\n').length
  assert.deepEqual(parsed.dynamic, [{ line: callLine }], `未还原的 wrapper 调用点必须告警：${JSON.stringify(parsed.dynamic)}`)

  const readmeWithoutMessages = WRAPPER_README.split('\n')
    .filter(line => !line.includes('/api/x/messages'))
    .join('\n')
  const report = findEndpointDocProblems({ readmeText: readmeWithoutMessages, indexSource: dynamicIndex })
  assert.deepEqual(report.errors, [], `未声明的动态路由不应产生 README 缺失错误：${JSON.stringify(report.errors)}`)
  const warning = report.warnings.find(w => w.kind === 'dynamic-route-path' && w.line === callLine)
  assert.ok(warning, `应报告 dynamic-route-path 警告：${JSON.stringify(report.warnings)}`)
})

test('wrapper 纯函数：wrapper 调用缺失 path 属性 → 动态告警，README 同名路径报 readme-route-missing', () => {
  const missingPath = WRAPPER_INDEX.replace('      path: "/api/x/messages",\n', '')
  assert.notEqual(missingPath, WRAPPER_INDEX, 'fixture drifted: 删除 path 失败')
  const parsed = parseRegisteredRoutes(missingPath)
  assert.equal(routeByPath(parsed).has('/api/x/messages'), false)
  assert.equal(parsed.dynamic.length, 1, `缺失 path 的 wrapper 调用应留下动态告警：${JSON.stringify(parsed.dynamic)}`)
  const report = findEndpointDocProblems({ readmeText: WRAPPER_README, indexSource: missingPath })
  const hit = report.errors.find(e => e.kind === 'readme-route-missing' && /\/api\/x\/messages/.test(e.message))
  assert.ok(hit, `README 声明的 wrapper 路径缺失必须报错：${JSON.stringify(report.errors)}`)
})

test('真实 src/index.js：wrapper 与 sessionAction 路由均能解析且 0 动态告警', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8')
  const parsed = parseRegisteredRoutes(source)
  assert.deepEqual(parsed.dynamic, [], `真实源码不应有未还原的动态路径：${JSON.stringify(parsed.dynamic)}`)
  const routes = routeByPath(parsed)
  const messages = routes.get('/api/message-ops/messages')
  assert.ok(messages, '真实源码应解析到 /api/message-ops/messages')
  assert.equal(messages.kind, 'wrapper-call')
  assert.ok(messages.methods.includes('GET'))
  assert.ok(messages.params.includes('sessionId'))
  const purge = routes.get('/api/message-ops/session/purge')
  assert.ok(purge, '真实源码应解析到 /api/message-ops/session/purge')
  assert.equal(purge.kind, 'helper-call')
  assert.deepEqual(purge.methods, ['POST'])
})

/** 建只含闸所需文件的临时副本。 */
function makeSandbox(t) {
  const root = makeTempDir('iso-tr11-endpoint-wrapper-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'src', 'merged', 'manager'), { recursive: true })
  fs.mkdirSync(path.join(root, 'src', 'merged', 'delete'), { recursive: true })
  fs.writeFileSync(path.join(root, 'README.md'), WRAPPER_README)
  fs.writeFileSync(path.join(root, 'src', 'index.js'), WRAPPER_INDEX)
  fs.writeFileSync(path.join(root, 'src', 'merged', 'manager', 'index.js'), 'export const name = "manager"\n')
  fs.writeFileSync(path.join(root, 'src', 'merged', 'delete', 'index.js'), 'export const name = "delete"\n')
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
    return {
      code: typeof err.status === 'number' ? err.status : -1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    }
  }
}

test('wrapper CLI 改坏必红：删除 sessionAction 调用 → 退出码 1 并点名缺失路径，还原后 PASS', t => {
  const root = makeSandbox(t)
  const indexPath = path.join(root, 'src', 'index.js')
  const original = fs.readFileSync(indexPath, 'utf8')

  const clean = runGate(root)
  assert.equal(clean.code, 0, `wrapper 副本基线应当通过\n${clean.stdout}\n${clean.stderr}`)
  assert.match(clean.stdout, /结果：PASS（0 error \/ 0 warning）/, clean.stdout)
  assert.match(clean.stdout, /实际注册：src\/index\.js 3 条路由/, clean.stdout)

  const brokenSource = original.replace('  sessionAction("/api/x/session/purge", (c, b) => b)\n', '')
  assert.notEqual(brokenSource, original, 'fixture drifted: 删除 sessionAction 调用失败')
  fs.writeFileSync(indexPath, brokenSource)
  const broken = runGate(root)
  assert.equal(broken.code, 1, `删除 wrapper 路由后闸应当失败\n${broken.stdout}`)
  assert.match(broken.stdout, /\/api\/x\/session\/purge/, '失败报告必须点名缺失路径')
  assert.match(broken.stdout, /README 记录的端点未注册/, broken.stdout)

  fs.writeFileSync(indexPath, original)
  const restored = runGate(root)
  assert.equal(restored.code, 0, `还原 wrapper 源码后应当通过\n${restored.stdout}`)
})
