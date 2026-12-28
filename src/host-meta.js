/**
 * 宿主自有会话元数据的访问与清理（0.55.0）。
 *
 * 一次会话在宿主侧还有三份插件管不到的记录：
 *  - `session_projcache` 域：每会话一行（json 后端是 `sessions/<sid>.json`），
 *    侧栏标题/回合边界的零 IO 读；
 *  - `workspace` 域 `workspaces` 表的 `sessionIds`：会话在工作区的成员资格；
 *  - 同一域 global 的 `archivedSessionIds` / `pinnedSessionIds`：archive/pin 集合。
 *
 * **不能直接改 `storages/*.json`**：`workspace` 域被 WorkspaceRegistry 缓存 ——
 * global 由 `setState` 整份写回，workspace 记录的成员由 entity 的 `record` 快照
 * 驱动，直接改文件会在宿主下一次 mutation 时被内存副本覆盖。官方 seam：
 *  - `workspaceRegistry.get(workspaceId).detachSession(sessionId)`：domain 写链 +
 *    内存快照一次完成，幂等，且「Never touches the session's own stored log」；
 *  - `workspaceRegistry.unarchiveSession / unpinSession`：只从集合移除成员，
 *    **不做会话存在性校验**（宿主文档明确），所以对日志已删的会话同样生效。
 *
 * `session_projcache` 没有删除方法：缓存服务只对 live 会话 checkpoint，域数据表单
 * （`storageDomain.get('session_projcache')`）就是权威，`KvTable.delete` 持久删除
 * 每会话记录；已 purge 的会话没有 live 实例，不会被写回。缓存本身是「fold 捷径，
 * 从不是权威」，删行最多让下次冷读多回放一段尾部。
 *
 * 所有清理都是 best-effort：失败收进 warnings，不阻断 purge（会话文件是权威）。
 * @module host-meta
 */
import { isSessionId, sessionIdVariants } from './session-file.js'
import { sanitizePublicWarning } from './errors.js'

/**
 * 解析宿主 ctx 上的服务：属性优先（隔离 fiber 下 `ctx.get` 可能不可见），再
 * `ctx.get` 兜底。
 * @param {object} ctx 插件上下文
 * @param {string} name 服务名
 * @returns {object|null} 服务实例，或 null
 */
function hostService(ctx, name) {
  let service
  try {
    service = ctx && ctx[name]
  } catch (error) {
    console.warn(
      `[message-ops] host service access degraded (${name} property):`,
      String((error && error.message) || error),
    )
    service = undefined
  }
  if (service === undefined) {
    try {
      service = ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined
    } catch (error) {
      console.warn(
        `[message-ops] host service access degraded (${name} via ctx.get):`,
        String((error && error.message) || error),
      )
      service = undefined
    }
  }
  return service && typeof service === 'object' ? service : null
}

/**
 * 宿主存储域设施（`ctx.storageDomain`）：打开域的只读查表入口。
 * @param {object} ctx 插件上下文
 * @returns {object|null} DomainFacility，或 null
 */
function storageDomain(ctx) {
  return hostService(ctx, 'storageDomain')
}

/**
 * `session_projcache` 域的 `sessions` 表；域未打开/服务不可见时 null。
 * @param {object} ctx 插件上下文
 * @returns {object|null} KvTable，或 null
 */
export function projectionTable(ctx) {
  const sd = storageDomain(ctx)
  let domain
  try {
    domain = sd && typeof sd.get === 'function' ? sd.get('session_projcache') : undefined
    if (!domain || typeof domain.table !== 'function') return null
    return domain.table('sessions')
  } catch (error) {
    console.warn(
      '[message-ops] host metadata access degraded (projection cache):',
      String((error && error.message) || error),
    )
    return null
  }
}

/**
 * `workspace` 域（`workspaces` 表 + global）；域未打开/服务不可见时 null。
 * @param {object} ctx 插件上下文
 * @returns {object|null} Domain，或 null
 */
export function workspaceDomain(ctx) {
  const sd = storageDomain(ctx)
  try {
    const domain = sd && typeof sd.get === 'function' ? sd.get('workspace') : undefined
    return domain && typeof domain.table === 'function' ? domain : null
  } catch (error) {
    console.warn(
      '[message-ops] host metadata access degraded (workspace domain):',
      String((error && error.message) || error),
    )
    return null
  }
}

/**
 * 宿主的 workspace registry 服务实例（不校验能力：delete 需要 archiveSession，
 * purge 只需要 get/detach/unarchive，由调用方各自判断）。
 * @param {object} ctx 插件上下文
 * @returns {object|null} WorkspaceRegistry，或 null
 */
export function workspaceRegistryOf(ctx) {
  return hostService(ctx, 'workspaceRegistry')
}

/**
 * 工作区实体是否仍把 `variants` 中的某个拼写算作成员。
 *
 * 0.4 的 `workspace.accounts(id)` 读取 durable 记录（即使 header 还没进索引也
 * 返回 true）；0.3 没有 `accounts`，退回 `sessionIds` 投影。
 * @param {object} entity workspace 实体
 * @param {string[]} variants 会话 id 的两种拼写
 * @returns {boolean} 任一拼写被该工作区记账时为 true
 */
export function workspaceAccounts(entity, variants) {
  if (!entity || typeof entity !== 'object') return false
  if (typeof entity.accounts === 'function') {
    for (const variant of variants) {
      try {
        if (entity.accounts(variant) === true) return true
      } catch {
        /* 老实体/关闭的域：继续看投影 */
      }
    }
  }
  const ids = Array.isArray(entity.sessionIds) ? entity.sessionIds : []
  return variants.some(variant => ids.includes(variant))
}

/**
 * 收集可能与某会话相关的 workspace 实体：`registry.list()` 的全部实体 +
 * 清单点名的 workspace id（`registry.get`）+ 0.4 的 `resolveBySession`。
 * @param {object|null} registry workspace registry
 * @param {string[]} variants 会话 id 的两种拼写
 * @param {string[]} [workspaceIds] 清单/元数据记录的 workspace id
 * @returns {object[]} 去重后的 workspace 实体
 */
export function workspaceEntitiesFor(registry, variants, workspaceIds = []) {
  const seen = new Set()
  const entities = []
  const add = (entity) => {
    if (!entity || typeof entity !== 'object' || seen.has(entity)) return
    seen.add(entity)
    entities.push(entity)
  }
  if (!registry) return entities
  if (typeof registry.list === 'function') {
    try {
      const listed = registry.list()
      if (Array.isArray(listed)) for (const workspace of listed) add(workspace)
    } catch {
      /* registry 未启动：降级路径会处理 */
    }
  }
  if (typeof registry.get === 'function') {
    for (const wid of Array.isArray(workspaceIds) ? workspaceIds : []) {
      if (typeof wid !== 'string' || wid === '') continue
      try {
        add(registry.get(wid))
      } catch {
        /* 该 workspace 不可读：由调用方决定降级/告警 */
      }
    }
  }
  if (typeof registry.resolveBySession === 'function') {
    for (const variant of variants) {
      try {
        add(registry.resolveBySession(variant))
      } catch {
        /* 不在 registry 里或未启动 */
      }
    }
  }
  return entities
}

/**
 * 记录一次「降级直写」告警：调用方走了持久表/旧路径而没有官方 registry API。
 * 与 `noteMetaFailure` 不同，这不是失败，而是明确告知元数据同步方式降级。
 * @param {string[]} warnings 收集数组（就地 push）
 * @param {string} what 降级的元数据项
 * @param {string} detail 原因/影响（面向排障）
 * @returns {void}
 */
export function noteMetaDegraded(warnings, what, detail) {
  warnings.push(`${what}: degraded: ${detail}`)
  console.warn('[message-ops] metadata update degraded:', what, detail)
}

/**
 * 收集「元数据清理/恢复」失败的告警（0.43.1，srv-audit D15）。
 *
 * 旧实现每个 `table.delete/put`、`global.set` 各自 `try/catch{}` —— 失败被吞掉，
 * 调用方仍看到 `ok:true`，于是「删除成功」但投影行还在、或「恢复成功」但工作区
 * 成员丢了。这里把失败收进 `warnings` 数组并打一行 warn（诊断可见、语义不阻断：
 * 会话文件本身已正确搬移/恢复，元数据可下次打开时由宿主重建）。
 * @param {string[]} warnings 收集数组（会被就地 push）
 * @param {string} what 失败的元数据项名称
 * @param {unknown} error 原始错误
 * @returns {void}
 */
export function noteMetaFailure(warnings, what, error) {
  const message = String((error && error.message) || error)
  warnings.push(sanitizePublicWarning(`${what}: ${message}`))
  console.warn('[message-ops] metadata update failed (session files were moved/restored):', what, message)
}

/**
 * purge 要清理的键：只接受本会话自己的两种 id 拼写。
 *
 * 清单是磁盘上的不可信输入（同 0.33.7 sec L5 的恢复路径）：`projRows` 里的
 * `key` 不能直接当投影表/集合的键用，否则篡改清单可以清掉别的会话。
 * @param {string} sessionId 会话 id
 * @returns {string[]} 两种拼写
 */
function purgeKeys(sessionId) {
  return sessionIdVariants(sessionId)
}

/**
 * 永久删除后清理宿主自有元数据（best-effort）。
 *
 * 调用点必须在**会话文件已删除之后**：先删文件保证已 purge 的会话不会因
 * unarchive/detach 重新出现在侧栏，再清元数据。失败不抛错，逐项收进 warnings。
 *
 * @param {object} ctx 插件上下文（宿主服务不可见时降级为 warning）
 * @param {object} manifest 回收站清单（只读 `sessionId` / `workspaceIds` / `state`；`projRows` 不可信，不作键）
 * @returns {Promise<string[]>} 清理失败项；全部成功时为空数组
 */
export async function purgeHostMetadata(ctx, manifest) {
  const warnings = []
  const sessionId = manifest && typeof manifest.sessionId === 'string' ? manifest.sessionId : null
  if (!sessionId || !isSessionId(sessionId)) return warnings
  const keys = purgeKeys(sessionId)
  const pendingMove = manifest.state === 'pending-move'

  const table = projectionTable(ctx)
  if (table && typeof table.delete === 'function') {
    for (const key of keys) {
      try {
        if (typeof table.get === 'function' && table.get(key) === undefined) continue
        await table.delete(key)
      } catch (error) {
        noteMetaFailure(warnings, `projection row ${key}`, error)
      }
    }
  } else if (pendingMove) {
    // pending-move 的文件从未搬走，删除阶段也没有 stripProjection → 投影行必定还在。
    warnings.push('projection cache: host storageDomain service is unavailable; the projection row was left in place')
    console.warn('[message-ops] purge: storageDomain unavailable; projection row left in place')
  }

  const ws = workspaceDomain(ctx)
  const registry = workspaceRegistryOf(ctx)
  const workspaceIds = new Set(
    (Array.isArray(manifest.workspaceIds) ? manifest.workspaceIds : []).filter(wid => typeof wid === 'string' && wid),
  )
  // registry.list()/resolveBySession 能发现清单没记、或 storageDomain 尚未打开
  // 时的成员关系（0.4 实体有 accounts）；只增加候选，不会误删其它工作区的会话。
  if (registry) {
    for (const entity of workspaceEntitiesFor(registry, keys, [...workspaceIds])) {
      if (entity && typeof entity.id === 'string' && entity.id !== '' && workspaceAccounts(entity, keys)) {
        workspaceIds.add(entity.id)
      }
    }
  }
  let residueSeen = false
  if (ws && typeof ws.table === 'function') {
    try {
      for (const [wid, rec] of ws.table('workspaces').entries()) {
        if (rec && Array.isArray(rec.sessionIds) && rec.sessionIds.some(x => keys.includes(x))) {
          workspaceIds.add(wid)
          residueSeen = true
        }
      }
    } catch (error) {
      noteMetaFailure(warnings, 'workspace membership scan', error)
    }
    if (ws.global && typeof ws.global.get === 'function') {
      try {
        const state = ws.global.get()
        const sets = [state && state.archivedSessionIds, state && state.pinnedSessionIds]
        if (sets.some(ids => Array.isArray(ids) && ids.some(x => keys.includes(x)))) residueSeen = true
      } catch (error) {
        noteMetaFailure(warnings, 'workspace global scan', error)
      }
    }
  }

  if (!registry) {
    // 没有 registry 服务就没有内存副本要同步；但也不能直接改文件（宿主可能有
    // 不可见的 registry 实例，下一次落盘会覆盖）。只把残留说清楚。
    if (workspaceIds.size > 0 || residueSeen || pendingMove) {
      const message = 'host workspaceRegistry service is unavailable; workspace membership/archive metadata was left in place'
      warnings.push(`workspace metadata: ${message}`)
      console.warn('[message-ops] purge:', message)
    }
    return warnings
  }

  for (const wid of workspaceIds) {
    let entity = null
    try {
      entity = typeof registry.get === 'function' ? registry.get(wid) : null
      if (!entity && typeof registry.list === 'function') {
        const listed = registry.list()
        if (Array.isArray(listed)) entity = listed.find(workspace => workspace && workspace.id === wid) || null
      }
    } catch (error) {
      noteMetaFailure(warnings, `workspace ${wid} lookup`, error)
    }
    if (!entity) {
      // registry 里没有该工作区：记录已删（无可清理）或 registry 尚未启动
      // （读不到持久表时保守报警，能读到且确实没有记录则静默）。
      let record
      let readable = false
      try {
        const table = ws && typeof ws.table === 'function' ? ws.table('workspaces') : null
        if (table && typeof table.get === 'function') {
          record = table.get(wid)
          readable = true
        }
      } catch {
        /* domain unavailable: keep the conservative warning below */
      }
      if (!readable || record !== undefined) {
        noteMetaFailure(warnings, `workspace ${wid} membership`, new Error('workspace is not registered in the host registry'))
      }
      continue
    }
    if (typeof entity.detachSession !== 'function') {
      noteMetaFailure(warnings, `workspace ${wid} membership`, new Error('host workspace entity has no detachSession'))
      continue
    }
    // 清单里的 id 拼写可能与宿主记录不同：两种都试（不在记录里的是幂等 no-op）。
    for (const key of keys) {
      try {
        await entity.detachSession(key)
      } catch (error) {
        noteMetaFailure(warnings, `workspace ${wid} membership`, error)
      }
    }
  }

  // archive / pin 集合：宿主文档明确「移除成员不做存在性校验、幂等」，所以日志
  // 已删的会话也能清干净。archive 与 pin 互斥，两者都试是幂等的。
  for (const [method, label] of [
    ['unarchiveSession', 'workspace archive set'],
    ['unpinSession', 'workspace pin set'],
  ]) {
    if (typeof registry[method] !== 'function') continue
    for (const key of keys) {
      try {
        await registry[method](key)
      } catch (error) {
        noteMetaFailure(warnings, label, error)
      }
    }
  }
  return warnings
}
