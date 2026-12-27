/**
 * 0.62.0 · agent 工具开关（`config.exposeAgentTool`）的**真执行**用例。
 *
 * 背景：用户问「`message_ops` 为什么会给 agent 提供」并要求不再默认暴露。
 * 决定：默认 **false**（不注册、不进入 `ctx.inject(['tools'])` 等待），显式
 * `exposeAgentTool: true` 才恢复 0.61.0 的行为。这里锁的就是这个默认值与开关语义。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-toolgate-')
const { apply, _internals } = await import('../src/index.js')
const { validateConfig } = _internals

/** 记录 logs / 注入 / 工具注册的假 ctx。 */
function makeCtx({ withTools = true } = {}) {
  const registered = []
  const injects = []
  const logs = []
  const ctx = {
    registrations: [],
    get(name) {
      if (name === 'webServer') return { register: r => ctx.registrations.push(r) }
      if (name === 'tools' && withTools) return { register: t => registered.push(t) }
      return undefined
    },
    inject(deps, fn) {
      injects.push(deps)
      // 模拟宿主：有该服务就回调（与 cordis inject 语义一致）
      if (deps.every(d => (d === 'tools' ? withTools : false))) fn({ tools: { register: t => registered.push(t) } })
    },
    effect(fn) {
      return fn()
    },
  }
  return { ctx, registered, injects, logs }
}

test('默认配置：不注册 agent 工具，也不等待 tools 服务', () => {
  const h = makeCtx()
  const origLog = console.log
  console.log = (...a) => h.logs.push(a.join(' '))
  try {
    apply(h.ctx)
  } finally {
    console.log = origLog
  }
  assert.equal(h.registered.length, 0, '默认不得注册任何 agent 工具')
  assert.equal(h.injects.some(d => d[0] === 'tools'), false, '默认不得进入 tools 注入等待')
  assert.ok(
    h.logs.some(l => l.includes('agent tool disabled')),
    '关闭时必须留一行可观测日志（真机核验「到底有没有注册」靠它）',
  )
})

test('exposeAgentTool:true 时恢复注册路径（tools 缺失 → 进入注入等待）', () => {
  // 与 0.61.0 一致的容错语义：tools 服务缺席时不是 fatal，而是 `ctx.inject(['tools'])`
  // 等它出现。开关打开后这条路径必须重新生效。
  const h = makeCtx({ withTools: false })
  apply(h.ctx, { exposeAgentTool: true })
  assert.equal(h.injects.some(d => d[0] === 'tools'), true, '打开时必须等待 tools 服务')
})

test('exposeAgentTool:true 且 tools 已存在 → 直接进入注册路径', () => {
  const h = makeCtx({ withTools: true })
  apply(h.ctx, { exposeAgentTool: true })
  // `@deepseek-ai/dsh-tools` 在本测试环境不可解析 → 工具跳过；关键是**没有**报错，
  // 且不再走注入等待（服务已在，直接 tryRegister）。
  assert.equal(h.injects.some(d => d[0] === 'tools'), false, 'tools 已在时不该再等待')
})

test('validateConfig：exposeAgentTool 只接受布尔，默认 false，未知键仍 fail-loud', () => {
  assert.equal(validateConfig(undefined).exposeAgentTool, false)
  assert.equal(validateConfig(undefined).exposeSessionDeleteTool, false)
  assert.equal(validateConfig({}).exposeAgentTool, false)
  assert.equal(validateConfig({ exposeAgentTool: true }).exposeAgentTool, true)
  assert.equal(validateConfig({ exposeAgentTool: false }).exposeAgentTool, false)
  assert.throws(() => validateConfig({ exposeAgentTool: 'true' }), /exposeAgentTool must be a boolean/)
  assert.equal(validateConfig({ exposeSessionDeleteTool: true }).exposeSessionDeleteTool, true)
  assert.throws(() => validateConfig({ exposeSessionDeleteTool: 'true' }), /exposeSessionDeleteTool must be a boolean/)
  assert.throws(() => validateConfig({ exposeAgentTool: 1 }), /exposeAgentTool must be a boolean/)
  assert.throws(() => validateConfig({ exposeTool: true }), /unknown config key/)
})

test('默认关闭不影响 HTTP 面：路由仍全部注册', () => {
  const h = makeCtx()
  apply(h.ctx)
  assert.equal(
    h.ctx.registrations.length,
    19,
    'HTTP 端点与工具开关无关（0.74.0 移除仅对话框使用的 session/info；0.80.0 新增 /api/message-ops/edit）',
  )
})

test('工具定义本身未被削弱：开关关闭时 createMessageOpsTool 仍可构造（能力保留）', async () => {
  const { createMessageOpsTool } = await import('../src/index.js')
  const def = createMessageOpsTool({ defineTool: d => d, ops: {}, ctx: {} })
  assert.equal(def.name, 'message_ops')
  assert.deepEqual(def.parameters.action.enum, ['list', 'search', 'text', 'revert', 'delete', 'restore'])
})
