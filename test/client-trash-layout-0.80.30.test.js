/**
 * 0.80.30 · 375 窄屏回收站条目：Delete forever 二次确认态不得挤压标题/meta 列。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = readFileSync(join(root, 'src/client/20-host-state.js'), 'utf8')

test('窄屏回收站条目换行，主信息列不被危险确认按钮挤压', () => {
  const media = src.match(/@media\(max-width:520px\)\{[^}]*\.mopsTrashItem\{[^}]*\}[^}]*\.mopsTrashMain\{[^}]*\}/)
  assert.ok(media, '应存在 max-width:520px 回收站条目换行规则')
  assert.match(media[0], /\.mopsTrashItem\{[^}]*flex-wrap:wrap/)
  assert.match(media[0], /\.mopsTrashMain\{[^}]*flex:1 1 100%/)
})
