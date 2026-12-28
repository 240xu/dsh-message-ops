/**
 * 0.80.19 服务端核心对抗 fuzz / 对拍回归。
 *
 * 覆盖本轮新发现（固定种子、可复现）：
 *  1. 增量派生对「看似自有 marker 但 isOwnMarkerEvent 为假」的半合法事件
 *     （data.message.source.kind 非 system*）与全量派生分歧：全量保留
 *     listMessages 的 range {start,end}、restoreComplete=false/pendingTurns=[]，
 *     增量却写成 {startSeq,endSeq} 并按 pending 判 complete。
 *  2. applyScriptLive 在**非合成窗口**（会话已有打开的真实 turn/step）中途
 *     失败的记账：已落盘的重放副本必须补记账 notice；advance 的 step/start
 *     被拒后必须能重开 step 再记账，否则重试会重复重放。旧实现只在 preamble
 *     写入的合成窗口（stepOpened 由 step/start 赋值）才补记账。
 *  3. readSessionPrefix 在「文件全读且帧数恰好等于 maxFrames」时误报
 *     truncated:true（没有越界帧）。
 *  4. 随机事件流对拍矩阵：全量 vs 增量派生、restoreProgress vs
 *     restoreProgressFromIndex、planRevert/Delete events vs index、窗口终态、
 *     planRestore vs restoreProgress；以及多帧 session-file 回环 / 尾窗。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { isDeepStrictEqual } from 'node:util'
import { makeTempDir } from './_tmp.js'

process.env.DSH_HOME = makeTempDir('iso-cf19-')

const sf = await import('../src/session-file.js')
const core = await import('../src/ops-core.js')
const { applyDerivedBatch, derivedTextsOf } = await import('../src/derived-incremental.js')
const { buildCommitScript, buildRestoreScript, materializeDisk, applyScriptLive } = await import('../src/ops-write.js')
const lic = await import('../src/log-index-cache.js')
const { _internals } = await import('../src/index.js')
const deriveFromEvents = _internals.deriveFromEvents

const HEADER = {
  type: 'session',
  version: 4,
  id: 'session-f0f0f0f0-1111-4222-8333-444444444444',
  createdAt: 1234,
  cwd: '/tmp/fuzz-cf19',
  delegationDepth: 0,
  isSeeded: false,
}
const STAT = { dev: 1, ino: 1, size: 1024, mtimeMs: 1 }
const BASE = 1790000000000

/** 确定性 mulberry32。 */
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

function rejectOf(fn) {
  try {
    return { ok: true, value: fn() }
  } catch (error) {
    return { ok: false, name: error && error.name, status: error && error.status, message: error && error.message }
  }
}

function sameErr(a, b) {
  return a.ok === b.ok && (a.ok || (a.name === b.name && a.status === b.status && a.message === b.message))
}

/** 固定种子的随机（半合法）v4 事件流：覆盖 marker 身份、反向凭据、notice、缺口/稀疏。 */
function generateStream(seed, length) {
  const r = mulberry32(seed)
  const events = []
  let seq = 0
  const nextSeq = () => {
    seq += 1 + (r() < 0.08 ? Math.floor(r() * 2) : 0)
    return seq
  }
  const push = (type, data, extra = {}) => {
    const event = { type, seq: nextSeq(), time: BASE + seq, data, ...extra }
    events.push(event)
    return event
  }
  const text = () => (r() < 0.12 ? '' : r() < 0.2 ? '   ' : `内容${seq}`)
  const surface = () =>
    push(
      r() < 0.5 ? 'user/message' : 'assistant/message',
      {
        turn: 1 + Math.floor(r() * 3),
        step: 1,
        id: 'm' + seq,
        role: r() < 0.5 ? 'user' : 'assistant',
        source: r() < 0.7 ? { kind: 'user' } : { kind: 'model' },
        content: [{ type: 'text', text: text() }],
      },
      { surfaceOp: 'append' },
    )
  const ownMarkers = []
  for (let i = 0; i < length; i += 1) {
    const roll = r()
    if (roll < 0.4) {
      surface()
      continue
    }
    if (roll < 0.48) {
      push('tool/result', { turn: 1, step: 1, callId: 'c' + seq, content: [{ type: 'text', text: 'res' + seq }] }, { surfaceOp: 'append' })
      continue
    }
    if (roll < 0.54) {
      push('tool/call', { turn: 1, step: 1, callId: 'c' + seq, name: 'bash', call: { name: 'bash', arguments: '{}' } })
      continue
    }
    if (roll < 0.6) {
      push(
        'user/message',
        { id: 'u' + seq, role: 'user', source: r() < 0.5 ? { kind: 'user' } : { kind: 'runtime-context' }, content: [{ type: 'text', text: r() < 0.3 ? '' : 'q' + seq }] },
        { surfaceOp: 'append' },
      )
      continue
    }
    if (roll < 0.66) {
      push(r() < 0.5 ? 'turn/start' : 'turn/end', { turn: 1 + Math.floor(r() * 3), reason: { kind: 'completed' } })
      continue
    }
    if (roll < 0.7) {
      push(r() < 0.5 ? 'step/start' : 'step/end', { turn: 1 + Math.floor(r() * 3), step: 1 + Math.floor(r() * 2) })
      continue
    }
    if (roll < 0.74) {
      push('session/title', { title: r() < 0.3 ? '' : 'Title ' + seq })
      continue
    }
    if (roll < 0.78) {
      push(
        'system/message',
        { turn: 1, step: 1, message: { id: 'sys' + seq, role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' + seq }] } },
        { surfaceOp: 'append' },
      )
      continue
    }
    // replace 事件：own / edit / 宿主改写 / 压缩 / 半合法 source
    const kindRoll = r()
    const kind = kindRoll < 0.28 ? 'own' : kindRoll < 0.46 ? 'own-model-source' : kindRoll < 0.6 ? 'edit' : kindRoll < 0.75 ? 'host' : kindRoll < 0.88 ? 'compaction' : 'weird'
    const prevMax = seq - 1
    let startSeq
    let endSeq
    if (r() < 0.65) {
      startSeq = Math.floor(r() * Math.max(1, seq))
      endSeq = startSeq + Math.floor(r() * Math.max(1, seq - startSeq))
    } else if (seq > 1) {
      startSeq = Math.floor(r() * seq)
      endSeq = Math.floor(r() * seq)
      if (startSeq <= endSeq) [startSeq, endSeq] = [endSeq, startSeq]
    } else {
      startSeq = 0
      endSeq = 0
    }
    if (r() < 0.12) {
      startSeq = seq + 1 + Math.floor(r() * 4)
      endSeq = startSeq + Math.floor(r() * 3)
    }
    let sourceEventSeqs
    if (r() < 0.55) {
      sourceEventSeqs = []
      const k = Math.floor(r() * 4)
      for (let j = 0; j < k; j += 1) {
        if (r() < 0.3 && seq > 2) {
          const a = Math.floor(r() * seq)
          const b = Math.min(seq - 1, a + Math.floor(r() * 3))
          sourceEventSeqs.push([a, b])
        } else sourceEventSeqs.push(Math.floor(r() * Math.max(1, seq + 2)))
      }
    }
    const type = kind === 'compaction' ? 'user/message' : kind === 'weird' ? (r() < 0.5 ? 'developer/message' : 'assistant/message') : 'system/message'
    const messageSource =
      kind === 'own-model-source'
        ? r() < 0.5
          ? { kind: 'model' }
          : {}
        : r() < 0.9
          ? { kind: 'system-prompt' }
          : { kind: 'user' }
    const data = {
      turn: 1 + Math.floor(r() * 3),
      step: 1,
      message: { id: 'mk' + seq, role: 'system', source: messageSource, content: r() < 0.5 ? [] : [{ type: 'text', text: 'mk' }] },
      ...(type === 'system/message'
        ? {
            text:
              kind === 'edit'
                ? '[消息编辑] m' + seq
                : kind === 'own' || kind === 'own-model-source' || kind === 'host' || kind === 'weird'
                  ? r() < 0.8
                    ? '[消息回滚] m' + seq
                    : '[消息删除] m' + seq
                  : 'sys m' + seq,
          }
        : {}),
      ...(kind === 'own' || kind === 'own-model-source' ? { opsMarker: 'message-ops/v1' } : kind === 'edit' ? { opsMarker: 'message-ops/edit/v1' } : {}),
    }
    const event = push(type, data, {
      ...(r() < 0.1 ? { surfaceOp: { op: 'replace', start: startSeq, end: endSeq } } : { surfaceOp: { op: 'replace', startSeq, endSeq } }),
      ...(sourceEventSeqs ? { sourceEventSeqs } : {}),
    })
    if (kind === 'own' || kind === 'own-model-source') ownMarkers.push(event.seq)
    if (ownMarkers.length > 0 && r() < 0.22) {
      const target = ownMarkers[Math.floor(r() * ownMarkers.length)]
      const discard = r() < 0.25
      const restored = Array.from({ length: Math.floor(r() * 3) }, () => Math.floor(r() * Math.max(1, seq)))
      push(
        'system/message',
        {
          turn: 1,
          step: 1,
          message: { id: 'n' + seq, role: 'system', source: { kind: 'system-prompt' }, content: [] },
          text: '[消息恢复] n' + seq,
          opsMarker: 'message-ops/v1',
          restoresSeq: target,
          ...(discard ? { discarded: true } : { restoredSourceSeqs: restored }),
        },
        { surfaceOp: 'append' },
      )
    }
    void prevMax
  }
  return events
}

test('增量派生与全量派生对半合法 marker（message.source 非 system*）逐字段一致', () => {
  const events = [
    {
      type: 'user/message',
      seq: 0,
      time: BASE,
      data: { id: 'u0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
      surfaceOp: 'append',
    },
    {
      type: 'system/message',
      seq: 1,
      time: BASE + 1,
      data: {
        turn: 1,
        step: 1,
        message: { id: 'mk', role: 'system', source: { kind: 'model' }, content: [] },
        text: '[消息回滚] 半合法 marker',
        opsMarker: 'message-ops/v1',
      },
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
      sourceEventSeqs: [0],
    },
  ]
  const full = deriveFromEvents(HEADER, events)
  const empty = deriveFromEvents(HEADER, [])
  let derived = applyDerivedBatch(empty, events, {
    events: [],
    texts: derivedTextsOf(empty) || _internals.derivedTexts.get(empty),
    register: (next, texts) => _internals.derivedTexts.set(next, texts),
  })
  assert.deepEqual(derived.messages, full.messages)
  assert.deepEqual(derived.shadowed, full.shadowed)
  const markerRow = derived.messages.find(m => m.seq === 1)
  assert.equal(markerRow.marker, true)
  assert.equal(markerRow.restoreComplete, false)
  assert.deepEqual(markerRow.pendingTurns, [])
  assert.deepEqual(markerRow.range, { start: 0, end: 0 }, '全量保留 listMessages 的 range 形状')
})

test('非合成窗口 restore 中途失败：补记账 notice 且保留开放 step / advance 重开 step', () => {
  const win = { synthetic: false, turn: 4, step: 2 }
  const mkPlan = replayable => ({
    restoreSeq: 20,
    startSeq: 3,
    endSeq: 9,
    upToSeq: 9,
    turnStep: { turn: 4, step: 2 },
    skipped: 0,
    replayable,
  })
  // 1) 第二条重放被引擎拒绝：第一条已落盘，必须补记账 notice（open step 2）
  {
    const events = []
    let seq = 100
    const session = {
      append(type, data) {
        const content = data && ((data.role === 'user' ? data.content : data.message && data.message.content) || data.content)
        const text = data && (data.text || (content && content[0] && content[0].text))
        if (String(text).includes('q2')) throw new Error('engine rejected q2')
        const event = { type, seq: seq++, time: seq, data, surfaceOp: 'append' }
        events.push(event)
        return event
      },
    }
    const plan = mkPlan([
      { seq: 3, role: 'user', type: 'user/message', text: 'q1', source: { kind: 'user' } },
      { seq: 6, role: 'assistant', type: 'assistant/message', text: 'a1', source: { kind: 'model', provider: 'p', model: 'm' } },
      { seq: 9, role: 'user', type: 'user/message', text: 'q2', source: { kind: 'user' } },
    ])
    const state = { emitted: [] }
    assert.throws(() => applyScriptLive(session, buildRestoreScript({ win, plan }), state), /engine rejected q2/)
    const notices = events.filter(e => e.type === 'system/message' && e.data && e.data.restoresSeq === 20)
    assert.equal(notices.length, 1, '非合成窗口失败路径必须补记账 notice')
    assert.deepEqual(notices[0].data.restoredSourceSeqs, [3, 6])
    assert.equal(notices[0].data.turn, 4)
    assert.equal(notices[0].data.step, 2)
    assert.equal(state.accountingWritten, true)
  }
  // 2) advance 的 step/start 被拒：重开 step 后记账（不重放已落盘副本）
  {
    const events = []
    let seq = 100
    let stepStarts = 0
    const session = {
      append(type, data) {
        if (type === 'step/start' && ++stepStarts === 1) throw new Error('reject step/start')
        const event = { type, seq: seq++, time: seq, data, surfaceOp: 'append' }
        events.push(event)
        return event
      },
    }
    const plan = mkPlan([
      { seq: 6, role: 'assistant', type: 'assistant/message', text: 'a1', source: { kind: 'model', provider: 'p', model: 'm' } },
      { seq: 7, role: 'assistant', type: 'assistant/message', text: 'a2', source: { kind: 'model', provider: 'p', model: 'm' } },
    ])
    const state = { emitted: [] }
    assert.throws(() => applyScriptLive(session, buildRestoreScript({ win, plan }), state), /reject step\/start/)
    const notices = events.filter(e => e.type === 'system/message' && e.data && e.data.restoresSeq === 20)
    assert.equal(notices.length, 1, 'advance 失败后重开 step 并补记账')
    assert.deepEqual(notices[0].data.restoredSourceSeqs, [6])
    assert.equal(notices[0].data.turn, 4)
    assert.equal(notices[0].data.step, 3)
    assert.equal(state.accountingWritten, true)
  }
})

test('readSessionPrefix：帧数恰好等于 maxFrames 且全文件已读完时 truncated=false', () => {
  const dir = makeTempDir('iso-cf19-')
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const frame = text => zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  const ev = seq => ({ type: 'user/message', seq, time: seq, data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q' + seq }] } })
  const twoFrames = Buffer.concat([frame(JSON.stringify(HEADER) + '\n'), frame(JSON.stringify(ev(0)) + '\n')])
  fs.writeFileSync(file, twoFrames)
  const exact = sf.readSessionPrefix(file, { maxFrames: 2 })
  assert.equal(exact.framesRead, 2)
  assert.equal(exact.truncated, false, '共有 2 帧且已全读不是越界')
  const capped = sf.readSessionPrefix(file, { maxFrames: 1 })
  assert.equal(capped.framesRead, 1)
  assert.equal(capped.truncated, true, '还有未读帧时才是截断')
  const threeFrames = Buffer.concat([twoFrames, frame(JSON.stringify(ev(1)) + '\n')])
  fs.writeFileSync(file, threeFrames)
  assert.equal(sf.readSessionPrefix(file, { maxFrames: 2 }).truncated, true, '总帧数大于 maxFrames 必须报告截断')
})

test('固定种子随机流对拍：派生/进度/规划/索引/尾窗一致（120 组）', async () => {
  for (let seed = 1; seed <= 120; seed += 1) {
    const events = generateStream(seed, 8 + (seed % 28))
    const full = rejectOf(() => deriveFromEvents(HEADER, events))
    if (!full.ok) continue
    // 1) 全量 vs 随机分批增量（从空派生开始）
    const r = mulberry32(seed * 7)
    const chunks = []
    for (let p = 0; p < events.length; ) {
      const k = 1 + Math.floor(r() * Math.min(6, events.length - p))
      chunks.push(events.slice(p, p + k))
      p += k
    }
    const inc = rejectOf(() => {
      let derived = deriveFromEvents(HEADER, [])
      let pre = []
      for (const chunk of chunks) {
        derived = applyDerivedBatch(derived, chunk, {
          events: pre,
          texts: derivedTextsOf(derived) || _internals.derivedTexts.get(derived),
          register: (next, texts) => _internals.derivedTexts.set(next, texts),
        })
        pre = pre.concat(chunk)
      }
      return derived
    })
    if (!inc.ok) {
      // 批次里出现宿主 replace 等无法证明等价的事件时必须 fail-closed 退回全量。
      assert.equal(inc.name, 'NotIncrementalError', `seed ${seed} 增量派生不得抛未预期错误: ${inc.message}`)
      continue
    }
    assert.deepEqual(inc.value.messages, full.value.messages, `seed ${seed} 行不一致`)
    assert.deepEqual([...inc.value.shadowed].sort((a, b) => a - b), [...full.value.shadowed].sort((a, b) => a - b))
    assert.deepEqual(inc.value.turnEndSeq, full.value.turnEndSeq)
    assert.equal(inc.value.sessionTitle, full.value.sessionTitle)

    // 2) restoreProgress vs restoreProgressFromIndex / pendingRestoreTurns
    const restoreIndex = rejectOf(() => core.buildRestoreIndex(events))
    if (!restoreIndex.ok) continue
    for (const e of events) {
      if (!e || e.type !== 'system/message') continue
      const a = rejectOf(() => core.restoreProgress(events, e.seq))
      const b = rejectOf(() => core.restoreProgressFromIndex(restoreIndex.value, e.seq))
      assert.ok(sameErr(a, b), `seed ${seed} seq ${e.seq} 错误语义不一致`)
      if (!a.ok) continue
      assert.deepEqual(a.value, b.value, `seed ${seed} seq ${e.seq} 恢复进度不一致`)
      if (!a.value) continue
      const pa = core.pendingRestoreTurns(events, e.seq, a.value)
      const pb = core.pendingRestoreTurnsFromIndex(restoreIndex.value, e.seq, b.value)
      assert.deepEqual(pa, pb, `seed ${seed} seq ${e.seq} pendingTurns 不一致`)
      // planRestore 与进度同源（排除已恢复项）
      const planned = rejectOf(() => {
        const plan = core.planRestore(events, e.seq, undefined, a.value.restoredSeqs)
        return { replayable: plan.replayable.map(i => i.seq), skipped: plan.skipped, upToSeq: plan.upToSeq }
      })
      if (planned.ok) {
        assert.deepEqual(planned.value.replayable, a.value.pendingSeqs, `seed ${seed} seq ${e.seq} planRestore 与进度不一致`)
      }
    }

    // 3) 写规划索引：全量 vs index
    const win = rejectOf(() => core.planNoticeWindow(events))
    if (win.ok) {
      const entry = lic.buildEntry({ stat: STAT, header: HEADER, events, window: win.value })
      if (entry) {
        assert.deepEqual(lic.planNoticeWindowFromIndex(entry.window), win.value, `seed ${seed} 窗口终态不一致`)
        for (let seq = -1; seq <= events.length + 1; seq += 1) {
          const a = rejectOf(() => core.planRevertFromEvents(events, seq))
          const b = rejectOf(() => lic.planRevertFromIndex(entry, seq))
          assert.ok(sameErr(a, b), `seed ${seed} seq ${seq} planRevert 错误不一致: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`)
          if (a.ok) assert.deepEqual(b.value, a.value, `seed ${seed} seq ${seq} planRevert 不一致`)
          const c = rejectOf(() => core.planDeleteFromEvents(events, seq))
          const d = rejectOf(() => lic.planDeleteFromIndex(entry, seq))
          assert.ok(sameErr(c, d), `seed ${seed} seq ${seq} planDelete 错误不一致: ${JSON.stringify(c)} vs ${JSON.stringify(d)}`)
          if (c.ok) assert.deepEqual(d.value, c.value, `seed ${seed} seq ${seq} planDelete 不一致`)
        }
      }
    }

    // 4) 多帧 session-file 回环 + 尾窗（固定小窗口，验证完整/后缀语义）
    if (seed % 6 === 0) {
      const dir = makeTempDir('iso-cf19-')
      const file = path.join(dir, 'session.v4.jsonl.zstd')
      const frame = text => zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
      const frames = [frame(JSON.stringify(HEADER) + '\n')]
      for (let p = 0; p < events.length; p += 4) {
        frames.push(frame(events.slice(p, p + 4).map(e => JSON.stringify(e)).join('\n') + '\n'))
      }
      const fullBuf = Buffer.concat(frames)
      fs.writeFileSync(file, fullBuf)
      const sync = sf.readSessionFile(file)
      assert.deepEqual(sync.events, events, `seed ${seed} 多帧回环不一致`)
      const asy = await sf.readSessionFileAsync(file, { framesPerYield: 1 })
      assert.deepEqual(asy.events, events, `seed ${seed} 异步多帧回环不一致`)
      const pre = sf.readSessionPrefix(file, { maxFrames: frames.length + 2, initialBytes: 1 })
      assert.deepEqual(pre.events, events, `seed ${seed} 前缀全读不一致`)
      for (const opts of [
        { minWindowBytes: 4, targetWindowBytes: 4, maxWindowBytes: Math.max(4, fullBuf.length), minMessages: 0 },
        { minWindowBytes: 4, targetWindowBytes: 8, maxWindowBytes: 4, minMessages: 0 },
        { minWindowBytes: fullBuf.length, targetWindowBytes: fullBuf.length, maxWindowBytes: fullBuf.length, minMessages: 0 },
      ]) {
        const tail = await sf.readSessionTail(file, opts)
        if (tail.unavailable) continue
        if (tail.complete) {
          assert.deepEqual(tail.events, events, `seed ${seed} 完整尾窗不一致`)
        } else if (tail.events.length > 0) {
          assert.deepEqual(tail.events, events.slice(events.length - tail.events.length), `seed ${seed} 尾窗必须是全量后缀`)
        }
      }
    }
  }
})

test('ops-write：恢复/回撤脚本物化与随机批次追加一致（固定种子 40 组）', () => {
  // 顺序提交/恢复脚本物化后与全量重读的恢复进度一致（仅验证纯逻辑，不碰真实宿主）。
  for (let seed = 1; seed <= 40; seed += 1) {
    const r = mulberry32(seed * 13)
    const events = [
      { type: 'system/message', seq: 0, time: BASE, data: { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, surfaceOp: 'append' },
    ]
    let seq = 1
    for (let turn = 1; turn <= 3; turn += 1) {
      events.push({ type: 'user/message', seq: seq++, time: BASE + seq, data: { id: 'u' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q' + turn }] }, surfaceOp: 'append' })
      events.push({
        type: 'assistant/message',
        seq: seq++,
        time: BASE + seq,
        data: { turn, step: 1, message: { id: 'a' + turn, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: r() < 0.2 ? '' : 'a' + turn }] } },
        surfaceOp: 'append',
      })
    }
    const target = 1 + Math.floor(r() * 2)
    const plan = core.planRevertFromEvents(events, target)
    const win = core.planNoticeWindow(events)
    const script = buildCommitScript({ mode: r() < 0.3 ? 'delete' : 'revert', seq: target, win, plan })
    const mat = materializeDisk(script, { startSeq: seq, baseTime: BASE + 1000 })
    const after = events.concat(mat.batch)
    const markerSeq = mat.markerSeq
    const progress = core.restoreProgress(after, markerSeq)
    assert.ok(progress, `seed ${seed} marker 应有恢复进度`)
    const planRestore = core.planRestore(after, markerSeq, undefined, progress.restoredSeqs)
    assert.deepEqual(planRestore.replayable.map(i => i.seq), progress.pendingSeqs, `seed ${seed} restore 计划与进度一致`)
    // 恢复脚本物化后再读进度：complete=true 且无 pending
    const rwin = core.planNoticeWindow(after)
    const rscript = buildRestoreScript({ win: rwin, plan: { ...planRestore, turnStep: { turn: rwin.turn, step: rwin.step } } })
    const rmat = materializeDisk(rscript, { startSeq: core.nextSeqFrom(after), baseTime: BASE + 5000 })
    const restored = after.concat(rmat.batch)
    const done = core.restoreProgress(restored, markerSeq)
    assert.equal(done.complete, true, `seed ${seed} 恢复完成后应 complete`)
    assert.deepEqual(done.pendingSeqs, [])
  }
})
