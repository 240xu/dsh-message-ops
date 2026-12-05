    // ══ 89-settings-section · 设置页「消息操作」分区（0.64.0） ══
    //
    // 用户要求：回收站从右下角浮层搬进设置，并提供一个“显示位置”切换。这个分区
    // 既是回收站本体（列表 / 恢复 / 永久删除 / 强制删除），也是位置的配置处。
    //
    // 为什么这里也有一份“两击确认”状态机：面板与设置页是两个渲染面，但动作语义
    // 与网络出口共用 87-trash-shared（`postRestoreEntry` / `postPurgeEntry`）；
    // 状态机各自持有只是为了各自的焦点/横幅位置，不是第二套后端逻辑。
    //
    // 宿主契约（`dsh-client-ui-settings/lib/types/client/contract/slots.d.ts`）：
    // `settings.section` 的注册项带 `id`（导航键）、`order`、`label`（locale thunk），
    // 组件收到 `{id, close}`；`close()` 是“离开设置面板”的唯一下一步。
    function SettingsSection(props) {
      const t = (props && props.t) || __t
      ensurePanelStyle()
      useLocaleRevision()
      const prefs = useUiPrefs()
      const { entries, state: trashState, error: trashError, reload } = useTrashEntries()
      const [busy, setBusy] = useState('')
      const [purgeId, setPurgeId] = useState(null)
      const [deferred, setDeferred] = useState(null)
      const [forceArm, setForceArm] = useState(null)
      const [notice, setNotice] = useState(null)
      // 0.68.0：一键清空（不可逆）—— `emptyArm` 是第一次点击后的确认态；
      // `emptyAck` 是勾选（与删除会话同一套「勾选才可确认」的语汇）。
      const [emptyArm, setEmptyArm] = useState(false)
      const [emptyAck, setEmptyAck] = useState(false)
      const [emptyResult, setEmptyResult] = useState(null)
      const close = (props && props.close) || null

      const setLocation = async location => {
        if (busy) return
        setBusy('prefs')
        setNotice(null)
        try {
          await saveUiPrefs({ trashLocation: location })
          notifyDone(t('settings.saved'))
          setNotice({ kind: 'ok', text: t('settings.saved') })
        } catch (reason) {
          setNotice({ kind: 'err', text: errText(reason, t('settings.saveFailed')) })
        } finally {
          setBusy('')
        }
      }

      const restoreEntry = async trashId => {
        if (busy) return
        setBusy('restore:' + trashId)
        setNotice(null)
        try {
          const r = await postRestoreEntry(trashId)
          if (!r.ok) throw opsError(r.status, r.data)
          notifyDone(t('panel.restored'))
          setNotice({ kind: 'ok', text: t('panel.restored') })
          emitChanged({ kind: 'session-restore' })
          await reload()
        } catch (reason) {
          setNotice({ kind: 'err', text: timeoutText(reason, t('errorPrefix')) })
        } finally {
          setBusy('')
        }
      }

      const purgeEntry = async trashId => {
        if (busy) return
        if (purgeId !== trashId) {
          setPurgeId(trashId)
          return
        }
        setBusy('purge:' + trashId)
        setNotice(null)
        try {
          const r = await postPurgeEntry(trashId)
          if (!r.ok) throw opsError(r.status, r.data)
          if (r.data && r.data.deferred === true) {
            // 文件仍被宿主占用：条目保留并标记，走「重启后自动删除」；同时给强制出口。
            setPurgeId(null)
            setDeferred({ trashId, title: (r.data && r.data.title) || null })
            setForceArm(null)
            setNotice({ kind: 'ok', text: t('panel.purgeDeferred') })
            emitChanged({ kind: 'session-purge' })
            await reload()
            return
          }
          setPurgeId(null)
          notifyDone(t('panel.purged'))
          setNotice({ kind: 'ok', text: t('panel.purged') })
          emitChanged({ kind: 'session-purge' })
          await reload()
        } catch (reason) {
          const text = timeoutText(reason, t('errorPrefix'))
          if (isTrashEntryStaleForSettings(reason)) {
            setPurgeId(null)
            setDeferred(null)
            await reload()
          }
          setNotice({ kind: 'err', text })
        } finally {
          setBusy('')
        }
      }

      const forcePurge = async () => {
        if (!deferred || busy) return
        if (forceArm !== deferred.trashId) {
          setForceArm(deferred.trashId)
          return
        }
        const trashId = deferred.trashId
        setBusy('force:' + trashId)
        setNotice(null)
        try {
          const r = await postPurgeEntry(trashId, { force: true })
          if (!r.ok) throw opsError(r.status, r.data)
          setDeferred(null)
          setForceArm(null)
          setPurgeId(null)
          notifyDone(t('panel.purgedForced'))
          setNotice({ kind: 'ok', text: t('panel.purgedForced') })
          emitChanged({ kind: 'session-purge' })
          await reload()
        } catch (reason) {
          setNotice({ kind: 'err', text: timeoutText(reason, t('errorPrefix')) })
        } finally {
          setBusy('')
        }
      }

      /**
       * 恢复一整组（0.68.1）：一次请求恢复「根 + 它的级联子会话」，逐条部分成功。
       * @param {string[]} trashIds 该组的全部条目
       */
      const restoreGroup = async trashIds => {
        if (busy) return
        setBusy('restore-group:' + trashIds[0])
        setNotice(null)
        try {
          const r = await postRestoreBatch(trashIds)
          if (!r.ok) throw opsError(r.status, r.data)
          const data = r.data || {}
          const restored = (data.restored || []).length
          const failed = (data.failed || []).length
          const text = failed > 0 ? t('settings.restoreGroupPartial', { n: String(restored), f: String(failed) }) : t('settings.restoreGroupDone', { n: String(restored) })
          notifyDone(text)
          setNotice({ kind: failed > 0 ? 'err' : 'ok', text })
          emitChanged({ kind: 'session-restore' })
          await reload()
        } catch (reason) {
          setNotice({ kind: 'err', text: timeoutText(reason, t('errorPrefix')) })
        } finally {
          setBusy('')
        }
      }

      /**
       * 一键清空回收站（0.68.0）。
       *
       * 不可逆动作用「勾选 + 二次点击」两道门：第一次点击只是展开确认条，
       * 勾选后才真正发请求（服务端另有 `confirm:true` 强校验）。
       * 结果按服务端返回的 purged / deferred / forced / failed 四类如实展示 ——
       * `deferred` 是「会话仍被宿主占用、重启后自动删」，`failed` 保留可重试。
       */
      const emptyTrash = async force => {
        if (busy) return
        if (!emptyAck) return
        if (!emptyArm) {
          setEmptyArm(true)
          return
        }
        setBusy(force ? 'empty-force' : 'empty')
        setNotice(null)
        setEmptyResult(null)
        try {
          const r = await postPurgeAll(force === true)
          if (!r.ok) throw opsError(r.status, r.data)
          const data = r.data || {}
          setEmptyArm(false)
          setEmptyAck(false)
          setEmptyResult({
            purged: (data.purged || []).length,
            deferred: (data.deferred || []).length,
            forced: (data.forced || []).length,
            failed: data.failed || [],
          })
          const text = t('settings.emptied', {
            n: String((data.purged || []).length + (data.forced || []).length),
            d: String((data.deferred || []).length),
            f: String((data.failed || []).length),
          })
          notifyDone(text)
          setNotice({ kind: (data.failed || []).length > 0 ? 'err' : 'ok', text })
          emitChanged({ kind: 'session-purge' })
          await reload()
        } catch (reason) {
          setNotice({ kind: 'err', text: timeoutText(reason, t('errorPrefix')) })
        } finally {
          setBusy('')
        }
      }

      // ── 0.68.0 会话清理（批量删除） ──────────────────────────────────────
      // 数据来自宿主客户端的 sessions 服务（`list.getSnapshot()`），只用于**展示与勾选**；
      // 真正的标题校验在服务端逐条做（`expectedTitle`），前端不承担安全责任。
      const [rows, setRows] = useState([])
      const [rowsState, setRowsState] = useState('idle')
      const [picked, setPicked] = useState({}) // sessionId -> expectedTitle
      const [batchCascade, setBatchCascade] = useState(true)
      // 0.70.0：批量删除的模式开关（与侧栏删除对话框同一语义）。
      // 不勾 = 批量移入回收站；勾上 = 逐条永久删除（不进回收站）。
      const [batchPermanent, setBatchPermanent] = useState(false)
      const [batchArm, setBatchArm] = useState(false)
      const [batchAck, setBatchAck] = useState(false)
      const [batchResult, setBatchResult] = useState(null)

      const loadSessions = useCallback(() => {
        const svc = __sessionsSvc
        const snap = svc && svc.list && typeof svc.list.getSnapshot === 'function' ? svc.list.getSnapshot() : null
        const items = snap && Array.isArray(snap.items) ? snap.items : []
        if (items.length === 0) {
          setRows([])
          setRowsState('empty')
          return
        }
        const next = []
        for (const item of items) {
          const id = item && (item.sessionId || item.id)
          if (!id) continue
          // 子代理会话不在侧栏、也不该在这里被单独勾选（它们随父级联）。
          if (item.origin === 'subagent' || item.origin === 'side') continue
          next.push({
            sessionId: id,
            title: String(item.title || id),
            running: item.running === true,
            archived: item.archived === true,
          })
        }
        next.sort((a, b) => String(a.title).localeCompare(String(b.title)))
        setRows(next)
        setRowsState(next.length === 0 ? 'empty' : 'ready')
      }, [])

      // 只在挂载时读一次 + 用户手动「刷新列表」/ 批量删除后重读。
      // **不做定时轮询**：宿主的 sessions 服务没有稳定的变更回调契约，而 setInterval
      // 会在测试与长期打开的设置页里留下永不释放的定时器（实测把整个测试进程挂住）。
      useEffect(() => {
        loadSessions()
      }, [loadSessions])

      const togglePicked = row => {
        setPicked(prev => {
          const next = { ...prev }
          if (next[row.sessionId] !== undefined) delete next[row.sessionId]
          else if (!row.running) next[row.sessionId] = row.title
          return next
        })
      }

      const pickedList = Object.keys(picked)
      const allPicked = rows.length > 0 && pickedList.length === rows.length
      const toggleAll = () => {
        if (allPicked) {
          setPicked({})
          return
        }
        const next = {}
        for (const row of rows) if (!row.running) next[row.sessionId] = row.title
        setPicked(next)
      }

      const runBatchDelete = async () => {
        if (busy) return
        if (pickedList.length === 0 || !batchAck) return
        setBusy('batch-delete')
        setNotice(null)
        setBatchResult(null)
        try {
          const items = pickedList.map(id => ({ sessionId: id, expectedTitle: picked[id] }))
          const r = await postDeleteBatch(items, batchCascade, batchPermanent ? 'purge' : 'trash')
          if (!r.ok) throw opsError(r.status, r.data)
          const data = r.data || {}
          const summary = data.summary || {}
          setBatchResult({ results: data.results || [], summary })
          setPicked({})
          setBatchArm(false)
          setBatchAck(false)
          const text = batchPermanent
            ? t('settings.batchPurgedDone', { n: String(summary.deleted || 0), c: String(summary.cascaded || 0), f: String(summary.failed || 0) })
            : t('settings.batchDone', {
            n: String(summary.deleted || 0),
            c: String(summary.cascaded || 0),
            f: String(summary.failed || 0),
            k: String(summary.forks || 0),
          })
          notifyDone(text)
          setNotice({ kind: (summary.failed || 0) > 0 ? 'err' : 'ok', text })
          emitChanged({ kind: 'session-delete' })
          loadSessions()
          await reload()
        } catch (reason) {
          setNotice({ kind: 'err', text: timeoutText(reason, t('errorPrefix')) })
        } finally {
          setBusy('')
        }
      }

      const LOCATIONS = [
        { value: 'settings', title: t('settings.locationSettings'), hint: t('settings.locationSettingsHint') },
        { value: 'sidebar', title: t('settings.locationSidebar'), hint: t('settings.locationSidebarHint') },
        { value: 'floating', title: t('settings.locationFloating'), hint: t('settings.locationFloatingHint') },
      ]
      return React.createElement(
        'div',
        { className: 'mopsSettingsSection', 'data-dsh-message-ops': 'settings-section' },
        React.createElement('h2', { className: 'mopsSettingsTitle' }, t('settings.title')),
        React.createElement('p', { className: 'mopsSettingsSub' }, t('settings.subtitle')),
        React.createElement(
          'div',
          { className: 'mopsSettingsBlock', role: 'group', 'aria-labelledby': 'mops-settings-location' },
          React.createElement('h3', { id: 'mops-settings-location', className: 'mopsSettingsBlockTitle' }, t('settings.location')),
          LOCATIONS.map(option => {
            const checked = prefs.trashLocation === option.value
            return React.createElement(
              'label',
              { className: 'mopsSettingsOption', key: option.value },
              React.createElement('input', {
                type: 'radio',
                name: 'mops-trash-location',
                value: option.value,
                checked,
                disabled: busy === 'prefs',
                onChange: () => void setLocation(option.value),
              }),
              React.createElement(
                'span',
                { className: 'mopsSettingsOptionText' },
                React.createElement('span', { className: 'mopsSettingsOptionTitle' }, option.title),
                React.createElement('span', { className: 'mopsSettingsOptionHint' }, option.hint),
              ),
            )
          }),
        ),
        React.createElement(
          'div',
          { className: 'mopsSettingsBlock', 'aria-labelledby': 'mops-settings-trash' },
          React.createElement(
            'div',
            { className: 'mopsSettingsBlockHead' },
            React.createElement('h3', { id: 'mops-settings-trash', className: 'mopsSettingsBlockTitle' }, t('settings.trash')),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'mopsAction primary',
                disabled: !!busy,
                onClick: () => {
                  // 先离开设置面板再开回收站视图：两个 overlay 叠在一起时，宿主的设置
                  // 模态会盖住我们的面板。
                  if (typeof close === 'function') close()
                  setTimeout(openTrashView, 0)
                },
              },
              t('settings.openTrash'),
            ),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'mopsAction danger',
                style: { marginLeft: 8 },
                // 空回收站时禁用：没有可清的东西，点它只会让人以为坏掉了。
                disabled: !!busy || entries.length === 0,
                onClick: () => {
                  if (!emptyArm) {
                    setEmptyArm(true)
                    setEmptyAck(false)
                    return
                  }
                  setEmptyArm(false)
                  setEmptyAck(false)
                },
                'aria-expanded': emptyArm ? 'true' : 'false',
              },
              t('settings.emptyTrash'),
            ),
          ),
          React.createElement('p', { className: 'mopsSettingsBlockHint' }, t('settings.openTrashHint')),
          trashState === 'loading' || trashState === 'idle'
            ? React.createElement('div', { className: 'mopsEmpty' }, t('panel.loading'))
            : trashState === 'error'
              ? React.createElement('div', { className: 'mopsBanner err', role: 'alert' }, trashError || t('panel.loadFail'))
              : React.createElement(TrashRows, {
                  entries,
                  busy,
                  purgeId,
                  t,
                  onRestore: restoreEntry,
                  onPurge: purgeEntry,
                }),
          // 0.68.1：级联删除留下的「父 + 子」在回收站里是分散的条目。给每组一个
          // 「恢复整组」入口，避免用户逐条点、还要自己判断哪几条属于同一次删除。
          (function () {
            const groups = new Map() // rootKey -> { root: entry|null, ids: string[] }
            for (const entry of entries) {
              const rootKey = entry.cascadeOf || entry.trashId
              const g = groups.get(rootKey) || { root: null, ids: [] }
              g.ids.push(entry.trashId)
              if (!entry.cascadeOf) g.root = entry
              groups.set(rootKey, g)
            }
            const multi = [...groups.entries()].filter(([, g]) => g.ids.length > 1)
            if (multi.length === 0) return null
            return React.createElement(
              'div',
              { className: 'mopsBanner', role: 'group' },
              multi.map(([rootKey, g]) =>
                React.createElement(
                  'div',
                  { key: rootKey, style: { display: 'flex', alignItems: 'center', gap: 8 } },
                  React.createElement(
                    'span',
                    null,
                    t('settings.restoreGroup', { n: String(g.ids.length), title: (g.root && g.root.title) || rootKey }),
                  ),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'mopsAction primary',
                      disabled: !!busy,
                      onClick: () => void restoreGroup(g.ids),
                    },
                    busy === 'restore-group:' + rootKey ? t('panel.busy') : t('settings.restoreGroupAction'),
                  ),
                ),
              ),
            )
          })(),
          emptyArm && entries.length > 0
            ? React.createElement(
                'div',
                { className: 'mopsBanner warn', role: 'group', 'aria-label': t('settings.emptyTrash') },
                React.createElement(
                  'label',
                  { className: 'mopsSettingsAck' },
                  React.createElement('input', {
                    type: 'checkbox',
                    checked: emptyAck,
                    onChange: event => setEmptyAck(!!(event && event.target && event.target.checked)),
                  }),
                  React.createElement('span', null, t('settings.emptyTrashAck', { n: String(entries.length) })),
                ),
                React.createElement(
                  'div',
                  { style: { marginTop: 8 } },
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'mopsAction danger',
                      disabled: !!busy || !emptyAck,
                      onClick: () => void emptyTrash(false),
                    },
                    busy === 'empty' ? t('panel.busy') : t('settings.emptyTrashConfirm'),
                  ),
                  // live 条目（会话仍被宿主占用）需要显式的强删出口，否则用户只能等重启。
                  entries.some(x => x.state === 'pending-move')
                    ? React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'mopsAction danger',
                          style: { marginLeft: 8 },
                          disabled: !!busy || !emptyAck,
                          onClick: () => void emptyTrash(true),
                        },
                        busy === 'empty-force' ? t('panel.busy') : t('settings.emptyTrashForce'),
                      )
                    : null,
                ),
              )
            : null,
          emptyResult && emptyResult.failed.length > 0
            ? React.createElement(
                'div',
                { className: 'mopsBanner err', role: 'alert' },
                t('settings.emptyTrashFailed', { n: String(emptyResult.failed.length) }),
              )
            : null,
          deferred
            ? React.createElement(
                'div',
                { className: 'mopsBanner warn', role: 'status' },
                React.createElement('span', null, t('panel.forcePurgeHint')),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'mopsAction danger',
                    style: { marginLeft: 10 },
                    disabled: !!busy,
                    onClick: () => void forcePurge(),
                  },
                  busy === 'force:' + deferred.trashId
                    ? t('panel.busy')
                    : forceArm === deferred.trashId
                      ? t('panel.forcePurgeConfirm')
                      : t('panel.forcePurge'),
                ),
              )
            : null,
        ),
        React.createElement(
          'div',
          { className: 'mopsSettingsBlock', 'aria-labelledby': 'mops-settings-cleanup' },
          React.createElement(
            'div',
            { className: 'mopsSettingsBlockHead' },
            React.createElement('h3', { id: 'mops-settings-cleanup', className: 'mopsSettingsBlockTitle' }, t('settings.cleanup')),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'mopsAction',
                disabled: !!busy,
                onClick: () => loadSessions(),
              },
              t('settings.cleanupRefresh'),
            ),
          ),
          React.createElement('p', { className: 'mopsSettingsBlockHint' }, t('settings.cleanupHint')),
          rowsState === 'empty'
            ? React.createElement('div', { className: 'mopsEmpty' }, t('settings.cleanupEmpty'))
            : React.createElement(
                'div',
                { className: 'mopsSettingsCleanup' },
                React.createElement(
                  'label',
                  { className: 'mopsSettingsAck' },
                  React.createElement('input', {
                    type: 'checkbox',
                    checked: allPicked,
                    onChange: () => toggleAll(),
                    disabled: !!busy,
                  }),
                  React.createElement('span', null, t('settings.cleanupAll')),
                ),
                rows.map(row =>
                  React.createElement(
                    'label',
                    { className: 'mopsSettingsAck', key: row.sessionId },
                    React.createElement('input', {
                      type: 'checkbox',
                      checked: picked[row.sessionId] !== undefined,
                      disabled: !!busy || row.running,
                      onChange: () => togglePicked(row),
                      'data-mops-batch-row': row.sessionId,
                    }),
                    React.createElement(
                      'span',
                      null,
                      row.title,
                      row.running
                        ? React.createElement('span', { className: 'mopsSettingsOptionHint' }, ' ' + t('settings.cleanupRunning'))
                        : null,
                    ),
                  ),
                ),
                React.createElement(
                  'label',
                  { className: 'mopsSettingsAck' },
                  React.createElement('input', {
                    type: 'checkbox',
                    checked: batchCascade,
                    onChange: event => setBatchCascade(!!(event && event.target && event.target.checked)),
                    disabled: !!busy,
                  }),
                  React.createElement('span', null, t('settings.cleanupCascade')),
                ),
                // 0.70.0：永久删除开关（与侧栏删除对话框同一语义：不勾=回收站，勾上=永久删除）
                React.createElement(
                  'label',
                  { className: 'mopsSettingsAck' },
                  React.createElement('input', {
                    type: 'checkbox',
                    checked: batchPermanent,
                    onChange: event => setBatchPermanent(!!(event && event.target && event.target.checked)),
                    disabled: !!busy,
                    'data-mops-batch-permanent': '1',
                  }),
                  React.createElement('span', null, t('settings.cleanupPermanent')),
                ),
                React.createElement(
                  'div',
                  { style: { marginTop: 8 } },
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'mopsAction danger',
                      disabled: !!busy || pickedList.length === 0 || row0Running(picked, rows),
                      onClick: () => {
                        if (!batchArm) {
                          setBatchArm(true)
                          setBatchAck(false)
                          return
                        }
                        setBatchArm(false)
                        setBatchAck(false)
                      },
                    },
                    batchArm ? t('settings.batchCancel') : t('settings.batchDelete', { n: String(pickedList.length) }),
                  ),
                ),
                batchArm && pickedList.length > 0
                  ? React.createElement(
                      'div',
                      { className: 'mopsBanner warn', role: 'group' },
                      React.createElement(
                        'label',
                        { className: 'mopsSettingsAck' },
                        React.createElement('input', {
                          type: 'checkbox',
                          checked: batchAck,
                          onChange: event => setBatchAck(!!(event && event.target && event.target.checked)),
                        }),
                        React.createElement(
                          'span',
                          null,
                          batchPermanent
                            ? t('settings.batchAckPurge', { n: String(pickedList.length) })
                            : t('settings.batchAck', { n: String(pickedList.length) }),
                        ),
                      ),
                      React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'mopsAction danger',
                          style: { marginTop: 8 },
                          disabled: !!busy || !batchAck,
                          onClick: () => void runBatchDelete(),
                        },
                        busy === 'batch-delete'
                          ? t('panel.busy')
                          : batchPermanent
                            ? t('settings.batchConfirmPurge', { n: String(pickedList.length) })
                            : t('settings.batchConfirm', { n: String(pickedList.length) }),
                      ),
                    )
                  : null,
              ),
          batchResult && (batchResult.summary.failed > 0 || batchResult.summary.forks > 0)
            ? React.createElement(
                'p',
                { className: 'mopsBanner warn', role: 'status' },
                t('settings.batchSummary', {
                  f: String(batchResult.summary.failed || 0),
                  k: String(batchResult.summary.forks || 0),
                }),
              )
            : null,
        ),
        notice
          ? React.createElement(
              'p',
              {
                className: notice.kind === 'err' ? 'mopsBanner err' : 'mopsBanner ok',
                role: notice.kind === 'err' ? 'alert' : 'status',
              },
              notice.text,
            )
          : null,
      )
    }

    /** 勾选集里是否还有运行中的会话（防御：运行中的行本就不让勾）。 */
    function row0Running(picked, rows) {
      for (const row of rows) if (picked[row.sessionId] !== undefined && row.running) return true
      return false
    }

    /** 与面板 `isTrashEntryStale` 同口径（回收站条目已被别处处理掉）。 */
    function isTrashEntryStaleForSettings(reason) {
      const status = reason && reason.status
      return status === 404 || status === 409 || status === 410
    }
