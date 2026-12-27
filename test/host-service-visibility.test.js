/**
 * 0.39.4：宿主服务只能经 `ctx.inject` 看到时的守卫完整性（srv-audit D1）。
 *
 * 0.2.3 的 fiber 隔离下插件 fiber 里 `ctx.get('sessions'/'agents')` 可能恒
 * undefined；若守卫只看 ctx.get，运行中的会话会被放行写入、live 会话会被当
 * 磁盘会话搬目录。这里用「服务只在 inject 命名空间里可见」的假 ctx 锁住行为。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { _internals } = await import('../src/index.js')
const trash = await import('../src/session-trash.js')
const { encodeSessionFile } = await import('../src/session-file.js')

const SID = 'session-aaaa1111-2222-4333-8444-555566667777'

/** 服务只在 inject 命名空间可见：ctx.get / 属性访问全空。 */
function injectOnlyCtx({ agents, sessions }) {
  const injected = []
  return {
    injected,
    get: () => undefined,
    inject(deps, fn) {
      injected.push(deps.join(','))
      const sub = {}
      if (agents) sub.agents = agents
      if (sessions) sub.sessions = sessions
      fn(sub)
    },
    on: () => () => {},
    effect: fn => fn(),
  }
}

function fakeAgents(map) {
  return { get: id => map[id] }
}

test('running 会话：服务只经 inject 可见时 isRunning 必须为真（否则会写进运行中的会话）', () => {
  const agents = fakeAgents({ [SID]: { status: 'running', phase: { kind: 'running' } } })
  const ctx = injectOnlyCtx({ agents })
  _internals.captureServices(ctx)
  assert.equal(_internals.serviceOf(ctx, 'agents'), agents, '捕获实例必须是同一个对象')
  assert.equal(_internals.isRunning(ctx, SID), true, 'running 必须被识别')
  assert.equal(_internals.isRunning(ctx, SID + '-other'), false, '无关会话不得误判')
})

test('phase 闸：服务只经 inject 可见时 maintenance 也必须 409（liveAgentOf 用捕获实例）', async () => {
  const { livePhaseError } = await import('../src/ops-core.js')
  const agents = fakeAgents({ [SID]: { status: 'idle', phase: { kind: 'maintenance' } } })
  const ctx = injectOnlyCtx({ agents })
  _internals.captureServices(ctx)
  const session = { id: SID }
  const err = livePhaseError(ctx, session, _internals.serviceOf(ctx, 'agents'))
  assert.ok(err, 'maintenance 必须被闸住')
  assert.equal(err.status, 409, '状态码 409')
  assert.equal(livePhaseError(ctx, session, _internals.serviceOf(ctx, 'agents')) && livePhaseError(ctx, { id: 'x' }, null), null, '无 agent 时放行')
})

test('回收站：服务只经 inject 可见时 live 会话必须走 pending-move（不得搬目录）', async (t) => {
  const home = makeTempDir('mops-live-inject-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  const dir = path.join(home, 'sessions', '--tmp-project--', SID)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/project', delegationDepth: 0 }, []),
  )
  // live = sessions 注册表里能取到该会话（服务只经 inject 可见）
  const sessions = { get: id => (id === SID ? { id } : undefined), flush: async () => {} }
  const ctx = injectOnlyCtx({ sessions })
  _internals.captureServices(ctx)
  // 无 workspace 服务（0.2.3 真机形态）：live 会话必须 fail loud，绝不搬目录
  await assert.rejects(() => trash.deleteSessionToTrash(ctx, SID, SID), err => err && err.status === 409, 'live + 无 registry 必须 409')
  assert.ok(fs.existsSync(path.join(dir, 'session.v4.jsonl.zstd')), 'live 会话的日志目录不得被搬走')

  // 有 registry（archive 墓碑可用）→ 走 pending-move，同样保留文件
  const registry = { archiveSession: async () => {}, unarchiveSession: async () => {}, pinSession: async () => {} }
  const ctx2 = { get: n => (n === 'workspaceRegistry' ? registry : undefined), inject: (deps, fn) => fn({ sessions }), on: () => () => {}, effect: fn => fn() }
  _internals.captureServices(ctx2)
  const out = await trash.deleteSessionToTrash(ctx2, SID, SID)
  assert.equal(out.ok, true)
  assert.equal(out.deferred, true, 'live 会话只能标记待搬（deferred/pending-move）')
  assert.equal(out.archived, true)
  assert.ok(fs.existsSync(path.join(dir, 'session.v4.jsonl.zstd')), 'pending-move 不得搬文件')
})

test('runningSource 诊断不得跨请求串值（srv-audit D21）', () => {
  // 进程级诊断变量旧实现不复位：一次「running」判定的来源会留在下一次请求上，
  // 让 /messages 的 runningSource 看起来与事实无关。
  // 清掉前面用例捕获的服务（真实运行期不清，测试需要按 ctx 隔离）。
  _internals.resetCapturedServicesForTests()
  const agentsRunning = fakeAgents({ [SID]: { status: 'running', phase: { kind: 'running' } } })
  const ctxRunning = { get: n => (n === 'agents' ? agentsRunning : undefined), inject: () => {}, on: () => () => {} }
  assert.equal(_internals.isRunning(ctxRunning, SID), true)
  assert.equal(_internals.runningSourceOf(), 'agent-status-running')

  // 换一个没有任何 agent 的 ctx：诊断必须重置为 no-agent-entry / no-agents-service，
  // 绝不能还是上一次的 agent-status-running
  const ctxEmpty = { get: () => undefined, inject: () => {}, on: () => () => {} }
  assert.equal(_internals.isRunning(ctxEmpty, SID), false)
  const source = _internals.runningSourceOf()
  // ctx 完全没有 agents 面 → 诊断是 no-agents-service；关键是**不复用**上一次的
  // agent-status-running（那才是「串值」的表现）。
  assert.notEqual(source, 'agent-status-running', '诊断不得沿用上一次请求的结果')
  assert.equal(source, 'no-agents-service')
})
