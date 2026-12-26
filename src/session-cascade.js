/**
 * 会话谱系（父 → 子代理）索引（0.68.0）。
 *
 * 背景：宿主 0.2.3 没有「会话删除」API，删除是本插件自己搬目录 + 写 archive 墓碑。
 * 而子代理会话（`header.origin === 'subagent'`）**不会出现在侧栏**，父会话目录一旦被
 * 搬走，它们就既没有入口、也无法再通过 `subagents.listDescendants` 被发现（那条路径
 * 要读父会话的 `subagentCatalog` 投影）。所以删除父会话时必须自己把手下的子代理会话
 * 一起处理，否则留下一堆「看不见、删不掉」的孤儿。
 *
 * 与 fork / rewind / side 的区别（重要）：
 *   · subagent 子会话：`header.parentSession` 存在 **且** `header.origin === 'subagent'`
 *     → 默认随父一起删除；
 *   · fork 出来的会话：`header.parentSession` 存在但 `origin` 是 undefined —— 它是
 *     **独立会话**（有自己的侧栏行），父被删后仍然可用，因此**默认不连带**，只在结果里
 *     点名「N 个 fork 未受影响」；
 *   · 0.4 的 `origin: 'rewind'` / `origin: 'side'` 同样是独立会话：**默认不连带**，
 *     结果里分别归入 `rewinds` / `sides`，不再混进 `forks`。
 *
 * 索引来源是**磁盘上的会话头**（`readSessionHeader` 只读前 64KB，不解压正文）：
 * 父会话的 catalog 投影在父目录被搬走后就读不到了，只有 header 是自足的。
 *
 * @module session-cascade
 */
import fs from 'node:fs'
import path from 'node:path'
import { readSessionHeader, sessionsRoot } from './session-file.js'

/** 一次枚举最多扫多少个会话（防御性上限；超出只告警，不影响已扫到的结果）。 */
export const MAX_SCAN_SESSIONS = 5000
/** 谱系深度上限（防环 + 防御畸形数据）。 */
export const MAX_DEPTH = 64

/**
 * DSH 0.4 删除残留目录的中缀（与 `dsh-session-persistence-jsonl/deletion.ts`
 * 的 `DELETION_RESIDUE_INFIX` 同值）。宿主删除会话时先把目录 rename 成
 * `<id>~deleting-<hex>`，该目录已不是会话，下次列举时会被清理。
 */
export const DELETION_RESIDUE_INFIX = '~deleting-'

/**
 * 目录名是否是删除残留（不是会话目录）。
 * @param {string} name 项目目录下的一级目录名
 * @returns {boolean} 含 `~deleting-` 中缀时为 true
 */
export function isDeletionResidue(name) {
  return typeof name === 'string' && name.includes(DELETION_RESIDUE_INFIX)
}

/**
 * 扫一遍 sessions 根，建立「会话 id → 头部信息」与「父 id → 子 id[]」两张表。
 *
 * 只读 header（不解压事件），单个会话读失败就跳过（不阻断整次枚举）。
 * @param {{root?: string, maxSessions?: number}} [options] 可注入 sessions 根与扫描上限（测试用）
 * @returns {{byId: Map<string, {id:string, parentSession:string|null, origin:string|null, dir:string}>, childrenOf: Map<string, string[]>, scanned: number, failed: number, truncated: boolean}}
 */
export function buildLineageIndex(options = {}) {
  const root = options.root || sessionsRoot()
  const maxSessions =
    Number.isSafeInteger(options.maxSessions) && options.maxSessions > 0 ? options.maxSessions : MAX_SCAN_SESSIONS
  const byId = new Map()
  const childrenOf = new Map()
  let scanned = 0
  let failed = 0
  let slugs = []
  try {
    slugs = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return { byId, childrenOf, scanned, failed, truncated: false }
  }
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue
    const slugDir = path.join(root, slug.name)
    let names = []
    try {
      names = fs.readdirSync(slugDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.isDirectory()) continue
      // 0.4 删除残留（`<id>~deleting-<hex>`）已不是会话：残留目录里通常还能读到
      // 旧 header，若把它当真实子代理，父会话删除会去找一个不存在的目录并 404。
      if (isDeletionResidue(name.name)) continue
      if (scanned >= maxSessions) {
        console.warn('[message-ops] lineage scan hit the session cap; cascade may be incomplete')
        return { byId, childrenOf, scanned, failed, truncated: true }
      }
      const dir = path.join(slugDir, name.name)
      let logPath = null
      for (const candidate of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.jsonl.zstd']) {
        const full = path.join(dir, candidate)
        try {
          const st = fs.lstatSync(full)
          if (st.isFile() && !st.isSymbolicLink()) {
            logPath = full
            break
          }
        } catch {
          /* probe next */
        }
      }
      if (!logPath) continue
      scanned += 1
      let header
      try {
        header = readSessionHeader(logPath)
      } catch {
        failed += 1
        continue
      }
      const id = header && typeof header.id === 'string' ? header.id : null
      if (!id) {
        failed += 1
        continue
      }
      // 目录名与 header.id 必须指向同一会话（两种拼写按归一化 id 比较）；
      // 不一致的目录不进入谱系，避免把别的会话错挂到当前父子链上。
      if (normCascadeId(id) !== normCascadeId(name.name)) {
        failed += 1
        continue
      }
      const parentSession = typeof header.parentSession === 'string' && header.parentSession ? header.parentSession : null
      const origin = typeof header.origin === 'string' && header.origin ? header.origin : null
      // 同一 id 可能在多个 slug 下各有一份（历史遗留）：保留先扫到的，记数即可。
      if (!byId.has(id)) byId.set(id, { id, parentSession, origin, dir })
      if (parentSession) {
        const list = childrenOf.get(parentSession) || []
        if (!list.includes(id)) list.push(id)
        childrenOf.set(parentSession, list)
      }
    }
  }
  return { byId, childrenOf, scanned, failed, truncated: false }
}

/**
 * 某个会话的**子代理**后代（不含 fork），按「深先」顺序返回（先孙后子，便于先删叶子）。
 *
 * @param {{byId:Map, childrenOf:Map}} index `buildLineageIndex` 的结果
 * @param {string} rootId 根会话 id
 * @param {{includeFork?: boolean, maxDepth?: number}} [options] `includeFork` 默认 false
 * @returns {{descendants: string[], forks: string[], rewinds: string[], sides: string[], truncated: boolean}}
 *   后代、被排除的 fork / rewind / side、是否超深或索引扫描被上限截断
 */
export function normCascadeId(id) {
  const text = typeof id === 'string' ? id : ''
  return text.startsWith('session-') ? text.slice('session-'.length) : text
}

export function subagentDescendantsOf(index, rootId, options = {}) {
  const includeFork = options.includeFork === true
  const maxDepth = Number.isSafeInteger(options.maxDepth) && options.maxDepth > 0 ? options.maxDepth : MAX_DEPTH
  const descendants = []
  const forks = []
  const rewinds = []
  const sides = []
  // 会话头的 id / parentSession 混用 uuid 与 session-<uuid> 两种拼写；按归一化 id
  // 重建父子表，否则某些子代理会因拼写不一致漏掉。
  const infoByNorm = new Map()
  const childrenByNorm = new Map()
  for (const info of index.byId.values()) {
    if (!info || typeof info.id !== 'string') continue
    infoByNorm.set(normCascadeId(info.id), info)
    if (typeof info.parentSession !== 'string' || info.parentSession === '') continue
    const parentNorm = normCascadeId(info.parentSession)
    const list = childrenByNorm.get(parentNorm) ?? []
    if (!list.includes(info.id)) list.push(info.id)
    childrenByNorm.set(parentNorm, list)
  }
  const seen = new Set([normCascadeId(rootId)])
  let truncated = index && index.truncated === true
  const walk = (id, depth) => {
    if (depth > maxDepth) {
      truncated = true
      return
    }
    const children = childrenByNorm.get(normCascadeId(id)) || []
    for (const childId of children) {
      const key = normCascadeId(childId)
      if (seen.has(key)) continue // 防环
      seen.add(key)
      const info = infoByNorm.get(key)
      const isSubagent = !!info && info.origin === 'subagent'
      if (!isSubagent && !includeFork) {
        // 非 subagent 都是独立会话：不连带，但按 origin 分类点名。
        // 未标 origin（旧 fork）或未知 origin 仍归入 forks 以保持兼容。
        if (info && info.origin === 'rewind') rewinds.push(childId)
        else if (info && info.origin === 'side') sides.push(childId)
        else forks.push(childId)
        continue
      }
      // 深先：先把它的后代放进来，再放它自己。
      walk(childId, depth + 1)
      descendants.push(childId)
    }
  }
  walk(rootId, 0)
  return { descendants, forks, rewinds, sides, truncated }
}

/**
 * Build a lineage index and return the subagent descendants of one session.
 * @param {string} rootId - session id in either spelling.
 * @param {{root?: string, index?: object, includeFork?: boolean, maxDepth?: number}} [options] - optional root/index.
 * @returns {{descendants: string[], forks: string[], rewinds: string[], sides: string[], truncated: boolean}}
 *   descendants in deepest-first order, plus the non-cascaded related sessions grouped by origin.
 */
export function cascadeDescendantsOf(rootId, options = {}) {
  const index =
    options.index ||
    buildLineageIndex({
      root: options.root,
      ...(options.maxSessions !== undefined ? { maxSessions: options.maxSessions } : {}),
    })
  return subagentDescendantsOf(index, rootId, options)
}
