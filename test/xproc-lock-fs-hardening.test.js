/**
 * xproc-lock 文件系统加固（0.80.9 §7 残余）：锁/声明权限、O_NOFOLLOW、有界读、
 * 仅对真实普通文件释放/回收，以及写路径权限错误仍映射 403。
 *
 * 临时目录统一用 `/tmp/iso-xh10-*`，测试结束递归清理。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const HOME = fs.mkdtempSync('/tmp/iso-xh10-lock-home-')
process.env.DSH_HOME = HOME
const TMP_DIRS = [HOME]
after(() => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* already gone */ }
  }
})

const {
  withXprocLock,
  xprocLockPathOf,
  PARTIAL_LOCK_GRACE_MS,
} = await import('../src/xproc-lock.js')
const { encodeSessionFile } = await import('../src/session-file.js')
const { apply } = await import('../src/index.js')

const SID = 'session-60000000-9999-4aaa-8bbb-000000000001'
const SESSION_CWD = '/workspace/xproc-hardening'

function tempDir(prefix = 'dir-') {
  const dir = fs.mkdtempSync('/tmp/iso-xh10-' + prefix)
  TMP_DIRS.push(dir)
  return dir
}

function modeOf(p) {
  return fs.statSync(p).mode & 0o777
}

function lockRecord(overrides = {}) {
  return { v: 1, pid: process.pid, host: os.hostname(), startedAt: Date.now(), token: 'a1b2c3d4', ...overrides }
}

function writeLockFile(p, record) {
  fs.writeFileSync(p, JSON.stringify(record))
}

function exitedChildPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    const pid = child.pid
    child.on('error', reject)
    child.on('close', () => resolve(pid))
  })
}

function withUmask(mask, fn) {
  const previous = process.umask(mask)
  try {
    const out = fn()
    if (out && typeof out.then === 'function') {
      return out.finally(() => process.umask(previous))
    }
    process.umask(previous)
    return out
  } catch (error) {
    process.umask(previous)
    throw error
  }
}

// ---------------------------------------------------------------------------
// 权限：锁文件、.steal 声明、.dead-* 回收文件都必须是 0600
// ---------------------------------------------------------------------------

test('锁文件权限：umask 000 下仍为 0600（fchmod 不受 umask 影响）', async () => {
  const dir = tempDir('mode-')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const lockPath = xprocLockPathOf(logPath)
  let mode = null
  await withUmask(0o000, async () => {
    await withXprocLock(logPath, async () => {
      mode = modeOf(lockPath)
    })
  })
  assert.equal(mode, 0o600, `锁文件必须 0600（实际 ${mode === null ? 'null' : mode.toString(8)}）`)
  assert.equal(fs.existsSync(lockPath), false)
})

test('抢占声明 .steal 权限：创建时为 0600', async () => {
  const dir = tempDir('steal-mode-')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const lockPath = xprocLockPathOf(logPath)
  const claimPath = lockPath + '.steal'
  const dead = await exitedChildPid()
  writeLockFile(lockPath, lockRecord({ pid: dead, startedAt: Date.now() }))

  const observed = []
  const realUnlink = fs.unlinkSync
  fs.unlinkSync = function patched(target, ...rest) {
    if (String(target) === claimPath && fs.existsSync(claimPath)) {
      observed.push(modeOf(claimPath))
    }
    return realUnlink.call(this, target, ...rest)
  }
  try {
    const value = await withUmask(0o000, () => withXprocLock(logPath, async () => 'stolen'))
    assert.equal(value, 'stolen')
  } finally {
    fs.unlinkSync = realUnlink
  }
  assert.ok(observed.length >= 1, '必须观察到创建后又释放的 .steal 声明')
  assert.deepEqual(observed, observed.map(() => 0o600), `.steal 必须 0600（实际 ${observed.map(m => m.toString(8)).join(',')}）`)
  assert.equal(fs.existsSync(lockPath), false)
  assert.equal(fs.existsSync(claimPath), false)
  assert.equal(fs.readdirSync(dir).filter(name => name.includes('.dead-')).length, 0)
})

test('死亡抢占声明回收：.dead-* 回收文件权限收紧到 0600 且只删真实普通文件', async () => {
  const dir = tempDir('dead-mode-')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const lockPath = xprocLockPathOf(logPath)
  const claimPath = lockPath + '.steal'
  const dead = await exitedChildPid()
  writeLockFile(lockPath, lockRecord({ pid: dead, startedAt: Date.now() }))
  writeLockFile(claimPath, lockRecord({ pid: dead, token: 'deadc1a1' }))
  fs.chmodSync(claimPath, 0o644)

  const observed = []
  const realUnlink = fs.unlinkSync
  fs.unlinkSync = function patched(target, ...rest) {
    const text = String(target)
    if (text.includes('.dead-') && fs.existsSync(text)) {
      observed.push({ mode: modeOf(text), regular: fs.lstatSync(text).isFile() && !fs.lstatSync(text).isSymbolicLink() })
    }
    return realUnlink.call(this, target, ...rest)
  }
  try {
    const value = await withUmask(0o000, () => withXprocLock(logPath, async () => 'reclaimed'))
    assert.equal(value, 'reclaimed')
  } finally {
    fs.unlinkSync = realUnlink
  }
  assert.equal(observed.length, 1, '应回收一次死亡声明')
  assert.equal(observed[0].regular, true)
  assert.equal(observed[0].mode, 0o600, `.dead-* 必须 0600（实际 ${observed[0].mode.toString(8)}）`)
  assert.equal(fs.existsSync(lockPath), false)
  assert.equal(fs.existsSync(claimPath), false)
  assert.equal(fs.readdirSync(dir).filter(name => name.includes('.dead-')).length, 0)
})

// ---------------------------------------------------------------------------
// symlink：锁文件与 .steal 都不能被跟随/删除/改写
// ---------------------------------------------------------------------------

test('symlink 锁文件：不跟随、不删除 symlink 或目标，按锁忙 fail-closed', async () => {
  const dir = tempDir('symlock-')
  const victimDir = tempDir('victim-')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const lockPath = xprocLockPathOf(logPath)
  const victim = path.join(victimDir, 'victim.json')
  const dead = await exitedChildPid()
  const victimText = JSON.stringify(lockRecord({ pid: dead, token: 'badbadba' }))
  fs.writeFileSync(victim, victimText)
  fs.symlinkSync(victim, lockPath)

  let ran = false
  await assert.rejects(
    () => withXprocLock(logPath, async () => { ran = true; return 'must-not-run' }),
    error => {
      assert.equal(error.status, 409)
      assert.equal(error.code, 'XPROC_LOCK_BUSY', 'symlink 锁必须 fail-closed（不能当陈旧锁抢走）')
      return true
    },
  )
  assert.equal(ran, false, '任务绝不能执行')
  assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), true, 'symlink 本身不得被删除或替换')
  assert.equal(fs.readlinkSync(lockPath), victim)
  assert.equal(fs.readFileSync(victim, 'utf8'), victimText, 'symlink 目标文件不得被改写或删除')
  assert.equal(modeOf(victim), 0o644, '不得对目标执行 chmod')
})

test('symlink 抢占声明 .steal：不跟随、不重命名、不删除，陈旧锁保持原样', async () => {
  const dir = tempDir('symsteal-')
  const victimDir = tempDir('victim-steal-')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const lockPath = xprocLockPathOf(logPath)
  const claimPath = lockPath + '.steal'
  const victim = path.join(victimDir, 'victim-claim.json')
  const dead = await exitedChildPid()
  const lockText = JSON.stringify(lockRecord({ pid: dead, startedAt: Date.now(), token: 'a1b2c3d4' }))
  const victimText = JSON.stringify(lockRecord({ pid: dead, token: 'deadc1a1' }))
  fs.writeFileSync(lockPath, lockText)
  fs.writeFileSync(victim, victimText)
  fs.symlinkSync(victim, claimPath)

  let ran = false
  await assert.rejects(
    () => withXprocLock(logPath, async () => { ran = true; return 'must-not-run' }),
    error => {
      assert.equal(error.code, 'XPROC_LOCK_BUSY')
      return true
    },
  )
  assert.equal(ran, false)
  assert.equal(fs.lstatSync(claimPath).isSymbolicLink(), true, '.steal symlink 不得被移走/删除')
  assert.equal(fs.readlinkSync(claimPath), victim)
  assert.equal(fs.readFileSync(victim, 'utf8'), victimText)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), lockText, '陈旧锁不得被删除或改写')
  assert.equal(fs.readdirSync(dir).filter(name => name.includes('.dead-')).length, 0)
})

// ---------------------------------------------------------------------------
// 超长锁内容：fstat 有界读（按不可读锁宽限），之后仍可回收
// ---------------------------------------------------------------------------

test('超长锁文件：有界读取不当成合法死进程锁，宽限后可按陈旧锁回收', async () => {
  const dir = tempDir('oversize-')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const lockPath = xprocLockPathOf(logPath)
  const dead = await exitedChildPid()
  // 合法锁 JSON 前缀 + 64KB 尾部空白：无限读旧实现会 JSON.parse 成死进程锁并立即抢占。
  const oversized = JSON.stringify(lockRecord({ pid: dead, startedAt: Date.now(), token: 'a1b2c3d4' })) + ' '.repeat(64 * 1024)
  const originalStat = (() => {
    fs.writeFileSync(lockPath, oversized)
    return fs.statSync(lockPath)
  })()
  assert.ok(originalStat.size > 65536)

  await assert.rejects(
    () => withXprocLock(logPath, async () => 'must-not-run'),
    error => {
      assert.equal(error.status, 409)
      assert.equal(error.code, 'XPROC_LOCK_BUSY', '超长新鲜锁应按不可读锁宽限处理，不能立即抢占')
      return true
    },
  )
  assert.equal(fs.existsSync(lockPath), true, '宽限内不得删除超长锁')
  assert.equal(fs.statSync(lockPath).size, oversized.length)

  const old = new Date(Date.now() - PARTIAL_LOCK_GRACE_MS - 5_000)
  fs.utimesSync(lockPath, old, old)
  const value = await withXprocLock(logPath, async () => 'after-grace')
  assert.equal(value, 'after-grace', '超长锁过了宽限仍必须可回收，不能永久卡死')
  assert.equal(fs.existsSync(lockPath), false)
})

// ---------------------------------------------------------------------------
// 释放失败 / 路径健壮性
// ---------------------------------------------------------------------------

test('释放失败只 warn 不覆盖任务结果，锁文件残留待租约回收', async () => {
  const dir = tempDir('release-fail-')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const lockPath = xprocLockPathOf(logPath)
  const warnings = []
  const originalWarn = console.warn
  const realUnlink = fs.unlinkSync
  fs.unlinkSync = function patched(target, ...rest) {
    if (String(target) === lockPath) {
      const error = new Error('simulated EIO on unlink')
      error.code = 'EIO'
      throw error
    }
    return realUnlink.call(this, target, ...rest)
  }
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    const value = await withXprocLock(logPath, async () => 'task-ok')
    assert.equal(value, 'task-ok', '释放失败不得覆盖已成功的任务结果')
  } finally {
    console.warn = originalWarn
    fs.unlinkSync = realUnlink
  }
  assert.equal(fs.existsSync(lockPath), true, '释放失败时锁文件按设计保留，等待租约回收')
  assert.ok(warnings.some(text => text.includes('could not release')), `必须留下 warn（实际：${JSON.stringify(warnings)}）`)
  fs.unlinkSync(lockPath)
})

test('路径健壮性：日志目录缺失 → ENOENT，路径超长 → ENAMETOOLONG，不静默成功', async () => {
  const dir = tempDir('paths-')
  const missingLog = path.join(dir, 'not-created', 'session.v4.jsonl.zstd')
  await assert.rejects(
    () => withXprocLock(missingLog, async () => 'must-not-run'),
    error => {
      assert.equal(error.code, 'ENOENT')
      return true
    },
  )
  const longLog = path.join(dir, 'a'.repeat(300), 'session.v4.jsonl.zstd')
  await assert.rejects(
    () => withXprocLock(longLog, async () => 'must-not-run'),
    error => {
      assert.ok(error.code === 'ENAMETOOLONG' || error.code === 'ENOENT', `应为路径错误，实际 ${error.code}`)
      return true
    },
  )
})

// ---------------------------------------------------------------------------
// 写路径交互：HTTP 在只读日志目录仍映射 403（不能落 500 / 误报 409）
// ---------------------------------------------------------------------------

function bootRoutes() {
  const routes = new Map()
  const host = { register: spec => (routes.set(spec.path, spec.handler), () => {}) }
  const services = { webServer: host, connection: { requestRejection: () => false } }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: name => services[name],
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  }
  const { log, warn } = console
  console.log = () => {}
  console.warn = () => {}
  try { apply(ctx) } finally { console.log = log; console.warn = warn }
  return routes
}

async function callPost(routes, url, body) {
  const payload = JSON.stringify(body)
  const req = {
    method: 'POST',
    url,
    headers: { host: '127.0.0.1:3099', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(payload) },
  }
  const res = {
    status: null,
    headers: null,
    text: '',
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers || {} },
    end(text) {
      this.text = text === undefined ? '' : String(text)
      this.body = text === undefined ? null : JSON.parse(this.text)
    },
  }
  const handler = routes.get(url)
  assert.ok(handler, '路由未注册: ' + url)
  await handler(req, res)
  return res
}

test('只读日志目录 + 陈旧锁：写路由返回 403 权限错误（不是 500/锁忙 409）', async t => {
  if (process.getuid && process.getuid() === 0) return t.skip('root 不受目录权限限制')
  const routes = bootRoutes()
  const dir = path.join(HOME, 'sessions', 'proj-hardening', SID)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const events = [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 2, time: 1002, data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 3, time: 1003, data: { turn: 1, step: 1, stream: [], message: { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'a' }] } }, surfaceOp: 'append' },
    { type: 'step/end', seq: 4, time: 1004, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: 1005, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  fs.writeFileSync(logPath, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: SESSION_CWD, delegationDepth: 0 }, events))
  const lockPath = xprocLockPathOf(logPath)
  const dead = await exitedChildPid()
  writeLockFile(lockPath, lockRecord({ pid: dead, startedAt: Date.now() - 60_000, token: 'deadbeef' }))
  fs.chmodSync(dir, 0o500)
  try {
    const res = await callPost(routes, '/api/message-ops/revert', { sessionId: SID, seq: 3 })
    assert.equal(res.status, 403, `应为 403，实际 ${res.status}: ${res.text}`)
    assert.match(res.body.error, /permission denied/i)
    assert.equal(fs.existsSync(lockPath), true, '抢占失败后陈旧锁仍在')
  } finally {
    fs.chmodSync(dir, 0o700)
  }
})
