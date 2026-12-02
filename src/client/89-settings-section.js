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

    /** 与面板 `isTrashEntryStale` 同口径（回收站条目已被别处处理掉）。 */
    function isTrashEntryStaleForSettings(reason) {
      const status = reason && reason.status
      return status === 404 || status === 409 || status === 410
    }
