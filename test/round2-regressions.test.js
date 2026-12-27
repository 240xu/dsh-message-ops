/**
 * 第二轮补漏（0.32.2 → 0.34.0 新增分支）—— **全部真执行**，不锁源码文本。
 *
 * 覆盖上一轮 disk-tests 审计 B5 列出的未覆盖分支：
 *   ① 磁盘 restore 多 assistant 独占 step（_internals.opsRestore 端到端）
 *   ② diskAppend 回滚保护：写失败 + 文件已被并发追加时不得 truncate
 *   ③ live commit 成功但 align 失败 → 仍 ok + turnAligned:false + console.warn
 *   ④ looksLikeOwnMarker 四象限（opsMarker / 前缀 / 宿主 prompt 改写 / user rewind）
 *   ⑤ /search 语料缓存：同一 derived 两次 searchCorpusOf 返回同一数组引用
 *
 * 说明：② 的 diskAppend 未导出，按仓库既有手法（contract-hardening 的 extractFn）
 * 从 src/index.js 原样抠出函数块 + 注入 fs/zstd 桩**真执行**；不改 src 也可精确
 * 模拟「写失败 + 并发追加」这一分支。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-round2-')

const { encodeSessionFile, readSessionFile, looksLikeOwnMarker } = await import('../src/session-file.js')
const { isOwnMarkerEvent } = await import('../src/ops-core.js')
// 0.57.0：diskAppend 的失败映射单点在 errors.js；eval 抠函数时必须把同一个实现注入，
// 否则测的是「一个不存在 writeFailureError 的环境」。
const { writeFailureError } = await import('../src/errors.js')
const { _internals } = await import('../src/index.js')
const { blockAt, readSource } = await import('./_source.js')

const SID = 'session-99999999-aaaa-4bbb-8ccc-dddddddddddd'
const SID_LIVE = 'session-88888888-bbbb-4ccc-9ddd-eeeeeeeeeeee'
const SID_CORPUS = 'session-77777777-cccc-4ddd-8eee-ffffffffffff'
const SID_CORPUS2 = 'session-66666666-dddd-4eee-9fff-000000000000'
const emptyCtx = { get: () => undefined }

const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
const sysMsg = (seq, text, extra) =>
  ev(
    seq,
    'system/message',
    { turn: 1, step: 1, message: { id: 's' + seq, role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] } },
    { surfaceOp: 'append', ...(extra || {}) },
  )
const userMsg = (seq, text, turn = 1) =>
  ev(seq, 'user/message', { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: 'u' + seq }, { surfaceOp: 'append', ...(turn === 1 ? {} : { turn }) })
const asstMsg = (seq, text) =>
  ev(
    seq,
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: { id: 'a' + seq, role: 'assistant', source: { kind: 'model', provider: 't', model: 't' }, content: [{ type: 'text', text }] },
      stream: [],
    },
    { surfaceOp: 'append' },
  )

function writeLog(sid, events, project = 'proj-round2') {
  const dir = path.join(process.env.DSH_HOME, 'sessions', project, sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/round2', delegationDepth: 0 }, events))
  return logPath
}

// ═══════════════════════════════════════════════════════════════════════════
// ① 磁盘 restore：连续两条 assistant 必须各占一个 step
// ═══════════════════════════════════════════════════════════════════════════
// marker(6) 遮蔽 3..5：user + 两条 assistant（同一 step）。宿主 UI 用
// `(turn, step)` 作 assistant 消息 id —— 同一步只保留最后一条；重放时必须
// 在第二条 assistant 前落 step/end → step/start，否则恢复后只剩一条可见。
function multiAssistantFixture() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    sysMsg(2, 'sys'),
    userMsg(3, '第一问'),
    asstMsg(4, '答一'),
    asstMsg(5, '答二'),
    ev(
      6,
      'system/message',
      {
        turn: 1,
        step: 1,
        opsMarker: 'message-ops/v1',
        text: '[消息回滚] 已回滚到 seq 3 之后的 3 个节点',
        message: { id: 'mk6', role: 'system', source: { kind: 'system-prompt' }, content: [] },
      },
      { sourceEventSeqs: [3, 4, 5], surfaceOp: { op: 'replace', startSeq: 3, endSeq: 5 } },
    ),
    ev(7, 'step/end', { turn: 1, step: 1 }),
    ev(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

test('① 磁盘 restore：多 assistant 独占 step（step/end→step/start→assistant）', async () => {
  const logPath = writeLog(SID, multiAssistantFixture())
  const before = (await readSessionFile(logPath)).events

  const out = await _internals.opsRestore(emptyCtx, SID, 6)
  assert.equal(out.ok, true)
  assert.equal(out.disk, true, 'store-miss 必须走磁盘分支')
  assert.equal(out.restoredCount, 3, 'user + 两条 assistant 都要重放')
  assert.deepEqual(out.restoredSourceSeqs, [3, 4, 5])

  const after = (await readSessionFile(logPath)).events
  const added = after.slice(before.length)
  const asstIdx = added.reduce((acc, e, i) => (e.type === 'assistant/message' ? acc.concat(i) : acc), [])
  assert.equal(asstIdx.length, 2, '两条 assistant 重放都必须落盘')
  // 第一条 assistant 在 step1；第二条前必须有闭合+新开 step
  assert.equal(added[asstIdx[0]].data.step, 1, '第一条 assistant 用 notice 所在 step')
  assert.equal(added[asstIdx[1]].data.step, 2, '第二条 assistant 必须换到新 step')
  assert.deepEqual(
    added.slice(asstIdx[1] - 2, asstIdx[1] + 1).map(e => e.type),
    ['step/end', 'step/start', 'assistant/message'],
    '第二条 assistant 前必须是 step/end → step/start',
  )
  assert.equal(added[asstIdx[1] - 2].data.step, 1, '闭合的是上一个 step')
  assert.equal(added[asstIdx[1] - 1].data.step, 2, '新开的是下一个 step')
  // postamble 必须闭合**最后一个** step（否则 UI 里第二条 assistant 仍在同一 step）
  const closing = added.slice(-2)
  assert.deepEqual(closing.map(e => e.type), ['step/end', 'turn/end'])
  assert.equal(closing[0].data.step, 2, '窗口闭合到 finalStep，而不是起始 step')
})

// ═══════════════════════════════════════════════════════════════════════════
// ② diskAppend 回滚保护：size 不匹配 → AggregateError，且绝不 truncate
// ═══════════════════════════════════════════════════════════════════════════
function loadDiskAppend() {
  const src = readSource('../src/index.js')
  const block = blockAt(src, 'async function diskAppend')
  assert.ok(block, 'diskAppend 必须存在（磁盘写入口）')
  // eslint-disable-next-line no-new-func
  // 0.53.0：回滚逻辑抽成 rollbackAppend（支持部分写），这里连同它一起注入。
  const rollbackBlock = blockAt(src, 'async function rollbackAppend')
  assert.ok(rollbackBlock, 'rollbackAppend 必须存在（追加失败的回滚单点）')
  return new Function(
    'fsConstants',
    'openFile',
    'statFile',
    'truncateFile',
    'zstdCompressSync',
    'OpsError',
    'writeFailureError',
    `${rollbackBlock}\n${block}\nreturn diskAppend;`,
  )
}

/** 注入桩：返回 { diskAppend, truncations, opened, closed, setSizes } */
function harness({ afterSize, writeError }) {
  const truncations = []
  const opened = []
  const state = { closed: false, writes: 0, statCalls: 0 }
  const handle = {
    async writeFile() {
      state.writes++
      if (writeError) throw writeError
    },
    async sync() {},
    async close() {
      state.closed = true
    },
  }
  const diskAppend = loadDiskAppend()(
    { O_NOFOLLOW: 1, O_APPEND: 2, O_CREAT: 4, O_WRONLY: 8 },
    async (p, flags) => {
      opened.push({ p, flags })
      return handle
    },
    async () => ({ size: state.statCalls++ === 0 ? 100 : afterSize() }),
    async (p, size) => {
      truncations.push({ p, size })
    },
    () => Buffer.alloc(64), // 固定帧长，便于断言
    class OpsError extends Error {
      constructor(message, status) {
        super(message)
        this.status = status
      }
    },
    writeFailureError,
  )
  return { diskAppend, truncations, opened, state }
}

test('② diskAppend：写失败且文件已被并发追加 → AggregateError，绝不 truncate 别人的帧', async () => {
  const eio = Object.assign(new Error('injected EIO'), { code: 'EIO' })
  // 我们这一帧 64 字节；失败后文件变成 100+64+7 —— 说明并发写者已追加自己的帧
  const h = harness({ afterSize: () => 100 + 64 + 7, writeError: eio })
  await assert.rejects(
    () => h.diskAppend('/tmp/round2-concurrent.jsonl', [{ type: 'user/message', seq: 1 }]),
    err => {
      assert.ok(err instanceof AggregateError, 'size 不匹配必须抛 AggregateError（写错误 + 回滚放弃）')
      assert.match(err.message, /failed to roll back append/)
      assert.equal(err.errors.length, 2)
      assert.equal(err.errors[0], eio)
      assert.match(err.errors[1].message, /append rollback skipped: size 171 != expected 164/)
      return true
    },
  )
  assert.deepEqual(h.truncations, [], '并发追加后 truncate(before) 会截掉别人的数据 —— 绝不许调用')
  assert.equal(h.state.closed, true, '失败路径也必须关闭句柄')
  // 0.68.3（极端条件审计 D2）：flags 从 O_NOFOLLOW|O_APPEND|O_CREAT|O_WRONLY(15)
  // 改为**去掉 O_CREAT**(11) —— 日志消失时绝不能重建无 header 文件。
  assert.equal(h.opened[0].flags, 11, '追加必须带 O_NOFOLLOW 且**不得带 O_CREAT**（0.33.5 + 0.68.3）')
})

test('② diskAppend：写失败但文件仍恰好是我们这一帧 → 正常回滚并抛原始错误', async () => {
  const eio = Object.assign(new Error('injected EIO'), { code: 'EIO' })
  const h = harness({ afterSize: () => 100 + 64, writeError: eio })
  await assert.rejects(
    () => h.diskAppend('/tmp/round2-rollback.jsonl', [{ type: 'user/message', seq: 1 }]),
    err => err === eio,
  )
  assert.deepEqual(h.truncations.map(t => t.size), [100], '没有并发写者时必须 truncate 回 before')
  assert.equal(h.state.closed, true)
})

test('② diskAppend：写成功 → 零回滚、零 truncate', async () => {
  const h = harness({ afterSize: () => 100 + 64, writeError: null })
  await h.diskAppend('/tmp/round2-ok.jsonl', [{ type: 'user/message', seq: 1 }])
  assert.deepEqual(h.truncations, [])
  assert.equal(h.state.writes, 1)
  assert.equal(h.state.closed, true)
})

// ═══════════════════════════════════════════════════════════════════════════
// ③ live commit 成功但 align 失败：仍返回 ok，turnAligned:false，并 warn
// ═══════════════════════════════════════════════════════════════════════════
test('③ live commit 成功但 agent 无 setPhase → ok + turnAligned:false + console.warn', async () => {
  const events = multiAssistantFixture().slice(0, 9) // 空闲会话（turn1 已闭合）
  writeLog(SID_LIVE, events, 'proj-round2-live')
  let cursor = 200
  const appended = []
  const session = {
    id: SID_LIVE,
    surface: { nodes: [2, 3, 4] },
    log: events,
    append(type, data, opts) {
      const event = { type, seq: cursor++, time: cursor, data, ...(opts && opts.surfaceOp !== undefined ? { surfaceOp: opts.surfaceOp } : {}) }
      appended.push(event)
      this.log.push(event)
      return event
    },
  }
  // fake agent：status idle、phase.lastTurn 落后，但**没有 setPhase**（老宿主 / 对齐面缺失）
  const agent = { status: 'idle', phase: { kind: 'idle', lastTurn: 1 } }
  const sessions = {
    get: id => (id === SID_LIVE ? session : undefined),
    list: () => [session],
    flush: async () => {},
  }
  const agents = { get: id => (id === SID_LIVE ? agent : undefined) }
  const ctx = { sessions, agents, get: n => (n === 'sessions' ? sessions : n === 'agents' ? agents : undefined) }

  const warnings = []
  const realWarn = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    const out = await _internals.opsCommit(ctx, 'delete', SID_LIVE, 3)
    assert.equal(out.ok, true, '对齐失败不得把已成功的写改成失败')
    assert.equal(out.turnAligned, false, '推不动游标必须如实报告')
    assert.equal(out.syntheticTurn, true)
    assert.equal(agent.phase.lastTurn, 1, '没有 setPhase 时游标保持不变（不是测试桩的副作用）')
  } finally {
    console.warn = realWarn
  }
  assert.equal(appended.filter(e => e.type === 'turn/end').length, 1, '合成窗口仍必须闭合')
  assert.ok(
    warnings.some(w => /synthetic turn written but agent cursor was not advanced/.test(w)),
    '对齐失败必须留日志线索（排障靠它），实际：' + JSON.stringify(warnings),
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// ④ looksLikeOwnMarker 四象限（0.33.0 宿主契约）
// ═══════════════════════════════════════════════════════════════════════════
test('④ looksLikeOwnMarker：只认 opsMarker / 正文前缀，不把宿主改写当自有 marker', () => {
  // ① 新事件：data.opsMarker 正向证据
  assert.equal(looksLikeOwnMarker({ type: 'system/message', data: { opsMarker: 'message-ops/v1' } }), true)
  // ② legacy：正文前缀（content 与 data.text 两条读法都接受；允许前导空白）
  assert.equal(
    looksLikeOwnMarker({ type: 'system/message', data: { message: { content: [{ type: 'text', text: '  [消息回滚] 旧 marker' }] } } }),
    true,
  )
  assert.equal(looksLikeOwnMarker({ type: 'system/message', data: { text: '[消息删除] 旧 marker', message: { content: [] } } }), true)

  // ③ 宿主系统提示改写：system/message + replace，但没有 opsMarker / 前缀 → 不是自有 marker
  const hostRewrite = {
    type: 'system/message',
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
    sourceEventSeqs: [2],
    data: {
      message: {
        id: 'host',
        role: 'system',
        source: { kind: 'system-prompt' },
        content: [{ type: 'text', text: 'You are a helpful assistant.' }],
      },
    },
  }
  assert.equal(looksLikeOwnMarker(hostRewrite), false, '宿主 prompt 改写无正向身份证据')
  assert.equal(isOwnMarkerEvent(hostRewrite), false, '只按「有 replace op」判定会把 227/234 条宿主改写当 marker')

  // ④ user rewind：user/message + replace（宿主回卷），同样不是自有 marker
  const userRewind = {
    type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 5, endSeq: 6 },
    sourceEventSeqs: [5, 6],
    data: { message: { id: 'rw', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'rewind to here' }] } },
  }
  assert.equal(looksLikeOwnMarker(userRewind), false)
  assert.equal(isOwnMarkerEvent(userRewind), false)

  // 额外：有正文前缀但没有 replace op → 不是 marker（isOwnMarkerEvent 先判 replace）
  const prefixNoReplace = { type: 'system/message', data: { text: '[消息回滚] 无 replace', message: { content: [] } } }
  assert.equal(looksLikeOwnMarker(prefixNoReplace), true, '身份函数只看正向证据')
  assert.equal(isOwnMarkerEvent(prefixNoReplace), false, 'marker 判定还必须先有 well-formed replace')
})

// ═══════════════════════════════════════════════════════════════════════════
// ⑤ /search 语料缓存（0.33.12）：同一 derived 必须复用同一数组
// ═══════════════════════════════════════════════════════════════════════════
function corpusFixture() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    sysMsg(2, 'sys'),
    userMsg(3, '语料一：needle-alpha'),
    asstMsg(4, '回答：needle-beta'),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

test('⑤ searchCorpusOf：同一 derived 连续两次返回同一数组引用（/search 不再重建语料）', async () => {
  const logPath = writeLog(SID_CORPUS, corpusFixture(), 'proj-round2-corpus')
  const d1 = await _internals.loadDerived(logPath)
  const d2 = await _internals.loadDerived(logPath)
  assert.equal(d1, d2, '同一 logPath 必须命中同一 derived 实例（mtime+size 缓存）')

  const c1 = _internals.searchCorpusOf(d1)
  const c2 = _internals.searchCorpusOf(d2)
  assert.equal(c1, c2, '语料必须缓存到 derived（WeakMap），重复 /search 不得重建')
  assert.ok(c1.length > 0)
  const hit = c1.find(r => r.text.includes('needle-alpha'))
  assert.ok(hit, '语料必须包含消息全文')
  assert.equal(hit.lower, hit.text.toLowerCase(), 'lower 必须预存（避免逐行 toLowerCase）')
  assert.equal(hit.shadowed, false)

  // 另一个 derived 必须是另一份语料（缓存按 derived 身份，不是全局单例）
  const other = await _internals.loadDerived(writeLog(SID_CORPUS2, corpusFixture(), 'proj-round2-corpus2'))
  assert.notEqual(_internals.searchCorpusOf(other), c1)
})
