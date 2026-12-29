/**
 * DSH 0.4 兼容 · package.json 兼容闸范围与 manifest 字段。
 *
 * 静态断言 manifest 声明支持 0.3 与 0.4；若存在 0.4 宿主（依次探测
 * DSH_040_HOST、版本为 0.4.x 的 DSH_HOST），再离线调用它的兼容闸函数验证：
 * 0.3.0-rc.3 与 0.4.x 通过、0.5.0-alpha.1 被拒（engines.dsh 优先于 peers）。
 * 缺失时显式 skip 动态校验、仅保留范围断言；CI 的 0.4 host-contract leg
 * 通过 DSH_HOST 提供 0.4 宿主并断言 skip=0。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { hostVersion } from './_host.js'

const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const PREVIOUS_DSH_CLAUSES = ['^0.1.0-rc.6', '^0.2.0-rc.1', '^0.2.2-rc.5', '^0.2.3-alpha.3', '^0.3.0-alpha.1']

/** 把 || 范围拆成去空白后的子句。 */
function clauses(range) {
  return String(range ?? '').split('||').map(part => part.trim()).filter(Boolean)
}

/** 仅用于本测试的 Node engines 判定：支持 `^X.Y.Z` 与 `>=X.Y.Z` 两种子句。 */
function satisfiesNode(range, version) {
  const v = version.split('.').map(Number)
  const cmp = (a, b) => {
    for (let i = 0; i < 3; i++) {
      if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0)
    }
    return 0
  }
  return String(range)
    .split('||')
    .map(part => part.trim())
    .filter(Boolean)
    .some(clause => {
      if (clause.startsWith('>=')) return cmp(v, clause.slice(2).split('.').map(Number)) >= 0
      if (clause.startsWith('^')) {
        const base = clause.slice(1).split('.').map(Number)
        return v[0] === base[0] && cmp(v, base) >= 0
      }
      return false
    })
}

test('engines.dsh 同时覆盖 0.3 与 0.4；engines.node 覆盖含 zstd 的版本且排除 23.0–23.7', () => {
  assert.equal(manifest.engines?.node, '^22.15.0 || >=23.8.0')
  for (const version of ['22.15.0', '22.20.0', '22.24.0', '23.8.0', '23.9.1', '24.0.0', '24.22.3']) {
    assert.equal(satisfiesNode(manifest.engines.node, version), true, `Node ${version} 应被 engines.node 接受`)
  }
  for (const version of ['22.14.9', '23.0.0', '23.7.9']) {
    assert.equal(satisfiesNode(manifest.engines.node, version), false, `Node ${version} 缺 zstd，应被 engines.node 拒绝`)
  }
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

/** 0.4 宿主候选：显式 DSH_040_HOST → DSH_HOST（仅当版本为 0.4.x）。 */
function discover040Host() {
  const explicit = process.env.DSH_040_HOST
  if (explicit) {
    const boot = `${explicit}/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`
    const version = hostVersion(explicit)
    if (fs.existsSync(boot) && (!version || version.startsWith('0.4.'))) return { root: explicit, boot, source: 'DSH_040_HOST' }
  }
  const dshHost = process.env.DSH_HOST
  if (dshHost && hostVersion(dshHost).startsWith('0.4.')) {
    const boot = `${dshHost}/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`
    if (fs.existsSync(boot)) return { root: dshHost, boot, source: 'DSH_HOST' }
  }
  return null
}

const OFFLINE_040 = discover040Host()
const OFFLINE_040_BOOT = OFFLINE_040 ? OFFLINE_040.boot : null
const offlineSkip = OFFLINE_040
  ? false
  : '未发现 0.4 宿主（设置 DSH_040_HOST 或让 DSH_HOST 指向 0.4.x 宿主），跳过动态兼容闸校验'

test('0.4 宿主兼容闸：0.3.0-rc.3 与 0.4.x 通过，0.5.0-alpha.1 被拒', { skip: offlineSkip }, async () => {
  assert.match(hostVersion(OFFLINE_040.root), /^0\.4\./, `动态兼容闸必须在 0.4 宿主上执行，实际 ${OFFLINE_040.root} (${hostVersion(OFFLINE_040.root)})`)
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
