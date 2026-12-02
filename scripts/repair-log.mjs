#!/usr/bin/env node
/**
 * 会话日志 seq 损坏的**离线**修复工具（默认只报告，不写盘）。
 *
 * 背景：插件 0.65.0 之前的磁盘写路径按「文件 max+1」发号，若宿主还有**已分配但
 * 未落盘**的 live 事件，就会撞号写出 duplicate seq 的日志。宿主加载时判
 * `event seq N is not dense`，此后该会话的消息级写（回撤/删除/恢复）全部 409，
 * 读仍是 200 —— 用户表现为「界面能看，点了没反应」。
 *
 * 两种策略：
 *   · `--mode=renumber`（默认）：按**文件顺序**把事件重排成从 0 起的密集 seq，
 *     并同步改写所有交叉引用（`surfaceOp.startSeq/endSeq`、`sourceEventSeqs`、
 *     `restoresSeq`、`restoredSourceSeqs`、`replayedFrom`、`boundary`）。
 *     **不丢任何事件**（截断点之后同样保留），适合「坏在尾部、后面还有用户内容」。
 *   · `--mode=truncate`：截断到第一个异常之前。不重排、交叉引用天然自洽，
 *     但会丢弃异常点之后的全部事件 —— 只在确认尾巴可弃时用。
 *
 * 用法：
 *   node scripts/repair-log.mjs <session.v4.jsonl.zstd>          # 只报告
 *   node scripts/repair-log.mjs <log> --write                    # 截断并写回（先备份）
 *   node scripts/repair-log.mjs --scan <DSH_HOME/sessions>       # 扫所有日志，只报告
 *
 * 退出码：0 = 健康或已修复；1 = 有损坏但未写盘（只报告）；2 = 参数/IO 错误。
 *
 * @module scripts/repair-log
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeSessionFile, readSessionFile, checkEventSeqDensity } from '../src/session-file.js'

/** 找到第一个让日志不再是「从 events[0].seq 起密集递增」的事件下标（找不到返回 -1）。 */
export function firstAnomalyIndex(events) {
  const list = Array.isArray(events) ? events : []
  if (list.length === 0) return -1
  const base = list[0].seq
  if (!Number.isSafeInteger(base)) return 0
  for (let i = 0; i < list.length; i++) {
    const seq = list[i] && list[i].seq
    if (!Number.isSafeInteger(seq)) return i
    const expected = base + i
    if (seq !== expected) return i
  }
  return -1
}

/** 诊断一份日志：健康返回 {ok:true}，否则给出首个异常与截断计划。 */
export function diagnose(logPath) {
  const read = readSessionFile(logPath)
  const events = read.events
  const density = checkEventSeqDensity(events)
  const index = firstAnomalyIndex(events)
  if (index === -1) return { ok: true, count: events.length, header: read.header, events }
  return {
    ok: false,
    count: events.length,
    index,
    keep: index,
    drop: events.length - index,
    duplicates: countDuplicates(events),
    anomaly: { index, seq: events[index] && events[index].seq, expected: events[0].seq + index },
    density,
    header: read.header,
    events,
  }
}

/** 统计「seq 已被前面占用」的事件数（重排后这些事件仍保留）。 */
export function countDuplicates(events) {
  const seen = new Set()
  let dup = 0
  for (const event of events || []) {
    if (!event || !Number.isSafeInteger(event.seq)) continue
    if (seen.has(event.seq)) dup += 1
    else seen.add(event.seq)
  }
  return dup
}

/** 重映射一个可能带 seq 引用的值（数字原样映射，数组去重保序）。 */
function remapSeq(value, map) {
  if (Number.isSafeInteger(value)) return map.get(value) ?? value
  if (Array.isArray(value)) {
    const out = []
    const seen = new Set()
    for (const item of value) {
      const next = Number.isSafeInteger(item) ? (map.get(item) ?? item) : item
      if (Number.isSafeInteger(next)) {
        if (seen.has(next)) continue
        seen.add(next)
      }
      out.push(next)
    }
    return out
  }
  return value
}

/**
 * 按文件顺序重排 seq，并改写所有已知交叉引用。
 *
 * `map` 以**首次出现**为准：同一旧 seq 出现两次时，第二个事件拿到新的、唯一的
 * seq，而指向该旧 seq 的引用解析到第一次出现的那条（引用方本来也无法区分）。
 * @param {object[]} events 原始事件（不修改入参）
 * @returns {{events: object[], map: Map<number, number>}}
 */
export function renumberEvents(events) {
  const map = new Map()
  const out = []
  for (let i = 0; i < events.length; i++) {
    const source = events[i] && typeof events[i] === 'object' ? events[i] : {}
    const event = JSON.parse(JSON.stringify(source))
    if (Number.isSafeInteger(source.seq) && !map.has(source.seq)) map.set(source.seq, i)
    event.seq = i
    out.push(event)
  }
  for (const event of out) {
    if (event.surfaceOp && typeof event.surfaceOp === 'object') {
      event.surfaceOp.startSeq = remapSeq(event.surfaceOp.startSeq, map)
      event.surfaceOp.endSeq = remapSeq(event.surfaceOp.endSeq, map)
    }
    if (Array.isArray(event.sourceEventSeqs)) event.sourceEventSeqs = remapSeq(event.sourceEventSeqs, map)
    const data = event.data
    if (data && typeof data === 'object') {
      if (Array.isArray(data.sourceEventSeqs)) data.sourceEventSeqs = remapSeq(data.sourceEventSeqs, map)
      if (Array.isArray(data.restoredSourceSeqs)) data.restoredSourceSeqs = remapSeq(data.restoredSourceSeqs, map)
      if (Number.isSafeInteger(data.restoresSeq)) data.restoresSeq = remapSeq(data.restoresSeq, map)
      if (Number.isSafeInteger(data.replayedFrom)) data.replayedFrom = remapSeq(data.replayedFrom, map)
      if (Number.isSafeInteger(data.boundary)) data.boundary = remapSeq(data.boundary, map)
    }
  }
  return { events: out, map }
}

/**
 * 把修复计划落盘（先写 `.corrupt-<ts>.bak` 备份，再原子替换）。
 * @param {string} logPath 日志路径
 * @param {object} plan `diagnose()` 的返回值
 * @param {'renumber'|'truncate'} mode 修复策略
 * @returns {{backup: string, kept: number, dropped: number, mode: string}}
 */
export function applyRepair(logPath, plan, mode = 'renumber') {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = `${logPath}.corrupt-${stamp}.bak`
  fs.copyFileSync(logPath, backup)
  const kept = mode === 'truncate' ? plan.events.slice(0, plan.keep) : renumberEvents(plan.events).events
  const tmp = `${logPath}.repair-${process.pid}.tmp`
  fs.writeFileSync(tmp, encodeSessionFile(plan.header, kept))
  fs.renameSync(tmp, logPath)
  return { backup, kept: kept.length, dropped: plan.events.length - kept.length, mode }
}

function scanRoot(root) {
  const hits = []
  const walk = dir => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.jsonl.zstd')) {
        try {
          const plan = diagnose(full)
          if (!plan.ok) hits.push({ file: full, index: plan.index, drop: plan.drop, seq: plan.anomaly.seq })
        } catch (error) {
          hits.push({ file: full, error: String(error && error.message) })
        }
      }
    }
  }
  walk(root)
  return hits
}

function main(argv) {
  const args = argv.slice(2)
  const scanAt = args.indexOf('--scan')
  if (scanAt >= 0) {
    const root = args[scanAt + 1]
    if (!root) {
      console.error('用法：node scripts/repair-log.mjs --scan <sessions 目录>')
      return 2
    }
    const hits = scanRoot(root)
    console.log(hits.length === 0 ? '全部日志健康（seq 密集递增）' : JSON.stringify(hits, null, 2))
    return hits.length === 0 ? 0 : 1
  }
  const file = args.find(a => !a.startsWith('--'))
  if (!file) {
    console.error('用法：node scripts/repair-log.mjs <session.v4.jsonl.zstd> [--write]')
    return 2
  }
  const modeArg = args.find(a => a.startsWith('--mode='))
  const mode = modeArg ? modeArg.slice('--mode='.length) : 'renumber'
  if (mode !== 'renumber' && mode !== 'truncate') {
    console.error('--mode 只支持 renumber（默认）或 truncate')
    return 2
  }
  const plan = diagnose(file)
  if (plan.ok) {
    console.log(`健康：${file}（${plan.count} 个事件，seq 密集递增）`)
    return 0
  }
  console.log(`损坏：${file}`)
  console.log(`  事件 ${plan.count} 个；首个异常在 index ${plan.index}（seq=${plan.anomaly.seq}，期望 ${plan.anomaly.expected}）；重复 seq 事件 ${plan.duplicates} 个`)
  console.log(
    mode === 'renumber'
      ? `  修复计划（renumber）：保留全部 ${plan.count} 个事件，按文件顺序重排 seq 并改写交叉引用（零内容丢失）`
      : `  修复计划（truncate）：保留前 ${plan.keep} 个事件，截断 ${plan.drop} 个（截断点之后一律丢弃）`,
  )
  if (plan.density && plan.density.ok === false) console.log(`  密度校验：${JSON.stringify(plan.density)}`)
  if (!args.includes('--write')) {
    console.log('  （未写盘；确认后加 --write。写入前会自动备份为 *.corrupt-<ts>.bak）')
    return 1
  }
  const result = applyRepair(file, plan, mode)
  const after = diagnose(file)
  console.log(`  已修复（${result.mode}）：${result.kept} 个事件、丢弃 ${result.dropped} 个；备份 ${result.backup}`)
  console.log(`  复检：${after.ok ? '健康' : '仍不健康（请保留备份并反馈）'}`)
  return after.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv)
}
