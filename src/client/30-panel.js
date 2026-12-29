    // ══ 30-panel · 操作面板（列表 / 全文预览 / 回撤 / 删除 / 分叉 / 会话删除） ══

    /**
     * 0.80.7：复制文本到剪贴板（面板会话 ID chip）。优先 navigator.clipboard，
     * 权限拒绝/非安全上下文时回退旧式 execCommand('copy')，临时 textarea 无论
     * 成功失败都在 finally 移除，不残留 DOM 节点。
     * @param value - 要复制的文本
     * @returns 成功 resolve；两条路径都失败时 reject
     */
    async function copyTextWithFallback(value) {
      const text = String(value)
      let clipboardError = null
      const clip =
        (typeof window !== 'undefined' && window && window.navigator && window.navigator.clipboard) ||
        (typeof navigator !== 'undefined' && navigator && navigator.clipboard) ||
        null
      if (clip && typeof clip.writeText === 'function') {
        try {
          await clip.writeText(text)
          return
        } catch (error) {
          clipboardError = error
        }
      }
      const doc = typeof document !== 'undefined' ? document : null
      if (!doc || !doc.body || typeof doc.createElement !== 'function') {
        throw clipboardError || new Error('clipboard unavailable')
      }
      const area = doc.createElement('textarea')
      area.value = text
      if (typeof area.setAttribute === 'function') area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.top = '0'
      area.style.left = '-9999px'
      area.style.opacity = '0'
      let attached = false
      try {
        doc.body.appendChild(area)
        attached = true
        if (typeof area.focus === 'function') {
          try {
            area.focus()
          } catch {
            /* 聚焦失败仍尝试 execCommand */
          }
        }
        if (typeof area.select === 'function') area.select()
        const copied = typeof doc.execCommand === 'function' && doc.execCommand('copy')
        if (!copied) throw clipboardError || new Error('copy refused')
      } finally {
        if (attached) {
          try {
            if (area.parentElement === doc.body) doc.body.removeChild(area)
            else if (typeof area.remove === 'function') area.remove()
          } catch {
            try {
              doc.body.removeChild(area)
            } catch {
              /* 已移除 */
            }
          }
        }
      }
    }
    /**
     * 面板 Esc 的分层决策：busy 期间忽略 → 先退确认层 → 再清搜索 → 最后才关面板。
     * 抽成纯函数是为了能真执行断言（原先埋在 onKey 闭包里，零测试）。
     * @param {{busy: boolean, confirmDelete: boolean, confirmAction: string|null, query: string}} state
     * @returns {'ignore'|'closeConfirm'|'cancelAction'|'clearQuery'|'close'}
     */
    function panelEscapeAction(state) {
      const s = state || {}
      if (s.busy) return 'ignore'
      if (s.confirmDelete) return 'closeConfirm'
      if (s.confirmAction) return 'cancelAction'
      if (s.query && String(s.query).trim()) return 'clearQuery'
      return 'close'
    }

    /**
     * 0.80.17：元素能否作为面板关闭时的焦点归还目标（已卸载 / 失能 / 隐藏的不算）。
     * 与 merged client 的 `canRestoreFocus` 同口径：移动端触摸点按不会先把焦点
     * 交给按钮，因此打开入口必须显式传入触发元素，并在这里做可用性校验。
     * @param {*} el 候选元素
     * @returns {boolean}
     */
    function canRestorePanelFocus(el) {
      if (!el || el.isConnected === false || el.disabled === true || typeof el.focus !== 'function') return false
      if (typeof el.tagName === 'string' && el.tagName.toUpperCase() === 'BODY') return false
      if (el.hidden === true) return false
      if (
        typeof el.getClientRects === 'function'
        && el.getClientRects().length === 0
        && typeof el.offsetWidth === 'number'
        && !(el.offsetWidth > 0)
        && !(el.offsetHeight > 0)
      ) return false
      return true
    }

    /**
     * 遮蔽归属三分：回滚/删除（revert）、编辑替换（edit）、宿主压缩/重写（host）。
     * 旧 payload 缺 `ownShadowed` 且 `shadowed=true` 时回退为 revert；只有显式
     * `ownShadowed:false` 才归 host。
     * @param {{shadowed?: boolean, editShadowed?: boolean, ownShadowed?: boolean}|null} m
     * @returns {'edit'|'revert'|'host'|null}
     */
    function shadowKindOf(m) {
      if (!m || m.shadowed !== true) return null
      if (m.editShadowed === true) return 'edit'
      if (m.ownShadowed === true || m.ownShadowed === undefined) return 'revert'
      return 'host'
    }

    /**
     * 行徽标的本地化文案。
     * @param {(key: string) => string} t 字典函数
     * @param {'edit'|'revert'|'host'|null} kind 归属
     * @returns {string}
     */
    function shadowBadgeText(t, kind) {
      if (kind === 'edit') return t('panel.editedBadge')
      if (kind === 'host') return t('panel.hostShadowedBadge')
      return t('panel.shadowedBadge')
    }

    /**
     * 详情 meta 的本地化文案（revert 用详情词 `panel.shadowed`）。
     * @param {(key: string) => string} t 字典函数
     * @param {'edit'|'revert'|'host'|null} kind 归属
     * @returns {string}
     */
    function shadowDetailText(t, kind) {
      if (kind === 'edit') return t('panel.editedBadge')
      if (kind === 'host') return t('panel.hostShadowedBadge')
      return t('panel.shadowed')
    }

    /**
     * 嵌套确认层的**背景隔离**：沿 `layer → root` 的祖先链，把每一层里不在链上的
     * 兄弟节点设 `inert` + `aria-hidden="true"`，链本身（含确认层）保持可用。
     *
     * 为什么不直接隐藏「面板内容容器」：整会话删除确认层是容器外的覆盖层，直接
     * 隐藏内容容器即可；但单条动作确认层是详情区里**就地展开**的行内块，整体隐藏
     * 内容容器会连它一起废掉。逐层隐藏兄弟是两种层级的统一做法，且不改任何布局
     * （`inert` / `aria-hidden` 都不产生盒子，也不改变尺寸与滚动）。
     *
     * 每个节点先记录原值，返回的还原函数逐节点精确恢复：原先没有属性的移除属性，
     * 原先有值的原样写回（包括 `aria-hidden="false"` 这种显式值）。
     * @param {Element} layer 确认层根节点
     * @param {Element} root 隔离范围的根；root 本身不会被隐藏，也不向上越界
     * @returns {null|(() => void)} 还原函数；layer 不在 root 内时返回 null（不动 DOM）
     */
    function isolateOutsideChain(layer, root) {
      if (!layer || !root || layer === root) return null
      const chain = new Set()
      let el = layer
      while (el && el !== root) {
        chain.add(el)
        el = el.parentElement
      }
      // layer 不在 root 子树里（或 DOM 尚未提交）：什么都不做，绝不误伤别处节点。
      if (el !== root || chain.size === 0) return null
      const hidden = []
      for (const node of chain) {
        const parent = node.parentElement
        if (!parent || !parent.children) continue
        for (const sib of Array.from(parent.children)) {
          if (sib === node || chain.has(sib)) continue
          hidden.push({
            node: sib,
            inert: sib.getAttribute('inert'),
            aria: sib.getAttribute('aria-hidden'),
          })
          sib.setAttribute('inert', '')
          sib.setAttribute('aria-hidden', 'true')
        }
      }
      return () => {
        for (const item of hidden) {
          if (item.inert === null) item.node.removeAttribute('inert')
          else item.node.setAttribute('inert', item.inert)
          if (item.aria === null) item.node.removeAttribute('aria-hidden')
          else item.node.setAttribute('aria-hidden', item.aria)
        }
      }
    }

    /**
     * 「这行是恢复重放出的副本」的说明文案：行 title / aria-label / 详情区共用一句。
     * 旧日志的副本可能没有来源 seq（服务端显式落 null），此时说「未知」，不伪造 #null。
     * @param {(key: string, vars?: object) => string} t 字典函数
     * @param {number|null|undefined} from 原件 seq（服务端 `replayedFrom`）
     * @returns {string} 本地化说明
     */
    function replayCopyText(t, from) {
      return Number.isSafeInteger(from) ? t('panel.replayedFrom', { seq: String(from) }) : t('panel.replayedUnknown')
    }

    /**
     * 行可访问名称里的角色词。可见列仍用 U/A/T 单字母代码（宽度预算不变），
     * 但读屏在中文界面里念英文 "user/assistant" 是外语噪音 —— 用字典词。
     * 未知角色原样透出：宁可念英文，也不静默吞掉一个角色。
     * @param {(key: string) => string} t 字典函数
     * @param {string} role 行角色
     * @returns {string} 本地化角色词
     */
    function roleLabel(t, role) {
      if (role === 'user') return t('panel.user')
      if (role === 'assistant') return t('panel.assistant')
      if (role === 'tool') return t('panel.tool')
      return role || ''
    }

    // 副本徽标是行内 span：字号/颜色/边框全部沿用面板既有 --dsw-* 令牌与 10px 刻度，
    // 不声明高度、不用绝对定位 —— 虚拟行高（PANEL_ROW_H=46px）必须保持不变。
    const REPLAY_BADGE_STYLE = {
      display: 'inline-block',
      flex: 'none',
      marginRight: 6,
      padding: '0 4px',
      border: '1px solid var(--dsw-alias-border-l2,#d8d8d8)',
      fontSize: 10,
      lineHeight: 1,
      color: 'var(--dsw-alias-label-secondary,#6b6b70)',
      whiteSpace: 'nowrap',
      verticalAlign: 'middle',
    }

    /**
     * 回收站动作失败里，哪些 HTTP 状态说明「本地这一行已经不是服务端的事实」。
     *
     * 回收站列表是**快照**：条目可能已被别的客户端恢复/永久删除（404，服务端若改用
     * Gone 语义则是 410），或已不可操作（409：清单损坏、恢复中断、宿主仍占用）。
     * 这类错误只报横幅不重拉，本端就会留下一行「点了必报错」的死行，用户反复点
     * 也永远失败。500 / 网络 / 超时是暂时性错误，列表本身仍然有效 —— 重拉只会
     * 把好数据换成错误态，故不重拉。
     */
    const isTrashEntryStale = reason => {
      const status = reason && reason.status
      return status === 404 || status === 409 || status === 410
    }

    /**
     * 校验并归一服务端 stage 摘要（0.80.6）。
     * 非对象 / 未知 kind / 非安全整数 seq 的响应一律视为「没有 stage」，
     * 不得渲染待提交横幅、提交按钮或把未知 kind 当成 revert 叠加到行表。
     * @param {*} stage 服务端 `stage` 字段
     * @returns {object|null}
     */
    const normalizeStaged = stage => {
      if (!stage || typeof stage !== 'object' || Array.isArray(stage)) return null
      const kind = stage.kind === 'revert' || stage.kind === 'delete' || stage.kind === 'restore' ? stage.kind : null
      if (!kind || !Number.isSafeInteger(stage.seq)) return null
      return {
        ...stage,
        kind,
        seq: stage.seq,
        upToSeq: Number.isSafeInteger(stage.upToSeq) ? stage.upToSeq : null,
      }
    }

    function OpsPanel(props) {
      const t = (props && props.t) || __t
      useLocaleRevision()
      const [open, setOpen] = useState(false)
      const [target, setTarget] = useState(null)
      const [state, setState] = useState('idle')
      const [loadError, setLoadError] = useState(null)
      const [messages, setMessages] = useState([])
      // 0.52.0：超大会话的只读尾窗（服务端 `partialReason:'log-too-large'`）。
      const [partialInfo, setPartialInfo] = useState(null)
      const [query, setQuery] = useState('')
      const [role, setRole] = useState('all')
      const [includeShadowed, setIncludeShadowed] = useState(false)
      const [picked, setPicked] = useState(null)
      const [detail, setDetail] = useState('')
      const [detailState, setDetailState] = useState('idle')
      // 0.55.0：这条全文是否来自只读尾窗（会话日志过大）。只加提示，不改变可用性。
      const [detailTailWindow, setDetailTailWindow] = useState(false)
      // MED-5：detail 是**全文**还是 snippet 回退？只有全文才允许就地编辑（笔）。
      const [tab, setTab] = useState('messages')
      const [hits, setHits] = useState(null)
      const [searching, setSearching] = useState(false)
      const [searchError, setSearchError] = useState(null)
      // 0.80.5：搜索响应 partialReason（如 derive-degraded）专用提示；与消息列表的
      // partialInfo 分开管理，避免互相覆盖。
      const [searchPartial, setSearchPartial] = useState(null)
      const [searchEpoch, setSearchEpoch] = useState(0)
      const [trash, setTrash] = useState([])
      const [trashState, setTrashState] = useState('idle')
      const [trashError, setTrashError] = useState(null)
      const [confirmDelete, setConfirmDelete] = useState(false)
      const [confirmTitle, setConfirmTitle] = useState('')
      const [deleteError, setDeleteError] = useState(null)
      const [confirmAction, setConfirmAction] = useState(null)
      // 0.66.0（opencode 级回撤）：服务端 stage 支持与当前待提交动作。
      // `stageSupported` 由 `/messages` 响应探测（旧服务端没有该字段 → 走原有直接写路径）。
      const [stageSupported, setStageSupported] = useState(false)
      const [staged, setStaged] = useState(null)
      const [purgeId, setPurgeId] = useState(null)
      // 0.64.0：回收站「延后删除」后的强制出口 —— 记住是哪一条 + 是否已进入确认态。
      const [deferredPurge, setDeferredPurge] = useState(null)
      const [forceArm, setForceArm] = useState(null)
      const [childId, setChildId] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState(null)
      // 0.33.3（ui-live P2-2）：动作错误与加载错误分开。旧实现共用一个 error，
      // 1s 后的静默重查成功会 setError(null)，把刚显示的 409 横幅清掉。
      const [actionError, setActionError] = useState(null)
      const [done, setDone] = useState('')
      // 0.56.0（a11y）：只有「面板内横幅」这一条反馈通道的结果（恢复/永久删除）才写这里
      // —— 回滚/分叉/删除另有 toast 播报，再写一遍就是同一结果播两次。
      const [announce, setAnnounce] = useState('')
      const [scrollTop, setScrollTop] = useState(0)
      const [viewport, setViewport] = useState(480)
      const listRef = useRef(null)
      const scrollRaf = useRef(null)
      const scrollRafCancelRef = useRef(null)
      const panelTimersRef = useRef(new Set())
      // 0.80.7：同帧多次 scroll 只排一次 rAF，但必须使用最后一次滚动位置。
      const scrollTopLatestRef = useRef(0)
      const searchRef = useRef(null)
      const panelRef = useRef(null)
      const scrimRef = useRef(null)
      const confirmRef = useRef(null)
      const actionConfirmRef = useRef(null)
      const triggerRef = useRef(null)
      const deleteBtnRef = useRef(null)
      const revertBtnRef = useRef(null)
      const deleteOneBtnRef = useRef(null)
      const detailReq = useRef(0)
      const loadSeqRef = useRef(0)
      const trashSeqRef = useRef(0)
      const searchSeqRef = useRef(0)
      const runningRecheckRef = useRef([])
      const openRef = useRef(false)
      const sessionRef = useRef(null)
      /** 外部广播触发的重拉：这次结果要用来纠正选中/详情（本站写操作不纠正）。 */
      const reconcileRef = useRef(false)
      const pickedRef = useRef(null)
      const roleRef = useRef('all')
      const includeShadowedRef = useRef(false)
      const queryRef = useRef('')
      const tabRef = useRef('messages')
      /** 外部（其它标签页）删除本面板会话时用的关闭出口（见 xtab 订阅）。 */
      const closeRef = useRef(null)
      openRef.current = open
      sessionRef.current = target && target.sessionId ? target.sessionId : null
      pickedRef.current = picked
      roleRef.current = role
      includeShadowedRef.current = includeShadowed
      queryRef.current = query
      tabRef.current = tab

      const clearRunningRechecks = useCallback(() => {
        for (const timer of runningRecheckRef.current) clearTimeout(timer)
        runningRecheckRef.current = []
      }, [])
      /** 0.80.8：取消已排程的滚动合批帧（rAF 或老宿主 setTimeout 兜底）。 */
      const cancelScrollFrame = useCallback(() => {
        const cancel = scrollRafCancelRef.current
        scrollRafCancelRef.current = null
        scrollRaf.current = null
        if (typeof cancel !== 'function') return
        try {
          cancel()
        } catch {
          /* 取消失败不影响后续状态 */
        }
      }, [])
      /** 0.80.8：面板内短延时定时器登记；关闭/切会话/卸载时统一清理，且关闭后不再执行。 */
      const schedulePanelTimer = useCallback((fn, ms) => {
        const id = setTimeout(() => {
          panelTimersRef.current.delete(id)
          if (!openRef.current) return
          fn()
        }, ms)
        panelTimersRef.current.add(id)
        return id
      }, [])
      const clearPanelTimers = useCallback(() => {
        for (const timer of panelTimersRef.current) clearTimeout(timer)
        panelTimersRef.current.clear()
      }, [])
      /** 当前查询的 hits 已失效但不需要立刻重跑（等待随后的 loadMessages 成功再 bump epoch）。 */
      const markSearchStale = useCallback(() => {
        if (!queryRef.current.trim() || tabRef.current !== 'messages') return
        setHits(null)
        setSearchError(null)
        setSearchPartial(null)
        setSearching(true)
      }, [])
      /** 数据发生变化：立即清掉当前查询的旧 hits 并重跑当前查询。 */
      const invalidateSearchHits = useCallback(() => {
        if (!queryRef.current.trim() || tabRef.current !== 'messages') return
        setHits(null)
        setSearchError(null)
        setSearchPartial(null)
        setSearching(true)
        setSearchEpoch(n => n + 1)
      }, [])

      useEffect(
        () => () => {
          clearRunningRechecks()
          clearPanelTimers()
          cancelScrollFrame()
        },
        [clearRunningRechecks, clearPanelTimers, cancelScrollFrame],
      )

      useEffect(() => {
        ensurePanelStyle()
        const handler = e => {
          const d = e && e.detail ? e.detail : {}
          // 0.80.17：优先采用入口显式传入的实际触发元素（触摸点按不一定聚焦按钮），
          // 不可用时才回退 document.activeElement；旧事件无 trigger 保持原行为。
          const detailTrigger = d.trigger && canRestorePanelFocus(d.trigger) ? d.trigger : null
          const captureTrigger = () => {
            if (detailTrigger) {
              triggerRef.current = detailTrigger
              return
            }
            const active = document.activeElement
            if (!panelRef.current || !panelRef.current.contains(active)) {
              triggerRef.current = active && canRestorePanelFocus(active) ? active : null
            }
          }
          // 0.54.0：回收站专用入口（shell.overlay 的胶囊）。没有 sessionId ——
          // 最后一个会话被删掉后用户也需要能进回收站把它恢复回来。
          if (d.trashOnly === true) {
            loadSeqRef.current += 1
            trashSeqRef.current += 1
            detailReq.current += 1
            searchSeqRef.current += 1
            clearRunningRechecks()
            clearPanelTimers()
            cancelScrollFrame()
            setTarget(null)
            setOpen(true)
            setTab('trash')
            setState('idle')
            setMessages([])
            setPartialInfo(null)
            setHits(null)
            setSearching(false)
            setSearchError(null)
            setSearchPartial(null)
            setPicked(null)
            setDetail('')
            setDetailState('idle')
            setTrashState('idle')
            setTrashError(null)
            setConfirmDelete(false)
            setConfirmAction(null)
            setPurgeId(null)
            setStaged(null)
            setStageSupported(false)
            setDeferredPurge(null)
            setForceArm(null)
            setError(null)
            setActionError(null)
            setDone('')
            setAnnounce('')
            scrollTopLatestRef.current = 0
            setScrollTop(0)
            captureTrigger()
            return
          }
          if (typeof d.sessionId !== 'string' || d.sessionId === '') return
          captureTrigger()
          notePanelSessionSwitch()
          loadSeqRef.current += 1
          trashSeqRef.current += 1
          detailReq.current += 1
          searchSeqRef.current += 1
          clearRunningRechecks()
          clearPanelTimers()
          cancelScrollFrame()
          setTarget({
            sessionId: d.sessionId,
            title: typeof d.title === 'string' ? d.title : null,
            running: d.running === true,
          })
          setOpen(true)
          setState('loading')
          setLoadError(null)
          setMessages([])
          setPartialInfo(null)
          setHits(null)
          setSearching(false)
          setSearchError(null)
          setSearchPartial(null)
          setQuery('')
          setRole('all')
          setIncludeShadowed(false)
          setPicked(null)
          setDetail('')
          setDetailState('idle')
          setTab('messages')
          setTrash([])
          setTrashState('idle')
          setTrashError(null)
          setConfirmDelete(false)
          setConfirmTitle('')
          setDeleteError(null)
          setConfirmAction(null)
          setPurgeId(null)
          setStaged(null)
          setStageSupported(false)
          setDeferredPurge(null)
          setForceArm(null)
          setChildId(null)
          setError(null)
          setActionError(null)
          setDone('')
          setAnnounce('')
          scrollTopLatestRef.current = 0
          setScrollTop(0)
        }
        window.addEventListener(EVENT, handler)
        return () => window.removeEventListener(EVENT, handler)
      }, [clearRunningRechecks, clearPanelTimers, cancelScrollFrame])

      // 0.33.3（ui-live P1-2）：面板是独立 slot，拿不到 sessionId；会话切换由 dock
      // 广播。继续开着等于「界面已是 B、面板还对 A 执行 revert/delete」——直接关闭。
      useEffect(() => {
        const onSession = e => {
          const next = e && e.detail ? e.detail.sessionId : null
          const cur = sessionRef.current
          if (!next || !cur) return
          if (bareSessionId(next) !== bareSessionId(cur)) {
            notePanelSessionSwitch()
            loadSeqRef.current += 1
            trashSeqRef.current += 1
            detailReq.current += 1
            clearRunningRechecks()
            clearPanelTimers()
            cancelScrollFrame()
            searchSeqRef.current += 1
            setOpen(false)
            setTarget(null)
            setStaged(null)
            setStageSupported(false)
            setDeferredPurge(null)
            setForceArm(null)
            setHits(null)
            setSearching(false)
            setSearchError(null)
            setSearchPartial(null)
            setPartialInfo(null)
          }
        }
        window.addEventListener(SESSION_EVENT, onSession)
        return () => window.removeEventListener(SESSION_EVENT, onSession)
      }, [clearRunningRechecks, clearPanelTimers, cancelScrollFrame])

      const sid = target && target.sessionId
      // PA-1：409 会把 target.running 锁成 true；面板没有轮询 → 用户停掉会话后按钮仍全灰。
      // overlay 槽不保证有 useSessions，故用有限次重查：1s/3s/8s 各拉一次 /messages，
      // loadMessages 会把 running 同步回权威值（停下来了就自动解锁）。

      const loadMessages = useCallback(
        async quiet => {
          if (!sid) return
          const requestId = ++loadSeqRef.current
          const requestSid = sid
          if (!quiet) {
            setState('loading')
            setLoadError(null)
          }
          try {
            // 0.58.0（since 增量）：同一会话重复打开只拉新增行。`loadPanelMessages`
            // 负责「带 since / 增量合并 / 失败或 full:true 降级为一次全量」，
            // 这里拿到的 `rows` 永远是**完整**行表（面板的统计/虚拟滚动/影响面都
            // 按全表算），`data` 仍是服务端响应（running/partial/session 从这里读）。
            const loaded = await loadPanelMessages(requestSid)
            if (requestId !== loadSeqRef.current || !loaded || loaded.stale === true) return
            const { data, rows: rawRows } = loaded
            const dataStage = normalizeStaged(data && data.stage)
            // 0.66.2：stage 由服务端下发摘要、客户端本地叠加（不破坏 since 增量）。
            const rows = applyStageToRows(rawRows, dataStage)
            setMessages(rows)
            // 0.66.0：服务端是否支持 stage（决定走「即时 stage」还是「直接写」）。
            // 0.66.5（F18）：每次加载都**按响应重设**（不只在 true 时置位）——
            // 切到另一个服务端/另一个宿主时能力标记必须跟着变，否则会一直走 stage 路径。
            setStageSupported(!!(data && data.stageSupported === true))
            // 每次打开/刷新都向服务端确认一次 stage 状态（`/messages` 里那份可能是
            // 增量响应里省略的，不能只靠它）。
            // 0.66.4（F7）：这次探测的**发起时刻**。若期间用户在本地新建了 stage
            //（`localStageAtRef` 更新），迟到的「没有 stage」响应不得把横幅擦掉 ——
            // 旧实现无条件 `setStaged(null)`，用户会看到行已隐藏、却没有任何可撤销入口。
            const probeAt = Date.now()
            const dropStaleStage = () =>
              setStaged(prev => (prev && prev.localAt && prev.localAt > probeAt ? prev : null))
            void fetchStageState(requestSid)
              .then(r => {
                if (requestId !== loadSeqRef.current) return
                if (!(r && r.ok)) {
                  // 0.80.3（P2-3）：探测失败/旧服务端无此端点不得留下旧 stage 横幅；
                  // 404/405 明确表示服务端没有 stage 能力 → 退回直接写路径。
                  if (r && (r.status === 404 || r.status === 405)) setStageSupported(false)
                  dropStaleStage()
                  return
                }
                const serverStage = normalizeStaged(r.data && r.data.stage)
                if (serverStage) {
                  setStaged(prev => {
                    // 本地更新的 stage 优先（服务端这份是更早的快照）
                    if (prev && prev.localAt && prev.localAt > probeAt) return prev
                    return { ...serverStage, fromServer: true, sessionId: requestSid }
                  })
                } else {
                  dropStaleStage()
                }
              })
              .catch(() => {
                if (requestId !== loadSeqRef.current) return
                dropStaleStage()
              })
            // 多客户端/刷新后同步：服务端 stage 才是权威，本地按它重建横幅。
            if (dataStage) {
              setStaged(prev => {
                if (prev && prev.localAt && prev.localAt > probeAt) return prev
                return {
                  kind: dataStage.kind,
                  seq: dataStage.seq,
                  upToSeq: dataStage.upToSeq,
                  fromServer: true,
                  sessionId: requestSid,
                }
              })
            } else {
              setStaged(prev => (prev && prev.fromServer ? null : prev))
            }
            // 只有外部广播触发的重拉才纠正选中：本站写操作自己的乐观更新保留
            // 选中与详情（用户点完回滚仍能看到「已回滚」的目标和影响提示）。
            if (reconcileRef.current) {
              reconcileRef.current = false
              const prev = pickedRef.current
              if (prev) {
                const live = rows.find(m => m && m.seq === prev.seq)
                const shown =
                  !!live &&
                  live.role !== 'system' &&
                  (roleRef.current === 'all' || live.role === roleRef.current) &&
                  (includeShadowedRef.current || !live.shadowed)
                if (shown) {
                  if (live !== prev) setPicked(live)
                } else {
                  detailReq.current += 1
                  setPicked(null)
                  setDetail('')
                  setDetailState('idle')
                  setConfirmAction(null)
                }
              }
            }
            // 0.55.0（漂移修复）：服务端 `partial` 有两种语义 ——
            //   ① `partialReason:'log-too-large'`：只读尾窗（写会被 413 拒绝）→ 必须禁用写；
            //   ② 裸 `partial:true`（>500 帧时 `derived.partial`，列表完整、写照常允许）
            //      → 只是「派生省了内存」，**不是**只读。
            // 旧实现把 ② 也当只读：任何 >500 帧的正常会话都会横幅「会话日志过大」且
            // 回滚/删除/恢复/分叉全灰，而服务端完全接受写。
            const readOnly = !!data && data.partial === true && data.partialReason === 'log-too-large'
            setPartialInfo(
              readOnly
                ? {
                    reason: data.partialReason,
                    rows: rows.length,
                    windowBytes: Number.isSafeInteger(data.partialWindowBytes) ? data.partialWindowBytes : null,
                  }
                : null,
            )
            setTarget(prev =>
              prev && prev.sessionId === requestSid
                ? {
                    ...prev,
                    running: data.running === true,
                    title:
                      prev.title ||
                      (data.session && typeof data.session.title === 'string' && data.session.title) ||
                      null,
                    expectedTitle:
                      (data.session && typeof data.session.confirmTitle === 'string' && data.session.confirmTitle) ||
                      prev.expectedTitle ||
                      prev.title ||
                      prev.sessionId,
                  }
                : prev,
            )
            setLoadError(null)
            setError(null)
            setState('ready')
            // 刷新后当前搜索的 hits 可能已过时：立即失效并重跑（query 为空时 no-op）。
            invalidateSearchHits()
          } catch (reason) {
            if (requestId !== loadSeqRef.current) return
            setPartialInfo(null)
            const message = timeoutText(reason, t('panel.loadFail'))
            if (quiet) setError(message)
            else {
              setLoadError(message)
              setState('error')
            }
            // 0.80.3 审计：外部刷新失败时 markSearchStale 已把 hits 清空并置 loading；
            // 这里必须重跑当前查询，否则搜索永久停在「搜索中…」。
            invalidateSearchHits()
          }
        },
        [sid, t, invalidateSearchHits],
      )

      useEffect(() => {
        if (!open || !sid) return
        loadMessages(false)
      }, [open, sid, loadMessages])

      // 409 之后的有限重查（1s/3s/8s）：loadMessages 会把 running 同步回权威值
      const scheduleRunningRecheck = useCallback(() => {
        // 0.80.3（P2-8）：重复 409 先清掉上一批未触发的重查，避免定时器累积。
        clearRunningRechecks()
        for (const ms of [1000, 3000, 8000]) {
          const timer = setTimeout(() => {
            runningRecheckRef.current = runningRecheckRef.current.filter(x => x !== timer)
            loadMessages(true).catch(() => {})
          }, ms)
          runningRecheckRef.current.push(timer)
        }
      }, [loadMessages, clearRunningRechecks])

      useEffect(() => {
        if (!open || tab !== 'messages') return
        const q = query.trim()
        const stamp = ++searchSeqRef.current
        if (!q) {
          setHits(null)
          setSearching(false)
          setSearchError(null)
          setSearchPartial(null)
          return
        }
        // 0.80.3（P2-5）：query/role 变化立即清空旧 hits 并标记加载，不等防抖/响应。
        setHits(null)
        setSearching(true)
        setSearchError(null)
        setSearchPartial(null)
        let cancelled = false
        const timer = setTimeout(() => {
          const url =
            '/api/message-ops/search?sessionId=' +
            encodeURIComponent(sid) +
            '&q=' +
            encodeURIComponent(q) +
            (role !== 'all' ? '&role=' + encodeURIComponent(role) : '') +
            '&limit=' +
            PANEL_SEARCH_LIMIT
          fetchWithTimeout(url, undefined, __readTimeoutMs)
            .then(readOpsJson)
            .then(r => {
              if (cancelled || stamp !== searchSeqRef.current) return
              if (!r.ok) throw opsError(r.status, r.data)
              setHits(
                Array.isArray(r.data.results)
                  ? r.data.results.filter(x => x && typeof x === 'object' && Number.isSafeInteger(x.seq))
                  : [],
              )
              setSearchError(null)
              setSearchPartial(
                r.data.partial === true
                  ? typeof r.data.partialReason === 'string' && r.data.partialReason
                    ? r.data.partialReason
                    : 'partial'
                  : null,
              )
            })
            .catch(reason => {
              if (cancelled || stamp !== searchSeqRef.current) return
              // 错误态不保留旧结果：清空 hits 再报错。
              setHits(null)
              setSearchError(errText(reason, t('panel.searchFail')))
              setSearchPartial(null)
            })
            .finally(() => {
              if (!cancelled && stamp === searchSeqRef.current) setSearching(false)
            })
        }, 200)
        return () => {
          cancelled = true
          clearTimeout(timer)
        }
      }, [open, tab, sid, query, role, t, searchEpoch])

      // 0.80.3（P2-5）：本页写操作/其它组件写盘广播 CHANGED → 当前搜索立即失效并重跑。
      const closeForDeletedSession = useCallback(
        e => {
          const d = e && e.detail
          const cur = sessionRef.current
          if (!d || d.kind !== 'session-delete' || !cur) return
          const ids = []
          if (typeof d.sessionId === 'string' && d.sessionId) ids.push(d.sessionId)
          if (Array.isArray(d.sessionIds)) {
            for (const raw of d.sessionIds) if (typeof raw === 'string' && raw) ids.push(raw)
          }
          const bareCur = bareSessionId(cur)
          if (ids.length > 0 && !ids.some(id => bareSessionId(id) === bareCur)) return
          loadSeqRef.current += 1
          trashSeqRef.current += 1
          detailReq.current += 1
          searchSeqRef.current += 1
          clearRunningRechecks()
          clearPanelTimers()
          cancelScrollFrame()
          setOpen(false)
          setTarget(null)
          setPicked(null)
          setDetail('')
          setDetailState('idle')
          setPartialInfo(null)
          setMessages([])
        },
        [clearRunningRechecks, clearPanelTimers, cancelScrollFrame],
      )
      useEffect(() => {
        if (!open) return undefined
        const onChanged = e => {
          closeForDeletedSession(e)
          invalidateSearchHits()
        }
        window.addEventListener(CHANGED_EVENT, onChanged)
        return () => window.removeEventListener(CHANGED_EVENT, onChanged)
      }, [open, invalidateSearchHits, closeForDeletedSession])

      const loadTrash = useCallback(async () => {
        const requestId = ++trashSeqRef.current
        setTrashState('loading')
        setTrashError(null)
        try {
          // 竞态门是组件语义（requestId 是 hook state），保留在调用点；
          // 只把「读响应体 + 校验 + 转文案」换成单点（审计 §2.4）。
          const r = await readOpsJson(await fetchWithTimeout('/api/message-ops/session/trash', undefined, __readTimeoutMs))
          if (requestId !== trashSeqRef.current) return
          if (!r.ok) throw opsError(r.status, r.data)
          setTrash(normalizeTrashEntries(r.data.entries))
          setTrashError(null)
          setTrashState('ready')
        } catch (reason) {
          if (requestId !== trashSeqRef.current) return
          setTrashError(errText(reason, t('panel.loadFail')))
          setTrashState('error')
        }
      }, [t])

      useEffect(() => {
        if (open && tab === 'trash') {
          setPurgeId(null) // 重新进入回收站 → 撤防（避免跨操作残留的二次确认态）
          loadTrash()
        }
      }, [open, tab, loadTrash])

      // 0.59.0：跨标签页失效同步。别的标签页/窗口写盘成功后经 BroadcastChannel
      // 广播 `{type:'changed'}`；本页**已打开**的面板据此重走一次 `/messages`
      // （面板行缓存还在时带 since —— 客户端读缓存与写操作无关，只有服务端发现
      // 前缀变化才回 full:true，所以这发请求天然是「能增量就增量」）。
      // 不可见标签页由总线延后到 visibilitychange（见 00-core 的
      // `subscribeXtabChanges`）；面板关闭即退订并 close 通道（重复开合不泄漏）。
      useEffect(() => {
        if (open !== true) return undefined
        return subscribeXtabChanges(change => {
          const cur = sessionRef.current
          // 广播带了会话维度且不是本面板的会话 → 与已打开的面板无关，不白刷。
          const ids = typeof xtabChangeIds === 'function' ? xtabChangeIds(change) : []
          if (cur && ids.length > 0 && !ids.some(id => id === bareSessionId(cur))) return
          // 其它标签页删除了本面板正在看的会话：宿主会关掉那个会话视图，但面板是
          // 独立 overlay，不会跟着关 —— 旧实现留下一个仍列出已删除会话旧行、按钮
          // 指向已不存在 seq 的浮层（它的 scrim 还会挡住回收站胶囊）。与本站删除
          // 自己时的收尾同口径：关面板。多 id/无 id 广播由 xtabChangeIds 判定。
          if (change && xtabChangeHasKind(change, 'session-delete') && cur) {
            if (closeRef.current) closeRef.current()
            return
          }
          if (tab === 'trash') loadTrash()
          else if (cur) {
            // 刷新数据期间旧 hits 已可能过时：先清掉并显示加载态，loadMessages
            // 成功后会 bump searchEpoch 重跑当前查询。
            markSearchStale()
            reconcileRef.current = true
            loadMessages(true).catch(() => {})
          }
        })
      }, [open, tab, loadMessages, loadTrash, markSearchStale])

      const close = useCallback(() => {
        if (busy) return
        loadSeqRef.current += 1
        trashSeqRef.current += 1
        detailReq.current += 1
        searchSeqRef.current += 1
        clearRunningRechecks()
        clearPanelTimers()
        cancelScrollFrame()
        setOpen(false)
        setTarget(null)
        setPicked(null)
        setConfirmDelete(false)
        setConfirmAction(null)
        setStaged(null)
        setStageSupported(false)
        setDeferredPurge(null)
        setForceArm(null)
        setHits(null)
        setSearching(false)
        setSearchError(null)
        setSearchPartial(null)
        setPartialInfo(null)
        setDeleteError(null)
        setLoadError(null)
        setTrashError(null)
      }, [busy, clearRunningRechecks, clearPanelTimers, cancelScrollFrame])
      closeRef.current = close

      const closeConfirm = useCallback(() => {
        if (busy === 'session-delete') return
        setConfirmDelete(false)
        setConfirmTitle('')
        setDeleteError(null)
        schedulePanelTimer(() => {
          const el = deleteBtnRef.current
          if (el && !el.disabled) el.focus()
          else if (panelRef.current) panelRef.current.focus()
        }, 0)
      }, [busy, schedulePanelTimer])

      const cancelAction = useCallback(() => {
        if (busy) return
        const mode = confirmAction
        setConfirmAction(null)
        schedulePanelTimer(() => {
          const targetRef = mode === 'revert' ? revertBtnRef.current : deleteOneBtnRef.current
          if (targetRef && !targetRef.disabled) targetRef.focus()
          else if (panelRef.current) panelRef.current.focus()
        }, 0)
      }, [busy, confirmAction, schedulePanelTimer])

      useEffect(() => {
        if (!open) return undefined
        const onKey = e => {
          if (e.key === 'Escape') {
            const action = panelEscapeAction({ busy, confirmDelete, confirmAction, query })
            if (action === 'ignore') return
            if (action === 'closeConfirm') return closeConfirm()
            if (action === 'cancelAction') return cancelAction()
            if (action === 'clearQuery') {
              setQuery('')
              clearPick()
              return
            }
            close()
          } else if (e.key === '/') {
            if (confirmDelete || confirmAction) return
            const el = e.target
            const tag = el && el.tagName
            if (el && (tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable)) return
            e.preventDefault()
            if (searchRef.current) searchRef.current.focus()
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open, busy, confirmDelete, confirmAction, query, close, closeConfirm, cancelAction])

      useEffect(() => {
        if (!open) return undefined
        if (!triggerRef.current) triggerRef.current = document.activeElement
        // 0.58.0（Chrome 真机验收）：先**同步**把焦点移进面板，再给背景设
        // `aria-hidden`。旧实现把聚焦放在 `setTimeout(0)` 里、隐藏却同步做，
        // 于是 focus 还留在触发按钮（属于被隐藏的祖先）上，Chrome 会拒绝该
        // `aria-hidden` 并打 warn（实测 2 条：centerCol 与 .mopsTrashChip 的祖先）。
        // 先移焦点后隐藏，语义与视觉都不变，且隐藏一定生效。
        try {
          if (searchRef.current) searchRef.current.focus()
          else if (panelRef.current) panelRef.current.focus()
        } catch (e) {
          console.warn('[message-ops] panel initial focus failed:', e)
        }
        // 仍保留一次延迟聚焦：搜索框可能在本帧之后才挂载（首帧渲染/懒挂载）。
        const timer = setTimeout(() => {
          if (searchRef.current && document.activeElement !== searchRef.current) searchRef.current.focus()
          else if (panelRef.current && !panelRef.current.contains(document.activeElement)) panelRef.current.focus()
        }, 0)
        const scrim = scrimRef.current
        const hidden = []
        // 0.11.8：槽位会把 scrim 挂进一个**只有 scrim 自己**的独立容器，
        // 于是「遍历 parent.children」永远遍历不到真实背景 —— inert 形同虚设
        // （实测：inert=false，Tab 能跑到背后的会话列表，读屏也读得到）。
        // 正确做法是从宿主挂载点（body 直接子节点）出发，把**包含 scrim 的那条
        // 祖先链之外**的兄弟节点全部隔离；祖先链本身不能 inert（会连面板一起废掉）。
        if (scrim && document.body) {
          const chain = new Set()
          for (let el = scrim; el && el !== document.body; el = el.parentElement) chain.add(el)
          for (const child of Array.from(document.body.children)) {
            if (chain.has(child)) continue
            if (child.tagName === 'SCRIPT' || child.tagName === 'STYLE' || child.tagName === 'LINK') continue
            hidden.push({ child, inert: child.hasAttribute('inert'), aria: child.getAttribute('aria-hidden') })
            child.setAttribute('inert', '')
            child.setAttribute('aria-hidden', 'true')
          }
          // 祖先链上的每一层：把**除当前链节点以外**的兄弟也隔离掉。
          // 典型结构 body > #root > ... > 槽位容器 > scrim，中途每层都可能带界面。
          for (const el of chain) {
            const parent = el.parentElement
            if (!parent || parent === document.body) continue
            for (const sib of Array.from(parent.children)) {
              if (sib === el || chain.has(sib)) continue
              if (sib.tagName === 'SCRIPT' || sib.tagName === 'STYLE' || sib.tagName === 'LINK') continue
              hidden.push({ child: sib, inert: sib.hasAttribute('inert'), aria: sib.getAttribute('aria-hidden') })
              sib.setAttribute('inert', '')
              sib.setAttribute('aria-hidden', 'true')
            }
          }
        }
        // 居中模态必须锁背景滚动：否则滚轮/触屏拖拽会把背后的会话列表滚走，
        // 关闭后视口停在别处。用 overflow:hidden 而非 position:fixed，
        // 后者会丢失滚动位置。保留原有内联值以便精确还原。
        const body = document.body
        const prevOverflow = body && body.style ? body.style.overflow : ''
        const prevPaddingRight = body && body.style ? body.style.paddingRight : ''
        let scrollbarW = 0
        try {
          scrollbarW = window.innerWidth - document.documentElement.clientWidth
        } catch {
          /* non-browser */
        }
        if (body && body.style) {
          body.style.overflow = 'hidden'
          // 为被隐藏的经典滚动条补回等宽内边距，避免整页横向跳动。
          if (scrollbarW > 0) {
            const base = Number.parseFloat(getComputedStyle(body).paddingRight) || 0
            body.style.paddingRight = base + scrollbarW + 'px'
          }
        }
        return () => {
          clearTimeout(timer)
          for (const item of hidden) {
            if (!item.inert) item.child.removeAttribute('inert')
            if (item.aria === null) item.child.removeAttribute('aria-hidden')
            else item.child.setAttribute('aria-hidden', item.aria)
          }
          if (body && body.style) {
            body.style.overflow = prevOverflow
            body.style.paddingRight = prevPaddingRight
          }
          if (openRef.current) return
          const trigger = triggerRef.current
          triggerRef.current = null
          // 0.80.17：触发元素在面板打开期间被卸载/隐藏/失能时不再强塞焦点
          // （例如删除最后一个回收站条目后胶囊消失），避免移动端误弹 composer 键盘。
          if (trigger && canRestorePanelFocus(trigger)) {
            // 0.80.10：回焦定时器纳入 panelTimersRef —— 面板卸载或立即重开时
            // clearPanelTimers() 能取消它，避免旧面板在卸载后延迟抢走焦点。
            const id = setTimeout(() => {
              panelTimersRef.current.delete(id)
              if (!canRestorePanelFocus(trigger)) return
              try {
                trigger.focus()
              } catch {
                /* detached trigger */
              }
            }, 0)
            panelTimersRef.current.add(id)
          }
        }
      }, [open, sid])

      useEffect(() => {
        if (!open) return undefined
        const onKeyDown = e => {
          if (e.key !== 'Tab') return
          const scope = confirmDelete ? confirmRef.current : confirmAction ? actionConfirmRef.current : panelRef.current
          if (!scope) return
          const nodes = focusablesIn(scope)
          if (!nodes.length) {
            e.preventDefault()
            scope.focus()
            return
          }
          const first = nodes[0]
          const last = nodes[nodes.length - 1]
          const active = document.activeElement
          if (active === scope || !scope.contains(active)) {
            e.preventDefault()
            const fallback = e.shiftKey ? last : first
            fallback.focus()
          } else if (e.shiftKey && active === first) {
            e.preventDefault()
            last.focus()
          } else if (!e.shiftKey && active === last) {
            e.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [open, confirmDelete, confirmAction])

      useEffect(() => {
        if (!open) return
        if (confirmDelete) {
          const input = confirmRef.current && confirmRef.current.querySelector('input')
          if (input) input.focus()
        } else if (confirmAction) {
          const first = actionConfirmRef.current && actionConfirmRef.current.querySelector('button')
          if (first) first.focus()
        }
      }, [open, confirmDelete, confirmAction])

      // 0.57.0（a11y）：嵌套确认层打开时，把确认层之外的面板内容对键盘与读屏一起隔离。
      // 旧实现只把 Tab 关在确认层作用域里，读屏的浏览模式（虚拟光标）不受 Tab 约束 ——
      // 仍能读到背后的消息列表、详情区、页脚与回收站条目，模态在可访问性树上失效。
      // 面板因此分两层：内容容器 `.mopsPanelBody` + 确认层容器 `.mopsConfirmLayer`。
      // 整会话删除确认层是内容容器之外的覆盖层 → 只隐藏内容容器；单条动作确认层是
      // 详情区里的行内块 → 沿祖先链隐藏兄弟（见 isolateOutsideChain 的说明）。
      // 关闭（确认/取消/Esc/切会话）时 effect 清理函数逐节点还原原值。
      useEffect(() => {
        if (!open) return undefined
        const panel = panelRef.current
        if (!panel || typeof panel.querySelector !== 'function') return undefined
        const content = panel.querySelector('.mopsPanelBody')
        let layer = null
        let root = null
        if (confirmDelete) {
          layer = panel.querySelector('.mopsConfirm')
          root = panel
        } else if (confirmAction) {
          layer = content && content.querySelector('.mopsActionConfirm')
          root = content
        }
        if (!layer || !root) return undefined
        return isolateOutsideChain(layer, root) || undefined
      }, [open, confirmDelete, confirmAction])

      // 0.50.0：`/search` 的投影不含 replayed/replayedFrom —— 用已加载的 compact 行
      // 按 seq 补齐，否则同一个副本在列表里带徽标、在搜索结果里又和真人发言一样。
      const replayBySeq = useMemo(() => {
        const map = new Map()
        for (const m of messages) {
          if (m && m.replayed === true) map.set(m.seq, Number.isSafeInteger(m.replayedFrom) ? m.replayedFrom : null)
        }
        return map
      }, [messages])
      const baseRows = useMemo(() => {
        if (!query.trim()) return messages
        const list = hits || []
        if (replayBySeq.size === 0) return list
        return list.map(h => (h && replayBySeq.has(h.seq) ? { ...h, replayed: true, replayedFrom: replayBySeq.get(h.seq) } : h))
      }, [query, hits, replayBySeq])
      // 0.33.4（perf-audit #2）：派生值进 useMemo。旧实现每次滚动 setScrollTop
      // 都触发一次渲染 → 全量 filter+sort（实测 50k 行 10–19ms/帧，超 16.7ms 预算）。
      const rows = useMemo(
        () =>
          baseRows
            .filter(m => m && m.role !== 'system' && (role === 'all' || m.role === role) && (includeShadowed || !m.shadowed))
            .sort((a, b) => b.seq - a.seq),
        [baseRows, role, includeShadowed],
      )
      // 0.72.0（面板可用性）：列表按**轮**分组。compact 载荷没有 turn 号，但有
      // `turnStartSeq`（同一轮内所有行相同）—— 用它分组。
      // ⚠️ 两个不同的东西要分开算：
      //   · **轮号**按时间顺序（ascending）编号，用户看到的是「第 N 轮」；
      //   · **分组头**按**显示顺序**（descending，最新在上）判断 —— 顶部的行才是这一组
      //     的第一行，否则标签会落到列表最底部那条最旧的消息上（实测：整轮只有一条
      //     记录时标签直接滚出屏幕）。
      const turnInfo = useMemo(() => {
        const numberOf = new Map() // turnStartSeq -> 1-based 轮号（时间顺序）
        let currentKey = null
        let n = 0
        const keyOf = m => (m.turnStartSeq === undefined || m.turnStartSeq === null ? 'x' + m.seq : String(m.turnStartSeq))
        // 0.80.9：rows 已按 seq 降序（显示顺序），倒序遍历即时间顺序 —— 省掉
        // rows.slice().sort() 的整表拷贝与 O(n log n) 排序。
        for (let i = rows.length - 1; i >= 0; i--) {
          const key = keyOf(rows[i])
          if (key !== currentKey) {
            currentKey = key
            n += 1
            numberOf.set(key, n)
          }
        }
        const heads = new Map() // 显示顺序里每组的首行 seq -> 轮号
        let prevKey = null
        for (const m of rows) {
          const key = keyOf(m)
          if (key !== prevKey) {
            heads.set(m.seq, numberOf.get(key) || 0)
            prevKey = key
          }
        }
        return { heads }
      }, [rows])
      /** 该行是否是「所在轮的第一行（按显示顺序）」。 */
      const isTurnStart = m => turnInfo.heads.has(m.seq)
      const activeIndex = picked ? rows.findIndex(m => m.seq === picked.seq) : -1

      const clearPick = () => {
        detailReq.current += 1
        setPicked(null)
        setDetail('')
        setDetailState('idle')
        setConfirmAction(null)
      }

      const scrollRowIntoView = index => {
        const el = listRef.current
        if (!el) return
        const top = index * PANEL_ROW_H
        const view = el.clientHeight || viewport
        let next = el.scrollTop
        if (top < next) next = top
        else if (top + PANEL_ROW_H > next + view) next = top + PANEL_ROW_H - view
        if (next !== el.scrollTop) {
          el.scrollTop = next
          scrollTopLatestRef.current = next
          setScrollTop(next)
        }
      }

      const handleListKeyDown = e => {
        if (!rows.length) return
        const page = Math.max(1, Math.floor(((listRef.current && listRef.current.clientHeight) || viewport) / PANEL_ROW_H) - 1)
        let next = activeIndex
        if (e.key === 'ArrowDown') next = activeIndex < 0 ? 0 : Math.min(rows.length - 1, activeIndex + 1)
        else if (e.key === 'ArrowUp') next = activeIndex < 0 ? rows.length - 1 : Math.max(0, activeIndex - 1)
        else if (e.key === 'Home') next = 0
        else if (e.key === 'End') next = rows.length - 1
        else if (e.key === 'PageDown') next = activeIndex < 0 ? 0 : Math.min(rows.length - 1, activeIndex + page)
        else if (e.key === 'PageUp') next = activeIndex < 0 ? rows.length - 1 : Math.max(0, activeIndex - page)
        else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          const row = rows[activeIndex >= 0 ? activeIndex : 0]
          if (row) {
            pick(row)
            if (listRef.current) listRef.current.focus()
          }
          return
        } else {
          return
        }
        e.preventDefault()
        const row = rows[next]
        if (!row) return
        // 0.30.0 P0：键盘与鼠标必须走同一条取全文路径。旧实现只把 detail 塞成
        // 160 字摘要，接着点「从此条分叉」会把截断文本写进新会话输入框。
        pick(row)
        scrollRowIntoView(next)
      }

      useEffect(() => {
        if (!open || tab !== 'messages') return undefined
        const el = listRef.current
        if (!el) return undefined
        const measure = () => setViewport(el.clientHeight || 480)
        measure()
        if (typeof ResizeObserver !== 'function') return undefined
        let ro = null
        try {
          ro = new ResizeObserver(measure)
          ro.observe(el)
        } catch {
          // 观察器构造/观察失败只影响自动测量，面板仍按初始 viewport 渲染。
          return undefined
        }
        return () => {
          try {
            ro.disconnect()
          } catch {
            /* 已断开 */
          }
        }
      }, [open, tab, rows.length])

      useEffect(() => {
        if (!open || tab !== 'messages') return
        const el = listRef.current
        if (!el) return
        const max = Math.max(0, rows.length * PANEL_ROW_H - (el.clientHeight || viewport))
        if (el.scrollTop > max) {
          el.scrollTop = max
          scrollTopLatestRef.current = max
          setScrollTop(max)
        }
      }, [open, tab, rows.length, viewport])

      const pick = useCallback(
        m => {
          if (!m || busy) return
          setConfirmAction(null)
          setPicked(m)
          // 0.32.2：换选一条消息即作废上一次分叉的「打开新会话」入口，
          // 否则回撤/删除成功的横幅里会挂着上一轮 branch 的 childId。
          setChildId(null)
          setActionError(null)
          setDetail(m.snippet || '')
          setDetailState('loading')
          setDetailTailWindow(false)
          setDone('')
          const req = ++detailReq.current
          // 0.25.0（手感）：全文取数交给 loadPanelText —— 命中缓存零请求、
          // 快速划过列表只发停下来的那一条、同 seq 在途共享。竞态仍由
          // detailReq 把关（过期结果一律丢弃）。
          // 0.46.0（P3-1）：结果有四态 —— 全文 / null（真失败）/ 已取消 / 超时。
          // 取消是写操作作废了缓存（不是网络失败）：保持「正在读取」并重取一次
          //（缓存已清，重取拿到的就是写后原文）；只有真失败才回退 snippet 并注明。
          const showDetail = attempt => {
            loadPanelText(sid, m.seq).then(full => {
              if (req !== detailReq.current) return
              if (full === PANEL_TEXT_CANCELLED) {
                // 再被作废也不报「读取失败」：宁可等下一次选中，也不拿摘要冒充原文。
                setDetailState('loading')
                if (attempt === 0) showDetail(1)
                return
              }
              if (full === PANEL_TEXT_TIMEOUT) {
                setDetail(m.snippet || '')
                setDetailState('timeout')
                return
              }
              // 失败（null）→ 只有截断的 snippet，不许冒充原文（MED-5）。
              // 0.32.2：失败必须显式标注，否则用户以为这 160 字就是全部。
              setDetail(full ?? (m.snippet || ''))
              setDetailState(full == null ? 'snippet' : 'ready')
              setDetailTailWindow(full != null && panelTextMetaOf(sid, m.seq) !== null)
            })
          }
          showDetail(0)
        },
        [busy, sid],
      )

      const runAction = useCallback(
        async (mode, confirmed) => {
          if (!target || !picked || busy) return
          if (target.running && mode !== 'branch') return
          if ((mode === 'revert' || mode === 'delete') && confirmed !== true) return
          const actionSid = target.sessionId
          setBusy(mode)
          setError(null)
          setDone('')
          try {
            setActionError(null)
            if (mode === 'branch') {
              // 0.12.0：分叉 = opencode 的 before 语义（新会话不含此条，原文回输入框）。
              // 非破坏操作，故不受 running 限制（官方 fork 会自己拒绝运行中源会话）。
              // 取文本用 `detail`（该条全文，pick 时已按 seq 拉好）；非用户消息不带文本。
              const pickedRole = picked && picked.role
              // 0.30.0 P0：分叉写入新会话输入框的必须是**全文**。detail 可能是列表/键盘
              // 路径留下的 snippet（160 字），直接写进去会静默截断用户原文。
              let text = ''
              if (pickedRole === 'user') {
                let full = await loadPanelText(actionSid, picked.seq)
                // 0.46.0（P3-1）：取消说明缓存刚被写操作清空，重取一次拿写后原文；
                // 仍取不到就明确失败 —— 宁可取消分叉，也绝不拿摘要当原文。
                if (full === PANEL_TEXT_CANCELLED) full = await loadPanelText(actionSid, picked.seq)
                if (full === PANEL_TEXT_TIMEOUT) throw new Error(t('panel.textFail') + t('panel.timeout'))
                if (full === PANEL_TEXT_CANCELLED || full == null || String(full).trim() === '') throw new Error(t('panel.textFail'))
                text = full
              }
              const created = await forkFromUserMessage(actionSid, picked.seq, text, picked.turnStartSeq)
              if (sessionRef.current !== actionSid) return
              setChildId(created || null)
              setDone(t('panel.branchDone', { id: String(created || '') }))
              notifyDone(t('panel.branchDone', { id: String(created || '') }))
              return
            }
            // 0.66.0（opencode 级回撤）：服务端支持 stage 时**只写元数据**（~1ms），
            // 立刻按返回值隐藏行并显示「待提交」横幅；真正的日志写在提交时才发生。
            // 这等价于 opencode 的 `session.revert` + `prompt() → cleanup()`：
            // 交互路径不再等 0.35–2.3s 的读盘/追加。
            if (stageSupported) {
              const sr = await postStage(actionSid, mode, picked.seq)
              if (sessionRef.current !== actionSid) return
              setChildId(null)
              if (!sr.ok) throw opsError(sr.status, sr.data)
              const count = messages.filter(m => m && m.role !== 'system' && !m.shadowed && (mode === 'delete' ? m.seq === picked.seq : m.seq >= picked.seq)).length
              // 0.80.2：走共享叠加函数，命中行带 own 归属并保留叠加前字段供撤销还原。
              setMessages(prev => applyStageToRows(prev, { kind: mode, seq: picked.seq }))
              // 读缓存同步 stage 摘要：注入器 fetchRows/__refreshSurface 的缓存命中
              // 分支必须立即看到这次 stage，否则 staged 行会被放出来/注入可用按钮。
              setPanelMessagesStage(actionSid, { kind: mode, seq: picked.seq, upToSeq: null })
              setStaged({
                kind: mode,
                seq: picked.seq,
                upToSeq: null,
                count: String(count),
                fromServer: false,
                localAt: Date.now(),
                sessionId: actionSid,
                // 0.68.2：同一次「回滚 → 提交」共用一个 opId；提交重试时服务端返回首次结果。
                opId: newOpId(),
              })
              // opencode 语义：回滚那一刻就把原文放回输入框（不等提交）。
              if (mode === 'revert' && picked.role === 'user') {
                try {
                  refillComposer(actionSid, picked.seq)
                } catch {
                  /* non-blocking */
                }
              }
              setConfirmAction(null)
              setDone('')
              setBusy('')
              return
            }
            const r = await postWithLockRetry('/api/message-ops/' + mode, { sessionId: target.sessionId, seq: picked.seq })
            if (sessionRef.current !== actionSid) return
            // 非 branch 动作不得复用上一轮 branch 留下的「打开新会话」按钮。
            setChildId(null)
            if (!r.ok) {
              // 409 → 面板立刻切「运行中」（组件语义，留在调用点）
              if (r.status === 409) {
                setTarget(prev => (prev ? { ...prev, running: true } : prev))
                scheduleRunningRecheck()
              }
              throw opsError(r.status, r.data)
            }
            // 0.65.0（快回撤）：用**服务端回传的精确遮蔽集**打补丁，不再按
            // `seq >= picked.seq` 猜。两者不一致时（surface 节点集 / 头节点保护 /
            // marker 跳过），旧写法会把用户没点的行也标成「已回滚」。
            const exact = Array.isArray(r.data && r.data.shadowedSeqs) ? r.data.shadowedSeqs : null
            if (mode === 'revert') {
              setMessages(prev =>
                prev.map(m => {
                  const hit = exact ? exact.includes(m.seq) : m.seq >= picked.seq
                  return hit ? { ...m, shadowed: true, visible: false, ownShadowed: true, editShadowed: false } : m
                }),
              )
              if (picked.role === 'user') {
                try {
                  refillComposer(target.sessionId, picked.seq)
                } catch {
                  /* non-blocking */
                }
              }
            } else {
              // 单条遮蔽同样以服务端集合为准（正常就是 [picked.seq]）。
              setMessages(prev =>
                prev.map(m => {
                  const hit = exact ? exact.includes(m.seq) : m.seq === picked.seq
                  return hit ? { ...m, shadowed: true, visible: false, ownShadowed: true, editShadowed: false } : m
                }),
              )
            }
            const msg = t(mode === 'revert' ? 'panel.revertDone' : 'panel.deleteDone')
            setDone(msg)
            setConfirmAction(null)
            // 0.48.3：面板是**打开的浮层**（自有焦点陷阱 + 键盘导航），写成功后
            // 焦点留在列表，不抢给 composer —— 否则 Tab/Esc 会跳出面板、
            // 用户还在确认目标时被踢到输入框。行内按钮路径（无浮层）才回填焦点。
            schedulePanelTimer(() => {
              if (listRef.current) listRef.current.focus()
            }, 0)
            notifyDone(msg)
            // 0.59.0：带上会话与动作类别 —— 对端只用来判断要不要刷新，不含正文/标题。
            emitChanged({ sessionId: actionSid, kind: mode })
            // 0.26.0：统一走 safeOpenSession（失败 warn，不静默吞 —— 审计 §2.3）
            safeOpenSession(target.sessionId, 'panel-action')
            // 0.65.0（快回撤）：服务端给了精确遮蔽集时，界面此刻已是权威状态 ——
            // 不再为了「只是把已有行标成已回滚」重拉整表（4~9MB / 45~70ms 解析）。
            // 缓存里的游标仍指向旧水位，下次打开面板服务端会因前缀摘要不一致回
            // full:true（安全方向），所以这里跳过重拉不会留下错的前缀。
            if (exact && exact.length > 0) {
              setMessages(prev => prev.slice())
            } else {
              schedulePanelTimer(() => {
                loadMessages(true).catch(() => {})
              }, 650)
            }
          } catch (reason) {
            if (sessionRef.current !== actionSid) return
            // 动作错误独立存放：后台 quiet 重查成功不得把它清掉。
            setActionError(timeoutText(reason, t('errorPrefix')))
          } finally {
            setBusy('')
          }
        },
        [target, picked, busy, t, loadMessages, schedulePanelTimer],
      )

      // 0.66.0：提交 / 撤销待提交动作（提交才真正写日志；撤销是免费的 redo）。
      const commitStaged = useCallback(async () => {
        if (!target || !staged || busy) return
        const actionSid = target.sessionId
        if (!staged.sessionId || bareSessionId(staged.sessionId) !== bareSessionId(actionSid)) {
          setStaged(null)
          return
        }
        setBusy('stage-commit')
        setActionError(null)
        try {
          const r = await postStageCommit(actionSid, staged.opId || newOpId())
          if (sessionRef.current !== actionSid) return
          if (!r.ok) {
            // 0.66.4（F12）：404 = 服务端没有 stage 了 —— 要么刚才已提交（响应丢失/
            // 自动提交先到），要么已被别处撤销。不能再当错误：清横幅、重拉、如实提示。
            if (r.status === 404) {
              setStaged(null)
              setDone(t('panel.stageGone'))
              await loadMessages(true).catch(() => {})
              return
            }
            throw opsError(r.status, r.data)
          }
          // F5：动作已不可执行（目标被别处遮蔽）→ 服务端清掉了 stage，如实报告。
          if (r.data && r.data.dropped === true) {
            setStaged(null)
            setDone(t('panel.stageDropped'))
            await loadMessages(true).catch(() => {})
            return
          }
          const exact = Array.isArray(r.data && r.data.shadowedSeqs) ? r.data.shadowedSeqs : null
          const commitKind = staged.kind
          const commitSeq = staged.seq
          setMessages(prev => {
            const base = applyStageToRows(prev, null)
            const hit = m => {
              if (!m || !Number.isSafeInteger(m.seq)) return false
              if (exact) return exact.includes(m.seq)
              if (commitKind === 'delete') return m.seq === commitSeq
              if (commitKind === 'revert') return m.seq >= commitSeq
              return false
            }
            return base.map(m =>
              hit(m) ? { ...m, shadowed: true, visible: false, ownShadowed: true, editShadowed: false } : m,
            )
          })
          setPanelMessagesStage(actionSid, null)

          setStaged(null)
          const msg = t('panel.stageCommitted')
          setDone(msg)
          notifyDone(msg)
          emitChanged({ sessionId: actionSid, kind: staged.kind })
        } catch (reason) {
          if (sessionRef.current !== actionSid) return
          setActionError(timeoutText(reason, t('errorPrefix')))
        } finally {
          setBusy('')
        }
      }, [target, staged, busy, t, notifyDone])

      const cancelStaged = useCallback(async () => {
        if (!target || !staged || busy) return
        const actionSid = target.sessionId
        if (!staged.sessionId || bareSessionId(staged.sessionId) !== bareSessionId(actionSid)) {
          setStaged(null)
          return
        }
        setBusy('stage-cancel')
        setActionError(null)
        try {
          const r = await postStageCancel(actionSid)
          if (sessionRef.current !== actionSid) return
          if (!r.ok) throw opsError(r.status, r.data)
          setStaged(null)
          setPanelMessagesStage(actionSid, null)
          // 本地先按 stage 撤销还原行（不依赖重拉是否成功；重拉仍负责对齐权威状态）。
          setMessages(prev => applyStageToRows(prev, null))
          // 0.66.4（F13）：`cancelled:false` = 已经没有 stage 了（可能已提交/已被撤销），
          // 不能对用户说「日志未改动」。
          setDone(r.data && r.data.cancelled === false ? t('panel.stageGone') : t('panel.stageCanceled'))
          // 行状态回滚由一次静默重拉完成（staged 标记是本地视图，服务端从未改过日志）。
          await loadMessages(true)
        } catch (reason) {
          if (sessionRef.current !== actionSid) return
          setActionError(timeoutText(reason, t('errorPrefix')))
        } finally {
          setBusy('')
        }
      }, [target, staged, busy, t, loadMessages])

      const deleteSession = useCallback(async () => {
        if (!target || busy || target.running) return
        const expected = target.expectedTitle || ''
        if (!expected || confirmTitle.trim() !== expected) return
        const actionSid = target.sessionId
        setBusy('session-delete')
        setDeleteError(null)
        setDone('')
        try {
          const r = await postWithLockRetry('/api/message-ops/session/delete', { sessionId: target.sessionId, confirmTitle: confirmTitle })
          if (sessionRef.current !== actionSid) return
          if (!r.ok) {
            if (r.status === 409) {
              setTarget(prev => (prev ? { ...prev, running: true } : prev))
              scheduleRunningRecheck()
            }
            throw opsError(r.status, r.data)
          }
          setConfirmDelete(false)
          // 0.56.0（0.2.3 真机回归）：宿主里正打开的会话只能「先归档」，
          // 日志文件要等宿主重启后才清 —— 旧文案一律说「已移入回收站」，
          // 用户以为文件已经搬走，purge 时却撞 409。
          const deletedMsg = r.data && r.data.deferred === true ? t('panel.deletedDeferred') : t('panel.deleted')
          setDone(deletedMsg)
          notifyDone(deletedMsg)
          emitChanged({ sessionId: actionSid, kind: 'session-delete' })
          // 0.33.13：archive 会经 workspace feed 让侧栏隐藏并关闭当前视图，
          // 不再需要整页 reload（用户会看到「Loading plugins…」且丢掉 SPA 状态）。
          setOpen(false)
          setTarget(null)
        } catch (reason) {
          if (sessionRef.current !== actionSid) return
          setDeleteError(timeoutText(reason, t('errorPrefix')))
        } finally {
          setBusy('')
        }
      }, [target, busy, confirmTitle, t])

      const restoreEntry = useCallback(
        // 任何一次恢复都先撤防永久删除：否则「删→恢复→再删」会一次点击就真删。

        async trashId => {
          if (busy) return
          setPurgeId(null) // 撤防永久删除（见上）
          setBusy('restore:' + trashId)
          setError(null)
          setDone('')
          try {
            // 0.78.0：级联删除的父条目在回收站里带 cascadeOf 子条目；恢复父会话时
            // 一并恢复它的子代理会话，避免只恢复一半。
            const entry = trash.find(x => x.trashId === trashId)
            const childIds = entry && !entry.cascadeOf
              ? trash.filter(x => x.cascadeOf === entry.sessionId).map(x => x.trashId)
              : []
            if (childIds.length > 0) {
              const r = await postRestoreBatch([trashId, ...childIds])
              if (!r.ok) throw opsError(r.status, r.data)
              const restored = Array.isArray(r.data && r.data.restored) ? r.data.restored : []
              const failed = Array.isArray(r.data && r.data.failed) ? r.data.failed : []
              if (restored.length > 0) setTrash(prev => prev.filter(x => !restored.includes(x.trashId)))
              if (failed.length > 0) {
                loadTrash()
                throw new Error((failed[0] && failed[0].error) || 'restore incomplete')
              }
            } else {
              const r = await postWithLockRetry('/api/message-ops/session/restore', { trashId })
              if (!r.ok) throw opsError(r.status, r.data)
              setTrash(prev => prev.filter(x => x.trashId !== trashId))
            }
            // 0.47.3：面板内已有绿色横幅，不要再弹同文案 toast（真机复核 finding #1）。
            setDone(t('panel.restored'))
            // 0.56.0（a11y）：这条成功**没有** toast，横幅又不是 live region（下面统一
            // 播报区才是）—— 旧实现读屏用户听不到「已恢复」。写进常驻 polite 区。
            setAnnounce(t('panel.restored'))
            emitChanged({ kind: 'session-restore' })
            // 0.33.13：unarchive 后宿主 feed 会把行放回侧栏，无需整页 reload。
          } catch (reason) {
            setError(timeoutText(reason, t('errorPrefix')))
            // 0.51.1：错的是「这一行」而不是「这次请求」—— 条目已被别的客户端恢复/
            // 永久删除时服务端回 404/409，只报横幅会让死行一直留在列表里。重拉一次
            // 把它摘掉；重拉自身失败由 loadTrash 落到错误态，不覆盖这里的横幅。
            if (isTrashEntryStale(reason)) loadTrash()
          } finally {
            setBusy('')
          }
        },
        [busy, loadTrash, t, trash],
      )

      const purgeEntry = useCallback(
        async trashId => {
          if (busy) return
          if (purgeId !== trashId) {
            setPurgeId(trashId)
            return
          }
          setBusy('purge:' + trashId)
          setError(null)
          setDone('')
          try {
            const r = await postWithLockRetry('/api/message-ops/session/purge', { trashId })
            if (!r.ok) throw opsError(r.status, r.data)
            if (r.data && r.data.deferred === true) {
              // 0.63.0：宿主仍加载着会话 → 文件不能现在删；服务端已写进清单，
              // 宿主下次启动时由 apply 期 sweep 完成。条目保留并标注状态。
              // 0.64.0：横幅改由 deferredPurge 渲染 —— 它带上「仍然立即删除」的强制出口。
              setPurgeId(null)
              setDone('')
              setDeferredPurge({ trashId, title: (r.data && r.data.title) || null })
              setForceArm(null)
              setAnnounce(t('panel.purgeDeferred'))
              loadTrash()
              emitChanged({ kind: 'session-purge' })
              return
            }
            setTrash(prev => prev.filter(x => x.trashId !== trashId))
            setPurgeId(null)
            // 0.47.3：同上 —— 横幅已可见，去掉重复 toast。
            setDone(t('panel.purged'))
            setAnnounce(t('panel.purged'))
            // 0.59.0：永久删除同样改变回收站 → 本页胶囊与其它标签页都要重读
            // （旧实现漏了这一发失效，本页胶囊也要等 5 分钟兜底才更新）。
            emitChanged({ kind: 'session-purge' })
          } catch (reason) {
            setError(timeoutText(reason, t('errorPrefix')))
            // 0.51.1：与 restoreEntry 同口径（见上面注释）。
            if (isTrashEntryStale(reason)) loadTrash()
          } finally {
            setBusy('')
          }
        },
        [busy, loadTrash, purgeId, t],
      )

      /**
       * 0.64.0：延后删除之后的**强制**出口。
       *
       * 第一次点击只进入确认态（按钮文案切换），第二次才 POST `force:true`；
       * 服务端会删掉整个会话目录（父目录消失 → 宿主下一次 append 得到 ENOENT，
       * 不会在旧路径新建半截日志），并清投影/工作区/归档元数据。
       */
      const forcePurge = useCallback(async () => {
        if (!deferredPurge || busy) return
        const trashId = deferredPurge.trashId
        if (forceArm !== trashId) {
          setForceArm(trashId)
          return
        }
        setBusy('force:' + trashId)
        setError(null)
        try {
          const r = await postPurgeEntry(trashId, { force: true })
          if (!r.ok) throw opsError(r.status, r.data)
          setTrash(prev => prev.filter(x => x.trashId !== trashId))
          setPurgeId(null)
          setDeferredPurge(null)
          setForceArm(null)
          setDone(t('panel.purgedForced'))
          setAnnounce(t('panel.purgedForced'))
          emitChanged({ kind: 'session-purge' })
        } catch (reason) {
          setError(timeoutText(reason, t('errorPrefix')))
          if (isTrashEntryStale(reason)) {
            loadTrash()
            setDeferredPurge(null)
            setForceArm(null)
          }
        } finally {
          setBusy('')
        }
      }, [busy, deferredPurge, forceArm, loadTrash, t])

      // 0.33.9（React #310）：hook 必须在**任何条件 return 之前**。
      // 单趟计数（原先 3 次 filter + 每帧重算）。
      const [visibleCount, shadowedCount, totalCount] = useMemo(() => {
        let visible = 0
        let shadowed = 0
        let total = 0
        for (const m of messages) {
          if (!m || m.role === 'system') continue
          total += 1
          // 0.80.1：「已回滚」只数回滚/删除遮蔽；编辑替换与宿主压缩既不计可见也不计已回滚。
          const kind = shadowKindOf(m)
          if (kind === 'revert') shadowed += 1
          else if (kind === null && m.visible) visible += 1
        }
        return [visible, shadowed, total]
      }, [messages])

      // 待提交动作影响多少行：从**本地行表**算（服务端只给摘要，不给计数；
      // 增量响应里的计数也只是「本次返回的行」，不可用）。
      // 0.80.3（P2-3）：staged 必须属于当前 target 的会话；不一致时既不显示也不可操作。
      const stagedLive = !!(
        staged &&
        target &&
        staged.sessionId &&
        bareSessionId(staged.sessionId) === bareSessionId(target.sessionId)
      )
      const stagedCount = useMemo(() => {
        if (!staged || !stagedLive) return 0
        // 0.66.5（F14）：restore 是「追加内容」，不改任何既有行的可见性 —— 不能
        // 沿用 revert/delete 的命中规则，否则横幅会说「已回撤 N 条」而界面一条没动。
        if (staged.kind === 'restore') return 0
        const recorded = Number(staged.count)
        if (Number.isSafeInteger(recorded) && recorded > 0) return recorded
        let n = 0
        for (const m of messages) {
          if (!m || m.role === 'system' || !Number.isSafeInteger(m.seq)) continue
          const hit = staged.kind === 'delete' ? m.seq === staged.seq : m.seq >= staged.seq
          if (!hit) continue
          // 0.80.2：applyStageToRows 叠加后命中行已是 shadowed=true，不能再按
          // `!m.shadowed` 计数（会恒为 0，横幅退化成无条数的裸文案）。
          if (m.staged === true) {
            if (m.stagedWasShadowed !== true) n += 1
          } else if (!m.shadowed) {
            n += 1
          }
        }
        return n
      }, [staged, stagedLive, messages])

      // 0.80.9：选中行推导进 useMemo —— 滚动 setScrollTop 每帧重渲染时不再做
      // O(n) 的 find/filter/reduce（有选中行时 3000 行每帧约 2 次全表扫描）。
      const pickedDerived = useMemo(() => {
        if (!open || !picked) return { live: null, impact: [], count: 0, visibleCount: 0, end: 0 }
        const live = messages.find(m => m && m.seq === picked.seq) || picked
        const impact = []
        let visibleCount = 0
        let end = Number.isFinite(live.seq) ? live.seq : 0
        for (const m of messages) {
          if (!m || m.role === 'system' || m.shadowed || !(m.seq >= live.seq)) continue
          impact.push(m)
          if (m.visible) visibleCount += 1
          if (m.seq > end) end = m.seq
        }
        return { live, impact, count: impact.length, visibleCount, end }
      }, [open, messages, picked])

      if (!open) return null

      // 0.54.0：回收站专用入口下 target 为 null，所有渲染期 `target.*` 取值统一走它。
      const targetRunning = !!(target && target.running === true)
      const pickedLive = pickedDerived.live
      // 0.52.0：尾窗只读模式下所有写动作禁用（服务端会 413）。
      const canAct = !busy && !targetRunning && !partialInfo && pickedLive && !pickedLive.shadowed && pickedLive.editShadowed !== true
      // 0.20.0（bug-hunt H-1 / M-3）：AI 消息回滚已在 0.19.0 从动作区下线
      // （用户明确要求「回撤是用户消息那边的用处」）。面板不能留一个
      // 「能回滚 AI 消息却静默不回填」的旁路，故回滚按钮同样限定为用户消息。
      // 删除按钮仍用 canAct —— 删单条 AI 消息是合理能力，不受此限。
      const canRevert = canAct && pickedLive && pickedLive.role === 'user'
      const revertImpact = pickedDerived.impact
      const revertCount = pickedDerived.count
      const revertVisibleCount = pickedDerived.visibleCount
      const revertEnd = pickedDerived.end
      const expectedDeleteTitle = (target && target.expectedTitle) || ''
      // 0.12.0：分叉/编辑只对**用户消息**成立（与 opencode 一致：fork 的语义是
      // 「这句话说错了，拿回去重说」，AI 消息没有可回填的原文）。
      const pickedIsUser = !!pickedLive && pickedLive.role === 'user'
      // 0.54.0：只读尾窗下分叉也要禁用 —— 分叉要按 seq 建子会话，尾窗外的坐标不可信。
      const canFork =
        !busy &&
        !targetRunning &&
        !partialInfo &&
        pickedIsUser &&
        !pickedLive.shadowed &&
        pickedLive.editShadowed !== true &&
        pickedLive.seq > 0
      // MED-5：只有**真拉到全文**才允许编辑。detail 在 /text 失败时会退化成
      // snippet，而 snippet 被服务端硬截断到 160 字（session-file.js:331）——
      // 拿它冒充原文会让用户改完发出时静默丢掉后半段。
      const deleteBlockedReason = targetRunning
        ? t('panel.running')
        : partialInfo
          ? t('panel.partialReadonlyShort')
          : state !== 'ready'
          ? state === 'error'
            ? t('panel.loadFail')
            : t('panel.loading')
          : !expectedDeleteTitle
            ? t('panel.deleteUnavailable')
            : ''
      const canConfirmDelete =
        !busy &&
        state === 'ready' &&
        !targetRunning &&
        !partialInfo &&
        !!expectedDeleteTitle &&
        confirmTitle.trim() === expectedDeleteTitle
      const start = Math.min(Math.max(0, rows.length - 1), Math.max(0, Math.floor(scrollTop / PANEL_ROW_H) - 6))
      const end = Math.min(rows.length, start + Math.ceil(viewport / PANEL_ROW_H) + 12)
      const windowRows = rows.slice(start, end)
      const activeRendered = picked && windowRows.some(m => m.seq === picked.seq)
      const showSearchLoading = searching && query.trim().length > 0

      return React.createElement(
        'div',
        {
          className: 'mopsPanelScrim',
          role: 'presentation',
          ref: scrimRef,
          onMouseDown: e => {
            // 确认层开着时点遮罩不关整个面板（与 Esc 一致：先退一层）
            if (e.target !== e.currentTarget || confirmDelete || confirmAction) return
            close()
          },
        },
        React.createElement(
          'section',
          {
            className: 'mopsPanel',
            role: 'dialog',
            // 嵌套确认层打开时，模态语义属于**内层**那一层：外层面板显式降级为
            // aria-modal="false"，避免读屏把两个模态对话框同时当成顶层；关闭后还原。
            'aria-modal': confirmDelete || confirmAction ? 'false' : 'true',
            'aria-labelledby': 'mops-panel-title',
            'aria-describedby': 'mops-panel-session',
            'aria-busy': busy || state === 'loading' ? 'true' : undefined,
            tabIndex: -1,
            ref: panelRef,
            style: { position: 'relative' },
          },
          React.createElement(
            'div',
            { className: 'mopsPanelBody' },
            React.createElement(
              'header',
              { className: 'mopsPanelHead' },
              React.createElement(
                'div',
                { style: { minWidth: 0 } },
                React.createElement('div', { className: 'mopsPanelKicker' }, t('dialog.title')),
                React.createElement(
                  'div',
                  { className: 'mopsPanelTitle', id: 'mops-panel-title' },
                  target
                    ? (() => {
                        const raw = String(target.title || target.expectedTitle || '').trim()
                        // 标题缺失、或标题其实就是会话 id（裸 uuid / session- 前缀两种拼写）时，
                        // 不要把 36 位十六进制铺成面板标题 —— 退回「消息操作」，完整 id 在下方 chip 里。
                        const bare = text => String(text || '').replace(/^session-/, '').toLowerCase()
                        const looksLikeId = !raw || bare(raw) === bare(target.sessionId)
                        return looksLikeId ? t('dialog.title') : raw
                      })()
                    : t('panel.trash'),
                ),
                // 0.71.0（视觉重做）：原先这里把裸 sessionId 直接铺成一行小字，和上面的
                // 标题挤成「一堆 id」。改成**可点复制的 chip** + 一句人话统计；完整 id 仍在
                // 隐藏节点里，`aria-describedby` 与既有用例读到的内容不变。
                React.createElement(
                  'div',
                  { className: 'mopsPanelSubWrap' },
                  target
                    ? React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'mopsPanelIdChip',
                          title: t('panel.copySessionId') + ' · ' + target.sessionId,
                          onClick: async () => {
                            try {
                              await copyTextWithFallback(target.sessionId)
                              notifyDone(t('panel.copySessionIdDone'))
                            } catch {
                              notifyDone(t('panel.copySessionIdFail'), 'error')
                            }
                          },
                        },
                        target.sessionId.length > 20 ? target.sessionId.slice(0, 8) + '…' + target.sessionId.slice(-4) : target.sessionId,
                      )
                    : null,
                  React.createElement(
                    'span',
                    { className: 'mopsPanelSubHint' },
                    target
                      ? t('panel.headStats', {
                          n: String(totalCount),
                          s: String(shadowedCount),
                        })
                      : t('panel.trashSub'),
                  ),
                  React.createElement(
                    'span',
                    { className: 'mopsSrOnly', id: 'mops-panel-session' },
                    target ? target.sessionId : t('panel.trashSub'),
                  ),
                ),
              ),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'mopsPanelClose',
                  title: t('dialog.cancel'),
                  'aria-label': t('dialog.cancel'),
                  onClick: close,
                  disabled: !!busy,
                },
                '×',
              ),
            ),
            // 0.56.0（a11y）：常驻礼貌播报区。恢复/永久删除**只有**面板内绿色横幅这一条
            // 反馈通道（0.47.3 刻意不弹同文案 toast），旧实现下读屏用户听不到结果；
            // 回滚/分叉/删除已有 toast 播报，这里不再写同一句，避免同一结果播两遍。
            // 必须常驻：ARIA live region 只有在「先存在、后变化」时才保证播报 ——
            // 随文案一起插入的 role=status 横幅在多数读屏里会被吞掉。
            React.createElement(
              'div',
              {
                className: 'mopsSrOnly',
                role: 'status',
                'aria-live': 'polite',
                'aria-atomic': 'true',
              },
              announce,
            ),
            React.createElement(
              'div',
              { className: 'mopsTabs', role: 'tablist', 'aria-label': t('dialog.title') },
              (() => {
                // 0.33.3（ui-live P2-4）：APG tabs 模式 —— id/aria-controls/tabpanel/
                // roving tabindex/方向键。旧实现只有 aria-selected。
                const switchTab = (key, focus) => {
                  setTab(key)
                  setConfirmDelete(false)
                  setConfirmAction(null)
                  setDeleteError(null)
                  if (focus && typeof document !== 'undefined') {
                    const el = document.getElementById('mops-tab-' + key)
                    if (el && typeof el.focus === 'function') el.focus()
                  }
                }
                const onTabKey = e => {
                  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
                    e.preventDefault()
                    const next = e.key === 'Home' ? 'messages' : e.key === 'End' ? 'trash' : tab === 'messages' ? 'trash' : 'messages'
                    switchTab(next, true)
                  }
                }
                return [
                  React.createElement(
                    'button',
                    {
                      key: 'messages',
                      type: 'button',
                      id: 'mops-tab-messages',
                      className: 'mopsTab' + (tab === 'messages' ? ' on' : ''),
                      role: 'tab',
                      'aria-selected': tab === 'messages',
                      // 未选中的 tabpanel 整块卸载（见下方条件渲染），写死的 aria-controls
                      // 就成了指向不存在 id 的悬空 IDREF。APG 允许省略 aria-controls；
                      // 指向空气比不指更糟，故只在选中（面板真的存在）时给。
                      'aria-controls': tab === 'messages' ? 'mops-tabpanel-messages' : undefined,
                      tabIndex: tab === 'messages' ? 0 : -1,
                      onKeyDown: onTabKey,
                      onClick: () => switchTab('messages', false),
                    },
                    React.createElement('span', null, t('panel.messages')),
                    React.createElement('span', { className: 'mopsTabCount' }, String(totalCount)),
                  ),
                  React.createElement(
                    'button',
                    {
                      key: 'trash',
                      type: 'button',
                      id: 'mops-tab-trash',
                      className: 'mopsTab' + (tab === 'trash' ? ' on' : ''),
                      role: 'tab',
                      'aria-selected': tab === 'trash',
                      'aria-controls': tab === 'trash' ? 'mops-tabpanel-trash' : undefined,
                      tabIndex: tab === 'trash' ? 0 : -1,
                      onKeyDown: onTabKey,
                      onClick: () => switchTab('trash', false),
                    },
                    React.createElement('span', null, t('panel.trash')),
                    trash.length ? React.createElement('span', { className: 'mopsTabCount' }, String(trash.length)) : null,
                  ),
                ]
              })(),
            ),
            targetRunning && tab === 'messages' && !confirmAction
              ? React.createElement('div', { className: 'mopsBanner warn' }, t('panel.running'))
              : null,
            (actionError || error || searchError) && !confirmAction
              ? React.createElement('div', { className: 'mopsBanner err', role: 'alert' }, actionError || error || searchError)
              : null,
            stagedLive && !confirmAction
              ? React.createElement(
                  'div',
                  { className: 'mopsBanner warn', role: 'status' },
                  React.createElement(
                    'span',
                    null,
                    staged.kind === 'restore'
                      ? t('panel.stagePendingRestore')
                      : stagedCount > 0
                        ? t('panel.stagePending', { n: String(stagedCount) })
                        : t('panel.stagePendingBare'),
                  ),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'mopsAction primary',
                      style: { marginLeft: 10 },
                      disabled: !!busy,
                      onClick: () => void commitStaged(),
                    },
                    busy === 'stage-commit' ? t('panel.busy') : t('panel.stageCommit'),
                  ),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'mopsAction',
                      style: { marginLeft: 6 },
                      disabled: !!busy,
                      onClick: () => void cancelStaged(),
                    },
                    busy === 'stage-cancel' ? t('panel.busy') : t('panel.stageCancel'),
                  ),
                )
              : null,
            deferredPurge && !confirmAction
              ? React.createElement(
                  'div',
                  { className: 'mopsBanner warn', role: 'status' },
                  React.createElement('span', null, t('panel.purgeDeferred')),
                  React.createElement('span', { className: 'mopsBannerHint' }, t('panel.forcePurgeHint')),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'mopsAction danger',
                      style: { marginLeft: 10 },
                      disabled: !!busy,
                      'aria-label':
                        forceArm === deferredPurge.trashId
                          ? t('panel.forcePurgeConfirm')
                          : t('panel.forcePurge'),
                      onClick: () => void forcePurge(),
                    },
                    busy === 'force:' + deferredPurge.trashId
                      ? t('panel.busy')
                      : forceArm === deferredPurge.trashId
                        ? t('panel.forcePurgeConfirm')
                        : t('panel.forcePurge'),
                  ),
                )
              : null,
            done
              ? React.createElement(
                  'div',
                  { className: 'mopsBanner ok' },
                  done,
                  childId
                    ? React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'mopsAction primary',
                          style: { marginLeft: 10 },
                          onClick: () => {
                            safeOpenSession(childId, 'panel-branch')
                          },
                        },
                        t('panel.openNew'),
                      )
                    : null,
                )
              : null,
            tab === 'messages'
              ? React.createElement(
                  'div',
                  {
                    className: 'mopsTabPanel',
                    role: 'tabpanel',
                    id: 'mops-tabpanel-messages',
                    'aria-labelledby': 'mops-tab-messages',
                  },
                  React.createElement(
                    'div',
                    { className: 'mopsSearchRow' },
                    React.createElement(
                      'div',
                      { className: 'mopsSearchField' },
                      React.createElement(
                        'span',
                        { className: 'mopsSearchIcon', 'aria-hidden': 'true' },
                        React.createElement(
                          'svg',
                          { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
                          React.createElement('circle', { cx: 7, cy: 7, r: 4.5, stroke: 'currentColor', strokeWidth: 1.3 }),
                          React.createElement('path', { d: 'M10.5 10.5L14 14', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
                        ),
                      ),
                      React.createElement('input', {
                      ref: searchRef,
                      className: 'mopsSearch',
                      value: query,
                      placeholder: t('panel.searchHint'),
                      'aria-label': t('panel.search'),
                      // PA-3：Enter/↓ 直接进列表并选中第一条（不必 Tab 过全部 chips）
                      onKeyDown: e => {
                        if (e.key !== 'Enter' && e.key !== 'ArrowDown') return
                        e.preventDefault()
                        if (listRef.current) listRef.current.focus()
                        const first = rows[0]
                        if (first) pick(first)
                      },
                      onChange: e => {
                        const nextQuery = e.target.value
                        setQuery(nextQuery)
                        // 0.80.3（P2-5）：立即清掉旧 hits 并标记加载，不等防抖/响应。
                        setHits(null)
                        setSearchError(null)
                        setSearchPartial(null)
                        setSearching(nextQuery.trim().length > 0)
                        clearPick()
                        scrollTopLatestRef.current = 0
                        setScrollTop(0)
                        if (listRef.current) listRef.current.scrollTop = 0
                      },
                    }),
                    ),
                  ),
                  React.createElement(
                    'div',
                    { className: 'mopsChips' },
                    ['all', 'user', 'assistant', 'tool'].map(key =>
                      React.createElement(
                        'button',
                        {
                          key,
                          type: 'button',
                          className: 'mopsChip' + (role === key ? ' on' : ''),
                          onClick: () => {
                            setRole(key)
                            setHits(null)
                            setSearchError(null)
                            setSearchPartial(null)
                            setSearching(query.trim().length > 0)
                            clearPick()
                            scrollTopLatestRef.current = 0
                            setScrollTop(0)
                            if (listRef.current) listRef.current.scrollTop = 0
                          },
                        },
                        t('panel.' + key),
                      ),
                    ),
                    React.createElement(
                      'label',
                      { className: 'mopsToggle' },
                      React.createElement('input', {
                        type: 'checkbox',
                        checked: includeShadowed,
                        onChange: e => {
                          setIncludeShadowed(e.target.checked)
                          clearPick()
                          scrollTopLatestRef.current = 0
                          setScrollTop(0)
                          if (listRef.current) listRef.current.scrollTop = 0
                        },
                      }),
                      t('panel.includeShadowed'),
                    ),
                  ),
                  // 0.52.0：只读尾窗横幅（放在列表上方，不随行滚走）。
                  // `{size}` 用实际窗口字节，`{n}` 用尾窗行数。
                  partialInfo
                    ? React.createElement(
                        'div',
                        { className: 'mopsPartial', role: 'status', 'aria-live': 'polite' },
                        partialInfo.windowBytes
                          ? t('panel.partialReadonly', {
                              size: (partialInfo.windowBytes / 1048576).toFixed(1) + 'MB',
                              n: partialInfo.rows,
                            })
                          : t('panel.partialUnknown'),
                      )
                    : null,
                  searchPartial === 'derive-degraded'
                    ? React.createElement(
                        'div',
                        { className: 'mopsPartial', role: 'status', 'aria-live': 'polite' },
                        t('panel.searchDegraded'),
                      )
                    : null,
                  React.createElement(
                    'div',
                    {
                      className: 'mopsList',
                      ref: listRef,
                      role: state === 'ready' && rows.length ? 'listbox' : 'region',
                      tabIndex: state === 'ready' && rows.length ? 0 : -1,
                      'aria-label': t('panel.messages'),
                      'aria-busy': state === 'loading' || showSearchLoading ? 'true' : undefined,
                      'aria-activedescendant': state === 'ready' && activeRendered ? 'mops-opt-' + picked.seq : undefined,
                      onKeyDown: handleListKeyDown,
                      onScroll: e => {
                        // 0.33.4：滚动按帧合批，避免每个 scroll 事件都重渲染。
                        // 0.80.7：位置不能捕获首个事件 —— 同帧后续 scroll 必须更新最新值，
                        // rAF 回调只读最新位置（快速滚动/滚动条跳转不再落后一帧）。
                        // 0.80.8：排程句柄可取消；关闭/切会话/卸载时清掉，避免迟到帧写状态。
                        scrollTopLatestRef.current = e.currentTarget.scrollTop
                        if (scrollRaf.current != null) return
                        const token = {}
                        const flush = () => {
                          if (scrollRaf.current !== token) return
                          scrollRaf.current = null
                          scrollRafCancelRef.current = null
                          if (!openRef.current) return
                          setScrollTop(scrollTopLatestRef.current)
                        }
                        if (typeof requestAnimationFrame === 'function') {
                          const id = requestAnimationFrame(flush)
                          scrollRaf.current = token
                          scrollRafCancelRef.current = () => {
                            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
                          }
                        } else {
                          const id = setTimeout(flush, 16)
                          scrollRaf.current = token
                          scrollRafCancelRef.current = () => clearTimeout(id)
                        }
                      },
                    },
                    state === 'loading' || state === 'idle'
                      ? React.createElement('div', { className: 'mopsEmpty', role: 'status', 'aria-live': 'polite' }, t('panel.loading'))
                      : state === 'error'
                        ? React.createElement(
                            'div',
                            { className: 'mopsEmpty mopsErrorState', role: 'alert' },
                            React.createElement('span', null, loadError || t('panel.loadFail')),
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'mopsAction',
                                onClick: () => {
                                  loadMessages(false)
                                  schedulePanelTimer(() => {
                                    if (searchRef.current) searchRef.current.focus()
                                  }, 0)
                                },
                              },
                              t('panel.retry'),
                            ),
                          )
                        : rows.length === 0
                          ? React.createElement(
                              'div',
                              { className: 'mopsEmpty', role: 'status', 'aria-live': 'polite' },
                              showSearchLoading ? t('panel.searching') : query.trim() ? t('panel.noMatch') : t('panel.empty'),
                            )
                          : React.createElement(
                              'div',
                              { style: { height: rows.length * PANEL_ROW_H, position: 'relative' } },
                              windowRows.map((m, i) =>
                                React.createElement(
                                  'div',
                                  {
                                    key: m.seq,
                                    id: 'mops-opt-' + m.seq,
                                    role: 'option',
                                    // 显式 false：listbox 的 option 要么 true 要么 false，
                                    // 缺省（undefined → 无属性）会让部分读屏报「未定义」。
                                    'aria-selected': !!(pickedLive && pickedLive.seq === m.seq),
                                    'aria-setsize': rows.length,
                                    'aria-posinset': start + i + 1,
                                    tabIndex: -1,
                                    className:
                                      'mopsRow' +
                                      (pickedLive && pickedLive.seq === m.seq ? ' on' : '') +
                                      (m.shadowed ? ' shadowed' : '') +
                                      (m.replayed === true ? ' replay' : '') +
                                      (isTurnStart(m) ? ' turnStart' : ''),
                                    style: { top: (start + i) * PANEL_ROW_H, height: PANEL_ROW_H },
                                    onClick: () => {
                                      pick(m)
                                      if (listRef.current) listRef.current.focus()
                                    },
                                    // 0.50.0：副本必须在鼠标/读屏两条通道上都能认出来 ——
                                    // 可见徽标之外，title 与 aria-label 也带「原件在 seq N」。
                                    title:
                                      '#' +
                                      m.seq +
                                      ' ' +
                                      (m.role || '') +
                                      ' · ' +
                                      (m.snippet || '') +
                                      (m.replayed === true ? ' · ' + replayCopyText(t, m.replayedFrom) : ''),
                                    // 0.58.0（Lighthouse label-content-name-mismatch）：**不要**用
                                    // aria-label 覆盖可访问名 —— 名称必须与可见文本一致（行号 + 角色
                                    // 字形 + 副本徽标 + 片段 + 时间），否则自动审计判红、读屏念的
                                    // 和眼前看到的也对不上。语义补充（本地化角色词 / 已回滚 /
                                    // 副本原件 seq）走 aria-describedby，指向行内 display:none 的
                                    // 说明节点：accname 允许引用隐藏节点，而它不会进入可见文本。
                                    'aria-describedby': 'mops-row-desc-' + m.seq,
                                  },
                                  React.createElement(
                                    'span',
                                    { className: 'mopsSeqStack' },
                                    isTurnStart(m)
                                      ? React.createElement(
                                          'span',
                                          { className: 'mopsTurnTag' },
                                          t('panel.turn', { n: String(turnInfo.heads.get(m.seq)) }),
                                        )
                                      : null,
                                    React.createElement('span', { className: 'mopsSeq' }, '#' + m.seq),
                                  ),
                                  React.createElement(
                                    'span',
                                    { className: 'mopsRole', 'data-role': m.role || 'other', title: roleLabel(t, m.role) },
                                    roleLabel(t, m.role),
                                  ),
                                  React.createElement(
                                    'span',
                                    { className: 'mopsSnippet' },
                                    // 徽标内联在片段前：行高不变；不可聚焦（span、无 tabIndex），
                                    // 装饰性 —— 读屏由行 aria-label 统一说明，避免重复播报。
                                    shadowKindOf(m)
                                      ? React.createElement(
                                          'span',
                                          { className: 'mopsRowBadge', 'aria-hidden': 'true' },
                                          shadowBadgeText(t, shadowKindOf(m)),
                                        )
                                      : null,
                                    m.replayed === true
                                      ? React.createElement(
                                          'span',
                                          {
                                            className: 'mopsReplayBadge',
                                            'aria-hidden': 'true',
                                            title: replayCopyText(t, m.replayedFrom),
                                            style: REPLAY_BADGE_STYLE,
                                          },
                                          t('panel.replayed'),
                                        )
                                      : null,
                                    m.snippet || '—',
                                  ),
                                  React.createElement('span', { className: 'mopsClock' }, fmtClock(m.time)),
                                  // 可访问描述：display:none 仍可被 aria-describedby 引用，
                                  // 且不进入「可见文本」——不破坏 label-in-name。
                                  React.createElement(
                                    'span',
                                    { id: 'mops-row-desc-' + m.seq, style: { display: 'none' } },
                                    // 0.71.0：角色词与「已回滚」现在都是**可见文本**（行内徽标 +
                                    // 本地化角色词），描述里再写一遍会被读屏念两遍；这里只留
                                    // 可见文本里放不下的补充信息（副本原件 seq）。
                                    (m.replayed === true ? replayCopyText(t, m.replayedFrom) : ''),
                                  ),
                                ),
                              ),
                            ),
                  ),
                  React.createElement(
                    'div',
                    { className: 'mopsDetail' },
                    pickedLive
                      ? React.createElement(
                          React.Fragment,
                          null,
                          React.createElement(
                            'div',
                            { className: 'mopsDetailMeta' },
                            React.createElement('span', null, '#' + pickedLive.seq),
                            React.createElement('span', null, pickedLive.role || ''),
                            shadowKindOf(pickedLive)
                              ? React.createElement('span', null, shadowDetailText(t, shadowKindOf(pickedLive)))
                              : null,
                            // 0.50.0：详情区整句说明它是恢复重放出的副本，原件在哪个 seq。
                            pickedLive.replayed === true
                              ? React.createElement(
                                  'span',
                                  { className: 'mopsReplayInfo' },
                                  replayCopyText(t, pickedLive.replayedFrom),
                                )
                              : null,
                            pickedLive.time ? React.createElement('span', null, fmtClock(pickedLive.time)) : null,
                          ),
                          React.createElement(
                            'pre',
                            { className: 'mopsDetailText' },
                            detailState === 'loading' ? t('panel.detailLoading') : detail || pickedLive.snippet || '—',
                          ),
                          detailState === 'snippet'
                            ? React.createElement('div', { className: 'mopsDetailNote' }, t('panel.snippetOnly'))
                            : detailState === 'timeout'
                              ? React.createElement('div', { className: 'mopsDetailNote' }, t('panel.detailTimeout'))
                              : null,
                          // 0.55.0：全文来自只读尾窗时明说 —— 否则用户以为这就是完整会话原文。
                          detailTailWindow
                            ? React.createElement('div', { className: 'mopsDetailNote', role: 'status' }, t('panel.detailTailWindow'))
                            : null,
                          React.createElement(
                            'div',
                            { className: 'mopsActions' },
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'mopsAction primary',
                                disabled: !canRevert || !!confirmAction,
                                ref: revertBtnRef,
                                onClick: () => setConfirmAction('revert'),
                                title: t('panel.revertHint'),
                              },
                              t('panel.revert') + (revertCount ? ' · ' + revertCount : ''),
                            ),
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'mopsAction danger',
                                disabled: !canAct || !!confirmAction,
                                ref: deleteOneBtnRef,
                                onClick: () => setConfirmAction('delete'),
                                title: t('panel.deleteHint'),
                              },
                              t('panel.delete'),
                            ),
                            // 分叉同样只对用户消息可用（AI 消息没有可回填的原文），
                            // 语义 = opencode 的 before：新会话不含此条，原文进新会话输入框。
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'mopsAction',
                                disabled: !canFork || !!confirmAction,
                                onClick: () => runAction('branch'),
                                title: pickedIsUser ? t('panel.branchHint') : t('panel.branchUserOnly'),
                              },
                              t('panel.branch'),
                            ),
                          ),
                          confirmAction
                            ? React.createElement(
                                'div',
                                {
                                  className: 'mopsActionConfirm',
                                  ref: actionConfirmRef,
                                  // 行内确认层：Tab 陷阱已把作用域切到这里、背景也被
                                  // inert/aria-hidden 隔离，故按模态 alertdialog 暴露，
                                  // 读屏才会把它当成一个需要回应的对话框而不是普通分组。
                                  role: 'alertdialog',
                                  'aria-modal': 'true',
                                  tabIndex: -1,
                                  'aria-labelledby': 'mops-action-confirm-title',
                                  'aria-describedby': 'mops-action-confirm-impact',
                                },
                                React.createElement(
                                  'div',
                                  { className: 'mopsImpactTitle', id: 'mops-action-confirm-title' },
                                  t(confirmAction === 'revert' ? 'panel.revertConfirmTitle' : 'panel.deleteConfirmTitle', {
                                    seq: String(pickedLive.seq),
                                  }),
                                ),
                                (actionError || error)
                                  ? React.createElement('div', { className: 'mopsBanner err', role: 'alert' }, actionError || error)
                                  : null,
                                React.createElement(
                                  'div',
                                  { className: 'mopsImpact', id: 'mops-action-confirm-impact' },
                                  confirmAction === 'revert'
                                    ? t('panel.revertConfirmBody', {
                                        start: String(pickedLive.seq),
                                        end: String(revertEnd),
                                        n: String(revertCount),
                                        v: String(revertVisibleCount),
                                      })
                                    : t('panel.deleteConfirmBody'),
                                ),
                                React.createElement(
                                  'div',
                                  { className: 'mopsConfirmRow' },
                                  React.createElement(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'mopsAction',
                                      onClick: cancelAction,
                                      disabled: !!busy,
                                    },
                                    t('panel.cancel'),
                                  ),
                                  React.createElement(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'mopsAction danger',
                                      onClick: () => runAction(confirmAction, true),
                                      disabled: !!busy || !canAct,
                                    },
                                    busy === confirmAction
                                      ? t('panel.busy')
                                      : t(confirmAction === 'revert' ? 'panel.confirmRevert' : 'panel.confirmDeleteOne'),
                                  ),
                                ),
                              )
                            : null,
                        )
                      : React.createElement('div', { className: 'mopsDetailHint' }, t('panel.selectHint')),
                  ),
                  React.createElement(
                    'footer',
                    { className: 'mopsPanelFoot' },
                    React.createElement(
                      'span',
                      { className: 'mopsCount' },
                      t('panel.count', { n: String(totalCount), v: String(visibleCount), s: String(shadowedCount) }),
                    ),
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'mopsDanger',
                        ref: deleteBtnRef,
                        disabled: !!busy || !!deleteBlockedReason,
                        title: deleteBlockedReason || undefined,
                        onClick: () => {
                          setConfirmTitle('')
                          setDeleteError(null)
                          setConfirmAction(null)
                          setConfirmDelete(true)
                        },
                      },
                      t('panel.deleteSession'),
                    ),
                  ),
                )
              : React.createElement(
                  'div',
                  {
                    className: 'mopsList',
                    style: { borderTop: 0 },
                    role: 'tabpanel',
                    id: 'mops-tabpanel-trash',
                    'aria-labelledby': 'mops-tab-trash',
                    'aria-busy': trashState === 'loading' ? 'true' : undefined,
                  },
                  trashState === 'loading' || trashState === 'idle'
                    ? React.createElement('div', { className: 'mopsEmpty', role: 'status', 'aria-live': 'polite' }, t('panel.loading'))
                    : trashState === 'error'
                      ? React.createElement(
                          'div',
                          { className: 'mopsEmpty mopsErrorState', role: 'alert' },
                          React.createElement('span', null, trashError || t('panel.loadFail')),
                          React.createElement(
                            'button',
                            {
                              type: 'button',
                              className: 'mopsAction',
                              onClick: () => {
                                loadTrash()
                                schedulePanelTimer(() => {
                                  if (panelRef.current) panelRef.current.focus()
                                }, 0)
                              },
                            },
                            t('panel.retry'),
                          ),
                        )
                      : React.createElement(TrashRows, {
                          entries: trash,
                          busy,
                          purgeId,
                          t,
                          onRestore: restoreEntry,
                          onPurge: purgeEntry,
                        }),
                ),
          ),
          React.createElement(
            'div',
            { className: 'mopsConfirmLayer' },
            confirmDelete
              ? React.createElement(
                  'div',
                  {
                    className: 'mopsConfirm',
                    ref: confirmRef,
                    role: 'alertdialog',
                    'aria-modal': 'true',
                    'aria-labelledby': 'mops-delete-title',
                    'aria-describedby': 'mops-delete-hint mops-delete-impact',
                    tabIndex: -1,
                  },
                  React.createElement('h3', { id: 'mops-delete-title' }, t('panel.deleteSession')),
                  React.createElement('p', { id: 'mops-delete-hint' }, t('panel.deleteSessionHint')),
                  React.createElement(
                    'p',
                    { className: 'mopsImpact', id: 'mops-delete-impact' },
                    t('panel.deleteSessionImpact', { n: String(totalCount) }),
                  ),
                  deleteBlockedReason
                    ? React.createElement('div', { className: 'mopsBanner warn', role: 'status' }, deleteBlockedReason)
                    : null,
                  targetRunning
                    ? React.createElement('div', { className: 'mopsBanner warn', role: 'status' }, t('panel.running'))
                    : null,
                  deleteError ? React.createElement('div', { className: 'mopsBanner err', role: 'alert' }, deleteError) : null,
                  React.createElement('input', {
                    id: 'mops-delete-title-input',
                    value: confirmTitle,
                    autoFocus: true,
                    'aria-label': t('panel.deleteSessionHint'),
                    'aria-describedby': 'mops-delete-hint',
                    placeholder: expectedDeleteTitle || (target ? target.title || target.sessionId : ''),
                    disabled: !!busy || targetRunning || !expectedDeleteTitle,
                    onChange: e => setConfirmTitle(e.target.value),
                    onKeyDown: e => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        if (canConfirmDelete) deleteSession()
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        closeConfirm()
                      }
                    },
                  }),
                  React.createElement(
                    'div',
                    { className: 'mopsConfirmRow' },
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'mopsAction',
                        onClick: closeConfirm,
                        disabled: busy === 'session-delete',
                      },
                      t('panel.cancel'),
                    ),
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'mopsAction danger',
                        disabled: !canConfirmDelete,
                        onClick: deleteSession,
                      },
                      busy === 'session-delete' ? t('panel.deleting') : t('panel.confirmDelete'),
                    ),
                  ),
                )
              : null,
          ),
        ),
      )
    }

    // --- 0.28.0 / 0.80.0 · 「编辑并重新发送」的编排层（独立编辑线）------------------
    //
    // 语义（用户原话：干净的定制编辑框，就在那条消息旁边展开，然后发送）：
    //
    //   点铅笔 → 纯读：预填 `/messages` 的 row.fullText，在**这条消息自己的行内**
    //            （气泡下、动作行上）展开编辑区。零写操作。
    //   取消 / Esc → 关闭编辑区并把焦点还给铅笔。零 fetch、零写盘、零 openSession。
    //   （0.28.0 起没有贴边浮层、也没有 click-outside：编辑区是行内元素。）
    //   点「保存并发送」这一刻才写，顺序严格如下：
    //     ① POST /api/message-ops/edit { sessionId, seq }（独立 edit marker，不是回撤）
    //          失败（含 409 运行中）→ 保留编辑区与用户已改的文本，报错，**零副作用**
    //     ② markRowsShadowedFrom(seq, shadowedSeqs) —— 本地防 409 护栏（精确集优先）
    //     ③ emitChanged + openSession  —— 视图重建（替换才立即可见）
    //     ④ sessions.using(...).prompt([{ type: 'text', text }], 'queue')
    //          —— 官方发送面。失败按 error.code/message 上抛，**不再**假成功
    //
    // 为什么删掉 0.20~0.25 的「写草稿 + 轮询 inputActions.submit」：
    //   老路径要先写 localStorage 草稿 → 重建视图 → 等宿主重挂编辑器（8×120ms 有界
    //   轮询）→ 再 setDraft + submit()。它有两个副作用：①改后的文本**留在 composer**
    //   （用户发完还看得见同一段字，正是「UI 上又复现一遍」）；②轮询期间宿主任何重渲染
    //   都可能让 submit 打到已 dispose 的实例。官方 `sessions.using` + `session.prompt`
    //   是宿主自己的发送面：排队语义由宿主保证，失败有结构化 error code。
    //
    // 老宿主降级（sessions 服务 / session.prompt 缺席）：**唯一**兜底 = 把文本写进该
    // 会话草稿并回读校验，再提示按回车（edit.manual）。只有这一条，绝不复制第二套
    // composer 逻辑。降级路径返回 persisted，组件据此选择文案。
    //
    // 为什么不用 fork：「分叉」的语义是源会话一字不动；同一个「编辑」动作若在铅笔里
    // 改写源会话、在分叉里保留源会话，就是两套相反语义 —— 用户无法预期。
    /**
     * 官方 session 引用来源标签。
     *
     * `SessionReferenceSource` 是**声明合并可扩展**的开放表（宿主只内置
     * controllerOperation / gateway 两项），第三方插件自报一个标签是官方允许的用法
     * （第三方 message-edit 插件同样用 'messageEdit'）。它只进 retainedBy 计数，
     * 运行时**不做白名单校验**（已读 dsh-api-session-controller 的 retainScope 源码）。
     */
