/**
 * 0.52.1 磁盘写路径审计（真执行，隔离 DSH_HOME）。
 *
 * 覆盖七个「会丢数据/损坏日志」的构造，均为 0.52.0 上实测失败、0.52.1 修复后的回归：
 *   ① 撕裂尾之后绕过事务直接 append → 新帧对读侧不可达，宿主修复时被整段丢弃；
 *   ② 回收站清单 rename 失败 → 不得留下半份清单/tmp，错误必须可操作（507）；
 *   ③ 会话锁必须覆盖过期自动清理，且清理按**锁内重读**的清单决策；
 *   ④ restore/purge 不得用锁外快照的 state 决策（清单可能已推进到 moving）；
 *   ⑤ 跨盘复制失败 → 不得把半份副本留在 sessions/（宿主看到损坏会话、重试被 409 挡）；
 *   ⑥ delete 回滚成功（文件已回 sessions/）必须同步取消 archive，否则语义上是「幽灵会话」；
 *   ⑦ 磁盘满/无权限必须变成可读的 403/507，而不是脱敏成 internal error。
 *
 * 另含两条读写边界：legacy 删除的工作区成员清理失败必须回 warning；
 * 帧内垃圾字节必须被识别成「日志状态」（409 + 修复指引）而不是内部 500。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'

process.env.DSH_HOME = makeTempDir('mops-disk-audit-')
const HOME = process.env.DSH_HOME
const { encodeSessionFile, readSessionFile, readSessionFileAsync } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')
const trash = await import('../src/session-trash.js')
const { withSessionLock } = await import('../src/write-lock.js')

const emptyCtx = { get: () => undefined }

let counter = 0
function freshSid() {
  counter += 1
  const hex = String(counter).padStart(8, '0')
  return `session-${hex}-0000-4000-8000-000000000000`
}

function header(sid) {
  return { type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/audit', delegationDepth: 0 }
}

function userEvent(seq, text) {
  return {
    type: 'user/message',
    seq,
    time: 1790000000000 + seq,
    data: { id: `u${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    surfaceOp: 'append',
  }
}

/** 建一个合法的 v4 会话目录，返回 { sid, dir, log }。 */
function seed(sid = freshSid()) {
  const dir = path.join(HOME, 'sessions', 'proj-audit', sid)
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, 'session.v4.jsonl.zstd')
  const events = [userEvent(0, '第一问'), userEvent(1, '第二问')]
  fs.writeFileSync(log, encodeSessionFile(header(sid), events))
  return { sid, dir, log, events }
}

function frame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
}

/** 把过期时间改到过去，让 listTrash 的自动清理命中。 */
function expireEntry(trashId) {
  const manifestPath = path.join(trash.trashRoot(), trashId, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.expiresAt = Date.now() - 1000
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  return manifestPath
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20))

// ───────────────────────────────────────────────────────────────────────────
// ① 追加语义：撕裂尾之后继续 append 会写出「读侧不可达」的帧
// ───────────────────────────────────────────────────────────────────────────
test('① 撕裂尾：事务级写入口 409 且文件不变；绕过事务 append 的帧会被读侧隐藏、宿主修复时丢弃', async () => {
  const { sid, log } = seed()
  // 模拟进程被杀/磁盘满留下的半帧：完整帧只写到一半就断。
  const pending = frame(JSON.stringify(userEvent(2, '半帧')) + '\n')
  fs.appendFileSync(log, pending.subarray(0, pending.length - 6), { flag: 'a' })
  const tornBytes = fs.readFileSync(log)
  const torn = await readSessionFileAsync(log)
  assert.equal(torn.tornTail, true, '半帧必须被识别成 torn tail')
  const tornStart = torn.tornStart
  assert.deepEqual(torn.events.map(e => e.seq), [0, 1], '撕裂尾之前的完整帧全部可读')

  // 生产写入口：读盘发现 torn tail → 409，一个字节都不追加。
  await assert.rejects(
    () => _internals.opsCommit(emptyCtx, 'delete', sid, 0),
    e => e.status === 409 && /torn tail/i.test(e.message),
    '撕裂尾必须被写入口拒绝（否则残字节与新帧拼成非法帧界）',
  )
  assert.deepEqual(fs.readFileSync(log), tornBytes, '拒绝时文件必须逐字节不变')

  // 构造对照：只有测试钩子能绕过事务直接 append（生产没有第二个写入口）。
  await _internals.diskAppend(log, [userEvent(3, '半帧之后追加的帧')])
  let hidden = false
  try {
    const read = await readSessionFileAsync(log)
    hidden = !read.events.some(e => e.seq === 3)
  } catch (error) {
    // 撕裂帧的半截结构与后写帧拼在一起会读出非法帧界：整份日志被判损坏（fail-closed）。
    hidden = /corrupt session log/.test(String(error && error.message))
  }
  assert.equal(hidden, true, '撕裂尾之后追加的帧对读侧不可达（要么被忽略，要么整份判损坏）')

  // 宿主修复 = 截断到 tornStart：后追加的帧被静默丢弃 —— 这正是写入口必须 409 的原因。
  fs.truncateSync(log, tornStart)
  const repaired = readSessionFile(log)
  assert.ok(!repaired.events.some(e => e.seq === 3), '宿主修复后追加的帧确实消失（写侧必须拒绝，而不是自愈）')
  assert.deepEqual(repaired.events.map(e => e.seq), [0, 1], '完整前缀必须原样保留')
})

// ───────────────────────────────────────────────────────────────────────────
// ② 写入原子性 + ⑤ 磁盘满：清单先 fsync 再 rename；失败不留半份文件
// ───────────────────────────────────────────────────────────────────────────
test('②⑤ 清单原子写：fsync 后 rename；ENOSPC 时无 manifest/tmp 残留、错误 507 可操作、会话日志未动', async () => {
  const { sid, log } = seed()
  const original = fs.readFileSync(log)

  const realRename = fs.renameSync
  const realFsync = fs.fsyncSync
  let fsyncCalls = 0
  let failManifestRename = true
  fs.fsyncSync = fd => {
    fsyncCalls += 1
    return realFsync(fd)
  }
  fs.renameSync = (src, dst) => {
    if (failManifestRename && String(src).endsWith('manifest.json.tmp')) {
      const error = new Error('ENOSPC: no space left on device')
      error.code = 'ENOSPC'
      throw error
    }
    return realRename(src, dst)
  }
  let error = null
  try {
    await trash.deleteSessionToTrash(emptyCtx, sid, '第一问')
  } catch (e) {
    error = e
  } finally {
    fs.renameSync = realRename
    fs.fsyncSync = realFsync
  }
  void failManifestRename

  assert.ok(error, 'rename 失败必须让删除失败（不能假装成功）')
  assert.equal(error.status, 507, '磁盘满必须是 507，而不是被脱敏的 500')
  assert.match(error.message, /out of disk space/)
  assert.match(error.message, /session log itself is unchanged/)
  assert.ok(fsyncCalls > 0, 'manifest 临时文件必须先 fsync（断电不丢内容）')

  const root = trash.trashRoot()
  assert.deepEqual(fs.existsSync(root) ? fs.readdirSync(root) : [], [], '失败后不得留下条目目录（本用例是首个建回收站的用例）')
  assert.equal(fs.existsSync(path.join(root, 'manifest.json.tmp')), false, '不得留下半写 tmp')
  assert.deepEqual(fs.readFileSync(log), original, '会话日志必须逐字节不变')
  assert.equal(fs.existsSync(path.join(HOME, 'sessions', 'proj-audit', sid)), true, '会话目录必须还在')
})

// ───────────────────────────────────────────────────────────────────────────
// ③ 锁覆盖面：过期自动清理必须等会话锁
// ───────────────────────────────────────────────────────────────────────────
test('③ 锁覆盖面：会话锁被占用时，过期自动清理不得删除回收站条目', async () => {
  const { sid } = seed()
  const del = await trash.deleteSessionToTrash(emptyCtx, sid, '第一问')
  expireEntry(del.trashId)
  const root = path.join(trash.trashRoot(), del.trashId)

  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const holding = withSessionLock(sid, () => gate)
  await tick()
  const purging = trash.listTrash(emptyCtx, { purgeExpired: true, now: Date.now() })
  await tick()
  assert.equal(fs.existsSync(root), true, '锁被占用时自动清理必须等待（否则会删掉别人正在恢复的唯一副本）')
  release()
  await holding
  await purging
  assert.equal(fs.existsSync(root), false, '释放会话锁后自动清理照常执行')
})

test('③ 锁覆盖面：自动清理按锁内重读的清单决策，不按锁外快照', async () => {
  const { sid } = seed()
  const del = await trash.deleteSessionToTrash(emptyCtx, sid, '第一问')
  const manifestPath = expireEntry(del.trashId)
  const root = path.join(trash.trashRoot(), del.trashId)

  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const holding = withSessionLock(sid, () => gate)
  await tick()
  const purging = trash.listTrash(emptyCtx, { purgeExpired: true, now: Date.now() })
  await tick()
  // 等待锁期间清单推进到「删除未完成」（moving）：这种状态永远不允许自动清理。
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.state = 'moving'
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  release()
  await holding
  await purging
  assert.equal(fs.existsSync(root), true, '锁内重读发现 moving 后必须放弃自动清理（锁外快照是 trashed）')
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).state, 'moving')
})

// ───────────────────────────────────────────────────────────────────────────
// ③④ 读-改-写不跨锁用快照
// ───────────────────────────────────────────────────────────────────────────
test('③④ restore 在锁内重读清单：等待锁期间清单变 moving → 拒绝恢复，数据不动', async () => {
  const { sid, dir } = seed()
  const del = await trash.deleteSessionToTrash(emptyCtx, sid, '第一问')
  const manifestPath = path.join(trash.trashRoot(), del.trashId, 'manifest.json')
  const dataLog = path.join(trash.trashRoot(), del.trashId, 'data', 'proj-audit', sid, 'session.v4.jsonl.zstd')
  const before = fs.readFileSync(dataLog)

  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const holding = withSessionLock(sid, () => gate)
  await tick()
  const restoring = trash.restoreTrash(emptyCtx, del.trashId).then(
    value => ({ ok: true, value }),
    error => ({ ok: false, error }),
  )
  await tick()
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.state = 'moving'
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  release()
  await holding
  const outcome = await restoring

  assert.equal(outcome.ok, false, '清单已是 moving（不完整删除）时必须拒绝自动恢复')
  assert.equal(outcome.error.status, 409)
  assert.match(outcome.error.message, /incomplete delete/)
  assert.equal(fs.existsSync(dir), false, '不得把数据搬回 sessions/')
  assert.deepEqual(fs.readFileSync(dataLog), before, '回收站里的唯一副本必须原样保留')
})

// ───────────────────────────────────────────────────────────────────────────
// ④ 回收站移动：跨盘复制失败不得留下半份会话目录
// ───────────────────────────────────────────────────────────────────────────
test('④ restore 跨盘复制中途失败：sessions/ 不留残目录，回收站副本完好，去掉故障后重试成功', async () => {
  const { sid, dir, log } = seed()
  const original = fs.readFileSync(log)
  const del = await trash.deleteSessionToTrash(emptyCtx, sid, '第一问')
  const trashData = path.join(trash.trashRoot(), del.trashId, 'data', 'proj-audit', sid, 'session.v4.jsonl.zstd')

  const realRename = fs.renameSync
  const realCp = fs.cpSync
  let injected = false
  fs.renameSync = () => {
    const error = new Error('EXDEV: cross-device link')
    error.code = 'EXDEV'
    throw error
  }
  fs.cpSync = (src, dst, opts) => {
    realCp(src, dst, opts) // 真的复制了一份
    fs.writeFileSync(path.join(dst, 'session.v4.jsonl.zstd'), 'PARTIAL') // 但内容只到一半
    injected = true
    const error = new Error('ENOSPC: no space left on device')
    error.code = 'ENOSPC'
    throw error
  }
  let error = null
  try {
    await trash.restoreTrash(emptyCtx, del.trashId)
  } catch (e) {
    error = e
  } finally {
    fs.renameSync = realRename
    fs.cpSync = realCp
  }

  assert.equal(injected, true, '前置：必须真的走到跨盘复制分支')
  assert.equal(error.status, 507, '跨盘复制失败必须是可操作的 507')
  assert.equal(fs.existsSync(dir), false, 'sessions/ 不得留下半份（宿主会看到日志损坏的会话）')
  assert.deepEqual(fs.readFileSync(trashData), original, '回收站里的唯一副本必须完好')

  // 故障消失后重试：必须能恢复，且日志逐字节等于删除前。
  const restored = await trash.restoreTrash(emptyCtx, del.trashId)
  assert.equal(restored.ok, true)
  assert.deepEqual(fs.readFileSync(log), original, '恢复后日志必须与删除前逐字节一致')
  assert.equal(fs.existsSync(path.join(trash.trashRoot(), del.trashId)), false, '成功后该回收站条目清空')
})

// ───────────────────────────────────────────────────────────────────────────
// ④ delete 回滚：文件回到 sessions/ 后必须同步取消 archive
// ───────────────────────────────────────────────────────────────────────────
test('④ delete 回滚：清单写失败但目录已搬回 → archive 墓碑必须一并撤回（不留幽灵会话）', async () => {
  const { sid, dir } = seed()
  const archived = new Set()
  const registry = {
    get archivedSessionIds() {
      return [...archived]
    },
    async archiveSession(id) {
      archived.add(id)
      return true
    },
    async unarchiveSession(id) {
      archived.delete(id)
    },
    async pinSession() {},
  }
  const ctx = { get: name => (name === 'workspaceRegistry' ? registry : undefined), inject: () => {}, on: () => () => {}, effect: fn => fn() }
  fs.mkdirSync(trash.trashRoot(), { recursive: true })
  const before = new Set(fs.readdirSync(trash.trashRoot()))

  const realRename = fs.renameSync
  let manifestRenames = 0
  fs.renameSync = (src, dst) => {
    if (String(src).endsWith('manifest.json.tmp') && String(dst).endsWith('manifest.json')) {
      manifestRenames += 1
      if (manifestRenames === 2) {
        const error = new Error('ENOSPC: no space left on device')
        error.code = 'ENOSPC'
        throw error
      }
    }
    return realRename(src, dst)
  }
  let error = null
  try {
    await trash.deleteSessionToTrash(ctx, sid, '第一问')
  } catch (e) {
    error = e
  } finally {
    fs.renameSync = realRename
  }

  assert.equal(error.status, 507)
  assert.deepEqual([...archived], [], '文件已回滚回 sessions/，会话不得继续处于 archived（侧栏隐藏且无回收站条目 = 幽灵）')
  assert.equal(fs.existsSync(dir), true, '会话目录必须回到 sessions/')
  assert.deepEqual([...fs.readdirSync(trash.trashRoot())].filter(name => !before.has(name)), [], '成功回滚后不得残留本次回收站条目')
})

// ───────────────────────────────────────────────────────────────────────────
// ④⑤ legacy 删除：工作区成员清理失败必须回 warning（不能静默）
// ───────────────────────────────────────────────────────────────────────────
test('④ legacy 删除：workspace 成员清理失败必须进 warnings（旧实现整段静默吞掉）', async () => {
  const { sid } = seed()
  const table = {
    entries: () => [['ws-1', { sessionIds: [sid], title: 'ws' }]],
    put: async () => {
      throw new Error('storage refused the write')
    },
  }
  const storageDomain = { get: name => (name === 'workspace' ? { table: () => table } : undefined) }
  const ctx = { get: name => (name === 'storageDomain' ? storageDomain : undefined), inject: () => {}, on: () => () => {}, effect: fn => fn() }

  const result = await trash.deleteSessionToTrash(ctx, sid, '第一问')
  assert.equal(result.ok, true, '元数据失败不阻断删除（文件已搬走，宿主可重建）')
  assert.ok(Array.isArray(result.warnings), '必须把元数据失败回给调用方')
  assert.ok(
    result.warnings.some(w => /workspace ws-1 membership/.test(w)),
    '工作区成员清理失败必须具名可见: ' + JSON.stringify(result.warnings),
  )
})

// ───────────────────────────────────────────────────────────────────────────
// ⑤ 无权限：必须是可操作的 403，而不是脱敏的 internal error
// ───────────────────────────────────────────────────────────────────────────
test('⑤ EACCES：回收站目录不可写 → OpsError 403 + 目录权限建议，会话日志未动', { skip: process.getuid && process.getuid() === 0 ? 'root 无视权限位' : false }, async () => {
  const { sid, log } = seed()
  const original = fs.readFileSync(log)
  const root = trash.trashRoot()
  fs.mkdirSync(root, { recursive: true })
  const before = new Set(fs.readdirSync(root))
  const realStat = fs.statSync(root).mode
  fs.chmodSync(root, 0o555)
  let error = null
  try {
    await trash.deleteSessionToTrash(emptyCtx, sid, '第一问')
  } catch (e) {
    error = e
  } finally {
    fs.chmodSync(root, realStat)
  }

  assert.ok(error, '不可写时删除必须失败')
  assert.equal(error.status, 403, '权限错误必须是 403（500 会被脱敏成 internal error）')
  assert.match(error.message, /permission denied/)
  assert.match(error.message, /permissions/i)
  assert.deepEqual(fs.readFileSync(log), original, '会话日志必须逐字节不变')
  assert.deepEqual([...new Set([...fs.readdirSync(root)].filter(name => !before.has(name)))], [], '不得留下新条目目录')
})

// ───────────────────────────────────────────────────────────────────────────
// ⑤ 日志状态错误：帧内垃圾字节必须 409 + 修复指引（不是内部 500）
// ───────────────────────────────────────────────────────────────────────────
test('⑤ 日志损坏：帧间垃圾字节 → errorStatusOf 409，公开文案给出宿主修复指引', async () => {
  const { sid, log } = seed()
  fs.appendFileSync(log, Buffer.from('GARBAGE')) // 4+ 字节非魔数 → scanZstdFrames 抛错
  let error = null
  try {
    await _internals.opsCommit(emptyCtx, 'delete', sid, 0)
  } catch (e) {
    error = e
  }
  assert.ok(error, '损坏日志必须拒绝写')
  assert.equal(_internals.errorStatusOf(error), 409, '日志状态问题必须是 409（0.47.0 E20 口径）')
  const pub = _internals.publicErrorOf(error, 409)
  assert.equal(pub.status, 409)
  assert.match(pub.error, /corrupt or unreadable/)
  assert.match(pub.error, /open it once in the dsh host to repair/)
})

test('⑤ 真实 ENOSPC + 回滚被跳过：必须 507 并可操作（0.57.0 修掉「脱敏 500」）', { skip: process.platform !== 'linux' ? '需要 /dev/full' : false }, async () => {
  // 构造：/dev/full 的任何写入都返回 ENOSPC（真实内核错误，不是注入）。
  // diskAppend 只在「文件大小恰好 = before + 本帧长度」时回滚；磁盘满时大小对不上
  // → 跳过 truncate → 抛 AggregateError（append 错误 + rollback 错误）。
  //
  // 0.57.0（error-surface）起，这条路径在 diskAppend 内部就被映射成
  // 「507 + 结果未知 + 让宿主修复」：
  //  - 旧行为是裸 AggregateError → errorStatusOf 500 → publicErrorOf 脱敏成
  //    「internal error (details in the dsh server log)」，用户既不知道是磁盘满，
  //    也不知道日志尾可能留了半帧；
  //  - 与同一次 ENOSPC 在 /session/delete（507 + 指引）不同码不同文案 = 漂移。
  const error = await _internals.diskAppend('/dev/full', [userEvent(0, '写不进去')]).catch(e => e)
  assert.ok(error, 'ENOSPC 必须抛出')
  assert.equal(error instanceof AggregateError, false, '回滚失败形态已被映射成 OpsError（不再外泄 AggregateError）')
  assert.equal(_internals.errorStatusOf(error), 507, '磁盘满必须是 507（不是脱敏 500）')
  const pub = _internals.publicErrorOf(error, 507)
  assert.equal(pub.status, 507)
  assert.match(pub.error, /out of disk space|disk is full/, '必须说明磁盘满')
  assert.match(pub.error, /could not be rolled back/, '必须说明结果未知：半帧可能留在日志里')
  assert.match(pub.error, /open the session once in the dsh host so it repairs the log/, '必须给出修复下一步')
  assert.match(pub.error, /free space/, '必须给出磁盘满的下一步')
  assert.doesNotMatch(pub.error, /\/dev\/full|\/home\/|\.zstd/, '响应体不得带内部路径')
})

// ───────────────────────────────────────────────────────────────────────────
// ⑥ 孤儿：磁盘路径在 append 之前失败时一个字节都不写（单帧 append = 天然原子批）
// ───────────────────────────────────────────────────────────────────────────
test('⑥ 孤儿：磁盘路径规划失败（目标 seq 不存在）不落任何字节，日志保持可加载', async () => {
  const { sid, log } = seed()
  const before = fs.readFileSync(log)
  await assert.rejects(
    () => _internals.opsCommit(emptyCtx, 'delete', sid, 999),
    e => e.status === 404 || e.status === 409,
    '不存在的 seq 必须在规划阶段被拒',
  )
  assert.deepEqual(fs.readFileSync(log), before, '规划/物化阶段失败不得写 preamble（否则留下常开合成 turn）')
  const read = readSessionFile(log)
  assert.deepEqual(read.events.map(e => e.seq), [0, 1], '日志仍可完整加载')
  assert.equal(read.tornTail, false, '不得留下撕裂尾')
})
