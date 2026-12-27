/**
 * 0.53.0：追加失败的回滚覆盖「部分写」，且不伤并发写者。
 *
 * 事故面（0.52.0）：`diskAppend` 只在「文件大小 == before + 整帧」时回滚。磁盘满或
 * 进程被杀造成的**部分写**会让 size 落在中间 → 旧实现抛 `append rollback skipped`，
 * 路由脱敏成 500，日志尾部留半帧，错误也不可操作。
 *
 * 新契约：
 *  - 整帧写好但 fsync 失败 → 截回 before；
 *  - 部分写且**尾部恰好是本帧前缀** → 截回 before（自己的字节，安全）；
 *  - 部分写但尾部是**别人的字节**（并发写者）→ 绝不截断，抛可读错误（宁留半帧，
 *    也不能删别人的数据；读侧容忍 torn tail、写入口 409 会挡住后续追加）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { _internals } = await import('../src/index.js')
const rollbackAppend = _internals.rollbackAppend

function probe(prefix, tail) {
  const dir = makeTempDir('mops-rollback-')
  const file = path.join(dir, 'log.bin')
  fs.writeFileSync(file, prefix)
  if (tail) fs.appendFileSync(file, tail)
  return { file, before: Buffer.byteLength(prefix), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('整帧写好但 fsync 失败 → 截回 before', async () => {
  const frame = Buffer.from('ABCDEFGHIJ')
  const p = probe('HEADER')
  try {
    fs.appendFileSync(p.file, frame)
    const r = await rollbackAppend(p.file, p.before, frame)
    assert.equal(r.truncated, true)
    assert.equal(r.reason, 'full-frame')
    assert.equal(fs.statSync(p.file).size, p.before, '必须截回追加前大小')
  } finally {
    p.cleanup()
  }
})

test('部分写且尾部是本帧前缀 → 截回 before（自己的字节，安全）', async () => {
  const frame = Buffer.from('ABCDEFGHIJ')
  const p = probe('HEADER')
  try {
    fs.appendFileSync(p.file, frame.subarray(0, 4)) // 模拟磁盘满只写了 4 字节
    const r = await rollbackAppend(p.file, p.before, frame)
    assert.equal(r.truncated, true)
    assert.equal(r.reason, 'partial-own-prefix')
    assert.equal(fs.statSync(p.file).size, p.before)
  } finally {
    p.cleanup()
  }
})

test('部分写但尾部是并发写者的字节 → 绝不截断，抛可操作错误', async () => {
  const frame = Buffer.from('ABCDEFGHIJ')
  const p = probe('HEADER')
  try {
    fs.appendFileSync(p.file, Buffer.from('ZZZZ')) // 不是本帧前缀
    await assert.rejects(() => rollbackAppend(p.file, p.before, frame), /not this frame's prefix/)
    assert.equal(fs.statSync(p.file).size, p.before + 4, '并发写者的字节必须保留')
  } finally {
    p.cleanup()
  }
})

test('文件比预期更长（并发追加了整帧）→ 不截断，抛错误', async () => {
  const frame = Buffer.from('ABCDEFGHIJ')
  const p = probe('HEADER')
  try {
    fs.appendFileSync(p.file, Buffer.concat([frame, Buffer.from('OTHER')]))
    await assert.rejects(() => rollbackAppend(p.file, p.before, frame), /append rollback skipped/)
    assert.equal(fs.statSync(p.file).size, p.before + frame.length + 5, '别人的数据必须保留')
  } finally {
    p.cleanup()
  }
})
