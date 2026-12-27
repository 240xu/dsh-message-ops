/**
 * HTTP 路由胶水测试（0.36.0）：注册表 + 围栏 + 方法/参数/错误映射。
 *
 * 不启动真实服务器：用假 webServer 捕获 apply() 注册的 handler，直接喂 req/res。
 * 覆盖真实机器不便稳定复现的分支（405 / 415 / 400 / 404 / 空回收站）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('mops-routes-')

const { apply, _internals } = await import('../src/index.js')
const { encodeSessionFile, OpsError } = await import('../src/session-file.js')

const SID = 'session-12345678-1111-4222-8333-444455556666'
const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-routes', SID)
fs.mkdirSync(dir, { recursive: true })
const events = [
  { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
  { type: 'user/message', seq: 2, time: 3, data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }, surfaceOp: 'append' },
  { type: 'assistant/message', seq: 3, time: 4, data: { turn: 1, step: 1, stream: [], message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 't', model: 't' }, content: [{ type: 'text', text: 'yo' }] } }, surfaceOp: 'append' },
  { type: 'step/end', seq: 4, time: 5, data: { turn: 1, step: 1 } },
  { type: 'turn/end', seq: 5, time: 6, data: { turn: 1, reason: { kind: 'completed' } } },
]
fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp/routes', delegationDepth: 0 }, events))

/** 假 webServer + 假 ctx：apply() 注册的 handler 全部捕获。 */
function boot() {
  const routes = new Map()
  const host = { register: spec => { routes.set(spec.path, spec.handler); return () => {} } }
  const connection = { requestRejection: () => false }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: n => (n === 'webServer' ? host : n === 'connection' ? connection : undefined),
    inject: (_deps, fn) => fn(ctx),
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

function call(method, url, { headers = {}, body } = {}) {
  const req = { method, url, headers: { host: '127.0.0.1:3099', ...headers }, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(body) } }
  const res = {
    status: null,
    payload: null,
    writeHead(status) { this.status = status },
    end(payload) { this.payload = payload === undefined ? undefined : JSON.parse(payload) },
  }
  const pathname = url.split('?')[0]
  const handler = routes.get(pathname)
  assert.ok(handler, `路由未注册: ${pathname}`)
  return handler(req, res).then(() => res)
}

test('GET /messages：正常列表 + 缺 sessionId 400 + 未知会话 404', async () => {
  const ok = await call('GET', `/api/message-ops/messages?sessionId=${SID}`)
  assert.equal(ok.status, 200)
  assert.equal(ok.payload.ok, true)
  assert.equal(ok.payload.messages.length, 2)

  const bad = await call('GET', '/api/message-ops/messages')
  assert.equal(bad.status, 400)
  assert.match(bad.payload.error, /invalid sessionId/)

  const missing = await call('GET', '/api/message-ops/messages?sessionId=session-99999999-1111-4222-8333-444455556666')
  assert.equal(missing.status, 404)
})

test('POST 路由用 GET 方法 → 405（不读 body）', async () => {
  const r = await call('GET', '/api/message-ops/revert')
  assert.equal(r.status, 405)
  assert.equal(r.payload.ok, false)
})

test('POST 缺 content-type → 415；JSON 解析失败 → 400', async () => {
  const noType = await call('POST', '/api/message-ops/delete', { body: '{}' })
  assert.equal(noType.status, 415)
  assert.match(noType.payload.error, /content-type/)

  const badJson = await call('POST', '/api/message-ops/delete', { headers: { 'content-type': 'application/json' }, body: '{oops' })
  assert.equal(badJson.status, 400)
})

test('GET /search：缺 q 400；GET /text：seq=0 404、非整数 400', async () => {
  const s = await call('GET', `/api/message-ops/search?sessionId=${SID}`)
  assert.equal(s.status, 400)
  assert.match(s.payload.error, /query is required/)

  const t0 = await call('GET', `/api/message-ops/text?sessionId=${SID}&seq=0`)
  assert.equal(t0.status, 404)
  const tBad = await call('GET', `/api/message-ops/text?sessionId=${SID}&seq=x`)
  assert.equal(tBad.status, 400)
  const tOk = await call('GET', `/api/message-ops/text?sessionId=${SID}&seq=2`)
  assert.equal(tOk.status, 200)
  assert.match(tOk.payload.text, /hi/)
})

test('GET /session/trash：空回收站 200 []（零副作用）', async () => {
  const r = await call('GET', '/api/message-ops/session/trash')
  assert.equal(r.status, 200)
  assert.deepEqual(r.payload, { ok: true, entries: [] })
})

test('POST /session/purge：非法 trashId 400，不存在的 404', async () => {
  const bad = await call('POST', '/api/message-ops/session/purge', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ trashId: '../../etc' }),
  })
  assert.equal(bad.status, 400)
  const missing = await call('POST', '/api/message-ops/session/purge', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ trashId: '1790000000000-deadbeef' }),
  })
  assert.equal(missing.status, 404)
})

test('响应头：no-store + nosniff + JSON', async () => {
  const res = { status: null, headers: null, writeHead(status, headers) { this.status = status; this.headers = headers }, end(payload) { this.payload = payload } }
  const req = { method: 'GET', url: `/api/message-ops/messages?sessionId=${SID}`, headers: { host: '127.0.0.1:3099' }, async *[Symbol.asyncIterator]() {} }
  await routes.get('/api/message-ops/messages')(req, res)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
})

test('错误映射：引擎/宿主契约拒绝 → 409，未知错误仍 500，OpsError 尊重自带状态', () => {
  // srv-audit D13/D17：README 承诺引擎拒绝是 409；客户端也靠状态码区分「可重试/
  // 已失效」。旧实现只认 OpsError，其余一律 500。
  const { errorStatusOf } = _internals
  const cases = {
    'session event "system/message" carries an invalid replace surfaceOp; sourceEventSeqs missing 4, 5': 409,
    'turn/start does not open the expected turn': 409,
    'step/end does not match an open turn and step': 409,
    'surface replace sourceEventSeqs must include every shadowed surface node': 409,
    'session event at seq 3 lacks an identified message': 409,
    'empty or header-less session log': 409,
    boom: 500,
    'socket hang up': 500,
  }
  for (const [message, status] of Object.entries(cases)) {
    assert.equal(errorStatusOf(new Error(message)), status, message)
  }
  // OpsError 是真正的类实例（instanceof 判定），不能只伪造 name
  assert.equal(errorStatusOf(new OpsError('invalid seq', 400)), 400, 'OpsError 自带状态优先')
  assert.equal(errorStatusOf(new OpsError('session not found', 404)), 404)
})

test('参数严格化：seq/limit 必须纯整数、discard 必须布尔（srv-audit D18/D20）', async () => {
  // GET /text：3abc / 1e3 / 空 都不再被 parseInt 静默截断
  for (const bad of ['3abc', '1e3', '', '-']) {
    const res = await call('GET', '/api/message-ops/text?sessionId=' + SID + '&seq=' + encodeURIComponent(bad))
    assert.equal(res.status, 400, 'seq=' + JSON.stringify(bad) + ' 必须 400，实际 ' + res.status)
  }
  const okSeq = await call('GET', '/api/message-ops/text?sessionId=' + SID + '&seq=2')
  assert.equal(okSeq.status, 200, '合法 seq 仍 200')
  // /search limit
  const badLimit = await call('GET', '/api/message-ops/search?sessionId=' + SID + '&q=x&limit=50abc')
  assert.equal(badLimit.status, 400)
  // POST /restore discard 非布尔
  for (const bad of ['true', 1, '0']) {
    const res = await call('POST', '/api/message-ops/restore', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: SID, seq: 2, discard: bad }) })
    assert.equal(res.status, 400, 'discard=' + JSON.stringify(bad) + ' 必须 400，实际 ' + res.status)
  }
})

test('seq 不存在 → 404；存在但不可见 → 409（srv-audit D19）', async () => {
  // 旧实现两者都报 409「not visible」；现在与 /text 口径一致：不存在 = 404。
  const missing = await call('POST', '/api/message-ops/delete', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: SID, seq: 999 }) })
  assert.equal(missing.status, 404, '不存在的 seq 必须 404，实际: ' + missing.status + ' ' + JSON.stringify(missing.payload))
  assert.match(String(missing.payload && missing.payload.error), /not found/)
  // 结构事件（turn/start 不是 surface 消息）存在但不可见 → 409
  const invisible = await call('POST', '/api/message-ops/delete', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: SID, seq: 0 }) })
  assert.equal(invisible.status, 409, '存在但不可见必须 409，实际: ' + invisible.status)
  assert.match(String(invisible.payload && invisible.payload.error), /not visible|not a message|host surface rewrite/)
})

test('错误体不泄露内部信息：500 只说 internal error，OpsError 去掉 [resolve:] 诊断（P3）', () => {
  const { publicErrorOf } = _internals
  // 500：绝对路径/内部标识不得进响应体，但完整信息必须进日志
  const errs = []
  const origErr = console.error
  console.error = (...args) => errs.push(args.join(' '))
  try {
    const pub = publicErrorOf(new Error("ENOENT: no such file or directory, open '/home/x/.dsh/secret'"), 500)
    assert.equal(pub.status, 500)
    assert.equal(pub.error, 'internal error (details in the dsh server log)')
    assert.doesNotMatch(pub.error, /\/home\/|ENOENT|secret/)
    assert.ok(errs.some(l => l.includes('/home/x/.dsh/secret')), '完整信息必须进日志')
  } finally {
    console.error = origErr
  }
  // 领域错误保留语义，但剥掉尾部内部诊断（诊断进 warn 日志）
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => warns.push(args.join(' '))
  try {
    const pub = publicErrorOf(new OpsError('seq 9 not visible on current surface [resolve: hit via captured.get session-abc]', 409), 409)
    assert.equal(pub.status, 409)
    assert.equal(pub.error, 'seq 9 not visible on current surface', '响应体不得带内部诊断')
    assert.ok(warns.some(l => l.includes('hit via captured.get')), '诊断必须留在日志')
  } finally {
    console.warn = origWarn
  }
})

test('损坏日志映射 409 且脱敏，不再落 500（srv-audit E20）', () => {
  const { errorStatusOf, publicErrorOf } = _internals
  const warns = []
  const origWarn = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  try {
    // 宿主 workspace 校验器原文（带绝对路径）
    const hostErr = new Error('corrupt session log "/home/x/.dsh/sessions/p/session-abc/session.v4.jsonl.zstd": header id and cwd disagree')
    const pub = publicErrorOf(hostErr, errorStatusOf(hostErr))
    assert.equal(pub.status, 409, '状态问题 → 409，不是 500')
    assert.doesNotMatch(pub.error, /\/home\/x\/|\.zstd/, '响应体不得带绝对路径/文件名')
    assert.match(pub.error, /corrupt or unreadable/)
    assert.ok(warns.some(l => l.includes('/home/x/.dsh')), '原始诊断进日志')
    // 读取层其它坏日志文案也归 409
    for (const msg of ['empty or header-less session log', 'invalid zstd frame at offset 12', 'unsupported session version 2']) {
      assert.equal(errorStatusOf(new Error(msg)), 409, msg)
    }
    // 真正未知错误仍是 500 + internal error
    assert.equal(errorStatusOf(new Error('boom')), 500)
  } finally {
    console.warn = origWarn
  }
})

test('POST /restore：upToSeq 必须是安全整数 → 否则 400（不得强转成「猜出来的轮次」）', async () => {
  const headers = { 'content-type': 'application/json' }
  // 0.33.2：upToSeq 只能是安全整数。旧实现用 Number() 强转，"2"/true/[] 都会被接受，
  // 于是「恢复到第 2 轮」变成「恢复到 playground 猜出来的某轮」。
  // （discard 必须布尔的同口径校验由「参数严格化」用例覆盖，这里只补 upToSeq 这条。）
  for (const bad of ['2', true, 2.5, [2]]) {
    const r = await call('POST', '/api/message-ops/restore', {
      headers,
      body: JSON.stringify({ sessionId: SID, seq: 2, upToSeq: bad }),
    })
    assert.equal(r.status, 400, `upToSeq=${JSON.stringify(bad)} 必须 400（实际 ${r.status}: ${JSON.stringify(r.payload)}）`)
    assert.match(r.payload.error, /invalid upToSeq/, '必须点名 upToSeq 非法')
  }
  // 不传 / null 是合法形状（整段恢复），不得被这条校验误伤。
  const nullOk = await call('POST', '/api/message-ops/restore', { headers, body: JSON.stringify({ sessionId: SID, seq: 999, upToSeq: null }) })
  assert.equal(nullOk.status, 404, '形状合法时进入业务层（seq 不存在 → 404），而不是 400')
})
