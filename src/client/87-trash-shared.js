    // ══ 87-trash-shared · 回收站共享层（0.64.0）════
    //
    // 面板的回收站 Tab 与回收站快捷入口都管理同一批回收站条目。这里只放共用的事实
    // 与动作，状态机各自持有：
    //   · 界面偏好（目前只有“回收站入口显示位置”）的读写与缓存；
    //   · 回收站条目的读 / 恢复 / 永久删除（含 force）三个网络出口；
    //   · `TrashRows` 纯渲染：行标题、到期/状态注记、恢复与永久删除按钮（两击确认）。
    // 面板把它当渲染器；设置分区把它当列表本体 —— 文案与 a11y 名称不会漂成两套。

    /** 三个显示位置（与服务端 `src/prefs.js` 的枚举同源；`settings` 仅作旧值兼容）。 */
    var TRASH_LOCATIONS = ['settings', 'sidebar', 'floating']
    /** 5 分钟兜底刷新（每次重拉后续约，不是一次性 setTimeout）。 */
    var TRASH_REFRESH_MS = 300000
    /** 失败后自动重试延迟（单 timer，成功后清除；与 5 分钟兜底/3s 回焦节流独立）。 */
    var TRASH_RETRY_MS = 10000
    /** 共享条目快照的新鲜窗口：偏好切换/重挂时复用，避免重复请求 `/session/trash`。 */
    var TRASH_STORE_FRESH_MS = 5000
    /** 回焦/回页刷新的最小间隔：避免焦点风暴与标签页抖动触发请求风暴（2–5s 量级）。 */
    var TRASH_RESUME_THROTTLE_MS = 3000
    /** 偏好缓存：设置分区已移除，默认用浮层胶囊（0.54.0 的形态），保证无会话时也能进回收站。 */
    var __uiPrefs = { v: 1, trashLocation: 'floating' }
    /** 是否已至少完成一次 `/prefs` 读取（失败也置 true，回退默认 floating）。 */
    var __uiPrefsLoaded = false
    /** 在途的 `/prefs` 请求：同时挂载的多个入口共享同一发，避免双份请求。 */
    var __uiPrefsInflight = null

    /** 旧偏好 `settings`（入口在设置页）随分区移除，按浮层胶囊兜底。 */
    function normalizeTrashLocation(value) {
      if (!value || TRASH_LOCATIONS.indexOf(value) < 0) return null
      return value === 'settings' ? 'floating' : value
    }

    /** 当前偏好（同步读缓存；组件用 `useUiPrefs()` 订阅变化）。 */
    function uiPrefs() {
      return __uiPrefs
    }

    /** 偏好是否已经完成首次读取（组件据此决定要不要按默认值提前拉取回收站）。 */
    function uiPrefsLoaded() {
      return __uiPrefsLoaded
    }

    /** 读偏好（GET /prefs）；失败保留缓存，不抛给 UI；并发调用共享同一发请求。 */
    async function loadUiPrefs() {
      if (__uiPrefsInflight) return __uiPrefsInflight
      const request = (async () => {
        try {
          const r = await readOpsJson(await fetchWithTimeout('/api/message-ops/prefs', undefined, __readTimeoutMs))
          if (!r.ok) return __uiPrefs
          const next = r.data && r.data.prefs
          const location = next ? normalizeTrashLocation(next.trashLocation) : null
          if (location !== null) {
            __uiPrefs = { v: 1, trashLocation: location }
          }
          return __uiPrefs
        } catch {
          return __uiPrefs
        } finally {
          __uiPrefsLoaded = true
        }
      })()
      __uiPrefsInflight = request
      try {
        return await request
      } finally {
        if (__uiPrefsInflight === request) __uiPrefsInflight = null
      }
    }

    /** 写偏好（POST /prefs）；成功后更新缓存并广播失效（其它标签页/胶囊跟着换位置）。 */
    async function saveUiPrefs(patch) {
      const r = await postWithLockRetry('/api/message-ops/prefs', patch)
      if (!r.ok) throw opsError(r.status, r.data)
      const next = r.data && r.data.prefs
      const location = next ? normalizeTrashLocation(next.trashLocation) : null
      if (location !== null) {
        __uiPrefs = { v: 1, trashLocation: location }
      }
      __uiPrefsLoaded = true
      emitChanged({ kind: 'prefs' })
      return __uiPrefs
    }

    /** 订阅偏好变化（本页事件 + 其它标签页广播），返回当前偏好。 */
    function useUiPrefs() {
      useLocaleRevision()
      const [prefs, setPrefs] = useState(__uiPrefs)
      useEffect(() => {
        let alive = true
        const refresh = () => {
          loadUiPrefs().then(next => {
            if (alive && next) setPrefs({ ...next })
          })
        }
        void refresh()
        // 只有偏好变化（或无 kind 的旧事件）才重读 /prefs；删会话/回滚等广播
        // 由各自的订阅者处理，这里重读只会多打一发 GET。
        const onChanged = event => {
          const detail = event && event.detail
          if (detail && detail.kind && detail.kind !== 'prefs') return
          refresh()
        }
        window.addEventListener(CHANGED_EVENT, onChanged)
        // 只在「偏好变化」的广播上重读：回收站的增删由 `useTrashEntries` 订阅并重读，
        // 两处都订阅会让一次广播变成两次防抖投递（胶囊测试实测 2 ≠ 1）。
        const offXtab = subscribeXtabChanges(change => {
          const hasPrefs =
            change &&
            (change.kind === 'prefs' ||
              (Array.isArray(change.kinds) && change.kinds.indexOf('prefs') >= 0))
          if (!hasPrefs) return
          refresh()
        })
        return () => {
          alive = false
          window.removeEventListener(CHANGED_EVENT, onChanged)
          if (offXtab) offXtab()
        }
      }, [])
      return prefs
    }

    /** GET /session/trash → 条目数组（失败抛 opsError）。 */
    async function fetchTrashEntries() {
      const r = await readOpsJson(await fetchWithTimeout('/api/message-ops/session/trash', undefined, __readTimeoutMs))
      if (!r.ok) throw opsError(r.status, r.data)
      return normalizeTrashEntries(r.data.entries)
    }

    /**
     * 过滤畸形回收站条目（0.80.6）：服务端响应 / 旧缓存里的 null、非对象、
     * 缺少可操作 trashId 的条目会让 TrashRows 渲染抛错，或被当成可点击的死行。
     * @param {*} entries 响应 `entries` 字段
     * @returns {Array<object>}
     */
    function normalizeTrashEntries(entries) {
      if (!Array.isArray(entries)) return []
      const out = []
      for (const item of entries) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const id = item.trashId
        if (!((typeof id === 'string' && id !== '') || (typeof id === 'number' && Number.isFinite(id)))) continue
        // 0.80.8：标题/会话 id/状态/到期时间等字段也必须可渲染 —— 对象值直接交给
        // React 会抛「Objects are not valid as a React child」，非法 expiresAt 会
        // 让 new Date(...).toLocaleDateString() 抛错。统一收敛为安全标量。
        const text = value => (typeof value === 'string' ? value : undefined)
        out.push({
          ...item,
          trashId: id,
          title: text(item.title),
          sessionId: text(item.sessionId),
          state: text(item.state),
          expiresAt: typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) ? item.expiresAt : undefined,
          cascadeOf: text(item.cascadeOf),
          corrupt: item.corrupt === true,
          purgePending: item.purgePending === true,
        })
      }
      return out
    }

    /** POST restore；返回 readOpsJson 结果（调用方判 `ok`）。 */
    function postRestoreEntry(trashId) {
      return postWithLockRetry('/api/message-ops/session/restore', { trashId })
    }

    /** POST purge；`force` 只在宿主仍加载着会话时使用（删整个会话目录，不可撤销）。 */
    function postPurgeEntry(trashId, options) {
      const body = options && options.force === true ? { trashId, force: true } : { trashId }
      return postWithLockRetry('/api/message-ops/session/purge', body)
    }

    /** 回收站计数与条目：面板/设置分区/胶囊共用同一套读取与失效订阅。 */
    // ── 0.80.3（P2-8）：共享条目存储 ────────────────────────────────────────
    // 旧实现每个挂载的 hook 各自拉一次 `/session/trash`、各自挂 5 分钟一次性定时器；
    // 回收站胶囊与侧栏入口同时挂载 → 双份请求。同时入口组件即使当前位置不匹配，
    // 也在顶部无条件调用 hook → 两个位置都白拉一次。这里改为：
    //   · 条目存在模块级共享存储（快照 + 单飞请求 + 5s 新鲜窗口）；
    //   · 只有 enabled=true 的入口（当前偏好所在位置）才订阅事件 / 排兜底定时器；
    //   · 兜底刷新每次重拉后续约下一个 5 分钟；
    //   · 订阅者归零时解绑事件 / 关闭跨页通道 / 清掉定时器。
    var __trashStore = {
      entries: [],
      state: 'idle',
      error: null,
      loadedAt: 0,
      inflight: null,
      queuedForce: null,
      subscribers: new Set(),
      timer: null,
      retryTimer: null,
      listeners: null,
      lastResumeAt: 0,
    }

    function clearTrashRetry() {
      if (__trashStore.retryTimer != null) {
        clearTimeout(__trashStore.retryTimer)
        __trashStore.retryTimer = null
      }
    }

    function armTrashRetry() {
      if (__trashStore.retryTimer != null || __trashStore.subscribers.size === 0) return
      __trashStore.retryTimer = setTimeout(() => {
        __trashStore.retryTimer = null
        if (__trashStore.subscribers.size === 0) return
        void loadTrashEntriesShared({ force: true })
      }, TRASH_RETRY_MS)
    }

    function trashSnapshot() {
      return { entries: __trashStore.entries, state: __trashStore.state, error: __trashStore.error }
    }

    function notifyTrashSubscribers() {
      const snapshot = trashSnapshot()
      for (const notify of Array.from(__trashStore.subscribers)) {
        try {
          notify(snapshot)
        } catch {
          /* 单个订阅者渲染失败不影响其它入口 */
        }
      }
    }

    /** 拉取回收站条目：并发共享单飞；force 绕过新鲜窗口（广播/兜底/手动 reload）。 */
    function loadTrashEntriesShared(options) {
      const force = !!(options && options.force)
      if (__trashStore.inflight) {
        if (!force) return __trashStore.inflight
        // 单飞进行中收到强制刷新（写盘广播/兜底/手动 reload）：不能直接复用旧请求，
        // 否则旧快照落地后这次强制刷新被吞掉，新条目要等 5 分钟兜底或下一次事件。
        if (__trashStore.queuedForce) return __trashStore.queuedForce
        const prior = __trashStore.inflight
        const queued = prior
          .catch(() => {})
          .then(() => {
            if (__trashStore.queuedForce === queued) __trashStore.queuedForce = null
            if (__trashStore.inflight === prior) __trashStore.inflight = null
            return loadTrashEntriesShared({ force: true })
          })
        __trashStore.queuedForce = queued
        return queued
      }
      if (
        !force &&
        __trashStore.loadedAt > 0 &&
        Date.now() - __trashStore.loadedAt < TRASH_STORE_FRESH_MS
      ) {
        return Promise.resolve(__trashStore.entries)
      }
      const request = (async () => {
        try {
          const next = await fetchTrashEntries()
          __trashStore.entries = next
          __trashStore.state = 'ready'
          __trashStore.error = null
          __trashStore.loadedAt = Date.now()
          clearTrashRetry()
          notifyTrashSubscribers()
          return next
        } catch (reason) {
          __trashStore.state = 'error'
          __trashStore.error = errText(reason, __t('errorPrefix'))
          armTrashRetry()
          notifyTrashSubscribers()
          return __trashStore.entries
        }
      })()
      __trashStore.inflight = request
      request.finally(() => {
        if (__trashStore.inflight === request) __trashStore.inflight = null
      })
      return request
    }

    /** 排程下一次 5 分钟兜底刷新；每次到点重拉完成后续约。 */
    function armTrashFallback() {
      if (__trashStore.timer != null || __trashStore.subscribers.size === 0) return
      __trashStore.timer = setTimeout(() => {
        __trashStore.timer = null
        if (__trashStore.subscribers.size === 0) return
        void loadTrashEntriesShared({ force: true }).then(() => {
          if (__trashStore.subscribers.size > 0) armTrashFallback()
        })
      }, TRASH_REFRESH_MS)
    }

    /** 共享存储的订阅/退订：第一个订阅者绑定窗口事件，最后一个解绑并清理定时器。 */
    function retainTrashStore(notify) {
      __trashStore.subscribers.add(notify)
      if (__trashStore.subscribers.size === 1) {
        const onChanged = event => {
          const detail = event && event.detail
          if (detail && detail.kind === 'prefs') return
          void loadTrashEntriesShared({ force: true })
        }
        // 0.80.13：外部/直连 `POST /session/delete` 不经过插件事件总线；页面重新获得
        // 焦点、标签页回到可见或 bfcache 恢复（pageshow）时，若共享 store 已有订阅且
        // 不是首次加载在途，按最小间隔节流强制重拉一次 `/session/trash`。
        const onResume = () => {
          if (__trashStore.subscribers.size === 0) return
          if (__trashStore.loadedAt === 0 && __trashStore.state === 'idle' && __trashStore.inflight) return
          const now = Date.now()
          if (__trashStore.lastResumeAt > 0 && now - __trashStore.lastResumeAt < TRASH_RESUME_THROTTLE_MS) return
          __trashStore.lastResumeAt = now
          void loadTrashEntriesShared({ force: true })
        }
        const doc = typeof document !== 'undefined' ? document : null
        const onVisibility = () => {
          if (!doc) return
          if (doc.visibilityState === 'hidden' || doc.hidden === true) return
          onResume()
        }
        window.addEventListener(CHANGED_EVENT, onChanged)
        window.addEventListener(SESSION_EVENT, onChanged)
        window.addEventListener('focus', onResume)
        window.addEventListener('pageshow', onResume)
        if (doc && typeof doc.addEventListener === 'function') {
          doc.addEventListener('visibilitychange', onVisibility)
        }
        const offXtab = subscribeXtabChanges(change => {
          if (change && change.kind === 'prefs') return
          void loadTrashEntriesShared({ force: true })
        })
        __trashStore.listeners = { onChanged, offXtab, onResume, onVisibility, doc }
        armTrashFallback()
        // 0.80.16：失败态下最后一个订阅者卸载会清掉 10s retry timer；若在 5s
        // 新鲜窗口内重挂载，loadTrashEntriesShared() 会直接返回缓存错误快照而不
        // 发请求，必须在这里补回自动重试，否则只剩 5 分钟兜底。
        if (__trashStore.state === 'error') armTrashRetry()
      }
      let released = false
      return () => {
        if (released) return
        released = true
        __trashStore.subscribers.delete(notify)
        if (__trashStore.subscribers.size > 0) return
        const listeners = __trashStore.listeners
        __trashStore.listeners = null
        if (listeners) {
          window.removeEventListener(CHANGED_EVENT, listeners.onChanged)
          window.removeEventListener(SESSION_EVENT, listeners.onChanged)
          window.removeEventListener('focus', listeners.onResume)
          window.removeEventListener('pageshow', listeners.onResume)
          if (listeners.doc && typeof listeners.doc.removeEventListener === 'function') {
            listeners.doc.removeEventListener('visibilitychange', listeners.onVisibility)
          }
          if (listeners.offXtab) listeners.offXtab()
        }
        __trashStore.lastResumeAt = 0
        if (__trashStore.timer != null) {
          clearTimeout(__trashStore.timer)
          __trashStore.timer = null
        }
        clearTrashRetry()
      }
    }

    /**
     * 回收站条目 hook。
     * @param {boolean} [enabled] 只有当前位置的入口传 true：false 时既不订阅也不请求
     *   （hook 仍无条件调用，满足 React hooks 顺序约束）。
     */
    function useTrashEntries(enabled) {
      const active = enabled !== false
      const [snapshot, setSnapshot] = useState(() => trashSnapshot())
      const load = useCallback(() => loadTrashEntriesShared({ force: true }), [])
      useEffect(() => {
        if (!active) return undefined
        let alive = true
        const sync = next => {
          if (alive) setSnapshot(next)
        }
        sync(trashSnapshot())
        void loadTrashEntriesShared()
        const release = retainTrashStore(sync)
        return () => {
          alive = false
          release()
        }
      }, [active])
      return { entries: snapshot.entries, state: snapshot.state, error: snapshot.error, reload: load }
    }

    /**
     * 回收站行渲染（纯展示 + 回调，自身不请求）。
     *
     * @param {object} props entries/busy/purgeId/t 来自调用方状态机；
     *   onRestore/onPurge 由调用方实现（两击确认的状态也在调用方）
     * @returns {object} React 节点
     */
    function TrashRows(props) {
      const t = (props && props.t) || __t
      const entries = normalizeTrashEntries(props && props.entries)
      if (entries.length === 0) return React.createElement('div', { className: 'mopsEmpty' }, t('panel.trashEmpty'))
      return React.createElement(
        'div',
        { className: 'mopsTrashList' },
        entries.map(item => {
          // 0.56.0（a11y）：每行两个按钮的可见文案完全一样，读屏按名字列按钮时
          // 分不清是哪条会话 —— 名称里补标题（title 缺失用「未命名会话」）。
          const entryTitle = item.title || t('panel.untitled')
          return React.createElement(
            'div',
            { className: 'mopsTrashItem', key: item.trashId },
            React.createElement(
              'div',
              { className: 'mopsTrashMain' },
              React.createElement('div', { className: 'mopsTrashTitle' }, entryTitle),
              React.createElement(
                'div',
                { className: 'mopsTrashMeta' },
                (item.sessionId || t('panel.trashManual')) +
                  (item.state === 'moving'
                    ? ' · ' + t('panel.trashManualExpiry')
                    : item.expiresAt
                      ? ' · ' + t('panel.expires') + ' ' + new Date(item.expiresAt).toLocaleDateString()
                      : '') +
                  (item.state === 'pending-move'
                    ? ' · ' + t(item.purgePending ? 'panel.trashPendingPurge' : 'panel.trashPendingMove')
                    : '') +
                  (item.cascadeOf ? ' · ' + t('panel.trashSubagent') : ''),
              ),
            ),
            item.state === 'moving' || item.state === 'corrupt' || item.corrupt === true
              ? React.createElement(
                  'span',
                  { className: 'mopsTrashNote' },
                  item.state === 'corrupt' || item.corrupt === true ? t('panel.trashCorrupt') : t('panel.trashMoving'),
                )
              : React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'mopsAction',
                    'aria-label': t('panel.restoreEntry', { title: entryTitle }),
                    disabled: !!props.busy,
                    onClick: () => props.onRestore(item.trashId),
                  },
                  props.busy === 'restore:' + item.trashId ? t('panel.busy') : t('panel.restore'),
                ),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'mopsAction danger',
                'aria-label':
                  props.purgeId === item.trashId
                    ? t('panel.purgeConfirmEntry', { title: entryTitle })
                    : t('panel.purgeEntry', { title: entryTitle }),
                disabled: !!props.busy,
                onClick: () => props.onPurge(item.trashId),
              },
              props.busy === 'purge:' + item.trashId
                ? t('panel.busy')
                : props.purgeId === item.trashId
                  ? t('panel.purgeConfirm')
                  : t('panel.purge'),
            ),
          )
        }),
      )
    }
