/**
 * 跨进程写互斥的**对抗性回归**（0.60.0 边界审计）—— 全部真执行。
 *
 * 与 `test/xproc-lock.test.js`（正常路径 + 少数异常）互补：本文件只钉「打穿边界后
 * 实测到的真问题」及其修复，每个用例对应一次探针复现：
 *  1. 慢写超过 30s 租约：同机**真实存活**的持有者不得被抢（否则两进程同时进临界区）；
 *  2. pid 复用：`procStart`（启动 ticks）不一致 → 立即回收，墙钟回拨/未来 startedAt 同理；
 *  3. 真持有者超过 5min 硬上限才回收；自家释放残留立即回收；
 *  4. 临界区自检 `guard.assertOwned`：锁被抢走时 409 `XPROC_LOCK_LOST`，零字节写；
 *  5. 日志文件本身是软链：锁必须落在目标文件旁，不能分裂成两把；
 *  6. 只读目录 + 陈旧锁：权限错误必须可操作（EACCES/403），不能误报「锁忙 409」；
 *  7. 413 / seq 密度闸 / 语义失败 / 锁忙路径的锁释放与残留；
 *  8. 抢占竞态 20 轮 + 抢占后原持有者释放不误删。
 *
 * 依赖 `/proc` 的身份判定用例在非 Linux 上 skip（macOS/Windows 退回时间租约，属
 * 已声明的限制，不是实现缺陷）。
 */
import test, { after } from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'

const HOME = makeTempDir('mops-xproc-adversarial-')
process.env.DSH_HOME = HOME

const {
  withXprocLock,
  xprocLockPathOf,
  xprocLockObservability,
  resetXprocLockObservability,
  DEFAULT_XPROC_LOCK_STALE_MS,
  DEFAULT_XPROC_LOCK_LIVE_HOLDER_MAX_AGE_MS,
  setXprocLockStaleMsForTests,
  resetXprocLockStaleMsForTests,
  setXprocLockLiveHolderMaxAgeMsForTests,
  resetXprocLockLiveHolderMaxAgeMsForTests,
} = await import('../src/xproc-lock.js')
const { findSessionDirs, encodeSessionFile } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')

const HOST = os.hostname()
const XPROC_LOCK_MODULE = new URL('../src/xproc-lock.js', import.meta.url).href
const HAS_PROC = fs.existsSync('/proc/self/stat')

const LIVE_CHILDREN = new Set()
const TMP_DIRS = [HOME]
after(() => {
  for (const child of LIVE_CHILDREN) {
    try { child.kill('SIGKILL') } catch { /* 已退出 */ }
  }
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true })
  resetXprocLockStaleMsForTests()
  resetXprocLockLiveHolderMaxAgeMsForTests()
})

/** 独立临时目录（自动清理）。 */
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  TMP_DIRS.push(dir)
  return dir
}

function logPathIn(dir) {
  return path.join(dir, 'session.v4.jsonl.zstd')
}

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex')

/** 读进程启动 ticks（与实现同源，测试用来构造「真持有者」锁）。 */
function procStartTicks(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const cut = raw.lastIndexOf(')')
    const ticks = Number(raw.slice(cut + 2).split(' ')[19])
    return Number.isSafeInteger(ticks) && ticks > 0 ? ticks : null
  } catch {
    return null
  }
}

function exitedPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    child.on('error', reject)
    child.on('close', () => resolve(child.pid))
  })
}

/** 起一个活着的无关子进程（代表「同机另一个存活宿主进程」）。 */
function liveChildPid() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' })
  LIVE_CHILDREN.add(child)
  child.on('close', () => LIVE_CHILDREN.delete(child))
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('spawn', () => resolve(child.pid))
  })
}

function killLiveChild(pid) {
  for (const child of LIVE_CHILDREN) {
    if (child.pid === pid) {
      child.kill('SIGKILL')
      LIVE_CHILDREN.delete(child)
      return
    }
  }
}

function lockRecord(pid, overrides) {
  return { v: 1, pid, host: HOST, startedAt: Date.now(), token: 'a1b2c3d4', ...overrides }
}

function writeLockFile(lockPath, record) {
  fs.writeFileSync(lockPath, JSON.stringify(record))
}

function readLockFile(lockPath) {
  return JSON.parse(fs.readFileSync(lockPath, 'utf8'))
}

/** 直接获取一次；返回 ok 或错误码（不写任务内容）。 */
async function acquire(logPath, taskMs = 0) {
  try {
    const value = await withXprocLock(logPath, async () => {
      if (taskMs > 0) await new Promise(resolve => setTimeout(resolve, taskMs))
      return 'accepted'
    })
    return { ok: true, value }
  } catch (error) {
    return { ok: false, status: error && error.status, code: error && error.code, errno: error && error.errno, message: error && error.message }
  }
}

// ---------------------------------------------------------------------------
// 子进程夹具：持锁 + 起跑栅栏
// ---------------------------------------------------------------------------
const CHILD_HELPER = path.join(HOME, 'adversarial-child.mjs')
fs.writeFileSync(
  CHILD_HELPER,
  `import fs from 'node:fs'
const [, , logPath, holdMsRaw, barrierFile, releaseFile] = process.argv
const mod = await import(process.env.XPROC_LOCK_MODULE)
if (barrierFile) {
  // 起跑栅栏：两边都就绪后由父进程放行，避免「子进程冷启动时间差」把并发变成顺序。
  process.stdout.write('READY\\n')
  const deadline = Date.now() + 15_000
  while (!fs.existsSync(barrierFile)) {
    if (Date.now() > deadline) {
      process.stdout.write('RESULT ' + JSON.stringify({ ok: false, code: 'BARRIER_TIMEOUT' }) + '\\n')
      process.exit(3)
    }
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}
try {
  const value = await mod.withXprocLock(logPath, async () => {
    process.stdout.write('INSIDE\\n')
    if (releaseFile) {
      // 持锁到父进程显式放行（替换锁 / 等另一进程收到锁忙之后再释放），不赌固定睡眠。
      const deadline = Date.now() + 30_000
      while (!fs.existsSync(releaseFile)) {
        if (Date.now() > deadline) {
          process.stdout.write('RESULT ' + JSON.stringify({ ok: false, code: 'RELEASE_TIMEOUT' }) + '\\n')
          process.exit(4)
        }
        await new Promise(resolve => setTimeout(resolve, 2))
      }
    } else {
      await new Promise(resolve => setTimeout(resolve, Number(holdMsRaw)))
    }
    process.stdout.write('OUTSIDE\\n')
    return 'done'
  })
  process.stdout.write('RESULT ' + JSON.stringify({ ok: true, value }) + '\\n')
} catch (error) {
  process.stdout.write('RESULT ' + JSON.stringify({ ok: false, status: error && error.status, code: error && error.code }) + '\\n')
}
`,
)

/** 起一个持锁子进程；`barrier` 为真时等待起跑栅栏。 */
function spawnHolder(logPath, { holdMs = 500, barrier = null, release = null } = {}) {
  const child = spawn(process.execPath, [CHILD_HELPER, logPath, String(holdMs), barrier || '', release || ''], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XPROC_LOCK_MODULE },
  })
  const state = { child, out: '', err: '', ready: false, inside: false, done: null }
  child.stdout.on('data', chunk => {
    state.out += chunk
    if (state.out.includes('READY')) state.ready = true
    if (state.out.includes('INSIDE')) state.inside = true
    const line = state.out.split('\n').find(text => text.startsWith('RESULT '))
    if (line !== undefined) state.done = JSON.parse(line.slice('RESULT '.length))
  })
  child.stderr.on('data', chunk => { state.err += chunk })
  state.exit = new Promise(resolve => child.on('close', code => resolve({ code, out: state.out, err: state.err, done: state.done })))
  state.waitInside = async (timeoutMs = 10_000) => {
    const t0 = Date.now()
    while (!state.inside) {
      if (Date.now() - t0 > timeoutMs) throw new Error('子进程未进临界区：' + state.out + state.err)
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  state.waitReady = async (timeoutMs = 10_000) => {
    const t0 = Date.now()
    while (!state.ready) {
      if (Date.now() - t0 > timeoutMs) throw new Error('子进程未就绪：' + state.out + state.err)
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  return state
}

// ===========================================================================
// 1. 崩溃残留：同机 SIGKILL → 毫秒级回收（不依赖 30s 租约）
// ===========================================================================
test('SIGKILL 残留：同机死 pid 的锁在毫秒级被回收，无需等 30s 租约', async () => {
  const dir = tempDir('mops-xproc-adv-sigkill-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const holder = spawnHolder(logPath, { holdMs: 60_000 })
  await holder.waitInside()
  assert.ok(fs.existsSync(lockPath), '持锁期间锁文件必须存在')
  const before = readLockFile(lockPath)
  holder.child.kill('SIGKILL')
  await holder.exit
  assert.equal(fs.existsSync(lockPath), true, 'SIGKILL 后锁文件应残留（finally 不会执行）')
  assert.equal(typesafeDead(before.pid), true, '崩溃进程 pid 必须已死')
  const startedAt = Date.now()
  const recovered = await acquire(logPath)
  assert.equal(recovered.ok, true)
  const windowMs = Date.now() - startedAt
  assert.ok(windowMs < 2_000, `同机崩溃恢复窗口必须远小于 30s 租约（实测 ${windowMs}ms）`)
  assert.equal(fs.existsSync(lockPath), false)
  assert.equal(fs.readdirSync(dir).filter(name => name.includes('.stale-')).length, 0)
})

function typesafeDead(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error && error.code === 'ESRCH'
  }
}

// ===========================================================================
// 2. 租约窗口：跨机残留 = staleMs（测试钩子调到 300ms，实测真等待）
// ===========================================================================
test('跨机残留：不可写窗口 = staleMs（钩子 300ms 实测），到期后可抢占', async () => {
  setXprocLockStaleMsForTests(300)
  try {
    const dir = tempDir('mops-xproc-adv-lease-')
    const logPath = logPathIn(dir)
    const lockPath = xprocLockPathOf(logPath)
    const dead = await exitedPid()
    writeLockFile(lockPath, lockRecord(dead, { host: 'foreign-host-adversarial', startedAt: Date.now() }))
    const first = await acquire(logPath)
    assert.equal(first.ok, false, '未到租约的跨机锁必须忙')
    assert.equal(first.code, 'XPROC_LOCK_BUSY')
    const startedAt = Date.now()
    let ok = null
    while (Date.now() - startedAt < 2_000) {
      await new Promise(resolve => setTimeout(resolve, 25))
      const attempt = await acquire(logPath)
      if (attempt.ok) { ok = attempt; break }
    }
    assert.ok(ok !== null, '租约到期后必须能抢占')
    const waited = Date.now() - startedAt
    assert.ok(waited >= 250 && waited < 1_800, `实测等待 ${waited}ms 应≈租约 300ms`)
    assert.equal(fs.existsSync(lockPath), false)
  } finally {
    resetXprocLockStaleMsForTests()
  }
})

// ===========================================================================
// 3. 慢写保护：同机真实存活持有者即使超过 30s 租约也不得被抢
// ===========================================================================
test('慢写保护：同机真实存活持有者超过 30s 租约仍忙（不双持），进程死后再自动回收', async t => {
  if (!HAS_PROC) return t.skip('非 Linux：procStart 身份不可用，退回时间租约')
  const dir = tempDir('mops-xproc-adv-slowwrite-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const pid = await liveChildPid()
  const ticks = procStartTicks(pid)
  assert.ok(ticks !== null, '必须能读到存活子进程的启动 ticks')
  writeLockFile(lockPath, lockRecord(pid, {
    startedAt: Date.now() - DEFAULT_XPROC_LOCK_STALE_MS - 5_000,
    procStart: ticks,
    token: 'deadf00d',
  }))
  const busy = await acquire(logPath)
  assert.equal(busy.ok, false, '真持有者超过 30s 租约也不能被抢（慢写可到 27s 量级）')
  assert.equal(busy.code, 'XPROC_LOCK_BUSY')
  assert.equal(readLockFile(lockPath).token, 'deadf00d', '忙路径不得改动持有者的锁')
  // 持有者真的死掉 → 立即回收
  killLiveChild(pid)
  await waitDead(pid)
  const recovered = await acquire(logPath)
  assert.equal(recovered.ok, true, '持有者死后必须立即回收')
  assert.equal(fs.existsSync(lockPath), false)
})

async function waitDead(pid) {
  const t0 = Date.now()
  while (Date.now() - t0 < 5_000) {
    if (typesafeDead(pid)) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

// ===========================================================================
// 4. pid 复用 + 未来 startedAt：身份不一致 → 立即回收（墙钟回拨不再永久卡死）
// ===========================================================================
test('pid 复用：procStart 不一致 → 立即抢占（未来 startedAt 也一样，墙钟回拨不再卡死）', async t => {
  if (!HAS_PROC) return t.skip('非 Linux：procStart 身份不可用')
  const pid = await liveChildPid()
  const cases = [
    { name: 'normal', startedAt: Date.now() },
    { name: 'future-clock', startedAt: Date.now() + 3_600_000 },
  ]
  for (const c of cases) {
    const dir = tempDir('mops-xproc-adv-reuse-' + c.name + '-')
    const logPath = logPathIn(dir)
    const lockPath = xprocLockPathOf(logPath)
    // pid 活着，但启动 ticks 记录的是**别的**进程 → 说明 pid 已被回收复用。
    writeLockFile(lockPath, lockRecord(pid, { startedAt: c.startedAt, procStart: 1, token: 'beefbeef' }))
    const result = await acquire(logPath)
    assert.equal(result.ok, true, `${c.name}: pid 复用必须立即回收`)
    assert.equal(fs.existsSync(lockPath), false)
  }
  killLiveChild(pid)
})

// ===========================================================================
// 5. 真持有者 5min 硬上限 / 未来 startedAt 的诚实持有者仍忙
// ===========================================================================
test('硬上限：真持有者超过 5min 回收；未来 startedAt 的诚实持有者仍忙（不误抢）', async t => {
  if (!HAS_PROC) return t.skip('非 Linux：procStart 身份不可用')
  const pid = await liveChildPid()
  const ticks = procStartTicks(pid)
  const dir = tempDir('mops-xproc-adv-hardcap-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  writeLockFile(lockPath, lockRecord(pid, {
    startedAt: Date.now() - DEFAULT_XPROC_LOCK_LIVE_HOLDER_MAX_AGE_MS - 60_000,
    procStart: ticks,
  }))
  const stolen = await acquire(logPath)
  assert.equal(stolen.ok, true, '超过 5min 硬上限必须回收（挂死/释放失败不永久卡死）')
  assert.equal(fs.existsSync(lockPath), false)

  // 未来 startedAt + 真实存活的真持有者 = 诚实持有者（可能只是别的机器时钟/本机回拨），
  // 不能抢；ETA = startedAt + 硬上限 - now，仍会被硬上限兜底。
  writeLockFile(lockPath, lockRecord(pid, { startedAt: Date.now() + 3_600_000, procStart: ticks }))
  const busy = await acquire(logPath)
  assert.equal(busy.ok, false)
  assert.equal(busy.code, 'XPROC_LOCK_BUSY')
  killLiveChild(pid)
})

// ===========================================================================
// 6. 自家释放残留：pid 是本进程但此刻未持有 → 立即回收
// ===========================================================================
test('自家残留：本进程 pid 的锁（释放失败后）不被当成「仍在持锁」永久卡死', async () => {
  const dir = tempDir('mops-xproc-adv-selfleftover-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  writeLockFile(lockPath, lockRecord(process.pid, { startedAt: Date.now(), token: '0badcafe' }))
  const result = await acquire(logPath)
  assert.equal(result.ok, true, '本进程 pid 且未持有 → 必须当成自家残留立即回收')
  assert.equal(fs.existsSync(lockPath), false)
})

// ===========================================================================
// 7. guard.assertOwned：临界区内被抢走 → 409 XPROC_LOCK_LOST，不删对方的锁
// ===========================================================================
test('临界区自检：锁被抢走 → 409 XPROC_LOCK_LOST，且不删除抢占者的锁', async () => {
  const dir = tempDir('mops-xproc-adv-guard-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  let lost = null
  try {
    await withXprocLock(logPath, async guard => {
      assert.equal(typeof guard.assertOwned, 'function')
      guard.assertOwned() // 自己持有时必须通过
      // 模拟「另一个进程（时钟超前/硬上限）把锁抢走并写入自己的记录」
      writeLockFile(lockPath, lockRecord(process.pid, { token: '5b0b5b0b' }))
      try {
        guard.assertOwned()
      } catch (error) {
        lost = { status: error.status, code: error.code, message: error.message }
        throw error
      }
    })
  } catch (error) {
    assert.ok(lost !== null, '抛错必须来自 assertOwned 自检（实际：' + (error && error.message) + '）')
  } finally {
    console.warn = originalWarn
  }
  assert.equal(lost.status, 409)
  assert.equal(lost.code, 'XPROC_LOCK_LOST')
  assert.match(lost.message, /nothing was appended/)
  assert.equal(fs.existsSync(lockPath), true, '释放路径不得删除抢占者的锁')
  assert.equal(readLockFile(lockPath).token, '5b0b5b0b')
  assert.ok(warnings.some(text => text.includes('taken over')), '释放路径必须留下排障 warn')
  fs.unlinkSync(lockPath)
})

// ===========================================================================
// 8. 日志文件软链：锁落在目标旁，软链与真实路径不能双持
// ===========================================================================
test('日志文件是软链：锁派生到目标文件，经软链与真实路径不能同时持锁', async () => {
  const targetDir = tempDir('mops-xproc-adv-target-')
  const linkDir = tempDir('mops-xproc-adv-link-')
  const targetLog = path.join(targetDir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(targetLog, 'header')
  const fileLink = path.join(linkDir, 'session.v4.jsonl.zstd')
  fs.symlinkSync(targetLog, fileLink)
  const viaLink = xprocLockPathOf(fileLink)
  const viaTarget = xprocLockPathOf(targetLog)
  assert.equal(viaLink, viaTarget, '文件软链必须归一到目标日志的锁')
  assert.equal(viaLink, fs.realpathSync(targetLog) + '.mops-write.lock')
  const nested = await withXprocLock(fileLink, async () => {
    const second = await acquire(targetLog)
    return second
  })
  assert.equal(nested.ok, false, '同一个锁不得被同进程的另一种路径形态再次获取')
  assert.equal(nested.code, 'XPROC_LOCK_BUSY')
  assert.equal(fs.existsSync(path.join(linkDir, 'session.v4.jsonl.zstd.mops-write.lock')), false, '软链旁不得建锁')
  assert.equal(fs.existsSync(targetLog + '.mops-write.lock'), false, '释放后目标旁不得残留锁')
})

// ===========================================================================
// 9. 两种 sessionId 拼写 / DSH_HOME 软链 → 同一把锁
// ===========================================================================
test('两种 sessionId 拼写与 DSH_HOME 软链都落同一把锁', () => {
  const home = tempDir('mops-xproc-adv-ids-')
  const SID = '60000000-2222-4333-8444-000000000001'
  fs.mkdirSync(path.join(home, 'sessions', 'proj-a', 'session-' + SID), { recursive: true })
  fs.writeFileSync(path.join(home, 'sessions', 'proj-a', 'session-' + SID, 'session.v4.jsonl.zstd'), 'header')
  const homeLink = path.join(tempDir('mops-xproc-adv-idslink-'), 'home-link')
  fs.symlinkSync(home, homeLink, 'dir')
  process.env.DSH_HOME = home
  const withPrefix = findSessionDirs('session-' + SID)
  const bare = findSessionDirs(SID)
  assert.equal(withPrefix.length, 1)
  assert.deepEqual(withPrefix, bare, '两种拼写必须解析到同一目录/同一日志')
  const lockA = xprocLockPathOf(withPrefix[0].logPath)
  assert.equal(xprocLockPathOf(bare[0].logPath), lockA)
  process.env.DSH_HOME = homeLink
  const viaLinkHome = findSessionDirs(SID)
  assert.equal(viaLinkHome.length, 1)
  assert.equal(xprocLockPathOf(viaLinkHome[0].logPath), lockA, 'DSH_HOME 软链必须归一到同一把锁')
  process.env.DSH_HOME = HOME
})

// ===========================================================================
// 10. 只读目录：陈旧锁 → EACCES（可映射 403），新鲜真持有者 → 409
// ===========================================================================
test('只读目录 + 陈旧锁：错误必须是权限（EACCES），不能误报「锁忙 409」', async t => {
  if (process.getuid && process.getuid() === 0) return t.skip('root 不受目录权限限制')
  const dir = tempDir('mops-xproc-adv-ro-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const dead = await exitedPid()
  writeLockFile(lockPath, lockRecord(dead, { startedAt: Date.now() - DEFAULT_XPROC_LOCK_STALE_MS - 1_000 }))
  fs.chmodSync(dir, 0o500)
  try {
    const result = await acquire(logPath)
    assert.equal(result.ok, false)
    assert.equal(result.errno, -13, '必须是 EACCES（-13），而不是 409 锁忙')
    assert.notEqual(result.code, 'XPROC_LOCK_BUSY')
    assert.equal(fs.existsSync(lockPath), true, '抢占失败后陈旧锁仍在')
  } finally {
    fs.chmodSync(dir, 0o700)
  }
})

test('只读目录 + 新鲜真实持有者：仍是 409 锁忙（不尝试 rename）', async t => {
  if (process.getuid && process.getuid() === 0) return t.skip('root 不受目录权限限制')
  const dir = tempDir('mops-xproc-adv-ro-live-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const pid = await liveChildPid()
  writeLockFile(lockPath, lockRecord(pid, { startedAt: Date.now() }))
  fs.chmodSync(dir, 0o500)
  try {
    const result = await acquire(logPath)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'XPROC_LOCK_BUSY')
  } finally {
    fs.chmodSync(dir, 0o700)
  }
  killLiveChild(pid)
})

// ===========================================================================
// 11. .stale-* 残留不进判定、不阻塞、不被当日志
// ===========================================================================
test('.stale-* 残留文件不被当成锁，不阻塞写，也不影响会话发现', async () => {
  const home = tempDir('mops-xproc-adv-residue-')
  const SID2 = '60000000-3333-4444-8555-000000000001'
  const dir = path.join(home, 'sessions', 'proj-residue', SID2)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = logPathIn(dir)
  fs.writeFileSync(logPath, 'header')
  process.env.DSH_HOME = home
  const residue = xprocLockPathOf(logPath) + '.stale-deadbeef'
  fs.writeFileSync(residue, 'garbage')
  const result = await acquire(logPath, 5)
  assert.equal(result.ok, true)
  assert.equal(fs.existsSync(residue), true, '残留不影响写，也不被清理（不误删非锁文件）')
  assert.equal(fs.existsSync(xprocLockPathOf(logPath)), false)
  // 会话发现只探测已知日志名，.stale-* / 锁文件不参与
  const found = findSessionDirs(SID2)
  assert.equal(found.length, 1)
  assert.equal(found[0].logPath, logPath)
  process.env.DSH_HOME = HOME
})

// ===========================================================================
// 12. 观测口：并发计数准确
// ===========================================================================
test('观测口：20 并发恰好 1 成功、contended==409 数、acquired==released；串行无争用', async () => {
  const dir = tempDir('mops-xproc-adv-obs-')
  const logPath = logPathIn(dir)
  resetXprocLockObservability()
  const attempts = await Promise.all(Array.from({ length: 20 }, () => acquire(logPath, 15)))
  const wins = attempts.filter(item => item.ok).length
  const busy = attempts.filter(item => !item.ok && item.code === 'XPROC_LOCK_BUSY').length
  const observed = xprocLockObservability()
  assert.equal(wins, 1)
  assert.equal(busy, 19)
  assert.equal(observed.total, 20)
  assert.equal(observed.acquired, 1)
  assert.equal(observed.released, 1, 'acquired 与 released 必须相等')
  assert.equal(observed.contended, busy, '每次排他创建失败对应一次 contended')
  resetXprocLockObservability()
  for (let i = 0; i < 10; i += 1) await acquire(logPath)
  const serial = xprocLockObservability()
  assert.equal(serial.total, 10)
  assert.equal(serial.acquired, 10)
  assert.equal(serial.released, 10)
  assert.equal(serial.contended, 0)
})

// ===========================================================================
// 13. 抢占竞态 20 轮：每轮恰好一个成功
// ===========================================================================
test('抢占竞态 20 轮：两个进程同时判定同一把陈旧锁 → 每轮恰好 1 个成功', async () => {
  const dead = await exitedPid()
  const rounds = []
  for (let round = 0; round < 20; round += 1) {
    const dir = tempDir('mops-xproc-adv-race-')
    const logPath = logPathIn(dir)
    const lockPath = xprocLockPathOf(logPath)
    writeLockFile(lockPath, lockRecord(dead, { startedAt: Date.now() - DEFAULT_XPROC_LOCK_STALE_MS - 5_000 }))
    const barrier = path.join(dir, 'go')
    const release = path.join(dir, 'release')
    const one = spawnHolder(logPath, { holdMs: 80, barrier, release })
    const two = spawnHolder(logPath, { holdMs: 80, barrier, release })
    await Promise.all([one.waitReady(), two.waitReady()])
    fs.writeFileSync(barrier, 'go')
    // 赢家持锁后停在 INSIDE 等放行；等输家先收到锁忙退出，再放行赢家释放 ——
    // 不再用 80ms 固定睡眠赌「输家能在赢家释放前赶到」，慢机也不会出现双成功。
    await Promise.race([one.waitInside(), two.waitInside()])
    const winner = one.inside ? one : two
    const loser = winner === one ? two : one
    let guard = null
    const timeout = new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('输家未在赢家持锁期间退出')), 10_000) })
    await Promise.race([loser.exit, timeout])
    clearTimeout(guard)
    fs.writeFileSync(release, 'go')
    const [oneExit, twoExit] = await Promise.all([one.exit, two.exit])
    const successes = [oneExit.done, twoExit.done].filter(done => done && done.ok === true).length
    const leftovers = fs.readdirSync(dir).filter(name => name !== 'go' && name !== 'release')
    rounds.push({
      round,
      successes,
      inside: [one, two].filter(holder => holder.out.includes('INSIDE')).length,
      residue: fs.readdirSync(dir).filter(name => name.includes('.stale-')).length,
      leftovers,
      lockAfter: fs.existsSync(lockPath),
      one: { code: oneExit.code, done: oneExit.done, out: oneExit.out, err: oneExit.err },
      two: { code: twoExit.code, done: twoExit.done, out: twoExit.out, err: twoExit.err },
    })
  }
  assert.deepEqual(rounds.filter(r => r.successes !== 1).map(r => r.round), [], '每轮必须恰好 1 个成功；失败明细：' + JSON.stringify(rounds.filter(r => r.successes !== 1)))
  assert.deepEqual(rounds.filter(r => r.inside !== 1).map(r => r.round), [], '每轮必须恰好 1 个进临界区；失败明细：' + JSON.stringify(rounds.filter(r => r.inside !== 1)))
  assert.deepEqual(rounds.filter(r => r.residue !== 0).map(r => r.round), [], '.stale-* 不得残留；失败明细：' + JSON.stringify(rounds.filter(r => r.residue !== 0)))
  assert.deepEqual(rounds.filter(r => r.leftovers.length !== 0).map(r => r.round), [], '每轮结束后只应剩栅栏/放行文件（锁/声明/残留都不得留下）；失败明细：' + JSON.stringify(rounds.filter(r => r.leftovers.length !== 0)))
  assert.deepEqual(rounds.filter(r => r.lockAfter).map(r => r.round), [], '赢家释放后不得留锁')
})

// ===========================================================================
// 13b. 抢占声明（.steal）：死进程残留声明可回收、活跃声明阻塞第二抢占者
// ===========================================================================
test('陈旧锁 + 死亡抢占声明：声明被回收、锁可抢占且不留声明残留', async () => {
  const dir = tempDir('mops-xproc-adv-claim-dead-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const dead = await exitedPid()
  writeLockFile(lockPath, lockRecord(dead, { startedAt: Date.now() - DEFAULT_XPROC_LOCK_STALE_MS - 5_000 }))
  const claimPath = lockPath + '.steal'
  writeLockFile(claimPath, lockRecord(dead, { token: 'deadc1a1' }))
  const result = await acquire(logPath)
  assert.equal(result.ok, true, '死进程残留声明必须可回收，锁必须可抢占')
  assert.equal(fs.existsSync(lockPath), false)
  assert.equal(fs.existsSync(claimPath), false)
  assert.equal(
    fs.readdirSync(dir).filter(name => name.includes('.stale-') || name.includes('.steal') || name.includes('.dead-')).length,
    0,
    '抢占后不得留下声明/临时文件残留',
  )
})

test('陈旧锁 + 活跃抢占声明：第二抢占者收到锁忙，不删除旧的锁与声明；声明者死亡后可回收', async () => {
  const dir = tempDir('mops-xproc-adv-claim-live-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const dead = await exitedPid()
  writeLockFile(lockPath, lockRecord(dead, { startedAt: Date.now() - DEFAULT_XPROC_LOCK_STALE_MS - 5_000 }))
  const claimPath = lockPath + '.steal'
  const pid = await liveChildPid()
  const ticks = procStartTicks(pid)
  writeLockFile(claimPath, lockRecord(pid, {
    token: 'c1a1c1a1',
    ...(ticks !== null ? { procStart: ticks } : {}),
  }))
  const busy = await acquire(logPath)
  assert.equal(busy.ok, false, '活跃抢占声明存在时第二抢占者必须忙（不能双持）')
  assert.equal(busy.code, 'XPROC_LOCK_BUSY')
  assert.equal(readLockFile(lockPath).token, 'a1b2c3d4', '忙路径不得删除或改动陈旧锁')
  assert.equal(readLockFile(claimPath).token, 'c1a1c1a1', '忙路径不得删除或改动对方的声明')
  killLiveChild(pid)
  await waitDead(pid)
  const retry = await acquire(logPath)
  assert.equal(retry.ok, true, '声明者死亡后声明必须可回收并完成抢占')
  assert.equal(fs.existsSync(lockPath), false)
  assert.equal(fs.existsSync(claimPath), false)
})

// ===========================================================================
// 14. 抢占后原持有者释放：跨进程不误删抢占者的锁
// ===========================================================================
test('跨进程：原持有者醒来释放时，不删掉抢占者（模拟时钟超前）的锁', async () => {
  const dir = tempDir('mops-xproc-adv-release-')
  const logPath = logPathIn(dir)
  const lockPath = xprocLockPathOf(logPath)
  const release = path.join(dir, 'release')
  const holder = spawnHolder(logPath, { holdMs: 2_500, release })
  await holder.waitInside()
  // 模拟「另一个进程把 A 的锁抢走并写入自己的记录」
  fs.unlinkSync(lockPath)
  writeLockFile(lockPath, lockRecord(process.pid, { token: 'cafebabe' }))
  fs.writeFileSync(release, 'go')
  const exit = await holder.exit
  assert.equal(fs.existsSync(lockPath), true, 'A 的释放绝不能删掉抢占者的锁')
  assert.equal(readLockFile(lockPath).token, 'cafebabe')
  assert.ok(exit.err.includes('taken over'), 'A 必须留下排障 warn（实测 stderr：' + exit.err + '）')
  fs.unlinkSync(lockPath)
})

// ===========================================================================
// HTTP 面：413 / seq 密度闸 / 语义失败后的锁释放；锁忙语义；慢写自检
// ===========================================================================
const SID = '60000000-4444-4555-8666-000000000001'
const SESSION_CWD = '/workspace/xproc-adversarial'

function seedLog(events) {
  const dir = path.join(HOME, 'sessions', 'proj-adv', SID)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: SESSION_CWD, delegationDepth: 0 }, events))
  return logPath
}

function baseEvents() {
  return [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 2, time: 1002, data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'question' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 3, time: 1003, data: { turn: 1, step: 1, stream: [], message: { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'answer' }] } }, surfaceOp: 'append' },
    { type: 'step/end', seq: 4, time: 1004, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: 1005, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

const HTTP_LOG = seedLog(baseEvents())
const HTTP_LOCK = _internals.xprocLockPathOf(HTTP_LOG)

function bootRoutes() {
  const routes = new Map()
  const host = { register: spec => (routes.set(spec.path, spec.handler), () => {}) }
  const services = { webServer: host, connection: { requestRejection: () => false } }
  const ctx = { effect: fn => (typeof fn === 'function' ? fn() : fn), get: name => services[name], inject: (_deps, fn) => fn(ctx), on: () => () => {} }
  const { log, warn } = console
  console.log = () => {}
  console.warn = () => {}
  try { apply(ctx) } finally { console.log = log; console.warn = warn }
  return routes
}

const ROUTES = bootRoutes()

async function callPost(url, body) {
  const payload = JSON.stringify(body)
  const req = {
    method: 'POST', url,
    headers: { host: '127.0.0.1:3099', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(payload) },
  }
  const res = {
    status: null, headers: null, text: '', body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers || {} },
    end(text) { this.text = text === undefined ? '' : String(text); this.body = text === undefined ? null : JSON.parse(this.text) },
  }
  const handler = ROUTES.get(url)
  assert.ok(handler, '路由未注册: ' + url)
  await handler(req, res)
  return res
}

test('HTTP 413 超大日志闸：请求在取锁前拒绝（锁调用次数不增加、无锁文件）', async () => {
  // 不可压缩随机文本，压缩后仍超过 1024 字节
  let seed = 987654321
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return String.fromCharCode(33 + (seed % 90)) }
  const fillers = Array.from({ length: 80 }, (_, i) => ({
    type: 'user/message', seq: 6 + i, time: 2000 + i, surfaceOp: 'append',
    data: { id: 'u' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: Array.from({ length: 120 }, rand).join('') }] },
  }))
  const bigLog = encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: SESSION_CWD, delegationDepth: 0 }, [...baseEvents(), ...fillers])
  fs.writeFileSync(HTTP_LOG, bigLog)
  _internals.setMaxLogBytes(1024)
  try {
    const before = _internals.xprocLockObservability()
    const res = await callPost('/api/message-ops/revert', { sessionId: SID, seq: 3 })
    const after = _internals.xprocLockObservability()
    assert.equal(res.status, 413)
    assert.equal(after.total - before.total, 0, '413 必须发生在取锁之前（否则会占锁做无效读盘）')
    assert.equal(fs.existsSync(HTTP_LOCK), false)
  } finally {
    _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
    fs.writeFileSync(HTTP_LOG, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: SESSION_CWD, delegationDepth: 0 }, baseEvents()))
  }
})

test('HTTP seq 密度闸 / 语义失败：锁释放、日志零字节、acquired==released', async () => {
  // seq 密度闸：重复 seq 的损坏日志
  const denseEvents = baseEvents()
  denseEvents[3] = { ...denseEvents[3], seq: 2 }
  fs.writeFileSync(HTTP_LOG, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: SESSION_CWD, delegationDepth: 0 }, denseEvents))
  const beforeHash = sha256(fs.readFileSync(HTTP_LOG))
  const before = _internals.xprocLockObservability()
  const gate = await callPost('/api/message-ops/revert', { sessionId: SID, seq: 3 })
  const afterGate = _internals.xprocLockObservability()
  assert.equal(gate.status, 409)
  assert.match(gate.body.error, /corrupted by a concurrent write/)
  assert.equal(sha256(fs.readFileSync(HTTP_LOG)), beforeHash)
  assert.equal(fs.existsSync(HTTP_LOCK), false)
  assert.equal(afterGate.total - before.total, 1)
  assert.equal(afterGate.acquired - before.acquired, 1)
  assert.equal(afterGate.released - before.released, 1)

  // 语义失败（锁内规划抛 OpsError）
  fs.writeFileSync(HTTP_LOG, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: SESSION_CWD, delegationDepth: 0 }, baseEvents()))
  const before2 = _internals.xprocLockObservability()
  const semantic = await callPost('/api/message-ops/revert', { sessionId: SID, seq: 1 })
  const after2 = _internals.xprocLockObservability()
  assert.equal(semantic.status, 409)
  assert.equal(fs.existsSync(HTTP_LOCK), false)
  assert.equal(after2.released - before2.released, after2.acquired - before2.acquired)
})

test('HTTP 锁忙：409 + Retry-After，日志不变、不删对方的锁；对方释放后同一请求 200', async () => {
  const pid = await liveChildPid()
  const beforeHash = sha256(fs.readFileSync(HTTP_LOG))
  writeLockFile(HTTP_LOCK, lockRecord(pid, { token: 'aaaa1111' }))
  const busy = await callPost('/api/message-ops/revert', { sessionId: SID, seq: 3 })
  assert.equal(busy.status, 409)
  assert.equal(busy.headers['retry-after'], '1')
  assert.match(busy.body.error, /another DSH instance is writing this session/)
  assert.equal(busy.text.includes(HOME), false)
  assert.equal(sha256(fs.readFileSync(HTTP_LOG)), beforeHash, '锁忙时日志一个字节都不能写')
  assert.equal(fs.existsSync(HTTP_LOCK), true)
  assert.equal(readLockFile(HTTP_LOCK).token, 'aaaa1111')
  fs.unlinkSync(HTTP_LOCK)
  killLiveChild(pid)
  const ok = await callPost('/api/message-ops/revert', { sessionId: SID, seq: 3 })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.disk, true)
  assert.equal(fs.existsSync(HTTP_LOCK), false, '成功写后锁必须已释放')
  assert.notEqual(sha256(fs.readFileSync(HTTP_LOG)), beforeHash)
  fs.writeFileSync(HTTP_LOG, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: SESSION_CWD, delegationDepth: 0 }, baseEvents()))
})

test('HTTP 慢写自检：读盘期间锁被抢走 → 409 XPROC_LOCK_LOST、日志零字节、抢锁者锁保留', async () => {
  // 240 帧日志 → readSessionFileAsync 每 8 帧让出事件循环，逐帧读期间必然可插入抢锁。
  // 0.69.0：写路径增量日志索引命中时「读盘」不再是 240 帧全量解压（毫秒级命中），本用例
  // 依赖的 1ms 抢锁窗口会随之消失。这里显式清空索引，让本次提交走**冷读**——
  // 用例要验证的是「慢读期间锁被抢走 → 追加前自检 409」，不是索引性能。
  _internals.clearLogIndexCache()
  const dir = path.dirname(HTTP_LOG)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(HTTP_LOG, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: SESSION_CWD, delegationDepth: 0 }, baseEvents()))
  const pad = 'x'.repeat(1_500)
  for (let i = 0; i < 240; i += 1) {
    await _internals.diskAppend(HTTP_LOG, [{
      type: 'user/message', seq: 6 + i, time: 2000 + i, surfaceOp: 'append',
      data: { id: 'u' + i, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: pad + i }] },
    }])
  }
  const beforeHash = sha256(fs.readFileSync(HTTP_LOG))
  let takeover = null
  const timer = setInterval(() => {
    if (takeover !== null) return
    if (!fs.existsSync(HTTP_LOCK)) return
    const current = readLockFile(HTTP_LOCK)
    takeover = { originalToken: current.token, token: 'deadbeef01' }
    writeLockFile(HTTP_LOCK, { ...current, token: takeover.token })
  }, 1)
  let res
  try {
    res = await callPost('/api/message-ops/revert', { sessionId: SID, seq: 240 })
  } finally {
    clearInterval(timer)
  }
  assert.ok(takeover !== null, '测试必须在读盘期间抢到锁（多帧日志保证有让出点）')
  assert.equal(res.status, 409, '自检失败必须是 409（实际：' + res.text + '）')
  assert.match(res.body.error, /took over this session's write lock/i)
  assert.match(res.body.error, /nothing was appended/)
  assert.equal(sha256(fs.readFileSync(HTTP_LOG)), beforeHash, '自检失败时日志必须零字节变化')
  assert.equal(fs.existsSync(HTTP_LOCK), true)
  assert.equal(readLockFile(HTTP_LOCK).token, takeover.token, '释放不得删除抢占者的锁')
  fs.unlinkSync(HTTP_LOCK)
  fs.writeFileSync(HTTP_LOG, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: SESSION_CWD, delegationDepth: 0 }, baseEvents()))
})
