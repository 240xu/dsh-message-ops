/**
 * 定位安装版 DSH 宿主（校验器来源）。
 *
 * 0.37.1：宿主升级会换目录，写死路径会让「用真实宿主校验器」的测试悄悄变成 skip。
 * 这里按 env（DSH_HOST）→ /opt/dsh-*（数字前缀越大越新，同数字按 mtime/名字）的顺序探测。
 */
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

/**
 * 读取宿主版本。
 *
 * 完整安装可从 `@deepseek-ai/dsh/package.json` 读到；CI 只安装契约测试需要的
 * 子包集合（约 35MB，完整 `@deepseek-ai/dsh` 约 860MB），没有 `dsh` 顶层包时
 * 回退到同一版本线的 `dsh-session` / `dsh-session-format-v3-to-v4`。
 * @param {string|null} root 宿主安装前缀
 * @returns {string} 版本号或空串
 */
export function hostVersion(root) {
  if (!root) return ''
  for (const rel of [
    'node_modules/@deepseek-ai/dsh/package.json',
    'node_modules/@deepseek-ai/dsh-session/package.json',
    'node_modules/@deepseek-ai/dsh-session-format-v3-to-v4/package.json',
  ]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(`${root}/${rel}`, 'utf8'))
      if (pkg.version) return String(pkg.version)
    } catch {
      /* 尝试下一个候选包 */
    }
  }
  return ''
}

function candidates() {
  const out = []
  if (process.env.DSH_HOST) out.push(process.env.DSH_HOST)
  let names = []
  try {
    names = fs.readdirSync('/opt')
  } catch {
    names = []
  }
  // 目录名里的数字是宿主代号（0222/0233/0300/0300rc…），越大越新；
  // 后缀（rc/alpha…）不影响代号，同代号按 mtime 降序、再按名字降序。
  const dirs = names
    .map(name => {
      const m = /^dsh-(\d+)(?:[-._]?([A-Za-z0-9._-]*))?$/.exec(name)
      if (!m) return null
      const full = '/opt/' + name
      let mtime = 0
      try {
        mtime = fs.statSync(full).mtimeMs
      } catch {
        mtime = 0
      }
      return { name, full, code: Number(m[1]), mtime }
    })
    .filter(Boolean)
  dirs.sort((a, b) => b.code - a.code || b.mtime - a.mtime || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
  for (const d of dirs) {
    out.push(d.full)
  }
  return out
}

/**
 * 探测宿主根目录。
 * @returns {{root: string|null, version: string, hasValidators: boolean}} 结果
 */
export function findHost() {
  for (const root of candidates()) {
    if (!root) continue
    const base = `${root}/node_modules/@deepseek-ai`
    const ready =
      fs.existsSync(`${base}/dsh-session/lib/index.js`) &&
      fs.existsSync(`${base}/dsh-session-format-catalog/lib/index.js`) &&
      fs.existsSync(`${base}/dsh-session-format-v3-to-v4/lib/index.js`)
    if (!ready) continue
    return { root, version: hostVersion(root), hasValidators: true }
  }
  return { root: null, version: '', hasValidators: false }
}

/**
 * 加载宿主契约测试需要的校验器与运行时导出。
 *
 * DSH 0.3 起 `foldSurface` / `Session` 从 `dsh-session` 移到了 `dsh-session-store`；
 * 旧宿主没有该包时回退到 `dsh-session` 的旧导出。
 * @param {string} root 宿主根目录
 * @returns {Promise<{
 *   sessionFormatCatalog: object,
 *   restoreReleasedV4Artifact: Function,
 *   assertV4RowAdmission: Function,
 *   KNOWN_SESSION_EVENT_TYPES: object,
 *   adoptSessionEvent: Function,
 *   foldSurface: Function,
 *   Session: Function,
 *   checkSessionLog: Function,
 *   ArraySessionData: Function|undefined,
 * }>} 宿主导出
 */
export async function loadHostModules(root) {
  const base = `${root}/node_modules/@deepseek-ai`
  const load = rel => import(pathToFileURL(`${base}/${rel}`).href)
  const session = await load('dsh-session/lib/index.js')
  const storeRel = 'dsh-session-store/lib/index.js'
  const store = fs.existsSync(`${base}/${storeRel}`) ? await load(storeRel) : {}
  const dataRel = 'dsh-session-data/lib/index.js'
  const sessionData = fs.existsSync(`${base}/${dataRel}`) ? await load(dataRel) : {}
  const { sessionFormatCatalog } = await load('dsh-session-format-catalog/lib/index.js')
  const { restoreReleasedV4Artifact, assertV4RowAdmission } = await load('dsh-session-format-v3-to-v4/lib/index.js')
  return {
    sessionFormatCatalog,
    restoreReleasedV4Artifact,
    assertV4RowAdmission,
    KNOWN_SESSION_EVENT_TYPES: session.KNOWN_SESSION_EVENT_TYPES,
    adoptSessionEvent: session.adoptSessionEvent,
    foldSurface: store.foldSurface ?? session.foldSurface,
    Session: store.Session ?? session.Session,
    checkSessionLog: session.checkSessionLog,
    ArraySessionData: sessionData.ArraySessionData,
  }
}

/**
 * 构造 detached 的恢复态 Session。
 *
 * 0.3 起 `Session.fromRestore` 改为 `Session.fromData(ArraySessionData, { mode: 'restore' })`；
 * 旧宿主仍用 `fromRestore`，两者都按宿主自身的校验/重放语义构造。
 * @param {object} modules {@link loadHostModules} 的返回值
 * @param {object} header 会话头
 * @param {Array} events 事件
 * @param {number} [inheritedEventCount] 继承前缀长度
 * @returns {object} Session 实例
 */
export function restoreDetachedSession(modules, header, events, inheritedEventCount = 0) {
  if (typeof modules.Session.fromRestore === 'function') {
    return modules.Session.fromRestore(header.id, events, header, inheritedEventCount, 'detached')
  }
  const log = modules.checkSessionLog(header.id, header, events, inheritedEventCount, 'snapshot')
  const data = new modules.ArraySessionData(log, undefined)
  return modules.Session.fromData(data, { mode: 'restore' })
}
