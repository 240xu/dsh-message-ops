/**
 * 批量删除会话（0.68.0）。
 *
 * 语义与单条删除**完全一致**（同一把会话锁、同一套 archive 墓碑 + 回收站清单、
 * 同一套失败映射），区别只有三点：
 *   1. 逐条执行，**部分成功**：某一条失败（运行中 / 已被别处删掉 / 磁盘满）不会
 *      回滚其它已完成的条目 —— 批量里做「全或无」会让一次 ENOSPC 白等所有会话；
 *   2. 可选级联：默认把每个根会话派生的 `origin='subagent'` 后代一起删（深先），
 *      fork / rewind / side 等独立会话**不连带**、只在结果里按 origin 点名；
 *   3. 结果逐条回报，并给出汇总（成功 / 延后 / 跳过 / 失败），前端据此展示进度。
 *
 * 上限 200 条/次：再大就不是「清理」而是「迁移」，一次请求占住事件循环得不偿失。
 *
 * @module session-batch
 */
import { OpsError } from './ops-core.js'
import { isSessionId } from './session-file.js'
import { buildLineageIndex, subagentDescendantsOf } from './session-cascade.js'
import { deleteSessionToTrash, purgeSessionDirect, restoreTrash, preflightCascadeRoot, preflightCascadeChildren } from './session-trash.js'
import { errorStatusOf, publicErrorOf } from './errors.js'

/** 单次批量删除的条目上限。 */
export const MAX_BATCH_ITEMS = 200

/** 两种 sessionId 拼写（`uuid` / `session-<uuid>`）归一成同一个键。 */
function canonicalSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
}

/** 已永久删除子代理的不可逆部分成功说明（仅 purge 级联会用到）。 */
function purgedNote(purgedChildren) {
  return purgedChildren.length > 0
    ? `; previously purged subagent session(s) were permanently removed before the failure: ${purgedChildren.join(', ')}`
    : ''
}

/**
 * 归一化批量请求里的 items：去重、校验形状。非法形状直接 400（不做「静默跳过」——
 * 用户勾了 3 条却删了 2 条且没有任何说明，是最难排查的一类 bug）。
 * @param {unknown} raw 请求体里的 items
 * @returns {{sessionId: string, expectedTitle: string}[]} 去重后的清单
 */
export function normalizeBatchItems(raw) {
  if (!Array.isArray(raw)) throw new OpsError('invalid items (array expected)', 400)
  if (raw.length === 0) throw new OpsError('invalid items (at least one session expected)', 400)
  if (raw.length > MAX_BATCH_ITEMS) {
    throw new OpsError(`too many items (at most ${MAX_BATCH_ITEMS} per request; split the batch)`, 413)
  }
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new OpsError('invalid items (object expected)', 400)
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
    if (!isSessionId(sessionId)) throw new OpsError('invalid sessionId in items', 400)
    const expectedTitle = typeof item.expectedTitle === 'string' ? item.expectedTitle : ''
    if (!expectedTitle) throw new OpsError('invalid expectedTitle in items', 400)
    const key = canonicalSessionId(sessionId)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ sessionId, expectedTitle })
  }
  return out
}

/**
 * 执行一次批量删除。
 *
 * @param {object} ctx 插件 ctx
 * @param {{items: Array<{sessionId: string, expectedTitle: string}>, cascade?: boolean, opId?: string}} body 归一化后的请求体
 * @param {{signal?: AbortSignal, maxSessions?: number}} [opts] 透传给写路径（断连取消排队）；
 *   `maxSessions` 可注入谱系扫描上限（测试/嵌入用，默认 `MAX_SCAN_SESSIONS`）
 * 汇总字段口径（每个请求项只归入一个终态，`deleted + failed + skipped + degraded = total`）：
 *   · `total`           请求的根 items 数（去重后）；
 *   · `deleted`         请求项中成功删除的数量（含经级联被删的请求项与 deferred 项），
 *                       **不含**未请求的级联后代；后代删除数见 `cascaded`；
 *   · `deferred`        请求项中进入延后删除（pending-move）的数量（`deleted` 的子集）；
 *   · `failed`          请求项中失败的数量（同一请求项根+子代理链路失败只计一次）；
 *   · `skipped`         请求项中未独立处理（已随其它请求项级联、或已不存在）的数量；
 *                       根失败后被恢复的请求子代理会按自身请求重新执行，不再归入 skipped；
 *   · `cascaded`        本次真正删除的 descendant 行数（含同时属于请求项的 descendant）；
 *   · `forks` / `rewinds` / `sides` 未连带删除的独立会话数量，按 origin 分类；
 *   · `degraded`        请求项中因 live 无法摘除而未改动文件的数量；
 *   · `descendantFailed` 未被请求的 descendant 失败数（不重复计入 `failed`）。
 * @returns {Promise<{ok: true, results: object[], summary: object}>} 逐条结果与汇总
 */
export async function deleteSessionsBatch(ctx, body, opts = {}) {
  const items = normalizeBatchItems(body && body.items)
  const cascade = !(body && body.cascade === false)
  const mode = body && body.mode === 'purge' ? 'purge' : 'trash'
  // 一次请求只建一次谱系索引：枚举要扫整个 sessions 根（读 headers，不解压正文），
  // 逐条重建会把 200 条的开销乘 200。
  const maxSessions =
    opts && Number.isSafeInteger(opts.maxSessions) && opts.maxSessions > 0 ? opts.maxSessions : undefined
  const index = cascade ? buildLineageIndex(maxSessions === undefined ? undefined : { maxSessions }) : null
  const results = []
  const deleted = new Set()
  const checked = new Set()
  const requested = new Set(items.map(item => canonicalSessionId(item.sessionId)))
  /** @type {Map<string, {state:'deleted'|'failed'|'skipped'|'degraded', deferred?:boolean}>} */
  const outcomes = new Map()

  const record = (sessionId, patch) => {
    const row = { sessionId, ...patch }
    results.push(row)
    return row
  }

  /** 删除一个会话并把结果归入三类之一。 */
  const removeOne = async (sessionId, expectedTitle, extra) => {
    const key = canonicalSessionId(sessionId)
    if (checked.has(key)) return null
    checked.add(key)
    try {
      // 0.70.0：`mode:'purge'` 时永久删除（不进回收站）；级联子会话也用同一模式，
      // 否则「父被永久删、子进了回收站」这种半语义最让人困惑。
      // 0.78.0：批量删除自己按深先编排后代，内部调用传 cascade:false，避免再扫一遍谱系。
      const purge = mode === 'purge'
      const out = purge
        ? await purgeSessionDirect(ctx, sessionId, extra && extra.cascadeOf ? '' : expectedTitle, {
            ...opts,
            cascade: false,
            ...(extra && extra.cascadeOf ? { skipTitleCheck: true } : {}),
          })
        : await deleteSessionToTrash(ctx, sessionId, expectedTitle, {
            ...opts,
            cascade: false,
            ...(extra && extra.cascadeOf ? { cascadeOf: extra.cascadeOf, skipTitleCheck: true } : {}),
            ...(extra && extra.preArchived ? { __preArchived: extra.preArchived } : {}),
          })
      if (purge && out.degraded && extra && extra.cascadeOf) {
        // 子会话仍被宿主加载且无法摘除：不能当作成功继续删根（会留下孤儿/半删除）。
        const row = {
          sessionId,
          ok: false,
          status: 409,
          error: `subagent session ${sessionId} is still loaded by the host and could not be detached`,
          ...(extra.cascadeOf ? { cascadeOf: extra.cascadeOf } : {}),
          ...(extra.role ? { role: extra.role } : {}),
        }
        outcomes.set(key, { state: 'failed' })
        record(sessionId, row)
        return row
      }
      const degradedRoot = purge && Boolean(out.degraded) && !(extra && extra.cascadeOf)
      if (!degradedRoot) deleted.add(key)
      const deferred = !purge && out.deferred === true
      outcomes.set(key, degradedRoot ? { state: 'degraded' } : { state: 'deleted', ...(deferred ? { deferred: true } : {}) })
      const row = {
        sessionId,
        ok: true,
        mode: purge ? 'purge' : 'trash',
        ...(purge ? { detached: out.detached === true } : { trashId: out.trashId, deferred }),
        ...(purge && out.degraded ? { degraded: out.degraded } : {}),
        ...(Array.isArray(out.warnings) && out.warnings.length > 0 ? { warnings: out.warnings.slice() } : {}),
        ...(extra && extra.cascadeOf ? { cascadeOf: extra.cascadeOf } : {}),
        ...(extra && extra.role ? { role: extra.role } : {}),
      }
      return record(sessionId, row)
    } catch (error) {
      // 单条失败不影响其它条目：状态码与文案沿用单条删除的（409 运行中 / 404 不存在 …）。
      const status = errorStatusOf(error)
      const pub = publicErrorOf(error, status, 'batch delete item')
      const row = {
        sessionId,
        ok: false,
        status,
        error: pub.error,
        ...(extra && extra.cascadeOf ? { cascadeOf: extra.cascadeOf } : {}),
        ...(extra && extra.role ? { role: extra.role } : {}),
      }
      outcomes.set(key, { state: 'failed' })
      return record(sessionId, row)
    }
  }

  const restoreTrashedChildren = async (processed) => {
    const failures = []
    for (const item of processed.slice().reverse()) {
      try {
        await restoreTrash(ctx, item.trashId)
        const row = item.row
        if (row) {
          row.ok = true
          row.kind = 'warning'
          row.warning = 'subagent-restored-after-root-failure'
          row.restored = true
          delete row.trashId
        }
        const key = canonicalSessionId(item.sessionId)
        if (requested.has(key)) {
          // 该子代理同时也是用户显式请求的条目：恢复回磁盘后必须按它自己的请求
          // 重新执行，不能因为曾被级联处理过（checked/deleted）就静默 skipped。
          deleted.delete(key)
          checked.delete(key)
          outcomes.delete(key)
        } else {
          outcomes.set(key, { state: 'skipped' })
        }
      } catch {
        failures.push(item.sessionId)
      }
    }
    return failures
  }

  for (const item of items) {
    const itemKey = canonicalSessionId(item.sessionId)
    // 已经作为别人的级联后代删掉的根，不再重复处理。
    if (deleted.has(itemKey) || checked.has(itemKey)) continue
    if (!cascade) {
      await removeOne(item.sessionId, item.expectedTitle, { role: 'root' })
      continue
    }
    const lineage = subagentDescendantsOf(index, item.sessionId)
    if (lineage.truncated) {
      // 0.80.18：谱系扫描/深度被截断时无法确认是否还有更深后代；删根会留下
      // 不可见子代理孤儿，因此 fail-closed 保留根与已知后代并报告失败。
      results.push({ sessionId: item.sessionId, ok: true, kind: 'warning', warning: 'lineage-depth-truncated', role: 'root' })
      if (!checked.has(itemKey)) {
        checked.add(itemKey)
        outcomes.set(itemKey, { state: 'failed' })
        record(item.sessionId, {
          sessionId: item.sessionId,
          ok: false,
          status: 409,
          error:
            'session lineage scan was truncated (more than 5000 sessions or nesting deeper than 64); refusing to delete because hidden subagent sessions could be left orphaned — verify the session subtree is complete, then retry',
          role: 'root',
        })
      }
      continue
    }
    const hasDescendants = lineage.descendants.length > 0
    let preflight = {}
    if (hasDescendants) {
      // 0.80.2（atomicity）：删任何子代理前先做根/子代可拒绝性预检；回收站模式的根
      // 预归档也在这里，archive 被拒时子代理零改动。
      try {
        preflight = await preflightCascadeRoot(ctx, item.sessionId, item.expectedTitle, { mode, skipTitleCheck: false })
        if (preflight.degraded) {
          // 根 live 且不可摘除：只取根的降级结果（不动文件），子代理零改动。
          await removeOne(item.sessionId, item.expectedTitle, { role: 'root' })
          continue
        }
        preflightCascadeChildren(ctx, lineage.descendants, { mode })
      } catch (error) {
        const status = errorStatusOf(error)
        const pub = publicErrorOf(error, status, 'batch delete preflight')
        if (!checked.has(itemKey)) {
          checked.add(itemKey)
          outcomes.set(itemKey, { state: 'failed' })
          record(item.sessionId, { sessionId: item.sessionId, ok: false, status, error: pub.error, role: 'root' })
        }
        continue
      }
    }
    const processedChildren = []
    const purgedChildren = []
    // 深先：先删叶子，成功后再删根 —— 中途失败时留下的是「根还在、少部分子已删」，
    // 比「根没了、子成孤儿」可恢复得多（用户在回收站还能把子恢复回去）。
    let descendantFailure = null
    for (const childId of lineage.descendants) {
      const row = await removeOne(childId, '', { cascadeOf: item.sessionId, role: 'descendant' })
      if (row === null) {
        // 该子代理已被本批次的另一条请求处理过：若它已被级联/独立删除，跳过即可；
        // 若它此前失败（或降级）仍留在磁盘上，绝不能删父会话留下看不见的孤儿。
        const childKey = canonicalSessionId(childId)
        const outcome = outcomes.get(childKey)
        if (descendantFailure === null && (!deleted.has(childKey) || (outcome && outcome.state !== 'deleted'))) {
          const existing = results.find(r => canonicalSessionId(r.sessionId) === childKey && r.ok === false)
          descendantFailure = existing || {
            sessionId: childId,
            ok: false,
            status: 409,
            error: `subagent session ${childId} could not be deleted because an earlier attempt failed`,
          }
        }
        continue
      }
      if (row && row.ok === false) {
        if (row.status === 404) {
          // 子代理已经被别处删掉 / 只剩 0.4 删除残留：没有东西需要级联，不阻断根会话。
          row.ok = true
          row.kind = 'warning'
          row.warning = 'subagent-already-gone'
          delete row.status
          delete row.error
          outcomes.set(canonicalSessionId(childId), { state: 'skipped' })
        } else if (descendantFailure === null) {
          descendantFailure = row
        }
      } else if (row && row.ok === true && typeof row.trashId === 'string') {
        processedChildren.push({ sessionId: childId, trashId: row.trashId, row })
      } else if (row && row.ok === true && row.mode === 'purge') {
        purgedChildren.push(childId)
      }
    }
    if (descendantFailure !== null) {
      // 子代理没删掉时不能删根，否则又留下一个没有父会话的子代理孤儿；
      // 已移入回收站的兄弟子代理恢复回去，并回滚根预归档，保持零改动。
      const restoreFailures = await restoreTrashedChildren(processedChildren)
      if (preflight && typeof preflight.rollback === 'function') await preflight.rollback()
      if (!checked.has(itemKey)) {
        checked.add(itemKey)
        outcomes.set(itemKey, { state: 'failed' })
        const base =
          `not deleted because subagent session ${descendantFailure.sessionId} could not be deleted: ${descendantFailure.error}` +
          purgedNote(purgedChildren)
        record(item.sessionId, {
          sessionId: item.sessionId,
          ok: false,
          status: descendantFailure.status || 409,
          error: restoreFailures.length > 0
            ? `${base}; rolled-back subagent restore failed: ${restoreFailures.join(', ')}`
            : base,
          role: 'root',
        })
      }
      continue
    }
    const rootRow = await removeOne(item.sessionId, item.expectedTitle, {
      role: 'root',
      ...(preflight && preflight.preArchived ? { preArchived: preflight.preArchived } : {}),
    })
    if (rootRow && rootRow.ok === false) {
      // 根失败：把已进回收站的子代理恢复回 sessions/，并回滚根预归档。
      const restoreFailures = await restoreTrashedChildren(processedChildren)
      if (preflight && typeof preflight.rollback === 'function') await preflight.rollback()
      if (mode === 'purge' && purgedChildren.length > 0) {
        rootRow.error = `${rootRow.error}${purgedNote(purgedChildren)}`
      }
      if (restoreFailures.length > 0) {
        results.push({
          sessionId: item.sessionId,
          ok: true,
          kind: 'warning',
          warning: 'subagent-restore-failed',
          sessions: restoreFailures.slice(),
          role: 'root',
        })
      }
      continue
    }
    if (mode === 'purge' && rootRow && rootRow.ok === true && rootRow.degraded && purgedChildren.length > 0) {
      rootRow.warnings = [
        ...(Array.isArray(rootRow.warnings) ? rootRow.warnings : []),
        `subagent session(s) were permanently removed before the root purge degraded: ${purgedChildren.join(', ')}`,
      ]
    }
    const forks = Array.isArray(lineage.forks) ? lineage.forks : []
    const rewinds = Array.isArray(lineage.rewinds) ? lineage.rewinds : []
    const sides = Array.isArray(lineage.sides) ? lineage.sides : []
    if (forks.length > 0 || rewinds.length > 0 || sides.length > 0) {
      results.push({
        sessionId: item.sessionId,
        ok: true,
        kind: 'note',
        forks: forks.slice(),
        rewinds: rewinds.slice(),
        sides: sides.slice(),
        role: 'root',
      })
    }
  }

  const summary = {
    total: items.length,
    deleted: 0,
    deferred: 0,
    failed: 0,
    skipped: 0,
    cascaded: 0,
    forks: 0,
    rewinds: 0,
    sides: 0,
    degraded: 0,
    descendantFailed: 0,
  }
  for (const row of results) {
    if (row.kind === 'note') {
      summary.forks += (row.forks || []).length
      summary.rewinds += (row.rewinds || []).length
      summary.sides += (row.sides || []).length
      continue
    }
    if (row.kind === 'warning') continue
    if (row.ok === true && row.role === 'descendant') summary.cascaded += 1
  }
  for (const sessionId of requested) {
    const outcome = outcomes.get(sessionId)
    if (!outcome) {
      summary.skipped += 1
      continue
    }
    if (outcome.state === 'deleted') {
      summary.deleted += 1
      if (outcome.deferred === true) summary.deferred += 1
    } else if (outcome.state === 'failed') {
      summary.failed += 1
    } else if (outcome.state === 'degraded') {
      summary.degraded += 1
    } else {
      summary.skipped += 1
    }
  }
  for (const [sessionId, outcome] of outcomes) {
    if (!requested.has(sessionId) && outcome.state === 'failed') summary.descendantFailed += 1
  }
  return { ok: true, results, summary }
}
