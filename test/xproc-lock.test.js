/**
 * 跨进程写互斥（0.60.0，方案 B：锁文件 + 租约）—— **全部真执行**。
 *
 * 契约（每条断言对应一句可实现的产品承诺）：
 *  1. 锁文件是 `<日志真实路径>.mops-write.lock`，内容 `{v,pid,host,startedAt,token}`；
 *  2. 同进程并发写经「进程内锁 → 跨进程锁」串行化，不互相 409；
 *  3. 两个**独立子进程**抢同一把锁：恰好一个拿到，另一个 409 `XPROC_LOCK_BUSY`；
 *  4. 陈旧锁（超租约 / 同机死 pid / 空文件过宽限）可被**原子抢占**；
 *  5. 释放只删自己那把（token+pid 比对），锁被替换时绝不误删；
 *  6. 锁忙 = 新 409 + `Retry-After`，文案不含路径；日志一个字节都不写；
 *  7. 既有 409/413/507 语义不变（本文件只钉新增的锁忙语义）。
 *
 * 子进程用共享脚本（`lock-child.mjs`）在**同一时刻**开始抢锁，输出 `LOCKED`/`RESULT`；
 * 这是「跨进程」唯一可信的证据 —— 同进程两次获取本来就看不到对方的 in-memory 状态。
 */
import test, { after } from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'

const HOME = makeTempDir('mops-xproc-lock-')
process.env.DSH_HOME = HOME

const {
  withXprocLock,
  xprocLockPathOf,
  xprocLockObservability,
  resetXprocLockObservability,
  DEFAULT_XPROC_LOCK_STALE_MS,
  PARTIAL_LOCK_GRACE_MS,
  XPROC_LOCK_SUFFIX,
} = await import('../src/xproc-lock.js')
const { withWriteLock } = await import('../src/write-lock.js')
const { encodeSessionFile } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')

const XPROC_LOCK_MODULE = new URL('../src/xproc-lock.js', import.meta.url).href
const TMP_DIRS = [HOME]
const LIVE_CHILDREN = new Set()
after(() => {
  for (const child of LIVE_CHILDREN) {
    try { child.kill('SIGKILL') } catch { /* 已退出 */ }
  }
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true })
})

/** 独立临时目录（自动清理）。 */
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  TMP_DIRS.push(dir)
  return dir
}

/** 临时目录里的日志路径（单元测试不需要真实日志文件）。 */
function logPathIn(dir, name = 'session.v4.jsonl.zstd') {
  return path.join(dir, name)
}

/** 锁文件路径（与实现同一派生函数）。 */
function lockPathOf(logPath) {
  return xprocLockPathOf(logPath)
}

/** 一条合法锁记录（字段与实现一致；可按需覆盖）。 */
function lockRecord(overrides) {
  return { v: 1, pid: process.pid, host: os.hostname(), startedAt: Date.now(), token: 'a1b2c3d4', ...overrides }
}

function writeLockFile(lockPath, record) {
  fs.writeFileSync(lockPath, JSON.stringify(record))
}

function readLockFile(lockPath) {
  return JSON.parse(fs.readFileSync(lockPath, 'utf8'))
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** 等一个直接退出的子进程，返回它的 pid（用于构造「同机死 pid」锁）。 */
function exitedChildPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    const pid = child.pid
    child.on('error', reject)
    child.on('close', () => resolve(pid))
  })
}

/**
 * 起一个**活着**的无关子进程，返回它的 pid。
 *
 * 用途：构造「同机另一个存活持锁者」的锁文件。不能用 `process.pid` —— 锁里的 pid
 * 是本进程时语义是「自家残留」（释放失败留下的锁），实现会立即回收它；同机真实
 * 的另一宿主必然是另一个 pid。
 */
function liveChildPid() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' })
  LIVE_CHILDREN.add(child)
  child.on('close', () => LIVE_CHILDREN.delete(child))
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('spawn', () => resolve(child.pid))
  })
}

// ---------------------------------------------------------------------------
// 子进程并发夹具
// ---------------------------------------------------------------------------
const CHILD_HELPER = path.join(HOME, 'lock-child.mjs')
fs.writeFileSync(
  CHILD_HELPER,
  `import fs from 'node:fs'
const [, , logPath, startFile, holdMsRaw] = process.argv
const mod = await import(process.env.XPROC_LOCK_MODULE)
// 起跑栅栏：先告诉父进程「已 import 完、站在起跑线上」，父进程写文件后同放行。
// 不用「父进程算一个未来时间戳」——子进程冷启动受系统负载影响，可能错过时间戳
// 变成顺序执行（两边都成功），那样的绿是假绿。
process.stdout.write('READY\\n')
const deadline = Date.now() + 15_000
while (!fs.existsSync(startFile)) {
  if (Date.now() > deadline) {
    process.stdout.write('RESULT ' + JSON.stringify({ ok: false, code: 'BARRIER_TIMEOUT' }) + '\\n')
    process.exit(3)
  }
}
try {
  const value = await mod.withXprocLock(logPath, async () => {
    process.stdout.write('LOCKED\\n')
    await new Promise(resolve => setTimeout(resolve, Number(holdMsRaw)))
    return 'done'
  })
  process.stdout.write('RESULT ' + JSON.stringify({ ok: true, value }) + '\\n')
} catch (error) {
  process.stdout.write('RESULT ' + JSON.stringify({ ok: false, status: error && error.status, code: error && error.code }) + '\\n')
}
`,
)

/** 起一个持锁子进程；返回 `ready`（到达起跑线）与 `done`（结果）。 */
function spawnLockChild(logPath, startFile, holdMs) {
  const child = spawn(process.execPath, [CHILD_HELPER, logPath, startFile, String(holdMs)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XPROC_LOCK_MODULE, DSH_HOME: HOME },
  })
  let out = ''
  let err = ''
  child.stdout.on('data', chunk => {
    out += chunk
  })
  child.stderr.on('data', chunk => {
    err += chunk
  })
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`子进程未在 10s 内就绪：${err}`)), 10_000)
    child.stdout.on('data', () => {
      if (out.includes('READY')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.on('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', code => {
      if (!out.includes('READY')) {
        clearTimeout(timer)
        reject(new Error(`子进程在就绪前退出（code ${code}）：${err}`))
      }
    })
  })
  const done = new Promise(resolve => {
    child.on('close', code => resolve({ code, out, err, locked: out.includes('LOCKED'), result: resultOf(out) }))
  })
  return { ready, done }
}

/** 两个子进程都就绪后**同一时刻**放行，返回各自结果。 */
async function raceTwoLockChildren(logPath, holdMs) {
  const startFile = `${logPath}.start-${Math.random().toString(16).slice(2)}`
  const one = spawnLockChild(logPath, startFile, holdMs)
  const two = spawnLockChild(logPath, startFile, holdMs)
  try {
    await Promise.all([one.ready, two.ready])
    fs.writeFileSync(startFile, 'go')
    return await Promise.all([one.done, two.done])
  } finally {
    fs.rmSync(startFile, { force: true })
  }
}

function resultOf(out) {
  const line = out.split('\n').find(text => text.startsWith('RESULT '))
  return line === undefined ? null : JSON.parse(line.slice('RESULT '.length))
}

// ---------------------------------------------------------------------------
// 1. 同进程并发：经「进程内锁 → 跨进程锁」串行，不互相 409
// ---------------------------------------------------------------------------
test('同进程两个并发写：与 runDiskWrite 相同的嵌套顺序 → 串行、都成功、无残留锁', async () => {
  const dir = tempDir('mops-xproc-sameproc-')
  const logPath = logPathIn(dir)
  const lockPath = lockPathOf(logPath)
  const order = []
  let active = 0
  const write = tag =>
    withWriteLock(logPath, () =>
      withXprocLock(logPath, async () => {
        active += 1
        assert.equal(active, 1, '临界区必须串行（进程内锁 + 跨进程锁）')
        order.push(`${tag}:start`)
        await new Promise(resolve => setTimeout(resolve, 40))
        order.push(`${tag}:end`)
        active -= 1
        return tag
      }),
    )
  const [first, second] = await Promise.all([write('a'), write('b')])
  assert.equal(first, 'a')
  assert.equal(second, 'b')
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'b:end'], '两次写必须一前一后，不能交错')
  assert.equal(fs.existsSync(lockPath), false, '两次都释放后不得残留锁文件')
})

// ---------------------------------------------------------------------------
// 2. 两个**独立子进程**抢锁：恰好一个拿到、另一个忙
// ---------------------------------------------------------------------------
test('两个子进程同时抢同一把锁：恰好 1 个拿到，另一个 409 XPROC_LOCK_BUSY', async () => {
  const dir = tempDir('mops-xproc-children-')
  const logPath = logPathIn(dir)
  const lockPath = lockPathOf(logPath)
  const [one, two] = await raceTwoLockChildren(logPath, 500)
  const winners = [one, two].filter(child => child.locked)
  const losers = [one, two].filter(child => !child.locked)
  assert.equal(winners.length, 1, `必须恰好一个子进程持锁（one=${one.out} | two=${two.out}）`)
  assert.equal(losers.length, 1)
  assert.deepEqual(losers[0].result, { ok: false, status: 409, code: 'XPROC_LOCK_BUSY' })
  assert.equal(fs.existsSync(lockPath), false, '持锁子进程退出后锁文件必须已删除')
  assert.equal(
    fs.readdirSync(dir).filter(name => name.includes('.stale-') || name.includes('.steal') || name.includes('.dead-')).length,
    0,
    '抢占路径不得在目录里留下 .stale-* / 声明垃圾文件',
  )
})

// ---------------------------------------------------------------------------
// 3. 陈旧锁：超租约 → 原子抢占
// ---------------------------------------------------------------------------
test('陈旧锁（startedAt 超过 30s 租约）→ 抢占成功、计数 staleStolen、锁被回收', async () => {
  resetXprocLockObservability()
  const dir = tempDir('mops-xproc-stale-')
  const logPath = logPathIn(dir)
  const lockPath = lockPathOf(logPath)
  writeLockFile(
    lockPath,
    lockRecord({ startedAt: Date.now() - DEFAULT_XPROC_LOCK_STALE_MS - 60_000, pid: 999_999, token: '0badf00d' }),
  )
  const value = await withXprocLock(logPath, async () => 'stole-ok')
  assert.equal(value, 'stole-ok')
  assert.equal(fs.existsSync(lockPath), false, '抢占 + 释放后锁文件必须不存在')
  const observations = xprocLockObservability()
  assert.equal(observations.acquired, 1)
  assert.equal(observations.contended, 1)
  assert.equal(observations.staleStolen, 1)
  assert.equal(observations.released, 1)
  assert.equal(observations.total, 1)
})

// ---------------------------------------------------------------------------
// 4. 同机死 pid：靠 pid 判死抢占（startedAt 新鲜）
// ---------------------------------------------------------------------------
test('同机 pid 已不存在的锁（startedAt 新鲜）→ 靠 pid 判死抢占成功', async () => {
  resetXprocLockObservability()
  const dir = tempDir('mops-xproc-deadpid-')
  const logPath = logPathIn(dir)
  const lockPath = lockPathOf(logPath)
  const deadPid = await exitedChildPid()
  assert.ok(Number.isSafeInteger(deadPid) && deadPid > 0)
  writeLockFile(lockPath, lockRecord({ pid: deadPid, startedAt: Date.now(), token: 'deadbeef' }))
  const value = await withXprocLock(logPath, async () => 'dead-owner-ok')
  assert.equal(value, 'dead-owner-ok')
  assert.equal(fs.existsSync(lockPath), false)
  assert.equal(xprocLockObservability().staleStolen, 1)
})

// ---------------------------------------------------------------------------
// 5. 同机存活持锁者 + 新鲜租约 → 忙；锁文件原样保留
// ---------------------------------------------------------------------------
test('同机存活进程持锁（未到租约）→ 忙，且不得改动/删除对方的锁文件', async () => {
  const dir = tempDir('mops-xproc-busy-')
  const logPath = logPathIn(dir)
  const lockPath = lockPathOf(logPath)
  const held = lockRecord({ pid: await liveChildPid(), startedAt: Date.now(), token: 'feedface' })
  writeLockFile(lockPath, held)
  const before = fs.readFileSync(lockPath, 'utf8')
  await assert.rejects(
    () => withXprocLock(logPath, async () => 'must-not-run'),
    error => {
      assert.equal(error.status, 409)
      assert.equal(error.code, 'XPROC_LOCK_BUSY')
      assert.equal(error.retryAfterSeconds, 1)
      return true
    },
  )
  assert.equal(fs.readFileSync(lockPath, 'utf8'), before, '忙路径不得改写或删除对方的锁')
  fs.unlinkSync(lockPath)
})

// ---------------------------------------------------------------------------
// 6. 释放只删自己那把：锁被替换后不误删
// ---------------------------------------------------------------------------
test('释放只删自己那把：临界区内锁被别的进程替换 → 释放时保留对方的锁并 warn', async () => {
  const dir = tempDir('mops-xproc-release-')
  const logPath = logPathIn(dir)
  const lockPath = lockPathOf(logPath)
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    await withXprocLock(logPath, async () => {
      // 模拟「另一进程抢占后写入自己的锁」：持锁者释放时不能删掉它。
      writeLockFile(lockPath, lockRecord({ pid: 4242, token: 'cafebabe' }))
      return 'ok'
    })
  } finally {
    console.warn = originalWarn
  }
  assert.equal(fs.existsSync(lockPath), true, '不属于自己的锁绝不能被删除')
  assert.equal(readLockFile(lockPath).token, 'cafebabe')
  assert.ok(
    warnings.some(text => text.includes('taken over')),
    `必须留下排障 warn（实际：${JSON.stringify(warnings)}）`,
  )
  fs.unlinkSync(lockPath)
})

// ---------------------------------------------------------------------------
// 7. 锁文件形状 / 权限
// ---------------------------------------------------------------------------
test('锁文件：名字 = <日志>.mops-write.lock，JSON 形状 v1，token 8hex，非 world-writable', async () => {
  const dir = tempDir('mops-xproc-shape-')
  const logPath = logPathIn(dir)
  const lockPath = lockPathOf(logPath)
  assert.equal(lockPath, logPath + XPROC_LOCK_SUFFIX, '锁文件必须与日志同目录、同名前缀')
  let snapshot = null
  await withXprocLock(logPath, async () => {
    snapshot = { stat: fs.statSync(lockPath), text: fs.readFileSync(lockPath, 'utf8') }
  })
  assert.ok(snapshot !== null, '临界区内锁文件必须存在')
  assert.equal(snapshot.stat.isFile(), true)
  assert.equal(snapshot.stat.mode & 0o002, 0, '锁文件不得 world-writable')
  const record = JSON.parse(snapshot.text)
  const baseKeys = ['host', 'pid', 'startedAt', 'token', 'v']
  const keys = Object.keys(record).sort()
  assert.deepEqual(keys, 'procStart' in record ? [...baseKeys, 'procStart'].sort() : baseKeys)
  // procStart 是 Linux 下可选的持锁身份（见模块头）：有则必须是正整数，无则退回时间租约。
  if ('procStart' in record) assert.ok(Number.isSafeInteger(record.procStart) && record.procStart > 0)
  assert.equal(record.v, 1)
  assert.equal(record.pid, process.pid)
  assert.equal(record.host, os.hostname())
  assert.ok(Number.isSafeInteger(record.startedAt) && Math.abs(Date.now() - record.startedAt) < 60_000)
  assert.match(record.token, /^[0-9a-f]{8}$/)
  assert.equal(fs.existsSync(lockPath), false, '释放后锁文件必须不存在')
})

// ---------------------------------------------------------------------------
// 8. 空/半写锁：宽限内忙，宽限外可回收（创建者死在 open 与 write 之间）
// ---------------------------------------------------------------------------
test('空锁文件：mtime 在宽限内 → 忙；过了宽限 → 抢占成功', async () => {
  const dir = tempDir('mops-xproc-partial-')
  const logPath = logPathIn(dir)
  const lockPath = lockPathOf(logPath)
  fs.writeFileSync(lockPath, '')
  await assert.rejects(
    () => withXprocLock(logPath, async () => 'must-not-run'),
    error => {
      assert.equal(error.code, 'XPROC_LOCK_BUSY')
      return true
    },
  )
  fs.writeFileSync(lockPath, '{"v":1,"pid":') // 半写 JSON 同样按宽限处理
  await assert.rejects(() => withXprocLock(logPath, async () => 'must-not-run'))
  const old = new Date(Date.now() - PARTIAL_LOCK_GRACE_MS - 5_000)
  fs.utimesSync(lockPath, old, old)
  const value = await withXprocLock(logPath, async () => 'after-grace')
  assert.equal(value, 'after-grace')
  assert.equal(fs.existsSync(lockPath), false)
})

// ---------------------------------------------------------------------------
// 9. 任务抛错也释放锁；顺序获取/释放不残留
// ---------------------------------------------------------------------------
test('任务抛错 → 锁仍在 finally 释放；顺序 5 次获取/释放不残留', async () => {
  const dir = tempDir('mops-xproc-finally-')
  const logPath = logPathIn(dir)
  const lockPath = lockPathOf(logPath)
  await assert.rejects(
    () =>
      withXprocLock(logPath, async () => {
        throw new Error('boom')
      }),
    /boom/,
  )
  assert.equal(fs.existsSync(lockPath), false, '任务抛错后必须释放锁')
  for (let i = 0; i < 5; i += 1) {
    const value = await withXprocLock(logPath, async () => i)
    assert.equal(value, i)
    assert.equal(fs.existsSync(lockPath), false)
  }
})

// ---------------------------------------------------------------------------
// 10. 锁忙错误不带路径 / 会话内容
// ---------------------------------------------------------------------------
test('锁忙 409 文案不含日志路径、目录、文件名或会话内容', async () => {
  const dir = tempDir('mops-xproc-noleak-')
  const logPath = logPathIn(dir, 'session-abcdef12-3456-4789-8abc-def012345678.v4.jsonl.zstd')
  const lockPath = lockPathOf(logPath)
  writeLockFile(lockPath, lockRecord({ pid: await liveChildPid(), startedAt: Date.now(), token: '0f0f0f0f' }))
  let message = ''
  try {
    await withXprocLock(logPath, async () => 'must-not-run')
    assert.fail('必须抛锁忙')
  } catch (error) {
    message = error.message
  }
  for (const needle of [dir, HOME, os.tmpdir(), 'session-abcdef12', '.jsonl.zstd', '.zstd']) {
    assert.equal(message.includes(needle), false, `文案不得包含 ${needle}（实际：${message}）`)
  }
  assert.match(message, /another DSH instance is writing this session/)
  fs.unlinkSync(lockPath)
})

// ---------------------------------------------------------------------------
// 11. 锁路径派生：软链目录/相对拼写都落同一把锁
// ---------------------------------------------------------------------------
test('锁路径由日志真实路径派生：软链目录与 ./ 拼写落同一把锁', async () => {
  const realDir = tempDir('mops-xproc-real-')
  const linkDir = path.join(tempDir('mops-xproc-link-'), 'linked')
  fs.symlinkSync(realDir, linkDir, 'dir')
  const direct = xprocLockPathOf(path.join(realDir, 'session.v4.jsonl.zstd'))
  const viaLink = xprocLockPathOf(path.join(linkDir, 'session.v4.jsonl.zstd'))
  assert.equal(direct, viaLink, '同一日志经符号链接访问必须落同一把锁')
  assert.equal(xprocLockPathOf(path.join(realDir, '.', 'session.v4.jsonl.zstd')), direct, './ 拼写必须归一')
  assert.equal(direct, path.join(fs.realpathSync(realDir), 'session.v4.jsonl.zstd') + XPROC_LOCK_SUFFIX)
})

// ---------------------------------------------------------------------------
// 12. HTTP 面：锁忙 = 409 + Retry-After，日志一字节不写；释放后 200
// ---------------------------------------------------------------------------
const SID = 'session-60000000-1111-4222-8333-000000000001'
const SESSION_CWD = '/workspace/xproc-lock'

/** 造一份可写的 v4 会话日志（turn 已闭合）。 */
function seedSession() {
  const dir = path.join(HOME, 'sessions', 'proj-xproc', SID)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const events = [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 1002,
      data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'question' }] },
      surfaceOp: 'append',
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 1003,
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: {
          id: 'a3',
          role: 'assistant',
          source: { kind: 'model', provider: 'fixture', model: 'fixture' },
          content: [{ type: 'text', text: 'answer' }],
        },
      },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 4, time: 1004, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: 1005, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const header = { type: 'session', version: 4, id: SID, createdAt: 1, cwd: SESSION_CWD, delegationDepth: 0 }
  fs.writeFileSync(logPath, encodeSessionFile(header, events))
  return logPath
}

const LOG_PATH = seedSession()

/** 假 webServer + 假 ctx：捕获 apply() 注册的 handler（入口与生产同一套代码）。 */
function boot() {
  const routes = new Map()
  const host = { register: spec => (routes.set(spec.path, spec.handler), () => {}) }
  const services = { webServer: host, connection: { requestRejection: () => false } }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: name => services[name],
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  }
  const log = console.log
  const warn = console.warn
  console.log = () => {}
  console.warn = () => {}
  try {
    apply(ctx)
  } finally {
    console.log = log
    console.warn = warn
  }
  return routes
}

const ROUTES = boot()

/** 直接喂注册好的 handler（与真实 HTTP 语义一致：method/url/headers/body）。 */
async function callPost(url, body) {
  const payload = JSON.stringify(body)
  const req = {
    method: 'POST',
    url,
    headers: { host: '127.0.0.1:3099', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(payload)
    },
  }
  const res = {
    status: null,
    headers: null,
    text: '',
    body: null,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers || {}
    },
    end(text) {
      this.text = text === undefined ? '' : String(text)
      this.body = text === undefined ? null : JSON.parse(this.text)
    },
  }
  const handler = ROUTES.get(url)
  assert.ok(handler, '路由未注册: ' + url)
  await handler(req, res)
  return res
}

test('HTTP 面：锁忙 → 409 + Retry-After，日志一字节不变；锁释放后同一请求 200', async () => {
  const lockPath = _internals.xprocLockPathOf(LOG_PATH)
  assert.equal(lockPath, lockPathOf(LOG_PATH), 'index.js 暴露的派生与模块一致')
  const before = sha256(fs.readFileSync(LOG_PATH))
  writeLockFile(lockPath, lockRecord({ pid: await liveChildPid(), startedAt: Date.now(), token: '11112222' }))
  const busy = await callPost('/api/message-ops/revert', { sessionId: SID, seq: 3 })
  assert.equal(busy.status, 409)
  assert.equal(busy.body.ok, false)
  assert.match(busy.body.error, /another DSH instance is writing this session/)
  assert.equal(busy.headers['retry-after'], '1', '409 必须带 Retry-After')
  assert.equal(busy.text.includes(HOME), false, '响应体不得泄露数据目录')
  assert.equal(sha256(fs.readFileSync(LOG_PATH)), before, '锁忙时日志一个字节都不能写')
  assert.equal(fs.existsSync(lockPath), true, '忙路径不得删除别人的锁')
  assert.equal(readLockFile(lockPath).token, '11112222')

  fs.unlinkSync(lockPath)
  const ok = await callPost('/api/message-ops/revert', { sessionId: SID, seq: 3 })
  assert.equal(ok.status, 200, `锁释放后必须能写（实际 ${ok.status} ${ok.text}）`)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.disk, true, '必须走 store-miss 磁盘写路径（本次改造覆盖的那条）')
  assert.notEqual(sha256(fs.readFileSync(LOG_PATH)), before, '成功写必须真的追加了字节')
  assert.equal(fs.existsSync(lockPath), false, '成功写后锁文件必须已释放')
  assert.deepEqual(Object.keys(_internals.xprocLockObservability()).sort(), [
    'acquired',
    'contended',
    'contentionMs',
    'released',
    'staleStolen',
    'total',
  ])
})

test('HTTP 面：进程崩溃留下的陈旧锁 → 下一次写自动抢占并成功（无需人工清锁）', async () => {
  const lockPath = _internals.xprocLockPathOf(LOG_PATH)
  const before = sha256(fs.readFileSync(LOG_PATH))
  writeLockFile(
    lockPath,
    lockRecord({ pid: 999_999, startedAt: Date.now() - DEFAULT_XPROC_LOCK_STALE_MS - 60_000, token: '99998888' }),
  )
  const ok = await callPost('/api/message-ops/revert', { sessionId: SID, seq: 2 })
  assert.equal(ok.status, 200, `陈旧锁必须被回收（实际 ${ok.status} ${ok.text}）`)
  assert.equal(ok.body.disk, true)
  assert.notEqual(sha256(fs.readFileSync(LOG_PATH)), before)
  assert.equal(fs.existsSync(lockPath), false)
})
