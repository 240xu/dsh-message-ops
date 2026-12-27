/**
 * 0.35.0：live 会话用宿主内存事件派生（写路径之后不再重读 131MB 日志）。
 *
 * 关键行为：
 *  - 磁盘文件不可读时仍能返回 /messages / /search / /text（证明没有读盘）；
 *  - 宿主 append 后（事件数组变长）派生自动刷新；
 *  - live 缺 header 时用 sessionId 兜底，不崩。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('mops-live-derived-')

const { _internals } = await import('../src/index.js')
const opsList = _internals.opsList
const opsSearch = _internals.opsSearch
const opsText = _internals.opsText

const SID = 'session-77777777-8888-4999-8aaa-bbbbbbbbbbbb'
const ev = (seq, type, data, extra) => ({ type, seq, time: 1000 + seq, data, ...(extra || {}) })
const user = (seq, text, kind = 'user') => ev(seq, 'user/message', { source: { kind }, message: { role: 'user', content: [{ type: 'text', text }] } }, { surfaceOp: 'append' })
const assistant = seq => ev(seq, 'assistant/message', { turn: 1, step: 1, message: { id: 'a' + seq, role: 'assistant', source: { kind: 'model', provider: 't', model: 't' }, content: [{ type: 'text', text: '答' + seq }] } }, { surfaceOp: 'append' })
const marker = (seq, start, end) => ev(
  seq,
  'system/message',
  { turn: 1, step: 1, opsMarker: 'message-ops/v1', text: `[消息回滚] ${start}..${end}`, message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
  { surfaceOp: { op: 'replace', startSeq: start, endSeq: end }, sourceEventSeqs: [start, end] },
)

function liveCtx(log) {
  const session = { id: SID, header: undefined, surface: { nodes: [2, 3, 4] }, log }
  const sessions = { get: id => (id === SID ? session : undefined), list: () => [session] }
  return { sessions, get: n => (n === 'sessions' ? sessions : undefined), session }
}

const LOG = [user(0, '旧问'), assistant(1), marker(2, 0, 1), user(3, '新问'), assistant(4)]

test('live 派生：磁盘文件不可读也能返回 /messages /search /text（不读盘）', async (t) => {
  const dir = path.join(process.env.DSH_HOME, 'sessions', '--tmp-demo--', SID)
  fs.mkdirSync(dir, { recursive: true })
  // 故意写坏：任何 readSessionFile 都会失败。live 路径必须完全不碰它。
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.from('not-a-zstd-frame'))
  t.after(() => fs.rmSync(process.env.DSH_HOME, { recursive: true, force: true }))

  const ctx = liveCtx(LOG)
  const r = await opsList(ctx, SID)
  assert.equal(r.session.id, SID, 'live 无 header 时必须用 sessionId 兜底')
  assert.deepEqual(r.messages.map(m => m.seq), [0, 1, 2, 3, 4], 'full 视图保留被遮蔽行（带 shadowed 标记）')
  assert.deepEqual(r.messages.filter(m => m.shadowed).map(m => m.seq), [0, 1])
  assert.equal(r.messages.find(m => m.seq === 2).marker, true)
  assert.equal(r.messages.find(m => m.seq === 2).committed, true, 'marker 之后有真实用户输入 → committed')
  assert.equal(r.shadowedCount, 2)

  const text = await opsText(SID, 3, ctx)
  assert.equal(text.trim(), '新问', '/text 走 live 派生索引，不读坏文件')

  const found = await opsSearch(ctx, SID, '新问')
  assert.equal(found.total, 1)
  assert.equal(found.results[0].seq, 3)
})

test('live 派生：宿主 append 后（数组变长）自动刷新', async (t) => {
  const dir = path.join(process.env.DSH_HOME, 'sessions', '--tmp-demo--', SID)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.from('broken'))
  t.after(() => fs.rmSync(process.env.DSH_HOME, { recursive: true, force: true }))

  const log = [...LOG]
  const ctx = liveCtx(log)
  const before = await opsList(ctx, SID)
  assert.equal(before.messages.some(m => m.seq === 5), false)

  log.push(assistant(5))
  const after = await opsList(ctx, SID)
  assert.equal(after.messages.some(m => m.seq === 5), true, '长度变化必须触发重新派生')
})

test('无 sessions 服务：退回文件缓存路径（不因 live 分支缺失而崩）', async (t) => {
  const dir = path.join(process.env.DSH_HOME, 'sessions', '--tmp-demo--', SID)
  fs.mkdirSync(dir, { recursive: true })
  const { encodeSessionFile } = await import('../src/session-file.js')
  const header = { type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/demo', delegationDepth: 0 }
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile(header, [user(0, '磁盘问题')]))
  t.after(() => fs.rmSync(process.env.DSH_HOME, { recursive: true, force: true }))

  const ctx = { get: () => undefined }
  const r = await opsList(ctx, SID)
  assert.equal(r.session.id, SID)
  assert.equal(r.messages.some(m => m.seq === 0), true)
})
