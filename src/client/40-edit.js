    // ══ 40-edit · 独立编辑线：官方发送面 + 唯一编排 ══
    const EDIT_SOURCE = 'messageEdit'

    /**
     * 官方发送面：`sessions.using(target, { source }, ref => ref.binding.session.prompt(...))`。
     *
     * 为什么手写 using 而不是 retain/release：官方 `using` 的实现就是
     * `retain()` → `await reference.ready` → `operation()` → **`finally release()`**
     * （已读 dsh-api-session-controller/lib/client.js）。自己 retain 就得多写一遍
     * release，失败路径更容易漏 —— 漏了就是 scope 永远不回收。
     *
     * 为什么 `prompt(..., 'queue')`：queue = 追加一轮，steer = 打断当前轮。编辑写入后
     * 会话在等新输入，queue 是官方的「接着跑一轮」语义（与宿主 composer 回车同一条
     * API）。运行中会话的编辑会被服务端 409 拦住（见 ①），所以不需要 steer 抢跑。
     *
     * @param text - 改后的文本
     * @param options - { rawSessionId, sessions }
     * @returns { ok, accepted?, unavailable?, reason? }
     */
    async function promptEditedText(text, options) {
      const opts = options || {}
      const rawSessionId = String(opts.rawSessionId || '').trim()
      const sessions = opts.sessions || __sessionsSvc
      if (!sessions || typeof sessions.using !== 'function') {
        return { ok: false, unavailable: true, reason: 'sessions service unavailable' }
      }
      try {
        return await sessions.using(rawSessionId, { source: EDIT_SOURCE }, async reference => {
          if (reference && reference.ready) await reference.ready
          const face = reference && reference.binding ? reference.binding.session : null
          if (!face || typeof face.prompt !== 'function') {
            return { ok: false, unavailable: true, reason: 'session.prompt unavailable' }
          }
          let result = null
          try {
            result = await face.prompt([{ type: 'text', text: text }], 'queue')
          } catch (e) {
            return { ok: false, reason: e && e.message ? e.message : String(e) }
          }
          if (!result || result.ok !== true) {
            const err = result && result.error
            return { ok: false, reason: (err && (err.code || err.message)) || 'prompt rejected' }
          }
          return { ok: true, accepted: true }
        })
      } catch (e) {
        // `using` 的 acquisition 失败（未知会话 / generation 已 dispose）也走这里。
        return { ok: false, reason: e && e.message ? e.message : String(e) }
      }
    }

    /**
     * 「编辑并重新发送」的唯一编排实现（0.80.0 起独立于回撤线：POST /edit）。
     *
     * 抽成具名函数（而不是埋在组件里）有两个理由：
     *   1. 时序是本功能的核心契约，必须能被测试**真执行**断言
     *      （edit 失败 → 零 prompt、零草稿、零视图重建）。
     *   2. 组件只负责 UI 状态；失败时「保留文本」由调用方按返回值决定。
     *
     * @param options - { sessionId, rawSessionId, seq, text, deps, applied }
     *   sessionId    裸 uuid（给 HTTP）
     *   rawSessionId `session-` 前缀（给 sessions.using 与草稿键）；缺省从 sessionId 补
     *   applied      编辑已经成功写入过一次（「重新发送」）：跳过 ①~③，直接走 ④。
     *                同一个 seq 再编辑必然 409，所以重试只能重发。
     *   deps         可注入的副作用集合（测试用）；缺省取真实实现
     * @returns Promise<{ok, stage, submitted?, mode?, manual?, persisted?, reason?, status?}>
     *   stage: 'validate' | 'edit' | 'send' | 'done'
     */
    async function sendEditAndResend(options) {
      const opts = options || {}
      const sessionId = String(opts.sessionId || '').trim()
      // sessions.using 与草稿键都必须用带 `session-` 前缀的写法：裸 uuid 会让宿主
      // `sessions.retain` 抛 `unknown session`（0.9.6 事故，见 afterWrite 注释）。
      const rawSessionId = String(opts.rawSessionId || '').trim() || (sessionId ? 'session-' + sessionId : '')
      const seq = opts.seq
      const text = typeof opts.text === 'string' ? opts.text : ''
      const deps = opts.deps || {}
      const applied = opts.applied === true
      // ⚠️ 先只解析 fetch：编辑写入失败时**不得**触碰任何草稿/视图副作用，
      // 连「解析实现」都不该发生在失败之前（解析顺序 = 语义顺序）。
      const doFetch = deps.fetch || fetch

      if (!sessionId) return { ok: false, stage: 'validate', reason: 'invalid target' }
      if (!applied && !(Number.isSafeInteger(seq) && seq >= 0)) return { ok: false, stage: 'validate', reason: 'invalid target' }
      if (text.trim() === '') return { ok: false, stage: 'validate', reason: 'empty' }

      if (!applied) {
        // ① 编辑写入（独立 edit marker）：失败就**什么都不做**（不写草稿、不重建视图、不动编辑器）
        let res = null
        let data = null
        try {
          res = await doFetch('/api/message-ops/edit', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, seq }),
          })
          // ⚠️ 本函数是**可被单独抽取执行**的编排层（contract-hardening 用 new Function
          // 抽它来断言时序），因此不许依赖模块级 helper —— 这里保留内联读法；
          // 语义与 readOpsJson 一致：解析失败 = {}，绝不当成「服务端说了什么」。
          data = await res.json().catch(() => null)
        } catch (e) {
          return { ok: false, stage: 'edit', reason: e && e.message ? e.message : String(e) }
        }
        if (!res || !res.ok || !data || data.ok !== true) {
          return {
            ok: false,
            stage: 'edit',
            status: res ? res.status : 0,
            reason: (data && data.error) || 'HTTP ' + (res ? res.status : '?'),
          }
        }

        // ── 编辑写入已成功 ── 从这里开始才解析并使用其余副作用 ──────────────────
        const markShadowed = deps.markRowsShadowedFrom || markRowsShadowedFrom
        const doEmitChanged = deps.emitChanged || emitChanged
        const doOpenSession = deps.openSessionById || openSessionById

        // ② 防 409 护栏：本地缓存里被替换的行立刻标成已遮蔽。服务端给了精确
        //    `shadowedSeqs` 就只标那些行；老服务端没有该字段时仍按 `>= seq` 兜底。
        try {
          markShadowed(seq, data && data.shadowedSeqs, 'edit')
        } catch (e) {
          console.warn('[message-ops] markRowsShadowedFrom failed:', e)
        }

        // ③ 通知 + 重建视图（rawSessionId 带前缀；裸 uuid 会抛 unknown session）
        try {
          doEmitChanged()
        } catch (e) {
          /* 广播失败不阻断写结果 */
        }
        try {
          doOpenSession(rawSessionId)
        } catch (e) {
          console.warn('[message-ops] openSession failed:', e)
        }
      }

      // ④ 官方 prompt —— **恰好一次**。注入位是 deps.prompt(text, 'queue')：
      //    真执行测试与 contract-hardening 都从这个面观测，不靠源码形状。
      const doPrompt = deps.prompt || (t => promptEditedText(t, { rawSessionId: rawSessionId, sessions: deps.sessions }))
      let sent = null
      try {
        sent = await doPrompt(text, 'queue')
      } catch (e) {
        sent = { ok: false, reason: e && e.message ? e.message : String(e) }
      }
      if (sent && sent.ok === true) {
        return { ok: true, stage: 'done', submitted: true, mode: 'official' }
      }

      // 老宿主（官方发送面缺席）→ **唯一**降级：写草稿 + 回读校验 + 提示按回车。
      // 这一条只属于首次编辑写入成功后的宿主能力降级；重试发送（applied=true）
      // 不允许回落写草稿（否则会把改后文本塞回 composer，违背独立编辑线约定），
      // 按发送失败留在重试界面。
      if (sent && sent.unavailable === true && !applied) {
        const doWrite = deps.writeSessionDraft || writeSessionDraft
        const doRead = deps.readSessionDraft || readSessionDraft
        let persisted = false
        try {
          persisted = doWrite(rawSessionId, text) === true
        } catch (e) {
          console.warn('[message-ops] writeSessionDraft failed:', e)
        }
        // 回读校验：只有读到**不同的非空值**才算落盘失败（读不到时保持原判断，不误判）
        if (persisted && typeof doRead === 'function') {
          try {
            const stored = doRead(rawSessionId)
            if (stored != null && stored !== text) persisted = false
          } catch (e) {
            /* 读回失败不推翻写入结果 */
          }
        }
        return { ok: true, stage: 'done', submitted: false, mode: 'manual', manual: true, persisted: persisted }
      }

      // 官方面在、但拒收/抛错（或重试时发送面不可用）：**编辑已经成功**，绝不能返回
      // ok:false 让 UI 报「编辑失败」。
      // 单列 stage:'send'，组件据此给「编辑已生效但发送被拒」的文案。
      const reason = sent && sent.reason ? String(sent.reason) : 'prompt rejected'
      return { ok: false, stage: 'send', submitted: false, mode: 'official', reason: reason }
    }

    // --- 0.28.0 就地编辑（替代 0.26 的浮动编辑层）-------------------------------
    //
    // 为什么重写：官方 `useAnchoredPosition` 在当前宿主（0.2.2-rc.5 构建产物）里
    // **已不存在**（只剩 `useAnchoredMaxHeight`），旧实现的
    // `useAnchoredPosition = primitives.useAnchoredPosition || (() => null)` 静默降级
    // → 面板永远停在 `visibility:hidden` 的测量态、坐标 (0,0)（真机复现）。
    //
    // 就地编辑不依赖任何定位 API：编辑器直接挂进这条消息自己的行里（气泡下方、
    // 动作行上方），宿主滚动/重排都带着它走。保存 = 独立编辑写入 + 官方 prompt
    // （仍由 `sendEditAndResend` 单一编排，时序契约不变）。
