/**
 * 0.80.21 核心 fuzz 对拍回归（固定种子、TDD 先失败后修复）。
 *
 * 新发现（0.80.19/20 未覆盖）：
 *  1. readSessionTail 在文件开头不是帧界（前导垃圾/损坏前缀）但窗口覆盖整份文件时，
 *     仍把 located.start 之后的帧链当成「完整日志」返回 complete:true —— 全量
 *     readSessionFile 会 409 invalid zstd frame magic，尾窗却谎称完整（调用方据此
 *     不标 partial）。修复：complete 要求窗口从文件头开始且帧链起点就是 0。
 *  2. readSessionTail 读到一半宿主 append 后重试时，maxWindow 仍按旧文件大小
 *     封顶（初读时 size < maxWindowBytes 被 clamp 到旧 size）。追加帧比旧文件
 *     大时，后续扩窗永远够不到新帧起点 → 误报 unavailable（即便 maxWindowBytes
 *     足够容纳整份新文件）。修复：size 变化后按新 size 重算 maxWindow 并约束
 *     window。
 *  3. 固定种子多帧日志尾窗/全量后缀对拍（40 组，含 torn tail 与残魔数）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { isDeepStrictEqual } from 'node:util'
import { makeTempDir } from './_tmp.js'

process.env.DSH_HOME = makeTempDir('iso-cf21-')

const sf = await import('../src/session-file.js')

const HEADER = {
  type: 'session',
  version: 4,
  id: 'session-f0f0f0f0-1111-4222-8333-444444444444',
  createdAt: 1234,
  cwd: '/tmp/fuzz-cf21',
  delegationDepth: 0,
  isSeeded: false,
}
const BASE = 1790000000000

function frame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
}

function ev(seq, text) {
  return {
    type: 'user/message',
    seq,
    time: BASE + seq,
    data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: text ?? 'q' + seq }] },
    surfaceOp: 'append',
  }
}

function mulberry32(seed) {
  let state = seed >>> 0
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('readSessionTail：前导垃圾后接合法帧链时不得把完整窗口报告为 complete', async () => {
  const dir = makeTempDir('iso-cf21-')
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const valid = Buffer.concat([frame(JSON.stringify(HEADER) + '\n'), frame(JSON.stringify(ev(0)) + '\n')])
  const corrupt = Buffer.concat([Buffer.from([1, 2, 3, 4, 0x28, 0xb5, 0x2f, 0xfd]), valid])
  fs.writeFileSync(file, corrupt)
  assert.throws(() => sf.readSessionFile(file), /invalid zstd frame magic/)
  const tail = await sf.readSessionTail(file, {
    minWindowBytes: corrupt.length,
    targetWindowBytes: corrupt.length,
    maxWindowBytes: corrupt.length,
    minMessages: 0,
  })
  assert.equal(tail.unavailable, undefined)
  assert.equal(tail.complete, false, '帧链起点不在文件头 0（跳过了损坏前缀），不能报告整份完整')
  assert.deepEqual(tail.events, [ev(0)], '合法帧链里的尾部事件仍应可读')
})

test('readSessionTail：读取期间文件增长后按新大小重算 maxWindow，不因旧 size clamp 误报 unavailable', async () => {
  const dir = makeTempDir('iso-cf21-')
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const oldBuf = frame(JSON.stringify(HEADER) + '\n')
  const bigText = Array.from({ length: 4000 }, (_, i) => String.fromCharCode(33 + ((i * 37) % 90))).join('')
  const appended = frame(JSON.stringify(ev(0, bigText)) + '\n')
  assert.ok(appended.length > oldBuf.length, '追加帧必须大于旧文件，才能暴露旧 size 的 maxWindow clamp')
  const full = Buffer.concat([oldBuf, appended])
  fs.writeFileSync(file, full)
  const realStat = fs.promises.stat
  let statCalls = 0
  fs.promises.stat = async (...args) => {
    statCalls += 1
    if (statCalls === 1) return { size: oldBuf.length }
    return realStat.apply(fs.promises, args)
  }
  try {
    const tail = await sf.readSessionTail(file, {
      minWindowBytes: 4,
      targetWindowBytes: 8,
      maxWindowBytes: 1 << 20,
      minMessages: 40,
    })
    assert.equal(tail.unavailable, undefined, 'maxWindowBytes 足够容纳整份新文件时不得误报 unavailable')
    assert.equal(tail.complete, true)
    assert.equal(tail.events.length, 1)
    assert.equal(tail.events[0].seq, 0)
    assert.equal(tail.events[0].data.content[0].text, bigText)
    assert.ok(statCalls >= 2, '增长重试路径必须真的走过')
  } finally {
    fs.promises.stat = realStat
  }
})

test('固定种子尾窗/全量对拍：多帧日志的尾窗事件始终是全量后缀（24 组）', async () => {
  const dir = makeTempDir('iso-cf21-')
  for (let seed = 1; seed <= 24; seed += 1) {
    const r = mulberry32(seed * 131)
    const count = 4 + Math.floor(r() * 20)
    const events = Array.from({ length: count }, (_, i) => ev(i, 'v' + i + 'x'.repeat(Math.floor(r() * 300))))
    const frames = [frame(JSON.stringify(HEADER) + '\n')]
    for (let p = 0; p < events.length; ) {
      const k = 1 + Math.floor(r() * 5)
      frames.push(frame(events.slice(p, p + k).map(e => JSON.stringify(e)).join('\n') + '\n'))
      p += k
    }
    let buf = Buffer.concat(frames)
    const trail = r()
    if (trail < 0.2) buf = Buffer.concat([buf, frame('{"type":"turn/start","seq":999}\n').subarray(0, 12)])
    else if (trail < 0.35) buf = Buffer.concat([buf, Buffer.from([0x28, 0xb5])])
    const file = path.join(dir, `tail-${seed}.zstd`)
    fs.writeFileSync(file, buf)
    const full = sf.readSessionFile(file)
    for (const opts of [
      { minWindowBytes: 8, targetWindowBytes: 16, maxWindowBytes: Math.max(4, buf.length), minMessages: 0 },
      { minWindowBytes: 32, targetWindowBytes: 64, maxWindowBytes: Math.max(4, Math.floor(buf.length / 2)), minMessages: 0 },
    ]) {
      const tail = await sf.readSessionTail(file, opts)
      if (tail.unavailable) continue
      if (tail.complete) {
        assert.ok(isDeepStrictEqual(tail.events, full.events), `seed ${seed} 完整尾窗必须等于全量`)
      } else if (tail.events.length > 0) {
        const suffix = full.events.slice(full.events.length - tail.events.length)
        assert.ok(isDeepStrictEqual(tail.events, suffix), `seed ${seed} 尾窗必须是全量后缀`)
      }
    }
  }
})
