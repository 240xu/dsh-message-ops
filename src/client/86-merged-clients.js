    // ══ 86-merged-clients · 会话管理 / 侧栏删除客户端（代码级并入 message-ops） ══
    // ── merged manager client plugin ──
    const __mergedManagerClient = (() => {

    const React = require('react')
    const { useState, useEffect, useMemo, useRef, useCallback } = React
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

    const NS = 'session-manager'
    const SLOT = 'settings.section'
    const API_BASE = '/session-manager/api/'
    const API_TIMEOUT_MS = 15_000
    const BATCH_SIZE = 20
    const SHOW_PATH_STORAGE_KEY = 'dsh-session-manager.showPath'

    // --- locale -----------------------------------------------------------------
    const zh = {
      nav: '会话管理',
      title: '会话管理',
      subtitle: '查看、归档和永久删除本机的会话记录',
      subtitleTools: '管理模型可调用的 Agent 工具；默认关闭，改动即时生效',
      tabAll: '所有对话',
      tabArchived: '归档会话',
      tabTools: '工具提供',
      viewWorkspace: '按工作区',
      viewFlat: '单列表',
      searchPlaceholder: '按标题或 ID 搜索…',
      groupUngrouped: '未分组',
      groupCount: '{n} 个会话',
      emptyAll: '没有未归档的会话',
      emptyArchived: '没有归档的会话',
      emptySearch: '没有匹配的会话',
      loading: '正在读取…',
      retry: '重试',
      selectAll: '全选',
      selectedCount: '已选 {n} 项',
      archive: '归档',
      unarchive: '移出归档',
      deleting: '删除中…',
      archiving: '归档中…',
      unarchiving: '移出中…',
      delete: '删除选中',
      deleteOne: '删除',
      current: '当前会话',
      subagent: '子代理',
      details: '详情',
      detailsLoading: '正在加载详情…',
      detailsFailed: '详情加载失败',
      size: '占用空间',
      created: '创建时间',
      updated: '最后更新',
      turns: '轮次',
      steps: '步骤',
      userMessages: '用户消息',
      assistantMessages: '回复消息',
      toolCalls: '工具调用',
      attachments: '附件',
      tools: '工具使用',
      fetches: '网络获取',
      noFetches: '没有网络获取记录',
      lineage: '关联会话',
      parentNone: '无父会话',
      children: '子会话（分叉）',
      subagents: '子代理会话',
      files: '产出文件',
      noFiles: '该会话没有产出文件',
      fileDelete: '删除选中文件',
      fileDeleting: '删除文件中…',
      fileDeleteDone: '已删除 {n} 个文件',
      showPath: '显示完整路径',
      copyPath: '复制路径',
      copyPathDone: '路径已复制',
      copyPathFailed: '复制路径失败：{message}',
      copyPathToast: '已复制：{path}',
      copySessionFile: '复制会话文件路径',
      agentToolsTitle: 'Agent 工具',
      agentToolsHint: '默认关闭；勾选后写入 profile 并立即重载插件。',
      agentToolsLoading: '正在读取开关状态…',
      agentToolsUnavailable: '无法从界面切换：{reason}',
      agentToolDelete: '允许模型删除会话',
      agentToolDeleteDetail: 'workbench_session_delete · 无人工确认，谨慎开启',
      agentToolMessages: '允许模型操作单条消息',
      agentToolMessagesDetail: 'message_ops · 查看 / 回滚 / 删除 / 恢复',
      agentToolEnabledToast: '已开启 {tool}',
      agentToolDisabledToast: '已关闭 {tool}',
      agentToolFailed: '保存失败：{message}',
      agentToolOn: '已开启',
      agentToolOff: '已关闭',
      agentToolRetry: '重试',
      openFolder: '打开记录文件夹',
      openFolderFailed: '无法打开记录文件夹',
      archiveConfirmTitle: '归档所选会话？',
      archiveConfirmBody: '将 {n} 个会话移动到归档。它们会从「所有对话」中隐藏，但记录不会删除，可随时移出归档。',
      unarchiveConfirmTitle: '移出归档？',
      unarchiveConfirmBody: '将 {n} 个会话移出归档，它们会重新出现在「所有对话」中。',
      deleteConfirmTitle: '永久删除所选会话？',
      deleteConfirmBody: '将永久删除 {n} 个会话及其子代理会话的记录（会话日志、统计与工作区记账），此操作无法恢复。',
      deleteConfirmRunning: '其中 {n} 个会话正在运行，删除会先停止它们的任务。',
      ackDelete: '我已了解后果，确认删除',
      cancel: '取消',
      confirm: '确认',
      batchResult: '成功 {ok} 项，失败 {fail} 项',
      actionFailed: '操作失败：{message}',
      sessionMissing: '该会话已不存在',
      currentHint: '当前打开的会话不能删除，请先切换到其他会话',
      deleteRefusedCurrent: '当前会话不能删除',
      treeToggle: '展开子代理',
      treeToggleCollapse: '折叠子代理',
      timeNow: '刚刚',
      timeMinutes: '{n} 分钟前',
      timeHours: '{n} 小时前',
      timeDays: '{n} 天前',
      timeMonths: '{n} 个月前',
      timeYears: '{n} 年前',
      close: '关闭',
      errorTimeout: '请求超时',
      errorHttp: '请求失败（HTTP {status}）',
    }
    const en = {
      nav: 'Session manager',
      title: 'Session manager',
      subtitle: 'Inspect, archive and permanently delete local session records',
      subtitleTools: 'Manage optional agent tools; off by default, changes apply immediately',
      tabAll: 'All conversations',
      tabArchived: 'Archived',
      tabTools: 'Tools',
      viewWorkspace: 'By workspace',
      viewFlat: 'Flat list',
      searchPlaceholder: 'Search by title or ID…',
      groupUngrouped: 'Ungrouped',
      groupCount: '{n} sessions',
      emptyAll: 'No active conversations',
      emptyArchived: 'No archived sessions',
      emptySearch: 'No matching sessions',
      loading: 'Loading…',
      retry: 'Retry',
      selectAll: 'Select all',
      selectedCount: '{n} selected',
      archive: 'Archive',
      unarchive: 'Unarchive',
      deleting: 'Deleting…',
      archiving: 'Archiving…',
      unarchiving: 'Unarchiving…',
      delete: 'Delete selected',
      deleteOne: 'Delete',
      current: 'Current',
      subagent: 'subagent',
      details: 'Details',
      detailsLoading: 'Loading details…',
      detailsFailed: 'Failed to load details',
      size: 'Size on disk',
      created: 'Created',
      updated: 'Last updated',
      turns: 'Turns',
      steps: 'Steps',
      userMessages: 'User messages',
      assistantMessages: 'Replies',
      toolCalls: 'Tool calls',
      attachments: 'Attachments',
      tools: 'Tool usage',
      fetches: 'Web fetches',
      noFetches: 'No web fetches',
      lineage: 'Related conversations',
      parentNone: 'No parent',
      children: 'Children (forks)',
      subagents: 'Subagent sessions',
      files: 'Produced files',
      noFiles: 'This session produced no files',
      fileDelete: 'Delete selected files',
      fileDeleting: 'Deleting files…',
      fileDeleteDone: 'Deleted {n} files',
      showPath: 'Show full paths',
      copyPath: 'Copy path',
      copyPathDone: 'Path copied',
      copyPathFailed: 'Could not copy the path: {message}',
      copyPathToast: 'Copied: {path}',
      copySessionFile: 'Copy session file path',
      agentToolsTitle: 'Agent tools',
      agentToolsHint: 'Off by default; checking writes the profile and reloads the plugin immediately.',
      agentToolsLoading: 'Reading switch state…',
      agentToolsUnavailable: 'Cannot switch from this UI: {reason}',
      agentToolDelete: 'Allow the model to delete sessions',
      agentToolDeleteDetail: 'workbench_session_delete · no human confirmation; enable carefully',
      agentToolMessages: 'Allow the model to edit single messages',
      agentToolMessagesDetail: 'message_ops · list / search / revert / delete / restore',
      agentToolEnabledToast: 'Enabled {tool}',
      agentToolDisabledToast: 'Disabled {tool}',
      agentToolFailed: 'Could not save: {message}',
      agentToolOn: 'On',
      agentToolOff: 'Off',
      agentToolRetry: 'Retry',
      openFolder: 'Open record folder',
      openFolderFailed: 'Could not open the record folder',
      archiveConfirmTitle: 'Archive the selected sessions?',
      archiveConfirmBody: '{n} sessions will move to the archive. They are hidden from All conversations but their records are kept and can be unarchived anytime.',
      unarchiveConfirmTitle: 'Unarchive the selected sessions?',
      unarchiveConfirmBody: '{n} sessions will return to All conversations.',
      deleteConfirmTitle: 'Permanently delete the selected sessions?',
      deleteConfirmBody: 'This permanently deletes {n} sessions and their subagent sessions (logs, statistics and workspace accounting). It cannot be undone.',
      deleteConfirmRunning: '{n} of them are running; deleting stops their tasks first.',
      ackDelete: 'I understand the consequences. Confirm deletion',
      cancel: 'Cancel',
      confirm: 'Confirm',
      batchResult: '{ok} succeeded, {fail} failed',
      actionFailed: 'Action failed: {message}',
      sessionMissing: 'This session no longer exists',
      currentHint: 'The current session cannot be deleted. Switch to another session first.',
      deleteRefusedCurrent: 'The current session cannot be deleted',
      treeToggle: 'Expand subagents',
      treeToggleCollapse: 'Collapse subagents',
      timeNow: 'just now',
      timeMinutes: '{n}m ago',
      timeHours: '{n}h ago',
      timeDays: '{n}d ago',
      timeMonths: '{n}mo ago',
      timeYears: '{n}y ago',
      close: 'Close',
      errorTimeout: 'Request timed out',
      errorHttp: 'Request failed (HTTP {status})',
    }

    /**
     * Active UI language. The Host applies the chosen locale to
     * `document.documentElement.lang`; the browser language is only the last
     * fallback (the Web host may run in English while the browser is zh-CN, or
     * the reverse).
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

    /**
     * Translate one key from the package dictionary for the active UI language.
     * The Host locale namespace is only consulted for keys this package does not
     * own: in 0.2.3 its plugin-namespace lookup kept returning the pre-switch
     * dictionary while `document.lang` already carried the new locale.
     * @param key - dictionary key.
     * @param vars - optional `{name}` substitutions.
     * @returns the localized string.
     */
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

    /** Re-render when the locale snapshot changes. */
    function useLocaleRevision() {
      const [, setRevision] = useState(0)
      useEffect(() => {
        if (localeService == null || typeof localeService.subscribe !== 'function') return undefined
        return localeService.subscribe(() => setRevision((value) => value + 1))
      }, [])
    }

    // --- helpers ----------------------------------------------------------------
    /** Strip the `session-` prefix so both spellings compare. */
    const normId = (id) => (typeof id === 'string' && id.startsWith('session-') ? id.slice('session-'.length) : id)

    /** Format bytes for the row and details. */
    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return '—'
      if (bytes < 1024) return `${bytes} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let value = bytes
      let unit = -1
      do {
        value /= 1024
        unit += 1
      } while (value >= 1024 && unit < units.length - 1)
      return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`
    }

    /** Relative time label with dictionary keys. */
    function timeLabel(ts) {
      if (!Number.isFinite(ts)) return '—'
      const diff = Math.max(0, Date.now() - ts)
      const minute = 60_000
      const hour = 60 * minute
      const day = 24 * hour
      if (diff < minute) return translate('timeNow')
      if (diff < hour) return translate('timeMinutes', { n: Math.floor(diff / minute) })
      if (diff < day) return translate('timeHours', { n: Math.floor(diff / hour) })
      if (diff < 30 * day) return translate('timeDays', { n: Math.floor(diff / day) })
      if (diff < 365 * day) return translate('timeMonths', { n: Math.floor(diff / (30 * day)) })
      return translate('timeYears', { n: Math.floor(diff / (365 * day)) })
    }

    /** Absolute timestamp for the row tooltip. */
    function absoluteTime(ts) {
      const tag = activeLang() === 'zh' ? 'zh-CN' : 'en-US'
      return Number.isFinite(ts) ? new Date(ts).toLocaleString(tag) : ''
    }

    /**
     * Copy text to the clipboard.
     * @param text - text to copy.
     * @returns nothing; rejects when the browser denies both paths.
     */
    async function copyText(text) {
      const value = String(text)
      let clipboardError = null
      if (
        typeof navigator !== 'undefined' &&
        navigator &&
        navigator.clipboard !== undefined &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        try {
          await navigator.clipboard.writeText(value)
          return
        } catch (error) {
          // 权限拒绝/非安全上下文：继续尝试旧式 execCommand 兜底。
          clipboardError = error
        }
      }
      if (typeof document === 'undefined' || !document.body) {
        throw clipboardError || new Error('clipboard unavailable')
      }
      const area = document.createElement('textarea')
      area.value = value
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      try {
        if (typeof area.select === 'function') area.select()
        const copied = typeof document.execCommand === 'function' && document.execCommand('copy')
        if (!copied) throw clipboardError || new Error('copy refused')
      } finally {
        try {
          if (typeof area.remove === 'function') area.remove()
          else document.body.removeChild(area)
        } catch {
          /* 已移除 */
        }
      }
    }

    /**
     * Call one manager API method.
     * @param method - whitelisted method name.
     * @param payload - JSON body.
     * @returns the `value` of the success envelope.
     */
    async function api(method, payload, options) {
      // 0.80.6：旧环境没有 AbortController 时仍须有超时（Promise.race 兜底），
      // 不能因为构造器缺失让所有 manager API 直接抛错。
      // 0.80.8：可选的调用方 AbortSignal（重发/收起/卸载时取消旧连接），
      // 无 AbortController 环境退化为只丢弃旧响应（代次守卫仍在）。
      const external = options && options.signal && typeof options.signal === 'object' ? options.signal : null
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      let timedOut = false
      let aborted = false
      let timer = null
      let externalListener = null
      const cleanupExternal = () => {
        if (external && externalListener && typeof external.removeEventListener === 'function') {
          try {
            external.removeEventListener('abort', externalListener)
          } catch {
            /* noop */
          }
        }
        externalListener = null
      }
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          if (controller) {
            try {
              controller.abort()
            } catch {
              /* abort 失败仍由 race 拒绝 */
            }
          }
          const error = new Error('request timed out')
          error.name = 'AbortError'
          reject(error)
        }, API_TIMEOUT_MS)
      })
      let abortPromise = null
      if (external) {
        abortPromise = new Promise((_, reject) => {
          const onAbort = () => {
            aborted = true
            if (controller) {
              try {
                controller.abort()
              } catch {
                /* abort 失败仍由 race 拒绝 */
              }
            }
            const error = new Error('request aborted')
            error.name = 'AbortError'
            error.code = 'ABORT_ERR'
            reject(error)
          }
          if (external.aborted) {
            onAbort()
            return
          }
          if (typeof external.addEventListener === 'function') {
            externalListener = onAbort
            external.addEventListener('abort', onAbort, { once: true })
          }
        })
      }
      let request = null
      try {
        const init = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload ?? {}),
        }
        if (controller) init.signal = controller.signal
        else if (external) init.signal = external
        request = Promise.resolve(fetch(API_BASE + method, init))
        const races = [request, timeoutPromise]
        if (abortPromise) races.push(abortPromise)
        const response = await Promise.race(races)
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
          failure.status = response.status
          throw failure
        }
        return body.value
      } catch (error) {
        if (error && error.name === 'AbortError') {
          if (aborted) throw error
          throw new Error(translate('errorTimeout'))
        }
        throw error
      } finally {
        cleanupExternal()
        if (timer !== null) clearTimeout(timer)
        if (timedOut && request) request.catch(() => {})
      }
    }

    /**
     * 校验并清洗一条会话列表行（0.80.8）：畸形网络字段（对象 title/cwd、非有限时间/
     * 大小、非布尔 archived/running）直接渲染会让 React 抛错或产生 NaN 标签。
     */
    function normalizeSessionRow(row) {
      const clean = { ...row }
      for (const key of ['title', 'displayTitle', 'cwd', 'origin', 'parentId']) {
        if (clean[key] !== undefined && typeof clean[key] !== 'string') delete clean[key]
      }
      if (!Number.isFinite(clean.createdAt)) clean.createdAt = 0
      if (!Number.isFinite(clean.updatedAt)) clean.updatedAt = 0
      if (!Number.isFinite(clean.sizeBytes)) clean.sizeBytes = 0
      clean.archived = clean.archived === true
      clean.running = clean.running === true
      return clean
    }

    /** 校验并清洗 `agent-tools` 响应（0.80.6）：缺 tools 数组视为不可用而非渲染崩溃。 */
    function normalizeAgentTools(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.tools)) {
        throw new Error('invalid agent-tools response')
      }
      return {
        ...value,
        tools: value.tools.filter(tool => tool && typeof tool === 'object' && typeof tool.id === 'string'),
      }
    }

    /** Open a directory in the OS file manager through the Host endpoint. */
    async function openFolder(sessionId) {
      return await api('open-folder', { sessionId })
    }

    // --- icons -------------------------------------------------------------------
    /** Inline fallback icon paths, used when the primitives package is absent. */
    const ICON_TRASH = 'M14.4782 4.8407L14.2138 10.1152C14.1102 12.1872 14.067 13.0115 13.3866 13.9607C13.1044 14.3546 12.7498 14.6912 12.3424 14.9535C11.8239 15.2872 11.2415 15.4316 10.5585 15.4998C9.88727 15.5668 9.04946 15.5656 7.99998 15.5656C6.95051 15.5656 6.1127 15.5668 5.44142 15.4998C4.75851 15.4316 4.17602 15.2872 3.65753 14.9535C3.25012 14.6912 2.89559 14.3546 2.61332 13.9607C1.93296 13.0115 1.88979 12.1872 1.78619 10.1152L1.52179 4.84067L2.89006 4.77277L3.15343 10.0463C3.26221 12.2218 3.32452 12.6015 3.72646 13.1624C3.90825 13.4161 4.13686 13.6334 4.39927 13.8023C4.66204 13.9714 5.00263 14.0792 5.57825 14.1367C6.16562 14.1953 6.92298 14.1963 7.99998 14.1963C9.07699 14.1963 9.83434 14.1953 10.4217 14.1367C10.9973 14.0792 11.3379 13.9714 11.6007 13.8023C11.8631 13.6334 12.0917 13.4161 12.2735 13.1624C12.6755 12.6015 12.7378 12.2218 12.8465 10.0463L13.1099 4.77277L14.4782 4.84067ZM5.43011 6.22849H6.7994V11.3909H5.43011V6.22849ZM9.20056 6.22849H10.5699V11.3909H9.20056V6.22849ZM8.53597 0.434431C9.17976 0.434431 9.6522 0.426926 10.0966 0.571258C10.2357 0.616451 10.3717 0.672554 10.502 0.738948C10.9182 0.951107 11.2464 1.29099 11.7015 1.74612L12.4978 2.54136H15.3742V3.91169H0.625732V2.54136H3.50218L4.29845 1.74612C4.75358 1.29099 5.08174 0.951107 5.49801 0.738948C5.62831 0.672554 5.76425 0.616451 5.90334 0.571258C6.34776 0.426926 6.82021 0.434431 7.46399 0.434431H8.53597ZM7.46399 1.80476C6.73208 1.80476 6.51641 1.81187 6.32617 1.87369C6.25545 1.89667 6.18668 1.92533 6.12041 1.95907C5.96398 2.03878 5.82348 2.16253 5.44142 2.54136H10.5585C10.1765 2.16253 10.036 2.03878 9.87955 1.95907C9.81329 1.92533 9.74452 1.89667 9.6738 1.87369C9.48356 1.81187 9.26789 1.80476 8.53597 1.80476H7.46399Z'
    const ICON_CHEVRON = 'M5.5 2.5L10 8L5.5 13.5'
    const ICON_CHECK = 'M3 8.2l3.1 3.1L13 4.4'

    /**
     * Take an icon component from the primitives package when one exists.
     * @param names - candidate export names in preference order.
     * @returns the component, or `undefined`.
     */
    function pickIcon(names) {
      if (primitives === null) return undefined
      for (const name of names) {
        const candidate = primitives[name]
        if (typeof candidate === 'function' || (candidate !== null && typeof candidate === 'object')) return candidate
      }
      return undefined
    }

    /** Fallback glyph component. */
    function FallbackIcon({ path, size = 16, filled = true }) {
      return React.createElement('svg', {
        width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false',
        style: { flex: 'none', display: 'inline-block' },
      }, filled
        ? React.createElement('path', { d: path, fill: 'currentColor' })
        : React.createElement('path', { d: path, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    /** Copy glyph used by the record-folder and produced-file copy buttons. */
    function CopyIcon({ size = 14 }) {
      return React.createElement('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false',
        style: { flex: 'none', display: 'inline-block' },
      },
      React.createElement('path', {
        d: 'M3.5 10.5V3.5a1 1 0 0 1 1-1h5',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round',
      }),
      React.createElement('rect', {
        x: 5.5, y: 5.5, width: 7, height: 8, rx: 1.2,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.2,
      }))
    }

    /** Thin tree caret (outline, not a play/dropdown triangle). */
    function TreeChevron() {
      return React.createElement('svg', {
        width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true', focusable: 'false',
        style: { flex: 'none', display: 'inline-block' },
      }, React.createElement('path', {
        d: 'M3.5 2.25L8.25 6L3.5 9.75',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round',
      }))
    }

    /**
     * Settings-navigation icon: stacked session cards with two text rows.
     * Drawn locally (16 px, 1.2 stroke, currentColor) so it follows the host's
     * nav color and never imports the host's private icon exports.
     * @param props - slot props (`size`, `active`).
     * @returns the icon.
     */
    function SessionManagerIcon(props) {
      const size = props !== null && typeof props === 'object' && typeof props.size === 'number' ? props.size : 16
      const active = props !== null && typeof props === 'object' && props.active === true
      return React.createElement('svg', {
        width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false',
        style: { flex: 'none', display: 'inline-block' },
      },
      React.createElement('path', {
        d: 'M5.25 2.75h7.25a1 1 0 0 1 1 1v6.5',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round',
      }),
      React.createElement('rect', {
        x: 2.5, y: 5.25, width: 8.5, height: 8, rx: 1.5,
        fill: 'none', stroke: 'currentColor', strokeWidth: active ? 1.4 : 1.2,
      }),
      React.createElement('path', {
        d: 'M4.75 8.25h4.5M4.75 10.75h2.75',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', opacity: 0.9,
      }))
    }

    const TrashIcon = pickIcon(['IconTrashOutlineRegular', 'IconTrashOutline', 'IconTrashOutlineMedium'])
    const ChevronIcon = pickIcon(['IconTriangleRightFillRegular', 'IconTriangleRightFill', 'IconTriangleRightFill16'])
    const CheckIcon = pickIcon(['IconCheckOutlineRegular', 'IconCheckOutline', 'IconCheckOutline16'])

    // --- styles ------------------------------------------------------------------
    const css = `
.ssm-root{display:flex;flex-direction:column;gap:10px;min-width:0}
.ssm-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.ssm-title{font-size:14px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary,#0f1115)}
.ssm-sub{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);margin-top:2px}
.ssm-tabs{display:flex;gap:2px;border-bottom:1px solid var(--dsw-alias-border-l2,#e6e6e6)}
.ssm-tabpanel{display:contents}
.ssm-tab{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#61666b);font:inherit;font-size:13px;line-height:18px;padding:6px 10px;border-bottom:2px solid transparent;border-radius:8px 8px 0 0;cursor:pointer}
@media (hover:hover){.ssm-tab:hover{color:var(--dsw-alias-label-primary,#0f1115);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}}
.ssm-tab.on{color:var(--dsw-alias-label-primary,#0f1115);border-bottom-color:var(--dsw-accent-strong,#4d6bfe);background:transparent}
.ssm-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;min-height:28px}
.ssm-view{display:inline-flex;gap:2px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));border-radius:8px;padding:2px}
.ssm-view button{border:0;background:transparent;color:var(--dsw-alias-label-secondary,#61666b);font:inherit;font-size:12px;line-height:18px;padding:3px 10px;border-radius:6px;cursor:pointer}
.ssm-view button.on{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);box-shadow:0 1px 2px rgba(0,0,0,.12)}
.ssm-search{flex:1;min-width:140px;box-sizing:border-box;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l2,#e6e6e6);border-radius:8px;padding:4px 10px;font:inherit;font-size:13px;line-height:18px;color:var(--dsw-alias-label-primary,#0f1115);outline:none}
.ssm-search:focus{border-color:var(--dsw-accent-strong,#4d6bfe)}
.ssm-search::placeholder{color:var(--dsw-alias-label-secondary,#61666b)}
.ssm-selectAll{display:inline-flex;align-items:center;gap:6px;font-size:13px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);cursor:pointer}
.ssm-count{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);margin-left:auto}
.ssm-btn{border:1px solid var(--dsw-alias-border-l2,#e6e6e6);background:transparent;color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-size:12px;line-height:18px;padding:4px 10px;border-radius:8px;cursor:pointer}
.ssm-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
.ssm-btn[disabled]{opacity:.5;cursor:default}
.ssm-danger{color:var(--dsw-alias-state-error-primary,#e5484d);border-color:var(--dsw-alias-state-error-primary,#e5484d)}
.ssm-list{display:flex;flex-direction:column;max-height:min(60vh,560px);overflow:auto;padding-right:2px}
.ssm-group{display:flex;align-items:center;gap:8px;padding:4px 8px;margin-top:6px}
.ssm-group:first-child{margin-top:0}
.ssm-groupTitle{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#61666b)}
.ssm-groupCount{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary,#61666b)}
.ssm-row{display:flex;align-items:center;gap:8px;min-height:34px;height:auto;padding:0 8px;border-radius:8px;user-select:none}
@media (hover:hover){.ssm-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}}
.ssm-row.on{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));box-shadow:inset 3px 0 0 var(--dsw-accent-strong,#4d6bfe)}
.ssm-check{min-width:16px;height:auto;flex:none;display:inline-flex;align-items:center;justify-content:center}
.ssm-check input{width:14px;height:14px;margin:0;cursor:pointer;accent-color:var(--dsw-accent-strong,#4d6bfe)}
.ssm-badge{flex:none;font-size:11px;line-height:16px;padding:1px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#e6e6e6);color:var(--dsw-alias-label-secondary,#61666b);white-space:nowrap}
.ssm-badge.current{border-color:var(--dsw-accent-strong,#4d6bfe);color:var(--dsw-alias-label-primary,#0f1115)}
.ssm-badge.sub{border-style:dashed}
.ssm-titleCell{flex:1;min-width:0;display:flex;flex-direction:row;align-items:center;gap:5px;cursor:pointer}
.ssm-titleCell:focus-visible{outline:2px solid var(--dsw-accent-strong,#4d6bfe);outline-offset:2px;border-radius:4px}
.ssm-titleText{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:1px}
.ssm-treeSlot{width:20px;height:20px;flex:none;display:inline-flex;align-items:center;justify-content:center}
.ssm-treeBtn{width:20px;height:20px;flex:none;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8a8e);cursor:pointer}
@media (hover:hover){.ssm-treeBtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,#0f1115)}}
.ssm-treeBtn:focus-visible{outline:2px solid var(--dsw-accent-strong,#4d6bfe);outline-offset:1px}
.ssm-treeChevron{display:inline-flex;transition:transform .15s ease}
.ssm-treeChevron.open{transform:rotate(90deg)}
.ssm-rowTitle{font-size:13px;line-height:17px;color:var(--dsw-alias-label-primary,#0f1115);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ssm-rowTitle.expanded{white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere}
.ssm-rowSub{font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary,#61666b);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ssm-time{flex:none;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#61666b);font-variant-numeric:tabular-nums}
.ssm-iconBtn{width:24px;height:24px;flex:none;display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;border-radius:6px;color:var(--dsw-alias-label-tertiary,#8a8a8e);cursor:pointer}
@media (hover:hover){.ssm-iconBtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,#0f1115)}}
.ssm-iconBtn[disabled]{opacity:.45;cursor:default}
.ssm-chevron{transition:transform .15s ease;display:inline-flex}
.ssm-chevron.open{transform:rotate(90deg)}
.ssm-details{margin:2px 0 6px 23px;padding:8px 10px 10px;border-left:2px solid var(--dsw-alias-border-l2,#e6e6e6);border-radius:0 8px 8px 0;background:var(--dsw-alias-bg-layer-1,#fff);display:flex;flex-direction:column;gap:8px;max-height:360px;overflow:auto}
.ssm-detailGrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 16px}
.ssm-detailItem{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12px;line-height:18px}
.ssm-detailLabel{flex:none;color:var(--dsw-alias-label-secondary,#61666b);font-size:12px;line-height:18px}
.ssm-detailValue{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary,#0f1115);font-variant-numeric:tabular-nums}
.ssm-sectionLabel{font-size:12px;font-weight:500;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
.ssm-toolsPanel{display:flex;flex-direction:column;gap:8px;padding:4px 0}
.ssm-toolsUnavailable{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.ssm-toggles{display:flex;flex-direction:column;gap:4px}
.ssm-agentToolsHint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
.ssm-toggleRow{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;cursor:pointer}
@media (hover:hover){.ssm-toggleRow:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}}
.ssm-toggleRow input{width:14px;height:14px;margin:0;flex:none;accent-color:var(--dsw-accent-strong,#4d6bfe)}
.ssm-toggleRow input:disabled{cursor:default}
.ssm-toggleText{display:flex;flex-direction:column;gap:1px;min-width:0}
.ssm-toggleTitle{font-size:13px;line-height:18px;color:var(--dsw-alias-label-primary,#0f1115)}
.ssm-toggleDetail{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
.ssm-toggleState{margin-left:auto;flex:none;font-size:12px;line-height:18px;padding:1px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#e6e6e6);color:var(--dsw-alias-label-secondary,#61666b);white-space:nowrap}
.ssm-toggleState.on{border-color:var(--dsw-accent-strong,#4d6bfe);color:var(--dsw-accent-strong,#4d6bfe)}
.ssm-chips{display:flex;flex-wrap:wrap;gap:4px}
.ssm-chip{font-size:11px;line-height:16px;padding:2px 8px;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,#61666b)}
.ssm-list-box{display:flex;flex-direction:column;gap:2px;max-height:200px;overflow:auto}
.ssm-fileRow{display:flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);word-break:break-all}
.ssm-fileRow input{width:14px;height:14px;margin:0;cursor:pointer;accent-color:var(--dsw-accent-strong,#4d6bfe)}
.ssm-fileSelect{flex:1;min-width:0;display:flex;align-items:center;gap:6px;cursor:pointer}
.ssm-fileName{flex:1;min-width:0;word-break:break-all}
.ssm-copyBtn{width:20px;height:20px;flex:none;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8a8e);cursor:pointer}
@media (hover:hover){.ssm-copyBtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,#0f1115)}}
.ssm-copyBtn:focus-visible{outline:2px solid var(--dsw-accent-strong,#4d6bfe);outline-offset:1px}
.ssm-toast{position:fixed;left:50%;bottom:calc(24px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:1400;max-width:min(92vw,560px);padding:8px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);border:1px solid var(--dsw-alias-border-l2,#e6e6e6);font-size:12px;line-height:18px;box-shadow:0 8px 24px rgba(15,17,21,.22);pointer-events:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ssm-loading{display:flex;align-items:center;justify-content:center;padding:24px 0}
.ssm-spinner{width:18px;height:18px;border:2px solid var(--dsw-alias-border-l2,#e6e6e6);border-top-color:var(--dsw-accent-strong,#4d6bfe);border-radius:50%;animation:ssm-spin .8s linear infinite}
@keyframes ssm-spin{to{transform:rotate(360deg)}}
.ssm-skeleton{display:flex;flex-direction:column;gap:6px;padding:2px 0}
.ssm-skeletonRow{display:flex;align-items:center;gap:8px;height:34px;padding:0 8px}
.ssm-skeletonBar{height:12px;border-radius:6px;background:linear-gradient(90deg,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12)) 25%,var(--dsw-alias-border-l2,#e6e6e6) 37%,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12)) 63%);background-size:400% 100%;animation:ssm-shimmer 1.4s ease infinite}
@keyframes ssm-shimmer{0%{background-position:100% 0}100%{background-position:0 0}}
.ssm-skeletonBar.w1{width:120px}.ssm-skeletonBar.w2{width:180px}.ssm-skeletonBar.w3{width:80px}
@media (max-width:600px){.ssm-size{display:none}.ssm-time{font-size:10px;line-height:14px}.ssm-row{gap:6px}.ssm-rowSub{font-size:10px;line-height:14px}}
.ssm-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#e5484d)}
.ssm-notice{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
.ssm-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
.ssm-empty{padding:20px 8px;text-align:center;font-size:13px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
.ssm-overlay{position:fixed;inset:0;z-index:1200;background:rgba(15,17,21,.42);display:flex;align-items:center;justify-content:center;padding:16px}
.ssm-dialog{box-sizing:border-box;width:min(92vw,540px);max-height:min(86vh,720px);overflow:auto;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);border-radius:12px;box-shadow:0 18px 48px rgba(15,17,21,.28);padding:16px 18px;display:flex;flex-direction:column;gap:10px}
.ssm-dialogTitle{font-size:14px;font-weight:500;line-height:20px}
.ssm-dialogBody{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#61666b)}
.ssm-ack{display:flex;align-items:flex-start;gap:8px;font-size:13px;line-height:19px;color:var(--dsw-alias-label-primary,#0f1115)}
.ssm-ack input{margin-top:2px;width:14px;height:14px;flex:none;accent-color:var(--dsw-alias-state-error-primary,#e5484d)}
.ssm-dialogFoot{display:flex;justify-content:flex-end;gap:8px;margin-top:2px}
.ssm-dialog .ssm-btn{font-size:13px;padding:5px 12px}
.ssm-danger-solid{background:var(--dsw-alias-state-error-primary,#e5484d);border-color:var(--dsw-alias-state-error-primary,#e5484d);color:#fff;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 75%,#000);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 75%,#000)}
.ssm-danger-solid:hover{background:var(--dsw-alias-state-error-primary,#e5484d);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 75%,#000)}
@supports (color:color-mix(in srgb,red 50%,blue)){.ssm-danger{color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 55%,var(--dsw-alias-label-primary,#0f1115))}.ssm-error{color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 55%,var(--dsw-alias-label-primary,#0f1115))}}
`

    const CSS_TAG_ID = 'dsh-session-manager/SettingsSection.css'
    if (typeof document !== 'undefined' && document.querySelector(`style[data-plugin-css="${CSS_TAG_ID}"]`) === null) {
      const tag = document.createElement('style')
      if (!tag.dataset) tag.dataset = {}
      tag.dataset.plugin = 'dsh-session-manager'
      tag.dataset.pluginCss = CSS_TAG_ID
      tag.textContent = css
      document.head.appendChild(tag)
    }

    // --- transient toast ---------------------------------------------------------
    // The host outlives the settings section: closing Settings must not drop a
    // copy confirmation that already fired.
    const toastListeners = new Set()
    let lastToast = null
    let nextToastId = 1

    /** @param text - already localized message. @returns nothing. */
    function emitToast(text) {
      lastToast = { id: nextToastId++, text }
      for (const listener of toastListeners) listener(lastToast)
    }

    /** App-wide toast host registered on `shell.overlay`. @returns the toast or null. */
    function ToastHost() {
      const [toast, setToast] = useState(lastToast)
      useEffect(() => {
        toastListeners.add(setToast)
        setToast(lastToast)
        return () => { toastListeners.delete(setToast) }
      }, [])
      useEffect(() => {
        if (toast === null) return undefined
        const timer = setTimeout(() => setToast(null), 2400)
        return () => clearTimeout(timer)
      }, [toast])
      return toast === null
        ? null
        : React.createElement('div', { className: 'ssm-toast', role: 'status', title: toast.text }, toast.text)
    }

    // --- dialog ------------------------------------------------------------------
    function focusablesIn(root) {
      if (!root || typeof root.querySelectorAll !== 'function') return []
      const selector =
        'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
      return Array.prototype.slice.call(root.querySelectorAll(selector)).filter(el => {
        if (el.getAttribute('aria-hidden') === 'true') return false
        return el.offsetWidth > 0 || el.offsetHeight > 0 || (typeof el.getClientRects === 'function' && el.getClientRects().length > 0)
      })
    }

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

    /**
     * Portal dialog shared by the section's confirmations.
     * @param props - open/title/body/footer/onClose/returnFocus/fallbackFocus.
     * @returns the overlay, or null while closed.
     */
    function Dialog({ open, title, children, footer, onClose, returnFocus, fallbackFocus }) {
      const panelRef = useRef(null)
      const overlayRef = useRef(null)
      const triggerRef = useRef(null)
      const onCloseRef = useRef(onClose)
      const fallbackFocusRef = useRef(fallbackFocus)
      onCloseRef.current = onClose
      fallbackFocusRef.current = fallbackFocus
      useEffect(() => {
        if (!open) return undefined
        const explicit = returnFocus
        const active = typeof document !== 'undefined' ? document.activeElement : null
        triggerRef.current = explicit && explicit.isConnected !== false
          ? explicit
          : active && active !== document.body && active !== document.documentElement
            ? active
            : null
        const panel = panelRef.current
        try {
          if (panel && typeof panel.focus === 'function') panel.focus()
        } catch {
          /* 初始聚焦失败不阻断对话框 */
        }
        const restoreBackground = overlayRef.current ? isolateFromBackground(overlayRef.current) : null
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            onCloseRef.current()
            return
          }
          if (event.key !== 'Tab') return
          const scope = panelRef.current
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
          if (!restoreFocusTo(trigger)) {
            const fallback = typeof fallbackFocusRef.current === 'function'
              ? fallbackFocusRef.current()
              : fallbackFocusRef.current
            restoreFocusTo(fallback)
          }
        }
      }, [open])
      if (!open) return null
      const overlay = React.createElement('div', {
        className: 'ssm-overlay',
        ref: overlayRef,
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) onClose()
        },
      }, React.createElement('div', {
        className: 'ssm-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
        tabIndex: -1,
        ref: panelRef,
      }, React.createElement('div', { className: 'ssm-dialogTitle' }, title),
      React.createElement('div', { className: 'ssm-dialogBody' }, children),
      React.createElement('div', { className: 'ssm-dialogFoot' }, footer)))
      if (typeof document !== 'undefined' && reactDom !== null && typeof reactDom.createPortal === 'function') {
        return reactDom.createPortal(overlay, document.body)
      }
      return overlay
    }

    // --- details panel -----------------------------------------------------------
    /**
     * One row's lazily loaded detail panel.
     * @param props - details, loading, error, t, actions.
     * @returns the detail block.
     */
    function DetailsPanel({ details, loading, error, onDeleteFiles, onOpenFolder }) {
      useLocaleRevision()
      const [showPath, setShowPath] = useState(() => {
        try {
          return window.localStorage.getItem(SHOW_PATH_STORAGE_KEY) === '1'
        } catch {
          return false
        }
      })
      const [selectedFiles, setSelectedFiles] = useState(() => new Set())
      const [fileBusy, setFileBusy] = useState(false)
      const [fileNotice, setFileNotice] = useState(null)
      /** Copy one produced-file path; the button carries an explicit affordance. */
      const copyPath = async (path) => {
        try {
          await copyText(path)
          setFileNotice(translate('copyPathDone'))
        } catch (reason) {
          setFileNotice(translate('copyPathFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
        }
      }
      if (loading) return React.createElement('div', { className: 'ssm-details' }, React.createElement('div', { className: 'ssm-hint' }, translate('detailsLoading')))
      if (error !== null && error !== undefined) {
        return React.createElement('div', { className: 'ssm-details' }, React.createElement('div', { className: 'ssm-error' }, `${translate('detailsFailed')}: ${error}`))
      }
      if (details === null || details === undefined) return null
      const stats = details.stats ?? {}
      const rows = [
        [translate('size'), formatBytes(details.sizeBytes)],
        [translate('created'), absoluteTime(details.createdAt)],
        [translate('updated'), absoluteTime(details.updatedAt)],
        [translate('turns'), stats.turns ?? 0],
        [translate('steps'), stats.steps ?? 0],
        [translate('userMessages'), stats.userMessages ?? 0],
        [translate('assistantMessages'), stats.assistantMessages ?? 0],
        [translate('toolCalls'), stats.toolCalls ?? 0],
      ]
      const toolEntries = Object.entries(stats.toolCounts ?? {}).sort((a, b) => b[1] - a[1])
      const fetches = Array.isArray(stats.fetches)
        ? stats.fetches
            .filter(fetch => fetch && typeof fetch === 'object' && !Array.isArray(fetch))
            .map(fetch => ({
              tool: typeof fetch.tool === 'string' ? fetch.tool : '',
              query: typeof fetch.query === 'string' ? fetch.query : '',
            }))
        : []
      const files = Array.isArray(details.files)
        ? details.files.filter(file => file && typeof file === 'object' && typeof file.path === 'string' && file.path !== '')
        : []
      const lineage = details.lineage ?? {}
      const toggleFile = (path) => {
        setSelectedFiles((previous) => {
          const next = new Set(previous)
          if (next.has(path)) next.delete(path)
          else next.add(path)
          return next
        })
      }
      const deleteFiles = async () => {
        if (selectedFiles.size === 0 || fileBusy) return
        setFileBusy(true)
        setFileNotice(null)
        try {
          const result = await onDeleteFiles([...selectedFiles])
          setSelectedFiles(new Set())
          setFileNotice(translate('fileDeleteDone', { n: result.deleted }))
        } catch (reason) {
          setFileNotice(translate('actionFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
        } finally {
          setFileBusy(false)
        }
      }
      return React.createElement('div', { className: 'ssm-details' },
        React.createElement('div', { className: 'ssm-detailGrid' }, rows.map(([label, value]) =>
          React.createElement('div', { className: 'ssm-detailItem', key: label },
            React.createElement('span', { className: 'ssm-detailLabel' }, label),
            React.createElement('span', { className: 'ssm-detailValue', title: String(value) }, String(value)))))
        , toolEntries.length > 0
          ? React.createElement('div', null,
            React.createElement('div', { className: 'ssm-sectionLabel' }, translate('tools')),
            React.createElement('div', { className: 'ssm-chips' }, toolEntries.slice(0, 16).map(([tool, count]) =>
              React.createElement('span', { className: 'ssm-chip', key: tool }, `${tool} ${count}`)))
            , stats.attachments > 0 ? React.createElement('div', { className: 'ssm-hint' }, `${translate('attachments')}: ${stats.attachments}`) : null)
        : null
        , React.createElement('div', null,
          React.createElement('div', { className: 'ssm-sectionLabel' }, translate('fetches')),
          fetches.length === 0
            ? React.createElement('div', { className: 'ssm-hint' }, translate('noFetches'))
            : React.createElement('div', { className: 'ssm-list-box' }, fetches.map((fetch, index) =>
              React.createElement('div', { className: 'ssm-fileRow', key: `${fetch.tool}-${index}` },
                React.createElement('span', { className: 'ssm-chip' }, fetch.tool),
                React.createElement('span', { className: 'ssm-rowSub' }, fetch.query ?? ''))))
        , React.createElement('div', { className: 'ssm-detailGrid' },
          React.createElement('div', { className: 'ssm-detailItem' },
            React.createElement('span', { className: 'ssm-detailLabel' }, translate('children')),
            React.createElement('span', { className: 'ssm-detailValue' }, String(Array.isArray(lineage.children) ? lineage.children.length : 0))),
          React.createElement('div', { className: 'ssm-detailItem' },
            React.createElement('span', { className: 'ssm-detailLabel' }, translate('subagents')),
            React.createElement('span', { className: 'ssm-detailValue' }, String(Array.isArray(lineage.subagents) ? lineage.subagents.length : 0)))))
        , React.createElement('div', null,
          React.createElement('div', { className: 'ssm-toolbar' },
            React.createElement('div', { className: 'ssm-sectionLabel' }, translate('files')),
            React.createElement('label', { className: 'ssm-selectAll' },
              React.createElement('input', {
                type: 'checkbox',
                checked: showPath,
                onChange: (event) => {
                  setShowPath(event.target.checked)
                  try {
                    window.localStorage.setItem(SHOW_PATH_STORAGE_KEY, event.target.checked ? '1' : '0')
                  } catch {
                    // Storage may be disabled; the toggle still applies for this view.
                  }
                },
              }), translate('showPath')),
            React.createElement('button', {
              type: 'button',
              className: 'ssm-btn',
              onClick: () => void onOpenFolder(),
            }, translate('openFolder')),
            React.createElement('button', {
              type: 'button',
              className: 'ssm-btn ssm-danger',
              disabled: selectedFiles.size === 0 || fileBusy,
              onClick: () => void deleteFiles(),
            }, fileBusy ? translate('fileDeleting') : translate('fileDelete')))
          , files.length === 0
            ? React.createElement('div', { className: 'ssm-hint' }, translate('noFiles'))
            : React.createElement('div', { className: 'ssm-list-box' }, files.map((file) =>
              React.createElement('div', { className: 'ssm-fileRow', key: file.path },
                React.createElement('label', { className: 'ssm-fileSelect' },
                  React.createElement('input', {
                    type: 'checkbox',
                    checked: selectedFiles.has(file.path),
                    onChange: () => toggleFile(file.path),
                  }),
                  React.createElement('span', { className: 'ssm-fileName' }, showPath ? file.path : file.path.split(/[\\/]/).pop())),
                React.createElement('button', {
                  type: 'button',
                  className: 'ssm-copyBtn',
                  title: translate('copyPath'),
                  'aria-label': translate('copyPath'),
                  onClick: () => void copyPath(file.path),
                }, React.createElement('svg', {
                  width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true',
                },
                React.createElement('path', {
                  d: 'M3.5 10.5V3.5a1 1 0 0 1 1-1h5',
                  fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round',
                }),
                React.createElement('rect', {
                  x: 5.5, y: 5.5, width: 7, height: 8, rx: 1.2,
                  fill: 'none', stroke: 'currentColor', strokeWidth: 1.2,
                }))))
            ))
          , fileNotice !== null ? React.createElement('div', { className: 'ssm-notice' }, fileNotice) : null)
      )
    }

    // --- section -------------------------------------------------------------------
    /**
     * Group and order rows: subagents nest under their present parent; a row
     * whose parent is absent (or filtered out) becomes top-level.
     * @param rows - list rows.
     * @returns ordered entries with depth.
     */
    function arrangeRows(rows) {
      const byNorm = new Map()
      for (const row of rows) byNorm.set(normId(row.id), row)
      const children = new Map()
      const roots = []
      for (const row of rows) {
        const parentNorm = row.origin === 'subagent' && typeof row.parentId === 'string' ? normId(row.parentId) : undefined
        if (parentNorm !== undefined && byNorm.has(parentNorm) && parentNorm !== normId(row.id)) {
          const list = children.get(parentNorm) ?? []
          list.push(row)
          children.set(parentNorm, list)
        } else {
          roots.push(row)
        }
      }
      const ordered = []
      const walk = (row, depth, parentId) => {
        ordered.push({ row, depth, parentId })
        for (const child of children.get(normId(row.id)) ?? []) walk(child, depth + 1, normId(row.id))
      }
      const score = (row) => row._updatedAt ?? row.createdAt ?? 0
      roots.sort((left, right) => score(right) - score(left))
      for (const root of roots) walk(root, 0, undefined)
      return ordered
    }

    /**
     * The Settings section component.
     * @param props - slot props (`t`, `useSessions`, `useWorkspaces`, `close`).
     * @returns the section.
     */
    function Section(props) {
      useLocaleRevision()
      const sessionsState = typeof props.useSessions === 'function' ? props.useSessions((value) => value) : undefined
      const workspacesState = typeof props.useWorkspaces === 'function' ? props.useWorkspaces((value) => value) : undefined
      const [tab, setTab] = useState('all')
      const [view, setView] = useState('workspace')
      const [query, setQuery] = useState('')
      const [rows, setRows] = useState([])
      const [phase, setPhase] = useState('loading')
      const [error, setError] = useState(null)
      const [selected, setSelected] = useState(() => new Set())
      const [expanded, setExpanded] = useState(() => new Set())
      const [treeCollapsed, setTreeCollapsed] = useState(() => new Set())
      const [titleExpanded, setTitleExpanded] = useState(() => new Set())
      const [details, setDetails] = useState(() => new Map())
      const [detailState, setDetailState] = useState(() => new Map())
      // 0.80.7：请求代次 / 卸载守卫。reload 的旧响应与 openDetails 的旧响应
      // 都可能在新请求之后落地，代次不匹配一律丢弃；卸载时作废全部在途请求。
      const mountedRef = useRef(true)
      const reloadSeqRef = useRef(0)
      const detailsSeqRef = useRef(0)
      const detailsReqRef = useRef(new Map())
      // 0.80.8：可选 AbortController —— 重发 reload / 收起或重开详情 / 卸载时
      // 取消旧连接（无 AbortController 宿主退化为只靠上面的代次守卫丢结果）。
      const reloadAbortRef = useRef(null)
      const detailsAbortRef = useRef(new Map())
      const expandedRef = useRef(expanded)
      expandedRef.current = expanded
      const detailsRef = useRef(details)
      detailsRef.current = details
      const detailStateRef = useRef(detailState)
      detailStateRef.current = detailState
      const [busy, setBusy] = useState(null)
      const [notice, setNotice] = useState(null)
      const [agentTools, setAgentTools] = useState(null)
      const [agentToolBusy, setAgentToolBusy] = useState(null)
      const [agentToolsReload, setAgentToolsReload] = useState(0)
      // 0.80.25：开关请求同一时刻只允许一个在途；卸载/代次变化时旧响应作废。
      const agentToolPendingRef = useRef(false)
      const agentToolSeqRef = useRef(0)
      const agentToolAbortRef = useRef(null)
      // 0.80.26：批量归档/移出归档/删除同一时刻只允许一个任务在途；卸载时 abort。
      const batchPendingRef = useRef(false)
      const batchAbortRef = useRef(null)
      const [confirm, setConfirm] = useState(null)
      const [ack, setAck] = useState(false)
      const tabRefs = useRef({})

      useEffect(() => {
        let cancelled = false
        setAgentTools(null)
        api('agent-tools')
          .then((value) => {
            const normalized = normalizeAgentTools(value)
            if (!cancelled) setAgentTools(normalized)
          })
          .catch((reason) => {
            if (!cancelled) setAgentTools({ available: false, tools: [], reason: reason instanceof Error ? reason.message : String(reason) })
          })
        return () => { cancelled = true }
      }, [agentToolsReload])

      useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          reloadSeqRef.current += 1
          detailsSeqRef.current += 1
          const abortWith = controller => {
            if (!controller || typeof controller.abort !== 'function') return
            try {
              controller.abort()
            } catch {
              /* noop */
            }
          }
          abortWith(reloadAbortRef.current)
          reloadAbortRef.current = null
          abortWith(agentToolAbortRef.current)
          agentToolAbortRef.current = null
          agentToolPendingRef.current = false
          agentToolSeqRef.current += 1
          abortWith(batchAbortRef.current)
          batchAbortRef.current = null
          batchPendingRef.current = false
          for (const controller of detailsAbortRef.current.values()) abortWith(controller)
          detailsAbortRef.current.clear()
          detailsReqRef.current.clear()
        }
      }, [])

      const byId = sessionsState?.byId ?? {}
      const workspaceItems = Array.isArray(workspacesState?.items) ? workspacesState.items : []

      /** Normalized current-session id, derived the way the sidebar derives it. */
      const currentId = useMemo(() => {
        for (const value of Object.values(byId)) {
          if (value && value.retainedBy && (value.retainedBy.mainView ?? 0) > 0) return normId(value.id)
        }
        return undefined
      }, [byId])

      /** Summary for either id spelling. */
      const summaryOf = useCallback((id) => {
        if (byId[id] !== undefined) return byId[id]
        const other = id.startsWith('session-') ? id.slice(8) : `session-${id}`
        return byId[other]
      }, [byId])

      /** Workspace display name for a cwd. */
      const workspaceNameOf = useCallback((cwd) => {
        if (typeof cwd !== 'string' || cwd === '') return translate('groupUngrouped')
        for (const item of workspaceItems) {
          if (typeof item?.path === 'string' && item.path.replace(/[\\/]+$/, '') === cwd.replace(/[\\/]+$/, '')) {
            return typeof item.title === 'string' && item.title !== '' ? item.title : item.path
          }
        }
        const parts = cwd.split(/[\\/]/).filter(Boolean)
        return parts.length > 0 ? parts[parts.length - 1] : cwd
      }, [workspaceItems])

      const reload = useCallback(async () => {
        const previousAbort = reloadAbortRef.current
        if (previousAbort && typeof previousAbort.abort === 'function') {
          try {
            previousAbort.abort()
          } catch {
            /* 旧连接取消失败仍由代次守卫丢弃结果 */
          }
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        reloadAbortRef.current = controller
        const seq = ++reloadSeqRef.current
        setPhase('loading')
        setError(null)
        try {
          const value = await api('list', undefined, controller ? { signal: controller.signal } : undefined)
          if (!mountedRef.current || seq !== reloadSeqRef.current) return
          if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.sessions)) {
            throw new Error('invalid session list response')
          }
          const list = value.sessions
            .filter(row => row && typeof row === 'object' && !Array.isArray(row) && typeof row.id === 'string' && row.id !== '')
            .map(normalizeSessionRow)
          setRows(list)
          setPhase('ready')
        } catch (reason) {
          if (!mountedRef.current || seq !== reloadSeqRef.current) return
          setError(reason instanceof Error ? reason.message : String(reason))
          setPhase('error')
        } finally {
          if (reloadAbortRef.current === controller) reloadAbortRef.current = null
        }
      }, [])

      useEffect(() => { void reload() }, [reload])

      // 0.80.22：本页/其它标签页删除/恢复/永久删除会话后刷新列表，避免管理端
      // 停留在过期的会话行（合并删除客户端直接派发 CHANGED_EVENT，跨页走 xtab）。
      useEffect(() => {
        const interesting = change => {
          const kinds = change && Array.isArray(change.kinds) ? change.kinds : [change && change.kind]
          return kinds.some(kind => kind === 'session-delete' || kind === 'session-restore' || kind === 'session-purge')
        }
        const onLocal = event => {
          const detail = event && event.detail
          if (interesting(detail)) void reload()
        }
        window.addEventListener('dsh-message-ops:changed', onLocal)
        const offXtab =
          typeof subscribeXtabChanges === 'function'
            ? subscribeXtabChanges(change => {
                if (interesting(change)) void reload()
              })
            : undefined
        return () => {
          window.removeEventListener('dsh-message-ops:changed', onLocal)
          if (offXtab) offXtab()
        }
      }, [reload])

      /** Host rows enriched with the client store's fresher activity time. */
      const enrichedRows = useMemo(
        () => rows.map((row) => ({ ...row, _updatedAt: summaryOf(row.id)?.updatedAt ?? row.createdAt ?? 0 })),
        [rows, summaryOf],
      )

      const visible = useMemo(() => {
        const wanted = query.trim().toLowerCase()
        return enrichedRows.filter((row) => {
          if (tab === 'archived' ? !row.archived : row.archived) return false
          if (wanted === '') return true
          const title = (row.title ?? row.displayTitle ?? '').toLowerCase()
          return title.includes(wanted) || row.id.toLowerCase().includes(wanted)
        })
      }, [enrichedRows, tab, query])

      const groups = useMemo(() => {
        if (view !== 'workspace') return [{ key: '__flat__', title: null, rows: visible }]
        const map = new Map()
        for (const row of visible) {
          const key = typeof row.cwd === 'string' && row.cwd !== '' ? row.cwd : '__ungrouped__'
          const list = map.get(key) ?? []
          list.push(row)
          map.set(key, list)
        }
        return [...map.entries()].map(([key, list]) => ({
          key,
          title: key === '__ungrouped__' ? translate('groupUngrouped') : workspaceNameOf(key),
          rows: list,
        }))
      }, [view, visible, workspaceNameOf])

      const arranged = useMemo(() => groups.map((group) => ({ ...group, entries: arrangeRows(group.rows) })), [groups])

      const treeIndex = useMemo(() => {
        const parentOf = new Map()
        const parentIds = new Set()
        for (const group of arranged) {
          for (const entry of group.entries) {
            parentOf.set(normId(entry.row.id), entry.parentId)
            if (typeof entry.parentId === 'string') parentIds.add(entry.parentId)
          }
        }
        const hidden = (entry) => {
          let parent = entry.parentId
          const seen = new Set()
          while (typeof parent === 'string' && !seen.has(parent)) {
            if (treeCollapsed.has(parent)) return true
            seen.add(parent)
            parent = parentOf.get(parent)
          }
          return false
        }
        return { parentIds, hidden }
      }, [arranged, treeCollapsed])

      const selectable = useMemo(() => visible.filter((row) => normId(row.id) !== currentId && !row.archived), [visible, currentId])
      const archivedSelectable = useMemo(() => visible.filter((row) => normId(row.id) !== currentId), [visible, currentId])
      const selectableRows = tab === 'archived' ? archivedSelectable : selectable

      const allSelected = selectableRows.length > 0 && selectableRows.every((row) => selected.has(row.id))

      const toggleSelectAll = () => {
        setSelected((previous) => {
          if (allSelected) {
            const next = new Set(previous)
            for (const row of selectableRows) next.delete(row.id)
            return next
          }
          const next = new Set(previous)
          for (const row of selectableRows) next.add(row.id)
          return next
        })
      }

      const toggleRow = (row, checked) => {
        setSelected((previous) => {
          const next = new Set(previous)
          if (checked) next.add(row.id)
          else next.delete(row.id)
          return next
        })
      }

      const toggleTree = (row) => {
        const id = normId(row.id)
        setTreeCollapsed((previous) => {
          const next = new Set(previous)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }

      const toggleTitle = (row) => {
        setTitleExpanded((previous) => {
          const next = new Set(previous)
          if (next.has(row.id)) next.delete(row.id)
          else next.add(row.id)
          return next
        })
      }

      const toggleAgentTool = async (tool, enabled) => {
        if (agentToolPendingRef.current) return
        agentToolPendingRef.current = true
        const seq = ++agentToolSeqRef.current
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        agentToolAbortRef.current = controller
        setAgentToolBusy(tool.id)
        try {
          const value = await api(
            'set-agent-tool',
            { id: tool.id, enabled },
            controller ? { signal: controller.signal } : undefined,
          )
          if (!mountedRef.current || seq !== agentToolSeqRef.current) return
          setAgentTools(normalizeAgentTools(value))
          emitToast(translate(enabled ? 'agentToolEnabledToast' : 'agentToolDisabledToast', { tool: tool.tool }))
        } catch (reason) {
          if (!mountedRef.current || seq !== agentToolSeqRef.current) return
          const message = reason instanceof Error ? reason.message : String(reason)
          emitToast(translate('agentToolFailed', { message }))
        } finally {
          if (agentToolAbortRef.current === controller) agentToolAbortRef.current = null
          if (agentToolPendingRef.current && seq === agentToolSeqRef.current) agentToolPendingRef.current = false
          if (mountedRef.current && seq === agentToolSeqRef.current) setAgentToolBusy(null)
        }
      }

      const openDetails = useCallback(async (row) => {
        const id = row.id
        const wasOpen = expandedRef.current.has(id)
        const nextExpanded = new Set(expandedRef.current)
        if (wasOpen) nextExpanded.delete(id)
        else nextExpanded.add(id)
        expandedRef.current = nextExpanded
        setExpanded(nextExpanded)
        const abortDetail = target => {
          const pending = detailsAbortRef.current.get(target)
          if (!pending) return
          detailsAbortRef.current.delete(target)
          if (typeof pending.abort !== 'function') return
          try {
            pending.abort()
          } catch {
            /* 旧连接取消失败仍由 token 丢弃结果 */
          }
        }
        if (wasOpen) {
          // 收起时作废该行在途请求并清掉 loading/error；已缓存的详情保留。
          abortDetail(id)
          detailsReqRef.current.set(id, ++detailsSeqRef.current)
          if (detailStateRef.current.has(id)) {
            const nextState = new Map(detailStateRef.current)
            nextState.delete(id)
            detailStateRef.current = nextState
            setDetailState(nextState)
          }
          return
        }
        if (detailsRef.current.has(id) || detailStateRef.current.get(id) === 'loading') return
        // 同一条目已有在途请求（异常路径/同步重入）先取消旧连接。
        abortDetail(id)
        const token = ++detailsSeqRef.current
        detailsReqRef.current.set(id, token)
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        if (controller) detailsAbortRef.current.set(id, controller)
        const loadingState = new Map(detailStateRef.current).set(id, 'loading')
        detailStateRef.current = loadingState
        setDetailState(loadingState)
        try {
          const value = await api('details', { sessionId: id }, controller ? { signal: controller.signal } : undefined)
          if (!mountedRef.current || detailsReqRef.current.get(id) !== token) return
          if (controller && detailsAbortRef.current.get(id) === controller) detailsAbortRef.current.delete(id)
          const nextDetails = new Map(detailsRef.current).set(id, value)
          detailsRef.current = nextDetails
          setDetails(nextDetails)
          const nextState = new Map(detailStateRef.current)
          nextState.delete(id)
          detailStateRef.current = nextState
          setDetailState(nextState)
        } catch (reason) {
          if (controller && detailsAbortRef.current.get(id) === controller) detailsAbortRef.current.delete(id)
          if (!mountedRef.current || detailsReqRef.current.get(id) !== token) return
          const nextState = new Map(detailStateRef.current).set(
            id,
            reason instanceof Error ? reason.message : String(reason),
          )
          detailStateRef.current = nextState
          setDetailState(nextState)
        }
      }, [])

      const deleteFilesOf = useCallback(async (row, paths) => {
        let deleted = 0
        let lastError = null
        for (const path of paths) {
          try {
            await api('delete-file', { sessionId: row.id, path })
            deleted += 1
          } catch (reason) {
            lastError = reason
          }
        }
        if (deleted > 0) {
          try {
            const value = await api('details', { sessionId: row.id })
            setDetails((previous) => new Map(previous).set(row.id, value))
          } catch {
            // The file list refreshes on the next expand.
          }
          void reload()
        }
        if (lastError !== null && deleted === 0) throw lastError
        return { deleted }
      }, [reload])

      const runBatches = useCallback(async (kind, ids) => {
        if (batchPendingRef.current) return
        batchPendingRef.current = true
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        batchAbortRef.current = controller
        const options = controller ? { signal: controller.signal } : undefined
        const stopped = () => !mountedRef.current || (controller !== null && controller.signal.aborted)
        const label = kind === 'delete' ? 'deleting' : kind === 'archive' ? 'archiving' : 'unarchiving'
        setBusy(label)
        setNotice(null)
        let ok = 0
        let fail = 0
        try {
          for (let offset = 0; offset < ids.length && !stopped(); offset += BATCH_SIZE) {
            const chunk = ids.slice(offset, offset + BATCH_SIZE)
            for (const id of chunk) {
              if (stopped()) break
              try {
                if (kind === 'delete') await api('delete', { sessionId: id }, options)
                else if (kind === 'archive') await api('archive', { sessionId: id }, options)
                else await api('unarchive', { sessionId: id }, options)
                ok += 1
              } catch (reason) {
                if (stopped()) break
                // 0.78.0：删除父会话会级联删除它的子代理；若本次也勾选了那些子代理，
                // 轮到它们时服务端返回 404 —— 视为已随父删除，不记失败。
                if (kind === 'delete' && reason && reason.status === 404) ok += 1
                else fail += 1
              }
            }
          }
          if (!stopped()) await reload()
        } finally {
          if (batchAbortRef.current === controller) batchAbortRef.current = null
          batchPendingRef.current = false
          if (!stopped()) {
            setBusy(null)
            setSelected(new Set())
            setConfirm(null)
            setAck(false)
            setNotice(translate('batchResult', { ok, fail }))
          }
        }
      }, [reload])

      const openConfirm = (kind, event) => {
        const ids = [...selected]
        if (ids.length === 0) return
        const fromEvent = event && event.currentTarget && typeof event.currentTarget.focus === 'function'
          ? event.currentTarget
          : null
        const active = typeof document !== 'undefined' ? document.activeElement : null
        const trigger = fromEvent !== null
          ? fromEvent
          : active !== null && active !== undefined && active !== document.body && active !== document.documentElement
            ? active
            : null
        setAck(false)
        setConfirm({ kind, ids, trigger })
      }

      const runningSelected = confirm === null ? 0 : rows.filter((row) => confirm.ids.includes(row.id) && (summaryOf(row.id)?.running ?? row.running)).length

      const selectTab = (key, focus) => {
        setTab(key)
        setSelected(new Set())
        if (focus) {
          const node = tabRefs.current[key]
          if (node && typeof node.focus === 'function') node.focus()
        }
      }
      const onTabKeyDown = (event, key) => {
        const order = ['all', 'archived', 'tools']
        const at = order.indexOf(key)
        let next = at
        if (event.key === 'ArrowRight') next = (at + 1) % order.length
        else if (event.key === 'ArrowLeft') next = (at - 1 + order.length) % order.length
        else if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = order.length - 1
        else return
        event.preventDefault()
        selectTab(order[next], true)
      }

      const confirmFooter = React.createElement(React.Fragment, null,
        React.createElement('button', { type: 'button', className: 'ssm-btn', onClick: () => { setConfirm(null); setAck(false) } }, translate('cancel')),
        React.createElement('button', {
          type: 'button',
          className: `ssm-btn ${confirm !== null && confirm.kind === 'delete' ? 'ssm-danger-solid' : ''}`,
          disabled: busy !== null || (confirm !== null && confirm.kind === 'delete' && !ack),
          onClick: () => { if (confirm !== null) void runBatches(confirm.kind, confirm.ids) },
        }, busy === null ? translate('confirm') : translate(busy)))

      const emptyText = query.trim() !== ''
        ? translate('emptySearch')
        : tab === 'archived' ? translate('emptyArchived') : translate('emptyAll')

      const agentToolsPanel = React.createElement('div', { className: 'ssm-toolsPanel' },
        React.createElement('div', { className: 'ssm-sectionLabel' }, translate('agentToolsTitle')),
        React.createElement('div', { className: 'ssm-agentToolsHint' }, translate('agentToolsHint')),
        agentTools === null
          ? React.createElement('div', { className: 'ssm-loading' }, React.createElement('span', { className: 'ssm-spinner', role: 'status', 'aria-label': translate('agentToolsLoading') }))
          : agentTools.available === false
            ? React.createElement('div', { className: 'ssm-toolsUnavailable' },
              React.createElement('div', { className: 'ssm-hint' }, translate('agentToolsUnavailable', { reason: agentTools.reason ?? '' })),
              React.createElement('button', { type: 'button', className: 'ssm-btn', onClick: () => setAgentToolsReload((value) => value + 1) }, translate('agentToolRetry')))
            : React.createElement('div', { className: 'ssm-toggles' },
              agentTools.tools.map((tool) => React.createElement('label', {
                key: tool.id,
                className: 'ssm-toggleRow',
              },
              React.createElement('input', {
                type: 'checkbox',
                checked: tool.enabled === true,
                disabled: agentToolBusy !== null || tool.available === false,
                onChange: (event) => void toggleAgentTool(tool, event.target.checked),
              }),
              React.createElement('span', { className: 'ssm-toggleText' },
                React.createElement('span', { className: 'ssm-toggleTitle' }, translate(tool.id === 'session-delete' ? 'agentToolDelete' : 'agentToolMessages')),
                React.createElement('span', { className: 'ssm-toggleDetail' }, translate(tool.id === 'session-delete' ? 'agentToolDeleteDetail' : 'agentToolMessagesDetail')),
                tool.available === false && tool.reason !== undefined
                  ? React.createElement('span', { className: 'ssm-error' }, tool.reason)
                  : null),
              React.createElement('span', { className: `ssm-toggleState${tool.enabled ? ' on' : ''}` },
                translate(tool.enabled ? 'agentToolOn' : 'agentToolOff'))))))

      return React.createElement('div', { className: 'ssm-root' },
        React.createElement('div', { className: 'ssm-head' },
          React.createElement('div', null,
            React.createElement('div', { className: 'ssm-title' }, translate('title')),
            React.createElement('div', { className: 'ssm-sub' }, translate(tab === 'tools' ? 'subtitleTools' : 'subtitle'))))
        , React.createElement('div', { className: 'ssm-tabs', role: 'tablist' },
          [['all', 'tabAll'], ['archived', 'tabArchived'], ['tools', 'tabTools']].map(([key, label]) =>
            React.createElement('button', {
              key,
              type: 'button',
              role: 'tab',
              id: 'ssm-tab-' + key,
              'aria-selected': tab === key,
              'aria-controls': 'ssm-tabpanel',
              tabIndex: tab === key ? 0 : -1,
              ref: node => { tabRefs.current[key] = node },
              className: `ssm-tab${tab === key ? ' on' : ''}`,
              onClick: () => selectTab(key, false),
              onKeyDown: event => onTabKeyDown(event, key),
            }, translate(label))))
        , tab === 'tools' ? null : React.createElement('div', { className: 'ssm-toolbar' },
          React.createElement('div', { className: 'ssm-view' },
            React.createElement('button', { type: 'button', 'aria-pressed': view === 'workspace', className: view === 'workspace' ? 'on' : '', onClick: () => setView('workspace') }, translate('viewWorkspace')),
            React.createElement('button', { type: 'button', 'aria-pressed': view === 'flat', className: view === 'flat' ? 'on' : '', onClick: () => setView('flat') }, translate('viewFlat')))
          , React.createElement('input', {
            className: 'ssm-search',
            placeholder: translate('searchPlaceholder'),
            value: query,
            onChange: (event) => setQuery(event.target.value),
            'aria-label': translate('searchPlaceholder'),
          })
          , React.createElement('span', { className: 'ssm-count' }, translate('groupCount', { n: visible.length })))
        , tab === 'tools' ? null : React.createElement('div', { className: 'ssm-toolbar' },
          React.createElement('label', { className: 'ssm-selectAll' },
            React.createElement('input', { type: 'checkbox', checked: allSelected, onChange: toggleSelectAll }),
            translate('selectAll')),
          React.createElement('span', { className: 'ssm-count' }, translate('selectedCount', { n: selected.size })),
          tab === 'archived'
            ? React.createElement('button', { type: 'button', className: 'ssm-btn', disabled: selected.size === 0 || busy !== null, onClick: (event) => openConfirm('unarchive', event) }, busy === 'unarchiving' ? translate('unarchiving') : translate('unarchive'))
            : React.createElement('button', { type: 'button', className: 'ssm-btn', disabled: selected.size === 0 || busy !== null, onClick: (event) => openConfirm('archive', event) }, busy === 'archiving' ? translate('archiving') : translate('archive')),
          React.createElement('button', {
            type: 'button',
            className: 'ssm-btn ssm-danger',
            disabled: selected.size === 0 || busy !== null,
            onClick: (event) => openConfirm('delete', event),
          }, busy === 'deleting' ? translate('deleting') : translate('delete')))

        , React.createElement('div', {
          className: 'ssm-tabpanel',
          role: 'tabpanel',
          id: 'ssm-tabpanel',
          'aria-labelledby': 'ssm-tab-' + tab,
        },
        notice !== null ? React.createElement('div', { className: 'ssm-notice' }, notice) : null
        , error !== null
          ? React.createElement('div', { className: 'ssm-toolbar' },
            React.createElement('span', { className: 'ssm-error' }, error),
            React.createElement('button', { type: 'button', className: 'ssm-btn', onClick: () => void reload() }, translate('retry')))
          : null
        , tab === 'tools'
          ? agentToolsPanel
          : phase === 'loading' && rows.length === 0
            ? React.createElement('div', { className: 'ssm-skeleton', role: 'status', 'aria-label': translate('loading') },
              [0, 1, 2, 3].map((index) => React.createElement('div', { key: index, className: 'ssm-skeletonRow' },
                React.createElement('span', { className: 'ssm-skeletonBar', style: { width: 16, height: 16, flex: 'none' } }),
                React.createElement('span', { className: 'ssm-skeletonBar w2' }),
                React.createElement('span', { className: 'ssm-skeletonBar w3' }))))
            : arranged.every((group) => group.entries.length === 0)
              ? React.createElement('div', { className: 'ssm-empty' }, emptyText)
              : React.createElement('div', { className: 'ssm-list', onMouseDown: (event) => { if (event.button === 0 && event.target === event.currentTarget) setSelected(new Set()) } },
              arranged.map((group) => React.createElement('div', { key: group.key },
                group.title !== null && view === 'workspace'
                  ? React.createElement('div', { className: 'ssm-group' },
                    React.createElement('span', { className: 'ssm-groupTitle', title: group.key }, group.title),
                    React.createElement('span', { className: 'ssm-groupCount' }, translate('groupCount', { n: group.rows.length })))
                  : null
                , group.entries.filter((entry) => !treeIndex.hidden(entry)).map(({ row, depth }) => {
                  const summary = summaryOf(row.id)
                  const rawTitle = row.title ?? summary?.title ?? summary?.displayTitle ?? row.displayTitle ?? row.id
                  const title = typeof rawTitle === 'string' || typeof rawTitle === 'number' ? String(rawTitle) : String(row.id)
                  const running = summary?.running ?? row.running
                  const isCurrent = normId(row.id) === currentId
                  const isSelected = selected.has(row.id)
                  const isOpen = expanded.has(row.id)
                  const hasChildren = treeIndex.parentIds.has(normId(row.id))
                  const treeOpen = !treeCollapsed.has(normId(row.id))
                  const titleOpen = titleExpanded.has(row.id)
                  const time = summary?.updatedAt ?? row.createdAt
                  return React.createElement('div', { key: row.id },
                    React.createElement('div', {
                      className: `ssm-row${isSelected ? ' on' : ''}`,
                      style: { paddingLeft: 8 + depth * 16 },
                      onClick: (event) => {
                        if (event.target.closest('button,input,label,a') !== null) return
                        toggleTitle(row)
                      },
                    },
                    React.createElement('span', { className: 'ssm-treeSlot' },
                      hasChildren
                        ? React.createElement('button', {
                          type: 'button',
                          className: 'ssm-treeBtn',
                          title: translate(treeOpen ? 'treeToggleCollapse' : 'treeToggle'),
                          'aria-label': translate(treeOpen ? 'treeToggleCollapse' : 'treeToggle'),
                          'aria-expanded': treeOpen,
                          onClick: () => toggleTree(row),
                        }, React.createElement('span', { className: `ssm-treeChevron${treeOpen ? ' open' : ''}` },
                          React.createElement(TreeChevron)))
                        : null),
                    React.createElement('span', { className: 'ssm-check' },
                      isCurrent
                        ? React.createElement('span', { className: 'ssm-badge current' }, translate('current'))
                        : React.createElement('input', {
                          type: 'checkbox',
                          checked: isSelected,
                          'aria-label': title,
                          onChange: (event) => toggleRow(row, event.target.checked),
                        })),
                    depth > 0 ? React.createElement('span', { className: 'ssm-badge sub' }, translate('subagent')) : null,
                    row.archived ? React.createElement('span', { className: 'ssm-badge' }, translate('tabArchived')) : null,
                    React.createElement('span', {
                      className: 'ssm-titleCell',
                      role: 'button',
                      tabIndex: 0,
                      'aria-expanded': titleOpen,
                      onKeyDown: (event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return
                        event.preventDefault()
                        event.stopPropagation()
                        toggleTitle(row)
                      },
                    },
                      React.createElement('span', { className: 'ssm-titleText' },
                        React.createElement('span', { className: `ssm-rowTitle${titleOpen ? ' expanded' : ''}`, title: title }, title),
                        React.createElement('span', { className: 'ssm-rowSub', title: row.id }, row.id))),
                    React.createElement('span', { className: 'ssm-time', title: absoluteTime(time) }, timeLabel(time)),
                    React.createElement('span', { className: 'ssm-time ssm-size' }, formatBytes(row.sizeBytes ?? 0)),
                    React.createElement('button', {
                      type: 'button', className: 'ssm-iconBtn', title: translate('copySessionFile'), 'aria-label': translate('copySessionFile'),
                      onClick: async () => {
                        try {
                          let path
                          try {
                            path = (await api('session-file-path', { sessionId: row.id })).path
                          } catch (reason) {
                            // Hosts before 0.2.0 know only `open-folder`; the route
                            // returns the record directory, so append the v4 log name.
                            if (!reason || reason.code !== 'not-found') throw reason
                            const dir = (await api('open-folder', { sessionId: row.id })).path
                            const sep = dir.endsWith('/') || dir.endsWith('\\') ? '' : dir.includes('\\') ? '\\' : '/'
                            path = `${dir}${sep}session.v4.jsonl.zstd`
                          }
                          await copyText(path)
                          emitToast(translate('copyPathToast', { path }))
                        } catch (reason) {
                          emitToast(translate('copyPathFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
                        }
                      },
                    }, React.createElement(CopyIcon, { size: 14 })),
                    React.createElement('button', {
                      type: 'button', className: 'ssm-iconBtn', title: translate('details'), 'aria-label': translate('details'), 'aria-expanded': isOpen,
                      onClick: () => void openDetails(row),
                    }, React.createElement('span', { className: `ssm-chevron${isOpen ? ' open' : ''}` },
                      ChevronIcon !== undefined ? React.createElement(ChevronIcon, { size: 12 }) : React.createElement(FallbackIcon, { path: ICON_CHEVRON, size: 12, filled: false })))
                    )
                    , isOpen
                      ? React.createElement(DetailsPanel, {
                        details: details.get(row.id) ?? null,
                        loading: detailState.get(row.id) === 'loading',
                        error: typeof detailState.get(row.id) === 'string' && detailState.get(row.id) !== 'loading' ? detailState.get(row.id) : undefined,
                        onDeleteFiles: (paths) => deleteFilesOf(row, paths),
                        onOpenFolder: async () => {
                          try {
                            await openFolder(row.id)
                          } catch (reason) {
                            setNotice(`${translate('openFolderFailed')}: ${reason instanceof Error ? reason.message : String(reason)}`)
                          }
                        },
                      })
                      : null)
                })
              )
            )))
        , React.createElement(Dialog, {
          open: confirm !== null,
          returnFocus: confirm === null ? null : confirm.trigger,
          fallbackFocus: () => tabRefs.current[tab] ?? (typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById('ssm-tab-' + tab) : null),
          title: confirm === null
            ? ''
            : translate(confirm.kind === 'delete' ? 'deleteConfirmTitle' : confirm.kind === 'archive' ? 'archiveConfirmTitle' : 'unarchiveConfirmTitle'),
          onClose: () => { if (busy === null) { setConfirm(null); setAck(false) } },
          footer: confirmFooter,
        }, confirm === null ? null : React.createElement(React.Fragment, null,
          React.createElement('div', { className: 'ssm-dialogBody' },
            translate(confirm.kind === 'delete' ? 'deleteConfirmBody' : confirm.kind === 'archive' ? 'archiveConfirmBody' : 'unarchiveConfirmBody', { n: confirm.ids.length }),
            confirm.kind === 'delete' && runningSelected > 0
              ? React.createElement('div', { className: 'ssm-hint', style: { marginTop: 6 } }, translate('deleteConfirmRunning', { n: runningSelected }))
              : null),
          confirm.kind === 'delete'
            ? React.createElement('label', { className: 'ssm-ack', style: { marginTop: 8 } },
              React.createElement('input', {
                type: 'checkbox', checked: ack, disabled: busy !== null,
                onChange: (event) => setAck(event.target.checked),
              }), translate('ackDelete'))
            : null)
        )
      )
    }

    // --- apply ---------------------------------------------------------------------
    /**
     * Register dictionaries and the Settings section.
     * @param ctx - client plugin context.
     * @returns nothing.
     */
    function apply(ctx) {
      try {
        localeService = typeof ctx.get === 'function' ? ctx.get('locale') : null
      } catch {
        localeService = null
      }
      if (localeService === null || localeService === undefined) {
        try {
          ctx.inject(['locale'], (sub) => {
            localeService = typeof sub.get === 'function' ? sub.get('locale') : sub.locale
          })
        } catch {
          // No locale service: the built-in dictionaries still render copy.
        }
      }
      if (localeService !== null && localeService !== undefined && typeof localeService.register === 'function') {
        try {
          ctx.effect(() => localeService.register(NS, { zh, en }))
        } catch {
          // Namespace already registered by an earlier apply: keep the copy.
        }
      }
      ctx.slots.inject(SLOT, () => ctx.slots.register({
        name: SLOT,
        id: 'session-manager',
        order: 200,
        label: () => translate('nav'),
        locale: NS,
      }, Section))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'session-manager',
        order: 200,
      }, SessionManagerIcon))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'session-manager-toast',
        order: 110,
      }, ToastHost))
    }

    return { apply, inject: ['slots'], __test: { Dialog } }
    })()

    // ── merged delete client plugin ──
    const __mergedDeleteClient = (() => {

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
    const TRASH_PATH = 'M14.4782 4.84067L14.2138 10.1152C14.1102 12.1872 14.067 13.0115 13.3866 13.9607C13.1044 14.3546 12.7498 14.6912 12.3424 14.9535C11.8239 15.2872 11.2415 15.4316 10.5585 15.4998C9.88727 15.5668 9.04946 15.5656 7.99998 15.5656C6.95051 15.5656 6.1127 15.5668 5.44142 15.4998C4.75851 15.4316 4.17602 15.2872 3.65753 14.9535C3.25012 14.6912 2.89559 14.3546 2.61332 13.9607C1.93296 13.0115 1.88979 12.1872 1.78619 10.1152L1.52179 4.84067L2.89006 4.77277L3.15343 10.0463C3.26221 12.2218 3.32452 12.6015 3.72646 13.1624C3.90825 13.4161 4.13686 13.6334 4.39927 13.8023C4.66204 13.9714 5.00263 14.0792 5.57825 14.1367C6.16562 14.1953 6.92298 14.1963 7.99998 14.1963C9.07699 14.1963 9.83434 14.1953 10.4217 14.1367C10.9973 14.0792 11.3379 13.9714 11.6007 13.8023C11.8631 13.6334 12.0917 13.4161 12.2735 13.1624C12.6755 12.6015 12.7378 12.2218 12.8465 10.0463L13.1099 4.77277L14.4782 4.84067ZM5.43011 6.22849H6.7994V11.3909H5.43011V6.22849ZM9.20056 6.22849H10.5699V11.3909H9.20056V6.22849ZM8.53597 0.434431C9.17976 0.434431 9.6522 0.426926 10.0966 0.571258C10.2357 0.616451 10.3717 0.672554 10.502 0.738948C10.9182 0.951107 11.2464 1.29099 11.7015 1.74612L12.4978 2.54136H15.3742V3.91169H0.625732V2.54136H3.50218L4.29845 1.74612C4.75358 1.29099 5.08174 0.951107 5.49801 0.738948C5.62831 0.672554 5.76425 0.616451 5.90334 0.571258C6.34776 0.426926 6.82021 0.434431 7.46399 0.434431H8.53597ZM7.46399 1.80476C6.73208 1.80476 6.51641 1.81187 6.32617 1.87369C6.25545 1.89667 6.18668 1.92533 6.12041 1.95907C5.96398 2.03878 5.82348 2.16253 5.44142 2.54136H10.5585C10.1765 2.16253 10.036 2.03878 9.87955 1.95907C9.81329 1.92533 9.74452 1.89667 9.6738 1.87369C9.48356 1.81187 9.26789 1.80476 8.53597 1.80476H7.46399Z'

    function pickTrash() {
      if (primitives === null) return undefined
      return primitives.IconTrashOutlineRegular ?? primitives.IconTrashOutline ?? primitives.IconTrashOutlineMedium
    }
    const TrashIcon = pickTrash()

    function TrashFallback({ size = 16 }) {
      return React.createElement('svg', {
        width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false',
        style: { flex: 'none', display: 'inline-block' },
      }, React.createElement('path', { d: TRASH_PATH, fill: 'currentColor' }))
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
.sdel-overlay{position:fixed;inset:0;z-index:1400;background:rgba(15,17,21,.42);display:flex;align-items:center;justify-content:center;padding:16px}
.sdel-dialog{box-sizing:border-box;width:min(92vw,520px);max-height:min(86vh,680px);overflow:auto;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);border-radius:12px;box-shadow:0 18px 48px rgba(15,17,21,.28);padding:16px 18px;display:flex;flex-direction:column;gap:10px}
.sdel-title{font-size:14px;font-weight:500;line-height:20px}
.sdel-meta{display:flex;flex-direction:column;gap:2px;font-size:13px;line-height:19px;color:var(--dsw-alias-label-primary,#0f1115)}
.sdel-metaLabel{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#61666b)}
.sdel-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);word-break:break-all}
.sdel-desc{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#61666b)}
.sdel-warn{font-size:13px;line-height:19px;color:var(--dsw-alias-state-warn-primary,#c99a06);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#c99a06) 10%,transparent);border-radius:8px;padding:8px 10px}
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
    })()
