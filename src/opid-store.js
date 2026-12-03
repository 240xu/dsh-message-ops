/**
 * 写操作幂等表（0.68.2）。
 *
 * 为什么需要：一次写请求可能「已经成功、但响应丢了」—— 客户端 15s 超时、浏览器
 * 断连、宿主事件循环卡住都会造成这种结果。用户看到报错就再点一次，于是同一次回撤
 * 被写两遍（恢复更是非幂等：重放会追加两份副本，0.66.0 真机事故的一半就是这个）。
 *
 * 做法：客户端为**每一个用户动作**生成一个 `opId`，重试时复用同一个值；服务端在
 * 内存里记「这个 opId 已经执行过，结果是它」，重试直接返回第一次的结果。
 *
 * 边界（如实）：
 *   · 进程内表 —— 进程重启后清空，此时重试会**再执行一次**（安全方向：不会返回错结果，
 *     最坏是多写一次；用户重试本身意味着他认为上一次没成功）；
 *   · 只缓存**成功**结果。失败不缓存：失败后重试应当真的再试（可能这次就好了）；
 *   · LRU + TTL，避免无界增长。
 *
 * @module opid-store
 */

/** 表容量上限（每条只存一个结果对象）。 */
export const OPID_MAX = 512
/** 条目存活时间：超过就忘掉（用户不会 10 分钟后再重试同一个动作）。 */
export const OPID_TTL_MS = 10 * 60 * 1000
/** opId 的长度上限（防御畸形输入）。 */
export const OPID_MAX_LENGTH = 128

/**
 * 极简 LRU：Map 的插入序即访问序，命中时删了重插即为「提升」。
 */
export class OpIdStore {
  constructor({ max = OPID_MAX, ttlMs = OPID_TTL_MS, now = () => Date.now() } = {}) {
    this.max = max
    this.ttlMs = ttlMs
    this.now = now
    this.entries = new Map()
    this.hits = 0
    this.misses = 0
  }

  /** 该 opId 是否合法（字符串、非空、长度受限）。 */
  static isValid(opId) {
    return typeof opId === 'string' && opId.length > 0 && opId.length <= OPID_MAX_LENGTH
  }

  /**
   * 取已缓存的结果。
   * @param {string} opId 动作 id
   * @returns {object|undefined} 首次执行的结果；未命中或已过期返回 undefined
   */
  get(opId) {
    if (!OpIdStore.isValid(opId)) return undefined
    const hit = this.entries.get(opId)
    if (!hit) {
      this.misses += 1
      return undefined
    }
    if (this.now() - hit.at > this.ttlMs) {
      this.entries.delete(opId)
      this.misses += 1
      return undefined
    }
    // LRU 提升
    this.entries.delete(opId)
    this.entries.set(opId, hit)
    this.hits += 1
    return hit.result
  }

  /**
   * 记下成功结果。
   * @param {string} opId 动作 id
   * @param {object} result 首次执行的返回值
   * @returns {void}
   */
  set(opId, result) {
    if (!OpIdStore.isValid(opId)) return
    this.entries.delete(opId)
    this.entries.set(opId, { at: this.now(), result })
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value
      this.entries.delete(oldest)
    }
  }

  /** 观测/测试用：命中与未命中计数。 */
  stats() {
    return { size: this.entries.size, hits: this.hits, misses: this.misses, max: this.max, ttlMs: this.ttlMs }
  }

  /** 清空（测试用）。 */
  clear() {
    this.entries.clear()
    this.hits = 0
    this.misses = 0
  }
}
