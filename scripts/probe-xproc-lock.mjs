#!/usr/bin/env node
/**
 * 跨进程写锁实验：两个宿主进程共用同一 `DSH_HOME` 时，插件的 lazy-view 磁盘写
 * 是否会让同一份会话日志损坏。
 *
 * 背景（0.58.0 遗留陈述）：`src/write-lock.js` 的会话锁是**进程内** FIFO 队列；
 * 宿主自己的会话持久层有**跨进程** kernel lease（`session.lock` 上的 flock，
 * 见 `@deepseek-ai/dsh-session-persistence-jsonl` 的 lease 模块），但插件在
 * store-miss / lazy-view 路径上用 `O_APPEND` 直接追加 zstd 帧（`diskAppend`），
 * 既不拿也不看那把 lease。两个宿主进程各持一份自己的进程内锁时，同一会话的
 * 并发写没有任何互斥。
 *
 * 本脚本做的事（可复现、无人工步骤）：
 * 1. 在给定 `DSH_HOME` 下确认/安装本插件到 web profile（`dsh plugin add`）。
 * 2. 用 **同一个 home** 起两个 `dsh web` 实例（默认端口 3094/3095），各自打印
 *    自己的 loopback token；两边都能看到同一批磁盘会话。
 * 3. 每轮新建 N 份会话夹具，每份夹具同时向 A、B 发一对写请求（revert / delete /
 *    restore，且交替使用 `session-<uuid>` 与裸 uuid 两种拼写）。
 * 4. 用插件自己的 `readSessionFile` 解析结果日志：可解析性、撕裂尾、撕裂行、
 *    seq 重复/缺口、marker 区间自洽。
 * 5. 用**宿主自己的校验器**（v4 行准入 → format catalog restore → adopt/fold →
 *    `Session.fromRestore` + `deriveMessages`；与 `test/host-gate.test.js` 同一条
 *    路径）判断宿主是否还认可该日志。
 * 6. 通过每个宿主进程里 `--import` 的观测探针读取各自 `lockObservability()`，
 *    在并发窗口内采样，统计「两个进程同时持锁」的次数。
 * 7. 单独验证宿主的跨进程 lease（一个进程持写句柄时另一个 `open(id,"write")`
 *    必须抛 `SessionAlreadyOwnedError`），并验证插件磁盘写**绕过**它。
 * 8. （0.60.0）同时采样 `xprocLockObservability()`（acquired/contended/staleStolen/
 *    released/contentionMs/total），并在每对结束后检查锁文件是否残留。加了插件级
 *    跨进程写锁之后，期望是：**损坏日志 0 份**，并发对不再「双 200」，失败的写是
 *    409 `XPROC_LOCK_BUSY`（什么都没写）或按顺序成功（先写者持锁期间另一方稍后拿到）。
 *
 * 用法：
 *   node scripts/probe-xproc-lock.mjs [选项]
 *     --rounds <n>        轮数（默认 3）
 *     --pairs <n>         每轮会话数（默认 2）
 *     --home <dir>        隔离的 DSH_HOME（默认系统临时目录；**绝不**默认 $DSH_HOME，
 *                         否则会把本插件装进正在运行的 profile 并改它的 lockfile）
 *     --ports <a,b>       两个宿主端口（默认 3094,3095）
 *     --dsh-host <dir>    宿主安装目录（默认 $DSH_HOST 或最新 /opt/dsh-<ver>）
 *     --json <file>       把完整结果写成 JSON
 *     --keep              保留临时 home 与宿主日志（默认清理）
 *     --fail-on-corruption 出现宿主不认可的日志时以退出码 1 结束
 *
 * 退出码：0 = 实验完成（结果看报告）；1 = `--fail-on-corruption` 且检出损坏；
 *         2 = 环境/启动失败。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PLUGIN_NAME = '@240xu/dsh-message-ops'
const WS_DIR = 'xproc-probe-ws'

/**
 * 宿主 JSONL 持久层的 project 目录键（`projectKey`）。
 *
 * 复刻 `@deepseek-ai/dsh-session-persistence-jsonl` 的 `projectKey`：分隔符折叠成
 * 一个 `-`，`[A-Za-z0-9._-]` 原样，其它字符写成 `~<大写十六进制>`，首部 `-`
 * 去掉后包在 `--` 之间。夹具目录必须落在这里，宿主 `open(id,"write")` 才会把它
 * 认成同一份会话（否则报 header id/cwd 与路径不一致）。
 * @param {string} cwd 会话记录的 cwd
 * @returns {string} sessions 根下的 project 目录名
 */
function projectKeyOf(cwd) {
  let readable = ''
  let separatorRun = false
  for (const ch of String(cwd)) {
    const code = ch.codePointAt(0)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

// ---------------------------------------------------------------------------
// 参数与环境
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  // 0.60.0：默认不再回退 `$DSH_HOME` —— 探针的第一件事是 `dsh plugin add`，回退到
  // 真实 home 会把开发中的插件写进正在运行的 profile（实测踩过）。要复用已装的
  // 临时 home 必须显式 `--home`。
  const out = { rounds: 3, pairs: 2, home: '', ports: [3094, 3095], dshHost: process.env.DSH_HOST || '', json: '', keep: false, fail: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    const next = () => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`missing value for ${a}`)
      return v
    }
    if (a === '--rounds') out.rounds = Number.parseInt(next(), 10)
    else if (a === '--pairs') out.pairs = Number.parseInt(next(), 10)
    else if (a === '--home') out.home = next()
    else if (a === '--ports') out.ports = next().split(',').map(s => Number.parseInt(s, 10))
    else if (a === '--dsh-host') out.dshHost = next()
    else if (a === '--json') out.json = next()
    else if (a === '--keep') out.keep = true
    else if (a === '--fail-on-corruption') out.fail = true
    else if (a === '--help' || a === '-h') {
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0])
      process.exit(0)
    } else throw new Error(`unknown argument: ${a}`)
  }
  if (!Number.isSafeInteger(out.rounds) || out.rounds < 1) throw new Error('--rounds must be >= 1')
  if (!Number.isSafeInteger(out.pairs) || out.pairs < 1) throw new Error('--pairs must be >= 1')
  if (out.ports.length !== 2 || !out.ports.every(p => Number.isSafeInteger(p) && p > 0)) throw new Error('--ports needs two positive integers')
  return out
}

/** 找宿主安装目录：env → 最新 /opt/dsh-<数字> → 已知旧路径。 */
function findHostDir(explicit) {
  const candidates = []
  if (explicit) candidates.push(explicit)
  try {
    const dirs = fs.readdirSync('/opt').filter(n => /^dsh-\d+$/.test(n)).sort((a, b) => Number(b.slice(4)) - Number(a.slice(4)))
    for (const d of dirs) candidates.push(path.join('/opt', d))
  } catch {
    /* /opt unreadable */
  }
  candidates.push('/opt/dsh-0233')
  for (const root of candidates) {
    if (root && fs.existsSync(path.join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'))) return root
  }
  throw new Error('cannot locate a dsh host install; pass --dsh-host <dir> or set DSH_HOST')
}

function pluginInstalled(home) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(home, 'profiles/web/package.json'), 'utf8'))
    return Array.isArray(pkg?.dsh?.profile?.bundles) && pkg.dsh.profile.bundles.includes(PLUGIN_NAME)
  } catch {
    return false
  }
}

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
    let out = ''
    let err = ''
    let timer = null
    if (options.timeout) {
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolve({ code: -2, out, err: err + `\n[timeout after ${options.timeout}ms]` })
      }, options.timeout)
    }
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('error', error => {
      if (timer) clearTimeout(timer)
      reject(error)
    })
    child.on('close', code => {
      if (timer) clearTimeout(timer)
      resolve({ code, out, err })
    })
  })
}

// ---------------------------------------------------------------------------
// 观测探针：宿主进程里 `--import` 这个文件，暴露本进程的 `lockObservability()`。
// 同一个 file URL 的 ESM 模块与插件内部 import 的是**同一实例**，所以计数是
// 插件真实队列的计数。
// ---------------------------------------------------------------------------

const PRELOAD_SOURCE = `import http from 'node:http'
const mod = await import(process.env.PROBE_LOCK_MODULE)
const xproc = await import(process.env.PROBE_XPROC_MODULE)
const port = Number(process.env.PROBE_OBS_PORT)
const server = http.createServer((req, res) => {
  if (req.url !== '/obs') { res.writeHead(404); res.end(); return }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ pid: process.pid, at: Date.now(), lock: mod.lockObservability(), xproc: xproc.xprocLockObservability() }))
})
server.on('error', error => console.error('[probe-xproc] obs server failed:', error && error.message))
server.listen(port, '127.0.0.1')
`

async function obs(port) {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 500)
    const r = await fetch(`http://127.0.0.1:${port}/obs`, { signal: controller.signal })
    clearTimeout(timer)
    if (!r.ok) return null
    return await r.json()
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 会话夹具（v4：header 帧 + 单事件帧，与宿主 0.2.3 的物理布局一致）
// ---------------------------------------------------------------------------

async function makeFixture(home, { withTerminator = true } = {}) {
  const { encodeSessionFile } = await import(pathToFileURL(path.join(REPO, 'src/session-file.js')).href)
  const sid = `session-${randomUUID()}`
  const cwd = path.join(home, WS_DIR)
  const dir = path.join(home, 'sessions', projectKeyOf(cwd), sid)
  fs.mkdirSync(dir, { recursive: true })
  const header = {
    type: 'session',
    version: 4,
    id: sid,
    createdAt: Date.now(),
    cwd,
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'standard',
  }
  let n = 0
  const mid = () => `xproc-${++n}`
  const events = []
  let seq = 0
  const push = (event) => {
    event.seq = seq
    event.time = 1000 + seq
    seq += 1
    events.push(event)
  }
  push({ type: 'turn/start', data: { turn: 1 } })
  push({ type: 'step/start', data: { turn: 1, step: 1 } })
  push({
    type: 'system/message',
    data: { turn: 1, step: 1, message: { id: mid(), role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'You are a helpful assistant.' }] } },
    surfaceOp: 'append',
  })
  for (const i of [1, 2, 3]) {
    push({ type: 'user/message', data: { id: mid(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `question ${i}` }] }, surfaceOp: 'append' })
    push({
      type: 'assistant/message',
      data: { turn: 1, step: 1, stream: [], message: { id: mid(), role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: `answer ${i}` }] } },
      surfaceOp: 'append',
    })
  }
  if (withTerminator) {
    push({ type: 'step/end', data: { turn: 1, step: 1 } })
    push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  }
  const log = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(log, encodeSessionFile(header, events))
  return { sid, dir, log, header, events }
}

// ---------------------------------------------------------------------------
// 宿主自己的校验器（与 test/host-gate.test.js 同一条三层路径）
// ---------------------------------------------------------------------------

async function loadHostValidator(hostDir) {
  const load = rel => import(pathToFileURL(path.join(hostDir, 'node_modules/@deepseek-ai', rel)).href)
  let sessionFormatCatalog, restoreReleasedV4Artifact, assertV4RowAdmission, KNOWN_SESSION_EVENT_TYPES, adoptSessionEvent, foldSurface, Session
  ;({ sessionFormatCatalog } = await load('dsh-session-format-catalog/lib/index.js'))
  ;({ restoreReleasedV4Artifact, assertV4RowAdmission } = await load('dsh-session-format-v3-to-v4/lib/index.js'))
  ;({ KNOWN_SESSION_EVENT_TYPES, adoptSessionEvent, foldSurface, Session } = await load('dsh-session/lib/index.js'))
  return (header, rows) => {
    for (const row of rows) assertV4RowAdmission(row, KNOWN_SESSION_EVENT_TYPES)
    const restore = sessionFormatCatalog.createRestore(header, { recovery: 'strict', validation: 'transformed' })
    for (const row of rows) restore.decodeRow(row)
    const artifact = restore.finish()
    restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES)
    for (const event of artifact.events) adoptSessionEvent(event)
    const folded = foldSurface(artifact.events)
    const session = Session.fromRestore(artifact.header.id, artifact.events, artifact.header, artifact.inheritedEventCount, 'detached')
    const messages = session.deriveMessages()
    return { events: artifact.events.length, nodes: folded.nodes.length, messages: messages.length }
  }
}

// ---------------------------------------------------------------------------
// 两个宿主实例
// ---------------------------------------------------------------------------

async function waitForListen(port, timeoutMs = 30_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const ok = await new Promise(resolve => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        socket.destroy()
        resolve(true)
      })
      socket.on('error', () => resolve(false))
      socket.setTimeout(500, () => {
        socket.destroy()
        resolve(false)
      })
    })
    if (ok) return true
    await new Promise(r => setTimeout(r, 150))
  }
  return false
}

async function waitForToken(logFile, timeoutMs = 30_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const text = fs.readFileSync(logFile, 'utf8')
      const m = /dsh web: (http:\/\/[^\s]+)/.exec(text)
      if (m) return m[1]
    } catch {
      /* not written yet */
    }
    await new Promise(r => setTimeout(r, 100))
  }
  return null
}

/** 取浏览器 auth cookie（host 的 /api 围栏要求）。 */
async function cookieFor(baseUrl, urlWithToken) {
  const r = await fetch(urlWithToken, { redirect: 'manual' })
  const raw = r.headers.getSetCookie ? r.headers.getSetCookie() : []
  const list = raw.length > 0 ? raw : [r.headers.get('set-cookie')].filter(Boolean)
  const found = list.find(c => c && c.includes('='))
  if (!found) throw new Error(`no auth cookie from ${baseUrl}`)
  return found.split(';')[0]
}

function startHost({ nodeArgs, port, home, logFile, env }) {
  const out = fs.openSync(logFile, 'a')
  const child = spawn(process.execPath, [...nodeArgs, '--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', String(port)], {
    env: { ...process.env, DSH_HOME: home, ...env },
    stdio: ['ignore', out, out],
    detached: false,
  })
  fs.closeSync(out)
  return child
}

async function stopHost(child, logFile) {
  if (!child || child.exitCode !== null) return
  child.kill('SIGTERM')
  const exited = await Promise.race([
    new Promise(resolve => child.once('exit', () => resolve(true))),
    new Promise(resolve => setTimeout(() => resolve(false), 6000)),
  ])
  if (!exited) {
    child.kill('SIGKILL')
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve()
      child.once('exit', resolve)
      setTimeout(resolve, 2000)
    })
  }
  void logFile
}

async function portClosed(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.destroy()
      resolve(false)
    })
    socket.on('error', () => resolve(true))
    socket.setTimeout(500, () => {
      socket.destroy()
      resolve(true)
    })
  })
}

// ---------------------------------------------------------------------------
// 分析：插件读侧 + seq/marker 自洽 + 宿主校验
// ---------------------------------------------------------------------------

async function analyzeLog(logPath, header, validateHost) {
  const { readSessionFile } = await import(pathToFileURL(path.join(REPO, 'src/session-file.js')).href)
  const result = { parseable: false, tornTail: null, tornRecords: null, events: null, seq: null, markers: null, host: null }
  let read
  try {
    read = readSessionFile(logPath)
    result.parseable = true
  } catch (error) {
    result.parseError = String((error && error.message) || error).slice(0, 400)
    return result
  }
  result.tornTail = read.tornTail
  result.tornRecords = read.tornRecords
  result.events = read.events.length

  const seqs = []
  const dups = []
  const seen = new Set()
  for (const event of read.events) {
    if (!event || !Number.isSafeInteger(event.seq)) continue
    if (seen.has(event.seq)) dups.push(event.seq)
    else seen.add(event.seq)
    seqs.push(event.seq)
  }
  let gap = null
  for (let i = 0; i < seqs.length; i += 1) {
    if (seqs[i] !== i) {
      gap = { index: i, expected: i, got: seqs[i] }
      break
    }
  }
  result.seq = { count: seqs.length, max: seqs.length > 0 ? Math.max(...seqs) : null, duplicates: [...new Set(dups)], duplicateCount: dups.length, firstGap: gap, dense: dups.length === 0 && gap === null }

  const markers = read.events.filter(e => e && e.type === 'system/message' && e.data && e.data.opsMarker === 'message-ops/v1')
  const malformed = []
  for (const marker of markers) {
    const op = marker.surfaceOp
    const ok = op && op.op === 'replace' && Number.isSafeInteger(op.startSeq) && Number.isSafeInteger(op.endSeq) && op.startSeq <= op.endSeq
    if (!ok) malformed.push({ seq: marker.seq, surfaceOp: op })
    else {
      const sources = Array.isArray(marker.sourceEventSeqs) ? marker.sourceEventSeqs : []
      if (sources.some(s => !Number.isSafeInteger(s))) malformed.push({ seq: marker.seq, sources })
    }
  }
  result.markers = { count: markers.length, malformed, seqs: markers.map(m => m.seq) }

  try {
    result.host = { ok: true, ...validateHost(read.header, read.events) }
  } catch (error) {
    result.host = { ok: false, error: String((error && error.message) || error).slice(0, 500) }
  }
  return result
}

// ---------------------------------------------------------------------------
// 宿主 lease 验证：一个进程持写句柄，另一个 `open(write)` 必须被拒；
// 同一时刻插件的磁盘写必须**仍然成功**（说明它绕过宿主 lease）。
// ---------------------------------------------------------------------------

/** 生成宿主 lease 助手源码（hostDir 在运行时才知道）。 */
function hostleaseSource(hostDir) {
  const cordis = pathToFileURL(path.join(hostDir, 'node_modules/@deepseek-ai/cordis/lib/index.js')).href
  const jsonl = pathToFileURL(path.join(hostDir, 'node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js')).href
  return `import { Context } from ${JSON.stringify(cordis)}
import { JsonlSessionPersistence } from ${JSON.stringify(jsonl)}
const [, , root, sid, mode, holdMs] = process.argv
const p = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
const handle = await p.open(sid, 'write')
console.log('OPENED-WRITE', sid)
if (mode === 'hold') {
  await new Promise(resolve => setTimeout(resolve, Number(holdMs || 4000)))
  await handle.close()
  console.log('CLOSED')
} else if (mode === 'try') {
  await handle.close()
  console.log('OPENED-TOO (unexpected)')
}
process.exit(0)
`
}

/** 生成"尝试写打开、被拒才算通过"的助手源码。 */
function hostleaseRefuseSource(hostDir) {
  const cordis = pathToFileURL(path.join(hostDir, 'node_modules/@deepseek-ai/cordis/lib/index.js')).href
  const jsonl = pathToFileURL(path.join(hostDir, 'node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js')).href
  return `import { Context } from ${JSON.stringify(cordis)}
import { JsonlSessionPersistence } from ${JSON.stringify(jsonl)}
const [, , root, sid] = process.argv
const p = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
try {
  const handle = await p.open(sid, 'write')
  await handle.close()
  console.log('OPENED-TOO (unexpected)')
  process.exit(4)
} catch (error) {
  console.log('REFUSED', error && error.name, error && error.message)
  process.exit(0)
}
`
}

async function probeHostLease({ hostDir, home, fixture, baseA, cookieA }) {
  const helper = path.join(home, '..', 'hostlease-helper.mjs')
  fs.writeFileSync(helper, hostleaseSource(hostDir))
  const tryHelper = path.join(home, '..', 'hostlease-try.mjs')
  fs.writeFileSync(tryHelper, hostleaseRefuseSource(hostDir))
  const root = path.join(home, 'sessions')
  const env = { ...process.env, DSH_HOME: home }
  const holder = spawn(process.execPath, [helper, root, fixture.sid, 'hold', '4000'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let holderOut = ''
  holder.stdout.on('data', d => { holderOut += d })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('holder did not acquire the lease in time')), 10_000)
    holder.stdout.on('data', () => {
      if (holderOut.includes('OPENED-WRITE')) {
        clearTimeout(timer)
        resolve()
      }
    })
    holder.on('error', reject)
  })
  // 第二个宿主写者：必须被跨进程 lease 拒绝
  const second = await run(process.execPath, [tryHelper, root, fixture.sid], { env })
  // 插件磁盘写：同一时刻仍应成功（绕过 lease）
  const pluginWrite = await fetch(`${baseA}/api/message-ops/revert`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieA },
    body: JSON.stringify({ sessionId: fixture.sid, seq: 3 }),
  }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))
  const lockFile = path.join(fixture.dir, 'session.lock')
  const out = {
    lockFileExists: fs.existsSync(lockFile),
    secondWriter: { code: second.code, stdout: second.out.trim().slice(0, 300), stderr: second.err.trim().slice(0, 300) },
    pluginWrite,
  }
  holder.kill('SIGTERM')
  await new Promise(resolve => {
    if (holder.exitCode !== null) return resolve()
    holder.once('exit', resolve)
    setTimeout(resolve, 3000)
  })
  return out
}

const HOSTOPEN_SOURCE = `import { Context } from '__CORDIS__'
import { JsonlSessionPersistence } from '__JSONL__'
const [, , root, sid] = process.argv
const p = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
const out = {}
for (const access of ['read', 'write']) {
  try {
    const handle = await p.open(sid, access)
    out[access] = { ok: true }
    await handle.close()
  } catch (error) {
    out[access] = { ok: false, name: error && error.name, message: String((error && error.message) || error).slice(0, 400) }
  }
}
console.log('HOSTOPEN ' + JSON.stringify(out))
process.exit(0)
`

/**
 * 用宿主自己的持久层打开日志（读/写各一次），确认损坏日志对宿主是否还可读。
 * @param {object} input 宿主目录、home、会话 id
 * @returns {Promise<object>} `{read:{ok,...}, write:{ok,...}}`；启动失败时带 error
 */
async function probeHostOpen({ hostDir, home, sid }) {
  const cordis = pathToFileURL(path.join(hostDir, 'node_modules/@deepseek-ai/cordis/lib/index.js')).href
  const jsonl = pathToFileURL(path.join(hostDir, 'node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js')).href
  const helper = path.join(home, '..', 'hostopen-helper.mjs')
  if (!fs.existsSync(helper)) fs.writeFileSync(helper, HOSTOPEN_SOURCE.replace('__CORDIS__', cordis).replace('__JSONL__', jsonl))
  const result = await run(process.execPath, [helper, path.join(home, 'sessions'), sid], {
    env: { ...process.env, DSH_HOME: home },
    timeout: 20_000,
  })
  const line = result.out.split('\n').find(l => l.startsWith('HOSTOPEN '))
  if (!line) return { error: `host open helper failed (code ${result.code}): ${(result.err || '').slice(0, 300)}` }
  try {
    return JSON.parse(line.slice('HOSTOPEN '.length))
  } catch (error) {
    return { error: String((error && error.message) || error) }
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

let SCRATCH = null
let HOME_PROVIDED = false
let KEEP = false

/** 删除临时 home、观测 preload、宿主日志与 lease/open 助手（失败只告警）。 */
function cleanupScratch() {
  if (KEEP || SCRATCH === null || HOME_PROVIDED) return
  const files = [
    'lock-obs-preload.mjs',
    'hostlease-helper.mjs',
    'hostlease-try.mjs',
    'hostopen-helper.mjs',
    'ports.txt',
    ...SCRATCH.ports.flatMap(port => [`host-${port}.log`, `host-${port + 10000}.log`]),
  ]
  try {
    fs.rmSync(SCRATCH.home, { recursive: true, force: true })
    for (const name of files) fs.rmSync(path.join(SCRATCH.work, name), { force: true })
    console.log(`[cleanup] removed ${SCRATCH.home}`)
    SCRATCH.removed = true
  } catch (error) {
    console.log(`[cleanup] could not remove ${SCRATCH.home}: ${String((error && error.message) || error)}`)
    SCRATCH.removed = false
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  KEEP = args.keep
  HOME_PROVIDED = args.home !== ''
  const hostDir = findHostDir(args.dshHost)
  const bin = path.join(hostDir, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
  const hostVersion = JSON.parse(fs.readFileSync(path.join(hostDir, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8')).version
  const pluginVersion = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version
  const home = args.home || fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-xproc-lock-'))
  fs.mkdirSync(home, { recursive: true })
  const work = path.dirname(home)
  const [portA, portB] = args.ports
  SCRATCH = { home, work, ports: args.ports }
  const logs = { a: path.join(work, `host-${portA}.log`), b: path.join(work, `host-${portB}.log`) }
  const obsPorts = [portA + 10000, portB + 10000]

  const report = {
    at: new Date().toISOString(),
    hostDir,
    hostVersion,
    pluginVersion,
    home,
    ports: { a: portA, b: portB },
    rounds: args.rounds,
    pairs: args.pairs,
    hostStart: null,
    roundsData: [],
    lease: null,
    observability: null,
    cleanup: null,
  }
  SCRATCH.report = report
  const hosts = []
  try {
    // 1. profile 与插件
    if (!pluginInstalled(home)) {
      const added = await run(process.execPath, [bin, 'plugin', '--profile', 'web', 'add', REPO], { env: { ...process.env, DSH_HOME: home } })
      if (added.code !== 0) throw new Error(`dsh plugin add failed (${added.code}): ${added.err.slice(0, 600)}`)
      report.pluginInstall = { installed: true, output: added.out.trim().slice(0, 400) }
    } else {
      report.pluginInstall = { installed: true, cached: true }
    }

    // 2. 观测 preload（宿主进程里暴露 lockObservability）
    const preload = path.join(work, 'lock-obs-preload.mjs')
    fs.writeFileSync(preload, PRELOAD_SOURCE)
    const lockModule = pathToFileURL(path.join(REPO, 'src/write-lock.js')).href
    const xprocModule = pathToFileURL(path.join(REPO, 'src/xproc-lock.js')).href

    // 3. 起两个宿主（同一 home、不同端口）
    const nodeArgs = ['--import', preload, bin]
    fs.writeFileSync(logs.a, '')
    fs.writeFileSync(logs.b, '')
    fs.writeFileSync(path.join(work, 'ports.txt'), `${portA} ${portB}\n`)
    const startA = Date.now()
    hosts.push(
      startHost({
        nodeArgs,
        port: portA,
        home,
        logFile: logs.a,
        env: { PROBE_LOCK_MODULE: lockModule, PROBE_XPROC_MODULE: xprocModule, PROBE_OBS_PORT: String(obsPorts[0]) },
      }),
    )
    const urlA = await waitForToken(logs.a)
    if (!urlA) throw new Error(`host A did not print its URL; log tail:\n${fs.readFileSync(logs.a, 'utf8').slice(-1200)}`)
    const baseA = `http://127.0.0.1:${portA}`
    const cookieA = await cookieFor(baseA, urlA)
    hosts.push(
      startHost({
        nodeArgs,
        port: portB,
        home,
        logFile: logs.b,
        env: { PROBE_LOCK_MODULE: lockModule, PROBE_XPROC_MODULE: xprocModule, PROBE_OBS_PORT: String(obsPorts[1]) },
      }),
    )
    const urlB = await waitForToken(logs.b)
    if (!urlB) throw new Error(`host B did not print its URL; log tail:\n${fs.readFileSync(logs.b, 'utf8').slice(-1200)}`)
    const baseB = `http://127.0.0.1:${portB}`
    const cookieB = await cookieFor(baseB, urlB)
    const [listenA, listenB] = await Promise.all([waitForListen(portA), waitForListen(portB)])
    const obsReadyA = await obs(obsPorts[0])
    const obsReadyB = await obs(obsPorts[1])
    report.hostStart = {
      bothListening: listenA && listenB,
      sameHome: home,
      portConflictOnSecondInstance: null,
      installMs: Date.now() - startA,
      observabilityProbe: { a: obsReadyA !== null, b: obsReadyB !== null, ports: obsPorts },
      urls: { a: urlA.replace(/token=.*/, 'token=<redacted>'), b: urlB.replace(/token=.*/, 'token=<redacted>') },
    }
    // 同一端口第二个实例：宿主没有全局单实例锁，是否只靠 EADDRINUSE 拒绝
    const duplicateStartup = await run(process.execPath, [...nodeArgs, '--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', String(portA)], {
      env: {
        ...process.env,
        DSH_HOME: home,
        PROBE_LOCK_MODULE: lockModule,
        PROBE_XPROC_MODULE: xprocModule,
        PROBE_OBS_PORT: String(obsPorts[0]),
      },
      timeout: 25_000,
    }).catch(error => ({ code: -1, out: '', err: String(error) }))
    report.hostStart.portConflictOnSecondInstance = {
      exitCode: duplicateStartup.code,
      tail: ((duplicateStartup.err || '') + (duplicateStartup.out || ''))
        .split('\n')
        .filter(line => /EADDRINUSE|already in use|port|listen|error/i.test(line))
        .slice(-5)
        .join('\n')
        .slice(0, 800),
    }

    const validateHost = await loadHostValidator(hostDir)
    // 4. 轮次
    const patterns = ['same-revert', 'revert-vs-delete', 'restore-vs-revert']
    for (let round = 1; round <= args.rounds; round += 1) {
      const roundData = { round, pairs: [] }
      for (let pair = 0; pair < args.pairs; pair += 1) {
        const pattern = patterns[(round - 1 + pair) % patterns.length]
        const fixture = await makeFixture(home)
        // 两实例的共同视野：都能列出该会话
        const seenA = await fetch(`${baseA}/api/message-ops/messages?sessionId=${fixture.sid}`, { headers: { cookie: cookieA } }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))
        const seenB = await fetch(`${baseB}/api/message-ops/messages?sessionId=${fixture.sid}`, { headers: { cookie: cookieB } }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))
        // 基线写（顺序执行）：造出 marker，restore 模式用；同时证明走的是磁盘路径
        const baseline = await fetch(`${baseA}/api/message-ops/revert`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: cookieA },
          body: JSON.stringify({ sessionId: fixture.sid, seq: 7 }),
        }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))
        const markerSeq = baseline.body && Number.isSafeInteger(baseline.body.eventSeq) ? baseline.body.eventSeq : null

        const spellingA = pair % 2 === 0 ? fixture.sid : fixture.sid.slice('session-'.length)
        const spellingB = pair % 2 === 0 ? fixture.sid.slice('session-'.length) : fixture.sid
        const requests = []
        if (pattern === 'same-revert') {
          requests.push(post(baseA, cookieA, 'revert', { sessionId: spellingA, seq: 3 }))
          requests.push(post(baseB, cookieB, 'revert', { sessionId: spellingB, seq: 3 }))
        } else if (pattern === 'revert-vs-delete') {
          requests.push(post(baseA, cookieA, 'revert', { sessionId: spellingA, seq: 3 }))
          requests.push(post(baseB, cookieB, 'delete', { sessionId: spellingB, seq: 5 }))
        } else {
          const restoreSeq = Number.isSafeInteger(markerSeq) ? markerSeq : 7
          requests.push(post(baseA, cookieA, 'restore', { sessionId: spellingA, seq: restoreSeq }))
          requests.push(post(baseB, cookieB, 'revert', { sessionId: spellingB, seq: 3 }))
        }

        // 并发窗口内采样两个进程的 lockObservability
        const samples = []
        let polling = true
        const poller = (async () => {
          while (polling) {
            const [a, b] = await Promise.all([obs(obsPorts[0]), obs(obsPorts[1])])
            samples.push({ at: Date.now(), a, b })
            await new Promise(r => setTimeout(r, 5))
          }
        })()
        const started = Date.now()
        const responses = await Promise.all(requests)
        const elapsedMs = Date.now() - started
        polling = false
        await poller

        const analysis = await analyzeLog(fixture.log, fixture.header, validateHost)
        if (analysis.host && analysis.host.ok === false) {
          analysis.hostOpen = await probeHostOpen({ hostDir, home, sid: fixture.sid })
        }
        const bothHeld = samples.filter(s => s.a && s.b && s.a.lock.session.held > 0 && s.b.lock.session.held > 0).length
        const bodyError = r => (r.body && r.body.error ? String(r.body.error) : '')
        const busyResponses = responses.filter(r => r.status === 409 && /another DSH instance is writing this session/.test(bodyError(r)))
        const xprocLockPath = fixture.log + '.mops-write.lock'
        roundData.pairs.push({
          pattern,
          sid: fixture.sid,
          spellings: { a: spellingA.startsWith('session-') ? 'session-<uuid>' : 'bare-uuid', b: spellingB.startsWith('session-') ? 'session-<uuid>' : 'bare-uuid' },
          baseline: { status: baseline.status, disk: baseline.body && baseline.body.disk === true, markerSeq },
          preRaceVisible: { a: seenA.status === 200 && seenA.body && seenA.body.ok === true, b: seenB.status === 200 && seenB.body && seenB.body.ok === true },
          responses: responses.map(r => ({ status: r.status, disk: r.body && r.body.disk === true, ok: r.body && r.body.ok === true, error: r.body && r.body.error ? String(r.body.error).slice(0, 200) : null })),
          statuses: responses.map(r => r.status),
          xprocBusyResponses: busyResponses.length,
          xprocBusyText: busyResponses.length > 0,
          lockLeftover: fs.existsSync(xprocLockPath),
          bothOk: responses.every(r => r.status === 200),
          elapsedMs,
          doubleHoldSamples: bothHeld,
          samples: samples.length,
          analysis,
        })
      }
      report.roundsData.push(roundData)
      const flat = roundData.pairs
      const detail = flat.map(p => `${p.pattern}:${p.responses.map(r => r.status).join('/')}`).join(',')
      console.log(`[round ${round}] ${detail} bothOk=${flat.filter(p => p.bothOk).length}/${flat.length} hostInvalid=${flat.filter(p => p.analysis.host && p.analysis.host.ok === false).length}/${flat.length}`)
    }

    // 5. 宿主 lease 与插件绕过
    const leaseFixture = await makeFixture(home)
    try {
      report.lease = await probeHostLease({ hostDir, home, fixture: leaseFixture, baseA, cookieA })
    } catch (error) {
      report.lease = { error: String((error && error.message) || error).slice(0, 400) }
    }

    // 6. 汇总
    const pairs = report.roundsData.flatMap(r => r.pairs)
    const corrupted = pairs.filter(p => p.analysis.host && p.analysis.host.ok === false)
    const torn = pairs.filter(p => p.analysis.tornTail === true || (p.analysis.tornRecords ?? 0) > 0)
    const dup = pairs.filter(p => p.analysis.seq && p.analysis.seq.duplicates.length > 0)
    const bothOk = pairs.filter(p => p.bothOk)
    const xprocBusyPairs = pairs.filter(p => p.xprocBusyResponses > 0)
    const lockLeaks = pairs.filter(p => p.lockLeftover === true)
    report.summary = {
      pairs: pairs.length,
      bothSucceeded: bothOk.length,
      // 0.60.0 跨进程写锁：把「谁输了」分类 —— 锁忙（什么都没写）vs 锁内重读后的
      // 语义 409（也是安全的：赢家已改日志，输家基于新状态被规划拒绝）。
      xprocBusyPairs: xprocBusyPairs.length,
      xprocBusyResponses: pairs.reduce((sum, p) => sum + p.xprocBusyResponses, 0),
      lockFileLeftovers: lockLeaks.length,
      hostInvalid: corrupted.length,
      hostInvalidRate: pairs.length ? Number((corrupted.length / pairs.length).toFixed(3)) : null,
      duplicateSeqLogs: dup.length,
      tornLogs: torn.length,
      unparseableLogs: pairs.filter(p => p.analysis.parseable === false).length,
      doubleHeldWindows: pairs.reduce((sum, p) => sum + p.doubleHoldSamples, 0),
      hostErrors: [...new Set(corrupted.map(p => p.analysis.host.error).filter(Boolean))].slice(0, 6),
      parsedCleanButHostInvalid: corrupted.filter(p => p.analysis.parseable && p.analysis.tornTail === false && (p.analysis.tornRecords ?? 0) === 0).length,
      hostOpenFailures: corrupted.filter(p => p.analysis.hostOpen && p.analysis.hostOpen.read && p.analysis.hostOpen.read.ok === false).length,
    }
    report.observability = { a: await obs(obsPorts[0]), b: await obs(obsPorts[1]) }
    // 两个宿主各自进程内的跨进程锁计数（acquired/contended/staleStolen/released/
    // contentionMs/total）；只给计数，不带路径或会话 id。
    const xprocA = report.observability.a && report.observability.a.xproc ? report.observability.a.xproc : null
    const xprocB = report.observability.b && report.observability.b.xproc ? report.observability.b.xproc : null
    const sumOf = key => (xprocA ? xprocA[key] : 0) + (xprocB ? xprocB[key] : 0)
    report.summary.xprocLock = xprocA !== null || xprocB !== null
      ? {
          acquired: sumOf('acquired'),
          contended: sumOf('contended'),
          staleStolen: sumOf('staleStolen'),
          released: sumOf('released'),
          contentionMs: sumOf('contentionMs'),
          total: sumOf('total'),
        }
      : null
    console.log(`[summary] pairs=${report.summary.pairs} bothOk=${report.summary.bothSucceeded} hostInvalid=${report.summary.hostInvalid} (rate=${report.summary.hostInvalidRate}) dupSeq=${report.summary.duplicateSeqLogs} torn=${report.summary.tornLogs} doubleHeld=${report.summary.doubleHeldWindows} xprocBusy=${report.summary.xprocBusyResponses} xprocBusyPairs=${report.summary.xprocBusyPairs} lockLeftovers=${report.summary.lockFileLeftovers} xproc=${JSON.stringify(report.summary.xprocLock)}`)
    if (report.summary.hostErrors.length > 0) for (const e of report.summary.hostErrors) console.log(`  host: ${e}`)

    if (args.json) fs.writeFileSync(args.json, JSON.stringify(report, null, 2))
    return { report, args, hosts, home, work, logs, ports: [portA, portB] }
  } finally {
    for (const host of hosts) await stopHost(host, '')
  }
}

async function post(base, cookie, op, body) {
  try {
    const r = await fetch(`${base}/api/message-ops/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    })
    return { status: r.status, body: await r.json().catch(() => null) }
  } catch (error) {
    return { status: 0, body: null, transportError: String((error && error.message) || error) }
  }
}

main().then(async result => {
  const { report, args } = result
  const [portA, portB] = result.ports
  const closed = { a: await portClosed(portA), b: await portClosed(portB) }
  report.cleanup = { hostsStopped: true, portsReleased: closed }
  console.log(`[cleanup] ports released: ${portA}=${closed.a} ${portB}=${closed.b}`)
  if (args.keep || HOME_PROVIDED) {
    console.log(`[cleanup] kept scratch home: ${result.home} (logs: ${result.logs.a}, ${result.logs.b})`)
    report.cleanup.homeRemoved = false
  } else {
    cleanupScratch()
    report.cleanup.homeRemoved = SCRATCH !== null && SCRATCH.removed === true
  }
  if (args.json) fs.writeFileSync(args.json, JSON.stringify(report, null, 2))
  const corrupted = report.summary && report.summary.hostInvalid > 0
  process.exit(args.fail && corrupted ? 1 : 0)
}).catch(error => {
  console.error('[probe-xproc-lock] failed:', error && error.stack ? error.stack : error)
  if (SCRATCH && SCRATCH.report) {
    SCRATCH.report.fatal = String((error && error.stack) || error).slice(0, 2000)
    const json = parseArgs(process.argv.slice(2)).json
    if (json) {
      try {
        fs.writeFileSync(json, JSON.stringify(SCRATCH.report, null, 2))
        console.error(`[probe-xproc-lock] partial report written to ${json}`)
      } catch {
        /* best effort */
      }
    }
  }
  cleanupScratch()
  process.exit(2)
})
