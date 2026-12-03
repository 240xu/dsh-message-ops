    // ══ 90-apply · 插件装配（apply / 槽注册 / __test） ══
    function apply(ctx) {
      __sessionsSvc = ctx.get('sessions')
      __uiWorkspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null
      if (!__uiWorkspace) {
        try {
          ctx.inject(['uiWorkspace'], sub => {
            __uiWorkspace = sub.uiWorkspace || sub
          })
        } catch {
          /* 0.1.x 无此服务 */
        }
      }
      if (!__sessionsSvc) {
        ctx.inject(['sessions'], sub => {
          __sessionsSvc = sub.sessions
        })
      }
      registerUndoSlash(ctx)
      adoptLocale(ctx.get('locale'), ctx)
      if (!__locale) {
        ctx.inject(['locale'], sub => {
          adoptLocale(sub.locale, ctx)
          refreshSidebarDeleteLabel()
        })
      }
      ctx.on('locale/change', refreshSidebarDeleteLabel)
      if (window.__MOPS_DISABLE_HEADER !== true)
        ctx.slots.inject(SLOT, () =>
          ctx.slots.register(
            {
              name: SLOT,
              id: ROW_ID,
              order: 31,
              ...(__locale ? { locale: NS } : {}),
            },
            OpsButton,
          ),
        )
      // 0.3.0：每条 AI 消息旁的原生回撤按钮（0.1.x 无此槽，inject 自动 no-op）
      ctx.slots.inject(CHAT_ACTIONS_SLOT, () =>
        ctx.slots.register(
          {
            name: CHAT_ACTIONS_SLOT,
            id: CHAT_ACTIONS_ID,
            order: 20,
            ...(__locale ? { locale: NS } : {}),
          },
          MsgSlotActions,
        ),
      )
      // 0.4.0：composer 上方回撤 dock（0.1.x 无此槽自动 no-op）
      ctx.slots.inject(INPUT_DOCK_SLOT, () =>
        ctx.slots.register(
          {
            name: INPUT_DOCK_SLOT,
            id: INPUT_DOCK_ID,
            order: 10,
            ...(__locale ? { locale: NS } : {}),
          },
          RevertDock,
        ),
      )
      ctx.slots.inject(OVERLAY_SLOT, () =>
        ctx.slots.register(
          {
            name: OVERLAY_SLOT,
            id: DIALOG_ID,
            order: 101,
            ...(__locale ? { locale: NS } : {}),
          },
          // 0.24.0：旧对话框（约 407 行）已删除 —— 它只能通过一个从未有人
          // 设置的 LEGACY 开关到达（全仓库零处赋值）。面板是唯一实现。
          OpsPanel,
        ),
      )
      // 0.54.0：回收站入口。（会话头部槽是 per-session，最后一个会话删掉后
      // 用户就没有任何入口能恢复它 —— 见 88-trash-chip 的说明。）
      ctx.slots.inject(OVERLAY_SLOT, () =>
        ctx.slots.register(
          {
            name: OVERLAY_SLOT,
            id: 'message-ops-trash-chip',
            order: 102,
            ...(__locale ? { locale: NS } : {}),
          },
          TrashChip,
        ),
      )
      // 0.64.0：回收站搬进设置页 —— 注册「消息操作」分区（列表 + 显示位置切换）。
      // 分区在设置导航里常驻（它是配置处，位置选到别处也能从这里切回来）。
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            // ⚠️ id 不能与 `conversation.session.header.actions` 的 `message-ops` 重名：
            // 宿主按插槽分命名空间注册没问题，但测试 harness 与排障时常按 id 直取组件。
            id: 'message-ops-settings',
            order: 40,
            label: () => __t('settings.nav'),
            ...(__locale ? { locale: NS } : {}),
          },
          SettingsSection,
        ),
      )
      // 0.64.0：可选快捷入口 —— 侧栏 footer（与宿主 Settings 行同排）。
      // 组件自身按偏好为空时返回 null，因此这里无条件注册。
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          {
            name: 'sidebar.footer.action',
            id: 'message-ops-trash',
            order: 90,
            ...(__locale ? { locale: NS } : {}),
          },
          TrashSidebarShortcut,
        ),
      )
      // 0.67.0（删除菜单）：优先用宿主的官方 seam —— `contextMenus.register` 的
      // `danger:true` 会得到宿主自己的红字 + 危险 hover + `role=separator` + 键盘可达，
      // 且「选中后宿主先关菜单再执行」；这些都是自绘 DOM 项拿不到的。
      // 只有宿主没有该服务时（极老版本）才回落到自绘项（兜底路径已修正归属判定）。
      try {
        ctx.inject(['contextMenus'], sub => {
          const menus = sub.contextMenus || sub
          if (!menus || typeof menus.register !== 'function') return
          ctx.slots.inject('contextMenu.icon', function* () {
            yield ctx.slots.register({ name: 'contextMenu.icon', key: 'message-ops.trash' }, TrashIcon)
          })
          ctx.effect(
            () =>
              menus.register({
                id: 'message-ops.delete-session',
                target: 'session',
                order: 700,
                resolve: ({ sessionId, displayTitle }) => [
                  {
                    id: 'delete-session',
                    label: __t('menu.deleteSession'),
                    icon: { key: 'message-ops.trash' },
                    danger: true,
                    separatorBefore: true,
                    afterContent: true,
                    run: () => openSessionDeleteDialog({ sessionId, title: displayTitle }),
                  },
                ],
              }),
            'dsh-message-ops: session delete menu action',
          )
          setOfficialSessionMenu()
        })
      } catch {
        /* 老宿主没有 contextMenus：继续用自绘兜底 */
      }
      installSidebarOps()
      installUserRevertInjector()
    }

    return {
      apply,
      inject: ['slots'],
      __test: {
        activityTransition,
        forkBoundaryBefore,
        writeSessionDraft,
        // 0.26.0：编辑并重发的编排层 + 官方发送面（可注入 deps 真执行断言时序）
        sendEditAndRevert,
        promptEditedText,
        EDIT_SOURCE,
        // 0.28.0 就地编辑（替代浮层）：真执行测试面
        openInlineEdit,
        closeInlineEdit,
        rehydrateInlineEdit,
        // 0.31.0：宿主 devkit 缺席时的自绘反馈（真执行测试用）
        notifyDone,
        // 0.32.0：Esc 分层决策 / 超时请求（真执行测试用）
        panelEscapeAction,
        fetchWithTimeout,
        setReadTimeoutForTests,
        // 0.24.0 P4：按会话隔离的 InputActions 访问面（真执行测试用）
        rememberInputActions,
        forgetInputActions,
        inputActionsFor,
        sessionKeyOf,
        __inputActionsBySession,
        // 0.25.0（手感）：面板全文取数层（缓存 + 尾随防抖 + 单飞）的真执行测试面
        loadPanelText,
        panelTextMetaOf,
        clearPanelTextCache,
        PANEL_TEXT_DEBOUNCE_MS,
        // 0.27.0 回撤语义回归面（真机复现后抽出，见 test/revert-semantics.test.js）
        isActiveMarker,
        isRevertTarget,
        pickRevertTarget,
        revertRowsOf,
        dockRowLabel,
        dockRowText,
        dockPreviewOf,
        activeMarkers,
        // 0.32.2：/undo 的会话守卫（缓存必须属于当前会话）
        lastRevertable,
        // 0.53.1：注入器 rowsCache 的**只读快照**（测试观测口）。
        // 滚动 → rAF → scan → fetchRows 是一条异步链，没有可观察的完成信号时
        // 测试只能 `sleep(ms)` 赌它跑完 —— 慢机上就是假红。这里交出的是一份
        // 标量快照（rows 是行数，不是行数组），既改不动缓存本体，也不把闭包
        // 里的函数/大对象漏出去；未装注入器时返回 null。
        peekRowsCache: () => {
          const cache = __peekRowsCache ? __peekRowsCache() : null
          if (!cache) return null
          return {
            sid: cache.sid,
            at: cache.at,
            partial: cache.partial === true,
            running: cache.running === true,
            rows: Array.isArray(cache.rows) ? cache.rows.length : 0,
          }
        },
      },
    }
