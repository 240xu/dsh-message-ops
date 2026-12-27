/**
 * 测试临时目录的生命周期助手。
 *
 * 为什么需要：大量测试在模块加载时 `mkdtempSync` 建隔离 DSH_HOME，但从未删除；
 * 一次全量套件在 /tmp 留下约 85 个目录 / 12MB，靠 `scripts/clean-test-residue.mjs`
 * 事后（10 分钟后）清理只能兜底。走这里创建的目录会在本测试文件的 `test.after`
 * 里统一删除；`clean-test-residue.mjs` 仍保留为进程被 SIGKILL 等异常退出的兜底。
 */
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dirs = new Set()

/**
 * 创建本测试文件专属的临时目录，并在文件测试结束时递归删除。
 * @param {string} prefix 临时目录前缀（须带末尾连字符）
 * @returns {string} 已创建的目录绝对路径
 */
export function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.add(dir)
  return dir
}

test.after(() => {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 目录已被测试自行清理或无法删除：不掩盖测试结论 */
    }
  }
  dirs.clear()
})
