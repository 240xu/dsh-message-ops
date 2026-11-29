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
          refreshSidebarOpsLabel()
        })
      }
      ctx.on('locale/change', refreshSidebarOpsLabel)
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
        IE_CLASS,
        openInlineEdit,
        closeInlineEdit,
        rehydrateInlineEdit,
        // 0.31.0：宿主 devkit 缺席时的自绘反馈（真执行测试用）
        notifyDone,
        // 0.32.0：Esc 分层决策 / 超时请求（真执行测试用）
        panelEscapeAction,
        fetchWithTimeout,
        setReadTimeoutForTests,
        getReadTimeoutForTests,
        // 0.24.0 P4：按会话隔离的 InputActions 访问面（真执行测试用）
        rememberInputActions,
        forgetInputActions,
        inputActionsFor,
        sessionKeyOf,
        __inputActionsBySession,
        // 0.25.0（手感）：面板全文取数层（缓存 + 尾随防抖 + 单飞）的真执行测试面
        loadPanelText,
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
      },
    }
