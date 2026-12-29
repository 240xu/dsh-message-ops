/**
 * 0.80.25 服务端文件读取安全回归（server-read-iso25）：
 *  1. readSessionFileAsync 在「确认普通文件」与「读取」之间不得按路径重开：
 *     单次 open + fstat 校验 + 从同一 FileHandle 读取，消除 TOCTOU（旧实现
 *     assertRegularLogAsync 关闭后再按路径 readFile，路径被换成另一份普通日志时
 *     会读到未校验的新 inode）。
 *  2. readSessionTail 对符号链接日志必须与其它读取入口一致地拒绝（409、
 *     可操作文案、不含内部路径），不得泄漏底层 ELOOP + 绝对路径。
 * 临时目录统一 `makeTempDir('iso-sr25-*')`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { makeTempDir } from './_tmp.js'

const SID_A = 'session-a2500000-1111-4222-8333-444455556666'
const SID_B = 'session-b2500000-1111-4222-8333-444455556666'

function tempDir(suffix) {
  return makeTempDir('iso-sr25-' + suffix + '-')
}

function ev(seq, type, data) {
  return { type, seq, time: 1790000000000 + seq, data }
}

async function seedLog(file, sid, text) {
  const sf = await import('../src/session-file.js')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    sf.encodeSessionFile(
      { type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/iso-sr25', delegationDepth: 0 },
      [ev(2, 'user/message', { id: 'u-a', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })],
    ),
  )
}

test('readSessionFileAsync：校验与读取之间路径被替换成另一份普通日志时，仍只读已校验的 inode', async () => {
  const sf = await import('../src/session-file.js')
  const dir = tempDir('toctou')
  const target = path.join(dir, 'session.v4.jsonl.zstd')
  const swapped = path.join(dir, 'swapped.v4.jsonl.zstd')
  await seedLog(target, SID_A, 'ORIGINAL-A')
  await seedLog(swapped, SID_B, 'SWAPPED-B')

  const realReadFile = fs.promises.readFile
  let reads = 0
  fs.promises.readFile = async (...args) => {
    reads += 1
    // 旧实现按路径重开（第一个参数是字符串）：模拟校验后、读取前路径被换走。
    if (typeof args[0] === 'string') fs.renameSync(swapped, target)
    return realReadFile.apply(fs.promises, args)
  }
  try {
    const result = await sf.readSessionFileAsync(target)
    assert.equal(reads, 1, '一次异步读取只允许读盘一次')
    const texts = result.events.map(e => e?.data?.content?.[0]?.text).filter(Boolean)
    assert.ok(texts.includes('ORIGINAL-A'), '必须读到校验时那份日志（ORIGINAL-A），实际: ' + JSON.stringify(texts))
    assert.ok(!texts.includes('SWAPPED-B'), '不得读到校验后被换入的另一份普通日志: ' + JSON.stringify(texts))
  } finally {
    fs.promises.readFile = realReadFile
  }
})

test('readSessionTail：符号链接日志按非普通文件拒绝，文案不含内部路径', async () => {
  const sf = await import('../src/session-file.js')
  const dir = tempDir('tail-symlink')
  const victim = path.join(dir, 'victim.v4.jsonl.zstd')
  await seedLog(victim, SID_A, 'VICTIM-CONTENT')
  const link = path.join(dir, 'link.v4.jsonl.zstd')
  fs.symlinkSync(victim, link)
  await assert.rejects(
    () => sf.readSessionTail(link),
    err => {
      assert.equal(err && err.status, 409, '应是可操作的 409 领域错误，实际: ' + String(err && err.message))
      assert.match(String(err && err.message), /not a regular file or symbolic link/i)
      assert.ok(!String(err && err.message).includes(dir), '错误文案不得包含内部路径: ' + String(err && err.message))
      return true
    },
  )
})
