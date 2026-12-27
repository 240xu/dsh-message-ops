/**
 * 0.66.2 · stage 对「会话格式」与「缓存命中」的护栏。
 *
 * 用户关心的两个问题，各用一条可执行的断言回答：
 *   ① **会话格式**：回滚标记的 `source` 必须带 `sections: []` —— 宿主的
 *      system-prompt 投影据此判定「无改动」；缺这个字段会把状态打成
 *      `needsRebuild`，宿主下一轮会重写整个系统提示节点（多一条头部 replace，
 *      且一旦 section 被丢弃就会改变提示前缀）。
 *   ② **缓存命中**：有 stage 时 `/messages?since=` 仍必须是**增量**（不得强制全量），
 *      否则「一个人点回滚 → 所有客户端的 since 缓存作废」。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-stage-cache-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, checkEventSeqDensity } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')

const SID = 'session-7d000000-0000-4000-8000-000000000001'
const BASE = 1799000000000
const MODEL = { kind: 'model', provider: 'p', model: 'p' }

function events(turns = 30) {
  const out = []
  let seq = 0
  const push = (type, data, extra) => out.push({ type, seq: seq++, time: BASE + seq, data, ...(extra || {}) })
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push(
    'system/message',
    { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt', complete: true, sections: [{ name: 'identity', order: -1000, state: 'active', contentIndex: 0 }] }, content: [{ type: 'text', text: 'You are DSH.' }] } },
    { surfaceOp: 'append' },
  )
  for (let t = 1; t <= turns; t++) {
    if (t > 1) {
      push('step/end', { turn: t - 1, step: 1 })
      push('turn/end', { turn: t - 1, reason: { kind: 'completed' } })
      push('turn/start', { turn: t })
      push('step/start', { turn: t, step: 1 })
    }
    push('user/message', { turn: t, step: 1, message: { id: 'u' + t, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问 ' + t }] } }, { surfaceOp: 'append' })
    push('assistant/message', { turn: t, step: 1, message: { id: 'a' + t, role: 'assistant', source: MODEL, content: [{ type: 'text', text: '答 ' + t }] } }, { surfaceOp: 'append' })
  }
  return out
}

const dir = path.join(HOME, 'sessions', '--tmp-stage-cache--', SID)
fs.mkdirSync(dir, { recursive: true })
const file = path.join(dir, 'session.v4.jsonl.zstd')
fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/stage-cache', isSeeded: false, delegationDepth: 0 }, events(30)))

function boot() {
  const routes = new Map()
  const services = {
    webServer: { register: spec => (routes.set(spec.path, spec.handler), () => {}) },
    connection: { requestRejection: () => false },
    sessions: { get: () => undefined, flush: async () => {} },
    agents: { get: () => undefined },
  }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: n => services[n],
    inject: (_d, fn) => fn(ctx),
    on: () => () => {},
  }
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
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3499', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
    },
  }
  const res = {
    status: null,
    body: null,
    writeHead(s) {
      this.status = s
    },
    end(p) {
      this.body = p === undefined ? undefined : JSON.parse(p)
    },
  }
  await handler(req, res)
  return res
}
const get = url => call('GET', url)
const post = (p, b) => call('POST', p, JSON.stringify(b))

test('①b 回滚 marker 落盘后仍满足格式闸（密度 + system-prompt source + 合法 sections）', async () => {
  const users = events(30).filter(e => e.type === 'user/message').map(e => e.seq)
  const target = users[0]
  const commit = await post('/api/message-ops/stage', { sessionId: SID, kind: 'revert', seq: target })
  const done = await post('/api/message-ops/stage/commit', { sessionId: SID })
  assert.equal(done.status, 200, JSON.stringify(done.body))
  const { readSessionFile } = await import('../src/session-file.js')
  const read = readSessionFile(file)
  assert.equal(checkEventSeqDensity(read.events).ok, true, '写后必须密集递增')
  const marker = read.events.find(e => e.data && e.data.opsMarker === 'message-ops/v1')
  assert.ok(marker, '必须写出 marker')
  assert.equal(marker.data.message.source.kind, 'system-prompt')
  assert.deepEqual(marker.data.message.source.sections, [], 'marker 的 source 必须带空 sections')
  assert.equal(marker.data.message.content.length, 0, 'marker 正文不进 content（避免进系统提示）')
  assert.ok(commit.status === 200)
})

test('② 有 stage 时 /messages?since= 仍是增量（不强制全量）', async () => {
  // 用**独立会话**：①b 已经把 SID 里第一条用户消息之后全部遮蔽，复用会拿不到目标。
  const SID2 = 'session-7d000000-0000-4000-8000-000000000002'
  const dir2 = path.join(HOME, 'sessions', '--tmp-stage-cache--', SID2)
  fs.mkdirSync(dir2, { recursive: true })
  const file2 = path.join(dir2, 'session.v4.jsonl.zstd')
  const ev2 = events(30).map((e, i) => ({ ...e }))
  fs.writeFileSync(file2, encodeSessionFile({ type: 'session', version: 4, id: SID2, createdAt: 1, cwd: '/tmp/stage-cache', isSeeded: false, delegationDepth: 0 }, ev2))
  const full = await get(`/api/message-ops/messages?sessionId=${SID2}`)
  assert.equal(full.status, 200)
  const cursor = full.body.cursor
  const inc = await get(`/api/message-ops/messages?sessionId=${SID2}&since=${cursor}`)
  assert.equal(inc.status, 200)
  assert.equal(inc.body.full, undefined, '无新增行时是空增量（full 不置位）')

  const users = full.body.messages.filter(m => m.role === 'user' && !m.shadowed).map(m => m.seq)
  await post('/api/message-ops/stage', { sessionId: SID2, kind: 'revert', seq: users[1] })
  const withStage = await get(`/api/message-ops/messages?sessionId=${SID2}&since=${cursor}`)
  assert.equal(withStage.status, 200)
  assert.ok(withStage.body.stage, '响应必须带 stage 摘要（客户端据此本地推导）')
  const bytes = JSON.stringify(withStage.body).length
  const fullBytes = JSON.stringify(full.body).length
  assert.ok(bytes < fullBytes / 4, `有 stage 的增量响应不得接近全量：${bytes}B vs 全量 ${fullBytes}B`)
  await post('/api/message-ops/stage/cancel', { sessionId: SID2 })
})

test('③ stage 写入可重入：同一毫秒内连续两次写入都不失败（tmp 名唯一）', async () => {
  const { writeStage, stagePath, clearStage } = await import('../src/stage-store.js')
  const ids = ['session-7d000000-0000-4000-8000-00000000000a', 'session-7d000000-0000-4000-8000-00000000000b']
  const results = []
  for (const [i, id] of ids.entries()) {
    results.push(writeStage({ sessionId: id, kind: 'revert', seq: 5 + i, ttlMs: 0 }))
  }
  // 同一会话再写一次（覆盖）：仍必须成功
  results.push(writeStage({ sessionId: ids[0], kind: 'delete', seq: 7, ttlMs: 0 }))
  assert.equal(results.length, 3)
  for (const id of ids) clearStage(id)
  // 目录里不得留下任何 tmp 垃圾
  const { stageDir } = await import('../src/stage-store.js')
  const leftovers = fs.readdirSync(stageDir()).filter(n => n.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], '不得留下 tmp 文件')
})
