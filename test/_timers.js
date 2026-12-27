/**
 * 真执行测试的定时器隔离（0.39.0）。
 *
 * 为什么需要：`src/client.js` 里的反馈与兜底刷新都靠 `setTimeout`
 * （toast 3.5s 自清、dock note 4s 淡出、`__refreshSurface` 300ms 尾随、
 * 面板 409 后的 1s/3s/8s 有限重查）。测试进程要等最后一个定时器触发才退出，
 * 一个用例就能把整个测试文件拖慢 4~8s；更糟的是这些回调会在**下一个用例**的
 * 桩环境里执行，把旧 harness 的 fetch/状态混进来（跨用例污染）。
 *
 * 用法：每个用例开头 `const timers = quarantineTimers()`，`finally` 里
 * `timers.restore()` —— 清掉尚未触发的定时器并还原 `globalThis`。
 * 只替换 `setTimeout`/`clearTimeout`；`await new Promise(r => setTimeout(r, ms))`
 * 之类的显式等待照常工作（回调触发时会从待处理集合里摘除）。
 */

/**
 * 隔离全局定时器；返回的对象必须在用例结束时 restore()。
 * @returns {{pending: Set, restore: () => void}} 隔离句柄
 */
export function quarantineTimers() {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const pending = new Set()

  globalThis.setTimeout = (fn, delay) => {
    let timer = null
    timer = realSetTimeout(() => {
      pending.delete(timer)
      if (typeof fn === 'function') fn()
    }, delay)
    pending.add(timer)
    return timer
  }
  globalThis.clearTimeout = timer => {
    pending.delete(timer)
    realClearTimeout(timer)
  }

  return {
    pending,
    restore() {
      for (const timer of pending) realClearTimeout(timer)
      pending.clear()
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    },
  }
}

/**
 * 捕获「延迟类」定时器而不真正等待，由测试显式推进（确定性时序）。
 *
 * 为什么需要：防抖/重试类用例若用 `await sleep(防抖窗口 + ε)` 等真实墙钟，
 * 慢机上一次事件循环延迟就会让断言落空（假红），或者让「尚未发生」类断言
 * 恒真（假绿）。这里只拦截 `[minDelay, maxDelay]` 区间的 `setTimeout`
 * （防抖/重试的典型量级），0ms 调度与更长的超时定时器仍走真实定时器 ——
 * 后者是请求超时（默认 15s），推进它会把请求 abort 掉。
 *
 * @param {{minDelay?: number, maxDelay?: number}} [options] 捕获区间（毫秒）
 * @returns {{pending: Array<{fn: Function, delay: number, cleared: boolean}>,
 *   delays: number[], live: Array, flush: () => Promise<void>, restore: () => void}}
 *   捕获句柄；必须在用例结束时 restore()
 */
export function captureTimers({ minDelay = 100, maxDelay = 5000 } = {}) {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const pending = []

  globalThis.setTimeout = (fn, delay, ...args) => {
    const ms = Number(delay) || 0
    if (ms >= minDelay && ms <= maxDelay) {
      const entry = { fn: () => fn(...args), delay: ms, cleared: false }
      entry.timer = { __captured: true, entry }
      pending.push(entry)
      return entry.timer
    }
    return realSetTimeout(fn, delay, ...args)
  }
  globalThis.clearTimeout = timer => {
    if (timer && timer.__captured) {
      timer.entry.cleared = true
      return
    }
    realClearTimeout(timer)
  }

  const live = () => pending.filter(entry => !entry.cleared)

  return {
    pending,
    get delays() {
      return live().map(entry => entry.delay)
    },
    get live() {
      return live()
    },
    /** 依次执行尚未撤销的捕获回调；每次之间让出真实的 0ms 拍以结算 promise 链。 */
    async flush() {
      for (;;) {
        const entry = live()[0]
        if (!entry) return
        entry.cleared = true
        entry.fn()
        await new Promise(resolve => realSetTimeout(resolve, 0))
      }
    },
    restore() {
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    },
  }
}

/**
 * 轮询直到条件成立（可观测不变量），避免用固定 `sleep(阈值+ε)` 赌事件循环。
 *
 * 条件返回真 → 立刻返回 true；超过 timeoutMs 仍未成立 → 返回 false（由调用方断言）。
 * 每次轮询之间让出真实的 `stepMs` 一拍，让出微任务/渲染。
 * @param {() => (boolean|Promise<boolean>)} condition 条件（可为 async）
 * @param {{timeoutMs?: number, stepMs?: number}} [options] 超时与轮询间隔
 * @returns {Promise<boolean>} 条件是否在超时前成立
 */
export async function waitFor(condition, { timeoutMs = 3000, stepMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return true
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
}


/**
 * 临时把 `Date.now()` 向前拨 `ms`，执行 `fn` 后恢复真实时钟。
 *
 * 用于客户端 `MSG_COALESCE_MS=1000` 读合并窗这类只比较墙钟时间的缓存判定：
 * 真实 `sleep(1100)` 既慢又受调度抖动影响，拨钟让"窗口已过期"成为确定状态
 * （仅影响 Date.now，不改 setTimeout 调度）。
 * @param {number} ms 毫秒偏移
 * @param {() => any} fn 在偏移后的时钟下执行的同步或异步函数
 * @returns {any} fn 的返回值
 */
export function withClockOffset(ms, fn) {
  const realNow = Date.now
  Date.now = () => realNow() + ms
  const restore = () => { Date.now = realNow }
  let result
  try {
    result = fn()
  } catch (error) {
    restore()
    throw error
  }
  if (result && typeof result.then === 'function') return Promise.resolve(result).finally(restore)
  restore()
  return result
}
