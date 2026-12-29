#!/usr/bin/env node
/**
 * 清理测试在系统临时目录里留下的夹具目录（0.55.0）。
 *
 * 背景：测试用 `fs.mkdtempSync(path.join(os.tmpdir(), 'mops-…'))` 造隔离 DSH_HOME，
 * 单个用例目录 1–100MB（含 zstd 会话副本）。多数用例跑完不删（node:test 的
 * `t.after` 只覆盖少数文件），实测累积 1 万+ 个目录、把 /tmp（tmpfs）打满过，
 * 进而让 `ENOSPC` 把整个全量套件跑成假红。
 *
 * 本脚本在 `npm test` 之前跑：只删**超过 10 分钟**、名字匹配已知测试前缀的目录，
 * 不动别人正在用的临时文件（并发跑套件时另一进程的夹具不会超过 10 分钟…除非常驻，
 * 所以默认 10 分钟且只看 `mops-` 前缀）。
 *
 * 用法：node scripts/clean-test-residue.mjs [--older-ms <n>] [--dry-run]
 */
import { readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

// 只清本仓库测试产生的前缀（见 test/*.test.js 的 mkdtemp 调用）。
// 0.80.2：实际测试里大量使用 `dsh-msgops-*`、`shadow-attr-*`（以及跨进程锁
// 夹具 `dsh-xproc-lock-*`），旧清单漏掉它们导致 /tmp 里堆了 600+ 个残留目录。
// 0.80.9：`iso-*` 系列前缀（srv5/srvp2/stor5/...）此前不在清单里，崩溃残留永远
// 清不掉；逐个列出本仓库实际使用的前缀，避免误删其它工作流的 `iso-ci*` 目录。
export const PREFIXES = [
  'mops-',
  'dsh-msgops-',
  'shadow-attr-',
  'dsh-xproc-lock-',
  'dsh-message-ops-',
  'message-ops-',
  'iso-compat5-gate-',
  'iso-compatfix-',
  'iso-extreme-robust-',
  'iso-fix-mops-0.80.2-',
  'iso-misuse-api-',
  'iso-sec8-',
  'iso-srv4-unify-',
  'iso-srv5-align-',
  'iso-srv7-',
  'iso-srvp2-',
  'iso-stfix-delete-core-',
  'iso-stor4-',
  'iso-stor5-dir-',
  'iso-stor5-home-',
  'iso-stp2-',
  'iso-stp2-dir-',
  'iso-tr11-',
  'iso-wt7-',
  'iso-sa13-',
  'iso-sa14-',
  'iso-st15-',
  'iso-sa17-',
  'iso-sr18-',
  // 0.80.16：以下夹具此前硬编码 /tmp，绕过 TMPDIR 且未登记前缀；已迁到 makeTempDir。
  'iso-h9-',
  'iso-se11-',
  'iso-xh10-',
  'iso-cf19-',
  'iso-cf20-',
  'iso-cf21-',
  'iso-sh20-',
  'iso-sa22-',
  'iso-sf23-',
  'iso-sf24-',
  'iso-sr25-',
  'iso-sm25-',
  'iso-st26-',
  'iso-ss26-',
  'iso-st27-',
  'iso-qg32-',
]

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (isMain) {
const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const olderIdx = argv.indexOf('--older-ms')
const olderMs = olderIdx >= 0 && argv[olderIdx + 1] ? Number(argv[olderIdx + 1]) : 10 * 60 * 1000
const now = Date.now()
let removed = 0
let bytes = 0
const dir = tmpdir()
let entries = []
try {
  entries = readdirSync(dir, { withFileTypes: true })
} catch {
  process.exit(0)
}
for (const ent of entries) {
  if (!ent.isDirectory()) continue
  if (!PREFIXES.some(p => ent.name.startsWith(p))) continue
  const full = join(dir, ent.name)
  let st
  try {
    st = statSync(full)
  } catch {
    continue
  }
  if (now - st.mtimeMs < olderMs) continue
  if (!dryRun) {
    try {
      rmSync(full, { recursive: true, force: true })
    } catch {
      continue
    }
  }
  removed += 1
  bytes += st.size || 0
}
const mb = (bytes / 1048576).toFixed(1)
console.log(`[clean-test-residue] ${dryRun ? '(dry-run) ' : ''}removed ${removed} dir(s) ~${mb}MB older than ${Math.round(olderMs / 60000)}min in ${dir}`)
}
