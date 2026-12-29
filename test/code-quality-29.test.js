/**
 * 0.80.29 代码质量回归（debug 开关解析单点）。
 *
 * 1. `DSH_MESSAGE_OPS_DEBUG` 的解析在 host-services.js（debugLog）与 index.js
 *    （debugEnabled）各写了一份；两份必须逐值等价，抽成公共纯函数并覆盖
 *    truthy/falsy/大小写/首尾空白/空串/非 falsy 列表值。
 * 2. 环境变量只允许在 host-services.js 读取一次，index.js 复用同一函数。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const hostServicesSource = fs.readFileSync(path.join(REPO_ROOT, 'src', 'host-services.js'), 'utf8')
const indexSource = fs.readFileSync(path.join(REPO_ROOT, 'src', 'index.js'), 'utf8')

test('parseDebugFlag：truthy 值（含大小写与首尾空白）启用诊断日志', async () => {
  const { parseDebugFlag } = await import('../src/host-services.js')
  for (const raw of ['1', 'true', 'TRUE', 'on', 'ON', 'yes', 'Yes', ' 1 ', '\ttrue\n', 'maybe']) {
    assert.equal(parseDebugFlag(raw), true, `${JSON.stringify(raw)} 应视为开启`)
  }
})

test('parseDebugFlag：falsy 值（含大小写、空白与空串）关闭诊断日志', async () => {
  const { parseDebugFlag } = await import('../src/host-services.js')
  for (const raw of [undefined, null, '', '   ', '\t\n', '0', 'false', 'FALSE', 'no', 'NO', 'off', 'OFF', ' off ', ' false ']) {
    assert.equal(parseDebugFlag(raw), false, `${JSON.stringify(raw)} 应视为关闭`)
  }
})

test('DSH_MESSAGE_OPS_DEBUG 只在 host-services.js 解析，index.js 复用同一实现', () => {
  assert.match(hostServicesSource, /export function parseDebugFlag\b/, 'host-services.js 必须导出 parseDebugFlag')
  assert.match(hostServicesSource, /export function debugEnabled\b/, 'host-services.js 必须导出 debugEnabled')
  assert.match(
    indexSource,
    /import\s*\{[^}]*\bdebugEnabled\b[^}]*\}\s*from\s*['"]\.\/host-services\.js['"]/,
    'index.js 必须从 host-services.js 导入 debugEnabled',
  )
  assert.doesNotMatch(indexSource, /process\.env\.DSH_MESSAGE_OPS_DEBUG/, 'index.js 不得再自行读取/解析 DSH_MESSAGE_OPS_DEBUG')
  assert.doesNotMatch(indexSource, /function debugEnabled\s*\(/, 'index.js 不得保留本地 debugEnabled 副本')
})

test('src 下只有 host-services.js 读取 DSH_MESSAGE_OPS_DEBUG 环境变量', () => {
  const offenders = []
  const walk = dir => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'client' || ent.name === 'client.js') continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (ent.name === 'merged') walk(full)
        continue
      }
      if (!ent.name.endsWith('.js') || ent.name === 'client.js') continue
      const text = fs.readFileSync(full, 'utf8')
      if (/process\.env\.DSH_MESSAGE_OPS_DEBUG/.test(text) && path.relative(REPO_ROOT, full) !== path.join('src', 'host-services.js')) {
        offenders.push(path.relative(REPO_ROOT, full))
      }
    }
  }
  walk(path.join(REPO_ROOT, 'src'))
  assert.deepEqual(offenders, [], `这些服务端模块自行读取了 DSH_MESSAGE_OPS_DEBUG：${offenders.join(', ')}`)
})
