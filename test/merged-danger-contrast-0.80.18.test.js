/**
 * 0.80.18 · 合并客户端（session-manager / session-delete）danger 文本对比度：
 * 0.3.0-rc.3 浅色主题 state-error-primary (#ec1313) 直接当正文色在 #fff 上只有
 * 4.49:1，Lighthouse mobile (375×812) 在 Session manager「Delete selected」按钮上
 * 报 color-contrast 失败。warn 文本 (#f59e0b) 同样不足。沿用 0.80.14 的
 * @supports color-mix 55% label-primary 混色规则（浅/深主题都满足 AA）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const managerSrc = fs.readFileSync(new URL('../src/merged/manager/client.js', import.meta.url), 'utf8')
const deleteSrc = fs.readFileSync(new URL('../src/merged/delete/client.js', import.meta.url), 'utf8')

const toRgb = hex => [0, 2, 4].map(i => parseInt(hex.replace('#', '').slice(i, i + 2), 16))
const mixHex = (a, b, p) => {
  const ca = toRgb(a)
  const cb = toRgb(b)
  return '#' + ca.map((v, i) => Math.round(v * p + cb[i] * (1 - p)).toString(16).padStart(2, '0')).join('')
}
const luminance = hex => {
  const c = toRgb(hex).map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
const contrast = (a, b) => {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

test('manager: .ssm-danger / .ssm-error 在浅/深主题下用 color-mix 55% label-primary 满足 AA', () => {
  const light = mixHex('#ec1313', '#0f1115', 0.55)
  assert.ok(contrast(light, '#ffffff') >= 4.5, `浅色错误文本对比度不足: ${contrast(light, '#ffffff')}`)
  const dark = mixHex('#f25a5a', '#ffffff', 0.55)
  assert.ok(contrast(dark, '#171717') >= 4.5, `深色错误文本对比度不足: ${contrast(dark, '#171717')}`)

  const supports = /@supports \(color:color-mix\(in srgb,red 50%,blue\)\)\{([^\n]*)\}/.exec(managerSrc)
  assert.ok(supports, 'manager 客户端必须存在 @supports color-mix 覆盖块')
  const block = supports[1]
  for (const sel of ['.ssm-danger', '.ssm-error']) {
    const rule = new RegExp(`${sel.replace('.', '\\.')}\\{color:color-mix\\(in srgb,var\\(--dsw-alias-state-error-primary,#e5484d\\) 55%,var\\(--dsw-alias-label-primary,#0f1115\\)\\)\\}`)
    assert.match(block, rule, `${sel} 必须在 @supports 块内混色到 55% label-primary`)
  }
})

test('delete: .sdel-error / .sdel-warn 在浅/深主题下用 color-mix 55% label-primary 满足 AA', () => {
  const lightErr = mixHex('#ec1313', '#0f1115', 0.55)
  assert.ok(contrast(lightErr, '#ffffff') >= 4.5)
  const lightWarn = mixHex('#f59e0b', '#0f1115', 0.55)
  const warnBg = mixHex('#f59e0b', '#ffffff', 0.10)
  assert.ok(contrast(lightWarn, warnBg) >= 4.5, `浅色警告文本对比度不足: ${contrast(lightWarn, warnBg)}`)

  const supports = /@supports \(color:color-mix\(in srgb,red 50%,blue\)\)\{([^\n]*)\}/.exec(deleteSrc)
  assert.ok(supports, 'delete 客户端必须存在 @supports color-mix 覆盖块')
  const block = supports[1]
  assert.match(block, /\.sdel-error\{color:color-mix\(in srgb,var\(--dsw-alias-state-error-primary,#e5484d\) 55%,var\(--dsw-alias-label-primary,#0f1115\)\)\}/, '.sdel-error 必须在 @supports 块内混色')
  assert.match(block, /\.sdel-warn\{color:color-mix\(in srgb,var\(--dsw-alias-state-warn-primary,#c99a06\) 55%,var\(--dsw-alias-label-primary,#0f1115\)\)\}/, '.sdel-warn 必须在 @supports 块内混色')
})
