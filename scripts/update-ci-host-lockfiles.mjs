#!/usr/bin/env node
/**
 * Regenerate the CI host-contract lockfiles under `.github/ci-host/<leg>/`.
 *
 * Each leg's `package.json` is the source of root pins; this script runs
 * `npm install --package-lock-only` against the official npm registry so the
 * lockfile records the complete transitive tree, resolved tarball URLs, and
 * integrity hashes without installing anything. Keep the root pins in sync with
 * the `host-contract` matrix in `.github/workflows/ci.yml` before running.
 *
 * Usage:
 *   node scripts/update-ci-host-lockfiles.mjs [--leg <leg>]... [--registry <url>] [--proxy <url>]
 *
 * Proxy settings are inherited from HTTP(S)_PROXY; `--proxy` sets both upper-
 * and lower-case variants for the child npm process. `--leg` may be repeated;
 * by default every directory with a `package.json` under `.github/ci-host` is
 * regenerated.
 *
 * @module scripts/update-ci-host-lockfiles
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOST_ROOT = path.join(REPO_ROOT, '.github', 'ci-host')
const DEFAULT_REGISTRY = 'https://registry.npmjs.org'
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'

/** Parse CLI arguments, rejecting unknown flags. */
function parseArgs(argv) {
  const args = { legs: [], registry: DEFAULT_REGISTRY, proxy: null, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--leg' || arg === '--registry' || arg === '--proxy') {
      const value = argv[++i]
      if (!value || value.startsWith('--')) {
        throw new Error(`missing value for ${arg}`)
      }
      if (arg === '--leg') args.legs.push(value)
      else if (arg === '--registry') args.registry = value
      else args.proxy = value
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return args
}

/** Discover available legs from `.github/ci-host/<leg>/package.json`. */
function discoverLegs() {
  let entries = []
  try {
    entries = fs.readdirSync(HOST_ROOT, { withFileTypes: true })
  } catch {
    entries = []
  }
  return entries
    .filter(entry => entry.isDirectory() && fs.existsSync(path.join(HOST_ROOT, entry.name, 'package.json')))
    .map(entry => entry.name)
    .sort()
}

/** Run `npm install --package-lock-only` for one leg directory. */
function updateLeg(leg, { registry, proxy }) {
  const dir = path.join(HOST_ROOT, leg)
  if (!fs.existsSync(path.join(dir, 'package.json'))) {
    throw new Error(`missing .github/ci-host/${leg}/package.json`)
  }
  const env = { ...process.env }
  if (proxy) {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) env[key] = proxy
  }
  const result = spawnSync(
    NPM,
    [
      'install',
      '--package-lock-only',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      `--registry=${registry}`,
    ],
    { cwd: dir, env, stdio: 'inherit' },
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`npm install failed for ${leg} with exit status ${result.status}`)
  }
  const lockPath = path.join(dir, 'package-lock.json')
  let lock
  try {
    lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
  } catch (error) {
    throw new Error(`generated lockfile is not valid JSON: ${lockPath}: ${error.message}`)
  }
  if (lock.lockfileVersion !== 3) {
    throw new Error(`expected lockfileVersion 3 for ${leg}, got ${lock.lockfileVersion}`)
  }
  console.log(`updated .github/ci-host/${leg}/package-lock.json`)
}

let args
try {
  args = parseArgs(process.argv.slice(2))
} catch (error) {
  console.error(`update-ci-host-lockfiles: ${error.message}`)
  process.exit(2)
}
if (args.help) {
  console.log('usage: node scripts/update-ci-host-lockfiles.mjs [--leg <leg>]... [--registry <url>] [--proxy <url>]')
  process.exit(0)
}
const available = discoverLegs()
if (available.length === 0) {
  console.error('no legs found under .github/ci-host/*/package.json')
  process.exit(1)
}
const legs = args.legs.length > 0 ? [...new Set(args.legs)] : available
for (const leg of legs) {
  if (!available.includes(leg)) {
    console.error(`unknown leg "${leg}"; available: ${available.join(', ')}`)
    process.exit(1)
  }
}
try {
  for (const leg of legs) {
    updateLeg(leg, args)
  }
} catch (error) {
  console.error(`update-ci-host-lockfiles: ${error.message}`)
  process.exit(1)
}
