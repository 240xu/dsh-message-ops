#!/usr/bin/env node
/**
 * bench/memory.mjs — 服务端性能/内存基准（只读；会往临时目录写夹具副本）。
 *
 * 为什么存在：`derive` 缓存（LRU 48）夹的是「派生结果」，其中包括 messages 行
 * 与 9MB 级全文索引。137MB 会话审计实测冷读 heap 1.74GB / RSS 2.13GB，因此
 * 内存与重复计算必须有可复现的数字，不能只靠一次性的审计快照。
 *
 * 覆盖：
 *   1. 冷读阶段 RSS/heap 曲线：read → derive → 预建增量状态探针
 *   2. 读盘管线峰值（逐帧采样）与 framesPerYield 让出粒度对照
 *   3. 派生缓存：opsList 冷读/命中耗时、每请求 fs 调用次数、条目实际驻留与估算
 *   4. /search 首次 / 命中 / 未命中 的耗时与语料内存；/text 命中成本
 *   5. 缓存压力：复制 N 份同一夹具逐份 loadDerived，看条数/字节预算下的驻留量
 *
 * 用法：
 *   DSH_HOME=/tmp/mops-perf2-home node --expose-gc bench/memory.mjs
 *   node bench/memory.mjs --home /tmp/mops-perf2-home        # 不带 --expose-gc 时自行 spawn
 *   node bench/memory.mjs --log <session.v4.jsonl.zstd> --copies 6 --json
 *
 * 输出：每组一行人类可读摘要；`--json` 时最后只打印一行 JSON 汇总。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { zstdDecompressSync } from 'node:zlib'

const SELF = fileURLToPath(import.meta.url)
const argv = process.argv.slice(2)
const jsonOnly = argv.includes('--json')
const argOf = name => {
  const at = argv.indexOf('--' + name)
  return at >= 0 ? argv[at + 1] : undefined
}

// --expose-gc 才能量出「gc 后常驻」；没有就带 flag 重新起一个自己。
if (typeof global.gc !== 'function') {
  const result = spawnSync(process.execPath, ['--expose-gc', SELF, ...argv], { stdio: 'inherit', env: process.env })
  process.exit(result.status === null ? 1 : result.status)
}

// ── fs 调用计数 ─────────────────────────────────────────────────────────────
// 必须在 import 插件模块**之前**给 `fs.promises` 打补丁：index.js 在模块顶层
// `import { stat as statFile } from 'node:fs/promises'` 拿到的是当时的方法引用。
// readSessionFileAsync 走 `fs.promises.readFile`（属性查找），后两项都能计到。
const counts = Object.create(null)
function wrapFn(target, name, label) {
  const original = target && target[name]
  if (typeof original !== 'function') return
  target[name] = function (...args) {
    counts[label] = (counts[label] || 0) + 1
    return original.apply(this, args)
  }
}
wrapFn(fs.promises, 'stat', 'stat')
wrapFn(fs.promises, 'readFile', 'readFile')
wrapFn(fs, 'statSync', 'statSync')
wrapFn(fs, 'lstatSync', 'lstatSync')
wrapFn(fs, 'readdirSync', 'readdirSync')
wrapFn(fs, 'openSync', 'openSync')
wrapFn(fs, 'readSync', 'readSync')
wrapFn(fs, 'closeSync', 'closeSync')
wrapFn(fs, 'fstatSync', 'fstatSync')
const resetCounts = () => {
  for (const key of Object.keys(counts)) delete counts[key]
}
const countSnapshot = () => ({ ...counts })

const { readSessionFileAsync, scanZstdFrames } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')
const deriveFromEvents = _internals.deriveFromEvents
const { primeDerivedIncremental } = await import('../src/derived-incremental.js').catch(() => ({}))

// ── 通用测量工具 ────────────────────────────────────────────────────────────
const tick = () => new Promise(resolve => setImmediate(resolve))
async function gcStable(rounds = 5) {
  for (let i = 0; i < rounds; i += 1) {
    global.gc()
    await tick()
  }
}
function memSnapshot() {
  const m = process.memoryUsage()
  return {
    rssMB: +(m.rss / 1048576).toFixed(1),
    heapMB: +(m.heapUsed / 1048576).toFixed(2),
    heapTotalMB: +(m.heapTotal / 1048576).toFixed(1),
    externalMB: +(m.external / 1048576).toFixed(1),
  }
}
const median = values => {
  const sorted = values.slice().sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}
const ms = value => +value.toFixed(2)
async function timeRepeats(fn, repeats = 5) {
  const samples = []
  for (let i = 0; i < repeats; i += 1) {
    const t0 = performance.now()
    await fn()
    samples.push(performance.now() - t0)
  }
  return { medianMs: ms(median(samples)), samplesMs: samples.map(ms) }
}

/** 找 DSH_HOME 下最大的会话日志（没有显式 --log 时用）。 */
function largestLog(home) {
  const root = path.join(home, 'sessions')
  let best = null
  let slugs = []
  try {
    slugs = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return null
  }
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue
    let ids = []
    try {
      ids = fs.readdirSync(path.join(root, slug.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const id of ids) {
      if (!id.isDirectory()) continue
      const dir = path.join(root, slug.name, id.name)
      for (const name of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.jsonl.zstd']) {
        const candidate = path.join(dir, name)
        try {
          const st = fs.statSync(candidate)
          if (st.isFile() && (!best || st.size > best.size)) best = { file: candidate, size: st.size, sessionId: id.name }
        } catch {
          /* probe next */
        }
      }
    }
  }
  return best
}

// 夹具必须显式给：旧实现回退到 `~/.dsh` 会去翻真实会话，取到 137MB 的那份再
// 复制 6 份做压力测试 → 2GB 堆直接 OOM（实测 160s 后崩）。基准工具不该碰用户数据。
const explicitHome = argOf('home') || process.env.DSH_HOME
const explicitLog = argOf('log')
if (!explicitHome && !explicitLog) {
  console.error(
    'bench/memory: pass --home <DSH_HOME> or --log <session log> (拒绝默认扫描 ~/.dsh：真实会话可达 137MB，副本压力测试会 OOM)',
  )
  process.exit(2)
}
const home = explicitHome || path.join(os.homedir(), '.dsh')
const found = explicitLog ? { file: path.resolve(explicitLog), sessionId: path.basename(path.dirname(path.resolve(explicitLog))) } : largestLog(home)
if (!found) {
  console.error('bench/memory: no session log found; pass --log <path> or --home <DSH_HOME>')
  process.exit(1)
}
process.env.DSH_HOME = home
// 超大夹具只跑单份：复制 6 份 100MB+ 派生结果不是「缓存压力」而是自杀。
const copyCount = Number(argOf('copies') || 6)
const guardCopies = !argv.includes('--force') && found.size && found.size > 64 * 1024 * 1024

const sessionId = found.sessionId
const ctx = { get: () => undefined }
const summary = { log: found.file, sessionId, sections: {} }

// ── 1 · 冷读阶段 RSS/heap 曲线 ──────────────────────────────────────────────
const phases = {}
await gcStable()
phases.baseline = memSnapshot()

let t0 = performance.now()
const read = await readSessionFileAsync(found.file)
phases.read = { ...memSnapshot(), ms: ms(performance.now() - t0), events: read.events.length, frames: read.frameCount }

t0 = performance.now()
const scratch = deriveFromEvents(read.header, read.events)
phases.derive = { ...memSnapshot(), ms: ms(performance.now() - t0), messages: scratch.messages.length }
// prime 探针：0.44~0.48 的冷读会在 buildDerived 里预建增量状态；0.49 起改成写路径
// 首次 apply 时再建。这里对同一份派生直接量一次，作为「从冷读里搬走的成本」证据。
if (typeof primeDerivedIncremental === 'function') {
  t0 = performance.now()
  const primed = primeDerivedIncremental(scratch, read.events)
  phases.prime = { ...memSnapshot(), ms: ms(performance.now() - t0), ok: primed }
}
// 只保留派生结果（事件数组在 readSessionFileAsync/buildDerived 里同样是短命堆），
// 量「把事件丢掉之后派生还占多少」才是缓存真正的驻留成本。
const keepAlive = { scratch }
globalThis.__benchKeep = keepAlive
read.events.length = 0
await gcStable()
phases.deriveOnly = memSnapshot()
phases.deriveRetainedMB = +(phases.deriveOnly.heapMB - phases.baseline.heapMB).toFixed(2)

summary.sections.phases = phases
if (!jsonOnly) {
  console.log('── 1 · 冷读阶段内存（MB）────────────────────────────────────────')
  for (const [name, snapshot] of Object.entries(phases)) {
    if (typeof snapshot !== 'object' || snapshot === null) continue
    console.log(
      `  ${name.padEnd(12)} rss=${String(snapshot.rssMB).padStart(6)} heap=${String(snapshot.heapMB).padStart(6)}` +
        ` external=${String(snapshot.externalMB).padStart(6)}` +
        (snapshot.ms !== undefined ? `  (${snapshot.ms}ms${snapshot.events ? ', ' + snapshot.events + ' events' : snapshot.messages ? ', ' + snapshot.messages + ' rows' : ''})` : ''),
    )
  }
}

// ── 2 · 读盘管线的中间态与让出粒度 ─────────────────────────────────────────
// readSessionFileAsync 内部同时持有的东西：整个文件的 raw Buffer、逐帧解压后的
// text 串、行数组、events 数组。这里用同一条管线**逐帧采样**（每 64 帧一次
// memoryUsage），给出读盘阶段的真实峰值；再做 framesPerYield 对照，回答
// 「frameBudget / 让出粒度能不能调」。
async function measureReadPeak(file) {
  const t0 = performance.now()
  let buf = await fs.promises.readFile(file)
  const { frames } = scanZstdFrames(buf)
  const events = []
  let header = null
  let peak = memSnapshot()
  const sample = () => {
    const current = memSnapshot()
    if (current.rssMB > peak.rssMB) peak = current
  }
  sample()
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]
    const text = zstdDecompressSync(buf.subarray(frame.start, frame.end)).toString('utf8')
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let parsed
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (!header && parsed && typeof parsed === 'object' && parsed.type === 'session') {
        header = parsed
        continue
      }
      events.push(parsed)
    }
    if ((i & 63) === 0) sample()
  }
  const readMs = ms(performance.now() - t0)
  // 显式切断 raw Buffer 引用：这正好说明「逐帧解压后 buffer 已经没用了」——
  // 但函数返回前它仍被局部变量钉住，峰值期间无法回收。
  buf = null
  sample()
  return { fileBytes: fs.statSync(file).size, frames: frames.length, events: events.length, header: !!header, readMs, peak }
}

const readProbe = { copies: {} }
await gcStable()
readProbe.baseline = memSnapshot()
readProbe.pipeline = await measureReadPeak(found.file)
await gcStable()
readProbe.afterGc = memSnapshot()
readProbe.peakDeltaRssMB = +(readProbe.pipeline.peak.rssMB - readProbe.baseline.rssMB).toFixed(1)
readProbe.peakDeltaHeapMB = +(readProbe.pipeline.peak.heapMB - readProbe.baseline.heapMB).toFixed(1)
readProbe.peakDeltaExternalMB = +(readProbe.pipeline.peak.externalMB - readProbe.baseline.externalMB).toFixed(1)
const readTuning = {}
// 交错采样（同一进程里按轮次轮换参数）抵消机器负载漂移。
const tuningVariants = [1000000, 1, 8, 32]
const tuningSamples = new Map(tuningVariants.map(value => [value, []]))
for (let round = 0; round < 3; round += 1) {
  for (const framesPerYield of tuningVariants) {
    const t0 = performance.now()
    const result = await readSessionFileAsync(found.file, { framesPerYield })
    tuningSamples.get(framesPerYield).push(performance.now() - t0)
    if (readTuning.partial === undefined) readTuning.partial = result.partial
  }
}
for (const [framesPerYield, samples] of tuningSamples) readTuning['fy' + framesPerYield] = median(samples)
readProbe.framesPerYieldMedianMs = readTuning
summary.sections.readProbe = readProbe
if (!jsonOnly) {
  console.log('── 2 · 读盘中间态 / 让出粒度 ─────────────────────────────────────')
  console.log(
    `  文件 ${(readProbe.pipeline.fileBytes / 1048576).toFixed(2)}MB / ${readProbe.pipeline.frames} 帧 → ` +
      `events=${readProbe.pipeline.events}，读盘峰值 rss=+${readProbe.peakDeltaRssMB}MB heap=+${readProbe.peakDeltaHeapMB}MB ` +
      `external=+${readProbe.peakDeltaExternalMB}MB（基线 rss=${readProbe.baseline.rssMB}MB；gc 后 rss=${readProbe.afterGc.rssMB}MB）`,
  )
  console.log(`  framesPerYield 对照（median ms）: ${JSON.stringify(readTuning)}`)
}

// ── 3 · 真实缓存路径：cold / warm / search ─────────────────────────────────
const cache = {}
await gcStable()
cache.baselineHeapMB = memSnapshot().heapMB

_internals.derivedCache.clear()
resetCounts()
t0 = performance.now()
const cold = await _internals.opsList(ctx, sessionId)
cache.cold = { ms: ms(performance.now() - t0), fs: countSnapshot(), total: cold.total }
await gcStable()
cache.afterCold = memSnapshot()

resetCounts()
await _internals.opsList(ctx, sessionId) // 一次 warm 预热（形如首个真实请求）
const warmFs = countSnapshot()
cache.warm = await timeRepeats(() => _internals.opsList(ctx, sessionId), 5)
cache.warmFsPerRequest = warmFs
await gcStable()
cache.afterWarm = memSnapshot()

const entry = [..._internals.derivedCache.values()].find(item => item && item.value)
const cachedDerived = entry && entry.value
if (cachedDerived) {
  const texts = _internals.derivedTexts.get(cachedDerived)
  let textChars = 0
  if (texts) for (const value of texts.values()) textChars += value.length
  cache.entry = {
    rows: cachedDerived.messages.length,
    textChars,
    estimatedBytes: typeof _internals.derivedBytesOf === 'function' ? _internals.derivedBytesOf(cachedDerived) : null,
    measuredRetainedMB: +(cache.afterCold.heapMB - cache.baselineHeapMB).toFixed(2),
    cacheCount: _internals.derivedCache.size,
    cacheBytes: typeof _internals.derivedCacheBytes === 'function' ? _internals.derivedCacheBytes() : null,
  }
}

resetCounts()
// 第一次 /search 会重建搜索语料（lower 串），必须原样计入耗时，不能被预热掉。
const searchT0 = performance.now()
const firstSearch = await _internals.opsSearch(ctx, sessionId, 'the')
cache.searchFirst = { medianMs: ms(performance.now() - searchT0), samplesMs: [], fs: countSnapshot(), total: firstSearch.total }
resetCounts()
cache.searchWarm = await timeRepeats(() => _internals.opsSearch(ctx, sessionId, 'the'), 5)
  cache.searchWarm.fs = countSnapshot()
  cache.searchMiss = await timeRepeats(() => _internals.opsSearch(ctx, sessionId, 'zzzz-no-such-token'), 3)
  const quotedSeq = cold.messages.find(message => message && typeof message.seq === 'number' && message.seq > 0)?.seq ?? 1
  resetCounts()
  cache.textWarm = await timeRepeats(() => _internals.opsText(sessionId, quotedSeq, ctx), 5)
  cache.textWarm.fs = countSnapshot()
await gcStable()
cache.afterSearch = memSnapshot()
cache.corpusRetainedMB = cachedDerived ? +(cache.afterSearch.heapMB - cache.afterWarm.heapMB).toFixed(2) : null

summary.sections.cache = cache
if (!jsonOnly) {
  console.log('── 3 · 派生缓存（/messages · /search · /text）────────────────────')
  console.log(`  cold  opsList : ${cache.cold.ms}ms  fs=${JSON.stringify(cache.cold.fs)}  total=${cold.total}`)
  console.log(`  warm  opsList : ${cache.warm.medianMs}ms (${cache.warm.samplesMs.join(', ')})  fs/req=${JSON.stringify(cache.warmFsPerRequest)}`)
  if (cache.entry) {
    console.log(
      `  缓存条目      : rows=${cache.entry.rows} textChars=${cache.entry.textChars} 实测驻留=${cache.entry.measuredRetainedMB}MB` +
        ` 估算=${cache.entry.estimatedBytes === null ? 'n/a' : (cache.entry.estimatedBytes / 1048576).toFixed(2) + 'MB'}` +
        `  cache={n:${cache.entry.cacheCount}, bytes:${cache.entry.cacheBytes === null ? 'n/a' : (cache.entry.cacheBytes / 1048576).toFixed(1) + 'MB'}}`,
    )
  }
  console.log(`  search first  : ${cache.searchFirst.medianMs}ms  total=${firstSearch.total}`)
  console.log(`  search warm   : ${cache.searchWarm.medianMs}ms (${cache.searchWarm.samplesMs.join(', ')})  fs/5req=${JSON.stringify(cache.searchWarm.fs)}`)
  console.log(`  search miss   : ${cache.searchMiss.medianMs}ms`)
  console.log(`  text warm     : ${cache.textWarm.medianMs}ms  fs/5req=${JSON.stringify(cache.textWarm.fs)}`)
  console.log(`  /search 语料驻留: ${cache.corpusRetainedMB}MB`)
}

// ── 4 · 缓存压力：N 份大日志逐份 loadDerived ───────────────────────────────
// 这是「48 条大会话」问题的缩样：每份都是同一份 28MB 夹具的副本，缓存里各占一条。
// 超大夹具（>64MB）默认只跑 2 份：复制 6 份 100MB+ 的派生结果会直接把堆打爆。
const requestedCopies = Math.max(2, Number.parseInt(argOf('copies') || '6', 10) || 6)
const copies = guardCopies ? Math.min(2, requestedCopies) : requestedCopies
const pressure = { copies, requestedCopies, guardCopies }
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-bench-cache-'))
process.env.DSH_HOME = tmpHome
_internals.derivedCache.clear()
await gcStable()
pressure.baselineHeapMB = memSnapshot().heapMB
const logPaths = []
for (let i = 0; i < copies; i += 1) {
  const id = `session-b16f0000-0000-4000-8000-${String(i).padStart(12, '0')}`
  const dir = path.join(tmpHome, 'sessions', `bench-proj-${i}`, id)
  fs.mkdirSync(dir, { recursive: true })
  const target = path.join(dir, 'session.v4.jsonl.zstd')
  fs.copyFileSync(found.file, target)
  logPaths.push(target)
}
const tLoad = performance.now()
for (const logPath of logPaths) await _internals.loadDerived(logPath)
pressure.loadTotalMs = ms(performance.now() - tLoad)
await gcStable()
pressure.afterLoad = memSnapshot()
pressure.cacheCount = _internals.derivedCache.size
pressure.cacheBytesMB =
  typeof _internals.derivedCacheBytes === 'function' ? +(_internals.derivedCacheBytes() / 1048576).toFixed(2) : null
pressure.retainedHeapMB = +(pressure.afterLoad.heapMB - pressure.baselineHeapMB).toFixed(2)
pressure.perEntryRetainedMB = +(pressure.retainedHeapMB / Math.max(1, pressure.cacheCount)).toFixed(2)
summary.sections.pressure = pressure
if (!jsonOnly) {
  console.log(
    '── 4 · 缓存压力（同一夹具 × ' +
      copies +
      (guardCopies ? '，超大夹具已降级；加 --force 跑满 ' + requestedCopies : '') +
      '）──────────────────',
  )
  console.log(
    `  逐份 loadDerived: 合计 ${pressure.loadTotalMs}ms；gc 后缓存 ${pressure.cacheCount} 条，` +
      `驻留 heap=${pressure.retainedHeapMB}MB（~${pressure.perEntryRetainedMB}MB/条）` +
      (pressure.cacheBytesMB === null ? '' : `，估算 ${pressure.cacheBytesMB}MB`),
  )
}
// 压力测试的临时副本与缓存必须在继续量别的之前清掉。
_internals.derivedCache.clear()
fs.rmSync(tmpHome, { recursive: true, force: true })
process.env.DSH_HOME = home

if (jsonOnly) console.log(JSON.stringify(summary))
