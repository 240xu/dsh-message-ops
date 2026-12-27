/**
 * 0.80.5 服务端 §5 对齐：fold 全事件预算的正向/反向混合恰好 4,000,000 边界。
 * 拆分自 server-align-0805.test.js，便于 node --test 按文件并行。
 * 隔离目录固定使用 /tmp/iso-srv5-*，不触碰真实宿主/profile/会话。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const HOME = makeTempDir('iso-srv5-align-')
process.env.DSH_HOME = HOME
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }))

const sf = await import('../src/session-file.js')
const core = await import('../src/ops-core.js')
const indexModule = await import('../src/log-index-cache.js')

const BASE = 1796000000000
const HEADER = id => ({ type: 'session', version: 4, id, createdAt: BASE, cwd: '/tmp/iso-srv5', delegationDepth: 0 })
const member = seq => ({
  type: 'user/message',
  seq,
  time: BASE + seq,
  data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'm' + seq }] },
  surfaceOp: 'append',
})
const marker = (seq, startSeq, endSeq, opts = {}) => ({
  type: 'system/message',
  seq,
  time: BASE + seq,
  data: {
    turn: 2,
    step: 1,
    message: { id: 'm' + seq, role: 'system', source: { kind: 'system' }, content: [] },
    text: opts.text ?? '[消息回滚] srv5',
    opsMarker: opts.opsMarker ?? 'message-ops/v1',
  },
  surfaceOp: { op: 'replace', startSeq, endSeq },
  ...(opts.sourceEventSeqs !== undefined ? { sourceEventSeqs: opts.sourceEventSeqs } : {}),
})
const baseEvents = () => [
  { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
  member(2),
  member(3),
  member(4),
  { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
]
// 3 条正向大区间（各 1,000,000 宽）+ 1 条反向 pair（1,000,000 宽）：合计 4,000,000（恰好不超）。
const nearEvents = () => [
  ...baseEvents(),
  marker(6, 3_000_000, 3_999_999),
  marker(7, 5_000_000, 5_999_999),
  marker(8, 7_000_000, 7_999_999),
  marker(9, 9_000_000, 2, { sourceEventSeqs: [[9_000_000, 9_999_999]] }),
]
const writeLog = (id, events) => {
  const dir = path.join(HOME, 'sessions', 'proj-srv5', id)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, sf.encodeSessionFile(HEADER(id), events))
  return logPath
}

test('混合正向大区间 + 反向 pair：恰好 4,000,000 通过（hidden/fold/索引）', async () => {
  const near = nearEvents()
  assert.equal(sf.computeShadowAttribution(near).expansionUsed, 4_000_000, 'hidden 累计 4,000,000')
  assert.equal(core.foldSurfaceNodes(near).expansionUsed, 4_000_000, 'fold 累计 4,000,000')
  const id = 'session-9b9b0002-1111-4222-8333-000000000002'
  const nearLog = writeLog(id, near)
  const nearEntry = indexModule.buildEntry({ stat: fs.statSync(nearLog), header: HEADER(id), events: near })
  assert.ok(nearEntry, '恰好 4,000,000 可建索引')
  assert.equal(nearEntry.expansionUsed, 4_000_000)
})
