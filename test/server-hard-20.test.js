/**
 * 0.80.20 服务端硬化残余回归（隔离目录 iso-sh20-*）。
 *
 * 覆盖：
 *  1. xproc 历史 `.stale-*`（0.60.0–0.80.7 旧抢占残留）机会式清理：仅同目录本锁前缀、
 *     真实普通文件、mtime>1h、单次上限；新鲜/symlink/目录/无关前缀/空后缀不触碰；
 *     并发持锁期间新鲜残留不误删。
 *  2. host-meta 警告源头脱敏：noteMetaFailure / purgeHostMetadata 返回的 warnings
 *     不含绝对路径与原始 EACCES；服务端日志仍保留原始错误细节。
 *  3. 管理端缺服务/坏 storageDomain 降级：list 仍返回 200（只丢标题）；删除在磁盘已删后
 *     不再因投影表清理器抛错而误报 500。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { makeTempDir } from './_tmp.js'

const HOME = makeTempDir('iso-sh20-home-')
process.env.DSH_HOME = HOME

const { withXprocLock, xprocLockPathOf, sweepDeadXprocClaims } = await import('../src/xproc-lock.js')
const { withWriteLock } = await import('../src/write-lock.js')
const { noteMetaFailure, purgeHostMetadata } = await import('../src/host-meta.js')
const { sanitizePublicWarning } = await import('../src/errors.js')
const { encodeSessionFile } = await import('../src/session-file.js')
const { listSessions, resetCapturedServicesForTests } = await import('../src/merged/manager/session-data.js')
const { deleteSession } = await import('../src/merged/manager/delete-core.js')

const SID = 'session-aaaaaaaa-0000-4000-8000-000000000020'
const OLD = new Date(Date.now() - 2 * 60 * 60 * 1000)

// ---------------------------------------------------------------------------
// 1. xproc 历史 .stale-* 清理
// ---------------------------------------------------------------------------
test('xproc janitor：陈旧 .mops-write.lock.stale-* 清理；新鲜/symlink/目录/无关前缀/空后缀保留', async () => {
  const dir = makeTempDir('iso-sh20-xproc-stale-')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, 'header')
  const lockPath = xprocLockPathOf(logPath)
  const stalePrefix = path.basename(lockPath) + '.stale-'
  const victim = path.join(dir, 'victim.txt')
  fs.writeFileSync(victim, 'keep-me')
  const mk = (name, mtime) => {
    const p = path.join(dir, name)
    fs.writeFileSync(p, '{"v":1,"pid":999999}')
    if (mtime) fs.utimesSync(p, mtime, mtime)
    return p
  }
  const staleOld = mk(stalePrefix + 'a1b2c3d4', OLD)
  const staleManual = mk(stalePrefix + 'manual-old', OLD)
  const fresh = mk(stalePrefix + '00112233')
  const emptySuffix = mk(stalePrefix, OLD)
  const unrelated = mk('other-session.v4.jsonl.zstd.mops-write.lock.stale-aaaaaaaa', OLD)
  const oldSymlink = path.join(dir, stalePrefix + '12345678')
  fs.symlinkSync(victim, oldSymlink)
  fs.utimesSync(oldSymlink, OLD, OLD)
  const oldDir = path.join(dir, stalePrefix + 'd1d1d1d1')
  fs.mkdirSync(oldDir)
  fs.utimesSync(oldDir, OLD, OLD)

  const res = sweepDeadXprocClaims(logPath)
  assert.equal(fs.existsSync(staleOld), false, '陈旧历史 .stale-* 必须清理')
  assert.equal(fs.existsSync(staleManual), false, '陈旧手写 .stale-* 必须清理')
  assert.equal(fs.existsSync(fresh), true, '新鲜 .stale-* 不得清理')
  assert.equal(fs.existsSync(emptySuffix), true, '空后缀 .stale- 不是旧残留命名，不得清理')
  assert.equal(fs.existsSync(unrelated), true, '其它锁前缀的 .stale-* 不得清理')
  assert.equal(fs.lstatSync(oldSymlink).isSymbolicLink(), true, 'symlink 不得触碰')
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep-me')
  assert.equal(fs.lstatSync(oldDir).isDirectory(), true, '目录不得触碰')
  assert.ok(res.removed >= 2, JSON.stringify(res))
})

test('xproc janitor：.stale-* 单次上限生效；机会式路径清理陈旧残留且不误删新鲜文件', async () => {
  const dir = makeTempDir('iso-sh20-xproc-cap-')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, 'header')
  const lockPath = xprocLockPathOf(logPath)
  const stalePrefix = path.basename(lockPath) + '.stale-'
  const many = []
  for (let i = 0; i < 6; i += 1) {
    const p = path.join(dir, stalePrefix + `cap-${i}`)
    fs.writeFileSync(p, '{"v":1}')
    fs.utimesSync(p, OLD, OLD)
    many.push(p)
  }
  const capped = sweepDeadXprocClaims(logPath, { maxFiles: 2 })
  assert.ok(capped.inspected <= 2, JSON.stringify(capped))
  assert.ok(capped.removed <= 2, JSON.stringify(capped))
  assert.ok(many.some(p => fs.existsSync(p)), '超过上限的候选应留待下次')
  for (const p of many) fs.rmSync(p, { force: true })

  const stale = path.join(dir, stalePrefix + 'cafebabe')
  fs.writeFileSync(stale, '{"v":1}')
  fs.utimesSync(stale, OLD, OLD)
  const fresh = path.join(dir, stalePrefix + 'feedface')
  fs.writeFileSync(fresh, '{"v":1}')

  await Promise.all(
    Array.from({ length: 4 }, (_, lane) =>
      withWriteLock(logPath, () =>
        withXprocLock(logPath, async () => {
          for (let round = 0; round < 6; round += 1) {
            const active = path.join(dir, stalePrefix + `live-${lane}-${round}`)
            fs.writeFileSync(active, '{"v":1}')
            await new Promise(resolve => setTimeout(resolve, 1))
            assert.equal(fs.existsSync(active), true, '并发持锁期间新鲜 .stale-* 不得被误删')
          }
          return 'ok'
        }),
      ),
    ),
  )
  assert.equal(fs.existsSync(stale), false, '机会式取锁应清理陈旧 .stale-*')
  assert.equal(fs.existsSync(fresh), true, '新鲜 .stale-* 始终保留')
})

// ---------------------------------------------------------------------------
// 2. host-meta 警告源头脱敏
// ---------------------------------------------------------------------------
test('noteMetaFailure：内部 warnings 先脱敏，服务端日志保留原始错误路径/EACCES', () => {
  const warnings = []
  const raw = "EACCES: permission denied, open '/home/secret/dsh/sessions/a.json'"
  const error = Object.assign(new Error(raw), { code: 'EACCES' })
  const logs = []
  const originalWarn = console.warn
  console.warn = (...args) => logs.push(args)
  try {
    noteMetaFailure(warnings, `projection row ${SID}`, error)
    noteMetaFailure(warnings, 'workspace global scan', new Error('cannot read /home/secret/workspace/global.json'))
  } finally {
    console.warn = originalWarn
  }
  assert.equal(warnings.length, 2)
  assert.equal(warnings[0], sanitizePublicWarning(`projection row ${SID}: ${raw}`))
  assert.doesNotMatch(warnings[0], /\/home\/secret|EACCES|open '/)
  assert.match(warnings[0], /permission denied/)
  assert.doesNotMatch(warnings[1], /\/home\/secret/)
  assert.match(warnings[1], /<path>/)
  const logged = logs.map(args => args.join(' ')).join('\n')
  assert.match(logged, /\/home\/secret\/dsh\/sessions\/a\.json/, '服务端日志须保留原始错误路径供排障')
  assert.match(logged, /EACCES/)
})

test('purgeHostMetadata：元数据删除/查找/集合清理失败返回的 warnings 全部脱敏', async () => {
  const errors = {
    projection: Object.assign(new Error("EACCES: permission denied, open '/home/secret/proj/sessions/a.json'"), { code: 'EACCES' }),
    lookup: Object.assign(new Error("EACCES: permission denied, open '/home/secret/ws/workspaces.json'"), { code: 'EACCES' }),
    unarchive: new Error("failed to read /home/secret/ws/global.json"),
    unpin: new Error("failed to read /home/secret/ws/global.json"),
  }
  const ctx = {
    storageDomain: {
      get(name) {
        if (name === 'session_projcache') {
          return {
            table: () => ({
              get: key => ({ key }),
              delete: async () => { throw errors.projection },
            }),
          }
        }
        if (name === 'workspace') {
          return {
            table: () => ({ entries: () => [], get: () => undefined }),
            global: { get: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }) },
          }
        }
        return undefined
      },
    },
    workspaceRegistry: {
      list: () => [],
      get: () => { throw errors.lookup },
      unarchiveSession: async () => { throw errors.unarchive },
      unpinSession: async () => { throw errors.unpin },
    },
  }
  const logs = []
  const originalWarn = console.warn
  console.warn = (...args) => logs.push(args)
  let warnings
  try {
    warnings = await purgeHostMetadata(ctx, { sessionId: SID, state: 'trashed', workspaceIds: ['ws-secret'] })
  } finally {
    console.warn = originalWarn
  }
  assert.ok(Array.isArray(warnings) && warnings.length >= 4, JSON.stringify(warnings))
  const joined = JSON.stringify(warnings)
  assert.doesNotMatch(joined, /\/home\/secret|EACCES|open '/)
  assert.ok(warnings.some(w => /projection row/.test(w) && /permission denied/.test(w)), joined)
  assert.ok(warnings.some(w => /workspace ws-secret lookup/.test(w) && /permission denied/.test(w)), joined)
  const logged = logs.map(args => args.join(' ')).join('\n')
  assert.match(logged, /\/home\/secret\/proj\/sessions\/a\.json/)
  assert.match(logged, /\/home\/secret\/ws\/workspaces\.json/)
})

// ---------------------------------------------------------------------------
// 3. 管理端缺服务/坏 storageDomain 降级
// ---------------------------------------------------------------------------
test('listSessions：storageDomain.get 抛错时只丢标题，列表仍返回且日志保留原始错误', async () => {
  resetCapturedServicesForTests()
  const snapshot = { header: { id: SID, cwd: '/workspace/alpha', createdAt: 100 }, sizeBytes: 12 }
  const ctx = {
    get(name) {
      if (name === 'sessionPersistence') return { list: async () => [snapshot], stat: async () => snapshot }
      if (name === 'storageDomain') return { get() { throw new Error('domain closed: /home/secret/storage/proj.json') } }
      if (name === 'workspaceRegistry') return { requireState: () => ({ archivedSessionIds: [] }) }
      if (name === 'sessions') return { get: () => undefined, list: () => [] }
      if (name === 'agents') return { get: () => undefined }
      return undefined
    },
  }
  const logs = []
  const originalWarn = console.warn
  console.warn = (...args) => logs.push(args)
  let result
  try {
    result = await listSessions(ctx)
  } finally {
    console.warn = originalWarn
  }
  assert.equal(result.sessions.length, 1)
  assert.equal(result.sessions[0].title, null, '标题域不可读时降级为无标题')
  assert.equal(result.sessions[0].displayTitle, 'alpha')
  assert.match(logs.map(args => args.join(' ')).join('\n'), /\/home\/secret\/storage\/proj\.json/)
  resetCapturedServicesForTests()
})

test('deleteSession：storageDomain.get 抛错时磁盘已删仍返回成功，不误报 500', async () => {
  resetCapturedServicesForTests()
  const dir = path.join(HOME, 'sessions', 'proj-sh20', SID)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 2, time: 3, data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }, surfaceOp: 'append' },
    { type: 'step/end', seq: 3, time: 4, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 4, time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/workspace/alpha', delegationDepth: 0 }, events),
  )
  const ctx = {
    get(name) {
      if (name === 'sessionPersistence') return { list: async () => [], stat: async () => undefined }
      if (name === 'storageDomain') return { get() { throw new Error('domain closed: /home/secret/storage/proj.json') } }
      if (name === 'sessions') return { get: () => undefined, flush: async () => {}, list: () => [] }
      if (name === 'agents') return { get: () => undefined }
      return undefined
    },
  }
  const logs = []
  const originalWarn = console.warn
  console.warn = (...args) => logs.push(args)
  let result
  try {
    result = await deleteSession(ctx, SID)
  } finally {
    console.warn = originalWarn
  }
  assert.equal(result.sessionId, SID)
  assert.equal(result.dirRemoved, true)
  assert.equal(result.projRemoved, false, '投影表不可读时降级为未清理')
  assert.equal(fs.existsSync(dir), false, '会话目录必须已删除')
  assert.match(logs.map(args => args.join(' ')).join('\n'), /\/home\/secret\/storage\/proj\.json/)
  resetCapturedServicesForTests()
})
