/**
 * 0.45.0（srv-audit D25/D26）：写入单点不变量。
 *
 * 插件对宿主会话的写入必须只经两条入口：
 *   - 磁盘：`runDiskWrite` → `diskAppend`（src/index.js）
 *   - live：`runLiveScript` → `applyScriptLive`（src/ops-write.js）
 * `session.append(...)` 只允许出现在这两个模块里。旧实现 `ops-core.applyRestore`
 * 是第三条直写路径（生产 0 调用、仅 parity 基线），0.45.0 已迁到
 * test/_legacy-apply-restore.js（测试资产），本用例防止它复活或新增别的直写点。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const SRC_DIR = new URL('../src/', import.meta.url)
// ops-core.applySurfaceReplace 是 replace 语义的唯一所有者（只被 ops-write 调用），
// 与两条入口并列白名单；新增任何别的 .append 调用都必须改写本清单。
const ALLOWED = new Set(['index.js', 'ops-write.js', 'ops-core.js'])

function sourceFiles(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      // client/*.js 是浏览器侧代码（不接触宿主 session），单独排除
      if (entry.name === 'client') continue
      out.push(...sourceFiles(path.join(dir, entry.name)))
      continue
    }
    if (entry.name.endsWith('.js')) out.push(path.join(dir, entry.name))
  }
  return out
}

test('session.append 只允许出现在白名单模块（两条写入口 + replace 唯一所有者）', () => {
  const offenders = []
  for (const file of sourceFiles(SRC_DIR.pathname)) {
    const rel = path.basename(file)
    const text = fs.readFileSync(file, 'utf8')
    // 排除注释里的提及（行首 `//` 或 `*`）
    const hits = text
      .split('\n')
      .filter(line => !/^\s*(?:\/\/|\*)/.test(line))
      .filter(line => /\.append\s*\(/.test(line))
    if (hits.length > 0 && !ALLOWED.has(rel)) offenders.push(`${rel}: ${hits.length} 处 → ${hits[0].trim().slice(0, 80)}`)
  }
  assert.deepEqual(offenders, [], '直写入口只能有两个，发现额外入口: ' + offenders.join(' | '))
})

test('ops-core 不再导出 applyRestore（旧直写基线已迁到 test/）', async () => {
  const { applyRestore, ...rest } = await import('../src/ops-core.js')
  assert.equal(applyRestore, undefined, 'src/ops-core.js 不得再导出 applyRestore')
  assert.ok(Object.keys(rest).length > 0, '模块本身仍有导出（防误读空模块）')
})

/**
 * 会话日志之外的**元数据写者**：允许写，但判据是**写目标**，不是「这个文件免检」。
 *
 * `src/xproc-lock.js` 写的是 `<日志路径>.mops-write.lock`（跨进程写锁的 pid/host/
 * 租约/token），与会话日志字节无关。对它做三条机械约束，任何一条被破坏都按
 * 「新的日志写入口」处理：
 *  1. 每个字节写 API 的目标只能是锁文件 fd / 锁路径（`fd`、`lockPath`、
 *     `handle.lockPath`）——写 `logPath`（会话日志本身）会立刻被抓；
 *  2. 不得引入 `session-file.js`（不能从会话 id 推出会话日志路径）；
 *  3. 必须带 `lock-file metadata, not a session log write` 标记（显式声明用途）。
 */
const METADATA_WRITERS = new Map([
  [
    'xproc-lock.js',
    {
      marker: 'lock-file metadata, not a session log write',
      // 写 API 的第一个实参只允许锁文件 fd / 锁路径本身
      target: /\(\s*(?:fd|lockPath|handle\.lockPath)\s*[,)]/,
    },
  ],
  [
    'stage-store.js',
    {
      // 0.66.0（opencode 级回撤）：待提交动作的 stage 元数据。只写
      // <DSH_HOME>/message-ops/stage/<id>.json 与其 tmp 文件，与会话日志字节无关。
      // 0.80.9：写路径改为 O_EXCL|O_NOFOLLOW 打开的 fd（防 symlink/TOCTOU），
      // fd 只可能来自该 tmp/file 路径。
      marker: 'stage-file metadata, not a session log write',
      target: /\(\s*(?:fd|tmp|file)\s*[,)]/,
    },
  ],
  [
    'prefs.js',
    {
      // 0.64.0：界面偏好（回收站入口显示位置）。只写 <DSH_HOME>/message-ops/prefs.json
      // 与其 tmp 文件，与会话日志字节无关；不允许从会话 id 推日志路径。
      // 0.80.9：写路径改为 O_EXCL|O_NOFOLLOW 打开的 fd（防 symlink/TOCTOU）。
      marker: 'prefs-file metadata, not a session log write',
      target: /\(\s*(?:fd|tmpPath|file)\s*[,)]/,
    },
  ],
])
const WRITE_API_RE = /writeFileSync|appendFileSync|createWriteStream|writeSync/
const SESSION_FILE_IMPORT_RE = /from\s+['"]\.\/session-file\.js['"]/

test('磁盘写唯一入口是 diskAppend：不得在 index.js 之外直接写日志字节', () => {
  // 写字节的可疑形态：writeFileSync/writeSync 指向 session 日志；只允许 index.js 的磁盘写函数族。
  const offenders = []
  for (const file of sourceFiles(SRC_DIR.pathname)) {
    const rel = path.basename(file)
    if (rel === 'index.js' || rel === 'session-file.js') continue // 编码器本身 + 唯一写入口
    if (rel === 'session-trash.js') continue // 回收站目录/清单的搬移与 manifest 写，不是会话日志字节
    const text = fs.readFileSync(file, 'utf8')
    const hits = text
      .split('\n')
      .filter(line => !/^\s*(?:\/\/|\*)/.test(line))
      .filter(line => WRITE_API_RE.test(line))
    if (hits.length === 0) continue
    const metadata = METADATA_WRITERS.get(rel)
    if (metadata === undefined) {
      offenders.push(`${rel}: ${hits[0].trim().slice(0, 80)}`)
      continue
    }
    if (!text.includes(metadata.marker)) {
      offenders.push(`${rel}: 元数据写者必须带 "${metadata.marker}" 标记（否则无法与日志写区分）`)
      continue
    }
    if (SESSION_FILE_IMPORT_RE.test(text)) {
      offenders.push(`${rel}: 元数据写者不得引入 session-file（不能从会话 id 推日志路径）`)
      continue
    }
    for (const line of hits) {
      if (!metadata.target.test(line)) offenders.push(`${rel}: 写目标不是锁文件路径 → ${line.trim().slice(0, 100)}`)
    }
  }
  assert.deepEqual(offenders, [], '发现额外的磁盘写入口: ' + offenders.join(' | '))
})
