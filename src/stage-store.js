/**
 * **待提交动作（stage）** 的持久化（0.66.0）。
 *
 * 背景：DSH 的回撤要往 append-only 日志里追一条 replace 事件，代价随日志大小线性增长
 * （实测 6k 行 354ms、12k 行 552ms、30MB 2.3s）。opencode v1 的做法是把回撤写成
 * **会话状态**（`session.revert`），消息一条不删，等下一次 `prompt()` 才 `cleanup()`；
 * 撤销（`/redo`）因为什么都没删，是免费的。
 *
 * DSH 没有「会话行状态」，因此用一块插件自有的元数据承载同样的语义：
 * `<DSH_HOME>/message-ops/stage/<bare-session-id>.json`。
 * 它**不进会话日志**、不占 seq、不参与派生，也不改变任何既有读接口的结果语义 ——
 * 直到 `commit` 真正落盘。
 *
 * 提交时机（见 index.js）：
 *   ① 用户点「提交」；② 该会话下一次 `agent/pre-step`（发消息前，等价 opencode 的
 *   `prompt() → cleanup()`）；③ `stageCommitDelayMs` 定时兜底。
 * 撤销 = 删掉这个文件（免费 redo）。
 *
 * 失败/异常：文件损坏 → 视为无 stage 并告警（不阻塞读）；过期（默认 24h）在启动期
 * 由 `src/index.js` 的 `sweepStagesOnStart` 删除（它用 `listStages({includeExpired:true})`
 * 拿到过期文件本身）。
 *
 * 写入口约束（与 `test/write-entry-invariant.test.js` 的元数据写者白名单一致）：
 * 本模块只写 `<DSH_HOME>/message-ops/stage/<id>.json` 与其 tmp 文件，**从不**碰会话
 * 日志字节 —— stage-file metadata, not a session log write。
 * @module stage-store
 */
import fs from 'node:fs'
import path from 'node:path'
import { resolveDshHome } from './dsh-home.js'

/** 允许的动作类型：revert（回撤到某条）/ delete（遮蔽单条）/ restore（重放恢复）。 */
export const STAGE_KINDS = Object.freeze(['revert', 'delete', 'restore'])
/** stage 最长存活时间；超过视为「用户早已离开」，由启动期清扫决定提交或丢弃。 */
export const STAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000
/** 默认的「无操作自动提交」延迟（0.66.0 起可配置，见 config.stageCommitDelayMs）。 */
export const DEFAULT_STAGE_COMMIT_DELAY_MS = 10_000
/** stage 文件大小上限（合法 stage 是几百字节的元数据；超限按损坏处理，避免同步整份读入）。 */
export const MAX_STAGE_FILE_BYTES = 64 * 1024
/** 目录与文件名里只允许这些字符（会话 id 是未校验的 branded string，落路径前必须收敛）。 */
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,200}$/

/** stage 目录（测试通过 DSH_HOME 隔离）。 */
export function stageDir() {
  return path.join(resolveDshHome(), 'message-ops', 'stage')
}

/** 会话 id 归一化成文件名用的裸 id（接受 `session-<uuid>` 与裸 uuid 两种拼写）。 */
export function bareStageId(sessionId) {
  const text = String(sessionId == null ? '' : sessionId).trim()
  if (text.startsWith('session-')) return text.slice('session-'.length)
  return text
}

/** stage 文件路径；id 不合法时抛错（绝不把未校验字符串拼进路径）。 */
export function stagePath(sessionId) {
  const bare = bareStageId(sessionId)
  if (!SAFE_ID_RE.test(bare)) throw new Error('invalid sessionId for stage path')
  return path.join(stageDir(), bare + '.json')
}

/** 校验并收敛一个 stage 对象；非法抛错（写入口用），读入口用 `normalizeStage` 返回 null。 */
export function validateStage(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('stage must be an object')
  const kind = String(input.kind || '')
  if (!STAGE_KINDS.includes(kind)) throw new Error(`invalid stage kind (expected ${STAGE_KINDS.join('|')})`)
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
  const bareSid = bareStageId(sessionId)
  if (sessionId.length > 200 || !SAFE_ID_RE.test(bareSid)) throw new Error('invalid stage sessionId')
  if (!Number.isSafeInteger(input.seq) || input.seq < 0) throw new Error('invalid stage seq')
  if (input.upToSeq !== undefined && input.upToSeq !== null && (!Number.isSafeInteger(input.upToSeq) || input.upToSeq < 0)) {
    throw new Error('invalid stage upToSeq')
  }
  const now = Date.now()
  const createdAt = Number.isSafeInteger(input.createdAt) ? input.createdAt : now
  const ttlMs = Number.isSafeInteger(input.ttlMs) && input.ttlMs >= 0 ? input.ttlMs : DEFAULT_STAGE_COMMIT_DELAY_MS
  // 0.66.4（F10）：`ttlMs` 必须落盘。旧实现只存 `commitAt`，读回时用
  // `input.ttlMs ?? 默认 10s` 重算 —— 非默认配置（或 0=关闭）下 commitAt 会漂移 10s。
  const persistedCommitAt = Number.isSafeInteger(input.commitAt) ? input.commitAt : createdAt + ttlMs
  return {
    v: 1,
    sessionId,
    kind,
    seq: input.seq,
    upToSeq: Number.isSafeInteger(input.upToSeq) ? input.upToSeq : null,
    opId: typeof input.opId === 'string' && input.opId.length > 0 && input.opId.length <= 128 ? input.opId : null,
    createdAt,
    ttlMs,
    expiresAt: createdAt + STAGE_MAX_AGE_MS,
    commitAt: persistedCommitAt,
    // 0.69.0：自动提交失败的累计次数（不收敛的 stage 文件不能永久重试，见 index.js）。
    autoAttempts: Number.isSafeInteger(input.autoAttempts) && input.autoAttempts >= 0 ? input.autoAttempts : 0,
  }
}

/** 读一个会话的 stage（缺失/损坏/已过期都返回 null）。 */
/** 已告警过的 stage 路径（0.68.4，冷启动审计 D2/D7）：同一文件只 warn 一次。 */
const stageWarned = new Set()

/** 同一路径只 warn 一次；返回 true 表示本次真的打印了。 */
function warnOnce(file, message, detail) {
  if (stageWarned.has(file)) return false
  stageWarned.add(file)
  console.warn(message, detail)
  return true
}

/** 有界读取 fd（最多 maxBytes；超限返回 null，不把整份文件读进内存）。 */
function readBoundedUtf8(fd, maxBytes) {
  const chunks = []
  let total = 0
  const buffer = Buffer.allocUnsafe(8192)
  for (;;) {
    const n = fs.readSync(fd, buffer, 0, buffer.length, null)
    if (n === 0) break
    total += n
    if (total > maxBytes) return null
    chunks.push(Buffer.from(buffer.subarray(0, n)))
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

/** 目录权限收紧到 0700（既有目录可能由更宽松 umask 创建）。 */
function tightenPrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return
  try {
    fs.chmodSync(dir, 0o700)
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) throw err
  }
}

export function readStage(sessionId, options = {}) {
  let file
  try {
    file = stagePath(sessionId)
  } catch {
    return null
  }
  let fd
  try {
    // O_NOFOLLOW 封住 lstat 与 open 之间的 symlink 替换窗口；O_NONBLOCK 防止
    // 条目被换成 FIFO 时同步 open 永久阻塞；fstat 再判普通文件/大小。
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
    )
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      warnOnce(file, '[message-ops] stage entry is not a regular file, ignoring:', file)
      return null
    }
    if (!(err && err.code === 'ENOENT')) warnOnce(file, '[message-ops] stage stat failed:', String((err && err.message) || err))
    return null
  }
  let raw
  try {
    const info = fs.fstatSync(fd)
    if (!info.isFile()) {
      warnOnce(file, '[message-ops] stage entry is not a regular file, ignoring:', file)
      return null
    }
    if (info.size > MAX_STAGE_FILE_BYTES) {
      warnOnce(file, '[message-ops] stage file is too large, ignoring:', `${info.size} bytes`)
      return null
    }
    raw = readBoundedUtf8(fd, MAX_STAGE_FILE_BYTES)
    if (raw === null) {
      warnOnce(file, '[message-ops] stage file is too large, ignoring:', `>${MAX_STAGE_FILE_BYTES} bytes`)
      return null
    }
  } catch (err) {
    // 没有 stage 是常态；但 EACCES/EIO 之类必须留痕，否则「点回撤毫无反应」无从排查。
    if (!(err && err.code === 'ENOENT')) warnOnce(file, '[message-ops] stage read failed:', String((err && err.message) || err))
    return null
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      /* best effort */
    }
  }
  try {
    const parsed = JSON.parse(raw)
    const stage = validateStage(parsed)
    if (bareStageId(stage.sessionId) !== bareStageId(sessionId)) throw new Error('stage sessionId does not match its file')
    if (Date.now() > stage.expiresAt && !(options && options.allowExpired === true)) return null
    return stage
  } catch (err) {
    warnOnce(file, '[message-ops] stage file is corrupt, ignoring:', String((err && err.message) || err))
    return null
  }
}

/** 原子写 stage（tmp `wx` + fsync 由 rename 之前的写保证；同目录 rename 是原子的）。 */
/** 进程内单调序号：保证「同一毫秒两次写入」不会撞同一 tmp 路径。 */
let tmpSequence = 0

export function writeStage(input) {
  const stage = validateStage(input)
  const file = stagePath(stage.sessionId)
  tightenPrivateDir(path.dirname(stageDir()))
  tightenPrivateDir(stageDir())
  // tmp 名必须**进程内唯一且可重入**：旧实现只用 `pid + Date.now()`，
  // 同一毫秒内两次 stage（两个标签页几乎同时点回滚）会撞同一路径，
  // 第二个 `open(...,'wx')` 抛 EEXIST —— 表现为随机的 500，且第一次的
  // 内容还在 tmp 里没被 rename。序号 + 随机后缀同时解决撞名与跨进程同名。
  tmpSequence = (tmpSequence + 1) % 1_000_000
  const tmp = `${file}.${process.pid}.${Date.now()}.${tmpSequence}.${Math.random().toString(36).slice(2, 8)}.tmp`
  // 独占创建 + O_NOFOLLOW + 0600；写入/关闭都走同一个 fd，避免关闭后按路径重开
  // 被替换成 symlink。未做 fsync（丢失是安全方向；崩溃残留 tmp 不会被 listStages 误读）。
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0)
  let fd
  try {
    fd = fs.openSync(tmp, flags, 0o600)
    fs.fchmodSync(fd, 0o600)
    fs.writeFileSync(fd, JSON.stringify(stage, null, 2) + '\n')
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* best effort */ }
    }
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* tmp 已被 rename 或本就不存在 */
    }
    throw error
  }
  try {
    fs.closeSync(fd)
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* best effort */
    }
    throw error
  }
  return stage
}

/** 删除 stage（撤销/提交后）；返回是否真的删掉了文件。 */
export function clearStage(sessionId) {
  try {
    fs.unlinkSync(stagePath(sessionId))
    return true
  } catch (err) {
    if (err && err.code === 'ENOENT') return false
    throw err
  }
}

/** 列出全部 stage（启动期清扫与设置页诊断用）。 */
export function listStages(options = {}) {
  const includeExpired = options && options.includeExpired === true
  let entries = []
  try {
    entries = fs.readdirSync(stageDir(), { withFileTypes: true })
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) console.warn('[message-ops] stage dir read failed:', String((err && err.message) || err))
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const bare = entry.name.slice(0, -'.json'.length)
    const stage = readStage(bare, { allowExpired: includeExpired })
    if (stage) out.push(stage)
  }
  return out
}

/** 测试用：清空「只告警一次」的路径集合。 */
export function resetStageWarningsForTests() {
  stageWarned.clear()
}

/**
 * 扫描 stage 目录的**原始文件名**（0.68.4，冷启动审计 D2/D3/D4）。
 *
 * `listStages()` 只返回「能解析且 sessionId 合法」的条目 —— 损坏的、缺 `sessionId`
 * 的 stage 因此**永远看不见、也永远清不掉**，每次宿主启动都重复告警（实测 4 次重启
 * 文件 mtime 不变）。启动清扫需要按**磁盘上的文件名**收敛垃圾，所以这里给出原始清单。
 *
 * @returns {{name: string, path: string, bare: string, size: number, mtimeMs: number}[]}
 *   原始文件条目（只含 `.json`，按 mtime 升序）
 */
export function listStageFiles() {
  let entries = []
  try {
    entries = fs.readdirSync(stageDir(), { withFileTypes: true })
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) console.warn('[message-ops] stage dir read failed:', String((err && err.message) || err))
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const full = path.join(stageDir(), entry.name)
    let stat
    try {
      stat = fs.lstatSync(full)
    } catch {
      continue
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue
    out.push({ name: entry.name, path: full, bare: entry.name.slice(0, -'.json'.length), size: stat.size, mtimeMs: stat.mtimeMs })
  }
  out.sort((a, b) => a.mtimeMs - b.mtimeMs)
  return out
}

/** 客户端可见的 stage 摘要（不含内部时间字段之外的东西）。 */
export function stageSummary(stage) {
  if (!stage) return null
  return {
    kind: stage.kind,
    seq: stage.seq,
    upToSeq: stage.upToSeq,
    createdAt: stage.createdAt,
    commitAt: stage.commitAt,
    expiresAt: stage.expiresAt,
  }
}
