    // ══ 80-inject · DOM 注入：用户消息动作行 / 可见性 / 扫描 ══

    // --- 侧栏行菜单注入（DOM 级，同 session-delete 模式） ------------------------

    function findOpenSessionRow() {
      var rows = document.querySelectorAll('[class*=sessionRow]')
      for (var i = 0; i < rows.length; i++) {
        if (String(rows[i].className || '').indexOf('menuOpen') >= 0) return rows[i]
      }
      return null
    }

    // --- 0.7.0 用户消息「回滚」按钮（DOM 注入，挂在官方动作行内）-------------------
    // 官方用户消息的动作行 = .xzv4MW_actions（含 Copy，height28，位于消息下方 16px），
    // 可见性由宿主 [data-actions-reveal] 控制。把按钮 append 进该行、与 Copy 同级同层，
    // 可见性天然继承宿主动作行（不再自己玩 hover）。0.6.0 的 absolute 覆盖教训见 README「历史事故记录」#2。
    //
    // 0.80.6：0.3.0-rc.3 / 0.4.0 宿主在官方动作行 Copy 与 Branch 之间提供了
    // `conversation.chat.user-actions` 槽（owner 传 durable { messageId }）。
    // 槽可用时按钮由 React 随官方栏同步渲染，不再依赖 200ms 后的 DOM 扫描；
    // 旧宿主（无该槽声明，inject 不回调）与 steering 行继续走下面的 DOM 注入 fallback。
    const USER_ACTIONS_SLOT = 'conversation.chat.user-actions'
    const USER_ACTIONS_SLOT_ID = 'message-ops-user-actions'
    var __mopsUserActionsSlotAvailable = false
    var __mopsSlotRunRevert = null
    var __mopsSlotRunEdit = null
    var __mopsRequestScan = null
    // 0.80.7：槽按钮共享受限状态（partial 只读尾窗 / 行表加载失败）。槽组件与注入器
    // 不在同一个函数作用域，用最小订阅表在状态切换时触发槽重渲染（返回空）；
    // 同时 removeUserActions 不再直接摘除 React 槽按钮，只摘插件自建 DOM 按钮。
    var __mopsSlotBlocked = false
    var __mopsSlotBlockedListeners = new Set()
    var setSlotBlocked = value => {
      const next = value === true
      if (__mopsSlotBlocked === next) return
      __mopsSlotBlocked = next
      for (const fn of Array.from(__mopsSlotBlockedListeners)) {
        try {
          fn()
        } catch {
          /* 单个订阅方失败不影响其它槽实例 */
        }
      }
    }
    function useSlotBlocked() {
      const [, setRev] = useState(0)
      useEffect(() => {
        const fn = () => setRev(v => v + 1)
        __mopsSlotBlockedListeners.add(fn)
        return () => {
          __mopsSlotBlockedListeners.delete(fn)
        }
      }, [])
      return __mopsSlotBlocked
    }

    /**
     * 官方 `conversation.chat.user-actions` 条目：与 Copy / Branch 同排渲染
     * 回撤（左）与铅笔（右）。点击仍走注入器闭包里的 `runUserRevert` /
     * `runUserEdit`（同一套配对、busy、就地编辑链路），不另造第二条路径。
     */
    function UserActionsSlot(props) {
      const messageId = props && props.messageId
      const t = (props && props.t) || __t
      useLocaleRevision()
      const slotBlocked = useSlotBlocked()
      useEffect(() => {
        if (typeof __mopsRequestScan === 'function') __mopsRequestScan()
      }, [messageId, props && props.sessionId])
      if (messageId === undefined || messageId === null || messageId === '') return null
      // 0.80.7：partial 只读尾窗或行表加载失败时，槽不渲染可点的死按钮。
      if (slotBlocked) return null
      const click = (kind, e) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault()
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
        const btn = e && e.currentTarget
        if (!btn || btn.disabled) return
        const block = typeof btn.closest === 'function' ? btn.closest('[data-chat-node-key]') : null
        if (!block) return
        const sid = props && props.sessionId
        if (kind === 'revert') {
          if (typeof __mopsSlotRunRevert === 'function') __mopsSlotRunRevert(btn, block, sid)
        } else if (typeof __mopsSlotRunEdit === 'function') {
          __mopsSlotRunEdit(btn, block, sid)
        }
      }
      const revertSvg =
        '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" stroke="currentColor" stroke-width="1.2"/><path d="M2.2 2.8v3h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      const editSvg =
        '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="none"><path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M11.9 1.4a1.6 1.6 0 0 1 2.3 0l.4.4a1.6 1.6 0 0 1 0 2.3l-1 1-2.7-2.7 1-1ZM9.8 3.5l2.7 2.7-6.9 6.9a1 1 0 0 1-.4.2l-2.6.7a.5.5 0 0 1-.6-.6l.7-2.6a1 1 0 0 1 .2-.4l6.9-6.9Z"/></svg>'
      return React.createElement(
        React.Fragment,
        null,
        React.createElement('button', {
          type: 'button',
          className: 'mopsUserRevert',
          'data-mops-slot': '1',
          'data-mops-first': '1',
          title: t('slot.revertPrivacyHint'),
          'aria-label': t('slot.revert'),
          onClick: e => click('revert', e),
          dangerouslySetInnerHTML: { __html: revertSvg },
        }),
        React.createElement('button', {
          type: 'button',
          className: 'mopsUserEdit',
          'data-mops-slot': '1',
          title: t('slot.editHint'),
          'aria-label': t('slot.edit'),
          onClick: e => click('edit', e),
          dangerouslySetInnerHTML: { __html: editSvg },
        }),
      )
    }

    function installUserRevertInjector() {
      // 0.48.2（HMR 回归）：安装标记按**模块实例**判重，不再是布尔。
      // 同模块重复 apply（profile 重复 insert / 测试重复调用）→ 直接复用；
      // 新模块（HMR 重新求值）→ 先 dispose 旧实例的监听器/观察器/定时器再装新的。
      // 旧写法只置 true：HMR 后新模块的注入器根本不装（`__refreshSurface` 恒 null，
      // 写后不刷新），旧闭包却继续用旧模块的 `__currentSessionId` 打标 —— 切会话后
      // 整页按钮变「定位不到 seq」。
      const prevInstall = window.__MOPS_USER_REVERT_INSTALLED
      if (prevInstall && prevInstall.token === MODULE_TOKEN) return prevInstall
      if (prevInstall && typeof prevInstall.dispose === 'function') {
        try {
          prevInstall.dispose()
        } catch {
          /* 旧实例清理失败不阻断新实例安装 */
        }
      }
      var disposed = false
      var disposers = []
      var install = {
        token: MODULE_TOKEN,
        dispose: () => {
          if (disposed) return
          disposed = true
          for (const fn of disposers.splice(0)) {
            try {
              fn()
            } catch {
              /* 单个清理失败不影响其余 */
            }
          }
          try {
            if (window.__MOPS_USER_REVERT_INSTALLED === install) delete window.__MOPS_USER_REVERT_INSTALLED
          } catch {
            /* 清理标记失败不影响已释放的资源 */
          }
        },
      }
      window.__MOPS_USER_REVERT_INSTALLED = install
      var rowsCache = { sid: null, rows: null, at: 0, running: false }
      // 0.80.7：当前会话「无任何可用行表」的加载失败标记（仅用于槽按钮显隐）。
      // 已有同一会话旧行表时继续沿用旧数据，不把按钮当死按钮隐藏。
      var rowsFailureSid = null
      var refreshSlotBlocked = () => {
        const sid = __currentSessionId
        if (!sid) {
          setSlotBlocked(false)
          return
        }
        const bare = bareSessionId(sid)
        const sameCache = rowsCache && rowsCache.sid && bareSessionId(rowsCache.sid) === bare
        const blocked = (sameCache && rowsCache.partial === true) || rowsFailureSid === bare
        setSlotBlocked(blocked)
      }
      // 0.73.0：索引快照的代数。只有**新响应**落地才递增，纯缓存复用沿用旧值；
      // `ensureAssign` 的签名包含它，保证「新索引到了」一定重跑一次配对。
      var surfaceIdxRev = 0
      // 0.80.2：stage 摘要指纹（缓存命中路径据此发现 stage/cancel 变化并重新叠加）。
      var stageKeyOf = st => (st ? String(st.kind || '') + '|' + String(st.seq) + '|' + (st.upToSeq == null ? '' : String(st.upToSeq)) : '')
      // 0.73.0：缺锚点强制刷新的节流（同一会话 500ms 内只绕一次读合并）。
      var missingForce = { sid: null, at: 0 }
      var peekRowsCache = () => rowsCache
      __peekRowsCache = peekRowsCache

      /**
       * 用一份**完整行表**重建注入器缓存（`rowsCache`）并返回 node-key 索引。
       *
       * 0.59.0：数据来源是 00-core 的全量视图缓存（零请求复用）或
       * `loadPanelMessages(sid,'full')`（有游标时带 `since`，服务端前缀变化才
       * 退全量）。必须是 **full** 视图行：`buildIndex` 依赖 `type/turn/step`
       * （回合 chrome 与 assistant/tool 行的 node-key 映射），compact 不投影它们。
       * @param {string} sid 会话 id（两种拼写都接受）
       * @param {{rows:Array, turnEndSeq?:object|null, running?:boolean, partial?:boolean,
       *   partialReason?:string|null, partialFromSeq?:number|null, rev?:number}} entry
       *   行表与响应元数据；`rev` 缺省沿用当前会话的旧代数（纯缓存复用）。
       * @returns {object} 重建后的 node-key 索引
       */
      var adoptSurfaceRows = (sid, entry) => {
        // 0.66.2（缓存命中）：stage 由客户端本地叠加（服务端只给摘要），
        // 这样 `since` 增量不必因为「有人点了回撤」而全部降级成全量。
        const allRows = applyStageToRows(Array.isArray(entry && entry.rows) ? entry.rows : [], entry && entry.stage)
        const sideSid = bareSessionId(sid)
        const rev = Number.isSafeInteger(entry && entry.rev)
          ? entry.rev
          : rowsCache.sid === sideSid && Number.isSafeInteger(rowsCache.rev)
            ? rowsCache.rev
            : 0
        const idx = buildIndex({ messages: allRows, turnEndSeq: (entry && entry.turnEndSeq) || null })
        // `rowsCache.rows` 的读者（/undo、就地编辑、行内按钮）要的是**用户消息行表**
        // （`revertRowsOf` 的 `{seq, sourceKind, fullText…}` 投影），不是全部消息行 ——
        // 全量视图行表只用于重建 node-key 索引；两个口径分清楚，别拿 allRows 直接顶替。
        const rows = revertRowsOf({ messages: allRows })
        // 0.80.2：行缓存还要保留遮蔽归属（edit / own），否则编辑/回滚写成功后的
        // 本地缓存行会丢掉 `editShadowed` / `ownShadowed`，被面板按旧 payload 规则
        // 误归为「已回滚」或「宿主压缩」。旧 payload 没有这两个字段时保持缺省（不写
        // false），`shadowKindOf` 才能继续按 revert 兼容回退。
        {
          const attrBySeq = new Map()
          for (const m of allRows) {
            if (m && Number.isSafeInteger(m.seq)) attrBySeq.set(m.seq, m)
          }
          for (const r of rows) {
            const m = attrBySeq.get(r.seq)
            if (!m) continue
            if (typeof m.editShadowed === 'boolean') r.editShadowed = m.editShadowed
            if (typeof m.ownShadowed === 'boolean') r.ownShadowed = m.ownShadowed
          }
        }
        // 合成 turn 的宿主过程行（「Completed in 1s」）藏行规则与取数同源。
        syncSyntheticTurnStyle(allRows, sideSid)
        // 0.52.0/0.55.0：只有「只读尾窗」才是真 partial（写会被 413 拒绝）。
        const partial = !!(entry && entry.partial === true && entry.partialReason === 'log-too-large')
        rowsCache = {
          sid: sideSid,
          rows: rows,
          idx: idx,
          at: Date.now(),
          rev: rev,
          stageKey: stageKeyOf(entry && entry.stage),
          running: !!(entry && entry.running === true),
          partial: partial,
          partialFromSeq: entry && Number.isSafeInteger(entry.partialFromSeq) ? entry.partialFromSeq : null,
        }
        if (rowsFailureSid === sideSid) rowsFailureSid = null
        if (partial) {
          try {
            removeUserActions(document)
          } catch {
            /* never crash the UI */
          }
        }
        refreshSlotBlocked()
        return idx
      }

      /**
       * @param {string} sidIn 会话 id（两种拼写都接受）
       * @param {{force?:boolean}} [opts] 点击路径传 `force` —— 绕过 500ms 缺锚点节流，
       *   保证一次点击必定拿到（或至少发起）一次真实增量请求。
       */
      var fetchRows = (sidIn, opts) => {
        // 0.9.7：统一按**裸 uuid** 作缓存键。调用方有的传 `session-xxx`（scan /
        // /undo 的 rawSid）有的传裸 uuid（/redo 的 bareSessionId）—— 混用会让
        // rowsCache.sid 在两个键之间来回横跳，每次都是缓存未命中（白白多发 GET）。
        const sid = bareSessionId(sidIn)
        const sameSession = rowsCache.sid === sid && Array.isArray(rowsCache.rows)
        const cached = peekPanelMessages(sid, 'full')
        // 0.52.0/0.55.0：只读尾窗（partial）没有可写目标，取数路径保持原样，
        // 也不拿「缺 seq」去触发刷新（尾窗本来就不覆盖全部消息）。
        if (sameSession && rowsCache.partial) return Promise.resolve(rowsCache)
        // 0.80.2：panel 读缓存的 stage 变了（本地 stage/cancel 等）→ 不能复用旧
        // rowsCache（它还是叠加前的可见性/按钮状态），必须重新 adopt。
        const stageChanged = !!(cached && stageKeyOf(cached.stage) !== (rowsCache.stageKey || ''))
        // 0.73.0：8s 缓存只在**当前渲染块都能在索引里找到**时才复用。普通发送不会
        // 推进 __surfaceChangeAt，旧实现因此把「发送前的行表」当成终局复用到用户
        // 手动回撤/写盘/刷新之前 —— 新消息永远 unmatched（按钮暗、点了报定位不到）。
        // 点击路径（force）必须穿透 8s 缓存：running 状态是写前判断的一部分，
        // 旧快照里的 running=true 会把「回合已结束、可以回撤」误报成运行中。
        if (
          !(opts && opts.force) &&
          sameSession &&
          !stageChanged &&
          Date.now() - rowsCache.at < 8000 &&
          !anchorsMissingFromIndex(rowsCache.idx)
        ) {
          return Promise.resolve(rowsCache)
        }
        // 0.59.0：取数走 00-core 的**全量视图**增量缓存（贴条/注入器刷新同源）。
        // 命中游标时只回 `seq > since` 的增量行（前缀变化才 full:true），
        // 不再每次扫描都整表重拉；`cursor:null`（只读尾窗）自动退回全量。
        // 行表判据单点仍由 adoptSurfaceRows → buildIndex/revertRowsOf 同口径处理。
        let forcedNow = false
        if (cached && cached.at >= __surfaceChangeAt) {
          // 0.80.2：缓存条目现在自带 stage 摘要（loadPanelMessages 保存 / stage 变化
          // 由 setPanelMessagesStage 更新），缓存命中路径按它重新叠加 staged 行。
          adoptSurfaceRows(sid, {
            ...cached,
            stage: (cached && cached.stage) || null,
            rev: sameSession ? rowsCache.rev : 0,
          })
          if (!(opts && opts.force) && (rowsCache.partial || !anchorsMissingFromIndex(rowsCache.idx))) {
            return Promise.resolve(rowsCache)
          }
          // 缺锚点：这份快照不能当终局。绕过 1s 读合并（否则同 URL 的已结算响应
          // 会原样返回旧行），继续走 since 增量；hover 抖动时按 500ms 节流收敛。
          const now = Date.now()
          const mayForce = !!(opts && opts.force) || missingForce.sid !== sid || now - missingForce.at >= 500
          // 节流命中：不拿已结算的读合并响应冒充新数据，直接交回旧行表
          // （按钮保持亮态，下一次 scan / 点击会再试）。
          if (!mayForce) return Promise.resolve(rowsCache)
          missingForce = { sid: sid, at: now }
          invalidateMessagesMemo()
          forcedNow = true
        }
        // force 且没有全量快照可 adopt：仍要绕过 1s 读合并，否则 running 可能是旧值。
        if (opts && opts.force && !forcedNow) {
          invalidateMessagesMemo()
          forcedNow = true
        }
        return loadPanelMessages(sid, 'full')
          .then(result => {
            // 0.80.16：请求在途期间被取代/删除/切会话/写代际作废时，loadPanelMessages
            // 返回 stale:true；不得把旧行表 adopt 进来覆盖当前视图。
            if (result && result.stale === true) return rowsCache
            const { data, rows } = result
            adoptSurfaceRows(sid, {
              rows,
              stage: data && data.stage,
              turnEndSeq: data && data.turnEndSeq,
              running: data && data.running,
              partial: data && data.partial,
              partialReason: data && data.partialReason,
              partialFromSeq: data && data.partialFromSeq,
              rev: ++surfaceIdxRev,
            })
            return rowsCache
          })
          .catch(() => {
            if (rowsCache.sid === sid) return rowsCache
            rowsFailureSid = bareSessionId(sid)
            refreshSlotBlocked()
            return null
          })
      }

      // ═══ 0.9.1 宿主 node-key ↔ 日志 seq 的精确映射 ═══════════════════════════
      // dsh transcript 刻意不折叠（surface.d.ts:51-63 "replacement copies stay
      // model-only"），回滚只能在渲染层按 `data-chat-node-key` 精确查表（零启发式）。
      // 背景长文与「40 字符前缀匹配」事故见 README「0.9.1 / 0.9.2 · 回滚「真的生效了」」。
      var parseNodeKey = k => {
        var m = /^(\d+):/.exec(k || '')
        if (!m) return null
        var digits = m[1].length
        var kindLen = Number(m[1])
        var start = digits + 1
        if (!Number.isSafeInteger(kindLen) || kindLen <= 0 || k.length < start + kindLen) return null
        return { kind: k.slice(start, start + kindLen), id: k.slice(start + kindLen) }
      }

      /**
       * 从 /api/message-ops/messages 的响应构建全部查表。
       * 两条铁律：① 索引只认唯一 id；② 缺数据一律返回 undefined（调用方保持可见）。
       */
      var buildIndex = payload => {
        var list = (payload && payload.messages) || []
        // 0.9.1：回合页脚/过程条不是消息，用 turn/end 的 seq 定位（边界常落在 turn 内部，
        // 用 turn/start 会漏判该回合的页脚）
        var turnEnd = (payload && payload.turnEndSeq) || null
        var byMessageId = new Map()
        var byTurnStep = new Map()
        var byCallId = new Map()
        var byTurn = new Map()
        var shadowed = new Set() // 落在 replace 区间内 = 已被回滚（transcript 藏行判据）
        var visibleTurns = new Set() // 含至少一条**未被遮蔽**消息的 turn 号（回合 chrome）
        for (var i = 0; i < list.length; i++) {
          var m = list[i]
          if (!m || typeof m.seq !== 'number') continue
          if (m.id != null) {
            var k = String(m.id)
            // restore 是「重放」语义 → 原件与副本可能同 id 并存。
            // ⚠️ 0.26.0（审计 §4.1）：这里**只保留最新 seq 一个值**。
            // 0.9.1 曾额外维护 `dupByMessageId`（收集同 id 的全部 seq）+ `seqOfNodeKey`
            // 返回 `hit.all`，声称供「隐藏判据取任一 seq 越过 fence」用 —— 但 0.9.1 的
            // `fences` 判据早已换成 `idx.shadowed`（见 applySurfaceVisibility），
            // 生产里**没有任何读取方会读 `hit.all`**（grep `hit.all` = 0）。
            // 测试（test/surface-visibility.test.js）当时测的是它自己手抄的副本，
            // 于是「生产 0 读者 / 测试绿」= 假绿灯。0.26.0 删掉：索引只留被消费的字段。
            byMessageId.set(k, m.seq) // 最新（当前 surface 上的那条）
          }
          if (m.type === 'assistant/message' && m.turn != null && m.step != null) {
            byTurnStep.set(m.turn + ':' + m.step, m.seq)
          }
          if (m.type === 'tool/call' && m.id != null) byCallId.set(String(m.id), m.seq)
          if (m.turn != null && !byTurn.has(String(m.turn))) byTurn.set(String(m.turn), m.seq)
          // 0.9.6：藏行判据用 shadowed（replace 区间），**不用** m.visible（模型 surface）。
          // visible 在 live 路径下对 tool/call 恒 false → 拿它当判据会把整页工具行全藏，
          // 故这里连集合都不建（判据样本见 test/surface-visibility.test.js）。
          if (m.shadowed === true) shadowed.add(m.seq)
          // system/message 是系统提示（含 turn 号但从不出现在 transcript），
          // 不能拿它作为「本轮还有可见消息」的证据，否则整轮回撤后
          // turn-process / turn-error chrome 会残留。
          else if (m.turn != null && m.type !== 'system/message') visibleTurns.add(String(m.turn))
        }
        // turnEnd 优先：它对「该 turn 内一条消息都没有」的情况仍然有效
        if (turnEnd) for (const k in turnEnd) if (Object.prototype.hasOwnProperty.call(turnEnd, k)) byTurn.set(k, turnEnd[k])
        // ⚠️ 返回形状 = **被消费的字段全集**（多一个字段 = 多一份要维护却没人读的状态）：
        //   byMessageId / byTurnStep / byCallId / byTurn → seqOfNodeKey 查表
        //   shadowed                                    → applySurfaceVisibility 藏行判据
        //   visibleTurns                                → 回合 chrome 的藏行判据
        //   total                                       → ensureAssign 的 dataSig（变化重算）
        return { byMessageId, byTurnStep, byCallId, byTurn, shadowed, visibleTurns, total: list.length }
      }

      /** node-key → `{ kind, seq[, turn] }`（**只返回查到的 seq**；同 id 只留最新，见 buildIndex）。 */
      var seqOfNodeKey = (key, idx) => {
        var parsed = parseNodeKey(key)
        if (!parsed || !idx) return null
        var id = parsed.id
        switch (parsed.kind) {
          case 'input-message': // user / steering / turn-trigger
          case 'developer-message':
          case 'trajectory-note': {
            const hit = idx.byMessageId.get(id)
            return hit === undefined ? null : { kind: parsed.kind, seq: hit }
          }
          case 'assistant-step': {
            const hit = idx.byTurnStep.get(id)
            return hit === undefined ? null : { kind: parsed.kind, seq: hit }
          }
          case 'tool-call': {
            const hit = idx.byCallId.get(id)
            return hit === undefined ? null : { kind: parsed.kind, seq: hit }
          }
          case 'turn-tail':
          case 'turn-process':
          case 'turn-error':
          case 'turn-max-tokens':
          case 'model-retry': {
            const hit = idx.byTurn.get(id)
            // 这类是**回合 chrome**，id 就是 turn 号 —— 判据要按「这个 turn 还有
            // 没有可见消息」而不是按 seq，因为 turn/end 本身多半不在 surface 上。
            return hit === undefined ? null : { kind: parsed.kind, seq: hit, turn: id }
          }
          default:
            return null // compaction / command / workflow-run 等不参与
        }
      }

      /**
       * 把 transcript 行按模型 surface 可见性打上 hidden。
       * 用 `hidden="until-found"`（与宿主 useSearchableHidden 同款）：Ctrl+F 仍能搜到，
       * 且宿主的分页锚点选择器 `[data-chat-paging-anchor]:not(:empty):not([hidden])`
       * 会自动跳过这些行，滚动恢复不受影响。
       *
       * ⚠️ `seq == null` ⇒ **移除 hidden**（保持可见）。把「查不到」当成「被遮蔽」
       *   是唯一会误藏用户内容的路径。
       */
      var applySurfaceVisibility = (root, idx) => {
        if (!idx) return { hidden: 0, unresolved: 0, shown: 0 }
        // 0.9.7（P2-1）：root 既可传 document/元素（调用方自查），也可直接传
        // 已经查好的行集合 —— ensureAssign 每次都要算 rows.length 当签名，
        // 传集合避免同一次扫描里 querySelectorAll 跑两遍。
        var rows =
          root && typeof root.querySelectorAll === 'function'
            ? root.querySelectorAll('[data-chat-node-key]')
            : root || document.querySelectorAll('[data-chat-node-key]')
        var hidden = 0,
          unresolved = 0,
          shown = 0
        for (var i = 0; i < rows.length; i++) {
          var row = rows[i]
          // 0.9.6 藏行判据 = **replace 区间（shadowed）**；revertFences→visible→shadowed
          // 演进史（含 4792/4793 全藏事故）见 README「历史事故记录」#4。
          var hit = seqOfNodeKey(row.getAttribute('data-chat-node-key'), idx)
          // 0.9.7（P2-1）幂等跳写：判据与执行时机**一字未改**，只在
          // 「目标状态 ≠ 当前状态」时才碰属性 —— 省掉全表几百次无效写。
          if (hit === null) {
            unresolved++
            if (row.hasAttribute('hidden')) row.removeAttribute('hidden')
            continue
          }
          var shouldHide
          if (hit.turn !== undefined) {
            // 回合 chrome：本 turn 还有未被遮蔽的消息就露出
            shouldHide = !idx.visibleTurns.has(String(hit.turn))
          } else {
            // 消息/工具类：**是否落在 replace 区间内**（= 被回滚掉了）。
            // ⚠️ 不能用 visible（模型 surface）——live 路径下 tool/call 恒不在 surface，
            //    会把整页工具行全藏（实测 157 行藏 152 行）。
            shouldHide = idx.shadowed.has(hit.seq)
          }
          if (shouldHide) {
            hidden++
            if (row.getAttribute('hidden') !== 'until-found') row.setAttribute('hidden', 'until-found')
          } else {
            shown++
            if (row.hasAttribute('hidden')) row.removeAttribute('hidden')
          }
        }
        // 过程分组（data-step-process）没有 data-chat-node-key：例如
        // 「已注入上下文」组。它挂在 data-chat-flow-key 的 input-message 上，
        // 该输入消息被回撤时整组必须隐藏，否则失败回合的状态行没了、注入上下文还在。
        if (typeof document !== 'undefined') {
          var processRows = document.querySelectorAll('[data-step-process="true"]')
          for (var p = 0; p < processRows.length; p++) {
            var processRow = processRows[p]
            if (processRow.hasAttribute('data-chat-node-key')) continue
            var flowKey = processRow.getAttribute('data-chat-flow-key')
            var shouldHideGroup = false
            if (typeof flowKey === 'string' && flowKey !== '') {
              try {
                var parts = JSON.parse(flowKey)
                if (Array.isArray(parts)) {
                  for (var q = 0; q < parts.length; q++) {
                    if (typeof parts[q] !== 'string') continue
                    var partHit = seqOfNodeKey(parts[q], idx)
                    if (partHit !== null && idx.shadowed.has(partHit.seq)) {
                      shouldHideGroup = true
                      break
                    }
                  }
                }
              } catch {
                // Non-JSON flow key: leave the group visible rather than guess.
              }
            }
            if (shouldHideGroup) {
              hidden++
              if (processRow.getAttribute('hidden') !== 'until-found') processRow.setAttribute('hidden', 'until-found')
            } else {
              shown++
              if (processRow.hasAttribute('hidden')) processRow.removeAttribute('hidden')
            }
          }
        }
        return { hidden, unresolved, shown }
      }

      /**
       * 0.79.0：pending steering 气泡（`data-pending-steering="true"`）不是已落盘的用户消息：
       * 它没有 `data-chat-node-key` / seq，只能走官方 `session/updateQueue` 撤回。
       * 本地回显（`data-submission-echo`）同样没有 seq，且 Host 尚未接收入队：
       * 两种都不是用户消息锚点，不得注入回滚/编辑按钮。
       */
      var isPendingSteeringRow = el => {
        if (!el || typeof el.closest !== 'function') return false
        return !!el.closest('[data-pending-steering]')
      }
      /** 本地提交回显（`data-submission-echo`）同样不是 durable 用户消息。 */
      var isSubmissionEchoRow = el => {
        if (!el || typeof el.closest !== 'function') return false
        return !!el.closest('[data-submission-echo]')
      }
      var isNonDurableUserRow = el => isPendingSteeringRow(el) || isSubmissionEchoRow(el)
      /**
       * 动作行 → **块级**用户消息锚点（0.48.2）。
       *
       * 宿主把用户发言渲染成 `data-chat-flow-kind="user"`（正常发送）或
       * `"steering"`（运行中插话；宿主 CSS 里与 user 同组排版）的 flowItem，
       * 动作行在 flowItem **内部**的 `*_userRow` 里。块级锚点必须是**带
       * `data-chat-node-key` 的那一层**：打标（`data-mops-seq`）与藏行都按 node-key
       * 查表，停在中间的 `*_userRow` 上会拿到一个查不到 seq 的元素 ——
       * 旧实现正是这样：steering 消息的按钮恒 disabled（「定位不到 seq」）。
       *
       * 非用户类 flow（`question-reply` / `turn-tail` / 过程行 / 工具行）一律返回
       * null：不给内部节点挂用户动作（社区 PR #5 的判据；question-reply 的
       * sourceKind 是 `user-question-reply`，本来就不是「我发的消息」）。
       *
       * 整棵子树都没有 node-key 的极老宿主：退回类名后缀（保持 0.9.0 语义），
       * 且 `*_userRow` 用**整段 token** 形状校验（`HOST_CLS.userRowShape`），
       * 不用裸子串误命中 `foo_userRowBar`。
       */
      var userAnchorOf = row => {
        if (!row || typeof row.closest !== 'function') return null
        if (isNonDurableUserRow(row)) return null
        const keyed = row.closest('[data-chat-node-key]')
        if (keyed) {
          const flow = keyed.getAttribute('data-chat-flow-kind')
          if (flow === 'user' || flow === 'steering') return keyed
          // 没有 flow 属性的老宿主：按**命中行**的类名后缀认用户行
          // （`*_userRow` 用整段 token 形状校验，`_userStack`/`_bubble` 只作旧类名兜底）。
          if (flow == null) {
            const hit = row.closest('[class*="_userRow"], [class*="_userStack"], [class*="_bubble"]')
            const looksUser =
              !!hit && (isHostUserRow(hit) || /_userStack|_bubble/.test(String(hit.className || '')))
            if (looksUser) return keyed
          }
          return null
        }
        const rowEl = row.closest('[class*="_userRow"]')
        if (rowEl) {
          // 精确 hash 快路径 + 形状兜底（与 actionsRowsIn 的「精确优先」同一口径）。
          const tokens = String(rowEl.className || '').split(/\s+/)
          if (tokens.includes(HOST_CLS.userRow) || isHostUserRow(rowEl)) return rowEl
        }
        return row.closest('[class*="_userStack"], [class*="_bubble"]')
      }
      // 用户消息锚点：一条消息一个块，从官方动作行反查最近的 keyed flowItem。
      var userAnchors = () => {
        const out = []
        const seen = new Set()
        const add = el => {
          if (el && !seen.has(el)) {
            seen.add(el)
            out.push(el)
          }
        }
        for (const r of actionsRowsIn(document)) {
          const anchor = userAnchorOf(r)
          if (anchor) add(anchor)
        }
        // 回退：属性锚点（宿主没渲染动作行时也能挂上）
        for (const k of document.querySelectorAll('[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"]')) {
          if (isNonDurableUserRow(k)) continue
          add(k.getAttribute('data-chat-node-key') ? k : k.closest('[data-chat-node-key]') || k)
        }
        return out
      }
      /**
       * 0.73.0：当前渲染的用户块里，有没有 node-key 的 id 不在索引里。
       *
       * 只看 `input-message` 锚点（回撤/编辑按钮的目标）；hidden 行（已被 replace
       * 遮蔽）不参与 —— 它们不是可写目标，拿它们触发刷新只会变成无休止请求。
       * @param {object} idx adoptSurfaceRows 返回的 node-key 索引
       * @returns {boolean} 有块缺 seq 映射
       */
      var anchorsMissingFromIndex = idx => {
        if (!idx || !idx.byMessageId) return true
        for (const b of userAnchors()) {
          if (b.hasAttribute && b.hasAttribute('hidden')) continue
          const parsed = parseNodeKey(b.getAttribute('data-chat-node-key'))
          if (!parsed || parsed.kind !== 'input-message') continue
          if (!idx.byMessageId.has(parsed.id)) return true
        }
        return false
      }
      // 0.9.0：把配对结果反映到按钮可用性上。
      // 0.73.0：配不上（data-mops-unmatched）不再禁用/置灰 —— 点击路径会先补配对；
      // 只有 busy（写请求在途）才禁用，避免重复提交。
      var syncEnabled = (block, btn) => {
        if (!btn) return
        // 0.80.2：已被遮蔽/隐藏（含 staged 行）的块上按钮不可用；缓存命中时
        // applySurfaceVisibility 打完 hidden 后由 ensureAssign 同步到这里。
        if (block && typeof block.hasAttribute === 'function' && block.hasAttribute('hidden')) {
          btn.disabled = true
          return
        }
        // 0.18.0/0.20.0：两种按钮各有自己的提示文案（编辑按钮不能写 revert 的 hint）
        // 0.21.0：回滚按钮统一用「带隐私提示」的 title —— syncEnabled 会在
        // 注入后重设 title，若这里仍用 slot.revert 会覆盖掉 ensureBtn 里的隐私提示。
        const isEdit = btn.classList.contains('mopsUserEdit')
        const hintKey = isEdit ? 'slot.editHint' : 'slot.revertPrivacyHint'
        const ok = block.getAttribute('data-mops-seq')
        if (ok) {
          // 🔴 0.26.0 红线：**铅笔任何时候都可点**。
          //
          // 打开编辑框是纯读，不需要 idle；真正会被服务端 409 拦住的是
          // 「保存并发送」，那一层已经由编辑框里的发送按钮 aria-disabled + edit.running 拦住。
          // 所以这里绝不允许出于「会话运行中」把入口 disabled —— 那正是用户投诉
          // 「运行时铅笔根本无法点击」的形态。
          //
          // 0.24~0.25 里这条路径本来就只改 title/attr、没动 disabled（已用真实浏览器
          // 138 点采样 + 原生鼠标点击验证过：运行中 disabled=false、可点开）。
          // 保留 running 字样是**告知**，不是禁用；视觉上只做轻微淡化，不再用
          // 0.5 那样容易被读成「禁用」的透明度。
          // F6：点击后到写请求收敛前，按钮处于 busy —— scan 每帧都会跑，
          // 这里若无条件 disabled=false，同一次意图会被重复点出第二次 POST。
          if (btn.getAttribute('data-mops-busy') === '1') {
            btn.disabled = true
            return
          }
          btn.disabled = false
          // F11：running 只在缓存属于当前会话时可信（切会话的 200ms 窗口内
          // 旧会话的 running 会把新会话的按钮/编辑器说成「运行中」）。
          const cacheSid = rowsCache.sid
          const sameSession = !cacheSid || !__currentSessionId || bareSessionId(cacheSid) === bareSessionId(__currentSessionId)
          const running = sameSession && rowsCache.running === true
          if (isEdit) {
            btn.title = running ? __t('edit.running') : __t(hintKey)
            // running 是「可点但发送要等」的信号：写进 aria 与 data-*，样式只做
            // 非常轻的提示（0.82 仍清晰可辨，不像 disabled 的 0.4/0.5）
            if (running) {
              btn.setAttribute('data-mops-running', '1')
              btn.setAttribute('aria-label', __t('edit.running'))
            } else {
              btn.removeAttribute('data-mops-running')
              btn.setAttribute('aria-label', __t('slot.edit'))
            }
          } else {
            // 0.73.0：运行中把原因写在 title/aria（不置灰）—— 服务端写路径必 409，
            // 但入口仍可点，点击后本地提示先停止。
            btn.title = running ? __t('slot.revertRunning') : __t(hintKey)
            if (running) {
              btn.setAttribute('data-mops-running', '1')
              btn.setAttribute('aria-label', __t('slot.revertRunning'))
            } else {
              btn.removeAttribute('data-mops-running')
              btn.setAttribute('aria-label', __t('slot.revert'))
            }
          }
          btn.removeAttribute('data-mops-unmatched')
        } else {
          // 0.73.0：未配到 seq 不再禁用/置灰。按钮保持亮态可点 —— 点击路径会先
          // ensureAssign，fetchRows 见到「当前块缺 seq」就强制增量刷新再取 seq；
          // 配不上才由点击路径给出本地化提示。只有 busy 时刻禁用（防重复提交）。
          btn.disabled = btn.getAttribute('data-mops-busy') === '1'
          btn.title = __t(hintKey)
          btn.removeAttribute('data-mops-running')
          btn.setAttribute('data-mops-unmatched', '1')
        }
      }
      /** 块内全部插件按钮一起同步（回滚 / 编辑 / 分叉同一动作行）。 */
      var syncBlockButtons = block => {
        if (!block || !block.querySelectorAll) return
        // 逐个选择器查询（不用逗号并集）：测试用极简 DOM 不支持逗号选择器，
        // 且真实 DOM 结果等价。
        for (const sel of ['.mopsUserRevert', '.mopsUserEdit']) {
          for (const b of block.querySelectorAll(sel)) syncEnabled(block, b)
        }
      }
      var assignSeqs = (sid, cache, anchors) => {
        const idx = cache && cache.idx
        if (!idx) return
        // 0.9.1：node-key 查表，替代旧的 40 字符前缀包含匹配（实测 4 条错 2 条）
        for (const b of anchors || userAnchors()) {
          b.removeAttribute('data-mops-seq')
          b.removeAttribute('data-mops-unmatched')
          const hit = seqOfNodeKey(b.getAttribute('data-chat-node-key'), idx)
          const seq = hit === null ? null : hit.seq
          if (seq === null || seq === undefined) {
            b.setAttribute('data-mops-unmatched', '1')
            syncBlockButtons(b)
            continue
          }
          b.setAttribute('data-mops-seq', String(seq))
          syncBlockButtons(b)
        }
      }
      // 按钮可用性在 assignSeqs 内部**同步**更新（与打标同一次循环）——
      // 之前放在 fetch 回调里做事后全局扫描，会与 DOM 注入/重排竞态，导致
      // 块已打上 seq 而按钮仍是禁用态（实测：block seq=[8,54]，按钮 disabled=true）。
      // 按钮可用性与 transcript 隐藏都在这里统一落地（同一批数据，避免竞态）
      //
      // 0.9.7（P2-1）三签名门控。scan **无条件**调 ensureAssign 是故意的
      // （早先做成「只在没打标时刷」→ 界面停在旧状态），所以门控只放在
      // assignSeqs 的全量 DOM 改写上，三者全等才跳过：
      //   dataSig   —— 索引代数 rev / idx.total / shadowed.size / visibleTurns.size
      //                （数据变了或新索引落地都必须重算）
      //   domSig    —— transcript 行数（行集合变了必须重算）
      //   anchorSig —— 每个 user 块的 node-key + 打标状态（宿主重建块 / CHANGED
      //               摘牌后 node-key 相同但打标为空，靠这里发现）
      // 🔴 applySurfaceVisibility 仍然**无条件**执行，藏行判据与时机一字未改。
      var assignSig = null
      var anchorSigOf = anchors => {
        let s = ''
        for (let i = 0; i < anchors.length; i++) {
          const b = anchors[i]
          s +=
            (b.getAttribute('data-chat-node-key') || '') +
            '=' +
            (b.getAttribute('data-mops-seq') || (b.hasAttribute('data-mops-unmatched') ? '?' : '-')) +
            ','
        }
        return s
      }
      var sigOf = (sid, dataSig, rowsLen, anchors) => bareSessionId(sid) + '|' + dataSig + '|' + rowsLen + '|' + anchorSigOf(anchors)
      var ensureAssign = (sid, opts) =>
        fetchRows(sid, opts).then(cache => {
          if (!cache || !cache.idx) return cache
          // 0.48.2：会话已切走就别把旧会话的 idx 应用到新会话的 DOM。
          // node-key 跨会话不重合，旧 idx 只会把新会话所有块打成 unmatched（一帧
          // 「全部禁用」），下一次 scan 才自愈；这里直接放弃，交给新会话自己的 scan。
          // 点击路径传入的 sid 是**点击那一刻**的会话：此时跳过配对不会发错 seq
          // （块的 data-mops-seq 来自该会话上一次成功配对；拿不到就报「定位不到」）。
          if (__currentSessionId && bareSessionId(sid) !== bareSessionId(__currentSessionId)) return cache
          const idx = cache.idx
          const rows = document.querySelectorAll('[data-chat-node-key]')
          // 0.73.0：rev 进签名 —— 缺 id 的快照与补齐后的快照即便 total 相同，
          // 也必须重跑一次 assignSeqs，否则 unmatched 会被签名门控钉死。
          const dataSig = (cache.rev || 0) + '/' + idx.total + '/' + idx.shadowed.size + '/' + idx.visibleTurns.size
          const anchors = userAnchors()
          const before = sigOf(sid, dataSig, rows.length, anchors)
          if (before !== assignSig) {
            assignSeqs(sid, cache, anchors)
            // 存**改写之后**的真实签名：下一次直接相等就跳过，不用跑两轮才收敛
            assignSig = sigOf(sid, dataSig, rows.length, anchors)
          }
          applySurfaceVisibility(rows, idx)
          // hidden 变了以后按钮状态也要同步（staged/遮蔽行不得留可用按钮）。
          for (const b of anchors) syncBlockButtons(b)
          // 0.80.2（P2-4）：宿主重建块后首次 scan 时 data-mops-seq 刚由本函数打上，
          // 立即再试一次重挂编辑器（不能等下一次 scan）。
          if (typeof rehydrateInlineEdit === 'function') rehydrateInlineEdit()
          return cache
        })
      // 0.7.0：点击时先**同步完成**配对（打标是异步 fetch 的结果，
      // 早先点在未打标的按钮上会静默失败 = 用户反馈的"点了没用"）。
      /** 从块上读取合法的 seq；缺失 / 空串 / 负数 / 非规范十进制整数返回 null（不得把缺失当成 0）。 */
      var seqOfBlock = block => {
        if (!block || typeof block.getAttribute !== 'function') return null
        const raw = block.getAttribute('data-mops-seq')
        if (raw == null) return null
        const text = String(raw).trim()
        if (!/^\d+$/.test(text)) return null
        const seq = Number(text)
        return Number.isSafeInteger(seq) ? seq : null
      }
      var runUserRevert = (btn, block, sidOverride) => {
        const rawSid = sidOverride || __currentSessionId || currentConversationSessionId()
        if (!rawSid) return
        btn.disabled = true
        if (btn && btn.setAttribute) btn.setAttribute('data-mops-busy', '1')
        // 0.32.2（回归修复）：busy 必须由**整条写链**的 finally 摘除。
        // 旧实现内层链没有 return，外层 then 立刻完成，内层 finally 只复位
        // disabled、永不删 data-mops-busy；而 scan 每帧按 busy 把按钮设回
        // disabled → 一次失败（409/500/断网）就让该行回撤按钮永久禁用。
        const release = () => {
          if (btn && btn.removeAttribute) btn.removeAttribute('data-mops-busy')
          syncEnabled(block, btn)
        }
        // 0.25.0（手感）：ensureAssign 内部第一件事就是 fetchRows，并把同一个
        // cache 返回出来 —— 旧实现在它后面再 fetchRows(rawSid) 一次是纯重复
        // （命中 8s 缓存只是空转，未命中时平白多打一次 GET /messages）。
        // 复用返回值即可；只有 ensureAssign 彻底拿不到数据（网络失败 → null）
        // 时才补一次，避免「一次抖动就让这次点击变成点了没用」。
        Promise.resolve()
          .then(() => ensureAssign(rawSid, { force: true }))
          .then(cache => cache || fetchRows(rawSid, { force: true }))
          .then(cache => {
            const rows = cache && cache.rows
            // 0.73.0：运行中服务端必 409（session is running; stop it first）。
            // 放在**强制刷新之后**判断：take 的是这次响应里的 running，而不是可能
            // 过期的旧缓存（否则回合刚结束时会把可回撤误报成运行中）。
            const cacheSid = rowsCache.sid
            const sameSession = !cacheSid || bareSessionId(cacheSid) === bareSessionId(rawSid)
            if (sameSession && rowsCache.running === true) {
              notifyDone(__t('slot.revertRunning'), 'warn')
              return undefined
            }
            // 0.9.1：seq 来自 node-key 精确查表，**不再**做文本前缀匹配验证
            // （旧的前缀包含匹配实测 4 条错 2 条 —— "继续" 命中 "继续，…"）。
            const seq = seqOfBlock(block)
            const row = seq === null ? null : rows && rows.find(r => r.seq === seq)
            if (!row) {
              ensureAssign(rawSid, { force: true })
              notifyDone(__t('errorPrefix') + __t('slot.revertUnmatched'), 'error')
              return undefined
            }
            btn.disabled = true
            return fetchWithTimeout('/api/message-ops/revert', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: rawSid, seq: row.seq }),
            }).then(async res => {
              const r = await readOpsJson(res)
              if (!r.ok) throw opsError(r.status, r.data)
              // 0.23.0（深挖）：先回填再报成功，回填失败要让用户知道。
              // 旧实现先 notifyDone(done.revert) 再 refillComposer 且丢弃返回值 →
              // 用户看到「已回滚」却拿到空输入框（0.14.0 踩过的同一类静默失败）。
              // 0.17.0（冲突 C2）：按钮路径原先漏了「立刻标遮蔽」，
              // 导致刷新窗口内重复点击会拿已遮蔽的 seq 去 POST → 409。
              markRowsShadowedFrom(row.seq, r.data && r.data.shadowedSeqs, 'revert')
              // 收尾单点在 afterWrite（emitChanged / safeOpenSession / 重算隐藏）。
              // 0.23.0：回填失败要让用户知道（旧实现报「已回滚」却给出空输入框）。
              const filled = refillComposer(rawSid, row.seq)
              // 0.48.3：回填成功就把焦点送回 composer。0.48.2 只修了选择器没接调用点，
              // 真机实测回滚后 1.5s 焦点仍在 BODY（详见 60-session 的
              // focusComposerAfterWrite 注释）。失败/未回填不抢焦点。
              if (filled) focusComposerAfterWrite(rawSid)
              afterWrite(rawSid, filled ? __t('done.revert') : __t('done.revertNoRefill'), filled ? undefined : 'warn')
            })
          })
          // 0.32.2：外层补 catch —— ensureAssign/fetchRows 的拒绝此前会逸出成
          // unhandled rejection，且按钮停在 disabled。
          .catch(reason => {
            // 0.73.0：服务端 409 的运行中文案本地化（缓存里的 running 可能已过期，
            // 这条分支是服务端兜底）。
            const status = reason && (reason.status || (reason.data && reason.data.status))
            const message = String((reason && (reason.message || (reason.data && reason.data.error))) || '')
            if (Number(status) === 409 && /running/i.test(message)) {
              notifyDone(__t('slot.revertRunning'), 'warn')
              return
            }
            notifyDone(timeoutText(reason, __t('errorPrefix')), 'error')
          })
          .finally(release)
      }
      /**
       * 0.20.0 铅笔编辑按钮：与回滚**同一动作行**，插在回滚与分叉之间。
       *
       * 语义 = 在这条消息行里就地展开编辑区（0.28.0 起，不再是浮动层）；
       * **点「保存并发送」那一刻**才写独立 edit marker 并重发。点按钮本身零写操作。
       *
       * 与 0.19.0 删掉的行内编辑的区别：那版只是把原文**回填 composer**
       * （`refillComposer`），跟回滚回填是同一件事，所以被判为重复入口而删除。
       * 这一版是独立编辑框 + 延迟回撤，是用户明确要求的产品行为。
       *
       * 图标取官方 `edit-outline` 几何（16 viewBox，填充几何 —— 与分叉图标同族写法）。
       */
      /**
       * 取得（必要时创建）本条消息的**插件动作行**，返回 `{ host, created }`。
       *
       * 审计 §3.2：`ensureBtn` / `ensureEditBtn` 原先是两段**逐字相同**的
       * 「查宿主动作行 → 查不到就建一个 `mopsUserActionsRow`」。
       * 合并成一个函数不是为了省 4 行，而是为了消灭一个真实风险：
       * 若宿主将来只提供 `TS9iAW_actions`、不再有 `xzv4MW_actions`，两个工厂会
       * **各自**建一行 → 同一条消息下出现**两个**插件动作行（回滚/铅笔分两排），
       * 这正是 0.16.0「撑裂行高」事故的同一类形态。
       *
       * 现在只有这一处会建行：先到先得，后来的复用同一个 host。
       */
      var ensureActionsHost = block => {
        // ① 宿主动作行（可见性跟随 hover 显隐，首选）
        let host = block.querySelector('[class*="' + HOST_CLS.actions + '"]')
        // ①b hash 漂移兜底：宿主换版本后 `HOST_CLS.actions` 会 0 命中（issue #10：
        //     0.2.2-rc.5 的动作行是 `1KfHza_actions`）。不兜底就只能退回 ② 的自建行 ——
        //     按钮还在，但不跟随官方 hover 显隐，行高也与官方行脱节。
        //     形状正则来自 `HOST_CLS.actionsShape`（单点定义，避免再散落一份 hash 知识）。
        if (!host && typeof block.querySelectorAll === 'function') {
          for (const el of block.querySelectorAll('[class*="_actions"]')) {
            if (isCredibleActionsRow(el, block)) {
              host = el
              break
            }
          }
        }
        if (host) return { host: host, created: false }
        // ② **我们上一轮建的兜底行**：必须一起查，否则第二个工厂查不到就再建一行
        //    （原实现正是这样：`ensureBtn` 建了一行、`ensureEditBtn` 又建一行 →
        //     同一条消息两排插件按钮，0.16.0「撑裂行高」事故的同一形态）。
        host = block.querySelector('[class*="mopsUserActionsRow"]')
        if (host) return { host: host, created: false }
        host = document.createElement('div')
        host.className = 'mopsUserActionsRow'
        block.appendChild(host)
        return { host: host, created: true }
      }

      var hasClassToken = (el, token) =>
        String((el && el.className) || '')
          .split(/\s+/)
          .includes(token)
      var insideNode = (el, root) => {
        let n = el
        while (n) {
          if (n === root) return true
          n = n.parentElement || n._parent || null
        }
        return false
      }
      /**
       * 0.80.6：官方槽可用且该动作行里有槽挂载点/槽按钮时，按钮由 React 管；
       * DOM 注入不得在官方行里再塞一份（否则 React 槽与 DOM 注入会各渲染一对）。
       * steering 行的 extraActions 为 null（无槽容器）→ 仍走 DOM fallback。
       */
      var slotOwnsHost = host => {
        if (__mopsUserActionsSlotAvailable !== true || !host || typeof host.querySelector !== 'function') return false
        if (host.querySelector('[data-mops-slot="1"]')) return true
        if (host.querySelector('[data-slot="' + USER_ACTIONS_SLOT + '"]')) return true
        return false
      }
      /**
       * 0.80.6：把已有按钮迁移/去重到官方动作行，并移除空的 `.mopsUserActionsRow`。
       * 场景：
       *   · 官方 Copy 行动作行晚于首次 scan 挂载：旧自建行里的按钮搬进官方行；
       *   · React 重渲染后同时出现槽按钮与旧 DOM 按钮：优先保留槽按钮，删重复；
       *   · 宿主替换动作行节点：新行没有按钮，由 ensureBtn/ensureEditBtn 重新创建。
       * 无官方行动作行时不做任何事（保留自建行 fallback）。
       */
      var reconcileUserActionHost = block => {
        if (!block || typeof block.querySelectorAll !== 'function') return
        let host = block.querySelector('[class*="' + HOST_CLS.actions + '"]')
        if (!host) {
          for (const el of block.querySelectorAll('[class*="_actions"]')) {
            if (isCredibleActionsRow(el, block)) {
              host = el
              break
            }
          }
        }
        if (!host) return
        const collect = cls => Array.from(block.querySelectorAll('.' + cls))
        const pick = (all, hostEl) => {
          const inHost = all.filter(el => insideNode(el, hostEl))
          const slot = inHost.find(el => el.getAttribute && el.getAttribute('data-mops-slot') === '1')
          if (slot) return slot
          if (inHost.length > 0) return inHost[0]
          return all[0] || null
        }
        const allReverts = collect('mopsUserRevert')
        const allEdits = collect('mopsUserEdit')
        const revert = pick(allReverts, host)
        const edit = pick(allEdits, host)
        if (revert && !insideNode(revert, host)) host.appendChild(revert)
        if (edit && !insideNode(edit, host)) host.appendChild(edit)
        if (revert && edit) {
          const pr = revert.parentElement || revert._parent
          const pe = edit.parentElement || edit._parent
          if (pr && pr === pe && pr.insertBefore && typeof pr.children !== 'undefined') {
            const atR = Array.prototype.indexOf.call(pr.children, revert)
            const atE = Array.prototype.indexOf.call(pr.children, edit)
            if (atR > atE) pr.insertBefore(revert, edit)
          }
        }
        for (const el of allReverts) {
          if (el !== revert && typeof el.remove === 'function') el.remove()
        }
        for (const el of allEdits) {
          if (el !== edit && typeof el.remove === 'function') el.remove()
        }
        for (const el of block.querySelectorAll('[class*="mopsUserActionsRow"]')) {
          if (el === host || hasClassToken(el, 'mopsPendingActionsRow') || insideNode(el, host)) continue
          if (typeof el.remove === 'function') el.remove()
        }
      }

      // ═══ 0.79.0 · pending steering 气泡撤回入口 ═══════════════════════════════
      // 官方 QueueDock 只给 next-turn 队列项提供删除按钮；next-step 的 pending
      // steering 气泡由 `PendingSteeringBubble` 渲染，只有 Copy，没有撤回入口。
      // 这里在气泡的宿主动作行追加「撤回」按钮，点击走官方 session/state +
      // session/updateQueue（对应宿主 agent.inbox.remove），不改官方文件。
      var pendingSteeringRowsOf = root => {
        var out = []
        try {
          var found = (root || document).querySelectorAll('[data-pending-steering]')
          for (var i = 0; i < found.length; i++) {
            var row = found[i]
            if (row.hasAttribute && row.hasAttribute('data-submission-echo')) continue
            out.push(row)
          }
        } catch {
          /* noop */
        }
        return out
      }
      var pendingBubbleText = row => {
        if (!row || typeof row.querySelector !== 'function') return ''
        var node = null
        try {
          node = row.querySelector('[data-message-bubble]') || row.querySelector('[class*="_bubble"]')
        } catch {
          node = null
        }
        var raw = node ? node.textContent : row.textContent
        return String(raw == null ? '' : raw)
      }
      var normPendingText = text => String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
      var pendingQueueTextOf = item => {
        var content = item && item.content
        if (!Array.isArray(content)) return ''
        var parts = []
        for (var i = 0; i < content.length; i++) {
          var b = content[i]
          if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
        }
        return parts.join('')
      }
      var pendingRpcIdOf = () => {
        try {
          if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
        } catch {
          /* fallthrough */
        }
        return 'mops-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
      }
      var pendingRpcError = (message, status, code) => {
        var err = new Error(message || 'rpc failed')
        if (Number.isFinite(status)) err.status = status
        if (code) err.code = code
        return err
      }
      /** 官方 gateway RPC：POST /api/<method>，body = client-request。 */
      var officialRpc = (method, request) =>
        fetchWithTimeout(
          '/api/' + method,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              type: 'client-request',
              rpcId: pendingRpcIdOf(),
              method: method,
              payload: { args: { request: request } },
            }),
          },
          15000,
        ).then(res =>
          Promise.resolve()
            .then(() => res.json())
            .catch(() => null)
            .then(data => ({ status: Number(res.status) || 0, httpOk: res.ok === true, body: data })),
        )
      var ensurePendingActionsHost = row => {
        var host = null
        try {
          var actions = row.querySelectorAll('[class*="_actions"]')
          for (var i = 0; i < actions.length; i++) {
            if (isCredibleActionsRow(actions[i], row)) {
              host = actions[i]
              break
            }
          }
        } catch {
          host = null
        }
        if (host) return host
        try {
          host = row.querySelector('[class*="mopsPendingActionsRow"]')
        } catch {
          host = null
        }
        if (host) return host
        host = document.createElement('div')
        host.className = 'mopsUserActionsRow mopsPendingActionsRow'
        row.appendChild(host)
        return host
      }
      /** 清掉旧版本误注入到 pending 气泡上的回滚/编辑按钮（HMR 后无需刷新页面）。 */
      var cleanPendingRow = row => {
        try {
          var old = row.querySelectorAll('.mopsUserRevert')
          for (var i = 0; i < old.length; i++) old[i].remove()
          var oldEdit = row.querySelectorAll('.mopsUserEdit')
          for (var j = 0; j < oldEdit.length; j++) oldEdit[j].remove()
          var seqs = row.querySelectorAll('[data-mops-seq]')
          for (var k = 0; k < seqs.length; k++) seqs[k].removeAttribute('data-mops-seq')
          var unmatched = row.querySelectorAll('[data-mops-unmatched]')
          for (var m = 0; m < unmatched.length; m++) unmatched[m].removeAttribute('data-mops-unmatched')
          if (row.hasAttribute('data-mops-seq')) row.removeAttribute('data-mops-seq')
          if (row.hasAttribute('data-mops-unmatched')) row.removeAttribute('data-mops-unmatched')
        } catch {
          /* noop */
        }
      }
      var ensurePendingWithdrawBtn = row => {
        // 0.79.1：本地提交回显（data-submission-echo）不在 Host 队列里，不能撤回；
        // 悬停路径与 scan 路径都必须跳过它。
        if (!row || (row.hasAttribute && row.hasAttribute('data-submission-echo'))) return null
        var existing = row.querySelector('.mopsPendingWithdraw')
        if (existing) {
          if (existing.getAttribute('data-mops-pending-busy') !== '1') {
            var hint = __t('pending.withdrawHint')
            if (existing.title !== hint) existing.title = hint
            var label = __t('pending.withdraw')
            if (existing.getAttribute('aria-label') !== label) existing.setAttribute('aria-label', label)
          }
          return existing
        }
        cleanPendingRow(row)
        var host = ensurePendingActionsHost(row)
        var btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'mopsPendingWithdraw'
        btn.title = __t('pending.withdrawHint')
        btn.setAttribute('aria-label', __t('pending.withdraw'))
        btn.innerHTML =
          '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" stroke="currentColor" stroke-width="1.2"/><path d="M2.2 2.8v3h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        btn.addEventListener('click', e => {
          if (e && typeof e.preventDefault === 'function') e.preventDefault()
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
          if (btn.disabled) return
          runPendingWithdraw(btn, row)
        })
        host.appendChild(btn)
        return btn
      }
      var runPendingWithdraw = (btn, row) => {
        // 0.79.1：优先取气泡所在的会话容器（多面板/切换瞬间 dock 缓存可能还是上一个会话）。
        var rawSid = pendingSessionIdOf(row)
        if (!rawSid) {
          notifyDone(__t('pending.failedUnavailable'), 'error')
          return
        }
        if (btn.getAttribute('data-mops-pending-busy') === '1') return
        btn.disabled = true
        btn.setAttribute('data-mops-pending-busy', '1')
        btn.setAttribute('aria-busy', 'true')
        btn.title = __t('pending.withdrawing')
        var release = () => {
          if (btn && typeof btn.removeAttribute === 'function') {
            btn.removeAttribute('data-mops-pending-busy')
            btn.removeAttribute('aria-busy')
          }
          if (btn) {
            btn.disabled = false
            btn.title = __t('pending.withdrawHint')
          }
        }
        var wanted = normPendingText(pendingBubbleText(row))
        Promise.resolve()
          .then(() => officialRpc('session/state', { sessionId: rawSid }))
          .then(out => {
            if (!out.httpOk || !out.body || out.body.type !== 'server-response') {
              throw pendingRpcError('session/state failed (HTTP ' + out.status + ')', out.status)
            }
            var result = out.body.result
            if (!result || result.ok !== true) {
              var err = (result && result.error) || {}
              throw pendingRpcError(err.message || err.code || 'session/state failed', out.status, err.code)
            }
            var value = result.value || {}
            var queue = Array.isArray(value.queue) ? value.queue : []
            var steering = []
            for (var i = 0; i < queue.length; i++) {
              var item = queue[i]
              if (item && item.placement === 'steering' && typeof item.id === 'string' && item.id !== '') steering.push(item)
            }
            if (steering.length === 0) {
              notifyDone(__t('pending.gone'), 'warn')
              return undefined
            }
            var textMatches = []
            for (var j = 0; j < steering.length; j++) {
              if (normPendingText(pendingQueueTextOf(steering[j])) === wanted) textMatches.push(steering[j])
            }
            var target = null
            if (textMatches.length === 1) target = textMatches[0]
            else if (textMatches.length > 1) {
              var sameTextRows = pendingSteeringRowsOf(document).filter(r => normPendingText(pendingBubbleText(r)) === wanted)
              var textIndex = sameTextRows.indexOf(row)
              if (textIndex >= 0 && textIndex < textMatches.length) target = textMatches[textIndex]
            } else {
              var rows = pendingSteeringRowsOf(document)
              if (rows.length === steering.length) {
                var index = rows.indexOf(row)
                if (index >= 0) target = steering[index]
              }
            }
            if (!target) {
              notifyDone(__t('pending.unmatched'), 'warn')
              return undefined
            }
            return officialRpc('session/updateQueue', {
              sessionId: rawSid,
              itemId: target.id,
              action: { kind: 'remove' },
            }).then(res => {
              if (!res.httpOk || !res.body || res.body.type !== 'server-response') {
                throw pendingRpcError('session/updateQueue failed (HTTP ' + res.status + ')', res.status)
              }
              var upd = res.body.result
              if (!upd || upd.ok !== true) {
                var uerr = (upd && upd.error) || {}
                if (uerr.code === 'session/queue-item-not-found') {
                  notifyDone(__t('pending.gone'), 'warn')
                  return
                }
                throw pendingRpcError(uerr.message || uerr.code || 'session/updateQueue failed', res.status, uerr.code)
              }
              notifyDone(__t('pending.done'))
            })
          })
          .catch(reason => {
            var code = reason && reason.code
            if (code === 'session/queue-item-not-found') {
              notifyDone(__t('pending.gone'), 'warn')
              return
            }
            if (code === 'session/not-found') {
              notifyDone(__t('pending.unmatched'), 'warn')
              return
            }
            notifyDone(errText(reason, __t('pending.failed')), 'error')
          })
          .finally(release)
      }
      var scanPendingSteering = () => {
        try {
          var rows = pendingSteeringRowsOf(document)
          for (var i = 0; i < rows.length; i++) ensurePendingWithdrawBtn(rows[i])
        } catch {
          /* noop */
        }
      }
      var pendingSessionIdOf = row => {
        try {
          var host = row && typeof row.closest === 'function' ? row.closest('[data-conversation-session]') : null
          var sid = host && typeof host.getAttribute === 'function' ? host.getAttribute('data-conversation-session') : ''
          if (sid) return sid
        } catch {
          /* noop */
        }
        return currentConversationSessionId()
      }
      /** 0.79.0：当前会话 id：dock 渲染时写的 `__currentSessionId` 优先，其次宿主会话容器属性。 */
      var currentConversationSessionId = () => {
        if (__currentSessionId) return __currentSessionId
        try {
          var host = document.querySelector('[data-conversation-session]')
          var sid = host && typeof host.getAttribute === 'function' ? host.getAttribute('data-conversation-session') : ''
          if (sid) return sid
        } catch {
          /* noop */
        }
        return ''
      }

      var ensureEditBtn = block => {
        const { host } = ensureActionsHost(block)
        const existing = host.querySelector('.mopsUserEdit')
        if (existing) {
          syncEnabled(block, existing)
          return existing
        }
        if (slotOwnsHost(host)) return null
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'mopsUserEdit'
        btn.setAttribute('data-mops-dom', '1')
        btn.title = __t('slot.editHint')
        btn.setAttribute('aria-label', __t('slot.edit'))
        // 铅笔：官方 edit-outline 的几何（与分支图标同为 fill 几何，不用 stroke）
        btn.innerHTML =
          '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="none">' +
          '<path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M11.9 1.4a1.6 1.6 0 0 1 2.3 0l.4.4a1.6 1.6 0 0 1 0 2.3l-1 1-2.7-2.7 1-1ZM9.8 3.5l2.7 2.7-6.9 6.9a1 1 0 0 1-.4.2l-2.6.7a.5.5 0 0 1-.6-.6l.7-2.6a1 1 0 0 1 .2-.4l6.9-6.9Z"/>' +
          '</svg>'
        btn.addEventListener('click', e => {
          e.preventDefault()
          e.stopPropagation()
          if (btn.disabled) return
          runUserEdit(btn, block)
        })
        host.appendChild(btn)
        syncEnabled(block, btn)
        return btn
      }

      /**
       * 0.20.0 行内编辑入口：解析 seq → 在消息行里就地展开编辑区（0.28.0 起不再用浮层）。
       *
       * 这一步**纯读**：`ensureAssign` / `fetchRows` 只读 `/api/message-ops/messages`，
       * 不发任何写请求、不改草稿。真正的写操作全在 `sendEditAndResend` 里，
       * 由用户在编辑框里点「保存并发送」才触发。
       */
      var runUserEdit = (btn, block, sidOverride) => {
        const sid = sidOverride || __currentSessionId || currentConversationSessionId()
        if (!sid) return
        // 0.80.2（P1-3）：保存中的编辑器不得被切换/收起（它还有在途发送）。
        if (inlineEdit && typeof inlineEdit.isSaving === 'function' && inlineEdit.isSaving() === true) return
        // 同一条再点铅笔 = 立即收起（0.28.1：同步判断，不等 /messages 往返；
        // 等待期也不再把按钮 disabled —— disabled 会丢键盘焦点）。
        if (inlineEdit && inlineEdit.block === block) {
          closeInlineEdit()
          return
        }
        // 0.80.2（P2-1）：同步置 busy，scan 的 syncEnabled 不会在加载窗口重新启用按钮。
        if (btn && typeof btn.setAttribute === 'function') btn.setAttribute('data-mops-busy', '1')
        btn.disabled = true
        Promise.resolve()
          .then(() => ensureAssign(sid, { force: true }))
          // ensureAssign 内部已经走 fetchRows(force)；只有彻底取不到时才补一次兜底，
          // 避免一次点击发出第二次 /messages（since 游标已被第一次更新 → 重复请求）。
          .then(cache => cache || fetchRows(sid, { force: true }))
          .then(cache => {
            const rows = cache && cache.rows
            const seq = seqOfBlock(block)
            const row = seq === null ? null : rows && rows.find(r => r.seq === seq)
            if (!row) {
              notifyDone(__t('errorPrefix') + __t('slot.editUnmatched'), 'error')
              return
            }
            if (!Number.isSafeInteger(seq) || seq < 0) {
              notifyDone(__t('slot.editUnmatched'), 'warn')
              return
            }
            // 0.28.0：就地编辑 —— 不再派发事件/浮层，直接在这条消息行里挂编辑器。
            // row.fullText 是 /messages 给出的全文（user 行本就是 messageTextFull），
            // 不用 snippet、也不用再打一次 /text。
            openInlineEdit(btn, block, row, sid)
          })
          .catch(reason => {
            notifyDone(errText(reason, __t('errorPrefix')), 'error')
          })
          .finally(() => {
            // 0.26.0/0.73.0：收尾交给 syncEnabled（按 busy 与配对状态决定可用性）。
            // 0.73.0 起未配对不再置灰：点击会先强制增量刷新再取 seq。
            if (btn && btn.removeAttribute) btn.removeAttribute('data-mops-busy')
            syncEnabled(block, btn)
          })
      }

      // 三个按钮的顺序由 DOM 顺序决定：回滚在前（破坏性更高），编辑居中，分叉最后（非破坏）。
      var ensureBtn = block => {
        // 官方动作行（含 Copy）：把按钮放到这一行里，与 Copy 同级
        const { host } = ensureActionsHost(block)
        let btn = host.querySelector('.mopsUserRevert')
        if (btn) {
          syncEnabled(block, btn)
          return btn
        }
        if (slotOwnsHost(host)) return null
        btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'mopsUserRevert'
        btn.setAttribute('data-mops-dom', '1')
        // 0.21.0：行内回滚按钮不经过面板确认框，隐私告知必须挂在这里（hover 可见）
        btn.title = __t('slot.revertPrivacyHint')
        btn.setAttribute('aria-label', __t('slot.revert'))
        btn.innerHTML =
          '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" stroke="currentColor" stroke-width="1.2"/><path d="M2.2 2.8v3h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        btn.addEventListener('click', e => {
          e.preventDefault()
          e.stopPropagation()
          if (btn.disabled) return
          runUserRevert(btn, block)
        })
        host.appendChild(btn)
        // 0.30.1：这组插件按钮的第一颗打标记 —— CSS 用 [data-mops-first] 画分隔线，
        // 旧选择器 :first-of-type 永远命中宿主的「时间文本」而不是我们的按钮（实测 0 命中）。
        if (!host.querySelector('[data-mops-first="1"]')) btn.setAttribute('data-mops-first', '1')
        // 0.9.7（P2-1）：新按钮按块的**当前**打标状态立刻同步一次。
        // 门控之后 assignSeqs 可能被跳过（签名未变），靠这里保证「宿主重建了
        // 动作行 → 按钮重新挂上」这种情况仍然是 disabled/title 正确的。
        syncEnabled(block, btn)
        return btn
      }

      /**
       * 0.52.0：把注入过的动作按钮从宿主行里摘掉（尾窗只读模式用）。
       * 只摘**我们自己**加的节点（`.mopsUserRevert` / `.mopsUserEdit` / `.mopsIeWrap`），
       * 宿主自己的复制/点赞按钮原样保留。
       */
      var removeUserActions = root => {
        try {
          const doc = root || document
          const nodes = doc.querySelectorAll('.mopsUserRevert, .mopsUserEdit, .mopsIeWrap')
          for (const node of nodes) {
            // 0.80.7：槽按钮归 React 所有（data-mops-slot=1）。直接摘除会让 React 树
            // 持有已脱落节点（后续重渲染/卸载可能抛 NotFoundError），改由槽组件
            // 根据受限状态返回 null 与 syncEnabled 的 hidden 分支禁用。
            if (node.getAttribute && node.getAttribute('data-mops-slot') === '1') continue
            node.remove()
          }
        } catch {
          /* 摘除失败不影响会话 */
        }
      }
      var ensureUserActions = block => {
        if (block && typeof block.hasAttribute === 'function' && block.hasAttribute('hidden')) return
        // 0.20.0：铅笔回归，但语义变了 —— 独立编辑框 + 点「保存并发送」才写独立 edit marker，
        // 不再是 0.18.0 那种「只回填 composer」的伪编辑。
        // 0.23.0：行内 fork 按钮已删 —— dsh 官方在 AI 回合尾部已有
        // sessions.fork（conversation.chat.assistant-actions / TurnTailNodeView）。
        // 分叉能力统一由官方按钮 + 面板 branch（同样走官方 sessions.fork）承担。
        reconcileUserActionHost(block)
        const first = ensureBtn(block)
        ensureEditBtn(block)
        // 宿主重建动作行后旧按钮可能被替换：保证标记只落在第一颗上
        if (first && !first.hasAttribute('data-mops-first')) {
          const rows = actionsRowsIn(block)
          let marked = null
          for (const row of rows) {
            marked = row.querySelector('[data-mops-first="1"]')
            if (marked) break
          }
          if (!marked) first.setAttribute('data-mops-first', '1')
        }
        syncBlockButtons(block)
      }
      // 0.9.7（P0-2 读合并）/ 0.25.0（手感）：写操作后的兜底刷新 = **一次**真网络请求。
      //
      // 历史：写操作后曾排 150/700/1600ms 三连调用，指望「DOM 重建在不同时刻完成，
      // 多打几档总能补上」。而本函数自身有防抖（窗口内重复调用只留最后一次），
      // 三连实际只跑一发 —— 但落点固定在 1500ms 后，用户点完回撤要**白等 1.6 秒**
      // 才看到灰。0.25.0 改成：调用方写后**立即**调一次（本函数立刻按防抖排程），
      // 防抖窗口 1500ms → **300ms**（尾随），既够宿主完成 openSession 的 DOM 重挂，
      // 又不让用户干等。
      // 🔴 红线：这一档是「视图重建后重算隐藏」的兜底，绝不能砍成 0 —— 300ms 是
      // 「一帧/两帧 + 一次重挂预算」，宁可多 300ms 也不许没有。
      // 调用当下立刻 rowsCache.at = 0 —— 紧随其后的 scan 因此能用
      // 共享窗口里的新鲜载荷先把隐藏刷对，不必等兜底那一发。
      var refreshTimer = null
      var refreshDeadline = 0
      // 卸载代次：dispose（HMR 换新模块）后旧实例的尾随刷新必须作废，
      // 否则旧闭包会把旧会话的 idx 刷到新 DOM 上。放在本片段内声明，
      // 使按片段抽取执行的测试（perf-handfeel 1c/1d）也能拿到它。
      var refreshEpoch = 0
      var refreshSurface = sid => {
        const id = sid || __currentSessionId
        if (!id) return
        if (rowsCache) rowsCache.at = 0 // 强制重取权威数据
        const now = Date.now()
        const epoch = refreshEpoch
        if (!refreshTimer) refreshDeadline = now + 300
        clearTimeout(refreshTimer)
        refreshTimer = setTimeout(
          () => {
            refreshTimer = null
            try {
              if (epoch !== refreshEpoch) return
              // 会话已切走就别把旧会话的 idx 刷到新会话的 DOM 上
              if (bareSessionId(__currentSessionId) !== bareSessionId(id)) return
              // 0.59.0：**不再自建全量 GET**。
              //  ① 优先复用 00-core 里「同一次变更之后」已经拉到的全量视图行表
              //     （跨标签页时来自贴条的广播刷新，本地写后来自贴条的 CHANGED
              //     刷新）→ 零请求；
              //  ② 没有覆盖本次变更的快照才走 `loadPanelMessages(id,'full')`：
              //     有游标时带 `since`（服务端前缀未变就是小增量），`cursor:null`
              //     （只读尾窗）或前缀变化时才是一次全量。
              const cached = peekPanelMessages(id, 'full')
              if (cached && cached.at >= __surfaceChangeAt) {
                const idx = adoptSurfaceRows(id, { ...cached, stage: (cached && cached.stage) || null })
                applySurfaceVisibility(document, idx)
                // 广播刷新只更新行表与藏行；按钮打标、就地编辑区的结算都要等 scan。
                // 不在这里补一拍，被回滚的目标会留下一个藏在 `hidden` 块里的编辑器：
                // 用户看不到它，改动也不会落草稿，直到下一次滚动/hover 才结算。
                scan()
                return
              }
              loadPanelMessages(id, 'full')
                .then(result => {
                  if (epoch !== refreshEpoch) return
                  // 0.80.16：作废响应（stale:true）不得 adopt 旧行表或重算隐藏。
                  if (result && result.stale === true) return
                  const { data, rows } = result
                  const idx = adoptSurfaceRows(id, {
                    rows,
                    stage: data && data.stage,
                    turnEndSeq: data && data.turnEndSeq,
                    running: data && data.running,
                    partial: data && data.partial,
                    partialReason: data && data.partialReason,
                    partialFromSeq: data && data.partialFromSeq,
                  })
                  applySurfaceVisibility(document, idx)
                  // 跨标签页写后回调里 onChanged() 已摘掉 data-mops-seq，且
                  // applySurfaceVisibility 只改 hidden 属性（不在 MutationObserver
                  // 的 attributeFilter 里）—— 不主动 scan 就没人重新打标，也没人
                  // 结算就地编辑器。
                  scan()
                })
                .catch(() => {})
            } catch {
              /* noop */
            }
          },
          Math.max(0, refreshDeadline - now),
        )
      }
      __refreshSurface = refreshSurface
      var scan = () => {
        try {
          if (disposed) return
          const sid = __currentSessionId
          if (!sid) return
          refreshSlotBlocked()
          // 0.52.0：尾窗只读会话不注入任何动作按钮（写操作会被服务端 413 拒绝）。
          if (rowsCache && rowsCache.partial && bareSessionId(rowsCache.sid) === bareSessionId(sid)) {
            removeUserActions(document)
            // 0.79.0：只读尾窗会话仍可撤回 pending steering（宿主 updateQueue 不写会话日志）。
            scanPendingSteering()
            return
          }
          const blocks = userAnchors()
          for (const b of blocks) {
            ensureUserActions(b)
            // 0.25.0：running 变了要立刻同步按钮 title（否则要等 8s 缓存过期）。
            // 用缓存值，零额外请求。
            syncBlockButtons(b)
          }
          // 0.79.0：pending steering 气泡（next-step 队列）走 updateQueue 撤回，与已落盘消息分开处理。
          scanPendingSteering()
          // 0.28.0：宿主重建消息块后把就地编辑区挂回去（文本随元素保留）。
          rehydrateInlineEdit()
          // 运行态随宿主刷新（编辑器开着时会话开始/停止运行）
          paintInlineEdit()
          // 0.80.2：重试 UI 按当前会话同步（切会话后不把旧会话的重试条留在屏上）
          syncEditRetryUi()
          // 0.9.1：**始终**刷新（原先只在按钮未打标时刷）——
          // 打标后 transcript 再变化（openSession 重建 / 分页 / restore 重放）
          // 就再也不会重算隐藏，导致「界面停在旧状态，必须重载页面才对」。
          ensureAssign(sid)
        } catch {
          /* 注入失败不影响会话 */
        }
      }
      var slotRequestScan = () => {
        if (!disposed) scan()
      }
      var slotRunRevert = (btn, block, sid) => runUserRevert(btn, block, sid)
      var slotRunEdit = (btn, block, sid) => runUserEdit(btn, block, sid)
      __mopsRequestScan = slotRequestScan
      __mopsSlotRunRevert = slotRunRevert
      __mopsSlotRunEdit = slotRunEdit
      disposers.push(() => {
        if (__mopsRequestScan === slotRequestScan) __mopsRequestScan = null
        if (__mopsSlotRunRevert === slotRunRevert) __mopsSlotRunRevert = null
        if (__mopsSlotRunEdit === slotRunEdit) __mopsSlotRunEdit = null
      })
      // 触发：hover / 滚动 / DOM 变化 / 变更事件
      var onMouseover = e => {
        try {
          if (disposed) return
          if (!e || !e.target || !e.target.closest) return
          // 0.79.0：pending steering 气泡的撤回入口（宿主可能只重渲染气泡本身，
          // 不重走 scan）；与用户动作按钮共用同一个 mouseover 监听，避免重复挂监听。
          var pendingRow = e.target.closest('[data-pending-steering]')
          if (pendingRow) {
            if (!(pendingRow.hasAttribute && pendingRow.hasAttribute('data-submission-echo'))) {
              ensurePendingWithdrawBtn(pendingRow)
            }
            return
          }
          if (!__currentSessionId) return
          // 0.48.2：不再把 `Sixlwa_userRow` 这个**全 hash** 写进选择器（宿主换构建即失配）。
          // 稳定属性 user/steering 在前，`_userRow` 后缀只当 hash-immune 候选；
          // 候选是否真是用户消息由 userAnchorOf 的 flow-kind 判据决定。
          const hit = e.target.closest(
            '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [class*="_userRow"]',
          )
          if (!hit) return
          const block = userAnchorOf(hit)
          if (!block) return
          ensureUserActions(block)
          if (!block.hasAttribute('data-mops-seq')) ensureAssign(__currentSessionId)
        } catch {
          /* noop */
        }
      }
      document.addEventListener('mouseover', onMouseover, { passive: true })
      disposers.push(() => document.removeEventListener('mouseover', onMouseover))
      // 0.25.0（手感）：滚动走 rAF 合并。
      //
      // 改前：`scroll` 上一次事件跑一次 `scan()`，而 scan 每次要做 **3 次全文档
      // querySelectorAll**（userAnchors / data-chat-node-key / 块内动作行）。
      // 滚动是每帧多次派发的高频事件 —— 长会话里肉眼可见地发涩。
      // 改后：一帧内不管派发多少次，只跑一次 scan（rAF 合并，天然对齐宿主渲染节奏）。
      // 不改成 MO 的 scheduleScan()（200ms 尾随）：那是为「宿主重建块」服务的防抖，
      // 拿它接滚动会让藏行/打标慢半拍，手感更差。
      var rafPending = false
      var rafHandle = null
      var onScroll = () => {
        if (disposed || rafPending) return
        rafPending = true
        var run = () => {
          rafHandle = null
          rafPending = false
          if (disposed) return
          scan()
        }
        // 老宿主/测试环境没有 rAF 时退回宏任务，语义仍是「合并到下一拍」
        try {
          if (typeof window.requestAnimationFrame === 'function') {
            rafHandle = { kind: 'raf', id: window.requestAnimationFrame(run) }
          } else {
            rafHandle = { kind: 'timeout', id: setTimeout(run, 16) }
          }
        } catch {
          rafHandle = null
          rafPending = false
          scan()
        }
      }
      window.addEventListener('scroll', onScroll, { passive: true })
      disposers.push(() => window.removeEventListener('scroll', onScroll))
      try {
        // 0.9.7（P1-2）回调过滤 + maxWait。
        // ① 过滤：整个 document.body 的 childList 海量 mutation（流式文本、
        //    chunk 重排）里，绝大多数与「打标 / 藏行」无关。只认本插件真正
        //    关心的四类节点。🔴 判据宁可**漏判放行**（多扫一次 ~0.4ms）也不可
        //    误杀 —— 漏了就是「遮蔽行不更新」。新增子树可能是祖先容器，
        //    matches() 与 querySelector() 两者都试；过滤自身抛错一律放行。
        // ② 防抖 trailing 200ms + maxWait 1000ms：纯 trailing 在连续 mutation
        //    下会**无限推迟**，流式输出时新挂载的遮蔽行会长时间保持可见 ——
        //    这是正确性问题，不只是性能。
        // ③ attributeFilter 只盯 data-chat-node-key：本插件不写该属性（写的是
        //    data-mops-seq / hidden），所以不会被自己触发成环。
        // ④ `data-chat-flow-kind` / `class*` 只认 **added/removed 节点**（attributeFilter
        //    不含 className 与 flow-kind，见下方 observe 选项）；hash 单点见 HOST_CLS。
        var MO_SEL =
          '[data-chat-node-key],[data-chat-flow-kind="user"],[class*="' + HOST_CLS.actions + '"],[class*="_actions"],[class*="_userRow"],[data-turn-tail],[data-pending-steering]'
        var scanPendingSince = 0
        var scheduleScan = () => {
          var now = Date.now()
          if (!scan._t) {
            scanPendingSince = now
          } else if (now - scanPendingSince >= 1000) {
            clearTimeout(scan._t)
            scan._t = null
            scanPendingSince = 0
            scan()
            return
          }
          clearTimeout(scan._t)
          scan._t = setTimeout(() => {
            scan._t = null
            scanPendingSince = 0
            scan()
          }, 200)
        }
        var mo = new MutationObserver(records => {
          try {
            for (var i = 0; i < records.length; i++) {
              var rec = records[i]
              if (rec.type === 'attributes') {
                var tgt = rec.target
                if (tgt && tgt.nodeType === 1 && typeof tgt.matches === 'function' && tgt.matches(MO_SEL)) {
                  scheduleScan()
                  return
                }
                continue
              }
              var added = rec.addedNodes
              for (var j = 0; j < added.length; j++) {
                var n = added[j]
                if (!n || n.nodeType !== 1) continue
                if (
                  (typeof n.matches === 'function' && n.matches(MO_SEL)) ||
                  (typeof n.querySelector === 'function' && n.querySelector(MO_SEL))
                ) {
                  scheduleScan()
                  return
                }
              }
            }
          } catch {
            scheduleScan()
          }
        })
        mo.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-chat-node-key'],
        })
        disposers.push(() => mo.disconnect())
      } catch {
        /* noop */
      }
      var onChanged = event => {
        try {
          document.querySelectorAll('[data-mops-seq]').forEach(b => b.removeAttribute('data-mops-seq'))
        } catch {
          /* noop */
        }
        try {
          var detail = event && event.detail
          if (
            detail &&
            detail.kind === 'session-delete' &&
            detail.sessionId &&
            typeof dropStagedDraftsForSession === 'function'
          ) {
            dropStagedDraftsForSession(detail.sessionId)
          }
        } catch {
          /* 草稿追踪清理失败不影响视图刷新 */
        }
      }
      window.addEventListener(CHANGED_EVENT, onChanged)
      disposers.push(() => window.removeEventListener(CHANGED_EVENT, onChanged))
      // 0.80.2：会话切换事件 → 重试 UI 立即同步（不依赖下一次 scan 的时机）。
      var onSessionChangedForRetry = () => {
        try {
          syncEditRetryUi()
          refreshSlotBlocked()
        } catch {
          /* noop */
        }
      }
      window.addEventListener(SESSION_EVENT, onSessionChangedForRetry)
      disposers.push(() => window.removeEventListener(SESSION_EVENT, onSessionChangedForRetry))
      // HMR/卸载清理独立重试 UI 与待重试状态（不泄漏 DOM/状态）。
      disposers.push(() => disposeEditRetryUi())
      // 0.59.0：其它标签页/窗口写盘成功 → 摘掉本页已打的 seq 标并重算遮蔽
      //（`__refreshSurface` 自带 300ms 尾随 + 读合并，与 dock 的同一发请求共享 memo，
      // 不额外打网络）。广播带了会话维度且不是当前会话时不动 —— 否则会把旧会话的
      // idx 刷到新会话 DOM 上（与 ensureAssign 的同款红线）。
      var offXtab = subscribeXtabChanges(change => {
        var ids = typeof xtabChangeIds === 'function' ? xtabChangeIds(change) : []
        if (ids.length > 0 && __currentSessionId && !ids.some(id => id === bareSessionId(__currentSessionId))) return
        try {
          if (typeof xtabChangeHasKind === 'function' && xtabChangeHasKind(change, 'session-delete') && typeof dropStagedDraftsForSession === 'function') {
            for (var deletedId of ids) dropStagedDraftsForSession(deletedId)
          }
        } catch {
          /* noop */
        }
        onChanged()
        // 0.59.0：记下「这次变更的触发时刻」——__refreshSurface 只复用**这之后**
        // 拉到的全量视图行表（贴条的广播刷新会先落缓存），避免拿旧快照刷 DOM。
        __surfaceChangeAt = Date.now()
        if (__refreshSurface) __refreshSurface()
      })
      disposers.push(() => {
        if (offXtab) offXtab()
      })
      // 卸载时清掉在途定时器：rAF 合并的滚动、300ms 兜底刷新、200ms 扫描防抖。
      // 不清的话旧闭包会在卸载后再跑一次 scan，拿旧 sid 给新会话的 DOM 打标。
      disposers.push(() => {
        if (rafHandle) {
          try {
            if (rafHandle.kind === 'raf') {
              if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafHandle.id)
            } else {
              clearTimeout(rafHandle.id)
            }
          } catch {
            /* 取消失败时 run 内的 disposed 守卫仍会阻止 scan */
          }
          rafHandle = null
        }
        rafPending = false
        refreshEpoch += 1
        if (refreshTimer) clearTimeout(refreshTimer)
        refreshTimer = null
        if (scan && scan._t) clearTimeout(scan._t)
        if (scan) scan._t = null
      })
      disposers.push(() => {
        if (__refreshSurface === refreshSurface) __refreshSurface = null
        if (__peekRowsCache === peekRowsCache) __peekRowsCache = null
      })
      // 0.80.21：卸载/HMR 时摘除**本模块自建**的 DOM 节点（按钮、pending 撤回、
      // 就地编辑区）。旧实现只卸监听器，宿主保留同一消息块时旧按钮仍留在 DOM 里，
      // 其 click 闭包指向已 dispose 的旧模块（旧 __currentSessionId / 旧行缓存）；
      // 新模块的 ensureBtn 又会复用这些旧节点 → 点击仍走旧闭包（跨会话写错 targets）。
      // React 槽按钮（data-mops-slot=1）归宿主 React 树所有，不能直接摘。
      disposers.push(() => {
        try {
          // 保留用户已改但未发送的文本（与 rehydrateInlineEdit 切会话同口径）：
          // HMR/卸载不能静默吞掉正在编辑的内容。
          if (
            typeof inlineEdit !== 'undefined' &&
            inlineEdit &&
            inlineEdit.ta &&
            typeof inlineEdit.ta.value === 'string' &&
            inlineEdit.ta.value !== inlineEdit.original &&
            typeof stageDraft === 'function'
          ) {
            stageDraft(inlineEdit.rawSid, inlineEdit.ta.value)
          }
        } catch {
          /* 草稿回写失败不阻断关闭 */
        }
        try {
          if (typeof closeInlineEdit === 'function') closeInlineEdit('detach')
        } catch {
          /* 编辑器已关闭/抽取执行环境无此函数 */
        }
        try {
          const nodes = document.querySelectorAll(
            '.mopsUserRevert, .mopsUserEdit, .mopsPendingWithdraw, .mopsIeWrap',
          )
          for (const node of nodes) {
            if (node.getAttribute && node.getAttribute('data-mops-slot') === '1') continue
            try {
              node.remove()
            } catch {
              /* 已移除 */
            }
          }
        } catch {
          /* 清理失败不阻断卸载 */
        }
        try {
          for (const id of ['dsh-message-ops-user-revert-style', 'dsh-message-ops-inline-edit-style']) {
            const tag = typeof document.getElementById === 'function' ? document.getElementById(id) : null
            if (tag && typeof tag.remove === 'function') tag.remove()
          }
        } catch {
          /* 样式清理失败不阻断卸载 */
        }
      })
      // 样式：与官方 action 按钮同款（28px、ghost），可见性继承宿主动作行
      try {
        if (!document.getElementById('dsh-message-ops-user-revert-style')) {
          const tag = document.createElement('style')
          tag.id = 'dsh-message-ops-user-revert-style'
          tag.textContent = [
            // 不再用 absolute + :hover：按钮作为宿主动作行的子元素，
            // 由宿主 [data-actions-reveal] 统一控制显隐（触屏也跟着宿主走）。
            // 0.16.0 视觉对齐 opencode（sst/opencode @82229fb7 实测规格）：
            //   · 图标 14px / 描边 1.2（opencode IconButton size="small"）
            //   · 颜色 #808080（--v2-icon-icon-muted，映射到 DSH 的 label-tertiary）
            //   · 圆角 4px（opencode）而非宿主默认 6px —— 按钮本身是我们注入的，
            //     radius 可自由设置；只有 28px 尺寸受宿主动作行高度物理约束
            //     （宿主 .xzv4MW_actions 已定 height:28px，改小会撑裂行高）。
            //   · 无淡入动画（opencode 源码注释明写 "Hover actions show and hide
            //     at once, without a fade"）—— 显隐完全交给宿主 [data-actions-reveal]。
            '.mopsUserRevert,.mopsUserEdit,.mopsPendingWithdraw{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:none;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary,#808080);cursor:pointer;padding:0;flex:none}',
            '.mopsUserRevert svg,.mopsUserEdit svg,.mopsPendingWithdraw svg{width:14px;height:14px;display:block}',
            '.mopsUserRevert:hover,.mopsUserEdit:hover,.mopsPendingWithdraw:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,#6b6b70)}',
            '.mopsUserRevert:disabled,.mopsUserEdit:disabled,.mopsPendingWithdraw:disabled{opacity:.4;cursor:default;background:transparent}',
            '.mopsUserEdit[data-mops-running="1"]{opacity:.82}',
            '.mopsUserEdit[data-mops-running="1"]:hover{opacity:1}',
            // 0.79.1：focus-visible 必须用高对比前景令牌；border-l2 在浅色只有 10% 黑、
            // 深色只有 12% 白，焦点环对比度不足 3:1（实测浅 1.2:1 / 深 1.5:1）。
            '.mopsUserRevert:focus-visible,.mopsUserEdit:focus-visible,.mopsPendingWithdraw:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,var(--dsw-alias-label-primary,#4d6bfe));outline-offset:1px}',
            // 0.79.0：pending steering 的撤回按钮同样与官方 Copy 分隔，避免误触。
            '.mopsPendingWithdraw{margin-left:10px;position:relative}',
            '.mopsPendingWithdraw::before{content:"";position:absolute;left:-9px;top:50%;transform:translateY(-50%);width:1px;height:14px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.28));pointer-events:none}',
            // 0.18.0：用户反馈「点时间图标也会回撤」——根因不是绑定错误，而是
            // 我们的按钮被 appendChild 到宿主 .actions 行末尾，而该行在
            // data-clock="start"（用户消息）时第一个子元素就是**时间文本**：
            //   [时间文本 padding-right:12px] 8px [复制] 8px [回滚][编辑][分叉]
            // 触屏上 28px 按钮的命中区紧贴时间文本，点时间很容易滑到回滚上。
            // 修：给插件按钮组加一道**视觉与命中分隔**（左侧细线 + 额外间距），
            // 让"消息元信息（时间/复制）"和"破坏性操作"在视觉上分成两组。
            '.mopsUserRevert[data-mops-first="1"]{margin-left:10px;position:relative}',
            '.mopsUserRevert[data-mops-first="1"]::before{content:"";position:absolute;left:-9px;top:50%;transform:translateY(-50%);width:1px;height:14px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.28));pointer-events:none}',
            '.mopsUserActionsRow{height:28px;display:flex;align-items:center;gap:8px;margin-left:-6px}',
            '@media (hover:none){.mopsUserActionsRow{opacity:1}}',
          ].join('')
          document.head.appendChild(tag)
        }
      } catch {
        /* style 注入失败不影响功能 */
      }
      return install
    }
