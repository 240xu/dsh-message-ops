/**
 * 0.33.2 安全回归（真执行）。
 *
 * ① `message_ops` 是 model-facing 写原语，必须与宿主自己的 session 工具同口径授权：
 *    调用者 cwd == 目标会话 header.cwd。旧实现 `execute(args)` 完全不看 exec，
 *    任何模型/子代理都能跨 workspace 读改别人的会话，且 node:fs 写入绕过沙箱。
 * ② list 结果不得把 shadowed 原文喂回模型（回撤语义 = 从上下文移除）。
 * ③ HTTP 围栏优先复用宿主 Connection.requestRejection（trustedHosts/BrowserAuth），
 *    老宿主才退回自研三层信任。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-tool-authz-')

const { encodeSessionFile } = await import('../src/session-file.js')
const { createMessageOpsTool, _internals } = await import('../src/index.js')

const SESSION_A = 'session-aaaaaaaa-0000-4000-8000-000000000001'
const SESSION_B = 'session-bbbbbbbb-0000-4000-8000-000000000002'

function writeSession(id, cwd, slug) {
  const dir = path.join(process.env.DSH_HOME, 'sessions', slug, id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 2, time: 3, data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }, surfaceOp: 'append' },
    { type: 'step/end', seq: 3, time: 4, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 4, time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd, delegationDepth: 0 }, events),
  )
}

writeSession(SESSION_A, '/workspace/a', 'proj-a')
writeSession(SESSION_B, '/workspace/b', 'proj-b')

const execFor = cwd => ({ agent: { session: { header: { cwd } } } })

function makeTool(ops) {
  let def
  createMessageOpsTool({ defineTool: d => ((def = d), d), ops, ctx: {} })
  return def
}

test('工具跨 workspace：读/写别人的会话一律 403，且 ops 零调用', async () => {
  const calls = []
  const ops = {
    list: () => { calls.push('list'); return { session: { id: SESSION_B }, running: false, total: 0, visibleCount: 0, messages: [] } },
    delete: () => { calls.push('delete'); return {} },
    revert: () => { calls.push('revert'); return {} },
    restore: () => { calls.push('restore'); return {} },
  }
  const tool = makeTool(ops)
  for (const action of ['list', 'delete', 'revert', 'restore']) {
    const out = await tool.execute({ action, sessionId: SESSION_B, seq: 2 }, execFor('/workspace/a'))
    assert.match(
      String(out),
      /^[a-z]+ failed( \(\d{3}\))?: target session belongs to another workspace/,
      action + ' 必须被拒',
    )
  }
  assert.deepEqual(calls, [], '授权失败时不得触达 ops')
})

test('工具同 workspace：正常放行（A 的 agent 读 A）', async () => {
  const ops = { list: () => ({ session: { id: SESSION_A }, running: false, total: 1, visibleCount: 1, messages: [{ seq: 2, role: 'user', visible: true, snippet: 'hi' }] }) }
  const out = await makeTool(ops).execute({ action: 'list', sessionId: SESSION_A }, execFor('/workspace/a'))
  assert.match(String(out), /session session-aaaaaaaa/)
  assert.doesNotMatch(String(out), /failed:/)
})

test('工具无 workspace 绑定：拒绝（不能靠猜）', async () => {
  const tool = makeTool({ list: () => ({}) })
  const out = await tool.execute({ action: 'list', sessionId: SESSION_A }, undefined)
  assert.match(String(out), /requires a workspace-bound agent/)
})

test('工具 list：shadowed 行不得回传给模型', async () => {
  const ops = {
    list: () => ({
      session: { id: SESSION_A },
      running: false,
      total: 2,
      visibleCount: 1,
      messages: [
        { seq: 2, role: 'user', visible: true, shadowed: false, snippet: '保留的消息' },
        { seq: 3, role: 'user', visible: false, shadowed: true, snippet: '数据库口令 hunter2' },
      ],
    }),
  }
  const out = await makeTool(ops).execute({ action: 'list', sessionId: SESSION_A }, execFor('/workspace/a'))
  assert.match(String(out), /保留的消息/)
  assert.doesNotMatch(String(out), /hunter2/, '已回滚内容不得通过工具进入模型上下文')
})

test('HTTP 围栏：宿主 connection.requestRejection 优先（401/403 原样透传）', async () => {
  const { fence } = _internals
  const res = { statusCode: 0, body: '', setHeader() {}, writeHead(status) { this.statusCode = status }, end(b) { this.body = String(b) } }
  const req = { headers: { host: 'dsh.sepic.space' }, method: 'GET', url: '/api/message-ops/messages' }

  let rejected = 401
  const ctx = { get: n => (n === 'connection' ? { requestRejection: () => rejected } : undefined) }
  assert.equal(await fence(ctx, req, res), false)
  assert.equal(res.statusCode, 401)

  res.statusCode = 0
  rejected = undefined
  assert.equal(await fence(ctx, req, res), true, '宿主放行时必须进入业务（trustedHosts 站点不再整站 403）')
  assert.equal(res.statusCode, 0)
})

test('工具 restore：upToSeq 必须透传给 ops.restore（按轮恢复）', async () => {
  const calls = []
  const ops = {
    list: () => ({ session: { id: SESSION_A }, running: false, total: 0, visibleCount: 0, messages: [] }),
    revert: () => ({}),
    delete: () => ({}),
    restore: (ctx, id, seq, upToSeq) => {
      calls.push([id, seq, upToSeq])
      return { restoredCount: 1, skipped: 0, range: { startSeq: 1, endSeq: 2 }, eventSeqs: [7] }
    },
  }
  const tool = makeTool(ops)
  const out = await tool.execute({ action: 'restore', sessionId: SESSION_A, seq: 2, upToSeq: 5 }, execFor('/workspace/a'))
  assert.deepEqual(calls, [[SESSION_A, 2, 5]], 'restore 的 upToSeq 不得丢失')
  assert.match(out, /restore ok/)
})

test('工具 revert/delete：把 seq 原样传给对应 ops，未知 action 返回 failed 文本', async () => {
  const calls = []
  const ops = {
    list: () => ({ session: { id: SESSION_A }, running: false, total: 0, visibleCount: 0, messages: [] }),
    revert: (ctx, id, seq) => { calls.push(['revert', id, seq]); return { mode: 'revert', seq, shadowedCount: 1, eventSeq: 9 } },
    delete: (ctx, id, seq) => { calls.push(['delete', id, seq]); return { mode: 'delete', seq, shadowedCount: 1, eventSeq: 10 } },
    restore: () => ({}),
  }
  const tool = makeTool(ops)
  await tool.execute({ action: 'revert', sessionId: SESSION_A, seq: 3 }, execFor('/workspace/a'))
  await tool.execute({ action: 'delete', sessionId: SESSION_A, seq: 4 }, execFor('/workspace/a'))
  assert.deepEqual(calls, [['revert', SESSION_A, 3], ['delete', SESSION_A, 4]])
  const bad = await tool.execute({ action: 'nuke', sessionId: SESSION_A }, execFor('/workspace/a'))
  assert.match(bad, /^nuke failed( \(\d{3}\))?: /, '未知动作必须显式失败，不得静默')
})
