/**
 * 0.52.0：agent 工具的 `list` 在超大会话上用只读尾窗，而不是 413。
 *
 * 背景：`/messages` 的尾窗降级只对**磁盘路径**生效；而 agent 的 `list` 与 GUI 面板
 * 不同 —— 它常常查询「宿主没加载过」的会话（工具调用、跨 workspace），
 * 这时旧行为是 413「session log too large」，模型什么也看不到。
 * 改为只读尾窗后：模型能看到最近 N 条 + 明确被告知这是只读/不完整视图；写动作仍然 413。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const home = makeTempDir('mops-tool-tail-')
process.env.DSH_HOME = home
const { encodeSessionFile } = await import('../src/session-file.js')
const { createMessageOpsTool, _internals } = await import('../src/index.js')

const SID = 'session-7c7c7c7c-1111-4222-8333-444455557777'

function seedBig() {
  const dir = path.join(home, 'sessions', 'p', SID)
  fs.mkdirSync(dir, { recursive: true })
  const rand = n => crypto.randomBytes(n).toString('hex').slice(0, n)
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  const events = []
  let s = 0
  const push = (t, d, x) => events.push(ev(s++, t, d, x))
  for (let turn = 1; turn <= 4; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push('user/message', { id: 'q' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第 ' + turn + ' 轮问题' + rand(60000) }] }, { surfaceOp: 'append' })
    push('assistant/message', { turn, step: 1, stream: [], message: { id: 'a' + turn, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '第 ' + turn + ' 轮回答' }] } }, { surfaceOp: 'append' })
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/tt', delegationDepth: 0 }, events),
  )
}

function makeTool() {
  const captured = {}
  const defineTool = spec => {
    captured.spec = spec
    return spec
  }
  const ops = {
    list: (ctx, id, opts) => _internals.opsList(ctx, id, opts),
    // 用**真实**写路径：本用例要证明的就是「尾窗只读时写动作仍被 413 拒绝」。
    revert: (ctx, id, seq) => _internals.opsCommit(ctx, 'revert', id, seq),
    delete: () => {
      throw new Error('not used')
    },
    restore: () => {
      throw new Error('not used')
    },
  }
  createMessageOpsTool({ defineTool, ops, ctx: { get: () => undefined }, authorizeTarget: async () => {} })
  return captured.spec
}

test('超大会话：工具 list 返回只读尾窗摘要（不再 413），并渲染 READ-ONLY 提示', async t => {
  seedBig()
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  // 把上限压到小于日志（绕过 config 的 1MB 下限，直接测行为）
  _internals.setMaxLogBytes(1024)
  const spec = makeTool()
  const exec = { cwd: '/tmp/tt' }
  const out = await spec.execute({ action: 'list', sessionId: SID }, exec)
  const text = typeof out === 'string' ? out : JSON.stringify(out)
  assert.doesNotMatch(text, /too large to load safely/, '不能再返回 413 文案')
  assert.match(text, /READ-ONLY tail window/, '必须明示只读尾窗')
  assert.match(text, /newest [0-9]+ messages/, '必须说明只列了最近 N 条')
  assert.match(text, /seq \d+ \[/, '必须至少列出尾窗里的消息行')
})

test('超大会话：写动作仍然拒绝（尾窗无法正确计算遮蔽）', async t => {
  seedBig()
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  _internals.setMaxLogBytes(1024)
  const spec = makeTool()
  const exec = { cwd: '/tmp/tt' }
  // 工具层把异常渲染成 `<action> failed: <message>`（模型可见），不向外抛。
  const out = await spec.execute({ action: 'revert', sessionId: SID, seq: 2 }, exec)
  const text = typeof out === 'string' ? out : JSON.stringify(out)
  assert.match(text, /revert failed( \(413\))?:/)
  assert.match(text, /too large to load safely/, '写动作必须仍被 413 拒绝')
  assert.match(text, /log-too-large|too large/, '文案要说明是日志过大')
})

test('普通会话：工具 list 不带任何只读/部分提示', async t => {
  seedBig()
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  const spec = makeTool()
  const out = await spec.execute({ action: 'list', sessionId: SID }, { cwd: '/tmp/tt' })
  const text = typeof out === 'string' ? out : JSON.stringify(out)
  assert.doesNotMatch(text, /READ-ONLY|PARTIAL/)
  assert.match(text, /seq \d+ \[/)
})
