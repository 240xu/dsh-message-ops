/**
 * 回收站生命周期（srv-audit D9/D10）。
 *
 * D9：`listTrash` 的过期清理只看 expiresAt、不认 manifest.state —— delete 回滚失败留下的
 *     `state=moving` 孤儿（磁盘上只剩这一份副本、留给人工恢复）7 天后被静默删除。
 * D10：损坏清单的条目在 `listTrash` 里被 `continue` 掉（永久隐身）、`purgeTrash` 读坏清单
 *     500 无法清理、回收站根不可读时用 200 [] 掩盖错误。
 *
 * 这些用例全部走真文件系统 + 真 manifest + 真 ctx；moving 孤儿由真 delete 的失败回滚
 * 制造（不是手写枚举），锁住「旧行为红、新行为绿」的差异。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { OpsError } from '../src/session-file.js'
import {
  TRASH_RETENTION_MS,
  deleteSessionToTrash,
  listTrash,
  purgeTrash,
  restoreTrash,
  trashRoot,
} from '../src/session-trash.js'

const DAY = 24 * 60 * 60 * 1000
const SID = 'session-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const OTHER = 'session-cccccccc-dddd-4eee-8fff-000000000000'
const TRASH_ID_RE = /^\d{10,}-[0-9a-f]{8}$/

/** 每个用例独立 DSH_HOME；list/purge/restore 用最小 ctx（不需要宿主服务）。 */
const listCtx = { get: () => undefined }

function tempHome(t) {
  const home = makeTempDir('mops-trash-life-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  return home
}

function seedSession(home, sessionId = SID) {
  const dir = path.join(home, 'sessions', '--tmp-project--', sessionId)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'fake-frame')
  return dir
}

/** 非 live、无 workspace 的最小删除 ctx：delete 走 legacy 元数据剥离路径。 */
function deleteCtx({ onDelete } = {}) {
  const proj = new Map([[SID, { rows: { title: { val: '会话标题' } } }]])
  const projTable = {
    get: k => proj.get(k),
    delete: async k => {
      if (onDelete) await onDelete(k)
      proj.delete(k)
    },
    put: async (k, v) => {
      proj.set(k, v)
    },
  }
  const sd = { get: name => (name === 'session_projcache' ? { table: () => projTable } : undefined) }
  return {
    get(name) {
      if (name === 'storageDomain') return sd
      if (name === 'agents') return { get: () => undefined }
      if (name === 'sessions') return { get: () => undefined }
      return undefined
    },
  }
}

function trashEntryNames() {
  try {
    return fs
      .readdirSync(trashRoot(), { withFileTypes: true })
      .filter(e => e.isDirectory() && TRASH_ID_RE.test(e.name))
      .map(e => e.name)
  } catch {
    return []
  }
}

function entryRoot(trashId) {
  return path.join(trashRoot(), trashId)
}

function payloadPath(trashId, rel) {
  return path.join(entryRoot(trashId), 'data', ...rel.split(/[\\/]+/))
}

/**
 * 手写一个真实的回收站条目（真目录 + 真 manifest + 真 payload）。
 * manifest 传字符串时原样写入（用来制造损坏清单）；不传则不写 manifest。
 */
function writeRawEntry(trashId, { manifest, payload = true, sessionId = SID } = {}) {
  const root = entryRoot(trashId)
  fs.mkdirSync(root, { recursive: true })
  if (manifest !== undefined) {
    fs.writeFileSync(path.join(root, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  }
  if (payload) {
    const dir = payloadPath(trashId, path.join('proj', sessionId))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'only-copy')
  }
  return root
}

/** 结构完整、删于 deletedAt 的清单；overrides 覆盖字段（如 state/expiresAt/sessionId）。 */
function manifestFor(trashId, overrides = {}) {
  const deletedAt = Number(trashId.slice(0, trashId.indexOf('-')))
  const sessionId = overrides.sessionId || SID
  return {
    version: 1,
    trashId,
    sessionId,
    title: '孤儿会话',
    state: 'trashed',
    deletedAt,
    expiresAt: deletedAt + TRASH_RETENTION_MS,
    dirs: [{ rel: path.join('proj', sessionId), originalSlug: 'proj', originalName: sessionId }],
    ...overrides,
  }
}

function backdateExpiry(trashId, ms = 1000) {
  const manifestPath = path.join(entryRoot(trashId), 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.expiresAt = Date.now() - ms
  fs.writeFileSync(manifestPath, JSON.stringify(manifest))
}

/**
 * 用真 delete 的失败回滚制造 state=moving 孤儿条目。
 * 在 stripMetadata 阶段制造「回滚失败」：源目录被重建且非空、manifest.json.tmp 变成目录
 * （0.33.7 起 delete 的失败路径会故意保留 trash 条目，把唯一副本留给人工恢复）。
 */
async function seedMovingOrphan(t) {
  const home = tempHome(t)
  const dir = seedSession(home)
  const ctx = deleteCtx({
    onDelete: async () => {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'blocker'), 'x')
      fs.mkdirSync(path.join(entryRoot(trashEntryNames()[0]), 'manifest.json.tmp'), { recursive: true })
    },
  })
  await assert.rejects(() => deleteSessionToTrash(ctx, SID, '会话标题'))

  const names = trashEntryNames()
  assert.equal(names.length, 1, '失败的回滚必须保留一个 trash 条目')
  const trashId = names[0]
  const manifest = JSON.parse(fs.readFileSync(path.join(entryRoot(trashId), 'manifest.json'), 'utf8'))
  assert.equal(manifest.state, 'moving', '回滚失败的条目必须是 moving（唯一副本留给人工恢复）')
  const payload = payloadPath(trashId, path.join('--tmp-project--', SID))
  assert.equal(fs.existsSync(payload), true, '唯一副本在 trash data 里')
  return { home, dir, trashId, payload }
}

// --- D9：moving 孤儿豁免自动清理 -------------------------------------------------

test('D9：真 delete 回滚失败留下的 moving 孤儿，过期后仍在列表且唯一副本不被自动清理', async (t) => {
  const { trashId, payload } = await seedMovingOrphan(t)
  backdateExpiry(trashId)

  const entries = await listTrash(listCtx, { purgeExpired: true })
  // 旧行为：条目被无条件 rm，下面四条全红。
  assert.equal(entries.length, 1, 'moving 孤儿必须继续可见（旧行为：连同唯一副本被静默删除）')
  assert.equal(entries[0].trashId, trashId)
  assert.equal(entries[0].state, 'moving', '调用方要能看出这是人工恢复孤儿而不是正常 trashed')
  assert.equal(fs.existsSync(payload), true, '唯一副本必须保留')
  assert.equal(fs.existsSync(entryRoot(trashId)), true, 'trash 条目必须保留（需要人工 purge）')
})

test('D9：moving 孤儿留给人工 purge —— 显式 purge 才删除唯一副本', async (t) => {
  const { dir, trashId, payload } = await seedMovingOrphan(t)
  const out = await purgeTrash(listCtx, trashId)
  assert.equal(out.ok, true)
  assert.equal(fs.existsSync(payload), false, '显式 purge 才删除唯一副本')
  assert.equal(fs.existsSync(entryRoot(trashId)), false)
  assert.equal(fs.existsSync(path.join(dir, 'blocker')), true, 'purge 只删 trash 条目，不碰宿主会话目录')
})

test('D9：任何非 trashed/pending-move 的异常态都豁免自动清理，不只是 moving', async (t) => {
  tempHome(t)
  const trashId = `${Date.now() - 8 * DAY}-abcdef12`
  writeRawEntry(trashId, { manifest: manifestFor(trashId, { state: 'restore-halted' }) })

  const entries = await listTrash(listCtx, { purgeExpired: true })
  // 旧行为：只看 expiresAt → 条目被删、列表为空。
  assert.equal(entries.length, 1, '异常态也要可见（交给人工 purge）')
  assert.equal(entries[0].state, 'restore-halted', 'state 原样透出')
  assert.equal(fs.existsSync(entryRoot(trashId)), true, '异常态条目不得被自动清理')
})

test('D9 边界：trashed / pending-move 过期仍会被自动清理（豁免不能扩散成永久堆积）', async (t) => {
  const home = tempHome(t)
  // trashed：真 delete 产生，再回填过期时间
  seedSession(home)
  const { trashId: trashedId } = await deleteSessionToTrash(deleteCtx(), SID, '会话标题')
  backdateExpiry(trashedId)
  // pending-move：live 会话只 archive、文件留在原处
  const liveDir = seedSession(home, OTHER)
  const pendingId = `${Date.now() - 8 * DAY}-bcd12345`
  writeRawEntry(pendingId, { manifest: manifestFor(pendingId, { state: 'pending-move', sessionId: OTHER }), payload: false })

  const entries = await listTrash(listCtx, { purgeExpired: true })
  assert.deepEqual(entries, [], '两种正常态过期后照旧被清理')
  assert.equal(fs.existsSync(entryRoot(trashedId)), false)
  assert.equal(fs.existsSync(entryRoot(pendingId)), false)
  assert.ok(fs.existsSync(path.join(liveDir, 'session.v4.jsonl.zstd')), 'pending-move 的文件从未搬走，清理清单不能碰会话目录')
})

// --- D10：损坏清单可见 / 可清理 / 根不可读报错 ------------------------------------

test('D10：损坏清单的条目以 corrupt/state=corrupt 出现在列表，而不是永久隐身', async (t) => {
  tempHome(t)
  const trashId = `${Date.now()}-abcdef12`
  const root = writeRawEntry(trashId, { manifest: '{broken', payload: true })

  const entries = await listTrash(listCtx)
  // 旧行为：readManifest 抛错 → continue → entries 为空，条目永远看不到。
  assert.equal(entries.length, 1, '坏清单条目必须出现在列表里')
  assert.equal(entries[0].trashId, trashId)
  assert.equal(entries[0].corrupt, true, '调用方要能区分损坏条目')
  assert.equal(entries[0].state, 'corrupt')
  assert.ok(fs.existsSync(path.join(root, 'manifest.json')), '仅列目录，不得顺手删除')
  assert.ok(fs.existsSync(payloadPath(trashId, path.join('proj', SID))), 'payload 不得被列表删除')
})

test('D10：缺 manifest.json 的目录同样以 corrupt 列出（目录存在不等于条目不存在）', async (t) => {
  tempHome(t)
  const trashId = `${Date.now()}-12345678`
  writeRawEntry(trashId, { payload: true })

  const entries = await listTrash(listCtx)
  // 旧行为：manifest 读取 ENOENT → 404 → continue → 条目隐身。
  assert.equal(entries.length, 1)
  assert.equal(entries[0].corrupt, true)
  assert.equal(entries[0].state, 'corrupt')
})

test('D10：损坏条目可按 id 手工 purge（旧实现读清单 500，无法清理）', async (t) => {
  tempHome(t)
  const trashId = `${Date.now()}-abcdef12`
  const root = writeRawEntry(trashId, { manifest: '{broken' })

  const out = await purgeTrash(listCtx, trashId)
  // 旧行为：readManifest 抛 OpsError 500 "corrupt trash manifest" → 永远清不掉。
  assert.equal(out.ok, true)
  assert.equal(out.corrupt, true, '结果要标明这是按目录名清理的损坏条目')
  assert.equal(fs.existsSync(root), false, '目录必须真的被删掉')
  assert.deepEqual(await listTrash(listCtx), [])
})

test('D10：从未用过回收站（根目录不存在）仍返回空列表而不是 500', async (t) => {
  tempHome(t)
  assert.deepEqual(await listTrash(listCtx), [], '首次使用不应因 ENOENT 报错')
})

test('D10：回收站根不可读时抛 OpsError（0.68.4 起 409，不再用 200 空列表掩盖）', async (t) => {
  tempHome(t)
  const root = trashRoot()
  fs.mkdirSync(path.dirname(root), { recursive: true })
  fs.writeFileSync(root, 'not-a-directory') // readdir → ENOTDIR

  // 旧行为：catch 后 return []（HTTP 200 空列表掩盖存储故障）。
  // 0.68.4（冷启动审计 D7）：ENOTDIR/EISDIR/EEXIST 归入「存储布局被篡改」→ 409
  // 并给出下一步；此前一律 500「internal error」，用户看不到是什么形状问题。
  await assert.rejects(
    () => listTrash(listCtx),
    e => e instanceof OpsError && e.status === 409 && /trash/i.test(e.message) && /ENOTDIR/.test(e.message),
  )
  assert.equal(fs.existsSync(root), true, '只读，不得改坏掉的根')
})

test('D10：损坏条目的自动清理按 trashId 前缀年龄，新鲜/年龄未知的保持可见', async (t) => {
  tempHome(t)
  const oldId = `${Date.now() - 8 * DAY}-abcdef12`
  const freshId = `${Date.now()}-12345678`
  const unknownId = '1000000000-abcdef12' // 10 位前缀（1970 级），不是本插件写出的删除时间
  writeRawEntry(oldId, { manifest: '{broken' })
  writeRawEntry(freshId, { manifest: '{broken' })
  writeRawEntry(unknownId, { manifest: '{broken' })

  const entries = await listTrash(listCtx, { purgeExpired: true })
  // 旧行为：三条全隐身（列表为空），oldId 的目录也不会被清理。
  assert.equal(fs.existsSync(entryRoot(oldId)), false, '按 trashId 推算已过保留期 → 自动清理')
  assert.deepEqual(entries.map(e => e.trashId).sort(), [freshId, unknownId].sort(), '新鲜与年龄未知的损坏条目继续可见')
  for (const id of [freshId, unknownId]) {
    assert.equal(entries.find(e => e.trashId === id).corrupt, true)
    assert.equal(fs.existsSync(entryRoot(id)), true, '不确定年龄时宁可不删')
  }
})

// --- restore：corrupt / moving 必须明确 409，不能 500 泄露内部细节 -----------------

test('restore：损坏条目明确 409 并提示 purge，不泄露内部错误也不改动目录', async (t) => {
  tempHome(t)
  const trashId = `${Date.now()}-abcdef12`
  const root = writeRawEntry(trashId, { manifest: '{broken', payload: true })

  // 旧行为：readManifest 抛 OpsError 500 "corrupt trash manifest"。
  await assert.rejects(
    () => restoreTrash(listCtx, trashId),
    e => e instanceof OpsError && e.status === 409 && /corrupt|purge/i.test(e.message),
  )
  assert.equal(fs.existsSync(root), true, '失败后条目必须留着（用户还能 purge）')
})

test('restore：moving 孤儿明确 409 且不搬动唯一副本', async (t) => {
  const home = tempHome(t)
  const trashId = `${Date.now()}-abcdef12`
  const root = writeRawEntry(trashId, { manifest: manifestFor(trashId, { state: 'moving' }), payload: true })
  const payload = payloadPath(trashId, path.join('proj', SID))

  // 旧行为：把 payload 当普通 trashed 条目搬回 sessions/ 并删掉清单（假恢复半个删除）。
  await assert.rejects(
    () => restoreTrash(listCtx, trashId),
    e => e instanceof OpsError && e.status === 409 && /moving|purge/i.test(e.message),
  )
  assert.equal(fs.existsSync(payload), true, '唯一副本不得被搬走')
  assert.equal(fs.existsSync(root), true, '条目不得被删')
  assert.equal(fs.existsSync(path.join(home, 'sessions', 'proj', SID)), false, '不得在 sessions 下造出半恢复目录')
})
