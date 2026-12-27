/**
 * 0.53.0 · 尾窗派生缓存（超大会话只读尾窗的重复解压）。
 *
 * 背景：0.52.0 的只读尾窗每次 `/messages` / agent 工具 list 都重读窗口 + 逐帧解压
 * （131MB 真实会话热态 0.56~0.76s、RSS +68~70MB）。尾窗结果只依赖「文件状态 ×
 * 窗口参数」，因此按 `logPath|mtimeMs|size|窗口参数` 缓存；文件一改 key 就不同。
 *
 * 本文件锁 6 件事：
 *  1. 命中：同一文件 + 同一窗口参数第二次不重算（stats.hits+1、0 读盘）；
 *  2. 未命中：首次 / 文件 mtime 变 / size 变（追加一帧）都必须重算且返回新内容；
 *  3. 窗口参数变化不复用（小窗口与大窗口是两条 key）；
 *  4. 上限：条数 2 + 估算字节 48MB，超出淘汰最旧且至少保留一条；
 *  5. **与现算逐字段对拍**：禁用缓存路径与启用缓存路径的完整响应 deepEqual；
 *  6. 缓存不改变失败面：尾窗不可用（413）不缓存，放宽/变化后立刻重算。
 *
 * 夹具：真机事件形状 + 多帧 zstd（与 test/tail-window.test.js 同一套生成器），
 * 把 maxLogBytes 压到 1024 触发尾窗（比构造 >64MB 真实日志更实际）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync, constants } from 'node:zlib'

const home = makeTempDir('mops-tail-cache-')
process.env.DSH_HOME = home

const { _internals } = await import('../src/index.js')
const { readSessionTail } = await import('../src/session-file.js')

const FRAME_PARAMS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const frameOf = text => zstdCompressSync(Buffer.from(text, 'utf8'), FRAME_PARAMS)

function headerOf(sid) {
  return { type: 'session', version: 4, id: sid, createdAt: 1792000000000, cwd: '/tmp/tail-cache', delegationDepth: 0 }
}

/** 真机形状事件（seq 连续；tools 非空，避免与真实 request/header 形状分叉）。 */
function makeEvents(turns) {
  const events = []
  let seq = 0
  let time = 1792000000000
  const push = (type, data, extra) => {
    events.push({ type, seq: seq++, time: time++, data, ...(extra || {}) })
  }
  for (let turn = 1; turn <= turns; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push('request/header', {
      header: {
        config: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash', maxTokens: 256000, reasoningEffort: 'high' },
        adapterDefaults: { maxTokens: true, reasoningEffort: true },
        tools: [
          { name: 'bash', description: 'Run a shell command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
          { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
        ],
      },
      reason: turn === 1 ? 'initial' : 'continuation',
    })
    if (turn === 1) {
      push(
        'system/message',
        { turn, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' }] } },
        { surfaceOp: 'append' },
      )
    }
    push(
      'user/message',
      { content: [{ type: 'text', text: `用户第 ${turn} 轮：请检查构建状态` }], source: { kind: 'user' }, role: 'user', id: `u${turn}` },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      {
        turn,
        step: 1,
        message: {
          id: `a${turn}`,
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4.1-flash' },
          content: [{ type: 'text', text: `第 ${turn} 轮的回答：构建通过` }],
        },
      },
      { surfaceOp: 'append' },
    )
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return events
}

/** 帧 0 = header 行，其后按 perFrame 拆事件帧（与宿主一致的多帧布局）。 */
function encodeFrames(header, events, perFrame) {
  const parts = [frameOf(JSON.stringify(header) + '\n')]
  for (let i = 0; i < events.length; i += perFrame) {
    parts.push(frameOf(events.slice(i, i + perFrame).map(e => JSON.stringify(e)).join('\n') + '\n'))
  }
  return Buffer.concat(parts)
}

/** 在日志尾部追加一个**完整帧**（模拟宿主落盘新事件）。 */
function appendFrame(file, event) {
  fs.appendFileSync(file, frameOf(JSON.stringify(event) + '\n'))
}

let seeded = 0
function seedSession(sid, { turns = 30, perFrame = 7 } = {}) {
  seeded += 1
  const dir = path.join(home, 'sessions', `proj-${seeded}`, sid)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const events = makeEvents(turns)
  fs.writeFileSync(file, encodeFrames(headerOf(sid), events, perFrame))
  return { sid, dir, file, events }
}

/** 小窗口注入：只看尾窗、排除 header 帧（与 tail-window.test.js 同参）。 */
const SMALL_WINDOW = { minWindowBytes: 4096, targetWindowBytes: 4096, maxWindowBytes: 4096, minMessages: 0 }
/** 另一个窗口参数组：同一文件、不同窗口 → 不同 key。 */
const WIDE_WINDOW = { minWindowBytes: 8192, targetWindowBytes: 8192, maxWindowBytes: 8192, minMessages: 0 }

const ctx = { get: () => undefined }

function withSmallLogLimit(t) {
  _internals.setMaxLogBytes(1024)
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
}

/** 每个用例前清空缓存表（模块级状态；进程内共享）。 */
function resetTailCache() {
  _internals.tailCache.clear()
  _internals.setTailCacheEnabledForTests(true)
}

/** 计数器快照 → 只比较增量，避免用例间相互依赖。 */
function statsOf() {
  const s = _internals.tailCacheStats()
  return { hits: s.hits, misses: s.misses, evictions: s.evictions, entries: s.entries, bytes: s.bytes }
}

test('命中：同一文件 + 同一窗口参数第二次不重算，响应逐字段不变', async t => {
  withSmallLogLimit(t)
  resetTailCache()
  const { sid } = seedSession('session-ca000001-1111-4222-8333-444455550001', { turns: 30 })

  const before = statsOf()
  const first = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  const afterFirst = statsOf()
  assert.equal(afterFirst.misses - before.misses, 1, '首次必须未命中')
  assert.equal(afterFirst.hits - before.hits, 0)
  assert.equal(afterFirst.entries, 1, '首次未命中后应驻留 1 条')
  assert.ok(afterFirst.bytes > 0, '缓存必须登记估算字节')
  assert.equal(first.derivedFrom, 'disk-tail')
  assert.equal(first.partial, true)

  const second = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  const afterSecond = statsOf()
  assert.equal(afterSecond.hits - before.hits, 1, '第二次必须命中')
  assert.equal(afterSecond.misses - before.misses, 1, '命中不得再记未命中')
  // 命中与未命中的响应（除命中计数外）逐字段一致。
  assert.deepEqual(second, first, '命中响应必须与未命中响应逐字段一致')
  assert.equal(afterSecond.entries, 1, '同一 key 命中不得新增条目')

  // 缓存条目确实是「尾窗」身份：key 里带文件状态与四个窗口参数。
  const item = _internals.tailCacheStats().items[0]
  assert.equal(item.logPath, path.join(home, 'sessions', 'proj-1', sid, 'session.v4.jsonl.zstd'))
  const st = fs.statSync(item.logPath)
  assert.equal(item.mtimeMs, st.mtimeMs)
  assert.equal(item.size, st.size)
  assert.equal(item.windowKey, '4096:4096:4096:0')
  assert.ok(item.messages > 0, '条目必须记录尾窗消息行数')
})

test('未命中：mtime 变化（内容不变）立即失效', async t => {
  withSmallLogLimit(t)
  resetTailCache()
  const { sid, file } = seedSession('session-ca000002-1111-4222-8333-444455550002', { turns: 30 })

  const first = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  const base = statsOf()
  const second = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  assert.equal(statsOf().hits - base.hits, 1, '第二次应命中')
  assert.deepEqual(second, first)

  // 只改 mtime（append-only 文件也可能被宿主动过 mtime）：必须重算。
  const future = new Date(Date.now() + 5000)
  fs.utimesSync(file, future, future)
  const afterTouch = statsOf()
  const third = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  const afterThird = statsOf()
  assert.equal(afterThird.misses - afterTouch.misses, 1, 'mtime 变化后必须未命中')
  assert.equal(afterThird.hits - afterTouch.hits, 0, 'mtime 变化后不得命中')
  assert.deepEqual(third, first, '内容未变时新算结果必须与旧结果一致')
})

test('未命中：文件追加一帧后不得返回旧数据（新消息必须出现）', async t => {
  withSmallLogLimit(t)
  resetTailCache()
  const { sid, file } = seedSession('session-ca000003-1111-4222-8333-444455550003', { turns: 30 })

  const base = statsOf()
  const first = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  const hit = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  assert.deepEqual(hit, first)
  assert.equal(statsOf().misses - base.misses, 1, '首次未命中、第二次命中')
  assert.equal(statsOf().hits - base.hits, 1)
  const beforeAppend = statsOf()

  const probeSeq = 9001
  appendFrame(file, {
    type: 'user/message',
    seq: probeSeq,
    time: 1792000009999,
    surfaceOp: 'append',
    data: { id: 'probe-append', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TAIL-CACHE-APPEND-PROBE' }] },
  })

  const after = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  const afterStats = statsOf()
  assert.equal(afterStats.misses - beforeAppend.misses, 1, '追加后必须未命中重算')
  assert.ok(
    after.messages.some(m => m.seq === probeSeq),
    '追加的新帧必须出现在响应里（返回旧数据即缓存失效缺陷）',
  )
  assert.ok(after.messages.length > first.messages.length, '追加一帧后尾窗消息行必须增加')
  // 窗口从文件尾重新计算：窗口字节数不变，起点随大小后移。
  const tail = await readSessionTail(file, SMALL_WINDOW)
  assert.equal(after.partialWindowBytes, tail.windowBytes)
  assert.equal(after.partialFromSeq, tail.fromSeq)
})

test('窗口参数变化不复用：同一文件不同窗口是两条 key', async t => {
  withSmallLogLimit(t)
  resetTailCache()
  const { sid, file } = seedSession('session-ca000004-1111-4222-8333-444455550004', { turns: 30 })

  const small = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  const base = statsOf()
  assert.equal(small.partialWindowBytes, 4096)

  const wide = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: WIDE_WINDOW })
  const afterWide = statsOf()
  assert.equal(afterWide.misses - base.misses, 1, '窗口参数变化必须未命中（不得复用 4KB 窗口结果）')
  assert.equal(afterWide.hits - base.hits, 0)
  assert.equal(wide.partialWindowBytes, 8192, '宽窗口必须真的按 8KB 重新读')
  assert.equal(wide.partialWindowBytes, (await readSessionTail(file, WIDE_WINDOW)).windowBytes)
  assert.equal(afterWide.entries, 2, '两种窗口参数应各驻留一条')

  // 再回到小窗口：原始条目仍在，必须命中（不是被宽窗口覆盖）。
  const again = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  const afterAgain = statsOf()
  assert.equal(afterAgain.hits - afterWide.hits, 1, '回到原窗口参数必须命中')
  assert.deepEqual(again, small, '不同窗口的参数不得互相污染结果')
})

test('上限：条数 2 + 估算字节 48MB，超出淘汰最旧且至少保留一条', async t => {
  withSmallLogLimit(t)
  resetTailCache()
  const sessions = [
    seedSession('session-ca000005-1111-4222-8333-444455550005', { turns: 30 }),
    seedSession('session-ca000006-1111-4222-8333-444455550006', { turns: 30 }),
    seedSession('session-ca000007-1111-4222-8333-444455550007', { turns: 30 }),
  ]
  const base = statsOf()
  for (const s of sessions) await _internals.opsList(ctx, s.sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  const stats = _internals.tailCacheStats()
  assert.equal(stats.entries, 2, '条数上限 2')
  assert.ok(stats.evictions >= 1, '第 3 个会话必须淘汰最旧条目')
  assert.equal(stats.maxEntries, 2)
  assert.equal(stats.maxBytes, 48 * 1024 * 1024)

  // 最早那条已被挤掉：再查它是未命中（条数淘汰是 LRU，不影响结果正确性）。
  const beforeReload = statsOf()
  const reloaded = await _internals.opsList(ctx, sessions[0].sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  assert.equal(statsOf().misses - beforeReload.misses, 1, '被淘汰的条目必须重算')
  assert.equal(reloaded.partial, true)

  // 字节预算：用测试钩子给假条目打上估算字节，驱动真实的 trimTailCache。
  _internals.tailCache.clear()
  const entry = bytes => ({ derived: { messages: [] }, tail: {}, bytes })
  _internals.tailCache.set('fake-a', entry(20 * 1024 * 1024))
  _internals.tailCache.set('fake-b', entry(20 * 1024 * 1024))
  _internals.tailCache.set('fake-c', entry(20 * 1024 * 1024))
  _internals.trimTailCache('fake-c')
  assert.equal(_internals.tailCache.size, 2, '3 × 20MB > 48MB：必须裁到 2 条')
  assert.equal(_internals.tailCacheBytes(), 40 * 1024 * 1024)
  assert.equal(_internals.tailCache.has('fake-a'), false, '最旧条目应被淘汰')
  assert.equal(_internals.tailCache.has('fake-c'), true, '刚插入的条目必须保留')

  // 单条超预算也保留（否则单个超大会话每次请求都冷读）。
  _internals.tailCache.clear()
  _internals.tailCache.set('huge', entry(96 * 1024 * 1024))
  _internals.trimTailCache('huge')
  assert.equal(_internals.tailCache.size, 1, '单条超预算必须保留')

  _internals.tailCache.clear()
})

test('与现算逐字段对拍：禁用缓存路径 vs 启用缓存路径（未命中 + 命中）', async t => {
  withSmallLogLimit(t)
  resetTailCache()
  const { sid, file } = seedSession('session-ca000008-1111-4222-8333-444455550008', { turns: 30 })

  // A = 禁用缓存（每次现算，0.52.0 行为）。
  _internals.setTailCacheEnabledForTests(false)
  t.after(() => _internals.setTailCacheEnabledForTests(true))
  const plain1 = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  const plain2 = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  assert.deepEqual(plain2, plain1, '禁用缓存时两次现算必须一致（读盘是确定性的）')
  assert.equal(_internals.tailCacheStats().entries, 0, '禁用缓存不得登记条目')

  // B = 启用但未命中；C = 启用后命中。
  _internals.setTailCacheEnabledForTests(true)
  const cold = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  const warm = await _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: SMALL_WINDOW })
  assert.equal(_internals.tailCacheStats().entries, 1)

  assert.deepEqual(cold, plain1, '启用缓存的未命中响应必须与现算逐字段一致')
  assert.deepEqual(warm, plain1, '启用缓存的命中响应必须与现算逐字段一致')
  // partial* / derivedFrom / frames / messages 逐字段（deepEqual 已覆盖全部字段）。
  for (const key of ['partial', 'partialReason', 'partialWindowBytes', 'partialFromSeq', 'derivedFrom', 'frames']) {
    assert.deepEqual(warm[key], plain1[key], `字段 ${key} 必须一致`)
  }
  assert.deepEqual(warm.messages, plain1.messages)

  // 直接对拍 buildTailDerived 的 {derived, tail}：命中返回的对象与现算深相等。
  const st = fs.statSync(file)
  _internals.setTailCacheEnabledForTests(false)
  const directPlain = await _internals.buildTailDerived(file, st, SMALL_WINDOW)
  _internals.setTailCacheEnabledForTests(true)
  _internals.tailCache.clear()
  const directCold = await _internals.buildTailDerived(file, st, SMALL_WINDOW)
  const directWarm = await _internals.buildTailDerived(file, st, SMALL_WINDOW)
  assert.deepEqual(directCold, directPlain, '尾窗派生（未命中）必须与现算深相等')
  assert.deepEqual(directWarm, directPlain, '尾窗派生（命中）必须与现算深相等')
  assert.equal(directWarm.derived, directCold.derived, '命中必须复用缓存里的 derived 对象')
})

test('失败面不变：尾窗不可用（413）不缓存，放宽上限后立刻回到全量路径', async t => {
  resetTailCache()
  // 单帧日志 + maxLogBytes 压到低于文件：窗口内永远找不到完整帧 → unavailable → 413。
  const sid = 'session-ca000009-1111-4222-8333-444455550009'
  const dir = path.join(home, 'sessions', 'proj-single', sid)
  fs.mkdirSync(dir, { recursive: true })
  const events = makeEvents(2)
  const single = frameOf([JSON.stringify(headerOf(sid)), ...events.map(e => JSON.stringify(e))].join('\n') + '\n')
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), single)
  _internals.setMaxLogBytes(Math.max(1, single.length - 1))
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))

  await assert.rejects(
    () => _internals.opsList(ctx, sid, { tailWindow: true, tailWindowOptions: { minWindowBytes: 4, targetWindowBytes: 4, maxWindowBytes: 4, minMessages: 0 } }),
    /too large to load safely/,
  )
  assert.equal(_internals.tailCacheStats().entries, 0, '尾窗不可用不得写负缓存')

  // 放宽上限 → 普通全量路径恢复（缓存表不参与、不残留 partial 身份）。
  _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  const list = await _internals.opsList(ctx, sid, { tailWindow: true })
  assert.equal(list.derivedFrom, 'disk')
  assert.equal('partial' in list, false)
  assert.equal(_internals.tailCacheStats().entries, 0)
})
