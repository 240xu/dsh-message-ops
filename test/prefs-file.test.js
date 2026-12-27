/**
 * 0.64.0 · 界面偏好文件（`<DSH_HOME>/message-ops/prefs.json`）的读写契约。
 *
 * 偏好是纯界面位置配置：损坏/缺字段必须**回退默认值并保留原文件**（不能像会话日志
 * 那样 fail loud，也不能静默删用户文件）；写入必须原子（tmp + rename），不留 tmp。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-prefs-')
const { readPrefs, writePrefs, prefsPath, TRASH_LOCATIONS, DEFAULT_PREFS } = await import('../src/prefs.js')

const file = prefsPath()

test('默认值：文件不存在 → settings，且不创建文件', () => {
  assert.equal(fs.existsSync(file), false)
  assert.deepEqual(readPrefs(), { v: 1, trashLocation: 'settings' })
  assert.equal(fs.existsSync(file), false, '只读不得创建偏好文件')
})

test('写入 → 读回；目录 mode 与文件内容都是规范化后的 JSON', () => {
  const saved = writePrefs({ trashLocation: 'sidebar' })
  assert.equal(saved.trashLocation, 'sidebar')
  assert.equal(fs.existsSync(file), true)
  assert.equal(readPrefs().trashLocation, 'sidebar')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(raw, { v: 1, trashLocation: 'sidebar' })
})

test('枚举约束：非法位置回退默认；未知字段被丢弃', () => {
  fs.writeFileSync(file, JSON.stringify({ v: 1, trashLocation: 'dock', extra: 'x' }))
  assert.deepEqual(readPrefs(), { v: 1, trashLocation: 'settings' })
  assert.deepEqual(writePrefs({ garbage: true }), { v: 1, trashLocation: 'settings' })
  assert.deepEqual(TRASH_LOCATIONS, ['settings', 'sidebar', 'floating'])
})

test('损坏 JSON：回退默认值、保留原文件、不抛', () => {
  fs.writeFileSync(file, '{ not json')
  assert.deepEqual(readPrefs(), { v: 1, trashLocation: 'settings' })
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json', '损坏文件必须保留给人工查看')
})

test('写入是原子替换：不留 .tmp 残片', () => {
  writePrefs({ trashLocation: 'floating' })
  const dir = path.dirname(file)
  const tmps = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'))
  assert.deepEqual(tmps, [], 'rename 之后不得残留 tmp')
})

test('DEFAULT_PREFS 不可被调用方改坏', () => {
  assert.equal(DEFAULT_PREFS.trashLocation, 'settings')
  assert.equal(Object.isFrozen(DEFAULT_PREFS), true)
})
