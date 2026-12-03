/**
 * 0.68.2 · 写操作幂等表（纯逻辑）。
 *
 * 只缓存**成功**结果；LRU 有界；TTL 到期即忘；非法 opId 一律当作「没有」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { OpIdStore, OPID_MAX, OPID_TTL_MS } from '../src/opid-store.js'

test('命中返回首次结果；未命中返回 undefined', () => {
  const store = new OpIdStore()
  assert.equal(store.get('op-1'), undefined)
  store.set('op-1', { ok: true, eventSeq: 42 })
  assert.deepEqual(store.get('op-1'), { ok: true, eventSeq: 42 })
  const stats = store.stats()
  assert.equal(stats.hits, 1)
  assert.equal(stats.misses, 1)
})

test('LRU 有界：超过上限淘汰最久未用的', () => {
  const store = new OpIdStore({ max: 3 })
  for (const id of ['a', 'b', 'c']) store.set(id, { id })
  store.get('a') // 提升 a
  store.set('d', { id: 'd' }) // 应淘汰 b
  assert.equal(store.get('b'), undefined)
  assert.deepEqual(store.get('a'), { id: 'a' })
  assert.deepEqual(store.get('d'), { id: 'd' })
  assert.equal(store.stats().size, 3)
})

test('TTL：过期后忘记（重试会真的再执行）', () => {
  let t = 1_000_000
  const store = new OpIdStore({ ttlMs: 1000, now: () => t })
  store.set('op', { ok: true })
  t += 500
  assert.deepEqual(store.get('op'), { ok: true })
  t += 2000
  assert.equal(store.get('op'), undefined, '超过 TTL 必须忘掉')
})

test('非法 opId 一律当作没有（不写表、不命中）', () => {
  const store = new OpIdStore()
  for (const bad of [undefined, null, '', 42, {}, 'x'.repeat(129)]) {
    assert.equal(store.get('bad') === undefined, true)
    store.set(bad, { ok: true })
  }
  assert.equal(store.stats().size, 0, '非法 opId 不得进表')
  assert.equal(OpIdStore.isValid('a'.repeat(128)), true)
  assert.equal(OpIdStore.isValid('a'.repeat(129)), false)
})

test('常量契约：上限 512 / TTL 10 分钟', () => {
  assert.equal(OPID_MAX, 512)
  assert.equal(OPID_TTL_MS, 600000)
})
