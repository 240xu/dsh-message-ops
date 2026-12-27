/**
 * 0.68.0 · 会话谱系索引与子代理级联选择。
 *
 * 规则（与宿主语义对齐）：
 *   · `origin === 'subagent'` 的后代默认随父一起删；
 *   · 只有 `parentSession`、没有 `origin` 的是 fork —— 独立会话，**不连带**，只点名；
 *   · 深先顺序（先孙后子）；防环；深度上限。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { encodeSessionFile } = await import('../src/session-file.js')
const { buildLineageIndex, subagentDescendantsOf } = await import('../src/session-cascade.js')

const HOME = makeTempDir('mops-cascade-')
const ROOT = path.join(HOME, 'sessions')

/** 写一个只有 header 的最小会话日志。 */
function seed(slug, id, header = {}) {
  const dir = path.join(ROOT, slug, id)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(
    file,
    encodeSessionFile(
      { type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/cascade', isSeeded: false, delegationDepth: 0, ...header },
      [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }],
    ),
  )
  return dir
}

const P = 'session-aaaaaaaa-0000-4000-8000-000000000001'
const C1 = 'session-aaaaaaaa-0000-4000-8000-000000000002'
const C2 = 'session-aaaaaaaa-0000-4000-8000-000000000003'
const GC = 'session-aaaaaaaa-0000-4000-8000-000000000004'
const F1 = 'session-aaaaaaaa-0000-4000-8000-000000000005'
const OTHER = 'session-aaaaaaaa-0000-4000-8000-000000000006'

seed('proj', P, {})
seed('proj', C1, { parentSession: P, origin: 'subagent', delegationDepth: 1 })
seed('proj', C2, { parentSession: P, origin: 'subagent', delegationDepth: 1 })
seed('proj', GC, { parentSession: C1, origin: 'subagent', delegationDepth: 2 })
seed('proj', F1, { parentSession: P }) // fork：有 parentSession、无 origin
seed('proj', OTHER, {})

test('buildLineageIndex：只读 header 就能建出 parent → children（不解压正文）', () => {
  const index = buildLineageIndex({ root: ROOT })
  assert.equal(index.scanned, 6)
  assert.equal(index.failed, 0)
  assert.deepEqual(
    (index.childrenOf.get(P) || []).slice().sort(),
    [C1, C2, F1].sort(),
    '父的后代（含 fork）都要进索引',
  )
  assert.deepEqual(index.childrenOf.get(C1), [GC], '孙会话挂在子会话下')
  assert.equal(index.byId.get(C1).origin, 'subagent')
  assert.equal(index.byId.get(F1).origin, null, 'fork 没有 origin')
})

test('subagentDescendantsOf：默认只带 subagent 后代，fork 单独点名，深先顺序', () => {
  const index = buildLineageIndex({ root: ROOT })
  const { descendants, forks, truncated } = subagentDescendantsOf(index, P)
  assert.deepEqual(descendants, [GC, C1, C2].sort((a, b) => descendants.indexOf(a) - descendants.indexOf(b)))
  assert.equal(descendants.length, 3)
  assert.deepEqual(forks, [F1], 'fork 不连带，但必须点名')
  assert.equal(truncated, false)
  // 深先：GC（孙）必须排在 C1（其父）之前
  assert.ok(descendants.indexOf(GC) < descendants.indexOf(C1), '深先：先删叶子')
})

test('subagentDescendantsOf：includeFork 显式打开时连带 fork', () => {
  const index = buildLineageIndex({ root: ROOT })
  const { descendants, forks } = subagentDescendantsOf(index, P, { includeFork: true })
  assert.ok(descendants.includes(F1))
  assert.deepEqual(forks, [])
})

test('buildLineageIndex：防环（自引用 / 互相引用不会无限递归）', () => {
  const A = 'session-bbbbbbbb-0000-4000-8000-000000000001'
  const B = 'session-bbbbbbbb-0000-4000-8000-000000000002'
  seed('loop', A, { parentSession: B, origin: 'subagent' })
  seed('loop', B, { parentSession: A, origin: 'subagent' })
  const index = buildLineageIndex({ root: ROOT })
  const out = subagentDescendantsOf(index, A)
  assert.ok(out.descendants.length <= 2, '环必须被 seen 集合截断')
})

test('buildLineageIndex：目录不存在时返回空索引（不抛）', () => {
  const index = buildLineageIndex({ root: path.join(HOME, 'nope') })
  assert.equal(index.scanned, 0)
  assert.equal(index.byId.size, 0)
  assert.deepEqual(subagentDescendantsOf(index, P).descendants, [])
})
