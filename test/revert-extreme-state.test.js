/**
 * 0.68.3 · 回撤的**极端会话状态**：日志损坏 / 只读 / 会话不存在 / 并发。
 *
 * 不变量：无论哪种极端条件，都满足「要么成功且日志仍密集递增，要么 4xx 且日志
 * 逐字节不变」，绝不允许出现第三种结果（半帧 / 空 marker / 卡死）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-extreme-state-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, readSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { apply } = await import('../src/index.js')

const BASE = 1797400000000
function buildEvents(turns = 4) {
  const out = []
  let seq = 0
  const push = (t, d, x) => out.push({ type: t, seq: seq++, time: BASE + seq, data: d, ...(x || {}) })
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push('system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
  for (let t = 1; t <= turns; t++) {
    if (t > 1) {
      push('step/end', { turn: t - 1, step: 1 })
      push('turn/end', { turn: t - 1, reason: { kind: 'completed' } })
      push('turn/start', { turn: t })
      push('step/start', { turn: t, step: 1 })
    }
    push('user/message', { turn: t, step: 1, message: { id: 'u' + t, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问 ' + t }] } }, { surfaceOp: 'append' })
    push('assistant/message', { turn: t, step: 1, message: { id: 'a' + t, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'p' }, content: [{ type: 'text', text: '答 ' + t }] } }, { surfaceOp: 'append' })
  }
  return out
}

/** 造一个会话；`mutate(events)` 可用于制造损坏。 */
function seed(sid, { mutate, writeRaw } = {}) {
  const dir = path.join(HOME, 'sessions', 'proj', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const evts = buildEvents()
  const writable = mutate ? mutate(evts) : evts
  const buf = encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/extreme-state', isSeeded: false, delegationDepth: 0 }, writable)
  fs.writeFileSync(logPath, writeRaw ? writeRaw(buf) : buf)
  return { dir, logPath, evts }
}

function boot() {
  const routes = new Map()
  const services = {
    webServer: { register: s => (routes.set(s.path, s.handler), () => {}) },
    connection: { requestRejection: () => false },
    sessions: { get: () => undefined, flush: async () => {} },
    agents: { get: () => undefined },
    workspaceRegistry: { archivedSessionIds: [], archiveSession: async () => {}, unarchiveSession: async () => {} },
  }
  const ctx = { effect: f => (typeof f === 'function' ? f() : f), get: n => services[n], inject: (_d, f) => f(ctx), on: () => () => {} }
  const log = console.log
  console.log = () => {}
  try {
    apply(ctx)
  } finally {
    console.log = log
  }
  return routes
}
const routes = boot()
async function call(method, url, body) {
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, '路由未注册: ' + url)
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3799', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
    },
  }
  const res = { status: null, body: null, writeHead(s) { this.status = s }, end(p) { this.body = p === undefined ? undefined : JSON.parse(p) } }
  await handler(req, res)
  return res
}
const post = (p, b) => call('POST', p, JSON.stringify(b))
const bytes = f => fs.readFileSync(f)

test('日志 duplicate seq（已损坏）→ 409，且不再写入任何字节', async () => {
  const sid = 'session-aaaa0001-0000-4000-8000-000000000001'
  const { logPath, evts } = seed(sid, {
    mutate: list => {
      // 制造 duplicate：把最后一条的 seq 改成与前一条相同
      const out = list.slice()
      out[out.length - 1] = { ...out[out.length - 1], seq: out[out.length - 2].seq }
      return out
    },
  })
  const target = evts.find(e => e.type === 'user/message').seq
  const before = bytes(logPath)
  const res = await post('/api/message-ops/revert', { sessionId: sid, seq: target })
  assert.equal(res.status, 409, JSON.stringify(res.body))
  assert.deepEqual(bytes(logPath), before, '损坏日志上被拒绝时不得再写')
})

test('缺 header 的日志 → 4xx（不是 500），且不创建伪造 header', async () => {
  const sid = 'session-aaaa0002-0000-4000-8000-000000000002'
  const { logPath } = seed(sid, { writeRaw: () => Buffer.from('not-a-zstd-frame') })
  const before = bytes(logPath)
  const res = await post('/api/message-ops/revert', { sessionId: sid, seq: 3 })
  assert.ok(res.status >= 400 && res.status < 500, '必须 4xx（实际 ' + res.status + '）')
  assert.deepEqual(bytes(logPath), before)
})

test('会话不存在 → 404，且不创建目录', async () => {
  const sid = 'session-aaaa0003-0000-4000-8000-000000000003'
  const res = await post('/api/message-ops/revert', { sessionId: sid, seq: 3 })
  assert.equal(res.status, 404, JSON.stringify(res.body))
  assert.equal(fs.existsSync(path.join(HOME, 'sessions', 'proj', sid)), false, '不得为空会话创建目录')
})

test('日志不可读（chmod 000）→ 403/4xx，且不改文件', async () => {
  const sid = 'session-aaaa0004-0000-4000-8000-000000000004'
  const { logPath, evts } = seed(sid)
  const target = evts.find(e => e.type === 'user/message').seq
  fs.chmodSync(logPath, 0o000)
  try {
    const res = await post('/api/message-ops/revert', { sessionId: sid, seq: target })
    assert.ok(res.status >= 400 && res.status < 500, '权限错误必须 4xx（实际 ' + res.status + '）')
  } finally {
    fs.chmodSync(logPath, 0o600)
  }
  // 恢复权限后必须还能正常写（不因一次失败而「记仇」）
  const ok = await post('/api/message-ops/revert', { sessionId: sid, seq: target })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(checkEventSeqDensity(readSessionFile(logPath).events).ok, true)
})

test('并发 5 个不同 seq 的回撤：全部成功或 409，日志仍密集递增', async () => {
  const sid = 'session-aaaa0005-0000-4000-8000-000000000005'
  const { logPath, evts } = seed(sid, {})
  // 复制一份，避免共用同一个 events 数组被改
  const users = evts.filter(e => e.type === 'user/message').map(e => e.seq)
  const results = await Promise.all(users.slice(0, 4).map(seq => post('/api/message-ops/revert', { sessionId: sid, seq })))
  const statuses = results.map(r => r.status)
  assert.ok(statuses.every(s => s === 200 || s === 409), '并发结果只能是成功或 409：' + statuses.join(','))
  assert.ok(statuses.some(s => s === 200), '至少一次成功')
  assert.equal(checkEventSeqDensity(readSessionFile(logPath).events).ok, true, '并发写后必须仍密集递增')
})

test('并发同一 seq 五次：只成功一次，其余 409，日志只有一条 marker', async () => {
  const sid = 'session-aaaa0006-0000-4000-8000-000000000006'
  const { logPath, evts } = seed(sid, {})
  const target = evts.find(e => e.type === 'user/message').seq
  const results = await Promise.all(Array.from({ length: 5 }, () => post('/api/message-ops/revert', { sessionId: sid, seq: target })))
  const ok = results.filter(r => r.status === 200).length
  const conflict = results.filter(r => r.status === 409).length
  assert.equal(ok, 1, '同一目标只能成功一次（实际 ' + ok + '）')
  assert.equal(ok + conflict, 5, '其余必须是 409：' + results.map(r => r.status).join(','))
  const markers = readSessionFile(logPath).events.filter(e => e.data && e.data.opsMarker)
  assert.equal(markers.length, 1, '只允许一条 marker')
  assert.equal(checkEventSeqDensity(readSessionFile(logPath).events).ok, true)
})
