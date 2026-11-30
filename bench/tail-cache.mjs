#!/usr/bin/env node
/**
 * bench/tail-cache.mjs — 尾窗派生缓存（0.53.0）的冷/热耗时与 RSS 基准。
 *
 * 只读日志（不写日志、不改文件）；需要 --expose-gc 才能把「请求后 RSS」与
 * 「GC 后常驻」分开，没有则自行带 flag 重启自己。
 *
 * 度量：
 *   1. 现算（禁用缓存）×2：每次读窗口 + 解压 + 派生；
 *   2. 启用缓存：首次未命中（冷）+ 连续 4 次命中（热）；
 *   3. 每次的 wallMs / RSS / heap，命中路径的 0 读盘（fs 调用计数）；
 *   4. tailCacheStats()：命中/未命中/淘汰/条目/估算字节（缓存常驻可另算）。
 *
 * 用法：
 *   node --expose-gc bench/tail-cache.mjs --log <session.v4.jsonl.zstd>
 *   node bench/tail-cache.mjs --log <...> --json
 *   node bench/tail-cache.mjs --home /tmp/mops-tailcache/home
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'

const SELF = fileURLToPath(import.meta.url)
const argv = process.argv.slice(2)
const jsonOnly = argv.includes('--json')
const argOf = name => {
  const at = argv.indexOf('--' + name)
  return at >= 0 ? argv[at + 1] : undefined
}

if (typeof global.gc !== 'function') {
  const result = spawnSync(process.execPath, ['--expose-gc', SELF, ...argv], { stdio: 'inherit', env: process.env })
  process.exit(result.status === null ? 1 : result.status)
}

// ── fs 调用计数（必须在 import 插件模块之前打补丁：index.js 顶层捕获 stat 引用）──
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
wrapFn(fs.promises, 'open', 'open')
wrapFn(fs.promises, 'readFile', 'readFile')
const resetCounts = () => {
  for (const key of Object.keys(counts)) delete counts[key]
}

const { _internals } = await import('../src/index.js')
const buildTailDerived = _internals.buildTailDerived

const explicitLog = argOf('log')
const explicitHome = argOf('home') || process.env.DSH_HOME
if (!explicitLog && !explicitHome) {
  console.error('bench/tail-cache: pass --log <session log> or --home <DSH_HOME> (拒绝默认扫描 ~/.dsh)')
  process.exit(2)
}

/** 找 DSH_HOME 下最大的会话日志。 */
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
      for (const name of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.jsonl.zstd']) {
        const candidate = path.join(root, slug.name, id.name, name)
        try {
          const st = fs.statSync(candidate)
          if (st.isFile() && (!best || st.size > best.size)) best = { file: candidate, size: st.size }
        } catch {
          /* probe next */
        }
      }
    }
  }
  return best
}

const found = explicitLog ? { file: path.resolve(explicitLog), size: fs.statSync(path.resolve(explicitLog)).size } : largestLog(explicitHome)
if (!found) {
  console.error('bench/tail-cache: no session log found; pass --log <path> or --home <DSH_HOME>')
  process.exit(1)
}
// 走磁盘路径（不依赖 DSH_HOME 会话目录解析）：直接驱动 buildTailDerived。
const logFile = found.file
const st = fs.statSync(logFile)

const tick = () => new Promise(resolve => setImmediate(resolve))
async function gcStable(rounds = 5) {
  for (let i = 0; i < rounds; i += 1) {
    global.gc()
    await tick()
  }
}
const mem = () => {
  const m = process.memoryUsage()
  return { rssMB: +(m.rss / 1048576).toFixed(1), heapMB: +(m.heapUsed / 1048576).toFixed(2) }
}
const hwmMB = () => {
  try {
    const status = fs.readFileSync('/proc/self/status', 'utf8')
    const match = /VmHWM:\s+(\d+) kB/.exec(status)
    return match ? +(Number(match[1]) / 1024).toFixed(1) : null
  } catch {
    return null
  }
}
const ms = v => +v.toFixed(2)

/** 一次尾窗请求：时间 + RSS + fs 调用 + 结果指纹。 */
async function runOnce(label, options) {
  resetCounts()
  const before = mem()
  const t0 = performance.now()
  const result = await buildTailDerived(logFile, st, options)
  const elapsed = performance.now() - t0
  const after = mem()
  const rssAfterMB = after.rssMB
  const rssDeltaMB = +(rssAfterMB - before.rssMB).toFixed(1)
  await gcStable()
  const settled = mem()
  const messages = result.derived.messages
  return {
    label,
    wallMs: ms(elapsed),
    rssBeforeMB: before.rssMB,
    rssAfterMB,
    rssDeltaMB,
    rssSettledMB: settled.rssMB,
    heapSettledMB: settled.heapMB,
    fs: { ...counts },
    windowBytes: result.tail.windowBytes,
    fromSeq: result.tail.fromSeq,
    frames: result.derived.frameCount,
    messages: messages.length,
    firstSeq: messages.length ? messages[0].seq : null,
    lastSeq: messages.length ? messages[messages.length - 1].seq : null,
    // 用「首/末行 seq + 行数 + 窗口元数据」做结果指纹，命中与未命中必须完全一致。
    fingerprint: JSON.stringify({ w: result.tail.windowBytes, f: result.tail.fromSeq, n: messages.length, a: messages[0] && messages[0].seq, z: messages[messages.length - 1] && messages[messages.length - 1].seq }),
  }
}

/** 默认窗口参数（与线上一致：4MB 初读 / 8MB 目标 / 64MB 上限 / 40 行）。 */
const tailWindowOptions = undefined

const report = { log: logFile, sizeBytes: st.size, runs: [], cache: null, hwmMB: hwmMB() }
await gcStable()
report.baseline = mem()

// ── 1 · 现算（禁用缓存，0.52.0 行为）───────────────────────────────────────
_internals.setTailCacheEnabledForTests(false)
_internals.tailCache.clear()
for (let i = 1; i <= 2; i += 1) report.runs.push(await runOnce(`plain-${i}（禁用缓存，现算）`, tailWindowOptions))
_internals.setTailCacheEnabledForTests(true)
report.cacheAfterPlain = _internals.tailCacheStats()

// ── 2 · 启用缓存：冷（未命中）+ 热（命中 ×4）────────────────────────────────
_internals.tailCache.clear()
for (let i = 1; i <= 5; i += 1) {
  const label = i === 1 ? 'cache-1（冷/未命中）' : `cache-${i}（命中）`
  report.runs.push(await runOnce(label, tailWindowOptions))
}
report.cache = _internals.tailCacheStats()
report.hwmMB = hwmMB()

const fingerprints = new Set(report.runs.slice(2).map(r => r.fingerprint))
report.sameResult = fingerprints.size === 1

if (jsonOnly) {
  console.log(JSON.stringify(report))
} else {
  console.log(`# 尾窗派生缓存基准\n\n日志：${logFile}\n大小：${(st.size / 1048576).toFixed(1)}MB  RSS 基线 ${report.baseline.rssMB}MB  VmHWM ${report.hwmMB}MB\n`)
  console.log('| # | 场景 | wallMs | RSS 前→后 | ΔRSS | GC 后 RSS | fs{stat,open,readFile} | windowBytes | fromSeq | 行 |')
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  report.runs.forEach((r, i) => {
    console.log(
      `| ${i + 1} | ${r.label} | ${r.wallMs} | ${r.rssBeforeMB}→${r.rssAfterMB} | ${r.rssDeltaMB > 0 ? '+' : ''}${r.rssDeltaMB} | ${r.rssSettledMB} | {${r.fs.stat || 0},${r.fs.open || 0},${r.fs.readFile || 0}} | ${r.windowBytes} | ${r.fromSeq} | ${r.messages} |`,
    )
  })
  console.log('\n缓存：' + JSON.stringify({ ...report.cache, items: report.cache.items.map(i => ({ size: i.size, windowKey: i.windowKey, bytes: i.bytes, messages: i.messages })) }))
  console.log('结果指纹一致（冷/热/现算）：' + report.sameResult)
}
