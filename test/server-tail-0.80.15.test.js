/**
 * 0.80.15 服务端残余回归（隔离目录 iso-st15-*）。
 *
 * 覆盖：
 *  1. 批量 opId 规范指纹：items[].sessionId 双拼写命中首次结果；真改参数/跨端点/跨会话仍 409；
 *     restore-batch 同参数幂等与改参数 409；
 *  2. purge 损坏条目/批量清空 warnings 脱敏：不含绝对路径/原始 EACCES 路径，保留错误码与修复指引；
 *  3. xproc janitor 覆盖历史/手工 `.mops-write.lock.dead-*`（lstat 普通文件、symlink/目录不动、
 *     >1h、上限、并发/新文件安全）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { makeTempDir } from './_tmp.js'

const HOME = makeTempDir('iso-st15-home-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')
const { purgeTrash, purgeAllTrash } = await import('../src/session-trash.js')
const { withXprocLock, xprocLockPathOf, sweepDeadXprocClaims } = await import('../src/xproc-lock.js')
const { withWriteLock } = await import('../src/write-lock.js')

const SID = n => `session-aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`
const BASE = 1797100000000

function seed(id, title) {
  const dir = path.join(HOME, 'sessions', 'proj', id)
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
      { type: 'session', version: 4, id, createdAt: 1, cwd: '/tmp/tail', isSeeded: false, delegationDepth: 0 },
      events,
    ),
  )
  return dir
}

function boot() {
  const routes = new Map()
  const registry = {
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
  }
  const services = {
    webServer: { register: s => (routes.set(s.path, s.handler), () => {}) },
    connection: { requestRejection: () => false },
    sessions: { get: () => undefined, flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    workspaceRegistry: registry,
  }
  const ctx = {
    effect: f => (typeof f === 'function' ? f() : f),
    get: n => services[n],
    inject: (_d, f) => f(ctx),
    on: () => () => {},
  }
  const log = console.log
  const warn = console.warn
  console.log = () => {}
  console.warn = () => {}
  try {
    apply(ctx)
  } finally {
    console.log = log
    console.warn = warn
  }
  return { routes }
}

async function call(routes, method, url, body) {
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, '路由未注册: ' + url)
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const req = {
    method,
    url,
    headers: {
      host: '127.0.0.1:3599',
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    },
    async *[Symbol.asyncIterator]() {
      if (payload !== undefined) yield Buffer.from(payload)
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
const post = (routes, url, body) => call(routes, 'POST', url, body)

// ---------------------------------------------------------------------------
// 1. 批量 opId 规范指纹
// ---------------------------------------------------------------------------
test('delete-batch opId：同参数幂等、items[].sessionId 改拼写命中首次结果', async () => {
  const { routes } = boot()
  _internals.opIdStore.clear()
  const A = SID(1)
  const B = SID(2)
  const bareA = A.slice('session-'.length)
  const bareB = B.slice('session-'.length)
  seed(A, 'Alpha')
  seed(B, 'Beta')
  const body = {
    items: [
      { sessionId: A, expectedTitle: 'Alpha' },
      { sessionId: B, expectedTitle: 'Beta' },
    ],
    cascade: false,
    opId: 'op-batch-1',
  }
  const first = await post(routes, '/api/message-ops/session/delete-batch', body)
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(first.body.summary.deleted, 2, JSON.stringify(first.body))
  assert.equal(first.body.idempotent, undefined)
  const firstJson = JSON.stringify(first.body)

  const retrySame = await post(routes, '/api/message-ops/session/delete-batch', body)
  assert.equal(retrySame.status, 200, JSON.stringify(retrySame.body))
  assert.equal(retrySame.body.idempotent, true)
  assert.equal(JSON.stringify({ ...retrySame.body, idempotent: undefined }), JSON.stringify({ ...JSON.parse(firstJson), idempotent: undefined }))

  const variant = await post(routes, '/api/message-ops/session/delete-batch', {
    ...body,
    items: [
      { sessionId: bareA, expectedTitle: 'Alpha' },
      { sessionId: bareB, expectedTitle: 'Beta' },
    ],
  })
  assert.equal(variant.status, 200, '改拼写必须命中首次结果而不是 409: ' + JSON.stringify(variant.body))
  assert.equal(variant.body.idempotent, true)
  assert.deepEqual(variant.body.summary, first.body.summary)
  assert.deepEqual(variant.body.results.map(r => r.trashId), first.body.results.map(r => r.trashId))
})

test('delete-batch opId：真改参数（expectedTitle/mode/cascade/集合或顺序）仍 409', async () => {
  const { routes } = boot()
  _internals.opIdStore.clear()
  const A = SID(10)
  const B = SID(11)
  seed(A, 'Alpha')
  seed(B, 'Beta')
  const opId = 'op-batch-param-1'
  const first = await post(routes, '/api/message-ops/session/delete-batch', {
    items: [
      { sessionId: A, expectedTitle: 'Alpha' },
      { sessionId: B, expectedTitle: 'Beta' },
    ],
    cascade: false,
    opId,
  })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const changes = [
    ['expectedTitle', { items: [{ sessionId: A, expectedTitle: 'Changed' }, { sessionId: B, expectedTitle: 'Beta' }], cascade: false, opId }],
    ['mode', { items: [{ sessionId: A, expectedTitle: 'Alpha' }, { sessionId: B, expectedTitle: 'Beta' }], cascade: false, mode: 'purge', opId }],
    ['cascade', { items: [{ sessionId: A, expectedTitle: 'Alpha' }, { sessionId: B, expectedTitle: 'Beta' }], cascade: true, opId }],
    ['order', { items: [{ sessionId: B, expectedTitle: 'Beta' }, { sessionId: A, expectedTitle: 'Alpha' }], cascade: false, opId }],
    ['set', { items: [{ sessionId: A, expectedTitle: 'Alpha' }], cascade: false, opId }],
  ]
  for (const [label, body] of changes) {
    const res = await post(routes, '/api/message-ops/session/delete-batch', body)
    assert.equal(res.status, 409, `${label} 改参数必须 409: ${JSON.stringify(res.body)}`)
    assert.notEqual(res.body.idempotent, true)
  }
  // 跨端点复用同一 opId → 409
  const C = SID(12)
  seed(C, 'Gamma')
  const cross = await post(routes, '/api/message-ops/revert', { sessionId: C, seq: 2, opId })
  assert.equal(cross.status, 409, '跨端点共享 opId 必须拒绝: ' + JSON.stringify(cross.body))
})

test('restore-batch opId：同参数幂等、改集合/顺序 409、跨端点共享 409', async () => {
  const { routes } = boot()
  _internals.opIdStore.clear()
  const A = SID(20)
  const B = SID(21)
  seed(A, 'Alpha')
  seed(B, 'Beta')
  const del = await post(routes, '/api/message-ops/session/delete-batch', {
    items: [
      { sessionId: A, expectedTitle: 'Alpha' },
      { sessionId: B, expectedTitle: 'Beta' },
    ],
    cascade: false,
    opId: 'op-rb-del-1',
  })
  assert.equal(del.status, 200, JSON.stringify(del.body))
  const trashIds = del.body.results.map(r => r.trashId)
  assert.equal(trashIds.length, 2)
  const opId = 'op-rb-1'
  const first = await post(routes, '/api/message-ops/session/restore-batch', { trashIds, opId })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.deepEqual(first.body.restored.slice().sort(), trashIds.slice().sort())
  const retry = await post(routes, '/api/message-ops/session/restore-batch', { trashIds, opId })
  assert.equal(retry.status, 200, JSON.stringify(retry.body))
  assert.equal(retry.body.idempotent, true)
  assert.deepEqual(retry.body.restored, first.body.restored)
  const reordered = await post(routes, '/api/message-ops/session/restore-batch', { trashIds: trashIds.slice().reverse(), opId })
  assert.equal(reordered.status, 409, '顺序变化必须 409')
  const subset = await post(routes, '/api/message-ops/session/restore-batch', { trashIds: trashIds.slice(0, 1), opId })
  assert.equal(subset.status, 409, '集合变化必须 409')
  const cross = await post(routes, '/api/message-ops/session/purge-all', { confirm: true, opId })
  assert.equal(cross.status, 409, 'restore-batch opId 跨端点复用必须 409')
})

// ---------------------------------------------------------------------------
// 2. purge 损坏条目 warnings 脱敏
// ---------------------------------------------------------------------------
function seedCorruptEntry(trashId, sessionId, home = process.env.DSH_HOME) {
  const entry = path.join(home, 'trash', 'session-ops', trashId)
  const payload = path.join(entry, 'data', 'proj', sessionId)
  fs.mkdirSync(payload, { recursive: true })
  fs.writeFileSync(path.join(entry, 'manifest.json'), '{broken')
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
  ]
  fs.writeFileSync(
    path.join(payload, 'session.v4.jsonl.zstd'),
    encodeSessionFile(
      { type: 'session', version: 4, id: sessionId, createdAt: 1, cwd: '/tmp/tail', deploymentDepth: 0 },
      events,
    ),
  )
  return entry
}

function failingMetaCtx(sessionId, secretPath) {
  const err = () => Object.assign(new Error(`EACCES: permission denied, open '${secretPath}'`), { code: 'EACCES' })
  const entity = {
    id: 'ws-tail',
    sessionIds: [sessionId],
    detachSession: async () => { throw err() },
  }
  const services = {
    sessions: { get: () => undefined, flush: async () => {} },
    agents: { get: () => undefined },
    workspaceRegistry: {
      list: () => [entity],
      get: () => entity,
      unarchiveSession: async () => { throw err() },
      unpinSession: async () => { throw err() },
    },
    storageDomain: {
      get: name => {
        if (name !== 'session_projcache') return undefined
        return {
          table: () => ({
            get: () => ({ rows: {} }),
            delete: async () => { throw err() },
          }),
        }
      },
    },
  }
  return {
    get: n => services[n],
    inject: (_d, f) => f({}),
    effect: f => (typeof f === 'function' ? f() : f),
    on: () => () => {},
  }
}

test('损坏条目 purge warnings：脱敏绝对路径/底层 EACCES 文本，保留可操作原因与修复指引', async () => {
  const S = SID(30)
  const trashId = `${Date.now()}-abcdef30`
  const secretPath = path.join(HOME, 'sessions', 'proj', S, 'secret-meta.json')
  const entry = seedCorruptEntry(trashId, S)
  const out = await purgeTrash(failingMetaCtx(S, secretPath), trashId)
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.corrupt, true)
  assert.equal(fs.existsSync(entry), false)
  assert.ok(Array.isArray(out.warnings) && out.warnings.length > 0, JSON.stringify(out.warnings))
  const joined = out.warnings.join('\n')
  assert.match(joined, /projection row/)
  assert.match(joined, /workspace ws-tail membership|workspace archive set|workspace pin set/)
  assert.match(joined, /permission denied/, '必须保留可操作原因')
  assert.match(joined, /fix the permissions/, '必须给出下一步动作')
  assert.equal(joined.includes(HOME), false, 'warnings 不得包含隔离 HOME 绝对路径: ' + joined)
  assert.doesNotMatch(joined, /\/tmp\/|\/home\/|secret-meta\.json|manifest\.json/, 'warnings 不得泄露内部路径: ' + joined)
  assert.doesNotMatch(joined, /EACCES|EPERM|EROFS|open '/, 'warnings 不得携带底层 OS 报文/EACCES: ' + joined)
})

test('purgeAllTrash：损坏条目 + 元数据失败时响应不泄露绝对路径，其它条目照常清理', async () => {
  const freshHome = makeTempDir('iso-st15-all-')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = freshHome
  try {
    const S1 = SID(31)
    const S2 = SID(32)
    const trashA = `${Date.now()}-abcdef31`
    const trashB = `${Date.now()}-abcdef32`
    seedCorruptEntry(trashA, S1, freshHome)
    seedCorruptEntry(trashB, S2, freshHome)
    const out = await purgeAllTrash(failingMetaCtx(S1, path.join(freshHome, 'secret-all-meta.json')), { confirm: true })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.total, 2)
    assert.equal(out.purged.length, 2, '清单损坏但 payload 可恢复 sessionId 的条目应由 purgeCorruptEntry 清理: ' + JSON.stringify(out))
    assert.equal(out.failed.length, 0, JSON.stringify(out.failed))
    const json = JSON.stringify(out)
    assert.equal(json.includes(freshHome), false, 'purgeAllTrash 响应不得泄露绝对路径: ' + json)
    assert.doesNotMatch(json, /iso-st15-|\/tmp\/|\/home\//)
  } finally {
    process.env.DSH_HOME = previousHome
  }
})

// ---------------------------------------------------------------------------
// 3. xproc janitor：历史/手工 .mops-write.lock.dead-* 与当前 .steal.dead-*
// ---------------------------------------------------------------------------
test('xproc janitor：陈旧 .mops-write.lock.dead-* 清理；新鲜/symlink/目录/无关前缀/其它锁保留；上限生效', async () => {
  const dir = makeTempDir('iso-st15-xproc-')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  const lockPath = xprocLockPathOf(logPath)
  const lockBase = path.basename(lockPath)
  const deadPrefix = lockBase + '.dead-'
  const stealPrefix = lockBase + '.steal.dead-'
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  const victim = path.join(dir, 'victim.txt')
  fs.writeFileSync(victim, 'keep-me')
  const mk = (name, mtime) => {
    const p = path.join(dir, name)
    fs.writeFileSync(p, '{"v":1}')
    if (mtime) fs.utimesSync(p, mtime, mtime)
    return p
  }
  const staleHistory1 = mk(deadPrefix + 'a1b2c3d4', old)
  const staleHistory2 = mk(deadPrefix + 'manual-orphan', old)
  const freshHistory = mk(deadPrefix + '00112233')
  const staleSteal = mk(stealPrefix + 'cafebabe', old)
  const unrelated = mk('other-session.v4.jsonl.zstd.mops-write.lock.dead-aaaaaaaa', old)
  const oldSymlink = path.join(dir, deadPrefix + '12345678')
  fs.symlinkSync(victim, oldSymlink)
  fs.utimesSync(oldSymlink, old, old)
  const oldDir = path.join(dir, deadPrefix + 'd1d1d1d1')
  fs.mkdirSync(oldDir)
  fs.utimesSync(oldDir, old, old)

  const res = sweepDeadXprocClaims(logPath)
  assert.equal(fs.existsSync(staleHistory1), false, '陈旧历史 .dead-* 必须清理')
  assert.equal(fs.existsSync(staleHistory2), false, '陈旧手写 .dead-* 必须清理')
  assert.equal(fs.existsSync(staleSteal), false, '陈旧 .steal.dead-* 仍必须清理')
  assert.equal(fs.existsSync(freshHistory), true, '新鲜 .dead-* 不得清理')
  assert.equal(fs.lstatSync(oldSymlink).isSymbolicLink(), true, 'symlink 不得触碰')
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep-me')
  assert.equal(fs.lstatSync(oldDir).isDirectory(), true, '目录不得触碰')
  assert.equal(fs.existsSync(unrelated), true, '其它锁前缀不得清理')
  assert.equal(res.removed >= 3, true, JSON.stringify(res))

  // 上限：造 20 个陈旧候选，maxFiles=3 时最多检查/删除 3 个
  const many = []
  for (let i = 0; i < 20; i += 1) many.push(mk(deadPrefix + `cap-${i}`, old))
  const capped = sweepDeadXprocClaims(logPath, { maxFiles: 3 })
  assert.equal(capped.inspected <= 3, true, JSON.stringify(capped))
  assert.equal(capped.removed <= 3, true, JSON.stringify(capped))
  assert.equal(many.some(p => fs.existsSync(p)), true, '超过上限的候选应留待下次')

  // 机会式路径与并发压力：拿锁时清理陈旧 .dead-*，新鲜文件/运行中的锁不受影响
  await Promise.all(
    Array.from({ length: 4 }, (_, lane) =>
      withWriteLock(logPath, () =>
        withXprocLock(logPath, async () => {
          for (let round = 0; round < 12; round += 1) {
            const fresh = path.join(dir, deadPrefix + `live-${lane}-${round}`)
            fs.writeFileSync(fresh, '{"v":1}')
            await new Promise(resolve => setTimeout(resolve, 1))
            assert.equal(fs.existsSync(fresh), true, '并发持锁期间新鲜 .dead-* 不得被误删')
          }
          return 'ok'
        }),
      ),
    ),
  )
  // 下一轮加锁前的 sweep 会按上限清理；确保系统仍可正常加锁且未锁死
  assert.equal(await withXprocLock(logPath, async () => 'after-stress'), 'after-stress')
  assert.equal(fs.existsSync(freshHistory), true, '新鲜 .dead-* 始终保留')
  assert.equal(fs.lstatSync(oldSymlink).isSymbolicLink(), true)
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep-me')
  assert.ok(many.length === 20)
})
