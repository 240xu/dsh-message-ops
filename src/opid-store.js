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
 * 深拷贝幂等结果，避免调用方修改嵌套字段污染缓存或下一次命中。
 * 结果应是可 JSON 序列化的普通对象；遇到不可克隆值（函数/循环）时退回 JSON 往返。
 * @param {any} value 待隔离的值
 * @returns {any} 独立副本
 */
export function cloneIdempotentResult(value) {
  if (value === null || typeof value !== 'object') return value
  try {
    return structuredClone(value)
  } catch {
    try {
      return JSON.parse(JSON.stringify(value))
    } catch {
      return value
    }
  }
}

/**
 * 两个幂等指纹是否匹配。
 *
 * 0.80.5：stage/commit 把 stage 代际作为 `|stage:<identity>` 后缀纳入指纹。
 * 同 stage 期间两侧都有后缀，身份不同即冲突；stage 提交后文件被清掉（无后缀），
 * 旧 opId 的重试仍能命中首次结果。
 * @param {string} stored 已缓存/在途指纹
 * @param {string|null} incoming 本次请求指纹
 * @returns {boolean} 是否视为同一动作
 */
function fingerprintMatches(stored, incoming) {
  if (incoming === null) return true
  if (stored === incoming) return true
  const split = value => {
    const at = value.lastIndexOf('|stage:')
    return at === -1 ? { base: value, stage: null } : { base: value.slice(0, at), stage: value.slice(at + '|stage:'.length) }
  }
  const a = split(stored)
  const b = split(incoming)
  if (a.base !== b.base) return false
  return a.stage === null || b.stage === null
}

/**
 * 同一 opId 被用于**不同请求**（路由 / 会话 / 参数不同）时抛出。
 *
 * 这不是「重试」：重试必须复用同一动作的同一组参数。静默返回首次结果会让一个
 * 完全不同的操作假装成功（跨端点/跨会话复用 opId 曾这样返回 200）；静默再执行
 * 一遍又等于丢掉幂等保护。因此冲突必须显式拒绝。
 */
export class OpIdConflictError extends Error {
  constructor(opId) {
    super(`opId ${JSON.stringify(String(opId))} was already used for a different request; use a new opId for a different action or parameters`)
    this.name = 'OpIdConflictError'
    this.code = 'OPID_CONFLICT'
    this.status = 409
  }
}

/**
 * 极简 LRU：Map 的插入序即访问序，命中时删了重插即为「提升」。
 */
export class OpIdStore {
  constructor({ max = OPID_MAX, ttlMs = OPID_TTL_MS, now = () => Date.now() } = {}) {
    this.max = max
    this.ttlMs = ttlMs
    this.now = now
    this.entries = new Map()
    /** opId → { fingerprint, promise }：在途执行（并发同键共享结果）。 */
    this.inFlight = new Map()
    /** clear() 递增；旧世代在途任务完成后不得回填新表。 */
    this.generation = 0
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
    return cloneIdempotentResult(hit.result)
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
    this.entries.set(opId, { at: this.now(), result: cloneIdempotentResult(result) })
    this.trim()
  }

  /**
   * 以「作用域指纹 + 在途合并」执行一次动作。
   *
   * - 已完成且指纹相同 → 返回首次结果（`idempotent:true`）；
   * - 已完成但指纹不同 → 抛 `OpIdConflictError`（不返回假成功、不重复执行）；
   * - 在途且指纹相同 → 等待同一 Promise（`idempotent:true`，只执行一次）；
   * - 在途但指纹不同 → 抛 `OpIdConflictError`；
   * - 未命中 → 作为领导者执行，成功才缓存（失败不缓存，重试会真的再试）。
   *
   * @param {string} opId 动作 id
   * @param {string|null} fingerprint 请求作用域指纹（路由 + 归一化 sessionId + 参数）
   * @param {Function} task 真正的执行函数（返回结果对象）
   * @returns {Promise<{result:object, idempotent:boolean}>} 结果与是否幂等命中
   */
  async run(opId, fingerprint, task) {
    if (!OpIdStore.isValid(opId)) return { result: await task(), idempotent: false }
    const fp = typeof fingerprint === 'string' ? fingerprint : null
    const hit = this.entries.get(opId)
    if (hit) {
      if (this.now() - hit.at > this.ttlMs) {
        this.entries.delete(opId)
      } else {
        if (typeof hit.fingerprint === 'string' && !fingerprintMatches(hit.fingerprint, fp)) {
          throw new OpIdConflictError(opId)
        }
        this.entries.delete(opId)
        this.entries.set(opId, hit)
        this.hits += 1
        return { result: cloneIdempotentResult(hit.result), idempotent: true }
      }
    }
    const pending = this.inFlight.get(opId)
    if (pending) {
      if (typeof pending.fingerprint === 'string' && !fingerprintMatches(pending.fingerprint, fp)) {
        throw new OpIdConflictError(opId)
      }
      this.hits += 1
      const result = await pending.promise
      return { result: cloneIdempotentResult(result), idempotent: true }
    }
    const generation = this.generation
    const promise = Promise.resolve().then(task)
    const entry = { fingerprint: fp, promise }
    this.inFlight.set(opId, entry)
    try {
      const result = await promise
      if (this.inFlight.get(opId) === entry) this.inFlight.delete(opId)
      if (this.generation === generation) {
        this.entries.delete(opId)
        this.entries.set(opId, { at: this.now(), result: cloneIdempotentResult(result), ...(fp === null ? {} : { fingerprint: fp }) })
        this.trim()
      }
      return { result: cloneIdempotentResult(result), idempotent: false }
    } catch (error) {
      if (this.inFlight.get(opId) === entry) this.inFlight.delete(opId)
      throw error
    }
  }

  /** 裁掉超出容量的最旧条目。 */
  trim() {
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value
      this.entries.delete(oldest)
    }
  }

  /** 观测/测试用：命中与未命中计数。 */
  stats() {
    return {
      size: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      inFlight: this.inFlight.size,
      max: this.max,
      ttlMs: this.ttlMs,
    }
  }

  /** 清空（测试用）。 */
  clear() {
    this.entries.clear()
    this.inFlight.clear()
    this.generation += 1
    this.hits = 0
    this.misses = 0
  }
}
