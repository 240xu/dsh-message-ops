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
    /** 偏好缓存：设置分区已移除，默认用浮层胶囊（0.54.0 的形态），保证无会话时也能进回收站。 */
    var __uiPrefs = { v: 1, trashLocation: 'floating' }

    /** 旧偏好 `settings`（入口在设置页）随分区移除，按浮层胶囊兜底。 */
    function normalizeTrashLocation(value) {
      if (!value || TRASH_LOCATIONS.indexOf(value) < 0) return null
      return value === 'settings' ? 'floating' : value
    }

    /** 当前偏好（同步读缓存；组件用 `useUiPrefs()` 订阅变化）。 */
    function uiPrefs() {
      return __uiPrefs
    }

    /** 读偏好（GET /prefs）；失败保留缓存，不抛给 UI。 */
    async function loadUiPrefs() {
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
        const onChanged = () => refresh()
        window.addEventListener(CHANGED_EVENT, onChanged)
        // 只在「偏好变化」的广播上重读：回收站的增删由 `useTrashEntries` 订阅并重读，
        // 两处都订阅会让一次广播变成两次防抖投递（胶囊测试实测 2 ≠ 1）。
        const offXtab = subscribeXtabChanges(change => {
          if (change && change.kind === 'prefs') refresh()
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
      return Array.isArray(r.data.entries) ? r.data.entries : []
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
    function useTrashEntries() {
      const [entries, setEntries] = useState([])
      const [state, setState] = useState('idle')
      const [error, setError] = useState(null)
      const seq = useRef(0)
      const load = useCallback(async () => {
        const requestId = ++seq.current
        try {
          const next = await fetchTrashEntries()
          if (requestId !== seq.current) return
          setEntries(next)
          setState('ready')
          setError(null)
        } catch (reason) {
          if (requestId !== seq.current) return
          setState('error')
          setError(errText(reason, __t('errorPrefix')))
        }
      }, [])
      useEffect(() => {
        void load()
        const onChanged = () => void load()
        window.addEventListener(CHANGED_EVENT, onChanged)
        window.addEventListener(SESSION_EVENT, onChanged)
        const offXtab = subscribeXtabChanges(onChanged)
        // 回收站条目会自行过期；5 分钟兜底重拉（与胶囊一致）。
        const timer = setTimeout(() => void load(), 300000)
        return () => {
          window.removeEventListener(CHANGED_EVENT, onChanged)
          window.removeEventListener(SESSION_EVENT, onChanged)
          if (offXtab) offXtab()
          clearTimeout(timer)
        }
      }, [load])
      return { entries, state, error, reload: load }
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
      const entries = Array.isArray(props && props.entries) ? props.entries : []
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
