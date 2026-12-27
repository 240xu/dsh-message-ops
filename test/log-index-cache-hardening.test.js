/**
 * 0.80.8 服务端残余加固（任务 server-gap）：
 *   1. 索引增量解压必须走 session-file 的共享有界入口 decompressFrame（不再裸调
 *      zstdDecompressSync）；高压缩比炸弹/损坏帧在增量路径有界失败并回退全量。
 *   2. runDiskWrite 的大小闸（maxLogBytes → 413）必须在 readFromIndex/重解压之前生效：
 *      文件在两次尝试之间增长超限时必须 413，不能借索引路径绕过或先做重活。
 *   3. buildEntry/mergeEntry 在分配 types/nodes 之前检查 1MB 预算，超预算不建/不合并。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'

process.env.DSH_HOME = makeTempDir('mops-iso-sgap8-')
const HOME = process.env.DSH_HOME

const { encodeSessionFile, readSessionFile, decompressFrame } = await import('../src/session-file.js')
const indexModule = await import('../src/log-index-cache.js')
const { _internals } = await import('../src/index.js')

const emptyCtx = { get: () => undefined }
let sessionCounter = 0

function freshSid() {
  sessionCounter += 1
  const n = String(sessionCounter).padStart(8, '0')
  return `session-${n}-0000-4000-8000-${String(sessionCounter).padStart(12, '0')}`
}

function headerOf(sid) {
  return { type: 'session', version: 4, id: sid, createdAt: 1_790_000_000_000, cwd: '/tmp/index-hardening', delegationDepth: 0 }
}

function makeEvents(parts, base = 0) {
  return parts.map((part, index) => ({
    type: part.type,
    seq: base + index,
    time: 1_790_000_000_000 + base + index,
    data: part.data === undefined ? {} : part.data,
    ...(part.extra || {}),
  }))
}

function userPart(text, id) {
  return {
    type: 'user/message',
    data: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    extra: { surfaceOp: 'append' },
  }
}

function baseParts() {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    userPart('第一问', 'u1'),
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

function writeSession(events, options = {}) {
  const sid = options.sid || freshSid()
  const header = headerOf(sid)
  const dir = path.join(HOME, 'sessions', options.dir || 'proj-hardening', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile(header, events))
  return { sid, dir, logPath, header, events }
}

const statOf = logPath => fs.statSync(logPath)

function frameOf(text, checksum = true) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: checksum ? 1 : 0 },
  })
}

test.after(() => {
  indexModule.setLogIndexFrameDecompressLimitsForTests(null)
  _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  _internals.setPreAppendHookForTests(null)
  indexModule.clearLogIndexCache()
  try {
    fs.rmSync(HOME, { recursive: true, force: true })
  } catch {
    /* 清理失败不影响测试结论 */
  }
})

test('共享解压入口有界：高压缩比非法输出按上限抛 409，不无界分配', () => {
  const bomb = frameOf('a'.repeat(1024 * 1024))
  assert.throws(
    () => decompressFrame(bomb, { minBytes: 64, maxBytes: 4096, ratio: 8 }),
    error => error && error.status === 409 && /safe limit/.test(error.message),
    '超出注入上限的炸弹必须被共享解压入口拒绝',
  )
  // 合法 JSONL 高压缩比帧在宽松硬上限内仍接受（不误伤正常大帧）。
  const jsonl = frameOf(JSON.stringify({ type: 'user/message', seq: 0, time: 0, data: { text: 'x'.repeat(8192) } }) + '\n')
  const expanded = decompressFrame(jsonl, { minBytes: 64, maxBytes: 4096, ratio: 8 }).toString('utf8')
  assert.match(expanded, /user\/message/)
})

test('索引增量路径按注入的小上限拒绝高压缩比追加帧（丢弃索引、回退全量）', async () => {
  const events = makeEvents(baseParts())
  const session = writeSession(events)
  assert.equal(
    await indexModule.rememberLogIndex(session.logPath, { stat: statOf(session.logPath), header: session.header, events }),
    true,
  )
  const bigText = 'x'.repeat(64 * 1024)
  const appended = makeEvents([userPart(bigText, 'u2')], events.length)
  await _internals.diskAppend(session.logPath, appended)
  indexModule.setLogIndexFrameDecompressLimitsForTests({ minBytes: 64, maxBytes: 1024, ratio: 8 })
  try {
    const hit = await indexModule.readFromIndex(session.logPath, statOf(session.logPath))
    assert.equal(hit, null, '超过解压上限的追加帧不得被无界解压后合并')
    assert.equal(indexModule.hasLogIndex(session.logPath), false, '失败后必须丢弃索引')
  } finally {
    indexModule.setLogIndexFrameDecompressLimitsForTests(null)
  }
  // 上限恢复后同一文件可正常全量读回（回退路径语义不变）。
  const full = readSessionFile(session.logPath)
  assert.equal(full.events.length, events.length + 1)
  assert.equal(full.events[full.events.length - 1].data.content[0].text.length, bigText.length)
})

test('默认上限下正常的大追加帧仍可增量合并（保留大帧语义）', async () => {
  const events = makeEvents(baseParts())
  const session = writeSession(events)
  assert.equal(
    await indexModule.rememberLogIndex(session.logPath, { stat: statOf(session.logPath), header: session.header, events }),
    true,
  )
  const bigText = 'y'.repeat(1024 * 1024)
  const appended = makeEvents([userPart(bigText, 'u2')], events.length)
  await _internals.diskAppend(session.logPath, appended)
  const hit = await indexModule.readFromIndex(session.logPath, statOf(session.logPath))
  assert.equal(hit.indexed, true, '1MB 合法大帧在默认上限内必须仍走增量')
  assert.equal(hit.index.count, events.length + 1)
})

test('索引增量路径遇到损坏帧（校验和坏）回退全量并 409，文件字节不变', async () => {
  const events = makeEvents(baseParts())
  const session = writeSession(events)
  assert.equal(
    await indexModule.rememberLogIndex(session.logPath, { stat: statOf(session.logPath), header: session.header, events }),
    true,
  )
  const extra = makeEvents([userPart('损坏帧', 'u2')], events.length)
  const frame = frameOf(extra.map(e => JSON.stringify(e)).join('\n') + '\n')
  frame[frame.length - 1] ^= 0xff // 只改校验和：帧边界扫描仍通过，解压校验必失败
  fs.appendFileSync(session.logPath, frame)
  const corruptBytes = fs.readFileSync(session.logPath)
  assert.equal(await indexModule.readFromIndex(session.logPath, statOf(session.logPath)), null, '损坏帧必须让增量失效')
  assert.equal(indexModule.hasLogIndex(session.logPath), false, '损坏帧必须丢弃索引')
  await assert.rejects(
    () => _internals.opsCommit(emptyCtx, 'delete', session.sid, 2),
    error => error && error.status === 409 && /corrupt/i.test(error.message),
    '回退全量后仍由写闸按损坏日志 409 拒绝',
  )
  assert.deepEqual(fs.readFileSync(session.logPath), corruptBytes, '拒绝时文件逐字节不变')
})

test('maxLogBytes 413 闸在 runDiskWrite 的 readFromIndex/解压之前生效（重试增长场景）', async () => {
  const parts = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    userPart('第一问', 'u1'),
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
    userPart('第二问', 'u2'),
    { type: 'step/end', data: { turn: 2, step: 1 } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const events = makeEvents(parts)
  const session = writeSession(events)
  assert.equal(
    await indexModule.rememberLogIndex(session.logPath, { stat: statOf(session.logPath), header: session.header, events }),
    true,
  )
  const initialSize = statOf(session.logPath).size
  _internals.setMaxLogBytes(initialSize + 16)
  const hooked = makeEvents(
    [
      { type: 'turn/start', data: { turn: 3 } },
      { type: 'step/start', data: { turn: 3, step: 1 } },
      userPart('宿主中途追加', 'u3'),
    ],
    events.length,
  )
  _internals.setPreAppendHookForTests(async info => {
    if (info.attempt === 1) await _internals.diskAppend(session.logPath, hooked)
  })
  try {
    const before = indexModule.logIndexStats()
    await assert.rejects(
      () => _internals.opsCommit(emptyCtx, 'delete', session.sid, 2),
      error => {
        assert.equal(error && error.status, 413, `必须 413（实际 ${error && error.status}: ${error && error.message}）`)
        assert.match(error.message, /session log too large to load safely/)
        assert.match(error.message, /config\.maxLogBytes/)
        return true
      },
      '重试时文件已超限：大小闸必须先于索引增量解压生效',
    )
    const after = indexModule.logIndexStats()
    assert.equal(after.mergedHits, before.mergedHits, '超限后不得再执行索引增量合并（含解压）')
    const finalEvents = readSessionFile(session.logPath).events
    assert.equal(finalEvents.length, events.length + hooked.length, '不得写入任何 marker 事件')
    assert.equal(finalEvents.some(e => e && e.data && e.data.opsMarker === 'message-ops/v1'), false, '未写入自有 marker')
  } finally {
    _internals.setPreAppendHookForTests(null)
    _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  }
})

test('buildEntry 超出 1MB 索引预算时返回 null（不再分配后返回超预算条目）', () => {
  const count = Math.ceil(indexModule.LOG_INDEX_MAX_BYTES / 9) + 2000
  const sid = freshSid()
  const events = new Array(count)
  for (let i = 0; i < count; i += 1) {
    events[i] = {
      type: 'user/message',
      seq: i,
      time: 1_790_000_000_000 + i,
      data: { id: `u${i}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '' }] },
      surfaceOp: 'append',
    }
  }
  const stat = { dev: 1, ino: 2, size: 100, mtimeMs: 3 }
  const entry = indexModule.buildEntry({ stat, header: headerOf(sid), events })
  assert.equal(entry, null, '超预算事件流的条目必须为 null（rememberLogIndex/readFromIndex 一致）')
})
