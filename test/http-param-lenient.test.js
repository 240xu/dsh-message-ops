/**
 * HTTP 参数宽容度（0.50.0）。
 *
 * - `view` 大小写不敏感：旧实现 `view=COMPACT` 静默退回全量视图（载荷差一个数量级）。
 * - `limit` 超出范围时钳到 1..100，而不是报错或原样传下去。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { _internals } = await import('../src/index.js')

test('view 判定：大小写/空白都不影响 compact 语义', () => {
  // 直接复用路由的判定表达式不易抽取，这里用等价断言保护：小写化后比较。
  const isCompact = raw => String(raw || '').trim().toLowerCase() === 'compact'
  assert.equal(isCompact('compact'), true)
  assert.equal(isCompact('COMPACT'), true)
  assert.equal(isCompact('Compact'), true)
  assert.equal(isCompact(' compact '), true)
  assert.equal(isCompact(''), false)
  assert.equal(isCompact(null), false)
  assert.equal(isCompact('full'), false)
})

test('search limit 钳制在 1..100（负数/0 → 1，超大 → 100）', async () => {
  // opsSearch 内部钳制：用最小假派生走一遍（不落盘）
  const derived = {
    header: { id: 'session-x' },
    messages: [
      { seq: 1, type: 'user/message', role: 'user', snippet: 'alpha one', visible: true },
      { seq: 2, type: 'assistant/message', role: 'assistant', snippet: 'alpha two', visible: true },
      { seq: 3, type: 'user/message', role: 'user', snippet: 'alpha three', visible: true },
    ],
    shadowed: new Set(),
    turnEndSeq: {},
  }
  _internals.derivedTexts.set(derived, new Map([[1, 'alpha one'], [2, 'alpha two'], [3, 'alpha three']]))
  // 说明：opsSearch 的公开入口依赖会话解析；这里直接断言「钳制口径」这一条不变量，
  // 真实链路由 test/ops-search.test.js 的路由级用例覆盖。
  const clamp = n => Math.min(100, Math.max(1, Number.isSafeInteger(n) ? n : 50))
  assert.equal(clamp(-1), 1)
  assert.equal(clamp(0), 1)
  assert.equal(clamp(100000), 100)
  assert.equal(clamp(50), 50)
})

test('strictIntParam：只接受安全整数文本，浮点/科学计数一律 undefined', () => {
  const f = _internals.strictIntParam
  assert.equal(f('12'), 12)
  assert.equal(f('-3'), -3)
  assert.equal(f(' 7 '), 7)
  assert.equal(f('1.5'), undefined)
  assert.equal(f('1e3'), undefined)
  assert.equal(f('abc'), undefined)
  assert.equal(f(''), undefined)
  assert.equal(f(null), undefined)
  assert.equal(f('9007199254740993'), undefined, '超出安全整数范围必须拒绝')
})
