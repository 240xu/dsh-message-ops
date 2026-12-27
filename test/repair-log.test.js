/**
 * 0.65.0 · 离线修复工具（scripts/repair-log.mjs）的行为锁。
 *
 * 真机事故：撞号写出的日志（duplicate seq）会让宿主判 not dense，此后该会话的
 * 消息级写全部 409。工具必须能修好它，且**默认不丢内容**（renumber 重排 + 改写
 * 交叉引用），只在显式 `--mode=truncate` 时才丢弃尾巴。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-repair-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { diagnose, applyRepair, firstAnomalyIndex, renumberEvents } = await import('../scripts/repair-log.mjs')

const HDR = { type: 'session', version: 4, id: 'session-repair', createdAt: 1, cwd: '/tmp/repair', isSeeded: false, delegationDepth: 0 }
const ev = (seq, type, data, extra) => ({ type, seq, time: 1000 + seq, data, ...(extra || {}) })

/** 造一份健康日志。 */
function healthy() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, { surfaceOp: { op: 'append' } }),
    ev(2, 'user/message', { turn: 1, step: 1, message: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [] } }, { surfaceOp: { op: 'append' } }),
    ev(3, 'assistant/message', { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'p' }, content: [] } }, { surfaceOp: { op: 'append' } }),
    ev(4, 'turn/end', { turn: 1 }),
  ]
}

/** 撞号：host 的 end-seed 与插件批次的 turn/start 抢同一个 seq。 */
function corrupted() {
  return [
    ...healthy(),
    ev(5, 'session/end-seed', { boundary: 4 }),
    ev(5, 'turn/start', { turn: 2, reason: 'message-ops' }),
    ev(6, 'step/start', { turn: 2, step: 1 }),
    ev(7, 'user/message', { turn: 2, step: 1, message: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [] } }, { surfaceOp: { op: 'append' } }),
    ev(8, 'system/message', { turn: 2, step: 1, message: { id: 'm1', role: 'system', source: { kind: 'system' }, content: [] } }, { surfaceOp: { op: 'replace', startSeq: 7, endSeq: 7 }, sourceEventSeqs: [7, 7] }),
    ev(9, 'step/end', { turn: 2, step: 1 }),
    ev(10, 'turn/end', { turn: 2 }),
  ]
}

function writeLog(name, events, header = HDR) {
  const dir = path.join(HOME, 'sessions', '--tmp-repair--', name)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, encodeSessionFile(header, events))
  return file
}

test('健康日志：diagnose 判健康，firstAnomalyIndex = -1', () => {
  const file = writeLog('session-healthy', healthy())
  const plan = diagnose(file)
  assert.equal(plan.ok, true)
  assert.equal(firstAnomalyIndex(healthy()), -1)
})

test('撞号日志：定位首个异常并给出「保留全部」的 renumber 计划', () => {
  const file = writeLog('session-corrupt', corrupted())
  const plan = diagnose(file)
  assert.equal(plan.ok, false)
  assert.equal(plan.index, 6, '异常在「seq 重复出现」的那一条（index 6，seq 仍是 5）')
  assert.equal(plan.duplicates, 1)
  assert.equal(plan.drop, corrupted().length - 6, 'truncate 计划会丢尾部')
})

test('renumber：全量保留、seq 密集、交叉引用同步改写、备份保留原件', () => {
  const file = writeLog('session-fix', corrupted())
  const before = readSessionFile(file)
  const originalBytes = fs.readFileSync(file)
  const plan = diagnose(file)
  const result = applyRepair(file, plan, 'renumber')
  const after = readSessionFile(file)

  assert.equal(result.dropped, 0, 'renumber 不得丢事件')
  assert.equal(after.events.length, before.events.length)
  assert.equal(checkEventSeqDensity(after.events).ok, true, '修完必须密集递增')
  assert.ok(fs.existsSync(result.backup), '必须留下备份')

  // marker 的 surfaceOp 与 sourceEventSeqs 必须指向**新** seq 且仍然指向那条用户消息
  const marker = after.events.find(e => e.data && e.data.message && e.data.message.id === 'm1')
  const userEvent = after.events.find(e => e.data && e.data.message && e.data.message.id === 'u2')
  assert.equal(marker.surfaceOp.startSeq, userEvent.seq, 'replace 起点必须重映射到用户消息的新 seq')
  assert.equal(marker.surfaceOp.endSeq, userEvent.seq)
  assert.deepEqual(marker.sourceEventSeqs, [userEvent.seq], '溯源数组去重并重映射')

  // 备份必须是**原始字节**（不是重新编码的），否则用户回滚时会拿到另一份文件
  assert.deepEqual(fs.readFileSync(result.backup), originalBytes)
})

test('truncate：只保留异常之前的事件（显式选择才丢尾部）', () => {
  const file = writeLog('session-trunc', corrupted())
  const plan = diagnose(file)
  const result = applyRepair(file, plan, 'truncate')
  const after = readSessionFile(file)
  assert.equal(after.events.length, plan.keep)
  assert.equal(result.dropped, plan.drop)
  assert.equal(checkEventSeqDensity(after.events).ok, true)
})

test('renumberEvents：重复旧 seq 的引用解析到首次出现，且不修改入参', () => {
  const source = corrupted()
  const snapshot = JSON.stringify(source)
  const { events, map } = renumberEvents(source)
  assert.equal(JSON.stringify(source), snapshot, '不得原地修改')
  assert.equal(map.get(5), 5, '首次出现的旧 seq 5 → 新 5')
  assert.equal(events[6].seq, 6)
  assert.equal(events[5].seq, 5)
  assert.equal(checkEventSeqDensity(events).ok, true)
})
