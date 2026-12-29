/**
 * 0.80.31 · 客户端图标/UI 结构不变量：
 *  - 所有内联 SVG（字符串标签或 React.createElement('svg', …)）必须 aria-hidden="true"；
 *  - 不残留 data:image SVG（搜索图标已改 currentColor 内联 SVG）；
 *  - 无死 i18n key panel.purgedDirect；搜索图标/回收站窄屏规则仍在。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const files = [
  ...readdirSync(join(root, 'src/client')).filter(f => f.endsWith('.js')).sort().map(f => 'src/client/' + f),
  'src/merged/manager/client.js',
  'src/merged/delete/client.js',
]
const sources = files.map(rel => ({ rel, text: readFileSync(join(root, rel), 'utf8') }))

test('所有内联 SVG 均带 aria-hidden（字符串标签与 React createElement）', () => {
  const bad = []
  for (const { rel, text } of sources) {
    for (const m of text.matchAll(/<svg\b[^>]*>/g)) {
      if (!/aria-hidden="true"/.test(m[0])) bad.push(`${rel}: string <svg> @${m.index}`)
    }
    for (const m of text.matchAll(/createElement\(\s*'svg'\s*,\s*\{/g)) {
      const chunk = text.slice(m.index, m.index + 600)
      if (!/'aria-hidden':\s*'true'/.test(chunk)) bad.push(`${rel}: createElement('svg') @${m.index}`)
    }
  }
  assert.deepEqual(bad, [], '内联 SVG 缺少 aria-hidden')
})

test('客户端不再使用 data:image SVG 或死 key panel.purgedDirect', () => {
  for (const { rel, text } of sources) {
    assert.doesNotMatch(text, /data:image\//, `${rel} 不应含 data:image`)
  }
  const i18n = readFileSync(join(root, 'src/client/10-i18n.js'), 'utf8')
  assert.doesNotMatch(i18n, /'panel\.purgedDirect'/)
  assert.match(i18n, /'panel\.all':/)
})

test('0.80.28–0.80.30 关键 UI 规则保持', () => {
  const hostState = readFileSync(join(root, 'src/client/20-host-state.js'), 'utf8')
  assert.match(hostState, /\.mopsSearchIcon\{[^}]*currentColor|\.mopsSearchIcon\{[^}]*label-secondary/)
  assert.match(hostState, /\.mopsRow\{grid-template-columns:46px 74px[^}]*width:auto/)
  assert.match(hostState, /@media\(max-width:520px\)\{\.mopsTrashItem\{flex-wrap:wrap/)
  assert.doesNotMatch(hostState, /data:image\/svg/)
})
