    // ══ 70-revert · 回撤目标选择 + 恢复贴条（dock） ══
     * 一行是否可作为回撤目标：当前 surface 上、未被遮蔽的**真实用户输入**。
     *
     * 不能只判 visible：回撤落盘后最后一条可见节点是 marker 自己（system/message），
     * 注入行（runtime-context / tool-jobs …）也带 role:'user'。旧实现拿它们去 POST，
     * 前者 409「is a revert/delete marker」，后者会把注入行当对话回撤。
     */
    // 0.65.0（R6）：恢复的同步防重集合。React state（`restoring`）在同一 tick 内
    // 不生效，双击/连按 Enter 会各发一发 POST /restore —— 恢复是追加语义，两发都
    // 成功就是两份重放副本。集合在发起时同步占位、请求结束（成功/失败）释放。
    const RESTORE_IN_FLIGHT = new Set()

    function isRevertTarget(row) {
      return (
        !!row &&
        row.seq != null &&
        row.visible === true &&
        row.shadowed !== true &&
        row.role === 'user' &&
        row.sourceKind === 'user' &&
        // 0.33.0：宿主自己做 user 消息 rewind 时会写 user/message + replace 且
        // content 为空；它不是可回撤的“我发的消息”（原先会被 /undo 选中并回撤）。
        row.marker !== true &&
        String(row.fullText ?? '').trim() !== ''
      )
    }

    /**
     * `/messages` 响应 → 回撤目标 / 回填用的行表。
     *
     * 0.28.0：判据以服务端 `sourceKind` 为准（`kind !== 'user'` 一律不是"我发的消息"）。
     * 旧实现只靠一条文本正则挡注入行，覆盖不到的形态会漏进来；更糟的是行表里
     * **根本没有 sourceKind 字段**，而 0.27 的 `pickRevertTarget` 要求它等于 'user'
     * —— 于是 /undo 在生产里永远选不到目标（单元测试用的是手造行，假绿）。
     *
     * @param {object} payload GET /api/message-ops/messages 的响应
     * @returns {Array<object>} 按 seq 升序的用户消息行（含 sourceKind / fullText）
     */
    function revertRowsOf(payload) {
      const norm = x => String(x || '').replace(/\s+/g, '')
      // 兜底正则只服务「没有 sourceKind 的旧载荷」；有字段就按字段判。
      const injected = raw =>
        /^<system-reminder|current\s+runtime\s+context|^<system-Reminder|^background job\s+[\w-]+|^Background subagent\s+[0-9a-f]{8}-|^Agent\s+[0-9a-f]{8}-|^\[model changed:/i.test(
          String(raw || ''),
        )
      return ((payload && payload.messages) || [])
        .filter(m => m && m.role === 'user')
        .map(m => ({
          seq: m.seq,
          role: 'user',
          sourceKind: m.sourceKind == null ? null : String(m.sourceKind),
          sn: norm(m.snippet),
          raw: String(m.snippet == null ? '' : m.snippet),
          fullText: m.fullText ?? null,
          visible: m.visible !== false,
          shadowed: m.shadowed === true,
          // 0.48.2：恢复重放出的副本带 `source.replayedFrom`。它**仍然是**合法回滚
          // 目标（在 surface 上、是用户消息），但 UI 需要能识别「这不是真人这次说的」
          // —— 行表把标记透出来，按钮/面板才可能加「恢复副本」提示（当前不改行为）。
          replayed: m.replayed === true,
          replayedFrom: Number.isSafeInteger(m.replayedFrom) ? m.replayedFrom : null,
          turnStartSeq: m.turnStartSeq ?? null,
        }))
        .filter(r => r.sn && (r.sourceKind === null ? !injected(r.raw) : r.sourceKind === 'user'))
        .sort((a, b) => a.seq - b.seq)
    }

    /** 从尾往头找最后一条可回撤的用户消息；没有返回 null。 */
    function pickRevertTarget(rows) {
      if (!Array.isArray(rows)) return null
      for (let i = rows.length - 1; i >= 0; i--) if (isRevertTarget(rows[i])) return rows[i]
      return null
    }

    /** dock 行标签：优先本轮 upTo（"恢复到哪"），整段行（无 upTo）才退回 marker seq。 */
    function dockRowLabel(row) {
      // 区间行（无待恢复轮）：前缀用被遮蔽区间，而不是 marker 自己的 seq ——
      // 后者会显示成「#3410 · seq 3400..3410」，用户会以为 #3410 是被回撤的消息。
      if (row && row.rangeStart != null) {
        return row.rangeEnd != null && row.rangeEnd !== row.rangeStart ? 'seq ' + row.rangeStart + '..' + row.rangeEnd : 'seq ' + row.rangeStart
      }
      const at = row && row.upTo != null ? row.upTo : row && row.seq
      return '#' + at
    }

    /**
     * 折叠态预览：第一条待恢复轮的**纯内容**（不带行内的「(+n)」计数后缀）。
     * @param {Array<{preview?:string,snippet?:string}>} rows dockRows
     * @returns {string} 预览文本
     */
    function dockPreviewOf(rows) {
      if (!Array.isArray(rows) || rows.length === 0) return ''
      const first = rows[0]
      return (first && (first.preview || first.snippet)) || ''
    }

    /**
     * dock 行文案：`#13 · 第二条…`。
     *
     * 无文本可预览时服务端给的是 `'#' + turnSeq` —— 旧实现再拼一次前缀，出现
     * 「#35 · #35」这种既重复又无信息的行（真机实测）。同值只显示一次。
     */
    function dockRowText(row) {
      const label = dockRowLabel(row)
      const snippet = row && row.snippet ? String(row.snippet) : ''
      if (snippet === '' || snippet === label) return label
      return label + ' · ' + snippet
    }

    function activeMarkers(msgs) {
      // 0.8.0：活跃判定收敛到服务端权威字段 restoreComplete
      // （按 restoredSourceSeqs 进度算；旧 notice 无该字段 → 服务端视为整段已恢复）。
      // 旧的"行内 restoresSeq 集合"客户端判定已删除——按轮步进下部分恢复的标记
      // 也带 restoresSeq，旧逻辑会把它们误杀（实测：第一轮恢复后整条消失）。
      // 0.10.1：再排掉**已提交**的 marker —— 对齐 opencode
      // （用户发出下一条真实消息后，opencode 在 Session.prompt 里自动
      //  SessionRevert.commit() → revert:null → affordance 消失）。
      // 我们是 append-only，marker 不会真消失，所以由服务端按
      // 「marker 之后有无 source.kind==='user' 的真实输入」算出 committed。
      // 0.27.0：再加 `shadowed` 闸（见 isActiveMarker 注释）—— 被后续回撤遮蔽的
      // marker 已失效，恢复它就是绕过那次回撤。
      return (
        (msgs || [])
          .filter(isActiveMarker)
          // 0.80.6：非安全整数 seq 的 marker 无法作为可操作坐标（恢复会 POST 空 seq）。
          .filter(m => Number.isSafeInteger(m.seq))
          // 0.14.0：排掉「自噬 marker」—— 它的 replace 区间恰好覆盖**另一条 marker**
          // （典型是 `startSeq === endSeq === 前一条 marker 的 seq`，content 为空）。
          // 这种记录不是用户做过的回滚，是旧版 dock 拿 marker 当目标留下的残迹；
          // 列出来只会让用户点「恢复」再生成一条同样的垃圾。
          .filter(m => {
            const rng = m.range
            if (!rng || !Number.isSafeInteger(rng.startSeq)) return true
            if (rng.startSeq !== rng.endSeq) return true
            const target = (msgs || []).find(x => x && x.seq === rng.startSeq)
            return !(target && target.marker === true)
          })
      )
    }

    /**
     * activity 信号 → 是否重拉的**纯决策**（0.10.6 · 测试性改造）。
     *
     * 为什么抽出来：三轮测试审计的结论是「客户端 F1 的锁全是形状锁」——整个
     * useEffect 可以被注释掉而 164 条测试全绿（审计 W4 实测）。根因是判定逻辑
     * 埋在 hook 里，node --test 无法执行。抽成纯函数后可用 `new Function` 抽出来
     * **行为测试**（client-perf-locks.test.js:161 已有同款手法，零新依赖）。
     *
     * 语义（三态，返回「推进后的基线」让调用方无脑赋值）：
     *   next == null        → 不动基线（宿主 store 还没就绪）
     *   prev == undefined   → **建基线**。首帧渲染时 activityAt 常先是 null 再被
     *                         填充（或经 lastPromptAt 投影折入），把这次「null→值」
     *                         当成新活动会让开会话白拉一次（实测曾达 6 次 GET）
     *   next <= prev        → 单调门，不动基线（refreshList 可能压低再抬高）
     *   next >  prev        → 真活动：重拉并推进基线
     */
    function activityTransition(prev, next) {
      if (next == null) return { reload: false, baseline: prev }
      if (prev === undefined) return { reload: false, baseline: next }
      if (next <= prev) return { reload: false, baseline: prev }
      return { reload: true, baseline: next }
    }

    // 贴条展开列表的 id：chevron 的 aria-controls 指向它。
    const LIST_ID = 'dsh-message-ops-revert-list'

    function RevertDock(props) {
      const { sessionId, useSessions, inputActions } = props
      if (sessionId) __currentSessionId = sessionId
      const t = (props && props.t) || __t
      useLocaleRevision()
      // 0.24.0 P4：dock 也是 per-session 实例，登记时必须带 sessionId。
      React.useEffect(() => {
        rememberInputActions(sessionId, inputActions)
        return () => forgetInputActions(sessionId, inputActions)
      }, [sessionId, inputActions])
      const sessions = useSessions ? useSessions(s => s) : undefined
      const summary = sessions && sessions.byId ? sessions.byId[sessionId] : undefined
      const running = summary ? summary.running === true : false
      // F1 主路径：宿主 activity 信号（见下方 effect）；null = 无 useSessions 或尚无活动
      const activityAt = summary && typeof summary.updatedAt === 'number' ? summary.updatedAt : null
      const loadRef = useRef(() => {})
      const lastActivityRef = useRef(undefined)
      // R2（审计）：invalidateMessagesMemo() 只丢 memo 引用、**不取消在途 fetch**。
      // 两个并发 load（mount + activity，或 CHANGED + activity）时慢的那个可能后落，
      // setMarkers 会把已正确的 markers 覆盖回去 → dock 重新出现。
      // 0.10.4 的 350/1400ms 延迟事实上起到了串行化作用，删除后重叠概率上升。
      const reqSeqRef = useRef(0)
      const announcedSidRef = useRef(null)
      // 0.33.3（ui-live P2-5）：会话已被删除时不要在坏 id 上反复重拉（实测 80s 9 次 404）。
      const goneRef = useRef(null)
      const sessRef = useRef(sessionId) // 真正的「切了会话」判据（R1 回归修复）
      // 0.80.8：异步结算时判断「组件是否仍停在发起请求的会话」。sessionId 是
      // render 闭包值，切会话后旧闭包仍持有旧值；sidRef 永远指向最新渲染的会话。
      const sidRef = useRef(sessionId)
      sidRef.current = sessionId
      const landedSeqRef = useRef(0) // 已成功落地的最大请求序号（R2：失败不回滚）
      const [open, setOpen] = useState(false)
      const [markers, setMarkers] = useState(null) // 活跃回撤标记（已恢复的自动消失）
      const [shadowCount, setShadowCount] = useState(0) // 标记 range 内被遮蔽消息数（标题口径）
      const [restoring, setRestoring] = useState(null)
      const [confirmDiscard, setConfirmDiscard] = useState(false)
      const [note, setNote] = useState('')
      // 0.80.7：非 404 加载失败的错误态（404 仍是「会话已不存在」→ 清空贴条，不报错误）。
      const [loadError, setLoadError] = useState(null)
      // 0.80.9：错误态重试的 busy 状态与焦点归宿（重试成功 → 头部按钮）。
      const [retrying, setRetrying] = useState(false)
      const [styleInjected, setStyleInjected] = useState(false)
      // 0.80.3（P2-2）：丢弃确认条的键盘/焦点管理。React 在提交阶段先写 ref 再跑
      // effect，因此 effect 里可以直接聚焦确认条按钮；取消/确认/关闭时按意图归还焦点。
      const headRef = useRef(null)
      const discardLinkRef = useRef(null)
      const discardDangerRef = useRef(null)
      const discardCancelRef = useRef(null)
      const confirmBoxRef = useRef(null)
      const discardFocusIntentRef = useRef(null)
      const dockRef = useRef(null)
      const retryRef = useRef(null)
      // 重试成功后的焦点归还意图；retrySeqRef 区分同一组件内先后发起的重试，
      // 避免旧会话/旧重试的结算覆盖新状态。
      const retryFocusIntentRef = useRef(false)
      const retrySeqRef = useRef(0)
      const retryingRef = useRef(false)

      /**
       * 标记是否至少能渲染出一行（有待恢复轮或合法 range）。标记被外部刷新清空 /
       * 变成不可渲染后，贴条会整体卸载；此时必须撤掉展开态与确认态，否则新标记
       * 出现时会把上次未完成的 alertdialog 静默重新武装。
       */
      const markersRenderable = Array.isArray(markers)
        ? markers.some(
            m =>
              (Array.isArray(m.pendingTurns) &&
                m.pendingTurns.some(t => t && typeof t === 'object' && Number.isSafeInteger(t.upTo))) ||
              !!(m.range && Number.isSafeInteger(m.range.startSeq)),
          )
        : false
      useEffect(() => {
        if (markersRenderable) return
        discardFocusIntentRef.current = null
        setOpen(false)
        setConfirmDiscard(false)
      }, [markersRenderable])

      useEffect(() => {
        if (confirmDiscard) {
          const target = discardCancelRef.current || discardDangerRef.current
          if (target && typeof target.focus === 'function') target.focus()
          return
        }
        const intent = discardFocusIntentRef.current
        discardFocusIntentRef.current = null
        if (!intent) return
        const target = intent === 'link' ? discardLinkRef.current : headRef.current
        if (target && typeof target.focus === 'function') target.focus()
      }, [confirmDiscard])

      // 0.80.9：重试成功（错误横幅卸载）后把焦点交还给头部按钮；重试失败时
      // 忽略该意图——错误横幅仍在，焦点本来就留在重试按钮上。错误出现本身
      // 不抢焦点（role=alert 负责播报），展开/收起与 Esc 行为保持不变。
      useEffect(() => {
        if (!retryFocusIntentRef.current || retrying) return
        retryFocusIntentRef.current = false
        if (loadError) return
        const active = document.activeElement
        // 只有焦点确实随重试按钮消失（body / documentElement / 原重试按钮）才归还；
        // 用户在其它控件（含 composer）输入时不抢焦点。
        const lost =
          !active ||
          active === document.body ||
          active === document.documentElement ||
          active === retryRef.current
        if (!lost) return
        const target = headRef.current || (markersRenderable ? dockRef.current : null)
        if (target && typeof target.focus === 'function') {
          target.focus()
          return
        }
        // markers 全部消失时头部/贴条均已卸载：把焦点归还 composer。
        const composer = findComposerTextarea()
        if (composer && typeof composer.focus === 'function') composer.focus()
      }, [loadError, retrying, markersRenderable])

      // 0.33.3：把会话切换广播出去。面板是独立 slot（拿不到 sessionId），没有这个
      // 信号就会一直展示旧会话的列表并对其执行写操作。必须放在 ref 声明之后的
      // effect 里 —— 写在 render 顶部会在 `announcedSidRef` 初始化前访问它（TDZ）。
      useEffect(() => {
        if (!sessionId || typeof window === 'undefined') return
        if (announcedSidRef.current === sessionId) return
        announcedSidRef.current = sessionId
        try {
          window.dispatchEvent(new CustomEvent(SESSION_EVENT, { detail: { sessionId } }))
        } catch {
          /* CustomEvent 不可用（旧宿主/测试桩）时静默 */
        }
      }, [sessionId])

      // opencode SessionRevertDock 视觉（v2 布局，DSH 令牌等价映射）
      useEffect(() => {
        if (styleInjected || typeof document === 'undefined') return
        if (document.getElementById('dsh-message-ops-dock-style')) {
          setStyleInjected(true)
          return
        }
        const tag = document.createElement('style')
        tag.id = 'dsh-message-ops-dock-style'
        tag.textContent = [
          // 容器：对齐官方独立 dock 卡片（Todo/Goal/Timeline/Queue）——
          // box-sizing:border-box + width:calc(100% - 2*side-clearance - 4*dock-inset) +
          // max-width:calc(card-max-width - 4*dock-inset)，左右各内缩 16px 与输入卡对齐；
          // 外观无实 border（hairline 走 --dsw-elevation-panel），菜单表面 + 背景模糊。
          // margin-bottom 把 composerStack 的 6px gap 压成 **1px 视觉贴合**（贴条是输入卡前最后一个 dock）。
          // CSS 变量全部带 fallback，旧宿主缺变量时仍保持 16/8/912/6/12px 几何。
          '.mopsRd{box-sizing:border-box;flex:none;width:calc(100% - 2 * var(--dsh-composer-side-clearance,16px) - 4 * var(--dsh-composer-dock-inset,8px));max-width:calc(var(--dsh-composer-card-max-width,912px) - 4 * var(--dsh-composer-dock-inset,8px));margin-inline:auto;margin-bottom:calc(1px - var(--dsh-composer-stack-gap,6px));overflow:hidden;border:0;--dsw-elevation-stroke-color:var(--dsw-alias-border-l1,rgba(128,128,128,.25));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1,#1e1e20));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));box-shadow:var(--dsw-elevation-panel,0 0 0 .5px var(--dsw-alias-border-l1,rgba(128,128,128,.25)),0 3px 8px 0 rgba(0,0,0,.08),0 0 16px 0 rgba(0,0,0,.05));--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2,var(--dsw-alias-border-l2,rgba(128,128,128,.3)));--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2,var(--dsw-alias-border-l3,rgba(128,128,128,.45)))}',
          // 紧邻贴条的前一个 dock（典型是 QueueDock，order 20）自带负 margin-bottom
          // 贴住输入卡；贴条移到 order 100 后它不再紧邻输入卡，负 margin 会与贴条重叠 3px。
          // slot item 包裹层是 display:contents，实际 flex item 是其子元素，故用 :has()
          // 选中“下一个兄弟里有 .mopsRd”的 slot item，只中和它的 margin-bottom（Todo/Goal/
          // Timeline 底边距本就是 0，不受影响）。
          '[data-slot="conversation.input.dock"] > [data-slot-item]:has(+ [data-slot-item] > .mopsRd) > *{margin-bottom:0}',
          // 头部 36px（对齐官方单行卡片）：图标 + label + 折叠预览 + 旋转 chevron
          '.mopsRdHead{box-sizing:border-box;display:flex;width:100%;height:36px;align-items:center;gap:8px;padding:4px 5px 4px 12px;cursor:pointer;user-select:none;font:inherit;text-align:left;color:inherit;background:none;border:0;border-radius:0}',
          '.mopsRdIcon{display:inline-flex;color:var(--dsw-alias-label-tertiary,#9a9aa0);flex:none}',
          '.mopsRdLabel{font-size:13px;font-weight:500;line-height:20px;letter-spacing:-.04px;flex:none;cursor:pointer;color:var(--dsw-alias-label-primary,inherit)}',
          '.mopsRdLabelCollapsed{color:var(--dsw-alias-label-secondary,#a8a8ae)}',
          '.mopsRdPreview{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:400;line-height:20px;letter-spacing:-.04px;cursor:pointer;color:var(--dsw-alias-label-secondary,#61666b)}',
          '.mopsRdChevronWrap{margin-left:auto;flex:none;display:inline-flex;align-items:center}',
          '.mopsRdChevron{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;color:var(--dsw-alias-label-secondary,#61666b)}',
          '.mopsRdNote{padding:2px 12px 8px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#a8a8ae)}',
          '.mopsRdError{display:flex;align-items:center;gap:8px;padding:6px 12px 8px;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#c63b32)}',
          '.mopsRdErrorText{flex:1;min-width:0;overflow-wrap:anywhere}',
          '.mopsRdRetry{flex:none;font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:6px;cursor:pointer;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2))}',
          '.mopsRdRetry[aria-disabled="true"]{opacity:.55;cursor:default}',
          // 列表：24px 行 + neutral 小按钮（非文字链）
          '.mopsRdList{display:flex;flex-direction:column;gap:8px;max-height:168px;overflow-y:auto;padding:1px 12px 12px}',
          '.mopsRdRow{display:flex;height:24px;min-width:0;align-items:center;gap:8px}',
          '.mopsRdRowText{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:400;line-height:20px;letter-spacing:-.04px;color:var(--dsw-alias-label-secondary,#a8a8ae)}',
          '.mopsRdRestore{flex:none;font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:6px;cursor:pointer;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));opacity:1}',
          '.mopsRdRestore:disabled{opacity:.45;cursor:default}',
          // 底部「放弃恢复（丢弃）」：quiet 文字链 + 二次确认条；危险动作用 error 色
          '.mopsRdFoot{padding:0 12px 10px;display:flex;flex-direction:column;gap:6px}',
          '.mopsRdDiscardLink{align-self:flex-start;font:inherit;font-size:12px;line-height:18px;padding:0;border:0;background:none;cursor:pointer;color:var(--dsw-alias-label-secondary,#61666b);text-decoration:underline;text-underline-offset:2px}',
          '.mopsRdDiscardLink:hover{color:var(--dsw-alias-label-secondary,#a8a8ae)}',
          '.mopsRdDiscardLink:disabled{opacity:.45;cursor:default;text-decoration:none}',
          '.mopsRdConfirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}',
          '.mopsRdConfirmText{flex:1;min-width:140px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary,inherit)}',
          '.mopsRdDanger{flex:none;font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:6px;cursor:pointer;color:#fff;background:var(--dsw-alias-state-error-primary,#e5484d);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 75%,#000);border:1px solid transparent}',
          '.mopsRdDanger:disabled{opacity:.5;cursor:default}',
          '.mopsRdCancel{flex:none;font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:6px;cursor:pointer;color:var(--dsw-alias-label-secondary,#a8a8ae);background:none;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2))}',
        ].join('')
        document.head.appendChild(tag)
        setStyleInjected(true)
      }, [styleInjected])

      useEffect(() => {
        let alive = true
        // F3：切会话先清空上一个会话的贴条状态 —— 否则新会话在首拉返回前
        // 会显示旧会话的回撤行，点了会用「新会话 id + 旧 seq」真的落盘。
        goneRef.current = null
        setMarkers(null)
        setShadowCount(0)
        setRestoring(null)
        setNote('')
        setLoadError(null)
        retryingRef.current = false
        setRetrying(false)
        retryFocusIntentRef.current = false
        retrySeqRef.current += 1
        setOpen(false)
        setConfirmDiscard(false)
        discardFocusIntentRef.current = null
        const onChange = () => load()
        window.addEventListener(CHANGED_EVENT, onChange)
        // 0.59.0：其它标签页/窗口写盘成功也会广播 `changed`（见 00-core 的
        // `subscribeXtabChanges`）。本贴条按同一会话过滤后重拉一次；
        // 不可见标签页由总线延后到 visibilitychange，卸载（切会话/HMR）即退订。
        const offXtab = subscribeXtabChanges(change => {
          const ids = typeof xtabChangeIds === 'function' ? xtabChangeIds(change) : []
          if (ids.length > 0 && !ids.some(id => id === bareSessionId(sessionId))) return
          void load()
        })
        const load = () => {
          if (goneRef.current === sessionId) return Promise.resolve()
          const reqSeq = ++reqSeqRef.current // 发起序号（防慢响应覆盖快响应）
          // R1（复审实测）：fetchMessagesJson 有 MSG_COALESCE_MS=1000 共用窗——
          // 既有 scan 观察器在 T+200ms 已取到**落盘批窗(200ms)之前**的旧响应，
          // 本路径若不先失效 memo，会原样复用它 → committed 仍是 false → 弹窗不清。
          // emitChanged() 自己就是先 invalidate 再发事件，这里同款红线。
          invalidateMessagesMemo()
          // 0.59.0：与注入器共用 00-core 的**全量视图**增量缓存（`view:'full'`）。
          // 命中游标时只回 `seq > since` 的增量行（服务端发现前缀变化才回
          // `full:true` → 整表替换）；`cursor:null`（只读尾窗）自动退回全量。
          // 这样一次跨标签页写不再让贴条与注入器各自整表重拉一份。
          return loadPanelMessages(sessionId, 'full')
            .then(({ data, rows, stale }) => {
              if (!alive || stale === true || !data || !data.ok) return
              // R2：只有**最新发起且仍未被更新的请求**的结果才允许落地。
              // 注意不能只看 reqSeq 是否等于当前发起序号 —— 后发请求若失败（fetchMessagesJson
              // 对非 2xx / ok!==true 会 throw，被下面 catch 吞掉），它的序号已被占用，
              // 先发那次**成功的**好响应就会被这里丢弃 → markers 停在旧值且无重试。
              // 故另记一个「已落地序号」，失败不回滚它。
              if (reqSeq <= landedSeqRef.current) return
              landedSeqRef.current = reqSeq
              setLoadError(null)
              // 0.52.0：尾窗只读（会话日志过大）时贴条没有意义 —— 恢复会被服务端 413
              // 拒绝，残留的「恢复」按钮就是死操作。直接收起贴条。
              // 0.55.0：同上 —— 只读尾窗才收起贴条；裸 partial（>500 帧）照常工作。
              if (data.partial === true && data.partialReason === 'log-too-large') {
                setMarkers([])
                setShadowCount(0)
                setOpen(false)
                return
              }
              // `rows` 恒为**完整**行表（增量响应只有新增行，不能直接当行表用）。
              const msgs = rows || []
              syncSyntheticTurnStyle(msgs, sessionId)
              const act = activeMarkers(msgs)
              setMarkers(act)
              // 0.80.2（P2-6）：标题口径 = 标记 range 内 own（回滚/删除）遮蔽的去重
              // seq 数。旧实现按 visible=false 会把编辑替换（editShadowed）与宿主压缩
              // （ownShadowed:false）也算进「已回撤」。旧 payload 缺字段时由
              // shadowKindOf 按 revert 兼容回退。
              const seen = new Set()
              for (const mk of act) {
                // 0.23.0（深挖 S-2）：服务端 buildDerived 用 readReplaceOp 把 range
                // 覆盖成 {startSeq,endSeq}，而旧代码只读 {start,end} → 计数恒为 0。
                // 两种形状都兼容，并防御旧缓存里仍是 {start,end} 的情况。
                const rng = mk.range || {}
                const start = Number.isSafeInteger(rng.startSeq) ? rng.startSeq : Number.isSafeInteger(rng.start) ? rng.start : mk.seq
                const end = Number.isSafeInteger(rng.endSeq) ? rng.endSeq : Number.isSafeInteger(rng.end) ? rng.end : start
                for (const m of msgs) {
                  if (
                    m &&
                    typeof m.seq === 'number' &&
                    m.seq >= start &&
                    m.seq <= end &&
                    shadowKindOf(m) === 'revert'
                  ) {
                    seen.add(m.seq)
                  }
                }
              }
              setShadowCount(seen.size)
            })
            .catch(reason => {
              // 0.80.7：卸载/切会话或已有更新的成功落地后，旧请求的错误不得覆盖当前态。
              // 0.80.8：旧请求失败不得覆盖当前态（含新请求在途时的短暂错误）。
              if (!alive || reqSeq < landedSeqRef.current || reqSeq !== reqSeqRef.current) return
              // 0.39.1：判据可以用 `reason.status` 了（0.38.0 起 opsError 会挂 status）。
              // 真实服务端 404 的文案是 `session log not found`（不含「404」），只按文案
              // 匹配会让闸门恒 false → 会话被删/移走后每次 CHANGED/activity 都重打一次
              // 404（0.33.3 注释里「80s 9 次 404」要堵的就是这个口子）。
              const status = reason && reason.status
              if (status === 404 || /404/.test(String((reason && reason.message) || reason))) {
                goneRef.current = sessionId
                // 0.51.0（dock-audit D2）：404 = 会话日志已不存在（被外部删除/移走/回收站
                // purge）。旧实现只设 goneRef，**保留上一次渲染出来的贴条行** —— 用户看到
                // 一个指向已删除会话的可点「恢复」按钮，点下去才 404。这里与 restoreRow
                // 的 404 分支同口径清空（摘行 + 收起 + 清计数），dock 立即消失。
                setLoadError(null)
                setMarkers([])
                setShadowCount(0)
                setOpen(false)
                return
              }
              // 0.80.7：非 404 失败（500/网络）不再静默保留旧 markers —— 显示本地化
              // 错误横幅 + 重试按钮；旧 markers 保留作上下文，但操作在错误态下禁用。
              setLoadError(errText(reason, t('panel.loadFail')))
            })
        }

        // F1（复审后重做）：宿主在 user/message(source.kind==='user') 时会
        // `ctx.emit("api-session/activity", id, event.time)`
        // （$B/dsh-api-session-controller/lib/index.js:2890-2896），客户端
        // :3624 收到后抬高 summary.updatedAt（:3002 case "activity"）——
        // 这是与服务端 markCommitted **完全同判据**的一等信号。
        //
        // 第一版用 MutationObserver 盯 DOM 属性，复审判定为次优：
        //  - 判据靠近似（data-chat-flow-kind / 13:input-message 会命中注入行）
        //  - 多挂第三个 body-subtree 观察器
        //  - ready 门控在首拉失败时永久失效
        // 本组件本就经 useSessions 读 summary（running 同源依赖），零新增依赖。
        loadRef.current = load
        load()

        return () => {
          alive = false
          loadRef.current = () => {}
          window.removeEventListener(CHANGED_EVENT, onChange)
          if (offXtab) offXtab()
        }
      }, [sessionId])

      // F1 主路径：宿主 activity 信号抬高 updatedAt → 重拉。
      // lastActivityRef 让 mount 那次（与初始值相等）不触发，避免开会话双请求。
      //
      // R2（复审推翻原「闪一下」定性，实为**弹窗可能一直不消失**）：
      //   宿主在 session.append 后**同步** emit api-session/activity
      //   （$B/dsh-api-session-controller/lib/index.js:2890-2896），而落盘是
      //   **异步批窗**（$B/dsh-session/lib/index.js:1406 "hot path never blocks
      //   on I/O"；persistence-jsonl:187 buffered/batchTimer）。
      //   我们的 GET 读磁盘 + derivedCache 按 mtimeMs+size 失效（index.js:376），
      //   拉取链 ≈30-150ms **几乎必然早于落盘** → 服务端 markCommitted 看不到
      //   新 user 消息 → committed 仍是 false。
      //   而 updatedAt 每条消息只跳变一次、scan 走 fetchRows 碰不到 markers、
      //   宿主输入也不发 CHANGED_EVENT —— **没有第二次触发**，弹窗会一直留到
      //   下一条消息或一次插件写操作。这正是用户原话的病灶。
      //   故：有界重试，直到 dock 清空或重试耗尽（每条消息最多 3 次 GET）。
      // R1（审计）：原为 `= undefined`，但若切会话时 activityAt **不变**
      // （同毫秒 createdAt / 都为 null 且新会话 summary 未进 store），
      // 下游 effect 的依赖未变 → 不执行 → 基线永远停在 undefined →
      // **用户切会话后的第一条消息撞上基线分支被吞，无任何 reload**（原 bug 上移一层）。
      // 重置到「当前」值：变了则基线=B（下游 B<=B 直接 return，不多拉）；
      // 没变则基线=null，下次真实跳变 `x <= null` 为 false → 正常 load。
      // ⚠️ 必须**只有一个** effect。上一版拆成「重置 + 判定」两段、且重置段的依赖
      // 带上了 activityAt —— 同一次 commit 里 React 按声明顺序 flush，重置先把基线
      // 写成当前值，判定再拿到 T(B,B) → next <= prev → **活动信号被 100% 吃掉**，
      // F1 主路径彻底哑火（第四轮架构复审实跑抓出）。判据必须是「sessionId 真的
      // 变了」（sessRef），而不是「依赖数组里出现了 activityAt」。
      //
      // R1 原目标同样要达成：切会话时基线重置为**新会话当前值**（而非 undefined）——
      // 置 undefined 时若 activityAt 不变，下游不执行、基线永远 undefined，
      // 切会话后用户第一条消息撞上「建基线」分支被吞。
      useEffect(() => {
        if (sessRef.current !== sessionId) {
          sessRef.current = sessionId
          lastActivityRef.current = activityAt // 切会话：以新会话当前值为基线
          return
        }
        const step = activityTransition(lastActivityRef.current, activityAt)
        lastActivityRef.current = step.baseline
        if (step.reload) loadRef.current()
      }, [sessionId, activityAt])

      // 行内反馈 4s 后淡出（toast 只是增强，宿主没提供 devkit 时这里是唯一反馈）
      useEffect(() => {
        if (!note) return undefined
        const timer = setTimeout(() => setNote(''), 4000)
        return () => clearTimeout(timer)
      }, [note])

      // 0.80.7：错误横幅（非 404 加载失败）与重试入口。404 已在 load 的 catch 中清空。
      // 0.80.9：重试期间按钮 aria-busy/aria-disabled（不用原生 disabled，避免焦点
      // 掉到 body）；同步防重避免连点重复 GET；成功/失败/切会话均复位。
      const retryLoad = () => {
        if (retrying || retryingRef.current) return
        retryingRef.current = true
        const startedSid = sidRef.current
        const token = ++retrySeqRef.current
        retryFocusIntentRef.current = true
        setRetrying(true)
        Promise.resolve()
          .then(() => {
            const retry = loadRef.current
            return typeof retry === 'function' ? retry() : undefined
          })
          .catch(() => {})
          .finally(() => {
            if (token !== retrySeqRef.current) return
            if (bareSessionId(sidRef.current) !== bareSessionId(startedSid)) return
            retryingRef.current = false
            setRetrying(false)
          })
      }
      const errorBanner = loadError
        ? React.createElement(
            'div',
            { className: 'mopsRdError', role: 'alert', 'aria-busy': retrying ? 'true' : undefined },
            React.createElement('span', { className: 'mopsRdErrorText' }, loadError),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'mopsRdRetry',
                ref: retryRef,
                'aria-busy': retrying ? 'true' : undefined,
                'aria-disabled': retrying ? 'true' : undefined,
                onClick: retryLoad,
              },
              t('panel.retry'),
            ),
          )
        : null

      // 0.19.0（spec §3.4）：去掉「markers 变化就自动折叠」。
      // 用户反馈：点开 dock 后一操作就被收回去，很烦。折叠状态只由用户
      // 点击 header / chevron 改变；恢复=重放的语义与文案保持不变。
      // 注意：不能整个删掉这个 useEffect 的「早退之前」位置约束 —— 这里只是
      // 不再写 setOpen(false)，Hooks 顺序不受影响（下方无其它 Hook 依赖它）。
      if (!markers || !markers.length) {
        if (!errorBanner) return null
        return React.createElement(
          'div',
          { className: 'mopsRd', role: 'region', 'aria-label': t('panel.loadFail'), ref: dockRef, tabIndex: -1 },
          errorBanner,
        )
      }

      // 0.39.0：丢弃（discard）——服务端早已支持「只停用标记、不重放」，但 UI 只有
      // 「恢复」。用户在「这段对话我不想要了、也不想它回到会话末尾」时无处可去
      // （只能留着贴条）。语义对应 opencode 的 revert.commit：放弃回撤内容。
      const discardAll = () => {
        if (restoring != null || running || loadError) return
        const targets = [...new Set((markers || []).map(m => m.seq))]
        if (!targets.length) return
        const stillCurrent = () => bareSessionId(sidRef.current) === bareSessionId(sessionId)
        const inFlightKey = bareSessionId(sessionId) + ':discard'
        if (RESTORE_IN_FLIGHT.has(inFlightKey)) return
        RESTORE_IN_FLIGHT.add(inFlightKey)
        discardFocusIntentRef.current = 'head'
        setConfirmDiscard(false)
        setRestoring('discard')
        setNote('')
        const doneText = t('dock.discardDone')
        Promise.resolve()
          .then(async () => {
            for (const seq of targets) {
              // 0.80.3（P2-8）：走统一写出口（15s 自适应超时 + 503 一次退避重试），
              // 每个 marker 一个独立 opId（同一 opId 不同参数会被服务端幂等表拒绝）。
              const r = await postWithLockRetry(
                '/api/message-ops/restore',
                { sessionId, seq, discard: true },
                { opId: newOpId() },
              )
              if (!r.ok) throw opsError(r.status, r.data)
            }
            return targets.length
          })
          .then(() => {
            notifyDone(doneText)
            if (!stillCurrent()) return
            setNote(doneText)
            setMarkers([])
            setShadowCount(0)
            setOpen(false)
            emitChanged({ sessionId, kind: 'discard' })
            if (__refreshSurface) __refreshSurface(sessionId)
          })
          .catch(reason => {
            const status = reason && reason.status
            const isGone = status === 404
            const text = status === 409 ? t('dock.stale') : errText(reason, t('errorPrefix'))
            notifyDone(text, 'error')
            if (!stillCurrent()) return
            setNote(text)
            if (isGone) {
              setMarkers([])
              setShadowCount(0)
              setOpen(false)
            }
            if (isGone || status === 409) emitChanged()
          })
          .finally(() => {
            RESTORE_IN_FLIGHT.delete(inFlightKey)
            if (stillCurrent()) setRestoring(prev => (prev === 'discard' ? null : prev))
          })
      }

      const restoreRow = row => {
        if (restoring != null || running || loadError) return
        const stillCurrent = () => bareSessionId(sidRef.current) === bareSessionId(sessionId)
        const displayKey = rowKey(row)
        // 0.80.8：防重集合必须按会话隔离 —— 旧 key 只有 seq:upTo，跨会话同 key
        // 在途时另一个会话的恢复会被静默跳过。
        const key = bareSessionId(sessionId) + ':' + displayKey
        if (RESTORE_IN_FLIGHT.has(key)) return
        RESTORE_IN_FLIGHT.add(key)
        setRestoring(displayKey)
        const opId = newOpId()
        Promise.resolve()
          .then(() =>
            // 0.80.3（P2-8）：统一走 postWithLockRetry（自适应超时 + 503 一次退避），
            // 带 opId 让服务端幂等表识别「同一次恢复动作」的重试。
            postWithLockRetry(
              '/api/message-ops/restore',
              row.upTo != null ? { sessionId, seq: row.seq, upToSeq: row.upTo } : { sessionId, seq: row.seq },
              { opId },
            ),
          )
          .then(async r => {
            if (!r.ok) throw opsError(r.status, r.data)
            const data = r.data
            const doneText = t('done.restore', {
              n: String(data.restoredCount != null ? data.restoredCount : '?'),
              s: String(data.skipped != null ? data.skipped : 0),
            })
            notifyDone(doneText)
            if (!stillCurrent()) return
            setNote(doneText)
            // 0.30.0：复位只留在 finally —— 重拉（约 30–150ms）窗口内按钮不能再次可点，
            // 否则连点会重复重放同一批消息。
            // 0.5.0：恢复后重建会话视图（重放消息立即可见）
            // 0.26.0：统一走 safeOpenSession（失败 warn —— 审计 §2.3 指出的 6 处吞错之一）
            // F2：POST 期间用户可能已切到别的会话（组件不取消在途 promise）。
            // 切走了就别 openSession 把人拽回 A —— 反馈照常给，视图不动。
            if (!stillCurrent() || bareSessionId(__currentSessionId) !== bareSessionId(sessionId)) {
              setNote(doneText)
              return
            }
            safeOpenSession(sessionId, 'dock-restore')
            // 0.9.1：重放的消息带**新 seq**，被恢复的行必须解除 hidden；dock 的
            // marker 列表要按权威数据重算（restoreComplete 会变 true）后重拉。
            emitChanged({ sessionId, kind: 'restore' })
            // 0.25.0（手感）：三连 [150,700,1600] 改成「立即一次」（__refreshSurface
            // 自带 300ms 尾随防抖）。恢复是**重放**语义：重放出来的消息带新 seq，
            // 被恢复的行必须解除 hidden —— 这条兜底路径必须留，只是不再让用户白等。
            if (__refreshSurface) __refreshSurface(sessionId)
            // F8：本地先摘掉这一行（给即时反馈，且重拉失败时不留下可点的死行）。
            setMarkers(prev => (prev ? prev.filter(m => m.seq !== row.seq) : prev))
            // 0.80.19：按会话判断写代际 —— 无关会话的 stage/缓存作废不得跳过本次直读；
            // 本会话写代际变化（或全局清全部）仍然作废这次直读。
            const restoreGen = panelMessagesWriteSnapshot(sessionId)
            const restoreReqSeq = reqSeqRef.current
            const fresh = await fetchMessagesJson('/api/message-ops/messages?sessionId=' + encodeURIComponent(sessionId)).catch(() => null)
            // 0.80.6：等待期间用户可能已切到别的会话；旧会话的 marker 不得写进新会话视图。
            if (!stillCurrent() || bareSessionId(__currentSessionId) !== bareSessionId(sessionId)) return
            // 0.80.18：等待期间又发生写操作/新一轮刷新时，这次直读可能是写前响应：
            // 不得拿过期行表覆盖更新的 markers（由其触发的重拉负责落地）。
            if (panelMessagesWriteSnapshot(sessionId) !== restoreGen || reqSeqRef.current !== restoreReqSeq) return
            if (fresh && fresh.ok) setMarkers(activeMarkers(fresh.messages || []))
            else loadRef.current()
          })
          .catch(reason => {
            const status = reason && reason.status
            const isStale = status === 409 || /409/.test(String(reason.message || ''))
            const isGone = status === 404
            const text = isStale ? t('dock.stale') : errText(reason, t('errorPrefix'))
            notifyDone(text, 'error')
            if (!stillCurrent()) return
            setNote(text)
            // 409（标记已被后续回撤取代 / 已恢复）时这一行已经失效：重拉列表把它摘掉，
            // 否则用户会对着一个点了就报错的死按钮继续点。
            // 0.36.2（ui-errors P3-1）：404 = 会话日志已不存在（被外部删除/移走）。
            // 与 409 同分支摘行，并直接隐藏 dock —— 否则留下一个点了就报错的死行。
            if (isStale || isGone) emitChanged()
            if (isGone) {
              setMarkers([])
              setShadowCount(0)
              setOpen(false)
            }
          })
          .finally(() => {
            RESTORE_IN_FLIGHT.delete(key)
            if (stillCurrent()) setRestoring(prev => (prev === displayKey ? null : prev))
          })
      }

      const cancelDiscard = () => {
        discardFocusIntentRef.current = 'link'
        setConfirmDiscard(false)
      }

      const onConfirmKeyDown = e => {
        if (!confirmDiscard || !e) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          cancelDiscard()
          return
        }
        if (e.key !== 'Tab') return
        const buttons = [discardDangerRef.current, discardCancelRef.current].filter(Boolean)
        if (!buttons.length) return
        const active = typeof document !== 'undefined' ? document.activeElement : null
        const first = buttons[0]
        const last = buttons[buttons.length - 1]
        const focus = el => {
          if (el && typeof el.focus === 'function') el.focus()
        }
        if (!buttons.includes(active)) {
          e.preventDefault()
          e.stopPropagation()
          focus(e.shiftKey ? last : first)
          return
        }
        if (e.shiftKey && active === first) {
          e.preventDefault()
          e.stopPropagation()
          focus(last)
        } else if (!e.shiftKey && active === last) {
          e.preventDefault()
          e.stopPropagation()
          focus(first)
        }
      }

      // 0.5.2（P2）：标题报「被遮蔽消息数」而非标记数——一个 revert 可遮蔽数百条。
      // 0.33.3（ui-live P2-1）：恢复是重放，遮蔽数**不会**随恢复减少，而展开行是按
      // 「待恢复轮」列的 —— 只看 26 却只有 3 行会被读成 23 条丢了。有 pending 时
      // 标题同时报「待恢复轮 + 仍遮蔽条数」，把两个口径分开。
      const pendingTurns = (markers || []).reduce(
        (n, mk) => n + (Array.isArray(mk.pendingTurns) ? mk.pendingTurns.length : 0),
        0,
      )
      const label =
        pendingTurns > 0
          ? t('dock.titlePending', { n: String(pendingTurns), m: String(shadowCount) })
          : shadowCount > 0
            ? t('dock.title', { n: String(shadowCount) })
            : t('dock.titleTurns', { n: String(markers.length) })

      // 0.8.0：行 = 待恢复"轮"（对齐 opencode 按轮步进）；无可重放轮的标记
      // 保留旧式整段行（空区间 → 停用 notice 路径）。restoring 键区分同标记多轮。
      const rowKey = row => (row.upTo != null ? row.seq + ':' + row.upTo : String(row.seq))
      const rowEl = row =>
        React.createElement(
          'div',
          { key: rowKey(row), className: 'mopsRdRow' },
          React.createElement('span', { className: 'mopsRdRowText', title: dockRowText(row) }, dockRowText(row)),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'mopsRdRestore',
              disabled: restoring != null || running || !!loadError,
              // 运行中/加载失败禁用时 title 必须说「为什么不能点」，而不是继续讲恢复语义（RD-1）。
              // 0.10.2 专家组评估结论：唯一「严重度=高」的真实缺口是 restore 为**重放**语义 ——
              // 消息带新 seq 落到会话末尾，**不会回到原位**（引擎 SurfaceOp 只有 append/replace，
              // 不存在解除遮蔽的原语）。用户点下去看到消息"搬家到底部"会以为出 bug，
              // 所以把语义写在按钮上，别让人靠猜。
              title: loadError ? loadError : running ? t('panel.running') : t('dock.restoreHint'),
              onClick: () => restoreRow(row),
            },
            restoring === rowKey(row) ? t('dock.restoring') : t('dock.restore'),
          ),
        )
      const dockRows = []
      for (const mk of markers || []) {
        // 0.14.0（dock 文案修复）：`mk.snippet` 是 **marker 自己**的正文 ——
        // 也就是「[消息回滚] 已回滚到 seq N…」这句拼接文案本身。
        // 用户看到「#3417 · [消息回滚] 已回滚到 seq 3410…」，点「恢复」后
        // 日志里又落一条遮蔽 marker 自己的空 replace（实测 5 次）。
        // 正确口径：这一行代表的是「被 marker 遮蔽的那段对话」，文案必须取自
        // range 区间里的真实内容；区间取不到才显示序号。
        const rng = mk.range && Number.isSafeInteger(mk.range.startSeq) ? mk.range : null
        // 预览文案必须描述「被遮蔽的那段」，不能是 marker 自己的 notice 文本。
        // 区间退化成单点且恰好是另一条 marker 时，这条 marker 是**冗余生成**的，
        // 直接标出来，别让用户以为它是一轮真实对话。
        const span = rng ? (rng.endSeq > rng.startSeq ? 'seq ' + rng.startSeq + '..' + rng.endSeq : '#' + rng.startSeq) : ''
        const rangeSnippet = span
        // 0.80.6：pendingTurns 来自网络响应，非法项（null/非对象/缺安全整数 upTo）
        // 会让渲染抛错或生成点了就失败的死行 —— 跳过它们，只渲染可恢复的轮。
        const pendingTurns = Array.isArray(mk.pendingTurns)
          ? mk.pendingTurns.filter(t => t && typeof t === 'object' && Number.isSafeInteger(t.upTo))
          : []
        if (pendingTurns.length > 0) {
          for (const t of pendingTurns) {
            const preview = String(t.preview == null ? '' : t.preview)
            dockRows.push({
              seq: mk.seq,
              upTo: t.upTo,
              preview,
              snippet: preview + (Number.isSafeInteger(t.count) && t.count > 1 ? ' (+' + (t.count - 1) + ')' : ''),
            })
          }
        } else if (rng) {
          dockRows.push({ seq: mk.seq, preview: rangeSnippet, snippet: rangeSnippet, rangeStart: rng.startSeq, rangeEnd: rng.endSeq })
        }
      }

      // 没有任何可恢复行（老版本/外部写入的、没有 range 的 marker）→ 整个贴条不渲染，
      // 否则用户点开的是一个空盒子。
      if (dockRows.length === 0) {
        if (!errorBanner) return null
        return React.createElement(
          'div',
          { className: 'mopsRd', role: 'region', 'aria-label': t('panel.loadFail'), ref: dockRef, tabIndex: -1 },
          errorBanner,
        )
      }
      // 折叠态预览 = 第一条待恢复轮的内容（不是 marker 自己的「[消息回滚] …seq N」notice）。
      const preview = dockPreviewOf(dockRows)

      // 装饰性 chevron：展开/收起由头部 button 负责（避免嵌套交互元素）
      const chevron = React.createElement(
        'span',
        { className: 'mopsRdChevron' },
        React.createElement(
          'svg',
          {
            width: 14,
            height: 14,
            viewBox: '0 0 16 16',
            fill: 'none',
            'aria-hidden': 'true',
            focusable: 'false',
            // 折叠态朝下（点它展开）、展开态朝上（点它收起）—— 旧实现是反的。
            style: { transform: open ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform .15s ease' },
          },
          React.createElement('path', {
            d: 'M4 6l4 4 4-4',
            stroke: 'currentColor',
            strokeWidth: 1.3,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          }),
        ),
      )

      return React.createElement(
        'div',
        { className: 'mopsRd', role: 'region', 'aria-label': label, ref: dockRef },
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'mopsRdHead',
            ref: headRef,
            // 头部自己就是展开/收起控件：键盘可达、有 aria-expanded/aria-controls；
            // chevron 只是装饰（aria-hidden），避免嵌套交互元素。
            'aria-expanded': open,
            // 列表只在展开时挂载：折叠态不得输出指向不存在节点的 aria-controls。
            'aria-controls': open ? LIST_ID : undefined,
            onClick: () => {
              if (open) {
                discardFocusIntentRef.current = null
                setConfirmDiscard(false)
              }
              setOpen(v => !v)
            },
          },
          React.createElement(
            'span',
            { className: 'mopsRdIcon' },
            React.createElement(
              'svg',
              { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
              React.createElement('path', {
                d: 'M2.5 8a5.5 5.5 0 1 0 1.6-3.9',
                stroke: 'currentColor',
                strokeWidth: 1.2,
                strokeLinecap: 'round',
              }),
              React.createElement('path', {
                d: 'M2.2 2.8v3h3',
                stroke: 'currentColor',
                strokeWidth: 1.2,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              }),
            ),
          ),
          React.createElement('span', { className: 'mopsRdLabel' + (open ? ' mopsRdLabelCollapsed' : '') }, label),
          open ? null : React.createElement('span', { className: 'mopsRdPreview', title: preview }, preview),
          React.createElement('span', { className: 'mopsRdChevronWrap', 'aria-hidden': 'true' }, chevron),
        ),
        errorBanner,
        note
          ? React.createElement('div', { className: 'mopsRdNote', role: 'status' }, note)
          : null,
        open ? React.createElement('div', { id: LIST_ID, className: 'mopsRdList' }, dockRows.map(rowEl)) : null,
        open
          ? React.createElement(
              'div',
              { className: 'mopsRdFoot' },
              confirmDiscard
                ? React.createElement(
                    'div',
                    {
                      className: 'mopsRdConfirm',
                      role: 'alertdialog',
                      'aria-label': t('dock.discardYes'),
                      ref: confirmBoxRef,
                      onKeyDown: onConfirmKeyDown,
                    },
                    React.createElement('span', { className: 'mopsRdConfirmText' }, t('dock.discardConfirm', { n: String(shadowCount) })),
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'mopsRdDanger',
                        ref: discardDangerRef,
                        disabled: restoring != null || running || !!loadError,
                        onClick: discardAll,
                      },
                      restoring === 'discard' ? t('dock.discarding') : t('dock.discardYes'),
                    ),
                    React.createElement(
                      'button',
                      { type: 'button', className: 'mopsRdCancel', ref: discardCancelRef, onClick: cancelDiscard },
                      t('dock.discardCancel'),
                    ),
                  )
                : React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'mopsRdDiscardLink',
                      ref: discardLinkRef,
                      disabled: restoring != null || running || !!loadError,
                      title: loadError ? loadError : t('dock.discardHint'),
                      onClick: () => {
                        if (restoring != null || running || loadError) return
                        discardFocusIntentRef.current = null
                        setConfirmDiscard(true)
                      },
                    },
                    t('dock.discardLink'),
                  ),
            )
          : null,
      )
    }
