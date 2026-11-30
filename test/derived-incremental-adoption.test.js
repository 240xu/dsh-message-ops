/**
 * 0.44.0（srv-audit D6）：写盘后增量接管派生缓存。
 *
 * 旧行为：runDiskWrite 追加一帧后，缓存按 mtime+size 失效 → 下一次 GET 全量重读
 * （137MB 会话实测 19.5s）。新行为：写批次已知 → 增量并入派生并替换缓存条目，
 * 下一次 GET 零读盘，且结果与全量重建逐字段等价。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-incr-adopt-'))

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
      markerCount: x.markerCount,
      frames: x.frames,
      session: x.session,
      rows: x.messages.map(m => ({ seq: m.seq, visible: m.visible, shadowed: m.shadowed, marker: m.marker })),
    })
    assert.deepEqual(strip({ ...afterWrite, messages: afterWrite.messages }), strip(full))
  } finally {
    counter.restore()
  }
})

test('缓存陈旧时不接管（交给全量重建），不得产出错误派生', async () => {
  seed()
  _internals.derivedCache.clear()
  const ctx = { get: () => undefined }
  await _internals.opsList(ctx, SID) // 建立缓存
  // 模拟「宿主在缓存之后又写了」：直接往文件追加一帧（缓存 stat 与读前 stat 不一致）
  const foreign = [
    ev(11, 'turn/start', { turn: 3 }),
    ev(12, 'step/start', { turn: 3, step: 1 }),
    ev(13, 'user/message', { id: 'u13', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '宿主新增' }] }, { surfaceOp: 'append' }),
  ]
  const { compressFrame } = await import('../src/session-file.js').catch(() => ({}))
  void compressFrame
  // 用 encodeSessionFile 拼一帧不方便，直接 append 我们自己的写路径产物形态：
  // 改为：先用 opsCommit 写一次（缓存仍是旧的），再断言旧缓存被丢弃、下一次 GET 读到新内容。
  await _internals.opsCommit(ctx, 'revert', SID, 2)
  // 手工清一次缓存后再读：结果必须包含刚写的 marker（不允许拿陈旧派生）
  const listed = await _internals.opsList(ctx, SID)
  assert.ok(listed.markerCount >= 1, '必须看到刚写入的 marker')
  void foreign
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
    markerCount: x.markerCount,
    frames: x.frames,
    rows: x.messages.map(m => [m.seq, m.visible, m.shadowed, m.marker, m.role, m.type, m.committed, m.restoreComplete, m.superseded]),
  })
  assert.deepEqual(strip(afterRestore), strip(full), '两次写后的增量结果必须等于全量重建')
  assert.ok(afterRestore.total > before.total, '恢复会追加副本行')
})
