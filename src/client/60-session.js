    // ══ 60-session · 会话工具：分叉 / 草稿 / safeOpenSession / 通知 / OpsButton ══
    // 0.3.0 分支双路径选择：0.2.0+ 官方 sessions.fork({atSeq}) 优先。
    function pickForkPath(sessionsSvc) {
      if (sessionsSvc && typeof sessionsSvc.fork === 'function') {
        return { kind: 'official', fork: sessionsSvc.fork.bind(sessionsSvc) }
      }
      return { kind: 'disk' }
    }

    // --- 0.12.0 消息级分叉（opencode 语义：分叉点**排他**，原文回到新会话输入框）-----
    //
    // 官方 `sessions.fork(source, boundary)` 的 boundary 是**闭区间**（含该事件）。
    // opencode 的 fork 是 before 语义（不含该条用户消息）+ 把该条放回新会话 composer。
    // 两者要一致，就必须把边界退到「该用户消息所在 turn 之前」。
    //
    // ⚠️ 不能退到 `seq - 1`。实测 40 份语料：真人输入的前一个事件**恒是同一 turn
    // 内的 system/message**（turn/start → agent/inbox/spliced → step/start →
    // system/message → user/message）。按 seq-1 切会得到一个「turn/step 已开、
    // 却没有任何 user 消息」的悬空前缀，引擎必须补合成 closers，语义也不是
    // 用户要的「这条之前」。
    // 正确边界 = 该 turn 的 turn/start seq 的**前一个**事件（`turnStartSeq - 1`）。
    // 服务端在 `GET /messages?view=compact` 里直接给出 `turnStartSeq`（见
    // src/index.js buildDerived），客户端不猜。
    const FORK_SESSION_STORAGE_PREFIX = 'dsh.conversation.'

    /**
     * 官方 fork 边界（inclusive）：目标用户消息所在 turn 的 turn/start 前一个事件。
     *
     * @param seq - 目标用户消息的日志 seq（仅用于无 turn 信息时的保守回退）
     * @param turnStartSeq - 该消息所在 turn 的 turn/start seq；服务端 compact 视图提供
     * @returns 可直接作为 `sessions.fork({ atSeq })` 的闭区间边界；不可分叉时 -1
     */
    function forkBoundaryBefore(seq, turnStartSeq) {
      // 首选：按轮切（服务端已给出 turnStartSeq）
      if (Number.isSafeInteger(turnStartSeq) && turnStartSeq > 0) return turnStartSeq - 1
      // 回退：没有 turn 信息（老服务端 / 合成行）时退一格。
      // 这时切点可能落在 turn 内部，官方会补合成 closers —— 结果仍可加载，
      // 只是前缀边界不如按轮切干净。宁可这样也不静默不分叉。
      return Number.isSafeInteger(seq) && seq > 0 ? seq - 1 : -1
    }

    function writeSessionDraft(childSessionId, text) {
      try {
        if (!childSessionId || typeof localStorage === 'undefined') return false
        const key = FORK_SESSION_STORAGE_PREFIX + childSessionId
        // ⚠️ 必须**合并**，不能整体覆盖：同一个键里宿主还存着 `view` /
        // `viewRequest` 等会话视图偏好（见 dsh-client-ui-conversation 的
        // readConversationView / persist）。0.12.0 只写 `{draft}` 时，
        // fork 出的子会话恰好还没有偏好所以没暴露；0.14.0 的回填写在**正在用
        // 的会话**上，直接覆盖会静默清掉用户的视图选择。
        let base = {}
        try {
          const raw = localStorage.getItem(key)
          if (raw != null) {
            const parsed = JSON.parse(raw)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed
          }
        } catch {
          /* 旧值不可解析 → 当作空对象重写（总比抛错好） */
        }
        const next = { ...base, draft: String(text || '') }
        localStorage.setItem(key, JSON.stringify(next))
        return true
      } catch (e) {
        console.warn('[message-ops] writeSessionDraft failed:', e)
        return false
      }
    }

    /**
     * 读回某会话的已保存草稿文本（宿主同一存储键）。
     * @param sessionId - 会话 id
     * @returns 文本；存储里没有该会话、或格式不可解析时返回 null
     */
    function readSessionDraft(sessionId) {
      try {
        if (!sessionId || typeof localStorage === 'undefined') return null
        const raw = localStorage.getItem(FORK_SESSION_STORAGE_PREFIX + sessionId)
        if (raw == null) return null
        const parsed = JSON.parse(raw)
        const draft = parsed && typeof parsed === 'object' ? parsed.draft : undefined
        if (typeof draft === 'string') return draft
        if (draft && typeof draft === 'object' && typeof draft.text === 'string') return draft.text
        return null
      } catch {
        return null
      }
    }

    /**
     * 打开会话（宿主唯一通道），**失败必须留痕**（审计 §2.3 的 6 处吞错单点）。
     *
     * 为什么不能继续静默 `catch {}`：`openSession` 失败的用户可见后果正是本轮反复
     * 修的那一类 ——「回滚后界面没变灰 / 恢复后消息不回来 / 铅笔点不开」。而
     * `/undo`、`/redo` 的 `afterWrite` 注释已把 0.9.6 事故写死：传裸 uuid →
     * 宿主 `sessions.retain` 抛 `unknown session <bare>` → 外层 `catch {}` 静默吞掉
     * → **「视图重建」这条路径从来没生效过**，只剩 150/700/1600ms 的 DOM 打补丁。
     * 同一份事故档案写在文档里，代码里 6 个调用点却有 5 个还在吞 —— 这条单点就是
     * 把「文档说的」变成「代码做的」。
     *
     * ⚠️ 仍然必须 catch：不 swallow 会让 React 渲染抛（这是渲染期调用）。
     * ⚠️ `sessionId` 必须带 `session-` 前缀：宿主 `sessions.retain(bare)` 只认
     * `session-<uuid>`（manager.js resolveTarget），传裸 uuid 必抛。
     *
     * @param sessionId - 会话 id（`session-<uuid>` 形态）
     * @param where - 调用点标记，写进 warn 文本 —— 排障时一眼看出是哪条路径没重建
     * @returns `true` = 真的调了宿主 `openSession`；`false` = 服务缺席 / 未挂载 / 抛了
     */
    function safeOpenSession(sessionId, where) {
      try {
        if (__uiWorkspace && typeof __uiWorkspace.openSession === 'function') {
          __uiWorkspace.openSession(sessionId)
          return true
        }
      } catch (e) {
        console.warn('[message-ops] openSession failed @' + String(where || 'unknown') + ':', e)
      }
      return false
    }

    /**
     * `sendEditAndResend` 的可注入依赖面：测试用 `deps.openSessionById` 观测时序，
     * 生产路径就是 {@link safeOpenSession}（保留本名是为了不破坏既有注入契约）。
     */
    function openSessionById(sessionId) {
      return safeOpenSession(sessionId, 'send-edit-resend')
    }

    /**
     * 从一条**用户消息**分叉：复制到该条之前，并把该条原文放回新会话输入框。
     *
     * @param sessionId - 源会话 id（前缀写法都接受，官方 store 自己归一）。
     * @param seq - 目标用户消息的日志 seq。
     * @param text - 该条用户消息原文；缺省时新会话输入框留空。
     * @returns 新会话 id。
     * @throws 无官方 fork、seq 无前驱、或宿主拒绝（会话运行中）时抛出可展示的错误。
     */
    async function forkFromUserMessage(sessionId, seq, text, turnStartSeq) {
      const forkPath = pickForkPath(__sessionsSvc)
      if (forkPath.kind !== 'official') throw new Error(__t('slot.forkUnavailable'))
      const boundary = forkBoundaryBefore(seq, turnStartSeq)
      if (boundary < 0) throw new Error(__t('slot.forkUnavailable'))
      const childId = await forkPath.fork({ sessionId, atSeq: boundary, increaseTitle: true })
      if (childId && text) writeSessionDraft(childId, text)
      return childId
    }

    // 成功反馈统一出口：devkit 标准 toast 优先，无 devkit 时对话框内文案兜底。
    /**
     * 带超时的 JSON 请求（PA-2）：后端挂起/断网未收敛时，面板不能永久锁在 busy。
     * @param {string} url 请求地址
     * @param {object} init fetch 选项
     * @param {number} [timeoutMs] 超时（默认 15s）
     * @returns {Promise<Response>} fetch 响应
     */
    function fetchWithTimeout(url, init, timeoutMs, fetchImpl) {
      const limit = Number.isSafeInteger(timeoutMs) ? timeoutMs : 15000
      const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const requestInit = controller ? Object.assign({}, init, { signal: controller.signal }) : init
      let timedOut = false
      let timer = null
      // 0.80.6：缺少 AbortController 的旧环境也必须超时返回 —— 旧实现直接返回
      // 裸 fetch，后端挂起时列表/搜索/详情会永久 loading。用 Promise.race 兜底，
      // 有 AbortController 时仍照常 abort（保留既有 signal 行为）。
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          if (controller) {
            try {
              controller.abort()
            } catch {
              /* abort 失败仍由 race 拒绝 */
            }
          }
          const err = new Error('request timed out')
          err.name = 'AbortError'
          err.code = 'ABORT_ERR'
          reject(err)
        }, limit)
      })
      let request
      try {
        request = Promise.resolve(doFetch(url, requestInit))
      } catch (err) {
        request = Promise.reject(err)
      }
      return Promise.race([request, timeoutPromise]).finally(() => {
        if (timer !== null) clearTimeout(timer)
        if (timedOut) request.catch(() => {})
      })
    }

    /**
     * 会话写请求的**统一出口**（0.58.0 建立，0.62.0 从面板内联提升为共享）：
     * 503 = 同一会话还有写没完成（服务端排队超时）→ 退避 600ms 重试一次，
     * 两次都忙则抛「另一个操作仍在进行」。所有写动作（面板的 revert/delete/
     * session delete/restore/purge、侧栏删除对话框）都必须经这里，
     * 不许各自裸 `await fetchWithTimeout(...)` —— 旧病根由此收敛。
     *
     * @param {string} url 请求地址
     * @param {object} payload JSON 请求体
     * @returns {Promise<object>} readOpsJson 结果；连续两次 503 时抛本地化文案
     */
    /**
     * 为一个用户动作生成 opId（0.68.2）。
     *
     * 用途：写操作「已成功但响应丢失」时，用户再点一次会带着**同一个** opId 重试，
     * 服务端据此返回首次结果而不是再写一遍（`/restore` 重复执行会追加两份重放副本）。
     * 只要求进程内唯一，不需要密码学强度。
     * @returns {string} 形如 `mops-<ts>-<rand>` 的动作 id
     */
    var newOpId = () => 'mops-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)

    /**
     * 0.68.3（写超时自适应）：会话日志大小 → 写操作超时。
     *
     * 固定 15s 在 30MB+ 会话上不够（提交实测 ≈2.3s，100MB 级更久）。超时的后果不只是
     * 一次失败：用户会再点一次，而「其实已经写成功」的重试会变成重复写。规则：
     *   timeout = clamp(15000, 60000, 15000 + ceil(logMB) * 4000)
     * 即 1MB≈19s、10MB≈55s、≥12MB 封顶 60s。日志大小由 `/messages` 的 `logBytes` 带来；
     * 没拿到（旧服务端 / stat 失败）就用默认 15s。
     * @param {string} sessionId 会话 id
     * @returns {number} 毫秒
     */
    // 0.80.7：日志大小缓存必须有界 —— 原先裸对象只增不减，长会话切换会无限累积。
    // 用 Map 的插入序做 LRU（写入/命中都移到最新），并给条目加 30 分钟 TTL；
    // 会话删除时 emitChanged 再显式清掉对应条目。
    const LOG_BYTES_TTL_MS = 30 * 60 * 1000
    const LOG_BYTES_MAX = 64
    var __logBytesBySession = new Map()
    var pruneLogBytes = now => {
      const t = now === undefined ? Date.now() : now
      for (const [sid, entry] of __logBytesBySession) {
        if (!entry || t - entry.at > LOG_BYTES_TTL_MS) __logBytesBySession.delete(sid)
      }
      while (__logBytesBySession.size > LOG_BYTES_MAX) {
        const oldest = __logBytesBySession.keys().next().value
        if (oldest === undefined) break
        __logBytesBySession.delete(oldest)
      }
    }
    var noteLogBytes = (sessionId, bytes) => {
      const sid = barePanelSid(sessionId)
      if (!sid) return
      if (!Number.isSafeInteger(bytes) || bytes < 0) return
      const now = Date.now()
      pruneLogBytes(now)
      __logBytesBySession.delete(sid)
      __logBytesBySession.set(sid, { bytes, at: now })
      pruneLogBytes(now)
    }
    var writeTimeoutMsFor = sessionId => {
      const sid = barePanelSid(sessionId)
      if (!sid) return 15000
      const entry = __logBytesBySession.get(sid)
      if (!entry) return 15000
      const now = Date.now()
      if (now - entry.at > LOG_BYTES_TTL_MS) {
        __logBytesBySession.delete(sid)
        return 15000
      }
      // 命中刷新 LRU 顺序（Map 插入序即使用序）。
      __logBytesBySession.delete(sid)
      __logBytesBySession.set(sid, { bytes: entry.bytes, at: now })
      const bytes = entry.bytes
      if (!Number.isSafeInteger(bytes) || bytes <= 0) return 15000
      const mb = Math.ceil(bytes / (1024 * 1024))
      return Math.min(60000, Math.max(15000, 15000 + mb * 4000))
    }
    var clearLogBytesForSession = sessionId => {
      const sid = barePanelSid(sessionId)
      if (sid) __logBytesBySession.delete(sid)
    }
    /**
     * 0.80.8：按 CHANGED_EVENT / xtab 的 session-delete 详情清理日志大小提示缓存。
     * 兼容无 sessionId（清空全表；这只是写超时提示，清空安全）和多 id（`sessionIds`）。
     * @param {*} detail 事件 detail
     * @returns {number} 清掉的条目数
     */
    var clearLogBytesByDeleteDetail = detail => {
      if (!detail || typeof detail !== 'object' || detail.kind !== 'session-delete') return 0
      const ids = []
      if (typeof detail.sessionId === 'string' && detail.sessionId) ids.push(detail.sessionId)
      if (Array.isArray(detail.sessionIds)) {
        for (const raw of detail.sessionIds) if (typeof raw === 'string' && raw) ids.push(raw)
      }
      if (ids.length === 0) {
        const n = __logBytesBySession.size
        __logBytesBySession.clear()
        return n
      }
      let cleared = 0
      for (const id of ids) {
        const sid = barePanelSid(id)
        if (sid && __logBytesBySession.delete(sid)) cleared += 1
      }
      return cleared
    }

    var postWithLockRetry = async (url, payload, options) => {
      // `options.opId`：重试时复用同一个动作 id（见 newOpId）。缺省则不带 —— 旧服务端忽略该字段。
      const body = options && options.opId ? JSON.stringify({ ...payload, opId: options.opId }) : JSON.stringify(payload)
      // 0.68.3：按该会话的日志大小放大超时（大日志提交本来就慢，固定 15s 会误判超时）。
      const timeout = writeTimeoutMsFor(payload && payload.sessionId)
      // 慢写提示：超过 3s 还没回来就告诉用户「仍在写入」，避免误以为卡死又点一次。
      let slowTimer = null
      if (timeout > 15000) {
        slowTimer = setTimeout(() => {
          try {
            notifyDone(__t('panel.slowWrite'), 'warn')
          } catch {
            /* 反馈失败不影响写入 */
          }
        }, 3000)
      }
      const attempt = () =>
        fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          },
          timeout,
        )
          .then(readOpsJson)
          .finally(() => {
            if (slowTimer) clearTimeout(slowTimer)
          })
      let r = await attempt()
      if (!r.ok && r.status === 503) {
        notifyDone(__t('panel.lockBusyRetrying'), 'warn')
        await new Promise(resolve => setTimeout(resolve, 600))
        r = await attempt()
      }
      if (!r.ok && r.status === 503) throw opsError(503, { error: __t('panel.lockBusy') })
      return r
    }

    /**
     * 0.66.0（opencode 级回撤）：**先 stage、后提交**的三个客户端出口。
     *
     * `postStage` 只写服务端的一小块元数据（实测 p95 < 0.1ms），界面拿到 200 就
     * 立刻按返回值隐藏行 —— 日志写（0.3–2.3s）被移到后台，由提交按钮、
     * `agent/pre-step`（发消息前）或服务端定时器驱动。
     * `postStageCancel` 是免费的「撤销」（删掉那个文件）。
     @param {string} sessionId 会话 id
     @param {'revert'|'delete'|'restore'} kind 动作类型
     @param {number} seq 目标 seq
     @param {number|null} [upToSeq] 仅 restore 用（按轮步进）
     @returns {Promise<object>} readOpsJson 结果
     */
    var postStage = (sessionId, kind, seq, upToSeq, opId) =>
      postWithLockRetry(
        '/api/message-ops/stage',
        {
          sessionId,
          kind,
          seq,
          ...(upToSeq === undefined || upToSeq === null ? {} : { upToSeq }),
        },
        opId ? { opId } : undefined,
      )

    /**
     * 把服务端的 `stage` 叠加到行表上（0.66.2）。
     *
     * 为什么不靠服务端把 `staged` 打进行里：那会让 `since` 增量失效（服务端不知道
     * 客户端手里那份前缀看到过哪些 stage）→ 只能强制全量，等于「一个人点回滚，
     * 所有人的增量缓存作废」。这里改成「服务端只给 stage 摘要，客户端本地推导」：
     *   · `revert`  → `seq >= stage.seq` 的行视为待遮蔽；
     *   · `delete`  → 只有 `seq === stage.seq`；
     *   · `restore` → 不改行（恢复是追加内容）。
     * 返回**新数组**（不改动缓存里的行对象，避免污染下一次增量合并）。
     * @param {Array} rows 行表（/messages 合并后的完整表）
     * @param {object|null} stage 服务端 stage 摘要
     * @returns {Array} 叠加后的行表（无 stage 时原样返回）
     */
    var applyStageToRows = (rows, stage) => {
      if (!Array.isArray(rows)) return rows
      const kind = stage && stage.kind
      // restore 是「追加内容」，不改变任何既有行的可见性。
      if (kind === 'restore') return rows
      // 0.80.9：无 stage 是常态（每次加载都调用）—— 单趟扫到没有本地 staged 行
      // 就直接返回原引用，避免为整张行表分配 map 结果数组。
      if (!kind) {
        let hasStaged = false
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]
          if (row && row.staged === true) {
            hasStaged = true
            break
          }
        }
        if (!hasStaged) return rows
      }
      let touched = false
      const next = rows.map(row => {
        if (!row || !Number.isSafeInteger(row.seq)) return row
        const hit = kind ? (kind === 'delete' ? row.seq === stage.seq : row.seq >= stage.seq) : false
        if (hit) {
          // 服务端在**全量**响应里也会带 `staged:true`（但没有 `shadowed`）——不能
          // 因为「已经有 staged 标记」就跳过，否则面板的 `!shadowed` 过滤会把它照常显示。
          // 这里统一归一化成「staged + shadowed + 不可见 + own 归属」，并记住叠加前的
          // 真实遮蔽态与归属字段（撤销/换目标时逐字段还原）。
          if (
            row.staged === true &&
            row.shadowed === true &&
            row.ownShadowed === true &&
            row.editShadowed === false &&
            row.visible === false
          ) {
            return row
          }
          touched = true
          const wasStaged = row.staged === true
          return {
            ...row,
            staged: true,
            stagedWasShadowed: wasStaged ? row.stagedWasShadowed === true : row.shadowed === true,
            stagedWasOwnShadowed: wasStaged && 'stagedWasOwnShadowed' in row ? row.stagedWasOwnShadowed : row.ownShadowed,
            stagedWasEditShadowed: wasStaged && 'stagedWasEditShadowed' in row ? row.stagedWasEditShadowed : row.editShadowed,
            stagedWasVisible: wasStaged && 'stagedWasVisible' in row ? row.stagedWasVisible : row.visible,
            stagedWasStaged: wasStaged,
            shadowed: true,
            visible: false,
            ownShadowed: true,
            editShadowed: false,
          }
        }
        // stage 已撤销 / 换成了更早的目标：把**不再命中**的行还原。
        if (row.staged !== true) return row
        touched = true
        const restored = { ...row }
        if (row.stagedWasStaged === true) restored.staged = true
        else delete restored.staged
        restored.shadowed = row.stagedWasShadowed === true
        restored.visible = 'stagedWasVisible' in row ? row.stagedWasVisible : restored.shadowed !== true
        if ('stagedWasOwnShadowed' in row) {
          if (typeof row.stagedWasOwnShadowed === 'boolean') restored.ownShadowed = row.stagedWasOwnShadowed
          else delete restored.ownShadowed
        }
        if ('stagedWasEditShadowed' in row) {
          if (typeof row.stagedWasEditShadowed === 'boolean') restored.editShadowed = row.stagedWasEditShadowed
          else delete restored.editShadowed
        }
        delete restored.stagedWasShadowed
        delete restored.stagedWasOwnShadowed
        delete restored.stagedWasEditShadowed
        delete restored.stagedWasVisible
        delete restored.stagedWasStaged
        return restored
      })
      return touched ? next : rows
    }

    /**
     * 「优先 stage，旧服务端则直接写」的统一出口（0.66.0）。
     *
     * 先用 `POST /stage`：命中 → 返回 `{ok, staged:true, stage}`，调用方据此做即时截断；
     * 旧服务端会 404/405 → 退回 `POST /revert`（旧行为，同步写）。
     * @param {string} sessionId 会话 id
     * @param {number} seq 目标 seq
     * @param {'revert'|'delete'} [kind] 动作类型（缺省 revert）
     * @returns {Promise<object>} readOpsJson 结果（含 `staged` 标记）
     */
    var postStageOrDirect = async (sessionId, seq, kind) => {
      const mode = kind || 'revert'
      // 0.68.2：一次用户动作一个 opId；stage 与（旧服务端的）回退直写共用它。
      const opId = newOpId()
      const staged = await postStage(sessionId, mode, seq, undefined, opId)
      if (staged.ok) return { ...staged, staged: true }
      if (staged.status !== 404 && staged.status !== 405) return staged
      return postWithLockRetry('/api/message-ops/' + mode, { sessionId, seq }, { opId })
    }

    /**
     * 读该会话当前的 stage（多客户端/刷新后同步用；`stage:null` = 没有待提交动作）。
     * @param {string} sessionId 会话 id
     * @returns {Promise<object>} readOpsJson 结果
     */
    var fetchStageState = sessionId =>
      fetchWithTimeout('/api/message-ops/stage/state?sessionId=' + encodeURIComponent(sessionId)).then(readOpsJson)

    /** 提交该会话的 stage（真正落 marker）；返回与直接写同形（含 shadowedSeqs）。 */
    // 0.68.2：提交是最需要幂等的动作（提交两遍会写两条 marker），调用方传同一个 opId 即安全重试。
    var postStageCommit = (sessionId, opId) =>
      postWithLockRetry('/api/message-ops/stage/commit', { sessionId }, opId ? { opId } : undefined)

    /** 撤销该会话的 stage（免费 redo）。 */
    var postStageCancel = sessionId => postWithLockRetry('/api/message-ops/stage/cancel', { sessionId })

    /**
     * 0.68.0（批量删除）：`{items:[{sessionId, expectedTitle}], cascade}` → 逐条结果 + 汇总。
     * 逐条串行、部分成功；调用方按 `results` 展示每行状态。
     * @param {Array<{sessionId:string, expectedTitle:string}>} items 勾选的会话
     * @param {boolean} cascade 是否连带子代理后代（fork 永不带）
     * @returns {Promise<object>} readOpsJson 结果
     */
    var postDeleteBatch = (items, cascade, mode) =>
      postWithLockRetry('/api/message-ops/session/delete-batch', {
        items,
        cascade: cascade !== false,
        // 0.70.0：'purge' = 永久删除（不进回收站）；缺省/其它 = 移入回收站。
        ...(mode === 'purge' ? { mode: 'purge' } : {}),
      })

    /**
     * 0.68.1（批量还原）：按 `cascadeOf` 成组恢复；逐条部分成功。
     * @param {string[]} trashIds 要恢复的条目
     * @returns {Promise<object>} readOpsJson 结果
     */
    var postRestoreBatch = trashIds =>
      postWithLockRetry('/api/message-ops/session/restore-batch', { trashIds })

    /**
     * 0.68.0（一键清空回收站）：`confirm` 由服务端强制校验（不可逆动作）。
     * @param {boolean} [force] live 条目的会话也立即强删
     * @returns {Promise<object>} readOpsJson 结果
     */
    var postPurgeAll = force =>
      postWithLockRetry('/api/message-ops/session/purge-all', { confirm: true, ...(force === true ? { force: true } : {}) })

    /** 把超时/中止错误转成可读文案（其它错误原样交给 errText）。 */
    function timeoutText(reason, prefix) {
      if (reason && (reason.name === 'AbortError' || reason.code === 'ABORT_ERR')) return prefix + __t('panel.timeout')
      return errText(reason, prefix)
    }

    /** 当前会话的 composer 编辑器（宿主 `[data-composer-seat]` 内）；找不到返回 null。 */
    function composerEditor() {
      try {
        // 0.80.19：真实 DOM 下复用稳健候选选择（可见/启用/排除面板与对话框，
        // 同时支持 textarea 与 contenteditable）；旧收藏逻辑只在无 querySelectorAll
        // 的极简桩/测试里作为兜底。
        if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function') {
          return findComposerTextarea()
        }
        // 0.48.2：composer 在宿主 `[data-composer-seat]` 里（`[data-conversation-content]`
        // 的子节点），**不在** `[data-chat-flow]`（消息列）里 —— 旧实现只在消息列里
        // 找 contenteditable，恒 0 命中 → 发送成功后焦点掉到 body。
        // `[data-session-id]` 在当前宿主不存在（死分支，留作老宿主兜底）。
        const sid = typeof __currentSessionId === 'string' ? __currentSessionId : ''
        const seat = document.querySelector('[data-composer-seat]')
        return (
          (seat && seat.querySelector('[contenteditable="true"]')) ||
          (sid && document.querySelector('[data-session-id="' + sid.replace(/"/g, '') + '"] [contenteditable="true"]')) ||
          (document.querySelector('[data-conversation-content]') || document).querySelector('[contenteditable="true"]') ||
          null
        )
      } catch {
        return null
      }
    }

    /** 元素是否位于宿主聊天 composer 区域（稳定属性优先）。 */
    function isComposerRegion(el) {
      let node = el
      while (node && node.nodeType === 1) {
        if (node.hasAttribute) {
          if (
            node.hasAttribute('data-composer-seat') ||
            node.hasAttribute('data-composer') ||
            node.hasAttribute('data-conversation-content')
          ) {
            return true
          }
        }
        node = node.parentElement
      }
      return false
    }

    /** 元素是否可作为 composer 回焦目标（textarea 或 contenteditable 输入区）。 */
    function isComposerInputElement(el) {
      const tag = String(el.tagName || '').toUpperCase()
      if (tag === 'TEXTAREA') return true
      const ceAttr = el.getAttribute ? el.getAttribute('contenteditable') : null
      const ceProp = typeof el.contentEditable === 'string' ? el.contentEditable : null
      if (ceAttr === 'false' || ceProp === 'false') return false
      const hasInput = !!(el.hasAttribute && el.hasAttribute('data-composer-input'))
      return ceAttr === 'true' || ceAttr === '' || ceProp === 'true' || hasInput
    }
    /** 输入区所属区域优先级：seat=2（真实 composer），其它 composer/conversation 容器=1，外部=0。 */
    function composerRegionScore(el) {
      let score = 0
      let node = el
      while (node && node.nodeType === 1) {
        if (node.hasAttribute) {
          if (node.hasAttribute('data-composer-seat')) return 2
          if (
            node.hasAttribute('data-composer-input') ||
            node.hasAttribute('data-composer') ||
            node.hasAttribute('data-conversation-content')
          ) {
            if (score < 1) score = 1
          }
        }
        node = node.parentElement
      }
      return score
    }
    /** 可回焦的输入控件：可见、启用，且不在插件面板/对话框/隐藏或 inert 子树内。 */
    function isUsableComposerInput(el) {
      if (!el || el.nodeType !== 1) return false
      if (!isComposerInputElement(el)) return false
      if (el.disabled === true || (el.hasAttribute && el.hasAttribute('disabled'))) return false
      if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false
      let node = el
      while (node && node.nodeType === 1) {
        if (node.hidden === true) return false
        if (node.hasAttribute) {
          if (node.hasAttribute('hidden') || node.hasAttribute('inert')) return false
          if (node.getAttribute('aria-hidden') === 'true') return false
        }
        const cls = ' ' + String(node.className || (node.getAttribute && node.getAttribute('class')) || '') + ' '
        if (cls.indexOf(' mopsPanel ') >= 0) return false
        const role = node.getAttribute ? node.getAttribute('role') : null
        if (role === 'dialog' || role === 'alertdialog') return false
        const style = node.style
        if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) {
          return false
        }
        if (typeof node.getClientRects === 'function') {
          try {
            if (node.getClientRects().length === 0) return false
          } catch {
            /* 布局信息读取失败时不据此否决候选 */
          }
        }
        node = node.parentElement
      }
      return true
    }

    /**
     * 0.80.14：稳健选择回焦输入区；0.80.16 起同时支持宿主 composer 的
     * contenteditable（`[data-composer-seat] [data-composer-input]`），并按区域优先级
     * 选目标（composer seat > 其它 composer/conversation 容器 > 外部 textarea 兜底）。
     * 跳过不可用与 `.mopsPanel`/`[role=dialog]`/`[aria-hidden=true]`/`[inert]` 子树，
     * 找不到可用目标时返回 null（调用方不强行聚焦）。
     */
    function findComposerTextarea() {
      try {
        if (typeof document === 'undefined' || !document || typeof document.querySelectorAll !== 'function') return null
        const all = Array.from(document.querySelectorAll('textarea, [contenteditable], [data-composer-input]'))
        let best = null
        let bestScore = -1
        for (const el of all) {
          if (!isUsableComposerInput(el)) continue
          const isTextarea = String(el.tagName || '').toUpperCase() === 'TEXTAREA'
          let score = composerRegionScore(el)
          // contenteditable 只接受明确属于 composer 的节点，避免命中消息/插件编辑器。
          if (!isTextarea && score === 0) continue
          if (!isTextarea && score === 1) {
            const hasComposerCue =
              (el.hasAttribute && el.hasAttribute('data-composer-input')) ||
              !!(el.closest && el.closest('[data-composer], [data-composer-seat]'))
            if (!hasComposerCue) continue
          }
          if (score > bestScore) {
            best = el
            bestScore = score
          }
        }
        return best
      } catch (e) {
        return null
      }
    }

    /** 把焦点送回输入框：回撤/发送后那一行会被重建，焦点本来会掉到 body。 */
    function focusComposer() {
      try {
        const ed = composerEditor()
        if (ed && typeof ed.focus === 'function') ed.focus()
      } catch (e) {
        /* 焦点失败不影响主流程 */
      }
    }

    /** 焦点是否在「无人持有」状态（body/documentElement = 页面没有焦点归属）。 */
    function focusIsFree() {
      const active = document.activeElement
      return !active || active === document.body || active === document.documentElement
    }

    /**
     * 回滚/删除写盘成功后把焦点送回输入框（0.48.3）。
     *
     * 真机实测（headless Chrome + CDP，0.48.2）：行内回滚 `POST /revert` 返回 200 后，
     * 50/200/600/1000/1500ms 采样 `document.activeElement` 全是 `BODY` —— 0.48.2 只修了
     * `focusComposer` 的**选择器**，回滚链路根本没有调用点，等于没生效。
     *
     * 为什么要重试：`afterWrite` 会 `openSession` 重建会话视图，composer 被卸载重挂，
     * 单次 `focus()` 打在旧节点上无效。取 0/120/400ms 三次，命中即停。
     * 为什么要有守卫：等待期内用户可能主动去点别处（面板/菜单/另一条消息），只在
     * 「焦点无人持有」且「会话没切走」时才抢，绝不从用户手里夺焦点。
     *
     * @param {string} rawSid 写盘时的会话 id（带/不带 `session-` 前缀均可）
     * @returns {void}
     */
    function focusComposerAfterWrite(rawSid) {
      const want = String(rawSid || '')
      const sameSession = () => {
        const cur = String(__currentSessionId || '')
        if (!cur) return true // 当前会话未知（老宿主/未挂载）时不拦
        const bare = id => id.replace(/^session-/, '')
        return bare(cur) === bare(want)
      }
      const attempt = () => {
        if (!sameSession()) return true // 已切走：放弃
        const ed = composerEditor()
        if (ed && document.activeElement === ed) return true // 已经在了
        if (!focusIsFree()) return true // 用户持有焦点：让给用户
        if (!ed) return false // 视图还没重建完，等下一次
        try {
          ed.focus()
        } catch {
          return true
        }
        return document.activeElement === ed
      }
      if (attempt()) return
      // 显式两次，不用「delay 数组批量排刷新」的写法 —— 那条回归锁针对的是
      // 0.25.0 删掉的 [150,700,1600] 三连刷新（每次都会重拉 /messages 并重算隐藏），
      // 这里的两次只是**焦点重试**，只读 DOM、零网络、命中即停。
      setTimeout(attempt, 120)
      setTimeout(attempt, 400)
    }

    const TOAST_HOST_ID = 'dsh-message-ops-toasts'

    /** 自绘 toast 的样式（宿主 devkit 缺席时唯一的反馈通道）。 */
    function ensureToastStyle() {
      if (typeof document === 'undefined' || !document.head) return
      if (document.getElementById('dsh-message-ops-toast-style')) return
      const tag = document.createElement('style')
      tag.id = 'dsh-message-ops-toast-style'
      tag.textContent = [
        // 顶部右侧：避开输入框（底部）与居中正文；窄屏仍留 16px 边距。
        '#' + TOAST_HOST_ID + '{position:fixed;right:16px;top:calc(64px + env(safe-area-inset-top, 0px));display:flex;flex-direction:column;align-items:flex-end;gap:8px;z-index:2147483000;pointer-events:none}',
        '.mopsToast{max-width:min(560px,80vw);padding:8px 12px;border-radius:8px;font-size:13px;line-height:1.5;background:var(--dsw-alias-bg-layer-2,#2c2c2e);color:var(--dsw-alias-label-primary,#0f1115);border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));box-shadow:0 4px 16px rgba(0,0,0,.18)}',
        // 0.57.0：令牌名拼错（宿主只有 `state-warn-primary`）。改对名字，兜底仍取
        // 原来的琥珀色 #c99a06 —— 宿主提供该令牌时跟随主题，不提供时视觉与旧版一致。
        '.mopsToast.warn{border-color:var(--dsw-alias-state-warn-primary,#c99a06)}',
        '.mopsToast.err{border-color:var(--dsw-alias-state-error-primary,#c63b32)}',
        '@media(prefers-reduced-motion:no-preference){.mopsToast{animation:mopsToastIn .16s ease-out}}',
        '@keyframes mopsToastIn{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}',
      ].join('')
      document.head.appendChild(tag)
    }

    /**
     * 宿主 devkit 缺席时的自绘 toast。
     *
     * 背景：本机 0.2.2-rc.5 的 `window.__dshDevkit` **是 undefined**（实测），
     * 于是 `notifyDone` 一直是空操作 —— 回滚成功、恢复失败、409 全都没有任何反馈。
     * 这里补一个最小实现：顶部右侧、3.5s 自动消失、最多 3 条、error 用 alert 播报。
     */
    function showFallbackToast(msg, kind) {
      try {
        if (typeof document === 'undefined' || !document.body) return
        ensureToastStyle()
        let host = document.getElementById(TOAST_HOST_ID)
        if (!host) {
          host = document.createElement('div')
          host.id = TOAST_HOST_ID
          host.setAttribute('aria-live', 'polite')
          document.body.appendChild(host)
        }
        const el = document.createElement('div')
        el.className = 'mopsToast' + (kind === 'error' ? ' err' : kind === 'warn' ? ' warn' : '')
        el.setAttribute('role', kind === 'error' ? 'alert' : 'status')
        el.textContent = msg
        host.appendChild(el)
        // 用 children[0] 而不是 firstChild：真实 DOM 两者等价，但测试/旧引擎里
        // firstChild 可能缺失（undefined 会让 removeChild 抛错，被 catch 后静默失效）。
        while (host.children.length > 3) {
          const oldest = host.children[0]
          if (!oldest) break
          host.removeChild(oldest)
        }
        setTimeout(() => {
          try {
            el.remove()
          } catch {
            /* 已移除 */
          }
        }, 4000)
      } catch (e) {
        console.warn('[message-ops] toast fallback failed:', e)
      }
    }

    function notifyDone(msg, kind) {
      if (!msg) return
      try {
        const dk = window.__dshDevkit
        if (dk && typeof dk.toast === 'function') {
          dk.toast(msg, { kind: kind || 'ok' })
          return
        }
      } catch {
        /* 宿主 toast 抛错 → 走自绘 */
      }
      showFallbackToast(msg, kind)
    }

    function OpsButton(props) {
      const { sessionId, useSessions } = props
      const t = (props && props.t) || __t
      useLocaleRevision()
      const sessions = useSessions ? useSessions(s => s) : undefined
      const summary = sessions && sessions.byId ? sessions.byId[sessionId] : undefined
      const running = summary ? summary.running === true : false

      const openDialog = useCallback(
        event => {
          const detail = { sessionId, title: summary && summary.title ? summary.title : null, running }
          const trigger = event && event.currentTarget
          // 0.80.17：触摸点按不一定聚焦按钮，打开入口显式传入实际触发元素。
          if (trigger && typeof trigger.focus === 'function') detail.trigger = trigger
          window.dispatchEvent(new CustomEvent(EVENT, { detail }))
        },
        [sessionId, summary, running],
      )

      return React.createElement(
        'button',
        {
          type: 'button',
          title: t('button.title'),
          'aria-label': t('button.title'),
          style: btnStyle,
          onClick: openDialog,
        },
        React.createElement(OpsPanelIcon),
      )
    }

    // --- 0.3.0 assistant-actions 官方槽：AI 消息动作区 -------------------------
    // 契约（dsh-cordis-client-runner）：scope session，条目组件收 { messageId } +
    // 标准props（useSessions/sessionId/useSession/useChat…）。0.1.x 无此 key，
    // slots.inject 自动 no-op。
    //
    // 0.23.0 起本槽**不渲染任何按钮**（引用让位宿主、回撤按钮让位行内注入）。
    // 它留下的唯一职责 = 按会话捕获 inputActions（上面 ⚠️ 注释），必须保留注册。
    const CHAT_ACTIONS_SLOT = 'conversation.chat.assistant-actions'
    const CHAT_ACTIONS_ID = 'message-ops-row'

    function MsgSlotActions(props) {
      const { sessionId, inputActions } = props
      // 0.24.0 P4：按会话登记（本组件每条 AI 消息一个实例，必须带 sessionId 隔离）。
      React.useEffect(() => {
        rememberInputActions(sessionId, inputActions)
        return () => forgetInputActions(sessionId, inputActions)
      }, [sessionId, inputActions])
      // 0.23.0：AI 消息动作区**不再注入任何按钮**。
      //
      // 用户反馈：「引用不要每次把一整个上下文重新全部塞给 AI」。核查结论：
      //   · 宿主自带完整划词引用 —— dsh-message-quotes/lib/client.js:48 调
      //     inputActions.insertQuote(text)，注册在 conversation.chat.text-interaction
      //     槽，只在用户选中文字（textInteraction.active !== null）时渲染，
      //     「选中多少引多少」，从不引整条。
      //   · 我们旧按钮用 [data-chat-node-key] 判选区，与宿主的
      //     [data-text-interaction-source] 体系不匹配 → 高频判不出选区 →
      //     退化成 clipQuote(fullText) 把 600 字塞进 composer。
      //   · 而 deriveMessages() 本就遍历 surface.nodes 给出完整历史，
      //     引用当前会话里未被遮蔽的消息 = 同一内容在 prompt 里出现两遍，纯冗余。
      // 所以正确做法是让位给宿主，不再重复造轮子。
      // 引用机械（IconQuote / clipQuote / runQuote / selectionInMessage / 选区归属判定）
      // 与配套的 fullText / seq 解析已随之删除；不得再在本槽重建（docs/DECISIONS.md D-4）。
      //
      // ⚠️ 本组件**必须保留**：它负责按会话捕获 inputActions 到
      // __inputActionsBySession（编辑框 / 面板 / 行内回填都依赖），
      // 删组件会让这些功能静默失效。只 return null，不删注册。
      return null
    }

    // 0.4.2 引入（恢复的标记自动离开活跃列表 = opencode clear 语义）。
    // 0.5.0 脚本化编辑曾误删本函数 → dock 100% 静默失效（P0，0.5.2 恢复）。
    /**
     * 该 marker 是否仍应出现在恢复列表里。
     *
     * 0.27.0：必须判 `shadowed` —— 被后续回撤遮蔽的 marker 已被取代，恢复它等于
     * 绕过后来那次回撤。真机复现：回撤到第二条 → 再回撤到第一条后，dock 仍列出
     * 第一条回撤的待恢复轮；点恢复把已经回撤掉的第二、三条重新放回会话末尾。
     */
    function isActiveMarker(m) {
      return (
        !!m &&
        m.marker === true &&
        m.sourceKind !== 'compact-checkpoint' &&
        m.restoreComplete !== true &&
        m.committed !== true &&
        // 服务端按「被后续回撤的遮蔽集覆盖」算出：只覆盖 marker 自己的自噬记录不算
        m.superseded !== true
      )
    }

    /**
