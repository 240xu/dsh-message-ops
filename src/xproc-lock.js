/**
 * 跨进程写互斥（0.60.0，方案 B：锁文件 + 租约，纯 JS、无原生依赖）。
 *
 * 背景：0.58.0 的跨进程实验（docs/verification/2026-12-01-0.58.0-xproc-lock-probe.md）
 * 实测同一 `DSH_HOME` 上跑两个宿主进程时，15 对并发写有 **14 份会话日志被宿主判
 * corrupt**（93.3%，形态是重复 seq）。根因：
 *  - `write-lock.js` 的两把锁是**进程内** FIFO 队列（模块级 Map），跨进程不可见；
 *  - 宿主 JSONL 持久层虽然有跨进程 kernel flock（`session.lock`），但插件在
 *    store-miss / lazy-view 路径上用 `O_APPEND` 直接追加 zstd 帧（`diskAppend`），
 *    既不拿也不看那把 lease。
 * 本模块补的就是「两个宿主进程各持自己的进程内锁」之间的那道闸：**磁盘写路径**
 * （`runDiskWrite`）在进程内锁**之内**再取一把落在日志旁边的跨进程锁文件；live 路径
 * 由宿主引擎写，自带 `session.lock`，不需要也不应该掺和。
 *
 * 锁协议（文件格式 v1）
 * --------------------
 * 锁文件 = `<日志真实路径>.mops-write.lock`（与日志同目录；由日志真实路径派生，
 * 所以 `session-<uuid>` 与裸 uuid 两种拼写、经符号链接的相对路径都落同一把锁）。
 * 内容是**一次写入、永不原地改**的 JSON：
 *
 *     { "v": 1, "pid": 12345, "host": "wuming", "startedAt": 1790000000000,
 *       "token": "a1b2c3d4", "procStart": 30081399 }
 *
 * `pid`/`host` 用于同机死进程判定，`startedAt` 用于租约过期，`token` 是本次持锁的
 * 随机标识（8 hex），释放时用它证明「这把锁还是我建的」。`procStart` 是持锁进程的
 * 启动时刻（Linux `/proc/<pid>/stat` 的 boot ticks，**单调整数、不受墙钟回拨影响**）：
 * 同机 pid 存活时用它区分「真持有者」与「pid 被回收后复用」—— 有它才能在不误抢
 * 慢写的前提下按 pid 尊重活着的持有者。非 Linux / 读不到 `/proc` 时该字段缺省，
 * 判定退回纯时间租约。
 *
 * 获取（`withXprocLock`）
 * ----------------------
 *  1. `fs.openSync(lock, 'wx')` 成功 → 写入上面的 JSON（一次 write + close）→ 持锁。
 *     首次创建是排他的；文件在「创建成功」与「内容写全」之间有一个极短的空窗，
 *     读取方对「空/半写 JSON」只按 mtime 宽限（`PARTIAL_LOCK_GRACE_MS`）判定，
 *     绝不把刚建出来的锁当陈旧锁抢走。
 *  2. `EEXIST` → 读内容判定是否**陈旧**（顺序是契约，见 `staleReasonOf`）：
 *       - 同机：`pid` 不合法/已不存活 → 立即陈旧（死进程的锁不必等租约）；
 *       - 同机：pid 存活且自己的 pid 正是锁里那个、但本进程此刻并未持有它 → 自家残留
 *         （释放失败留下的锁）→ 立即陈旧；
 *       - 同机：pid 存活且 `procStart` 与当前进程启动 ticks 不同 → pid 被复用 → 陈旧；
 *       - 同机：pid 存活且 `procStart` 一致（真持有者）→ **不按 30s 租约抢**；只有超过
 *         `DEFAULT_XPROC_LOCK_LIVE_HOLDER_MAX_AGE_MS`（5min 硬上限）才回收。一次慢写
 *         （大日志读盘实测可到 27s 量级）不能被 30s 租约打断，否则两个进程会同时
 *         进临界区、各追加一帧；
 *       - 同机 pid 存活但 `procStart` 不可得（老格式 / 非 Linux）→ 退回 30s 租约；
 *       - 不同 host / host 缺失 → 只按 30s 租约（跨机时钟与 pid 空间都不可信）。
 *  3. 陈旧 → **原子抢占**：`rename(lock, lock + '.stale-' + token)` 把旧锁移走，
 *     校验移走的仍是判定时那个 inode（`dev`+`ino`），再 `unlink` 移走的文件，
 *     然后**重试一次**获取。rename 是原子的：同一把旧锁被两个抢占者同时判定陈旧时，
 *     只有一方能成功改名（另一方 ENOENT），因此「谁抢到」由内核裁决，而不是
 *     读-改-写式的互相覆盖（那会让两个抢占者都以为自己持锁）。
 *  4. 不陈旧 → 返回**忙**（`errors.xprocLockBusyError`，409；调用方不写任何字节）。
 *
 * 释放
 * ----
 * `finally` 里 unlink，但**只删自己那把**：重新读内容，`token` 与 `pid` 都对得上才删。
 * 锁被别的进程抢占/替换过时什么都不删（否则会删掉抢占者的锁，连锁反应成双持锁）。
 * 释放失败只 `console.warn`，锁会因租约过期被回收。
 *
 * 临界区内的持有者自检（`guard.assertOwned`）
 * -------------------------------------------
 * 慢写仍可能被**跨机时钟超前的抢占者**或硬上限（5min）打断，因此临界区在真正追加
 * 前必须再验证一次「锁还是我的」（`guard.assertOwned`）。被抢走 → 抛
 * `errors.xprocLockLostError()`（409），此时**一个字节都还没追加**，不会与抢占者
 * 各写半份。
 *
 * 与 0.58.0 的 seq 密度闸的关系
 * ----------------------------
 * 闸（`assertWritableSessionLog`）保持不变，仍在锁内执行：锁是**事前互斥**，闸是
 * 事后拒写（例如上一次损坏留下的残局）。加锁不改变既有 409/413/507 语义与文案。
 *
 * 残余竞态（诚实声明，见验证报告的「竞态论证」）
 * --------------------------------------------
 * POSIX 没有「按路径的原子比较交换」，所以陈旧锁抢占存在一个理论窗口：A 已 rename
 * 走旧锁并新建了自己的锁，B 在「再读判定」与 rename 之间被调度器抢占，醒来后
 * rename 到的是 A 的新锁。缓解：抢占前**再读一次内容**且必须与判定时逐字节一致、
 * rename 后**校验 inode**、获取成功后**再读路径确认 token 是自己的**（三步把窗口
 * 压到亚毫秒级）；正常运行时没有陈旧锁可抢，慢写（同机）由 `procStart` 身份保护
 * 不被 30s 租约打断。极端情况下最坏结果是「锁文件被移走」：持有者的 `assertOwned`
 * 自检或读侧 409 挡住一次写，不会静默写坏日志。
 *
 * 观测
 * ----
 * `xprocLockObservability()` 只给计数与毫秒：`{acquired, contended, staleStolen,
 * released, contentionMs, total}`，不含路径 / 会话 id / 会话内容。
 *
 * @module dsh-message-ops/xproc-lock
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { xprocLockBusyError, xprocLockLostError } from './errors.js'

/** 锁文件后缀（挂在日志路径后面，与日志同目录）。 */
export const XPROC_LOCK_SUFFIX = '.mops-write.lock'

/**
 * 陈旧锁租约（毫秒）。
 *
 * 为什么是 30s：一次磁盘写 = 读日志 + 规划 + 追加一帧 + fsync，正常在毫秒到秒级；
 * 30s 远大于任何合法持锁时长，只回收「进程崩溃 / 被 SIGKILL / 机器重启」留下的锁。
 * 不做成 cordis config 的理由：这是**安全下限**而不是部署偏好 —— 调小会把慢写
 * （64MB 日志读 + 规划）误判成陈旧锁并双写，比锁忙更糟。真要调，改这里并同步
 * 验证报告里的竞态论证。
 */
export const DEFAULT_XPROC_LOCK_STALE_MS = 30_000

/**
 * 同机**确认真实存活**的持有者最长占用（毫秒）。
 *
 * 30s 租约对「同机 + pid 存活 + 启动 ticks 一致」的锁不适用：一次大日志读盘 + 规划
 * 实测可到 27s 量级（`maxLogBytes` 默认 64MB，上限 1GB 时更长），按 30s 抢走会
 * 让两个进程同时进临界区。5min 是「慢写绝不打断」与「持有者真的挂死/释放失败时
 * 仍能自愈」之间的硬上限：超过 5min 的合法写盘极不可能，而挂死的持有者最多再
 * 卡 5min 就被回收。
 */
export const DEFAULT_XPROC_LOCK_LIVE_HOLDER_MAX_AGE_MS = 5 * 60_000

/**
 * 空/半写锁文件的宽限（毫秒）。
 *
 * 创建者 `open(...,'wx')` 与写入内容之间有一个极短空窗（同进程内是同步代码，但
 * 另一进程可能正好读到空文件）。这个窗口里的锁**不是**陈旧锁：按 mtime 宽限
 * 2s 再判死。进程在空窗里被杀 → 2s 后锁可回收，不会永久卡死。
 */
export const PARTIAL_LOCK_GRACE_MS = 2_000

const HOST = os.hostname()

/** 当前租约（测试可经 `setXprocLockStaleMsForTests` 改）。 */
let __staleMs = DEFAULT_XPROC_LOCK_STALE_MS

/** 同机真实持有者的硬上限（测试可经 `setXprocLockLiveHolderMaxAgeMsForTests` 改）。 */
let __liveHolderMaxAgeMs = DEFAULT_XPROC_LOCK_LIVE_HOLDER_MAX_AGE_MS

/** 观测计数（只累计，不含任何标识）。 */
const stats = { acquired: 0, contended: 0, staleStolen: 0, released: 0, contentionMs: 0, total: 0 }

/** 本进程此刻持有的锁路径集合（区分「持锁者活着」与「自己的释放残留」）。 */
const heldLockPaths = new Set()

/**
 * 读进程启动时刻（boot ticks）。
 *
 * `/proc/<pid>/stat` 第 22 个字段是 `starttime`（自开机的 clock ticks，**单调**）；
 * 同机所有进程共用同一时钟，因此「锁里记录的 ticks == 当前 pid 的 ticks」即证明
 * 持有者就是当初写锁的那个进程，即使墙钟回拨也不会误判。非 Linux 或读不到
 * (`hidepid` / 权限) 时返回 null，调用方退回时间租约。
 * @param {number} pid 进程号
 * @returns {number|null} 启动 ticks；不可得为 null
 */
function readProcStartTicks(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    // comm 字段可含空格/括号，必须从**最后**一个 ')' 之后开始数第 3 个字段。
    const cut = raw.lastIndexOf(')')
    if (cut < 0) return null
    const ticks = Number(raw.slice(cut + 2).split(' ')[19])
    return Number.isSafeInteger(ticks) && ticks > 0 ? ticks : null
  } catch {
    /* 非 Linux / 无 /proc / 跨用户不可读：身份不可用，由调用方退回时间租约 */
    return null
  }
}

/** 本进程自身启动 ticks（模块加载时取一次；非 Linux 为 null）。 */
const SELF_PROC_START_TICKS = readProcStartTicks(process.pid)

/** 8 hex 随机 token（`crypto.randomBytes(4)`）。 */
function newToken() {
  return randomBytes(4).toString('hex')
}

/**
 * 由日志路径派生锁文件路径。
 *
 * 取**真实路径**：日志文件存在时解析整个路径（文件本身是符号链接也跟随到目标），
 * 否则只解析目录部分（磁盘日志尚未创建时的兜底）。这样两个宿主用不同拼写/不同
 * 软链访问同一份日志时，落的是同一把锁 —— 锁键必须比「sessionId 字符串」更底层。
 * @param {string} logPath 会话日志路径
 * @returns {string} 锁文件绝对路径
 */
export function xprocLockPathOf(logPath) {
  const absolute = path.resolve(String(logPath))
  const dir = path.dirname(absolute)
  const base = path.basename(absolute)
  let realDir = dir
  let target = null
  try {
    target = fs.realpathSync(absolute)
  } catch {
    try {
      realDir = fs.realpathSync(dir)
    } catch {
      /* 目录不存在：保留解析前的路径（创建锁时会以 ENOENT 失败，由调用方映射存储错误） */
    }
  }
  return (target === null ? path.join(realDir, base) : target) + XPROC_LOCK_SUFFIX
}

/**
 * 读锁文件（内容 + stat 一起给，供陈旧判定与 inode 校验）。
 *
 * 内容在文件的生命周期里**只写一次**，所以「先 stat 后读」不存在读到半更新内容的
 * 问题；只有「创建中」的空文件/半 JSON 需要单独宽限（见 `staleReasonOf`）。
 * @param {string} lockPath 锁文件路径
 * @returns {{raw: string, content: object|null, stat: fs.Stats}|null} 不存在时 null
 */
function readLock(lockPath) {
  let stat
  try {
    stat = fs.statSync(lockPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    throw err
  }
  let raw
  try {
    raw = fs.readFileSync(lockPath, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    throw err
  }
  let content = null
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) content = parsed
  } catch {
    content = null
  }
  return { raw, content, stat }
}

/**
 * 锁内容是否指向一个已不存在的进程（仅同机判定）。
 *
 * 僵尸进程（`/proc/<pid>/stat` 状态 `Z`/`X`）也算死：`kill(pid, 0)` 对僵尸**成功**，
 * 只看信号会把「已退出但父进程尚未 reap」的崩溃残留误判成活持有者，从而白等
 * 5min 硬上限。能读到 `/proc` 时按状态判定，读不到时退回 `kill` 探测。
 * @param {unknown} pid 锁里记录的 pid
 * @returns {boolean} 已死为 true；EPERM（进程存在但属于别人）算存活
 */
function pidDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const cut = raw.lastIndexOf(')')
    if (cut >= 0) {
      const state = raw.slice(cut + 2, cut + 3)
      if (state === 'Z' || state === 'X' || state === 'x') return true
    }
  } catch {
    /* 无 /proc / 并发退出 / 权限不足：退回信号探测 */
  }
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return Boolean(err && err.code === 'ESRCH')
  }
}

/**
 * 判定锁是否陈旧。
 *
 * 判定顺序是契约的一部分：
 *  1. 内容读不出（空文件 / 半写 JSON / 非对象）→ 只按 **mtime 宽限**判死，绝不
 *     把创建者正在写的锁当陈旧锁；
 *  2. **同机**（`host` 与 `os.hostname()` 相同）：
 *     - `pid` 不合法 / 已死 → `'dead-owner'`（崩溃残留立即回收，不必等租约）；
 *     - `pid` 就是本进程、但本进程此刻并未持有该锁 → `'self-leftover'`（自己释放
 *       失败留下的锁，立即回收）；
 *     - `procStart`（锁里的启动 ticks）与当前 pid 的启动 ticks **不同** → `'pid-reused'`
 *       （pid 被回收复用，立即回收；墙钟回拨也不影响该判定）；
 *     - `procStart` 一致（真持有者还活着）→ 只有超过 `__liveHolderMaxAgeMs`（5min）
 *       才 `'expired'`。**慢写不能被 30s 租约打断**：大日志读盘 + 规划实测可达 27s。
 *     - `procStart` 不可得（老格式 / 非 Linux）→ 退回 `__staleMs`（30s）租约；
 *  3. **跨机 / host 缺失** → 只按 `__staleMs`（30s）租约：对方时钟与 pid 空间都不可信。
 * @param {string} lockPath 锁文件路径（用于判断「本进程是否正持有它」）
 * @param {{raw: string, content: object|null, stat: fs.Stats}} info 读到的锁
 * @returns {'expired'|'unreadable'|'dead-owner'|'self-leftover'|'pid-reused'|null} 陈旧原因；不陈旧为 null
 */
function staleReasonOf(lockPath, info) {
  const now = Date.now()
  if (info.content === null) {
    return now - info.stat.mtimeMs > PARTIAL_LOCK_GRACE_MS ? 'unreadable' : null
  }
  const content = info.content
  const startedAt = Number(content.startedAt)
  const age = Number.isFinite(startedAt) ? now - startedAt : now - info.stat.mtimeMs
  const sameHost = typeof content.host === 'string' && content.host === HOST
  if (sameHost) {
    const pid = content.pid
    if (!Number.isSafeInteger(pid) || pid <= 0 || pidDead(pid)) return 'dead-owner'
    if (pid === process.pid && !heldLockPaths.has(lockPath)) return 'self-leftover'
    const recordedStart = Number.isSafeInteger(content.procStart) && content.procStart > 0 ? content.procStart : null
    const actualStart = recordedStart === null ? null : readProcStartTicks(pid)
    if (recordedStart !== null && actualStart !== null) {
      if (recordedStart !== actualStart) return 'pid-reused'
      return age > __liveHolderMaxAgeMs ? 'expired' : null
    }
    return age > __staleMs ? 'expired' : null
  }
  return age > __staleMs ? 'expired' : null
}

/**
 * 尝试创建锁文件（排他创建 + 写内容 + 自检）。
 *
 * `fs.openSync(..., 'wx')` 的 O_EXCL 保证「同一路径同时只有一方创建成功」；内容
 * 一次写入后 close。创建成功后**再读一遍路径**：极端竞态里刚建的锁可能已被另一个
 * 抢占者当陈旧锁移走，此时绝不能继续（返回 null → 忙），这是「双持锁」的最后一道
 * 自检。
 * @param {string} lockPath 锁文件路径
 * @returns {{lockPath: string, token: string}|null} 持锁句柄；被同时创建/被抢走时 null
 */
function tryCreate(lockPath) {
  const token = newToken()
  const record = { v: 1, pid: process.pid, host: HOST, startedAt: Date.now(), token }
  if (SELF_PROC_START_TICKS !== null) record.procStart = SELF_PROC_START_TICKS
  let fd
  try {
    fd = fs.openSync(lockPath, 'wx', 0o644)
  } catch (err) {
    if (err && err.code === 'EEXIST') return null
    throw err
  }
  try {
    // lock-file metadata, not a session log write —— 这里写的是锁文件内容（pid/host/
    // 租约/token），不是会话日志字节；会话日志的唯一写入入口仍是 index.js 的
    // diskAppend（test/write-entry-invariant.test.js 的静态闸按「写目标」区分两者）。
    const payload = Buffer.from(JSON.stringify(record), 'utf8')
    let written = 0
    while (written < payload.length) {
      const step = fs.writeSync(fd, payload, written, payload.length - written)
      // 常规文件不会返回 0；返回 0 只可能来自异常 fd，不能死循环，直接失败让调用方
      // 走「锁没建成功」的错误面（锁文件会在租约后回收）。
      if (step === 0) throw new Error('cross-process write lock: short write (0 bytes)')
      written += step
    }
  } finally {
    fs.closeSync(fd)
  }
  const check = readLock(lockPath)
  if (check === null || check.content === null || check.content.token !== token) return null
  return { lockPath, token }
}

/**
 * 原子抢占陈旧锁（rename + inode 校验 + unlink 移走的那份）。
 *
 * 为什么是 rename 而不是「直接覆盖内容 / 直接 unlink」：
 *  - 覆盖内容是读-改-写，两个抢占者都会「成功」并同时进入临界区；
 *  - 直接 unlink 无法区分「我删的就是我判定的那把」还是「别人刚建的新锁」；
 *  - rename 是内核对**目录项**的原子操作：同一个旧锁被两个抢占者判定陈旧时，
 *    只有一方能把它改名成功（另一方 ENOENT），抢到的那个文件还能用 `dev`+`ino`
 *    证明它就是判定时的 inode。
 * 返回语义：`'stolen'` = 我们移走了旧锁（可重试获取）；`'retry'` = 旧锁已被别人
 * 移走/消失（重试获取，由 O_EXCL 裁决）；`'blocked'` = 移到的不是判定时的 inode
 * （极端竞态，放弃本次抢占，返回忙）。
 *
 * rename 的 `EACCES`/`EPERM` **原样抛出**：那只可能是目录不可写/粘滞位属主限制，
 * 真正原因是权限，调用方要映射成 403 + 「修权限」指引；早先把它归成「锁忙」会让
 * 用户在只读目录上收到「另一个实例正在写、请稍后重试」的误导 409（对抗性探针实测）。
 * @param {string} lockPath 锁文件路径
 * @param {{raw: string, content: object|null, stat: fs.Stats}} judged 判定为陈旧时读到的锁
 * @returns {'stolen'|'retry'|'blocked'} 抢占结论
 */
function stealStale(lockPath, judged) {
  // 1) 动手前再读一次：内容必须与判定时逐字节一致（缩小「移走别人新锁」的窗口）。
  const again = readLock(lockPath)
  if (again === null) return 'retry'
  if (again.raw !== judged.raw) return 'retry'
  const stalePath = `${lockPath}.stale-${newToken()}`
  try {
    fs.renameSync(lockPath, stalePath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'retry'
    /* EACCES/EPERM：目录不可写（或粘滞位限制）—— 抛给调用方映射成 403 权限错误 */
    throw err
  }
  // 2) inode 校验：rename 走的必须仍是判定时那个文件。
  let renamed = null
  try {
    renamed = fs.statSync(stalePath)
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err
  }
  if (renamed === null || renamed.ino !== judged.stat.ino || renamed.dev !== judged.stat.dev) {
    // 移走的不是判定时的锁（别人刚建的新锁）：尽力放回，绝不继续持有。
    try {
      if (!fs.existsSync(lockPath)) fs.renameSync(stalePath, lockPath)
    } catch (err) {
      console.warn('[message-ops] could not restore a cross-process write lock moved during stale takeover:', err && err.message)
    }
    return 'blocked'
  }
  // 3) 删掉移走的那份（失败不阻塞：锁路径已经空了，残留的是 `.stale-*` 垃圾文件）。
  try {
    fs.unlinkSync(stalePath)
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      console.warn('[message-ops] stale cross-process write lock file could not be removed (it will not block writes):', err && err.message)
    }
  }
  return 'stolen'
}

/**
 * 获取跨进程锁。
 *
 * 顺序：直接排他创建 → 忙则判陈旧 → 陈旧则原子抢占后**重试一次**创建 → 仍失败
 * 就是忙。最多两次 `open(...,'wx')`，不做无限重试（调用方拿到 409 后由客户端
 * 决定是否重试；服务器端排队会占着请求线程，和 0.58.0 的 503 排队语义混在一起
 * 反而更难诊断）。
 * @param {string} lockPath 锁文件路径
 * @param {number} startedAt 本次获取开始时刻（计 contentionMs）
 * @returns {{handle: object|null, contentionMs: number}} 句柄与争用耗时
 */
function acquireLock(lockPath, startedAt) {
  let handle = tryCreate(lockPath)
  if (handle !== null) return { handle, contentionMs: 0 }
  stats.contended += 1
  const judged = readLock(lockPath)
  if (judged === null) {
    // 锁在我们第一次尝试之后、读取之前被释放：再试一次创建，由 O_EXCL 裁决。
    handle = tryCreate(lockPath)
    return { handle, contentionMs: Date.now() - startedAt }
  }
  const reason = staleReasonOf(lockPath, judged)
  if (reason === null) return { handle: null, contentionMs: Date.now() - startedAt }
  const outcome = stealStale(lockPath, judged)
  if (outcome === 'blocked') return { handle: null, contentionMs: Date.now() - startedAt }
  if (outcome === 'stolen') stats.staleStolen += 1
  handle = tryCreate(lockPath)
  return { handle, contentionMs: Date.now() - startedAt }
}

/**
 * 临界区内的持锁自检句柄。
 *
 * 慢写（同机由 `procStart` 保护，跨机时钟/5min 硬上限仍可能被抢）与「锁被替换」
 * 只在真正追加**之前**再读一次锁路径就能发现：token/pid 对不上 → 抛 409
 * `XPROC_LOCK_LOST`，此时调用方还没写任何字节。释放路径的 token 比对仍保留，
 * 两者互补：自检防双写，释放比对防误删。
 * @param {{lockPath: string, token: string}} handle 持锁句柄
 * @returns {{assertOwned: () => void}} 仅暴露自检函数
 */
function createGuard(handle) {
  return {
    assertOwned() {
      const info = readLock(handle.lockPath)
      const content = info === null ? null : info.content
      const owned = content !== null && content.v === 1 && content.token === handle.token && content.pid === process.pid
      if (!owned) throw xprocLockLostError()
    },
  }
}

/**
 * 释放锁：**只删自己那把**（token + pid 都比对得上）。
 *
 * 读不到锁（已被抢占/已删）→ 什么都不做；token/pid 不匹配 → 什么都不做（否则会
 * 删掉抢占者的锁，把「一个人持锁」变成「两个人无锁」）；unlink 失败只 warn ——
 * 锁会因租约过期被回收，抛错反而会把一次成功的写变成 500。
 * @param {{lockPath: string, token: string}} handle 持锁句柄
 * @returns {void}
 */
function releaseLock(handle) {
  const info = readLock(handle.lockPath)
  if (info === null) return
  const content = info.content
  const mine = content !== null && content.v === 1 && content.token === handle.token && content.pid === process.pid
  if (!mine) {
    console.warn('[message-ops] cross-process write lock was taken over by another process; leaving it in place')
    return
  }
  try {
    fs.unlinkSync(handle.lockPath)
    stats.released += 1
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      console.warn('[message-ops] could not release the cross-process write lock (it will be reclaimed as stale):', err && err.message)
    }
  }
}

/**
 * 在跨进程写锁内执行临界区。
 *
 * 与 `write-lock.withWriteLock` 的关系：调用方必须先在进程内锁**之内**调用本函数
 * （`withWriteLock(logPath, () => withXprocLock(logPath, task))`），顺序不能反 ——
 * 进程内锁无超时、跨进程锁可能有 409，先跨进程再进程内会让「本进程的排队」和
 * 「其它进程的持锁」互相遮挡。
 *
 * 任务抛错时锁仍在 `finally` 里释放；锁忙时抛 `xprocLockBusyError()`（409，文案
 * 不含路径），**任务一个字节都还没执行**。
 * @param {string} logPath 会话日志路径（锁文件与它同目录）
 * @param {(guard: {assertOwned: () => void}) => Promise<any>} task 临界区；真正追加
 *   前必须调用 `guard.assertOwned()`（锁已被抢走时抛 409 `XPROC_LOCK_LOST`）
 * @returns {Promise<any>} task 的结果
 * @throws {import('./session-file.js').OpsError} 锁忙（409，`code='XPROC_LOCK_BUSY'`）
 *   或临界区内发现锁已被抢走（409，`code='XPROC_LOCK_LOST'`）
 */
export async function withXprocLock(logPath, task) {
  if (typeof task !== 'function') throw new TypeError('xproc lock task must be a function')
  const lockPath = xprocLockPathOf(logPath)
  const startedAt = Date.now()
  stats.total += 1
  const { handle, contentionMs } = acquireLock(lockPath, startedAt)
  stats.contentionMs += contentionMs
  if (handle === null) throw xprocLockBusyError()
  stats.acquired += 1
  heldLockPaths.add(handle.lockPath)
  try {
    return await task(createGuard(handle))
  } finally {
    heldLockPaths.delete(handle.lockPath)
    releaseLock(handle)
  }
}

/**
 * 观测口（测试/诊断用）：只给计数与毫秒，**不含路径、会话 id 或任何会话内容**。
 *
 * - `acquired`：成功拿到的次数（含抢占陈旧锁后拿到）；
 * - `contended`：第一次排他创建失败（看到别人持锁）的次数；
 * - `staleStolen`：成功抢占陈旧锁的次数；
 * - `released`：按 token 校验通过、成功删除自己锁的次数；
 * - `contentionMs`：所有「发生争用」的获取所耗毫秒总和；
 * - `total`：`withXprocLock` 调用总数。
 * @returns {{acquired:number, contended:number, staleStolen:number, released:number, contentionMs:number, total:number}} 快照
 */
export function xprocLockObservability() {
  return {
    acquired: stats.acquired,
    contended: stats.contended,
    staleStolen: stats.staleStolen,
    released: stats.released,
    contentionMs: stats.contentionMs,
    total: stats.total,
  }
}

/** 清零观测计数（测试用；不动任何锁文件）。 */
export function resetXprocLockObservability() {
  stats.acquired = 0
  stats.contended = 0
  stats.staleStolen = 0
  stats.released = 0
  stats.contentionMs = 0
  stats.total = 0
}

/**
 * 测试钩子：改租约毫秒（`0 < ms` 的有限整数）。生产不调用。
 * @param {number} ms 新的租约（毫秒）
 * @returns {void}
 */
export function setXprocLockStaleMsForTests(ms) {
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new TypeError('staleMs must be a positive integer')
  __staleMs = ms
}

/** 恢复默认租约（测试用）。 */
export function resetXprocLockStaleMsForTests() {
  __staleMs = DEFAULT_XPROC_LOCK_STALE_MS
}

/**
 * 测试钩子：改「同机真实持有者」的硬上限（`0 < ms` 的有限整数）。生产不调用。
 * @param {number} ms 新的硬上限（毫秒）
 * @returns {void}
 */
export function setXprocLockLiveHolderMaxAgeMsForTests(ms) {
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new TypeError('liveHolderMaxAgeMs must be a positive integer')
  __liveHolderMaxAgeMs = ms
}

/** 恢复默认硬上限（测试用）。 */
export function resetXprocLockLiveHolderMaxAgeMsForTests() {
  __liveHolderMaxAgeMs = DEFAULT_XPROC_LOCK_LIVE_HOLDER_MAX_AGE_MS
}
