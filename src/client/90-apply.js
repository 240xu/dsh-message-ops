    // ══ 90-apply · 插件装配（apply / 槽注册 / __test） ══
    // 0.80.5：同模块重复 apply 共享注入器 / 跨页发送端 / 草稿表。按 active apply
    // 计数，只有最后一个 active apply 卸载时才释放这些共享资源；单 ctx 卸载不
    // 误杀仍在运行的实例。HMR 旧模块清理仍以 window.__MOPS_USER_REVERT_INSTALLED
    // 身份比对为准，不会 dispose 新模块的注入器。
    var __activeApplyTokens = new Set()
    function apply(ctx) {
      // 同模块重新 apply（重新启用/测试重复调用）时允许重新建立跨页发送端。
      reopenXtabSender()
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
        })
      }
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
      // 0.80.6：官方用户消息动作槽（0.3.0-rc.3 / 0.4.0 在 Copy 与 Branch 之间渲染
      // extraActions）。槽声明存在时 inject 才回调；旧宿主无该槽 -> 不回调，
      // 继续走 80-inject 的 DOM 注入 fallback。
      ctx.slots.inject(USER_ACTIONS_SLOT, () => {
        __mopsUserActionsSlotAvailable = true
        return ctx.slots.register(
          {
            name: USER_ACTIONS_SLOT,
            id: USER_ACTIONS_SLOT_ID,
            order: 20,
            ...(__locale ? { locale: NS } : {}),
          },
          UserActionsSlot,
        )
      })
      // 0.4.0：composer 上方回撤 dock（0.1.x 无此槽自动 no-op）
      // slot 按 priority→order 升序渲染，order 越大越靠近输入卡。
      // 官方/已装 dock 现状：Todo 0、Forge 5、Goal 10、Queue 20、Timeline 20；
      // 贴条必须排在最后（紧邻输入卡），故取 100（>20 留余量），
      // 若宿主未来新增 order >= 100 的 dock 需同步上调。
      ctx.slots.inject(INPUT_DOCK_SLOT, () =>
        ctx.slots.register(
          {
            name: INPUT_DOCK_SLOT,
            id: INPUT_DOCK_ID,
            order: 100,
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
      const injectorInstall = installUserRevertInjector()
      // 0.80.3（P2-8）：插件卸载（无新模块接管）时释放注入器的 DOM 监听 /
      // MutationObserver / 定时器 / 跨页通道 / 草稿追踪。HMR 接管时新模块已把
      // window 标记换成自己的 install：旧清理只认自己这一份，绝不误杀新实例。
      // 0.80.5：同模块可能有多个 active apply 共享这些资源，仅在最后一个卸载时释放。
      let applyToken = null
      if (ctx && typeof ctx.effect === 'function') {
        applyToken = { active: true }
        __activeApplyTokens.add(applyToken)
        try {
          ctx.effect(
            () => () => {
              if (!applyToken.active) return
              applyToken.active = false
              __activeApplyTokens.delete(applyToken)
              if (__activeApplyTokens.size > 0) return
              try {
                const current = window.__MOPS_USER_REVERT_INSTALLED
                if (injectorInstall && current === injectorInstall && typeof injectorInstall.dispose === 'function') {
                  injectorInstall.dispose()
                }
              } catch {
                /* 注入器清理失败不阻止释放其余资源 */
              }
              try {
                closeXtabSender()
              } catch {
                /* noop */
              }
              try {
                disposeStagedDrafts()
              } catch {
                /* noop */
              }
            },
            'dsh-message-ops: client lifecycle',
          )
        } catch {
          if (applyToken.active) {
            applyToken.active = false
            __activeApplyTokens.delete(applyToken)
          }
          /* 极简宿主没有 effect 时仍可运行（只是没有卸载清理） */
        }
      }
      // 代码级合并：会话管理 / 侧栏删除的客户端插件在同一模块/同一 ctx 内装配。
      __mergedManagerClient.apply(ctx)
      __mergedDeleteClient.apply(ctx)
    }

    return {
      apply,
      inject: ['slots'],
      __test: {
        activityTransition,
        forkBoundaryBefore,
        writeSessionDraft,
        // 0.80.3（P2-8）：草稿追踪表生命周期（TTL / 上限 / 会话删除 / 清空 / 卸载）
        stageDraft,
        clearStagedDraft,
        dropStagedDraftsForSession,
        pruneStagedDrafts,
        peekStagedDrafts,
        disposeStagedDrafts,
        STAGED_DRAFT_TTL_MS,
        STAGED_DRAFT_MAX,
        // 0.26.0/0.80.0：独立编辑线的编排层 + 官方发送面（可注入 deps 真执行断言时序）
        sendEditAndResend,
        promptEditedText,
        EDIT_SOURCE,
        // 0.28.0 就地编辑（替代浮层）：真执行测试面
        openInlineEdit,
        closeInlineEdit,
        rehydrateInlineEdit,
        // 0.80.2：发送被拒后的独立重试状态（按会话隔离）只读快照
        peekEditRetry,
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
        // 0.80.2：行缓存行的只读副本（测试观测遮蔽归属/面板分类；不含闭包函数）。
        peekRowsCacheRows: () => {
          const cache = __peekRowsCache ? __peekRowsCache() : null
          if (!cache || !Array.isArray(cache.rows)) return null
          return cache.rows.map(r => (r && typeof r === 'object' ? { ...r } : r))
        },
        // 0.80.2：编辑遮蔽归属（共享护栏 / 面板三分分类）的真执行测试面。
        markRowsShadowedFrom,
        shadowKindOf,
        // 0.80.2：stage 叠加归属/撤销还原的纯函数测试面
        applyStageToRows,
        // 0.80.7：本地 stage 摘要更新（测试 stage 取消/提交后槽按钮状态恢复）
        setPanelMessagesStage,
        // 0.80.3 审计：合并客户端 manager 确认框（报告 §5 指出缺少独立真执行测试）
        managerDialog:
          __mergedManagerClient && __mergedManagerClient.__test ? __mergedManagerClient.__test.Dialog : null,
      },
    }
