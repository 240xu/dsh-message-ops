    // ══ 20-host-state · 宿主状态：locale / sessions / inputActions / __t / 面板样式 ══
    var __locale = null
    var __sessionsSvc = null
    /**
     * 0.24.0 P4：InputActions **按会话隔离**。
     *
     * 为什么必须隔离：宿主 `conversation.chat.assistant-actions` 槽声明
     * `scope: "session"`（dsh-client-ui-chat:9238），且 `inputActions` 由
     * `inputHub.shellFor(binding).actions` 提供（dsh-client-ui-conversation:22713）。
     * `shellFor` 按 binding 缓存**独立的 SessionInputShell**（:16145-16147），
     * 每个会话的 `.actions` 是不同对象。
     *
     * 旧实现用模块级单变量 `__inputActions`，写入点是 per-session 组件：
     *   · MsgSlotActions —— 每条 AI 消息一个实例
     *   · RevertDock      —— 每个会话一个实例
     * 多会话同时挂载 / 切会话 / HMR 时会被**最后挂载的会话**覆盖，
     * 于是回填、编辑框提交、dock 内联恢复都可能写进**别的会话的 composer**。
     *
     * 现在：`sessionId -> InputActions`。读写一律按会话取，
     * 取不到就走**明确失败路径**，绝不静默退到别的会话。
     * （0.25.0 清理：无 sessionId 的全局兜底变量 `__inputActions` 已删除——
     *   它 0 个读取方，留着只会让后来者以为还有一条「最后一次已知」的退路。）
     */
    var __inputActionsBySession = new Map()

    /** 会话键归一：`session-x` 与 `x` 视为同一会话（宿主两种拼写都会传）。 */
    function sessionKeyOf(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return null
      return sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
    }

    /**
     * 按会话取 InputActions。
     * @returns 该会话的 InputActions，或 null（调用方必须显式处理 null，不得回退到别的会话）
     */
    function inputActionsFor(sessionId) {
      const key = sessionKeyOf(sessionId)
      if (key == null) return null
      return __inputActionsBySession.get(key) || null
    }

    /** 捕获：会话挂载时登记它自己的 InputActions。 */
    function rememberInputActions(sessionId, inputActions) {
      if (!inputActions || typeof inputActions.setDraft !== 'function') return
      const key = sessionKeyOf(sessionId)
      if (key == null) return
      __inputActionsBySession.set(key, inputActions)
    }

    /** 卸载：只在登记的仍是这一个实例时才删，避免把同会话新挂的实例删掉。 */
    function forgetInputActions(sessionId, inputActions) {
      const key = sessionKeyOf(sessionId)
      if (key == null) return
      if (__inputActionsBySession.get(key) === inputActions) __inputActionsBySession.delete(key)
    }
    var __uiWorkspace = null
    var __currentSessionId = null
    // 0.9.1：视图重建后刷新 transcript 可见性的钩子。
    // 之前 restore 路径里直接调 scan()，但 scan 定义在注入器的闭包里，
    // dock 组件根本取不到 —— `typeof scan === 'function'` 静默跳过了，
    // 结果「恢复后消息回来了但仍被藏 / dock 计数不变」，必须重载页面才对。
    var __refreshSurface = null
    // 0.9.3：注入器闭包内 rowsCache 的只读出口。
    // rowsCache 声明在 installUserRevertInjector() 内（闭包私有），而 /undo 的
    // onPick 在模块级作用域 —— 直接引用会 ReferenceError，表现为点菜单毫无反应。
    var __peekRowsCache = null // 0.6.0：会话视图会话 id（RevertDock/MsgSlotActions 刷新）
    // 0.25.0 清理：messageId→seq / messageId→全文 两份缓存已删。
    // 它们唯一的读者是 MsgSlotActions 的引用解析（0.23.0 起该插槽 return null），
    // 写入方 syncSeqIndex 也随之删除；dataSig 驱动的失效广播一并退场。
    // 现在 seq 的唯一权威来源是 rowsCache（DOM 注入器自己按会话维护）。

    function localeFallbackLang() {
      if (typeof navigator === 'undefined') return 'zh'
      for (const tag of (navigator.languages || []).concat([navigator.language])) {
        const primary = String(tag || '')
          .toLowerCase()
          .split('-')[0]
        if (primary === 'zh' || primary === 'en') return primary
      }
      return 'zh'
    }

    function __t(key, vars) {
      let text = key
      if (__locale && typeof __locale.translate === 'function') {
        const translated = __locale.translate(NS, key)
        if (typeof translated === 'string' && translated !== key) text = translated
      }
      if (text === key) text = (localeFallbackLang() === 'en' ? enDict : zhDict)[key] || key
      if (vars) {
        for (const k of Object.keys(vars)) text = text.split('{' + k + '}').join(String(vars[k]))
      }
      return text
    }

    function useLocaleRevision() {
      const [, setRev] = useState(0)
      useEffect(() => {
        if (!__locale || typeof __locale.subscribe !== 'function') return undefined
        return __locale.subscribe(() => setRev(v => v + 1))
      }, [])
    }

    // --- styles（仅 --dsw-* 主题令牌） ----------------------------------------
    const btnStyle = {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 28,
      height: 28,
      padding: 0,
      border: 'none',
      borderRadius: 4,
      background: 'transparent',
      color: 'var(--dsw-alias-label-tertiary, #8a8a8e)',
      cursor: 'pointer',
      flex: 'none',
    }

    // 删除图标：宿主 `trash-outline` 同一套几何（16 viewBox / 描边 1.2）。
    // 唯一数据源：侧栏菜单项（80-inject）与后续任何删除入口都从这里取。
    const TRASH_PATH =
      'M5.5 4.5h5M3.5 4.5h9M4.5 4.5V3a.5.5 0 0 1 .5-.5h5a.5.5 0 0 1 .5.5v1.5M5 4.5v8a.5.5 0 0 1-.5.5h-.5a.5.5 0 0 1-.5-.5V4.5M11 4.5v8M7 6.5v4M9 6.5v4'

    /** 生成删除图标的 SVG 标记（供 innerHTML 场景复用）。 */
    function trashIconMarkup(size) {
      const px = size || 16
      return (
        '<svg width="' +
        px +
        '" height="' +
        px +
        '" viewBox="0 0 16 16" fill="none"' +
        ' xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false"' +
        ' style="flex:none"><path d="' +
        TRASH_PATH +
        '" fill="none"' +
        ' stroke="currentColor" stroke-width="1.2"' +
        ' stroke-linecap="round" stroke-linejoin="round"/></svg>'
      )
    }

    /**
     * 面板唤起按钮的图标：官方 `list-pen-outline`（列表 + 笔）。
     *
     * 0.18.0 前的 bug：这里用的是**分叉图标**（IconBranch）—— 一个"消息操作"
     * 面板却长着"分叉"的脸，用户会以为点它是 fork。语义错位就是用户说的
     * 「唤起它的 UI 显示明显有问题」。
     *
     * 「列表 + 笔」同时表达了两件事：浏览消息列表、编辑内容 —— 正是这个面板
     * 的用途（用户也确认它可以当作"编辑 + AI 对话上下文面板"）。
     *
     * 几何取自宿主 icon sprite 的 `dsw-icon-list-pen-outline-regular`
     * （16 viewBox，描边 1.2，与宿主动作行图标同一套视觉）。
     */
    // 0.62.0 清理：分叉图标（`BRANCH_PATH` / `branchIconMarkup`）已随侧栏菜单项改造删除——
    // 侧栏现在注入的是「删除会话」，图标走 `trashIconMarkup()`。
    function OpsPanelIcon() {
      return React.createElement(
        'svg',
        {
          width: 16,
          height: 16,
          viewBox: '0 0 16 16',
          fill: 'none',
          xmlns: 'http://www.w3.org/2000/svg',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        React.createElement('path', { d: 'M4.9375 5.90295H11.0625', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
        React.createElement('path', { d: 'M4.9375 9.02991H8.27841', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
        React.createElement('path', {
          d: 'M12.5 1.32617C13.3039 1.32617 14 1.95171 14 2.77637V7.61328L13 8.68164V2.77637C13 2.55186 12.8007 2.32617 12.5 2.32617H3.5C3.1993 2.32617 3 2.55186 3 2.77637V13.2246C3.00044 13.4489 3.19963 13.6738 3.5 13.6738H8.32812L7.39258 14.6738H3.5C2.69637 14.6738 2.00042 14.0489 2 13.2246V2.77637C2 1.95171 2.69613 1.32617 3.5 1.32617H12.5Z',
          fill: 'currentColor',
        }),
        React.createElement('path', {
          d: 'M8.97212 14.3693C9.17511 14.5723 9.37811 14.7753 9.5811 14.9783C9.67012 14.8953 9.75914 14.8123 9.84815 14.7293C11.4505 13.2352 13.0528 11.7411 14.6551 10.247C14.7441 10.164 14.8331 10.081 14.9221 9.99803C14.5989 9.6748 14.2756 9.35157 13.9524 9.02834C13.8694 9.11736 13.7864 9.20637 13.7034 9.29539C12.2093 10.8977 10.7152 12.5 9.22113 14.1023C9.13813 14.1913 9.05513 14.2803 8.97212 14.3693Z',
          fill: 'currentColor',
        }),
      )
    }

    // --- A · 功能主义抽屉 -------------------------------------------------------

    const PANEL_ROW_H = 46
    const PANEL_SEARCH_LIMIT = 100

    function fmtClock(value) {
      if (typeof value !== 'number') return ''
      try {
        return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      } catch {
        return ''
      }
    }

    function roleCode(role) {
      if (role === 'user') return 'U'
      if (role === 'assistant') return 'A'
      if (role === 'tool') return 'T'
      return 'S'
    }

    function focusablesIn(root) {
      if (!root || typeof root.querySelectorAll !== 'function') return []
      const selector =
        'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
      return Array.prototype.slice.call(root.querySelectorAll(selector)).filter(el => {
        if (el.getAttribute('aria-hidden') === 'true') return false
        return el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0
      })
    }

    function ensurePanelStyle() {
      try {
        if (document.getElementById('dsh-message-ops-panel-style')) return
        const tag = document.createElement('style')
        tag.id = 'dsh-message-ops-panel-style'
        tag.textContent = [
          '.mopsPanelScrim{position:fixed;inset:0;z-index:1200;background:var(--dsw-alias-bg-mask-1,rgba(15,17,21,.28));display:flex;align-items:center;justify-content:center;padding:24px;animation:mopsFade .12s ease-out}',
          '@keyframes mopsFade{from{opacity:0}to{opacity:1}}',
          '@keyframes mopsRise{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}',
          '.mopsPanel{width:560px;max-width:min(560px,100%);height:min(760px,100%);max-height:100%;display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);border:1px solid var(--dsw-alias-border-l2,#e6e6e6);box-shadow:0 24px 64px rgba(15,17,21,.24);font-family:inherit;font-size:13px;line-height:1.45;animation:mopsRise .16s cubic-bezier(.2,.8,.3,1)}',
          '@media(prefers-reduced-motion:reduce){.mopsPanelScrim,.mopsPanel{animation:none}}',
          '.mopsPanel *{box-sizing:border-box}',
          // 0.54.0：回收站入口胶囊（shell.overlay，常驻可用；仅在回收站非空时渲染）
          '.mopsTrashChip{position:fixed;right:16px;bottom:16px;z-index:40;display:inline-flex;align-items:center;gap:6px;padding:7px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#e6e6e6);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);box-shadow:0 6px 20px rgba(15,17,21,.16);font:inherit;font-size:12px;line-height:1.2;cursor:pointer}',
          '.mopsTrashChip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14))}',
          '.mopsTrashChip:focus-visible{outline:2px solid var(--dsw-alias-interactive-border-focus,#2f6feb);outline-offset:2px}',
          '.mopsPanel button{font:inherit;color:inherit;border-radius:0}',
          '.mopsPanelHead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 18px 12px;border-bottom:1px solid var(--dsw-alias-border-l2,#e6e6e6)}',
          // 0.58.0：面板内 10–12px 小字原先用 `label-tertiary`（宿主浅色下 #81858c
          // 对白底 3.7:1，Lighthouse color-contrast 直接判红 8 个节点）。这些是**必须读懂
          // 的标签**（行号/时间/计数/空态/详情提示），不是纯装饰，统一升到宿主
          // `label-secondary`（#61666b，5.8:1）。仍然只用宿主语义令牌，不引入硬编码颜色。
          '.mopsPanelKicker{font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--dsw-alias-label-secondary,#61666b)}',
          '.mopsPanelTitle{font-size:15px;font-weight:500;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:420px}',
          '.mopsPanelSub{font-size:11px;color:var(--dsw-alias-label-secondary,#61666b);margin-top:2px}',
          '.mopsPanelClose{width:30px;height:30px;border:1px solid var(--dsw-alias-border-l2,#e6e6e6);background:transparent;cursor:pointer;font-size:16px;line-height:1;flex:none}',
          '.mopsPanelClose:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,17,21,.06))}',
          '.mopsTabs{display:flex;border-bottom:1px solid var(--dsw-alias-border-l2,#e6e6e6)}',
          // 0.57.0（a11y）：嵌套确认层要把「确认层之外的面板内容」整体 inert/aria-hidden。
          // 内容容器与 .mopsPanel / .mopsTabPanel 同构（纵向 flex、flex:1、min-height:0），
          // 只是多一层分组：列表的 flex:1 与滚动、详情区高度、页脚位置全部不变。
          // 确认层容器不参与布局（`.mopsConfirm` 本来就是相对 .mopsPanel 的绝对定位覆盖层）。
          '.mopsPanelBody{flex:1;min-height:0;display:flex;flex-direction:column}',
          // 0.33.3：tabpanel 包装层与 .mopsPanel 的纵向 flex 布局等价（不改变视觉）。
          '.mopsTabPanel{flex:1;min-height:0;display:flex;flex-direction:column}',
          '.mopsTab{flex:1;padding:9px 12px;border:0;border-bottom:2px solid transparent;background:transparent;cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70)}',
          '.mopsTab.on{border-bottom-color:var(--dsw-alias-brand-primary,#4d6bfe);color:var(--dsw-alias-label-primary,#0f1115);font-weight:500}',
          '.mopsSearchRow{display:flex;gap:8px;padding:12px 18px 8px}',
          '.mopsSearch{flex:1;min-width:0;height:32px;border:1px solid var(--dsw-alias-border-l2,#d8d8d8);background:transparent;color:inherit;padding:0 9px;font:inherit;font-size:12px;outline:none}',
          '.mopsSearch:focus{border-color:var(--dsw-alias-brand-primary,#4d6bfe)}',
          '.mopsChips{display:flex;gap:6px;padding:0 18px 10px;flex-wrap:wrap;align-items:center}',
          '.mopsChip{height:26px;padding:0 9px;border:1px solid var(--dsw-alias-border-l2,#d8d8d8);background:transparent;cursor:pointer;font-size:11px;color:var(--dsw-alias-label-secondary,#6b6b70)}',
          '.mopsChip.on{border-color:var(--dsw-alias-label-primary,#0f1115);background:var(--dsw-alias-label-primary,#0f1115);color:var(--dsw-alias-bg-layer-1,#fff)}',
          // 0.56.0（a11y/2.5.8）：<label> 是勾选框真正的点击目标，只有 ~16px 高 ——
          // 低于 24px 最小目标尺寸，且与同一行的 chip 相距 6px，间距例外也过不了。
          // min-height 只加命中区：chips 行本来就 26px 高（chip 26px），视觉不变。
          '.mopsToggle{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b6b70);margin-left:auto;min-height:24px;cursor:pointer}',
          '.mopsToggle input{accent-color:var(--dsw-alias-brand-primary,#4d6bfe)}',
          '.mopsList{flex:1;min-height:0;overflow-y:auto;position:relative;border-top:1px solid var(--dsw-alias-border-l1,#efefef)}',
          '.mopsList:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:-2px}',
          '.mopsRow{position:absolute;left:0;right:0;display:grid;grid-template-columns:44px 26px minmax(0,1fr) 48px;align-items:center;gap:8px;width:100%;border:0;border-bottom:1px solid var(--dsw-alias-border-l1,#f0f0f0);background:transparent;text-align:left;cursor:pointer;padding:0 12px 0 18px;color:inherit;font:inherit}',
          '.mopsRow:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,17,21,.045))}',
          '.mopsRow.on{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 10%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary,#4d6bfe)}',
          // 0.56.0（a11y/1.4.3）：.42 把正文压到 2.78:1（浅色）/ 3.82:1（深色），低于 AA 的
          // 4.5:1 —— 已回滚行仍然可选中、且是找回原文的唯一线索，不是装饰文字。
          // .6 → 4.95:1（浅色，label-primary #0f1115 on #fff）/ 6.29:1（深色，bluish-50 on bluish-875），
          // 仍然明显灰于正常行（18.90:1）。
          '.mopsRow.shadowed{opacity:.6}',
          // ══ 0.71.0 · 面板视觉重做（用户反馈「难看、体验差」）════════════════
          // 只做**覆盖**：a11y 用例钉住的属性（.mopsTab 的 padding/font-size、
          // .mopsAction/.mopsChip/.mopsDanger/.mopsPanelClose 的 height、
          // .mopsRow.shadowed 的 opacity、.mopsPanel/.mopsList/.mopsDetail 的骨架）
          // 一律保留原值，这里只加颜色/圆角/间距/层次。
          '.mopsPanelScrim{align-items:stretch;justify-content:flex-end;padding:0;background:color-mix(in srgb,var(--dsw-alias-bg-mask-1,rgba(15,17,21,.28)) 78%,transparent);backdrop-filter:blur(1.5px)}',
          '.mopsPanel{height:100%;max-height:100%;border:0;border-left:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:16px 0 0 16px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#fff));box-shadow:-32px 0 72px rgba(15,17,21,.26);animation:mopsSlideIn .18s cubic-bezier(.22,.8,.28,1)}',
          '@keyframes mopsSlideIn{from{transform:translateX(24px);opacity:.4}to{transform:none;opacity:1}}',
          '@media(prefers-reduced-motion:reduce){.mopsPanel{animation:none}}',
          // 头部：标题为主、id 收成可点复制的 chip，去掉「一行大写 kicker + 两行 id」的噪音
          '.mopsPanelHead{align-items:center;gap:10px;padding:14px 14px 12px 18px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#fff));border-radius:16px 0 0 0}',
          '.mopsPanelKicker{display:none}',
          '.mopsPanelHead>div:first-child{flex:1;min-width:0}',
          '.mopsSeqStack{display:flex;flex-direction:column;gap:2px;line-height:1;min-width:0;overflow:hidden}',
          '.mopsTurnTag{font-size:9.5px;line-height:11px;color:var(--dsw-alias-label-tertiary,#8b8b90);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
          '.mopsRow.turnStart::before{content:\'\';position:absolute;left:6px;right:6px;top:0;height:1px;background:var(--dsw-alias-border-l2,rgba(128,128,128,.22))}',
          '.mopsPanelTitle{font-size:14px;font-weight:600;line-height:20px;letter-spacing:0;margin:0;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
          '.mopsPanelSubWrap{display:flex;align-items:center;gap:6px;margin-top:4px;min-width:0}',
          '.mopsPanelIdChip{display:inline-flex;align-items:center;gap:5px;max-width:100%;height:20px;padding:0 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-tertiary,#8b8b90);font-size:10.5px;line-height:18px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
          '.mopsPanelIdChip:hover{color:var(--dsw-alias-label-secondary,#61666b);background:var(--dsw-alias-interactive-bg-hover,rgba(15,17,21,.06))}',
          '.mopsPanelSubHint{font-size:11px;color:var(--dsw-alias-label-tertiary,#8b8b90);white-space:nowrap}',
          '.mopsPanelClose{width:30px;height:30px;border:0;border-radius:8px;background:transparent;cursor:pointer;font-size:18px;line-height:1;flex:none;color:var(--dsw-alias-label-secondary,#61666b);transition:background .12s}',
          '.mopsPanelClose:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,17,21,.07))}',
          '.mopsPanelClose:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:1px}',
          // 标签：分段控件（track + 白色活动块），计数做成独立数字徽标
          '.mopsTabs{gap:4px;padding:10px 14px 0;border-bottom:0;background:transparent}',
          '.mopsTabsInner{display:flex;gap:4px;padding:3px;border-radius:10px;background:var(--dsw-alias-bg-base,rgba(128,128,128,.1));width:100%}',
          '.mopsTab{flex:1;display:inline-flex;align-items:center;justify-content:center;gap:6px;border:0;border-radius:8px;background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary,#61666b);transition:background .12s,color .12s}',
          '.mopsTab:hover{color:var(--dsw-alias-label-primary,#0f1115)}',
          '.mopsTab.on{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);font-weight:600;box-shadow:0 1px 2px rgba(15,17,21,.12)}',
          '.mopsTabCount{min-width:18px;height:16px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18));color:var(--dsw-alias-label-secondary,#61666b);font-size:10px;line-height:16px;font-variant-numeric:tabular-nums}',
          '.mopsTab.on .mopsTabCount{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 16%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe)}',
          // 工具栏：搜索框圆角 + 放大镜底色，筛选做成胶囊、开关右对齐
          '.mopsSearchRow{padding:12px 14px 6px}',
          '.mopsSearch{height:34px;border-radius:9px;background:var(--dsw-alias-bg-base,rgba(128,128,128,.06));padding:0 10px 0 30px;font-size:12.5px;background-image:url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'14\' height=\'14\' viewBox=\'0 0 16 16\' fill=\'none\'%3E%3Ccircle cx=\'7\' cy=\'7\' r=\'4.5\' stroke=\'%238b8b90\' stroke-width=\'1.3\'/%3E%3Cpath d=\'M10.5 10.5L14 14\' stroke=\'%238b8b90\' stroke-width=\'1.3\' stroke-linecap=\'round\'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:10px center;transition:border-color .12s,background-color .12s}',
          '.mopsSearch:focus{background-color:var(--dsw-alias-bg-layer-1,#fff)}',
          '.mopsChips{gap:6px;padding:2px 14px 10px;align-items:center;flex-wrap:wrap}',
          '.mopsChip{height:26px;padding:0 11px;border-radius:999px;border:1px solid transparent;background:var(--dsw-alias-bg-base,rgba(128,128,128,.1));color:var(--dsw-alias-label-secondary,#61666b);font-size:12px;cursor:pointer;transition:background .12s,color .12s}',
          '.mopsChip:hover{color:var(--dsw-alias-label-primary,#0f1115)}',
          '.mopsChip.on{background:var(--dsw-alias-label-primary,#0f1115);color:var(--dsw-alias-bg-layer-1,#fff);font-weight:500}',
          '.mopsToggle{margin-left:auto;gap:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#61666b);white-space:nowrap}',
          '.mopsToggle input{width:14px;height:14px;accent-color:var(--dsw-alias-brand-primary,#4d6bfe)}',
          // 行：行高 46 不变（虚拟列表 + 用例钉住），只改栅格与层次
          '.mopsRow{grid-template-columns:46px 74px minmax(0,1fr) 48px;gap:9px;padding:0 12px 0 16px;border-bottom:0;border-radius:10px;margin:0 6px;transition:background .1s}',
          '.mopsRow::after{content:\'\';position:absolute;left:16px;right:12px;bottom:0;height:1px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.12))}',
          '.mopsRow:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,17,21,.05))}',
          '.mopsRow.on{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 12%,transparent);box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary,#4d6bfe)}',
          '.mopsSeq{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8b8b90);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums}',
          '.mopsRole{display:flex;align-items:center;gap:5px;width:100%;font-size:11px;color:var(--dsw-alias-label-secondary,#61666b);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
          '.mopsRole::before{content:\'\';width:6px;height:6px;border-radius:999px;flex:none;background:var(--dsw-alias-label-tertiary,#b8b8bc)}',
          '.mopsRole[data-role="user"]::before{background:var(--dsw-alias-state-business-primary,#4d6bfe)}',
          '.mopsRole[data-role="assistant"]::before{background:var(--dsw-alias-state-success-primary,#12a150)}',
          '.mopsRole[data-role="tool"]::before{background:var(--dsw-alias-state-warning-primary,#d97706)}',
          '.mopsSnippet{font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-primary,#0f1115);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
          '.mopsClock{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8b8b90);font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap}',
          '.mopsRowBadge{display:inline-block;margin-right:5px;padding:0 5px;border-radius:999px;font-size:10px;line-height:15px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.2));color:var(--dsw-alias-label-secondary,#61666b)}',
          // 详情：卡片化，去掉整条空白带
          '.mopsDetail{flex:none;overflow-y:auto;max-height:37%;margin:8px 12px 10px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));background:var(--dsw-alias-bg-base,rgba(128,128,128,.04));padding:12px 14px}',
          '.mopsDetailMeta{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8b8b90);letter-spacing:.02em;text-transform:none}',
          '.mopsDetailText{margin-top:6px;font-size:13px;line-height:22px;color:var(--dsw-alias-label-primary,#0f1115)}',
          '.mopsDetailHint{margin:8px 12px 10px;padding:10px 12px;border-radius:12px;border:1px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.28));font-size:12px;color:var(--dsw-alias-label-tertiary,#8b8b90);text-align:center}',
          // 底栏：贴底工具条，计数做胶囊，危险动作用填充红
          '.mopsPanelFoot{gap:10px;padding:10px 14px;border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#fff));border-radius:0 0 0 16px}',
          '.mopsCount{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary,#61666b);font-variant-numeric:tabular-nums}',
          '.mopsDanger{height:30px;padding:0 14px;border-radius:9px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 34%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 10%,transparent);color:var(--dsw-alias-state-error-primary,#e5484d);font-size:12px;font-weight:500;cursor:pointer;transition:background .12s}',
          '.mopsDanger:hover:not([disabled]){background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 18%,transparent)}',
          '.mopsDanger[disabled]{opacity:.5;cursor:default}',
          // 小屏：整宽抽屉、头部/底栏圆角归零、详情区封顶（原规则已封 42%）
          '@media(max-width:720px){.mopsPanel{width:100%;border-radius:0}.mopsPanelHead,.mopsPanelFoot{border-radius:0}}',
          '.mopsEmpty{padding:28px 18px;color:var(--dsw-alias-label-secondary,#61666b);font-size:12px}',
          '.mopsErrorState{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap;color:var(--dsw-alias-state-error-primary,#c63b32)}',
          '.mopsErrorState .mopsAction{flex:none}',
          '.mopsDetail{flex:none;max-height:37%;overflow-y:auto;border-top:1px solid var(--dsw-alias-border-l2,#e6e6e6);padding:12px 18px 10px;background:var(--dsw-alias-bg-layer-2,#f5f5f5)}',
          '.mopsDetailMeta{display:flex;gap:8px;align-items:center;font-size:10px;color:var(--dsw-alias-label-secondary,#61666b);margin-bottom:6px}',
          '.mopsDetailText{margin:0;white-space:pre-wrap;word-break:break-word;max-height:none;overflow:visible;font-family:inherit;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-primary,#0f1115)}',
          '.mopsDetailHint{padding:10px 0 14px;color:var(--dsw-alias-label-secondary,#61666b);font-size:12px}',
          // 0.57.0：原来写的是 `--dsw-alias-state-warning-primary` —— 宿主没有这个令牌
          // （只有 `state-warn-primary`），于是恒走硬编码 fallback #c99a06（浅色 2.38:1）。
          // 这条是**信息性**说明（尾窗来源 / 仅摘要 / 读取超时），不是警告，改用
          // `label-secondary`：浅色 5.32:1、深色 11.44:1，两侧都过 AA 且不偏离宿主语义。
          '.mopsDetailNote{margin-top:6px;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary,#61666b)}',
          '.mopsActions{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}',
          '.mopsActionConfirm{display:flex;flex-direction:column;gap:7px;margin-top:10px;padding:10px;border:1px solid var(--dsw-alias-border-l2,#e6e6e6);background:var(--dsw-alias-bg-layer-1,#fff)}',
          '.mopsImpactTitle{font-size:12px;font-weight:500}',
          '.mopsImpact{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary,#6b6b70)}',
          // 常显隐私告知条：左竖线 + 灰底，与红色错误条区分；不可关闭，避免"勾了就真删"的误解
          '.mopsAction{height:30px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,#cfcfcf);background:transparent;cursor:pointer;font-size:11px}',
          '.mopsAction:hover:not(:disabled){border-color:var(--dsw-alias-label-primary,#0f1115)}',
          '.mopsAction.primary{border-color:var(--dsw-alias-label-primary,#0f1115);background:var(--dsw-alias-label-primary,#0f1115);color:var(--dsw-alias-bg-layer-1,#fff)}',
          '.mopsAction.danger{border-color:var(--dsw-alias-state-error-primary,#c63b32);color:var(--dsw-alias-state-error-primary,#c63b32)}',
          '.mopsAction:disabled{opacity:.35;cursor:default}',
          '.mopsPanelFoot{flex:none;display:flex;align-items:center;gap:10px;justify-content:space-between;padding:10px 18px;border-top:1px solid var(--dsw-alias-border-l2,#e6e6e6);background:var(--dsw-alias-bg-layer-1,#fff)}',
          '.mopsCount{font-size:10px;color:var(--dsw-alias-label-secondary,#61666b)}',
          '.mopsDanger{border:1px solid var(--dsw-alias-state-error-primary,#c63b32);background:transparent;color:var(--dsw-alias-state-error-primary,#c63b32);height:28px;padding:0 9px;cursor:pointer;font-size:11px}',
          '.mopsDanger:hover{background:rgba(198,59,50,.06)}',
          '.mopsBanner{padding:7px 18px;font-size:11px;border-bottom:1px solid var(--dsw-alias-border-l1,#efefef)}',
          // 0.57.0：正文色保持与宿主同口径（宿主自己也把 state-warn-primary 当正文）。
          // 0.59.0（a11y 1.4.3，隔离宿主真机复测）：同口径在浅色主题是 1.99:1
          // （amber-500 on 6% amber wash）/ 4.13:1（浅色 red-600），11px 正文属普通
          // 文本，低于 AA 4.5:1；深色主题 6.93:1 / 4.58:1。下方 @supports 块在
          // **同一枚令牌**上向正文色 label-primary 混 55%：保住琥珀/红色相，真机实测
          // 浅色 warn 5.16:1 / err 8.95:1、深色 9.51:1 / 7.59:1，两侧都过 AA，且
          // padding 7px 18px、font-size 11px、无边框 —— 视觉只动颜色。
          // 兜底策略：这里先给不带混色的原始声明 —— 不支持 color-mix 的引擎原样回落到
          // 宿主旧观感；混色表达式里每个 var() 都带显式色值兜底，令牌缺失也不会变成
          // 继承色/黑（测试锁住）。底色仍是不跟令牌走的硬编码 wash（0.57.0 决策不变）。
          '.mopsBanner.warn{color:var(--dsw-alias-state-warn-primary,#9a6500);background:rgba(154,101,0,.06)}',
          '.mopsBanner.err{color:var(--dsw-alias-state-error-primary,#c63b32);background:rgba(198,59,50,.06)}',
          '.mopsBanner.ok{color:var(--dsw-alias-state-success-primary,#2f7d4a);background:rgba(47,125,74,.06)}',
          // 0.60.0（a11y 1.4.3）：只读尾窗说明条此前**没有任何规则**，于是继承面板正文色
          // （13px、padding 0、无边框）—— 形态是普通文本，和「写操作全部被禁用」的严重
          // 程度不匹配。这里给它横幅级形态：3px warn 左边框 + 6% warn 底色 + warn 正文，
          // 文案与 i18n 键不变（纯样式/装饰）。正文与边框用同一枚 warn 令牌向正文色
          // label-primary 混 55%（保住琥珀色相），隔离宿主真机实测浅色 5.16:1、深色
          // 9.51:1，两侧都过 AA 普通文本；边框也因此从 1.99:1 提到与正文同值（非文本
          // 3:1 门槛也过）。不支持 color-mix 的引擎回落为基础规则里的宿主 warn 原色
          // （与 0.59.0 的 warn 横幅回落一致）；混色/基础规则的每个 var() 都带显式
          // 十六进制兜底，旧宿主缺令牌也不会变成继承色/黑。
          '.mopsPartial{padding:7px 18px;font-size:11px;border-left:3px solid var(--dsw-alias-state-warn-primary,#9a6500);background:rgba(154,101,0,.06);color:var(--dsw-alias-state-warn-primary,#9a6500)}',
          '@supports (color:color-mix(in srgb,red 50%,blue)){.mopsBanner.warn{color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#9a6500) 55%,var(--dsw-alias-label-primary,#0f1115))}.mopsBanner.err{color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c63b32) 55%,var(--dsw-alias-label-primary,#0f1115))}.mopsBanner.ok{color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2f7d4a) 55%,var(--dsw-alias-label-primary,#0f1115))}.mopsPartial{color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#9a6500) 55%,var(--dsw-alias-label-primary,#0f1115));border-left-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#9a6500) 55%,var(--dsw-alias-label-primary,#0f1115))}}',
          '.mopsConfirm{position:absolute;inset:0;z-index:2;background:var(--dsw-alias-bg-layer-1,#fff);display:flex;flex-direction:column;justify-content:center;padding:28px 24px;gap:10px}',
          '.mopsConfirm h3{margin:0;font-size:15px}',
          '.mopsConfirm p{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary,#6b6b70)}',
          '.mopsConfirm p.mopsImpact{font-size:11px}',
          '.mopsConfirm .mopsBanner{margin:0 -24px;border-top:1px solid var(--dsw-alias-border-l1,#efefef);border-bottom:1px solid var(--dsw-alias-border-l1,#efefef)}',
          '.mopsConfirm input{height:34px;border:1px solid var(--dsw-alias-border-l2,#d8d8d8);background:transparent;color:inherit;padding:0 9px;font:inherit;font-size:13px}',
          '.mopsConfirm input:disabled{opacity:.5}',
          '.mopsConfirmRow{display:flex;gap:8px;margin-top:4px}',
          // 0.64.0：共享回收站列表容器用 display:contents —— rows 直接成为父 flex 的
          // 子项，面板里与设置页里都不改变既有布局。
          '.mopsTrashList{display:contents}',
          // 0.64.0：侧栏 footer 快捷入口（与宿主 Settings 行同排，窄栏只显示图标）。
          '.mopsTrashShortcut{display:inline-flex;align-items:center;gap:6px;padding:4px 8px;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#61666b);font:inherit;font-size:12px;line-height:1.3;cursor:pointer}',
          '.mopsTrashShortcut:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,#0f1115)}',
          '.mopsTrashShortcut:focus-visible{outline:2px solid var(--dsw-alias-interactive-border-focus,#2f6feb);outline-offset:2px}',
          '.mopsTrashShortcutLabel{font-variant-numeric:tabular-nums}',
          // 0.64.0：设置页「消息操作」分区（设置面板的内容列里，不套面板自己的框）。
          '.mopsSettingsSection{display:flex;flex-direction:column;gap:18px;padding:4px 2px 18px}',
          '.mopsSettingsTitle{margin:0;font-size:16px;font-weight:600;line-height:22px}',
          '.mopsSettingsSub{margin:-10px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}',
          '.mopsSettingsBlock{display:flex;flex-direction:column;gap:8px}',
          '.mopsSettingsBlockTitle{margin:0;font-size:13px;font-weight:600;line-height:20px}',
          '.mopsSettingsBlockHint{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}',
          '.mopsSettingsBlockHead{display:flex;align-items:center;justify-content:space-between;gap:12px}',
          '.mopsSettingsOption{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,#e6e6e6);border-radius:8px;cursor:pointer}',
          '.mopsSettingsOption:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08))}',
          '.mopsSettingsOption:focus-within{outline:2px solid var(--dsw-alias-interactive-border-focus,#2f6feb);outline-offset:1px}',
          '.mopsSettingsOption input{margin:3px 0 0;flex:none}',
          '.mopsSettingsOptionText{display:flex;flex-direction:column;gap:2px}',
          '.mopsSettingsOptionTitle{font-size:13px;line-height:19px}',
          '.mopsSettingsOptionHint{font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary,#61666b)}',
          '.mopsSettingsAck{display:flex;align-items:flex-start;gap:8px;font-size:13px;line-height:20px;cursor:pointer}',
          '.mopsSettingsAck input{margin:2px 0 0;flex:none;width:16px;height:16px;accent-color:var(--dsw-alias-state-error-primary,#ec1313)}',
          '.mopsBannerHint{margin-left:6px;font-size:11px;opacity:.85}',
          '.mopsTrashItem{display:flex;align-items:center;gap:10px;padding:11px 18px;border-bottom:1px solid var(--dsw-alias-border-l1,#f0f0f0)}',
          '.mopsTrashMain{flex:1;min-width:0}',
          '.mopsTrashTitle{font-size:12px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
          '.mopsTrashMeta{font-size:10px;color:var(--dsw-alias-label-secondary,#61666b);margin-top:2px}',
          // 0.42.0：异常态条目（moving / corrupt）不提供 Restore，改显一行说明
          '.mopsTrashNote{flex:none;max-width:150px;font-size:10px;line-height:1.4;text-align:right;color:var(--dsw-alias-label-secondary,#61666b)}',
          '@media(max-width:760px){.mopsPanelScrim{padding:0}.mopsPanel{width:100%;height:100%;max-width:100%;max-height:100%;border:0}.mopsDetail{max-height:42%}}',
          // 0.56.0（a11y）：只给读屏的常驻播报区/文案。clip 方案保留文本进入可访问树，
          // 不占布局、不改变任何可见尺寸。
          '.mopsSrOnly{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;border:0}',
        ].join('')
        document.head.appendChild(tag)
      } catch {
        /* style failure must not break the panel */
      }
    }
