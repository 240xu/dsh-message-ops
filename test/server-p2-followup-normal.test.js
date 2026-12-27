/**
 * 0.80.2 服务端 P2-2：正常合法事件行为不变（预算边界不误伤）。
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
const { computeEditShadowed, computeShadowAttribution } = sessionFile

const BASE = 1795000000000
const sorted = set => [...set].sort((a, b) => a - b)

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

test('P2-2 正常合法事件行为不变：单条 MAX_SPAN 正向区间照常展开；重复 pair 不误触预算', () => {
  const maxSpan = replaceMarker(2_000_002, 1, 1_000_001, {
    opsMarker: 'message-ops/edit/v1',
    text: '[消息编辑] 合法跨度',
  })
  assert.equal(computeShadowAttribution([maxSpan]).editShadowed.size, 1_000_001)
  assert.equal(computeEditShadowed([maxSpan]).size, 1_000_001)

  const repeated = replaceMarker(30, 9, 2, {
    opsMarker: 'message-ops/edit/v1',
    text: '[消息编辑] 重复 pair',
    sourceEventSeqs: Array.from({ length: 5000 }, () => [5, 6]),
  })
  assert.deepEqual(sorted(computeEditShadowed([repeated])), [5, 6])
  assert.deepEqual(sorted(computeShadowAttribution([repeated]).editShadowed), [5, 6])
})
