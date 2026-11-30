/**
 * 写互斥（0.40.3，srv-audit D7/D8）。
 *
 * 两类写共用一把**按会话**的锁，再加一把按日志路径的细锁：
 * - `withSessionLock(sessionId)`：commit / restore / 回收站移动 / purge 全部串行。
 *   此前回收站模块完全无锁：并发双 delete 会「两次都 archive → 失败方回滚 unarchive
 *   掉成功方的墓碑」并留下 ghost 条目；delete 与 revert 并发会让日志写入丢失
 *   （宿主持有 fd，目录被搬走）。
 * - `withWriteLock(logPath)`：磁盘字节级串行（同会话不同路径理论上不该有，留着无害）。
 *
 * 顺序固定：先 session 后 log。所有调用方必须遵守，否则会死锁。
 */
import { sessionIdVariants } from './session-file.js'

const sessionChains = new Map()
const logChains = new Map()

function chained(map, key, task) {
  const prev = map.get(key) ?? Promise.resolve()
  const run = prev.then(task, task)
  const tail = run.then(
    () => {},
    () => {},
  )
  map.set(key, tail)
  tail.finally(() => {
    if (map.get(key) === tail) map.delete(key)
  })
  return run
}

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

/**
 * 按会话串行（commit/restore/回收站全部写操作）。
 * @param {string} sessionId 会话 id（两种拼写共用同一把锁）
 * @param {() => Promise<any>} task 临界区
 * @returns {Promise<any>} task 的结果
 */
export function withSessionLock(sessionId, task) {
  return chained(sessionChains, 'sid:' + lockKeyOfSessionId(sessionId), task)
}

/**
 * 按日志路径串行（磁盘字节写入）。
 * @param {string} logPath 会话日志路径
 * @param {() => Promise<any>} task 临界区
 * @returns {Promise<any>} task 的结果
 */
export function withWriteLock(logPath, task) {
  return chained(logChains, 'log:' + String(logPath), task)
}
