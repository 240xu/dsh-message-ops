#!/usr/bin/env node
/**
 * CI helper: fail unless a Node TAP test run has zero failures/skips.
 *
 * Usage: node scripts/check-host-contract-tap.mjs <tap-file> [min-tests]
 */
import fs from 'node:fs'

const [file, minArg] = process.argv.slice(2)
if (!file) {
  console.error('usage: node scripts/check-host-contract-tap.mjs <tap-file> [min-tests]')
  process.exit(2)
}
const minTests = minArg === undefined ? 1 : Number(minArg)
if (!Number.isInteger(minTests) || minTests < 0) {
  console.error(`invalid min-tests: ${minArg}`)
  process.exit(2)
}
const text = fs.readFileSync(file, 'utf8')
const summary = name => {
  const m = new RegExp(`^# ${name} (\\d+)$`, 'm').exec(text)
  return m ? Number(m[1]) : null
}
const tests = summary('tests')
const pass = summary('pass')
const fail = summary('fail')
const skipped = summary('skipped')
const cancelled = summary('cancelled')
console.log(`host-contract TAP summary: tests=${tests} pass=${pass} fail=${fail} skipped=${skipped} cancelled=${cancelled} (min ${minTests})`)
if (tests === null || pass === null || fail === null || skipped === null) {
  console.error('TAP summary not found (did the test runner start?)')
  process.exit(1)
}
if (tests < minTests) {
  console.error(`expected at least ${minTests} tests, got ${tests}`)
  process.exit(1)
}
if (fail !== 0 || skipped !== 0 || cancelled !== 0 || pass !== tests) {
  console.error(`host contract tests must have pass === tests, fail === 0, skipped === 0, cancelled === 0; got tests=${tests} pass=${pass} fail=${fail} skipped=${skipped} cancelled=${cancelled}`)
  process.exit(1)
}
const skipLines = text.split('\n').filter(line => /^not ok .*# SKIP\b/.test(line) || /^ok .*# SKIP\b/.test(line))
if (skipLines.length > 0) {
  console.error(`TAP contains SKIP entries:\n${skipLines.join('\n')}`)
  process.exit(1)
}
