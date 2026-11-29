/**
 * 0.39.5：闭合失败必须上报（srv-audit D2）。
 *
 * 旧行为：postamble 被引擎拒绝 → 吞掉 → state.closed 恒 true → runLiveScript
 * 无条件推进宿主 turn 游标 → HTTP 200。日志停在「turn 开、无闭合」，宿主下一次
 * 真实轮次后关系闸拒绝整份日志（`turn/start does not open the expected turn`）。
 *
 * 新行为：记账 closeFailures → 不推进游标 → 响应带 partial/warning。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyScriptLive, buildCommitScript } from '../src/ops-write.js'

const { _internals } = await import('../src/index.js')

const WIN = { synthetic: true, turn: 7, step: 1, reason: 'completed' }
const SID = 'session-bbbb2222-3333-4444-8555-666677778888'

function script() {
  return buildCommitScript({
    mode: 'revert',
    seq: 3,
    win: WIN,
    plan: { startSeq: 3, endSeq: 3, shadowedSeqs: [3], replayable: [], skipped: [] },
  })
}

/** 引擎：指定事件类型被拒，其余正常入账。 */
function engine(rejectKind) {
  const attempts = []
  const events = []
  return {
    id: SID,
    attempts,
    events,
    append(type, data) {
      attempts.push(type)
      if (type === rejectKind) throw new Error('engine rejected ' + type)
      const event = { type, seq: events.length, data }
      events.push(event)
      return event
    },
    flush: async () => {},
  }
}

test('postamble 被拒：state.closed=false 且 closeFailures 点名事件（不得谎报闭合）', () => {
  const s = engine('turn/end')
  const state = { emitted: [] }
  applyScriptLive(s, script(), state)
  assert.equal(state.closed, false, 'turn/end 被拒 → 窗口未闭合')
  assert.deepEqual(state.closeFailures.map(f => f.kind), ['turn/end'])
  assert.equal(s.attempts.filter(t => t === 'turn/end').length, 1, '只尝试一次，不重试')
})

test('runLiveScript：闭合失败时不推进宿主游标，且返回 partial/warning', async () => {
  const s = engine('turn/end')
  const agent = { status: 'idle', phase: { kind: 'idle', lastTurn: 6 }, setPhase(n) { this.phase = n; this.__set = n } }
  const agents = { get: id => (id === SID ? agent : undefined) }
  const targetCtx = {
    get: () => undefined,
    inject: (deps, fn) => fn({ agents }),
    on: () => () => {},
  }
  _internals.captureServices(targetCtx) // 真机形态：服务只经 inject 可见
  const out = await _internals.runLiveScript(targetCtx, s, SID, WIN, script(), {})
  assert.equal(out.partial, true, '必须标记 partial')
  assert.match(String(out.warning), /left open/, 'warning 必须说明窗口没闭合')
  assert.equal(out.aligned, false, '游标不得推进')
  assert.equal(agent.__set, undefined, 'agent setPhase 必须未被调用（lastTurn 保持 6）')
})

test('正常闭合：不返回 partial，且游标推进（对照）', async () => {
  const s = engine('__none__')
  const agent = { status: 'idle', phase: { kind: 'idle', lastTurn: 6 }, setPhase(n) { this.__set = n } }
  const agents = { get: id => (id === SID ? agent : undefined) }
  const targetCtx = { get: () => undefined, inject: (deps, fn) => fn({ agents }), on: () => () => {} }
  _internals.captureServices(targetCtx)
  const out = await _internals.runLiveScript(targetCtx, s, SID, WIN, script(), {})
  assert.equal(out.partial, undefined, '正常路径不得带 partial')
  assert.equal(out.aligned, true, '正常路径必须推进游标')
  assert.deepEqual(agent.__set, { kind: 'idle', lastTurn: 7 }, 'lastTurn 必须推进到合成 turn')
})
