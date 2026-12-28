/**
 * 0.80.11 xproc-lock 残余：创建失败清理（write/fsync/fchmod/open）、fd 归属与父目录
 * symlink 下的 `.steal` / `.dead-*` 处理。
 *
 * 创建者在 `open(O_CREAT|O_EXCL|O_NOFOLLOW)` 成功后若 write/fsync/fchmod 失败，必须
 * 关闭 fd 并立即删除自己刚建出的半成品锁：否则完整 JSON 已被写入，另一个宿主进程
 * 会把它当成本进程存活持有的锁，阻塞到 5min 硬上限。清理只能删 dev/ino 匹配的
 * 普通文件（不跟随 symlink、不误删别人的锁）。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const TMP_DIRS = []
after(() => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* already gone */ }
  }
})

const {
  withXprocLock,
  xprocLockPathOf,
} = await import('../src/xproc-lock.js')

function tempDir(prefix = 'dir-') {
  const dir = fs.mkdtempSync('/tmp/iso-se11-xproc-' + prefix)
  TMP_DIRS.push(dir)
  return dir
}

function logPathIn(dir) {
  return path.join(dir, 'session.v4.jsonl.zstd')
}

function lockRecord(overrides = {}) {
  return { v: 1, pid: process.pid, host: os.hostname(), startedAt: Date.now(), token: 'a1b2c3d4', ...overrides }
}

function writeLockFile(p, record) {
  fs.writeFileSync(p, JSON.stringify(record))
}

const code = (c, msg = c) => Object.assign(new Error(msg), { code: c })

function exitedChildPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    const pid = child.pid
    child.on('error', reject)
    child.on('close', () => resolve(pid))
  })
}

function openFdCount() {
  try { return fs.readdirSync('/proc/self/fd').length } catch { return null }
}

function withPatchedFs(method, wrapper, fn) {
  const original = fs[method]
  fs[method] = wrapper(original)
  return Promise.resolve()
    .then(fn)
    .finally(() => { fs[method] = original })
}

test('fsync 失败：传播 EIO、立即清理半成品锁、关闭 fd，后续获取可用', async () => {
  const dir = tempDir('fsync-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const fdBefore = openFdCount()
  let calls = 0
  let error = null
  let ran = false
  await withPatchedFs('fsyncSync', original => function patched(fd) {
    calls += 1
    if (calls === 1) throw code('EIO', 'simulated fsync failure')
    return original.call(this, fd)
  }, async () => {
    try {
      await withXprocLock(logPath, async () => { ran = true; return 'must-not-run' })
    } catch (err) {
      error = err
    }
  })
  assert.equal(calls, 1, '必须命中锁创建时的 fsync')
  assert.equal(ran, false, 'fsync 失败不得执行临界区')
  assert.equal(error?.code, 'EIO', '原始失败必须原样传播')
  assert.equal(fs.existsSync(lockPath), false, 'fsync 失败后必须立即清理锁文件，不能留下被误判为存活持有者的锁')
  if (fdBefore !== null) assert.ok(openFdCount() <= fdBefore, '失败路径不得泄漏 fd')
  const value = await withXprocLock(logPath, async () => 'ok')
  assert.equal(value, 'ok', '清理后后续获取必须立即可用')
  assert.equal(fs.existsSync(lockPath), false)
})

test('write 失败：清理半成品锁并关闭 fd，不阻塞后续获取', async () => {
  const dir = tempDir('write-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const fdBefore = openFdCount()
  let calls = 0
  let error = null
  await withPatchedFs('writeSync', original => function patched(fd, ...rest) {
    calls += 1
    if (calls === 1) throw code('EIO', 'simulated write failure')
    return original.call(this, fd, ...rest)
  }, async () => {
    try {
      await withXprocLock(logPath, async () => 'must-not-run')
    } catch (err) {
      error = err
    }
  })
  assert.equal(calls, 1)
  assert.equal(error?.code, 'EIO')
  assert.equal(fs.existsSync(lockPath), false, 'write 失败后不得留下空/半写锁')
  if (fdBefore !== null) assert.ok(openFdCount() <= fdBefore, '失败路径不得泄漏 fd')
  assert.equal(await withXprocLock(logPath, async () => 'ok'), 'ok')
})

test('fchmod 失败：清理刚创建的空锁并关闭 fd', async () => {
  const dir = tempDir('fchmod-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const fdBefore = openFdCount()
  let calls = 0
  let error = null
  await withPatchedFs('fchmodSync', original => function patched(fd, mode) {
    calls += 1
    if (calls === 1) throw code('EPERM', 'simulated fchmod failure')
    return original.call(this, fd, mode)
  }, async () => {
    try {
      await withXprocLock(logPath, async () => 'must-not-run')
    } catch (err) {
      error = err
    }
  })
  assert.equal(calls, 1)
  assert.equal(error?.code, 'EPERM')
  assert.equal(fs.existsSync(lockPath), false, 'fchmod 失败后不得留下空锁文件')
  if (fdBefore !== null) assert.ok(openFdCount() <= fdBefore, '失败路径不得泄漏 fd')
  assert.equal(await withXprocLock(logPath, async () => 'ok'), 'ok')
})

test('open 失败：不泄漏 fd，不创建锁文件（EMFILE 重复失败后 fd 数不增长）', async () => {
  const dir = tempDir('open-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const realOpen = fs.openSync
  const fdBefore = openFdCount()
  fs.openSync = function patched(target, ...rest) {
    if (String(target) === lockPath) throw code('EMFILE', 'simulated too many open files')
    return realOpen.call(this, target, ...rest)
  }
  try {
    for (let i = 0; i < 20; i += 1) {
      await assert.rejects(
        () => withXprocLock(logPath, async () => 'must-not-run'),
        error => {
          assert.equal(error?.code, 'EMFILE')
          return true
        },
      )
    }
  } finally {
    fs.openSync = realOpen
  }
  assert.equal(fs.existsSync(lockPath), false, 'open 失败不得留下锁文件')
  if (fdBefore !== null) assert.ok(openFdCount() <= fdBefore, 'open 失败不得泄漏 fd')
  assert.equal(await withXprocLock(logPath, async () => 'ok'), 'ok')
})

test('父目录 symlink：锁/抢占声明/.dead-* 回收落在真实目录；无关残留与 symlink 不被误删', async () => {
  const base = tempDir('parent-link-')
  const realDir = path.join(base, 'real')
  fs.mkdirSync(realDir)
  const linkPath = path.join(base, 'link')
  fs.symlinkSync(realDir, linkPath, 'dir')
  const realLog = path.join(realDir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(realLog, 'header')
  const linkLog = path.join(linkPath, 'session.v4.jsonl.zstd')
  const lockPath = xprocLockPathOf(linkLog)
  assert.equal(lockPath, xprocLockPathOf(realLog), '经 symlink 与真实路径必须派生同一把锁')
  assert.equal(path.dirname(lockPath), fs.realpathSync(realDir), '锁必须落在真实目录而非 symlink 路径')
  const missingViaLink = path.join(linkPath, 'missing.v4.jsonl.zstd')
  assert.equal(path.dirname(xprocLockPathOf(missingViaLink)), fs.realpathSync(realDir), '日志尚不存在时也解析父目录 realpath')

  const dead = await exitedChildPid()
  writeLockFile(lockPath, lockRecord({ pid: dead, startedAt: Date.now() - 60_000 }))
  const claimPath = lockPath + '.steal'
  writeLockFile(claimPath, lockRecord({ pid: dead, token: 'deadc1a1' }))
  const orphanDead = lockPath + '.dead-orphan'
  writeLockFile(orphanDead, lockRecord({ pid: dead, token: '0rphan00' }))
  const victimDir = tempDir('victim-dead-')
  const victim = path.join(victimDir, 'victim.json')
  const victimText = JSON.stringify(lockRecord({ token: 'badbadba' }))
  fs.writeFileSync(victim, victimText)
  const deadSymlink = lockPath + '.dead-link'
  fs.symlinkSync(victim, deadSymlink)

  let seen = null
  const value = await withXprocLock(linkLog, async () => {
    seen = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    return 'acquired'
  })
  assert.equal(value, 'acquired')
  assert.equal(seen.pid, process.pid)
  assert.equal(fs.existsSync(lockPath), false, '释放后锁必须删除')
  assert.equal(fs.existsSync(claimPath), false, '.steal 声明必须回收')
  assert.equal(fs.existsSync(orphanDead), true, '无关 .dead-* 残留不扫描/不误删')
  assert.equal(fs.lstatSync(deadSymlink).isSymbolicLink(), true, '.dead-* symlink 不被跟随/删除')
  assert.equal(fs.readFileSync(victim, 'utf8'), victimText, '.dead-* symlink 目标不得被改动')
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, '父目录 symlink 保持原样')
  assert.deepEqual(fs.readlinkSync(linkPath), realDir)
  const leftovers = fs.readdirSync(realDir).filter(name => name.includes('.dead-') && name !== path.basename(orphanDead) && name !== path.basename(deadSymlink))
  assert.deepEqual(leftovers, [], '本次抢占不得留下新的 .dead-* 残留')
})

test('父目录 symlink + symlink 锁：不跟随/不删除，按锁忙 fail-closed，不创建声明', async () => {
  const base = tempDir('parent-link-lock-')
  const realDir = path.join(base, 'real')
  fs.mkdirSync(realDir)
  const linkPath = path.join(base, 'link')
  fs.symlinkSync(realDir, linkPath, 'dir')
  const linkLog = path.join(linkPath, 'session.v4.jsonl.zstd')
  const lockPath = xprocLockPathOf(linkLog)
  const victimDir = tempDir('victim-link-')
  const victim = path.join(victimDir, 'victim.json')
  const dead = await exitedChildPid()
  const victimText = JSON.stringify(lockRecord({ pid: dead, token: 'badbadba' }))
  fs.writeFileSync(victim, victimText)
  fs.symlinkSync(victim, lockPath)

  let ran = false
  await assert.rejects(
    () => withXprocLock(linkLog, async () => { ran = true; return 'must-not-run' }),
    error => {
      assert.equal(error.status, 409)
      assert.equal(error.code, 'XPROC_LOCK_BUSY')
      return true
    },
  )
  assert.equal(ran, false)
  assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), true, 'symlink 锁不得被删除/替换')
  assert.equal(fs.readFileSync(victim, 'utf8'), victimText, 'symlink 目标不得被改写')
  assert.equal(fs.existsSync(lockPath + '.steal'), false, '不得为 symlink 锁创建抢占声明')
  assert.deepEqual(fs.readdirSync(realDir).filter(name => name.includes('.dead-')), [], '不得创建 .dead-* 残留')
})
