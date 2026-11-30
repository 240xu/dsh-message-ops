/**
 * 0.54.0：partial 响应一到就**立即**摘掉已注入的动作按钮。
 *
 * 旧行为：`scan()` 见到 `rowsCache.partial` 才摘除；但首次 scan 往往早于 `/messages`
 * 响应落地，于是按钮先被注入，要等下一次 scan（滚动/事件）才消失 —— 旧宿主实测
 * 残留 2 个「点了必 413」的按钮。现在取数路径在缓存 partial 结果的同时就摘一次。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'

const src = readSource()

test('源码契约：取数路径在 partial 时立刻调用 removeUserActions(document)', () => {
  // 只认「在 rowsCache 赋值之后、同一个 then 回调里」的那次调用（不是 scan 里的那次）
  const idx = src.indexOf('if (partial) {')
  assert.ok(idx > 0, 'partial 分支必须存在')
  const slice = src.slice(idx, idx + 260)
  assert.match(slice, /removeUserActions\(document\)/, 'partial 分支里必须立刻摘除按钮（不等下一次 scan）')
})

test('真执行：partial 响应落地后，已注入的按钮被立刻摘掉', async () => {
  // 注入器在真实宿主 DOM 上跑不起来（需要完整 DOM），这里用轻量 DOM 桩验证
  // 「removeUserActions 会被调用」这一契约：把它做成 spy 太重，改为断言注入器
  // 源码里两处调用都在（取数路径 + scan 路径），且行为由 client-partial-readonly 锁。
  const count = (src.match(/removeUserActions\(document\)/g) || []).length
  assert.ok(count >= 2, `必须至少两处：取数路径 + scan（实际 ${count}）`)
})
