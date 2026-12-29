/**
 * dsh-session-delete — browser half.
 *
 * One UI entry (the sidebar session-row "..." menu) shares its dialog with the
 * agent tool; the dialog archives by default and permanently deletes only when
 * the permanent checkbox is ticked:
 *   - the sidebar session-row "..." menu (`sidebar.workspaces.session.menu.item`,
 *     which hands the row's sessionId directly — no title matching and no
 *     conversation switch)
 *   - the agent tool `workbench_session_delete` (Host half)
 *
 * The menu entry dispatches a window event carrying `{sessionId, title, running}`;
 * the root `shell.overlay` dialog listens for it, archives through
 * `/session-manager/api/archive` when the permanent checkbox is unticked, and
 * deletes through `/session-manager/api/delete` when it is ticked. Deletion
 * itself lives in `dsh-session-manager/delete-core`.
 *
 * @module dsh-session-delete/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory: (require) => {
    const React = require('react')
    const { useState, useEffect, useCallback, useRef } = React
    let reactDom = null
    try {
      reactDom = require('react-dom')
    } catch {
      reactDom = null
    }
    let primitives = null
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
    } catch {
      primitives = null
    }

    const NS = 'session-delete'
    const EVENT = 'session-manager:delete-session'
    const MENU_SLOT = 'sidebar.workspaces.session.menu.item'
    const OVERLAY_SLOT = 'shell.overlay'
    const ARCHIVE_API = '/session-manager/api/archive'
    const DELETE_API = '/session-manager/api/delete'
    const CHANGED_EVENT = 'dsh-message-ops:changed'
    const REQUEST_TIMEOUT_MS = 15_000
    let requestTimeoutMs = REQUEST_TIMEOUT_MS

    // --- locale -----------------------------------------------------------------
    const zh = {
      'menu.delete': '归档 / 删除会话',
      'dialog.title': '归档或删除会话',
      'dialog.session': '会话',
      'dialog.sessionId': '序列号',
      'dialog.runningWarn': '该会话正在运行：勾选「永久删除」会先停止其任务；归档需要先停止（或使用侧栏的「归档会话」）。',
      'dialog.archiveDesc': '「{title}」将移入归档会话：可在归档视图里移出归档，日志与统计不会被删除。',
      'dialog.deleteDesc': '将永久删除该会话及其全部对话记录（含其子代理会话；会话日志、统计与工作区记账），此操作不可恢复。',
      'dialog.ack': '永久删除（不进入归档，不可恢复）',
      'dialog.archive': '移入归档',
      'dialog.archiving': '正在归档…',
      'dialog.archiveActive': '该会话正在运行，无法归档：请先停止它，或使用侧栏的「归档会话」（会先停止再归档）。',
      'dialog.notFoundDesc': '未能在会话列表中找到该会话（可能已被删除或列表尚未刷新），请刷新后重试。',
      'dialog.untitled': '未命名会话',
      'dialog.cancel': '取消',
      'dialog.confirm': '删除',
      'dialog.confirming': '删除中…',
      'dialog.deleting': '正在删除…',
      'dialog.failed': '操作失败：{message}',
      'actionFailed': '操作失败：{message}',
      'timeout': '请求超时',
      'errorHttp': '请求失败（HTTP {status}）',
    }
    const en = {
      'menu.delete': 'Archive / delete session',
      'dialog.title': 'Archive or delete session',
      'dialog.session': 'Session',
      'dialog.sessionId': 'Session ID',
      'dialog.runningWarn': 'This session is running: ticking permanent delete stops its task first; archiving needs it stopped (or use the sidebar Archive session action).',
      'dialog.archiveDesc': '"{title}" will be moved to archived sessions: restore it from the archive view; its log and statistics are kept.',
      'dialog.deleteDesc': 'This permanently deletes the session, its subagent sessions and all of their records (logs, statistics and workspace accounting). It cannot be undone.',
      'dialog.ack': 'Delete permanently — skip the archive (cannot be undone)',
      'dialog.archive': 'Move to archive',
      'dialog.archiving': 'Archiving…',
      'dialog.archiveActive': 'This session is running and cannot be archived: stop it first, or use the sidebar Archive session action (it stops then archives).',
      'dialog.notFoundDesc': 'This session is not in the list (it may already be deleted or the list has not refreshed). Refresh and try again.',
      'dialog.untitled': 'Untitled session',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Delete',
      'dialog.confirming': 'Deleting…',
      'dialog.deleting': 'Deleting…',
      'dialog.failed': 'Action failed: {message}',
      'actionFailed': 'Action failed: {message}',
      'timeout': 'Request timed out',
      'errorHttp': 'Request failed (HTTP {status})',
    }

    /**
     * Active UI language. The Host applies the chosen locale to
     * `document.documentElement.lang`; the browser language is only the last
     * fallback.
     * @returns `'zh'` or `'en'`.
     */
    function activeLang() {
      if (typeof document !== 'undefined' && document.documentElement != null) {
        const primary = String(document.documentElement.lang || '').toLowerCase().split('-')[0]
        if (primary === 'zh' || primary === 'en') return primary
      }
      if (typeof navigator === 'undefined') return 'zh'
      for (const tag of (navigator.languages || []).concat([navigator.language])) {
        const primary = String(tag || '').toLowerCase().split('-')[0]
        if (primary === 'zh' || primary === 'en') return primary
      }
      return 'zh'
    }

    let localeService = null

    function translate(key, vars) {
      const dict = activeLang() === 'zh' ? zh : en
      let text = dict[key]
      if (text === undefined && localeService != null && typeof localeService.translate === 'function') {
        const served = localeService.translate(NS, key)
        if (typeof served === 'string' && served !== key) text = served
      }
      if (text === undefined) text = dict[key] ?? zh[key] ?? key
      if (vars !== undefined) {
        for (const name of Object.keys(vars)) text = text.split(`{${name}}`).join(String(vars[name]))
      }
      return text
    }

    function useLocaleRevision() {
      const [, setRevision] = useState(0)
      useEffect(() => {
        if (localeService == null || typeof localeService.subscribe !== 'function') return undefined
        return localeService.subscribe(() => setRevision((value) => value + 1))
      }, [])
    }

    // --- icons -------------------------------------------------------------------
    const TRASH_FILL_PATH = 'M14.4782 4.84067L14.2138 10.1152C14.1102 12.1872 14.067 13.0115 13.3866 13.9607C13.1044 14.3546 12.7498 14.6912 12.3424 14.9535C11.8239 15.2872 11.2415 15.4316 10.5585 15.4998C9.88727 15.5668 9.04946 15.5656 7.99998 15.5656C6.95051 15.5656 6.1127 15.5668 5.44142 15.4998C4.75851 15.4316 4.17602 15.2872 3.65753 14.9535C3.25012 14.6912 2.89559 14.3546 2.61332 13.9607C1.93296 13.0115 1.88979 12.1872 1.78619 10.1152L1.52179 4.84067L2.89006 4.77277L3.15343 10.0463C3.26221 12.2218 3.32452 12.6015 3.72646 13.1624C3.90825 13.4161 4.13686 13.6334 4.39927 13.8023C4.66204 13.9714 5.00263 14.0792 5.57825 14.1367C6.16562 14.1953 6.92298 14.1963 7.99998 14.1963C9.07699 14.1963 9.83434 14.1953 10.4217 14.1367C10.9973 14.0792 11.3379 13.9714 11.6007 13.8023C11.8631 13.6334 12.0917 13.4161 12.2735 13.1624C12.6755 12.6015 12.7378 12.2218 12.8465 10.0463L13.1099 4.77277L14.4782 4.84067ZM5.43011 6.22849H6.7994V11.3909H5.43011V6.22849ZM9.20056 6.22849H10.5699V11.3909H9.20056V6.22849ZM8.53597 0.434431C9.17976 0.434431 9.6522 0.426926 10.0966 0.571258C10.2357 0.616451 10.3717 0.672554 10.502 0.738948C10.9182 0.951107 11.2464 1.29099 11.7015 1.74612L12.4978 2.54136H15.3742V3.91169H0.625732V2.54136H3.50218L4.29845 1.74612C4.75358 1.29099 5.08174 0.951107 5.49801 0.738948C5.62831 0.672554 5.76425 0.616451 5.90334 0.571258C6.34776 0.426926 6.82021 0.434431 7.46399 0.434431H8.53597ZM7.46399 1.80476C6.73208 1.80476 6.51641 1.81187 6.32617 1.87369C6.25545 1.89667 6.18668 1.92533 6.12041 1.95907C5.96398 2.03878 5.82348 2.16253 5.44142 2.54136H10.5585C10.1765 2.16253 10.036 2.03878 9.87955 1.95907C9.81329 1.92533 9.74452 1.89667 9.6738 1.87369C9.48356 1.81187 9.26789 1.80476 8.53597 1.80476H7.46399Z'

    function pickTrash() {
      if (primitives === null) return undefined
      return primitives.IconTrashOutlineRegular ?? primitives.IconTrashOutline ?? primitives.IconTrashOutlineMedium
    }
    const TrashIcon = pickTrash()

    function TrashFallback({ size = 16 }) {
      return React.createElement('svg', {
        width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false',
        style: { flex: 'none', display: 'inline-block' },
      }, React.createElement('path', { d: TRASH_FILL_PATH, fill: 'currentColor' }))
    }

    function renderTrash(size) {
      return TrashIcon !== undefined ? React.createElement(TrashIcon, { size }) : React.createElement(TrashFallback, { size })
    }

    function focusablesIn(root) {
      if (!root || typeof root.querySelectorAll !== 'function') return []
      const selector =
        'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
      return Array.prototype.slice.call(root.querySelectorAll(selector)).filter(el => {
        if (el.getAttribute('aria-hidden') === 'true') return false
        return el.offsetWidth > 0 || el.offsetHeight > 0 || (typeof el.getClientRects === 'function' && el.getClientRects().length > 0)
      })
    }

    /** 把模态层之外的背景兄弟节点对键盘/读屏隔离；返回精确还原函数。 */
    function isolateFromBackground(overlay) {
      if (!overlay || !overlay.parentElement || typeof document === 'undefined' || !document.body) return null
      const chain = new Set()
      let el = overlay
      while (el && el !== document.body) {
        chain.add(el)
        el = el.parentElement
      }
      if (el !== document.body) return null
      const hidden = []
      for (const node of chain) {
        const parent = node.parentElement
        if (!parent || !parent.children) continue
        for (const sib of Array.from(parent.children)) {
          if (sib === node || chain.has(sib)) continue
          if (sib.tagName === 'SCRIPT' || sib.tagName === 'STYLE' || sib.tagName === 'LINK') continue
          hidden.push({ node: sib, inert: sib.getAttribute('inert'), aria: sib.getAttribute('aria-hidden') })
          sib.setAttribute('inert', '')
          sib.setAttribute('aria-hidden', 'true')
        }
      }
      return () => {
        for (const item of hidden) {
          if (item.inert === null) item.node.removeAttribute('inert')
          else item.node.setAttribute('inert', item.inert)
          if (item.aria === null) item.node.removeAttribute('aria-hidden')
          else item.node.setAttribute('aria-hidden', item.aria)
        }
      }
    }

    /** 元素当前是否适合作为焦点归还目标（已卸载/失能/不可见的不算）。 */
    function canRestoreFocus(el) {
      if (!el || el.isConnected === false || el.disabled === true || typeof el.focus !== 'function') return false
      if (typeof el.tagName === 'string' && el.tagName.toUpperCase() === 'BODY') return false
      if (el.hidden === true) return false
      if (
        typeof el.getClientRects === 'function'
        && el.getClientRects().length === 0
        && typeof el.offsetWidth === 'number'
        && !(el.offsetWidth > 0)
        && !(el.offsetHeight > 0)
      ) return false
      return true
    }

    /** 尝试聚焦；失败或目标不可用返回 false。 */
    function restoreFocusTo(el) {
      if (!canRestoreFocus(el)) return false
      try {
        el.focus()
        return true
      } catch {
        return false
      }
    }

    /** 菜单项随菜单卸载后，焦点回退到该会话的侧栏行（可聚焦 treeitem）。 */
    function restoreFocusForSession(sessionId) {
      if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return false
      if (typeof sessionId !== 'string' || sessionId === '') return false
      const escaped = sessionId.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const row = document.querySelector(`[data-row-key="session:${escaped}"]`)
      if (restoreFocusTo(row)) return true
      if (row && typeof row.querySelector === 'function') {
        return restoreFocusTo(row.querySelector('button'))
      }
      return false
    }

    // --- styles ------------------------------------------------------------------
    const css = `
.sdel-menuItem{display:flex;align-items:center;gap:8px;width:100%;padding:6px 12px;border:0;background:transparent;color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-size:13px;line-height:20px;text-align:left;border-radius:6px;cursor:pointer}
.sdel-menuItem:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
.sdel-overlay{position:fixed;inset:0;z-index:1400;background:var(--dsw-alias-bg-mask-1,rgba(15,17,21,.42));display:flex;align-items:center;justify-content:center;padding:16px}
.sdel-dialog{box-sizing:border-box;width:min(92vw,520px);max-height:min(86vh,680px);overflow:auto;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);border-radius:12px;box-shadow:0 18px 48px rgba(15,17,21,.28);padding:16px 18px;display:flex;flex-direction:column;gap:10px}
.sdel-title{font-size:14px;font-weight:500;line-height:20px}
.sdel-meta{display:flex;flex-direction:column;gap:2px;font-size:13px;line-height:19px;color:var(--dsw-alias-label-primary,#0f1115)}
.sdel-metaLabel{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#61666b)}
.sdel-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);word-break:break-all}
.sdel-desc{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#61666b)}
.sdel-warn{font-size:13px;line-height:19px;color:var(--dsw-alias-state-warn-primary,#c99a06);background:rgba(201,154,6,.1);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#c99a06) 10%,transparent);border-radius:8px;padding:8px 10px}
.sdel-ack{display:flex;align-items:flex-start;gap:8px;font-size:13px;line-height:19px;cursor:pointer}
.sdel-ack input{margin-top:2px;width:14px;height:14px;flex:none;accent-color:var(--dsw-alias-state-error-primary,#e5484d)}
.sdel-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#e5484d)}
.sdel-foot{display:flex;justify-content:flex-end;gap:8px}
.sdel-btn{border:1px solid var(--dsw-alias-border-l2,#e6e6e6);background:transparent;color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-size:13px;line-height:18px;padding:5px 12px;border-radius:8px;cursor:pointer}
.sdel-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
.sdel-btn[disabled]{opacity:.5;cursor:default}
.sdel-dangerSolid{background:var(--dsw-alias-state-error-primary,#e5484d);border-color:var(--dsw-alias-state-error-primary,#e5484d);color:#fff;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 75%,#000);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 75%,#000)}
.sdel-dangerSolid:hover{background:var(--dsw-alias-state-error-primary,#e5484d);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 75%,#000)}
@supports (color:color-mix(in srgb,red 50%,blue)){.sdel-error{color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 55%,var(--dsw-alias-label-primary,#0f1115))}.sdel-warn{color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#c99a06) 55%,var(--dsw-alias-label-primary,#0f1115))}}
`
    const CSS_TAG_ID = 'dsh-session-delete/Dialog.css'
    if (typeof document !== 'undefined' && document.querySelector(`style[data-plugin-css="${CSS_TAG_ID}"]`) === null) {
      const tag = document.createElement('style')
      if (!tag.dataset) tag.dataset = {}
      tag.dataset.plugin = 'dsh-session-delete'
      tag.dataset.pluginCss = CSS_TAG_ID
      tag.textContent = css
      document.head.appendChild(tag)
    }

    // --- session service ---------------------------------------------------------
    let sessionsService = null

    /** Ask the client session store to refresh its list. */
    function refreshSessions() {
      try {
        if (sessionsService !== null && typeof sessionsService.refresh === 'function') return sessionsService.refresh()
      } catch {
        // A stale list after a successful deletion is cosmetic; ignore.
      }
      return Promise.resolve()
    }

    /** Dispatch one delete request to the shared dialog. */
    function requestDelete(detail) {
      try {
        window.dispatchEvent(new CustomEvent(EVENT, { detail }))
      } catch {
        // A composition without window cannot happen in the Web client.
      }
    }

    /**
     * POST one JSON request with a timeout. The timeout error is localized; hosts
     * without AbortController fall back to a promise race so tests and old
     * environments still surface the timeout instead of hanging forever.
     * @param endpoint - archive or delete API path.
     * @param payload - JSON body.
     * @returns the fetch response.
     */
    async function postJson(endpoint, payload) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      let timedOut = false
      let timer = null
      const timeoutMs = requestTimeoutMs
      const timeoutError = () => new Error(translate('timeout'))
      const request = fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        ...(controller ? { signal: controller.signal } : {}),
      })
      let timeoutPromise = null
      if (timeoutMs > 0) {
        timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            if (controller) {
              try {
                controller.abort()
              } catch {
                /* abort 失败时仍由 race 拒绝 */
              }
            }
            reject(timeoutError())
          }, timeoutMs)
        })
      }
      try {
        return timeoutPromise ? await Promise.race([request, timeoutPromise]) : await request
      } catch (error) {
        if (timedOut || (error && error.name === 'AbortError')) throw timeoutError()
        throw error
      } finally {
        if (timer !== null) clearTimeout(timer)
        // race 已拒绝时请求本身稍后也可能拒绝；挂一个空 catch 避免未处理拒绝。
        if (timeoutPromise && timedOut) {
          try {
            Promise.resolve(request).catch(() => {})
          } catch {
            /* noop */
          }
        }
      }
    }

    // --- sidebar menu item -------------------------------------------------------
    /**
     * Session-row "..." menu entry. The slot hands the row identity directly,
     * so the click never needs to switch the conversation or match titles.
     * @param props - slot props (`sessionId`, `displayTitle`, `useMenuOpenState`, `useSessions`).
     * @returns the menu item.
     */
    function SidebarDeleteMenuButton(props) {
      useLocaleRevision()
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const displayTitle = typeof props.displayTitle === 'string' ? props.displayTitle : ''
      const summary = props.summary
      const running = summary !== undefined ? summary.running === true : false
      const closeMenu = typeof props.closeMenu === 'function' ? props.closeMenu : null
      return React.createElement('button', {
        type: 'button',
        role: 'menuitem',
        className: 'sdel-menuItem',
        onClick: (event) => {
          const trigger = event && event.currentTarget && typeof event.currentTarget.focus === 'function'
            ? event.currentTarget
            : null
          try {
            if (closeMenu !== null) closeMenu(false)
          } catch {
            // The menu owns dismissal; a failed close still leaves the dialog usable.
          }
          requestDelete({
            sessionId,
            title: summary?.title ?? displayTitle,
            running,
            trigger,
          })
        },
      }, renderTrash(16), React.createElement('span', null, translate('menu.delete')))
    }

    // 可选 hook 由固定包装组件分别无条件调用：不在同一个组件里按 props 是否存在
    // 条件调用 hook（React hooks 顺序必须稳定）。
    function SidebarDeleteMenuWithMenu(props) {
      let closeMenu = null
      try {
        const pair = props.useMenuOpenState()
        if (Array.isArray(pair) && typeof pair[1] === 'function') closeMenu = pair[1]
      } catch {
        closeMenu = null
      }
      return React.createElement(SidebarDeleteMenuButton, { ...props, closeMenu })
    }

    function SidebarDeleteMenuNoMenu(props) {
      return React.createElement(SidebarDeleteMenuButton, { ...props, closeMenu: null })
    }

    function SidebarDeleteMenuWithSessions(props) {
      const summary = props.useSessions((state) => (state?.byId ? state.byId[props.sessionId] : undefined))
      const next = { ...props, summary }
      return typeof props.useMenuOpenState === 'function'
        ? React.createElement(SidebarDeleteMenuWithMenu, next)
        : React.createElement(SidebarDeleteMenuNoMenu, next)
    }

    function SidebarDeleteMenuWithoutSessions(props) {
      const next = { ...props, summary: undefined }
      return typeof props.useMenuOpenState === 'function'
        ? React.createElement(SidebarDeleteMenuWithMenu, next)
        : React.createElement(SidebarDeleteMenuNoMenu, next)
    }

    function SidebarDeleteMenuItem(props) {
      return typeof props.useSessions === 'function'
        ? React.createElement(SidebarDeleteMenuWithSessions, props)
        : React.createElement(SidebarDeleteMenuWithoutSessions, props)
    }

    // --- shared dialog -----------------------------------------------------------
    /**
     * Root confirmation dialog for every entry point.
     * @returns the dialog while a target is pending, otherwise null.
     */
    function DeleteSessionDialog() {
      useLocaleRevision()
      const [target, setTarget] = useState(null)
      const [ack, setAck] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [notFound, setNotFound] = useState(false)
      const busyRef = useRef(false)
      // 请求代次：每次打开新目标/关闭对话框递增。慢响应（成功/失败/finally）
      // 落地前必须比对代次，不得把旧目标的结算写到新目标上或解掉新请求的 busy 锁。
      const genRef = useRef(0)
      const overlayRef = useRef(null)
      const dialogRef = useRef(null)
      const triggerRef = useRef(null)

      useEffect(() => {
        const handler = (event) => {
          const detail = event?.detail ?? {}
          const sessionId = typeof detail.sessionId === 'string' ? detail.sessionId : ''
          genRef.current += 1
          const trigger = detail.trigger && typeof detail.trigger.focus === 'function'
            ? detail.trigger
            : null
          if (sessionId === '') {
            setTarget({ sessionId: '', title: detail.title ?? null, running: false, trigger })
            setNotFound(true)
          } else {
            setTarget({ sessionId, title: detail.title ?? null, running: detail.running === true, trigger })
            setNotFound(false)
          }
          setAck(false)
          setError(null)
          setBusy(false)
          busyRef.current = false
        }
        window.addEventListener(EVENT, handler)
        return () => window.removeEventListener(EVENT, handler)
      }, [])

      const close = useCallback(() => {
        if (busyRef.current) return
        genRef.current += 1
        setTarget(null)
        setError(null)
        setAck(false)
        setNotFound(false)
      }, [])

      useEffect(() => {
        if (target === null) return undefined
        const explicit = target.trigger ?? null
        const active = typeof document !== 'undefined' ? document.activeElement : null
        triggerRef.current = explicit !== null
          ? explicit
          : active && active !== document.body && active !== document.documentElement
            ? active
            : null
        const dialog = dialogRef.current
        try {
          if (dialog && typeof dialog.focus === 'function') dialog.focus()
        } catch {
          /* 初始聚焦失败不阻断对话框 */
        }
        const restoreBackground = overlayRef.current ? isolateFromBackground(overlayRef.current) : null
        const onKey = (event) => {
          if (event.key === 'Escape') {
            if (busyRef.current) return
            event.stopPropagation()
            setTarget(null)
            setError(null)
            setAck(false)
            return
          }
          if (event.key !== 'Tab') return
          const scope = dialogRef.current
          if (!scope) return
          const nodes = focusablesIn(scope)
          if (nodes.length === 0) {
            event.preventDefault()
            if (typeof scope.focus === 'function') scope.focus()
            return
          }
          const first = nodes[0]
          const last = nodes[nodes.length - 1]
          const active = document.activeElement
          if (active === scope || !(typeof scope.contains === 'function' ? scope.contains(active) : false)) {
            event.preventDefault()
            ;(event.shiftKey ? last : first).focus()
          } else if (event.shiftKey && active === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && active === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('keydown', onKey, true)
          if (restoreBackground) restoreBackground()
          const trigger = triggerRef.current
          triggerRef.current = null
          if (!restoreFocusTo(trigger)) restoreFocusForSession(target?.sessionId)
        }
      }, [target])

      const confirm = useCallback(async () => {
        if (target === null || target.sessionId === '' || busyRef.current) return
        const gen = genRef.current
        const current = () => gen === genRef.current
        busyRef.current = true
        setBusy(true)
        setError(null)
        try {
          // 勾选 = 永久删除；不勾选 = 归档（可恢复）。
          const endpoint = ack ? DELETE_API : ARCHIVE_API
          const response = await postJson(endpoint, { sessionId: target.sessionId })
          let body = null
          try {
            body = await response.json()
          } catch {
            throw new Error(translate('errorHttp', { status: response.status }))
          }
          if (body === null || typeof body !== 'object' || body.ok !== true) {
            const failure = new Error(
              (body && body.error && body.error.message) || translate('errorHttp', { status: response.status }),
            )
            failure.code = body && body.error && body.error.code
            throw failure
          }
          if (current()) {
            setTarget(null)
            setAck(false)
            setNotFound(false)
          }
          try {
            window.dispatchEvent(
              new CustomEvent(CHANGED_EVENT, {
                detail: { sessionId: target.sessionId, kind: 'session-delete' },
              }),
            )
          } catch {
            // 没有 window/CustomEvent 的组合下广播失败不影响已完成的删除。
          }
          await refreshSessions()
        } catch (reason) {
          if (!current()) return
          if (reason && reason.code === 'session-active') setError(translate('dialog.archiveActive'))
          else setError(translate('dialog.failed', { message: reason instanceof Error ? reason.message : String(reason) }))
        } finally {
          if (current()) {
            busyRef.current = false
            setBusy(false)
          }
        }
      }, [target, ack])

      if (target === null) return null

      const title = typeof target.title === 'string' && target.title.trim() !== ''
        ? target.title
        : translate('dialog.untitled')
      const description = notFound
        ? translate('dialog.notFoundDesc')
        : ack
          ? translate('dialog.deleteDesc')
          : translate('dialog.archiveDesc', { title })

      const overlay = React.createElement('div', {
        className: 'sdel-overlay',
        ref: overlayRef,
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) close()
        },
      }, React.createElement('div', {
        className: 'sdel-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': translate('dialog.title'),
        'aria-busy': busy ? 'true' : undefined,
        tabIndex: -1,
        ref: dialogRef,
      },
      React.createElement('div', { className: 'sdel-title' }, translate('dialog.title')),
      React.createElement('div', { className: 'sdel-meta' },
        React.createElement('span', { className: 'sdel-metaLabel' }, translate('dialog.session')),
        React.createElement('span', null, title),
        target.sessionId !== ''
          ? React.createElement('span', { className: 'sdel-metaLabel', style: { marginTop: 6 } }, translate('dialog.sessionId'))
          : null,
        target.sessionId !== ''
          ? React.createElement('span', { className: 'sdel-id' }, target.sessionId)
          : null),
      React.createElement('div', { className: 'sdel-desc' }, description),
      target.running && !notFound ? React.createElement('div', { className: 'sdel-warn' }, translate('dialog.runningWarn')) : null,
      notFound ? null : React.createElement('label', { className: 'sdel-ack' },
        React.createElement('input', {
          type: 'checkbox',
          checked: ack,
          disabled: busy,
          onChange: (event) => setAck(event.target.checked),
        }), translate('dialog.ack')),
      busy
        ? React.createElement('div', { className: 'sdel-desc' }, translate(ack ? 'dialog.deleting' : 'dialog.archiving'))
        : null,
      error !== null ? React.createElement('div', { className: 'sdel-error', role: 'alert' }, error) : null,
      React.createElement('div', { className: 'sdel-foot' },
        React.createElement('button', {
          type: 'button', className: 'sdel-btn', disabled: busy, onClick: close,
        }, translate('dialog.cancel')),
        React.createElement('button', {
          type: 'button',
          className: ack ? 'sdel-btn sdel-dangerSolid' : 'sdel-btn',
          disabled: busy || target.sessionId === '',
          onClick: () => void confirm(),
        }, busy ? translate(ack ? 'dialog.confirming' : 'dialog.archiving') : translate(ack ? 'dialog.confirm' : 'dialog.archive')))))

      if (typeof document !== 'undefined' && reactDom !== null && typeof reactDom.createPortal === 'function') {
        return reactDom.createPortal(overlay, document.body)
      }
      return overlay
    }

    // --- apply -------------------------------------------------------------------
    /**
     * Register dictionaries and the sidebar entry (the agent tool lives in the Host half).
     * @param ctx - client plugin context.
     * @returns nothing.
     */
    function apply(ctx) {
      try {
        const cfg = ctx && ctx.config
        if (cfg && Number.isSafeInteger(cfg.deleteTimeoutMs) && cfg.deleteTimeoutMs > 0) {
          requestTimeoutMs = cfg.deleteTimeoutMs
        }
      } catch {
        // 配置不可读时保持默认 15s 超时。
      }
      try {
        localeService = typeof ctx.get === 'function' ? ctx.get('locale') : null
      } catch {
        localeService = null
      }
      try {
        sessionsService = typeof ctx.get === 'function' ? ctx.get('sessions') : null
      } catch {
        sessionsService = null
      }
      try {
        ctx.inject(['locale'], (sub) => {
          localeService = typeof sub.get === 'function' ? sub.get('locale') : sub.locale
        })
      } catch {
        // Locale-less composition: built-in copy still renders.
      }
      try {
        ctx.inject(['sessions'], (sub) => {
          sessionsService = typeof sub.get === 'function' ? sub.get('sessions') : sub.sessions
        })
      } catch {
        // The dialog can still delete; the list refresh waits for the next event.
      }
      if (localeService !== null && localeService !== undefined && typeof localeService.register === 'function') {
        try {
          ctx.effect(() => localeService.register(NS, { zh, en }))
        } catch {
          // Already registered by an earlier apply: keep the current dictionary.
        }
      }
      ctx.slots.inject(MENU_SLOT, () => ctx.slots.register({
        name: MENU_SLOT,
        id: 'session-delete',
        order: 30,
        locale: NS,
      }, SidebarDeleteMenuItem))
      ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
        name: OVERLAY_SLOT,
        id: 'session-delete-dialog',
        order: 100,
        locale: NS,
      }, DeleteSessionDialog))
    }

    return { apply, inject: ['slots'] }
  },
})
