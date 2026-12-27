/**
 * 0.80.2 服务端 P2-2：全事件累计展开预算。
 * 拆分自 server-p2-followup.test.js，便于 node --test 按文件并行。
 * 隔离目录固定使用 /tmp/iso-srvp2-*，不触碰真实宿主/profile/会话。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const HOME = makeTempDir('iso-srvp2-')
process.env.DSH_HOME = HOME
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))

const sessionFile = await import('../src/session-file.js')
const { computeShadowed, computeEditShadowed, computeShadowAttribution } = sessionFile
const { OpsError } = await import('../src/ops-core.js')

const BASE = 1795000000000

const replaceMarker = (seq, startSeq, endSeq, opts = {}) => ({
  type: 'system/message',
  seq,
  time: BASE + seq,
  data: {
    turn: 2,
    step: 1,
    message: { id: 'm' + seq, role: 'system', source: { kind: 'system' }, content: [] },
    opsMarker: opts.opsMarker ?? 'message-ops/v1',
    text: opts.text ?? '[消息回滚] 测试',
  },
  surfaceOp: { op: 'replace', startSeq, endSeq },
  ...(opts.sourceEventSeqs !== undefined ? { sourceEventSeqs: opts.sourceEventSeqs } : {}),
})

const assertBudgetError = (fn, label) => {
  assert.throws(
    fn,
    err =>
      err instanceof OpsError &&
      (err.status === 409 || err.status === 404) &&
      /expansion budget/i.test(err.message),
    `${label} 必须抛 OpsError(409/404) 且说明 expansion budget`,
  )
}

test('P2-2 全事件累计展开预算：大量正向 MAX_SPAN marker 抛错', () => {
  const markers = []
  for (let i = 0; i < 5; i += 1) {
    // 每条宽度 1,000,001（end-start=MAX_SPAN，单条合法），累计 5,000,005 > 全事件上限。
    markers.push(
      replaceMarker(3_000_000 + i, 1, 1_000_001, {
        opsMarker: 'message-ops/edit/v1',
        text: '[消息编辑] 超大 ' + i,
      }),
    )
  }
  assertBudgetError(() => computeShadowAttribution(markers), 'computeShadowAttribution 总预算')
  assertBudgetError(() => computeEditShadowed(markers), 'computeEditShadowed 总预算')
  assertBudgetError(() => computeShadowed(markers), 'computeShadowed 总预算')
})
