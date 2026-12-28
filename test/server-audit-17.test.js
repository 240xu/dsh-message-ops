/**
 * 0.80.16 后服务端对抗审计回归（隔离目录 iso-sa17-*）。
 *
 * 覆盖本轮可证实缺陷：
 *  1. 批量删除中「子代理排在父会话前面且子项失败」时，父会话级联跳过已检查的
 *     子代理但仍删除父会话 → 留下不可见的子代理孤儿；必须 fail-closed 保留双方。
 *  2. opId 指纹把整份请求体规范化后的字符串长期存进内存 LRU（1MB 请求 = 1MB
 *     指纹 × 512 条）→ 必须固定长度摘要，同时保留 stage 后缀语义。
 *  3. opId 指纹对顶层 `__proto__` 键丢失（对象赋值触发原型 setter）→ 不同参数
 *     被误判为同一动作并返回 200 idempotent；必须视为参数冲突 409。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { makeTempDir } from './_tmp.js'

const HOME = makeTempDir('iso-sa17-main-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { deleteSessionsBatch } = await import('../src/session-batch.js')
const { apply, _internals } = await import('../src/index.js')

const ROOT = path.join(HOME, 'sessions', 'proj')
const BASE = 1797200000000
const SID = n => `session-a1700000-0000-4000-8000-${String(n).padStart(12, '0')}`

test.after(() => {
  try {
    fs.rmSync(HOME, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
})

function seed(id, header = {}, title = '会话标题') {
  const dir = path.join(ROOT, id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: BASE + 2,
      data: { id: 'u-' + id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 3, time: BASE + 3, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 4, time: BASE + 4, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 5, time: BASE + 5, data: { title, messageSeqs: [], source: { kind: 'user' } } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile(
      { type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/audit17', isSeeded: false, delegationDepth: 0, ...header },
      events,
    ),
  )
  return dir
}

function makeCtx() {
  const archived = new Set()
  const registry = {
    get archivedSessionIds() {
      return [...archived]
    },
    pinnedSessionIds: [],
    async archiveSession(id) {
      archived.add(id)
    },
    async unarchiveSession(id) {
      archived.delete(id)
    },
    async pinSession() {},
    requireState: () => ({ archivedSessionIds: [...archived], pinnedSessionIds: [] }),
    setState: async () => {},
    enqueueOperation: async fn => fn(),
    get: () => undefined,
    list: () => [],
  }
  const services = {
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    workspaceRegistry: registry,
  }
  return {
    ctx: { get: n => services[n], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} },
    archived,
  }
}

test('delete-batch：子代理排在父前且自身失败时，父级联必须 fail-closed（不留下子代理孤儿）', async () => {
  const P = SID(1)
  const C = SID(2)
  seed(P, {}, '根会话')
  seed(C, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  const { ctx } = makeCtx()
  const out = await deleteSessionsBatch(ctx, {
    items: [
      { sessionId: C, expectedTitle: '错误标题' },
      { sessionId: P, expectedTitle: '根会话' },
    ],
  })
  assert.equal(fs.existsSync(path.join(ROOT, P)), true, '父会话不得在子代理仍存在时被删除')
  assert.equal(fs.existsSync(path.join(ROOT, C)), true, '子代理保留（等待用户重试）')
  assert.equal(out.summary.deleted, 0, '零删除: ' + JSON.stringify(out.summary))
  assert.equal(out.summary.failed, 2, '子项失败 + 父项因级联子项失败而失败: ' + JSON.stringify(out.summary))
  const parentRow = out.results.find(row => row.sessionId === P && row.role === 'root')
  assert.ok(parentRow && parentRow.ok === false, '父会话必须留下失败结果行')
  assert.match(parentRow.error, /subagent/i)
})

function boot() {
  const routes = new Map()
  const { ctx } = makeCtx()
  const services = {
    webServer: { register: s => (routes.set(s.path, s.handler), () => {}) },
    connection: { requestRejection: () => false },
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    workspaceRegistry: ctx.get('workspaceRegistry'),
  }
  const fullCtx = {
    effect: f => (typeof f === 'function' ? f() : f),
    get: n => services[n],
    inject: (_d, f) => f(fullCtx),
    on: () => () => {},
  }
  const log = console.log
  const warn = console.warn
  console.log = () => {}
  console.warn = () => {}
  try {
    apply(fullCtx)
  } finally {
    console.log = log
    console.warn = warn
  }
  return { routes }
}

async function post(routes, url, body) {
  const handler = routes.get(url)
  assert.ok(handler, '路由未注册: ' + url)
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  const req = {
    method: 'POST',
    url,
    headers: { host: '127.0.0.1:3599', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(payload)
    },
  }
  const res = {
    status: null,
    body: null,
    writeHead(s) { this.status = s },
    end(p) { this.body = p === undefined ? undefined : JSON.parse(p) },
  }
  await handler(req, res)
  return res
}

test('opId 指纹：大请求体不得把整份规范化文本长期留存在 LRU 条目里', async () => {
  _internals.opIdStore.clear()
  const { routes } = boot()
  const A = SID(10)
  seed(A, {}, '大体积请求')
  const opId = 'op-pad-1'
  const res = await post(routes, '/api/message-ops/session/delete', {
    sessionId: A,
    confirmTitle: '大体积请求',
    opId,
    padding: 'x'.repeat(200_000),
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const entry = _internals.opIdStore.entries.get(opId)
  assert.ok(entry, 'opId 应已缓存')
  assert.ok(
    entry.fingerprint.length <= 256,
    `指纹必须固定长度摘要，当前长度 ${entry.fingerprint.length}`,
  )
})

test('opId 指纹：顶层 __proto__ 参数变化不得被当作同一动作（必须 409 而不是 idempotent 200）', async () => {
  _internals.opIdStore.clear()
  const { routes } = boot()
  const A = SID(20)
  seed(A, {}, '原型键会话')
  const opId = 'op-proto-1'
  const first = await post(
    routes,
    '/api/message-ops/session/delete',
    `{"sessionId":${JSON.stringify(A)},"confirmTitle":"原型键会话","opId":${JSON.stringify(opId)},"__proto__":{"variant":1}}`,
  )
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const second = await post(
    routes,
    '/api/message-ops/session/delete',
    `{"sessionId":${JSON.stringify(A)},"confirmTitle":"原型键会话","opId":${JSON.stringify(opId)},"__proto__":{"variant":2}}`,
  )
  assert.equal(second.status, 409, `不同参数必须 409: ${JSON.stringify(second.body)}`)
  assert.notEqual(second.body.idempotent, true)
})
