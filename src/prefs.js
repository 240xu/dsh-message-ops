/**
 * 插件自己的**界面偏好**（0.64.0）：目前只有「回收站入口显示位置」。
 *
 * 为什么不走宿主的 settings/config 表单：那需要导出 schemastery `Config` 并让
 * 宿主按 schema 重新校验本插件配置（会牵动既有 maxLogBytes / lockWaitTimeoutMs
 * 的默认值与非法值语义），而这里只是一个纯界面位置；也不会写入 profile 的
 * cordis.patch.yml，卸载插件不会留下配置残留。
 *
 * 文件：`<DSH_HOME>/message-ops/prefs.json`，原子替换（tmp + rename），0600。
 * 损坏/缺字段一律回退默认值并保留原文件（不静默删除用户文件）。
 *
 * @module prefs
 */
import fs from 'node:fs'
import path from 'node:path'
import { resolveDshHome } from './dsh-home.js'

/** 回收站入口的三个显示位置。`settings` 是设置页分区本身，另外两个是快捷入口。 */
export const TRASH_LOCATIONS = Object.freeze(['settings', 'sidebar', 'floating'])
/** 默认值：入口就在设置页里（默认不再显示右下角浮层胶囊）。 */
export const DEFAULT_PREFS = Object.freeze({ v: 1, trashLocation: 'settings' })
/** prefs 文件大小上限（合法偏好只有一行字段；超限按损坏处理，避免同步整份读入）。 */
export const MAX_PREFS_BYTES = 64 * 1024

/** 偏好文件路径（测试通过 DSH_HOME 隔离）。 */
export function prefsPath() {
  return path.join(resolveDshHome(), 'message-ops', 'prefs.json')
}

/**
 * 读偏好；文件缺失、损坏、字段非法都回退默认值（不抛）。
 *
 * @returns {{v:number, trashLocation:string}} 合法偏好（trashLocation 一定在枚举内）
 */
export function readPrefs() {
  const file = prefsPath()
  let info
  try {
    info = fs.lstatSync(file)
    if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_PREFS_BYTES) {
      console.warn(
        '[message-ops] prefs file is invalid or too large, using defaults:',
        info.isSymbolicLink() ? 'symbolic link' : info.isFile() ? `${info.size} bytes` : 'not a regular file',
      )
      return { ...DEFAULT_PREFS }
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ...DEFAULT_PREFS }
    console.warn('[message-ops] prefs read failed:', String((err && err.message) || err))
    return { ...DEFAULT_PREFS }
  }
  let raw
  let fd
  try {
    // O_NOFOLLOW 封住 lstat 与 open 之间的 symlink 替换窗口；O_NONBLOCK 防止
    // 替换成 FIFO 时同步 open 永久阻塞。
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
    )
    const opened = fs.fstatSync(fd)
    if (!opened.isFile() || opened.size > MAX_PREFS_BYTES) {
      console.warn('[message-ops] prefs file is invalid or too large, using defaults:', `${opened.size} bytes`)
      return { ...DEFAULT_PREFS }
    }
    // 有界读取：fstat 后文件若被并发追加，也不能把超过上限的内容整份读入。
    const chunks = []
    let total = 0
    const buffer = Buffer.allocUnsafe(8192)
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (n === 0) break
      total += n
      if (total > MAX_PREFS_BYTES) {
        console.warn('[message-ops] prefs file is invalid or too large, using defaults:', `>${MAX_PREFS_BYTES} bytes`)
        return { ...DEFAULT_PREFS }
      }
      chunks.push(Buffer.from(buffer.subarray(0, n)))
    }
    raw = Buffer.concat(chunks, total).toString('utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ...DEFAULT_PREFS }
    console.warn('[message-ops] prefs read failed:', String((err && err.message) || err))
    return { ...DEFAULT_PREFS }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        /* best effort */
      }
    }
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return normalizePrefs(parsed)
  } catch (err) {
    // 原文件保留：用户/运维可以打开看内容，下一次写入会整体替换。
    console.warn('[message-ops] prefs file is corrupt, using defaults:', String((err && err.message) || err))
    return { ...DEFAULT_PREFS }
  }
}

/**
 * 把任意输入收敛成合法偏好（未知字段丢弃，非法位置回退默认）。
 * @param {object} input 原始对象
 * @returns {{v:number, trashLocation:string}} 合法偏好
 */
export function normalizePrefs(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const location = TRASH_LOCATIONS.includes(src.trashLocation) ? src.trashLocation : DEFAULT_PREFS.trashLocation
  return { v: DEFAULT_PREFS.v, trashLocation: location }
}

/**
 * 写偏好（原子替换）。
 *
 * 写入目标只有偏好文件/tmp 文件，与会话日志无关；`write-entry-invariant` 闸按
 * 「写目标」而不是「文件名单」判定，`prefs-file metadata, not a session log write`
 * 标记就是给那道闸看的。
 *
 * @param {{trashLocation?: string}} patch 要合并的字段（未知字段忽略）
 * @returns {{v:number, trashLocation:string}} 写入后的合法偏好
 * @throws {Error} 磁盘/权限错误（上层用 storageError 映射 403/507/500）
 */
export function writePrefs(patch) {
  // prefs-file metadata, not a session log write
  const next = normalizePrefs({ ...readPrefs(), ...(patch && typeof patch === 'object' ? patch : {}) })
  const file = prefsPath()
  const dir = path.dirname(file)
  ensurePrivateDir(dir)
  const tmpPath = path.join(dir, `.prefs.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`)
  const body = JSON.stringify(next, null, 2) + '\n'
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0)
  let fd
  try {
    fd = fs.openSync(tmpPath, flags, 0o600)
    fs.fchmodSync(fd, 0o600)
    fs.writeFileSync(fd, body)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(tmpPath, file)
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* best effort */ }
    }
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {
      /* best effort：tmp 清不掉不影响错误上报 */
    }
    throw err
  }
  return next
}

/** 创建并收紧目录到 0700（既有目录可能由更宽松 umask 创建）。 */
function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return
  try {
    fs.chmodSync(dir, 0o700)
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) throw err
  }
}
