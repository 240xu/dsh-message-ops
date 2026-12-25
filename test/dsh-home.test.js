/**
 * DSH_HOME must resolve identically everywhere: the Host trims it, expands `~`,
 * treats blank as unset and resolves relative paths. Every plugin path helper
 * (sessions root, trash, prefs, stage) must agree with the session manager.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

const { resolveDshHome } = await import('../src/dsh-home.js')
const sessionFile = await import('../src/session-file.js')
const sessionTrash = await import('../src/session-trash.js')
const prefs = await import('../src/prefs.js')
const stageStore = await import('../src/stage-store.js')
const sessionData = await import('../src/merged/manager/session-data.js')

const ORIGINAL_HOME = process.env.DSH_HOME
const setHome = value => {
  if (value === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = value
}

test.after(() => setHome(ORIGINAL_HOME))

test('resolveDshHome: unset and blank fall back to ~/.dsh', () => {
  const fallback = path.resolve(os.homedir(), '.dsh')
  assert.equal(resolveDshHome({}), fallback)
  assert.equal(resolveDshHome({ DSH_HOME: '   ' }), fallback)
  assert.equal(resolveDshHome({ DSH_HOME: '\t\n' }), fallback)
})

test('resolveDshHome: expands ~, ~/, ~\\ and resolves relative/absolute paths', () => {
  const home = os.homedir()
  assert.equal(resolveDshHome({ DSH_HOME: '~' }), path.resolve(home))
  assert.equal(resolveDshHome({ DSH_HOME: '~/x' }), path.resolve(home, 'x'))
  assert.equal(resolveDshHome({ DSH_HOME: '~\\x' }), path.resolve(home, 'x'))
  assert.equal(resolveDshHome({ DSH_HOME: '  ~/iso-stfix-x  ' }), path.resolve(home, 'iso-stfix-x'))
  assert.equal(resolveDshHome({ DSH_HOME: 'iso-stfix-relative' }), path.resolve('iso-stfix-relative'))
  assert.equal(resolveDshHome({ DSH_HOME: ' /tmp/iso-stfix-abs ' }), path.resolve('/tmp/iso-stfix-abs'))
})

test('all path roots follow the same DSH_HOME resolution as the session manager', () => {
  const cases = ['~/iso-stfix-house', '   ', 'iso-stfix-relative-house', '/tmp/iso-stfix-absolute-house']
  try {
    for (const raw of cases) {
      setHome(raw)
      const home = sessionData.dshHome()
      assert.equal(home, resolveDshHome(process.env), `manager and helper disagree for ${JSON.stringify(raw)}`)
      assert.equal(sessionFile.sessionsRoot(), path.join(home, 'sessions'))
      assert.equal(sessionData.sessionsRoot(), path.join(home, 'sessions'))
      assert.equal(sessionTrash.trashRoot(), path.join(home, 'trash', 'session-ops'))
      assert.equal(prefs.prefsPath(), path.join(home, 'message-ops', 'prefs.json'))
      assert.equal(stageStore.stageDir(), path.join(home, 'message-ops', 'stage'))
    }
  } finally {
    setHome(ORIGINAL_HOME)
  }
})

test('path roots read DSH_HOME dynamically after import', () => {
  try {
    setHome('/tmp/iso-stfix-first')
    const first = sessionFile.sessionsRoot()
    setHome('/tmp/iso-stfix-second')
    const second = sessionFile.sessionsRoot()
    assert.equal(first, path.join('/tmp/iso-stfix-first', 'sessions'))
    assert.equal(second, path.join('/tmp/iso-stfix-second', 'sessions'))
  } finally {
    setHome(ORIGINAL_HOME)
  }
})
