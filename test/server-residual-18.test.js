/**
 * 0.80.18 服务端残余回归（隔离目录 iso-sr18-*）。
 *
 * 覆盖 0.80.17 §3 列出的四项服务端残余：
 *  1. opId 指纹迭代化 + 显式深度上限/循环引用受控错误，正常参数指纹不变；
 *  2. sanitizePublicWarning 覆盖非常规 file/多重斜杠/UNC/\\?\ 路径、引号变体、
 *     控制字符、超长以及 warning 前缀（what）中的路径；
 *  3. session-trash agentRunning 在 agents.get 抛异常时保守拒绝删除（409，不落 500）；
 *  4. session-cascade truncated（深度 64 / 扫描上限）时单条与批量删除不得删根遗留孤儿。
 */
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { makeTempDir } from './_tmp.js'

const HOME = makeTempDir('iso-sr18-main-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')
const { sanitizePublicWarning } = await import('../src/errors.js')
const { deleteSessionToTrash, purgeSessionDirect } = await import('../src/session-trash.js')
const { deleteSessionsBatch } = await import('../src/session-batch.js')
const { buildLineageIndex, subagentDescendantsOf } = await import('../src/session-cascade.js')

const ROOT = path.join(HOME, 'sessions')
const BASE = 1798200000000
const SID = n => `session-f1810000-0000-4000-8000-${String(n).padStart(12, '0')}`

beforeEach(() => {
  _internals.resetCapturedServicesForTests()
  fs.rmSync(ROOT, { recursive: true, force: true })
  fs.rmSync(path.join(HOME, 'trash'), { recursive: true, force: true })
  fs.mkdirSync(path.join(ROOT, 'proj'), { recursive: true })
})

function seed(id, header = {}, title = '会话标题') {
  const dir = path.join(ROOT, 'proj', id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    {
      type: 'system/message',
      seq: 2,
      time: BASE + 2,
      data: { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 's' }] } },
      surfaceOp: 'append',
    },
    {
      type: 'user/message',
      seq: 3,
      time: BASE + 3,
      data: { turn: 1, step: 1, message: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] } },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 4, time: BASE + 4, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 6, time: BASE + 6, data: { title, messageSeqs: [], source: { kind: 'user' } } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/sr18', isSeeded: false, delegationDepth: 0, ...header }, events),
  )
  return dir
}

function makeCtx({ agentsGet } = {}) {
  const services = {
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: agentsGet || (() => undefined) },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      pinSession: async () => {},
      requireState: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }),
      setState: async () => {},
      enqueueOperation: async fn => fn(),
      get: () => undefined,
      list: () => [],
    },
  }
  return { get: n => services[n], inject: (_d, f) => f({}), effect: f => (typeof f === 'function' ? f() : f), on: () => () => {} }
}

function boot() {
  const routes = new Map()
  const ctx = makeCtx()
  const services = {
    ...Object.fromEntries(['sessions', 'agents', 'workspaceRegistry', 'sessionPersistence'].map(n => [n, ctx.get(n)])),
    webServer: { register: s => (routes.set(s.path, s.handler), () => {}) },
    connection: { requestRejection: () => false },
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

async function post(routes, url, rawBody) {
  const handler = routes.get(url)
  assert.ok(handler, '路由未注册: ' + url)
  const payload = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody)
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

// ---------------------------------------------------------------------------
// 1. opId 指纹：迭代化 + 显式深度/循环引用上限
// ---------------------------------------------------------------------------
test('opId 指纹：正常参数摘要保持不变（键排序 + sessionId 双拼写归一 + 顶层 opId 排除）', () => {
  const fp = _internals.opIdFingerprint
  assert.equal(typeof fp, 'function', '必须导出纯函数 opIdFingerprint 供直接测试')
  const body = {
    confirmTitle: 'ABC',
    nested: { z: 2, sessionId: 'session-XYZ', a: 'y' },
    sessionId: 'session-ABCDEF',
    opId: 'ignored',
  }
  assert.equal(
    fp('/api/demo', body),
    '989d5bb8b11e03a08b86e92b02ab51bd42c496638ca2c56d4061c339c0f8a312',
    '正常参数指纹必须与旧实现逐字节一致',
  )
  assert.equal(fp('/api/demo', { ...body }), fp('/api/demo', body), '确定性')
})

test('opId 指纹：5000 层嵌套与循环引用抛受控 400 而不是 RangeError/500', () => {
  const fp = _internals.opIdFingerprint
  assert.equal(typeof fp, 'function', '必须导出纯函数 opIdFingerprint')
  let deep = 'leaf'
  for (let i = 0; i < 5000; i += 1) deep = { next: deep }
  assert.throws(
    () => fp('/api/demo', { sessionId: SID(1), deep }),
    err => err && err.status === 400 && !(err instanceof RangeError) && /deep/i.test(String(err.message)),
    '超深对象必须返回受控 400，而不是栈溢出',
  )
  const circular = { sessionId: SID(2) }
  circular.self = circular
  assert.throws(
    () => fp('/api/demo', circular),
    err => err && err.status === 400 && !(err instanceof RangeError) && /circular/i.test(String(err.message)),
    '循环引用必须返回受控 400',
  )
  let large = []
  for (let i = 0; i < 20_000; i += 1) large.push(i)
  const digest = fp('/api/demo', { sessionId: SID(3), items: large })
  assert.equal(digest.length, 64, '大数组指纹仍为定长 SHA-256')
  assert.match(digest, /^[0-9a-f]{64}$/)
})

test('opId 指纹：HTTP 超深 JSON 仍返回 400（不落 500）', async () => {
  const { routes } = boot()
  _internals.opIdStore.clear()
  const deepJson = '{"next":'.repeat(5000) + '"leaf"' + '}'.repeat(5000)
  const raw = `{"sessionId":${JSON.stringify(SID(4))},"confirmTitle":"x","opId":"op-deep","deep":${deepJson}}`
  const res = await post(routes, '/api/message-ops/session/delete', raw)
  assert.equal(res.status, 400, JSON.stringify(res.body))
  assert.equal(res.body.ok, false)
})

// ---------------------------------------------------------------------------
// 2. sanitizePublicWarning 覆盖
// ---------------------------------------------------------------------------
test('sanitizePublicWarning：正常文案与已知 errno 文案保持不变', () => {
  assert.equal(sanitizePublicWarning('metadata update: something failed'), 'metadata update: something failed')
  assert.equal(
    sanitizePublicWarning("projection row: EACCES: permission denied, open '/home/secret/a.json'"),
    'projection row: permission denied; fix the permissions of the dsh data directory, then retry',
  )
  assert.equal(sanitizePublicWarning('metadata update: read /home/secret/file failed'), 'metadata update: read <path> failed')
})

test('sanitizePublicWarning：非常规 file/多重斜杠/UNC/\\\\?\\ 路径与引号变体不泄露', () => {
  const cases = [
    "metadata update: open '/tmp/secret-a.json' failed",
    "metadata update: open '///home/secret-b/a.json' failed",
    'metadata update: open "//home/secret-c/a.json" failed',
    'metadata update: open `\\\\?\\C:\\Users\\secret-d\\a.json` failed',
    'metadata update: cannot open \\\\server\\share\\secret-e.json',
    'metadata update: cannot open \\\\?\\C:\\Users\\secret-f\\a.json',
    'metadata update: cannot read file:///home/secret-g/a.json',
    'metadata update: cannot read file:////srv//secret-h/a.json',
    "metadata update: weird open `//home/secret-i/a.json` failed",
    "metadata update: EACCES: open '//srv/secret-j//a.json'",
    'metadata update: cannot open open:////home/secret-k/a.json',
  ]
  for (const input of cases) {
    const out = sanitizePublicWarning(input)
    assert.doesNotMatch(out, /secret-|home\/|srv\/|Users|server\\|C:\\/, `不得泄露路径: ${input} => ${out}`)
    assert.doesNotMatch(out, /file:\/\/|\\\\/, `不得残留非常规 URI 形态: ${input} => ${out}`)
    assert.match(out, /failed|cannot open|cannot read|permission denied/, `保留可操作原因: ${input} => ${out}`)
  }
})

test('sanitizePublicWarning：what 前缀中的路径/控制字符/超长也会被清洗且总长受限', () => {
  const pathLabel = sanitizePublicWarning(`${'/home/secret-path/'.repeat(4)}: EACCES: permission denied, open '/secret'`)
  assert.equal(pathLabel.includes('secret-path'), false, pathLabel)
  assert.match(pathLabel, /permission denied/, pathLabel)
  assert.match(pathLabel, /fix the permissions/, pathLabel)

  const ctrl = sanitizePublicWarning('metadata update: bad\u0000text\u0007\n\tend')
  assert.doesNotMatch(ctrl, /[\u0000-\u001f\u007f]/)
  assert.match(ctrl, /bad text end/)

  const long = sanitizePublicWarning(`${'label '.repeat(100)}: EACCES: permission denied`)
  assert.ok(long.length <= 280, `超长 errno warning 必须受限: ${long.length}`)
  assert.match(long, /permission denied/)

  const longPlain = sanitizePublicWarning('metadata update: ' + 'x'.repeat(2000))
  assert.ok(longPlain.length <= 280)
  assert.ok(longPlain.endsWith('...'))
})

// ---------------------------------------------------------------------------
// 3. agentRunning 异常：保守拒绝删除
// ---------------------------------------------------------------------------
test('agents.get 抛异常：回收站删除与永久删除都保守 409 且零改动', async () => {
  const P1 = SID(10)
  seed(P1, {}, '异常服务会话一')
  const ctx1 = makeCtx({ agentsGet: () => { throw new Error('agents service unavailable') } })
  await assert.rejects(
    () => deleteSessionToTrash(ctx1, P1, '异常服务会话一'),
    err => err && err.status === 409,
    '删除不得落 500，必须保守拒绝',
  )
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P1)), true, '运行状态未知时不得删除会话')

  const P2 = SID(11)
  seed(P2, {}, '异常服务会话二')
  const ctx2 = makeCtx({ agentsGet: () => { throw new Error('agents service unavailable') } })
  await assert.rejects(
    () => purgeSessionDirect(ctx2, P2, '异常服务会话二'),
    err => err && err.status === 409,
    '永久删除不得落 500，必须保守拒绝',
  )
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P2)), true, '运行状态未知时不得永久删除')
})

// ---------------------------------------------------------------------------
// 4. cascade truncated：单条/批量删除不得删根遗留更深子代理
// ---------------------------------------------------------------------------
function seedChain(n) {
  const ids = Array.from({ length: n }, (_, i) => SID(100 + i))
  for (let i = 0; i < n; i += 1) {
    seed(ids[i], i === 0 ? {} : { parentSession: ids[i - 1], origin: 'subagent', delegationDepth: i }, i === 0 ? '根会话' : `子代理 ${i}`)
  }
  return ids
}

test('cascade truncated：深度 >64 时单条回收站/永久删除都拒绝且不遗留孤儿', async () => {
  const ids = seedChain(66)
  const index = buildLineageIndex({ root: ROOT })
  const lineage = subagentDescendantsOf(index, ids[0])
  assert.equal(lineage.truncated, true, '深度超过 64 必须标记 truncated')

  const ctx = makeCtx()
  await assert.rejects(
    () => deleteSessionToTrash(ctx, ids[0], '根会话'),
    err => err && err.status === 409 && /lineage|truncat/i.test(String(err.message)),
    '单条回收站删除必须拒绝',
  )
  for (const id of ids) assert.equal(fs.existsSync(path.join(ROOT, 'proj', id)), true, `不得留下孤儿: ${id}`)

  await assert.rejects(
    () => purgeSessionDirect(ctx, ids[0], '根会话'),
    err => err && err.status === 409 && /lineage|truncat/i.test(String(err.message)),
    '单条永久删除必须拒绝',
  )
  for (const id of ids) assert.equal(fs.existsSync(path.join(ROOT, 'proj', id)), true, `永久删除不得留下孤儿: ${id}`)
})

test('cascade truncated：批量删除在扫描截断时保留根/子代理并报告 failed 与 warning', async () => {
  const P = SID(50)
  const C = SID(51)
  seed(P, {}, '根会话')
  seed(C, { parentSession: P, origin: 'subagent', delegationDepth: 1 }, '子代理')
  const out = await deleteSessionsBatch(makeCtx(), { items: [{ sessionId: P, expectedTitle: '根会话' }] }, { maxSessions: 1 })
  assert.ok(
    out.results.some(r => r.kind === 'warning' && r.warning === 'lineage-depth-truncated'),
    '仍须发出 lineage-depth-truncated warning',
  )
  assert.equal(out.summary.failed, 1, '截断时请求项必须记 failed: ' + JSON.stringify(out.summary))
  assert.equal(out.summary.deleted, 0)
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', P)), true, '根会话不得在谱系未扫描完整时删除')
  assert.equal(fs.existsSync(path.join(ROOT, 'proj', C)), true, '子代理必须保留')
  const failed = out.results.find(r => r.sessionId === P && r.ok === false)
  assert.ok(failed && failed.status === 409, '必须留下 409 失败行: ' + JSON.stringify(out.results))
})
