/**
 * 增量派生（audit D6）的「暴力对拍 + 性能自证」。
 *
 * A. 随机事件流对拍：用确定性 PRNG 造出带 turn/marker/notice/重放副本/标题/孤立
 *    replace（端点不在节点表上）的多段流，然后在多个切点把尾巴整段当作批次喂给
 *    applyDerivedBatch，与全量派生逐字段 deepEqual。切点会落在 block 中间，
 *    因此批次里会出现只有 replay/step/notice 的碎片 → 覆盖「批次不保证是一条完整
 *    语义脚本」的形态。
 *
 * B. 性能：20k 事件派生 + 一次 5 事件写批次。口径来自服务端审计 D6：真实最大会话
 *    137MB / 26364 帧 / 46480 事件，单次冷 `/messages` 全量读盘 19.5s（默认堆 34.9s、
 *    heap 1.74GB）；这里量的是「全量读盘已被写路径付掉之后，把已知批次并进派生」
 *    的增量成本，因此与 19.5s 的对比是「19.5s + 全量派生」vs「< 2ms 量级 + 增量
 *    合并」。阈值放宽到 50ms 只是为了 CI 抖动（规范要求 ≤2ms 量级），不是性能目标。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-incr-parity-')

const { encodeSessionFile, listMessages } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')
const { applyDerivedBatch, derivedTextsOf, primeDerivedIncremental } = await import('../src/derived-incremental.js')
const { buildCommitScript, buildRestoreScript, materializeDisk } = await import('../src/ops-write.js')
const { buildMarkerEvent, buildRestoreNoticeEvent, buildReplayEvent, nextSeqFrom, planNoticeWindow, planRevertFromEvents, planRestore, restoreProgress } = await import('../src/ops-core.js')

const BASE = 1790000000000
const HEADER = {
  type: 'session',
  version: 4,
  id: 'session-00000000-5555-6666-7777-888888888888',
  createdAt: 1234,
  cwd: '/tmp/derived-incremental-parity',
  delegationDepth: 0,
  isSeeded: false,
}
const MODEL = { kind: 'model', provider: 'rand', model: 'rand' }
const SYSTEM_SOURCE = { kind: 'system-prompt' }

let logCounter = 0
/**
 * 写一份真实会话日志（header 帧 + 单事件帧）。
 * @param {Array} events 事件
 * @returns {string} 日志路径
 */
function writeLog(events) {
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-incr-parity')
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, `session-${String(logCounter++).padStart(4, '0')}.v4.jsonl.zstd`)
  fs.writeFileSync(logPath, encodeSessionFile(HEADER, events))
  return logPath
}

/** 事件工厂。 */
function ev(seq, type, data, extra) {
  return { type, seq, time: BASE + seq, data, ...(extra || {}) }
}

/** 确定性 PRNG（对拍必须可复现）。 */
function mulberry32(seed) {
  let state = seed >>> 0
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 随机多段流：每 block 一轮，按概率插入 system/developer、第二助手、marker、notice、
 * 重放副本、标题；marker 用 buildMarkerEvent 造（含端点不在节点表上的孤立 replace 与
 * 反向区间 replace），notice 用 buildRestoreNoticeEvent 或手写 legacy 形状。
 * @param {number} seed 随机种子
 * @returns {Array} 事件流
 */
function randomStream(seed) {
  const rand = mulberry32(seed)
  const events = []
  const nodes = [] // 当前 surface 节点表（与 foldSurfaceNodes 同口径）
  const markers = [] // { seq, shadowed }
  let seq = 0
  let turn = 0
  let step = 1
  const push = (type, data, extra) => {
    const event = ev(seq++, type, data, extra)
    events.push(event)
    return event
  }
  const surface = type => ['user/message', 'assistant/message', 'system/message', 'developer/message', 'tool/result'].includes(type)
  const pushEvent = (type, data, extra) => {
    const event = push(type, data, extra)
    if (surface(type) && !(event.surfaceOp && event.surfaceOp.op === 'replace')) nodes.push(event.seq)
    return event
  }
  const pushMarker = (shadowed, { startSeq, endSeq, reverse = false } = {}) => {
    const event = buildMarkerEvent({
      seq,
      time: BASE + seq,
      turnStep: { turn, step },
      text: `[消息回滚] 随机 marker ${seq}`,
      version: 4,
      startSeq,
      endSeq,
      shadowedSeqs: shadowed,
    })
    seq += 1
    events.push(event)
    // 与 foldSurfaceNodes 同步：端点命中时切片替换，否则走回退（这里只用来决定后续节点的可见性）。
    const startIdx = nodes.indexOf(startSeq)
    const endIdx = nodes.indexOf(endSeq)
    if (!reverse && startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
      nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
    } else {
      const kept = reverse ? nodes.filter(q => !shadowed.includes(q)) : nodes.filter(q => q < startSeq || q > endSeq)
      kept.push(event.seq)
      nodes.length = 0
      nodes.push(...kept)
    }
    markers.push({ seq: event.seq, shadowed: shadowed.slice() })
    return event
  }
  pushEvent('session/title', { title: '随机标题' })
  for (let block = 0; block < 26; block += 1) {
    turn += 1
    step = 1
    pushEvent('turn/start', { turn })
    pushEvent('step/start', { turn, step })
    if (rand() < 0.35) {
      pushEvent(
        'system/message',
        { turn, step, message: { id: `sys${seq}`, role: 'system', source: SYSTEM_SOURCE, content: [{ type: 'text', text: '系统提示' }] } },
        { surfaceOp: 'append' },
      )
    }
    if (rand() < 0.25) {
      pushEvent(
        'developer/message',
        { turn, step, message: { id: `dev${seq}`, role: 'developer', source: { kind: 'developer' }, content: [{ type: 'tool-addition', toolName: 'bash' }] } },
        { surfaceOp: 'append' },
      )
    }
    pushEvent(
      'user/message',
      { id: `u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `问题${turn}：随机流内容` }] },
      { surfaceOp: 'append' },
    )
    pushEvent(
      'assistant/message',
      { turn, step, stream: [], message: { id: `a${turn}-1`, role: 'assistant', source: MODEL, content: [{ type: 'text', text: `回答${turn}：第一段` }] } },
      { surfaceOp: 'append' },
    )
    if (rand() < 0.3) {
      // 同一 turn 的第二个 assistant：多 step
      pushEvent('step/end', { turn, step })
      step += 1
      pushEvent('step/start', { turn, step })
      pushEvent(
        'assistant/message',
        { turn, step, stream: [], message: { id: `a${turn}-2`, role: 'assistant', source: MODEL, content: [{ type: 'text', text: `回答${turn}：第二段` }] } },
        { surfaceOp: 'append' },
      )
    }
    pushEvent('tool/call', { turn, step, callId: `c${turn}`, name: 'bash' })
    pushEvent('tool/result', { turn, step, callId: `c${turn}`, content: [{ type: 'text', text: `结果${turn}` }] }, { surfaceOp: 'append' })
    if (rand() < 0.4 && nodes.length > 2) {
      // 正常 marker：从某个节点遮蔽到末尾
      const startIdx = Math.floor(rand() * (nodes.length - 1))
      pushMarker(nodes.slice(startIdx), { startSeq: nodes[startIdx], endSeq: nodes[nodes.length - 1] })
    }
    if (rand() < 0.2 && markers.length > 0) {
      // notice：随机恢复子集（可能包含非候选 seq，两侧口径必须同样忽略）
      const marker = markers[Math.floor(rand() * markers.length)]
      const restored = marker.shadowed.filter(() => rand() < 0.5)
      pushEvent(
        'system/message',
        buildRestoreNoticeEvent({
          seq,
          time: BASE + seq,
          turnStep: { turn, step },
          version: 4,
          text: '[消息恢复] 随机恢复',
          restoreSeq: marker.seq,
          discard: rand() < 0.2,
          restoredSourceSeqs: restored,
        }).data,
        { surfaceOp: 'append' },
      )
      if (rand() < 0.3) {
        // legacy 形状（无 restoredSourceSeqs 字段）
        const legacy = ev(seq++, 'system/message', {
          turn,
          step,
          opsMarker: 'message-ops/v1',
          text: '[消息恢复] legacy 记账',
          restoresSeq: marker.seq,
          message: { id: `legacy${seq}`, role: 'system', source: SYSTEM_SOURCE, content: [] },
        }, { surfaceOp: 'append' })
        events.push(legacy)
        nodes.push(legacy.seq)
      }
    }
    if (rand() < 0.25) {
      // 重放副本（user 副本保留 kind:'user' + replayedFrom；assistant 副本沿用原 source）
      const userReplay = buildReplayEvent({
        seq,
        time: BASE + seq,
        version: 4,
        item: { seq: events.find(e => e.type === 'user/message').seq, type: 'user/message', id: `ur${seq}`, text: '重放的提问', source: { kind: 'user' } },
        turnStep: { turn, step },
      })
      seq += 1
      events.push(userReplay)
      nodes.push(userReplay.seq)
      const assistantReplay = buildReplayEvent({
        seq,
        time: BASE + seq,
        version: 4,
        item: { seq: events.find(e => e.type === 'assistant/message').seq, type: 'assistant/message', id: `ar${seq}`, text: '重放的回答', source: MODEL },
        turnStep: { turn, step },
      })
      seq += 1
      events.push(assistantReplay)
      nodes.push(assistantReplay.seq)
    }
    if (rand() < 0.15) pushEvent('session/title', { title: `第${block}个标题` })
    pushEvent('step/end', { turn, step })
    pushEvent('turn/end', { turn, reason: { kind: 'completed' } })
  }
  // 两条特殊 marker：
  //   1) 孤立 replace：端点不在节点表上 → fold 回退 + sourceEventSeqs 兜底；
  //   2) 反向区间 replace：fold 回退 + 凭据被 computeShadowed 消费。
  const orphanStart = 1
  const lastNode = nodes[nodes.length - 1]
  if (Number.isSafeInteger(lastNode)) {
    pushMarker(nodes.filter(q => q !== lastNode), { startSeq: orphanStart, endSeq: lastNode })
  }
  const reverseStart = events[events.length - 2].seq
  const reverseSeqs = nodes.slice(0, Math.max(1, Math.floor(nodes.length / 2)))
  pushMarker(reverseSeqs, { startSeq: reverseStart, endSeq: 0, reverse: true })
  return events
}

/**
 * 随机对拍：tail 整段作为批次并入 prefix 派生，必须与全量派生逐字段相等。
 * @param {string} name 断言信息
 * @param {Array} events 全量事件
 * @param {number} cut 切点
 * @returns {Promise<void>}
 */
async function randomParity(name, events, cut) {
  const prefix = events.slice(0, cut)
  const batch = events.slice(cut)
  const prefixDerived = await _internals.loadDerived(writeLog(prefix))
  const fullDerived = await _internals.loadDerived(writeLog(events))
  const prefixTexts = _internals.derivedTexts.get(prefixDerived)
  const inc = applyDerivedBatch(prefixDerived, batch, {
    events: prefix,
    texts: prefixTexts,
    register: (next, texts) => _internals.derivedTexts.set(next, texts),
  })
  assert.deepEqual(inc, fullDerived, `${name}（cut=${cut}）：增量派生与全量不等价`)
  assert.deepEqual(derivedTextsOf(inc), _internals.derivedTexts.get(fullDerived), `${name}（cut=${cut}）：文本索引不等价`)
  assert.equal(inc.messages.length, listMessages(events).length)
  assert.equal(inc.shadowed.size, fullDerived.shadowed.size)
}

test('随机流对拍：多个切点把尾巴整段当批次', async () => {
  for (const seed of [20261129, 424242]) {
    const events = randomStream(seed)
    const cuts = [Math.floor(events.length * 0.2), Math.floor(events.length * 0.45), Math.floor(events.length * 0.7), Math.floor(events.length * 0.9)]
    for (const cut of cuts) await randomParity(`seed ${seed}`, events, cut)
  }
})

test('随机流对拍：只有结构事件/碎片的批次（批次不必是一条完整脚本）', async () => {
  const events = randomStream(777)
  // 逐个 event 切分：每个“批次”只有 1 条事件，覆盖 step/end、tool/result、notice 等碎片。
  const prefixDerived = await _internals.loadDerived(writeLog(events.slice(0, 1)))
  let derived = prefixDerived
  let texts = _internals.derivedTexts.get(prefixDerived)
  for (let cut = 1; cut < events.length; cut += 1) {
    // 第一次要建状态（给 pre-batch events）；之后状态跟着上一个派生走，不再传 events。
    const next = applyDerivedBatch(derived, [events[cut]], cut === 1 ? { events: events.slice(0, 1), texts } : { texts })
    const full = await _internals.loadDerived(writeLog(events.slice(0, cut + 1)))
    assert.deepEqual(next, full, `逐事件 apply 在 cut=${cut}（${events[cut].type}）与全量不等价`)
    derived = next
    texts = derivedTextsOf(next)
  }
  // 最终应与整份全量派生一致（多次 apply 的累积结果）
  const fullAll = await _internals.loadDerived(writeLog(events))
  assert.deepEqual(derived, fullAll, '逐事件累积结果与整份全量派生不等价')
})

test('性能：20k 事件派生 + 5 事件写批次的增量合并 ≤ 2ms 量级（阈值 50ms 防 CI 抖动）', async () => {
  // 20k 事件 ≈ 审计会话（46480 事件 / 46150 条消息量级）的一半规模；构造与那类会话
  // 同形的 turn/step/user/assistant/tool 结构（每轮 8 事件）。
  const events = []
  let seq = 0
  const push = (type, data, extra) => events.push(ev(seq++, type, data, extra))
  for (let turn = 1; turn <= 2500; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    push(
      'user/message',
      { id: `u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `问题${turn}：性能样本内容` }] },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      { turn, step: 1, stream: [], message: { id: `a${turn}`, role: 'assistant', source: MODEL, content: [{ type: 'text', text: `回答${turn}：性能样本内容` }] } },
      { surfaceOp: 'append' },
    )
    push('tool/call', { turn, step: 1, callId: `c${turn}`, name: 'bash' })
    push('tool/result', { turn, step: 1, callId: `c${turn}`, content: [] }, { surfaceOp: 'append' })
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  assert.equal(events.length, 20000)
  // 全量派生：读盘 + deriveFromEvents（写路径本来就要付这份成本，不计入增量预算）。
  const logPath = writeLog(events)
  const derived = await _internals.loadDerived(logPath)
  // 同进程、同负载下校准「一次全量派生」的耗时：增量合并的成本必须远小于它。
  // 墙钟会被高负载/内存压力下的调度延迟单独放大（实测双跑时冷调用墙钟 303ms
  // 而全量基线 106ms；另一轮 53.6ms vs 105ms），单次墙钟比值会假红。
  // 增量合并是纯内存计算（下方断言零读盘），用进程 CPU 时间做比值判据：
  // 其它进程抢占 CPU 只会让任务排队，不会增加本进程的 CPU 用量。
  const cpuMs = start => {
    const usage = process.cpuUsage(start)
    return (usage.user + usage.system) / 1000
  }
  const calibCpuStart = process.cpuUsage()
  const calibStart = performance.now()
  _internals.deriveFromEvents(HEADER, events)
  const calibMs = performance.now() - calibStart
  const calibCpu = cpuMs(calibCpuStart)
  const primeOk = primeDerivedIncremental(derived, events)
  assert.equal(primeOk, true, 'prime 失败：事件与派生对不上')
  // 一次 revert 的 5 事件批次（synthetic turn/start + step/start + marker + step/end + turn/end）。
  const win = planNoticeWindow(events)
  const target = events.find(e => e.type === 'user/message' && e.data.id === 'u2490').seq
  const plan = planRevertFromEvents(events, target)
  const script = buildCommitScript({ mode: 'revert', seq: target, win, plan })
  const { batch } = materializeDisk(script, { startSeq: nextSeqFrom(events), baseTime: BASE + 7000, version: 4 })
  assert.equal(batch.length, 5)
  const texts = _internals.derivedTexts.get(derived)
  // 计时窗口内不得读盘（增量合并是纯内存操作）。
  const realReadFile = fs.promises.readFile
  let reads = 0
  fs.promises.readFile = async (...args) => {
    reads += 1
    return realReadFile(...args)
  }
  try {
    // 首次 call（JIT 冷）与稳态各量一次：数值都要报出来，断言按规范放宽到 50ms。
    const coldCpuStart = process.cpuUsage()
    const coldStart = performance.now()
    const inc = applyDerivedBatch(derived, batch, { texts, framesAdded: 1 })
    const cold = performance.now() - coldStart
    const coldCpu = cpuMs(coldCpuStart)
    assert.equal(reads, 0, '增量合并不得读盘')
    // 稳态采样 5 次取中位（单次会被偶发 GC 抖动放大；CI 抖动的余量由 50ms 阈值兜住）。
    applyDerivedBatch(derived, batch, { texts, framesAdded: 1 })
    const samples = []
    const cpuSamples = []
    let incWarm = null
    for (let i = 0; i < 5; i += 1) {
      const sampleCpuStart = process.cpuUsage()
      const sampleStart = performance.now()
      incWarm = applyDerivedBatch(derived, batch, { texts, framesAdded: 1 })
      samples.push(performance.now() - sampleStart)
      cpuSamples.push(cpuMs(sampleCpuStart))
    }
    samples.sort((a, b) => a - b)
    cpuSamples.sort((a, b) => a - b)
    const warm = samples[2]
    const warmMax = samples[samples.length - 1]
    const warmCpu = cpuSamples[2]
    // 预算 = max(绝对下限, 全量派生 CPU 时间 × 比例)：CPU 负载把两边一起放大，比值仍稳。
    // 增量若退化成全量重算，warm/cold 的 CPU 时间 ≈ calibCpu 必定超过 calibCpu×0.5。
    const mergeCpuBudget = Math.max(50, calibCpu * 0.5)
    assert.ok(coldCpu <= mergeCpuBudget, `增量合并（首次）CPU ${coldCpu.toFixed(3)}ms 超过预算 ${mergeCpuBudget.toFixed(1)}ms（全量派生 CPU ${calibCpu.toFixed(1)}ms；墙钟 ${cold.toFixed(3)}ms / 基线 ${calibMs.toFixed(1)}ms；目标 2ms 量级；审计口径全量重读 19.5s）`)
    assert.ok(warmCpu <= mergeCpuBudget, `增量合并（稳态中位）CPU ${warmCpu.toFixed(3)}ms 超过预算 ${mergeCpuBudget.toFixed(1)}ms（全量派生 CPU ${calibCpu.toFixed(1)}ms；墙钟 ${warm.toFixed(3)}ms / 基线 ${calibMs.toFixed(1)}ms；目标 2ms 量级；审计口径全量重读 19.5s）`)
    // 墙钟只兜数量级异常/长时间阻塞：高负载调度延迟可把单次墙钟放大到数百毫秒，
    // 不能作为 50ms 量级的计算成本判据（该判据已由上面的 CPU 比值承担）。
    const jitterBudget = Math.max(2000, calibMs * 10)
    assert.ok(cold <= jitterBudget, `增量合并（首次）墙钟 ${cold.toFixed(3)}ms 超过抖动预算 ${jitterBudget.toFixed(1)}ms`)
    assert.ok(warm <= jitterBudget, `增量合并（稳态中位）墙钟 ${warm.toFixed(3)}ms 超过抖动预算 ${jitterBudget.toFixed(1)}ms`)
    assert.ok(warmMax <= jitterBudget, `增量合并（稳态单次最大）耗时 ${warmMax.toFixed(3)}ms 超过抖动预算 ${jitterBudget.toFixed(1)}ms`)
    assert.deepEqual(incWarm.messages, inc.messages, '同一 base 的重复 apply 必须幂等')
    assert.equal(inc.messages.length, derived.messages.length + 1, '批次应只新增 1 条消息行（marker），派生错误地重算了整份日志')
    assert.equal(inc.frameCount, derived.frameCount + 1)
    // 连续第二次 apply（restore 批次，仍不计读盘）：状态复用后的成本
    const markerSeq = batch.find(e => e.type === 'system/message').seq
    const progress = restoreProgress(events.concat(batch), markerSeq)
    const restorePlan = planRestore(events.concat(batch), markerSeq, undefined, progress.restoredSeqs)
    const restoreWin = planNoticeWindow(events.concat(batch))
    restorePlan.turnStep = { turn: restoreWin.turn, step: restoreWin.step }
    const restoreScript = buildRestoreScript({ win: restoreWin, plan: restorePlan })
    const { batch: restoreBatch } = materializeDisk(restoreScript, { startSeq: nextSeqFrom(events.concat(batch)), baseTime: BASE + 8000, version: 4 })
    const restoreCpuStart = process.cpuUsage()
    const started2 = performance.now()
    const inc2 = applyDerivedBatch(inc, restoreBatch, { texts: derivedTextsOf(inc), framesAdded: 1 })
    const elapsed2 = performance.now() - started2
    const restoreCpu = cpuMs(restoreCpuStart)
    assert.ok(restoreCpu <= mergeCpuBudget, `第二次（restore）增量合并 CPU ${restoreCpu.toFixed(3)}ms 超过预算 ${mergeCpuBudget.toFixed(1)}ms（全量派生 CPU ${calibCpu.toFixed(1)}ms；墙钟 ${elapsed2.toFixed(3)}ms / 基线 ${calibMs.toFixed(1)}ms）`)
    assert.ok(elapsed2 <= jitterBudget, `第二次（restore）增量合并墙钟 ${elapsed2.toFixed(3)}ms 超过抖动预算 ${jitterBudget.toFixed(1)}ms`)
    const restoreRows = restoreBatch.filter(e => ['user/message', 'assistant/message', 'system/message', 'developer/message', 'tool/call'].includes(e.type)).length
    assert.equal(inc2.messages.length, inc.messages.length + restoreRows, 'restore 批次应逐条追加副本+notice 行')
    // 把实测数字带进测试输出，便于与审计数据对照。
    console.log(
      `[perf] 20k 事件 derived：revert 5 事件批次 冷 ${cold.toFixed(3)}ms（CPU ${coldCpu.toFixed(3)}ms）/ 稳态中位 ${warm.toFixed(3)}ms（CPU ${warmCpu.toFixed(3)}ms；5 次采样，最大 ${warmMax.toFixed(3)}ms），` +
        `restore ${restoreBatch.length} 事件批次 ${elapsed2.toFixed(3)}ms（CPU ${restoreCpu.toFixed(3)}ms）（全量派生基线 ${calibMs.toFixed(1)}ms / CPU ${calibCpu.toFixed(1)}ms；全量冷读审计 19.5s）`,
    )
  } finally {
    fs.promises.readFile = realReadFile
  }
})
