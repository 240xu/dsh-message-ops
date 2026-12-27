/**
 * 0.53.0：`/search` 在超大会话上的只读尾窗降级。
 *
 * 0.52.0 对超大会话的检索直接 413 —— 用户/外部客户端连「最近消息里有没有这个词」
 * 都查不了。改为「只在尾窗内检索」并在响应里标 `partial`：调用方必须能区分
 * 「尾窗里没有」与「整份日志里没有」。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const home = makeTempDir('mops-search-tail-')
process.env.DSH_HOME = home
const { encodeSessionFile } = await import('../src/session-file.js')
const zlib = await import('node:zlib')
const { _internals } = await import('../src/index.js')

const SID = 'session-82828282-1111-4222-8333-444455558888'
const ctx = { get: () => undefined }

function seed() {
  const dir = path.join(home, 'sessions', 'p', SID)
  fs.mkdirSync(dir, { recursive: true })
  const rand = n => crypto.randomBytes(n).toString('hex').slice(0, n)
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  const events = []
  let s = 0
  const push = (t, d, x) => events.push(ev(s++, t, d, x))
  // 早期轮次：只放 "旧关键词"；尾窗里：放 "新关键词"。用于证明检索只覆盖尾窗。
  for (let turn = 1; turn <= 3; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push('user/message', { id: 'old' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '旧关键词 ' + turn + rand(40000) }] }, { surfaceOp: 'append' })
    push('assistant/message', { turn, step: 1, stream: [], message: { id: 'olda' + turn, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '回答 ' + turn }] } }, { surfaceOp: 'append' })
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  // 尾部轮次：新关键词（窗口默认 4MB，足够覆盖；早期内容在窗口外由 maxLogBytes 触发降级）
  for (let turn = 4; turn <= 6; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push('user/message', { id: 'new' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '新关键词 ' + turn }] }, { surfaceOp: 'append' })
    push('assistant/message', { turn, step: 1, stream: [], message: { id: 'newa' + turn, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '回答 ' + turn }] } }, { surfaceOp: 'append' })
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  // 写成**多帧**：真实宿主每批写一帧；单帧文件无法被尾窗切开（窗口只能整帧取）。
  // 早期事件一帧、尾部事件一帧，才能证明「窗口外的命中查不到」。
  const header = { type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/st', delegationDepth: 0 }
  const frame = text => zlib.zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } })
  const jsonl = list => list.map(e => JSON.stringify(e)).join('\n') + '\n'
  const early = events.filter(e => e.seq <= 14)
  const late = events.filter(e => e.seq > 14)
  const earlyBuf = frame(jsonl(early))
  const lateBuf = frame(jsonl(late))
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([frame(JSON.stringify(header) + '\n'), earlyBuf, lateBuf]))
  // 返回帧大小，供「只覆盖最后一帧」的窗口参数使用（窗口取整帧边界，必须能容纳末帧）。
  return { earlyBytes: earlyBuf.length, lateBytes: lateBuf.length }
}

test('/search 超大会话：只在尾窗内检索，响应带 partial 三个字段', async t => {
  const sizes = seed()
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  _internals.setMaxLogBytes(1024) // 触发降级（绕过 config 下限，直接测行为）
  // 窗口只容纳最后一帧 → 早期帧被跳过（complete=false），这才是真 partial。
  const win = sizes.lateBytes + 64
  const res = await _internals.opsSearch(ctx, SID, '新关键词', {
    tailWindow: true,
    tailWindowOptions: { minWindowBytes: win, targetWindowBytes: win, maxWindowBytes: win, minMessages: 1 },
  })
  assert.equal(res.ok, true)
  assert.equal(res.partial, true, '必须标记 partial')
  assert.equal(res.partialReason, 'log-too-large')
  assert.ok(Number.isSafeInteger(res.partialWindowBytes) && res.partialWindowBytes > 0)
  assert.ok(res.results.length >= 1, '尾窗内的命中必须能查到')
})

test('/search 超大会话：窗口外的命中查不到 —— 这正是必须标 partial 的原因', async t => {
  const sizes = seed()
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  _internals.setMaxLogBytes(1024)
  // 窗口只够容纳**最后一帧**（+少量余量），于是早期帧被整帧跳过：这正是「窗口外」。
  const win = sizes.lateBytes + 64
  const res = await _internals.opsSearch(ctx, SID, '旧关键词', {
    tailWindow: true,
    tailWindowOptions: { minWindowBytes: win, targetWindowBytes: win, maxWindowBytes: win, minMessages: 1 },
  })
  assert.equal(res.partial, true)
  assert.equal(res.results.length, 0, '窗口外的内容不应被检索到（否则会误导）')
  assert.equal(res.total, 0)
})

test('/search 普通会话：不带 partial 字段，整份日志都检索', async t => {
  seed()
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  const res = await _internals.opsSearch(ctx, SID, '关键词', { tailWindow: true })
  assert.equal(res.partial, undefined, '普通会话不得出现 partial')
  assert.equal(res.partialReason, undefined)
  const seqs = res.results.map(r => r.seq)
  assert.ok(seqs.some(seq => seq >= 18), '尾部轮次必须命中')
  assert.ok(seqs.some(seq => seq <= 10), '早期轮次也必须命中（全量检索）')
})
