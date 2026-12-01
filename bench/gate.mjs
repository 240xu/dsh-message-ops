#!/usr/bin/env node
/**
 * bench/gate.mjs — 性能闸（CI + 手动 `npm run bench:gate`），超限即 exit 1。
 *
 * 为什么存在：0.53–0.56 引入的派生缓存（48 条 / 估算 96MB）与尾窗缓存（2 条 /
 * 估算 48MB）此前只有一次性 `bench/*.mjs` 测量，没有机器闸；「内存翻倍、派生退化、
 * 尾窗缓存失效不生效」都不会让 CI 变红。本文件把它们收成 5 组可复现检查，全部用
 * `scripts/make-bench-fixture.mjs` 的确定性夹具，并在同一进程内取基线/比值：
 *
 *  1. 派生缓存内存：填 4 份 5000 行夹具后，条数 ≤48、估算字节 ≤96MB、RSS 增量 ≤300MB；
 *  2. 派生热读：1000 行夹具 `opsList` 热态 5 次取中位，p50 ≤50ms；
 *  3. 尾窗缓存：同一超大会话连续 2 次 `opsList({tailWindow:true})` 必须命中
 *     （`tailCacheStats().hits` +1、`computes` 不增、只允许 64KB 标题头探测读盘），
 *     命中 ≤20ms；两个不同超大会话后仍保留 2 条（上限 2 条不被击穿）；
 *  4. 增量化：`bench/incremental.mjs` 的 revert+restore 应用 ≤200ms，且 ≤ 同进程
 *     全量重算 ×0.5（相对预算，CI 慢机同比例放大）；
 *  5. 面板载荷：12000 行夹具 compact 每行 ≤900B（口径同 `test/compact-payload-budget`）。
 *
 * 抖动策略：绝对阈值一律给宽（本地实测的 5–60×），关键判据尽量用比值/命中计数；
 * 计时前都有一次预热，取中位或多次最小值。
 *
 * 输出：
 *   node bench/gate.mjs            # 人类摘要 + 末尾一行 JSON
 *   node bench/gate.mjs --json     # 仅 JSON（CI 用，失败时同样打印 measurements）
 *   node bench/gate.mjs --list     # 只列检查项与阈值，不测量
 *   node bench/gate.mjs --keep     # 保留临时 DSH_HOME（调试夹具）
 *
 * 关于 `deriveCacheStats()` / `tailCacheStats()`：`tailCacheStats` 是 src 已有的观测口；
 * `deriveCacheStats` 在 src 中**不存在**（src 本轮禁止修改），因此这里的同名本地函数
 * 用现成的 `_internals` 观测面（`derivedCache` / `derivedCacheBytes()` /
 * `derivedBytesOf()` / `DERIVED_CACHE_MAX*`）拼出等价统计。
 *
 * 纯离线：只写临时目录、不读真实会话、不调 HTTP。夹具生成与 `bench/incremental.mjs`
 * 复用现有实现，不改它们的语义。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const SELF = fileURLToPath(import.meta.url)
const REPO_ROOT = path.resolve(path.dirname(SELF), '..')
const FIXTURE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'make-bench-fixture.mjs')
const INCREMENTAL_SCRIPT = path.join(REPO_ROOT, 'bench', 'incremental.mjs')

// ---------------------------------------------------------------------------
// 阈值。绝对阈值按「本地实测 × 5–60 的 CI 余量」定；比值阈值按「回归必须被抓住、
// 正常抖动不误报」定（取 2× 而不是 10×，因为增量与全量的比值本身有 10× 量级余量）。
// ---------------------------------------------------------------------------
const LIMITS = {
  /** `DERIVED_CACHE_MAX`（src/index.js）。 */
  derivedEntries: 48,
  /** `DERIVED_CACHE_MAX_BYTES` = 96MB（估算口径同 estimateDerivedBytes）。 */
  derivedBytes: 96 * 1024 * 1024,
  /** 4 份 5000 行夹具必须全部驻留（防「预算被击穿后悄悄淘汰」被当成通过）。 */
  derivedRetained: 4,
  /** 4 份夹具载入的进程 RSS 增量上限。 */
  rssDelta: 300 * 1024 * 1024,
  /** 热读 p50：本地 ~0.6ms，给 CI 慢机 80× 余量。 */
  hotReadP50Ms: 50,
  /** 尾窗命中耗时：本地 ~0.7ms（含 64KB 标题头探测），给 28× 余量。 */
  tailHitMs: 20,
  /** 命中时允许的读盘字节：只允许 readSessionHeader 的 64KB 探测，不得重读尾窗。 */
  tailHitBytes: 64 * 1024 + 1024,
  /** `TAIL_CACHE_MAX`（src/index.js）。 */
  tailMaxEntries: 2,
  /** 沿用 CI 既有阈值（bench/incremental.mjs 20k 事件）。 */
  incrementalTotalMs: 200,
  /** 增量 ≤ 全量重建 × 0.5（即比值 ≥ 2）。 */
  incrementalRatio: 2,
  /** compact 每行字节（口径同 test/compact-payload-budget.test.js）。 */
  compactBytesPerRow: 900,
}

// ---------------------------------------------------------------------------
// fs 调用计数：必须在 import `src/` 之前打补丁 —— index.js 在模块顶层
// `import { stat as statFile } from 'node:fs/promises'` 拿到的是当时的方法引用；
// readSessionTail 走 `fs.promises.open` + FileHandle.read，readSessionHeader 走
// openSync/readSync。目的：尾窗缓存命中时证明「没有重读窗口」。
// ---------------------------------------------------------------------------
const io = { readBytes: 0, readCalls: 0, opens: 0 }

function patchFsForCounting() {
  const origOpen = fs.promises.open
  fs.promises.open = async function (...args) {
    const handle = await origOpen.apply(this, args)
    io.opens += 1
    const origRead = handle.read.bind(handle)
    return new Proxy(handle, {
      get(target, prop) {
        if (prop === 'read') {
          return async (...readArgs) => {
            const result = await origRead(...readArgs)
            io.readBytes += result.bytesRead || 0
            io.readCalls += 1
            return result
          }
        }
        const value = target[prop]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  const origOpenSync = fs.openSync
  fs.openSync = function (...args) {
    io.opens += 1
    return origOpenSync.apply(this, args)
  }
  const origReadSync = fs.readSync
  fs.readSync = function (...args) {
    const bytes = origReadSync.apply(this, args)
    io.readBytes += bytes
    io.readCalls += 1
    return bytes
  }
}

const resetIo = () => {
  io.readBytes = 0
  io.readCalls = 0
  io.opens = 0
}

// ---------------------------------------------------------------------------
// `--expose-gc` 才能把「常驻」与「垃圾」分开量（同 bench/memory.mjs、bench/tail-cache.mjs
// 的既有做法）；不带就带 flag 重起自己。
// ---------------------------------------------------------------------------
const CLI_ARGS = process.argv.slice(2)
const LIST_ONLY = CLI_ARGS.includes('--list')
if (!LIST_ONLY && typeof global.gc !== 'function') {
  const child = spawnSync(process.execPath, ['--expose-gc', SELF, ...CLI_ARGS], { stdio: 'inherit', env: process.env })
  process.exit(child.status === null ? 1 : child.status)
}

let _internals = null
let makeFixture = null
if (!LIST_ONLY) {
  patchFsForCounting()
  _internals = (await import('../src/index.js'))._internals
  makeFixture = (await import(pathToFileURL(FIXTURE_SCRIPT).href)).makeFixture
}

const ctx = { get: () => undefined }

/** 本地版 `deriveCacheStats()`：用 `_internals` 现有观测面拼等价统计。 */
function deriveCacheStats() {
  const items = []
  for (const [logPath, entry] of _internals.derivedCache) {
    const value = entry && entry.value
    items.push({
      sessionId: path.basename(path.dirname(logPath)),
      mtimeMs: entry && Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : null,
      size: entry && Number.isFinite(entry.size) ? entry.size : null,
      bytes: value ? _internals.derivedBytesOf(value) || 0 : 0,
      messages: value && Array.isArray(value.messages) ? value.messages.length : null,
    })
  }
  return {
    entries: _internals.derivedCache.size,
    bytes: _internals.derivedCacheBytes(),
    maxEntries: _internals.DERIVED_CACHE_MAX,
    maxBytes: _internals.DERIVED_CACHE_MAX_BYTES,
    items,
  }
}

const round = (value, digits = 2) => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}
const mb = value => round(value / 1048576, 1)
const median = values => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]
}

/** 检查项定义（--list 与实际测量共用同一份，避免两处漂移）。 */
const CHECK_DEFS = [
  { name: 'derived-cache-entries', group: '派生缓存内存', unit: 'entries', limit: `≤ ${LIMITS.derivedEntries}`, describe: `4 份 5000 行夹具载入后派生缓存条数上限 ${LIMITS.derivedEntries}` },
  { name: 'derived-cache-bytes', group: '派生缓存内存', unit: 'bytes', limit: `≤ ${mb(LIMITS.derivedBytes)}MB`, describe: '派生缓存估算字节上限 96MB（estimateDerivedBytes 口径）' },
  { name: 'derived-cache-retained', group: '派生缓存内存', unit: 'fixtures', limit: `== ${LIMITS.derivedRetained}`, describe: '4 份夹具必须全部驻留（预算击穿/淘汰过早会暴露）' },
  { name: 'rss-delta', group: '派生缓存内存', unit: 'bytes', limit: `≤ ${mb(LIMITS.rssDelta)}MB`, describe: '填 4 份夹具的进程 RSS 增量（gc 后）' },
  { name: 'hot-read-p50', group: '派生热读', unit: 'ms', limit: `≤ ${LIMITS.hotReadP50Ms}`, describe: '1000 行夹具 opsList 热态 5 次中位' },
  { name: 'tail-cache-hits', group: '尾窗缓存', unit: 'hits', limit: '≥ 1', describe: '同一超大会话第 2 次 tailWindow 请求必须命中' },
  { name: 'tail-cache-computes', group: '尾窗缓存', unit: 'computes', limit: '== 0', describe: '命中时不得重算（tailCacheStats().computes 不增）' },
  { name: 'tail-cache-hit-ms', group: '尾窗缓存', unit: 'ms', limit: `≤ ${LIMITS.tailHitMs}`, describe: '尾窗命中耗时（含 64KB 标题头探测）' },
  { name: 'tail-cache-hit-bytes', group: '尾窗缓存', unit: 'B', limit: `≤ ${LIMITS.tailHitBytes}B`, describe: '命中时读盘字节（仅 64KB 标题头探测；重读窗口即失败）' },
  { name: 'tail-cache-retained', group: '尾窗缓存', unit: 'entries', limit: `== ${LIMITS.tailMaxEntries}`, describe: '两个不同超大会话后仍保留 2 条（TAIL_CACHE_MAX 未被击穿）' },
  { name: 'tail-cache-payload-equal', group: '尾窗缓存', unit: 'bool', limit: '== true', describe: '命中响应与冷响应逐字段一致' },
  { name: 'incremental-apply-ms', group: '增量化', unit: 'ms', limit: `≤ ${LIMITS.incrementalTotalMs}`, describe: 'bench/incremental.mjs 的 revert+restore 应用耗时' },
  { name: 'incremental-relative', group: '增量化', unit: 'ratio', limit: `≥ ${LIMITS.incrementalRatio}×`, describe: '全量重建 / 增量合并 比值（增量 ≤ 全量 × 0.5）' },
  { name: 'compact-bytes-per-row', group: '面板载荷', unit: 'B/row', limit: `≤ ${LIMITS.compactBytesPerRow}`, describe: '12000 行夹具 compact 视图每行平均字节' },
]
const CHECK_BY_NAME = new Map(CHECK_DEFS.map(def => [def.name, def]))

/** 记录一个检查项；`pass === false` 即整体失败。 */
function addCheck(name, { value, pass, note } = {}) {
  const def = CHECK_BY_NAME.get(name)
  if (!def) throw new Error(`unknown check: ${name}`)
  const entry = { name, value, limit: def.limit, unit: def.unit, pass: pass === true }
  if (typeof note === 'string' && note) entry.note = note
  return entry
}

function listChecks() {
  console.log('mops perf gate · 检查项（未测量）')
  let currentGroup = null
  for (const def of CHECK_DEFS) {
    if (def.group !== currentGroup) {
      currentGroup = def.group
      console.log(`  [${currentGroup}]`)
    }
    console.log(`    ${def.name.padEnd(26)} ${def.limit.padEnd(14)} ${def.describe}`)
  }
  console.log(`共 ${CHECK_DEFS.length} 项；node bench/gate.mjs 或 npm run bench:gate 才会测量。`)
}

/**
 * 1. 派生缓存内存：4 份 5000 行夹具。
 *
 * RSS 增量以「生成夹具前」为基线（夹具生成与载入的瞬态都算进增量，偏保守）：
 * 夹具字节在磁盘上，真实宿主读 4 份大会话同样要付解压/解析的堆峰值。
 */
async function measureDerivedCache(home) {
  const specs = [0, 1, 2, 3].map(i => ({ home, rows: 5000, seed: 100 + i, frameEvents: 64, textChars: 300 }))
  global.gc()
  const rssBefore = process.memoryUsage.rss()
  const started = performance.now()
  const fixtures = specs.map(spec => makeFixture(spec))
  for (const fixture of fixtures) await _internals.opsList(ctx, fixture.sessionId)
  const loadMs = performance.now() - started
  const rssAfter = process.memoryUsage.rss()
  global.gc()
  const stats = deriveCacheStats()
  return {
    stats,
    fixtures: fixtures.map(fixture => ({ sessionId: fixture.sessionId, rows: fixture.rows, events: fixture.events, frames: fixture.frames, bytes: fixture.bytes, sha256: fixture.sha256 })),
    loadMs: round(loadMs),
    rssBeforeMB: mb(rssBefore),
    rssAfterMB: mb(rssAfter),
    rssDeltaBytes: Math.max(0, rssAfter - rssBefore),
    rssDeltaMB: mb(Math.max(0, rssAfter - rssBefore)),
  }
}

/** 2. 派生热读：1000 行夹具，预热后 5 次取中位。 */
async function measureHotRead(home) {
  const fixture = makeFixture({ home, rows: 1000, seed: 200, frameEvents: 64, textChars: 300 })
  const warmStarted = performance.now()
  await _internals.opsList(ctx, fixture.sessionId)
  const warmMs = performance.now() - warmStarted
  const samplesMs = []
  for (let i = 0; i < 5; i += 1) {
    const started = performance.now()
    await _internals.opsList(ctx, fixture.sessionId)
    samplesMs.push(round(performance.now() - started))
  }
  return { rows: fixture.rows, samplesMs, p50Ms: round(median(samplesMs)), warmMs: round(warmMs) }
}

/** 3. 尾窗缓存：超大会话（maxLogBytes 压小 + 有界窗口）连续 2 次必须命中。 */
async function measureTailCache(home) {
  const fixture = makeFixture({ home, rows: 1500, seed: 300, frameEvents: 64, textChars: 300 })
  const second = makeFixture({ home, rows: 1500, seed: 301, frameEvents: 64, textChars: 300 })
  // 让「日志 > maxLogBytes」与「文件 > 最大窗口」同时成立，且窗口落在帧边界上：
  // 取文件大小的一半（夹具 310KB → 窗口 155KB < 文件，readSessionTail 走逐帧定位）。
  const maxWindowBytes = Math.max(16 * 1024, Math.min(256 * 1024, Math.floor(fixture.bytes / 2)))
  const tailWindowOptions = {
    minWindowBytes: Math.max(4 * 1024, Math.floor(maxWindowBytes / 4)),
    targetWindowBytes: Math.max(8 * 1024, Math.floor(maxWindowBytes / 2)),
    maxWindowBytes,
    minMessages: 40,
  }
  const maxLogBytes = Math.max(1024, Math.floor(fixture.bytes / 2))
  const options = { tailWindow: true, tailWindowOptions }
  const savedMaxLogBytes = _internals.DEFAULT_MAX_LOG_BYTES
  _internals.setMaxLogBytes(Math.min(maxLogBytes, fixture.bytes - 1, second.bytes - 1))
  try {
    resetIo()
    const coldStarted = performance.now()
    const cold = await _internals.opsList(ctx, fixture.sessionId, options)
    const coldMs = performance.now() - coldStarted
    const coldReadBytes = io.readBytes
    const statsBefore = _internals.tailCacheStats()
    resetIo()
    const hitStarted = performance.now()
    const hit = await _internals.opsList(ctx, fixture.sessionId, options)
    const hitMs = performance.now() - hitStarted
    const hitReadBytes = io.readBytes
    const statsAfter = _internals.tailCacheStats()
    // 第二个超大会话：验证 2 条上限真实生效（TAIL_CACHE_MAX=1 之类的回归会露）。
    const secondStarted = performance.now()
    await _internals.opsList(ctx, second.sessionId, options)
    const secondColdMs = performance.now() - secondStarted
    const statsTwo = _internals.tailCacheStats()
    return {
      fixtureBytes: { first: fixture.bytes, second: second.bytes },
      maxLogBytes: Math.min(maxLogBytes, fixture.bytes - 1, second.bytes - 1),
      tailWindowOptions,
      partial: cold.partial === true && hit.partial === true,
      partialWindowBytes: cold.partialWindowBytes ?? null,
      partialFromSeq: cold.partialFromSeq ?? null,
      coldMs: round(coldMs),
      coldReadBytes,
      hitMs: round(hitMs),
      hitReadBytes,
      secondColdMs: round(secondColdMs),
      hitsDelta: statsAfter.hits - statsBefore.hits,
      computesDelta: statsAfter.computes - statsBefore.computes,
      cache: {
        entries: statsTwo.entries,
        maxEntries: statsTwo.maxEntries,
        bytes: statsTwo.bytes,
        maxBytes: statsTwo.maxBytes,
        evictions: statsTwo.evictions,
        messages: Array.isArray(hit.messages) ? hit.messages.length : null,
      },
      payloadEqual: JSON.stringify(cold.messages) === JSON.stringify(hit.messages),
      cold,
      hit,
    }
  } finally {
    _internals.setMaxLogBytes(savedMaxLogBytes)
  }
}

/** 4. 增量化：复用 bench/incremental.mjs 的 JSON 输出（同进程内做相对校准）。 */
function measureIncremental() {
  const started = performance.now()
  const child = spawnSync(process.execPath, [INCREMENTAL_SCRIPT, '20000', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120 * 1000,
  })
  const childMs = performance.now() - started
  if (child.status !== 0) {
    const stderr = (child.stderr || '').trim()
    throw new Error(`bench/incremental.mjs exited ${child.status}${stderr ? `: ${stderr}` : ''}`)
  }
  const lines = (child.stdout || '').split('\n').map(line => line.trim()).filter(Boolean)
  const summary = JSON.parse(lines[lines.length - 1])
  const totalApplyMs = summary.revertApplyMs + summary.restoreApplyMs
  const ratio = summary.fullDeriveAllEventsMs / Math.max(totalApplyMs, 0.001)
  return {
    events: summary.events,
    revertApplyMs: summary.revertApplyMs,
    restoreApplyMs: summary.restoreApplyMs,
    totalApplyMs: round(totalApplyMs),
    primeMs: summary.primeMs,
    fullDeriveAllEventsMs: summary.fullDeriveAllEventsMs,
    ratio: round(ratio, 1),
    childMs: round(childMs),
  }
}

/** 5. 面板载荷：12000 行夹具 compact 每行字节（正文 600 字符，混入 fullText 即超预算）。 */
async function measureCompactPayload(home) {
  const fixture = makeFixture({ home, rows: 12000, seed: 400, frameEvents: 64, textChars: 600 })
  const compactStarted = performance.now()
  const compact = await _internals.opsList(ctx, fixture.sessionId, { compact: true })
  const compactMs = performance.now() - compactStarted
  const full = await _internals.opsList(ctx, fixture.sessionId)
  const compactBytes = Buffer.byteLength(JSON.stringify(compact))
  const fullBytes = Buffer.byteLength(JSON.stringify(full))
  const rows = compact.messages.length
  const heavy = new Set()
  for (const message of compact.messages) {
    for (const key of ['fullText', 'toolCalls', 'thinking']) if (Object.hasOwn(message, key)) heavy.add(key)
  }
  return {
    fixtureBytes: fixture.bytes,
    rows,
    bytes: compactBytes,
    bytesPerRow: round(compactBytes / rows),
    fullBytes,
    fullBytesPerRow: round(fullBytes / full.messages.length),
    compactRatio: round(compactBytes / fullBytes, 2),
    heavyFields: [...heavy],
    compactMs: round(compactMs),
  }
}

async function main() {
  if (CLI_ARGS.includes('--list')) {
    listChecks()
    return 0
  }
  if (CLI_ARGS.includes('--help') || CLI_ARGS.includes('-h')) {
    console.log('usage: node bench/gate.mjs [--json|--list|--keep|--help]')
    return 0
  }
  for (const arg of CLI_ARGS) {
    if (!['--json', '--keep'].includes(arg)) {
      console.error(`bench/gate.mjs: unknown argument ${arg}`)
      return 2
    }
  }
  const jsonMode = CLI_ARGS.includes('--json')
  const keepFixtures = CLI_ARGS.includes('--keep')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-gate-'))
  process.env.DSH_HOME = home
  const startedAt = performance.now()
  const checks = []
  const measurements = {}

  try {
    // 1. 派生缓存内存
    const cacheMeasure = await measureDerivedCache(home)
    measurements.derivedCache = {
      fixtures: cacheMeasure.fixtures,
      entries: cacheMeasure.stats.entries,
      bytes: cacheMeasure.stats.bytes,
      maxEntries: cacheMeasure.stats.maxEntries,
      maxBytes: cacheMeasure.stats.maxBytes,
      items: cacheMeasure.stats.items,
      rssBeforeMB: cacheMeasure.rssBeforeMB,
      rssAfterMB: cacheMeasure.rssAfterMB,
      rssDeltaBytes: cacheMeasure.rssDeltaBytes,
      rssDeltaMB: cacheMeasure.rssDeltaMB,
      loadMs: cacheMeasure.loadMs,
    }
    checks.push(addCheck('derived-cache-entries', { value: cacheMeasure.stats.entries, pass: cacheMeasure.stats.entries <= LIMITS.derivedEntries }))
    checks.push(addCheck('derived-cache-bytes', { value: cacheMeasure.stats.bytes, pass: cacheMeasure.stats.bytes <= LIMITS.derivedBytes }))
    checks.push(addCheck('derived-cache-retained', { value: cacheMeasure.stats.entries, pass: cacheMeasure.stats.entries >= LIMITS.derivedRetained }))
    checks.push(addCheck('rss-delta', { value: cacheMeasure.rssDeltaBytes, pass: cacheMeasure.rssDeltaBytes <= LIMITS.rssDelta, note: `${cacheMeasure.rssBeforeMB}MB → ${cacheMeasure.rssAfterMB}MB` }))

    // 2. 派生热读
    measurements.hotRead = await measureHotRead(home)
    checks.push(addCheck('hot-read-p50', { value: measurements.hotRead.p50Ms, pass: measurements.hotRead.p50Ms <= LIMITS.hotReadP50Ms }))

    // 3. 尾窗缓存
    const tail = await measureTailCache(home)
    const { cold: tailCold, hit: tailHit, ...tailStats } = tail
    measurements.tailCache = tailStats
    void tailCold
    void tailHit
    checks.push(addCheck('tail-cache-hits', { value: tail.hitsDelta, pass: tail.hitsDelta >= 1 }))
    checks.push(addCheck('tail-cache-computes', { value: tail.computesDelta, pass: tail.computesDelta === 0 }))
    checks.push(addCheck('tail-cache-hit-ms', { value: tail.hitMs, pass: tail.hitMs <= LIMITS.tailHitMs }))
    checks.push(addCheck('tail-cache-hit-bytes', { value: tail.hitReadBytes, pass: tail.hitReadBytes <= LIMITS.tailHitBytes, note: `cold=${tail.coldReadBytes}B` }))
    checks.push(addCheck('tail-cache-retained', { value: tail.cache.entries, pass: tail.cache.entries === LIMITS.tailMaxEntries }))
    checks.push(addCheck('tail-cache-payload-equal', { value: tail.payloadEqual, pass: tail.payloadEqual === true }))

    // 4. 增量化（复用 bench/incremental.mjs；子进程输出即 CI 现有口径）
    measurements.incremental = measureIncremental()
    checks.push(addCheck('incremental-apply-ms', { value: measurements.incremental.totalApplyMs, pass: measurements.incremental.totalApplyMs <= LIMITS.incrementalTotalMs }))
    checks.push(addCheck('incremental-relative', { value: measurements.incremental.ratio, pass: measurements.incremental.ratio >= LIMITS.incrementalRatio, note: `full=${measurements.incremental.fullDeriveAllEventsMs}ms` }))

    // 5. 面板载荷
    measurements.compactPayload = await measureCompactPayload(home)
    checks.push(addCheck('compact-bytes-per-row', { value: measurements.compactPayload.bytesPerRow, pass: measurements.compactPayload.bytesPerRow <= LIMITS.compactBytesPerRow, note: `heavy=${measurements.compactPayload.heavyFields.join(',') || 'none'}` }))
  } catch (error) {
    const result = {
      ok: false,
      checks,
      measurements,
      error: { message: error && error.message ? error.message : String(error), stack: error && error.stack ? String(error.stack).split('\n').slice(0, 6) : [] },
      env: { node: process.version, platform: `${process.platform}-${process.arch}`, home },
    }
    if (jsonMode) console.log(JSON.stringify(result, null, 2))
    else {
      printHumanSummary(result)
      console.error(`bench/gate.mjs: ${result.error.message}`)
      console.log(JSON.stringify(result))
    }
    return 1
  } finally {
    if (!keepFixtures) {
      try {
        fs.rmSync(home, { recursive: true, force: true })
      } catch {
        /* 临时目录清理失败不影响判据 */
      }
    }
  }

  const result = {
    ok: checks.every(check => check.pass),
    checks,
    measurements,
    env: { node: process.version, platform: `${process.platform}-${process.arch}`, home, durationMs: round(performance.now() - startedAt) },
  }
  if (jsonMode) console.log(JSON.stringify(result, null, 2))
  else {
    printHumanSummary(result)
    console.log(JSON.stringify(result))
  }
  return result.ok ? 0 : 1
}

function formatValue(check) {
  if (check.unit === 'bytes') {
    const value = Number(check.value)
    return Number.isFinite(value) ? `${mb(value)}MB` : String(check.value)
  }
  if (check.unit === 'B') return `${Math.round(Number(check.value))}B`
  if (check.unit === 'bool') return check.value === true ? 'true' : 'false'
  if (check.unit === 'ms') return `${Number(check.value).toFixed(2)}ms`
  if (check.unit === 'ratio') return `${Number(check.value).toFixed(1)}×`
  if (check.unit === 'B/row') return `${Math.round(Number(check.value))}B`
  return String(check.value)
}

function printHumanSummary(result) {
  const passed = result.checks.filter(check => check.pass).length
  console.log(`mops perf gate · node ${process.version} · ${process.platform}-${process.arch} · ${passed}/${CHECK_DEFS.length} passed`)
  let currentGroup = null
  for (const check of result.checks) {
    const def = CHECK_BY_NAME.get(check.name)
    if (def.group !== currentGroup) {
      currentGroup = def.group
      console.log(`  [${currentGroup}]`)
    }
    const mark = check.pass ? 'PASS' : 'FAIL'
    const note = check.note ? `  (${check.note})` : ''
    console.log(`    ${mark}  ${check.name.padEnd(26)} ${formatValue(check).padStart(10)}  limit ${check.limit}${note}`)
  }
  console.log(`RESULT: ${result.ok ? 'PASS' : 'FAIL'}`)
}

process.exit(await main())
