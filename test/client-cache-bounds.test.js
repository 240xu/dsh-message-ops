/**
 * 0.70.1 · 客户端缓存必须有上限（内存审计发现的唯一无界增长）。
 *
 * 原先 `__panelMessages`（每会话整表行）与 `__panelTextCache`（全文）只增不减：
 * 一页里翻 N 个会话就常驻 N 份行数据。现在分别封顶 8 / 400，按插入序淘汰最旧。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readSource } from './_source.js'

const src = readSource()

test('源码契约：两个缓存都有 capMap 上限，且常量值固定', () => {
  assert.match(src, /const PANEL_MESSAGES_CACHE_MAX = 8/, '行缓存上限必须是 8')
  assert.match(src, /const PANEL_TEXT_CACHE_MAX = 400/, '全文缓存上限必须是 400')
  assert.match(src, /capMap\(__panelMessages, PANEL_MESSAGES_CACHE_MAX\)/, '行缓存写入后必须收敛')
  assert.match(src, /capMap\(__panelTextCache, PANEL_TEXT_CACHE_MAX\)/, '全文缓存写入后必须收敛')
  assert.match(src, /capMap\(__panelTextMeta, PANEL_TEXT_CACHE_MAX\)/, '尾窗元数据也要收敛（否则仍无界）')
})
