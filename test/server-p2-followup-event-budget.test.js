/**
 * 0.80.2 服务端 P2-2：反向 sourceEventSeqs 展开受单事件预算限制。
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

test('P2-2 反向 sourceEventSeqs 展开受单事件预算限制', () => {
  const marker = replaceMarker(2_000_010, 9, 2, {
    opsMarker: 'message-ops/edit/v1',
    text: '[消息编辑] 膨胀',
    // 600001 + 600002 = 1,200,003 项 > 单事件上限（与 MAX_SPAN 对齐：1,000,001）
    sourceEventSeqs: [[0, 600_000], [700_000, 1_300_001]],
  })
  assertBudgetError(() => computeShadowAttribution([marker]), 'computeShadowAttribution 单事件预算')
  assertBudgetError(() => computeEditShadowed([marker]), 'computeEditShadowed 单事件预算')
  assertBudgetError(() => computeShadowed([marker]), 'computeShadowed 单事件预算')
})
