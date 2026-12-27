/**
 * 0.33.1 磁盘写硬化回归（真执行）。
 *
 * 三条都在 0.32.1 上用宿主校验器复现为「整份会话不可加载」：
 *   ① 撕裂尾后继续 append → 残字节与新帧拼成非法帧界；
 *   ② 两个并发写各自读到同一 maxSeq → 写出重复 seq；
 *   ③ v3 日志写入 v4 形状的 system source → v3 校验器拒绝整份日志。
 * 另加两条读侧边界：完整帧后的 1–3 字节残魔数不得丢掉最后一整个帧；
 * 完整帧内的撕裂 JSON 行必须让写路径拒绝。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'

process.env.DSH_HOME = makeTempDir('dsh-msgops-disk-hardening-')

const { encodeSessionFile, readSessionFile, readSessionFileAsync } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')

const SID = 'session-11111111-2222-4333-8444-555555555555'
const DIR = path.join(process.env.DSH_HOME, 'sessions', 'proj-hard', SID)
const LOG = path.join(DIR, 'session.v4.jsonl.zstd')
const emptyCtx = { get: () => undefined }

const frame = text =>
  zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })

function fixtureEvents() {
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(
      2,
      'system/message',
      { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } },
      { surfaceOp: 'append' },
    ),
    ev(3, 'user/message', { content: [{ type: 'text', text: '第一问' }], source: { kind: 'user' }, role: 'user', id: 'u3' }, { surfaceOp: 'append' }),
    ev(4, 'user/message', { content: [{ type: 'text', text: '第二问' }], source: { kind: 'user' }, role: 'user', id: 'u4' }, { surfaceOp: 'append' }),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

function reset({ version = 4 } = {}) {
  fs.rmSync(path.join(process.env.DSH_HOME, 'sessions'), { recursive: true, force: true })
  fs.mkdirSync(DIR, { recursive: true })
  const logPath = path.join(DIR, version === 4 ? 'session.v4.jsonl.zstd' : 'session.v3.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile({ type: 'session', version, id: SID, createdAt: 1, cwd: '/tmp/hard', delegationDepth: 0 }, fixtureEvents()))
  return logPath
}

test('撕裂尾：写路径必须 409 且文件逐字节不变', async () => {
  const logPath = reset()
  // 追加一个只差 8 字节的半帧（模拟写入中被杀）
  const pending = frame(JSON.stringify({ type: 'user/message', seq: 7, time: 7, data: {} }) + '\n')
  fs.appendFileSync(logPath, pending.subarray(0, pending.length - 8))
  const before = fs.readFileSync(logPath)

  await assert.rejects(
    () => _internals.opsCommit(emptyCtx, 'delete', SID, 3),
    e => e.status === 409 && /torn tail/.test(e.message),
    '撕裂尾后必须拒绝写（否则残字节与新帧拼成非法帧界）',
  )
  assert.deepEqual(fs.readFileSync(logPath), before, '拒绝时不得追加任何字节')
})

test('撕裂尾：读路径丢弃半帧但保留之前全部完整帧', async () => {
  const logPath = reset()
  const pending = frame('{"type":"user/message","seq":7}\n')
  fs.appendFileSync(logPath, pending.subarray(0, pending.length - 5))
  const read = await readSessionFileAsync(logPath)
  assert.equal(read.tornTail, true)
  assert.deepEqual(read.events.map(e => e.seq), [0, 1, 2, 3, 4, 5, 6], '完整帧必须全部保留')
})

test('完整帧后的 1–3 字节残魔数不得丢掉最后一个完整帧', async () => {
  const logPath = reset()
  fs.appendFileSync(logPath, Buffer.from([0x28, 0xb5]))
  const read = await readSessionFileAsync(logPath)
  assert.equal(read.tornTail, true, '残字节仍算撕裂尾（写路径要拒绝）')
  assert.deepEqual(read.events.map(e => e.seq), [0, 1, 2, 3, 4, 5, 6], '最后一个完整事件帧不得被 pop 掉')
})

test('完整帧内的撕裂 JSON 行：读侧计数，写侧 409', async () => {
  const logPath = reset()
  // 再追加一个「完整帧但最后一行 JSON 被截断」的帧
  fs.appendFileSync(logPath, frame('{"type":"user/message","seq":7,"data":\n'))
  const read = await readSessionFileAsync(logPath)
  assert.equal(read.tornRecords, 1, '完整帧内的坏行必须被计数')
  await assert.rejects(
    () => _internals.opsCommit(emptyCtx, 'delete', SID, 3),
    e => e.status === 409 && /torn record/.test(e.message),
  )
})

test('并发两个磁盘写：seq 必须稠密、不得重复', async () => {
  reset()
  const results = await Promise.allSettled([
    _internals.opsCommit(emptyCtx, 'delete', SID, 3),
    _internals.opsCommit(emptyCtx, 'delete', SID, 4),
  ])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 2, '两个不同目标的删除都应成功（串行）')
  const { events } = readSessionFile(LOG)
  const seqs = events.map(e => e.seq)
  assert.deepEqual(seqs, [...seqs.keys()], 'seq 必须稠密 0..n-1（宿主加载的硬要求）')
  // 每个合成 turn 的 turn 号也必须唯一
  const turns = events.filter(e => e.type === 'turn/start').map(e => e.data.turn)
  assert.equal(new Set(turns).size, turns.length, 'turn/start 不得重号')
})
