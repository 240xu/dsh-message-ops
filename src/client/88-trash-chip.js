    // ══ 88-trash-chip · 回收站快捷入口（0.54.0 引入，0.64.0 改为「按偏好选位置」）════
    //
    // 缺陷（旧宿主实测）：面板唯一入口在「会话头部动作」槽，属于 per-session。
    // 用户把工作区里**最后一个**会话删进回收站后，侧栏空、主区回「选择工作区」，
    // 手里没有任何 UI 入口能进回收站恢复 —— 回收站里的会话在 UI 上等于永久丢失。
    //
    // 0.74.0：设置分区移除后，这里就是回收站的常驻快捷入口：
    //   · `floating`（默认）→ 右下角常驻胶囊（0.54.0 的形态）；
    //   · `sidebar` → 侧栏 footer 的小入口（与宿主 Settings 行同排）；
    //   · 旧值 `settings` → 客户端按 `floating` 兜底（87-trash-shared 归一）。
    // 两处都只在回收站非空时出现；点击都派发同一个 open 事件（回收站视图，不需要
    // sessionId）。展开/收起与计数都走 `useTrashEntries`（与面板回收站 Tab 同源）。
    function TrashIcon(props) {
      return React.createElement(
        'svg',
        Object.assign(
          {
            width: 16,
            height: 16,
            viewBox: '0 0 16 16',
            fill: 'none',
            'aria-hidden': 'true',
            focusable: 'false',
            style: { flex: 'none' },
          },
          props || {},
        ),
        React.createElement('path', {
          d: TRASH_PATH,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function openTrashView(event) {
      const detail = { trashOnly: true }
      const trigger = event && event.currentTarget
      // 0.80.17：触摸点按不一定聚焦按钮，打开入口显式传入实际触发元素。
      if (trigger && typeof trigger.focus === 'function') detail.trigger = trigger
      window.dispatchEvent(new CustomEvent(EVENT, { detail }))
    }

    /** 右下角浮层胶囊（0.54.0 形态；只在偏好为 floating 时渲染）。 */
    function TrashChip(props) {
      const t = (props && props.t) || __t
      ensurePanelStyle()
      useLocaleRevision()
      const prefs = useUiPrefs()
      // 0.80.3（P2-8）：只有当前偏好位置的入口订阅回收站数据；未落定前不按默认值
      // 提前拉取。hook 仍无条件调用（仅传 enabled），保持 hooks 顺序稳定。
      const active = uiPrefsLoaded() && prefs.trashLocation === 'floating'
      const { entries, state, error } = useTrashEntries(active)
      if (!active) return null
      const count = entries.length
      const stale = state === 'error'
      if (count <= 0 && !stale) return null
      // 0.80.7：共享 store 刷新失败时保留旧 entries，但不能静默当成功 ——
      // 胶囊显示可见警告 + title 暴露最后一次错误，点击仍可进回收站重试。
      const errorText = stale ? error || t('panel.loadFail') : ''
      const label = count > 0 ? t('chip.trash', { n: count }) : t('chip.trashLoadFail')
      return React.createElement(
        'button',
        {
          type: 'button',
          className: 'mopsTrashChip' + (stale ? ' mopsTrashStale' : ''),
          'data-dsh-message-ops': 'trash-chip',
          'data-stale': stale ? 'true' : undefined,
          title: stale ? t('chip.trashHint') + ' · ' + errorText : t('chip.trashHint'),
          'aria-label': stale ? label + ' · ' + errorText : label,
          onClick: openTrashView,
        },
        React.createElement(TrashIcon, null),
        label,
        stale && count > 0
          ? React.createElement(
              'span',
              {
                className: 'mopsTrashWarn',
                role: 'status',
                title: errorText,
                'aria-label': errorText,
              },
              '!',
            )
          : null,
      )
    }

    /**
     * 侧栏 footer 快捷入口（`sidebar.footer.action`，只在偏好为 sidebar 时渲染）。
     * 窄栏（`wide=false`）只显示图标，可访问名称仍带计数。
     */
    function TrashSidebarShortcut(props) {
      const t = (props && props.t) || __t
      ensurePanelStyle()
      useLocaleRevision()
      const prefs = useUiPrefs()
      const active = uiPrefsLoaded() && prefs.trashLocation === 'sidebar'
      const { entries, state, error } = useTrashEntries(active)
      if (!active) return null
      const count = entries.length
      const stale = state === 'error'
      if (count <= 0 && !stale) return null
      // 0.80.7：与胶囊同口径，侧栏入口失败时保留旧计数但显示警告与最后一次错误。
      const errorText = stale ? error || t('panel.loadFail') : ''
      const label = count > 0 ? t('chip.trash', { n: count }) : t('chip.trashLoadFail')
      const wide = !(props && props.wide === false)
      return React.createElement(
        'button',
        {
          type: 'button',
          className: 'mopsTrashShortcut' + (stale ? ' mopsTrashStale' : ''),
          'data-dsh-message-ops': 'trash-shortcut',
          'data-stale': stale ? 'true' : undefined,
          'aria-label': stale ? label + ' · ' + errorText : label,
          title: stale ? t('chip.trashHint') + ' · ' + errorText : t('chip.trashHint'),
          onClick: openTrashView,
        },
        React.createElement(TrashIcon, null),
        wide && count > 0 ? React.createElement('span', { className: 'mopsTrashShortcutLabel' }, String(count)) : null,
        stale && count > 0
          ? React.createElement(
              'span',
              {
                className: 'mopsTrashWarn',
                role: 'status',
                title: errorText,
                'aria-label': errorText,
              },
              '!',
            )
          : null,
      )
    }
