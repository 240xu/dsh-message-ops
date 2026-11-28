/**
 * 0.33.5：文件系统边界（sec-audit L4）。
 *
 * 会话目录/日志若是符号链接，读写会跟到 sessions 根之外。findSessionDirs 现在
 * 用 lstat 拒绝 symlink（目录与日志文件都拒绝），避免跨目录读写。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-msgops-sec-'))

const { encodeSessionFile, findSessionDirs } = await import('../src/session-file.js')

const SID = 'session-77777777-8888-4999-8aaa-bbbbbbbbbbbb'
const root = path.join(process.env.DSH_HOME, 'sessions')
const header = { type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/sec', delegationDepth: 0 }

function writeRealSession(slug) {
  const dir = path.join(root, slug, SID)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile(header, []))
  return dir
}

test('符号链接的会话目录不被发现（不跟随到 sessions 根之外）', () => {
  const real = writeRealSession('proj-real')
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-msgops-outside-'))
  fs.mkdirSync(path.join(outside, SID))
  fs.writeFileSync(path.join(outside, SID, 'session.v4.jsonl.zstd'), encodeSessionFile(header, []))
  fs.mkdirSync(path.join(root, 'proj-link'), { recursive: true })
  fs.symlinkSync(path.join(outside, SID), path.join(root, 'proj-link', SID), 'dir')

  const found = findSessionDirs(SID)
  assert.equal(found.length, 1, '只应发现真实目录')
  assert.equal(found[0].dir, real)
})

test('符号链接的日志文件不被采纳', () => {
  const dir = path.join(root, 'proj-filelink', SID)
  fs.mkdirSync(dir, { recursive: true })
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-msgops-outfile-')), 'log.zstd')
  fs.writeFileSync(outside, encodeSessionFile(header, []))
  fs.symlinkSync(outside, path.join(dir, 'session.v4.jsonl.zstd'))
  assert.equal(findSessionDirs(SID).length, 1, '该 slug 下的符号链接日志应被跳过（仍只剩真实目录那条）')
})
