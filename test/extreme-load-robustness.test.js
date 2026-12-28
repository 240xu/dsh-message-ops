/**
 * 极端加载/存储健壮性回归（0.80.6）。
 *
 * 走真实代码路径（隔离 DSH_HOME，不碰宿主/profile/真实会话）：
 *  1. 帧结构完好但内容/校验和损坏：解压失败的 zlib 原始错误曾被映射成 500；
 *     读入层必须统一成日志状态错误（409 可操作文案）。
 *  2. 解压炸弹：一个极小的高压缩比 zstd 帧可展开到数百 MB，旧实现无上限分配；
 *     必须按帧压缩大小设界并拒绝（409），不能 OOM。
 *  3. 损坏尾（完整帧链后跟 4 字节垃圾）上的尾窗定位：旧实现逐候选重走整条链
 *     O(n²)，数万帧可卡死事件循环；必须线性收敛并返回 unavailable。
 *  4. 回收站根/其上级目录被换成 symlink：读路径已拒，写/恢复/清理路径仍会
 *     跟随并写入 DSH_HOME 之外；必须 409 拒绝且文件零改动。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'

const HOME = makeTempDir('iso-extreme-robust-')
process.env.DSH_HOME = HOME
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))

const { encodeSessionFile, readSessionFile, readSessionFileAsync, readSessionHeader, readSessionPrefix, readSessionTail } =
  await import('../src/session-file.js')
const { errorStatusOf } = await import('../src/errors.js')
const { deleteSessionToTrash, restoreTrash, purgeTrash, trashRoot, listTrash } = await import('../src/session-trash.js')

const BASE = 1_798_000_000_000
const sid = n => `session-0000000${n}-0000-4000-8000-00000000000${n}`
const header = id => ({ type: 'session', version: 4, id, createdAt: BASE, cwd: '/tmp/iso-extreme' })
const userEvent = (seq, text) => ({
  type: 'user/message',
  seq,
  time: BASE + seq,
  surfaceOp: 'append',
  data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const frameOf = text => zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
function seedLog(id, events, slug = 'proj-extreme') {
  const dir = path.join(HOME, 'sessions', slug, id)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile(header(id), events))
  return { dir, logPath }
}
const ctx = { get: () => undefined }

test('① 帧内容/校验和损坏：所有读路径抛日志状态错误（409），不是 500', async () => {
  const id = sid(1)
  const { dir, logPath } = seedLog(id, [userEvent(0, 'hello')])
  const buf = fs.readFileSync(logPath)
  // 帧边界/魔数完好，只破坏第二个帧的压缩载荷（校验和必失败）。
  const secondMagic = buf.indexOf(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), 4)
  assert.ok(secondMagic > 0)
  buf[secondMagic + 10] ^= 0xff
  fs.writeFileSync(logPath, buf)

  const syncErr = (() => {
    try {
      readSessionFile(logPath)
      return null
    } catch (error) {
      return error
    }
  })()
  assert.ok(syncErr, 'readSessionFile 必须拒绝坏帧')
  assert.equal(errorStatusOf(syncErr), 409, `sync 解压失败映射成 409（实际 ${errorStatusOf(syncErr)}：${syncErr.message}）`)

  await assert.rejects(
    () => readSessionFileAsync(logPath),
    error => errorStatusOf(error) === 409,
    'readSessionFileAsync 解压失败映射成 409',
  )
  await assert.rejects(
    async () => readSessionPrefix(logPath, { maxFrames: 4 }),
    error => errorStatusOf(error) === 409,
    'readSessionPrefix 解压失败映射成 409',
  )
  await assert.rejects(
    () => readSessionTail(logPath, { minWindowBytes: 4096, maxWindowBytes: 4096 }),
    error => errorStatusOf(error) === 409,
    'readSessionTail 解压失败映射成 409',
  )
  assert.ok(dir)
})

test('② 解压炸弹：高压缩比单帧超过安全展开上限时拒绝（409），不无界分配', async () => {
  const id = sid(2)
  const dir = path.join(HOME, 'sessions', 'proj-extreme', id)
  fs.mkdirSync(dir, { recursive: true })
  // 20MB 重复负载 → 压缩后仅数百字节；默认安全上限远小于 20MB 展开量。
  const bombFrame = zstdCompressSync(Buffer.alloc(20 * 1024 * 1024, 0x41), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  })
  assert.ok(bombFrame.length < 16 * 1024, '炸弹夹具压缩后必须很小')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, Buffer.concat([frameOf(JSON.stringify(header(id)) + '\n'), bombFrame]))

  const err = await readSessionFileAsync(logPath).then(
    () => null,
    error => error,
  )
  assert.ok(err, '解压炸弹必须被拒绝')
  assert.equal(errorStatusOf(err), 409, `解压炸弹映射成 409（实际 ${errorStatusOf(err)}：${err.message}）`)

  // 头帧本身是炸弹时也不能把 readSessionHeader 打爆。
  const headerBomb = path.join(dir, 'session.v3.jsonl.zstd')
  fs.writeFileSync(headerBomb, zstdCompressSync(Buffer.from('A'.repeat(20 * 1024 * 1024)), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  }))
  const headerErr = (() => {
    try {
      readSessionHeader(headerBomb)
      return null
    } catch (error) {
      return error
    }
  })()
  assert.ok(headerErr, '头帧炸弹必须被拒绝')
  assert.equal(errorStatusOf(headerErr), 409, `头帧炸弹映射成 409（实际 ${errorStatusOf(headerErr)}：${headerErr.message}）`)
})

test('③ 损坏尾（完整帧链 + 4 字节垃圾）：尾窗定位线性收敛，不 O(n²) 卡死', async () => {
  const id = sid(3)
  const dir = path.join(HOME, 'sessions', 'proj-extreme', id)
  fs.mkdirSync(dir, { recursive: true })
  const emptyFrame = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00, 0x01, 0x00, 0x00])
  const N = 12_000
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, Buffer.concat([...Array(N).fill(emptyFrame), Buffer.from('junk')]))
  const size = fs.statSync(logPath).size

  const startedCpu = process.cpuUsage()
  const started = Date.now()
  const result = await readSessionTail(logPath, {
    minWindowBytes: size,
    targetWindowBytes: size,
    maxWindowBytes: size,
    minMessages: 0,
  })
  const elapsed = Date.now() - started
  const cpu = process.cpuUsage(startedCpu)
  const cpuMs = (cpu.user + cpu.system) / 1000
  assert.equal(result.unavailable, true, '无法建立到文件尾的完整帧链时必须明确 unavailable')
  // 线性定位的判据用 CPU 时间（不受高负载调度延迟影响），墙钟上限只防挂死。
  assert.ok(cpuMs < 1500 && elapsed < 5000, `尾窗定位耗时 CPU ${cpuMs.toFixed(0)}ms / 墙钟 ${elapsed}ms，疑似 O(n²) 扫描`)
})

test('④ 回收站根是 symlink：delete/restore/purge 均 409 拒绝且不跟随写外部目录', async () => {
  const outside = path.join(HOME, 'outside-trash')
  fs.mkdirSync(outside, { recursive: true })
  fs.mkdirSync(path.join(HOME, 'trash'), { recursive: true })
  fs.symlinkSync(outside, trashRoot(), 'dir')

  const id = sid(4)
  const { dir, logPath } = seedLog(id, [userEvent(0, 'secret')], 'proj-extreme-sym')
  const originalBytes = fs.readFileSync(logPath)

  await assert.rejects(
    () => deleteSessionToTrash(ctx, id, id, { skipTitleCheck: true }),
    err => err && err.status === 409,
    '回收站根为 symlink 时删除必须 409',
  )
  assert.deepEqual(fs.readdirSync(outside), [], '不得把条目写进 symlink 指向的外部目录')
  assert.equal(fs.existsSync(dir), true, '会话目录必须留在原处')
  assert.deepEqual(fs.readFileSync(logPath), originalBytes, '日志字节不得改动')

  // 即使外部目录里已存在一个看似合法的条目，读/恢复/清理也不得经 symlink 操作它。
  const trashId = `${BASE}-deadbeef`
  const entry = path.join(outside, trashId)
  const payloadDir = path.join(entry, 'data', 'proj-extreme-sym', id)
  fs.mkdirSync(payloadDir, { recursive: true })
  fs.copyFileSync(logPath, path.join(payloadDir, 'session.v4.jsonl.zstd'))
  fs.writeFileSync(
    path.join(entry, 'manifest.json'),
    JSON.stringify({
      version: 1,
      trashId,
      sessionId: id,
      state: 'trashed',
      deletedAt: BASE,
      expiresAt: BASE + 1000,
      dirs: [{ rel: path.join('proj-extreme-sym', id) }],
    }),
  )
  await assert.rejects(() => restoreTrash(ctx, trashId), err => err && err.status === 409, 'restore 不得跟随 symlink 回收站根')
  await assert.rejects(() => purgeTrash(ctx, trashId), err => err && err.status === 409, 'purge 不得跟随 symlink 回收站根')
  await assert.rejects(() => listTrash(ctx), err => err && err.status === 409, 'listTrash 不得跟随 symlink 回收站根')
  assert.equal(fs.existsSync(entry), true, '外部条目不得被删除')
  assert.equal(fs.existsSync(path.join(payloadDir, 'session.v4.jsonl.zstd')), true, '外部载荷不得被移动/删除')
})
