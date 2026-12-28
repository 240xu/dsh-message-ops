/**
 * 0.80.14 · danger 文本对比度：0.4 的 state-error-primary (#ec1313) 直接当正文色
 * 在白底仅 4.50:1（边界失败）。@supports color-mix 下与 label-primary 混 55%，
 * 浅色/深色主题都保持 AA。这里锁住规则并用同公式核算对比度。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../src/client/20-host-state.js', import.meta.url), 'utf8')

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

test('danger 按钮文本在 @supports color-mix 下向 label-primary 混 55%（浅/深主题 AA）', () => {
  const rule = /\.mopsAction\.danger,\.mopsDanger\{color:color-mix\(in srgb,var\(--dsw-alias-state-error-primary,#c63b32\) 55%,var\(--dsw-alias-label-primary,#0f1115\)\)\}/.exec(src)
  assert.ok(rule, '必须存在 .mopsAction.danger/.mopsDanger 的 55% label-primary 混色规则')
  const lightText = mixHex('#ec1313', '#0f1115', 0.55)
  assert.ok(contrast(lightText, '#ffffff') >= 4.5, `浅色主题对比度不足: ${contrast(lightText, '#ffffff')}`)
  const darkText = mixHex('#f25a5a', '#ffffff', 0.55)
  assert.ok(contrast(darkText, '#171717') >= 4.5, `深色主题对比度不足: ${contrast(darkText, '#171717')}`)
})
