/**
 * 写互斥（0.40.3，srv-audit D7/D8；0.58.0 加排队超时 / 断连取消 / 观测口）。
 *
 * 两类写共用一把**按会话**的锁，再加一把按日志路径的细锁：
 * - `withSessionLock(sessionId)`：commit / restore / 回收站移动 / purge 全部串行。
 *   0.40.3 之前回收站模块完全无锁：并发双 delete 会「两次都 archive → 失败方回滚
 *   unarchive 掉成功方的墓碑」并留下 ghost 条目；delete 与 revert 并发会让日志写入
 *   丢失（宿主持有 fd，目录被搬走）。
 * - `withWriteLock(logPath)`：磁盘字节级串行（同会话不同路径理论上不该有，留着无害）。
 *
 * 顺序固定：先 session 后 log。所有调用方必须遵守，否则会死锁。
 *
 * 0.58.0（并发面审计第 2 项）：排队**有界**，且等待者可以退出。
 *  - 排队等待超过 `lockWaitTimeoutMs`（cordis config，默认 10s，0 = 不限）→ 等待者
 *    以 503 退出。**只影响等待者**：持锁者的锁不受影响，正在进行的写继续跑到完成
 *    （用队列里「出队即放弃」实现，不是「超时释放别人的锁」）。
 *  - 请求方断开 → 排队中的等待者立刻出队（不占队列位、不拿锁）；若断连恰好发生在
 *    「已出队拿到锁、任务还没开始」的窗口，立即释放；任务**已开始**则不可放弃
 *    （中途停会留半帧），只记 warn 并让写跑完。
 *  - 观测口 `lockObservability()` 只给计数（等待次数/最大等待毫秒/超时次数/队列深度），
 *    不含会话 id、路径或任何会话内容。
 *
 * 断连信号选型（实测，Node 24）：`req.on('close')` 在**正常请求体读完**就触发
 * （服务端响应还没写，实测 +7ms），拿它做取消会把每个正常请求都误取消；真实断连
 * 只有 `res.on('close')` + `!res.writableEnded`（实测 abort 后 +107ms 触发，正常
 * 请求不触发）。信号由调用方（路由层）转换成语义化的 `AbortSignal` 传入。
 *
 * 0.60.0：本模块的两把锁都是**进程内**的。磁盘写路径在 `withWriteLock` 之内再取
 * 一把跨进程锁文件（`src/xproc-lock.js`，方案 B 锁文件 + 租约），用于「同一
 * `DSH_HOME` 上另一个宿主进程也在写同一份日志」的场景；进程内 + 跨进程的嵌套顺序
 * 固定为「先进程内、后跨进程」，不要在本模块里加跨进程逻辑。
 */
import { sessionIdVariants } from './session-file.js'
import { lockWaitTimeoutError, lockAbortedError } from './errors.js'

/** 排队等待的默认上限（毫秒，`config.lockWaitTimeoutMs` 的默认值）。 */
export const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 10_000

/** 当前配置（apply 时写入；测试可经 `_internals.setLockWaitTimeoutMs` 改）。 */
let __waitTimeoutMs = DEFAULT_LOCK_WAIT_TIMEOUT_MS

/**
 * 每个键一条 FIFO 队列：`{ held, waiters }`。空队列立即从 Map 摘掉 —— 否则锁表
 * 会随会话数永久增长（每个会话一条 `{held:false,waiters:[]}`）。
 * @type {Map<string, {held: boolean, waiters: object[]}>}
 */
const sessionQueues = new Map()
const logQueues = new Map()

/** 观测计数（只累计，不含任何标识）。 */
function emptyStats() {
  return { waits: 0, immediate: 0, waitMsLast: 0, waitMsTotal: 0, waitMsMax: 0, timeouts: 0, aborts: 0, abortsAfterStart: 0 }
}
const stats = { session: emptyStats(), log: emptyStats() }

/**
 * 会话锁键 = 不带 `session-` 前缀的规范 id。
 *
 * 0.52.0：客户端常态混用 `session-<uuid>` 与裸 uuid。旧实现拿原始字符串做键，
 * 同一会话的两种拼写落在两把互不相识的锁上：restore 与 trash-delete 并发时，
 * 一方会在另一方把日志目录搬走的**中途**读盘（实测 ENOENT 500）。这里复用
 * `sessionIdVariants`（仓库内「两种拼写」的单点工具）取规范形；**只规范化锁键**，
 * 日志里记录的 id 与写盘路径仍用调用方传入的原拼写。
 * @param {string} sessionId 会话 id（`session-<uuid>` 或裸 uuid）
 * @returns {string} 锁键
 */
function lockKeyOfSessionId(sessionId) {
  const raw = String(sessionId)
  const canonical = sessionIdVariants(raw).find(v => !v.startsWith('session-'))
  return canonical === undefined ? raw : canonical
}

/** 把一次等待计入统计（只记毫秒，不记键）。 */
function accountWait(bucket, waiter) {
  const waited = Date.now() - waiter.queuedAt
  bucket.waitMsLast = waited
  bucket.waitMsTotal += waited
  if (waited > bucket.waitMsMax) bucket.waitMsMax = waited
}

/** 摘掉计时器与 abort 监听（等待者结算路径共用）。 */
function disown(waiter) {
  if (waiter.timer !== null) {
    clearTimeout(waiter.timer)
    waiter.timer = null
  }
  if (waiter.onAbort !== null && waiter.signal) {
    waiter.signal.removeEventListener('abort', waiter.onAbort)
    waiter.onAbort = null
  }
  if (waiter.onAbortAfterStart !== null && waiter.signal) {
    waiter.signal.removeEventListener('abort', waiter.onAbortAfterStart)
    waiter.onAbortAfterStart = null
  }
}

/** 空队列从 Map 摘掉，避免锁表随会话数增长。 */
function prune(map, key, queue) {
  if (!queue.held && queue.waiters.length === 0 && map.get(key) === queue) map.delete(key)
}

/**
 * 把锁交给下一个等待者。
 *
 * `held=true` 期间等待者只排队、不碰锁状态；释放时同步把锁交给队首（而不是让
 * 队首在下一次事件循环里抢），保证「holder 完成 → 下一个开始」之间没有空档。
 * @param {Map<string, {held: boolean, waiters: object[]}>} map 锁表
 * @param {'session'|'log'} kind 统计桶
 * @param {string} key 锁键
 * @param {{held: boolean, waiters: object[]}} queue 队列
 * @param {object} waiter 等待者
 */
function grant(map, kind, key, queue, waiter) {
  waiter.granted = true
  queue.held = true
  disown(waiter)
  const bucket = stats[kind]
  accountWait(bucket, waiter)
  // 任务还没开始：microtask 里再判一次 abort（事件循环里 IO 事件可能插进来）。
  Promise.resolve()
    .then(() => {
      if (waiter.signal && waiter.signal.aborted) {
        bucket.aborts += 1
        waiter.settled = true
        waiter.reject(lockAbortedError())
        release(map, kind, key, queue)
        return undefined
      }
      if (waiter.signal) {
        // 已开始写：断连不能中途放弃（会留半帧），只记 warn，写必须跑完。
        waiter.onAbortAfterStart = () => {
          if (waiter.settled) return
          bucket.abortsAfterStart += 1
          console.warn(
            '[message-ops] client disconnected after the write started; the write cannot be abandoned mid-frame — it will finish in the background',
          )
        }
        waiter.signal.addEventListener('abort', waiter.onAbortAfterStart, { once: true })
      }
      waiter.started = true
      return waiter.task()
    })
    .then(
      value => settle(map, kind, key, queue, waiter, null, value),
      error => settle(map, kind, key, queue, waiter, error),
    )
}

/**
 * 释放锁并调度下一个等待者。
 * @param {Map} map 锁表
 * @param {'session'|'log'} kind 统计桶
 * @param {string} key 锁键
 * @param {object} queue 队列
 */
function release(map, kind, key, queue) {
  queue.held = false
  while (queue.waiters.length > 0) {
    const next = queue.waiters.shift()
    if (next.settled) continue
    grant(map, kind, key, queue, next)
    return
  }
  prune(map, key, queue)
}

/** 任务结算：先放锁再结算 promise（下一个等待者的任务从下一个 microtask 开始）。 */
function settle(map, kind, key, queue, waiter, error, value) {
  if (waiter.settled) return
  waiter.settled = true
  disown(waiter)
  release(map, kind, key, queue)
  if (error) waiter.reject(error)
  else waiter.resolve(value)
}

/**
 * 等待者出队（超时或断连）：**只摘自己**，持锁者的锁不动。
 * @param {Map} map 锁表
 * @param {'session'|'log'} kind 统计桶
 * @param {string} key 锁键
 * @param {object} queue 队列
 * @param {object} waiter 等待者
 * @param {'timeout'|'abort'} reason 退出原因
 */
function dequeue(map, kind, key, queue, waiter, reason) {
  if (waiter.settled) return
  waiter.settled = true
  disown(waiter)
  const at = queue.waiters.indexOf(waiter)
  if (at >= 0) queue.waiters.splice(at, 1)
  const bucket = stats[kind]
  accountWait(bucket, waiter)
  if (reason === 'timeout') {
    bucket.timeouts += 1
    waiter.reject(lockWaitTimeoutError({ sessionId: waiter.sessionId, timeoutMs: waiter.timeoutMs, kind }))
  } else {
    bucket.aborts += 1
    waiter.reject(lockAbortedError())
  }
  prune(map, key, queue)
}

/**
 * 入队/直接执行（两类锁共用同一套排队语义）。
 * @param {Map<string, {held: boolean, waiters: object[]}>} map 锁表
 * @param {'session'|'log'} kind 统计桶
 * @param {string} key 锁键
 * @param {() => Promise<any>} task 临界区
 * @param {{timeoutMs?: number, signal?: AbortSignal, sessionId?: string}} [options] 排队选项
 * @returns {Promise<any>} task 的结果
 */
function enqueue(map, kind, key, task, options) {
  if (typeof task !== 'function') throw new TypeError('lock task must be a function')
  const bucket = stats[kind]
  const signal = (options && options.signal) || null
  const configured = options && Number.isSafeInteger(options.timeoutMs) && options.timeoutMs >= 0 ? options.timeoutMs : __waitTimeoutMs
  const timeoutMs = configured > 0 ? configured : 0
  bucket.waits += 1

  let queue = map.get(key)
  if (queue === undefined) {
    queue = { held: false, waiters: [] }
    map.set(key, queue)
  }
  /** @type {object} */
  const waiter = {
    task,
    signal,
    sessionId: options && options.sessionId,
    timeoutMs,
    queuedAt: Date.now(),
    timer: null,
    onAbort: null,
    onAbortAfterStart: null,
    settled: false,
    granted: false,
    started: false,
    resolve: null,
    reject: null,
  }
  const promise = new Promise((resolve, reject) => {
    waiter.resolve = resolve
    waiter.reject = reject
  })

  if (signal && signal.aborted) {
    bucket.aborts += 1
    waiter.settled = true
    waiter.reject(lockAbortedError())
    prune(map, key, queue)
    return promise
  }
  if (!queue.held && queue.waiters.length === 0) {
    bucket.immediate += 1
    grant(map, kind, key, queue, waiter)
    return promise
  }

  queue.waiters.push(waiter)
  if (signal) {
    waiter.onAbort = () => dequeue(map, kind, key, queue, waiter, 'abort')
    signal.addEventListener('abort', waiter.onAbort, { once: true })
  }
  if (timeoutMs > 0) {
    waiter.timer = setTimeout(() => dequeue(map, kind, key, queue, waiter, 'timeout'), timeoutMs)
  }
  return promise
}

/**
 * 按会话串行（commit/restore/回收站全部写操作）。
 * @param {string} sessionId 会话 id（两种拼写共用同一把锁）
 * @param {() => Promise<any>} task 临界区
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [options] 排队超时（0 = 不限）与断连信号
 * @returns {Promise<any>} task 的结果
 */
export function withSessionLock(sessionId, task, options) {
  const opts = options || {}
  return enqueue(sessionQueues, 'session', 'sid:' + lockKeyOfSessionId(sessionId), task, {
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    sessionId,
  })
}

/**
 * 按日志路径串行（磁盘字节写入）。
 * @param {string} logPath 会话日志路径
 * @param {() => Promise<any>} task 临界区
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [options] 排队超时（0 = 不限）与断连信号
 * @returns {Promise<any>} task 的结果
 */
export function withWriteLock(logPath, task, options) {
  return enqueue(logQueues, 'log', 'log:' + String(logPath), task, options || {})
}

/**
 * 当前排队上限（毫秒；0 = 不限）。`config.lockWaitTimeoutMs` 写入这里。
 * @param {number} ms 非负安全整数
 */
export function setLockWaitTimeoutMs(ms) {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new TypeError('lockWaitTimeoutMs must be a non-negative integer')
  __waitTimeoutMs = ms
}

/**
 * 观测口（测试/诊断用）：只给计数与毫秒，**不含会话 id、路径或任何会话内容**。
 * @returns {{waitTimeoutMs: number, session: object, log: object, totals: object}} 快照
 */
export function lockObservability() {
  const bucket = kind => ({
    waits: stats[kind].waits,
    immediate: stats[kind].immediate,
    waitMsLast: stats[kind].waitMsLast,
    waitMsTotal: stats[kind].waitMsTotal,
    waitMsMax: stats[kind].waitMsMax,
    timeouts: stats[kind].timeouts,
    aborts: stats[kind].aborts,
    abortsAfterStart: stats[kind].abortsAfterStart,
    // 队列深度现场统计（不是累计值）。
    queueDepth: queueDepthOf(kind === 'session' ? sessionQueues : logQueues),
    held: heldCountOf(kind === 'session' ? sessionQueues : logQueues),
  })
  const session = bucket('session')
  const log = bucket('log')
  return {
    waitTimeoutMs: __waitTimeoutMs,
    session,
    log,
    totals: {
      waits: session.waits + log.waits,
      timeouts: session.timeouts + log.timeouts,
      aborts: session.aborts + log.aborts,
      abortsAfterStart: session.abortsAfterStart + log.abortsAfterStart,
      queueDepth: session.queueDepth + log.queueDepth,
      held: session.held + log.held,
    },
  }
}

/** @param {Map} map 锁表 @returns {number} 当前等待者数量 */
function queueDepthOf(map) {
  let depth = 0
  for (const queue of map.values()) depth += queue.waiters.length
  return depth
}

/** @param {Map} map 锁表 @returns {number} 当前持锁的键数量 */
function heldCountOf(map) {
  let held = 0
  for (const queue of map.values()) if (queue.held) held += 1
  return held
}

/** 清零观测计数（测试用；不动队列状态）。 */
export function resetLockObservability() {
  stats.session = emptyStats()
  stats.log = emptyStats()
}
