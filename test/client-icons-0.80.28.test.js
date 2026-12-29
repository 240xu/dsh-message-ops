/**
 * 0.80.28 · 图标/UI 显示回归锁：
 *  - 搜索框图标跟随 currentColor（不再用硬编码 #8b8b90 的 data-URI）；
 *  - 会话头 OpsButton 使用 label-secondary（与相邻宿主按钮一致）；
 *  - 贴条恢复图标统一 14px 且装饰性 SVG aria-hidden；
 *  - 动作行 revert/edit SVG 收敛为共享常量并 aria-hidden；
 *  - manager 不保留未使用的 trash/check 图标常量，复制图标复用 CopyIcon；
 *  - 清理无引用 i18n key `panel.purgedDirect`（panel.all 仍被动态 key 使用）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(root, rel), 'utf8')

const hostState = read('src/client/20-host-state.js')
const panel = read('src/client/30-panel.js')
const revert = read('src/client/70-revert.js')
const inject = read('src/client/80-inject.js')
const manager = read('src/merged/manager/client.js')
const i18n = read('src/client/10-i18n.js')

test('搜索图标跟随主题 currentColor，不残留硬编码灰 data-URI', () => {
  assert.doesNotMatch(hostState, /data:image\/svg\+xml/)
  assert.doesNotMatch(hostState, /%238b8b90/)
  assert.match(hostState, /\.mopsSearchIcon\{[^}]*color:var\(--dsw-alias-label-secondary/)
  assert.match(panel, /className: 'mopsSearchIcon'/)
  assert.match(panel, /stroke: 'currentColor'/)
  assert.match(panel, /'aria-hidden': 'true'/)
})

test('会话头 OpsButton 图标颜色用 label-secondary，不再用 label-tertiary', () => {
  const start = hostState.indexOf('const btnStyle = {')
  assert.ok(start > 0)
  const block = hostState.slice(start, start + 500)
  assert.match(block, /label-secondary/)
  assert.doesNotMatch(block, /label-tertiary/)
})

test('贴条恢复图标统一 14px 且装饰 SVG aria-hidden', () => {
  const start = revert.indexOf("className: 'mopsRdIcon'")
  assert.ok(start > 0)
  const block = revert.slice(start, start + 600)
  assert.match(block, /width: 14, height: 14/)
  assert.match(block, /'aria-hidden': 'true'/)
  assert.match(block, /focusable: 'false'/)
})

test('动作行 revert/edit SVG 收敛为共享常量并 aria-hidden', () => {
  assert.equal((inject.match(/const REVERT_ICON_SVG =/g) || []).length, 1)
  assert.equal((inject.match(/const EDIT_ICON_SVG =/g) || []).length, 1)
  assert.doesNotMatch(inject, /const revertSvg =/)
  assert.doesNotMatch(inject, /const editSvg =/)
  assert.match(inject, /REVERT_ICON_SVG[\s\S]{0,400}aria-hidden="true"/)
  assert.match(inject, /EDIT_ICON_SVG[\s\S]{0,500}aria-hidden="true"/)
  assert.ok((inject.match(/btn\.innerHTML = REVERT_ICON_SVG/g) || []).length >= 2, 'DOM 注入 revert 按钮复用共享常量')
  assert.match(inject, /btn\.innerHTML = EDIT_ICON_SVG/)
})

test('manager 删除未使用图标常量，复制按钮复用 CopyIcon', () => {
  assert.doesNotMatch(manager, /const ICON_TRASH =/)
  assert.doesNotMatch(manager, /const ICON_CHECK =/)
  assert.doesNotMatch(manager, /const TrashIcon = pickIcon/)
  assert.doesNotMatch(manager, /const CheckIcon = pickIcon/)
  assert.match(manager, /React\.createElement\(CopyIcon, \{ size: 12 \}\)/)
  const copyPath = manager.match(/d: 'M3\.5 10\.5V3\.5a1 1 0 0 1 1-1h5'/g) || []
  assert.equal(copyPath.length, 1, 'CopyIcon 几何只保留一份')
})

test('i18n 清理无引用 panel.purgedDirect，保留动态使用的 panel.all', () => {
  assert.doesNotMatch(i18n, /'panel\.purgedDirect'/)
  assert.match(i18n, /'panel\.all':/)
})
