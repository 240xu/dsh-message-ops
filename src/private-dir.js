/**
 * 插件私有目录（prefs / stage）的 0700 权限收敛。
 * @module dsh-message-ops/private-dir
 */
import fs from 'node:fs'

/** 创建并收紧目录到 0700（既有目录可能由更宽松 umask 创建）。 */
export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return
  try {
    fs.chmodSync(dir, 0o700)
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) throw err
  }
}
