/**
 * 0.80.6 服务端回归审计（0.80.7 前置）：解压策略/错误文案与降级可观测性。
 *
 * 隔离 DSH_HOME，不碰真实宿主/profile/会话。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'

const HOME = makeTempDir('iso-srv7-')
process.env.DSH_HOME = HOME
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))

const sf = await import('../src/session-file.js')
const { errorStatusOf, publicErrorOf } = await import('../src/errors.js')
const hostMeta = await import('../src/host-meta.js')
const auth = await import('../src/auth.js')

const BASE = 1_798_000_000_000
const SID = 'session-12345678-1111-4222-8333-444455556666'
const header = id => ({ type: 'session', version: 4, id, createdAt: BASE, cwd: '/tmp/iso-srv7' })
const frameOf = text => zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
const userEvent = (seq, text) => ({
  type: 'user/message',
  seq,
  time: BASE + seq,
  surfaceOp: 'append',
  data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
function seedLog(id, frames, slug = 'proj-srv7') {
  const dir = path.join(HOME, 'sessions', slug, id)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, Buffer.concat(frames))
  return { dir, logPath }
}

test('合法的高压缩比大帧（单条 20MB 重复文本消息）不得被解压上限误判为 409', async () => {
  const id = SID
  // 20MB 重复文本 → 压缩后仅数百字节，压缩比远高于 64；但解压内容是合法 JSONL 会话帧。
  const big = userEvent(0, 'A'.repeat(20 * 1024 * 1024))
  const bodyFrame = frameOf(JSON.stringify(big) + '\n')
  assert.ok(bodyFrame.length < 32 * 1024, `夹具压缩后应很小（实际 ${bodyFrame.length}）`)
  const { logPath } = seedLog(id, [frameOf(JSON.stringify(header(id)) + '\n'), bodyFrame])

  const sync = sf.readSessionFile(logPath)
  assert.equal(sync.header.id, id)
  assert.equal(sync.events.length, 1)
  assert.equal(sync.events[0].data.content[0].text.length, 20 * 1024 * 1024)

  const asyncRead = await sf.readSessionFileAsync(logPath)
  assert.equal(asyncRead.events.length, 1)

  const prefix = sf.readSessionPrefix(logPath, { maxFrames: 2 })
  assert.equal(prefix.events.length, 1)

  const tail = await sf.readSessionTail(logPath, { minWindowBytes: 1 << 20, maxWindowBytes: 1 << 20, minMessages: 0 })
  assert.equal(tail.unavailable, undefined)
  assert.equal(tail.events.length, 1)
})

test('解压失败经 publicErrorOf 仍保留原因与修复指引（而非只回泛化文案）', () => {
  const id = 'session-12345678-1111-4222-8333-444455557777'
  const corrupt = Buffer.concat([
    frameOf(JSON.stringify(header(id)) + '\n'),
    frameOf('{"type":"user/message","seq":0}\n'),
  ])
  const magic = corrupt.indexOf(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), 4)
  corrupt[magic + 10] ^= 0xff
  const { logPath } = seedLog(id, [corrupt])
  const err = (() => {
    try {
      sf.readSessionFile(logPath)
      return null
    } catch (error) {
      return error
    }
  })()
  assert.ok(err)
  const status = errorStatusOf(err)
  assert.equal(status, 409)
  const pub = publicErrorOf(err, status)
  assert.match(pub.error, /zstd frame could not be decompressed/i)
  assert.match(pub.error, /open it once in the dsh host to repair/i)
  assert.doesNotMatch(pub.error, new RegExp(HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('host-meta：storageDomain 抛错降级时把真实错误写进 warning 日志', () => {
  const ctx = {
    get(name) {
      if (name === 'storageDomain') return { get() { throw new Error('domain closed: /home/secret/storage') } }
      return undefined
    },
  }
  const warns = []
  const orig = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  try {
    assert.equal(hostMeta.projectionTable(ctx), null)
    assert.equal(hostMeta.workspaceDomain(ctx), null)
  } finally {
    console.warn = orig
  }
  assert.ok(warns.some(l => /domain closed: \/home\/secret\/storage/.test(l)), `真实错误必须可见: ${JSON.stringify(warns)}`)
})

test('host-meta：ctx.get 取 storageDomain 本身抛错时也降级并留下 warning', () => {
  const ctx = {
    get(name) {
      if (name === 'storageDomain') throw new Error('service container closed')
      return undefined
    },
  }
  const warns = []
  const orig = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  try {
    assert.equal(hostMeta.projectionTable(ctx), null)
    assert.equal(hostMeta.workspaceDomain(ctx), null)
  } finally {
    console.warn = orig
  }
  assert.ok(warns.some(l => /service container closed/.test(l)), JSON.stringify(warns))
})

test('auth：credentials.modifyRecord 取值/探测抛错时 fail-closed 且日志可见真实原因', async () => {
  auth._resetWebAuth()
  const warns = []
  const orig = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  try {
    const credentials = {}
    Object.defineProperty(credentials, 'modifyRecord', {
      get() {
        throw new Error('broken credentials service')
      },
    })
    const ctx = { get: name => (name === 'credentials' ? credentials : undefined) }
    assert.equal(await auth.webAuthGate(ctx, { headers: { host: 'example.test' } }), false)
    assert.equal(
      await auth.loadBrowserAuthSecret({ modifyRecord: async () => { throw new Error('vault unavailable') } }),
      null,
    )
  } finally {
    console.warn = orig
  }
  const joined = warns.join('\n')
  assert.match(joined, /broken credentials service/)
  assert.match(joined, /vault unavailable/)
})
