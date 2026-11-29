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
