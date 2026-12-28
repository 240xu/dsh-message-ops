/**
 * 0.68.4（冷启动/极端条件审计 D2/D3/D4/D6/D8）· 启动期清扫的收敛性与幂等。
 *
 * 三条真实故障形态（另一 DSH 实例冷启动实测）：
 *   · 非法 JSON 的 stage：每次启动重复 warn，文件永不清理；
 *   · JSON 合法但缺 sessionId：既不提交也不清理、**一条日志都没有**（静默毒丸）；
 *   · 过期 + 缺 sessionId：只 warn，文件不删。
 * 以及：启动诊断日志不该无条件刷屏；宿主若重放 apply，清扫不得跟着重跑。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = makeTempDir('mops-boot-sweep-')
process.env.DSH_HOME = HOME

const { encodeSessionFile, checkEventSeqDensity, readSessionFile } = await import('../src/session-file.js')
const { resetStageWarningsForTests, listStageFiles } = await import('../src/stage-store.js')
const { apply, _internals } = await import('../src/index.js')

const STAGE_DIR = path.join(HOME, 'message-ops', 'stage')
const BASE = 1797700000000
const SID = 'session-cccc1111-0000-4000-8000-000000000001'

function seedSession(sid = SID) {
  const dir = path.join(HOME, 'sessions', 'proj', sid)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: BASE, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: BASE + 1, data: { turn: 1, step: 1 } },
    { type: 'system/message', seq: 2, time: BASE + 2, data: { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, surfaceOp: 'append' },
    { type: 'user/message', seq: 3, time: BASE + 3, data: { turn: 1, step: 1, message: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] } }, surfaceOp: 'append' },
    { type: 'step/end', seq: 4, time: BASE + 4, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: BASE + 5, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/boot', delegationDepth: 0 }, events))
  return { dir, file, events }
}

function stageFile(name, body) {
  fs.mkdirSync(STAGE_DIR, { recursive: true })
  const file = path.join(STAGE_DIR, name)
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body))
  return file
}

test('D2：非法 JSON 的 stage 在启动清扫后消失（旧实现永久保留）', async () => {
  resetStageWarningsForTests()
  fs.rmSync(STAGE_DIR, { recursive: true, force: true })
  const bad = stageFile('dead0001-0000-4000-8000-000000000001.json', '{"v":1,"sessionId":')
  // 让它「不新鲜」，否则按并发 rename 中间态先保留
  const old = Date.now() - 10 * 60 * 1000
  fs.utimesSync(bad, new Date(old), new Date(old))
  const dbg = {
    stageDir: STAGE_DIR,
    files: listStageFiles().map(f => ({ n: f.name, age: Date.now() - f.mtimeMs, size: f.size })),
    env: process.env.DSH_HOME,
  }
  const out = _internals.dropUnreadableStagesForTests()
  assert.equal(out.dropped, 1, '损坏 stage 必须被清掉 ' + JSON.stringify({ dbg, out }))
  assert.equal(fs.existsSync(bad), false)
})

test('D3：缺 sessionId 的合法 stage 用文件名回填（不再静默毒丸）', async () => {
  resetStageWarningsForTests()
  fs.rmSync(STAGE_DIR, { recursive: true, force: true })
  const BARE = SID.replace('session-', '')
  const missing = stageFile(BARE + '.json', {
    v: 1,
    kind: 'revert',
    seq: 3,
    createdAt: Date.now() - 5000,
    commitAt: Date.now() - 5000,
    expiresAt: Date.now() + 3600_000,
  })
  const out = _internals.dropUnreadableStagesForTests()
  assert.equal(out.adopted, 1, '必须按文件名回填 sessionId')
  const raw = JSON.parse(fs.readFileSync(missing, 'utf8'))
  assert.equal(raw.sessionId, BARE, '回填后必须能参与提交（sessionId 用文件名里的裸 id）')
})

test('D4：过期 + 缺 sessionId 的 stage 被删除（不再只 warn 不删）', async () => {
  resetStageWarningsForTests()
  fs.rmSync(STAGE_DIR, { recursive: true, force: true })
  const expired = stageFile('dead0002-0000-4000-8000-000000000002.json', {
    v: 1,
    kind: 'delete',
    seq: 3,
    createdAt: Date.now() - 30 * 24 * 3600 * 1000,
    commitAt: Date.now() - 30 * 24 * 3600 * 1000,
    expiresAt: Date.now() - 24 * 3600 * 1000,
  })
  _internals.dropUnreadableStagesForTests()
  assert.equal(fs.existsSync(expired), false, '过期条目必须收敛掉')
})

test('D3 端到端：回填后的 stage 在启动清扫时按 commitAt 真的提交（日志健康）', async () => {
  resetStageWarningsForTests()
  fs.rmSync(STAGE_DIR, { recursive: true, force: true })
  const { file } = seedSession()
  const stagePath = stageFile(SID.replace('session-', '') + '.json', {
    v: 1,
    kind: 'revert',
    seq: 3,
    createdAt: Date.now() - 5000,
    commitAt: Date.now() - 5000,
    expiresAt: Date.now() + 3600_000,
  })
  const { ctx } = makeCtx()
  _internals.setStageCommitDelayMsForTests(10000)
  try {
    _internals.sweepStagesOnStartForTests()
    // sweepStagesOnStart 按 commitAt 预约提交（定时器 unref 过，测试里要自己等）：
    // 等 marker 落盘且 stage 被清掉；固定 sleep 在 CPU 饥饿时会误报 0 条。
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      const written = readSessionFile(file).events.some(e => e.data && e.data.opsMarker)
      if (written && !fs.existsSync(stagePath)) break
      await new Promise(r => setTimeout(r, 25))
    }
  } finally {
    _internals.setStageCommitDelayMsForTests(null)
  }
  const events = readSessionFile(file).events
  const markers = events.filter(e => e.data && e.data.opsMarker)
  assert.equal(markers.length, 1, '回填后的 stage 必须真的写出一条 marker')
  assert.equal(checkEventSeqDensity(events).ok, true)
})

test('D6：全新 home 的启动日志不再打印内部诊断（除非 DSH_MESSAGE_OPS_DEBUG）', async () => {
  const logs = []
  const orig = console.log
  console.log = (...args) => logs.push(args.join(' '))
  try {
    const { ctx } = makeCtx()
    apply(ctx)
  } finally {
    console.log = orig
  }
  const noisy = logs.filter(l => /session services:|captured services:|service captured:/.test(l))
  assert.deepEqual(noisy, [], '默认不得打印内部诊断：' + noisy.join(' | '))
})

test('D6：打开 DSH_MESSAGE_OPS_DEBUG 后诊断回来（可排障）', async () => {
  process.env.DSH_MESSAGE_OPS_DEBUG = '1'
  const logs = []
  const orig = console.log
  console.log = (...args) => logs.push(args.join(' '))
  try {
    const { ctx } = makeCtx()
    apply(ctx)
  } finally {
    console.log = orig
    delete process.env.DSH_MESSAGE_OPS_DEBUG
  }
  assert.ok(
    logs.some(l => /captured services:/.test(l)),
    '打开开关后必须能看到诊断：' + logs.join(' | '),
  )
})

test('D8：启动清扫有进程级 latch —— 重复 apply 不会重复预约清扫', async () => {
  _internals.resetBootSweepLatchForTests()
  let timers = 0
  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms === 0) timers += 1
    return origSetTimeout(fn, ms, ...rest)
  }
  try {
    const { ctx } = makeCtx()
    apply(ctx)
    apply(ctx)
    apply(ctx)
  } finally {
    globalThis.setTimeout = origSetTimeout
  }
  // 每次应用最多各预约一次（stage 清扫 + purge 清扫），重复 apply 不得累加
  assert.ok(timers <= 2, '重复 apply 不得重复预约启动清扫（实测 ' + timers + ' 次）')
})

/**
 * 最小可用 ctx：`webServer`/`tools` 缺席（不注册路由）→ 只走启动清扫路径。
 * `slots` 必须提供 —— apply 会注册客户端 slot 与 `contextMenu.icon`。
 */
function makeCtx() {
  const services = {
    sessions: { get: () => undefined, flush: async () => {} },
    agents: { get: () => undefined },
    workspaceRegistry: { get: () => undefined, list: () => [] },
  }
  const slots = {
    inject: (_name, f) => {
      try {
        f()
      } catch {
        /* 测试里没有 renderer */
      }
    },
    register: () => () => {},
  }
  const ctx = {
    get: n => services[n],
    // 与真实 Cordis 同义：依赖不全就**不调用**回调（不能把 ctx 当 sub 传进去，
    // 否则 `sub.webServer` 是 undefined → `host.register` 抛 TypeError）。
    inject: (deps, f) => {
      if (!deps.every(d => services[d] !== undefined)) return
      const sub = { ...ctx }
      for (const d of deps) sub[d] = services[d]
      f(sub)
    },
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    on: () => () => {},
    slots,
  }
  return { ctx }
}

test('D3 变体：不可能成功的 stage 在 3 次自动提交失败后被清掉（不再永久重试）', async () => {
  resetStageWarningsForTests()
  fs.rmSync(STAGE_DIR, { recursive: true, force: true })
  const { events } = seedSession()
  // 目标指向 surface 头节点（system prompt）→ 提交必被 409 拒绝
  const headSeq = events[0].seq + 2
  const bareFile = SID.replace('session-', '') + '.json'
  const stage = { v: 1, sessionId: SID.replace('session-', ''), kind: 'revert', seq: headSeq, createdAt: Date.now() - 1000, commitAt: Date.now() - 1000, expiresAt: Date.now() + 3600_000 }
  stageFile(bareFile, stage)
  const { ctx } = makeCtx()
  _internals.setStageCommitDelayMsForTests(10000)
  try {
    for (let round = 1; round <= 3; round++) {
      _internals.resetBootSweepLatchForTests()
      _internals.sweepStagesOnStartForTests()
      const stagePath = path.join(STAGE_DIR, bareFile)
      const deadline = Date.now() + 8000
      if (round < 3) {
        // 等这一轮自动提交失败真正落盘（autoAttempts 递增）；固定 sleep 在高负载下会假红。
        let attempts = 0
        while (Date.now() < deadline) {
          try {
            attempts = JSON.parse(fs.readFileSync(stagePath, 'utf8')).autoAttempts || 0
          } catch {
            attempts = 0
          }
          if (attempts >= round) break
          await new Promise(r => setTimeout(r, 25))
        }
        assert.equal(attempts, round, '第 ' + round + ' 次失败后应记录 autoAttempts=' + round)
        assert.equal(fs.existsSync(stagePath), true, '第 ' + round + ' 次失败后仍应保留（可能是暂时性 409）')
      } else {
        while (Date.now() < deadline && fs.existsSync(stagePath)) {
          await new Promise(r => setTimeout(r, 25))
        }
        assert.equal(fs.existsSync(stagePath), false, '第 3 次失败后必须清掉（该目标永远不可能成功）')
      }
    }
  } finally {
    _internals.setStageCommitDelayMsForTests(null)
  }
})
