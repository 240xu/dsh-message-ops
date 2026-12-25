/**
 * Single source of truth for resolving the Harness home directory from
 * `DSH_HOME`, matching the Host: trim, treat blank as unset, expand `~`/`~/`/
 * `~\` against `os.homedir()`, then resolve to an absolute path.
 *
 * @module dsh-home
 */
import os from 'node:os'
import path from 'node:path'

/**
 * Resolve the Harness home directory.
 * @param {NodeJS.ProcessEnv} [env] environment to read (defaults to process.env).
 * @returns {string} absolute Harness home path.
 */
export function resolveDshHome(env = process.env) {
  const raw = env ? env.DSH_HOME : undefined
  const configured = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
  const home = os.homedir()
  let base = configured ?? path.join(home, '.dsh')
  if (base === '~') base = home
  else if (base.startsWith('~/') || base.startsWith('~\\')) base = path.join(home, base.slice(2))
  else if (base.startsWith('~')) base = path.join(home, base.slice(1))
  return path.resolve(base)
}
