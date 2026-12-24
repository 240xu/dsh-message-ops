/**
 * DSH 0.4 兼容 · package.json 兼容闸范围与 manifest 字段。
 *
 * 静态断言 manifest 声明支持 0.3 与 0.4；若本机存在只读安装的
 * 0.4.0-alpha.1 宿主（/tmp/dsh-0400a1），再离线调用它的兼容闸函数验证：
 * 0.3.0-rc.3 与 0.4.x 通过、0.5.0-alpha.1 被拒（engines.dsh 优先于 peers）。
 * 该 /tmp 目录在 CI 中不一定存在，缺失时跳过动态校验，仅保留范围断言。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const PREVIOUS_DSH_CLAUSES = ['^0.1.0-rc.6', '^0.2.0-rc.1', '^0.2.2-rc.5', '^0.2.3-alpha.3', '^0.3.0-alpha.1']

/** 把 || 范围拆成去空白后的子句。 */
function clauses(range) {
  return String(range ?? '').split('||').map(part => part.trim()).filter(Boolean)
}

test('engines.dsh 同时覆盖 0.3 与 0.4，node 下界保持不变', () => {
  assert.equal(manifest.engines?.node, '>=23.5')
  assert.equal(typeof manifest.engines?.dsh, 'string', 'engines.dsh 必须存在，0.4 兼容闸以它为准')
  const parts = clauses(manifest.engines.dsh)
  assert.ok(parts.includes('^0.3.0-alpha.1'), `engines.dsh 必须包含 ^0.3.0-alpha.1：${manifest.engines.dsh}`)
  assert.ok(parts.includes('^0.4.0-alpha.1'), `engines.dsh 必须包含 ^0.4.0-alpha.1：${manifest.engines.dsh}`)
})

test('peerDependencies 两个 dsh 包保留旧范围并在末尾追加 ^0.4.0-alpha.1', () => {
  for (const name of ['@deepseek-ai/dsh', '@deepseek-ai/dsh-tools']) {
    const range = manifest.peerDependencies?.[name]
    assert.equal(typeof range, 'string', `${name} peer 依赖必须存在`)
    const parts = clauses(range)
    for (const previous of PREVIOUS_DSH_CLAUSES) {
      assert.ok(parts.includes(previous), `${name} 必须保留旧范围 ${previous}：${range}`)
    }
    assert.equal(parts.at(-1), '^0.4.0-alpha.1', `${name} 必须在末尾追加 ^0.4.0-alpha.1：${range}`)
  }
})

test('dsh manifest 删除死的 client.inject，保留 bundle.patch 与 client.platform', () => {
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh?.client?.platform, 'web')
  assert.equal(
    Object.hasOwn(manifest.dsh?.client ?? {}, 'inject'),
    false,
    '@deepseek-ai/dsh-client-runtime 在 0.3/0.4 均不存在，死的 client.inject 不得复活',
  )
})

const OFFLINE_040_BOOT = '/tmp/dsh-0400a1/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js'
const OFFLINE_PRESENT = fs.existsSync(OFFLINE_040_BOOT)
const offlineSkip = OFFLINE_PRESENT ? false : `离线 0.4.0-alpha.1 宿主不存在（${OFFLINE_040_BOOT}），跳过动态兼容闸校验`

test('0.4 宿主兼容闸：0.3.0-rc.3 与 0.4.x 通过，0.5.0-alpha.1 被拒', { skip: offlineSkip }, async () => {
  const { evaluatePluginCompatibility } = await import(pathToFileURL(OFFLINE_040_BOOT).href)
  assert.equal(typeof evaluatePluginCompatibility, 'function')
  for (const version of ['0.3.0-rc.3', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0', '0.4.9']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, `dsh ${version} 应判定为兼容`)
  }
  const rejected = evaluatePluginCompatibility(manifest, {}, '0.5.0-alpha.1')
  assert.ok(rejected, 'dsh 0.5.0-alpha.1 应被兼容闸拒绝')
  assert.equal(rejected.name, manifest.name)
  assert.equal(rejected.version, manifest.version)
  assert.equal(rejected.runtimeVersion, '0.5.0-alpha.1')
  assert.deepEqual(rejected.requirements, { 'engines.dsh': manifest.engines.dsh })
  assert.equal(rejected.exempted, false)
})
