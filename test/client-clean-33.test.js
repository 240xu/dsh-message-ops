/**
 * 0.80.32 客户端整洁性：无引用的死 helper 不得复活。
 *
 * 删除的符号在全仓（src/test/scripts/bench）均零引用；只保留仍被运行时或
 * 现有真执行测试（`client-injector-hmr.test.js` 抽取 `focusComposer`）使用的接缝。
 * 断言只看纯代码（注释里的历史说明不算复活）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readSource, flat, blockAt } from './_source.js'

const src = readSource()
const code = src
  .split('\n')
  .filter(line => {
    const t = line.trim()
    return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t === '')
  })
  .join('\n')

test('已删除的零引用死 helper 不得复活', () => {
  for (const [name, re] of [
    ['roleCode', /function\s+roleCode\s*\(/],
    ['isComposerRegion', /function\s+isComposerRegion\s*\(/],
    ['findOpenSessionRow', /function\s+findOpenSessionRow\s*\(/],
    ['uiPrefs', /function\s+uiPrefs\s*\(/],
    ['saveUiPrefs', /function\s+saveUiPrefs\s*\(/],
    ['postRestoreEntry', /function\s+postRestoreEntry\s*\(/],
  ]) {
    assert.doesNotMatch(code, re, `${name} 已无调用方，不得以同形态复活`)
  }
})

test('仍被运行时/测试使用的回收站与回焦接缝保留', () => {
  assert.ok(blockAt(src, 'function focusComposer()'), 'focusComposer 仍被 client-injector-hmr 真执行测试抽取')
  assert.ok(blockAt(src, 'function useUiPrefs()'), 'useUiPrefs 仍被胶囊/侧栏入口订阅')
  assert.ok(blockAt(src, 'function postPurgeEntry(trashId, options)'), 'postPurgeEntry 仍被面板永久删除调用')
  assert.ok(blockAt(src, 'function TrashRows(props)'), 'TrashRows 仍被面板渲染')
  assert.match(flat(src), /useUiPrefs\(\)/)
  assert.match(flat(src), /postPurgeEntry\(trashId, \{ force: true \}\)/)
})
