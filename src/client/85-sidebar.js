    // ══ 85-sidebar · 侧栏菜单注入 ══
    function installSidebarOps() {
      // 0.48.2：与聊天注入器同一套「按模块实例判重」的安装记录。
      // HMR 重新求值后旧模块的观察器仍在跑（用旧闭包的字典/状态），必须由新模块接管。
      const prev = window.__dshMessageOpsSidebarInstalled
      if (prev && prev.token === MODULE_TOKEN) return
      if (prev && typeof prev.dispose === 'function') {
        try {
          prev.dispose()
        } catch {
          /* 旧实例清理失败不阻断新实例 */
        }
      }
      var observer = null
      window.__dshMessageOpsSidebarInstalled = {
        token: MODULE_TOKEN,
        dispose: () => {
          try {
            if (observer) observer.disconnect()
          } catch {
            /* 已断开 */
          }
        },
      }
      try {
        ensureSidebarDeleteItem()
      } catch (e) {
        /* never crash the UI */
      }
      // 观察范围收窄（评审 M2）：仍需 observe document.body（会话行菜单由宿主
      // React 动态渲染在侧栏任意挂载点，安装期无法锚定稳定容器），但回调改为
      // 精确过滤——只有新增节点本身就是（或包含）[role=menu] 时才调度探测，
      // 其余海量 childList mutation（聊天流渲染、流式 chunk 等）零探测成本；
      // 同帧多次命中经 setTimeout 合并为一次探测。
      var pending = false
      function scheduleEnsure() {
        if (pending) return
        pending = true
        setTimeout(function () {
          pending = false
          try {
            ensureSidebarDeleteItem()
          } catch (e) {
            /* never crash the UI */
          }
        }, 0)
      }
      observer = new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i++) {
          var added = mutations[i].addedNodes
          for (var j = 0; j < added.length; j++) {
            var n = added[j]
            if (n.nodeType !== 1) continue
            var isMenu = false
            try {
              isMenu =
                (typeof n.matches === 'function' && n.matches('[role=menu]')) ||
                (typeof n.querySelector === 'function' && n.querySelector('[role=menu]') !== null)
            } catch (e) {
              isMenu = false
            }
            if (isMenu) {
              scheduleEnsure()
              return
            }
          }
        }
      })
      observer.observe(document.body, { childList: true, subtree: true })
    }

    // --- apply ------------------------------------------------------------------

    function adoptLocale(locale, ctx) {
      if (!locale) return
      __locale = locale
      try {
        if (typeof locale.register === 'function') {
          ctx.effect(() => locale.register(NS, { zh: zhDict, en: enDict }))
        }
      } catch {
        /* namespace already registered: keep existing copy */
      }
    }

    // ═══ 0.9.3 /undo —— opencode 招牌交互 ═════════════════════════════════════
    //
    // 「我说的那句话不对」→ 一个命令 → 消息从 transcript 消失 + 原文回输入框。
    // 走**官方斜杠命令管线**（`ctx.inputTriggers.registerSource`），不自己劫持键盘，
    // 因此：菜单分组、搜索、Enter 裁决、composer 状态机全部由宿主负责。
    //
    // 契约（dsh-client-ui-input-trigger/lib/types/client/contract.d.ts）：
    //   registerSource({ trigger:'/', name, candidates(session,req), onPick(pick),
    //                     matchEnter?(session,line,signal,envelope) })
    //   PickOutcome = {claim} | {insert} | {text,continue?} | 'handled' | undefined
    //   undefined = 「不是我的」，交回管线；'handled' = 已消费，**不要**当成消���发出去。
    var UNDO_CANDIDATES = [
      { name: 'undo', value: 'undo', icon: 'undo' },
      { name: 'redo', value: 'redo', icon: 'redo' },
    ]
    var __undoSourceName = 'message-ops'

    /**
     * 找到当前会话里最后一条**可回滚**的用户消息。
     *
     * ⚠️ 必须挑 surface 上的那一条。`restore` 是「重放」语义 → 原件被遮蔽、副本带**新 seq**
     * 落在日志尾部。若无脑取最后一条，就会挑到那个副本，而副本不在模型 surface 上，
     * 服务端会以 `surface replace: start seq N not found in surface` 拒绝（实测）。
     * 回滚的前提就是「目标在 surface 上」，所以先筛 visible。
     */
    var lastRevertable = (cacheArg, currentSidArg) => {
      // 参数可选：生产调用零参（读全局），测试可注入以便真执行会话守卫。
      const cache = cacheArg || (__peekRowsCache ? __peekRowsCache() : null)
      if (!cache || !Array.isArray(cache.rows)) return null
      // 0.32.2：缓存必须属于当前会话。切会话后首次取数失败时 rowsCache 仍是
      // 上一个会话（fetchRows 的 catch 不改写缓存），旧实现会把 A 的 seq 写到
      // B 的 /revert 请求上 —— B 中同号若恰是真实用户消息就会被误回撤。
      // refillComposer 早就有这条闸；/undo 是唯一漏网的读缓存入口。
      const now = bareSessionId(currentSidArg !== undefined ? currentSidArg : __currentSessionId)
      if (!now || bareSessionId(cache.sid) !== now) return null
      // 0.11.3：必须同时排除 shadowed。只用 visible 会在「回滚刚落盘、索引还没刷新」
      // 的窗口里再次选中已被遮蔽的 seq → 服务端 409
      // `surface replace: start seq N not found in surface`（实测 2026-10-25）。
      // 0.27.0：目标必须是**真实用户输入**。回撤落盘后最后一条可见节点是 marker
      // 自己（system/message），旧实现会把它当目标 → /undo 必 409；注入行
      // （role:'user' + source.kind!=='user'）与助手消息同样不该成为回撤目标。
      return pickRevertTarget(cache.rows)
    }

    /** 执行 undo/redo。返回 true 表示确实动过盘。 */
    /** __currentSessionId 来自 DOM dataset，可能带 `session-` 前缀；API 只要裸 uuid。 */
    var bareSessionId = id => String(id || '').replace(/^session-/, '')
    /** 写盘成功后的统一收尾：通知、刷新、重放隐藏。 */
    /**
     * 写盘成功后的统一收尾。
     *
     * ⚠️ `rawSid` 必须是**带 `session-` 前缀**的 id：`uiWorkspace.openSession`
     * 内部 `sessions.retain(bare)` 只认 `session-<uuid>`（manager.js resolveTarget），
     * 传裸 uuid 会抛 `unknown session <bare>` —— 而外层 `catch { }` 静默吞掉，
     * 结果「视图重建」这条路径**从来没生效过**，只剩 150/700/1600ms 的 DOM 打补丁。
     * 本文件其它调用点（对话框 :403、:684、:858、:1229）传的都是带前缀的，
     * 只有 /undo /redo 因为先 `bareSessionId` 而传错。
     */
    var afterWrite = (rawSid, okMsg, level) => {
      notifyDone(okMsg, level)
      // emitChanged = 作废消息读缓存 + 清 rowsCache TTL + 广播 CHANGED
      // （dock 重拉 / 已打标 seq 摘牌），一次写只做一次。
      emitChanged()
      // 0.48.2：写完成时用户可能已经切到别的会话 —— 此时不能把界面**拉回**旧会话。
      // `safeOpenSession` 是全局导航动作（`uiWorkspace.openSession`），不判当前会话
      // 就会在慢请求落定时抢走用户正在看的会话。仍停在同一会话才重建视图；
      // 当前会话未知（dock 未挂载/老宿主）时保持旧行为。
      const stillHere = !__currentSessionId || bareSessionId(__currentSessionId) === bareSessionId(rawSid)
      // 0.26.0：统一走 safeOpenSession。原实现只在 __MOPS_DEBUG 下才 warn，
      // 而这段注释本身就把「静默吞掉 → 视图重建从未生效」写成了事故档案 ——
      // 现在无条件 warn（排障时不必先知道要开哪个开关）。
      if (stillHere) safeOpenSession(rawSid, 'after-write')
      const bare = bareSessionId(rawSid)
      // 0.25.0（手感）：三连 [150,700,1600] → 立即一次（__refreshSurface 自带
      // 300ms 尾随防抖）。视图重建后的「重算隐藏」兜底必须留，只是不再白等 1.6s。
      if (__refreshSurface) __refreshSurface(bare)
    }

    /**
     * 回填 composer（opencode 语义：回滚后把被删掉的那句原文还给输入框）。
     *
     * 0.9.6 统一出口 —— 此前「5 个入口只有 2 个回填」的事故史见 README「历史事故记录」#5。
     *
     * 0.11.3 修「回滚成功但输入框还是空的」：
     *   宿主 `inputActions.setDraft()` **只改编辑器，不落 localStorage**；
     *   只有 `persistDraft()`（→ 内部 persistCurrentDraft）才写
     *   `dsh.conversation.<sessionId>`。而所有回滚入口紧接着都调
     *   `openSession()` 重挂会话视图，挂载时 shell 会
     *   `setDraft(readConversationDraft(sessionId))` —— 从 localStorage 重读。
     *   于是刚回填的文本被旧草稿（常见为空）覆盖回去，用户看到的就是空输入框。
     *   修法：回填后立刻 `persistDraft()` 落盘，让重建读到的就是同一份草稿。
     *
     * 取文本规则：rowsCache 里 seq <= boundary 的最后一条带 fullText 的行。
     *   - /undo        → boundary 就是被回滚的那条用户消息 → 取到它自己 ✓
     *   - AI 时钟按钮  → boundary 是 AI 消息 seq → 取到它之前那条用户消息 ✓
     * 会话不匹配时直接放弃（不跨会话写，避免串台）。
     */
    /**
     * 回滚成功后立刻把本地行缓存标成已遮蔽（0.17.0 · 冲突 C2）。
     *
     * 为什么必须做：回滚成功后到视图刷新完成之间有一个窗口期，
     * `rowsCache.rows[*].shadowed` 还是旧值。此时用户再点同一行按钮
     * （或另一行更靠后的），`runUserRevert` 会拿**已被遮蔽的 seq** 去
     * POST /revert → 服务端 409 `start seq N not found in surface`。
     *
     * 原先只有 `/undo` 路径（`runUndo`）做了这件事，按钮路径漏了 ——
     * 同一语义两套实现、其中一套少了护栏。这里抽成共享函数，两条路径都调。
     *
     * @param boundarySeq - 本次回滚的目标 seq；>= 它的都已不可再回滚
     * @param exactSeqs - 服务端回传的**精确**遮蔽集（0.65.0）。给了就只标这些行：
     *   `>= boundary` 只是客户端猜测，服务端规划会跳过 marker / 非 surface 节点，
     *   猜测集与真实集不一致时会把没被回滚的行也显示成「已回滚」。
     */
    var markRowsShadowedFrom = (boundarySeq, exactSeqs) => {
      const cache = __peekRowsCache ? __peekRowsCache() : null
      if (!cache || !Array.isArray(cache.rows)) return
      const exact = Array.isArray(exactSeqs) ? new Set(exactSeqs) : null
      for (const r of cache.rows) {
        if (!r || typeof r.seq !== 'number') continue
        if (exact ? exact.has(r.seq) : r.seq >= boundarySeq) r.shadowed = true
      }
      cache.at = 0
    }

    var refillComposer = (rawSid, boundarySeq) => {
      try {
        const cache = __peekRowsCache ? __peekRowsCache() : null
        if (!cache || !Array.isArray(cache.rows)) return false
        const want = bareSessionId(rawSid)
        if (bareSessionId(cache.sid) !== want) return false
        const rows = cache.rows.filter(r => r && typeof r.seq === 'number' && r.seq <= boundarySeq && r.fullText)
        if (!rows.length) return false
        const text = rows[rows.length - 1].fullText
        // ── 0.14.0（回填失效修复）────────────────────────────────────────────
        // 旧实现：`__inputActions.setDraft(text)` + `persistDraft()`，然后调用方
        // **紧接着** `openSession(sid)` 重建整个会话视图。重建会卸载并重挂
        // 编辑器，新挂载走 `readConversationDraft(sid)` 从 localStorage 初始化 ——
        // 也就是说「回填」实际取决于 persistDraft 是否成功落盘，而再叠上
        // `bindDraftPersistence` 的时序（见 0.13.1 MED-4），失败时
        // 用户看到「已回滚」却拿不到原文。
        //
        // 唯一无竞态的路径：**直接写宿主的草稿存储键**（writeSessionDraft），
        // 与 fork 回填同一机制。它是 openSession 之后读到的权威值，不依赖
        // 编辑器是否已挂载、也不依赖 inputActions 此刻绑在哪个会话上。
        const persisted = writeSessionDraft(rawSid, text)
        // 再尽力更新活着的编辑器（视图没重建的路径，例如 dock 内联恢复）。
        // 0.24.0 P4：按 rawSid 取该会话自己的 InputActions；取不到就跳过 ——
        // 绝不能用别的会话的编辑器，那会把原文写进用户正在看的另一个会话。
        let editorSet = false
        const liveActions = inputActionsFor(rawSid)
        if (liveActions && typeof liveActions.setDraft === 'function') {
          try {
            liveActions.setDraft(text)
            editorSet = true
          } catch (e) {
            console.warn('[message-ops] setDraft failed:', e)
          }
        }
        // 诚实返回：落盘成功（openSession 后必能读到）或活着编辑器已更新，任一即为真。
        // 不再用 `|| true` —— 那会让调用方永远看不到失败。
        return persisted || editorSet
      } catch (e) {
        // 原来这里 `catch {}` 完全静默 —— 失败了连痕迹都没有，排查时看不到
        console.warn('[message-ops] setDraft failed:', e)
        return false
      }
    }

    /**
     * /undo —— 回滚最后一条**在模型 surface 上**的用户消息，原文回填输入框。
     * 目标必须是 surface 上的那条：restore 是「重放」语义，副本带新 seq 落在日志
     * 尾部但不在 surface 上，服务端会以 `surface replace: start seq N not found in surface` 拒绝。
     */
    var runUndo = () => {
      const rawSid = __currentSessionId
      const sid = bareSessionId(rawSid)
      if (!sid) {
        notifyDone(__t('undo.none') || '没有可回滚的消息', 'error')
        return false
      }
      const target = lastRevertable()
      if (!target) {
        notifyDone(__t('undo.none') || '没有可回滚的消息', 'error')
        return false
      }
      // 0.66.0（opencode 对齐）：/undo 与按钮路径同一语义 —— 先 stage（~5ms 返回），
      // 界面立刻截断；提交由「发消息前（agent/pre-step）/ 定时器」或显式提交触发。
      // 旧服务端没有 stage 能力时（404/405）退回直接写，行为与 0.65.0 完全一致。
      postStageOrDirect(sid, target.seq)
        .then(async r => {
          // postStageOrDirect 已返回解析后的结果（不是 Response），不要再 readOpsJson。
          if (!r.ok) throw opsError(r.status, r.data)
          // 0.11.3：立刻把本行标成已遮蔽，否则 afterWrite 的异步刷新窗里
          // 再点一次 /undo 仍会选中同一个 seq → 409。
          markRowsShadowedFrom(target.seq, r.data && r.data.shadowedSeqs)
          // 与 opencode 的 `/undo` 一致：回滚那一刻就把原文放回输入框（而不是等提交）。
          // 撤销（stage/cancel）后文本留在编辑器里 —— opencode 的 `/redo` 同样不清空。
          const filled = refillComposer(rawSid, target.seq)
          if (filled) focusComposerAfterWrite(rawSid)
          const stagedNote = r.data && r.data.staged === true ? __t('undo.staged') : ''
          afterWrite(rawSid, stagedNote || (filled ? __t('undo.done.undo') : __t('done.revertNoRefill')), filled ? undefined : 'warn')
        })
        .catch(reason => notifyDone(errText(reason, __t('errorPrefix')), 'error'))
      return true
    }

    /**
     * /redo —— 恢复**最新一条未恢复的 marker**。
     *
     * ⚠️ 0.9.5 修正：先前把 `lastRevertable()`（用户**消息** seq）传给 /restore，
     * 但 `opsRestore` 走 `planRestore(events, restoreSeq)` —— 它要的是 **marker seq**
     * （dock 传的 row.seq 就来自 activeMarkers）。传消息 seq 会找不到 marker 空转。
     *
     * 在途闸（0.51.1）：连按两次 /redo 会发两个 POST —— 第一个已把 marker 恢复，
     * 第二个必然撞上服务端「marker already restored / superseded」的 409，用户白
     * 吃一条错误 toast。用模块级布尔（斜杠管线直接调用，没有组件实例），`finally`
     * 复位；在途期间再次触发直接忽略。GET /messages 也在这段窗口内，故首次调用
     * 一进来就置位，失败/无 marker 的早退同样经 `finally` 释放。
     */
    var __redoBusy = false
    var runRedo = () => {
      if (__redoBusy) return false
      const rawSid = __currentSessionId
      const sid = bareSessionId(rawSid)
      if (!sid) return false
      __redoBusy = true
      // 0.66.5（G1 / F19，对齐 opencode 的 `unrevert()`）：/redo 的首要语义是
      // **取消尚未提交的回滚**。stage 还在（尚未写日志）时，取消是免费的；
      // 旧实现只找「已提交的 marker」，于是「点回撤 → 点 /redo」什么都不发生。
      fetchMessagesJson('/api/message-ops/messages?sessionId=' + encodeURIComponent(sid))
        .then(d => {
          if (!d || !d.ok) throw new Error((d && d.error) || 'messages unavailable')
          if (d.stage) {
            return postStageCancel(sid).then(r => {
              if (!r.ok) throw opsError(r.status, r.data)
              afterWrite(rawSid, __t('undo.done.rewind'))
            })
          }
          const markers = activeMarkers(d.messages || [])
          if (!markers.length) {
            notifyDone(__t('undo.none.redo') || '没有可恢复的回滚', 'error')
            return null
          }
          const mk = markers[markers.length - 1] // 最新一条未恢复标记
          return fetchWithTimeout('/api/message-ops/restore', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sid, seq: mk.seq }),
          }).then(async res => {
            const r = await readOpsJson(res)
            if (!r.ok) throw opsError(r.status, r.data)
            // afterWrite 契约：rawSid 必须带 session- 前缀（传裸 uuid 会抛
            // `sessions.retain: unknown session` 并被外层 catch 静默吞掉）
            afterWrite(rawSid, __t('undo.done.redo'))
          })
        })
        .catch(reason => notifyDone(errText(reason, __t('errorPrefix')), 'error'))
        .finally(() => {
          __redoBusy = false
        })
      return true
    }

    var runUndoRedo = kind => (kind === 'redo' ? runRedo() : runUndo())

    /** 注册 /undo /redo 到官方斜杠管线。服务缺失时安静 no-op。 */
    var __undoRegistered = false
    var doRegisterUndoSlash = (ctx, it) => {
      if (__undoRegistered || !it || typeof it.registerSource !== 'function') return
      __undoRegistered = true
      try {
        ctx.effect(() =>
          it.registerSource({
            trigger: '/',
            name: __undoSourceName,
            order: 20,
            showGroupTitle: true,
            // ⚠️ 必须返回 **Promise**：宿主在 InputTriggerController.fetchCandidates 里
            //    直接 `source.candidates(...).then(...)`，同步返回数组会抛
            //    `source.candidates(...).then is not a function`，整个菜单静默失效。
            candidates: async (session, req) => {
              const q = String((req && req.query) || '')
                .trim()
                .toLowerCase()
              return UNDO_CANDIDATES.filter(c => !q || c.name.includes(q)).map(c => ({
                name: c.name,
                icon: c.icon,
                label: c.name === 'undo' ? __t('undo.label') || '回滚上一条消息' : __t('redo.label') || '恢复上一条被回滚的消息',
                description:
                  c.name === 'undo'
                    ? __t('undo.desc') || '移除最后一条用户消息，原文回填输入框'
                    : __t('redo.desc') || '把回滚掉的消息重新放回对话',
                value: c.value,
              }))
            },
            onPick: pick => {
              const v = pick && pick.candidate && pick.candidate.value
              if (v !== 'undo' && v !== 'redo') return undefined
              runUndoRedo(v)
              return 'handled'
            },
            // Enter 直接执行：`/undo` 不必先在菜单里选中
            matchEnter: (session, line) => {
              const t = String(line || '')
                .trim()
                .toLowerCase()
              if (t !== '/undo' && t !== '/redo') return undefined
              runUndoRedo(t === '/redo' ? 'redo' : 'undo')
              return 'handled'
            },
          }),
        )
      } catch (e) {
        __undoRegistered = false
        if (window.__MOPS_DEBUG) console.warn('[message-ops] /undo 注册失败:', e)
      }
    }

    var registerUndoSlash = ctx => {
      // ⚠️ cordis 的 inject 回调**第一个参数是服务本身**，不是 ctx。
      //    早先写成 `registerUndoSlash(sub.ctx || sub)` → 在服务对象上找 .get
      //    必然是 undefined → 静默不注册（表现为 /undo 根本不出现）。
      const it = typeof ctx.get === 'function' ? ctx.get('inputTriggers') : null
      if (it) {
        doRegisterUndoSlash(ctx, it)
        return
      }
      try {
        // ⚠️ cordis inject 回调收到的是**注入命名空间**，服务在其同名字段下
        //    （与本文件 `ctx.inject(['uiWorkspace'], sub => sub.uiWorkspace || sub)` 同模式）。
        //    直接把 sub 当服务用会抛 `cannot get property "registerSource" without inject`。
        ctx.inject(['inputTriggers'], sub => {
          doRegisterUndoSlash(ctx, sub && (sub.inputTriggers || sub))
        })
      } catch (e) {}
    }
