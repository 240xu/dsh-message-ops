/**
 * 0.80.20 · 实底危险按钮（白字红底）深色/浅色对比度：
 * 0.4 宿主浅色 state-error-primary=#ec1313、深色=#f25a5a；白字直铺只有
 * 4.50:1（边界）与 3.29:1（不足）。改为与黑混 75% 的实底（浅 7.14 / 深 5.42），
 * 覆盖 manager 确认按钮、侧栏删除弹窗确认按钮、面板贴条丢弃按钮与小警告徽标。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const managerSrc = fs.readFileSync(new URL('../src/merged/manager/client.js', import.meta.url), 'utf8')
const deleteSrc = fs.readFileSync(new URL('../src/merged/delete/client.js', import.meta.url), 'utf8')
const revertSrc = fs.readFileSync(new URL('../src/client/70-revert.js', import.meta.url), 'utf8')
const hostStateSrc = fs.readFileSync(new URL('../src/client/20-host-state.js', import.meta.url), 'utf8')

const toRgb = hex => [0, 2, 4].map(i => parseInt(hex.replace('#', '').slice(i, i + 2), 16))
const mixRgb = (a, b, p) => {
  const ca = toRgb(a)
  const cb = toRgb(b)
  return ca.map((v, i) => Math.round(v * p + cb[i] * (1 - p)))
}
const luminance = rgb => {
  const c = rgb.map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
const contrast = (a, b) => {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

const LIGHT_ERROR = '#ec1313'
const DARK_ERROR = '#f25a5a'
const SOLID_BG = 'color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 75%,#000)'

test('实底危险按钮 75% error + 黑 混色在浅/深主题下白字达到 AA', () => {
  const lightBg = mixRgb(LIGHT_ERROR, '#000000', 0.75)
  const darkBg = mixRgb(DARK_ERROR, '#000000', 0.75)
  assert.ok(contrast(lightBg, [255, 255, 255]) >= 4.5, `浅色实底对比度不足: ${contrast(lightBg, [255, 255, 255])}`)
  assert.ok(contrast(darkBg, [255, 255, 255]) >= 4.5, `深色实底对比度不足: ${contrast(darkBg, [255, 255, 255])}`)
})

test('manager: .ssm-danger-solid 使用 75% 混色实底（含 hover 保持实底）', () => {
  assert.ok(
    managerSrc.includes(`.ssm-danger-solid{background:var(--dsw-alias-state-error-primary,#e5484d);border-color:var(--dsw-alias-state-error-primary,#e5484d);color:#fff;background:${SOLID_BG};border-color:${SOLID_BG}}`),
    'manager .ssm-danger-solid 必须改用 75% 混色实底（保留纯色回落）',
  )
  assert.ok(
    managerSrc.includes(`.ssm-danger-solid:hover{background:var(--dsw-alias-state-error-primary,#e5484d);background:${SOLID_BG}}`),
    'manager .ssm-danger-solid:hover 必须保持混色实底（保留纯色回落），避免 hover 回落为透明/灰底',
  )
})

test('delete: .sdel-dangerSolid 使用 75% 混色实底（含 hover）', () => {
  assert.ok(
    deleteSrc.includes(`.sdel-dangerSolid{background:var(--dsw-alias-state-error-primary,#e5484d);border-color:var(--dsw-alias-state-error-primary,#e5484d);color:#fff;background:${SOLID_BG};border-color:${SOLID_BG}}`),
    'delete .sdel-dangerSolid 必须改用 75% 混色实底（保留纯色回落）',
  )
  assert.ok(
    deleteSrc.includes(`.sdel-dangerSolid:hover{background:var(--dsw-alias-state-error-primary,#e5484d);background:${SOLID_BG}}`),
    'delete .sdel-dangerSolid:hover 必须保持混色实底（保留纯色回落）',
  )
})

test('面板贴条: .mopsRdDanger 使用 75% 混色实底', () => {
  assert.ok(
    revertSrc.includes(`.mopsRdDanger{flex:none;font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:6px;cursor:pointer;color:#fff;background:var(--dsw-alias-state-error-primary,#e5484d);background:${SOLID_BG};border:1px solid transparent}`),
    '70-revert .mopsRdDanger 必须改用 75% 混色实底（保留纯色回落）',
  )
})

test('侧栏回收站小警告徽标 .mopsTrashWarn 使用 75% 混色实底', () => {
  assert.ok(
    hostStateSrc.includes(`.mopsTrashWarn{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-state-error-primary,#e5484d);background:${SOLID_BG};color:#fff;font-size:10px;font-weight:600;line-height:1;flex:none}`),
    '20-host-state .mopsTrashWarn 必须改用 75% 混色实底（保留纯色回落）',
  )
})
