#!/usr/bin/env node
/**
 * scripts/bench-revert.mjs — 磁盘写路径（revert/delete）分阶段基准。
 *
 * 度量对象：`runDiskWrite`（src/index.js）—— store-miss 会话的 revert/delete 提交。
 * 每次提交都要「读盘 → 校验 → 规划 → 物化 → 追加 + fsync → 自检」，其中读盘
 * （zstd 解压 + JSON 解析）占绝大部分。本脚本用 `_internals.setDiskWritePhaseHookForTests`
 * 在每个阶段边界打点，输出**同一进程内**逐次提交的分阶段耗时，便于对比
 * 「首次全量读」与「后续增量索引命中」。
 *
 * 为什么用例是 `_internals.opsCommit`：生产 HTTP 入口（`POST /api/message-ops/revert`）
 * 在本函数之上只有鉴权 / body 解析；这里直接驱动同一条事务（与
 * test/disk-write-audit.test.js 等既有真执行用例同口径），排除网络与鉴权噪声。
 *
 * 每个场景在**独立子进程**里跑（夹具互不复用、内存不跨场景累积、索引缓存天然冷启动），
 * 子进程把结果以一行 JSON 交给父进程汇总；父进程可 `--compare` 一份旧结果打印
 * before/after 表。
 *
 * 用法：
 *   node scripts/bench-revert.mjs                         # 全部场景（1k/6k/12k/真实大小）
 *   node scripts/bench-revert.mjs --iterations 5
 *   node scripts/bench-revert.mjs --only 6k,12k
 *   node scripts/bench-revert.mjs --skip-large            # 跳过 ~29MB 场景（省时间/内存）
 *   node scripts/bench-revert.mjs --out /tmp/before.json  # 落盘 JSON 供报告引用
 *   node scripts/bench-revert.mjs --compare /tmp/before.json
 *
 * 输出 JSON：{runtime, scenarios:[{name, fixture, delete:[{totalMs, phases}], revert:[...], memory}]}
 * 纯离线：夹具由 scripts/make-bench-fixture.mjs 生成，不读真实会话、不联网。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(import.meta.url)
const REPO = path.resolve(path.dirname(SCRIPT), '..')

/**
 * 取中位数（偶数个取平均；空数组 0）。
 * @param {number[]} values 数值
 * @returns {number} 中位数
 */
function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * 多轮采样的同一操作序列 → 逐次中位数（phase 与 total 分别取中位数）。
 * @param {Array<Array<object>>} lists 每轮的 op 数组
 * @returns {Array<object>} 合并后的 op 数组
 */
function mergeOps(lists) {
  const length = Math.min(...lists.map(list => list.length))
  const out = []
  for (let index = 0; index < length; index += 1) {
    const ops = lists.map(list => list[index])
    const phaseNames = new Set(ops.flatMap(op => Object.keys(op.phases || {})))
    const phases = {}
    for (const name of phaseNames) phases[name] = Math.round(median(ops.map(op => op.phases[name] || 0)) * 10) / 10
    const head = ops[0]
    out.push({
      mode: head.mode,
      seq: head.seq,
      shadowedCount: head.shadowedCount,
      totalMs: Math.round(median(ops.map(op => op.totalMs)) * 10) / 10,
      phases,
    })
  }
  return out
}

/**
 * 多轮采样合并成一条场景结果（fixture/memory/index 取首轮或最大值）。
 * @param {object[]} samples 各轮结果
 * @returns {object} 合并结果
 */
function mergeRepeats(samples) {
  const first = samples[0]
  return {
    ...first,
    delete: mergeOps(samples.map(sample => sample.delete)),
    revert: mergeOps(samples.map(sample => sample.revert)),
    memory: {
      rssMB: Math.max(...samples.map(sample => sample.memory.rssMB)),
      heapUsedMB: Math.max(...samples.map(sample => sample.memory.heapUsedMB)),
    },
    samples: samples.map(sample => ({ delete: sample.delete, revert: sample.revert, memory: sample.memory })),
  }
}

/**
 * 起一个子进程跑一个场景，返回其 JSON。
 * @param {object} scenario 场景参数
 * @param {object} opts 见 parseArgs
 * @returns {Promise<object>} 场景结果
 */
function runChildScenario(scenario, opts) {
  return new Promise((resolve, reject) => {
    const args = [
      SCRIPT,
      '--child',
      '--rows', String(scenario.rows),
      '--seed', String(scenario.seed),
      '--text-chars', String(scenario.textChars),
      '--iterations', String(opts.iterations),
    ]
    if (opts.noIndex) args.push('--no-index')
    const child = spawn(process.execPath, args, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => {
      stdout += chunk
    })
    child.stderr.on('data', chunk => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', code => {
      const line = stdout.split('\n').find(l => l.startsWith('__BENCH_JSON__'))
      if (code !== 0 || !line) {
        reject(new Error(`${scenario.name}: child failed (code ${code}) ${stderr.slice(-800)}`))
        return
      }
      try {
        resolve(JSON.parse(line.slice('__BENCH_JSON__'.length)))
      } catch (error) {
        reject(new Error(`${scenario.name}: bad child JSON: ${error.message}`))
      }
    })
  })
}

/**
 * 场景表：行数按「消息行」计（1k/6k/12k），真实大小两个场景用更大正文把压缩体积
 * 抬到 11.4MB / 28.8MB（本仓库注释里真实语料最大会话 10.8MB / 137MB 两端）。
 * textChars 只影响正文长度（不影响事件数/帧结构），事件数固定 = 7×回合 + 1。
 */
const SCENARIOS = [
  { name: '1k', rows: 1000, seed: 11, textChars: 300 },
  { name: '6k', rows: 6000, seed: 11, textChars: 300 },
  { name: '12k', rows: 12000, seed: 12, textChars: 300 },
  { name: 'real-11mb', rows: 12000, seed: 13, textChars: 2500 },
  { name: 'real-29mb', rows: 12000, seed: 17, textChars: 7000, large: true },
]

/**
 * 解析命令行参数。
 * @param {string[]} argv process.argv.slice(2)
 * @returns {object} 选项
 */
function parseArgs(argv) {
  const opts = {
    child: false,
    rows: 1000,
    seed: 11,
    textChars: 300,
    iterations: 4,
    repeats: 1,
    noIndex: false,
    home: undefined,
    only: null,
    skipLarge: false,
    out: null,
    compare: null,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = () => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) throw new Error(`${arg} needs a value`)
      i += 1
      return v
    }
    switch (arg) {
      case '--child': opts.child = true; break
      case '--rows': opts.rows = Number.parseInt(value(), 10); break
      case '--seed': opts.seed = Number.parseInt(value(), 10); break
      case '--text-chars': opts.textChars = Number.parseInt(value(), 10); break
      case '--iterations': opts.iterations = Number.parseInt(value(), 10); break
      case '--repeats': opts.repeats = Number.parseInt(value(), 10); break
      case '--no-index': opts.noIndex = true; break
      case '--home': opts.home = value(); break
      case '--only': opts.only = value().split(',').filter(Boolean); break
      case '--skip-large': opts.skipLarge = true; break
      case '--out': opts.out = value(); break
      case '--compare': opts.compare = value(); break
      case '--help': case '-h': opts.help = true; break
      default: throw new Error(`unknown argument: ${arg}`)
    }
  }
  return opts
}

/**
 * 夹具里第 t 轮（1-based）用户消息的 seq（scripts/make-bench-fixture.mjs 的固定布局：
 * 第 1 轮 8 个事件（多一条 system/message），之后每轮 7 个；user 在轮内第 4 位）。
 * @param {number} turn 轮号（1-based）
 * @returns {number} seq
 */
function userSeqOfTurn(turn) {
  return 7 * turn - 3
}

/**
 * 由一个提交的 marks 计算阶段耗时（相邻边界之差）。
 *
 * 重试（`continue`）会让 marks 重复出现：同名阶段累加即可——总和仍等于总耗时
 *（末尾 `tail` = 最后一个边界到返回结果之间，例如 resultOf 的字符串拼接）。
 * @param {Array<[string, number]>} marks 阶段边界打点
 * @param {number} startedAt 提交开始时刻
 * @param {number} endedAt 提交结束时刻
 * @returns {{phases:object, totalMs:number}} 分阶段毫秒（1 位小数）与总耗时
 */
function phasesOf(marks, startedAt, endedAt) {
  const phases = {}
  let prev = startedAt
  for (const [name, at] of marks) {
    phases[name] = (phases[name] || 0) + (at - prev)
    prev = at
  }
  phases.tail = (phases.tail || 0) + (endedAt - prev)
  const rounded = {}
  for (const [name, ms] of Object.entries(phases)) rounded[name] = Math.round(ms * 10) / 10
  return { phases: rounded, totalMs: Math.round((endedAt - startedAt) * 10) / 10 }
}

/**
 * 子进程：生成夹具 → 在同一会话上连续提交 → 打印一行 JSON。
 * @param {object} opts 见 parseArgs
 * @returns {Promise<void>} 完成后 process.exit
 */
async function runChild(opts) {
  const createdHome = opts.home === undefined
  const home = opts.home || fs.mkdtempSync(path.join(os.tmpdir(), 'mops-bench-revert-'))
  process.env.DSH_HOME = home
  const cleanup = () => {
    if (!createdHome) return
    try {
      fs.rmSync(home, { recursive: true, force: true })
    } catch {
      /* 临时目录清理失败不影响结果 */
    }
  }
  try {
    const { makeFixture } = await import('./make-bench-fixture.mjs')
    const { _internals } = await import('../src/index.js')
    // 对照组：同一份代码上关掉增量索引（等价于改动前的全量读路径），
    // 用于把「功能收益」与「机器/负载漂移」分开。
    if (opts.noIndex) _internals.setLogIndexEnabledForTests(false)
    const emptyCtx = { get: () => undefined }
    // 两个会话：delete 连续提交、revert 冷启动 + 回暖各一次（不同赛道的写批次不同）。
    const deleteFx = makeFixture({ home, rows: opts.rows, seed: opts.seed, textChars: opts.textChars })
    const revertFx = makeFixture({ home, rows: opts.rows, seed: opts.seed + 1, textChars: opts.textChars })
    const turns = deleteFx.turns

    let activeMarks = []
    _internals.setDiskWritePhaseHookForTests(name => {
      activeMarks.push([name, performance.now()])
    })

    /**
     * 驱动一次提交并计时。
     * @param {string} mode delete / revert
     * @param {string} sessionId 会话 id
     * @param {number} seq 目标 seq
     * @returns {Promise<{totalMs:number, phases:object}>} 计时结果
     */
    const timedCommit = async (mode, sessionId, seq) => {
      activeMarks = []
      const started = performance.now()
      let out
      try {
        out = await _internals.opsCommit(emptyCtx, mode, sessionId, seq)
      } catch (error) {
        throw new Error(`${mode} seq ${seq} failed: ${error && error.message}`)
      }
      const ended = performance.now()
      if (!out || out.ok !== true) throw new Error(`${mode} seq ${seq} returned a non-ok result`)
      const result = phasesOf(activeMarks, started, ended)
      result.mode = mode
      result.seq = seq
      result.shadowedCount = out.shadowedCount
      return result
    }

    const deletes = []
    for (let i = 0; i < opts.iterations; i += 1) {
      // 从最后一轮往前挑可见的用户消息（每轮一条，互不遮蔽）。
      const turn = turns - i
      if (turn < 2) break
      deletes.push(await timedCommit('delete', deleteFx.sessionId, userSeqOfTurn(turn)))
    }

    // revert：先回撤到靠后的一轮（冷），再回撤到第 2 轮（回暖；目标仍在 surface 上）。
    const reverts = []
    const firstTurn = Math.max(3, turns - 10)
    reverts.push(await timedCommit('revert', revertFx.sessionId, userSeqOfTurn(firstTurn)))
    reverts.push(await timedCommit('revert', revertFx.sessionId, userSeqOfTurn(2)))

    const memory = process.memoryUsage()
    // 写路径增量索引的观测口（只有计数与字节；关闭索引时为全 0）。
    const stats = typeof _internals.logIndexStats === 'function' ? _internals.logIndexStats() : null
    const payload = {
      scenario: opts.name || `rows-${opts.rows}-text-${opts.textChars}`,
      fixture: {
        rows: deleteFx.rows,
        events: deleteFx.events,
        frames: deleteFx.frames,
        bytes: deleteFx.bytes,
        mb: Math.round((deleteFx.bytes / 1048576) * 100) / 100,
        turns,
      },
      delete: deletes,
      revert: reverts,
      memory: {
        rssMB: Math.round((memory.rss / 1048576) * 10) / 10,
        heapUsedMB: Math.round((memory.heapUsed / 1048576) * 10) / 10,
      },
      index: stats,
      node: process.version,
    }
    console.log(`__BENCH_JSON__${JSON.stringify(payload)}`)
  } finally {
    cleanup()
  }
}

/**
 * 父进程：对每个场景起一个子进程，收集 JSON 并打印/落盘。
 * @param {object} opts 见 parseArgs
 * @returns {Promise<void>} 完成后 process.exit
 */
async function runParent(opts) {
  let scenarios = SCENARIOS
  if (opts.skipLarge) scenarios = scenarios.filter(s => !s.large)
  if (opts.only && opts.only.length > 0) scenarios = scenarios.filter(s => opts.only.includes(s.name))
  if (scenarios.length === 0) throw new Error('no scenario selected')
  const results = []
  for (const scenario of scenarios) {
    process.stderr.write(`[bench-revert] ${scenario.name}: rows=${scenario.rows} textChars=${scenario.textChars} ... `)
    const samples = []
    for (let repeat = 0; repeat < opts.repeats; repeat += 1) {
      samples.push(await runChildScenario(scenario, opts))
    }
    const result = opts.repeats > 1 ? mergeRepeats(samples) : samples[0]
    result.scenario = scenario.name
    process.stderr.write(`${result.fixture.mb}MB, ${result.delete.length} deletes + ${result.revert.length} reverts\n`)
    results.push(result)
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    iterations: opts.iterations,
    repeats: opts.repeats,
    indexEnabled: opts.noIndex !== true,
    scenarios: results,
  }
  if (opts.out) {
    fs.writeFileSync(opts.out, JSON.stringify(payload, null, 2) + '\n')
    process.stderr.write(`[bench-revert] wrote ${opts.out}\n`)
  }

  if (opts.compare) {
    const before = JSON.parse(fs.readFileSync(opts.compare, 'utf8'))
    printComparison(before, payload)
  } else {
    printTable(payload)
  }
  console.log(JSON.stringify(payload, null, 2))
}

/** 毫秒格式化成定宽字符串。 */
function ms(v) {
  return typeof v === 'number' ? v.toFixed(1).padStart(8) : String(v).padStart(8)
}

/**
 * 打印单次运行的阶段表。
 * @param {object} payload 结果
 * @returns {void}
 */
function printTable(payload) {
  for (const s of payload.scenarios) {
    console.log(`\n=== ${s.scenario}  (${s.fixture.mb}MB / ${s.fixture.rows} 行 / ${s.fixture.events} 事件) ===`)
    const rows = []
    for (const op of s.delete) rows.push({ label: `delete#${s.delete.indexOf(op) + 1}`, ...op })
    for (const op of s.revert) rows.push({ label: `revert#${s.revert.indexOf(op) + 1}`, ...op })
    console.log('op          total    stat    read    gate    plan  material precheck  append  verify  adopt   tail')
    for (const r of rows) {
      const p = r.phases
      console.log(
        `${r.label.padEnd(10)} ${ms(r.totalMs)} ${ms(p.stat)} ${ms(p.read)} ${ms(p.gate)} ${ms(p.plan)} ${ms(p.materialize)} ${ms(p.precheck)} ${ms(p.append)} ${ms(p.verify)} ${ms(p.adopt)} ${ms(p.tail)}`,
      )
    }
    console.log(`memory rss=${s.memory.rssMB}MB heap=${s.memory.heapUsedMB}MB${s.index ? ' index=' + JSON.stringify(s.index) : ''}`)
  }
}

/**
 * 打印 before/after 对照表（按场景名 + 操作序号对齐）。
 * @param {object} before 旧结果
 * @param {object} after 新结果
 * @returns {void}
 */
function printComparison(before, after) {
  console.log('\n=== before/after（total ms；比例 = after/before）===')
  console.log('scenario    op        before    after    ratio    delta')
  const beforeBy = new Map(before.scenarios.map(s => [s.scenario, s]))
  for (const s of after.scenarios) {
    const b = beforeBy.get(s.scenario)
    if (!b) continue
    const ops = ['delete', 'revert']
    for (const op of ops) {
      const n = Math.max(s[op].length, b[op].length)
      for (let i = 0; i < n; i += 1) {
        const av = s[op][i] && s[op][i].totalMs
        const bv = b[op][i] && b[op][i].totalMs
        if (typeof av !== 'number' || typeof bv !== 'number') continue
        const ratio = bv > 0 ? av / bv : 0
        console.log(
          `${s.scenario.padEnd(11)} ${(op + '#' + (i + 1)).padEnd(8)} ${ms(bv)} ${ms(av)} ${ratio.toFixed(3).padStart(8)} ${(av - bv >= 0 ? '+' : '') + (av - bv).toFixed(1)}ms`,
        )
      }
    }
  }
  console.log('\n=== 分阶段（after）===')
  printTable(after)
}

const opts = parseArgs(process.argv.slice(2))
if (opts.help) {
  console.log('usage: node scripts/bench-revert.mjs [--iterations N] [--only 1k,6k] [--skip-large] [--out FILE] [--compare FILE]')
} else if (opts.child) {
  await runChild(opts)
} else {
  await runParent(opts)
}
