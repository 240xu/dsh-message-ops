#!/usr/bin/env node
/**
 * scripts/make-bench-fixture.mjs — 确定性会话夹具生成器（bench 共用）。
 *
 * 为什么存在：`bench/*.mjs` 各自造夹具（derive/incremental/panel-scale 的事件流
 * 语义互不相同），且都不带真实宿主的 `request/header` 形状 —— 于是「派生缓存内存」
 * 「尾窗缓存」「面板载荷」这类跨文件性能闸无法共用一个可复现语料。这里把夹具收成
 * 唯一来源：给定 `--rows N --seed S`，写出一份**逐字节确定性**的 v4 会话日志到临时
 * `DSH_HOME`，并打印路径/规模/sha256，供 bench 与 gate 复用。
 *
 * 与真实宿主兼容（不是「插件自己读得动」就算）：
 *  - 首帧恰一行 `{"type":"session","version":4,...}`（header 帧独立，同
 *    `src/session-file.js` 的物化编码）；
 *  - 每个 turn：`turn/start` → `step/start` → `request/header`
 *    `{reason, turn, step, header:{config, tools:[非空]}}` → `system/message`（仅首轮，
 *    且是**首个 surface 节点**）→ `user/message` → `assistant/message` →
 *    `step/end` → `turn/end`；
 *  - surface 事件带 `surfaceOp:"append"`，`assistant/message` 带 `stream:[]`；
 *  - 多帧 zstd（带 checksum，帧参数同 `compressFrame`）——尾窗按帧边界定位，
 *    单帧大日志无法演示「只读尾部窗口」；
 *  - `seq` 从 0 连续、`time` 单调递增。
 *
 * 确定性口径：同一组参数在同一 Node 版本下**字节相同**（sha256 可对拍）；文本由
 * 固定 PRNG（mulberry32）+ 固定词表生成，不含时间戳/随机 UUID/机器路径。
 *
 * 用法：
 *   node scripts/make-bench-fixture.mjs --rows 5000 --seed 1
 *   node scripts/make-bench-fixture.mjs --rows 12000 --seed 400 --home /tmp/mops-bench --json
 *   node scripts/make-bench-fixture.mjs --rows 200 --frame-events 0    # 单事件帧（旧物化形态）
 *
 * 参数：
 *   --rows N            目标**消息行**数（system + user + assistant；实际值取偶数轮近似）
 *   --seed S            确定性种子（整数）
 *   --home DIR          写入的 DSH_HOME（缺省 mkdtemp 一个临时目录）
 *   --frame-events N    每个事件帧的事件数（缺省 64；0 = 全部事件并进一帧）
 *   --text-chars N      每条消息正文的目标字符数（缺省 300）
 *   --json              只打印一行 JSON（缺省打印人类摘要 + 一行 JSON）
 *
 * 输出 JSON：{home, sessionId, dir, logPath, rows, turns, events, frames, bytes, sha256}
 *
 * 纯离线：不读真实日志、不调 HTTP、不 import `src/`（夹具生成与插件实现解耦，
 * 避免「用被测实现造语料」的自证）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync, constants } from 'node:zlib'

const PROVIDER = 'deepseek-official'
const MODEL = 'deepseek-v4.1-flash'
const CREATED_AT = 1_792_000_000_000

/** 宿主真实 `request/header.header.tools` 的形状（非空；参数 schema 各一）。 */
const TOOLS = [
  {
    name: 'bash',
    description: 'Run a shell command in the workspace.',
    parameters: { type: 'object', properties: { command: { type: 'string' }, timeoutMs: { type: 'number' } }, required: ['command'] },
  },
  {
    name: 'read',
    description: 'Read a UTF-8 text file.',
    parameters: { type: 'object', properties: { file_path: { type: 'string' }, limit: { type: 'number' } }, required: ['file_path'] },
  },
]

/** 确定性词表：中英混排，避免纯拉丁文本把 UTF-8 每行字节压得过低。 */
const WORDS = [
  '会话', '缓存', '派生', '磁盘', '回滚', '恢复', '分叉', '编辑器', '面板', '协议',
  '性能', '基准', '回归', '阈值', '内存', '压缩', '解压', '帧', '序列', '指纹',
  '尾窗', '宿主', '契约', '轮次', '节点', '注入', '渲染', '调度',
  'session', 'cache', 'derive', 'frame', 'rollback', 'restore', 'panel', 'budget',
  'latency', 'baseline', 'regression', 'fixture', 'deterministic', 'workspace',
  'terminal', 'sandbox', 'agent', 'prompt', 'token', 'stream', 'snapshot', 'compact',
]

/**
 * mulberry32：32-bit 确定性 PRNG（同 seed 同序列，跨平台稳定）。
 * @param {number} seed 种子
 * @returns {() => number} 返回 [0,1) 的生成器
 */
export function mulberry32(seed) {
  let a = seed >>> 0
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 生成一段确定性正文：词表取样到目标字符数，中英混排 + 空格。 */
function textOf(rng, chars) {
  let out = ''
  while (out.length < chars) {
    out += WORDS[Math.floor(rng() * WORDS.length)]
    if (out.length < chars) out += rng() < 0.5 ? ' ' : ''
  }
  return out.slice(0, chars)
}

/** 由 seed + rows 派生稳定会话 id（满足 `isSessionId` 的 v4 UUID 变体形状）。 */
function sessionIdOf(seed, rows) {
  const hex = crypto.createHash('sha256').update(`mops-bench|${seed}|${rows}`).digest('hex')
  return `session-${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function frameOf(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
}

/**
 * 生成「真机形状」事件流（不含编码）。
 *
 * rows 是**消息行**目标（system 1 行 + 每轮 user/assistant 各 1 行）；实际行数 =
 * 2×turns + 1，取不小于目标的最小值。
 * @param {{rows:number, seed:number, textChars?:number}} options rows/seed/正文长度
 * @returns {{header:object, events:object[], rows:number, turns:number}}
 */
export function fixtureEvents({ rows, seed, textChars = 300 }) {
  if (!Number.isSafeInteger(rows) || rows < 1) throw new Error(`invalid rows: ${rows}`)
  if (!Number.isSafeInteger(seed)) throw new Error(`invalid seed: ${seed}`)
  const turns = Math.max(1, Math.ceil((rows - 1) / 2))
  const rng = mulberry32(seed)
  const header = {
    type: 'session',
    version: 4,
    id: sessionIdOf(seed, rows),
    createdAt: CREATED_AT,
    cwd: '/tmp/mops-bench',
    // 真实宿主的 v4 物理头字段（缺 isSeeded 会被 v4 恢复闸拒绝）：
    // 见 test/host-gate.test.js 的 HEADER。
    isSeeded: false,
    delegationDepth: 0,
  }
  const events = []
  let seq = 0
  let time = CREATED_AT
  const push = (type, data, extra) => {
    events.push({ type, seq: seq++, time: time++, data, ...(extra || {}) })
  }
  for (let turn = 1; turn <= turns; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push('request/header', {
      // 宿主校验器只接受 initial/resume/change/series（`continuation` 会被 v4 恢复闸拒绝）。
      reason: turn === 1 ? 'initial' : 'change',
      turn,
      step: 1,
      header: {
        config: { provider: PROVIDER, model: MODEL, maxTokens: 256000, reasoningEffort: 'high' },
        adapterDefaults: { maxTokens: true, reasoningEffort: true },
        tools: TOOLS,
      },
    })
    if (turn === 1) {
      push(
        'system/message',
        {
          turn,
          step: 1,
          message: {
            id: 'sys-1',
            role: 'system',
            source: { kind: 'system-prompt' },
            content: [{ type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' }],
          },
        },
        { surfaceOp: 'append' },
      )
    }
    const userText = `第 ${turn} 轮提问：${textOf(rng, textChars)}`
    const assistantText = `第 ${turn} 轮回答：${textOf(rng, textChars)}`
    push(
      'user/message',
      { id: `u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      {
        turn,
        step: 1,
        stream: [],
        message: {
          id: `a${turn}`,
          role: 'assistant',
          source: { kind: 'model', provider: PROVIDER, model: MODEL },
          content: [{ type: 'text', text: assistantText }],
        },
      },
      { surfaceOp: 'append' },
    )
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return { header, events, rows: 2 * turns + 1, turns }
}

/**
 * 编码为多帧 zstd 日志：帧 0 = header 恰一行；其后按 `frameEvents` 拆分事件帧。
 *
 * `frame-events <= 0` 时退回「header 帧 + 单一事件帧」（旧物化形态，尾窗定位不到
 * 完整帧，仅供对照）。
 * @param {object} header 会话头
 * @param {object[]} events 事件数组
 * @param {number} [frameEvents] 每帧事件数
 * @returns {Buffer} 日志字节
 */
export function encodeFixture(header, events, frameEvents = 64) {
  const parts = [frameOf(JSON.stringify(header) + '\n')]
  const per = Number.isSafeInteger(frameEvents) && frameEvents > 0 ? frameEvents : events.length || 1
  for (let i = 0; i < events.length; i += per) {
    parts.push(frameOf(events.slice(i, i + per).map(e => JSON.stringify(e)).join('\n') + '\n'))
  }
  return Buffer.concat(parts)
}

/**
 * 生成并落盘一份夹具。
 *
 * 会话目录：`<home>/sessions/bench/<sessionId>/session.v4.jsonl.zstd`。
 * 同参数重复调用产出**相同字节**（sha256 相同）；`home` 缺省时 mkdtemp。
 * @param {{home?:string, rows:number, seed:number, frameEvents?:number, textChars?:number}} options 夹具参数
 * @returns {{home:string, sessionId:string, dir:string, logPath:string, rows:number, turns:number,
 *   events:number, frames:number, bytes:number, sha256:string}}
 */
export function makeFixture({ home, rows, seed, frameEvents = 64, textChars = 300 }) {
  const root = home ? path.resolve(home) : fs.mkdtempSync(path.join(os.tmpdir(), `mops-bench-${seed}-`))
  const { header, events, rows: actualRows, turns } = fixtureEvents({ rows, seed, textChars })
  const buffer = encodeFixture(header, events, frameEvents)
  const dir = path.join(root, 'sessions', 'bench', header.id)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, buffer)
  return {
    home: root,
    sessionId: header.id,
    dir,
    logPath,
    rows: actualRows,
    turns,
    events: events.length,
    frames: 1 + (Math.ceil(events.length / (frameEvents > 0 ? frameEvents : events.length || 1))),
    bytes: buffer.length,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { rows: 1000, seed: 1, home: undefined, frameEvents: 64, textChars: 300, json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = () => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) throw new Error(`${arg} needs a value`)
      i += 1
      return v
    }
    switch (arg) {
      case '--rows': opts.rows = Number.parseInt(value(), 10); break
      case '--seed': opts.seed = Number.parseInt(value(), 10); break
      case '--home': opts.home = value(); break
      case '--frame-events': opts.frameEvents = Number.parseInt(value(), 10); break
      case '--text-chars': opts.textChars = Number.parseInt(value(), 10); break
      case '--json': opts.json = true; break
      case '--help': case '-h': opts.help = true; break
      default: throw new Error(`unknown argument: ${arg}`)
    }
  }
  return opts
}

function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`make-bench-fixture: ${error.message}`)
    process.exit(2)
  }
  if (opts.help) {
    console.log('usage: node scripts/make-bench-fixture.mjs --rows N --seed S [--home DIR] [--frame-events N] [--text-chars N] [--json]')
    return
  }
  let fixture
  try {
    fixture = makeFixture(opts)
  } catch (error) {
    console.error(`make-bench-fixture: ${error.message}`)
    process.exit(2)
  }
  if (opts.json) {
    console.log(JSON.stringify(fixture))
    return
  }
  console.log(`夹具（rows=${opts.rows} seed=${opts.seed} frameEvents=${opts.frameEvents} textChars=${opts.textChars}）`)
  console.log(`  home      ${fixture.home}`)
  console.log(`  session   ${fixture.sessionId}`)
  console.log(`  log       ${fixture.logPath}`)
  console.log(`  行/轮/事件/帧  ${fixture.rows} / ${fixture.turns} / ${fixture.events} / ${fixture.frames}`)
  console.log(`  压缩字节  ${fixture.bytes}（sha256 ${fixture.sha256.slice(0, 16)}…）`)
  console.log(JSON.stringify(fixture))
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) main()
