/**
 * 0.80.11 服务端边界残余：xproc/errors 错误映射（ENAMETOOLONG / ENOENT / EACCES / EPERM）。
 *
 * 目标：写路径上的存储/锁错误必须映射为可操作的 4xx（ENAMETOOLONG→413、ENOENT→404、
 * EACCES/EPERM→403），不能落 500「internal error」；响应体不得泄露绝对路径。
 * 既有 `errorStatusOf`/`publicErrorOf` 的通用契约（未知错误仍 500、500 脱敏）不变。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const HOME = fs.mkdtempSync('/tmp/iso-se11-edge-home-')
process.env.DSH_HOME = HOME
process.env.DSH_MESSAGE_OPS_DEBUG = ''
after(() => {
  try { fs.rmSync(HOME, { recursive: true, force: true }) } catch { /* already gone */ }
})

const { storageError, writeFailureError } = await import('../src/errors.js')
const { apply, _internals } = await import('../src/index.js')
const { encodeSessionFile } = await import('../src/session-file.js')

const CWD = '/workspace/server-edge'
const DLJ = 'application/json'

function bootMainRoutes() {
  _internals.setStageCommitDelayMsForTests(0)
  const routes = new Map()
  const host = { register(spec) { if (spec.kind === 'exact') routes.set(spec.path, spec.handler); return () => {} } }
  const connection = { requestRejection: () => false }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: n => (n === 'webServer' ? host : n === 'connection' ? connection : undefined),
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  }
  const { log, warn } = console
  console.log = () => {}
  console.warn = () => {}
  try { apply(ctx) } finally { console.log = log; console.warn = warn }
  return routes
}

const routes = bootMainRoutes()

function baseEvents(sid) {
  return [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 2, time: 1002, data: { id: 'u-' + sid, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q' }] }, surfaceOp: 'append' },
    { type: 'assistant/message', seq: 3, time: 1003, data: { turn: 1, step: 1, stream: [], message: { id: 'a-' + sid, role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'a' }] } }, surfaceOp: 'append' },
    { type: 'step/end', seq: 4, time: 1004, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: 1005, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

function seed(sid) {
  const dir = path.join(HOME, 'sessions', 'proj-server-edge', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: CWD, delegationDepth: 0 }, baseEvents(sid)))
  return logPath
}

async function postRevert(sid) {
  const payload = JSON.stringify({ sessionId: sid, seq: 2 })
  const req = {
    method: 'POST',
    url: '/api/message-ops/revert',
    headers: { host: '127.0.0.1:3099', 'content-type': DLJ },
    async *[Symbol.asyncIterator]() { yield Buffer.from(payload) },
  }
  const res = {
    status: null,
    headers: null,
    text: '',
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers || {} },
    end(text) {
      this.text = text === undefined ? '' : String(text)
      this.body = text === undefined ? null : JSON.parse(this.text)
    },
  }
  const handler = routes.get('/api/message-ops/revert')
  assert.ok(handler, 'revert route must be registered')
  await handler(req, res)
  return res
}

const code = (c, msg = c) => Object.assign(new Error(msg), { code: c })

function withOpenFailureOnLock(lockPath, makeError, fn) {
  const realOpen = fs.openSync
  let injected = 0
  fs.openSync = function patched(target, ...rest) {
    if (String(target) === lockPath) {
      injected += 1
      throw makeError()
    }
    return realOpen.call(this, target, ...rest)
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => { fs.openSync = realOpen })
    .then(result => ({ result, injected }))
}

test('错误映射：ENAMETOOLONG→413、ENOENT→404、EACCES/EPERM→403，文案不含绝对路径', () => {
  const secret = '/home/secret/.dsh/sessions/p/session.v4.jsonl.zstd'
  for (const [c, expected] of [['ENAMETOOLONG', 413], ['ENOENT', 404], ['EACCES', 403], ['EPERM', 403]]) {
    const raw = code(c, `${c}: failed on '${secret}'`)
    for (const mapped of [storageError('revert', 'the session log', raw), writeFailureError('revert', raw)]) {
      assert.equal(mapped.status, expected, `${c} 必须映射 ${expected}`)
      assert.equal(_internals.errorStatusOf(mapped), expected, `${c} 经 errorStatusOf 仍为 ${expected}`)
      if (c === 'ENAMETOOLONG' || c === 'ENOENT') {
        assert.match(String(mapped.message), new RegExp(c), '文案保留错误码便于排障')
      }
      assert.doesNotMatch(String(mapped.message), /\/home\/secret|session\.v4\.jsonl\.zstd/, '不得泄露绝对路径')
      assert.ok(String(mapped.message).length > 30, '必须给出可操作文案')
    }
  }
  // AggregateError（append + 回滚失败）不因新增映射退回 500
  const agg = new AggregateError(
    [code('ENAMETOOLONG', `ENAMETOOLONG: '${secret}'`), code('ENAMETOOLONG', `ENAMETOOLONG: '${secret}'`)],
    'failed to roll back append',
  )
  const aggMapped = writeFailureError('revert', agg)
  assert.equal(aggMapped.status, 413)
  assert.equal(_internals.errorStatusOf(aggMapped), 413)
  assert.doesNotMatch(String(aggMapped.message), /\/home\/secret/)
  // 既有 500 兜底不变
  assert.equal(_internals.errorStatusOf(code('EWHATEVER', 'unknown')), 500)
})

for (const [c, expected, phrase] of [
  ['ENAMETOOLONG', 413, /too long/i],
  ['ENOENT', 404, /not found/i],
  ['EPERM', 403, /permission denied/i],
]) {
  test(`HTTP 写路径：锁文件 open 抛 ${c} → ${expected} + 可操作文案且不泄露路径/不改日志`, async () => {
    const sid = `session-e0e0e0e0-1111-4222-8333-0000000000${c === 'ENAMETOOLONG' ? '01' : c === 'ENOENT' ? '02' : '03'}`
    const logPath = seed(sid)
    const lockPath = _internals.xprocLockPathOf(logPath)
    const before = fs.readFileSync(logPath)
    const secret = `/home/secret/${c.toLowerCase()}-internal`
    const { result: res, injected } = await withOpenFailureOnLock(
      lockPath,
      () => code(c, `${c}: cannot open '${secret}' (real path ${logPath})`),
      () => postRevert(sid),
    )
    assert.equal(injected, 1, '必须命中锁文件 open')
    assert.equal(res.status, expected, `实际响应：${res.status} ${res.text}`)
    assert.equal(res.body?.ok, false)
    assert.match(String(res.body?.error), phrase)
    if (c !== 'EPERM') assert.match(String(res.body?.error), new RegExp(c))
    assert.doesNotMatch(res.text, /\/home\/secret|\/tmp\/iso-se11|session\.v4\.jsonl\.zstd/, '响应体不得泄露路径')
    assert.deepEqual(fs.readFileSync(logPath), before, '被拒时日志不得改动')
    assert.equal(fs.existsSync(lockPath), false, '失败后不得留下锁文件')
  })
}
