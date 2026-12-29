/**
 * 0.80.29 · 375px 列表行溢出修复与暗色/旧引擎 CSS 兜底回归锁。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(root, rel), 'utf8')
const hostState = read('src/client/20-host-state.js')
const revert = read('src/client/70-revert.js')
const inlineEdit = read('src/client/50-inline-edit.js')
const del = read('src/merged/delete/client.js')
const manager = read('src/merged/manager/client.js')

test('375px 列表行 width:auto（left/right + margin 不再溢出 6px）', () => {
  const rule = hostState.match(/\.mopsRow\{grid-template-columns:46px 74px[^}]*\}/)
  assert.ok(rule, '应存在新版 .mopsRow 规则')
  assert.match(rule[0], /width:auto/, '.mopsRow 必须覆盖基础 width:100%')
})

test('小字标签/贴条 chevron 使用 label-secondary，避免浅色低对比', () => {
  const meta = hostState.match(/\.mopsDetailMeta\{[^}]*\}/)[0]
  const hint = hostState.match(/\.mopsDetailHint\{[^}]*\}/)[0]
  assert.match(meta, /label-secondary/)
  assert.match(hint, /label-secondary/)
  assert.doesNotMatch(revert.match(/\.mopsRdChevron\{[^}]*\}/)[0], /label-tertiary/)
  assert.match(revert.match(/\.mopsRdChevron\{[^}]*\}/)[0], /label-secondary/)
})

test('color-mix 声明保留朴素 fallback（编辑器焦点/删除警告/选中行/危险按钮）', () => {
  const focus = inlineEdit.match(/\.mopsIeText:focus\{[^}]*\}/)[0]
  assert.match(focus, /box-shadow:0 0 0 2px rgba\(77,107,254,\.35\);box-shadow:0 0 0 2px color-mix/)
  const warn = del.match(/\.sdel-warn\{[^}]*\}/)[0]
  assert.match(warn, /background:rgba\(201,154,6,\.1\);background:color-mix/)
  const rowOn = hostState.match(/\.mopsRow\.on\{[^}]*width:auto|\.mopsRow\.on\{[^}]*\}/g).pop()
  assert.match(rowOn, /background:rgba\(77,107,254,\.12\);background:color-mix/)
  const danger = hostState.match(/\.mopsDanger\{[^}]*\}/)[0]
  assert.match(danger, /background:rgba\(229,72,77,\.1\);background:color-mix/)
})

test('manager/delete 遮罩使用主题 mask token（带 fallback）', () => {
  assert.match(manager, /\.ssm-overlay\{[^}]*background:var\(--dsw-alias-bg-mask-1,rgba\(15,17,21,\.42\)\)/)
  assert.match(del, /\.sdel-overlay\{[^}]*background:var\(--dsw-alias-bg-mask-1,rgba\(15,17,21,\.42\)\)/)
})
