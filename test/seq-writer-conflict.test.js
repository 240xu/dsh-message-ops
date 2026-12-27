/**
 * 0.66.0 · 「插件与宿主各自写同一份日志」的写前冲突检测。
 *
 * 真机事故（session-9e58e4b7，2026-12-02 20:01）：
 *   20:01:12 宿主写 `session/end-seed` seq **24059**
 *   20:01:20 插件按「读盘时的 max=24058」发号，写出 `turn/start seq 24059` ← 撞号
 *   20:01:34 另一次走 live 路径，按引擎内存 max=24059 发号写出 24060..24065 ← 再撞
 * 结果：整份日志 duplicate seq，宿主判 not dense，此后该会话消息级写全部 409。
 *
 * 本文件锁两条防线：
 *   ① 磁盘路径：读盘→规划→追加之间若磁盘被追加，重新读盘重规划（最多 3 次）；
 *   ② live 路径：磁盘领先于宿主内存时直接 409，绝不让引擎按旧序号重发。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-seq-conflict-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')
const { OpsError } = await import('../src/ops-core.js')

const SID = 'session-6c000000-0000-4000-8000-000000000001'
const LOG = path.join(HOME, 'sessions', 'proj-conflict', SID, 'session.v4.jsonl.zstd')
const BASE = 1798000000000

function events(turns = 2) {
  const out = []
  let seq = 0
  const push = (type, data, extra) => out.push({ type, seq: seq++, time: BASE + seq, data, ...(extra || {}) })
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push(
    'system/message',
    { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } },
    { surfaceOp: 'append' },
  )
  for (let turn = 1; turn <= turns; turn++) {
    if (turn > 1) {
      push('step/end', { turn: turn - 1, step: 1 })
      push('turn/end', { turn: turn - 1, reason: { kind: 'completed' } })
      push('turn/start', { turn })
      push('step/start', { turn, step: 1 })
    }
    push('user/message', { turn, step: 1, message: { id: 'u' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问 ' + turn }] } }, { surfaceOp: 'append' })
    push('assistant/message', { turn, step: 1, message: { id: 'a' + turn, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'p' }, content: [{ type: 'text', text: '答 ' + turn }] } }, { surfaceOp: 'append' })
  }
  return out
}

function writeLog(evts) {
  fs.mkdirSync(path.dirname(LOG), { recursive: true })
  fs.writeFileSync(LOG, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/conflict', isSeeded: false, delegationDepth: 0 }, evts))
  return evts
}

/** 模拟宿主：直接往文件里追加一帧（绕过插件的一切锁）。 */
function appendForeign(evts) {
  const current = readSessionFile(LOG)
  const max = current.events[current.events.length - 1].seq
  const foreign = [{ type: 'session/end-seed', seq: max + 1, time: BASE + max + 1, data: { boundary: max } }]
  fs.writeFileSync(LOG, encodeSessionFile(current.header, current.events.concat(foreign)))
  return foreign[0]
}

const diskCtx = { get: () => undefined }

test.before(() => {
  _internals.setPreAppendHookForTests(null)
  _internals.setHostFlushWaitMs(0)
  _internals.clearPendingLiveWrites()
})

test('磁盘路径：读盘后宿主插入一批事件 → 重新规划，不撞号（写后日志仍密集）', async () => {
  const evts = writeLog(events(2))
  const target = evts.find(e => e.type === 'user/message').seq
  let injected = null
  let attempts = 0
  _internals.setPreAppendHookForTests(({ attempt }) => {
    attempts = attempt
    if (attempt === 1 && !injected) injected = appendForeign()
  })
  try {
    const out = await _internals.opsCommit(diskCtx, 'revert', SID, target)
    assert.equal(attempts, 2, '第一次冲突后必须重试（重读重规划）')
    assert.ok(injected, '钩子必须真的插入了宿主事件')
    const after = readSessionFile(LOG)
    assert.equal(checkEventSeqDensity(after.events).ok, true, '写后必须密集递增（不得 duplicate）')
    const marker = after.events.find(e => e.seq === out.eventSeq)
    assert.ok(marker, '返回的 marker seq 必须真实存在')
    assert.equal(marker.seq, injected.seq + 1, 'marker 必须排在宿主那条之后')
  } finally {
    _internals.setPreAppendHookForTests(null)
  }
})

test('磁盘路径：连续冲突超过重试上限 → 409，且日志零写入', async () => {
  const evts = writeLog(events(2))
  const target = evts.find(e => e.type === 'user/message').seq
  const sizeBefore = fs.statSync(LOG).size
  _internals.setPreAppendHookForTests(() => {
    appendForeign()
  })
  try {
    await assert.rejects(
      () => _internals.opsCommit(diskCtx, 'revert', SID, target),
      err => err instanceof OpsError && err.status === 409 && /changed while planning/.test(err.message),
    )
    // 只有钩子插入的那几帧，插件自己一帧都没写
    const after = readSessionFile(LOG)
    assert.equal(checkEventSeqDensity(after.events).ok, true)
    assert.ok(fs.statSync(LOG).size > sizeBefore, '（对照）钩子确实写了字节')
    assert.equal(after.events.filter(e => e.data && e.data.opsMarker).length, 0, '不得写入任何 marker')
  } finally {
    _internals.setPreAppendHookForTests(null)
  }
})

test('live 路径：磁盘领先于宿主内存 → 409，且 append 零调用', async () => {
  const evts = writeLog(events(2))
  // 宿主内存只有前 7 条；磁盘上多出一条宿主自己写的 end-seed（模拟「插件曾用磁盘
  // 路径直写 / 另一个宿主进程写过」的形态）。
  appendForeign()
  const memory = evts.filter(e => e.seq <= 6)
  const appended = []
  let cursor = 90
  const session = {
    id: SID,
    surface: { nodes: [2, 5, 6] },
    log: memory,
    append(type, data) {
      appended.push({ type, seq: cursor++, data })
      return { seq: cursor - 1 }
    },
  }
  const ctx = {
    sessions: { get: id => (id === SID ? session : undefined), list: () => [session] },
    agents: { get: id => (id === SID ? { status: 'idle' } : undefined) },
    get: n => (n === 'sessions' ? ctx.sessions : n === 'agents' ? ctx.agents : undefined),
  }
  await assert.rejects(
    () => _internals.opsCommit(ctx, 'delete', SID, 5),
    err => err instanceof OpsError && err.status === 409 && /ahead of the host/.test(err.message),
  )
  assert.deepEqual(appended, [], '检测到磁盘领先时不得写任何事件')
})

test('live 路径：磁盘与内存一致（正常态）→ 照常写', async () => {
  const evts = writeLog(events(2))
  const appended = []
  let cursor = 90
  const session = {
    id: SID,
    surface: { nodes: [2, 5, 6] },
    log: evts,
    append(type, data) {
      appended.push({ type, seq: cursor++, data })
      return { seq: cursor - 1 }
    },
  }
  const ctx = {
    sessions: { get: id => (id === SID ? session : undefined), list: () => [session] },
    agents: { get: id => (id === SID ? { status: 'idle' } : undefined) },
    get: n => (n === 'sessions' ? ctx.sessions : n === 'agents' ? ctx.agents : undefined),
  }
  const out = await _internals.opsCommit(ctx, 'delete', SID, 5)
  assert.equal(out.ok, true)
  assert.ok(appended.length > 0, '一致时必须照常写')
})
