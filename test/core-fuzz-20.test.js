/**
 * 0.80.20 核心 fuzz 对拍回归（固定种子、复现最小）。
 *
 * 1) log-index-cache 窗口状态机与生产 `planNoticeWindow` 对畸形 `data` 值
 *    （0 / false / '' 等 falsy 非对象）分歧：缓存用 `data && data.turn` 取出 0，
 *    生产用 `data?.turn` 得到 null（合成窗口）。buildEntry 的 sameWindow 放行后，
 *    索引规划 `planNoticeWindowFromIndex` 误抛 409「session is between steps」，
 *    全量读却能正常规划/写入。
 * 2) 固定种子多步命令序列（revert/delete/edit/restore/宿主追写/半合法 marker）
 *    全量 vs 增量派生、restoreProgress vs 索引版、索引规划 vs 全量规划逐字段一致。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { makeTempDir } from './_tmp.js'

process.env.DSH_HOME = makeTempDir('iso-cf20-')

const core = await import('../src/ops-core.js')
const lic = await import('../src/log-index-cache.js')
const { _internals } = await import('../src/index.js')
const deriveFromEvents = _internals.deriveFromEvents
const incmod = await import('../src/derived-incremental.js')
const { buildCommitScript, buildRestoreScript, materializeDisk } = await import('../src/ops-write.js')

const HEADER = {
  type: 'session',
  version: 4,
  id: 'session-f0f0f0f0-1111-4222-8333-444444444444',
  createdAt: 1234,
  cwd: '/tmp/fuzz-cf20',
  delegationDepth: 0,
  isSeeded: false,
}
const STAT = { dev: 1, ino: 1, size: 1024, mtimeMs: 1 }
const BASE = 1790000000000
const MODEL = { kind: 'model', provider: 'p', model: 'm' }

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

test('log-index 窗口：turn/start 的 data 为 falsy 非对象（0/false/空串）时规划与全量一致', () => {
  for (const falsy of [0, false, '']) {
    const events = [
      { type: 'other', seq: 0, time: BASE, data: { turn: 1, step: 1 } },
      { type: 'turn/start', seq: 1, time: BASE + 1, data: falsy },
      { type: 'user/message', seq: 2, time: BASE + 2, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }, surfaceOp: 'append' },
      { type: 'assistant/message', seq: 3, time: BASE + 3, data: { turn: 2, step: 1, message: { id: 'a', role: 'assistant', source: MODEL, content: [{ type: 'text', text: 'ok' }] } }, surfaceOp: 'append' },
      { type: 'step/end', seq: 4, time: BASE + 4, data: { turn: 2, step: 2 } },
    ]
    const win = core.planNoticeWindow(events)
    assert.deepEqual(win, { synthetic: true, turn: 3, step: 1 }, '全量窗口把非对象 data 的 turn/start 当作空 turn')
    const entry = lic.buildEntry({ stat: STAT, header: HEADER, events, window: win })
    assert.ok(entry, `data=${JSON.stringify(falsy)} 时索引应可建立`)
    assert.deepEqual(lic.planNoticeWindowFromIndex(entry.window), win, `data=${JSON.stringify(falsy)} 窗口终态必须与全量一致`)
    for (const seq of [-1, 0, 2, 3, 4, 5]) {
      const a = rejectOf(() => core.planRevertFromEvents(events, seq))
      const b = rejectOf(() => lic.planFromIndex(entry, 'revert', seq))
      assert.ok(sameErr(a, b), `data=${JSON.stringify(falsy)} seq ${seq} 错误语义不一致: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`)
      if (a.ok) assert.deepEqual(b.value, { win, plan: a.value })
    }
  }
})

test('固定种子多步命令序列：增量派生/索引规划/恢复进度与全量逐字段一致（30 组）', () => {
  for (let seed = 1; seed <= 30; seed += 1) {
    const r = mulberry32(seed * 7919)
    const events = []
    let seq = 0
    const push = event => {
      events.push({ ...event, seq: seq++, time: BASE + seq })
      return events[events.length - 1]
    }
    push({ type: 'system/message', data: { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, surfaceOp: 'append' })
    for (let t = 1; t <= 3; t += 1) {
      push({ type: 'turn/start', data: { turn: t } })
      push({ type: 'step/start', data: { turn: t, step: 1 } })
      push({ type: 'user/message', data: { id: 'u' + t, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q' + t }] }, surfaceOp: 'append' })
      push({ type: 'assistant/message', data: { turn: t, step: 1, message: { id: 'a' + t, role: 'assistant', source: MODEL, content: [{ type: 'text', text: 'a' + t }] } }, surfaceOp: 'append' })
      push({ type: 'step/end', data: { turn: t, step: 1 } })
      push({ type: 'turn/end', data: { turn: t, reason: { kind: 'completed' } } })
    }
    let derived = deriveFromEvents(HEADER, events)
    let primed = false
    for (let step = 0; step < 10; step += 1) {
      let batch = null
      const roll = r()
      if (roll < 0.4) {
        const target = Math.floor(r() * events.length)
        const mode = r() < 0.35 ? 'delete' : r() < 0.55 ? 'edit' : 'revert'
        const winR = rejectOf(() => core.planNoticeWindow(events))
        const planR = rejectOf(() => (mode === 'delete' ? core.planDeleteFromEvents(events, target) : core.planRevertFromEvents(events, target)))
        if (!winR.ok || !planR.ok) continue
        batch = materializeDisk(buildCommitScript({ mode, seq: target, win: winR.value, plan: planR.value }), { startSeq: seq, baseTime: BASE + seed * 1e6 + step * 1000 }).batch
      } else if (roll < 0.65) {
        const markers = events.filter(e => core.isOwnMarkerEvent(e))
        if (markers.length === 0) continue
        const mk = markers[Math.floor(r() * markers.length)]
        const prog = rejectOf(() => core.restoreProgress(events, mk.seq))
        const winR = rejectOf(() => core.planNoticeWindow(events))
        if (!prog.ok || !prog.value || !winR.ok) continue
        const discard = r() < 0.15
        const planR = rejectOf(() => core.planRestore(events, mk.seq, undefined, prog.value.restoredSeqs))
        if (!planR.ok) continue
        batch = materializeDisk(
          buildRestoreScript({ win: winR.value, plan: { ...planR.value, turnStep: { turn: winR.value.turn, step: winR.value.step }, discard } }),
          { startSeq: seq, baseTime: BASE + seed * 1e6 + step * 1000 },
        ).batch
      } else {
        const turn = 100 + seed * 20 + step
        const k = 1 + Math.floor(r() * 2)
        batch = []
        for (let j = 0; j < k; j += 1) {
          const s = seq + j
          batch.push(
            r() < 0.5
              ? { type: 'user/message', seq: s, time: BASE + s, data: { id: 'hu' + s, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'h' + s }] }, surfaceOp: 'append' }
              : { type: 'assistant/message', seq: s, time: BASE + s, data: { turn, step: 1, message: { id: 'ha' + s, role: 'assistant', source: MODEL, content: [{ type: 'text', text: 'ha' + s }] } }, surfaceOp: 'append' },
          )
        }
        seq += k
      }
      if (!batch || batch.length === 0) continue
      seq = core.nextSeqFrom(events.concat(batch))
      let next = null
      try {
        const args = { texts: incmod.derivedTextsOf(derived) || _internals.derivedTexts.get(derived), register: () => {} }
        if (!primed) args.events = events
        next = incmod.applyDerivedBatch(derived, batch, args)
        primed = true
      } catch (error) {
        assert.equal(error.name, 'NotIncrementalError', `seed ${seed} step ${step} 未预期错误: ${error.message}`)
        next = null
        primed = false
      }
      const newEvents = events.concat(batch)
      const full = deriveFromEvents(HEADER, newEvents)
      if (next) {
        assert.deepEqual(next.messages, full.messages, `seed ${seed} step ${step} 消息行不一致`)
        assert.deepEqual([...next.shadowed].sort((a, b) => a - b), [...full.shadowed].sort((a, b) => a - b))
        derived = next
      } else {
        derived = full
      }
      events.splice(0, events.length, ...newEvents)
      const win = rejectOf(() => core.planNoticeWindow(events))
      if (!win.ok) continue
      const entry = lic.buildEntry({ stat: STAT, header: HEADER, events, window: win.value })
      if (!entry) continue
      assert.deepEqual(lic.planNoticeWindowFromIndex(entry.window), win.value, `seed ${seed} step ${step} 窗口不一致`)
      for (const target of [-1, events.length - 1, events.length, ...events.map(e => e.seq)]) {
        const a = rejectOf(() => core.planRevertFromEvents(events, target))
        const b = rejectOf(() => lic.planRevertFromIndex(entry, target))
        assert.ok(sameErr(a, b), `seed ${seed} step ${step} seq ${target} revert 错误不一致`)
        if (a.ok) assert.deepEqual(b.value, a.value, `seed ${seed} step ${step} seq ${target} revert 不一致`)
        const c = rejectOf(() => core.planDeleteFromEvents(events, target))
        const d = rejectOf(() => lic.planDeleteFromIndex(entry, target))
        assert.ok(sameErr(c, d), `seed ${seed} step ${step} seq ${target} delete 错误不一致`)
        if (c.ok) assert.deepEqual(d.value, c.value, `seed ${seed} step ${step} seq ${target} delete 不一致`)
        const p = rejectOf(() => core.restoreProgress(events, target))
        const q = rejectOf(() => core.restoreProgressFromIndex(core.buildRestoreIndex(events), target))
        assert.ok(sameErr(p, q) && (p.ok ? isDeepStrictEqual(p.value, q.value) : true), `seed ${seed} step ${step} seq ${target} 进度不一致`)
      }
    }
  }
})
