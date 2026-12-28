/**
 * 超大会话的读盘闸（0.51.0）。
 *
 * 真实事故面：一条 131MB 压缩 / 1.0GB 解压的会话，全量读要 26.8s 且 RSS 2.1GB
 * （默认堆上限 2.24GB），而且读盘是**同步**的 —— 宿主事件循环会被冻住几十秒，
 * 再叠加常规内存就 OOM。闸的契约：超过 `config.maxLogBytes` 时**立刻**返回 413，
 * 文案给出实际大小、上限、以及放宽方式。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = makeTempDir('mops-maxlog-')
process.env.DSH_HOME = home
const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals, validateConfig } = await import('../src/index.js')

const SID = 'session-9c9c9c9c-1111-4bbb-8ccc-dddddddd4444'
function seed() {
  const dir = path.join(home, 'sessions', 'p', SID)
  fs.mkdirSync(dir, { recursive: true })
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'user/message', { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '大日志闸问题' }] }, { surfaceOp: 'append' }),
    ev(3, 'assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'm2', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '回答' }] } }, { surfaceOp: 'append' }),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/ml', delegationDepth: 0 }, events))
  return file
}

test('maxLogBytes 配置校验：只收 1MB–1GB 的整数', () => {
  assert.equal(validateConfig().maxLogBytes, _internals.DEFAULT_MAX_LOG_BYTES)
  assert.equal(validateConfig({ maxLogBytes: 1048576 }).maxLogBytes, 1048576)
  for (const bad of [{ maxLogBytes: 1024 }, { maxLogBytes: '1024' }, { maxLogBytes: 1073741825 }, { maxLogBytes: 1.5 }]) {
    assert.throws(() => validateConfig(bad), /maxLogBytes/, `必须拒绝 ${JSON.stringify(bad)}`)
  }
})

test('超过上限时立刻 413，文案给出实际大小/上限/放宽方式（不读盘）', async t => {
  const file = seed()
  const size = fs.statSync(file).size
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  // 把上限压到小于该文件 → 必须拒绝
  _internals.setMaxLogBytes(1) // 绕过 validateConfig 的下限，直接测闸本身
  const ctx = { get: () => undefined }
  const startedCpu = process.cpuUsage()
  const started = Date.now()
  await assert.rejects(
    () => _internals.opsList(ctx, SID),
    err => {
      assert.equal(err.status, 413)
      assert.match(err.message, /session log too large to load safely/)
      assert.match(err.message, /limit/)
      assert.match(err.message, /config\.maxLogBytes/)
      return true
    },
  )
  const ms = Date.now() - started
  const cpu = process.cpuUsage(startedCpu)
  const cpuMs = (cpu.user + cpu.system) / 1000
  // 闸在 stat 之后立刻生效：必须在不展开读盘/重活的情况下返回。
  // CPU 时间不受高负载调度延迟影响；墙钟上限只作挂死兜底。
  assert.ok(cpuMs < 500 && ms < 5000, `闸必须早于读盘生效，实际 CPU ${cpuMs.toFixed(0)}ms / 墙钟 ${ms}ms`)
  assert.ok(size > 0)
})

test('放宽上限后同一个会话正常可读（闸不是永久封锁）', async t => {
  seed()
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  const ctx = { get: () => undefined }
  const list = await _internals.opsList(ctx, SID)
  assert.equal(list.ok, true)
  assert.ok(list.messages.length >= 2)
})
