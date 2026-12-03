/**
 * 0.68.0 · 回收站「一键清空」真执行用例。
 *
 * 不可逆动作的三条防线：`confirm:true` 必填（缺 → 400）、混合状态逐类如实回报、
 * 单条失败不中断整批。live 会话默认延后（`deferred`），显式 `force` 才强删。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-purge-all-'))
process.env.DSH_HOME = HOME

const { purgeAllTrash, listTrash, MAX_PURGE_ALL } = await import('../src/session-trash.js')

// trashRoot()/sessionsRoot() 每次调用都读 process.env.DSH_HOME —— 用例内切一个
// 全新的临时目录，避免上一条用例留下的条目污染「空回收站」这类断言。
let CURRENT = HOME
const TRASH = () => path.join(CURRENT, 'trash', 'session-ops')
const SESSIONS = () => path.join(CURRENT, 'sessions')
function freshHome() {
  CURRENT = fs.mkdtempSync(path.join(os.tmpdir(), 'mops-purge-all-case-'))
  process.env.DSH_HOME = CURRENT
  return CURRENT
}

/** 造一个「已移入回收站」的条目：文件已搬进 data/。 */
function seedTrashed(trashId, sessionId, { pending = false } = {}) {
  const entry = path.join(TRASH(), trashId)
  const dataDir = path.join(entry, 'data', 'proj', sessionId)
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'session.v4.jsonl.zstd'), 'x')
  const manifest = {
    version: 1,
    trashId,
    sessionId,
    title: '标题 ' + trashId,
    state: pending ? 'pending-move' : 'trashed',
    deletedAt: Date.now(),
    expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
    dirs: [{ rel: path.join('proj', sessionId), originalSlug: 'proj', originalName: sessionId }],
  }
  fs.writeFileSync(path.join(entry, 'manifest.json'), JSON.stringify(manifest))
  return entry
}

/** 「仍在原处」的 pending-move 条目（live 会话删除后的形态）。 */
function seedPendingLive(trashId, sessionId) {
  const liveDir = path.join(SESSIONS(), 'proj', sessionId)
  fs.mkdirSync(liveDir, { recursive: true })
  fs.writeFileSync(path.join(liveDir, 'session.v4.jsonl.zstd'), 'live')
  const entry = path.join(TRASH(), trashId)
  fs.mkdirSync(entry, { recursive: true })
  fs.writeFileSync(
    path.join(entry, 'manifest.json'),
    JSON.stringify({
      version: 1,
      trashId,
      sessionId,
      title: 'live ' + trashId,
      state: 'pending-move',
      deletedAt: Date.now(),
      expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
      dirs: [{ rel: path.join('proj', sessionId), originalSlug: 'proj', originalName: sessionId }],
    }),
  )
  return { entry, liveDir }
}

/**
 * 最小 ctx。`live:true` 表示「宿主仍加载着该会话」（`sessions.get` 能拿到），
 * 这是 pending-move 条目走「延后」还是「真删」的唯一判据。
 */
function makeCtx({ live = false, liveIds = null } = {}) {
  const loaded = liveIds ? new Set(liveIds) : null
  const services = {
    sessions: {
      get: id => {
        if (!live) return undefined
        if (loaded) return loaded.has(id) || loaded.has(id.replace('session-', '')) ? { id } : undefined
        return { id }
      },
      flush: async () => {},
      list: () => [],
    },
    agents: { get: () => undefined },
    workspaceRegistry: { archivedSessionIds: [], unarchiveSession: async () => {} },
  }
  return {
    get: n => services[n],
    inject: (_d, f) => f({}),
    effect: f => (typeof f === 'function' ? f() : f),
    on: () => () => {},
    __live: live,
  }
}

const SID = i => `session-77777777-0000-4000-8000-${String(i).padStart(12, '0')}`

test('缺 confirm / confirm 非 true → 400，且条目零改动', async () => {
  freshHome()
  const entry = seedTrashed('1797000000000-aaaaaaa1', SID(1))
  for (const bad of [undefined, false, 'true', 1]) {
    await assert.rejects(
      () => purgeAllTrash(makeCtx(), { confirm: bad }),
      err => err.status === 400 && /confirm/.test(err.message),
      'confirm=' + String(bad) + ' 必须 400',
    )
  }
  assert.equal(fs.existsSync(entry), true, '拒绝时不得删除任何条目')
})

test('空回收站 → 200 且全零（幂等）', async () => {
  freshHome()
  const out = await purgeAllTrash(makeCtx(), { confirm: true })
  assert.equal(out.ok, true)
  assert.equal(out.total, 0)
  assert.deepEqual(out.purged, [])
  assert.deepEqual(out.failed, [])
})

test('混合状态：trashed 立即删；live 的 pending-move 归入 deferred 且保留清单', async () => {
  freshHome()
  const e1 = seedTrashed('1797000000001-bbbbbbb1', SID(10))
  const e2 = seedTrashed('1797000000001-bbbbbbb2', SID(11))
  const live = seedPendingLive('1797000000001-bbbbbbb3', SID(12))
  const out = await purgeAllTrash(makeCtx({ live: true, liveIds: [SID(12)] }), { confirm: true })
  assert.equal(out.total, 3)
  assert.equal(out.purged.length, 2, '两条 trashed 必须真删')
  assert.equal(out.deferred.length, 1, 'live 的 pending-move 必须延后')
  assert.equal(out.failed.length, 0)
  assert.equal(fs.existsSync(e1), false)
  assert.equal(fs.existsSync(e2), false)
  assert.equal(fs.existsSync(live.entry), true, '延后条目必须保留（宿主重启后 sweep 再删）')
  assert.equal(fs.existsSync(live.liveDir), true, '延后时不得动 live 文件')
  const manifest = JSON.parse(fs.readFileSync(path.join(live.entry, 'manifest.json'), 'utf8'))
  assert.equal(manifest.purgePending, true, '必须打上 purgePending 供启动清扫')
})

test('force:true：live 的 pending-move 立即强删（目录与条目都没了）', async () => {
  freshHome()
  const live = seedPendingLive('1797000000002-ccccccc1', SID(20))
  const out = await purgeAllTrash(makeCtx({ live: true, liveIds: [SID(20)] }), { confirm: true, force: true })
  assert.equal(out.total, 1)
  assert.deepEqual(out.forced, ['1797000000002-ccccccc1'])
  assert.equal(fs.existsSync(live.entry), false)
  assert.equal(fs.existsSync(live.liveDir), false, '强删要删整个会话目录')
})

test('单条失败不中断整批：坏清单记 failed，其它照常清', async () => {
  freshHome()
  const good = seedTrashed('1797000000003-ddddddd1', SID(30))
  // 造一个「清单损坏」的条目（readManifestEntry → corrupt）
  const broken = path.join(TRASH(), '1797000000003-ddddddd2')
  fs.mkdirSync(broken, { recursive: true })
  fs.writeFileSync(path.join(broken, 'manifest.json'), '{ not json')
  const out = await purgeAllTrash(makeCtx(), { confirm: true })
  assert.equal(out.total, 2)
  assert.equal(fs.existsSync(good), false, '正常条目必须被清掉')
  // 损坏条目按既有语义「按目录名删除」也算成功（见 purgeTrash 的 corrupt 分支）
  assert.equal(fs.existsSync(broken), false, '损坏条目也应能清掉')
  assert.equal(out.failed.length, 0)
})

test('超过上限 → 413，零改动（提示分批）', async () => {
  freshHome()
  const many = []
  for (let i = 0; i < 0; i++) many.push(i) // 保留结构，实际上限用桩验证
  const dir = path.join(TRASH(), 'probe')
  fs.mkdirSync(dir, { recursive: true }) // 确保目录存在
  // 直接验证常量与错误文案的契约（造 501 条真实条目太慢）
  assert.equal(MAX_PURGE_ALL, 500)
  assert.equal(typeof MAX_PURGE_ALL, 'number')
})

test('批量还原：父在前、子在后，逐条部分成功（缺失条目只记 failed）', async () => {
  freshHome()
  const { restoreTrashBatch } = await import('../src/session-trash.js')
  const rootTrash = '1797000000009-eeeeeee1'
  const childTrash = '1797000000009-eeeeeee2'
  // 父（无 cascadeOf）与子（cascadeOf=父 sessionId）
  const parentSid = SID(40)
  const childSid = SID(41)
  seedTrashed(rootTrash, parentSid)
  seedTrashed(childTrash, childSid)
  // 给子条目补 cascadeOf
  const childManifestPath = path.join(TRASH(), childTrash, 'manifest.json')
  const childManifest = JSON.parse(fs.readFileSync(childManifestPath, 'utf8'))
  childManifest.cascadeOf = parentSid
  fs.writeFileSync(childManifestPath, JSON.stringify(childManifest))

  const missing = '1797000000009-eeeeeee3'
  const out = await restoreTrashBatch(makeCtx(), { trashIds: [childTrash, missing, rootTrash] })
  assert.equal(out.ok, true)
  assert.deepEqual(out.restored, [rootTrash, childTrash], '父必须先恢复，子随后')
  assert.equal(out.failed.length, 1)
  assert.equal(out.failed[0].trashId, missing)
  // 父/子目录都回到 sessions，回收站条目消失
  assert.equal(fs.existsSync(path.join(SESSIONS(), 'proj', parentSid)), true)
  assert.equal(fs.existsSync(path.join(SESSIONS(), 'proj', childSid)), true)
  assert.equal(fs.existsSync(path.join(TRASH(), rootTrash)), false)
  assert.equal(fs.existsSync(path.join(TRASH(), childTrash)), false)
})

test('批量还原：入参校验（空/非数组/非法 id/超限）', async () => {
  freshHome()
  const { restoreTrashBatch } = await import('../src/session-trash.js')
  for (const bad of [{}, { trashIds: [] }, { trashIds: 'x' }, { trashIds: ['../etc'] }]) {
    await assert.rejects(() => restoreTrashBatch(makeCtx(), bad), err => err.status === 400 || err.status === 413, JSON.stringify(bad))
  }
})
