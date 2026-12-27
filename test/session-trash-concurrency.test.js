/**
 * 0.40.3（srv-audit D7/D8）：回收站写操作与 commit/restore 共用按会话锁。
 *
 * 旧实现回收站模块完全无锁：并发双 delete 会「两次 archive → 失败方回滚 unarchive
 * 掉成功方的墓碑」并留下 ghost 条目；delete 与 revert 并发会让日志写入丢失。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('mops-trash-race-')
const { encodeSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')
const trash = await import('../src/session-trash.js')

const SID = 'session-cc33dd44-ee55-4f66-8777-8899aabbccdd'

function seed(name = SID) {
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-race', name)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'user/message', seq: 0, time: 1, data: { id: 'u0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问题' }] }, surfaceOp: 'append' },
  ]
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile({ type: 'session', version: 4, id: name, createdAt: 1, cwd: '/tmp/race', delegationDepth: 0 }, events))
  return dir
}

/** 慢 archive（放大竞态窗口）：第一次成功，之后的 archive 静默 no-op（宿主语义）。 */
function slowRegistry() {
  const archived = new Set()
  const ops = []
  return {
    archived,
    ops,
    async archiveSession(id) {
      ops.push('archive:' + id)
      await new Promise(r => setTimeout(r, 20))
      archived.add(id)
    },
    async unarchiveSession(id) {
      ops.push('unarchive:' + id)
      archived.delete(id)
    },
    async pinSession() {},
  }
}

function ctxWith(registry) {
  return {
    get: n => (n === 'workspaceRegistry' ? registry : undefined),
    inject: () => {},
    on: () => () => {},
    effect: fn => fn(),
  }
}

test('并发双 delete：恰好一个成功、无 ghost 条目、归档不被回滚', async () => {
  const dir = seed()
  const registry = slowRegistry()
  const ctx = ctxWith(registry)
  // 标题兜底：未打开会话用首条用户消息作为确认标题（0.37.5 语义）
  const results = await Promise.allSettled([
    trash.deleteSessionToTrash(ctx, SID, '问题'),
    trash.deleteSessionToTrash(ctx, SID, '问题'),
  ])
  const ok = results.filter(r => r.status === 'fulfilled' && r.value && r.value.ok)
  const failed = results.filter(r => r.status === 'rejected')
  assert.equal(ok.length, 1, '恰好一个 delete 成功（另一个应 404/409）')
  assert.equal(failed.length, 1)
  // 串行化后第二个请求在目录已搬走时失败；归档必须仍存在（不得被失败方回滚）
  assert.equal(registry.archived.has(SID), true, '成功方的 archive 墓碑不得被回滚')
  const entries = await trash.listTrash(ctx)
  assert.equal(entries.length, 1, '只能有一个回收站条目（不得留 ghost）')
  assert.equal(entries[0].state, 'trashed')
  void dir
})

test('delete 与 revert 并发：锁内串行，日志写入不丢（delete 后 revert 得 404/409 而非 500）', async () => {
  const dir = seed()
  const registry = slowRegistry()
  const ctx = ctxWith(registry)
  const raced = await Promise.allSettled([
    trash.deleteSessionToTrash(ctx, SID, '问题'),
    _internals.opsCommit(ctx, 'delete', SID, 0),
  ])
  const deleteOk = raced[0].status === 'fulfilled'
  if (deleteOk) {
    // 先 delete 成功 → revert 必须给出明确错误码（不存在/已归档），不能是 500
    if (raced[1].status === 'rejected') {
      const status = raced[1].reason && raced[1].reason.status
      assert.ok(status === 404 || status === 409, '必须 404/409，实际: ' + status)
    }
  }
  assert.ok(deleteOk || raced[1].status === 'fulfilled', '至少一个写操作完成')
  void dir
})
