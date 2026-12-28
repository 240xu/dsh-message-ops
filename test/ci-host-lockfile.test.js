/**
 * CI host-contract 锁定回归：workflow matrix pin、leg package.json 与
 * package-lock.json 必须一致，且 lockfile 完整锁定传递依赖与 integrity。
 *
 * 测试只读仓库文件，不执行 npm、不联网，可在 CI test job 的任意 Node 版本运行。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOST_ROOT = path.join(REPO_ROOT, '.github', 'ci-host')
const CI_YML_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml')
const CI_YML = fs.readFileSync(CI_YML_PATH, 'utf8')
const OFFICIAL_REGISTRY_PREFIX = 'https://registry.npmjs.org/'
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** 截取 host-contract job 的 YAML 片段（到下一个顶层 job 为止）。 */
function hostContractSection() {
  const start = CI_YML.search(/^  host-contract:\s*$/m)
  assert.ok(start >= 0, '.github/workflows/ci.yml 必须包含 host-contract job')
  const rest = CI_YML.slice(start)
  const nextJob = rest.slice(1).search(/^  [A-Za-z0-9_-]+:\s*$/m)
  return nextJob >= 0 ? rest.slice(0, nextJob + 1) : rest
}

/**
 * 解析 host-contract matrix.include。测试运行环境不装 YAML 解析依赖，这里只
 * 读取已固定的 `- host/leg/cordis/cordisPlugins` 行，避免引入额外的包。
 */
function parseHostMatrix() {
  const section = hostContractSection()
  const includeStart = section.indexOf('include:')
  const envStart = section.indexOf('env:', includeStart)
  assert.ok(includeStart >= 0 && envStart > includeStart, 'host-contract matrix 必须包含 include 与 env')
  const block = section.slice(includeStart + 'include:'.length, envStart)
  const entries = []
  for (const chunk of block.split(/\n(?=\s*-\s)/)) {
    if (!/(^|\n)\s*-\s+/.test(chunk)) continue
    const entry = {}
    for (const line of chunk.split('\n')) {
      const match = /^\s*(?:-\s+)?(host|leg|cordis|cordisPlugins):\s*(?:'([^']*)'|"([^"]*)"|([^\s#]+))\s*(?:#.*)?$/.exec(line)
      if (match) entry[match[1]] = match[2] ?? match[3] ?? match[4]
    }
    if (entry.host || entry.leg) entries.push(entry)
  }
  return entries
}

/** 由 matrix 的 pin 推导出 leg 根依赖（包名 → 精确版本）的期望表。 */
function expectedRootDependencies(entry) {
  return {
    '@deepseek-ai/cordis': entry.cordis,
    '@deepseek-ai/cordis-plugin-group': entry.cordisPlugins,
    '@deepseek-ai/cordis-plugin-loader': entry.cordisPlugins,
    '@deepseek-ai/cordis-plugin-include': entry.cordisPlugins,
    '@deepseek-ai/dsh-session': entry.host,
    '@deepseek-ai/dsh-session-store': entry.host,
    '@deepseek-ai/dsh-session-data': entry.host,
    '@deepseek-ai/dsh-session-format-catalog': entry.host,
    '@deepseek-ai/dsh-session-format-v3-to-v4': entry.host,
    '@deepseek-ai/dsh-session-persistence-jsonl': entry.host,
    '@deepseek-ai/dsh-app-boot': entry.host,
  }
}

const matrix = parseHostMatrix()

test('host-contract workflow matrix pins both legs and installs from lockfiles with npm ci', () => {
  assert.deepEqual(
    matrix.map(entry => entry.leg).sort(),
    ['0.3', '0.4'],
    'host-contract matrix 必须且只能覆盖 0.3 与 0.4 两个 leg',
  )
  for (const entry of matrix) {
    for (const field of ['host', 'leg', 'cordis', 'cordisPlugins']) {
      assert.equal(typeof entry[field], 'string', `matrix leg ${entry.leg} 缺少 ${field}`)
      assert.ok(entry[field].length > 0, `matrix leg ${entry.leg} 的 ${field} 不得为空`)
    }
    assert.ok(
      entry.host.startsWith(`${entry.leg}.`),
      `matrix leg ${entry.leg} 的 host ${entry.host} 必须属于 ${entry.leg}.x`,
    )
    assert.match(entry.host, EXACT_VERSION_RE)
    assert.match(entry.cordis, EXACT_VERSION_RE)
    assert.match(entry.cordisPlugins, EXACT_VERSION_RE)
  }
  assert.deepEqual(
    matrix.map(entry => entry.leg).sort(),
    fs
      .readdirSync(HOST_ROOT, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort(),
    '.github/ci-host 下的 leg 目录必须与 workflow matrix 完全对应',
  )

  const section = hostContractSection()
  assert.match(
    section,
    /\brm\s+-rf\s+"\$host_dir"/,
    '安装前必须清理 $host_dir，避免 runner 残留',
  )
  assert.ok(
    section.includes('cp ".github/ci-host/${{ matrix.leg }}/package.json" "$host_dir/package.json"'),
    'workflow 必须把 leg package.json 复制到 $host_dir',
  )
  assert.ok(
    section.includes('cp ".github/ci-host/${{ matrix.leg }}/package-lock.json" "$host_dir/package-lock.json"'),
    'workflow 必须把 leg package-lock.json 复制到 $host_dir',
  )
  assert.ok(
    section.includes('npm ci --prefix "$host_dir" --no-audit --no-fund --ignore-scripts'),
    'workflow 必须使用 npm ci 并保留 --no-audit/--no-fund/--ignore-scripts',
  )
  assert.doesNotMatch(section, /\bnpm\s+install\b/, 'host-contract job 不得回退到 npm install 解析版本')
  assert.ok(
    section.includes("hashFiles(format('.github/ci-host/{0}/package-lock.json', matrix.leg))"),
    'host 安装缓存 key 必须包含对应 leg lockfile 的 hash',
  )
})

for (const entry of matrix) {
  const leg = entry.leg
  const legDir = path.join(HOST_ROOT, leg)
  const manifestPath = path.join(legDir, 'package.json')
  const lockPath = path.join(legDir, 'package-lock.json')
  const expected = expectedRootDependencies(entry)

  test(`leg ${leg}: package.json 与 workflow matrix 精确 pin 一致`, () => {
    assert.deepEqual(
      fs.readdirSync(legDir).sort(),
      ['package-lock.json', 'package.json'],
      `.github/ci-host/${leg} 只应包含锁文件对`,
    )
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    assert.equal(manifest.private, true)
    assert.deepEqual(manifest.dependencies, expected, `leg ${leg} package.json 根依赖必须与 workflow matrix 一致`)
    for (const [name, spec] of Object.entries(manifest.dependencies)) {
      assert.match(spec, EXACT_VERSION_RE, `${name} 必须使用精确版本而不是范围：${spec}`)
    }
  })

  test(`leg ${leg}: lockfile 根依赖/传递包/版本与 integrity 完整`, () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    assert.equal(lock.lockfileVersion, 3, 'lockfileVersion 必须为 3')
    assert.equal(lock.name, manifest.name)
    assert.equal(lock.packages?.['']?.name, manifest.name)
    assert.equal(lock.packages?.['']?.version, manifest.version)
    assert.deepEqual(
      lock.packages[''].dependencies,
      expected,
      `leg ${leg} lockfile 根依赖必须与 workflow matrix 完全一致`,
    )

    const packageKeys = Object.keys(lock.packages).filter(key => key !== '')
    assert.ok(packageKeys.length >= 60, `leg ${leg} lockfile 必须包含完整传递依赖，当前仅 ${packageKeys.length} 个包`)
    assert.equal(Object.keys(lock.dependencies ?? {}).length, 0, 'lockfile v3 不应同时携带旧的 dependencies 字段')

    for (const [name, spec] of Object.entries(expected)) {
      const locked = lock.packages[`node_modules/${name}`]
      assert.ok(locked, `leg ${leg} lockfile 缺少根包 ${name}`)
      assert.equal(locked.version, spec, `${name} 锁定版本 ${locked.version} 与 pin ${spec} 不一致`)
      assert.match(locked.integrity ?? '', /^sha512-[A-Za-z0-9+/=]+$/, `${name} 缺少 sha512 integrity`)
      assert.ok(locked.resolved.startsWith(OFFICIAL_REGISTRY_PREFIX), `${name} 必须解析到 npm 官方源`)
    }

    // 关键传递包：即使根包 pin 不变，这些依赖漂移也会破坏宿主契约/兼容性。
    for (const transitive of [
      '@deepseek-ai/dsh-session-format',
      '@deepseek-ai/dsh-session-format-v0-to-v1',
      '@deepseek-ai/dsh-session-format-v1-to-v2',
      '@deepseek-ai/dsh-session-format-v2-to-v3',
      '@deepseek-ai/dsh-session-persistence',
      '@deepseek-ai/dsh-session-projection',
    ]) {
      const locked = lock.packages[`node_modules/${transitive}`]
      assert.ok(locked, `leg ${leg} lockfile 缺少关键传递包 ${transitive}`)
      assert.equal(locked.version, entry.host, `传递包 ${transitive} 版本应跟随宿主 pin ${entry.host}`)
      assert.match(locked.integrity ?? '', /^sha512-/, `${transitive} 缺少 sha512 integrity`)
    }
    for (const transitive of ['semver', 'yaml', 'zod']) {
      const locked = lock.packages[`node_modules/${transitive}`]
      assert.ok(locked, `leg ${leg} lockfile 缺少第三方传递包 ${transitive}`)
      assert.match(locked.integrity ?? '', /^sha512-/, `${transitive} 缺少 sha512 integrity`)
    }
    assert.equal(
      lock.packages['node_modules/@deepseek-ai/cordis-plugin-group']?.version,
      entry.cordisPlugins,
      'cordis-plugin-group 锁定版本必须等于 matrix.cordisPlugins',
    )

    for (const key of packageKeys) {
      const entryInfo = lock.packages[key]
      assert.ok(
        entryInfo.integrity && /^sha512-/.test(entryInfo.integrity),
        `leg ${leg} ${key} 缺少 sha512 integrity`,
      )
      assert.ok(
        typeof entryInfo.resolved === 'string' && entryInfo.resolved.startsWith(OFFICIAL_REGISTRY_PREFIX),
        `leg ${leg} ${key} 的 resolved 必须指向 npm 官方源，实际 ${entryInfo.resolved}`,
      )
      assert.ok(!entryInfo.link, `leg ${leg} ${key} 不应是本地 link 依赖`)
    }
  })

  test(`leg ${leg}: lockfile 不含本机路径、token 或非官方 registry`, () => {
    const text = fs.readFileSync(lockPath, 'utf8')
    for (const forbidden of [
      '/home/',
      '/Users/',
      'file:',
      'localhost',
      '127.0.0.1',
      'http://',
      'registry.npmmirror.com',
      '_authToken',
      '_auth',
      'Bearer ',
    ]) {
      assert.ok(!text.includes(forbidden), `leg ${leg} lockfile 不得包含 ${JSON.stringify(forbidden)}`)
    }
    assert.doesNotMatch(text, /\bnpm_[A-Za-z0-9]{8,}/, `leg ${leg} lockfile 不得包含 npm token`)
  })
}
