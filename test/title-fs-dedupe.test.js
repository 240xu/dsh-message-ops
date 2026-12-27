/**
 * 0.49.1：标题解析的 fs 去重与有界前缀读。
 *
 * 旧实现每次 `/messages` 都要：扫两遍 sessions 根目录（`pickSessionDir` 一次 +
 * `resolveSessionTitle` 里 `findAllSessionDirs` 一次）、再读一次目录探测日志文件名、
 * 再读 header；header 没标题时还要 `readSessionPrefix`（**readFileSync 整文件**）
 * 去取首条用户消息 —— 137MB 会话等于为取个标题再读 137MB。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync, constants } from 'node:zlib'

const home = makeTempDir('mops-title-dedupe-')
process.env.DSH_HOME = home
const { encodeSessionFile, readSessionPrefix, readSessionFile, listMessages } = await import('../src/session-file.js')
const { resolveSessionTitle } = await import('../src/session-trash.js')
const { _internals } = await import('../src/index.js')

const SID = 'session-49494949-aaaa-4bbb-8ccc-dddddddd4444'
const DIR = path.join(home, 'sessions', '--tmp-title--', SID)
const LOG = path.join(DIR, 'session.v4.jsonl.zstd')

const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
/**
 * 造**多帧**日志：`encodeSessionFile` 只把事件写进单个 body 帧，这里按批切帧，
 * 与真实宿主「每次 append 一帧」的形态一致（前缀读的帧数语义才有意义）。
 */
function writeFramed(header, events, perFrame = 1) {
  const frame = text => zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  const parts = [frame(JSON.stringify(header) + '\n')]
  for (let i = 0; i < events.length; i += perFrame) {
    parts.push(frame(events.slice(i, i + perFrame).map(e => JSON.stringify(e)).join('\n') + '\n'))
  }
  fs.writeFileSync(LOG, Buffer.concat(parts))
}

function seed({ frames = 100, headerTitle = null } = {}) {
  fs.rmSync(DIR, { recursive: true, force: true })
  fs.mkdirSync(DIR, { recursive: true })
  const events = []
  for (let turn = 1; turn <= frames; turn += 1) {
    events.push(ev(turn * 2, 'user/message', { id: `u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: turn === 1 ? '首个问题就是标题' : `问题 ${turn}` }] }, { surfaceOp: 'append' }))
  }
  if (frames > 20) writeFramed({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/title', delegationDepth: 0, ...(headerTitle ? { title: headerTitle } : {}) }, events, 1)
  else fs.writeFileSync(LOG, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/title', delegationDepth: 0, ...(headerTitle ? { title: headerTitle } : {}) }, events))
}

test('readSessionPrefix：有界读取仍返回前 N 帧，且与全量读的前 N 帧一致', () => {
  seed({ frames: 120 })
  const prefix = readSessionPrefix(LOG)
  const full = readSessionFile(LOG)
  assert.equal(prefix.framesRead, 16)
  assert.equal(prefix.truncated, true)
  assert.deepEqual(prefix.header, full.header)
  const want = full.events.slice(0, prefix.events.length)
  assert.deepEqual(prefix.events, want, '前缀事件必须与全量读的前若干条逐条相等')
  assert.ok(prefix.events.length > 0)
})

test('readSessionPrefix：小文件（读完整文件）行为不变', () => {
  seed({ frames: 2 })
  const prefix = readSessionPrefix(LOG)
  assert.equal(prefix.truncated, false)
  assert.equal(prefix.framesRead, 2)
  assert.equal(prefix.events.length, 2)
})

test('resolveSessionTitle：传入 dir+logPath+firstUserTitle 时不再扫目录/读日志', () => {
  seed({ frames: 3 })
  // 用一个**不存在**的 DSH_HOME 目录证明没有走磁盘：只要 options 齐全就够用
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = path.join(home, 'does-not-exist')
  try {
    const title = resolveSessionTitle({ get: () => undefined }, SID, {
      dir: DIR,
      logPath: LOG,
      firstUserTitle: '调用方算好的标题',
    })
    assert.equal(title, '调用方算好的标题')
  } finally {
    process.env.DSH_HOME = before
  }
})

test('resolveSessionTitle：options 缺省时仍走磁盘兜底（trash 列表等调用方不变）', () => {
  seed({ frames: 3 })
  assert.equal(resolveSessionTitle({ get: () => undefined }, SID), '首个问题就是标题')
  // header 显式标题优先于首条用户消息
  seed({ frames: 3, headerTitle: 'header 标题' })
  assert.equal(resolveSessionTitle({ get: () => undefined }, SID), 'header 标题')
})

test('opsList 的 confirmTitle 与磁盘兜底同值（派生行与读盘两条路等价）', async () => {
  seed({ frames: 4 })
  const out = await _internals.opsList({ get: () => undefined }, SID)
  assert.equal(out.session.confirmTitle, '首个问题就是标题')
  assert.equal(out.session.confirmTitle, resolveSessionTitle({ get: () => undefined }, SID))
  // replayed 副本不能被当成「首条用户消息」：把第一行换成副本
  seed({ frames: 3 })
  const events = [ev(0, 'user/message', { id: 'u0', role: 'user', source: { kind: 'user', replayedFrom: 99 }, content: [{ type: 'text', text: '副本不该当标题' }] }, { surfaceOp: 'append' })]
  fs.writeFileSync(LOG, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/title', delegationDepth: 0 }, events))
  const out2 = await _internals.opsList({ get: () => undefined }, SID)
  assert.notEqual(out2.session.confirmTitle, '副本不该当标题')
})
