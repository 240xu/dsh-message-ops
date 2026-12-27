/**
 * 0.33.4：readSessionHeader 只读前 64KB（标题兜底调用原本每次整份读盘）。
 * 两个边界都要成立：头帧在窗口内 → 只读窗口；头帧超出窗口 → 自动退回整份读。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { encodeSessionFile, readSessionHeader } = await import('../src/session-file.js')

const dir = makeTempDir('dsh-msgops-header-')
const write = (name, header) => {
  const p = path.join(dir, name)
  fs.writeFileSync(p, encodeSessionFile({ type: 'session', version: 4, createdAt: 1, delegationDepth: 0, ...header }, []))
  return p
}

test('readSessionHeader：小头帧只读前缀即可解析', () => {
  const p = write('small.v4.jsonl.zstd', { id: 'small' })
  // 尾巴灌一段大事件帧，保证文件远大于 64KB 但头帧很小
  fs.appendFileSync(p, Buffer.alloc(200 * 1024, 0))
  assert.equal(readSessionHeader(p).id, 'small')
})

test('readSessionHeader：头帧超过 64KB 时退回整份读（不误判损坏）', () => {
  const p = write('big.v4.jsonl.zstd', { id: 'big', padding: 'x'.repeat(100 * 1024) })
  assert.equal(readSessionHeader(p).id, 'big')
})

test('readSessionHeader：非 zstd 文件仍然报错', () => {
  const p = path.join(dir, 'bad.jsonl.zstd')
  fs.writeFileSync(p, 'not zstd')
  assert.throws(() => readSessionHeader(p), /no zstd header frame/)
})
