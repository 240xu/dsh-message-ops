/**
 * 增量日志索引（0.69.0）对拍测试。
 *
 * 覆盖两件事，缺一不可：
 *   ① **语义对拍**：索引命中/增量合并后的规划，必须与全量读路径的
 *      `planNoticeWindow` / `planDeleteFromEvents` / `planRevertFromEvents` 逐字段一致
 *      （成功结果与拒绝文案/状态码都要一致）。这是「缓存只是派生视图」的硬证明。
 *   ② **失效矩阵**：mtime+size 之外的前缀指纹、inode/dev、截断、删除、撕裂尾/撕裂行、
 *      超大会话、篡改索引 —— 每一格都必须丢弃索引并退回全量读，绝不能用旧索引写出字节。
 *
 * 夹具用 `encodeSessionFile` 直接落盘（与 scripts/make-bench-fixture.mjs 同形的 v4 多帧
 * 日志），写操作一律走生产入口 `_internals.opsCommit`（磁盘路径），不碰任何私有宿主 API。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'

process.env.DSH_HOME = makeTempDir('mops-log-index-')
const HOME = process.env.DSH_HOME

const { encodeSessionFile, readSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { planNoticeWindow, planDeleteFromEvents, planRevertFromEvents, diskSurfaceNodes } = await import('../src/ops-core.js')
const indexModule = await import('../src/log-index-cache.js')
const { _internals } = await import('../src/index.js')

const emptyCtx = { get: () => undefined }
let sessionCounter = 0

/** 一个合法且唯一的会话 id（`isSessionId` 的两种拼写之一：带 session- 前缀）。 */
function freshSid() {
  sessionCounter += 1
  const n = String(sessionCounter).padStart(8, '0')
  return `session-${n}-0000-4000-8000-${String(sessionCounter).padStart(12, '0')}`
}

/** 合法 v4 会话头。 */
function headerOf(sid) {
  return { type: 'session', version: 4, id: sid, createdAt: 1_790_000_000_000, cwd: '/tmp/index-test', delegationDepth: 0 }
}

/**
 * 由「部分事件」生成带 seq/time 的事件数组（seq 从 0 连续）。
 * @param {Array<{type:string, data?:object, extra?:object}>} parts 部分事件
 * @returns {object[]} 完整事件
 */
function makeEvents(parts) {
  let seq = 0
  let time = 1_790_000_000_000
  return parts.map(part => ({
    type: part.type,
    seq: seq++,
    time: time++,
    data: part.data === undefined ? {} : part.data,
    ...(part.extra || {}),
  }))
}

/** 用户消息附件（surfaceOp:append）。 */
function userPart(text, id) {
  return {
    type: 'user/message',
    data: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    extra: { surfaceOp: 'append' },
  }
}

/** 助手消息附件（surfaceOp:append）。 */
function assistantPart(text, id, turn) {
  return {
    type: 'assistant/message',
    data: {
      turn,
      step: 1,
      stream: [],
      message: {
        id,
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text }],
      },
    },
    extra: { surfaceOp: 'append' },
  }
}

/**
 * 形状丰富的事件流：覆盖 4 类消息、tool/call、tool/result、OTHER 类型（request/header、
 * session/title）、宿主 surface 改写（正/反区间 + tool 改写）、自有回撤 marker、
 * 以及「折叠端点找不到 → 凭据/数值回退」的畸形 marker。
 * @returns {object[]} 事件
 */
function richEvents() {
  const parts = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    {
      type: 'request/header',
      data: { reason: 'initial', turn: 1, step: 1, header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'bash' }] } },
    },
    {
      type: 'system/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'sys',
          role: 'system',
          source: { kind: 'system-prompt' },
          content: [{ type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' }],
        },
      },
      extra: { surfaceOp: 'append' },
    },
    userPart('第一问', 'u1'),
    assistantPart('第一个回答', 'a1', 1),
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'bash' }, extra: { surfaceOp: 'append' } },
    { type: 'tool/result', data: { turn: 1, step: 1, callId: 'c1', content: [{ type: 'text', text: 'ok' }] }, extra: { surfaceOp: 'append' } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
    { type: 'request/header', data: { reason: 'change', turn: 2, step: 1, header: { config: { provider: 'p', model: 'm' }, tools: [] } } },
    userPart('第二问', 'u2'),
    assistantPart('第二个回答', 'a2', 2),
    { type: 'step/end', data: { turn: 2, step: 1 } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    // 宿主 compaction checkpoint：user/message + replace（正区间 + 凭据）。
    {
      type: 'user/message',
      data: { id: 'c1', role: 'user', source: { kind: 'compaction' }, content: [{ type: 'text', text: 'checkpoint' }] },
      extra: { surfaceOp: { op: 'replace', startSeq: 5, endSeq: 8 }, sourceEventSeqs: [5, 6, 7, 8] },
    },
    // 宿主 tool 改写：tool/result + replace。
    {
      type: 'tool/result',
      data: { turn: 2, step: 1, callId: 'c2', content: [{ type: 'text', text: 'rewritten' }] },
      extra: { surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 }, sourceEventSeqs: [6] },
    },
    // 自有回撤 marker：system/message + replace。
    {
      type: 'system/message',
      data: {
        turn: 3,
        step: 1,
        message: { id: 'm1', role: 'system', source: { kind: 'system' }, content: [] },
        text: '[消息回滚] 已回滚到 seq 5（含）之后的 2 个节点',
        opsMarker: 'message-ops/v1',
      },
      extra: { surfaceOp: { op: 'replace', startSeq: 5, endSeq: 16 }, sourceEventSeqs: [5, 6, 7, 8, 14, 15, 16] },
    },
    // 反向区间 + 存储形态凭据（[[start,end]] 对）：折叠端点找不到时走 reverse 回退。
    {
      type: 'system/message',
      data: {
        turn: 3,
        step: 1,
        message: { id: 'm2', role: 'system', source: { kind: 'system' }, content: [] },
        text: '[消息删除] 已遮蔽 seq 12',
        opsMarker: 'message-ops/v1',
      },
      extra: { surfaceOp: { op: 'replace', start: 16, end: 12 }, sourceEventSeqs: [[14, 16]] },
    },
    { type: 'session/title', data: { title: '索引对拍夹具' } },
    { type: 'turn/start', data: { turn: 4 } },
    { type: 'step/start', data: { turn: 4, step: 1 } },
    userPart('第三问', 'u3'),
  ]
  return makeEvents(parts)
}

/**
 * 落盘一份 v4 会话日志。
 * @param {object[]} events 事件
 * @param {{sid?:string, dir?:string}} [options] 会话 id / project 目录名
 * @returns {{sid:string, dir:string, logPath:string, header:object, events:object[]}} 会话
 */
function writeSession(events, options = {}) {
  const sid = options.sid || freshSid()
  const header = headerOf(sid)
  const dir = path.join(HOME, 'sessions', options.dir || 'proj-index', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile(header, events))
  return { sid, dir, logPath, header, events }
}

/** 取当前文件 stat。 */
function statOf(logPath) {
  return fs.statSync(logPath)
}

/** 同步捕获（返回值或 OpsError 的 status/message）。 */
function capture(fn) {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    return { ok: false, status: error && error.status !== undefined ? error.status : null, message: error && error.message }
  }
}

/**
 * 全量读路径的规划（生产实现）。
 * @param {object[]} events 全量事件
 * @param {'delete'|'revert'} mode 操作
 * @param {number} seq 目标
 * @returns {{ok:true, win:object, plan:object}|{ok:false, status:number|null, message:string}} 结果
 */
function fullPlan(events, mode, seq) {
  try {
    const win = planNoticeWindow(events)
    const plan = mode === 'delete' ? planDeleteFromEvents(events, seq) : planRevertFromEvents(events, seq)
    return { ok: true, win, plan }
  } catch (error) {
    return { ok: false, status: error && error.status !== undefined ? error.status : null, message: error && error.message }
  }
}

/**
 * 索引路径的规划。
 * @param {object} entry 索引条目
 * @param {'delete'|'revert'} mode 操作
 * @param {number} seq 目标
 * @returns {object} 与 fullPlan 同形的结果
 */
function indexedPlan(entry, mode, seq) {
  try {
    return { ok: true, ...indexModule.planFromIndex(entry, mode, seq) }
  } catch (error) {
    return { ok: false, status: error && error.status !== undefined ? error.status : null, message: error && error.message }
  }
}

/**
 * 对拍：窗口 + 每个 seq × delete/revert（含 404/409 的文案与状态码）。
 * @param {object} entry 索引条目
 * @param {object[]} events 同一份日志的全量事件
 * @param {string} label 断言标签
 * @returns {void}
 */
function assertPlanParity(entry, events, label) {
  assert.deepEqual(
    capture(() => indexModule.planNoticeWindowFromIndex(entry.window)),
    capture(() => planNoticeWindow(events)),
    `${label}: planNoticeWindow 必须与全量读一致`,
  )
  for (let seq = -2; seq <= events.length + 2; seq += 1) {
    for (const mode of ['delete', 'revert']) {
      assert.deepEqual(indexedPlan(entry, mode, seq), fullPlan(events, mode, seq), `${label}: ${mode} seq=${seq}`)
    }
  }
}

/** 去掉 time（同一操作两次落盘的时间戳可能差 1ms，其余字段必须逐字节等价）。 */
function stripTime(events) {
  return events.map(event => ({ ...event, time: 0 }))
}

/** 落盘事件里由实现随机生成的 UUID（message.id 等）；对拍时归一化。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 把两次独立写入的事件流规范成可逐字段比较的形态：time 归零、随机 UUID 归一化。
 * @param {object[]} events 事件
 * @returns {object[]} 规范化后的事件
 */
function normalizeEvents(events) {
  return JSON.parse(
    JSON.stringify(events, (key, value) => {
      if (key === 'time') return 0
      if (typeof value === 'string' && UUID_RE.test(value)) return '<uuid>'
      return value
    }),
  )
}

/**
 * 当前 surface 上**可以被 delete 的合法目标**（用生产规划器判定，避免手算折叠）。
 * @param {object[]} events 全量事件
 * @returns {number[]} 目标 seq 列表
 */
function deletableSeqs(events) {
  const nodes = diskSurfaceNodes(events)
  return nodes.filter(seq => fullPlan(events, 'delete', seq).ok === true)
}

/** 空白帧长度表：用 k 个空格做出一帧，长度可取 14..24 的每一个整数（确定性）。 */
const PAD_FRAME_BY_LENGTH = (() => {
  const byLength = new Map()
  for (let k = 0; k <= 4000; k += 1) {
    const frame = zstdCompressSync(Buffer.from(' '.repeat(k) + '\n', 'utf8'), {
      params: { [constants.ZSTD_c_checksumFlag]: 1 },
    })
    if (!byLength.has(frame.length)) byLength.set(frame.length, frame)
  }
  return byLength
})()

/** 把长度 n（≥28 或 14..24）拆成若干空白帧长度之和（14..24 面额，25/26/27 不可表示）。 */
function padChunkLengths(n) {
  if (n === 0) return []
  if (n >= 14 && n <= 24) return [n]
  if (n < 28) throw new Error(`无法用空白帧补齐 ${n} 字节`)
  const out = []
  let rest = n
  while (rest > 48) {
    out.push(24)
    rest -= 24
  }
  if (rest >= 28) {
    const b = Math.min(24, rest - 14)
    out.push(rest - b, b)
  } else {
    out.push(rest)
  }
  return out
}

/**
 * 给一份已编码日志补空白帧，使其**字节数恰好**等于 target（内容是空白行 → 读侧忽略）。
 * @param {Buffer} bytes 已编码日志
 * @param {number} target 目标字节数
 * @returns {Buffer} 补齐后的日志
 */
function padLogTo(bytes, target) {
  const delta = target - bytes.length
  const chunks = padChunkLengths(delta)
  const frames = chunks.map(length => {
    const frame = PAD_FRAME_BY_LENGTH.get(length)
    if (!frame) throw new Error(`没有 ${length} 字节的空白帧`)
    return frame
  })
  return Buffer.concat([bytes, ...frames])
}

/** 追加一帧（生产写入口的单帧编码；测试里用它模拟「宿主/我们自己又写了」）。 */
async function appendFrame(logPath, events) {
  await _internals.diskAppend(logPath, events)
}

/** 删掉临时 DSH_HOME（测试进程退出时） */
test.after(() => {
  try {
    fs.rmSync(HOME, { recursive: true, force: true })
  } catch {
    /* 清理失败不影响测试结论 */
  }
})

// ───────────────────────────────────────────────────────────────────────────
// ① 命中：逐字段规划对拍
// ───────────────────────────────────────────────────────────────────────────
test('① 命中（同 size/mtime）：窗口与全部 seq 的 delete/revert 规划逐字段等于全量读', async () => {
  const session = writeSession(richEvents())
  const stat = statOf(session.logPath)
  const before = indexModule.logIndexStats()
  assert.equal(await indexModule.rememberLogIndex(session.logPath, { stat, header: session.header, events: session.events }), true)
  const afterBuild = indexModule.logIndexStats()
  assert.equal(afterBuild.builds, before.builds + 1, '建立索引一次')

  const hit = await indexModule.readFromIndex(session.logPath, stat)
  assert.equal(hit.indexed, true, '同 size/mtime + 前缀指纹命中')
  assert.equal(hit.maxSeq, session.events.length - 1)
  assertPlanParity(hit.index, session.events, 'exact-hit')

  // 二次命中（命中不修改文件、不改结果）
  const bytesBefore = fs.readFileSync(session.logPath)
  const second = await indexModule.readFromIndex(session.logPath, statOf(session.logPath))
  assert.equal(second.indexed, true)
  assertPlanParity(second.index, session.events, 'exact-hit-2')
  assert.deepEqual(fs.readFileSync(session.logPath), bytesBefore, '读索引不得改会话日志字节')
})

// ───────────────────────────────────────────────────────────────────────────
// ② 增量合并：追加帧后仍与全量读一致
// ───────────────────────────────────────────────────────────────────────────
test('② 追加后增量合并：新 marker / 合成窗口 / OTHER 类型事件都与全量读一致', async () => {
  const session = writeSession(richEvents())
  assert.equal(await indexModule.rememberLogIndex(session.logPath, { stat: statOf(session.logPath), header: session.header, events: session.events }), true)
  const base = session.events.length
  // 第一段追加：关闭 turn4 的 step/turn，再开 turn5 并写一条 user + assistant + 一个新 marker。
  const firstBatch = makeEvents([
    { type: 'step/end', data: { turn: 4, step: 1 } },
    { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 5 } },
    { type: 'step/start', data: { turn: 5, step: 1 } },
    userPart('第四问', 'u4'),
    assistantPart('第四个回答', 'a4', 5),
    {
      type: 'system/message',
      data: {
        turn: 5,
        step: 1,
        message: { id: 'm3', role: 'system', source: { kind: 'system' }, content: [] },
        text: '[消息删除] 已遮蔽 seq ' + (base + 4),
        opsMarker: 'message-ops/v1',
      },
      extra: { surfaceOp: { op: 'replace', startSeq: base + 4, endSeq: base + 4 }, sourceEventSeqs: [base + 4] },
    },
  ]).map(event => ({ ...event, seq: event.seq + base, time: event.time + base }))
  await appendFrame(session.logPath, firstBatch)
  let full = readSessionFile(session.logPath).events
  const merged = await indexModule.readFromIndex(session.logPath, statOf(session.logPath))
  assert.equal(merged.indexed, true, '追加后应走增量合并命中')
  assert.equal(merged.index.count, full.length)
  assertPlanParity(merged.index, full, 'merge-1')

  // 第二段追加：session/title（OTHER）+ 再开一个 turn（窗口状态要继续正确）。
  const secondBase = merged.index.count
  const secondBatch = makeEvents([
    { type: 'session/title', data: { title: '追加后的标题' } },
    { type: 'turn/start', data: { turn: 6 } },
    { type: 'step/start', data: { turn: 6, step: 1 } },
    userPart('第五问', 'u5'),
  ]).map(event => ({ ...event, seq: event.seq + secondBase, time: event.time + secondBase }))
  await appendFrame(session.logPath, secondBatch)
  full = readSessionFile(session.logPath).events
  const merged2 = await indexModule.readFromIndex(session.logPath, statOf(session.logPath))
  assert.equal(merged2.indexed, true)
  assert.equal(merged2.index.count, full.length)
  assertPlanParity(merged2.index, full, 'merge-2')

  // 追加段 seq 不连续（缺一条）：增量必须失效，写闸按原语义 409（密度违规）。
  const gapBase = merged2.index.count
  const gapBatch = makeEvents([
    { type: 'turn/end', data: { turn: 6, reason: { kind: 'completed' } } },
  ]).map(event => ({ ...event, seq: event.seq + gapBase + 1, time: event.time + gapBase + 1 }))
  await appendFrame(session.logPath, gapBatch)
  assert.equal(await indexModule.readFromIndex(session.logPath, statOf(session.logPath)), null, 'seq 不连续必须让增量失效')
  await assert.rejects(
    () => _internals.opsCommit(emptyCtx, 'delete', session.sid, deletableSeqs(session.events)[0]),
    error => error.status === 409,
    '有 seq 缺口的日志必须被写闸拒绝',
  )
})

// ───────────────────────────────────────────────────────────────────────────
// ③ 失效：文件变大但前缀被改写 → 必须回退全量
// ───────────────────────────────────────────────────────────────────────────
test('③ 文件变大但前缀被改写：丢弃索引、退回全量读，语义与全量一致（旧索引不得生效）', async () => {
  const oldEvents = makeEvents([{ type: 'turn/start', data: { turn: 1 } }, { type: 'step/start', data: { turn: 1, step: 1 } }, userPart('旧 A', 'old-a'), assistantPart('旧 B', 'old-b', 1)])
  const session = writeSession(oldEvents)
  assert.equal(await indexModule.rememberLogIndex(session.logPath, { stat: statOf(session.logPath), header: session.header, events: oldEvents }), true)
  const hadEntry = indexModule.hasLogIndex(session.logPath)
  assert.equal(hadEntry, true)
  const dropsBefore = indexModule.logIndexStats().drops

  // 宿主重写同一文件（同 inode，内容完全不同、体积更大）：seq 4 在旧索引里是 user/message，
  // 在新内容里是 step/end（非 surface 节点）—— 若误用旧索引，delete 4 会被错误放行。
  const newEvents = makeEvents([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'request/header', data: { reason: 'initial', turn: 1, step: 1, header: { tools: [] } } },
    { type: 'system/message', data: { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '重写后的系统提示' }] } }, extra: { surfaceOp: 'append' } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'step/start', data: { turn: 2, step: 1 } },
    userPart('新 C', 'new-c'),
    assistantPart('新 D', 'new-d', 2),
    { type: 'step/end', data: { turn: 2, step: 1 } },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    { type: 'session/title', data: { title: '重写后的会话' } },
  ])
  fs.writeFileSync(session.logPath, encodeSessionFile(session.header, newEvents))
  const rewritten = readSessionFile(session.logPath).events
  assert.ok(rewritten.length > oldEvents.length, '重写后的日志更大')
  assert.ok(statOf(session.logPath).size > statOf(session.logPath).size - 1)

  const miss = await indexModule.readFromIndex(session.logPath, statOf(session.logPath))
  assert.equal(miss, null, '前缀指纹不符必须未命中')
  assert.ok(indexModule.logIndexStats().drops > dropsBefore, '不符时丢弃索引条目')

  // 端到端：seq 4 在新日志里不可见 → 409（旧索引会把它当 user/message 放行）。
  await assert.rejects(
    () => _internals.opsCommit(emptyCtx, 'delete', session.sid, 4),
    error => error.status === 409 && /not visible on current surface/.test(error.message),
    '重写后必须按新日志语义拒绝（绝不能用旧索引放行）',
  )
  // 合法目标按新日志规划成功，且与新索引（由本次全量读重建）对拍一致。
  const result = await _internals.opsCommit(emptyCtx, 'delete', session.sid, 8)
  assert.equal(result.ok, true)
  assert.equal(result.shadowedCount, 1)
  const rebuilt = await indexModule.readFromIndex(session.logPath, statOf(session.logPath))
  assert.equal(rebuilt.indexed, true, '写成功后应用新内容重建索引')
  const fullAfter = readSessionFile(session.logPath).events
  assertPlanParity(rebuilt.index, fullAfter, 'after-rewrite')
})

// ───────────────────────────────────────────────────────────────────────────
// ③b 同 inode / 同 size / 同 mtime，只有内容被重写 → 前缀指纹是唯一判据
// ───────────────────────────────────────────────────────────────────────────
test('③b 同 inode/同 size/同 mtime 但内容被重写：前缀指纹必须丢弃索引（只比 size 会误用旧索引）', async () => {
  const oldEvents = richEvents()
  const oldTarget = deletableSeqs(oldEvents)[0]
  assert.ok(Number.isSafeInteger(oldTarget))
  const session = writeSession(oldEvents)
  // 固定 mtime 到整毫秒，便于重写后逐位复原（同 mtime 是这条用例的前提）。
  const fixed = new Date(1_790_000_000_000)
  fs.utimesSync(session.logPath, fixed, fixed)
  const statBefore = statOf(session.logPath)
  assert.equal(await indexModule.rememberLogIndex(session.logPath, { stat: statBefore, header: session.header, events: oldEvents }), true)

  // 新内容：seq 4（旧内容里的可删 user/message）变成 turn/end（不可删）。
  const newEvents = makeEvents([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'tool/result', data: { turn: 1, step: 1, callId: 'c1', content: [{ type: 'text', text: '新内容' }] }, extra: { surfaceOp: 'append' } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  // 用空白帧把新日志补到与旧文件**逐字节同尺寸**（帧长 14..24 可取遍，delta 足够大）。
  const candidate = encodeSessionFile(session.header, newEvents)
  const padded = padLogTo(candidate, statBefore.size)
  assert.equal(padded.length, statBefore.size)
  fs.writeFileSync(session.logPath, padded)
  fs.utimesSync(session.logPath, fixed, fixed)
  const statAfter = statOf(session.logPath)
  assert.equal(statAfter.size, statBefore.size, '同 size')
  assert.equal(statAfter.ino, statBefore.ino, '同 inode')
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs, '同 mtime')

  // 全量读能看到新内容。
  const fullNew = readSessionFile(session.logPath).events
  assert.equal(fullNew.length, 5)
  // 同 inode/size/mtime 时，唯一能识别「前缀被改写」的就是前缀指纹。
  assert.equal(
    await indexModule.readFromIndex(session.logPath, statAfter),
    null,
    '同 inode/size/mtime 但内容不同 → 前缀指纹必须拒绝（只比 size 会误用旧索引）',
  )
  // 端到端：按新内容语义拒绝（旧索引会把 seq 4 当 user/message 放行）。
  await assert.rejects(
    () => _internals.opsCommit(emptyCtx, 'delete', session.sid, oldTarget),
    error => error.status === 409 && /not visible on current surface/.test(error.message),
    '重写后必须按新内容语义拒绝',
  )
})

// ───────────────────────────────────────────────────────────────────────────
// ③c 文件变大、前缀被改写，但追加段**恰好**从旧 size 处对齐 → 边界指纹是唯一判据
// ───────────────────────────────────────────────────────────────────────────
test('③c 变大 + 前缀改写但追加段在旧 size 处对齐：已缓存尾部指纹必须拒绝（否则会用旧事件规划）', async () => {
  // 新前缀：同样 6 个事件（seq 0..5），但 seq 2 换成 tool/result（旧索引说是 user/message）。
  const newPrefixEvents = makeEvents([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'tool/result', data: { turn: 1, step: 1, callId: 'c1', content: [{ type: 'text', text: '新内容' }] }, extra: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: { turn: 1, step: 1, stream: [], message: { id: 'a1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '新回答' }] } }, extra: { surfaceOp: 'append' } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  // 旧内容：同 6 个事件、seq 2 是可删的 user/message；正文长度按「空白帧能补齐」挑选。
  let session = null
  let oldEvents = null
  for (let repeat = 100; repeat <= 400 && session === null; repeat += 1) {
    const candidate = makeEvents([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      userPart('旧内容'.repeat(repeat), 'old-u'),
      assistantPart('旧回答', 'old-a', 1),
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ])
    const sid = freshSid()
    const delta = encodeSessionFile(headerOf(sid), candidate).length - encodeSessionFile(headerOf(sid), newPrefixEvents).length
    if (delta < 28) continue
    try {
      padChunkLengths(delta)
    } catch {
      continue
    }
    session = writeSession(candidate, { sid })
    oldEvents = candidate
  }
  assert.ok(session, '必须能选出一个可被空白帧补齐的旧内容长度')
  const oldStat = statOf(session.logPath)
  assert.equal(await indexModule.rememberLogIndex(session.logPath, { stat: oldStat, header: session.header, events: oldEvents }), true)

  const newPrefix = padLogTo(encodeSessionFile(session.header, newPrefixEvents), oldStat.size)
  assert.equal(newPrefix.length, oldStat.size)
  // 追加段从旧 size 处开始（帧界对齐），seq 恰好从 6 起稠密延续 —— 若去掉边界指纹，
  // 增量合并会成功并沿用**旧前缀事件**，与新前缀语义冲突。
  const appended = makeEvents([userPart('追加一问', 'u6'), assistantPart('追加一答', 'a7', 1)]).map(event => ({
    ...event,
    seq: event.seq + 6,
    time: event.time + 6,
  }))
  const appendedFrame = zstdCompressSync(Buffer.from(appended.map(event => JSON.stringify(event)).join('\n') + '\n', 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  })
  fs.writeFileSync(session.logPath, Buffer.concat([newPrefix, appendedFrame]))
  const newStat = statOf(session.logPath)
  assert.ok(newStat.size > oldStat.size, '文件必须变大')
  assert.equal(newStat.ino, oldStat.ino, '同 inode')
  const withHeader = encodeSessionFile(session.header, newPrefixEvents)
  assert.equal(
    Buffer.compare(withHeader.subarray(0, 64), fs.readFileSync(session.logPath).subarray(0, 64)),
    0,
    '首 64B（header 帧）相同 —— 能识别改写的只有「已缓存尾部」指纹',
  )
  // 全量读合法：新前缀 6 条 + 追加 2 条 = 8 条稠密事件。
  const full = readSessionFile(session.logPath).events
  assert.equal(full.length, 8)
  assert.deepEqual(checkEventSeqDensity(full).ok, true)
  assert.equal(
    await indexModule.readFromIndex(session.logPath, newStat),
    null,
    '旧 size 处对齐但前缀被改写 → 边界指纹必须拒绝',
  )
  // 端到端：seq 2 在新内容里是 tool/result（不可删）→ 409；旧索引会把它当 user/message 放行。
  await assert.rejects(
    () => _internals.opsCommit(emptyCtx, 'delete', session.sid, 2),
    error => error.status === 409 && /not visible on current surface/.test(error.message),
    '必须按新前缀语义拒绝',
  )
})

// ───────────────────────────────────────────────────────────────────────────
// ④ 失效：文件被替换（inode）/ 被截断 / 被删
// ───────────────────────────────────────────────────────────────────────────
test('④ 文件被替换（inode 变）/ 被截断 / 被删：绝不用旧索引，回退或 4xx', async () => {
  // —— inode 变：同 size、同 mtime 的不确定性都由 inode 判据兜住。——
  const session = writeSession(makeEvents([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    userPart('替换前 1', 'r1'),
    userPart('替换前 2', 'r2'),
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]))
  assert.equal(await indexModule.rememberLogIndex(session.logPath, { stat: statOf(session.logPath), header: session.header, events: session.events }), true)
  const replacement = makeEvents([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    userPart('替换后 1', 'n1'),
    userPart('替换后 2', 'n2'),
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const tempPath = `${session.logPath}.replacement`
  fs.writeFileSync(tempPath, encodeSessionFile(session.header, replacement))
  fs.renameSync(tempPath, session.logPath)
  assert.equal(await indexModule.readFromIndex(session.logPath, statOf(session.logPath)), null, 'inode 变化必须未命中')
  const replaced = await _internals.opsCommit(emptyCtx, 'delete', session.sid, 2)
  assert.equal(replaced.ok, true, '替换后按新文件语义写入')
  assertPlanParity((await indexModule.readFromIndex(session.logPath, statOf(session.logPath))).index, readSessionFile(session.logPath).events, 'after-inode-change')

  // —— 截断（同 inode、内容变短）——
  const truncated = writeSession(replacement, { sid: session.sid, dir: 'proj-index' })
  assert.equal(await indexModule.rememberLogIndex(truncated.logPath, { stat: statOf(truncated.logPath), header: truncated.header, events: replacement }), true)
  const shorter = makeEvents([{ type: 'turn/start', data: { turn: 1 } }, { type: 'step/start', data: { turn: 1, step: 1 } }, userPart('截断', 't1')])
  fs.writeFileSync(truncated.logPath, encodeSessionFile(truncated.header, shorter))
  assert.equal(await indexModule.readFromIndex(truncated.logPath, statOf(truncated.logPath)), null, 'size 变小必须未命中')

  // —— 被删：写入口 404，索引条目不得复活 ——
  const doomed = writeSession(makeEvents([{ type: 'turn/start', data: { turn: 1 } }, { type: 'step/start', data: { turn: 1, step: 1 } }, userPart('将删', 'd1')]))
  assert.equal(await indexModule.rememberLogIndex(doomed.logPath, { stat: statOf(doomed.logPath), header: doomed.header, events: doomed.events }), true)
  fs.rmSync(doomed.logPath)
  assert.equal(await indexModule.readFromIndex(doomed.logPath, null), null, 'stat 拿不到时必须未命中')
  await assert.rejects(() => _internals.opsCommit(emptyCtx, 'delete', doomed.sid, 2), error => error.status === 404)
})

// ───────────────────────────────────────────────────────────────────────────
// ⑤ 超大会话：maxLogBytes 压小后不建立索引
// ───────────────────────────────────────────────────────────────────────────
test('⑤ 超大会话（maxLogBytes 压小）：413 拒绝且不建立索引', async () => {
  const session = writeSession(richEvents())
  const before = indexModule.logIndexStats().entries
  _internals.setMaxLogBytes(1024)
  try {
    await assert.rejects(
      () => _internals.opsCommit(emptyCtx, 'delete', session.sid, 4),
      error => error.status === 413,
      '超过 maxLogBytes 的磁盘写必须是 413',
    )
    assert.equal(indexModule.hasLogIndex(session.logPath), false, '被拒绝的写不得建立索引')
    assert.equal(indexModule.logIndexStats().entries, before)
  } finally {
    _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  }
})

// ───────────────────────────────────────────────────────────────────────────
// ⑥ 并发：两个写仍串行，日志 seq 稠密，索引合并正确
// ───────────────────────────────────────────────────────────────────────────
test('⑥ 并发两个写：串行执行、seq 稠密、索引与全量读一致', async () => {
  const events = richEvents()
  const targets = deletableSeqs(events)
  assert.ok(targets.length >= 2, '夹具必须至少有 2 个可删除目标')
  const session = writeSession(events)
  // 两个互不影响的可见消息：单节点遮蔽不改变另一个目标的可删性。
  const [a, b] = await Promise.all([
    _internals.opsCommit(emptyCtx, 'delete', session.sid, targets[0]),
    _internals.opsCommit(emptyCtx, 'delete', session.sid, targets[1]),
  ])
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  const after = readSessionFile(session.logPath).events
  assert.deepEqual(checkEventSeqDensity(after), { ok: true, count: after.length }, '并发写之后日志 seq 必须仍然稠密')
  const hit = await indexModule.readFromIndex(session.logPath, statOf(session.logPath))
  assert.equal(hit.indexed, true, '并发写留下的索引仍可用')
  assertPlanParity(hit.index, after, 'after-concurrent-writes')
})

// ───────────────────────────────────────────────────────────────────────────
// ⑦ 兜底：索引被篡改 → 规划抛错 → 丢弃索引、全量重读后按全量语义完成
// ───────────────────────────────────────────────────────────────────────────
test('⑦ 索引被篡改：规划抛错时丢弃索引、全量重读并按全量语义成功/报错', async () => {
  const events = richEvents()
  const targets = deletableSeqs(events)
  assert.ok(targets.length >= 2)
  const session = writeSession(events)
  const first = await _internals.opsCommit(emptyCtx, 'delete', session.sid, targets[0])
  assert.equal(first.ok, true)
  const entry = _internals.logIndexEntryOf(session.logPath)
  assert.ok(entry, '写成功后应有索引')
  // 篡改：把节点表清空（任何回撤/删除目标都会「not found/not visible」）——
  // 若兜底缺失，这里的下一次写会被错误地 409。
  entry.nodes = []
  const expected = fullPlan(readSessionFile(session.logPath).events, 'delete', targets[1])
  assert.equal(expected.ok, true)
  const second = await _internals.opsCommit(emptyCtx, 'delete', session.sid, targets[1])
  assert.equal(second.ok, true, '索引规划抛错必须回退全量，而不是把合法写变成 409')
  assert.deepEqual(second.shadowedSeqs, expected.plan.shadowedSeqs, '回退后的结果与全量语义一致')
  const rebuilt = await indexModule.readFromIndex(session.logPath, statOf(session.logPath))
  assert.equal(rebuilt.indexed, true, '回退后写成功会重建索引')
  assertPlanParity(rebuilt.index, readSessionFile(session.logPath).events, 'after-tamper-fallback')
})

// ───────────────────────────────────────────────────────────────────────────
// ⑧ 端到端对拍：关闭索引（全量读）vs 命中索引的两次提交
// ───────────────────────────────────────────────────────────────────────────
test('⑧ 端到端对拍：关闭索引的全量读提交与索引命中提交，响应与落盘事件逐字段一致', async () => {
  const gate = indexModule.logIndexEnabled()
  try {
    // 同一份事件流的两份独立会话（header.id 不同，其余内容相同）：一份永远全量读、
    // 一份在第二次及以后的提交走索引。逐字段比对响应与落盘事件。
    for (const mode of ['delete', 'revert']) {
      const events = richEvents()
      const valid = events.map(event => event.seq).filter(seq => fullPlan(events, mode, seq).ok)
      assert.ok(valid.length >= 2, `${mode} 夹具必须至少有 2 个合法目标`)
      // revert 的第二次目标必须仍在 surface 上 → 先回撤到靠后的，再回撤到最靠前的。
      const first = mode === 'revert' ? valid[valid.length - 1] : valid[0]
      const second = mode === 'revert' ? valid[0] : valid[1]
      const cold = writeSession(events, { dir: `proj-parity-cold-${mode}` })
      const warm = writeSession(events, { dir: `proj-parity-warm-${mode}` })

      indexModule.setLogIndexEnabledForTests(false)
      const firstCold = await _internals.opsCommit(emptyCtx, mode, cold.sid, first)
      indexModule.setLogIndexEnabledForTests(true)
      const firstWarm = await _internals.opsCommit(emptyCtx, mode, warm.sid, first)
      assert.deepEqual(firstWarm, firstCold, `${mode} 首次提交（全量读）响应必须一致`)

      indexModule.setLogIndexEnabledForTests(false)
      const secondCold = await _internals.opsCommit(emptyCtx, mode, cold.sid, second)
      indexModule.setLogIndexEnabledForTests(true)
      const statsBefore = indexModule.logIndexStats()
      const secondWarm = await _internals.opsCommit(emptyCtx, mode, warm.sid, second)
      const statsAfter = indexModule.logIndexStats()
      assert.deepEqual(secondWarm, secondCold, `${mode} 第二次提交（索引命中）响应必须与全量读一致`)
      assert.ok(
        statsAfter.exactHits + statsAfter.mergedHits > statsBefore.exactHits + statsBefore.mergedHits,
        `${mode} 第二次提交必须真的走了索引（否则这条对拍没有证明力）`,
      )
      assert.deepEqual(
        normalizeEvents(readSessionFile(warm.logPath).events),
        normalizeEvents(readSessionFile(cold.logPath).events),
        `${mode} 两侧落盘事件（除 time/随机 UUID）必须逐字段一致`,
      )
    }
  } finally {
    indexModule.setLogIndexEnabledForTests(gate)
  }
})

// ───────────────────────────────────────────────────────────────────────────
// ⑨ restore 不使用索引（仍全量读）
// ───────────────────────────────────────────────────────────────────────────
test('⑨ restore 磁盘路径不使用索引（增量索引只覆盖 revert/delete）', async () => {
  const events = richEvents()
  const target = deletableSeqs(events)[0]
  const session = writeSession(events)
  const marker = await _internals.opsCommit(emptyCtx, 'delete', session.sid, target)
  assert.equal(marker.ok, true)
  assert.equal(indexModule.hasLogIndex(session.logPath), true)
  const before = indexModule.logIndexStats()
  const restored = await _internals.opsRestore(emptyCtx, session.sid, marker.eventSeq)
  assert.equal(restored.ok, true)
  const after = indexModule.logIndexStats()
  assert.equal(after.exactHits + after.mergedHits, before.exactHits + before.mergedHits, 'restore 不得消费写路径索引')
})

// ───────────────────────────────────────────────────────────────────────────
// ⑩ 内存预算：单条 ≤1MB、总数 ≤16（LRU）
// ───────────────────────────────────────────────────────────────────────────
test('⑩ 内存预算：条目 ≤1MB、总数 ≤16 条（LRU 淘汰最旧）', async () => {
  indexModule.clearLogIndexCache()
  const sessions = []
  for (let i = 0; i < _internals.LOG_INDEX_MAX_ENTRIES + 4; i += 1) {
    const session = writeSession(
      makeEvents([
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'step/start', data: { turn: 1, step: 1 } },
        userPart(`记忆 ${i}`, `m${i}`),
        { type: 'step/end', data: { turn: 1, step: 1 } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ]),
      { dir: 'proj-lru' },
    )
    const result = await _internals.opsCommit(emptyCtx, 'delete', session.sid, 2)
    assert.equal(result.ok, true)
    sessions.push(session)
  }
  const stats = indexModule.logIndexStats()
  assert.equal(stats.entries, _internals.LOG_INDEX_MAX_ENTRIES, '条目数必须被上限裁剪')
  assert.ok(stats.evictions >= 4, '超出上限时必须按 LRU 淘汰')
  // 最旧的几份必须已被淘汰，最新的必须还在。
  assert.equal(indexModule.hasLogIndex(sessions[0].logPath), false, '最旧条目应被淘汰')
  assert.equal(indexModule.hasLogIndex(sessions[sessions.length - 1].logPath), true, '最新条目应保留')
  for (const session of sessions) {
    const bytes = indexModule.logIndexBytesOf(session.logPath)
    assert.ok(bytes >= 0 && bytes <= _internals.LOG_INDEX_MAX_BYTES, `单条估算字节必须在预算内（${bytes}）`)
  }
  assert.equal(_internals.LOG_INDEX_MAX_BYTES, 1024 * 1024)
  assert.equal(_internals.LOG_INDEX_PREFIX_BYTES, 64)
})

// ───────────────────────────────────────────────────────────────────────────
// ⑪ 追加段异常：撕裂尾 / 帧内撕裂行 → 回退全量并由写闸 409（不得静默跳过）
// ───────────────────────────────────────────────────────────────────────────
test('⑪ 追加段撕裂（半帧 / 帧内坏行）：回退全量读，写闸 409 且文件字节不变', async () => {
  const frameOf = text => zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })

  // 半帧
  const tornSession = writeSession(richEvents())
  assert.equal(await indexModule.rememberLogIndex(tornSession.logPath, { stat: statOf(tornSession.logPath), header: tornSession.header, events: tornSession.events }), true)
  const tornFrame = frameOf(JSON.stringify({ type: 'user/message', seq: 99, time: 1, data: {}, surfaceOp: 'append' }) + '\n')
  fs.appendFileSync(tornSession.logPath, tornFrame.subarray(0, tornFrame.length - 5))
  const tornBytes = fs.readFileSync(tornSession.logPath)
  assert.equal(await indexModule.readFromIndex(tornSession.logPath, statOf(tornSession.logPath)), null, '半帧必须让增量失效')
  await assert.rejects(
    () => _internals.opsCommit(emptyCtx, 'delete', tornSession.sid, 13),
    error => error.status === 409 && /torn tail/i.test(error.message),
    '半帧必须由写闸拒绝（不得被索引静默忽略）',
  )
  assert.deepEqual(fs.readFileSync(tornSession.logPath), tornBytes, '拒绝时文件必须逐字节不变')

  // 帧内坏行（完整帧 + 非法 JSON）
  const badSession = writeSession(richEvents())
  assert.equal(await indexModule.rememberLogIndex(badSession.logPath, { stat: statOf(badSession.logPath), header: badSession.header, events: badSession.events }), true)
  fs.appendFileSync(badSession.logPath, frameOf('{"type":"user/message", 这不是 JSON}\n'))
  assert.equal(await indexModule.readFromIndex(badSession.logPath, statOf(badSession.logPath)), null, '帧内坏行必须让增量失效')
  await assert.rejects(
    () => _internals.opsCommit(emptyCtx, 'delete', badSession.sid, 13),
    error => error.status === 409 && /torn record/i.test(error.message),
    '帧内坏行必须由写闸拒绝',
  )
})

// ───────────────────────────────────────────────────────────────────────────
// ⑫ 索引只能建立在「v4 + seq 稠密」的日志上（否则不建，后续写全量读）
// ───────────────────────────────────────────────────────────────────────────
test('⑫ 只对 v4 且 seq 稠密的日志建索引（v3 / 有缺口 → buildEntry 返回 null）', () => {
  const dense = makeEvents([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    userPart('稠密', 'x1'),
  ])
  const stat = { dev: 1, ino: 2, size: 100, mtimeMs: 3 }
  assert.equal(indexModule.buildEntry({ stat, header: { type: 'session', version: 3 }, events: dense }), null, 'v3 不建索引')
  const gap = makeEvents([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    userPart('缺口', 'x2'),
  ])
  gap[1].seq = 5
  assert.equal(indexModule.buildEntry({ stat, header: headerOf('session-00000000-0000-4000-8000-000000000000'), events: gap }), null, 'seq 有缺口不建索引')
  assert.equal(
    indexModule.buildEntry({ stat, header: headerOf('session-00000000-0000-4000-8000-000000000000'), events: null }),
    null,
    '没有事件流不建索引',
  )
  const window = planNoticeWindow(dense)
  assert.ok(indexModule.buildEntry({ stat, header: headerOf('session-00000000-0000-4000-8000-000000000000'), events: dense, window }), 'v4 + 稠密 + 窗口对拍通过才建')
  // 窗口对拍不能是「恒真」：传入与生产不一致的窗口 → 不建索引（防状态机镜像漂移）。
  assert.equal(
    indexModule.buildEntry({
      stat,
      header: headerOf('session-00000000-0000-4000-8000-000000000000'),
      events: dense,
      window: { synthetic: false, turn: 99, step: 9 },
    }),
    null,
    '窗口与生产 planNoticeWindow 不一致时不建索引',
  )
})
