/**
 * 0.32.2 客户端竞态守卫的真执行回归。
 *
 * 背景：`lastRevertable()` 只读 `rowsCache` 直接返回目标；切会话后首次取数失败时
 * 缓存仍属于上一个会话（fetchRows 的 catch 不改写缓存），/undo 会拿 A 的 seq 去
 * 打 B 的 /revert —— B 中同号若恰是真实用户消息就会被误回撤。
 * `refillComposer` 早就有 `cache.sid === 当前会话` 这道闸，/undo 是唯一漏网的入口。
 *
 * 这些断言必须真执行（不是 grep 源码）：守卫写成注释掉/写错比较都会红。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { withDom, loadPlugin } from './_dom.js'
import { readSource } from './_source.js'

const src = readSource()
const SID = '95fa0000-1111-4222-8333-444455556666'

/** 可回撤的用户行（判据同 isRevertTarget：visible + 非 shadowed + sourceKind=user）。 */
const userRow = (seq) => ({
  seq,
  role: 'user',
  sourceKind: 'user',
  visible: true,
  shadowed: false,
  snippet: '问题 ' + seq,
  fullText: '问题 ' + seq,
})

test('lastRevertable：缓存属于另一个会话时必须拒绝（不得拿旧 seq 写新会话）', () => {
  withDom((g) => {
    const plugin = loadPlugin(g, src)
    const cache = { sid: 'session-' + SID, rows: [userRow(7), userRow(12)] }
    const hit = plugin.__test.lastRevertable(cache, 'session-0ther-0000-0000-0000-000000000000')
    assert.equal(hit, null, '会话不匹配必须返回 null（否则 /undo 会误回撤）')
  })
})

test('lastRevertable：同会话（含 session- 前缀差异）正常选中最后一条用户消息', () => {
  withDom((g) => {
    const plugin = loadPlugin(g, src)
    const cache = { sid: 'session-' + SID, rows: [userRow(7), userRow(12)] }
    assert.equal(plugin.__test.lastRevertable(cache, SID)?.seq, 12)
  })
})

test('lastRevertable：无当前会话 id / 空缓存都不得猜目标', () => {
  withDom((g) => {
    const plugin = loadPlugin(g, src)
    assert.equal(plugin.__test.lastRevertable({ sid: 'x', rows: [userRow(3)] }, null), null)
    assert.equal(plugin.__test.lastRevertable({ sid: '', rows: [userRow(3)] }, ''), null)
    assert.equal(plugin.__test.lastRevertable({ rows: [userRow(3)] }, 'x'), null)
    assert.equal(plugin.__test.lastRevertable(null, 'x'), null)
  })
})
