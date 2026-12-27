/**
 * 0.80.7 · 回收站墓碑不得触发 0.4 worktree 归档清理。
 *
 * 0.4 源码事实（dsh-workspace + dsh-experimental-worktree）：
 *   - `workspaceRegistry.archiveSession(id)` 持久化归档集合后 dispatch
 *     `workspace/session-archived`；
 *   - `WorktreeReclamation` 监听它：`retainOnArchive=false`（默认）时对会话自己创建
 *     （`plugin:worktree/created` 且 seq >= inheritedEventCount）的干净、未被其他
 *     未归档会话引用的 checkout 执行 `git worktree remove`（分支保留）。
 *   - 插件回收站删除 / 级联预归档 / live pending-move 都把 archiveSession 当「可见性
 *     墓碑」（恢复时 unarchive），不是用户主动归档：不得触发该清理。
 *
 * 本文件用 0.3/0.4 同形 registry（requireState/setState/enqueueOperation + 事件）和
 * 真实 git worktree 验证：回收站删除/恢复不派发 `workspace/session-archived`，worktree
 * 目录与分支保留；活动拒绝、registry 旧形态回退 archiveSession 的语义不变。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const { encodeSessionFile } = await import('../src/session-file.js')
const { deleteSessionToTrash, restoreTrash, listTrash, trashRoot } = await import('../src/session-trash.js')

const SID = 'session-77777777-8888-4999-8aaa-bbbbbbbbbbbb'
const BASE = 1798100000000
const TITLE = '工作树会话'

function tempDir(t, prefix = 'iso-wt7-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function seedSessionAt(dir, id = SID, title = TITLE, { cwd = '/tmp/project' } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    { type: 'system/message', seq: 2, time: BASE + 2, data: { turn: 1, step: 1, message: { id: 's', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 's' }] } }, surfaceOp: 'append' },
    { type: 'user/message', seq: 3, time: BASE + 3, data: { turn: 1, step: 1, message: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: title }] } }, surfaceOp: 'append' },
    { type: 'step/end', seq: 4, time: BASE + 4, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: 6, time: BASE + 6, data: { title, messageSeqs: [], source: { kind: 'user' } } },
  ]
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    encodeSessionFile(
      { type: 'session', version: 4, id, createdAt: 1, cwd, isSeeded: false, delegationDepth: 0 },
      events,
    ),
  )
}

/**
 * 0.3/0.4 同形 fake registry：
 *  - archiveSession 持久化 + 派发 `workspace/session-archived`（忠实 0.4）；
 *  - requireState/setState/enqueueOperation 是 quiet archive 可用的官方原语；
 *  - withQuiet=false 模拟只有 archiveSession 的旧宿主/旧 fake。
 */
function makeHost(t, { live = false, activity = [], withQuiet = true, initialArchived = [], pinned = [SID], failSetState = false, onArchiveEvent, knownSessions } = {}) {
  const home = tempDir(t, 'iso-wt7-home-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  })
  const dir = path.join(home, 'sessions', 'proj', SID)
  seedSessionAt(dir)
  const proj = new Map([[SID, { sessionId: SID, row: { title: TITLE } }]])
  const state = {
    initialized: true,
    workspaceIds: ['ws-1'],
    archivedSessionIds: [...initialArchived],
    pinnedSessionIds: [...pinned],
  }
  const events = []
  const calls = { archive: [], unarchive: [], setState: 0, enqueue: 0 }
  const liveSessions = live ? new Map([[SID, { id: SID }]]) : new Map()
  const services = {
    sessions: { get: id => liveSessions.get(id), flush: async () => {}, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
    storageDomain: {
      get(name) {
        if (name === 'session_projcache') {
          return {
            table: () => ({
              get: k => proj.get(k),
              delete: async k => { proj.delete(k) },
              put: async (k, v) => { proj.set(k, v) },
              entries: () => proj.entries(),
            }),
          }
        }
        if (name === 'workspace') {
          return {
            table: () => ({ entries: () => [], put: async () => {} }),
            global: {
              get: () => state,
              set: async value => { Object.assign(state, value) },
            },
          }
        }
        return undefined
      },
    },
  }
  const checkActivity = async id => {
    const activityResult = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
    if (Array.isArray(activityResult) && activityResult.length > 0) {
      throw new Error(`cannot archive session '${id}': the session is active (${activityResult.map(x => x.kind || 'active').join(', ')})`)
    }
  }
  const registry = {
    get archivedSessionIds() {
      return [...state.archivedSessionIds]
    },
    get pinnedSessionIds() {
      return [...state.pinnedSessionIds]
    },
    async archiveSession(id) {
      await checkActivity(id)
      calls.archive.push(id)
      if (state.archivedSessionIds.includes(id)) return
      state.archivedSessionIds = [...state.archivedSessionIds, id]
      state.pinnedSessionIds = state.pinnedSessionIds.filter(x => x !== id)
      events.push({ name: 'workspace/session-archived', sessionId: id })
      if (typeof onArchiveEvent === 'function') await onArchiveEvent(id)
    },
    async unarchiveSession(id) {
      calls.unarchive.push(id)
      events.push({ name: 'workspace/session-unarchiving', sessionId: id })
      if (!state.archivedSessionIds.includes(id)) return
      state.archivedSessionIds = state.archivedSessionIds.filter(x => x !== id)
    },
    async pinSession(id) {
      if (state.archivedSessionIds.includes(id)) throw new Error('cannot pin an archived session')
      if (!state.pinnedSessionIds.includes(id)) state.pinnedSessionIds = [id, ...state.pinnedSessionIds]
    },
    async unpinSession(id) {
      state.pinnedSessionIds = state.pinnedSessionIds.filter(x => x !== id)
    },
  }
  if (withQuiet) {
    registry.requireState = () => ({
      ...state,
      workspaceIds: [...state.workspaceIds],
      archivedSessionIds: [...state.archivedSessionIds],
      pinnedSessionIds: [...state.pinnedSessionIds],
    })
    registry.enqueueOperation = operation => {
      calls.enqueue += 1
      return Promise.resolve().then(operation)
    }
    registry.setState = async next => {
      calls.setState += 1
      if (failSetState) throw new Error('injected setState failure')
      state.archivedSessionIds = [...(next.archivedSessionIds || [])]
      state.pinnedSessionIds = [...(next.pinnedSessionIds || [])]
    }
  }
  if (Array.isArray(knownSessions)) registry.sessionKnown = async id => knownSessions.includes(id)
  services.workspaceRegistry = registry
  const ctx = {
    workspaceRegistry: registry,
    get(name) {
      return services[name]
    },
    inject: (_deps, fn) => fn({}),
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    on: () => () => {},
    waterfall(name, request, next) {
      if (name === 'workspace/session-activity') return Promise.resolve(activity.map(kind => ({ kind: typeof kind === 'string' ? kind : 'turn' })))
      return Promise.resolve(typeof next === 'function' ? next() : undefined)
    },
  }
  return { home, dir, ctx, registry, state, events, calls, proj }
}

/** 构造真实 git 仓库与真实 worktree（与 0.4 WorktreeService 的创建结果同形）。 */
function makeRealWorktree(t, sessionId = SID) {
  const base = tempDir(t, 'iso-wt7-git-')
  const repo = path.join(base, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: base } })
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 'iso@example.invalid'])
  git(repo, ['config', 'user.name', 'iso'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n')
  git(repo, ['add', 'README.md'])
  git(repo, ['commit', '-q', '-m', 'base'])
  const worktreePath = path.join(repo, '.agents', 'worktrees', 'dsh-wt7')
  const branch = 'dsh-wt7'
  git(repo, ['worktree', 'add', '-q', '-b', branch, worktreePath, 'HEAD'])
  return { repo, worktreePath, branch, git }
}

function archiveEvents(events) {
  return events.filter(event => event.name === 'workspace/session-archived')
}

test('回收站删除（archive 墓碑）不派发 workspace/session-archived，真实 worktree/分支保留；restore 仍取消归档', async (t) => {
  const wt = makeRealWorktree(t)
  // 忠实模拟 0.4 WorktreeReclamation：收到 workspace/session-archived 时对会话自己
  // 创建且干净的 worktree 执行 `git worktree remove`（分支保留）。
  const host = makeHost(t, {
    onArchiveEvent: () => {
      wt.git(wt.repo, ['worktree', 'remove', '--', wt.worktreePath])
    },
  })
  assert.equal(fs.existsSync(wt.worktreePath), true)

  const out = await deleteSessionToTrash(host.ctx, SID, TITLE)
  assert.equal(out.ok, true)
  assert.deepEqual(host.state.archivedSessionIds, [SID], '回收站墓碑写入 archived 集合')
  assert.deepEqual(host.state.pinnedSessionIds, [], '归档同时清掉 pin（与 archiveSession 语义一致）')
  assert.deepEqual(archiveEvents(host.events), [], '回收站墓碑不得派发 workspace/session-archived（会触发 0.4 worktree 回收）')
  assert.equal(fs.existsSync(host.dir), false, '非 live 会话目录搬入回收站')
  assert.equal(fs.existsSync(wt.worktreePath), true, 'worktree 目录不得被删除')
  const branches = wt.git(wt.repo, ['branch', '--list', wt.branch])
  assert.ok(
    branches.trim().split('\n').some(line => line.replace(/^[*+]\s+/, '').trim() === wt.branch),
    `分支保留: ${JSON.stringify(branches)}`,
  )

  const back = await restoreTrash(host.ctx, out.trashId)
  assert.equal(back.ok, true)
  assert.deepEqual(host.state.archivedSessionIds, [], 'restore 取消归档')
  assert.deepEqual(host.state.pinnedSessionIds, [SID], 'restore 恢复 pin')
  assert.equal(fs.existsSync(host.dir), true, '会话目录回到 sessions/')
  assert.deepEqual(archiveEvents(host.events), [], 'restore 全程不派发归档事件')
})

test('live pending-move 删除只写墓碑、不派发归档事件；restore 仅取消归档', async (t) => {
  const host = makeHost(t, { live: true })
  const out = await deleteSessionToTrash(host.ctx, SID, TITLE)
  assert.equal(out.ok, true)
  assert.equal(out.deferred, true)
  assert.deepEqual(host.state.archivedSessionIds, [SID])
  assert.deepEqual(archiveEvents(host.events), [], 'live 回收站墓碑不得派发 workspace/session-archived')
  assert.equal(fs.existsSync(host.dir), true, 'live 会话文件留在原处')

  const entries = await listTrash(host.ctx)
  assert.equal(entries.length, 1)
  const back = await restoreTrash(host.ctx, entries[0].trashId)
  assert.equal(back.ok, true)
  assert.deepEqual(host.state.archivedSessionIds, [])
  assert.deepEqual(archiveEvents(host.events), [])
})

test('活动拒绝语义不变：workspace/session-activity 非空 → 409 且不写归档/不搬目录/无回收站条目', async (t) => {
  const host = makeHost(t, { activity: ['turn'] })
  await assert.rejects(
    () => deleteSessionToTrash(host.ctx, SID, TITLE),
    err => err.status === 409 && /archive failed/.test(err.message),
  )
  assert.deepEqual(host.state.archivedSessionIds, [], '被拒时归档集合零写入')
  assert.deepEqual(host.state.pinnedSessionIds, [SID], 'pin 保留')
  assert.equal(fs.existsSync(host.dir), true, '会话目录不动')
  assert.deepEqual(await listTrash(host.ctx), [], '不得留下回收站条目')
  assert.deepEqual(archiveEvents(host.events), [])
})

test('registry 不具备 requireState/setState 时回退官方 archiveSession（旧宿主/fake 兼容）', async (t) => {
  const host = makeHost(t, { withQuiet: false })
  const out = await deleteSessionToTrash(host.ctx, SID, TITLE)
  assert.equal(out.ok, true)
  assert.deepEqual(host.calls.archive, [SID], '回退调用 archiveSession')
  assert.deepEqual(host.state.archivedSessionIds, [SID])
  assert.equal(archiveEvents(host.events).length, 1, '旧路径保持原有事件行为')
})

test('quiet archive 的 setState 失败 → 409 archive failed（与 archiveSession 被拒同码），不留回收站条目', async (t) => {
  const host = makeHost(t, { failSetState: true })
  await assert.rejects(
    () => deleteSessionToTrash(host.ctx, SID, TITLE),
    err => err.status === 409 && /archive failed/.test(err.message),
  )
  assert.deepEqual(host.state.archivedSessionIds, [])
  assert.equal(fs.existsSync(host.dir), true)
  assert.deepEqual(await listTrash(host.ctx), [])
})

test('quiet archive 与官方 archiveSession 同语义：非宿主拼写不写入归档集，按宿主认识的 id 归档并清 pin', async (t) => {
  // 0.4 archiveSession 先检查 sessionKnown(sessionId)，未知拼写会拒绝并让插件尝试另一拼写。
  // quiet archive 跳过该检查会接受裸 uuid：归档集记下裸 uuid，而 workspace feed 的
  // sessionIds 是 session- 前缀 → 会话不会被隐藏，清 pin 也对不上。
  const host = makeHost(t, { knownSessions: [SID] })
  const bare = SID.replace(/^session-/, '')
  const out = await deleteSessionToTrash(host.ctx, bare, TITLE)
  assert.equal(out.ok, true)
  assert.deepEqual(host.state.archivedSessionIds, [SID], '归档集合必须记录宿主认识的会话 id')
  assert.deepEqual(host.state.pinnedSessionIds, [], '归档同时清掉 pin')
  const back = await restoreTrash(host.ctx, out.trashId)
  assert.equal(back.ok, true)
  assert.deepEqual(host.state.archivedSessionIds, [], 'restore 取消归档')
})
