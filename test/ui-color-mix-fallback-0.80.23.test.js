/**
 * 0.80.23 · 0.80.20 引入的 75% error + 黑混色实底必须保留纯色回落：
 * 不支持 `color-mix()` 的旧浏览器会丢弃该声明，若样式里只有混色一条，
 * 危险按钮/徽标会变成透明底白字。基础规则须先声明原 error 纯色，再声明
 * `color-mix()`（现代浏览器后者胜出，旧浏览器忽略后者回落纯色）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const managerSrc = fs.readFileSync(new URL('../src/merged/manager/client.js', import.meta.url), 'utf8')
const deleteSrc = fs.readFileSync(new URL('../src/merged/delete/client.js', import.meta.url), 'utf8')
const revertSrc = fs.readFileSync(new URL('../src/client/70-revert.js', import.meta.url), 'utf8')
const hostStateSrc = fs.readFileSync(new URL('../src/client/20-host-state.js', import.meta.url), 'utf8')

const ERROR_FALLBACK = 'var(--dsw-alias-state-error-primary,#e5484d)'
const SOLID_MIX = 'color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 75%,#000)'

/** 读取一条 `.selector{...}` 规则的声明体；仅匹配首个（基础规则）。 */
const ruleBody = (src, selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${escaped}\\{([^}]*)\\}`).exec(src)
  assert.ok(match, `缺少规则 ${selector}`)
  return match[1].split(';')
}

/** 声明列表中按顺序出现 fallback 声明，随后才是 color-mix 声明。 */
const assertFallbackThenMix = (src, selector, property) => {
  const decls = ruleBody(src, selector)
  const fallback = `${property}:${ERROR_FALLBACK}`
  const mixed = `${property}:${SOLID_MIX}`
  const fallbackAt = decls.indexOf(fallback)
  const mixedAt = decls.indexOf(mixed)
  assert.ok(fallbackAt >= 0, `${selector} 缺少纯色回落声明 ${fallback}`)
  assert.ok(mixedAt >= 0, `${selector} 缺少混色声明 ${mixed}`)
  assert.ok(fallbackAt < mixedAt, `${selector} 纯色回落必须先于混色声明，旧浏览器才能回落`)
}

test('manager: .ssm-danger-solid 背景/边框与 hover 保留纯色回落', () => {
  assertFallbackThenMix(managerSrc, '.ssm-danger-solid', 'background')
  assertFallbackThenMix(managerSrc, '.ssm-danger-solid', 'border-color')
  assertFallbackThenMix(managerSrc, '.ssm-danger-solid:hover', 'background')
  assert.match(managerSrc, /\.ssm-danger-solid\{[^}]*color:#fff/, '基础规则仍保留白字')
})

test('delete: .sdel-dangerSolid 背景/边框与 hover 保留纯色回落', () => {
  assertFallbackThenMix(deleteSrc, '.sdel-dangerSolid', 'background')
  assertFallbackThenMix(deleteSrc, '.sdel-dangerSolid', 'border-color')
  assertFallbackThenMix(deleteSrc, '.sdel-dangerSolid:hover', 'background')
  assert.match(deleteSrc, /\.sdel-dangerSolid\{[^}]*color:#fff/, '基础规则仍保留白字')
})

test('贴条: .mopsRdDanger 背景保留纯色回落', () => {
  assertFallbackThenMix(revertSrc, '.mopsRdDanger', 'background')
  assert.match(revertSrc, /\.mopsRdDanger\{[^}]*color:#fff/, '基础规则仍保留白字')
})

test('侧栏回收站徽标: .mopsTrashWarn 背景保留纯色回落', () => {
  assertFallbackThenMix(hostStateSrc, '.mopsTrashWarn', 'background')
  assert.match(hostStateSrc, /\.mopsTrashWarn\{[^}]*color:#fff/, '基础规则仍保留白字')
})
