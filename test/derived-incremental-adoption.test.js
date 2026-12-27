/**
 * 0.44.0（srv-audit D6）：写盘后增量接管派生缓存。
 *
 * 旧行为：runDiskWrite 追加一帧后，缓存按 mtime+size 失效 → 下一次 GET 全量重读
 * （137MB 会话实测 19.5s）。新行为：写批次已知 → 增量并入派生并替换缓存条目，
 * 下一次 GET 零读盘，且结果与全量重建逐字段等价。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync, constants } from 'node:zlib'

process.env.DSH_HOME = makeTempDir('mops-incr-adopt-')

const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')

const SID = 'session-aaaa1111-bbbb-4ccc-8ddd-eeeeffff0000'
const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-incr', SID)
const LOG = path.join(dir, 'session.v4.jsonl.zstd')
fs.mkdirSync(dir, { recursive: true })

const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
function seed() {
  const events = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一个问题' }] }, { surfaceOp: 'append' }),
    ev(3, 'assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '第一个回答' }] } }, { surfaceOp: 'append' }),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(6, 'turn/start', { turn: 2 }),
    ev(7, 'user/message', { id: 'u7', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第二个问题' }] }, { surfaceOp: 'append' }),
    ev(8, 'step/end', { turn: 2, step: 1 }),
    ev(9, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
  fs.writeFileSync(LOG, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/incr', delegationDepth: 0 }, events))
}

/** 数 readSessionFileAsync 的读盘次数（它走 fs.promises.readFile）。 */
function countingReads() {
  const orig = fs.promises.readFile
  let reads = 0
  fs.promises.readFile = async (...args) => {
    reads++
    return orig.apply(fs.promises, args)
  }
  return {
    get reads() {
      return reads
    },
    restore() {
      fs.promises.readFile = orig
    },
  }
}

test('写盘后：下一次 /messages 零读盘，且结果与全量重建一致', async () => {
  seed()
  _internals.derivedCache.clear()
  const ctx = { get: () => undefined }

  // ① 先让缓存建立（这就是写之前用户看到的那次 GET）
  const before = await _internals.opsList(ctx, SID)
  assert.equal(before.total, 3, '2 条 user + 1 条 assistant')
  assert.equal(before.markerCount, 0)

  // ② 写：回撤 seq 2（磁盘路径）
  const commit = await _internals.opsCommit(ctx, 'revert', SID, 2)
  assert.equal(commit.ok, true)
  assert.equal(commit.disk, true)

  // ③ 写后的下一次 GET：不得再读盘
  const counter = countingReads()
  try {
    const afterWrite = await _internals.opsList(ctx, SID)
    assert.equal(counter.reads, 0, '写后 GET 不得重读日志（实际 ' + counter.reads + ' 次）')
    assert.equal(afterWrite.total, before.total + 1, '新增一条 marker 消息行（revert 也给 marker 建了合成 turn）')
    assert.equal(afterWrite.markerCount, 1, '新 marker 必须已并入派生')
    assert.ok(afterWrite.shadowedCount >= 2, '回退遮蔽的节点必须已并入派生（≥2）')

    // ④ 等价性：换一个干净缓存全量重建，逐字段比较
    _internals.derivedCache.clear()
    const full = await _internals.opsList(ctx, SID)
    const strip = x => ({
      total: x.total,
      visibleCount: x.visibleCount,
      shadowedCount: x.shadowedCount,
      editShadowedCount: x.editShadowedCount,
      hostShadowedCount: x.hostShadowedCount,
      markerCount: x.markerCount,
      frames: x.frames,
      session: x.session,
      rows: x.messages.map(m => ({ seq: m.seq, visible: m.visible, shadowed: m.shadowed, ownShadowed: m.ownShadowed, editShadowed: m.editShadowed, marker: m.marker })),
    })
    assert.deepEqual(strip({ ...afterWrite, messages: afterWrite.messages }), strip(full))
  } finally {
    counter.restore()
  }
})

test('缓存陈旧时不接管（宿主在缓存之后又写过）：交给全量重建，不得产出错误派生', async () => {
  seed()
  _internals.derivedCache.clear()
  const ctx = { get: () => undefined }
  const before = await _internals.opsList(ctx, SID) // 建立缓存（此时日志是 seed() 的 10 条事件）
  assert.equal(before.total, 3)
  // 宿主在**缓存建立之后**又追加了一帧真实事件：缓存条目记录的是旧 mtime/size。
  // （旧实现给这一步造了事件却从没写进文件 —— 于是本条从未走到「陈旧」分支。）
  const foreign = ev(
    10,
    'user/message',
    { id: 'u10', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '宿主新增：在缓存之后' }] },
    { surfaceOp: 'append' },
  )
  const frame = zstdCompressSync(Buffer.from(JSON.stringify(foreign) + '\n', 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  fs.appendFileSync(LOG, frame)
  const entry = _internals.derivedCache.get(LOG)
  assert.ok(entry, '缓存条目必须仍存在（否则测不到「陈旧」分支）')
  assert.notEqual(entry.size, fs.statSync(LOG).size, '缓存 stat 必须已落后于文件（夹具自检：陈旧状态成立）')

  // 写（回撤 seq 2）：写路径锁内读盘 → adopt 必须发现 stat 不一致并放弃增量。
  const commit = await _internals.opsCommit(ctx, 'revert', SID, 2)
  assert.equal(commit.ok, true)
  assert.equal(commit.disk, true)

  const listed = await _internals.opsList(ctx, SID)
  assert.ok(
    listed.messages.some(m => String(m.snippet).includes('宿主新增')),
    '外部追加的消息必须出现在下一次 GET（说明没有拿陈旧派生，走了全量重建）',
  )
  assert.ok(listed.markerCount >= 1, '本次写入的 marker 必须已并入派生')
  // 逐字段等价：清缓存全量重建后必须与之一致（陈旧派生若被误用，这里会不等）。
  _internals.derivedCache.clear()
  const full = await _internals.opsList(ctx, SID)
  const strip = x => ({
    total: x.total,
    visibleCount: x.visibleCount,
    shadowedCount: x.shadowedCount,
    editShadowedCount: x.editShadowedCount,
    hostShadowedCount: x.hostShadowedCount,
    markerCount: x.markerCount,
    frames: x.frames,
    rows: x.messages.map(m => [m.seq, m.visible, m.shadowed, m.ownShadowed, m.editShadowed, m.marker, m.role, m.type]),
  })
  assert.deepEqual(strip(listed), strip(full), '陈旧缓存被误用会在这里暴露（与全量重建不等价）')
})

test('连续两次写（revert→restore）后，缓存仍与全量重建等价', async () => {
  // 增量接管的常见路径就是「回撤 → 恢复」连写两次：第二次的 read.events 已包含第一次
  // 的批次，而缓存 derived 是第一次 apply 的产物 —— 两者必须被判定为同一状态。
  seed()
  _internals.derivedCache.clear()
  const ctx = { get: () => undefined }
  const before = await _internals.opsList(ctx, SID)

  const revert = await _internals.opsCommit(ctx, 'revert', SID, 2)
  assert.equal(revert.ok, true)
  const afterRevert = await _internals.opsList(ctx, SID)
  const marker = afterRevert.messages.find(m => m.marker && !m.restoreComplete)
  assert.ok(marker, '回撤后必须有活跃 marker')

  const restore = await _internals.opsRestore(ctx, SID, marker.seq)
  assert.equal(restore.ok, true)
  assert.ok(restore.restoredCount >= 1)

  const afterRestore = await _internals.opsList(ctx, SID)
  // 等价性：清空缓存全量重建
  _internals.derivedCache.clear()
  const full = await _internals.opsList(ctx, SID)
  const strip = x => ({
    total: x.total,
    visibleCount: x.visibleCount,
    shadowedCount: x.shadowedCount,
    editShadowedCount: x.editShadowedCount,
    hostShadowedCount: x.hostShadowedCount,
    markerCount: x.markerCount,
    frames: x.frames,
    rows: x.messages.map(m => [m.seq, m.visible, m.shadowed, m.ownShadowed, m.editShadowed, m.marker, m.role, m.type, m.committed, m.restoreComplete, m.superseded]),
  })
  assert.deepEqual(strip(afterRestore), strip(full), '两次写后的增量结果必须等于全量重建')
  assert.ok(afterRestore.total > before.total, '恢复会追加副本行')
})
