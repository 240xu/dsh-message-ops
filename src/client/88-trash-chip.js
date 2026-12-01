    // ══ 88-trash-chip · 空工作区/无会话时的回收站入口（0.54.0） ══
    //
    // 缺陷（旧宿主实测）：面板唯一入口在「会话头部动作」槽，属于 per-session。
    // 用户把工作区里**最后一个**会话删进回收站后，侧栏空、主区回「选择工作区」，
    // 手里没有任何 UI 入口能进回收站恢复 —— 回收站里的会话在 UI 上等于永久丢失。
    //
    // 修法：在 `shell.overlay`（shell 级、任何页面状态都在）渲染一个只在回收站
    // **非空**时才出现的小胶囊；点击打开面板的回收站 tab（不需要 sessionId）。
    // 不轮询：mount 时拉一次，之后靠 `dsh-message-ops:changed`（写操作后广播）与
    // 会话切换事件刷新，外加 5 分钟兜底重拉（回收站条目会自行过期）。
    const TRASH_CHIP_POLL_MS = 300000

    function TrashChip(props) {
      const t = (props && props.t) || __t
      useLocaleRevision()
      const [count, setCount] = useState(0)
      const reqSeq = useRef(0)
      const load = useCallback(async () => {
        const requestId = ++reqSeq.current
        try {
          const r = await readOpsJson(await fetchWithTimeout('/api/message-ops/session/trash', undefined, __readTimeoutMs))
          if (requestId !== reqSeq.current) return
          if (!r.ok) return
          const entries = Array.isArray(r.data.entries) ? r.data.entries : []
          setCount(entries.length)
        } catch {
          /* 入口探测失败不打扰用户：保持上一次读数 */
        }
      }, [])
      useEffect(() => {
        void load()
        const onChanged = () => void load()
        window.addEventListener(CHANGED_EVENT, onChanged)
        window.addEventListener(SESSION_EVENT, onChanged)
        // 0.59.0：其它标签页/窗口删/恢复/永久删除会话后也要重读计数。
        // 不可见标签页由总线延后到 visibilitychange；卸载即退订并 close 通道。
        const offXtab = subscribeXtabChanges(() => void load())
        const timer = setTimeout(() => void load(), TRASH_CHIP_POLL_MS)
        return () => {
          window.removeEventListener(CHANGED_EVENT, onChanged)
          window.removeEventListener(SESSION_EVENT, onChanged)
          if (offXtab) offXtab()
          clearTimeout(timer)
        }
      }, [load])
      if (count <= 0) return null
      return React.createElement(
        'button',
        {
          type: 'button',
          className: 'mopsTrashChip',
          'data-dsh-message-ops': 'trash-chip',
          title: t('chip.trashHint'),
          'aria-label': t('chip.trash', { n: count }),
          onClick: () => {
            window.dispatchEvent(new CustomEvent(EVENT, { detail: { trashOnly: true } }))
          },
        },
        t('chip.trash', { n: count }),
      )
    }
