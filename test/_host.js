/**
 * 定位安装版 DSH 宿主（校验器来源）。
 *
 * 0.37.1：宿主升级会换目录（/opt/dsh-0222 → /opt/dsh-0233 …），写死路径会让
 * 「用真实宿主校验器」的测试悄悄变成 skip。这里按 env → 最新 /opt/dsh-<ver>
 * → 已知旧路径 的顺序探测。
 */
import fs from 'node:fs'

function versionOf(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(`${dir}/node_modules/@deepseek-ai/dsh/package.json`, 'utf8'))
    return String(pkg.version || '')
  } catch {
    return ''
  }
}

function candidates() {
  const out = []
  if (process.env.DSH_HOST) out.push(process.env.DSH_HOST)
  let dirs = []
  try {
    dirs = fs.readdirSync('/opt').filter(n => /^dsh-\d+$/.test(n))
  } catch {
    dirs = []
  }
  // 目录名里的数字是宿主代号（0222/0233…），越大越新。
  dirs.sort((a, b) => Number(b.slice(4)) - Number(a.slice(4)))
  for (const d of dirs) out.push('/opt/' + d)
  out.push('/opt/dsh-0222')
  return out
}

/**
 * 探测宿主根目录。
 * @returns {{root: string|null, version: string, hasValidators: boolean}} 结果
 */
export function findHost() {
  for (const root of candidates()) {
    if (!root) continue
    const validators = `${root}/node_modules/@deepseek-ai/dsh-session-format-v3-to-v4/lib/index.js`
    if (!fs.existsSync(validators)) continue
    return { root, version: versionOf(root), hasValidators: true }
  }
  return { root: null, version: '', hasValidators: false }
}
