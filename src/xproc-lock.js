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
 *  3. 陈旧 → **独占声明后回收**：用 `open(...,'wx')` 独占创建 `<lock>.steal` 声明
 *     文件（内容与本进程持锁记录同格式），只有声明持有者能在再读确认锁路径仍是判定
 *     时那把陈旧锁（内容逐字节一致）后 `unlink` 锁路径，然后**重试一次**获取。
 *     同一把旧锁被多个抢占者同时判定陈旧时，只有一个能创建声明，其余直接得到忙。
 *     声明文件持有者崩溃后会按死 pid / 租约规则被回收。不用「rename 走锁路径 + inode
 *     校验」的原因：ext4 在 unlink 后会立即复用刚释放的 inode，被抢占者刚建的新锁
 *     可能拿到同一个 inode 而被误当成旧锁删掉，出现两个进程同时进临界区。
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
 * 陈旧锁回收只由 `<lock>.steal` 声明的独占创建者执行，回收前后都校验内容，正常
 * 的并发抢占（包括同机死 pid 锁与租约过期锁）由声明串行化，不会移走/删除另一个
 * 抢占者刚建好的新锁。仍存在的理论窗口只在**持锁者其实还活着**的异常路径：跨机
 * 时钟超前或超过 5min 硬上限被判定陈旧时，原持有者可能同时释放并让新的获取者建锁；
 * 极端调度下删除路径与新建锁之间仍可能交错，由临界区内 `assertOwned` 自检或读侧
 * 409 挡住写入，不会静默写坏日志。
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
import { createHash, randomBytes } from 'node:crypto'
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

/**
 * 锁/声明文件最大读取字节数（合法记录只有约 100–200 字节）。
 *
 * 读取走 `open(O_RDONLY|O_NOFOLLOW)` + `fstat` 有界读：超长内容按「不可读锁」处理
 * （按 mtime 宽限后再回收），既不把整份超长文件读进内存，也不允许伪造的合法 JSON
 * 前缀绕过宽限被立即当作陈旧锁抢走。
 */
export const MAX_XPROC_LOCK_FILE_BYTES = 4096

const O_NOFOLLOW = (fs.constants && fs.constants.O_NOFOLLOW) || 0
const O_NONBLOCK = (fs.constants && fs.constants.O_NONBLOCK) || 0
const LOCK_READ_FLAGS = fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK
const LOCK_CREATE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW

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
 * 读锁文件（内容 + fstat 一起给，供陈旧判定）。
 *
 * 内容在文件的生命周期里**只写一次**，所以「先 fstat 后读」不存在读到半更新内容的
 * 问题；只有「创建中」的空文件/半 JSON 需要单独宽限（见 `staleReasonOf`）。
 *
 * 安全约束：`O_NOFOLLOW` 拒绝符号链接（ELOOP 视为不可读，绝不跟随）；`O_NONBLOCK`
 * 防止 FIFO 阻塞；`fstat` 必须确认是普通文件；读取有 `MAX_XPROC_LOCK_FILE_BYTES`
 * 上限（超长内容按 `content=null` 的不可读锁处理，用前缀哈希 + 大小作为内容键）。
 * @param {string} lockPath 锁文件路径
 * @returns {{raw: string|null, content: object|null, stat: fs.Stats, key: string, oversized: boolean}|null} 不存在或不可读条目时 null
 */
function readLock(lockPath) {
  let fd
  try {
    fd = fs.openSync(lockPath, LOCK_READ_FLAGS)
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    if (err && (err.code === 'ELOOP' || err.code === 'ENXIO' || err.code === 'EINVAL' || err.code === 'ENOTDIR' || err.code === 'EISDIR')) {
      // symlink / 非普通目录项 / 特殊文件：不跟随，按不可读条目处理。
      return null
    }
    throw err
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) return null
    const limit = MAX_XPROC_LOCK_FILE_BYTES
    const chunks = []
    const buffer = Buffer.allocUnsafe(1024)
    let total = 0
    let oversized = stat.size > limit
    while (total < limit) {
      const want = Math.min(buffer.length, limit - total)
      const n = fs.readSync(fd, buffer, 0, want, null)
      if (n === 0) break
      total += n
      chunks.push(Buffer.from(buffer.subarray(0, n)))
    }
    const bytes = Buffer.concat(chunks, total)
    if (!oversized && total >= limit) {
      // fstat 时大小恰好 <= 上限，但读满后又增长：再探一个字节确认是否超长。
      const probe = fs.readSync(fd, buffer, 0, 1, null)
      if (probe > 0) oversized = true
    }
    if (oversized) {
      const digest = createHash('sha256').update(bytes).digest('hex')
      return { raw: null, content: null, stat, key: `oversized:${stat.size}:${bytes.length}:${digest}`, oversized: true }
    }
    const raw = bytes.toString('utf8')
    let content = null
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) content = parsed
    } catch {
      content = null
    }
    return { raw, content, stat, key: raw, oversized: false }
  } finally {
    try { fs.closeSync(fd) } catch { /* best effort */ }
  }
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
 * 清理创建失败时属于自己的半成品锁：只删 dev/ino 匹配的真实普通文件，不跟随
 * symlink、不误删已被替换的锁。清理失败只 warn，原始失败仍向上抛。
 * @param {string} lockPath 锁文件路径
 * @param {{dev: number|bigint, ino: number|bigint}} identity 创建 fd 的 fstat 身份
 * @returns {void}
 */
function removeOwnedPartialLock(lockPath, identity) {
  let stat
  try {
    stat = fs.lstatSync(lockPath)
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) {
      console.warn('[message-ops] could not inspect a partially created cross-process write lock:', err && err.message)
    }
    return
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== identity.dev || stat.ino !== identity.ino) return
  try {
    fs.unlinkSync(lockPath)
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) {
      console.warn('[message-ops] could not remove a partially created cross-process write lock:', err && err.message)
    }
  }
}

/**
 * 尝试创建锁文件（排他创建 + 写内容 + 自检）。
 *
 * `O_CREAT|O_EXCL|O_NOFOLLOW` 保证「同一路径同时只有一方创建成功」，且已有 symlink
 * 只得到 EEXIST（绝不跟随写入目标）；创建后 `fchmod(0600)`（不受 umask 影响）+
 * 一次写入 + `fsync`。创建成功后**再读一遍路径**：极端竞态里刚建的锁可能已被另一个
 * 抢占者当陈旧锁移走，此时绝不能继续（返回 null → 忙），这是「双持锁」的最后一道
 * 自检。
 *
 * 创建后写/fchmod/fsync/close 任一步失败：关闭 fd 并立即删除自己刚建出的半成品
 * 锁（仅 fstat dev/ino 匹配的真实普通文件）。否则完整 JSON 已被写入时，另一个
 * 宿主进程会把这条残留锁当成「同机存活持有者」并阻塞到 5min 硬上限。
 * @param {string} lockPath 锁文件路径
 * @returns {{lockPath: string, token: string}|null} 持锁句柄；被同时创建/被抢走时 null
 */
function tryCreate(lockPath) {
  const token = newToken()
  const record = { v: 1, pid: process.pid, host: HOST, startedAt: Date.now(), token }
  if (SELF_PROC_START_TICKS !== null) record.procStart = SELF_PROC_START_TICKS
  let fd
  try {
    fd = fs.openSync(lockPath, LOCK_CREATE_FLAGS, 0o600)
  } catch (err) {
    if (err && (err.code === 'EEXIST' || err.code === 'ELOOP')) return null
    throw err
  }
  let identity = null
  try {
    const stat = fs.fstatSync(fd)
    identity = { dev: stat.dev, ino: stat.ino }
  } catch {
    /* 普通文件 fstat 不应失败；拿不到身份时失败路径不清理，交给宽限回收 */
  }
  let failure = null
  try {
    if (typeof fs.fchmodSync === 'function') fs.fchmodSync(fd, 0o600)
    // lock-file metadata, not a session log write —— 这里写的是锁文件内容（pid/host/
    // 租约/token），不是会话日志字节；会话日志的唯一写入入口仍是 index.js 的
    // diskAppend（test/write-entry-invariant.test.js 的静态闸按「写目标」区分两者）。
    const payload = Buffer.from(JSON.stringify(record), 'utf8')
    let written = 0
    while (written < payload.length) {
      const step = fs.writeSync(fd, payload, written, payload.length - written)
      // 常规文件不会返回 0；返回 0 只可能来自异常 fd，不能死循环，直接失败让调用方
      // 走「锁没建成功」的错误面（锁文件会被清理）。
      if (step === 0) throw new Error('cross-process write lock: short write (0 bytes)')
      written += step
    }
    fs.fsyncSync(fd)
  } catch (err) {
    failure = err
  } finally {
    try {
      fs.closeSync(fd)
    } catch (closeError) {
      if (failure === null) failure = closeError
    }
  }
  if (failure !== null) {
    if (identity !== null) removeOwnedPartialLock(lockPath, identity)
    throw failure
  }
  const check = readLock(lockPath)
  if (check === null || check.content === null || check.content.token !== token) return null
  return { lockPath, token }
}

/** 判断路径本身（不跟随 symlink）是否存在。 */
function pathEntryExists(targetPath) {
  try {
    fs.lstatSync(targetPath)
    return true
  } catch (err) {
    if (err && err.code === 'ENOENT') return false
    return true
  }
}

/**
 * 只删除**真实普通文件**：lstat 确认不是 symlink/目录/FIFO/设备后才 unlink。
 * @param {string} targetPath 目标路径
 * @returns {'unlinked'|'missing'|'not-regular'} 删除结果
 */
function unlinkRegularFile(targetPath) {
  let stat
  try {
    stat = fs.lstatSync(targetPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'missing'
    throw err
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return 'not-regular'
  try {
    fs.unlinkSync(targetPath)
    return 'unlinked'
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'missing'
    throw err
  }
}

/**
 * 对真实普通文件收紧权限（O_NOFOLLOW 打开 + fchmod；失败吞掉，仅用于回收前收紧）。
 * @param {string} targetPath 目标路径
 * @param {number} mode 目标权限
 * @returns {void}
 */
function tightenRegularFileMode(targetPath, mode) {
  let fd
  try {
    fd = fs.openSync(targetPath, LOCK_READ_FLAGS)
  } catch {
    return
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) return
    try { fs.fchmodSync(fd, mode) } catch { /* best effort */ }
  } catch {
    /* best effort */
  } finally {
    try { fs.closeSync(fd) } catch { /* best effort */ }
  }
}

/**
 * 陈旧锁抢占声明后缀（`<lock>.steal`）。
 *
 * 声明文件用 `O_EXCL` 独占创建，保证同一把陈旧锁同时只有一个抢占者能删除它；
 * 声明内容与锁记录同格式，崩溃残留按死 pid / 租约规则回收。
 */
const STEAL_CLAIM_SUFFIX = '.steal'

/** 崩溃残留 `.steal.dead-*` 的最小清理年龄（毫秒）：远大于任何单次抢占操作。 */
export const DEAD_CLAIM_MIN_AGE_MS = 60 * 60 * 1000
/** 单次机会式清扫最多检查的候选文件数。 */
export const MAX_DEAD_CLAIM_SWEEP = 16

/**
 * 清理本日志锁前缀下陈旧的 `.steal.dead-*`、历史/手工 `.dead-*` 与旧抢占
 * `.stale-*` 残留（文件系统级 best-effort）。
 *
 * 只扫描锁文件同目录、文件名以 `<锁名>.steal.dead-`（当前抢占声明回收命名）、
 * `<锁名>.dead-`（0.80.11 起测试/手工与旧版可能遗留的命名）或 `<锁名>.stale-`
 * （0.60.0–0.80.7 用 rename 移走陈旧锁后残留的旧抢占垃圾）开头的条目；lstat 必须
 * 是真实普通文件（symlink/目录/FIFO 一律跳过），用 O_NOFOLLOW 打开并核对 fstat
 * dev/ino 与 mtime 后才 unlink；mtime 新于阈值或超过上限数量的条目保留。删除失败
 * 只跳过，不抛出、不影响锁获取。
 * @param {string} lockPath 锁文件路径
 * @param {{now?: number, maxAgeMs?: number, maxFiles?: number}} [options] 仅测试/诊断注入
 * @returns {{removed: number, inspected: number}} 清理计数
 */
function sweepDeadClaimsForLockPath(lockPath, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0 ? options.maxAgeMs : DEAD_CLAIM_MIN_AGE_MS
  const maxFiles =
    Number.isSafeInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : MAX_DEAD_CLAIM_SWEEP
  const dir = path.dirname(lockPath)
  const base = path.basename(lockPath)
  const deadPrefixes = [`${base}${STEAL_CLAIM_SUFFIX}.dead-`, `${base}.dead-`, `${base}.stale-`]
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return { removed: 0, inspected: 0 }
  }
  const candidates = entries
    .map(entry => entry.name)
    .filter(name => {
      for (const prefix of deadPrefixes) {
        if (!name.startsWith(prefix)) continue
        const suffix = name.slice(prefix.length)
        if (suffix.length > 0 && /^[0-9A-Za-z._-]+$/.test(suffix)) return true
      }
      return false
    })
    .slice(0, maxFiles)
  let removed = 0
  let inspected = 0
  for (const name of candidates) {
    inspected += 1
    const target = path.join(dir, name)
    let st
    try {
      st = fs.lstatSync(target)
    } catch {
      continue
    }
    if (!st.isFile() || st.isSymbolicLink()) continue
    if (now - st.mtimeMs <= maxAgeMs) continue
    let fd
    try {
      fd = fs.openSync(target, LOCK_READ_FLAGS)
    } catch {
      continue
    }
    let verified = false
    try {
      const fst = fs.fstatSync(fd)
      verified =
        fst.isFile() &&
        fst.dev === st.dev &&
        fst.ino === st.ino &&
        now - fst.mtimeMs > maxAgeMs
    } catch {
      verified = false
    } finally {
      try { fs.closeSync(fd) } catch { /* best effort */ }
    }
    if (!verified) continue
    try {
      const again = fs.lstatSync(target)
      if (!again.isFile() || again.isSymbolicLink() || again.dev !== st.dev || again.ino !== st.ino) continue
      fs.unlinkSync(target)
      removed += 1
    } catch {
      /* ENOENT / 并发替换 / 权限不足：留给下次机会式清扫 */
    }
  }
  return { removed, inspected }
}

/**
 * 显式 janitor：清理某条会话日志锁旁的陈旧 `.steal.dead-*` 孤儿。
 * @param {string} logPath 会话日志路径（与锁文件同目录）
 * @param {{now?: number, maxAgeMs?: number, maxFiles?: number}} [options] 仅测试/诊断注入
 * @returns {{removed: number, inspected: number}} 清理计数
 */
export function sweepDeadXprocClaims(logPath, options = {}) {
  return sweepDeadClaimsForLockPath(xprocLockPathOf(logPath), options)
}

/**
 * 独占取得陈旧锁的抢占声明。
 *
 * 同一把陈旧锁被两个抢占者同时判定为陈旧时，只有一个能创建声明文件，另一方直接
 * 得到 `null`（本次按忙处理）。已有声明若是死进程/过期残留，先把它 rename 走并
 * 逐字节核对内容；若移走的是别人刚建的新声明则尝试放回，不继续抢占。
 * 目录不可写等权限错误原样抛出（调用方映射 403）。
 * @param {string} lockPath 锁文件路径
 * @returns {{lockPath: string, token: string}|null} 声明句柄；被占用时 null
 */
function acquireStealClaim(lockPath) {
  const claimPath = lockPath + STEAL_CLAIM_SUFFIX
  const claim = tryCreate(claimPath)
  if (claim !== null) return claim
  const existing = readLock(claimPath)
  if (existing === null) return tryCreate(claimPath)
  if (staleReasonOf(claimPath, existing) === null) return null
  const movedPath = `${claimPath}.dead-${newToken()}`
  try {
    fs.renameSync(claimPath, movedPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return tryCreate(claimPath)
    throw err
  }
  const moved = readLock(movedPath)
  if (moved === null || moved.key !== existing.key) {
    try {
      if (!pathEntryExists(claimPath)) fs.renameSync(movedPath, claimPath)
    } catch (err) {
      console.warn('[message-ops] could not restore a cross-process write lock claim moved during stale takeover:', err && err.message)
    }
    return null
  }
  // 回收文件权限同样收紧到 0600（旧版本/外部预置的陈旧声明可能是 0644）。
  tightenRegularFileMode(movedPath, 0o600)
  try {
    const outcome = unlinkRegularFile(movedPath)
    if (outcome === 'not-regular') {
      console.warn('[message-ops] stale cross-process write lock claim is not a regular file; leaving it in place')
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      console.warn('[message-ops] stale cross-process write lock claim could not be removed:', err && err.message)
    }
  }
  return tryCreate(claimPath)
}

/**
 * 释放抢占声明（只删自己 token/pid 对得上的那份）。
 * @param {{lockPath: string, token: string}} claim 声明句柄
 * @returns {void}
 */
function releaseStealClaim(claim) {
  const info = readLock(claim.lockPath)
  if (info === null) return
  const content = info.content
  if (content === null || content.v !== 1 || content.token !== claim.token || content.pid !== process.pid) return
  try {
    const outcome = unlinkRegularFile(claim.lockPath)
    if (outcome === 'not-regular') {
      console.warn('[message-ops] could not release the cross-process write lock claim (not a regular file; leaving it in place)')
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      console.warn('[message-ops] could not release the cross-process write lock claim (it will be reclaimed as stale):', err && err.message)
    }
  }
}

/**
 * 抢占陈旧锁（声明串行化 + 内容复核 + 删除锁路径）。
 *
 * 为什么不再用 rename + inode 校验：ext4 在 unlink 后会立即复用刚释放的 inode，
 * 被抢占者新建的锁可能恰好拿到旧锁的 inode，inode 校验会把它误判成旧锁删掉，
 * 导致两个进程同时进入临界区。这里用 `<lock>.steal` 声明独占串行化抢占，并在
 * 删除前按内容逐字节复核锁路径仍是判定时那把陈旧锁。
 * 返回语义：`'stolen'` = 已删掉陈旧锁（可重试获取）；`'retry'` = 陈旧锁已消失/已变
 * （重试获取，由 O_EXCL 裁决）；`'blocked'` = 另一个抢占者持有声明（放弃本次抢占，
 * 返回忙）。
 *
 * 声明创建/删除的 `EACCES`/`EPERM` **原样抛出**：那通常只可能是目录不可写/粘滞位
 * 属主限制，调用方要映射成 403 + 「修权限」指引，不能误报成「锁忙 409」。
 * @param {string} lockPath 锁文件路径
 * @param {{raw: string, content: object|null, stat: fs.Stats}} judged 判定为陈旧时读到的锁
 * @returns {'stolen'|'retry'|'blocked'} 抢占结论
 */
function stealStale(lockPath, judged) {
  const claim = acquireStealClaim(lockPath)
  if (claim === null) return 'blocked'
  heldLockPaths.add(claim.lockPath)
  try {
    // 1) 声明下再读一次：锁路径必须仍是判定时那把陈旧锁（内容逐字节一致）。
    const again = readLock(lockPath)
    if (again === null) return 'retry'
    if (again.key !== judged.key) return 'retry'
    // 2) 删除前确认声明仍属于本进程，避免陈旧声明回收竞态把控制权交给别人。
    const claimInfo = readLock(claim.lockPath)
    const claimContent = claimInfo === null ? null : claimInfo.content
    if (claimContent === null || claimContent.v !== 1 || claimContent.token !== claim.token || claimContent.pid !== process.pid) {
      return 'blocked'
    }
    // 3) 锁路径上仍是判定时的陈旧锁；声明保证没有别的抢占者并发删除它。
    //    只删真实普通文件：判定与删除之间被换成 symlink/特殊文件时保持原样并按忙退出。
    try {
      const outcome = unlinkRegularFile(lockPath)
      if (outcome === 'missing') return 'retry'
      if (outcome === 'not-regular') return 'blocked'
    } catch (err) {
      if (err && err.code === 'ENOENT') return 'retry'
      throw err
    }
    return 'stolen'
  } finally {
    heldLockPaths.delete(claim.lockPath)
    releaseStealClaim(claim)
  }
}

/**
 * 获取跨进程锁。
 *
 * 顺序：直接排他创建 → 忙则判陈旧 → 陈旧则抢占（声明串行化）后**重试一次**创建 → 仍失败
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
  let info
  try {
    info = readLock(handle.lockPath)
  } catch (err) {
    // 释放是 best-effort：锁文件权限被改/目录不可读时不能让一次已成功的写入
    // 变成 500（任务结果必须保留），残留锁由租约过期回收。
    console.warn('[message-ops] could not inspect the cross-process write lock while releasing it (it will be reclaimed as stale):', err && err.message)
    return
  }
  if (info === null) return
  const content = info.content
  const mine = content !== null && content.v === 1 && content.token === handle.token && content.pid === process.pid
  if (!mine) {
    console.warn('[message-ops] cross-process write lock was taken over by another process; leaving it in place')
    return
  }
  try {
    const outcome = unlinkRegularFile(handle.lockPath)
    if (outcome === 'unlinked') {
      stats.released += 1
    } else if (outcome === 'not-regular') {
      console.warn('[message-ops] could not release the cross-process write lock (path is not a regular file; leaving it in place)')
    }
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
  sweepDeadClaimsForLockPath(lockPath)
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
