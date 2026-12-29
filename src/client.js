/* global window, document, fetch, navigator */
/**
 * dsh-message-ops 客户端 —— **生成文件，勿直接编辑**。
 *
 * 源片段：src/client/*.js（按文件名排序，拼接进同一个 factory 闭包）。
 * 重新生成：npm run build:client（prepack 自动执行）。
 *
 * 结构：会话头部按钮 + 操作面板 + 用户消息动作行（回撤 / 编辑）+ 恢复贴条；
 * 日志 append-only，回撤靠 surface replace 遮蔽、恢复靠重放。
 */
window.__ModuleLoader__.load({
  id: '@240xu/dsh-message-ops',
  factory: require => {
    // ══ 00-core · 常量 / 小工具 / 消息读缓存 ══
    const React = require('react')
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const SLOT = 'conversation.session.header.actions'
    const ROW_ID = 'message-ops'
    const OVERLAY_SLOT = 'shell.overlay'
    const INPUT_DOCK_SLOT = 'conversation.input.dock'
    const INPUT_DOCK_ID = 'message-ops-revert-dock'
    const DIALOG_ID = 'message-ops-dialog'
    const EVENT = 'dsh-message-ops:open'
    /**
     * 本次**模块求值**的身份（0.48.2）。
     *
     * 宿主 HMR（`dsh-client-hmr` 的 rebuilt → fiber 重建）会重新执行本 bundle，
     * 得到一份全新的模块闭包，再对新的 ctx 调一次 `apply`。`window` 上的安装标记
     * 因此不能是「一次性布尔」：那会让新模块误以为注入器已装好而直接返回 ——
     * 新模块的 `__refreshSurface` / `__peekRowsCache` 永远是 null，而旧闭包的
     * 监听器还活着、继续用旧模块的 `__currentSessionId`（切会话后就是旧 sid）。
     * 带 token 的安装记录才能区分「同一模块重复 apply」（幂等）与「新模块 HMR」
     * （先 dispose 旧监听再装新的），见 `installUserRevertInjector`。
     */
    const MODULE_TOKEN = {}
    /**
     * 宿主 CSS-module hash（**单点**，审计 §3.1）。
     *
     * ⚠️ 这是本插件跨版本最脆的一处依赖：这些类名是宿主 CSS module 编译产物，
     * **每个版本都可能变**（README 事故：0.9.0 写死 `Sixlwa_*` 前缀 → 宿主换成
     * `EvIC1a_*` → 锚点集为空 → 按钮拿不到 seq → 点击必失败；`_flowItem` 当兜底
     * → 把官方 turn-tail 当用户消息挂回滚按钮）。现在写法已修正为
     * 「**稳定属性 `data-chat-flow-kind` 优先 + hash-immune 后缀 `_userRow` 兜底**」，
     * 全 hash 只在宿主确实提供、且无法用稳定属性表达的地方用。
     *
     * 新增候选**只加这里**，不许在各调用点各写一份 —— 否则宿主一升级，
     * 4 处漏 1 处 = 「一半按钮挂得上、一半挂不上」。
     * 只收录**真有消费点**的 hash：`Sixlwa_userStack`/`EvIC1a_flowItem`/`TS9iAW_*`
     * 在本文件没有任何全 hash 消费（前两者靠 `_userStack`/`_flowItem` 后缀与稳定属性，
     * 后者宿主换过一轮、我们根本没碰 TurnTailNodeView），收进来就是新的死配置。
     */
    const HOST_CLS = {
      actions: 'xzv4MW_actions', // MessageIconActions.module.css（官方用户消息动作行）
      userRow: 'Sixlwa_userRow', // MessageItem.module.css（用户消息容器）
      /**
       * 动作行的 **hash-agnostic 形状**（兜底用，不是新的 hash 快照）。
       *
       * CSS module 产出的类名恒为 `<6 位 hash>_actions`：`xzv4MW_actions`（0.2.3 web）、
       * `1KfHza_actions`（0.2.2-rc.5 Desktop，issue #10 实测）都是这个形状。
       * 字符集含 `-`：宿主 0.2.3 里其它模块的 hash 实测有 `hHd-Xa_*` / `l_V-RG_*`
       * 这种带连字符的写法（ui-sidebar / ui-chat 的 CSS module），所以只排除 `_`
       * （`_group_actions` 这类「下划线开头的子串类名」正是要避免的误命中）。
       * 宿主换版本后 `actions` 失配时，靠形状在本条消息块内兜底；否则只能退回
       * `mopsUserActionsRow` —— 按钮挂得上，但不跟随官方 hover 显隐。
       *
       * 只按**整段 class token** 比对：`_group_actions` / `n_file_actions` /
       * `my-group_actions` 这类包含 `_actions` 子串的类名不会误命中。
       */
      actionsShape: /^[A-Za-z0-9-]{6}_actions$/,
      /**
       * 动作行的**宿主自有判据**（0.54.0）：0.2.3 里 `*_actions` 形状不再唯一 ——
       * 实测同一 bundle 内还有 `TS9iAW_actions`（TurnTailNodeView 动作行）与
       * `hWmORq_actions`（AssistantMarkdown 代码块动作行）。当宿主换 hash 时，形状兜底
       * 可能把按钮挂进**助手侧**动作行或代码块动作行。
       *
       * `MessageIconActions`（官方用户消息动作行）独有 `data-clock="start|end"`，
       * 所以形状兜底再要求这个属性；老宿主（0.2.2-rc.5）没有它，则退回纯形状匹配
       * （现状行为，不因这条加固而丢失旧宿主支持）。
       */
      actionsClockAttr: 'data-clock',
      /**
       * 用户行（`MessageItem` 容器）的 **hash-agnostic 形状**，只服务「整棵子树
       * 都没有 `data-chat-node-key`」的极老宿主兜底（0.1.x）。当前宿主的锚点判据是
       * `data-chat-flow-kind="user"|"steering"` + 最近的 `data-chat-node-key`，
       * 不依赖这个形状；这里只把裸子串 `[class*="_userRow"]` 收紧成整段 token，
       * 避免 `foo_userRowBar` 这类类名被误当成用户行。
       */
      userRowShape: /^[A-Za-z0-9-]{6}_userRow$/,
    }
    /** 元素是否**形状上**是宿主动作行（见 `HOST_CLS.actionsShape`）。 */
    const isHostActionsRow = el => {
      if (!el || el.nodeType !== 1) return false
      const cls = (el.getAttribute && el.getAttribute('class')) || ''
      return String(cls).split(/\s+/).some(c => HOST_CLS.actionsShape.test(c))
    }
    /**
     * 形状兜底是否可信（0.54.0）：0.2.3 有多条 `*_actions`，只有用户消息动作行带
     * `data-clock`。宿主**整体**都不带该属性时（0.2.2-rc.5）退回纯形状匹配，
     * 避免把旧宿主直接判死；带该属性则必须命中，否则不认。
     */
    const hostActionsClockSeen = root =>
      !!(root && root.querySelector && root.querySelector('[' + HOST_CLS.actionsClockAttr + ']'))
    const isCredibleActionsRow = (el, root) => {
      if (!isHostActionsRow(el)) return false
      if (!hostActionsClockSeen(root)) return true
      return !!(el.getAttribute && el.getAttribute(HOST_CLS.actionsClockAttr) !== null)
    }
    /** 元素是否**形状上**是宿主用户行（见 `HOST_CLS.userRowShape`）。 */
    const isHostUserRow = el => {
      if (!el || el.nodeType !== 1) return false
      const cls = (el.getAttribute && el.getAttribute('class')) || ''
      return String(cls).split(/\s+/).some(c => HOST_CLS.userRowShape.test(c))
    }
    /**
     * `root` 内全部候选动作行：精确 hash 命中项**排在前**（保持精确优先），
     * 其后才是形状匹配的兜底项。宿主有多个 `*_actions` 类（用户动作行 / 其它行），
     * 调用方仍需用 `closest(user 块)` 收窄，见 `actionsRowsIn` 的消费点。
     */
    const actionsRowsIn = root => {
      const out = []
      const exact = root.querySelectorAll('[class*="' + HOST_CLS.actions + '"]')
      for (const el of exact) out.push(el)
      for (const el of root.querySelectorAll('[class*="_actions"]')) {
        if (out.indexOf(el) === -1 && isCredibleActionsRow(el, root)) out.push(el)
      }
      return out
    }
    // 0.5.2（P2）：回滚/恢复成功后广播 → RevertDock 重拉标记（否则 dock 只在切会话时刷新）
    const CHANGED_EVENT = 'dsh-message-ops:changed'
    // 0.33.3：会话切换广播（dock 渲染时发现 sessionId 变化 → 面板据此关闭，
    // 避免界面上已是新会话、面板还在对旧会话执行 revert/delete）。
    const SESSION_EVENT = 'dsh-message-ops:session-changed'
    // 0.9.7（P0-2 读合并）：一次写操作会同时触发「写后立即一次刷新」+
    // RevertDock 的 CHANGED 重拉 + openSession 后 MO 调度的 scan（5~6 次 GET）。
    // 同一会话在此窗口内的请求共享同一个 promise。
    // 0.25.0（手感）：尾随兜底刷新由 __refreshSurface 的 300ms 防抖承担，且它拉取前
    // 会先 invalidateMessagesMemo() 强制走真网络 —— 所以本窗口值不再与刷新时机挂钩。
    const MSG_COALESCE_MS = 1000
    // 0.39.3：读路径统一超时口径（原来只有写路径走 fetchWithTimeout，后端挂起时
    // 列表/搜索/详情/回收站会永久 loading）。测试可调小（client-cov 审计 P3-3）。
    var __readTimeoutMs = 15000
    var setReadTimeoutForTests = ms => {
      __readTimeoutMs = Number.isSafeInteger(ms) && ms > 0 ? ms : 15000
    }
    var __messagesMemo = { url: null, at: 0, p: null, settled: false }
    /** 读合并失效代际：显式 invalidate 之后的新读取不得并入失效前的在途读取。 */
    var __messagesMemoGen = 0
    var invalidateMessagesMemo = () => {
      __messagesMemoGen += 1
      __messagesMemo = { url: null, at: 0, p: null, settled: false }
    }

    /**
     * 统一读 `/api/message-ops/*` 响应体（审计 §2.4 单点）。
     *
     * 改前有**三套**写法：`res.json().catch(() => null)`（6 处）、
     * `.catch(() => ({}))`（2 处）、`try { ... } catch {}`（2 处）。其中
     * `catch(() => null)` 把「服务端返回非 JSON 的 500 页面」与「返回了 JSON 但
     * `ok:false`」压成同一个 `null` → 真正的 `data.error` 丢了 → 写操作
     * （revert / restore）的用户可见文案坍缩成 `HTTP 500`，看不到「会话正在运行」
     * 这类真原因。
     *
     * 本函数**只负责读**：恒返回对象（解析失败 / 空 body = `{}`），**绝不抛、绝不
     * null** —— 调用方才能统一按 `data.error || 'HTTP ' + status` 拼文案。
     * 成功判定统一走 `ok`（HTTP 2xx **且** 业务 `data.ok === true`，服务端所有
     * 路由成功都回 `{ ok: true, ... }`）。
     *
     * ⚠️ 它**不**替代 fetch、不判 409、不碰 AbortController —— `setTarget(running:true)`
     * 这类组件语义分支仍留在各调用点（审计 §6.1：万能 `fetchOpsJson` 不值得抽）。
     *
     * @returns {Promise<{ok: boolean, status: number, data: object}>}
     */
    var readOpsJson = async res => {
      let data = null
      try {
        data = await res.json()
      } catch {
        /* 非 JSON 响应（网关 HTML 500 页 / 空 body）：按空对象处理，别丢 round-trip */
      }
      if (!data || typeof data !== 'object') data = {}
      return { ok: res.ok === true && data.ok === true, status: Number(res.status) || 0, data }
    }

    /**
     * 把任意 catch 值转成用户可读文案（审计 §3.4 单点：原先同一表达式写 13 遍）。
     *
     * @param reason - catch 到的任意值（Error / string / undefined）
     * @param prefix - 前置文案（通常是 `t('errorPrefix')` / `t('panel.loadFail')`）
     */
    var errText = (reason, prefix) => String(prefix || '') + (reason && reason.message ? reason.message : String(reason))

    /** 统一失败出口：服务端文案优先，退 `HTTP <status>`（`status` 为 0 时退 `?`）。 */
    // 0.38.0：必须把 HTTP 状态挂在错误对象上 —— 调用方（dock 的 409/404 分支）
    // 靠 `reason.status` 判别「标记已失效 / 会话已不存在」。旧实现只留 message，
    // 于是 0.36.2 的「404 摘行并隐藏」永远走不到（实测：dock 留着一个点了就报错的死行）。
    var opsError = (status, data) => {
      const err = new Error((data && data.error) || 'HTTP ' + (status || '?'))
      if (Number.isFinite(status)) err.status = status
      if (data && typeof data === 'object') err.data = data
      return err
    }
    const SYNTHETIC_TURN_STYLE_ID = 'dsh-message-ops-synthetic-turn-hide'
    // 0.32.2：turn 号每个会话都从 1 起，旧的全局规则没有会话维度 —— 切会话后
    // 在新会话首次取数前，旧规则会把 B 的同号 turn-process 行误藏。sid 变化即
    // 丢弃旧规则，再由调用方按新会话数据重算。
    let syntheticStyleSid = null
    const syncSyntheticTurnStyle = (messages, sid) => {
      if (typeof document === 'undefined' || !document.head) return
      const key = String(sid || '')
      if (key !== syntheticStyleSid) {
        syntheticStyleSid = key
        const stale = document.getElementById(SYNTHETIC_TURN_STYLE_ID)
        if (stale) stale.remove()
      }
      const turns = new Set()
      for (const m of messages || []) {
        if (m && m.syntheticTurn === true && Number.isSafeInteger(m.turn)) turns.add(m.turn)
      }
      let tag = document.getElementById(SYNTHETIC_TURN_STYLE_ID)
      if (turns.size === 0) {
        if (tag) tag.remove()
        return
      }
      if (!tag) {
        tag = document.createElement('style')
        tag.id = SYNTHETIC_TURN_STYLE_ID
        document.head.appendChild(tag)
      }
      tag.textContent = Array.from(turns)
        .map(turn => '[data-chat-flow-kind="turn-process"][data-chat-turn="' + turn + '"]{display:none!important}')
        .join('\n')
    }
    /**
     * 0.25.0（手感）面板全文取数层：缓存 + 尾随防抖 + 单飞。
     *
     * 改前：面板 `pick` 每选中一条就直连一次 `GET /api/message-ops/text`，
     * 无缓存、无防抖 —— 用 ↑/↓ 连续划过列表时按条发请求（服务端每条都要
     * 解析一次会话日志），而用户真正停下来看的只有最后那一条；回看同一
     * seq 也照样重打一遍。
     * 改后：① 命中过的 `sid|seq` 零请求；② 150ms 尾随防抖，快速划过时只发
     * 停下来的那一条；③ 同 key 在途请求共享同一个 promise（不重复发）。
     *
     * 失效：`emitChanged()`（任何写操作后全文都可能变）清空整张表；缓存键
     * 带 sessionId，切会话天然隔离。**只缓存成功拿到的非空全文** —— 失败
     * 不缓存，否则一次网络抖动会把详情永久钉在 snippet 上（MED-5 红线：
     * snippet 不许冒充原文，失败时由调用方回退并保持「这不是全文」的语义）。
     *
     * 0.46.0（client-cov P3-1）：返回值除「全文 / null（真失败）」外，多了两个
     * **非失败终态哨兵**：被 `clearPanelTextCache()` 作废（写操作后原文可能已变）
     * 与读请求超时。旧实现把作废也收成 `null`，于是「一次请求都没发」的详情区
     * 会误报「原文读取失败」。用哨兵而不是 `AbortError` 的原因：超时本身就是
     * `AbortError`，取消若也用同一个错误名就无法再区分（超时文案必须保留）。
     */
    const PANEL_TEXT_DEBOUNCE_MS = 150
    const PANEL_TEXT_CANCELLED = Object.freeze({ cancelled: true })
    const PANEL_TEXT_TIMEOUT = Object.freeze({ timeout: true })
    /**
     * 客户端缓存上限（0.70.1）。
     *
     * 用户问「内存占用实际有多少」时审计出来的一处**无界增长**：这两个 Map 原先只
     * 增不减 —— 一页里翻过多少个会话，行缓存就留多少个；读过多少条全文，全文缓存就
     * 留多少条（6000 行会话 ≈ 0.7MB 行数据 + 每条全文若干 KB）。上限按「够用就好」
     * 取：只保留最近 8 个会话的行缓存、最近 400 条全文（超出按插入序淘汰最旧）。
     */
    const PANEL_MESSAGES_CACHE_MAX = 8
    const PANEL_TEXT_CACHE_MAX = 400
    /** per-session 删除/文本代际 Map 上限（0.80.14）：LRU 淘汰最旧会话，防止无界增长。 */
    const PANEL_SID_GEN_MAX = 256
    /** 同 key 最新读取序号 Map 上限。 */
    const PANEL_MESSAGES_LATEST_REQ_MAX = 64
    /**
     * 0.80.10：条数上限之外再按估算字节封顶（行表每行文本可达 MB 级，仅 8 条
     * 仍可能常驻几十 MB）。估算口径与 server 派生缓存一致：字符串按 UTF-16
     * 上限 2 字节/字符 + 固定开销，只做一次长度/行数扫描，不序列化。
     */
    const PANEL_TEXT_CACHE_MAX_BYTES = 48 * 1024 * 1024
    const PANEL_MESSAGES_CACHE_MAX_BYTES = 96 * 1024 * 1024
    const PANEL_TEXT_ENTRY_OVERHEAD_BYTES = 64
    const PANEL_MESSAGES_ENTRY_OVERHEAD_BYTES = 256
    const PANEL_MESSAGE_ROW_OVERHEAD_BYTES = 128
    /** 可注入预算（仅测试钩子改；生产固定用上面的默认值）。 */
    let __panelTextBudgetBytes = PANEL_TEXT_CACHE_MAX_BYTES
    let __panelMessagesBudgetBytes = PANEL_MESSAGES_CACHE_MAX_BYTES
    /** 写入并维持上限（Map 的插入序即使用序；命中时不重排，简单足够）。 */
    const capMap = (map, max) => {
      while (map.size > max) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        map.delete(oldest)
      }
    }
    /** 文本缓存条目估算字节（长度 O(1)）。 */
    const estimatePanelTextBytes = text =>
      typeof text === 'string' ? text.length * 2 + PANEL_TEXT_ENTRY_OVERHEAD_BYTES : 0
    /** 通用浅层值估算（仅用于 stage / turnEndSeq 等小对象字段，不序列化、限深度）。 */
    const estimatePanelValueBytes = (value, depth) => {
      if (typeof value === 'string') return 16 + value.length * 2
      if (typeof value === 'number' || typeof value === 'boolean') return 8
      if (!value || typeof value !== 'object' || depth <= 0) return 0
      if (Array.isArray(value)) {
        let bytes = 24
        for (let i = 0; i < value.length; i += 1) {
          const item = value[i]
          bytes += 8 + (item && typeof item === 'object' ? estimatePanelValueBytes(item, depth - 1) : estimatePanelValueBytes(item, depth))
        }
        return bytes
      }
      let bytes = 24
      const keys = Object.keys(value)
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]
        bytes += 16 + key.length * 2
        bytes += estimatePanelValueBytes(value[key], depth - 1)
      }
      return bytes
    }
    /** 单行行表估算字节：行壳 + 文本字段长度（不做 JSON 序列化）。 */
    const estimatePanelRowBytes = row => {
      if (!row || typeof row !== 'object') return PANEL_MESSAGE_ROW_OVERHEAD_BYTES
      let bytes = PANEL_MESSAGE_ROW_OVERHEAD_BYTES
      for (const key of ['type', 'role', 'id', 'snippet', 'fullText', 'sourceKind']) {
        const value = row[key]
        if (typeof value === 'string') bytes += 16 + value.length * 2
      }
      if (row.range) bytes += 64 + estimatePanelValueBytes(row.range, 1)
      if (Array.isArray(row.pendingTurns)) {
        bytes += 48 * row.pendingTurns.length
        for (const turn of row.pendingTurns) {
          if (turn && typeof turn === 'object') {
            if (typeof turn.preview === 'string') bytes += 16 + turn.preview.length * 2
            if (typeof turn.label === 'string') bytes += 16 + turn.label.length * 2
          }
        }
      }
      return bytes
    }
    /** 行表缓存条目估算字节（单趟扫描；缓存条目不可变后只算一次）。 */
    const estimatePanelMessagesEntryBytes = entry => {
      let bytes = PANEL_MESSAGES_ENTRY_OVERHEAD_BYTES
      const rows = entry && Array.isArray(entry.rows) ? entry.rows : []
      for (let i = 0; i < rows.length; i++) bytes += estimatePanelRowBytes(rows[i])
      if (entry && typeof entry === 'object') {
        // 缓存条目还常驻 turnEndSeq（随轮数线性）与 stage 摘要；不计入会让
        // 字节预算漏算这两块可增长数据。
        bytes += estimatePanelValueBytes(entry.turnEndSeq, 2)
        bytes += estimatePanelValueBytes(entry.stage, 2)
        if (typeof entry.partialReason === 'string') bytes += 16 + entry.partialReason.length * 2
      }
      return bytes
    }
    var __panelTextCache = new Map()
    /** 全局读取代际：整表作废时递增，晚到 /text 响应比对后丢弃。 */
    var __panelTextGlobalGen = 0
    /** per-session 读取代际（bare id）：删除/切会话清理时递增。 */
    var __panelTextSidGen = new Map()
    /** 淘汰代际：缺失条目快照带此值，条目被淘汰后旧在途令牌必然失配。 */
    var __panelTextSidGenEvictEpoch = 0
    /** 全局读取代际：切会话时递增，晚到 /messages、/text 响应都据此丢弃。 */
    var __panelReadEpoch = 0
    const panelSidKey = raw => String(raw == null ? '' : raw).replace(/^session-/, '')
    const bumpPanelTextSidGen = bare => {
      const next = (__panelTextSidGen.get(bare) || 0) + 1
      __panelTextSidGen.delete(bare)
      __panelTextSidGen.set(bare, next)
      while (__panelTextSidGen.size > PANEL_SID_GEN_MAX) {
        const oldest = __panelTextSidGen.keys().next().value
        if (oldest === undefined) break
        __panelTextSidGen.delete(oldest)
        __panelTextSidGenEvictEpoch += 1
      }
    }
    /**
     * 读取某会话文本代际快照：有记录返回 `v:<gen>`；缺失返回 `m:<evictEpoch>`。
     * 缺失值带淘汰代际，避免「有记录→删除→被淘汰→回到缺失」被旧令牌误判为未变。
     */
    const panelTextSidGenSnapshot = rawSid => {
      const bare = panelSidKey(rawSid)
      if (!bare) return 'none'
      const gen = __panelTextSidGen.get(bare)
      if (gen !== undefined) return 'v:' + gen
      return 'm:' + __panelTextSidGenEvictEpoch
    }
    /** 文本缓存超字节预算时按 LRU 淘汰最旧条目（pinKey=刚写入的条目永不淘汰）。 */
    const trimPanelTextCache = pinKey => {
      let bytes = 0
      for (const text of __panelTextCache.values()) bytes += estimatePanelTextBytes(text)
      while (bytes > __panelTextBudgetBytes && __panelTextCache.size > 1) {
        let victimKey = null
        let victimText = null
        for (const [key, text] of __panelTextCache) {
          if (key === pinKey) continue
          victimKey = key
          victimText = text
          break
        }
        if (victimKey === null) break
        __panelTextCache.delete(victimKey)
        __panelTextMeta.delete(victimKey)
        bytes -= estimatePanelTextBytes(victimText)
      }
    }
    /**
     * 0.55.0：`/text` 的只读尾窗标记（会话日志过大时，尾窗内的 seq 也能取到全文，
     * 但只保证「这条消息在窗口内」，不保证会话上下文完整）。
     *
     * 刻意与 `__panelTextCache`（只存字符串）分开：改缓存的值为对象会波及
     * 分叉（要求纯文本）、单飞与既有用例；这里只做旁路元数据。
     */
    var __panelTextMeta = new Map()
    /** 取某条全文的尾窗标记（无记录 = 普通会话或还没取过）。key 与正文缓存同格式。 */
    var panelTextMetaOf = (sessionId, seq) => {
      const sid = String(sessionId == null ? '' : sessionId)
      if (!sid || seq == null) return null
      return __panelTextMeta.get(sid + '|' + String(seq)) || null
    }
    /** key → 单飞项（含 promise 与结算函数）；防抖窗口内也登记，取消时按此结算。 */
    var __panelTextInflight = new Map()
    /** 最近一次尚未发出请求的防抖项；被更新的一次选择取代时以 null 收尾。 */
    var __panelTextPending = null
    /** 从单飞表摘掉自己（可能已被 clear 清空，或被同 key 的新请求取代）。 */
    const dropPanelTextEntry = (key, entry) => {
      if (__panelTextInflight.get(key) === entry) __panelTextInflight.delete(key)
    }
    /** 取消所有在途/防抖中的 /text 请求（不碰已有缓存）。 */
    const cancelPanelTextInflight = () => {
      const dropped = Array.from(__panelTextInflight.values())
      __panelTextInflight.clear()
      if (__panelTextPending) {
        clearTimeout(__panelTextPending.timer)
        __panelTextPending = null
      }
      for (const entry of dropped) entry.cancel()
    }
    const clearPanelTextCache = () => {
      __panelTextCache.clear()
      __panelTextMeta.clear()
      __panelTextGlobalGen += 1
      const dropped = Array.from(__panelTextInflight.values())
      __panelTextInflight.clear()
      if (__panelTextPending) {
        clearTimeout(__panelTextPending.timer)
        __panelTextPending = null
      }
      // 写操作作废在途请求：结算为「已取消」而不是 null（null 在调用点代表真失败）。
      for (const entry of dropped) entry.cancel()
    }
    const textKeyMatchesSid = (key, bare) => {
      const text = String(key)
      return text.startsWith(bare + '|') || text.startsWith('session-' + bare + '|')
    }
    /**
     * 会话删除/切会话：递增该会话读取代际、按需清缓存并取消在途/防抖请求。
     * @param {string} rawSid 会话 id（两种拼写都接受）
     * @param {boolean} [clearCache] 是否同时清掉该会话已有缓存（删除=清，切会话=保留）
     */
    const invalidatePanelTextForSession = (rawSid, clearCache = true) => {
      const bare = panelSidKey(rawSid)
      if (!bare) return
      bumpPanelTextSidGen(bare)
      if (clearCache) {
        for (const key of Array.from(__panelTextCache.keys())) {
          if (textKeyMatchesSid(key, bare)) __panelTextCache.delete(key)
        }
        for (const key of Array.from(__panelTextMeta.keys())) {
          if (textKeyMatchesSid(key, bare)) __panelTextMeta.delete(key)
        }
      }
      const dropped = []
      for (const [key, entry] of Array.from(__panelTextInflight.entries())) {
        if (!textKeyMatchesSid(key, bare)) continue
        dropped.push(entry)
        __panelTextInflight.delete(key)
        if (__panelTextPending && __panelTextPending.key === key) {
          clearTimeout(__panelTextPending.timer)
          __panelTextPending = null
        }
      }
      for (const entry of dropped) entry.cancel()
    }
    /** 切会话：作废在途消息读与全文读，已有缓存保留。 */
    const notePanelSessionSwitch = () => {
      __panelReadEpoch += 1
      cancelPanelTextInflight()
    }
    var loadPanelText = (sessionId, seq) => {
      const sid = String(sessionId == null ? '' : sessionId)
      if (!sid || seq == null) return Promise.resolve(null)
      const key = sid + '|' + String(seq)
      const readEpoch = __panelReadEpoch
      const sidGen = panelTextSidGenSnapshot(sid)
      const globalGen = __panelTextGlobalGen
      const hit = __panelTextCache.get(key)
      if (hit != null) {
        // 0.80.9：命中即刷新使用序（真 LRU），避免「刚看过的全文下一次写入就被
        // 按插入序淘汰」。旁路元数据同步移到最后，两个 Map 的淘汰顺序保持一致。
        __panelTextCache.delete(key)
        __panelTextCache.set(key, hit)
        if (__panelTextMeta.has(key)) {
          const meta = __panelTextMeta.get(key)
          __panelTextMeta.delete(key)
          __panelTextMeta.set(key, meta)
        }
        return Promise.resolve(hit)
      }
      const inflight = __panelTextInflight.get(key)
      if (inflight) return inflight.promise
      // 尾随防抖：被更新的一次选择取代时，上一次的 promise 以 null 收尾
      // （调用方本来就按 detailReq 竞态序号丢弃过期结果；这不算「取消」，否则
      //  每次划动都会触发一次重取）。同时撤回单飞登记，失败态不许占坑。
      if (__panelTextPending) {
        const prev = __panelTextPending
        __panelTextPending = null
        clearTimeout(prev.timer)
        prev.discard()
      }
      let settle = null
      const entry = {
        settled: false,
        promise: new Promise(resolve => {
          settle = resolve
        }),
        settle(outcome) {
          if (this.settled) return
          this.settled = true
          dropPanelTextEntry(key, this)
          settle(outcome)
        },
        discard() {
          this.settle(null)
        },
        cancel() {
          this.settle(PANEL_TEXT_CANCELLED)
        },
      }
      __panelTextInflight.set(key, entry)
      const timer = setTimeout(() => {
        __panelTextPending = null
        if (
          entry.settled ||
          readEpoch !== __panelReadEpoch ||
          sidGen !== panelTextSidGenSnapshot(sid) ||
          globalGen !== __panelTextGlobalGen
        ) {
          entry.cancel()
          return
        }
        const url = '/api/message-ops/text?sessionId=' + encodeURIComponent(sid) + '&seq=' + encodeURIComponent(seq)
        fetchWithTimeout(url, undefined, __readTimeoutMs)
          .then(readOpsJson)
          .then(r => {
            if (!r.ok) throw opsError(r.status, r.data)
            const full = typeof r.data.text === 'string' && r.data.text !== '' ? r.data.text : null
            // 已被作废的请求晚到也不许回填缓存：那份全文可能是写操作前的旧数据。
            const live =
              !entry.settled &&
              readEpoch === __panelReadEpoch &&
              sidGen === panelTextSidGenSnapshot(sid) &&
              globalGen === __panelTextGlobalGen
            if (full != null && live) {
              __panelTextCache.delete(key)
              __panelTextCache.set(key, full)
              capMap(__panelTextCache, PANEL_TEXT_CACHE_MAX)
              // 条数淘汰时同步清理 __panelTextMeta，避免已淘汰条目的 partial 标记残留。
              for (const metaKey of Array.from(__panelTextMeta.keys())) {
                if (!__panelTextCache.has(metaKey)) __panelTextMeta.delete(metaKey)
              }
              capMap(__panelTextMeta, PANEL_TEXT_CACHE_MAX)
              if (r.data.partial === true) {
                __panelTextMeta.set(key, {
                  partial: true,
                  partialFromSeq: Number.isSafeInteger(r.data.partialFromSeq) ? r.data.partialFromSeq : null,
                })
              } else {
                __panelTextMeta.delete(key)
              }
              capMap(__panelTextMeta, PANEL_TEXT_CACHE_MAX)
              trimPanelTextCache(key)
            }
            return live ? full : null
          })
          .catch(reason => {
            // 只有超时是 AbortError；取消走哨兵，不落在这条分支。
            if (reason && (reason.name === 'AbortError' || reason.code === 'ABORT_ERR')) return PANEL_TEXT_TIMEOUT
            return null
          })
          .then(outcome => entry.settle(outcome))
      }, PANEL_TEXT_DEBOUNCE_MS)
      __panelTextPending = { key, timer, discard: () => entry.discard() }
      return entry.promise
    }
    /**
     * 最近一次**写盘成功**的时刻（0.50.0 读合并精度）。
     *
     * 语义：`Date.now() >= __lastWriteAt` 的 `/messages` 响应一定是写后数据。
     * 兜底刷新（`__refreshSurface` 的 300ms 尾随）据此判断能否复用写后刚拉过的那发
     * payload —— 旧实现无条件 `invalidateMessagesMemo()`，把 dock 写完立刻拉到的
     * 同一份数据作废，逼出一次**重复网络请求**（真机实测一次回滚 2 发 GET）。
     */
    var __lastWriteAt = 0
    /** 写盘成功后调用（与 emitChanged 同点，不单独暴露给业务代码）。 */
    var noteWriteCompleted = () => {
      __lastWriteAt = Date.now()
    }
    /** 当前 memo 是否是**写后**拉到的（没有则调用方必须走真网络）。 */
    const memoIsPostWrite = () => {
      const m = __messagesMemo
      return !!(m && m.settled && m.p && m.at >= __lastWriteAt && Date.now() - m.at < MSG_COALESCE_MS)
    }
    /**
     * 最近一次「视图需要重算」的触发时刻（本地写 = `emitChanged`；跨标签页 =
     * 广播到达）。注入器据此判断 00-core 的全量视图缓存是否已覆盖本次变更
     * （`at >= __surfaceChangeAt` 即**同一变更之后**拉到的权威行表，可零请求复用）。
     * 0 = 未知：本地写后缓存已被作废，不会误用旧数据。
     */
    var __surfaceChangeAt = 0
    // ══ 0.59.0 · 跨标签页失效同步（BroadcastChannel）══
    //
    // 0.58.0 及以前：写操作成功后本页靠 `window` 自定义事件刷新面板 / 贴条 /
    // 回收站胶囊；同源的**其它标签页/窗口完全不知情**，只能等下一次 `/messages`
    // （关开面板 / 读缓存过期 / 自己再写一次）。`since` 协议保证不会读到错数据
    // （前缀摘要不一致会 `full:true`），只是**不及时**。
    //
    // 本段是唯一的通道层，负责：
    //  ① 发送：`postXtabChanged({sessionId, kind})` 发一条**最小**消息（不含消息
    //     正文 / 标题等用户内容）；
    //  ② 接收：`subscribeXtabChanges(handler)`，每个订阅一条独立 channel，取消订阅
    //     即 `close()`（重复 mount 不泄漏）；
    //  ③ 去重：消息带 `source`（本模块实例 id，HMR 重新求值后不同），自己这一份
    //     发的广播直接丢弃 —— 同页的接收 channel 在浏览器里**会**收到本页发送
    //     channel 的广播，只按 channel 对象去重挡不住；
    //  ④ 防抖：`XTAB_DEBOUNCE_MS` 尾随合并，窗口内多条广播只触发一次刷新；
    //  ⑤ 可见性：`document.hidden` 时只记「有待处理变更」，`visibilitychange`
    //     变可见后补一次（后台标签页不做无谓请求）；
    //  ⑥ 降级：`window.BroadcastChannel` 不存在（旧环境）时静默不发也不报错。
    //
    // 协议（可扩展）：`{ v: 1, type: 'changed', source, sessionId?, kind }`。
    // 未知 `type` / 未知 `v` / 非对象消息一律忽略。消息走结构化克隆，本层不解析
    // 任何用户内容。
    /** 正在执行 emitChanged 的本地派发：本地监听器据此避免重复广播。 */
    var __emittingChanged = false
    const XTAB_CHANNEL = 'dsh-message-ops'
    const XTAB_VERSION = 1
    const XTAB_DEBOUNCE_MS = 250
    /**
     * 本模块实例 id：每次 bundle 求值都不同（HMR 后是新实例）。
     * 只用于丢弃「自己这一份」发出的广播，不带任何可识别信息。
     */
    const XTAB_INSTANCE_ID = 'i' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
    /** 会话 id 归一（`session-<uuid>` → `<uuid>`；广播两端同口径）。 */
    const xtabSid = raw => String(raw == null ? '' : raw).replace(/^session-/, '') || null
    /**
     * `window` 上的 BroadcastChannel 构造器；旧环境/被禁用时返回 null。
     * 从 `window` 取而不是裸全局：宿主客户端只保证 `window` 存在，测试也按
     * `window.BroadcastChannel` 注入桩。
     * @returns {Function|null}
     */
    const xtabCtor = () => {
      try {
        if (typeof window === 'undefined' || !window) return null
        return typeof window.BroadcastChannel === 'function' ? window.BroadcastChannel : null
      } catch {
        return null
      }
    }
    /** 发送端 channel：模块级单例（写操作可能在面板/贴条都没挂载时发生）。 */
    var __xtabSender = null
    /** 插件卸载后置 true：旧闭包迟到的写操作不再重新打开已关闭的通道。 */
    var __xtabSenderClosed = false
    /** 插件重新 apply 时允许重新建立发送端（同模块复用/重新启用）。 */
    var __sessionDeleteListener = null
    var __sessionSwitchListener = null
    /**
     * 0.80.8：监听本页直接派发的 CHANGED_EVENT（合并删除客户端绕过 emitChanged
     * 直接 dispatch），session-delete 时清理 per-session 提示/读缓存。
     */
    const installSessionDeleteListener = () => {
      if (typeof window === 'undefined' || !window || typeof window.addEventListener !== 'function') return
      if (!__sessionDeleteListener) {
        const listener = event => {
          try {
            cleanupSessionDeleteDetail(event && event.detail)
          } catch {
            /* 清理失败不得影响事件其它订阅者 */
          }
          try {
            // 合并删除客户端绕过 emitChanged 直接派发 CHANGED_EVENT：本页清理之外
            // 还要把它转成跨标签页广播，否则其它标签页的面板/回收站/管理端收不到。
            const d = event && event.detail
            if (!__emittingChanged && d && typeof d === 'object' && d.kind === 'session-delete') {
              postXtabChanged(d)
            }
          } catch {
            /* 广播失败不得影响事件其它订阅者 */
          }
        }
        __sessionDeleteListener = listener
        try {
          const prev = window.__MOPS_SESSION_DELETE_LISTENER
          if (prev && prev !== listener && typeof window.removeEventListener === 'function') {
            window.removeEventListener(CHANGED_EVENT, prev)
          }
          window.__MOPS_SESSION_DELETE_LISTENER = listener
          window.addEventListener(CHANGED_EVENT, listener)
        } catch {
          __sessionDeleteListener = null
        }
      }
      if (!__sessionSwitchListener) {
        const onSession = event => {
          const next = event && event.detail && event.detail.sessionId
          if (typeof next === 'string' && next !== '') {
            try {
              notePanelSessionSwitch()
            } catch {
              /* 清理失败不得影响其它会话切换订阅者 */
            }
          }
        }
        __sessionSwitchListener = onSession
        try {
          const prev = window.__MOPS_SESSION_SWITCH_LISTENER
          if (prev && prev !== onSession && typeof window.removeEventListener === 'function') {
            window.removeEventListener(SESSION_EVENT, prev)
          }
          window.__MOPS_SESSION_SWITCH_LISTENER = onSession
          window.addEventListener(SESSION_EVENT, onSession)
        } catch {
          __sessionSwitchListener = null
        }
      }
    }
    const removeSessionDeleteListener = () => {
      const listener = __sessionDeleteListener
      __sessionDeleteListener = null
      const onSession = __sessionSwitchListener
      __sessionSwitchListener = null
      if (typeof window === 'undefined' || !window || typeof window.removeEventListener !== 'function') return
      if (listener) {
        try {
          window.removeEventListener(CHANGED_EVENT, listener)
          if (window.__MOPS_SESSION_DELETE_LISTENER === listener) window.__MOPS_SESSION_DELETE_LISTENER = null
        } catch {
          /* noop */
        }
      }
      if (onSession) {
        try {
          window.removeEventListener(SESSION_EVENT, onSession)
          if (window.__MOPS_SESSION_SWITCH_LISTENER === onSession) window.__MOPS_SESSION_SWITCH_LISTENER = null
        } catch {
          /* noop */
        }
      }
    }
    var reopenXtabSender = () => {
      __xtabSenderClosed = false
      installSessionDeleteListener()
    }
    /**
     * 关闭并置空发送端 BroadcastChannel（插件卸载 / HMR 清理）。
     * 不关闭接收订阅：它们各自由组件 effect / 注入器 disposer 负责。
     */
    var closeXtabSender = () => {
      __xtabSenderClosed = true
      removeSessionDeleteListener()
      const channel = __xtabSender
      __xtabSender = null
      if (!channel) return
      try {
        channel.onmessage = null
      } catch {
        /* noop */
      }
      try {
        channel.close()
      } catch {
        /* 已关闭 */
      }
    }
    /**
     * 向同源其它标签页广播一次「数据变了」。
     *
     * @param {{sessionId?: string, kind?: string}} [detail] 会话 id 与动作类别
     *   （都只用于「要不要刷新」，不含用户内容）
     */
    const xtabSessionIds = raw => {
      const out = []
      const push = value => {
        const sid = xtabSid(value)
        if (sid && out.indexOf(sid) < 0 && out.length < 512) out.push(sid)
      }
      if (typeof raw === 'string') push(raw)
      else if (raw && typeof raw === 'object') {
        if (typeof raw.sessionId === 'string') push(raw.sessionId)
        if (Array.isArray(raw.sessionIds)) {
          for (const value of raw.sessionIds) if (typeof value === 'string') push(value)
        }
      }
      return out
    }
    var postXtabChanged = detail => {
      if (__xtabSenderClosed) return
      const Ctor = xtabCtor()
      if (!Ctor) return
      const d = detail || {}
      try {
        if (!__xtabSender) __xtabSender = new Ctor(XTAB_CHANNEL)
        const message = {
          v: XTAB_VERSION,
          type: 'changed',
          source: XTAB_INSTANCE_ID,
          sessionId: xtabSid(d.sessionId),
          kind: d.kind ? String(d.kind) : 'write',
        }
        // 多 id 删除（sessionIds）必须原样携带；否则对端只能按「无 id」清空全部并
        // 误关无关会话的面板。
        if (Array.isArray(d.sessionIds)) {
          const ids = xtabSessionIds({ sessionIds: d.sessionIds })
          if (ids.length > 0) message.sessionIds = ids
        }
        __xtabSender.postMessage(message)
      } catch {
        /* 旧环境 / 策略禁用：静默降级，绝不影响本页写操作的收尾 */
      }
    }
    /**
     * 校验并归一收到的消息。
     * @param {*} data `MessageEvent.data`（结构化克隆结果）
     * @returns {{source: string, sessionId: string|null, kind: string}|null} 不合法返回 null
     */
    const readXtabMessage = data => {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null
      if (data.v !== XTAB_VERSION) return null
      if (data.type !== 'changed') return null
      if (typeof data.source !== 'string' || data.source === '') return null
      const sessionIds = xtabSessionIds({ sessionIds: Array.isArray(data.sessionIds) ? data.sessionIds : [] })
      return {
        source: data.source,
        sessionId: typeof data.sessionId === 'string' && data.sessionId ? xtabSid(data.sessionId) : null,
        sessionIds,
        kind: typeof data.kind === 'string' && data.kind ? data.kind : 'write',
      }
    }
    /** 当前标签页是否不可见（后台标签页不做无谓请求）。 */
    const xtabHidden = () => {
      try {
        if (typeof document === 'undefined' || !document) return false
        if (document.hidden === true) return true
        return document.visibilityState === 'hidden'
      } catch {
        return false
      }
    }
    /**
     * 合并两条待投递变更：任一条没有会话维度 → 整体按「未知会话」处理，
     * 接收端因此刷新自己的会话（宁可多刷一次，也不漏掉合并窗口里的另一条）。
     * @param {{sessionId: string|null, kind: string}|null} a 先前的变更
     * @param {{sessionId: string|null, kind: string}|null} b 后到的变更
     * @returns {{sessionId: string|null, kind: string}}
     */
    const xtabChangeIds = change => {
      if (!change || typeof change !== 'object') return []
      return xtabSessionIds({ sessionId: change.sessionId, sessionIds: change.sessionIds })
    }
    const xtabChangeHasKind = (change, kind) => {
      if (!change || typeof change !== 'object') return false
      if (change.kind === kind) return true
      return Array.isArray(change.kinds) && change.kinds.indexOf(kind) >= 0
    }
    const mergeXtabChange = (a, b) => {
      const ids = xtabChangeIds(a)
      for (const id of xtabChangeIds(b)) if (ids.indexOf(id) < 0) ids.push(id)
      const kinds = []
      const addKinds = change => {
        if (!change || typeof change !== 'object') return
        if (Array.isArray(change.kinds)) {
          for (const kind of change.kinds) if (typeof kind === 'string' && kind && kinds.indexOf(kind) < 0) kinds.push(kind)
        }
        if (typeof change.kind === 'string' && change.kind && kinds.indexOf(change.kind) < 0) kinds.push(change.kind)
      }
      addKinds(a)
      addKinds(b)
      if (kinds.length === 0) kinds.push('write')
      // 删除语义不可被后续普通写吞掉；prefs 与数据写合并时以数据写为主 kind，
      // 同时把 prefs 保留在 kinds 里让偏好订阅者照常刷新。
      let kind
      if (kinds.indexOf('session-delete') >= 0) kind = 'session-delete'
      else if (kinds.indexOf('prefs') >= 0) {
        const other = kinds.find(item => item !== 'prefs')
        kind = other || 'prefs'
      } else kind = kinds[kinds.length - 1]
      const merged = {
        sessionId: ids.length === 1 ? ids[0] : null,
        kind,
      }
      if (ids.length > 0) merged.sessionIds = ids
      if (kinds.length > 1) merged.kinds = kinds
      return merged
    }
    /**
     * 订阅其它标签页的变更通知（每个订阅一条独立 BroadcastChannel）。
     *
     * 回调收到的变更已经过去重 / 尾随防抖 / 可见性门控（见上方段注释）。
     *
     * @param {(change: {sessionId: string|null, kind: string}) => void} handler 刷新回调
     * @returns {undefined|(() => void)} 取消订阅（同时 close 本订阅的 channel）；
     *   BroadcastChannel 不可用时返回 undefined（调用方无需特判）
     */
    var subscribeXtabChanges = handler => {
      const Ctor = xtabCtor()
      if (!Ctor || typeof handler !== 'function') return undefined
      let channel = null
      try {
        channel = new Ctor(XTAB_CHANNEL)
      } catch {
        return undefined
      }
      let closed = false
      let timer = null
      let pending = null
      let deferred = null
      /** 投递一次合并后的变更（失败不打断通道）。 */
      const deliver = () => {
        timer = null
        if (closed || !pending) return
        const change = pending
        pending = null
        try {
          const isDelete = change && (change.kind === 'session-delete' || xtabChangeHasKind(change, 'session-delete'))
          if (isDelete && typeof cleanupSessionDeleteDetail === 'function') cleanupSessionDeleteDetail(change)
        } catch {
          /* 清理失败不阻止刷新回调 */
        }
        try {
          handler(change)
        } catch {
          /* 刷新回调自身的异常不能污染通道 */
        }
      }
      /** 尾随防抖：窗口内多次变更合并成一次投递。 */
      const schedule = change => {
        pending = pending ? mergeXtabChange(pending, change) : change
        if (timer != null) return
        timer = setTimeout(deliver, XTAB_DEBOUNCE_MS)
      }
      const onMessage = event => {
        if (closed) return
        const change = readXtabMessage(event && event.data)
        if (!change) return
        if (change.source === XTAB_INSTANCE_ID) return
        if (xtabHidden()) {
          deferred = deferred ? mergeXtabChange(deferred, change) : change
          return
        }
        schedule(change)
      }
      /** 变可见后把后台期间挂起的变更补投一次（之后走正常防抖）。 */
      const onVisibility = () => {
        if (closed || !deferred || xtabHidden()) return
        const change = deferred
        deferred = null
        schedule(change)
      }
      channel.onmessage = onMessage
      try {
        if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibility)
        }
      } catch {
        /* 没有 visibilitychange 只是少了后台补刷，不影响前台同步 */
      }
      return () => {
        if (closed) return
        closed = true
        if (timer != null) {
          clearTimeout(timer)
          timer = null
        }
        pending = null
        deferred = null
        try {
          channel.onmessage = null
          channel.close()
        } catch {
          /* 已关闭 */
        }
        try {
          if (typeof document !== 'undefined' && document && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisibility)
          }
        } catch {
          /* noop */
        }
      }
    }
    /**
     * 写操作成功后的唯一失效出口。
     *
     * @param {{sessionId?: string, kind?: string}} [detail] 跨标签页广播用的最小元数据
     *   （`kind` 缺省 `'write'`；只影响对端「刷不刷」）
     */
    const emitChanged = detail => {
      // 数据变了：连同本地缓存一起作废（否则 8s TTL 会让 openSession 后的
      // scan 拿旧 payload 重算隐藏 = 「回滚了但界面没变」）。
      __surfaceChangeAt = Date.now()
      noteWriteCompleted()
      clearPanelTextCache()
      invalidateMessagesMemo()
      // 0.58.0（since 增量）：写操作会**改变已有行**（回滚/删除/恢复遮蔽旧行、
      // marker 的 committed 变化），增量游标的前缀基线因此不可信。作废整张
      // 面板行缓存 → 下一次加载是不带 since 的全量（服务端同样会因前缀摘要变化
      // 回 full:true，这里只是少一次白跑的增量请求）。
      dropPanelMessages()
      if (detail && detail.kind === 'session-delete') {
        if (typeof cleanupSessionDeleteDetail === 'function') cleanupSessionDeleteDetail(detail)
        else if (detail.sessionId && typeof clearLogBytesForSession === 'function') clearLogBytesForSession(detail.sessionId)
      }
      if (__peekRowsCache) {
        const c = __peekRowsCache()
        if (c) c.at = 0
      }
      __emittingChanged = true
      try {
        window.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: detail || null }))
      } catch {
        /* noop */
      } finally {
        __emittingChanged = false
      }
      // 同源其它标签页/窗口：本页的 window 事件到不了它们（0.59.0）。
      postXtabChanged(detail)
    }
    const NS = 'dsh-message-ops'

    /**
     * GET /api/message-ops/messages 的唯一出口（0.9.7 读合并）。
     * - 并发调用共享同一个 promise；
     * - 已结算的响应在 MSG_COALESCE_MS 内复用（一次写操作的 5~6 路重拉 → 1~2 次网络）；
     * - 只在 `ok:true` 时才留窗口：失败/非 2xx 立刻作废，免得把后续重试也吃掉；
     * - 尾随兜底刷新（`__refreshSurface` 的 300ms 防抖）自己先 `invalidateMessagesMemo()`
     *   再拉，保证是真网络。
     */
    var fetchMessagesJson = rawUrl => {
      // 归一 sessionId 写法：本文件有的调用方传 `session-xxx`（dock / 对话框），
      // 有的传裸 uuid（fetchRows / /redo）。不归一就是两个缓存槽，合并直接失效。
      // 服务端两种写法都认（index.js "uuid or session-<uuid> form"）。
      const url = String(rawUrl).replace(/([?&]sessionId=)session-/, '$1')
      const m = __messagesMemo
      if (m.url === url && m.p && (!m.settled || Date.now() - m.at < MSG_COALESCE_MS)) return m.p
      const entry = { url, at: Date.now(), p: null, settled: false }
      entry.p = fetchWithTimeout(url, undefined, __readTimeoutMs)
        .then(readOpsJson)
        .then(r => {
          if (!r.ok) throw opsError(r.status, r.data)
          // 0.80.6：结构畸形的 200 响应不得进入 1s 读合并缓存，否则用户点「重试」
          // 只会复用同一份坏数据、永远发不出新请求。
          if (!Array.isArray(r.data.messages)) throw new Error('invalid messages response')
          entry.settled = true
          entry.at = Date.now()
          return r.data
        })
        .catch(e => {
          if (__messagesMemo === entry) invalidateMessagesMemo()
          throw e
        })
      __messagesMemo = entry
      return entry.p
    }

    /**
     * ── 0.58.0 · 面板增量读缓存（`GET /messages?since=`）──────────────────────
     *
     * 为什么只在面板这一层：其它消费方（dock / 侧栏 / 注入器 / 编辑器）各自按
     * 「一次全量」建查表，且它们的数据量本来就小；面板是唯一**重复打开同一会话**
     * 且载荷最大（6,000 行 compact 实测 4.28MB、解析 44.7ms）的入口。
     *
     * 协议（服务端 `src/incremental.js`）：第一次不带 since → `full:true` + `cursor`；
     * 之后带 `since=<cursor>` → 只回 `seq > since` 的行 + 新 cursor。服务端发现
     * 前缀被非追加改动（回滚/恢复/宿主重写）就回 `full:true`，客户端整表替换。
     *
     * 本层职责（全是读缓存，不含任何写动作）：
     *  ① 按会话存 `{ cursor, rows }`：`rows` 是**完整**行表（面板块的状态永远完整，
     *     虚拟滚动/统计/revert 影响面都按全表算）；
     *  ② 打开时带 since、收到增量按 seq 合并（重复的 seq 覆盖，绝不重复追加）；
     *  ③ 失败降级只重试**一次**且一定是不带 since 的全量（400 `invalid since` /
     *     404 会话没了 / 传输错 / 合并后 total 对不上 / 期间发生过写操作）；
     *  ④ 服务端不发行游标（`cursor:null`，如超大会话的只读尾窗）时丢掉缓存，
     *     下一次照旧全量。
     */
    /**
     * 读缓存条目：`<view>|<bare sid>` →
     * `{cursor, rows, at, turnEndSeq, partial, partialReason, running, partialFromSeq}`。
     *
     * 0.59.0：`view` 进键。面板要 `compact`（去掉 heavy 字段），贴条与注入器要
     * **全量视图**（`buildIndex` 依赖 `type/turn/step`，compact 不投影这些字段）；
     * 两个视图共用一个槽会互相污染整表。`cursor` 是日志水位（与视图无关），
     * `at` 是最近一次成功取数时刻 —— 注入器据此判断「同一次变更之后是否已经有
     * 人拉到了权威行表」，能复用就零请求。
     */
    var __panelMessages = new Map()
    /** 行表缓存条目 → 估算字节（与条目对象同生共死，不写进对外字段）。 */
    var __panelMessagesEntryBytes = new WeakMap()
    /** 读取条目估算字节；WeakMap 丢失时按当前条目重算并回填，避免按 0 计。 */
    const panelMessagesEntryBytesOf = entry => {
      if (!entry || typeof entry !== 'object') return 0
      const cached = __panelMessagesEntryBytes.get(entry)
      if (typeof cached === 'number') return cached
      const bytes = estimatePanelMessagesEntryBytes(entry)
      __panelMessagesEntryBytes.set(entry, bytes)
      return bytes
    }
    /** 全局写代际：无 sid 的 dropPanelMessages()（写操作/清全部）递增，所有会话在途读取失效。 */
    var __panelMessagesGen = 0
    /** 会话级写代际：仅该会话的 stage 变化/缓存作废递增，不牵连其它会话在途读取。 */
    var __panelMessagesSidWriteGen = new Map()
    /** 会话写代际 Map 淘汰代际（缺失快照带此值，旧在途令牌必失配）。 */
    var __panelMessagesSidWriteEvictEpoch = 0
    /** 会话写代际单调序号：条目淘汰后重建也不会与旧令牌的值重号。 */
    var __panelMessagesSidWriteSeq = 0
    /** 会话删除代际：无 id 递增全局；指定会话递增该会话，晚到响应据此丢弃。 */
    var __panelMessagesGlobalDeleteGen = 0
    var __panelMessagesSidDeleteGen = new Map()
    /** 删除代际 Map 淘汰代际（缺失快照带此值，旧在途令牌必失配）。 */
    var __panelMessagesSidDeleteEvictEpoch = 0
    /** 同 key 最新一次读取序号：旧请求不得覆盖新请求的缓存或清掉新数据。 */
    var __panelMessagesReqCounter = 0
    var __panelMessagesLatestReq = new Map()
    /** 0.80.17：同 key、同代际的在途读取合并（贴条/注入器/面板并发刷新共享一次请求与结果）。 */
    var __panelMessagesInflight = new Map()
    const bumpPanelMessagesSidWriteGen = bare => {
      __panelMessagesSidWriteSeq += 1
      __panelMessagesSidWriteGen.delete(bare)
      __panelMessagesSidWriteGen.set(bare, __panelMessagesSidWriteSeq)
      while (__panelMessagesSidWriteGen.size > PANEL_SID_GEN_MAX) {
        const oldest = __panelMessagesSidWriteGen.keys().next().value
        if (oldest === undefined) break
        __panelMessagesSidWriteGen.delete(oldest)
        __panelMessagesSidWriteEvictEpoch += 1
      }
    }
    const panelMessagesSidWriteSnapshot = rawSid => {
      const bare = panelSidKey(rawSid)
      if (!bare) return 'none'
      const gen = __panelMessagesSidWriteGen.get(bare)
      if (gen !== undefined) return 'v:' + gen
      return 'm:' + __panelMessagesSidWriteEvictEpoch
    }
    /** 某会话写代际快照（全局写代际 + 本会话写代际）；直读守卫据此判断是否过期。 */
    const panelMessagesWriteSnapshot = rawSid =>
      __panelMessagesGen + '|' + panelMessagesSidWriteSnapshot(rawSid)
    const bumpPanelMessagesSidDeleteGen = bare => {
      const next = (__panelMessagesSidDeleteGen.get(bare) || 0) + 1
      __panelMessagesSidDeleteGen.delete(bare)
      __panelMessagesSidDeleteGen.set(bare, next)
      while (__panelMessagesSidDeleteGen.size > PANEL_SID_GEN_MAX) {
        const oldest = __panelMessagesSidDeleteGen.keys().next().value
        if (oldest === undefined) break
        __panelMessagesSidDeleteGen.delete(oldest)
        __panelMessagesSidDeleteEvictEpoch += 1
      }
    }
    const panelMessagesSidDeleteSnapshot = rawSid => {
      const bare = panelSidKey(rawSid)
      if (!bare) return 'none'
      const gen = __panelMessagesSidDeleteGen.get(bare)
      if (gen !== undefined) return 'v:' + gen
      return 'm:' + __panelMessagesSidDeleteEvictEpoch
    }
    const recordPanelMessagesReq = key => {
      const req = ++__panelMessagesReqCounter
      __panelMessagesLatestReq.delete(key)
      __panelMessagesLatestReq.set(key, req)
      while (__panelMessagesLatestReq.size > PANEL_MESSAGES_LATEST_REQ_MAX) {
        const oldest = __panelMessagesLatestReq.keys().next().value
        if (oldest === undefined) break
        __panelMessagesLatestReq.delete(oldest)
      }
      return req
    }
    /** 删除会话时清掉对应 latestReq key；无 id 清空整表。 */
    const forgetPanelMessagesLatestReq = rawSid => {
      if (rawSid === undefined) {
        __panelMessagesLatestReq.clear()
        return
      }
      const suffix = '|' + barePanelSid(rawSid)
      for (const key of Array.from(__panelMessagesLatestReq.keys())) {
        if (key.endsWith(suffix)) __panelMessagesLatestReq.delete(key)
      }
    }
    const barePanelSid = raw => String(raw == null ? '' : raw).replace(/^session-/, '')
    /** 缓存键：视图 + 会话（两种 sessionId 拼写归一，同 fetchMessagesJson）。 */
    const panelMessagesKey = (view, rawSid) => view + '|' + barePanelSid(rawSid)
    /**
     * 作废面板行缓存。
     * @param {string} [sid] 只作废该会话；缺省 = 全部（写操作走这条）
     * @param {'compact'|'full'} [view] 只作废该视图；缺省 = 该会话的全部视图
     *   （单视图取数失败/失配时只丢自己那一槽 —— 否则面板的一次降级重试会把
     *   贴条/注入器刚拉到的 full 视图快照一起清掉，让注入器退回全量请求）
     */
    const dropPanelMessages = (sid, view) => {
      if (sid === undefined) {
        __panelMessagesGen += 1
        __panelMessages.clear()
        return
      }
      const bare = panelSidKey(sid)
      if (bare) bumpPanelMessagesSidWriteGen(bare)
      const suffix = '|' + barePanelSid(sid)
      for (const key of Array.from(__panelMessages.keys())) {
        if (!key.endsWith(suffix)) continue
        if (view !== undefined && !key.startsWith(view + '|')) continue
        __panelMessages.delete(key)
      }
    }
    /**
     * 读最近一次成功取到的行表快照（**不发请求**）。
     * @param {string} rawSid 会话 id（两种拼写都接受）
     * @param {'compact'|'full'} [view] 视图（缺省面板的 compact）
     * @returns {object|null} 缓存条目；无则 null
     */
    /** 命中刷新 LRU：Map 插入序即使用序（读取/写入都把条目移到末尾）。 */
    const touchPanelMessages = key => {
      const entry = __panelMessages.get(key)
      if (entry === undefined) return null
      __panelMessages.delete(key)
      __panelMessages.set(key, entry)
      return entry
    }
    /** 行表缓存超字节预算时按 LRU 淘汰最旧条目（pinKey 永不淘汰）。 */
    const trimPanelMessagesCache = pinKey => {
      let bytes = 0
      for (const entry of __panelMessages.values()) bytes += panelMessagesEntryBytesOf(entry)
      while (bytes > __panelMessagesBudgetBytes && __panelMessages.size > 1) {
        let victimKey = null
        for (const key of __panelMessages.keys()) {
          if (key === pinKey) continue
          victimKey = key
          break
        }
        if (victimKey === null) break
        const victim = __panelMessages.get(victimKey)
        __panelMessages.delete(victimKey)
        bytes -= panelMessagesEntryBytesOf(victim)
      }
    }
    var peekPanelMessages = (rawSid, view = 'compact') =>
      touchPanelMessages(panelMessagesKey(view, rawSid))
    /**
     * 0.80.8：会话删除（本页/跨标签页/合并删除客户端）时清理所有按会话保存的
     * 客户端缓存。无 id（旧事件/未知）时保守清空全部；多 id（`sessionIds`）逐个清。
     * 只涉及提示与读缓存，清空不会影响写操作语义。
     * @param {*} detail CHANGED_EVENT / xtab 的 detail
     */
    var cleanupSessionDeleteDetail = detail => {
      if (!detail || typeof detail !== 'object' || detail.kind !== 'session-delete') return
      const ids = []
      if (typeof detail.sessionId === 'string' && detail.sessionId) ids.push(detail.sessionId)
      if (Array.isArray(detail.sessionIds)) {
        for (const raw of detail.sessionIds) if (typeof raw === 'string' && raw) ids.push(raw)
      }
      if (typeof clearLogBytesByDeleteDetail === 'function') clearLogBytesByDeleteDetail(detail)
      else if (typeof clearLogBytesForSession === 'function') {
        if (ids.length === 0) {
          if (typeof __logBytesBySession !== 'undefined' && __logBytesBySession && typeof __logBytesBySession.clear === 'function') {
            __logBytesBySession.clear()
          }
        } else for (const id of ids) clearLogBytesForSession(id)
      }
      const clearTextFor = rawSid => invalidatePanelTextForSession(rawSid, true)
      if (ids.length === 0) {
        clearPanelTextCache()
        __panelMessagesGlobalDeleteGen += 1
        __panelMessagesSidDeleteGen.clear()
        __panelMessagesSidDeleteEvictEpoch += 1
        __panelMessagesSidWriteGen.clear()
        __panelMessagesSidWriteEvictEpoch += 1
        forgetPanelMessagesLatestReq()
        dropPanelMessages()
        invalidateMessagesMemo()
        return
      }
      for (const id of ids) {
        const bare = panelSidKey(id)
        if (bare) bumpPanelMessagesSidDeleteGen(bare)
        forgetPanelMessagesLatestReq(id)
        clearTextFor(id)
        dropPanelMessages(id)
      }
      invalidateMessagesMemo()
    }
    /**
     * 更新某会话所有面板读缓存条目的 stage 摘要（不丢行表/游标）。
     *
     * 本地 stage / cancel 成功后必须同步缓存：注入器 `fetchRows` 与 `__refreshSurface`
     * 的缓存命中分支靠它重新叠加 staged 行；否则旧缓存（stage:null）会把 staged 行
     * 放出来并注入可用按钮。
     * @param {string} rawSid 会话 id（两种拼写都接受）
     * @param {object|null} stage stage 摘要；null 表示清空
     */
    const setPanelMessagesStage = (rawSid, stage) => {
      const bare = barePanelSid(rawSid)
      if (!bare) return
      // 0.80.14：stage 变化也必须作废在途读取，避免写前发起的 /messages 旧响应
      // 落地时把刚更新的 stage 摘要覆盖回 null。
      bumpPanelMessagesSidWriteGen(bare)
      const suffix = '|' + bare
      const next = stage && typeof stage === 'object' ? { ...stage } : null
      const matched = []
      for (const [key, entry] of __panelMessages) {
        if (!key.endsWith(suffix) || !entry) continue
        matched.push([key, entry])
      }
      for (const [key, entry] of matched) {
        entry.stage = next
        entry.at = Date.now()
        __panelMessagesEntryBytes.set(entry, estimatePanelMessagesEntryBytes(entry))
        __panelMessages.delete(key)
        __panelMessages.set(key, entry)
      }
      if (matched.length > 0) trimPanelMessagesCache()
    }
    /**
     * 把一次响应合并成完整行表。
     *
     * `full:true`（或首拉）→ 整表替换；增量 → 按 seq 合并：先应用 `removedSeqs`
     *（服务端当前不发行该字段，但契约保留：去掉被隐藏的行），再逐行按 seq 覆盖/追加。
     * 按 seq 合并而不是盲目 `concat` 的原因：同一发响应可能被两个调用方消费
     *（`fetchMessagesJson` 的 1s 读合并），盲目追加会重复行。
     * @param {{rows:Array}|null} cached 上一版缓存条目
     * @param {object} data 服务端响应
     * @returns {Array} 完整行表（新数组；行对象按 seq 去重）
     */
    const mergePanelRows = (cached, data) => {
      const incoming = Array.isArray(data && data.messages) ? data.messages : []
      // 响应行表清洗（0.80.6）：服务端响应是网络/版本边界。null/非对象行会让面板
      // 选中/渲染直接抛错（React 无 error boundary → 整页白屏），缺 seq 或非整数
      // seq 的行无法作为可操作坐标，重复 seq 会产生重复 key 与错误的目标行。
      const cleanIncoming = rows => {
        // 0.80.9：正常响应是已按 seq 严格递增、无重复的合法行表；走单趟校验 +
        // 原引用拷贝，避免为 3000+ 行建 Map/Array.from（实测约占首拉合并的一半）。
        const out = new Array(rows.length)
        let lastSeq = null
        let simple = true
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]
          if (!row || typeof row !== 'object' || Array.isArray(row) || !Number.isSafeInteger(row.seq)) {
            simple = false
            break
          }
          if (lastSeq !== null && row.seq <= lastSeq) {
            simple = false
            break
          }
          lastSeq = row.seq
          out[i] = row
        }
        if (simple) return out
        const bySeq = new Map()
        for (const row of rows) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) continue
          if (!Number.isSafeInteger(row.seq)) continue
          bySeq.set(row.seq, row)
        }
        return Array.from(bySeq.values())
      }
      if (!cached || !Array.isArray(cached.rows) || (data && data.full === true)) return cleanIncoming(incoming)
      const removed = data && Array.isArray(data.removedSeqs) ? data.removedSeqs : []
      // 0.80.9：增量追加（since 常见路径：无 removedSeqs、缓存有序、incoming 全部
      // 大于缓存尾 seq 且严格递增）直接 concat，省掉整表 Map 重建 + O(n log n) 排序。
      if (removed.length === 0) {
        let lastCached = -Infinity
        let ordered = true
        for (let i = 0; i < cached.rows.length; i++) {
          const row = cached.rows[i]
          if (!row || !Number.isSafeInteger(row.seq) || row.seq <= lastCached) {
            ordered = false
            break
          }
          lastCached = row.seq
        }
        if (ordered) {
          let prev = lastCached
          let appendOnly = true
          for (const row of incoming) {
            if (!row || typeof row !== 'object' || Array.isArray(row) || !Number.isSafeInteger(row.seq) || row.seq <= prev) {
              appendOnly = false
              break
            }
            prev = row.seq
          }
          if (appendOnly) return incoming.length === 0 ? cached.rows.slice() : cached.rows.concat(incoming)
        }
      }
      const bySeq = new Map()
      for (const row of cached.rows) if (row && Number.isSafeInteger(row.seq)) bySeq.set(row.seq, row)
      for (const seq of removed) bySeq.delete(seq)
      for (const row of cleanIncoming(incoming)) bySeq.set(row.seq, row)
      return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq)
    }
    /**
     * 数据加载唯一出口（0.58.0 增量 / 0.59.0 多视图）。
     *
     * 0.59.0：`view` 参数化 —— 面板用 `'compact'`（默认），贴条与注入器用
     * `'full'`（需要 `type/turn/step/fullText` 等 compact 不投影的字段）。
     * 只有 compact 带 `&view=compact`；full 保持旧 URL 形态。
     * @param {string} rawSid 会话 id（两种拼写都接受）
     * @param {'compact'|'full'} [view] 视图（缺省 compact）
     * @returns {Promise<{data:object, rows:Array, stale?:true}>} 服务端响应与**完整**行表；
     *   响应已被取代/删除/切会话/写代际作废时附加 `stale:true`（不改缓存），
     *   调用方必须显式忽略（`data`/`rows` 保留仅为兼容未检查该字段的调用方）
     */
    var loadPanelMessages = (rawSid, view = 'compact') => {
      const sid = barePanelSid(rawSid)
      const key = panelMessagesKey(view, rawSid)
      const flightContextOf = () => [
        __panelMessagesGen,
        panelMessagesSidWriteSnapshot(sid),
        __panelMessagesGlobalDeleteGen,
        panelMessagesSidDeleteSnapshot(sid),
        __panelReadEpoch,
        __messagesMemoGen,
      ].join('|')
      const flightContext = flightContextOf()
      const existing = __panelMessagesInflight.get(key)
      if (existing && existing.context === flightContext) return existing.promise
      let inflightEntry = null
      const promise = (async () => {
      const base =
        '/api/message-ops/messages?sessionId=' + encodeURIComponent(rawSid) + (view === 'compact' ? '&view=compact' : '')
      const req = recordPanelMessagesReq(key)
      const makeToken = () => ({
        gen: __panelMessagesGen,
        sidWrite: panelMessagesSidWriteSnapshot(sid),
        globalDelete: __panelMessagesGlobalDeleteGen,
        sidDelete: panelMessagesSidDeleteSnapshot(sid),
        readEpoch: __panelReadEpoch,
        memoGen: __messagesMemoGen,
        req,
      })
      const isCurrent = token =>
        token.gen === __panelMessagesGen &&
        token.sidWrite === panelMessagesSidWriteSnapshot(sid) &&
        token.globalDelete === __panelMessagesGlobalDeleteGen &&
        token.sidDelete === panelMessagesSidDeleteSnapshot(sid) &&
        token.readEpoch === __panelReadEpoch &&
        token.memoGen === __messagesMemoGen &&
        __panelMessagesLatestReq.get(key) === token.req
      const isAbandoned = token =>
        token.globalDelete !== __panelMessagesGlobalDeleteGen ||
        token.sidDelete !== panelMessagesSidDeleteSnapshot(sid) ||
        token.readEpoch !== __panelReadEpoch
      const isSuperseded = token => __panelMessagesLatestReq.get(key) !== token.req
      const first = touchPanelMessages(key)
      const since = first && Number.isSafeInteger(first.cursor) ? first.cursor : null
      let data = null
      let merged = null
      if (since !== null) {
        const token = makeToken()
        try {
          data = await fetchMessagesJson(base + '&since=' + since)
          merged = mergePanelRows(first, data)
        } catch {
          // 400/404/传输错都走同一条降级：丢掉游标，改拉全量（只重试一次）。
          data = null
          merged = null
        }
        const stale = !isCurrent(token)
        const desync = merged !== null && Number.isSafeInteger(data.total) && merged.length !== data.total
        if (data === null || stale || desync) {
          // 新请求已接管该缓存槽，或会话已删除/切走：旧请求不得清缓存或再回退全量。
          if (isSuperseded(token) || isAbandoned(token)) return { stale: true, data, rows: merged }
          dropPanelMessages(sid, view)
          // 自身降级全量是失效后的新请求：把在途项迁到新代际，后来者合并到同一次恢复取数。
          if (inflightEntry) inflightEntry.context = flightContextOf()
          data = null
          merged = null
        }
      }
      if (data === null) {
        // 全量（首拉 / 降级重试）。失败直接抛给调用方（面板显示 loadError），不循环。
        const token = makeToken()
        data = await fetchMessagesJson(base)
        merged = mergePanelRows(null, data)
        if (!isCurrent(token)) return { stale: true, data, rows: merged }
      }
      // 0.68.3（写超时自适应）：记下该会话的日志大小，写操作按它放大超时。
      if (data && Number.isSafeInteger(data.logBytes)) noteLogBytes(sid, data.logBytes)
      // cursor 只在服务端明确给了数字时缓存；`null`（只读尾窗等不可续传的派生）
      // 会清掉条目，下一次自然退回全量。
      if (Number.isSafeInteger(data.cursor)) {
        const entry = {
          cursor: data.cursor,
          rows: merged,
          at: Date.now(),
          turnEndSeq: data.turnEndSeq && typeof data.turnEndSeq === 'object' ? data.turnEndSeq : null,
          partial: data.partial === true,
          partialReason: typeof data.partialReason === 'string' ? data.partialReason : null,
          running: data.running === true,
          partialFromSeq: Number.isSafeInteger(data.partialFromSeq) ? data.partialFromSeq : null,
          // 0.80.2：缓存条目必须保存 stage 摘要（服务端 stage 由客户端本地叠加行表）。
          // 旧代码缓存命中分支读不存在的 `cached.data.stage` → 总有 stage:null。
          stage: data.stage && typeof data.stage === 'object' ? data.stage : null,
          stageSupported: data.stageSupported === true,
        }
        __panelMessagesEntryBytes.set(entry, estimatePanelMessagesEntryBytes(entry))
        __panelMessages.delete(key)
        __panelMessages.set(key, entry)
        capMap(__panelMessages, PANEL_MESSAGES_CACHE_MAX)
        trimPanelMessagesCache(key)
      } else __panelMessages.delete(key)
      return { data, rows: merged }
      })()
      const entry = { context: flightContext, promise }
      inflightEntry = entry
      __panelMessagesInflight.set(key, entry)
      const cleanup = () => {
        if (__panelMessagesInflight.get(key) === entry) __panelMessagesInflight.delete(key)
      }
      promise.then(cleanup, cleanup)
      return promise
    }
    /**
     * 0.80.10 缓存预算测试面（挂在已导出的 `loadPanelText.__internals` 上，
     * 不改 `__test` 契约）：阈值观测/测试注入、统计与 `loadPanelMessages`。
     */
    const panelCacheInternals = {
      PANEL_TEXT_CACHE_MAX,
      PANEL_TEXT_CACHE_MAX_BYTES,
      PANEL_MESSAGES_CACHE_MAX,
      PANEL_MESSAGES_CACHE_MAX_BYTES,
      PANEL_SID_GEN_MAX,
      PANEL_MESSAGES_LATEST_REQ_MAX,
      estimatePanelTextBytes,
      estimatePanelMessagesEntryBytes,
      loadPanelMessages,
      peekPanelMessages,
      dropPanelMessages,
      setPanelMessagesStage,
      /** 测试注入预算（只接受正有限数）；立即按新预算裁剪已有缓存。 */
      setBudgetsForTests(options) {
        const o = options || {}
        if (Number.isFinite(o.textMaxBytes) && o.textMaxBytes > 0) __panelTextBudgetBytes = Math.floor(o.textMaxBytes)
        if (Number.isFinite(o.messagesMaxBytes) && o.messagesMaxBytes > 0) {
          __panelMessagesBudgetBytes = Math.floor(o.messagesMaxBytes)
        }
        if (__panelTextCache.size > 1) trimPanelTextCache()
        if (__panelMessages.size > 1) trimPanelMessagesCache()
      },
      /** 恢复默认生产预算（不改变当前缓存内容）。 */
      resetBudgetsForTests() {
        __panelTextBudgetBytes = PANEL_TEXT_CACHE_MAX_BYTES
        __panelMessagesBudgetBytes = PANEL_MESSAGES_CACHE_MAX_BYTES
      },
      /** 当前缓存条目数与估算字节快照。 */
      getStats() {
        let textBytes = 0
        for (const text of __panelTextCache.values()) textBytes += estimatePanelTextBytes(text)
        let messageBytes = 0
        for (const entry of __panelMessages.values()) messageBytes += panelMessagesEntryBytesOf(entry)
        return {
          textEntries: __panelTextCache.size,
          textBytes,
          messageEntries: __panelMessages.size,
          messageBytes,
        }
      },
      /** per-session 代际 / latestReq Map 当前条目数（0.80.14 有界性测试面）。 */
      getGenerationStats() {
        return {
          textSidGenEntries: __panelTextSidGen.size,
          messagesSidWriteGenEntries: __panelMessagesSidWriteGen.size,
          messagesSidDeleteGenEntries: __panelMessagesSidDeleteGen.size,
          messagesLatestReqEntries: __panelMessagesLatestReq.size,
          sidGenMax: PANEL_SID_GEN_MAX,
          latestReqMax: PANEL_MESSAGES_LATEST_REQ_MAX,
        }
      },
      /** 查某会话是否仍在有界代际 Map 中（返回数值代际或 null）。 */
      peekSidGenerationForTests(kind, rawSid) {
        const bare = panelSidKey(rawSid)
        if (!bare) return null
        if (kind === 'text') return __panelTextSidGen.has(bare) ? __panelTextSidGen.get(bare) : null
        if (kind === 'messagesWrite' || kind === 'write' || kind === 'messagesSidWrite') {
          return __panelMessagesSidWriteGen.has(bare) ? __panelMessagesSidWriteGen.get(bare) : null
        }
        if (kind === 'messagesDelete') {
          return __panelMessagesSidDeleteGen.has(bare) ? __panelMessagesSidDeleteGen.get(bare) : null
        }
        return null
      },
      /** 某会话写代际快照（全局 + 本会话），测试与观测口。 */
      panelMessagesWriteSnapshot,
    }
    loadPanelText.__internals = panelCacheInternals

    // ══ 10-i18n · zh / en 字典 ══

    // 0.9.7（P0-4）：zh/en 两本字典 key 集合**必须一致且顺序一致**——宿主 locale
    // 的 translate() 按「活跃语言 → en」回退链查表（zh 回退 en，en 无回退），
    // 所以缺 key 不一定看得见：zh 缺 → 落到 en（0.9.x 这批 en 值是中文，
    // zh 用户"碰巧"正常）；en 缺 → 直接把 key 当文案显示。
    // 反过来 en 值写成中文时，英文用户会看到中文。测试锁死了两侧 key 序列相等。
    const zhDict = {
      'button.title': '消息操作（回滚/删除/分支）',
      'dialog.title': '消息操作',
      'dialog.cancel': '关闭',
      'slot.revert': '回滚到此条',
      'slot.revertPrivacyHint': '回滚到此条（不是删除：AI 看不到，但原文仍在本地会话文件）',
      'slot.revertRunning': '会话运行中，先停止会话再回撤',
      'slot.revertUnmatched': '在日志里定位不到这条消息的 seq（通常是模型写的摘要与渲染文本偏差过大）——请改用「消息操作」对话框。',
      'slot.forkUnavailable': '分叉不可用：会话正在运行，或宿主未提供 session/fork',
      // 0.80.0：编辑是独立线（独立 edit marker），不再复用回撤链路，文案不再写「回撤」。
      'slot.edit': '编辑并重新发送',
      'slot.editHint': '打开编辑框；发送后会替换此条及其之后的全部可见消息，并把改后的文本作为新消息发出',
      'slot.editUnmatched': '在日志里定位不到这条消息的 seq，暂时无法编辑',
      'edit.title': '编辑并重新发送',
      'edit.placeholder': '编辑这条消息…',
      'edit.cancel': '取消',
      'edit.send': '保存并发送',
      'edit.sending': '发送中…',
      'edit.sendFailed': '编辑已生效，但发送被拒：',
      'edit.empty': '内容为空，无法发送',
      'edit.failed': '编辑失败：',
      'edit.doneSubmitted': '已编辑，改后的消息已发送',
      'edit.manual': '已编辑，改后的文本已放进输入框——请按回车发送',
      // 0.55.1：诚实反馈 —— 降级路径回读失败 / 草稿写不进去时不许说「已放进输入框」。
      'edit.manualUnsaved': '已编辑，但改后的文本没能放进输入框——请先复制文本再手动发送',
      // 0.55.1：编辑中的消息被别处替换/删除时，编辑框必须关掉并说明（旧实现静默留一个看不见的框）。
      'edit.discardedOnSwitch': '已放弃上一条消息里未保存的编辑',
      'edit.targetGone': '这条消息已被编辑替换或删除，编辑框已关闭',
      'edit.targetGoneKept': '这条消息已被编辑替换或删除，编辑框已关闭；你的改动已放回输入框',
      'edit.running': '会话正在运行：可以先改文字，但要等它停下来才能发送',
      'edit.replaceHint':
        '发送会用改后的文本替换此条及之后的全部可见消息，并作为新消息发出。注意：这不是删除——AI 看不到被替换的内容，但原文仍保留在本地会话文件（直接翻看会话文件仍能读到），界面不提供恢复。',
      'edit.shortcut': 'Enter 发送 · Shift+Enter 换行 · Esc 取消',
      // 0.80.2：发送被拒（编辑已生效）时的独立重试界面；不把文本放回 composer。
      'edit.retryTitle': '编辑已生效，但新消息尚未发送',
      'edit.retryReason': '发送被拒：{reason}',
      'edit.retrySend': '重试发送',
      'edit.retrySending': '发送中…',
      'edit.retryAbandon': '放弃发送',
      'edit.retryAbandonHint': '放弃发送：保留已生效的编辑，不发送新消息',
      'edit.retryAbandoned': '已放弃发送新消息；编辑保持生效',
      'edit.retryNote':
        '已生效的编辑会保留：被替换内容的原文仍在本地会话文件里（界面不提供恢复）；放弃发送只保留已编辑状态，不会发送新消息。',
      'edit.savingBusy': '当前编辑仍在发送中，请等它完成后再编辑其他消息',
      'done.restore': '恢复完成：重放 {n} 条，跳过不可重放 {s} 条',
      'done.revert': '已回滚，原文可从恢复区放回',
      'done.revertNoRefill': '已回滚，但原文未能放回输入框（会话可能尚未挂载）；可重试或从消息操作面板手动复制',
      errorPrefix: '操作失败：',
      'dock.title': '已回撤 {n} 条消息',
      'dock.titlePending': '{n} 轮待恢复（共 {m} 条仍被回撤）',
      'dock.titleTurns': '已回撤 {n} 条记录',
      'dock.stale': '这条回撤已被后续回撤取代，已从列表移除。',
      'dock.restore': '恢复',
      'dock.restoreHint': '恢复为重放：消息将出现在会话末尾，不会回到原位',
      'dock.restoring': '恢复中…',
      'dock.discardLink': '不再恢复，直接丢弃',
      'dock.discardHint':
        '丢弃所有回撤记录（不只是当前这一段）：这些消息永久不再出现在界面，也不会回到输入框；不可撤销',
      'dock.discardConfirm':
        '将丢弃所有回撤记录（共 {n} 条已回撤消息），不只是当前这一段；之后无法从贴条恢复。内容仍留在会话里，可搜索。',
      'dock.discardYes': '确认丢弃',
      'dock.discardCancel': '取消',
      'dock.discardDone': '已丢弃：不再恢复这段对话',
      'dock.discarding': '丢弃中…',
      'undo.label': '回滚上一条消息',
      'undo.desc': '移除最后一条用户消息，原文回填输入框',
      'undo.done.undo': '已回滚上一条消息',
      'undo.done.redo': '已恢复上一条被回滚的消息',
      'undo.none': '没有可回滚的消息',
      'undo.none.redo': '没有可恢复的回滚',
      'redo.label': '恢复上一条被回滚的消息',
      'redo.desc': '把回滚掉的消息重新放回对话',
      'panel.shadowedBadge': '已回滚',
      'panel.editedBadge': '已编辑替换',
      'panel.hostShadowedBadge': '宿主压缩',
      'panel.turn': '第 {n} 轮',
      'panel.headStats': '{n} 条消息 · {s} 条已回滚',
      'panel.copySessionId': '复制会话 ID',
      'panel.copySessionIdDone': '已复制会话 ID',
      'panel.copySessionIdFail': '复制会话 ID 失败，请手动复制',
      'panel.messages': '消息',
      'panel.trash': '回收站',
      'panel.trashSub': '已删除的会话（可恢复或永久删除）',
      'panel.search': '搜索当前会话',
      'panel.searchHint': '搜索全文，不只是摘要',
      'panel.all': '全部',
      'panel.user': '用户',
      'panel.assistant': '助手',
      'panel.tool': '工具',
      'panel.includeShadowed': '含已隐藏',
      'panel.loading': '正在读取…',
      'panel.loadFail': '读取失败：',
      'panel.partialReadonly':
        '只读：会话日志过大（{size}），仅显示最近 {n} 条消息；回滚/删除/恢复已停用（避免写出错误的遮蔽记录）。',
      'panel.partialUnknown': '只读：会话日志过大，仅显示最近的一部分消息；写操作已停用。',
      'panel.partialReadonlyShort': '只读模式（会话日志过大），不能删除整条会话/分叉。',
      'chip.trash': '回收站 · {n}',
      'chip.trashLoadFail': '回收站读取失败',
      'chip.trashHint': '打开回收站（可恢复或永久删除已删除的会话）',
      'panel.searchFail': '搜索失败：',
      'panel.searchDegraded':
        '部分结果：会话日志派生降级，只搜索了每条消息的前 160 字摘要，已回滚/隐藏状态不可用，全文或较早内容可能搜不到。',
      'panel.empty': '没有可显示的消息。',
      'panel.noMatch': '没有匹配结果。',
      'panel.selectHint': '选择一条消息，查看全文和操作。',
      'panel.detailLoading': '正在读取全文…',
      'panel.shadowed': '已回滚',
      // 0.50.0：恢复重放出的副本（source.replayedFrom）≠ 真人这次说的话。
      // 面板行用徽标 + title/aria 说明，详情区用整句给出原件 seq。
      'panel.replayed': '副本',
      'panel.replayedFrom': '恢复重放出的副本，原件在 seq #{seq}',
      'panel.replayedUnknown': '恢复重放出的副本（原件 seq 未知）',
      'panel.running': '会话正在运行：回滚、删除、分支需先停止。',
      'panel.revert': '回滚到此条',
      'panel.revertHint': '包含此条及其后的可见消息',
      'panel.revertConfirmTitle': '回滚到 #{seq}？',
      // 0.23.0：隐私告知并入确认正文（原 body 37 字 + privacy 56 字 = 93 字，合并后 55 字）。
      // 告知内容一条没少：AI 看不到 / 原文仍在本地文件 / 可恢复。只是不再分两层说。
      'panel.revertConfirmBody':
        '将遮蔽 #{start}–#{end} 共 {n} 条消息（可见 {v} 条）。AI 将看不到它们，但原文仍保留在本地会话文件、可恢复。',
      'panel.deleteConfirmTitle': '仅遮蔽 #{seq}？',
      'panel.timeout': '请求超时（结果未知，请刷新确认后再操作）。',
      // 0.58.0（并发面）：503 不是「会话正在运行」（409，要用户停会话），而是同一个
      // 会话还有写没完成、排队等到超时。前一个写会自己结束，所以文案只说稍后重试。
      'panel.lockBusy': '另一个操作仍在进行，请稍后重试',
      'panel.lockBusyRetrying': '另一个操作仍在进行，正在自动重试一次…',
      'panel.deleteConfirmBody': '将遮蔽这 1 条消息，其他内容不动；日志仍保留，可恢复。',
      'panel.confirmRevert': '确认回滚',
      'panel.confirmDeleteOne': '确认遮蔽',
      'panel.retry': '重试',
      'panel.searching': '搜索中…',
      'panel.deleteSessionImpact': '共 {n} 条消息；移入回收站后 7 天内可恢复。',
      'panel.deleteUnavailable': '会话信息尚未就绪，暂不能删除。',
      'panel.delete': '遮蔽此条',
      'panel.deleteHint': '只遮蔽这一条，其他消息不动',
      'panel.branch': '从此条分叉',
      'panel.branchHint': '复制此条之前的对话到新会话，并把此条原文放回新会话输入框',
      'panel.branchDone': '已分叉：新会话 {id}',
      'panel.textFail': '读取原文失败，无法分叉（不会用摘要代替）。',
      'panel.snippetOnly': '原文读取失败，这里只是前 160 字摘要，不是完整消息。',
      'panel.detailTailWindow': '来自只读尾窗（会话日志过大）：只保证这条消息在窗口内，不代表完整会话上下文。',
      'panel.detailTimeout': '读取全文超时，这里只是前 160 字摘要，不是完整消息。',
      'panel.branchUserOnly': '分叉只对用户消息可用（AI 消息没有可回填的原文）',
      // 0.17.0（冲突 R2）：行为是「复制原文到输入框」，不修改原消息。
      // 旧文案「编辑并重发」暗示会改原消息，实测会误导（发出后是新增一条，
      // 原消息仍在，界面出现两条相似消息）。opencode 也没有消息级编辑。
      'panel.openNew': '打开新会话',
      'panel.revertDone': '回滚已生效',
      'panel.deleteDone': '已遮蔽',
      'panel.count': '共 {n} 条 · 可见 {v} · 已回滚 {s}',
      'panel.deleteSession': '删除整条会话',
      'panel.deleteSessionHint': '移入回收站，7 天内可恢复；其子代理会话会一并删除。请输入标题确认：',
      'panel.cancel': '取消',
      'panel.confirmDelete': '确认删除',
      'panel.deleting': '删除中…',
      'panel.deleted': '会话已移入回收站',
      'panel.deletedDeferred': '会话已移入回收站（宿主重启后才会真正删除文件）',
      'panel.trashEmpty': '回收站是空的。',
      'panel.untitled': '未命名会话',
      'panel.restore': '恢复',
      'panel.purge': '永久删除',
      // 0.56.0（a11y）：回收站每行的两个按钮可见文案完全相同（恢复 / 永久删除），
      // 读屏按名字列按钮时无法区分是哪一条会话 —— 这两条模板给按钮带上标题。
      'panel.restoreEntry': '恢复会话「{title}」',
      'panel.trashSubagent': '子代理会话（随父会话删除）',
      'panel.purgeEntry': '永久删除会话「{title}」',
      'panel.purgeConfirmEntry': '再次点击永久删除会话「{title}」（不可撤销）',
      // 0.42.0（srv-audit D9/D10）：回收站条目异常态（moving=删除中断留孤本；corrupt=清单损坏）
      'panel.trashMoving': '删除中断，仅存副本留作人工恢复',
      'panel.trashCorrupt': '清单损坏，只能永久删除',
      'panel.trashManual': '需人工处理',
      // 0.63.0：宿主仍加载着会话时，永久删除改为「重启后自动完成」。
      'panel.purgeDeferred': '宿主仍加载着这条会话，已标记为「重启宿主后自动删除」',
      'panel.trashPendingMove': '文件仍被宿主占用：重启宿主后可永久删除',
      'panel.trashPendingPurge': '已标记：重启宿主后自动删除',
      'panel.trashManualExpiry': '不会自动清理',
      'panel.purgeConfirm': '再点一次永久删除',
      'panel.restored': '会话已恢复',
      'panel.purged': '回收站条目已永久删除',
      // 0.64.0：宿主仍加载着会话时的强制删除（危险动作，二次确认）+ 设置页分区。
      'panel.forcePurge': '仍然立即删除',
      'panel.forcePurgeConfirm': '再次点击确认强制删除',
      'undo.done.rewind': '已撤销这次回撤（日志未改动）',
      'undo.staged': '已回撤 · 尚未写入日志（可随时撤销）',
      'panel.slowWrite': '仍在写入（大日志较慢，请稍候，不要重复点击）',
      'panel.stageGone': '该待提交动作已不存在（可能已在别处提交或撤销）',
      'panel.stageDropped': '该动作已失效：目标已被其它操作遮蔽，未写入日志',
      'panel.stagePendingRestore': '恢复尚未写入日志（可随时撤销）',
      'panel.stagePendingBare': '回撤中 · 尚未写入日志（可随时撤销）',
      'panel.stagePending': '已回撤 {n} 条 · 尚未写入日志（可随时撤销）',
      'panel.stageCommit': '立即提交',
      'panel.stageCancel': '撤销',
      'panel.stageCommitted': '已提交（写入会话日志）',
      'panel.stageCanceled': '已撤销（日志未改动）',
      'panel.forcePurgeHint': '文件仍被宿主占用；强制删除会立即移除整个会话目录，不可撤销。',
      'panel.purgedForced': '已强制删除（无需重启宿主）',
      'panel.expires': '到期',
      'panel.busy': '处理中…',
      'panel.purgedDirect': '已永久删除（未进入回收站）',
      // 0.79.0：pending steering（next-step 队列）气泡的撤回入口（官方 QueueDock 只覆盖 next-turn）。
      'pending.withdraw': '撤回',
      'pending.withdrawHint': '撤回这条尚未发送的插话（不会写入会话日志）',
      'pending.withdrawing': '撤回中…',
      'pending.done': '已撤回这条待发送插话',
      'pending.gone': '这条插话已发送或已被撤回',
      'pending.unmatched': '找不到对应的待发送插话（可能已发送或已撤回）；请刷新页面后重试',
      'pending.failed': '撤回失败：',
      'pending.failedUnavailable': '当前页面没有活动会话，无法撤回',
    }

    const enDict = {
      'button.title': 'Message ops (revert / delete / branch)',
      'dialog.title': 'Message ops',
      'dialog.cancel': 'Close',
      'slot.revert': 'Revert to here',
      'slot.revertPrivacyHint': 'Revert to here (not deletion: hidden from the AI, but the original text stays in the local session file)',
      'slot.revertRunning': 'The session is running — stop it before reverting',
      'slot.revertUnmatched':
        'Cannot locate this message seq in the log (usually the model-written summary drifted too far from the rendered text) — use the Message ops dialog instead.',
      'slot.forkUnavailable': 'Branch unavailable: the session is running, or the host provides no session/fork',
      // 0.80.0: editing is an independent line (its own edit marker) and no longer
      // reuses the revert path, so the copy no longer mentions reverting.
      'slot.edit': 'Edit & resend',
      'slot.editHint':
        'Opens the editor. Saving replaces this message and every visible message after it with the edited text, then sends the edited text as a new message.',
      'slot.editUnmatched': 'Cannot locate this message seq in the log, so it cannot be edited yet',
      'edit.title': 'Edit & resend',
      'edit.placeholder': 'Edit this message…',
      'edit.cancel': 'Cancel',
      'edit.send': 'Save and send',
      'edit.sending': 'Sending…',
      'edit.sendFailed': 'The edit was applied, but sending was rejected: ',
      'edit.empty': 'Nothing to send — the text is empty',
      'edit.failed': 'Edit failed: ',
      'edit.doneSubmitted': 'Edited; the edited message has been sent',
      'edit.manual': 'Edited; the edited text is in the composer — press Enter to send',
      'edit.manualUnsaved': 'Edited, but the edited text could not be put in the composer — copy it and send it manually',
      'edit.discardedOnSwitch': 'Discarded the unsaved edit on the previous message',
      'edit.targetGone': 'This message was replaced by an edit or deleted; the editor has been closed',
      'edit.targetGoneKept':
        'This message was replaced by an edit or deleted; the editor has been closed and your edits are back in the composer',
      'edit.running': 'The session is running: edit freely, but sending waits until it stops',
      'edit.replaceHint':
        'Sending replaces this message and every visible message after it with the edited text, then sends the edited text as a new message. Note: this is not deletion — the AI will not see the replaced content, but the original text stays in the local session file (still readable by opening that file directly); the UI does not offer restore.',
      'edit.shortcut': 'Enter to send · Shift+Enter for a new line · Esc to cancel',
      // 0.80.2: independent retry UI when the edit was applied but the official
      // prompt was rejected; the edited text never goes back into the composer.
      'edit.retryTitle': 'The edit was applied, but the new message was not sent',
      'edit.retryReason': 'Sending was rejected: {reason}',
      'edit.retrySend': 'Retry sending',
      'edit.retrySending': 'Sending…',
      'edit.retryAbandon': 'Discard sending',
      'edit.retryAbandonHint': 'Discard sending: keep the applied edit and do not send the new message',
      'edit.retryAbandoned': 'Discarded sending the new message; the edit stays applied',
      'edit.retryNote':
        'The applied edit is kept: the original text of replaced content stays in the local session file (the UI does not offer restore). Discarding sending keeps the edited state and does not send a new message.',
      'edit.savingBusy': 'The current edit is still sending; wait for it to finish before editing another message',
      'done.restore': 'Restored: replayed {n}, skipped non-replayable {s}',
      'done.revert': 'Reverted — restore the original from the restore area',
      'done.revertNoRefill':
        'Reverted, but the original text could not be put back in the composer (the view may not be mounted yet); retry or copy it manually from Message Ops',
      errorPrefix: 'Operation failed: ',
      'dock.title': '{n} rolled back messages',
      'dock.titlePending': '{n} pending to restore ({m} still rolled back)',
      'dock.titleTurns': '{n} revert records',
      'dock.stale': 'This revert was superseded by a later one; removed from the list.',
      'dock.restore': 'Restore',
      'dock.restoreHint': 'Restores by replay: messages appear at the end of the session, not in their original place',
      'dock.restoring': 'Restoring…',
      'dock.discardLink': 'Do not restore, discard instead',
      'dock.discardHint':
        'Discards ALL revert records (not just the current section): those messages never return to the transcript or the composer; this cannot be undone',
      'dock.discardConfirm':
        'This discards ALL revert records ({n} reverted messages), not just the current section. They can no longer be restored from the strip. The content stays in the session and remains searchable.',
      'dock.discardYes': 'Discard',
      'dock.discardCancel': 'Cancel',
      'dock.discardDone': 'Discarded: this conversation will not be restored',
      'dock.discarding': 'Discarding…',
      'undo.label': 'Undo last message',
      'undo.desc': 'Remove the last user message and put its original text back into the composer',
      'undo.done.undo': 'Undid the last message',
      'undo.done.redo': 'Restored the last reverted message',
      'undo.none': 'No message to undo',
      'undo.none.redo': 'No revert to redo',
      'redo.label': 'Restore the last reverted message',
      'redo.desc': 'Put the reverted message back into the conversation',
      'panel.shadowedBadge': 'rolled back',
      'panel.editedBadge': 'Edited',
      'panel.hostShadowedBadge': 'Compacted',
      'panel.turn': 'Turn {n}',
      'panel.headStats': '{n} messages · {s} rolled back',
      'panel.copySessionId': 'Copy session ID',
      'panel.copySessionIdDone': 'Session ID copied',
      'panel.copySessionIdFail': 'Copy failed: copy the session ID manually',
      'panel.messages': 'Messages',
      'panel.trash': 'Trash',
      'panel.trashSub': 'Deleted sessions (restore or delete permanently)',
      'panel.search': 'Search this session',
      'panel.searchHint': 'Search full text, not just snippets',
      'panel.all': 'All',
      'panel.user': 'User',
      'panel.assistant': 'Assistant',
      'panel.tool': 'Tool',
      'panel.includeShadowed': 'Include hidden',
      'panel.loading': 'Loading…',
      'panel.loadFail': 'Failed to load: ',
      'panel.partialReadonly':
        'Read-only: the session log is too large ({size}); showing the newest {n} messages. Revert/delete/restore are disabled to avoid writing an incorrect shadow record.',
      'panel.partialUnknown':
        'Read-only: the session log is too large; showing only the newest messages. Write actions are disabled.',
      'panel.partialReadonlyShort': 'Read-only mode (session log too large): deleting the whole session or forking is disabled.',
      'chip.trash': 'Trash · {n}',
      'chip.trashLoadFail': 'Trash failed to load',
      'chip.trashHint': 'Open the trash to restore or permanently delete deleted sessions',
      'panel.searchFail': 'Search failed: ',
      'panel.searchDegraded':
        'Partial results: session derivation degraded; only the first 160 characters of each message snippet were searched and shadow state is unavailable, so full text or older content may be missing.',
      'panel.empty': 'No messages to show.',
      'panel.noMatch': 'No matches.',
      'panel.selectHint': 'Pick a message to see its full text and actions.',
      'panel.detailLoading': 'Loading full text…',
      'panel.shadowed': 'reverted',
      'panel.replayed': 'replay',
      'panel.replayedFrom': 'Copy replayed by restore; the original is at seq #{seq}',
      'panel.replayedUnknown': 'Copy replayed by restore (original seq unknown)',
      'panel.running': 'Session is running: stop it before revert, delete, or branch.',
      'panel.revert': 'Revert to here',
      'panel.revertHint': 'Includes this message and all visible messages after it',
      'panel.revertConfirmTitle': 'Revert to #{seq}?',
      'panel.revertConfirmBody':
        'Shadows {n} messages (#{start}–#{end}, {v} visible). The AI will no longer see them, but the original text stays in the local session file and can be restored.',
      'panel.deleteConfirmTitle': 'Hide only #{seq}?',
      'panel.timeout': 'Request timed out (result unknown — refresh before retrying).',
      // 0.58.0 (concurrency): 503 means another write on this session is still running
      // (queue wait timed out) — not the 409 "session is running" state conflict.
      'panel.lockBusy': 'Another message operation is still running; retry in a moment.',
      'panel.lockBusyRetrying': 'Another message operation is still running — retrying once…',
      'panel.deleteConfirmBody': 'This shadows this one message; everything else stays. The log stays append-only and can be restored.',
      'panel.confirmRevert': 'Confirm revert',
      'panel.confirmDeleteOne': 'Confirm hide',
      'panel.retry': 'Retry',
      'panel.searching': 'Searching…',
      'panel.deleteSessionImpact': 'Total {n} messages; recoverable from trash for 7 days.',
      'panel.deleteUnavailable': 'Session details are not ready yet; deletion is disabled.',
      'panel.delete': 'Hide this',
      'panel.deleteHint': 'Shadows only this message',
      'panel.branch': 'Fork from here',
      'panel.branchHint': 'Copy the conversation above this message into a new session and put this message back in the new composer',
      'panel.branchDone': 'Forked: {id}',
      'panel.textFail': 'Could not read the original text; branch cancelled (a snippet is never used).',
      'panel.snippetOnly': 'The full text could not be loaded; this is only the first 160 characters.',
      'panel.detailTailWindow':
        'From the read-only tail window (the session log is too large): this message is inside the window, but the surrounding session context is not complete.',
      'panel.detailTimeout': 'Timed out loading the full text; this is only the first 160 characters.',
      'panel.branchUserOnly': 'Fork works on user messages only (assistant messages have no text to hand back)',
      'panel.openNew': 'Open new session',
      'panel.revertDone': 'Revert applied',
      'panel.deleteDone': 'Hidden',
      'panel.count': 'Total {n} · visible {v} · shadowed {s}',
      'panel.deleteSession': 'Delete whole session',
      'panel.deleteSessionHint': 'Moves it to trash for 7 days (subagent sessions are deleted too). Type the title to confirm:',
      'panel.cancel': 'Cancel',
      'panel.confirmDelete': 'Delete',
      'panel.deleting': 'Deleting…',
      'panel.deleted': 'Session moved to trash',
      'panel.deletedDeferred': 'Session moved to trash (files are purged after the host restarts)',
      'panel.trashEmpty': 'Trash is empty.',
      'panel.untitled': 'Untitled session',
      'panel.restore': 'Restore',
      'panel.purge': 'Delete forever',
      // 0.56.0 (a11y): both per-entry buttons carry identical visible words (Restore /
      // Delete forever), so a screen reader listing buttons cannot tell which session an
      // entry belongs to. These templates put the title into the name of each button.
      'panel.restoreEntry': 'Restore session "{title}"',
      'panel.trashSubagent': 'Subagent session (deleted with its parent)',
      'panel.purgeEntry': 'Delete session "{title}" forever',
      'panel.purgeConfirmEntry': 'Click again to delete session "{title}" forever (cannot be undone)',
      'panel.trashMoving': 'Delete was interrupted; the only copy is kept for manual recovery',
      'panel.trashCorrupt': 'Manifest is corrupt; only deleting forever is possible',
      'panel.trashManual': 'Needs manual handling',
      'panel.purgeDeferred': 'The host still has this session loaded — marked for deletion after the host restarts',
      'panel.trashPendingMove': 'Files are still held by the host: restart the host to delete permanently',
      'panel.trashPendingPurge': 'Marked: deleted automatically after the host restarts',
      'panel.trashManualExpiry': 'never auto-purged',
      'panel.purgeConfirm': 'Click again to delete forever',
      'panel.restored': 'Session restored',
      'panel.purged': 'Trash entry permanently deleted',
      'panel.forcePurge': 'Delete now anyway',
      'panel.forcePurgeConfirm': 'Click again to force deletion',
      'undo.done.rewind': 'Rollback cancelled (the log was not changed)',
      'undo.staged': 'Rolled back · not written yet (you can undo)',
      'panel.slowWrite': 'Still writing (large logs take longer; please wait, do not click again)',
      'panel.stageGone': 'That pending action no longer exists (committed or undone elsewhere)',
      'panel.stageDropped': 'Action expired: the target was already hidden by another operation; nothing was written',
      'panel.stagePendingRestore': 'Restore not written yet (you can undo)',
      'panel.stagePendingBare': 'Rolling back · not written yet (you can undo)',
      'panel.stagePending': 'Rolled back {n} message(s) · not written yet (you can still undo)',
      'panel.stageCommit': 'Commit now',
      'panel.stageCancel': 'Undo',
      'panel.stageCommitted': 'Committed to the session log',
      'panel.stageCanceled': 'Undone (the log was not changed)',
      'panel.forcePurgeHint': 'The files are still held by the host; forcing removes the whole session directory now and cannot be undone.',
      'panel.purgedForced': 'Force-deleted (no host restart needed)',
      'panel.expires': 'expires',
      'panel.busy': 'Working…',
      'panel.purgedDirect': 'Permanently deleted (not moved to trash)',
      'pending.withdraw': 'Withdraw',
      'pending.withdrawHint': 'Withdraw this pending message before it is sent (does not edit the session log)',
      'pending.withdrawing': 'Withdrawing…',
      'pending.done': 'Withdrew the pending message',
      'pending.gone': 'This message has already been sent or withdrawn',
      'pending.unmatched': 'Could not match this pending message (it may have been sent or withdrawn); refresh and try again',
      'pending.failed': 'Withdraw failed: ',
      'pending.failedUnavailable': 'No active session on this page; cannot withdraw',
    }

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
    // 0.80.3（P2-8）：同会话可能同时挂载多个 MsgSlotActions / RevertDock 实例，
    // 它们共享同一个 InputActions 对象。只按值相等删除会让任一实例卸载就清空
    // 整条登记；这里按「会话 → 实例 → 引用计数」记录存活实例，当前值取最近
    // 仍存活的实例（最新挂载优先，卸载后回退到仍在挂载的旧实例）。
    var __inputActionsLive = new Map()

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

    /** 依据存活实例表刷新当前会话的当前 InputActions（空表时删除键）。 */
    function syncInputActionsCurrent(key) {
      const live = __inputActionsLive.get(key)
      if (!live || live.size === 0) {
        __inputActionsLive.delete(key)
        __inputActionsBySession.delete(key)
        return
      }
      let latest = null
      for (const instance of live.keys()) latest = instance
      if (latest) __inputActionsBySession.set(key, latest)
      else __inputActionsBySession.delete(key)
    }

    /** 捕获：会话挂载时登记它自己的 InputActions。 */
    function rememberInputActions(sessionId, inputActions) {
      if (!inputActions || typeof inputActions.setDraft !== 'function') return
      const key = sessionKeyOf(sessionId)
      if (key == null) return
      let live = __inputActionsLive.get(key)
      if (!live) {
        live = new Map()
        __inputActionsLive.set(key, live)
      }
      const count = live.get(inputActions) || 0
      // 重新登记视为最新挂载：先删再插，保持 Map 插入序即「最近挂载」顺序。
      if (live.has(inputActions)) live.delete(inputActions)
      live.set(inputActions, count + 1)
      syncInputActionsCurrent(key)
    }

    /** 卸载：引用计数归零才移除该实例；不会影响同会话仍在挂载的其它实例。 */
    function forgetInputActions(sessionId, inputActions) {
      const key = sessionKeyOf(sessionId)
      if (key == null) return
      const live = __inputActionsLive.get(key)
      if (!live || !live.has(inputActions)) return
      const count = live.get(inputActions)
      if (count > 1) live.set(inputActions, count - 1)
      else live.delete(inputActions)
      syncInputActionsCurrent(key)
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
    // 唯一数据源：回收站芯片（88-trash-chip）的 TrashIcon。
    const TRASH_PATH =
      'M5.5 4.5h5M3.5 4.5h9M4.5 4.5V3a.5.5 0 0 1 .5-.5h5a.5.5 0 0 1 .5.5v1.5M5 4.5v8a.5.5 0 0 1-.5.5h-.5a.5.5 0 0 1-.5-.5V4.5M11 4.5v8M7 6.5v4M9 6.5v4'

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
          '.mopsTrashStale{border-color:var(--dsw-alias-state-error-primary,#c63b32)}',
          '.mopsTrashWarn{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-state-error-primary,#e5484d);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 75%,#000);color:#fff;font-size:10px;font-weight:600;line-height:1;flex:none}',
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
          '.mopsTurnTag{font-size:9.5px;line-height:11px;color:var(--dsw-alias-label-secondary,#61666b);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
          '.mopsRow.turnStart::before{content:\'\';position:absolute;left:6px;right:6px;top:0;height:1px;background:var(--dsw-alias-border-l2,rgba(128,128,128,.22))}',
          '.mopsPanelTitle{font-size:14px;font-weight:600;line-height:20px;letter-spacing:0;margin:0;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
          '.mopsPanelSubWrap{display:flex;align-items:center;gap:6px;margin-top:4px;min-width:0}',
          '.mopsPanelIdChip{display:inline-flex;align-items:center;gap:5px;max-width:100%;height:20px;padding:0 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-secondary,#61666b);font-size:10.5px;line-height:18px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
          '.mopsPanelIdChip:hover{color:var(--dsw-alias-label-secondary,#61666b);background:var(--dsw-alias-interactive-bg-hover,rgba(15,17,21,.06))}',
          '.mopsPanelSubHint{font-size:11px;color:var(--dsw-alias-label-secondary,#61666b);white-space:nowrap}',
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
          '.mopsSeq{font-size:10.5px;color:var(--dsw-alias-label-secondary,#61666b);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums}',
          '.mopsRole{display:flex;align-items:center;gap:5px;width:100%;font-size:11px;color:var(--dsw-alias-label-secondary,#61666b);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
          '.mopsRole::before{content:\'\';width:6px;height:6px;border-radius:999px;flex:none;background:var(--dsw-alias-label-tertiary,#b8b8bc)}',
          '.mopsRole[data-role="user"]::before{background:var(--dsw-alias-state-business-primary,#4d6bfe)}',
          '.mopsRole[data-role="assistant"]::before{background:var(--dsw-alias-state-success-primary,#12a150)}',
          '.mopsRole[data-role="tool"]::before{background:var(--dsw-alias-state-warning-primary,#d97706)}',
          '.mopsSnippet{font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-primary,#0f1115);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
          '.mopsClock{font-size:10.5px;color:var(--dsw-alias-label-secondary,#61666b);font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap}',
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
          '@supports (color:color-mix(in srgb,red 50%,blue)){.mopsBanner.warn{color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#9a6500) 55%,var(--dsw-alias-label-primary,#0f1115))}.mopsBanner.err{color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c63b32) 55%,var(--dsw-alias-label-primary,#0f1115))}.mopsBanner.ok{color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2f7d4a) 55%,var(--dsw-alias-label-primary,#0f1115))}.mopsPartial{color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#9a6500) 55%,var(--dsw-alias-label-primary,#0f1115));border-left-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#9a6500) 55%,var(--dsw-alias-label-primary,#0f1115))}.mopsAction.danger,.mopsDanger{color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c63b32) 55%,var(--dsw-alias-label-primary,#0f1115))}}',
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

    // ══ 30-panel · 操作面板（列表 / 全文预览 / 回撤 / 删除 / 分叉 / 会话删除） ══

    /**
     * 0.80.7：复制文本到剪贴板（面板会话 ID chip）。优先 navigator.clipboard，
     * 权限拒绝/非安全上下文时回退旧式 execCommand('copy')，临时 textarea 无论
     * 成功失败都在 finally 移除，不残留 DOM 节点。
     * @param value - 要复制的文本
     * @returns 成功 resolve；两条路径都失败时 reject
     */
    async function copyTextWithFallback(value) {
      const text = String(value)
      let clipboardError = null
      const clip =
        (typeof window !== 'undefined' && window && window.navigator && window.navigator.clipboard) ||
        (typeof navigator !== 'undefined' && navigator && navigator.clipboard) ||
        null
      if (clip && typeof clip.writeText === 'function') {
        try {
          await clip.writeText(text)
          return
        } catch (error) {
          clipboardError = error
        }
      }
      const doc = typeof document !== 'undefined' ? document : null
      if (!doc || !doc.body || typeof doc.createElement !== 'function') {
        throw clipboardError || new Error('clipboard unavailable')
      }
      const area = doc.createElement('textarea')
      area.value = text
      if (typeof area.setAttribute === 'function') area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.top = '0'
      area.style.left = '-9999px'
      area.style.opacity = '0'
      let attached = false
      try {
        doc.body.appendChild(area)
        attached = true
        if (typeof area.focus === 'function') {
          try {
            area.focus()
          } catch {
            /* 聚焦失败仍尝试 execCommand */
          }
        }
        if (typeof area.select === 'function') area.select()
        const copied = typeof doc.execCommand === 'function' && doc.execCommand('copy')
        if (!copied) throw clipboardError || new Error('copy refused')
      } finally {
        if (attached) {
          try {
            if (area.parentElement === doc.body) doc.body.removeChild(area)
            else if (typeof area.remove === 'function') area.remove()
          } catch {
            try {
              doc.body.removeChild(area)
            } catch {
              /* 已移除 */
            }
          }
        }
      }
    }
    /**
     * 面板 Esc 的分层决策：busy 期间忽略 → 先退确认层 → 再清搜索 → 最后才关面板。
     * 抽成纯函数是为了能真执行断言（原先埋在 onKey 闭包里，零测试）。
     * @param {{busy: boolean, confirmDelete: boolean, confirmAction: string|null, query: string}} state
     * @returns {'ignore'|'closeConfirm'|'cancelAction'|'clearQuery'|'close'}
     */
    function panelEscapeAction(state) {
      const s = state || {}
      if (s.busy) return 'ignore'
      if (s.confirmDelete) return 'closeConfirm'
      if (s.confirmAction) return 'cancelAction'
      if (s.query && String(s.query).trim()) return 'clearQuery'
      return 'close'
    }

    /**
     * 0.80.17：元素能否作为面板关闭时的焦点归还目标（已卸载 / 失能 / 隐藏的不算）。
     * 与 merged client 的 `canRestoreFocus` 同口径：移动端触摸点按不会先把焦点
     * 交给按钮，因此打开入口必须显式传入触发元素，并在这里做可用性校验。
     * @param {*} el 候选元素
     * @returns {boolean}
     */
    function canRestorePanelFocus(el) {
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

    /**
     * 遮蔽归属三分：回滚/删除（revert）、编辑替换（edit）、宿主压缩/重写（host）。
     * 旧 payload 缺 `ownShadowed` 且 `shadowed=true` 时回退为 revert；只有显式
     * `ownShadowed:false` 才归 host。
     * @param {{shadowed?: boolean, editShadowed?: boolean, ownShadowed?: boolean}|null} m
     * @returns {'edit'|'revert'|'host'|null}
     */
    function shadowKindOf(m) {
      if (!m || m.shadowed !== true) return null
      if (m.editShadowed === true) return 'edit'
      if (m.ownShadowed === true || m.ownShadowed === undefined) return 'revert'
      return 'host'
    }

    /**
     * 行徽标的本地化文案。
     * @param {(key: string) => string} t 字典函数
     * @param {'edit'|'revert'|'host'|null} kind 归属
     * @returns {string}
     */
    function shadowBadgeText(t, kind) {
      if (kind === 'edit') return t('panel.editedBadge')
      if (kind === 'host') return t('panel.hostShadowedBadge')
      return t('panel.shadowedBadge')
    }

    /**
     * 详情 meta 的本地化文案（revert 用详情词 `panel.shadowed`）。
     * @param {(key: string) => string} t 字典函数
     * @param {'edit'|'revert'|'host'|null} kind 归属
     * @returns {string}
     */
    function shadowDetailText(t, kind) {
      if (kind === 'edit') return t('panel.editedBadge')
      if (kind === 'host') return t('panel.hostShadowedBadge')
      return t('panel.shadowed')
    }

    /**
     * 嵌套确认层的**背景隔离**：沿 `layer → root` 的祖先链，把每一层里不在链上的
     * 兄弟节点设 `inert` + `aria-hidden="true"`，链本身（含确认层）保持可用。
     *
     * 为什么不直接隐藏「面板内容容器」：整会话删除确认层是容器外的覆盖层，直接
     * 隐藏内容容器即可；但单条动作确认层是详情区里**就地展开**的行内块，整体隐藏
     * 内容容器会连它一起废掉。逐层隐藏兄弟是两种层级的统一做法，且不改任何布局
     * （`inert` / `aria-hidden` 都不产生盒子，也不改变尺寸与滚动）。
     *
     * 每个节点先记录原值，返回的还原函数逐节点精确恢复：原先没有属性的移除属性，
     * 原先有值的原样写回（包括 `aria-hidden="false"` 这种显式值）。
     * @param {Element} layer 确认层根节点
     * @param {Element} root 隔离范围的根；root 本身不会被隐藏，也不向上越界
     * @returns {null|(() => void)} 还原函数；layer 不在 root 内时返回 null（不动 DOM）
     */
    function isolateOutsideChain(layer, root) {
      if (!layer || !root || layer === root) return null
      const chain = new Set()
      let el = layer
      while (el && el !== root) {
        chain.add(el)
        el = el.parentElement
      }
      // layer 不在 root 子树里（或 DOM 尚未提交）：什么都不做，绝不误伤别处节点。
      if (el !== root || chain.size === 0) return null
      const hidden = []
      for (const node of chain) {
        const parent = node.parentElement
        if (!parent || !parent.children) continue
        for (const sib of Array.from(parent.children)) {
          if (sib === node || chain.has(sib)) continue
          hidden.push({
            node: sib,
            inert: sib.getAttribute('inert'),
            aria: sib.getAttribute('aria-hidden'),
          })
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

    /**
     * 「这行是恢复重放出的副本」的说明文案：行 title / aria-label / 详情区共用一句。
     * 旧日志的副本可能没有来源 seq（服务端显式落 null），此时说「未知」，不伪造 #null。
     * @param {(key: string, vars?: object) => string} t 字典函数
     * @param {number|null|undefined} from 原件 seq（服务端 `replayedFrom`）
     * @returns {string} 本地化说明
     */
    function replayCopyText(t, from) {
      return Number.isSafeInteger(from) ? t('panel.replayedFrom', { seq: String(from) }) : t('panel.replayedUnknown')
    }

    /**
     * 行可访问名称里的角色词。可见列仍用 U/A/T 单字母代码（宽度预算不变），
     * 但读屏在中文界面里念英文 "user/assistant" 是外语噪音 —— 用字典词。
     * 未知角色原样透出：宁可念英文，也不静默吞掉一个角色。
     * @param {(key: string) => string} t 字典函数
     * @param {string} role 行角色
     * @returns {string} 本地化角色词
     */
    function roleLabel(t, role) {
      if (role === 'user') return t('panel.user')
      if (role === 'assistant') return t('panel.assistant')
      if (role === 'tool') return t('panel.tool')
      return role || ''
    }

    // 副本徽标是行内 span：字号/颜色/边框全部沿用面板既有 --dsw-* 令牌与 10px 刻度，
    // 不声明高度、不用绝对定位 —— 虚拟行高（PANEL_ROW_H=46px）必须保持不变。
    const REPLAY_BADGE_STYLE = {
      display: 'inline-block',
      flex: 'none',
      marginRight: 6,
      padding: '0 4px',
      border: '1px solid var(--dsw-alias-border-l2,#d8d8d8)',
      fontSize: 10,
      lineHeight: 1,
      color: 'var(--dsw-alias-label-secondary,#6b6b70)',
      whiteSpace: 'nowrap',
      verticalAlign: 'middle',
    }

    /**
     * 回收站动作失败里，哪些 HTTP 状态说明「本地这一行已经不是服务端的事实」。
     *
     * 回收站列表是**快照**：条目可能已被别的客户端恢复/永久删除（404，服务端若改用
     * Gone 语义则是 410），或已不可操作（409：清单损坏、恢复中断、宿主仍占用）。
     * 这类错误只报横幅不重拉，本端就会留下一行「点了必报错」的死行，用户反复点
     * 也永远失败。500 / 网络 / 超时是暂时性错误，列表本身仍然有效 —— 重拉只会
     * 把好数据换成错误态，故不重拉。
     */
    const isTrashEntryStale = reason => {
      const status = reason && reason.status
      return status === 404 || status === 409 || status === 410
    }

    /**
     * 校验并归一服务端 stage 摘要（0.80.6）。
     * 非对象 / 未知 kind / 非安全整数 seq 的响应一律视为「没有 stage」，
     * 不得渲染待提交横幅、提交按钮或把未知 kind 当成 revert 叠加到行表。
     * @param {*} stage 服务端 `stage` 字段
     * @returns {object|null}
     */
    const normalizeStaged = stage => {
      if (!stage || typeof stage !== 'object' || Array.isArray(stage)) return null
      const kind = stage.kind === 'revert' || stage.kind === 'delete' || stage.kind === 'restore' ? stage.kind : null
      if (!kind || !Number.isSafeInteger(stage.seq)) return null
      return {
        ...stage,
        kind,
        seq: stage.seq,
        upToSeq: Number.isSafeInteger(stage.upToSeq) ? stage.upToSeq : null,
      }
    }

    function OpsPanel(props) {
      const t = (props && props.t) || __t
      useLocaleRevision()
      const [open, setOpen] = useState(false)
      const [target, setTarget] = useState(null)
      const [state, setState] = useState('idle')
      const [loadError, setLoadError] = useState(null)
      const [messages, setMessages] = useState([])
      // 0.52.0：超大会话的只读尾窗（服务端 `partialReason:'log-too-large'`）。
      const [partialInfo, setPartialInfo] = useState(null)
      const [query, setQuery] = useState('')
      const [role, setRole] = useState('all')
      const [includeShadowed, setIncludeShadowed] = useState(false)
      const [picked, setPicked] = useState(null)
      const [detail, setDetail] = useState('')
      const [detailState, setDetailState] = useState('idle')
      // 0.55.0：这条全文是否来自只读尾窗（会话日志过大）。只加提示，不改变可用性。
      const [detailTailWindow, setDetailTailWindow] = useState(false)
      // MED-5：detail 是**全文**还是 snippet 回退？只有全文才允许就地编辑（笔）。
      const [tab, setTab] = useState('messages')
      const [hits, setHits] = useState(null)
      const [searching, setSearching] = useState(false)
      const [searchError, setSearchError] = useState(null)
      // 0.80.5：搜索响应 partialReason（如 derive-degraded）专用提示；与消息列表的
      // partialInfo 分开管理，避免互相覆盖。
      const [searchPartial, setSearchPartial] = useState(null)
      const [searchEpoch, setSearchEpoch] = useState(0)
      const [trash, setTrash] = useState([])
      const [trashState, setTrashState] = useState('idle')
      const [trashError, setTrashError] = useState(null)
      const [confirmDelete, setConfirmDelete] = useState(false)
      const [confirmTitle, setConfirmTitle] = useState('')
      const [deleteError, setDeleteError] = useState(null)
      const [confirmAction, setConfirmAction] = useState(null)
      // 0.66.0（opencode 级回撤）：服务端 stage 支持与当前待提交动作。
      // `stageSupported` 由 `/messages` 响应探测（旧服务端没有该字段 → 走原有直接写路径）。
      const [stageSupported, setStageSupported] = useState(false)
      const [staged, setStaged] = useState(null)
      const [purgeId, setPurgeId] = useState(null)
      // 0.64.0：回收站「延后删除」后的强制出口 —— 记住是哪一条 + 是否已进入确认态。
      const [deferredPurge, setDeferredPurge] = useState(null)
      const [forceArm, setForceArm] = useState(null)
      const [childId, setChildId] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState(null)
      // 0.33.3（ui-live P2-2）：动作错误与加载错误分开。旧实现共用一个 error，
      // 1s 后的静默重查成功会 setError(null)，把刚显示的 409 横幅清掉。
      const [actionError, setActionError] = useState(null)
      const [done, setDone] = useState('')
      // 0.56.0（a11y）：只有「面板内横幅」这一条反馈通道的结果（恢复/永久删除）才写这里
      // —— 回滚/分叉/删除另有 toast 播报，再写一遍就是同一结果播两次。
      const [announce, setAnnounce] = useState('')
      const [scrollTop, setScrollTop] = useState(0)
      const [viewport, setViewport] = useState(480)
      const listRef = useRef(null)
      const scrollRaf = useRef(null)
      const scrollRafCancelRef = useRef(null)
      const panelTimersRef = useRef(new Set())
      // 0.80.7：同帧多次 scroll 只排一次 rAF，但必须使用最后一次滚动位置。
      const scrollTopLatestRef = useRef(0)
      const searchRef = useRef(null)
      const panelRef = useRef(null)
      const scrimRef = useRef(null)
      const confirmRef = useRef(null)
      const actionConfirmRef = useRef(null)
      const triggerRef = useRef(null)
      const deleteBtnRef = useRef(null)
      const revertBtnRef = useRef(null)
      const deleteOneBtnRef = useRef(null)
      const detailReq = useRef(0)
      const loadSeqRef = useRef(0)
      const trashSeqRef = useRef(0)
      const searchSeqRef = useRef(0)
      const runningRecheckRef = useRef([])
      const openRef = useRef(false)
      const sessionRef = useRef(null)
      /** 外部广播触发的重拉：这次结果要用来纠正选中/详情（本站写操作不纠正）。 */
      const reconcileRef = useRef(false)
      const pickedRef = useRef(null)
      const roleRef = useRef('all')
      const includeShadowedRef = useRef(false)
      const queryRef = useRef('')
      const tabRef = useRef('messages')
      /** 外部（其它标签页）删除本面板会话时用的关闭出口（见 xtab 订阅）。 */
      const closeRef = useRef(null)
      openRef.current = open
      sessionRef.current = target && target.sessionId ? target.sessionId : null
      pickedRef.current = picked
      roleRef.current = role
      includeShadowedRef.current = includeShadowed
      queryRef.current = query
      tabRef.current = tab

      const clearRunningRechecks = useCallback(() => {
        for (const timer of runningRecheckRef.current) clearTimeout(timer)
        runningRecheckRef.current = []
      }, [])
      /** 0.80.8：取消已排程的滚动合批帧（rAF 或老宿主 setTimeout 兜底）。 */
      const cancelScrollFrame = useCallback(() => {
        const cancel = scrollRafCancelRef.current
        scrollRafCancelRef.current = null
        scrollRaf.current = null
        if (typeof cancel !== 'function') return
        try {
          cancel()
        } catch {
          /* 取消失败不影响后续状态 */
        }
      }, [])
      /** 0.80.8：面板内短延时定时器登记；关闭/切会话/卸载时统一清理，且关闭后不再执行。 */
      const schedulePanelTimer = useCallback((fn, ms) => {
        const id = setTimeout(() => {
          panelTimersRef.current.delete(id)
          if (!openRef.current) return
          fn()
        }, ms)
        panelTimersRef.current.add(id)
        return id
      }, [])
      const clearPanelTimers = useCallback(() => {
        for (const timer of panelTimersRef.current) clearTimeout(timer)
        panelTimersRef.current.clear()
      }, [])
      /** 当前查询的 hits 已失效但不需要立刻重跑（等待随后的 loadMessages 成功再 bump epoch）。 */
      const markSearchStale = useCallback(() => {
        if (!queryRef.current.trim() || tabRef.current !== 'messages') return
        setHits(null)
        setSearchError(null)
        setSearchPartial(null)
        setSearching(true)
      }, [])
      /** 数据发生变化：立即清掉当前查询的旧 hits 并重跑当前查询。 */
      const invalidateSearchHits = useCallback(() => {
        if (!queryRef.current.trim() || tabRef.current !== 'messages') return
        setHits(null)
        setSearchError(null)
        setSearchPartial(null)
        setSearching(true)
        setSearchEpoch(n => n + 1)
      }, [])

      useEffect(
        () => () => {
          clearRunningRechecks()
          clearPanelTimers()
          cancelScrollFrame()
        },
        [clearRunningRechecks, clearPanelTimers, cancelScrollFrame],
      )

      useEffect(() => {
        ensurePanelStyle()
        const handler = e => {
          const d = e && e.detail ? e.detail : {}
          // 0.80.17：优先采用入口显式传入的实际触发元素（触摸点按不一定聚焦按钮），
          // 不可用时才回退 document.activeElement；旧事件无 trigger 保持原行为。
          const detailTrigger = d.trigger && canRestorePanelFocus(d.trigger) ? d.trigger : null
          const captureTrigger = () => {
            if (detailTrigger) {
              triggerRef.current = detailTrigger
              return
            }
            const active = document.activeElement
            if (!panelRef.current || !panelRef.current.contains(active)) {
              triggerRef.current = active && canRestorePanelFocus(active) ? active : null
            }
          }
          // 0.54.0：回收站专用入口（shell.overlay 的胶囊）。没有 sessionId ——
          // 最后一个会话被删掉后用户也需要能进回收站把它恢复回来。
          if (d.trashOnly === true) {
            loadSeqRef.current += 1
            trashSeqRef.current += 1
            detailReq.current += 1
            searchSeqRef.current += 1
            clearRunningRechecks()
            clearPanelTimers()
            cancelScrollFrame()
            setTarget(null)
            setOpen(true)
            setTab('trash')
            setState('idle')
            setMessages([])
            setPartialInfo(null)
            setHits(null)
            setSearching(false)
            setSearchError(null)
            setSearchPartial(null)
            setPicked(null)
            setDetail('')
            setDetailState('idle')
            setTrashState('idle')
            setTrashError(null)
            setConfirmDelete(false)
            setConfirmAction(null)
            setPurgeId(null)
            setStaged(null)
            setStageSupported(false)
            setDeferredPurge(null)
            setForceArm(null)
            setError(null)
            setActionError(null)
            setDone('')
            setAnnounce('')
            scrollTopLatestRef.current = 0
            setScrollTop(0)
            captureTrigger()
            return
          }
          if (typeof d.sessionId !== 'string' || d.sessionId === '') return
          captureTrigger()
          notePanelSessionSwitch()
          loadSeqRef.current += 1
          trashSeqRef.current += 1
          detailReq.current += 1
          searchSeqRef.current += 1
          clearRunningRechecks()
          clearPanelTimers()
          cancelScrollFrame()
          setTarget({
            sessionId: d.sessionId,
            title: typeof d.title === 'string' ? d.title : null,
            running: d.running === true,
          })
          setOpen(true)
          setState('loading')
          setLoadError(null)
          setMessages([])
          setPartialInfo(null)
          setHits(null)
          setSearching(false)
          setSearchError(null)
          setSearchPartial(null)
          setQuery('')
          setRole('all')
          setIncludeShadowed(false)
          setPicked(null)
          setDetail('')
          setDetailState('idle')
          setTab('messages')
          setTrash([])
          setTrashState('idle')
          setTrashError(null)
          setConfirmDelete(false)
          setConfirmTitle('')
          setDeleteError(null)
          setConfirmAction(null)
          setPurgeId(null)
          setStaged(null)
          setStageSupported(false)
          setDeferredPurge(null)
          setForceArm(null)
          setChildId(null)
          setError(null)
          setActionError(null)
          setDone('')
          setAnnounce('')
          scrollTopLatestRef.current = 0
          setScrollTop(0)
        }
        window.addEventListener(EVENT, handler)
        return () => window.removeEventListener(EVENT, handler)
      }, [clearRunningRechecks, clearPanelTimers, cancelScrollFrame])

      // 0.33.3（ui-live P1-2）：面板是独立 slot，拿不到 sessionId；会话切换由 dock
      // 广播。继续开着等于「界面已是 B、面板还对 A 执行 revert/delete」——直接关闭。
      useEffect(() => {
        const onSession = e => {
          const next = e && e.detail ? e.detail.sessionId : null
          const cur = sessionRef.current
          if (!next || !cur) return
          if (bareSessionId(next) !== bareSessionId(cur)) {
            notePanelSessionSwitch()
            loadSeqRef.current += 1
            trashSeqRef.current += 1
            detailReq.current += 1
            clearRunningRechecks()
            clearPanelTimers()
            cancelScrollFrame()
            searchSeqRef.current += 1
            setOpen(false)
            setTarget(null)
            setStaged(null)
            setStageSupported(false)
            setDeferredPurge(null)
            setForceArm(null)
            setHits(null)
            setSearching(false)
            setSearchError(null)
            setSearchPartial(null)
            setPartialInfo(null)
          }
        }
        window.addEventListener(SESSION_EVENT, onSession)
        return () => window.removeEventListener(SESSION_EVENT, onSession)
      }, [clearRunningRechecks, clearPanelTimers, cancelScrollFrame])

      const sid = target && target.sessionId
      // PA-1：409 会把 target.running 锁成 true；面板没有轮询 → 用户停掉会话后按钮仍全灰。
      // overlay 槽不保证有 useSessions，故用有限次重查：1s/3s/8s 各拉一次 /messages，
      // loadMessages 会把 running 同步回权威值（停下来了就自动解锁）。

      const loadMessages = useCallback(
        async quiet => {
          if (!sid) return
          const requestId = ++loadSeqRef.current
          const requestSid = sid
          if (!quiet) {
            setState('loading')
            setLoadError(null)
          }
          try {
            // 0.58.0（since 增量）：同一会话重复打开只拉新增行。`loadPanelMessages`
            // 负责「带 since / 增量合并 / 失败或 full:true 降级为一次全量」，
            // 这里拿到的 `rows` 永远是**完整**行表（面板的统计/虚拟滚动/影响面都
            // 按全表算），`data` 仍是服务端响应（running/partial/session 从这里读）。
            const loaded = await loadPanelMessages(requestSid)
            if (requestId !== loadSeqRef.current || !loaded || loaded.stale === true) return
            const { data, rows: rawRows } = loaded
            const dataStage = normalizeStaged(data && data.stage)
            // 0.66.2：stage 由服务端下发摘要、客户端本地叠加（不破坏 since 增量）。
            const rows = applyStageToRows(rawRows, dataStage)
            setMessages(rows)
            // 0.66.0：服务端是否支持 stage（决定走「即时 stage」还是「直接写」）。
            // 0.66.5（F18）：每次加载都**按响应重设**（不只在 true 时置位）——
            // 切到另一个服务端/另一个宿主时能力标记必须跟着变，否则会一直走 stage 路径。
            setStageSupported(!!(data && data.stageSupported === true))
            // 每次打开/刷新都向服务端确认一次 stage 状态（`/messages` 里那份可能是
            // 增量响应里省略的，不能只靠它）。
            // 0.66.4（F7）：这次探测的**发起时刻**。若期间用户在本地新建了 stage
            //（`localStageAtRef` 更新），迟到的「没有 stage」响应不得把横幅擦掉 ——
            // 旧实现无条件 `setStaged(null)`，用户会看到行已隐藏、却没有任何可撤销入口。
            const probeAt = Date.now()
            const dropStaleStage = () =>
              setStaged(prev => (prev && prev.localAt && prev.localAt > probeAt ? prev : null))
            void fetchStageState(requestSid)
              .then(r => {
                if (requestId !== loadSeqRef.current) return
                if (!(r && r.ok)) {
                  // 0.80.3（P2-3）：探测失败/旧服务端无此端点不得留下旧 stage 横幅；
                  // 404/405 明确表示服务端没有 stage 能力 → 退回直接写路径。
                  if (r && (r.status === 404 || r.status === 405)) setStageSupported(false)
                  dropStaleStage()
                  return
                }
                const serverStage = normalizeStaged(r.data && r.data.stage)
                if (serverStage) {
                  setStaged(prev => {
                    // 本地更新的 stage 优先（服务端这份是更早的快照）
                    if (prev && prev.localAt && prev.localAt > probeAt) return prev
                    return { ...serverStage, fromServer: true, sessionId: requestSid }
                  })
                } else {
                  dropStaleStage()
                }
              })
              .catch(() => {
                if (requestId !== loadSeqRef.current) return
                dropStaleStage()
              })
            // 多客户端/刷新后同步：服务端 stage 才是权威，本地按它重建横幅。
            if (dataStage) {
              setStaged(prev => {
                if (prev && prev.localAt && prev.localAt > probeAt) return prev
                return {
                  kind: dataStage.kind,
                  seq: dataStage.seq,
                  upToSeq: dataStage.upToSeq,
                  fromServer: true,
                  sessionId: requestSid,
                }
              })
            } else {
              setStaged(prev => (prev && prev.fromServer ? null : prev))
            }
            // 只有外部广播触发的重拉才纠正选中：本站写操作自己的乐观更新保留
            // 选中与详情（用户点完回滚仍能看到「已回滚」的目标和影响提示）。
            if (reconcileRef.current) {
              reconcileRef.current = false
              const prev = pickedRef.current
              if (prev) {
                const live = rows.find(m => m && m.seq === prev.seq)
                const shown =
                  !!live &&
                  live.role !== 'system' &&
                  (roleRef.current === 'all' || live.role === roleRef.current) &&
                  (includeShadowedRef.current || !live.shadowed)
                if (shown) {
                  if (live !== prev) setPicked(live)
                } else {
                  detailReq.current += 1
                  setPicked(null)
                  setDetail('')
                  setDetailState('idle')
                  setConfirmAction(null)
                }
              }
            }
            // 0.55.0（漂移修复）：服务端 `partial` 有两种语义 ——
            //   ① `partialReason:'log-too-large'`：只读尾窗（写会被 413 拒绝）→ 必须禁用写；
            //   ② 裸 `partial:true`（>500 帧时 `derived.partial`，列表完整、写照常允许）
            //      → 只是「派生省了内存」，**不是**只读。
            // 旧实现把 ② 也当只读：任何 >500 帧的正常会话都会横幅「会话日志过大」且
            // 回滚/删除/恢复/分叉全灰，而服务端完全接受写。
            const readOnly = !!data && data.partial === true && data.partialReason === 'log-too-large'
            setPartialInfo(
              readOnly
                ? {
                    reason: data.partialReason,
                    rows: rows.length,
                    windowBytes: Number.isSafeInteger(data.partialWindowBytes) ? data.partialWindowBytes : null,
                  }
                : null,
            )
            setTarget(prev =>
              prev && prev.sessionId === requestSid
                ? {
                    ...prev,
                    running: data.running === true,
                    title:
                      prev.title ||
                      (data.session && typeof data.session.title === 'string' && data.session.title) ||
                      null,
                    expectedTitle:
                      (data.session && typeof data.session.confirmTitle === 'string' && data.session.confirmTitle) ||
                      prev.expectedTitle ||
                      prev.title ||
                      prev.sessionId,
                  }
                : prev,
            )
            setLoadError(null)
            setError(null)
            setState('ready')
            // 刷新后当前搜索的 hits 可能已过时：立即失效并重跑（query 为空时 no-op）。
            invalidateSearchHits()
          } catch (reason) {
            if (requestId !== loadSeqRef.current) return
            setPartialInfo(null)
            const message = timeoutText(reason, t('panel.loadFail'))
            if (quiet) setError(message)
            else {
              setLoadError(message)
              setState('error')
            }
            // 0.80.3 审计：外部刷新失败时 markSearchStale 已把 hits 清空并置 loading；
            // 这里必须重跑当前查询，否则搜索永久停在「搜索中…」。
            invalidateSearchHits()
          }
        },
        [sid, t, invalidateSearchHits],
      )

      useEffect(() => {
        if (!open || !sid) return
        loadMessages(false)
      }, [open, sid, loadMessages])

      // 409 之后的有限重查（1s/3s/8s）：loadMessages 会把 running 同步回权威值
      const scheduleRunningRecheck = useCallback(() => {
        // 0.80.3（P2-8）：重复 409 先清掉上一批未触发的重查，避免定时器累积。
        clearRunningRechecks()
        for (const ms of [1000, 3000, 8000]) {
          const timer = setTimeout(() => {
            runningRecheckRef.current = runningRecheckRef.current.filter(x => x !== timer)
            loadMessages(true).catch(() => {})
          }, ms)
          runningRecheckRef.current.push(timer)
        }
      }, [loadMessages, clearRunningRechecks])

      useEffect(() => {
        if (!open || tab !== 'messages') return
        const q = query.trim()
        const stamp = ++searchSeqRef.current
        if (!q) {
          setHits(null)
          setSearching(false)
          setSearchError(null)
          setSearchPartial(null)
          return
        }
        // 0.80.3（P2-5）：query/role 变化立即清空旧 hits 并标记加载，不等防抖/响应。
        setHits(null)
        setSearching(true)
        setSearchError(null)
        setSearchPartial(null)
        let cancelled = false
        const timer = setTimeout(() => {
          const url =
            '/api/message-ops/search?sessionId=' +
            encodeURIComponent(sid) +
            '&q=' +
            encodeURIComponent(q) +
            (role !== 'all' ? '&role=' + encodeURIComponent(role) : '') +
            '&limit=' +
            PANEL_SEARCH_LIMIT
          fetchWithTimeout(url, undefined, __readTimeoutMs)
            .then(readOpsJson)
            .then(r => {
              if (cancelled || stamp !== searchSeqRef.current) return
              if (!r.ok) throw opsError(r.status, r.data)
              setHits(
                Array.isArray(r.data.results)
                  ? r.data.results.filter(x => x && typeof x === 'object' && Number.isSafeInteger(x.seq))
                  : [],
              )
              setSearchError(null)
              setSearchPartial(
                r.data.partial === true
                  ? typeof r.data.partialReason === 'string' && r.data.partialReason
                    ? r.data.partialReason
                    : 'partial'
                  : null,
              )
            })
            .catch(reason => {
              if (cancelled || stamp !== searchSeqRef.current) return
              // 错误态不保留旧结果：清空 hits 再报错。
              setHits(null)
              setSearchError(errText(reason, t('panel.searchFail')))
              setSearchPartial(null)
            })
            .finally(() => {
              if (!cancelled && stamp === searchSeqRef.current) setSearching(false)
            })
        }, 200)
        return () => {
          cancelled = true
          clearTimeout(timer)
        }
      }, [open, tab, sid, query, role, t, searchEpoch])

      // 0.80.3（P2-5）：本页写操作/其它组件写盘广播 CHANGED → 当前搜索立即失效并重跑。
      const closeForDeletedSession = useCallback(
        e => {
          const d = e && e.detail
          const cur = sessionRef.current
          if (!d || d.kind !== 'session-delete' || !cur) return
          const ids = []
          if (typeof d.sessionId === 'string' && d.sessionId) ids.push(d.sessionId)
          if (Array.isArray(d.sessionIds)) {
            for (const raw of d.sessionIds) if (typeof raw === 'string' && raw) ids.push(raw)
          }
          const bareCur = bareSessionId(cur)
          if (ids.length > 0 && !ids.some(id => bareSessionId(id) === bareCur)) return
          loadSeqRef.current += 1
          trashSeqRef.current += 1
          detailReq.current += 1
          searchSeqRef.current += 1
          clearRunningRechecks()
          clearPanelTimers()
          cancelScrollFrame()
          setOpen(false)
          setTarget(null)
          setPicked(null)
          setDetail('')
          setDetailState('idle')
          setPartialInfo(null)
          setMessages([])
        },
        [clearRunningRechecks, clearPanelTimers, cancelScrollFrame],
      )
      useEffect(() => {
        if (!open) return undefined
        const onChanged = e => {
          closeForDeletedSession(e)
          invalidateSearchHits()
        }
        window.addEventListener(CHANGED_EVENT, onChanged)
        return () => window.removeEventListener(CHANGED_EVENT, onChanged)
      }, [open, invalidateSearchHits, closeForDeletedSession])

      const loadTrash = useCallback(async () => {
        const requestId = ++trashSeqRef.current
        setTrashState('loading')
        setTrashError(null)
        try {
          // 竞态门是组件语义（requestId 是 hook state），保留在调用点；
          // 只把「读响应体 + 校验 + 转文案」换成单点（审计 §2.4）。
          const r = await readOpsJson(await fetchWithTimeout('/api/message-ops/session/trash', undefined, __readTimeoutMs))
          if (requestId !== trashSeqRef.current) return
          if (!r.ok) throw opsError(r.status, r.data)
          setTrash(normalizeTrashEntries(r.data.entries))
          setTrashError(null)
          setTrashState('ready')
        } catch (reason) {
          if (requestId !== trashSeqRef.current) return
          setTrashError(errText(reason, t('panel.loadFail')))
          setTrashState('error')
        }
      }, [t])

      useEffect(() => {
        if (open && tab === 'trash') {
          setPurgeId(null) // 重新进入回收站 → 撤防（避免跨操作残留的二次确认态）
          loadTrash()
        }
      }, [open, tab, loadTrash])

      // 0.59.0：跨标签页失效同步。别的标签页/窗口写盘成功后经 BroadcastChannel
      // 广播 `{type:'changed'}`；本页**已打开**的面板据此重走一次 `/messages`
      // （面板行缓存还在时带 since —— 客户端读缓存与写操作无关，只有服务端发现
      // 前缀变化才回 full:true，所以这发请求天然是「能增量就增量」）。
      // 不可见标签页由总线延后到 visibilitychange（见 00-core 的
      // `subscribeXtabChanges`）；面板关闭即退订并 close 通道（重复开合不泄漏）。
      useEffect(() => {
        if (open !== true) return undefined
        return subscribeXtabChanges(change => {
          const cur = sessionRef.current
          // 广播带了会话维度且不是本面板的会话 → 与已打开的面板无关，不白刷。
          const ids = typeof xtabChangeIds === 'function' ? xtabChangeIds(change) : []
          if (cur && ids.length > 0 && !ids.some(id => id === bareSessionId(cur))) return
          // 其它标签页删除了本面板正在看的会话：宿主会关掉那个会话视图，但面板是
          // 独立 overlay，不会跟着关 —— 旧实现留下一个仍列出已删除会话旧行、按钮
          // 指向已不存在 seq 的浮层（它的 scrim 还会挡住回收站胶囊）。与本站删除
          // 自己时的收尾同口径：关面板。多 id/无 id 广播由 xtabChangeIds 判定。
          if (change && xtabChangeHasKind(change, 'session-delete') && cur) {
            if (closeRef.current) closeRef.current()
            return
          }
          if (tab === 'trash') loadTrash()
          else if (cur) {
            // 刷新数据期间旧 hits 已可能过时：先清掉并显示加载态，loadMessages
            // 成功后会 bump searchEpoch 重跑当前查询。
            markSearchStale()
            reconcileRef.current = true
            loadMessages(true).catch(() => {})
          }
        })
      }, [open, tab, loadMessages, loadTrash, markSearchStale])

      const close = useCallback(() => {
        if (busy) return
        loadSeqRef.current += 1
        trashSeqRef.current += 1
        detailReq.current += 1
        searchSeqRef.current += 1
        clearRunningRechecks()
        clearPanelTimers()
        cancelScrollFrame()
        setOpen(false)
        setTarget(null)
        setPicked(null)
        setConfirmDelete(false)
        setConfirmAction(null)
        setStaged(null)
        setStageSupported(false)
        setDeferredPurge(null)
        setForceArm(null)
        setHits(null)
        setSearching(false)
        setSearchError(null)
        setSearchPartial(null)
        setPartialInfo(null)
        setDeleteError(null)
        setLoadError(null)
        setTrashError(null)
      }, [busy, clearRunningRechecks, clearPanelTimers, cancelScrollFrame])
      closeRef.current = close

      const closeConfirm = useCallback(() => {
        if (busy === 'session-delete') return
        setConfirmDelete(false)
        setConfirmTitle('')
        setDeleteError(null)
        schedulePanelTimer(() => {
          const el = deleteBtnRef.current
          if (el && !el.disabled) el.focus()
          else if (panelRef.current) panelRef.current.focus()
        }, 0)
      }, [busy, schedulePanelTimer])

      const cancelAction = useCallback(() => {
        if (busy) return
        const mode = confirmAction
        setConfirmAction(null)
        schedulePanelTimer(() => {
          const targetRef = mode === 'revert' ? revertBtnRef.current : deleteOneBtnRef.current
          if (targetRef && !targetRef.disabled) targetRef.focus()
          else if (panelRef.current) panelRef.current.focus()
        }, 0)
      }, [busy, confirmAction, schedulePanelTimer])

      useEffect(() => {
        if (!open) return undefined
        const onKey = e => {
          if (e.key === 'Escape') {
            const action = panelEscapeAction({ busy, confirmDelete, confirmAction, query })
            if (action === 'ignore') return
            if (action === 'closeConfirm') return closeConfirm()
            if (action === 'cancelAction') return cancelAction()
            if (action === 'clearQuery') {
              setQuery('')
              clearPick()
              return
            }
            close()
          } else if (e.key === '/') {
            if (confirmDelete || confirmAction) return
            const el = e.target
            const tag = el && el.tagName
            if (el && (tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable)) return
            e.preventDefault()
            if (searchRef.current) searchRef.current.focus()
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open, busy, confirmDelete, confirmAction, query, close, closeConfirm, cancelAction])

      useEffect(() => {
        if (!open) return undefined
        if (!triggerRef.current) triggerRef.current = document.activeElement
        // 0.58.0（Chrome 真机验收）：先**同步**把焦点移进面板，再给背景设
        // `aria-hidden`。旧实现把聚焦放在 `setTimeout(0)` 里、隐藏却同步做，
        // 于是 focus 还留在触发按钮（属于被隐藏的祖先）上，Chrome 会拒绝该
        // `aria-hidden` 并打 warn（实测 2 条：centerCol 与 .mopsTrashChip 的祖先）。
        // 先移焦点后隐藏，语义与视觉都不变，且隐藏一定生效。
        try {
          if (searchRef.current) searchRef.current.focus()
          else if (panelRef.current) panelRef.current.focus()
        } catch (e) {
          console.warn('[message-ops] panel initial focus failed:', e)
        }
        // 仍保留一次延迟聚焦：搜索框可能在本帧之后才挂载（首帧渲染/懒挂载）。
        const timer = setTimeout(() => {
          if (searchRef.current && document.activeElement !== searchRef.current) searchRef.current.focus()
          else if (panelRef.current && !panelRef.current.contains(document.activeElement)) panelRef.current.focus()
        }, 0)
        const scrim = scrimRef.current
        const hidden = []
        // 0.11.8：槽位会把 scrim 挂进一个**只有 scrim 自己**的独立容器，
        // 于是「遍历 parent.children」永远遍历不到真实背景 —— inert 形同虚设
        // （实测：inert=false，Tab 能跑到背后的会话列表，读屏也读得到）。
        // 正确做法是从宿主挂载点（body 直接子节点）出发，把**包含 scrim 的那条
        // 祖先链之外**的兄弟节点全部隔离；祖先链本身不能 inert（会连面板一起废掉）。
        if (scrim && document.body) {
          const chain = new Set()
          for (let el = scrim; el && el !== document.body; el = el.parentElement) chain.add(el)
          for (const child of Array.from(document.body.children)) {
            if (chain.has(child)) continue
            if (child.tagName === 'SCRIPT' || child.tagName === 'STYLE' || child.tagName === 'LINK') continue
            hidden.push({ child, inert: child.hasAttribute('inert'), aria: child.getAttribute('aria-hidden') })
            child.setAttribute('inert', '')
            child.setAttribute('aria-hidden', 'true')
          }
          // 祖先链上的每一层：把**除当前链节点以外**的兄弟也隔离掉。
          // 典型结构 body > #root > ... > 槽位容器 > scrim，中途每层都可能带界面。
          for (const el of chain) {
            const parent = el.parentElement
            if (!parent || parent === document.body) continue
            for (const sib of Array.from(parent.children)) {
              if (sib === el || chain.has(sib)) continue
              if (sib.tagName === 'SCRIPT' || sib.tagName === 'STYLE' || sib.tagName === 'LINK') continue
              hidden.push({ child: sib, inert: sib.hasAttribute('inert'), aria: sib.getAttribute('aria-hidden') })
              sib.setAttribute('inert', '')
              sib.setAttribute('aria-hidden', 'true')
            }
          }
        }
        // 居中模态必须锁背景滚动：否则滚轮/触屏拖拽会把背后的会话列表滚走，
        // 关闭后视口停在别处。用 overflow:hidden 而非 position:fixed，
        // 后者会丢失滚动位置。保留原有内联值以便精确还原。
        const body = document.body
        const prevOverflow = body && body.style ? body.style.overflow : ''
        const prevPaddingRight = body && body.style ? body.style.paddingRight : ''
        let scrollbarW = 0
        try {
          scrollbarW = window.innerWidth - document.documentElement.clientWidth
        } catch {
          /* non-browser */
        }
        if (body && body.style) {
          body.style.overflow = 'hidden'
          // 为被隐藏的经典滚动条补回等宽内边距，避免整页横向跳动。
          if (scrollbarW > 0) {
            const base = Number.parseFloat(getComputedStyle(body).paddingRight) || 0
            body.style.paddingRight = base + scrollbarW + 'px'
          }
        }
        return () => {
          clearTimeout(timer)
          for (const item of hidden) {
            if (!item.inert) item.child.removeAttribute('inert')
            if (item.aria === null) item.child.removeAttribute('aria-hidden')
            else item.child.setAttribute('aria-hidden', item.aria)
          }
          if (body && body.style) {
            body.style.overflow = prevOverflow
            body.style.paddingRight = prevPaddingRight
          }
          if (openRef.current) return
          const trigger = triggerRef.current
          triggerRef.current = null
          // 0.80.17：触发元素在面板打开期间被卸载/隐藏/失能时不再强塞焦点
          // （例如删除最后一个回收站条目后胶囊消失），避免移动端误弹 composer 键盘。
          if (trigger && canRestorePanelFocus(trigger)) {
            // 0.80.10：回焦定时器纳入 panelTimersRef —— 面板卸载或立即重开时
            // clearPanelTimers() 能取消它，避免旧面板在卸载后延迟抢走焦点。
            const id = setTimeout(() => {
              panelTimersRef.current.delete(id)
              if (!canRestorePanelFocus(trigger)) return
              try {
                trigger.focus()
              } catch {
                /* detached trigger */
              }
            }, 0)
            panelTimersRef.current.add(id)
          }
        }
      }, [open, sid])

      useEffect(() => {
        if (!open) return undefined
        const onKeyDown = e => {
          if (e.key !== 'Tab') return
          const scope = confirmDelete ? confirmRef.current : confirmAction ? actionConfirmRef.current : panelRef.current
          if (!scope) return
          const nodes = focusablesIn(scope)
          if (!nodes.length) {
            e.preventDefault()
            scope.focus()
            return
          }
          const first = nodes[0]
          const last = nodes[nodes.length - 1]
          const active = document.activeElement
          if (active === scope || !scope.contains(active)) {
            e.preventDefault()
            const fallback = e.shiftKey ? last : first
            fallback.focus()
          } else if (e.shiftKey && active === first) {
            e.preventDefault()
            last.focus()
          } else if (!e.shiftKey && active === last) {
            e.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [open, confirmDelete, confirmAction])

      useEffect(() => {
        if (!open) return
        if (confirmDelete) {
          const input = confirmRef.current && confirmRef.current.querySelector('input')
          if (input) input.focus()
        } else if (confirmAction) {
          const first = actionConfirmRef.current && actionConfirmRef.current.querySelector('button')
          if (first) first.focus()
        }
      }, [open, confirmDelete, confirmAction])

      // 0.57.0（a11y）：嵌套确认层打开时，把确认层之外的面板内容对键盘与读屏一起隔离。
      // 旧实现只把 Tab 关在确认层作用域里，读屏的浏览模式（虚拟光标）不受 Tab 约束 ——
      // 仍能读到背后的消息列表、详情区、页脚与回收站条目，模态在可访问性树上失效。
      // 面板因此分两层：内容容器 `.mopsPanelBody` + 确认层容器 `.mopsConfirmLayer`。
      // 整会话删除确认层是内容容器之外的覆盖层 → 只隐藏内容容器；单条动作确认层是
      // 详情区里的行内块 → 沿祖先链隐藏兄弟（见 isolateOutsideChain 的说明）。
      // 关闭（确认/取消/Esc/切会话）时 effect 清理函数逐节点还原原值。
      useEffect(() => {
        if (!open) return undefined
        const panel = panelRef.current
        if (!panel || typeof panel.querySelector !== 'function') return undefined
        const content = panel.querySelector('.mopsPanelBody')
        let layer = null
        let root = null
        if (confirmDelete) {
          layer = panel.querySelector('.mopsConfirm')
          root = panel
        } else if (confirmAction) {
          layer = content && content.querySelector('.mopsActionConfirm')
          root = content
        }
        if (!layer || !root) return undefined
        return isolateOutsideChain(layer, root) || undefined
      }, [open, confirmDelete, confirmAction])

      // 0.50.0：`/search` 的投影不含 replayed/replayedFrom —— 用已加载的 compact 行
      // 按 seq 补齐，否则同一个副本在列表里带徽标、在搜索结果里又和真人发言一样。
      const replayBySeq = useMemo(() => {
        const map = new Map()
        for (const m of messages) {
          if (m && m.replayed === true) map.set(m.seq, Number.isSafeInteger(m.replayedFrom) ? m.replayedFrom : null)
        }
        return map
      }, [messages])
      const baseRows = useMemo(() => {
        if (!query.trim()) return messages
        const list = hits || []
        if (replayBySeq.size === 0) return list
        return list.map(h => (h && replayBySeq.has(h.seq) ? { ...h, replayed: true, replayedFrom: replayBySeq.get(h.seq) } : h))
      }, [query, hits, replayBySeq])
      // 0.33.4（perf-audit #2）：派生值进 useMemo。旧实现每次滚动 setScrollTop
      // 都触发一次渲染 → 全量 filter+sort（实测 50k 行 10–19ms/帧，超 16.7ms 预算）。
      const rows = useMemo(
        () =>
          baseRows
            .filter(m => m && m.role !== 'system' && (role === 'all' || m.role === role) && (includeShadowed || !m.shadowed))
            .sort((a, b) => b.seq - a.seq),
        [baseRows, role, includeShadowed],
      )
      // 0.72.0（面板可用性）：列表按**轮**分组。compact 载荷没有 turn 号，但有
      // `turnStartSeq`（同一轮内所有行相同）—— 用它分组。
      // ⚠️ 两个不同的东西要分开算：
      //   · **轮号**按时间顺序（ascending）编号，用户看到的是「第 N 轮」；
      //   · **分组头**按**显示顺序**（descending，最新在上）判断 —— 顶部的行才是这一组
      //     的第一行，否则标签会落到列表最底部那条最旧的消息上（实测：整轮只有一条
      //     记录时标签直接滚出屏幕）。
      const turnInfo = useMemo(() => {
        const numberOf = new Map() // turnStartSeq -> 1-based 轮号（时间顺序）
        let currentKey = null
        let n = 0
        const keyOf = m => (m.turnStartSeq === undefined || m.turnStartSeq === null ? 'x' + m.seq : String(m.turnStartSeq))
        // 0.80.9：rows 已按 seq 降序（显示顺序），倒序遍历即时间顺序 —— 省掉
        // rows.slice().sort() 的整表拷贝与 O(n log n) 排序。
        for (let i = rows.length - 1; i >= 0; i--) {
          const key = keyOf(rows[i])
          if (key !== currentKey) {
            currentKey = key
            n += 1
            numberOf.set(key, n)
          }
        }
        const heads = new Map() // 显示顺序里每组的首行 seq -> 轮号
        let prevKey = null
        for (const m of rows) {
          const key = keyOf(m)
          if (key !== prevKey) {
            heads.set(m.seq, numberOf.get(key) || 0)
            prevKey = key
          }
        }
        return { heads }
      }, [rows])
      /** 该行是否是「所在轮的第一行（按显示顺序）」。 */
      const isTurnStart = m => turnInfo.heads.has(m.seq)
      const activeIndex = picked ? rows.findIndex(m => m.seq === picked.seq) : -1

      const clearPick = () => {
        detailReq.current += 1
        setPicked(null)
        setDetail('')
        setDetailState('idle')
        setConfirmAction(null)
      }

      const scrollRowIntoView = index => {
        const el = listRef.current
        if (!el) return
        const top = index * PANEL_ROW_H
        const view = el.clientHeight || viewport
        let next = el.scrollTop
        if (top < next) next = top
        else if (top + PANEL_ROW_H > next + view) next = top + PANEL_ROW_H - view
        if (next !== el.scrollTop) {
          el.scrollTop = next
          scrollTopLatestRef.current = next
          setScrollTop(next)
        }
      }

      const handleListKeyDown = e => {
        if (!rows.length) return
        const page = Math.max(1, Math.floor(((listRef.current && listRef.current.clientHeight) || viewport) / PANEL_ROW_H) - 1)
        let next = activeIndex
        if (e.key === 'ArrowDown') next = activeIndex < 0 ? 0 : Math.min(rows.length - 1, activeIndex + 1)
        else if (e.key === 'ArrowUp') next = activeIndex < 0 ? rows.length - 1 : Math.max(0, activeIndex - 1)
        else if (e.key === 'Home') next = 0
        else if (e.key === 'End') next = rows.length - 1
        else if (e.key === 'PageDown') next = activeIndex < 0 ? 0 : Math.min(rows.length - 1, activeIndex + page)
        else if (e.key === 'PageUp') next = activeIndex < 0 ? rows.length - 1 : Math.max(0, activeIndex - page)
        else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          const row = rows[activeIndex >= 0 ? activeIndex : 0]
          if (row) {
            pick(row)
            if (listRef.current) listRef.current.focus()
          }
          return
        } else {
          return
        }
        e.preventDefault()
        const row = rows[next]
        if (!row) return
        // 0.30.0 P0：键盘与鼠标必须走同一条取全文路径。旧实现只把 detail 塞成
        // 160 字摘要，接着点「从此条分叉」会把截断文本写进新会话输入框。
        pick(row)
        scrollRowIntoView(next)
      }

      useEffect(() => {
        if (!open || tab !== 'messages') return undefined
        const el = listRef.current
        if (!el) return undefined
        const measure = () => setViewport(el.clientHeight || 480)
        measure()
        if (typeof ResizeObserver !== 'function') return undefined
        let ro = null
        try {
          ro = new ResizeObserver(measure)
          ro.observe(el)
        } catch {
          // 观察器构造/观察失败只影响自动测量，面板仍按初始 viewport 渲染。
          return undefined
        }
        return () => {
          try {
            ro.disconnect()
          } catch {
            /* 已断开 */
          }
        }
      }, [open, tab, rows.length])

      useEffect(() => {
        if (!open || tab !== 'messages') return
        const el = listRef.current
        if (!el) return
        const max = Math.max(0, rows.length * PANEL_ROW_H - (el.clientHeight || viewport))
        if (el.scrollTop > max) {
          el.scrollTop = max
          scrollTopLatestRef.current = max
          setScrollTop(max)
        }
      }, [open, tab, rows.length, viewport])

      const pick = useCallback(
        m => {
          if (!m || busy) return
          setConfirmAction(null)
          setPicked(m)
          // 0.32.2：换选一条消息即作废上一次分叉的「打开新会话」入口，
          // 否则回撤/删除成功的横幅里会挂着上一轮 branch 的 childId。
          setChildId(null)
          setActionError(null)
          setDetail(m.snippet || '')
          setDetailState('loading')
          setDetailTailWindow(false)
          setDone('')
          const req = ++detailReq.current
          // 0.25.0（手感）：全文取数交给 loadPanelText —— 命中缓存零请求、
          // 快速划过列表只发停下来的那一条、同 seq 在途共享。竞态仍由
          // detailReq 把关（过期结果一律丢弃）。
          // 0.46.0（P3-1）：结果有四态 —— 全文 / null（真失败）/ 已取消 / 超时。
          // 取消是写操作作废了缓存（不是网络失败）：保持「正在读取」并重取一次
          //（缓存已清，重取拿到的就是写后原文）；只有真失败才回退 snippet 并注明。
          const showDetail = attempt => {
            loadPanelText(sid, m.seq).then(full => {
              if (req !== detailReq.current) return
              if (full === PANEL_TEXT_CANCELLED) {
                // 再被作废也不报「读取失败」：宁可等下一次选中，也不拿摘要冒充原文。
                setDetailState('loading')
                if (attempt === 0) showDetail(1)
                return
              }
              if (full === PANEL_TEXT_TIMEOUT) {
                setDetail(m.snippet || '')
                setDetailState('timeout')
                return
              }
              // 失败（null）→ 只有截断的 snippet，不许冒充原文（MED-5）。
              // 0.32.2：失败必须显式标注，否则用户以为这 160 字就是全部。
              setDetail(full ?? (m.snippet || ''))
              setDetailState(full == null ? 'snippet' : 'ready')
              setDetailTailWindow(full != null && panelTextMetaOf(sid, m.seq) !== null)
            })
          }
          showDetail(0)
        },
        [busy, sid],
      )

      const runAction = useCallback(
        async (mode, confirmed) => {
          if (!target || !picked || busy) return
          if (target.running && mode !== 'branch') return
          if ((mode === 'revert' || mode === 'delete') && confirmed !== true) return
          const actionSid = target.sessionId
          setBusy(mode)
          setError(null)
          setDone('')
          try {
            setActionError(null)
            if (mode === 'branch') {
              // 0.12.0：分叉 = opencode 的 before 语义（新会话不含此条，原文回输入框）。
              // 非破坏操作，故不受 running 限制（官方 fork 会自己拒绝运行中源会话）。
              // 取文本用 `detail`（该条全文，pick 时已按 seq 拉好）；非用户消息不带文本。
              const pickedRole = picked && picked.role
              // 0.30.0 P0：分叉写入新会话输入框的必须是**全文**。detail 可能是列表/键盘
              // 路径留下的 snippet（160 字），直接写进去会静默截断用户原文。
              let text = ''
              if (pickedRole === 'user') {
                let full = await loadPanelText(actionSid, picked.seq)
                // 0.46.0（P3-1）：取消说明缓存刚被写操作清空，重取一次拿写后原文；
                // 仍取不到就明确失败 —— 宁可取消分叉，也绝不拿摘要当原文。
                if (full === PANEL_TEXT_CANCELLED) full = await loadPanelText(actionSid, picked.seq)
                if (full === PANEL_TEXT_TIMEOUT) throw new Error(t('panel.textFail') + t('panel.timeout'))
                if (full === PANEL_TEXT_CANCELLED || full == null || String(full).trim() === '') throw new Error(t('panel.textFail'))
                text = full
              }
              const created = await forkFromUserMessage(actionSid, picked.seq, text, picked.turnStartSeq)
              if (sessionRef.current !== actionSid) return
              setChildId(created || null)
              setDone(t('panel.branchDone', { id: String(created || '') }))
              notifyDone(t('panel.branchDone', { id: String(created || '') }))
              return
            }
            // 0.66.0（opencode 级回撤）：服务端支持 stage 时**只写元数据**（~1ms），
            // 立刻按返回值隐藏行并显示「待提交」横幅；真正的日志写在提交时才发生。
            // 这等价于 opencode 的 `session.revert` + `prompt() → cleanup()`：
            // 交互路径不再等 0.35–2.3s 的读盘/追加。
            if (stageSupported) {
              const sr = await postStage(actionSid, mode, picked.seq)
              if (sessionRef.current !== actionSid) return
              setChildId(null)
              if (!sr.ok) throw opsError(sr.status, sr.data)
              const count = messages.filter(m => m && m.role !== 'system' && !m.shadowed && (mode === 'delete' ? m.seq === picked.seq : m.seq >= picked.seq)).length
              // 0.80.2：走共享叠加函数，命中行带 own 归属并保留叠加前字段供撤销还原。
              setMessages(prev => applyStageToRows(prev, { kind: mode, seq: picked.seq }))
              // 读缓存同步 stage 摘要：注入器 fetchRows/__refreshSurface 的缓存命中
              // 分支必须立即看到这次 stage，否则 staged 行会被放出来/注入可用按钮。
              setPanelMessagesStage(actionSid, { kind: mode, seq: picked.seq, upToSeq: null })
              setStaged({
                kind: mode,
                seq: picked.seq,
                upToSeq: null,
                count: String(count),
                fromServer: false,
                localAt: Date.now(),
                sessionId: actionSid,
                // 0.68.2：同一次「回滚 → 提交」共用一个 opId；提交重试时服务端返回首次结果。
                opId: newOpId(),
              })
              // opencode 语义：回滚那一刻就把原文放回输入框（不等提交）。
              if (mode === 'revert' && picked.role === 'user') {
                try {
                  refillComposer(actionSid, picked.seq)
                } catch {
                  /* non-blocking */
                }
              }
              setConfirmAction(null)
              setDone('')
              setBusy('')
              return
            }
            const r = await postWithLockRetry('/api/message-ops/' + mode, { sessionId: target.sessionId, seq: picked.seq })
            if (sessionRef.current !== actionSid) return
            // 非 branch 动作不得复用上一轮 branch 留下的「打开新会话」按钮。
            setChildId(null)
            if (!r.ok) {
              // 409 → 面板立刻切「运行中」（组件语义，留在调用点）
              if (r.status === 409) {
                setTarget(prev => (prev ? { ...prev, running: true } : prev))
                scheduleRunningRecheck()
              }
              throw opsError(r.status, r.data)
            }
            // 0.65.0（快回撤）：用**服务端回传的精确遮蔽集**打补丁，不再按
            // `seq >= picked.seq` 猜。两者不一致时（surface 节点集 / 头节点保护 /
            // marker 跳过），旧写法会把用户没点的行也标成「已回滚」。
            const exact = Array.isArray(r.data && r.data.shadowedSeqs) ? r.data.shadowedSeqs : null
            if (mode === 'revert') {
              setMessages(prev =>
                prev.map(m => {
                  const hit = exact ? exact.includes(m.seq) : m.seq >= picked.seq
                  return hit ? { ...m, shadowed: true, visible: false, ownShadowed: true, editShadowed: false } : m
                }),
              )
              if (picked.role === 'user') {
                try {
                  refillComposer(target.sessionId, picked.seq)
                } catch {
                  /* non-blocking */
                }
              }
            } else {
              // 单条遮蔽同样以服务端集合为准（正常就是 [picked.seq]）。
              setMessages(prev =>
                prev.map(m => {
                  const hit = exact ? exact.includes(m.seq) : m.seq === picked.seq
                  return hit ? { ...m, shadowed: true, visible: false, ownShadowed: true, editShadowed: false } : m
                }),
              )
            }
            const msg = t(mode === 'revert' ? 'panel.revertDone' : 'panel.deleteDone')
            setDone(msg)
            setConfirmAction(null)
            // 0.48.3：面板是**打开的浮层**（自有焦点陷阱 + 键盘导航），写成功后
            // 焦点留在列表，不抢给 composer —— 否则 Tab/Esc 会跳出面板、
            // 用户还在确认目标时被踢到输入框。行内按钮路径（无浮层）才回填焦点。
            schedulePanelTimer(() => {
              if (listRef.current) listRef.current.focus()
            }, 0)
            notifyDone(msg)
            // 0.59.0：带上会话与动作类别 —— 对端只用来判断要不要刷新，不含正文/标题。
            emitChanged({ sessionId: actionSid, kind: mode })
            // 0.26.0：统一走 safeOpenSession（失败 warn，不静默吞 —— 审计 §2.3）
            safeOpenSession(target.sessionId, 'panel-action')
            // 0.65.0（快回撤）：服务端给了精确遮蔽集时，界面此刻已是权威状态 ——
            // 不再为了「只是把已有行标成已回滚」重拉整表（4~9MB / 45~70ms 解析）。
            // 缓存里的游标仍指向旧水位，下次打开面板服务端会因前缀摘要不一致回
            // full:true（安全方向），所以这里跳过重拉不会留下错的前缀。
            if (exact && exact.length > 0) {
              setMessages(prev => prev.slice())
            } else {
              schedulePanelTimer(() => {
                loadMessages(true).catch(() => {})
              }, 650)
            }
          } catch (reason) {
            if (sessionRef.current !== actionSid) return
            // 动作错误独立存放：后台 quiet 重查成功不得把它清掉。
            setActionError(timeoutText(reason, t('errorPrefix')))
          } finally {
            setBusy('')
          }
        },
        [target, picked, busy, t, loadMessages, schedulePanelTimer],
      )

      // 0.66.0：提交 / 撤销待提交动作（提交才真正写日志；撤销是免费的 redo）。
      const commitStaged = useCallback(async () => {
        if (!target || !staged || busy) return
        const actionSid = target.sessionId
        if (!staged.sessionId || bareSessionId(staged.sessionId) !== bareSessionId(actionSid)) {
          setStaged(null)
          return
        }
        setBusy('stage-commit')
        setActionError(null)
        try {
          const r = await postStageCommit(actionSid, staged.opId || newOpId())
          if (sessionRef.current !== actionSid) return
          if (!r.ok) {
            // 0.66.4（F12）：404 = 服务端没有 stage 了 —— 要么刚才已提交（响应丢失/
            // 自动提交先到），要么已被别处撤销。不能再当错误：清横幅、重拉、如实提示。
            if (r.status === 404) {
              setStaged(null)
              setDone(t('panel.stageGone'))
              await loadMessages(true).catch(() => {})
              return
            }
            throw opsError(r.status, r.data)
          }
          // F5：动作已不可执行（目标被别处遮蔽）→ 服务端清掉了 stage，如实报告。
          if (r.data && r.data.dropped === true) {
            setStaged(null)
            setDone(t('panel.stageDropped'))
            await loadMessages(true).catch(() => {})
            return
          }
          const exact = Array.isArray(r.data && r.data.shadowedSeqs) ? r.data.shadowedSeqs : null
          const commitKind = staged.kind
          const commitSeq = staged.seq
          setMessages(prev => {
            const base = applyStageToRows(prev, null)
            const hit = m => {
              if (!m || !Number.isSafeInteger(m.seq)) return false
              if (exact) return exact.includes(m.seq)
              if (commitKind === 'delete') return m.seq === commitSeq
              if (commitKind === 'revert') return m.seq >= commitSeq
              return false
            }
            return base.map(m =>
              hit(m) ? { ...m, shadowed: true, visible: false, ownShadowed: true, editShadowed: false } : m,
            )
          })
          setPanelMessagesStage(actionSid, null)

          setStaged(null)
          const msg = t('panel.stageCommitted')
          setDone(msg)
          notifyDone(msg)
          emitChanged({ sessionId: actionSid, kind: staged.kind })
        } catch (reason) {
          if (sessionRef.current !== actionSid) return
          setActionError(timeoutText(reason, t('errorPrefix')))
        } finally {
          setBusy('')
        }
      }, [target, staged, busy, t, notifyDone])

      const cancelStaged = useCallback(async () => {
        if (!target || !staged || busy) return
        const actionSid = target.sessionId
        if (!staged.sessionId || bareSessionId(staged.sessionId) !== bareSessionId(actionSid)) {
          setStaged(null)
          return
        }
        setBusy('stage-cancel')
        setActionError(null)
        try {
          const r = await postStageCancel(actionSid)
          if (sessionRef.current !== actionSid) return
          if (!r.ok) throw opsError(r.status, r.data)
          setStaged(null)
          setPanelMessagesStage(actionSid, null)
          // 本地先按 stage 撤销还原行（不依赖重拉是否成功；重拉仍负责对齐权威状态）。
          setMessages(prev => applyStageToRows(prev, null))
          // 0.66.4（F13）：`cancelled:false` = 已经没有 stage 了（可能已提交/已被撤销），
          // 不能对用户说「日志未改动」。
          setDone(r.data && r.data.cancelled === false ? t('panel.stageGone') : t('panel.stageCanceled'))
          // 行状态回滚由一次静默重拉完成（staged 标记是本地视图，服务端从未改过日志）。
          await loadMessages(true)
        } catch (reason) {
          if (sessionRef.current !== actionSid) return
          setActionError(timeoutText(reason, t('errorPrefix')))
        } finally {
          setBusy('')
        }
      }, [target, staged, busy, t, loadMessages])

      const deleteSession = useCallback(async () => {
        if (!target || busy || target.running) return
        const expected = target.expectedTitle || ''
        if (!expected || confirmTitle.trim() !== expected) return
        const actionSid = target.sessionId
        setBusy('session-delete')
        setDeleteError(null)
        setDone('')
        try {
          const r = await postWithLockRetry('/api/message-ops/session/delete', { sessionId: target.sessionId, confirmTitle: confirmTitle })
          if (sessionRef.current !== actionSid) return
          if (!r.ok) {
            if (r.status === 409) {
              setTarget(prev => (prev ? { ...prev, running: true } : prev))
              scheduleRunningRecheck()
            }
            throw opsError(r.status, r.data)
          }
          setConfirmDelete(false)
          // 0.56.0（0.2.3 真机回归）：宿主里正打开的会话只能「先归档」，
          // 日志文件要等宿主重启后才清 —— 旧文案一律说「已移入回收站」，
          // 用户以为文件已经搬走，purge 时却撞 409。
          const deletedMsg = r.data && r.data.deferred === true ? t('panel.deletedDeferred') : t('panel.deleted')
          setDone(deletedMsg)
          notifyDone(deletedMsg)
          emitChanged({ sessionId: actionSid, kind: 'session-delete' })
          // 0.33.13：archive 会经 workspace feed 让侧栏隐藏并关闭当前视图，
          // 不再需要整页 reload（用户会看到「Loading plugins…」且丢掉 SPA 状态）。
          setOpen(false)
          setTarget(null)
        } catch (reason) {
          if (sessionRef.current !== actionSid) return
          setDeleteError(timeoutText(reason, t('errorPrefix')))
        } finally {
          setBusy('')
        }
      }, [target, busy, confirmTitle, t])

      const restoreEntry = useCallback(
        // 任何一次恢复都先撤防永久删除：否则「删→恢复→再删」会一次点击就真删。

        async trashId => {
          if (busy) return
          setPurgeId(null) // 撤防永久删除（见上）
          setBusy('restore:' + trashId)
          setError(null)
          setDone('')
          try {
            // 0.78.0：级联删除的父条目在回收站里带 cascadeOf 子条目；恢复父会话时
            // 一并恢复它的子代理会话，避免只恢复一半。
            const entry = trash.find(x => x.trashId === trashId)
            const childIds = entry && !entry.cascadeOf
              ? trash.filter(x => x.cascadeOf === entry.sessionId).map(x => x.trashId)
              : []
            if (childIds.length > 0) {
              const r = await postRestoreBatch([trashId, ...childIds])
              if (!r.ok) throw opsError(r.status, r.data)
              const restored = Array.isArray(r.data && r.data.restored) ? r.data.restored : []
              const failed = Array.isArray(r.data && r.data.failed) ? r.data.failed : []
              if (restored.length > 0) setTrash(prev => prev.filter(x => !restored.includes(x.trashId)))
              if (failed.length > 0) {
                loadTrash()
                throw new Error((failed[0] && failed[0].error) || 'restore incomplete')
              }
            } else {
              const r = await postWithLockRetry('/api/message-ops/session/restore', { trashId })
              if (!r.ok) throw opsError(r.status, r.data)
              setTrash(prev => prev.filter(x => x.trashId !== trashId))
            }
            // 0.47.3：面板内已有绿色横幅，不要再弹同文案 toast（真机复核 finding #1）。
            setDone(t('panel.restored'))
            // 0.56.0（a11y）：这条成功**没有** toast，横幅又不是 live region（下面统一
            // 播报区才是）—— 旧实现读屏用户听不到「已恢复」。写进常驻 polite 区。
            setAnnounce(t('panel.restored'))
            emitChanged({ kind: 'session-restore' })
            // 0.33.13：unarchive 后宿主 feed 会把行放回侧栏，无需整页 reload。
          } catch (reason) {
            setError(timeoutText(reason, t('errorPrefix')))
            // 0.51.1：错的是「这一行」而不是「这次请求」—— 条目已被别的客户端恢复/
            // 永久删除时服务端回 404/409，只报横幅会让死行一直留在列表里。重拉一次
            // 把它摘掉；重拉自身失败由 loadTrash 落到错误态，不覆盖这里的横幅。
            if (isTrashEntryStale(reason)) loadTrash()
          } finally {
            setBusy('')
          }
        },
        [busy, loadTrash, t, trash],
      )

      const purgeEntry = useCallback(
        async trashId => {
          if (busy) return
          if (purgeId !== trashId) {
            setPurgeId(trashId)
            return
          }
          setBusy('purge:' + trashId)
          setError(null)
          setDone('')
          try {
            const r = await postWithLockRetry('/api/message-ops/session/purge', { trashId })
            if (!r.ok) throw opsError(r.status, r.data)
            if (r.data && r.data.deferred === true) {
              // 0.63.0：宿主仍加载着会话 → 文件不能现在删；服务端已写进清单，
              // 宿主下次启动时由 apply 期 sweep 完成。条目保留并标注状态。
              // 0.64.0：横幅改由 deferredPurge 渲染 —— 它带上「仍然立即删除」的强制出口。
              setPurgeId(null)
              setDone('')
              setDeferredPurge({ trashId, title: (r.data && r.data.title) || null })
              setForceArm(null)
              setAnnounce(t('panel.purgeDeferred'))
              loadTrash()
              emitChanged({ kind: 'session-purge' })
              return
            }
            setTrash(prev => prev.filter(x => x.trashId !== trashId))
            setPurgeId(null)
            // 0.47.3：同上 —— 横幅已可见，去掉重复 toast。
            setDone(t('panel.purged'))
            setAnnounce(t('panel.purged'))
            // 0.59.0：永久删除同样改变回收站 → 本页胶囊与其它标签页都要重读
            // （旧实现漏了这一发失效，本页胶囊也要等 5 分钟兜底才更新）。
            emitChanged({ kind: 'session-purge' })
          } catch (reason) {
            setError(timeoutText(reason, t('errorPrefix')))
            // 0.51.1：与 restoreEntry 同口径（见上面注释）。
            if (isTrashEntryStale(reason)) loadTrash()
          } finally {
            setBusy('')
          }
        },
        [busy, loadTrash, purgeId, t],
      )

      /**
       * 0.64.0：延后删除之后的**强制**出口。
       *
       * 第一次点击只进入确认态（按钮文案切换），第二次才 POST `force:true`；
       * 服务端会删掉整个会话目录（父目录消失 → 宿主下一次 append 得到 ENOENT，
       * 不会在旧路径新建半截日志），并清投影/工作区/归档元数据。
       */
      const forcePurge = useCallback(async () => {
        if (!deferredPurge || busy) return
        const trashId = deferredPurge.trashId
        if (forceArm !== trashId) {
          setForceArm(trashId)
          return
        }
        setBusy('force:' + trashId)
        setError(null)
        try {
          const r = await postPurgeEntry(trashId, { force: true })
          if (!r.ok) throw opsError(r.status, r.data)
          setTrash(prev => prev.filter(x => x.trashId !== trashId))
          setPurgeId(null)
          setDeferredPurge(null)
          setForceArm(null)
          setDone(t('panel.purgedForced'))
          setAnnounce(t('panel.purgedForced'))
          emitChanged({ kind: 'session-purge' })
        } catch (reason) {
          setError(timeoutText(reason, t('errorPrefix')))
          if (isTrashEntryStale(reason)) {
            loadTrash()
            setDeferredPurge(null)
            setForceArm(null)
          }
        } finally {
          setBusy('')
        }
      }, [busy, deferredPurge, forceArm, loadTrash, t])

      // 0.33.9（React #310）：hook 必须在**任何条件 return 之前**。
      // 单趟计数（原先 3 次 filter + 每帧重算）。
      const [visibleCount, shadowedCount, totalCount] = useMemo(() => {
        let visible = 0
        let shadowed = 0
        let total = 0
        for (const m of messages) {
          if (!m || m.role === 'system') continue
          total += 1
          // 0.80.1：「已回滚」只数回滚/删除遮蔽；编辑替换与宿主压缩既不计可见也不计已回滚。
          const kind = shadowKindOf(m)
          if (kind === 'revert') shadowed += 1
          else if (kind === null && m.visible) visible += 1
        }
        return [visible, shadowed, total]
      }, [messages])

      // 待提交动作影响多少行：从**本地行表**算（服务端只给摘要，不给计数；
      // 增量响应里的计数也只是「本次返回的行」，不可用）。
      // 0.80.3（P2-3）：staged 必须属于当前 target 的会话；不一致时既不显示也不可操作。
      const stagedLive = !!(
        staged &&
        target &&
        staged.sessionId &&
        bareSessionId(staged.sessionId) === bareSessionId(target.sessionId)
      )
      const stagedCount = useMemo(() => {
        if (!staged || !stagedLive) return 0
        // 0.66.5（F14）：restore 是「追加内容」，不改任何既有行的可见性 —— 不能
        // 沿用 revert/delete 的命中规则，否则横幅会说「已回撤 N 条」而界面一条没动。
        if (staged.kind === 'restore') return 0
        const recorded = Number(staged.count)
        if (Number.isSafeInteger(recorded) && recorded > 0) return recorded
        let n = 0
        for (const m of messages) {
          if (!m || m.role === 'system' || !Number.isSafeInteger(m.seq)) continue
          const hit = staged.kind === 'delete' ? m.seq === staged.seq : m.seq >= staged.seq
          if (!hit) continue
          // 0.80.2：applyStageToRows 叠加后命中行已是 shadowed=true，不能再按
          // `!m.shadowed` 计数（会恒为 0，横幅退化成无条数的裸文案）。
          if (m.staged === true) {
            if (m.stagedWasShadowed !== true) n += 1
          } else if (!m.shadowed) {
            n += 1
          }
        }
        return n
      }, [staged, stagedLive, messages])

      // 0.80.9：选中行推导进 useMemo —— 滚动 setScrollTop 每帧重渲染时不再做
      // O(n) 的 find/filter/reduce（有选中行时 3000 行每帧约 2 次全表扫描）。
      const pickedDerived = useMemo(() => {
        if (!open || !picked) return { live: null, impact: [], count: 0, visibleCount: 0, end: 0 }
        const live = messages.find(m => m && m.seq === picked.seq) || picked
        const impact = []
        let visibleCount = 0
        let end = Number.isFinite(live.seq) ? live.seq : 0
        for (const m of messages) {
          if (!m || m.role === 'system' || m.shadowed || !(m.seq >= live.seq)) continue
          impact.push(m)
          if (m.visible) visibleCount += 1
          if (m.seq > end) end = m.seq
        }
        return { live, impact, count: impact.length, visibleCount, end }
      }, [open, messages, picked])

      if (!open) return null

      // 0.54.0：回收站专用入口下 target 为 null，所有渲染期 `target.*` 取值统一走它。
      const targetRunning = !!(target && target.running === true)
      const pickedLive = pickedDerived.live
      // 0.52.0：尾窗只读模式下所有写动作禁用（服务端会 413）。
      const canAct = !busy && !targetRunning && !partialInfo && pickedLive && !pickedLive.shadowed && pickedLive.editShadowed !== true
      // 0.20.0（bug-hunt H-1 / M-3）：AI 消息回滚已在 0.19.0 从动作区下线
      // （用户明确要求「回撤是用户消息那边的用处」）。面板不能留一个
      // 「能回滚 AI 消息却静默不回填」的旁路，故回滚按钮同样限定为用户消息。
      // 删除按钮仍用 canAct —— 删单条 AI 消息是合理能力，不受此限。
      const canRevert = canAct && pickedLive && pickedLive.role === 'user'
      const revertImpact = pickedDerived.impact
      const revertCount = pickedDerived.count
      const revertVisibleCount = pickedDerived.visibleCount
      const revertEnd = pickedDerived.end
      const expectedDeleteTitle = (target && target.expectedTitle) || ''
      // 0.12.0：分叉/编辑只对**用户消息**成立（与 opencode 一致：fork 的语义是
      // 「这句话说错了，拿回去重说」，AI 消息没有可回填的原文）。
      const pickedIsUser = !!pickedLive && pickedLive.role === 'user'
      // 0.54.0：只读尾窗下分叉也要禁用 —— 分叉要按 seq 建子会话，尾窗外的坐标不可信。
      const canFork =
        !busy &&
        !targetRunning &&
        !partialInfo &&
        pickedIsUser &&
        !pickedLive.shadowed &&
        pickedLive.editShadowed !== true &&
        pickedLive.seq > 0
      // MED-5：只有**真拉到全文**才允许编辑。detail 在 /text 失败时会退化成
      // snippet，而 snippet 被服务端硬截断到 160 字（session-file.js:331）——
      // 拿它冒充原文会让用户改完发出时静默丢掉后半段。
      const deleteBlockedReason = targetRunning
        ? t('panel.running')
        : partialInfo
          ? t('panel.partialReadonlyShort')
          : state !== 'ready'
          ? state === 'error'
            ? t('panel.loadFail')
            : t('panel.loading')
          : !expectedDeleteTitle
            ? t('panel.deleteUnavailable')
            : ''
      const canConfirmDelete =
        !busy &&
        state === 'ready' &&
        !targetRunning &&
        !partialInfo &&
        !!expectedDeleteTitle &&
        confirmTitle.trim() === expectedDeleteTitle
      const start = Math.min(Math.max(0, rows.length - 1), Math.max(0, Math.floor(scrollTop / PANEL_ROW_H) - 6))
      const end = Math.min(rows.length, start + Math.ceil(viewport / PANEL_ROW_H) + 12)
      const windowRows = rows.slice(start, end)
      const activeRendered = picked && windowRows.some(m => m.seq === picked.seq)
      const showSearchLoading = searching && query.trim().length > 0

      return React.createElement(
        'div',
        {
          className: 'mopsPanelScrim',
          role: 'presentation',
          ref: scrimRef,
          onMouseDown: e => {
            // 确认层开着时点遮罩不关整个面板（与 Esc 一致：先退一层）
            if (e.target !== e.currentTarget || confirmDelete || confirmAction) return
            close()
          },
        },
        React.createElement(
          'section',
          {
            className: 'mopsPanel',
            role: 'dialog',
            // 嵌套确认层打开时，模态语义属于**内层**那一层：外层面板显式降级为
            // aria-modal="false"，避免读屏把两个模态对话框同时当成顶层；关闭后还原。
            'aria-modal': confirmDelete || confirmAction ? 'false' : 'true',
            'aria-labelledby': 'mops-panel-title',
            'aria-describedby': 'mops-panel-session',
            'aria-busy': busy || state === 'loading' ? 'true' : undefined,
            tabIndex: -1,
            ref: panelRef,
            style: { position: 'relative' },
          },
          React.createElement(
            'div',
            { className: 'mopsPanelBody' },
            React.createElement(
              'header',
              { className: 'mopsPanelHead' },
              React.createElement(
                'div',
                { style: { minWidth: 0 } },
                React.createElement('div', { className: 'mopsPanelKicker' }, t('dialog.title')),
                React.createElement(
                  'div',
                  { className: 'mopsPanelTitle', id: 'mops-panel-title' },
                  target
                    ? (() => {
                        const raw = String(target.title || target.expectedTitle || '').trim()
                        // 标题缺失、或标题其实就是会话 id（裸 uuid / session- 前缀两种拼写）时，
                        // 不要把 36 位十六进制铺成面板标题 —— 退回「消息操作」，完整 id 在下方 chip 里。
                        const bare = text => String(text || '').replace(/^session-/, '').toLowerCase()
                        const looksLikeId = !raw || bare(raw) === bare(target.sessionId)
                        return looksLikeId ? t('dialog.title') : raw
                      })()
                    : t('panel.trash'),
                ),
                // 0.71.0（视觉重做）：原先这里把裸 sessionId 直接铺成一行小字，和上面的
                // 标题挤成「一堆 id」。改成**可点复制的 chip** + 一句人话统计；完整 id 仍在
                // 隐藏节点里，`aria-describedby` 与既有用例读到的内容不变。
                React.createElement(
                  'div',
                  { className: 'mopsPanelSubWrap' },
                  target
                    ? React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'mopsPanelIdChip',
                          title: t('panel.copySessionId') + ' · ' + target.sessionId,
                          onClick: async () => {
                            try {
                              await copyTextWithFallback(target.sessionId)
                              notifyDone(t('panel.copySessionIdDone'))
                            } catch {
                              notifyDone(t('panel.copySessionIdFail'), 'error')
                            }
                          },
                        },
                        target.sessionId.length > 20 ? target.sessionId.slice(0, 8) + '…' + target.sessionId.slice(-4) : target.sessionId,
                      )
                    : null,
                  React.createElement(
                    'span',
                    { className: 'mopsPanelSubHint' },
                    target
                      ? t('panel.headStats', {
                          n: String(totalCount),
                          s: String(shadowedCount),
                        })
                      : t('panel.trashSub'),
                  ),
                  React.createElement(
                    'span',
                    { className: 'mopsSrOnly', id: 'mops-panel-session' },
                    target ? target.sessionId : t('panel.trashSub'),
                  ),
                ),
              ),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'mopsPanelClose',
                  title: t('dialog.cancel'),
                  'aria-label': t('dialog.cancel'),
                  onClick: close,
                  disabled: !!busy,
                },
                '×',
              ),
            ),
            // 0.56.0（a11y）：常驻礼貌播报区。恢复/永久删除**只有**面板内绿色横幅这一条
            // 反馈通道（0.47.3 刻意不弹同文案 toast），旧实现下读屏用户听不到结果；
            // 回滚/分叉/删除已有 toast 播报，这里不再写同一句，避免同一结果播两遍。
            // 必须常驻：ARIA live region 只有在「先存在、后变化」时才保证播报 ——
            // 随文案一起插入的 role=status 横幅在多数读屏里会被吞掉。
            React.createElement(
              'div',
              {
                className: 'mopsSrOnly',
                role: 'status',
                'aria-live': 'polite',
                'aria-atomic': 'true',
              },
              announce,
            ),
            React.createElement(
              'div',
              { className: 'mopsTabs', role: 'tablist', 'aria-label': t('dialog.title') },
              (() => {
                // 0.33.3（ui-live P2-4）：APG tabs 模式 —— id/aria-controls/tabpanel/
                // roving tabindex/方向键。旧实现只有 aria-selected。
                const switchTab = (key, focus) => {
                  setTab(key)
                  setConfirmDelete(false)
                  setConfirmAction(null)
                  setDeleteError(null)
                  if (focus && typeof document !== 'undefined') {
                    const el = document.getElementById('mops-tab-' + key)
                    if (el && typeof el.focus === 'function') el.focus()
                  }
                }
                const onTabKey = e => {
                  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
                    e.preventDefault()
                    const next = e.key === 'Home' ? 'messages' : e.key === 'End' ? 'trash' : tab === 'messages' ? 'trash' : 'messages'
                    switchTab(next, true)
                  }
                }
                return [
                  React.createElement(
                    'button',
                    {
                      key: 'messages',
                      type: 'button',
                      id: 'mops-tab-messages',
                      className: 'mopsTab' + (tab === 'messages' ? ' on' : ''),
                      role: 'tab',
                      'aria-selected': tab === 'messages',
                      // 未选中的 tabpanel 整块卸载（见下方条件渲染），写死的 aria-controls
                      // 就成了指向不存在 id 的悬空 IDREF。APG 允许省略 aria-controls；
                      // 指向空气比不指更糟，故只在选中（面板真的存在）时给。
                      'aria-controls': tab === 'messages' ? 'mops-tabpanel-messages' : undefined,
                      tabIndex: tab === 'messages' ? 0 : -1,
                      onKeyDown: onTabKey,
                      onClick: () => switchTab('messages', false),
                    },
                    React.createElement('span', null, t('panel.messages')),
                    React.createElement('span', { className: 'mopsTabCount' }, String(totalCount)),
                  ),
                  React.createElement(
                    'button',
                    {
                      key: 'trash',
                      type: 'button',
                      id: 'mops-tab-trash',
                      className: 'mopsTab' + (tab === 'trash' ? ' on' : ''),
                      role: 'tab',
                      'aria-selected': tab === 'trash',
                      'aria-controls': tab === 'trash' ? 'mops-tabpanel-trash' : undefined,
                      tabIndex: tab === 'trash' ? 0 : -1,
                      onKeyDown: onTabKey,
                      onClick: () => switchTab('trash', false),
                    },
                    React.createElement('span', null, t('panel.trash')),
                    trash.length ? React.createElement('span', { className: 'mopsTabCount' }, String(trash.length)) : null,
                  ),
                ]
              })(),
            ),
            targetRunning && tab === 'messages' && !confirmAction
              ? React.createElement('div', { className: 'mopsBanner warn' }, t('panel.running'))
              : null,
            (actionError || error || searchError) && !confirmAction
              ? React.createElement('div', { className: 'mopsBanner err', role: 'alert' }, actionError || error || searchError)
              : null,
            stagedLive && !confirmAction
              ? React.createElement(
                  'div',
                  { className: 'mopsBanner warn', role: 'status' },
                  React.createElement(
                    'span',
                    null,
                    staged.kind === 'restore'
                      ? t('panel.stagePendingRestore')
                      : stagedCount > 0
                        ? t('panel.stagePending', { n: String(stagedCount) })
                        : t('panel.stagePendingBare'),
                  ),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'mopsAction primary',
                      style: { marginLeft: 10 },
                      disabled: !!busy,
                      onClick: () => void commitStaged(),
                    },
                    busy === 'stage-commit' ? t('panel.busy') : t('panel.stageCommit'),
                  ),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'mopsAction',
                      style: { marginLeft: 6 },
                      disabled: !!busy,
                      onClick: () => void cancelStaged(),
                    },
                    busy === 'stage-cancel' ? t('panel.busy') : t('panel.stageCancel'),
                  ),
                )
              : null,
            deferredPurge && !confirmAction
              ? React.createElement(
                  'div',
                  { className: 'mopsBanner warn', role: 'status' },
                  React.createElement('span', null, t('panel.purgeDeferred')),
                  React.createElement('span', { className: 'mopsBannerHint' }, t('panel.forcePurgeHint')),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'mopsAction danger',
                      style: { marginLeft: 10 },
                      disabled: !!busy,
                      'aria-label':
                        forceArm === deferredPurge.trashId
                          ? t('panel.forcePurgeConfirm')
                          : t('panel.forcePurge'),
                      onClick: () => void forcePurge(),
                    },
                    busy === 'force:' + deferredPurge.trashId
                      ? t('panel.busy')
                      : forceArm === deferredPurge.trashId
                        ? t('panel.forcePurgeConfirm')
                        : t('panel.forcePurge'),
                  ),
                )
              : null,
            done
              ? React.createElement(
                  'div',
                  { className: 'mopsBanner ok' },
                  done,
                  childId
                    ? React.createElement(
                        'button',
                        {
                          type: 'button',
                          className: 'mopsAction primary',
                          style: { marginLeft: 10 },
                          onClick: () => {
                            safeOpenSession(childId, 'panel-branch')
                          },
                        },
                        t('panel.openNew'),
                      )
                    : null,
                )
              : null,
            tab === 'messages'
              ? React.createElement(
                  'div',
                  {
                    className: 'mopsTabPanel',
                    role: 'tabpanel',
                    id: 'mops-tabpanel-messages',
                    'aria-labelledby': 'mops-tab-messages',
                  },
                  React.createElement(
                    'div',
                    { className: 'mopsSearchRow' },
                    React.createElement('input', {
                      ref: searchRef,
                      className: 'mopsSearch',
                      value: query,
                      placeholder: t('panel.searchHint'),
                      'aria-label': t('panel.search'),
                      // PA-3：Enter/↓ 直接进列表并选中第一条（不必 Tab 过全部 chips）
                      onKeyDown: e => {
                        if (e.key !== 'Enter' && e.key !== 'ArrowDown') return
                        e.preventDefault()
                        if (listRef.current) listRef.current.focus()
                        const first = rows[0]
                        if (first) pick(first)
                      },
                      onChange: e => {
                        const nextQuery = e.target.value
                        setQuery(nextQuery)
                        // 0.80.3（P2-5）：立即清掉旧 hits 并标记加载，不等防抖/响应。
                        setHits(null)
                        setSearchError(null)
                        setSearchPartial(null)
                        setSearching(nextQuery.trim().length > 0)
                        clearPick()
                        scrollTopLatestRef.current = 0
                        setScrollTop(0)
                        if (listRef.current) listRef.current.scrollTop = 0
                      },
                    }),
                  ),
                  React.createElement(
                    'div',
                    { className: 'mopsChips' },
                    ['all', 'user', 'assistant', 'tool'].map(key =>
                      React.createElement(
                        'button',
                        {
                          key,
                          type: 'button',
                          className: 'mopsChip' + (role === key ? ' on' : ''),
                          onClick: () => {
                            setRole(key)
                            setHits(null)
                            setSearchError(null)
                            setSearchPartial(null)
                            setSearching(query.trim().length > 0)
                            clearPick()
                            scrollTopLatestRef.current = 0
                            setScrollTop(0)
                            if (listRef.current) listRef.current.scrollTop = 0
                          },
                        },
                        t('panel.' + key),
                      ),
                    ),
                    React.createElement(
                      'label',
                      { className: 'mopsToggle' },
                      React.createElement('input', {
                        type: 'checkbox',
                        checked: includeShadowed,
                        onChange: e => {
                          setIncludeShadowed(e.target.checked)
                          clearPick()
                          scrollTopLatestRef.current = 0
                          setScrollTop(0)
                          if (listRef.current) listRef.current.scrollTop = 0
                        },
                      }),
                      t('panel.includeShadowed'),
                    ),
                  ),
                  // 0.52.0：只读尾窗横幅（放在列表上方，不随行滚走）。
                  // `{size}` 用实际窗口字节，`{n}` 用尾窗行数。
                  partialInfo
                    ? React.createElement(
                        'div',
                        { className: 'mopsPartial', role: 'status', 'aria-live': 'polite' },
                        partialInfo.windowBytes
                          ? t('panel.partialReadonly', {
                              size: (partialInfo.windowBytes / 1048576).toFixed(1) + 'MB',
                              n: partialInfo.rows,
                            })
                          : t('panel.partialUnknown'),
                      )
                    : null,
                  searchPartial === 'derive-degraded'
                    ? React.createElement(
                        'div',
                        { className: 'mopsPartial', role: 'status', 'aria-live': 'polite' },
                        t('panel.searchDegraded'),
                      )
                    : null,
                  React.createElement(
                    'div',
                    {
                      className: 'mopsList',
                      ref: listRef,
                      role: state === 'ready' && rows.length ? 'listbox' : 'region',
                      tabIndex: state === 'ready' && rows.length ? 0 : -1,
                      'aria-label': t('panel.messages'),
                      'aria-busy': state === 'loading' || showSearchLoading ? 'true' : undefined,
                      'aria-activedescendant': state === 'ready' && activeRendered ? 'mops-opt-' + picked.seq : undefined,
                      onKeyDown: handleListKeyDown,
                      onScroll: e => {
                        // 0.33.4：滚动按帧合批，避免每个 scroll 事件都重渲染。
                        // 0.80.7：位置不能捕获首个事件 —— 同帧后续 scroll 必须更新最新值，
                        // rAF 回调只读最新位置（快速滚动/滚动条跳转不再落后一帧）。
                        // 0.80.8：排程句柄可取消；关闭/切会话/卸载时清掉，避免迟到帧写状态。
                        scrollTopLatestRef.current = e.currentTarget.scrollTop
                        if (scrollRaf.current != null) return
                        const token = {}
                        const flush = () => {
                          if (scrollRaf.current !== token) return
                          scrollRaf.current = null
                          scrollRafCancelRef.current = null
                          if (!openRef.current) return
                          setScrollTop(scrollTopLatestRef.current)
                        }
                        if (typeof requestAnimationFrame === 'function') {
                          const id = requestAnimationFrame(flush)
                          scrollRaf.current = token
                          scrollRafCancelRef.current = () => {
                            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
                          }
                        } else {
                          const id = setTimeout(flush, 16)
                          scrollRaf.current = token
                          scrollRafCancelRef.current = () => clearTimeout(id)
                        }
                      },
                    },
                    state === 'loading' || state === 'idle'
                      ? React.createElement('div', { className: 'mopsEmpty', role: 'status', 'aria-live': 'polite' }, t('panel.loading'))
                      : state === 'error'
                        ? React.createElement(
                            'div',
                            { className: 'mopsEmpty mopsErrorState', role: 'alert' },
                            React.createElement('span', null, loadError || t('panel.loadFail')),
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'mopsAction',
                                onClick: () => {
                                  loadMessages(false)
                                  schedulePanelTimer(() => {
                                    if (searchRef.current) searchRef.current.focus()
                                  }, 0)
                                },
                              },
                              t('panel.retry'),
                            ),
                          )
                        : rows.length === 0
                          ? React.createElement(
                              'div',
                              { className: 'mopsEmpty', role: 'status', 'aria-live': 'polite' },
                              showSearchLoading ? t('panel.searching') : query.trim() ? t('panel.noMatch') : t('panel.empty'),
                            )
                          : React.createElement(
                              'div',
                              { style: { height: rows.length * PANEL_ROW_H, position: 'relative' } },
                              windowRows.map((m, i) =>
                                React.createElement(
                                  'div',
                                  {
                                    key: m.seq,
                                    id: 'mops-opt-' + m.seq,
                                    role: 'option',
                                    // 显式 false：listbox 的 option 要么 true 要么 false，
                                    // 缺省（undefined → 无属性）会让部分读屏报「未定义」。
                                    'aria-selected': !!(pickedLive && pickedLive.seq === m.seq),
                                    'aria-setsize': rows.length,
                                    'aria-posinset': start + i + 1,
                                    tabIndex: -1,
                                    className:
                                      'mopsRow' +
                                      (pickedLive && pickedLive.seq === m.seq ? ' on' : '') +
                                      (m.shadowed ? ' shadowed' : '') +
                                      (m.replayed === true ? ' replay' : '') +
                                      (isTurnStart(m) ? ' turnStart' : ''),
                                    style: { top: (start + i) * PANEL_ROW_H, height: PANEL_ROW_H },
                                    onClick: () => {
                                      pick(m)
                                      if (listRef.current) listRef.current.focus()
                                    },
                                    // 0.50.0：副本必须在鼠标/读屏两条通道上都能认出来 ——
                                    // 可见徽标之外，title 与 aria-label 也带「原件在 seq N」。
                                    title:
                                      '#' +
                                      m.seq +
                                      ' ' +
                                      (m.role || '') +
                                      ' · ' +
                                      (m.snippet || '') +
                                      (m.replayed === true ? ' · ' + replayCopyText(t, m.replayedFrom) : ''),
                                    // 0.58.0（Lighthouse label-content-name-mismatch）：**不要**用
                                    // aria-label 覆盖可访问名 —— 名称必须与可见文本一致（行号 + 角色
                                    // 字形 + 副本徽标 + 片段 + 时间），否则自动审计判红、读屏念的
                                    // 和眼前看到的也对不上。语义补充（本地化角色词 / 已回滚 /
                                    // 副本原件 seq）走 aria-describedby，指向行内 display:none 的
                                    // 说明节点：accname 允许引用隐藏节点，而它不会进入可见文本。
                                    'aria-describedby': 'mops-row-desc-' + m.seq,
                                  },
                                  React.createElement(
                                    'span',
                                    { className: 'mopsSeqStack' },
                                    isTurnStart(m)
                                      ? React.createElement(
                                          'span',
                                          { className: 'mopsTurnTag' },
                                          t('panel.turn', { n: String(turnInfo.heads.get(m.seq)) }),
                                        )
                                      : null,
                                    React.createElement('span', { className: 'mopsSeq' }, '#' + m.seq),
                                  ),
                                  React.createElement(
                                    'span',
                                    { className: 'mopsRole', 'data-role': m.role || 'other', title: roleLabel(t, m.role) },
                                    roleLabel(t, m.role),
                                  ),
                                  React.createElement(
                                    'span',
                                    { className: 'mopsSnippet' },
                                    // 徽标内联在片段前：行高不变；不可聚焦（span、无 tabIndex），
                                    // 装饰性 —— 读屏由行 aria-label 统一说明，避免重复播报。
                                    shadowKindOf(m)
                                      ? React.createElement(
                                          'span',
                                          { className: 'mopsRowBadge', 'aria-hidden': 'true' },
                                          shadowBadgeText(t, shadowKindOf(m)),
                                        )
                                      : null,
                                    m.replayed === true
                                      ? React.createElement(
                                          'span',
                                          {
                                            className: 'mopsReplayBadge',
                                            'aria-hidden': 'true',
                                            title: replayCopyText(t, m.replayedFrom),
                                            style: REPLAY_BADGE_STYLE,
                                          },
                                          t('panel.replayed'),
                                        )
                                      : null,
                                    m.snippet || '—',
                                  ),
                                  React.createElement('span', { className: 'mopsClock' }, fmtClock(m.time)),
                                  // 可访问描述：display:none 仍可被 aria-describedby 引用，
                                  // 且不进入「可见文本」——不破坏 label-in-name。
                                  React.createElement(
                                    'span',
                                    { id: 'mops-row-desc-' + m.seq, style: { display: 'none' } },
                                    // 0.71.0：角色词与「已回滚」现在都是**可见文本**（行内徽标 +
                                    // 本地化角色词），描述里再写一遍会被读屏念两遍；这里只留
                                    // 可见文本里放不下的补充信息（副本原件 seq）。
                                    (m.replayed === true ? replayCopyText(t, m.replayedFrom) : ''),
                                  ),
                                ),
                              ),
                            ),
                  ),
                  React.createElement(
                    'div',
                    { className: 'mopsDetail' },
                    pickedLive
                      ? React.createElement(
                          React.Fragment,
                          null,
                          React.createElement(
                            'div',
                            { className: 'mopsDetailMeta' },
                            React.createElement('span', null, '#' + pickedLive.seq),
                            React.createElement('span', null, pickedLive.role || ''),
                            shadowKindOf(pickedLive)
                              ? React.createElement('span', null, shadowDetailText(t, shadowKindOf(pickedLive)))
                              : null,
                            // 0.50.0：详情区整句说明它是恢复重放出的副本，原件在哪个 seq。
                            pickedLive.replayed === true
                              ? React.createElement(
                                  'span',
                                  { className: 'mopsReplayInfo' },
                                  replayCopyText(t, pickedLive.replayedFrom),
                                )
                              : null,
                            pickedLive.time ? React.createElement('span', null, fmtClock(pickedLive.time)) : null,
                          ),
                          React.createElement(
                            'pre',
                            { className: 'mopsDetailText' },
                            detailState === 'loading' ? t('panel.detailLoading') : detail || pickedLive.snippet || '—',
                          ),
                          detailState === 'snippet'
                            ? React.createElement('div', { className: 'mopsDetailNote' }, t('panel.snippetOnly'))
                            : detailState === 'timeout'
                              ? React.createElement('div', { className: 'mopsDetailNote' }, t('panel.detailTimeout'))
                              : null,
                          // 0.55.0：全文来自只读尾窗时明说 —— 否则用户以为这就是完整会话原文。
                          detailTailWindow
                            ? React.createElement('div', { className: 'mopsDetailNote', role: 'status' }, t('panel.detailTailWindow'))
                            : null,
                          React.createElement(
                            'div',
                            { className: 'mopsActions' },
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'mopsAction primary',
                                disabled: !canRevert || !!confirmAction,
                                ref: revertBtnRef,
                                onClick: () => setConfirmAction('revert'),
                                title: t('panel.revertHint'),
                              },
                              t('panel.revert') + (revertCount ? ' · ' + revertCount : ''),
                            ),
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'mopsAction danger',
                                disabled: !canAct || !!confirmAction,
                                ref: deleteOneBtnRef,
                                onClick: () => setConfirmAction('delete'),
                                title: t('panel.deleteHint'),
                              },
                              t('panel.delete'),
                            ),
                            // 分叉同样只对用户消息可用（AI 消息没有可回填的原文），
                            // 语义 = opencode 的 before：新会话不含此条，原文进新会话输入框。
                            React.createElement(
                              'button',
                              {
                                type: 'button',
                                className: 'mopsAction',
                                disabled: !canFork || !!confirmAction,
                                onClick: () => runAction('branch'),
                                title: pickedIsUser ? t('panel.branchHint') : t('panel.branchUserOnly'),
                              },
                              t('panel.branch'),
                            ),
                          ),
                          confirmAction
                            ? React.createElement(
                                'div',
                                {
                                  className: 'mopsActionConfirm',
                                  ref: actionConfirmRef,
                                  // 行内确认层：Tab 陷阱已把作用域切到这里、背景也被
                                  // inert/aria-hidden 隔离，故按模态 alertdialog 暴露，
                                  // 读屏才会把它当成一个需要回应的对话框而不是普通分组。
                                  role: 'alertdialog',
                                  'aria-modal': 'true',
                                  tabIndex: -1,
                                  'aria-labelledby': 'mops-action-confirm-title',
                                  'aria-describedby': 'mops-action-confirm-impact',
                                },
                                React.createElement(
                                  'div',
                                  { className: 'mopsImpactTitle', id: 'mops-action-confirm-title' },
                                  t(confirmAction === 'revert' ? 'panel.revertConfirmTitle' : 'panel.deleteConfirmTitle', {
                                    seq: String(pickedLive.seq),
                                  }),
                                ),
                                (actionError || error)
                                  ? React.createElement('div', { className: 'mopsBanner err', role: 'alert' }, actionError || error)
                                  : null,
                                React.createElement(
                                  'div',
                                  { className: 'mopsImpact', id: 'mops-action-confirm-impact' },
                                  confirmAction === 'revert'
                                    ? t('panel.revertConfirmBody', {
                                        start: String(pickedLive.seq),
                                        end: String(revertEnd),
                                        n: String(revertCount),
                                        v: String(revertVisibleCount),
                                      })
                                    : t('panel.deleteConfirmBody'),
                                ),
                                React.createElement(
                                  'div',
                                  { className: 'mopsConfirmRow' },
                                  React.createElement(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'mopsAction',
                                      onClick: cancelAction,
                                      disabled: !!busy,
                                    },
                                    t('panel.cancel'),
                                  ),
                                  React.createElement(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'mopsAction danger',
                                      onClick: () => runAction(confirmAction, true),
                                      disabled: !!busy || !canAct,
                                    },
                                    busy === confirmAction
                                      ? t('panel.busy')
                                      : t(confirmAction === 'revert' ? 'panel.confirmRevert' : 'panel.confirmDeleteOne'),
                                  ),
                                ),
                              )
                            : null,
                        )
                      : React.createElement('div', { className: 'mopsDetailHint' }, t('panel.selectHint')),
                  ),
                  React.createElement(
                    'footer',
                    { className: 'mopsPanelFoot' },
                    React.createElement(
                      'span',
                      { className: 'mopsCount' },
                      t('panel.count', { n: String(totalCount), v: String(visibleCount), s: String(shadowedCount) }),
                    ),
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'mopsDanger',
                        ref: deleteBtnRef,
                        disabled: !!busy || !!deleteBlockedReason,
                        title: deleteBlockedReason || undefined,
                        onClick: () => {
                          setConfirmTitle('')
                          setDeleteError(null)
                          setConfirmAction(null)
                          setConfirmDelete(true)
                        },
                      },
                      t('panel.deleteSession'),
                    ),
                  ),
                )
              : React.createElement(
                  'div',
                  {
                    className: 'mopsList',
                    style: { borderTop: 0 },
                    role: 'tabpanel',
                    id: 'mops-tabpanel-trash',
                    'aria-labelledby': 'mops-tab-trash',
                    'aria-busy': trashState === 'loading' ? 'true' : undefined,
                  },
                  trashState === 'loading' || trashState === 'idle'
                    ? React.createElement('div', { className: 'mopsEmpty', role: 'status', 'aria-live': 'polite' }, t('panel.loading'))
                    : trashState === 'error'
                      ? React.createElement(
                          'div',
                          { className: 'mopsEmpty mopsErrorState', role: 'alert' },
                          React.createElement('span', null, trashError || t('panel.loadFail')),
                          React.createElement(
                            'button',
                            {
                              type: 'button',
                              className: 'mopsAction',
                              onClick: () => {
                                loadTrash()
                                schedulePanelTimer(() => {
                                  if (panelRef.current) panelRef.current.focus()
                                }, 0)
                              },
                            },
                            t('panel.retry'),
                          ),
                        )
                      : React.createElement(TrashRows, {
                          entries: trash,
                          busy,
                          purgeId,
                          t,
                          onRestore: restoreEntry,
                          onPurge: purgeEntry,
                        }),
                ),
          ),
          React.createElement(
            'div',
            { className: 'mopsConfirmLayer' },
            confirmDelete
              ? React.createElement(
                  'div',
                  {
                    className: 'mopsConfirm',
                    ref: confirmRef,
                    role: 'alertdialog',
                    'aria-modal': 'true',
                    'aria-labelledby': 'mops-delete-title',
                    'aria-describedby': 'mops-delete-hint mops-delete-impact',
                    tabIndex: -1,
                  },
                  React.createElement('h3', { id: 'mops-delete-title' }, t('panel.deleteSession')),
                  React.createElement('p', { id: 'mops-delete-hint' }, t('panel.deleteSessionHint')),
                  React.createElement(
                    'p',
                    { className: 'mopsImpact', id: 'mops-delete-impact' },
                    t('panel.deleteSessionImpact', { n: String(totalCount) }),
                  ),
                  deleteBlockedReason
                    ? React.createElement('div', { className: 'mopsBanner warn', role: 'status' }, deleteBlockedReason)
                    : null,
                  targetRunning
                    ? React.createElement('div', { className: 'mopsBanner warn', role: 'status' }, t('panel.running'))
                    : null,
                  deleteError ? React.createElement('div', { className: 'mopsBanner err', role: 'alert' }, deleteError) : null,
                  React.createElement('input', {
                    id: 'mops-delete-title-input',
                    value: confirmTitle,
                    autoFocus: true,
                    'aria-label': t('panel.deleteSessionHint'),
                    'aria-describedby': 'mops-delete-hint',
                    placeholder: expectedDeleteTitle || (target ? target.title || target.sessionId : ''),
                    disabled: !!busy || targetRunning || !expectedDeleteTitle,
                    onChange: e => setConfirmTitle(e.target.value),
                    onKeyDown: e => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        if (canConfirmDelete) deleteSession()
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        closeConfirm()
                      }
                    },
                  }),
                  React.createElement(
                    'div',
                    { className: 'mopsConfirmRow' },
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'mopsAction',
                        onClick: closeConfirm,
                        disabled: busy === 'session-delete',
                      },
                      t('panel.cancel'),
                    ),
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'mopsAction danger',
                        disabled: !canConfirmDelete,
                        onClick: deleteSession,
                      },
                      busy === 'session-delete' ? t('panel.deleting') : t('panel.confirmDelete'),
                    ),
                  ),
                )
              : null,
          ),
        ),
      )
    }

    // --- 0.28.0 / 0.80.0 · 「编辑并重新发送」的编排层（独立编辑线）------------------
    //
    // 语义（用户原话：干净的定制编辑框，就在那条消息旁边展开，然后发送）：
    //
    //   点铅笔 → 纯读：预填 `/messages` 的 row.fullText，在**这条消息自己的行内**
    //            （气泡下、动作行上）展开编辑区。零写操作。
    //   取消 / Esc → 关闭编辑区并把焦点还给铅笔。零 fetch、零写盘、零 openSession。
    //   （0.28.0 起没有贴边浮层、也没有 click-outside：编辑区是行内元素。）
    //   点「保存并发送」这一刻才写，顺序严格如下：
    //     ① POST /api/message-ops/edit { sessionId, seq }（独立 edit marker，不是回撤）
    //          失败（含 409 运行中）→ 保留编辑区与用户已改的文本，报错，**零副作用**
    //     ② markRowsShadowedFrom(seq, shadowedSeqs) —— 本地防 409 护栏（精确集优先）
    //     ③ emitChanged + openSession  —— 视图重建（替换才立即可见）
    //     ④ sessions.using(...).prompt([{ type: 'text', text }], 'queue')
    //          —— 官方发送面。失败按 error.code/message 上抛，**不再**假成功
    //
    // 为什么删掉 0.20~0.25 的「写草稿 + 轮询 inputActions.submit」：
    //   老路径要先写 localStorage 草稿 → 重建视图 → 等宿主重挂编辑器（8×120ms 有界
    //   轮询）→ 再 setDraft + submit()。它有两个副作用：①改后的文本**留在 composer**
    //   （用户发完还看得见同一段字，正是「UI 上又复现一遍」）；②轮询期间宿主任何重渲染
    //   都可能让 submit 打到已 dispose 的实例。官方 `sessions.using` + `session.prompt`
    //   是宿主自己的发送面：排队语义由宿主保证，失败有结构化 error code。
    //
    // 老宿主降级（sessions 服务 / session.prompt 缺席）：**唯一**兜底 = 把文本写进该
    // 会话草稿并回读校验，再提示按回车（edit.manual）。只有这一条，绝不复制第二套
    // composer 逻辑。降级路径返回 persisted，组件据此选择文案。
    //
    // 为什么不用 fork：「分叉」的语义是源会话一字不动；同一个「编辑」动作若在铅笔里
    // 改写源会话、在分叉里保留源会话，就是两套相反语义 —— 用户无法预期。
    /**
     * 官方 session 引用来源标签。
     *
     * `SessionReferenceSource` 是**声明合并可扩展**的开放表（宿主只内置
     * controllerOperation / gateway 两项），第三方插件自报一个标签是官方允许的用法
     * （第三方 message-edit 插件同样用 'messageEdit'）。它只进 retainedBy 计数，
     * 运行时**不做白名单校验**（已读 dsh-api-session-controller 的 retainScope 源码）。
     */

    // ══ 40-edit · 独立编辑线：官方发送面 + 唯一编排 ══
    const EDIT_SOURCE = 'messageEdit'

    /**
     * 官方发送面：`sessions.using(target, { source }, ref => ref.binding.session.prompt(...))`。
     *
     * 为什么手写 using 而不是 retain/release：官方 `using` 的实现就是
     * `retain()` → `await reference.ready` → `operation()` → **`finally release()`**
     * （已读 dsh-api-session-controller/lib/client.js）。自己 retain 就得多写一遍
     * release，失败路径更容易漏 —— 漏了就是 scope 永远不回收。
     *
     * 为什么 `prompt(..., 'queue')`：queue = 追加一轮，steer = 打断当前轮。编辑写入后
     * 会话在等新输入，queue 是官方的「接着跑一轮」语义（与宿主 composer 回车同一条
     * API）。运行中会话的编辑会被服务端 409 拦住（见 ①），所以不需要 steer 抢跑。
     *
     * @param text - 改后的文本
     * @param options - { rawSessionId, sessions }
     * @returns { ok, accepted?, unavailable?, reason? }
     */
    async function promptEditedText(text, options) {
      const opts = options || {}
      const rawSessionId = String(opts.rawSessionId || '').trim()
      const sessions = opts.sessions || __sessionsSvc
      if (!sessions || typeof sessions.using !== 'function') {
        return { ok: false, unavailable: true, reason: 'sessions service unavailable' }
      }
      try {
        return await sessions.using(rawSessionId, { source: EDIT_SOURCE }, async reference => {
          if (reference && reference.ready) await reference.ready
          const face = reference && reference.binding ? reference.binding.session : null
          if (!face || typeof face.prompt !== 'function') {
            return { ok: false, unavailable: true, reason: 'session.prompt unavailable' }
          }
          let result = null
          try {
            result = await face.prompt([{ type: 'text', text: text }], 'queue')
          } catch (e) {
            return { ok: false, reason: e && e.message ? e.message : String(e) }
          }
          if (!result || result.ok !== true) {
            const err = result && result.error
            return { ok: false, reason: (err && (err.code || err.message)) || 'prompt rejected' }
          }
          return { ok: true, accepted: true }
        })
      } catch (e) {
        // `using` 的 acquisition 失败（未知会话 / generation 已 dispose）也走这里。
        return { ok: false, reason: e && e.message ? e.message : String(e) }
      }
    }

    /**
     * 「编辑并重新发送」的唯一编排实现（0.80.0 起独立于回撤线：POST /edit）。
     *
     * 抽成具名函数（而不是埋在组件里）有两个理由：
     *   1. 时序是本功能的核心契约，必须能被测试**真执行**断言
     *      （edit 失败 → 零 prompt、零草稿、零视图重建）。
     *   2. 组件只负责 UI 状态；失败时「保留文本」由调用方按返回值决定。
     *
     * @param options - { sessionId, rawSessionId, seq, text, deps, applied }
     *   sessionId    裸 uuid（给 HTTP）
     *   rawSessionId `session-` 前缀（给 sessions.using 与草稿键）；缺省从 sessionId 补
     *   applied      编辑已经成功写入过一次（「重新发送」）：跳过 ①~③，直接走 ④。
     *                同一个 seq 再编辑必然 409，所以重试只能重发。
     *   deps         可注入的副作用集合（测试用）；缺省取真实实现
     * @returns Promise<{ok, stage, submitted?, mode?, manual?, persisted?, reason?, status?}>
     *   stage: 'validate' | 'edit' | 'send' | 'done'
     */
    async function sendEditAndResend(options) {
      const opts = options || {}
      const sessionId = String(opts.sessionId || '').trim()
      // sessions.using 与草稿键都必须用带 `session-` 前缀的写法：裸 uuid 会让宿主
      // `sessions.retain` 抛 `unknown session`（0.9.6 事故，见 afterWrite 注释）。
      const rawSessionId = String(opts.rawSessionId || '').trim() || (sessionId ? 'session-' + sessionId : '')
      const seq = opts.seq
      const text = typeof opts.text === 'string' ? opts.text : ''
      const deps = opts.deps || {}
      const applied = opts.applied === true
      // ⚠️ 先只解析 fetch：编辑写入失败时**不得**触碰任何草稿/视图副作用，
      // 连「解析实现」都不该发生在失败之前（解析顺序 = 语义顺序）。
      const doFetch = deps.fetch || fetch

      if (!sessionId) return { ok: false, stage: 'validate', reason: 'invalid target' }
      if (!applied && !(Number.isSafeInteger(seq) && seq >= 0)) return { ok: false, stage: 'validate', reason: 'invalid target' }
      if (text.trim() === '') return { ok: false, stage: 'validate', reason: 'empty' }

      if (!applied) {
        // ① 编辑写入（独立 edit marker）：失败就**什么都不做**（不写草稿、不重建视图、不动编辑器）
        let res = null
        let data = null
        try {
          res = await doFetch('/api/message-ops/edit', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, seq }),
          })
          // ⚠️ 本函数是**可被单独抽取执行**的编排层（contract-hardening 用 new Function
          // 抽它来断言时序），因此不许依赖模块级 helper —— 这里保留内联读法；
          // 语义与 readOpsJson 一致：解析失败 = {}，绝不当成「服务端说了什么」。
          data = await res.json().catch(() => null)
        } catch (e) {
          return { ok: false, stage: 'edit', reason: e && e.message ? e.message : String(e) }
        }
        if (!res || !res.ok || !data || data.ok !== true) {
          return {
            ok: false,
            stage: 'edit',
            status: res ? res.status : 0,
            reason: (data && data.error) || 'HTTP ' + (res ? res.status : '?'),
          }
        }

        // ── 编辑写入已成功 ── 从这里开始才解析并使用其余副作用 ──────────────────
        const markShadowed = deps.markRowsShadowedFrom || markRowsShadowedFrom
        const doEmitChanged = deps.emitChanged || emitChanged
        const doOpenSession = deps.openSessionById || openSessionById

        // ② 防 409 护栏：本地缓存里被替换的行立刻标成已遮蔽。服务端给了精确
        //    `shadowedSeqs` 就只标那些行；老服务端没有该字段时仍按 `>= seq` 兜底。
        try {
          markShadowed(seq, data && data.shadowedSeqs, 'edit')
        } catch (e) {
          console.warn('[message-ops] markRowsShadowedFrom failed:', e)
        }

        // ③ 通知 + 重建视图（rawSessionId 带前缀；裸 uuid 会抛 unknown session）
        try {
          doEmitChanged()
        } catch (e) {
          /* 广播失败不阻断写结果 */
        }
        try {
          doOpenSession(rawSessionId)
        } catch (e) {
          console.warn('[message-ops] openSession failed:', e)
        }
      }

      // ④ 官方 prompt —— **恰好一次**。注入位是 deps.prompt(text, 'queue')：
      //    真执行测试与 contract-hardening 都从这个面观测，不靠源码形状。
      const doPrompt = deps.prompt || (t => promptEditedText(t, { rawSessionId: rawSessionId, sessions: deps.sessions }))
      let sent = null
      try {
        sent = await doPrompt(text, 'queue')
      } catch (e) {
        sent = { ok: false, reason: e && e.message ? e.message : String(e) }
      }
      if (sent && sent.ok === true) {
        return { ok: true, stage: 'done', submitted: true, mode: 'official' }
      }

      // 老宿主（官方发送面缺席）→ **唯一**降级：写草稿 + 回读校验 + 提示按回车。
      // 这一条只属于首次编辑写入成功后的宿主能力降级；重试发送（applied=true）
      // 不允许回落写草稿（否则会把改后文本塞回 composer，违背独立编辑线约定），
      // 按发送失败留在重试界面。
      if (sent && sent.unavailable === true && !applied) {
        const doWrite = deps.writeSessionDraft || writeSessionDraft
        const doRead = deps.readSessionDraft || readSessionDraft
        let persisted = false
        try {
          persisted = doWrite(rawSessionId, text) === true
        } catch (e) {
          console.warn('[message-ops] writeSessionDraft failed:', e)
        }
        // 回读校验：只有读到**不同的非空值**才算落盘失败（读不到时保持原判断，不误判）
        if (persisted && typeof doRead === 'function') {
          try {
            const stored = doRead(rawSessionId)
            if (stored != null && stored !== text) persisted = false
          } catch (e) {
            /* 读回失败不推翻写入结果 */
          }
        }
        return { ok: true, stage: 'done', submitted: false, mode: 'manual', manual: true, persisted: persisted }
      }

      // 官方面在、但拒收/抛错（或重试时发送面不可用）：**编辑已经成功**，绝不能返回
      // ok:false 让 UI 报「编辑失败」。
      // 单列 stage:'send'，组件据此给「编辑已生效但发送被拒」的文案。
      const reason = sent && sent.reason ? String(sent.reason) : 'prompt rejected'
      return { ok: false, stage: 'send', submitted: false, mode: 'official', reason: reason }
    }

    // --- 0.28.0 就地编辑（替代 0.26 的浮动编辑层）-------------------------------
    //
    // 为什么重写：官方 `useAnchoredPosition` 在当前宿主（0.2.2-rc.5 构建产物）里
    // **已不存在**（只剩 `useAnchoredMaxHeight`），旧实现的
    // `useAnchoredPosition = primitives.useAnchoredPosition || (() => null)` 静默降级
    // → 面板永远停在 `visibility:hidden` 的测量态、坐标 (0,0)（真机复现）。
    //
    // 就地编辑不依赖任何定位 API：编辑器直接挂进这条消息自己的行里（气泡下方、
    // 动作行上方），宿主滚动/重排都带着它走。保存 = 独立编辑写入 + 官方 prompt
    // （仍由 `sendEditAndResend` 单一编排，时序契约不变）。

    // ══ 50-inline-edit · 就地编辑（气泡下、动作行上） ══
    const IE_STYLE_ID = 'dsh-message-ops-inline-edit-style'
    const IE_CLASS = 'mopsIeWrap'
    /** 当前打开的编辑器。宿主重建块时会换掉 DOM，靠它按 seq 重挂（文本不丢）。 */
    let inlineEdit = null

    /**
     * 我们自己通过 `stageDraft` 写进宿主草稿键的文本（sessionId → 文本）。
     *
     * 用途：官方发送成功时把**这一份**同值草稿清掉。没有它就只能靠「草稿文本等于
     * 刚发出的文本」来猜，会误删用户本来就在 composer 里手打的同名字串。
     */
    // 0.80.3（P2-8）：只记录「我们写过」的草稿以便官方发送成功后清理；值带写入
    // 时间与上限，避免跨会话的长文本在模块闭包里长期驻留（TTL / 条数上限 / 会话
    // 删除 / 草稿被清空或改写时清理）。
    const STAGED_DRAFT_TTL_MS = 10 * 60 * 1000
    const STAGED_DRAFT_MAX = 16
    const __stagedDrafts = new Map()

    /**
     * IME 闸：compositionstart/end 状态 + keyup 复位 + window blur 复位。
     *
     * 语义与宿主 `@deepseek-ai/dsh-client-ui-primitives` 的 `observeComposition`
     * 一致（`guards(event)` 为 true 表示这次按键属于组词，且**消费**一次
     * compositionend 标记）。只看 `event.isComposing / keyCode` 不够：
     * Safari 在 compositionend **之后**才派发确认用的 Enter keydown，那时
     * `isComposing` 已是 false —— 真执行复现见
     * `test/client-inline-edit-audit.test.js` 的 IME 用例。
     *
     * @param ta - 编辑框（textarea）
     * @returns `{guards, dispose}`；dispose 必须在关闭编辑器时调用
     */
    function createInlineComposition(ta) {
      let composing = false
      let ended = false
      const start = () => {
        composing = true
      }
      const end = () => {
        composing = false
        ended = true
      }
      const release = () => {
        ended = false
      }
      const blur = () => {
        composing = false
        ended = false
      }
      try {
        ta.addEventListener('compositionstart', start)
        ta.addEventListener('compositionend', end)
        ta.addEventListener('keyup', release)
        window.addEventListener('blur', blur)
      } catch (e) {
        /* 老宿主/受限 DOM：装不上闸也不阻断编辑（事件字段仍是兜底判据） */
      }
      return {
        guards(event) {
          const guarded = composing || ended || event.isComposing === true || event.keyCode === 229
          ended = false
          return guarded
        },
        dispose() {
          try {
            ta.removeEventListener('compositionstart', start)
            ta.removeEventListener('compositionend', end)
            ta.removeEventListener('keyup', release)
            window.removeEventListener('blur', blur)
          } catch (e) {
            /* 已卸载 */
          }
        },
      }
    }

    /** 就地编辑样式：只用已确认存在的 token；不做 absolute/fixed 定位。 */
    function ensureIeStyle() {
      try {
        if (typeof document === 'undefined' || !document.head) return
        if (document.getElementById(IE_STYLE_ID)) return
        const tag = document.createElement('style')
        tag.id = IE_STYLE_ID
        tag.textContent = [
          '.mopsIeWrap{display:flex;flex-direction:column;gap:8px;align-self:flex-end;width:min(calc(var(--dsh-chat-content-width,748px)*.702),82%);margin-top:2px;text-align:left}',
          '.mopsIeWrap *{box-sizing:border-box}',
          '.mopsIeText{width:100%;min-height:72px;max-height:32vh;resize:vertical;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,#e6e6e6);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-size:14px;line-height:1.6}',
          '.mopsIeText:focus{border-color:var(--dsw-alias-state-business-primary,#4d6bfe);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 24%,transparent)}',
          '.mopsIeText:disabled{opacity:.7}',
          '.mopsIeHint{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#61666b)}',
          '.mopsIeStatus{font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#d33)}',
          '.mopsIeActions{display:flex;align-items:center;justify-content:flex-end;gap:8px}',
          '.mopsIeBtn{height:28px;padding:0 12px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l2,#e6e6e6);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-size:13px;cursor:pointer}',
          '.mopsIeBtn:disabled{opacity:.55;cursor:default}',
          '.mopsIePrimary{background:var(--dsw-alias-label-primary,#0f1115);color:var(--dsw-alias-bg-layer-1,#fff);border-color:transparent}',
          '.mopsIeGhost{background:transparent}',
        ].join('')
        document.head.appendChild(tag)
      } catch (e) {
        /* 样式注入失败不阻断编辑（宿主禁用 style 时会退化） */
      }
    }

    /**
     * 关闭编辑区。
     *
     * `restoreFocus` 默认 true：Esc / 取消后把焦点还给铅笔按钮 —— 否则焦点掉到
     * body，键盘用户会丢失位置（真机实测：Esc 后 document.activeElement 是 BODY）。
     * 发送成功后不还原：那一行会被编辑替换重建，旧按钮已不在 DOM 里。
     *
     * @param {'close'|'sent'} reason 关闭原因（sent = 发送成功，行会被重建）
     */
    function closeInlineEdit(reason) {
      const prev = inlineEdit
      if (prev && prev.el && prev.el.isConnected) {
        try {
          prev.el.remove()
        } catch (e) {
          console.warn('[message-ops] inline editor remove failed:', e)
        }
      }
      inlineEdit = null
      if (prev && typeof prev.disposeComposition === 'function') {
        try {
          prev.disposeComposition()
        } catch (e) {
          console.warn('[message-ops] inline editor IME guard dispose failed:', e)
        }
      }
      if (prev && prev.btn && prev.btn.isConnected) {
        try {
          prev.btn.setAttribute('aria-expanded', 'false')
          prev.btn.removeAttribute('aria-controls')
        } catch (e) {
          /* aria 复位失败不影响编辑 */
        }
      }
      if ((reason || 'close') === 'close' && prev && prev.btn && prev.btn.isConnected) {
        try {
          prev.btn.focus()
        } catch (e) {
          /* 焦点归还失败不影响编辑 */
        }
      }
    }

    /** 周期刷新编辑区的运行态（scan 每帧调用；编辑器没开时是空操作）。 */
    function paintInlineEdit() {
      if (inlineEdit && typeof inlineEdit.paint === 'function') {
        try {
          inlineEdit.paint()
        } catch (e) {
          console.warn('[message-ops] inline editor paint failed:', e)
        }
      }
    }

    // ══ 0.80.2 · 发送被拒后的独立重试 UX ══
    //
    // 编辑写入（POST /edit）成功后，官方 prompt 仍可能被拒（stage:'send'）。
    // 这条线属于「编辑」而不是「回撤/composer」：改后文本**不得**塞回输入框或写草稿，
    // 也不能因为原消息行已被遮蔽/重建就丢掉用户重发的机会。因此重试 UI 是挂在
    // document.body 上的独立浮条（不依附消息行、不在 composer 里），按会话保存最近
    // 一条待重试编辑；重试只走官方 prompt（applied:true），放弃保留已生效编辑并刷新。
    const EDIT_RETRY_ID = 'dsh-message-ops-edit-retry'
    const EDIT_RETRY_STYLE_ID = 'dsh-message-ops-edit-retry-style'
    /** 裸会话 id → 待重试记录（最近一条覆盖更早的）。 */
    const __editRetries = new Map()
    let __editRetryLastKey = null
    let __editRetryEl = null
    let __editRetryParts = null

    function editRetryKey(rawSid) {
      return bareSessionId(rawSid)
    }

    /** 当前会话应显示的重试记录；当前会话未知（测试/老宿主未挂载）时退回最近一条。 */
    function activeEditRetry() {
      const cur = __currentSessionId ? bareSessionId(__currentSessionId) : ''
      if (cur) return __editRetries.get(cur) || null
      if (__editRetryLastKey && __editRetries.has(__editRetryLastKey)) return __editRetries.get(__editRetryLastKey) || null
      return null
    }

    /** 待重试状态的只读快照（测试观测口；不含函数引用）。 */
    function peekEditRetry(rawSid) {
      const key = rawSid ? editRetryKey(rawSid) : ''
      const rec = key ? __editRetries.get(key) : __editRetryLastKey ? __editRetries.get(__editRetryLastKey) : null
      if (!rec) return null
      return {
        key: rec.key,
        sid: rec.sid,
        rawSid: rec.rawSid,
        seq: rec.seq,
        text: rec.text,
        reason: rec.reason,
        busy: rec.busy === true,
      }
    }

    function ensureEditRetryStyle() {
      try {
        if (typeof document === 'undefined' || !document.head) return
        if (typeof document.getElementById === 'function' && document.getElementById(EDIT_RETRY_STYLE_ID)) return
        const tag = document.createElement('style')
        tag.id = EDIT_RETRY_STYLE_ID
        tag.textContent = [
          '.mopsEditRetry{position:fixed;left:50%;bottom:calc(88px + env(safe-area-inset-bottom, 0px));transform:translateX(-50%);z-index:2147482999;box-sizing:border-box;display:flex;flex-direction:column;gap:6px;width:min(560px,calc(100vw - 32px));padding:10px 12px;border-radius:var(--dsw-radius-md,12px);border:1px solid var(--dsw-alias-border-l2,#e6e6e6);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);box-shadow:0 4px 16px rgba(0,0,0,.18);text-align:left}',
          '.mopsEditRetry *{box-sizing:border-box}',
          '.mopsEditRetryTitle{font-size:13px;font-weight:600;line-height:1.5}',
          '.mopsEditRetryReason{font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#c63b32);overflow-wrap:anywhere}',
          '.mopsEditRetryNote{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#61666b)}',
          '.mopsEditRetryActions{display:flex;align-items:center;justify-content:flex-end;gap:8px}',
          '.mopsEditRetryBtn{height:28px;padding:0 12px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--dsw-alias-border-l2,#e6e6e6);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-size:13px;cursor:pointer}',
          '.mopsEditRetryBtn:disabled{opacity:.55;cursor:default}',
          '.mopsEditRetryPrimary{background:var(--dsw-alias-label-primary,#0f1115);color:var(--dsw-alias-bg-layer-1,#fff);border-color:transparent}',
          '.mopsEditRetryGhost{background:transparent}',
          '.mopsEditRetryBtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,var(--dsw-alias-label-primary,#4d6bfe));outline-offset:1px}',
        ].join('')
        document.head.appendChild(tag)
      } catch (e) {
        /* 样式注入失败不阻断重试 */
      }
    }

    function ensureEditRetryEl() {
      ensureEditRetryStyle()
      if (__editRetryEl && __editRetryEl.isConnected) return __editRetryEl
      // HMR / 旧模块留下的同 id 节点：不接管旧监听器，摘掉重建。
      try {
        const stale = typeof document.getElementById === 'function' ? document.getElementById(EDIT_RETRY_ID) : null
        if (stale && stale !== __editRetryEl) stale.remove()
      } catch (e) {
        /* 旧节点已不存在 */
      }
      const el = document.createElement('div')
      el.id = EDIT_RETRY_ID
      el.className = 'mopsEditRetry'
      el.setAttribute('role', 'alert')
      const title = document.createElement('div')
      title.className = 'mopsEditRetryTitle'
      const reason = document.createElement('div')
      reason.className = 'mopsEditRetryReason'
      const note = document.createElement('div')
      note.className = 'mopsEditRetryNote'
      const actions = document.createElement('div')
      actions.className = 'mopsEditRetryActions'
      const abandon = document.createElement('button')
      abandon.type = 'button'
      abandon.className = 'mopsEditRetryBtn mopsEditRetryGhost'
      abandon.setAttribute('data-mops-edit-retry', 'abandon')
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.className = 'mopsEditRetryBtn mopsEditRetryPrimary'
      retry.setAttribute('data-mops-edit-retry', 'retry')
      actions.appendChild(abandon)
      actions.appendChild(retry)
      el.appendChild(title)
      el.appendChild(reason)
      el.appendChild(note)
      el.appendChild(actions)
      abandon.addEventListener('click', e => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault()
        const rec = activeEditRetry()
        if (!rec || rec.busy) return
        abandonEditRetry(rec)
      })
      retry.addEventListener('click', e => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault()
        const rec = activeEditRetry()
        if (!rec || rec.busy) return
        runEditRetry(rec)
      })
      document.body.appendChild(el)
      __editRetryEl = el
      __editRetryParts = { title, reason, note, actions, abandon, retry }
      return el
    }

    /** 按当前会话重绘重试 UI；没有记录/当前会话不匹配时摘掉节点。 */
    function renderEditRetryUi() {
      try {
        if (typeof document === 'undefined' || !document.body) return
        const rec = activeEditRetry()
        if (!rec) {
          if (__editRetryEl) {
            try {
              __editRetryEl.remove()
            } catch (e) {
              /* 已移除 */
            }
          }
          __editRetryEl = null
          __editRetryParts = null
          return
        }
        ensureEditRetryEl()
        const parts = __editRetryParts
        if (!parts) return
        const busy = rec.busy === true
        parts.title.textContent = __t('edit.retryTitle')
        parts.reason.textContent = __t('edit.retryReason', { reason: rec.reason || '' })
        parts.note.textContent = __t('edit.retryNote')
        parts.abandon.textContent = __t('edit.retryAbandon')
        parts.abandon.title = __t('edit.retryAbandonHint')
        parts.abandon.disabled = false
        parts.abandon.setAttribute('aria-disabled', busy ? 'true' : 'false')
        parts.retry.textContent = busy ? __t('edit.retrySending') : __t('edit.retrySend')
        parts.retry.disabled = false
        parts.retry.setAttribute('aria-disabled', busy ? 'true' : 'false')
      } catch (e) {
        console.warn('[message-ops] edit retry UI render failed:', e)
      }
    }

    /** 会话切换/扫描时同步重试 UI（`__currentSessionId` 变化后不把旧会话 UI 留在屏上）。 */
    function syncEditRetryUi() {
      renderEditRetryUi()
    }

    function setEditRetry(record) {
      const key = editRetryKey(record && record.rawSid)
      if (!key) return
      record.key = key
      __editRetries.set(key, record)
      __editRetryLastKey = key
      renderEditRetryUi()
    }

    /** 清掉某会话的待重试记录（不动 DOM 以外的其它会话状态）。 */
    function dropEditRetry(rawSid) {
      const key = editRetryKey(rawSid)
      if (!key) return false
      const had = __editRetries.delete(key)
      if (__editRetryLastKey === key) {
        const keys = [...__editRetries.keys()]
        __editRetryLastKey = keys.length ? keys[keys.length - 1] : null
      }
      if (had) renderEditRetryUi()
      return had
    }

    function disposeEditRetryUi() {
      __editRetries.clear()
      __editRetryLastKey = null
      if (__editRetryEl) {
        try {
          __editRetryEl.remove()
        } catch (e) {
          /* 已移除 */
        }
      }
      __editRetryEl = null
      __editRetryParts = null
      try {
        const stale = typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById(EDIT_RETRY_ID) : null
        if (stale) stale.remove()
      } catch (e) {
        /* 已移除 */
      }
    }

    function notifyEditRetry(record, msg, level) {
      const fn = (record && record.notify) || notifyDone
      try {
        fn(msg, level)
      } catch (e) {
        console.warn('[message-ops] edit retry notify failed:', e)
      }
    }

    /**
     * 已生效编辑后的视图刷新：广播 CHANGED + 仍在同一会话时重建视图 + 重算隐藏。
     * 与 afterWrite 同一收尾口径（但不写回 composer、不发送任何消息）。
     */
    function refreshEditedSession(rawSid, where) {
      const bare = bareSessionId(rawSid)
      try {
        emitChanged({ sessionId: bare, kind: 'edit' })
      } catch (e) {
        /* 广播失败不阻断刷新 */
      }
      const stillHere = !__currentSessionId || bareSessionId(__currentSessionId) === bare
      if (stillHere) {
        try {
          safeOpenSession(rawSid, where || 'edit-retry')
        } catch (e) {
          /* safeOpenSession 自身已 warn */
        }
      }
      try {
        if (__refreshSurface) __refreshSurface(bare)
      } catch (e) {
        /* 重算隐藏失败不阻断 */
      }
    }

    function focusEditRetryButton() {
      try {
        if (typeof document === 'undefined' || !__editRetryParts || !__editRetryParts.retry) return
        const active = document.activeElement
        const free =
          !active ||
          active === document.body ||
          active === document.documentElement ||
          active.isConnected === false
        if (!free) return
        if (typeof __editRetryParts.retry.focus === 'function') __editRetryParts.retry.focus({ preventScroll: true })
      } catch (e) {
        /* 焦点移动失败不影响重试 */
      }
    }

    /** 重试只调用官方 prompt（applied:true）；成功清理并刷新，失败保留 UI 更新原因。 */
    function runEditRetry(record) {
      if (!record || record.busy) return
      record.busy = true
      renderEditRetryUi()
      const send = record.send || sendEditAndResend
      const payload = {
        sessionId: record.sid,
        rawSessionId: record.rawSid,
        seq: record.seq,
        text: record.text,
        applied: true,
        deps: record.callDeps || {},
      }
      Promise.resolve()
        .then(() => send(payload))
        .catch(e => ({ ok: false, stage: 'send', reason: e && e.message ? e.message : String(e) }))
        .then(result => {
          if (__editRetries.get(record.key) !== record) return
          record.busy = false
          if (result && result.ok === true && result.mode !== 'manual' && result.submitted !== false) {
            __editRetries.delete(record.key)
            if (__editRetryLastKey === record.key) {
              const keys = [...__editRetries.keys()]
              __editRetryLastKey = keys.length ? keys[keys.length - 1] : null
            }
            clearStagedDraft(record.rawSid, record.text)
            notifyEditRetry(record, __t('edit.doneSubmitted'))
            refreshEditedSession(record.rawSid, 'edit-retry-success')
            try {
              focusComposerAfterWrite(record.rawSid)
            } catch (e) {
              /* 焦点归还失败不影响发送结果 */
            }
            renderEditRetryUi()
            return
          }
          const reason = result && result.reason ? String(result.reason) : 'prompt rejected'
          record.reason = reason
          notifyEditRetry(record, __t('edit.sendFailed') + reason, 'warn')
          renderEditRetryUi()
        })
    }

    /** 放弃发送：保留编辑已生效状态（旧消息遮蔽不变），不发新消息、不碰 composer。 */
    function abandonEditRetry(record) {
      if (!record) return
      const key = record.key || editRetryKey(record.rawSid)
      if (key && __editRetries.get(key) === record) {
        __editRetries.delete(key)
        if (__editRetryLastKey === key) {
          const keys = [...__editRetries.keys()]
          __editRetryLastKey = keys.length ? keys[keys.length - 1] : null
        }
      }
      record.busy = false
      notifyEditRetry(record, __t('edit.retryAbandoned'))
      refreshEditedSession(record.rawSid, 'edit-retry-abandon')
      renderEditRetryUi()
    }

    /** 清理某会话的草稿追踪（例如会话被删除时）；不删除用户草稿本体。 */
    function dropStagedDraftsForSession(rawSid) {
      const want = bareSessionId(rawSid)
      if (!want) return false
      let changed = false
      for (const key of Array.from(__stagedDrafts.keys())) {
        if (bareSessionId(key) !== want) continue
        __stagedDrafts.delete(key)
        changed = true
      }
      return changed
    }

    /**
     * 清理过期 / 已失效 / 超过上限的草稿追踪条目。
     *
     * 「已失效」= 宿主草稿键里的内容已被用户清空或改写成别的文本：此时我们不再
     * 拥有那份文本，继续持有旧长文本没有意义（也不该在之后误清用户的新草稿）。
     * 只动追踪表，绝不动 localStorage 里的草稿本体。
     */
    function pruneStagedDrafts(now) {
      const at = Number.isFinite(now) ? now : Date.now()
      for (const [key, entry] of Array.from(__stagedDrafts.entries())) {
        if (!entry || at - entry.at > STAGED_DRAFT_TTL_MS) {
          __stagedDrafts.delete(key)
          continue
        }
        let stored = null
        try {
          stored = readSessionDraft(key)
        } catch (e) {
          stored = null
        }
        if (stored == null || stored === '' || stored !== entry.text) __stagedDrafts.delete(key)
      }
      while (__stagedDrafts.size > STAGED_DRAFT_MAX) {
        const oldest = __stagedDrafts.keys().next().value
        if (oldest === undefined) break
        __stagedDrafts.delete(oldest)
      }
    }

    /** 追踪表的只读快照（测试观测口；不含长文本）。 */
    function peekStagedDrafts() {
      return { count: __stagedDrafts.size, keys: Array.from(__stagedDrafts.keys()) }
    }

    /** 插件卸载时释放所有会话文本引用。 */
    function disposeStagedDrafts() {
      __stagedDrafts.clear()
    }

    /** 编辑已生效但发送被拒：文本放回该会话草稿（并更新活着的编辑器）。 */
    function stageDraft(rawSid, text) {
      pruneStagedDrafts()
      let persisted = false
      try {
        persisted = writeSessionDraft(rawSid, text) === true
      } catch (e) {
        console.warn('[message-ops] writeSessionDraft failed:', e)
      }
      if (persisted) {
        const key = String(rawSid || '')
        const value = String(text || '')
        __stagedDrafts.delete(key)
        __stagedDrafts.set(key, { text: value, at: Date.now() })
        pruneStagedDrafts()
      }
      let editorSet = false
      const live = inputActionsFor(rawSid)
      if (live && typeof live.setDraft === 'function') {
        try {
          live.setDraft(text)
          editorSet = true
        } catch (e) {
          console.warn('[message-ops] setDraft failed:', e)
        }
      }
      // 诚实返回：两份副本至少落下了一份才算成功。调用方据此决定「能不能关编辑器」
      // —— 关掉一个没落盘的编辑器等于把用户唯一一份改后文本删掉。
      return persisted || editorSet
    }

    /**
     * 官方发送成功后清掉**我们**之前放进 composer 的同值草稿。
     *
     * 为什么需要：`stageDraft` 会在「切会话 / 编辑目标失效」时把未提交文本写进宿主
     * 草稿键。如果用户随后重新打开这条消息、改回同样的文本并发送成功，那份草稿
     * 会连同已发出的新消息一起留在会话里 —— 用户下次按回车就会重复发一条。
     *
     * 只清「登记过 + 存储里仍是原样」的那一份：用户改过草稿（或从没经我们写过）时
     * 一律不动。
     *
     * @param rawSid - 会话 id（带 `session-` 前缀）
     * @param text - 本次真正发送出去的文本
     * @returns 是否真的清掉了一份由我们写入的草稿
     */
    function clearStagedDraft(rawSid, text) {
      const key = String(rawSid || '')
      const want = String(text || '')
      if (!key || !want) return false
      pruneStagedDrafts()
      const entry = __stagedDrafts.get(key)
      if (!entry || entry.text !== want) return false
      __stagedDrafts.delete(key)
      let stored = null
      try {
        stored = readSessionDraft(key)
      } catch (e) {
        return false
      }
      if (stored !== want) return false
      try {
        writeSessionDraft(key, '')
      } catch (e) {
        console.warn('[message-ops] clear staged draft failed:', e)
        return false
      }
      const live = inputActionsFor(key)
      if (live && typeof live.setDraft === 'function') {
        try {
          live.setDraft('')
        } catch (e) {
          /* 草稿键已清；活编辑器交给宿主下一次重挂 */
        }
      }
      return true
    }

    /**
     * 编辑目标是否已经不在可编辑表面：权威行表里**整条消失**（删除）或 `shadowed`
     * （被回滚/编辑替换）。宿主对隐藏行的处理是 `hidden="until-found"`（块还在 DOM 里）或
     * 整块摘掉，所以只判 `el.isConnected` 会漏掉「编辑器藏在一个已隐藏的块里、
     * 用户打的字既不落草稿也没有任何提示」。
     *
     * 只信**同一会话、完整**的行缓存：切会话的窗口里 `rowsCache` 仍是旧会话数据，
     * 只读尾窗（partial）的行表本来就不全 —— 两种情况下一律 false（宁可晚一帧，
     * 也不能误关）。缓存缺席 / 属于别的会话 → 同样 false。
     *
     * @param edit - 当前编辑器状态（含 seq / rawSid / 可注入的 rowState）
     * @returns 是否应关闭编辑器
     */
    function inlineEditTargetGone(edit) {
      if (!edit) return false
      let state = null
      try {
        state = typeof edit.rowState === 'function' ? edit.rowState() : __peekRowsCache ? __peekRowsCache() : null
      } catch (e) {
        return false
      }
      if (!state || !Array.isArray(state.rows) || !state.sid) return false
      // 只读尾窗（log-too-large）的行表不完整：缺行不等于删除，绝不据此关编辑器。
      if (state.partial === true) return false
      if (!edit.rawSid || bareSessionId(state.sid) !== bareSessionId(edit.rawSid)) return false
      const row = state.rows.find(r => r && r.seq === edit.seq)
      return !row || row.shadowed === true || row.editShadowed === true
    }

    /** 行内挂载点：气泡栈之后、宿主动作行之前（动作行始终在最下面）。 */
    function mountInlineEdit(block, el, rowHint) {
      // rowHint 来自铅笔自己的祖先：批量 steering 的一个 flow 块里可能有多个 userRow，
      // 从 block 里 querySelector 会挂到上一条消息下面。
      const rowEl = rowHint || block.querySelector('[class*="userRow"]') || block
      // 0.48.2：宿主动作行统一走 actionsRowsIn（精确 hash → 形状兜底，整段 token 比对）。
      // 旧实现的第二条腿是裸 `[class*="_actions"]`：hash 漂移时它可能先命中
      // `_group_actions` 这类**包含子串**的类名，把编辑区插到错误元素前面。
      const acts = actionsRowsIn(rowEl)[0] || null
      if (acts && acts.parentElement === rowEl) rowEl.insertBefore(el, acts)
      else rowEl.appendChild(el)
      return rowEl
    }

    /**
     * 就地编辑入口（铅笔点击后调用）。
     *
     * @param btn - 铅笔按钮（读失败时据此复位 disabled）
     * @param block - 该条用户消息的流块（`data-chat-node-key` / `data-mops-seq`）
     * @param row - `/messages` 里的该行（`fullText` 是全文，**不是** snippet）
     * @param rawSidArg - 带 `session-` 前缀的会话 id（缺省取 `__currentSessionId`）
     * @param deps - 可注入副作用（测试用：send / notify / running / stageDraft /
       *   rowState —— 最后一项返回 `{sid, rows}` 行缓存快照，供「消息被别处编辑替换/回滚/删除」
     *   的清理路径真执行；生产缺省读注入器的 `__peekRowsCache()`）
     */
    function openInlineEdit(btn, block, row, rawSidArg, deps) {
      const rawSid = rawSidArg || __currentSessionId
      if (!rawSid || !row) return
      const sid = bareSessionId(rawSid)
      const seq = row.seq
      if (!Number.isSafeInteger(seq)) return
      const notify = (deps && deps.notify) || notifyDone
      // 0.80.2（P1-3）：有在途保存时不得关闭/切换编辑器（A 的发送还在途，
      // 关掉它再叠开 B 会让 A 结算时误关 B 或把结果丢掉）。
      if (inlineEdit && typeof inlineEdit.isSaving === 'function' && inlineEdit.isSaving() === true) {
        if (!(inlineEdit.seq === seq && inlineEdit.block === block)) {
          try {
            notify(__t('edit.savingBusy'), 'warn')
          } catch (e) {
            console.warn('[message-ops] inline edit busy notice failed:', e)
          }
        }
        return
      }
      // 同一条再点铅笔 = 收起（幂等；不会叠出两个编辑区）
      if (inlineEdit && inlineEdit.seq === seq && inlineEdit.block === block) {
        closeInlineEdit()
        return
      }
      // 0.57.0：跨消息切换会丢弃上一条的未保存编辑（既有契约：Esc/取消=丢弃）。
      // 以前是**静默**丢弃 —— 用户在 A 上改了一半、顺手点了 B 的铅笔，改动就没了且
      // 无任何提示。这里在丢弃前给出一次 warn（不改变丢弃语义，也不写草稿：
      // 宿主 composer 草稿是单槽，静默覆盖用户当前输入比丢弃更糟）。
      const dropping = inlineEdit && inlineEdit.ta && typeof inlineEdit.ta.value === 'string'
        ? inlineEdit.ta.value
        : null
      if (dropping !== null && dropping !== inlineEdit.original && dropping.trim() !== '') {
        try {
          ;(deps && deps.notify ? deps.notify : notifyDone)(__t('edit.discardedOnSwitch'), 'warn')
        } catch (e) {
          console.warn('[message-ops] inline edit discard notice failed:', e)
        }
      }
      closeInlineEdit()
      ensureIeStyle()
      // 批量 steering 的一个 flow 块里可能有多个 userRow（pending/echo 各一条），
      // 从 block 里 querySelector 会挂到上一条消息下面 —— 用铅笔自己的祖先定位。
      const rowHint = btn && typeof btn.closest === 'function' ? btn.closest('[class*="userRow"]') : null

      const wrap = document.createElement('div')
      wrap.className = IE_CLASS
      wrap.id = 'mops-ie-' + seq
      wrap.setAttribute('data-mops-ie', '1')
      if (btn && typeof btn.setAttribute === 'function') {
        btn.setAttribute('aria-expanded', 'true')
        btn.setAttribute('aria-controls', wrap.id)
      }

      const ta = document.createElement('textarea')
      ta.className = 'mopsIeText'
      ta.rows = 3
      ta.value = typeof row.fullText === 'string' ? row.fullText : ''
      ta.placeholder = __t('edit.placeholder')
      ta.setAttribute('aria-label', __t('edit.title'))
      // 真实 Chrome DevTools 对无 id/name 的表单字段报 issue；按 seq 给稳定 id。
      ta.setAttribute('id', 'mops-ie-text-' + seq)
      ta.setAttribute('name', 'mops-ie-text')

      const hint = document.createElement('div')
      hint.className = 'mopsIeHint'
      // D-3：编辑不是删除，原文仍在本地会话文件里（界面不提供恢复）。这句不能删。
      hint.textContent = __t('edit.replaceHint')

      const status = document.createElement('div')
      status.className = 'mopsIeStatus'
      status.setAttribute('role', 'alert')
      status.hidden = true

      const actions = document.createElement('div')
      actions.className = 'mopsIeActions'
      const cancelBtn = document.createElement('button')
      cancelBtn.type = 'button'
      cancelBtn.className = 'mopsIeBtn mopsIeGhost'
      cancelBtn.textContent = __t('edit.cancel')
      const sendBtn = document.createElement('button')
      sendBtn.type = 'button'
      sendBtn.className = 'mopsIeBtn mopsIePrimary'
      sendBtn.textContent = __t('edit.send')
      actions.appendChild(cancelBtn)
      actions.appendChild(sendBtn)

      wrap.appendChild(ta)
      wrap.appendChild(hint)
      // 错误贴着输入框与按钮，而不是被按钮行隔开（IE-12）
      wrap.appendChild(status)
      wrap.appendChild(actions)
      mountInlineEdit(block, wrap, rowHint)

      let saving = false
      const ime = createInlineComposition(ta)
      const send = (deps && deps.send) || sendEditAndResend
      const stash = (deps && deps.stageDraft) || stageDraft
      // 首次编辑与独立重试共用同一个带超时的 fetch 注入面；重试（applied:true）不会
      // 再打 /edit，所以超时对象只是保持 sendEditAndResend 的注入形状。
      const retryDeps = { fetch: (url, init) => fetchWithTimeout(url, init, 15000) }
      const runningNow = () =>
        deps && typeof deps.running === 'function'
          ? deps.running() === true
          : (() => {
              const cache = __peekRowsCache ? __peekRowsCache() : null
              return !!(cache && cache.running === true)
            })()
      const paint = () => {
        const running = runningNow()
        ta.readOnly = saving
        // 保存中不要 disabled：Chrome 对 disabled 元素会立刻失焦，
        // 焦点掉到 BODY 后 Esc（挂在 wrap 上）也收不到。用 aria-disabled 表达。
        cancelBtn.disabled = false
        cancelBtn.setAttribute('aria-disabled', saving ? 'true' : 'false')
        sendBtn.disabled = false
        sendBtn.setAttribute('aria-disabled', saving || running || ta.value.trim() === '' ? 'true' : 'false')
        sendBtn.textContent = saving ? __t('edit.sending') : __t('edit.send')
        sendBtn.title = running ? __t('edit.running') : __t('edit.shortcut')
        // 运行中不能只靠 tooltip：把原因写进可见的说明行（D-3 文案保留）
        hint.textContent = running ? __t('edit.replaceHint') + ' · ' + __t('edit.running') : __t('edit.replaceHint')
      }
      const fail = msg => {
        status.textContent = msg
        status.hidden = false
      }
      const clearFail = () => {
        status.textContent = ''
        status.hidden = true
      }

      // 0.80.2（P1-3）：当前编辑器实例引用（inlineEdit 是模块级指针，可能被
      // 外部关闭/新开另一个编辑器替换）。结算只允许操作自己。
      let self = null
      const submit = async () => {
        if (saving) return
        const text = ta.value
        if (text.trim() === '') {
          fail(__t('edit.empty'))
          return
        }
        if (runningNow()) {
          fail(__t('edit.running'))
          paint()
          return
        }
        clearFail()
        saving = true
        paint()
        // 0.32.2：编辑写入步必须有超时。sendEditAndResend 明令不许依赖模块级 helper
        // （它能被单独抽取执行），所以超时通过 deps.fetch 注入；saving 才不会
        // 因为后端挂起而永久为 true（按钮 aria-disabled + textarea readOnly）。
        const result = await send({
          sessionId: sid,
          rawSessionId: rawSid,
          seq: seq,
          text: text,
          applied: false,
          deps: retryDeps,
        })
        saving = false
        const isCurrent = () => inlineEdit === self
        const editorLive = () => isCurrent() && !!(self && self.el && self.el.isConnected !== false)
        if (result.ok) {
          // 同一会话有新编辑成功：旧的待重试编辑已失效，清掉它的独立重试 UI/状态。
          dropEditRetry(rawSid)
          // 0.55.1：降级路径回读失败时不许说「已放进输入框」（persisted=false 是
          // sendEditAndResend 已如实报出的失败，UI 不能把它再包装成成功）。
          if (result.persisted === false) notify(__t('edit.manualUnsaved'), 'error')
          else {
            // 官方发送成功：把**我们自己**之前放进 composer 的同值草稿清掉，
            // 否则旧会话会同时留下「已发送的消息」和一份重复草稿（再按回车就重发）。
            if (result.submitted === true) clearStagedDraft(rawSid, text)
            notify(result.submitted ? __t('edit.doneSubmitted') : __t('edit.manual'))
          }
          // 0.80.2（P1-3）：只在当前编辑器仍是自己时才关闭/还焦点。若用户已
          // 切到另一条消息的编辑器，绝不能把 B 关掉（通知照发，保证反馈可见）。
          if (isCurrent()) {
            closeInlineEdit('sent')
            // 视图重建会把 composer 卸载重挂：单发 focusComposer() 打在旧节点上无效
            // （真执行：composer 晚 120ms 出现时焦点停在 body）。走带会话闸与重试的收尾。
            focusComposerAfterWrite(rawSid)
          }
          return
        }
        if (result.stage === 'send') {
          // 编辑已写入、官方 prompt 被拒：编辑是独立线，失败也不把文本塞回
          // composer/草稿。行内编辑区所在行已被编辑替换/重建，改由挂在 body 上的
          // 独立重试条承接（重试只走官方 prompt，放弃保留已编辑状态）。
          const reason = result.reason ? String(result.reason) : 'prompt rejected'
          setEditRetry({
            rawSid: rawSid,
            sid: sid,
            seq: seq,
            text: text,
            reason: reason,
            busy: false,
            send: send,
            notify: notify,
            callDeps: retryDeps,
          })
          notify(__t('edit.sendFailed') + reason, 'warn')
          if (isCurrent()) closeInlineEdit('sent')
          focusEditRetryButton()
          return
        }
        // 编辑写入失败（或参数非法）：编辑区与文本都必须保留。
        // 0.33.3（ui-live P2-3）：15s 超时的 AbortError message 是英文原文，
        // 走本地化超时文案（与面板同一口径），不把 "The operation was aborted." 摊给用户。
        const reasonText = /abort/i.test(String(result.reason || '')) ? __t('panel.timeout') : result.reason || ''
        const failMsg = (result.stage === 'edit' ? __t('edit.failed') : '') + reasonText
        if (editorLive()) {
          fail(failMsg)
          paint()
          // 编辑器已不在用户正在看的会话里（保存途中切走了）：失败也必须播出来，
          // 否则这次操作在界面上完全静默（编辑区是隐藏的）。
          if (__currentSessionId && rawSid !== __currentSessionId) notify(__t('errorPrefix') + reasonText, 'error')
        } else {
          // 0.80.2（P1-3）：编辑器已不是自己/已断开时，状态行不可见 —— 失败必须
          // 用通知播出来（不静默），且不碰当前可能已打开的 B 编辑器。
          notify(failMsg, 'error')
        }
      }

      cancelBtn.addEventListener('click', e => {
        e.preventDefault()
        if (!saving) closeInlineEdit()
      })
      sendBtn.addEventListener('click', e => {
        e.preventDefault()
        if (saving || sendBtn.getAttribute('aria-disabled') === 'true') return
        submit()
      })
      ta.addEventListener('input', () => {
        clearFail()
        paint()
      })
      // IE-2：Esc 挂在整块上 —— 焦点 Tab 到按钮后仍然有效；Enter 只在输入框里提交
      wrap.addEventListener('keydown', e => {
        // IME 闸每次 keydown 只算一次（guards 带「消费一次 compositionend」语义）
        const composing = ime.guards(e)
        if (e.key === 'Escape') {
          // 组词中的 Esc 是「取消候选」，不是「关闭编辑框」——中文用户按 Esc
          // 收起候选词时绝不能把整个编辑框和已输入内容一起关掉（真执行复现）。
          if (composing) return
          e.preventDefault()
          if (!saving) closeInlineEdit()
          return
        }
        if (e.target !== ta) return
        if (e.key !== 'Enter' || e.shiftKey) return
        // IME 组词中的 Enter 是选词，不是提交（Safari 的 compositionend 先于 keydown，
        // 只判 isComposing 会误提交；闸见 createInlineComposition）
        if (composing) return
        e.preventDefault()
        submit()
      })

      inlineEdit = {
        seq: seq,
        rawSid: rawSid,
        el: wrap,
        block: block,
        ta: ta,
        btn: btn || null,
        focused: false,
        sel: null,
        paint: paint,
        original: ta.value,
        // 0.55.1：rehydrateInlineEdit 需要的注入面（生产缺省走注入器行缓存/真实通知）
        notify: notify,
        stageDraft: stash,
        rowState: (deps && deps.rowState) || null,
        isSaving: () => saving === true,
        disposeComposition: () => ime.dispose(),
      }
      self = inlineEdit
      ta.addEventListener('focus', () => {
        if (inlineEdit && inlineEdit.ta === ta) inlineEdit.focused = true
      })
      ta.addEventListener('blur', () => {
        if (inlineEdit && inlineEdit.ta === ta) {
          inlineEdit.focused = false
          inlineEdit.sel = [ta.selectionStart, ta.selectionEnd]
        }
      })
      ta.addEventListener('input', () => {
        if (inlineEdit && inlineEdit.ta === ta) inlineEdit.sel = [ta.selectionStart, ta.selectionEnd]
      })
      paint()
      try {
        // 编辑区比气泡高约 150px：靠近底部时要保证按钮与说明也在视口内
        if (typeof wrap.scrollIntoView === 'function') wrap.scrollIntoView({ block: 'nearest' })
        ta.focus({ preventScroll: true })
        ta.setSelectionRange(ta.value.length, ta.value.length)
      } catch (e) {
        /* 聚焦失败不影响编辑 */
      }
      if (btn) btn.disabled = false
    }

    /**
     * 宿主重建消息块后把编辑区挂回去（同一 seq 的新块），文本随元素保留。
     * 会话切换、该行已被编辑替换/回滚/删除、或保存在途（等结算）时按各自路径处理。
     */
    function rehydrateInlineEdit() {
      if (!inlineEdit) return
      const saving = typeof inlineEdit.isSaving === 'function' && inlineEdit.isSaving() === true
      // 只有「确实切到了另一个会话」才关；当前会话未知（测试/宿主尚未挂载）时不猜。
      if (__currentSessionId && inlineEdit.rawSid !== __currentSessionId) {
        // 保存**在途**时不摘编辑器：那一发还可能成功（prompt 已发出），现在摘掉会把
        // 「即将发出的文本」再塞回原会话草稿，结算成功后旧会话就多出一条与已发消息
        // 重复的草稿（真执行复现：localStorage 留下 {draft:"写到一半"}）。结算自己会关。
        if (saving) return
        // IE-13：切会话时编辑区会被摘掉。改过的文本必须落回**原会话**草稿，
        // 否则用户打了一半的字凭空消失（原先 detach 分支不保存）。
        const text = inlineEdit.ta ? inlineEdit.ta.value : ''
        if (text && text !== inlineEdit.original) stageDraft(inlineEdit.rawSid, text)
        closeInlineEdit('detach')
        return
      }
      // 0.55.1：该行已被别处编辑替换/回滚（shadowed）/删除（行表里没有）时，宿主会把它
      // `hidden` 起来或整块摘掉 —— 旧实现只判 el.isConnected，于是留下一个「看不见
      // 但还开着」的编辑器：用户改的字既不落草稿、也没有任何提示。保存在途时跳过
      // （同上，结算自己会关）。只信同一会话的行缓存，见 inlineEditTargetGone。
      if (!saving && inlineEditTargetGone(inlineEdit)) {
        const edit = inlineEdit
        const text = edit.ta ? edit.ta.value : ''
        const changed = !!(text && text !== edit.original)
        const staged = changed ? stageDraft(edit.rawSid, text) !== false : false
        if (changed && !staged) {
          // 存储不可用：留住编辑器（下一帧再试），但别每帧刷 toast。
          if (!edit.staleWarned) {
            edit.staleWarned = true
            try {
              ;(edit.notify || notifyDone)(__t('edit.manualUnsaved'), 'error')
            } catch (e) {
              /* 通知失败不影响保命逻辑 */
            }
          }
          return
        }
        const hadFocus = !!(edit.ta && document.activeElement === edit.ta)
        closeInlineEdit('stale')
        try {
          ;(edit.notify || notifyDone)(changed ? __t('edit.targetGoneKept') : __t('edit.targetGone'), 'warn')
        } catch (e) {
          /* 通知失败不影响关闭 */
        }
        if (hadFocus) focusComposerAfterWrite(edit.rawSid)
        return
      }
      if (inlineEdit.el.isConnected) return
      // user 与 steering（next-step 插话）都可能是编辑目标；逐选择器查询，兼容不
      // 支持逗号并集的极简 DOM。
      const targets = [
        ...Array.from(document.querySelectorAll('[data-chat-flow-kind="user"]')),
        ...Array.from(document.querySelectorAll('[data-chat-flow-kind="steering"]')),
      ]
      const target = targets.find(b => b.getAttribute('data-mops-seq') === String(inlineEdit.seq))
      if (!target) return
      mountInlineEdit(target, inlineEdit.el)
      inlineEdit.block = target
      // 宿主重建块会摘掉元素 → 焦点掉到 body。用户正在打字时必须把焦点与光标还回去。
      if (inlineEdit.focused && document.activeElement === document.body) {
        try {
          inlineEdit.ta.focus({ preventScroll: true })
          if (inlineEdit.sel) inlineEdit.ta.setSelectionRange(inlineEdit.sel[0], inlineEdit.sel[1])
        } catch (e) {
          /* 恢复焦点失败不影响编辑 */
        }
      }
    }

    // --- 头部按钮 ---------------------------------------------------------------

    // ══ 60-session · 会话工具：分叉 / 草稿 / safeOpenSession / 通知 / OpsButton ══
    // 0.3.0 分支双路径选择：0.2.0+ 官方 sessions.fork({atSeq}) 优先。
    function pickForkPath(sessionsSvc) {
      if (sessionsSvc && typeof sessionsSvc.fork === 'function') {
        return { kind: 'official', fork: sessionsSvc.fork.bind(sessionsSvc) }
      }
      return { kind: 'disk' }
    }

    // --- 0.12.0 消息级分叉（opencode 语义：分叉点**排他**，原文回到新会话输入框）-----
    //
    // 官方 `sessions.fork(source, boundary)` 的 boundary 是**闭区间**（含该事件）。
    // opencode 的 fork 是 before 语义（不含该条用户消息）+ 把该条放回新会话 composer。
    // 两者要一致，就必须把边界退到「该用户消息所在 turn 之前」。
    //
    // ⚠️ 不能退到 `seq - 1`。实测 40 份语料：真人输入的前一个事件**恒是同一 turn
    // 内的 system/message**（turn/start → agent/inbox/spliced → step/start →
    // system/message → user/message）。按 seq-1 切会得到一个「turn/step 已开、
    // 却没有任何 user 消息」的悬空前缀，引擎必须补合成 closers，语义也不是
    // 用户要的「这条之前」。
    // 正确边界 = 该 turn 的 turn/start seq 的**前一个**事件（`turnStartSeq - 1`）。
    // 服务端在 `GET /messages?view=compact` 里直接给出 `turnStartSeq`（见
    // src/index.js buildDerived），客户端不猜。
    const FORK_SESSION_STORAGE_PREFIX = 'dsh.conversation.'

    /**
     * 官方 fork 边界（inclusive）：目标用户消息所在 turn 的 turn/start 前一个事件。
     *
     * @param seq - 目标用户消息的日志 seq（仅用于无 turn 信息时的保守回退）
     * @param turnStartSeq - 该消息所在 turn 的 turn/start seq；服务端 compact 视图提供
     * @returns 可直接作为 `sessions.fork({ atSeq })` 的闭区间边界；不可分叉时 -1
     */
    function forkBoundaryBefore(seq, turnStartSeq) {
      // 首选：按轮切（服务端已给出 turnStartSeq）
      if (Number.isSafeInteger(turnStartSeq) && turnStartSeq > 0) return turnStartSeq - 1
      // 回退：没有 turn 信息（老服务端 / 合成行）时退一格。
      // 这时切点可能落在 turn 内部，官方会补合成 closers —— 结果仍可加载，
      // 只是前缀边界不如按轮切干净。宁可这样也不静默不分叉。
      return Number.isSafeInteger(seq) && seq > 0 ? seq - 1 : -1
    }

    function writeSessionDraft(childSessionId, text) {
      try {
        if (!childSessionId || typeof localStorage === 'undefined') return false
        const key = FORK_SESSION_STORAGE_PREFIX + childSessionId
        // ⚠️ 必须**合并**，不能整体覆盖：同一个键里宿主还存着 `view` /
        // `viewRequest` 等会话视图偏好（见 dsh-client-ui-conversation 的
        // readConversationView / persist）。0.12.0 只写 `{draft}` 时，
        // fork 出的子会话恰好还没有偏好所以没暴露；0.14.0 的回填写在**正在用
        // 的会话**上，直接覆盖会静默清掉用户的视图选择。
        let base = {}
        try {
          const raw = localStorage.getItem(key)
          if (raw != null) {
            const parsed = JSON.parse(raw)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed
          }
        } catch {
          /* 旧值不可解析 → 当作空对象重写（总比抛错好） */
        }
        const next = { ...base, draft: String(text || '') }
        localStorage.setItem(key, JSON.stringify(next))
        return true
      } catch (e) {
        console.warn('[message-ops] writeSessionDraft failed:', e)
        return false
      }
    }

    /**
     * 读回某会话的已保存草稿文本（宿主同一存储键）。
     * @param sessionId - 会话 id
     * @returns 文本；存储里没有该会话、或格式不可解析时返回 null
     */
    function readSessionDraft(sessionId) {
      try {
        if (!sessionId || typeof localStorage === 'undefined') return null
        const raw = localStorage.getItem(FORK_SESSION_STORAGE_PREFIX + sessionId)
        if (raw == null) return null
        const parsed = JSON.parse(raw)
        const draft = parsed && typeof parsed === 'object' ? parsed.draft : undefined
        if (typeof draft === 'string') return draft
        if (draft && typeof draft === 'object' && typeof draft.text === 'string') return draft.text
        return null
      } catch {
        return null
      }
    }

    /**
     * 打开会话（宿主唯一通道），**失败必须留痕**（审计 §2.3 的 6 处吞错单点）。
     *
     * 为什么不能继续静默 `catch {}`：`openSession` 失败的用户可见后果正是本轮反复
     * 修的那一类 ——「回滚后界面没变灰 / 恢复后消息不回来 / 铅笔点不开」。而
     * `/undo`、`/redo` 的 `afterWrite` 注释已把 0.9.6 事故写死：传裸 uuid →
     * 宿主 `sessions.retain` 抛 `unknown session <bare>` → 外层 `catch {}` 静默吞掉
     * → **「视图重建」这条路径从来没生效过**，只剩 150/700/1600ms 的 DOM 打补丁。
     * 同一份事故档案写在文档里，代码里 6 个调用点却有 5 个还在吞 —— 这条单点就是
     * 把「文档说的」变成「代码做的」。
     *
     * ⚠️ 仍然必须 catch：不 swallow 会让 React 渲染抛（这是渲染期调用）。
     * ⚠️ `sessionId` 必须带 `session-` 前缀：宿主 `sessions.retain(bare)` 只认
     * `session-<uuid>`（manager.js resolveTarget），传裸 uuid 必抛。
     *
     * @param sessionId - 会话 id（`session-<uuid>` 形态）
     * @param where - 调用点标记，写进 warn 文本 —— 排障时一眼看出是哪条路径没重建
     * @returns `true` = 真的调了宿主 `openSession`；`false` = 服务缺席 / 未挂载 / 抛了
     */
    function safeOpenSession(sessionId, where) {
      try {
        if (__uiWorkspace && typeof __uiWorkspace.openSession === 'function') {
          __uiWorkspace.openSession(sessionId)
          return true
        }
      } catch (e) {
        console.warn('[message-ops] openSession failed @' + String(where || 'unknown') + ':', e)
      }
      return false
    }

    /**
     * `sendEditAndResend` 的可注入依赖面：测试用 `deps.openSessionById` 观测时序，
     * 生产路径就是 {@link safeOpenSession}（保留本名是为了不破坏既有注入契约）。
     */
    function openSessionById(sessionId) {
      return safeOpenSession(sessionId, 'send-edit-resend')
    }

    /**
     * 从一条**用户消息**分叉：复制到该条之前，并把该条原文放回新会话输入框。
     *
     * @param sessionId - 源会话 id（前缀写法都接受，官方 store 自己归一）。
     * @param seq - 目标用户消息的日志 seq。
     * @param text - 该条用户消息原文；缺省时新会话输入框留空。
     * @returns 新会话 id。
     * @throws 无官方 fork、seq 无前驱、或宿主拒绝（会话运行中）时抛出可展示的错误。
     */
    async function forkFromUserMessage(sessionId, seq, text, turnStartSeq) {
      const forkPath = pickForkPath(__sessionsSvc)
      if (forkPath.kind !== 'official') throw new Error(__t('slot.forkUnavailable'))
      const boundary = forkBoundaryBefore(seq, turnStartSeq)
      if (boundary < 0) throw new Error(__t('slot.forkUnavailable'))
      const childId = await forkPath.fork({ sessionId, atSeq: boundary, increaseTitle: true })
      if (childId && text) writeSessionDraft(childId, text)
      return childId
    }

    // 成功反馈统一出口：devkit 标准 toast 优先，无 devkit 时对话框内文案兜底。
    /**
     * 带超时的 JSON 请求（PA-2）：后端挂起/断网未收敛时，面板不能永久锁在 busy。
     * @param {string} url 请求地址
     * @param {object} init fetch 选项
     * @param {number} [timeoutMs] 超时（默认 15s）
     * @returns {Promise<Response>} fetch 响应
     */
    function fetchWithTimeout(url, init, timeoutMs, fetchImpl) {
      const limit = Number.isSafeInteger(timeoutMs) ? timeoutMs : 15000
      const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const requestInit = controller ? Object.assign({}, init, { signal: controller.signal }) : init
      let timedOut = false
      let timer = null
      // 0.80.6：缺少 AbortController 的旧环境也必须超时返回 —— 旧实现直接返回
      // 裸 fetch，后端挂起时列表/搜索/详情会永久 loading。用 Promise.race 兜底，
      // 有 AbortController 时仍照常 abort（保留既有 signal 行为）。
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
          const err = new Error('request timed out')
          err.name = 'AbortError'
          err.code = 'ABORT_ERR'
          reject(err)
        }, limit)
      })
      let request
      try {
        request = Promise.resolve(doFetch(url, requestInit))
      } catch (err) {
        request = Promise.reject(err)
      }
      return Promise.race([request, timeoutPromise]).finally(() => {
        if (timer !== null) clearTimeout(timer)
        if (timedOut) request.catch(() => {})
      })
    }

    /**
     * 会话写请求的**统一出口**（0.58.0 建立，0.62.0 从面板内联提升为共享）：
     * 503 = 同一会话还有写没完成（服务端排队超时）→ 退避 600ms 重试一次，
     * 两次都忙则抛「另一个操作仍在进行」。所有写动作（面板的 revert/delete/
     * session delete/restore/purge、侧栏删除对话框）都必须经这里，
     * 不许各自裸 `await fetchWithTimeout(...)` —— 旧病根由此收敛。
     *
     * @param {string} url 请求地址
     * @param {object} payload JSON 请求体
     * @returns {Promise<object>} readOpsJson 结果；连续两次 503 时抛本地化文案
     */
    /**
     * 为一个用户动作生成 opId（0.68.2）。
     *
     * 用途：写操作「已成功但响应丢失」时，用户再点一次会带着**同一个** opId 重试，
     * 服务端据此返回首次结果而不是再写一遍（`/restore` 重复执行会追加两份重放副本）。
     * 只要求进程内唯一，不需要密码学强度。
     * @returns {string} 形如 `mops-<ts>-<rand>` 的动作 id
     */
    var newOpId = () => 'mops-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)

    /**
     * 0.68.3（写超时自适应）：会话日志大小 → 写操作超时。
     *
     * 固定 15s 在 30MB+ 会话上不够（提交实测 ≈2.3s，100MB 级更久）。超时的后果不只是
     * 一次失败：用户会再点一次，而「其实已经写成功」的重试会变成重复写。规则：
     *   timeout = clamp(15000, 60000, 15000 + ceil(logMB) * 4000)
     * 即 1MB≈19s、10MB≈55s、≥12MB 封顶 60s。日志大小由 `/messages` 的 `logBytes` 带来；
     * 没拿到（旧服务端 / stat 失败）就用默认 15s。
     * @param {string} sessionId 会话 id
     * @returns {number} 毫秒
     */
    // 0.80.7：日志大小缓存必须有界 —— 原先裸对象只增不减，长会话切换会无限累积。
    // 用 Map 的插入序做 LRU（写入/命中都移到最新），并给条目加 30 分钟 TTL；
    // 会话删除时 emitChanged 再显式清掉对应条目。
    const LOG_BYTES_TTL_MS = 30 * 60 * 1000
    const LOG_BYTES_MAX = 64
    var __logBytesBySession = new Map()
    var pruneLogBytes = now => {
      const t = now === undefined ? Date.now() : now
      for (const [sid, entry] of __logBytesBySession) {
        if (!entry || t - entry.at > LOG_BYTES_TTL_MS) __logBytesBySession.delete(sid)
      }
      while (__logBytesBySession.size > LOG_BYTES_MAX) {
        const oldest = __logBytesBySession.keys().next().value
        if (oldest === undefined) break
        __logBytesBySession.delete(oldest)
      }
    }
    var noteLogBytes = (sessionId, bytes) => {
      const sid = barePanelSid(sessionId)
      if (!sid) return
      if (!Number.isSafeInteger(bytes) || bytes < 0) return
      const now = Date.now()
      pruneLogBytes(now)
      __logBytesBySession.delete(sid)
      __logBytesBySession.set(sid, { bytes, at: now })
      pruneLogBytes(now)
    }
    var writeTimeoutMsFor = sessionId => {
      const sid = barePanelSid(sessionId)
      if (!sid) return 15000
      const entry = __logBytesBySession.get(sid)
      if (!entry) return 15000
      const now = Date.now()
      if (now - entry.at > LOG_BYTES_TTL_MS) {
        __logBytesBySession.delete(sid)
        return 15000
      }
      // 命中刷新 LRU 顺序（Map 插入序即使用序）。
      __logBytesBySession.delete(sid)
      __logBytesBySession.set(sid, { bytes: entry.bytes, at: now })
      const bytes = entry.bytes
      if (!Number.isSafeInteger(bytes) || bytes <= 0) return 15000
      const mb = Math.ceil(bytes / (1024 * 1024))
      return Math.min(60000, Math.max(15000, 15000 + mb * 4000))
    }
    var clearLogBytesForSession = sessionId => {
      const sid = barePanelSid(sessionId)
      if (sid) __logBytesBySession.delete(sid)
    }
    /**
     * 0.80.8：按 CHANGED_EVENT / xtab 的 session-delete 详情清理日志大小提示缓存。
     * 兼容无 sessionId（清空全表；这只是写超时提示，清空安全）和多 id（`sessionIds`）。
     * @param {*} detail 事件 detail
     * @returns {number} 清掉的条目数
     */
    var clearLogBytesByDeleteDetail = detail => {
      if (!detail || typeof detail !== 'object' || detail.kind !== 'session-delete') return 0
      const ids = []
      if (typeof detail.sessionId === 'string' && detail.sessionId) ids.push(detail.sessionId)
      if (Array.isArray(detail.sessionIds)) {
        for (const raw of detail.sessionIds) if (typeof raw === 'string' && raw) ids.push(raw)
      }
      if (ids.length === 0) {
        const n = __logBytesBySession.size
        __logBytesBySession.clear()
        return n
      }
      let cleared = 0
      for (const id of ids) {
        const sid = barePanelSid(id)
        if (sid && __logBytesBySession.delete(sid)) cleared += 1
      }
      return cleared
    }

    var postWithLockRetry = async (url, payload, options) => {
      // `options.opId`：重试时复用同一个动作 id（见 newOpId）。缺省则不带 —— 旧服务端忽略该字段。
      const body = options && options.opId ? JSON.stringify({ ...payload, opId: options.opId }) : JSON.stringify(payload)
      // 0.68.3：按该会话的日志大小放大超时（大日志提交本来就慢，固定 15s 会误判超时）。
      const timeout = writeTimeoutMsFor(payload && payload.sessionId)
      // 慢写提示：超过 3s 还没回来就告诉用户「仍在写入」，避免误以为卡死又点一次。
      let slowTimer = null
      if (timeout > 15000) {
        slowTimer = setTimeout(() => {
          try {
            notifyDone(__t('panel.slowWrite'), 'warn')
          } catch {
            /* 反馈失败不影响写入 */
          }
        }, 3000)
      }
      const attempt = () =>
        fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          },
          timeout,
        )
          .then(readOpsJson)
          .finally(() => {
            if (slowTimer) clearTimeout(slowTimer)
          })
      let r = await attempt()
      if (!r.ok && r.status === 503) {
        notifyDone(__t('panel.lockBusyRetrying'), 'warn')
        await new Promise(resolve => setTimeout(resolve, 600))
        r = await attempt()
      }
      if (!r.ok && r.status === 503) throw opsError(503, { error: __t('panel.lockBusy') })
      return r
    }

    /**
     * 0.66.0（opencode 级回撤）：**先 stage、后提交**的三个客户端出口。
     *
     * `postStage` 只写服务端的一小块元数据（实测 p95 < 0.1ms），界面拿到 200 就
     * 立刻按返回值隐藏行 —— 日志写（0.3–2.3s）被移到后台，由提交按钮、
     * `agent/pre-step`（发消息前）或服务端定时器驱动。
     * `postStageCancel` 是免费的「撤销」（删掉那个文件）。
     @param {string} sessionId 会话 id
     @param {'revert'|'delete'|'restore'} kind 动作类型
     @param {number} seq 目标 seq
     @param {number|null} [upToSeq] 仅 restore 用（按轮步进）
     @returns {Promise<object>} readOpsJson 结果
     */
    var postStage = (sessionId, kind, seq, upToSeq, opId) =>
      postWithLockRetry(
        '/api/message-ops/stage',
        {
          sessionId,
          kind,
          seq,
          ...(upToSeq === undefined || upToSeq === null ? {} : { upToSeq }),
        },
        opId ? { opId } : undefined,
      )

    /**
     * 把服务端的 `stage` 叠加到行表上（0.66.2）。
     *
     * 为什么不靠服务端把 `staged` 打进行里：那会让 `since` 增量失效（服务端不知道
     * 客户端手里那份前缀看到过哪些 stage）→ 只能强制全量，等于「一个人点回滚，
     * 所有人的增量缓存作废」。这里改成「服务端只给 stage 摘要，客户端本地推导」：
     *   · `revert`  → `seq >= stage.seq` 的行视为待遮蔽；
     *   · `delete`  → 只有 `seq === stage.seq`；
     *   · `restore` → 不改行（恢复是追加内容）。
     * 返回**新数组**（不改动缓存里的行对象，避免污染下一次增量合并）。
     * @param {Array} rows 行表（/messages 合并后的完整表）
     * @param {object|null} stage 服务端 stage 摘要
     * @returns {Array} 叠加后的行表（无 stage 时原样返回）
     */
    var applyStageToRows = (rows, stage) => {
      if (!Array.isArray(rows)) return rows
      const kind = stage && stage.kind
      // restore 是「追加内容」，不改变任何既有行的可见性。
      if (kind === 'restore') return rows
      // 0.80.9：无 stage 是常态（每次加载都调用）—— 单趟扫到没有本地 staged 行
      // 就直接返回原引用，避免为整张行表分配 map 结果数组。
      if (!kind) {
        let hasStaged = false
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]
          if (row && row.staged === true) {
            hasStaged = true
            break
          }
        }
        if (!hasStaged) return rows
      }
      let touched = false
      const next = rows.map(row => {
        if (!row || !Number.isSafeInteger(row.seq)) return row
        const hit = kind ? (kind === 'delete' ? row.seq === stage.seq : row.seq >= stage.seq) : false
        if (hit) {
          // 服务端在**全量**响应里也会带 `staged:true`（但没有 `shadowed`）——不能
          // 因为「已经有 staged 标记」就跳过，否则面板的 `!shadowed` 过滤会把它照常显示。
          // 这里统一归一化成「staged + shadowed + 不可见 + own 归属」，并记住叠加前的
          // 真实遮蔽态与归属字段（撤销/换目标时逐字段还原）。
          if (
            row.staged === true &&
            row.shadowed === true &&
            row.ownShadowed === true &&
            row.editShadowed === false &&
            row.visible === false
          ) {
            return row
          }
          touched = true
          const wasStaged = row.staged === true
          return {
            ...row,
            staged: true,
            stagedWasShadowed: wasStaged ? row.stagedWasShadowed === true : row.shadowed === true,
            stagedWasOwnShadowed: wasStaged && 'stagedWasOwnShadowed' in row ? row.stagedWasOwnShadowed : row.ownShadowed,
            stagedWasEditShadowed: wasStaged && 'stagedWasEditShadowed' in row ? row.stagedWasEditShadowed : row.editShadowed,
            stagedWasVisible: wasStaged && 'stagedWasVisible' in row ? row.stagedWasVisible : row.visible,
            stagedWasStaged: wasStaged,
            shadowed: true,
            visible: false,
            ownShadowed: true,
            editShadowed: false,
          }
        }
        // stage 已撤销 / 换成了更早的目标：把**不再命中**的行还原。
        if (row.staged !== true) return row
        touched = true
        const restored = { ...row }
        if (row.stagedWasStaged === true) restored.staged = true
        else delete restored.staged
        restored.shadowed = row.stagedWasShadowed === true
        restored.visible = 'stagedWasVisible' in row ? row.stagedWasVisible : restored.shadowed !== true
        if ('stagedWasOwnShadowed' in row) {
          if (typeof row.stagedWasOwnShadowed === 'boolean') restored.ownShadowed = row.stagedWasOwnShadowed
          else delete restored.ownShadowed
        }
        if ('stagedWasEditShadowed' in row) {
          if (typeof row.stagedWasEditShadowed === 'boolean') restored.editShadowed = row.stagedWasEditShadowed
          else delete restored.editShadowed
        }
        delete restored.stagedWasShadowed
        delete restored.stagedWasOwnShadowed
        delete restored.stagedWasEditShadowed
        delete restored.stagedWasVisible
        delete restored.stagedWasStaged
        return restored
      })
      return touched ? next : rows
    }

    /**
     * 「优先 stage，旧服务端则直接写」的统一出口（0.66.0）。
     *
     * 先用 `POST /stage`：命中 → 返回 `{ok, staged:true, stage}`，调用方据此做即时截断；
     * 旧服务端会 404/405 → 退回 `POST /revert`（旧行为，同步写）。
     * @param {string} sessionId 会话 id
     * @param {number} seq 目标 seq
     * @param {'revert'|'delete'} [kind] 动作类型（缺省 revert）
     * @returns {Promise<object>} readOpsJson 结果（含 `staged` 标记）
     */
    var postStageOrDirect = async (sessionId, seq, kind) => {
      const mode = kind || 'revert'
      // 0.68.2：一次用户动作一个 opId；stage 与（旧服务端的）回退直写共用它。
      const opId = newOpId()
      const staged = await postStage(sessionId, mode, seq, undefined, opId)
      if (staged.ok) return { ...staged, staged: true }
      if (staged.status !== 404 && staged.status !== 405) return staged
      return postWithLockRetry('/api/message-ops/' + mode, { sessionId, seq }, { opId })
    }

    /**
     * 读该会话当前的 stage（多客户端/刷新后同步用；`stage:null` = 没有待提交动作）。
     * @param {string} sessionId 会话 id
     * @returns {Promise<object>} readOpsJson 结果
     */
    var fetchStageState = sessionId =>
      fetchWithTimeout('/api/message-ops/stage/state?sessionId=' + encodeURIComponent(sessionId)).then(readOpsJson)

    /** 提交该会话的 stage（真正落 marker）；返回与直接写同形（含 shadowedSeqs）。 */
    // 0.68.2：提交是最需要幂等的动作（提交两遍会写两条 marker），调用方传同一个 opId 即安全重试。
    var postStageCommit = (sessionId, opId) =>
      postWithLockRetry('/api/message-ops/stage/commit', { sessionId }, opId ? { opId } : undefined)

    /** 撤销该会话的 stage（免费 redo）。 */
    var postStageCancel = sessionId => postWithLockRetry('/api/message-ops/stage/cancel', { sessionId })

    /**
     * 0.68.0（批量删除）：`{items:[{sessionId, expectedTitle}], cascade}` → 逐条结果 + 汇总。
     * 逐条串行、部分成功；调用方按 `results` 展示每行状态。
     * @param {Array<{sessionId:string, expectedTitle:string}>} items 勾选的会话
     * @param {boolean} cascade 是否连带子代理后代（fork 永不带）
     * @returns {Promise<object>} readOpsJson 结果
     */
    var postDeleteBatch = (items, cascade, mode) =>
      postWithLockRetry('/api/message-ops/session/delete-batch', {
        items,
        cascade: cascade !== false,
        // 0.70.0：'purge' = 永久删除（不进回收站）；缺省/其它 = 移入回收站。
        ...(mode === 'purge' ? { mode: 'purge' } : {}),
      })

    /**
     * 0.68.1（批量还原）：按 `cascadeOf` 成组恢复；逐条部分成功。
     * @param {string[]} trashIds 要恢复的条目
     * @returns {Promise<object>} readOpsJson 结果
     */
    var postRestoreBatch = trashIds =>
      postWithLockRetry('/api/message-ops/session/restore-batch', { trashIds })

    /**
     * 0.68.0（一键清空回收站）：`confirm` 由服务端强制校验（不可逆动作）。
     * @param {boolean} [force] live 条目的会话也立即强删
     * @returns {Promise<object>} readOpsJson 结果
     */
    var postPurgeAll = force =>
      postWithLockRetry('/api/message-ops/session/purge-all', { confirm: true, ...(force === true ? { force: true } : {}) })

    /** 把超时/中止错误转成可读文案（其它错误原样交给 errText）。 */
    function timeoutText(reason, prefix) {
      if (reason && (reason.name === 'AbortError' || reason.code === 'ABORT_ERR')) return prefix + __t('panel.timeout')
      return errText(reason, prefix)
    }

    /** 当前会话的 composer 编辑器（宿主 `[data-composer-seat]` 内）；找不到返回 null。 */
    function composerEditor() {
      try {
        // 0.80.19：真实 DOM 下复用稳健候选选择（可见/启用/排除面板与对话框，
        // 同时支持 textarea 与 contenteditable）；旧收藏逻辑只在无 querySelectorAll
        // 的极简桩/测试里作为兜底。
        if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function') {
          return findComposerTextarea()
        }
        // 0.48.2：composer 在宿主 `[data-composer-seat]` 里（`[data-conversation-content]`
        // 的子节点），**不在** `[data-chat-flow]`（消息列）里 —— 旧实现只在消息列里
        // 找 contenteditable，恒 0 命中 → 发送成功后焦点掉到 body。
        // `[data-session-id]` 在当前宿主不存在（死分支，留作老宿主兜底）。
        const sid = typeof __currentSessionId === 'string' ? __currentSessionId : ''
        const seat = document.querySelector('[data-composer-seat]')
        return (
          (seat && seat.querySelector('[contenteditable="true"]')) ||
          (sid && document.querySelector('[data-session-id="' + sid.replace(/"/g, '') + '"] [contenteditable="true"]')) ||
          (document.querySelector('[data-conversation-content]') || document).querySelector('[contenteditable="true"]') ||
          null
        )
      } catch {
        return null
      }
    }

    /** 元素是否位于宿主聊天 composer 区域（稳定属性优先）。 */
    function isComposerRegion(el) {
      let node = el
      while (node && node.nodeType === 1) {
        if (node.hasAttribute) {
          if (
            node.hasAttribute('data-composer-seat') ||
            node.hasAttribute('data-composer') ||
            node.hasAttribute('data-conversation-content')
          ) {
            return true
          }
        }
        node = node.parentElement
      }
      return false
    }

    /** 元素是否可作为 composer 回焦目标（textarea 或 contenteditable 输入区）。 */
    function isComposerInputElement(el) {
      const tag = String(el.tagName || '').toUpperCase()
      if (tag === 'TEXTAREA') return true
      const ceAttr = el.getAttribute ? el.getAttribute('contenteditable') : null
      const ceProp = typeof el.contentEditable === 'string' ? el.contentEditable : null
      if (ceAttr === 'false' || ceProp === 'false') return false
      const hasInput = !!(el.hasAttribute && el.hasAttribute('data-composer-input'))
      return ceAttr === 'true' || ceAttr === '' || ceProp === 'true' || hasInput
    }
    /** 输入区所属区域优先级：seat=2（真实 composer），其它 composer/conversation 容器=1，外部=0。 */
    function composerRegionScore(el) {
      let score = 0
      let node = el
      while (node && node.nodeType === 1) {
        if (node.hasAttribute) {
          if (node.hasAttribute('data-composer-seat')) return 2
          if (
            node.hasAttribute('data-composer-input') ||
            node.hasAttribute('data-composer') ||
            node.hasAttribute('data-conversation-content')
          ) {
            if (score < 1) score = 1
          }
        }
        node = node.parentElement
      }
      return score
    }
    /** 可回焦的输入控件：可见、启用，且不在插件面板/对话框/隐藏或 inert 子树内。 */
    function isUsableComposerInput(el) {
      if (!el || el.nodeType !== 1) return false
      if (!isComposerInputElement(el)) return false
      if (el.disabled === true || (el.hasAttribute && el.hasAttribute('disabled'))) return false
      if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false
      let node = el
      while (node && node.nodeType === 1) {
        if (node.hidden === true) return false
        if (node.hasAttribute) {
          if (node.hasAttribute('hidden') || node.hasAttribute('inert')) return false
          if (node.getAttribute('aria-hidden') === 'true') return false
        }
        const cls = ' ' + String(node.className || (node.getAttribute && node.getAttribute('class')) || '') + ' '
        if (cls.indexOf(' mopsPanel ') >= 0) return false
        const role = node.getAttribute ? node.getAttribute('role') : null
        if (role === 'dialog' || role === 'alertdialog') return false
        const style = node.style
        if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) {
          return false
        }
        if (typeof node.getClientRects === 'function') {
          try {
            if (node.getClientRects().length === 0) return false
          } catch {
            /* 布局信息读取失败时不据此否决候选 */
          }
        }
        node = node.parentElement
      }
      return true
    }

    /**
     * 0.80.14：稳健选择回焦输入区；0.80.16 起同时支持宿主 composer 的
     * contenteditable（`[data-composer-seat] [data-composer-input]`），并按区域优先级
     * 选目标（composer seat > 其它 composer/conversation 容器 > 外部 textarea 兜底）。
     * 跳过不可用与 `.mopsPanel`/`[role=dialog]`/`[aria-hidden=true]`/`[inert]` 子树，
     * 找不到可用目标时返回 null（调用方不强行聚焦）。
     */
    function findComposerTextarea() {
      try {
        if (typeof document === 'undefined' || !document || typeof document.querySelectorAll !== 'function') return null
        const all = Array.from(document.querySelectorAll('textarea, [contenteditable], [data-composer-input]'))
        let best = null
        let bestScore = -1
        for (const el of all) {
          if (!isUsableComposerInput(el)) continue
          const isTextarea = String(el.tagName || '').toUpperCase() === 'TEXTAREA'
          let score = composerRegionScore(el)
          // contenteditable 只接受明确属于 composer 的节点，避免命中消息/插件编辑器。
          if (!isTextarea && score === 0) continue
          if (!isTextarea && score === 1) {
            const hasComposerCue =
              (el.hasAttribute && el.hasAttribute('data-composer-input')) ||
              !!(el.closest && el.closest('[data-composer], [data-composer-seat]'))
            if (!hasComposerCue) continue
          }
          if (score > bestScore) {
            best = el
            bestScore = score
          }
        }
        return best
      } catch (e) {
        return null
      }
    }

    /** 把焦点送回输入框：回撤/发送后那一行会被重建，焦点本来会掉到 body。 */
    function focusComposer() {
      try {
        const ed = composerEditor()
        if (ed && typeof ed.focus === 'function') ed.focus()
      } catch (e) {
        /* 焦点失败不影响主流程 */
      }
    }

    /** 焦点是否在「无人持有」状态（body/documentElement = 页面没有焦点归属）。 */
    function focusIsFree() {
      const active = document.activeElement
      return !active || active === document.body || active === document.documentElement
    }

    /**
     * 回滚/删除写盘成功后把焦点送回输入框（0.48.3）。
     *
     * 真机实测（headless Chrome + CDP，0.48.2）：行内回滚 `POST /revert` 返回 200 后，
     * 50/200/600/1000/1500ms 采样 `document.activeElement` 全是 `BODY` —— 0.48.2 只修了
     * `focusComposer` 的**选择器**，回滚链路根本没有调用点，等于没生效。
     *
     * 为什么要重试：`afterWrite` 会 `openSession` 重建会话视图，composer 被卸载重挂，
     * 单次 `focus()` 打在旧节点上无效。取 0/120/400ms 三次，命中即停。
     * 为什么要有守卫：等待期内用户可能主动去点别处（面板/菜单/另一条消息），只在
     * 「焦点无人持有」且「会话没切走」时才抢，绝不从用户手里夺焦点。
     *
     * @param {string} rawSid 写盘时的会话 id（带/不带 `session-` 前缀均可）
     * @returns {void}
     */
    function focusComposerAfterWrite(rawSid) {
      const want = String(rawSid || '')
      const sameSession = () => {
        const cur = String(__currentSessionId || '')
        if (!cur) return true // 当前会话未知（老宿主/未挂载）时不拦
        const bare = id => id.replace(/^session-/, '')
        return bare(cur) === bare(want)
      }
      const attempt = () => {
        if (!sameSession()) return true // 已切走：放弃
        const ed = composerEditor()
        if (ed && document.activeElement === ed) return true // 已经在了
        if (!focusIsFree()) return true // 用户持有焦点：让给用户
        if (!ed) return false // 视图还没重建完，等下一次
        try {
          ed.focus()
        } catch {
          return true
        }
        return document.activeElement === ed
      }
      if (attempt()) return
      // 显式两次，不用「delay 数组批量排刷新」的写法 —— 那条回归锁针对的是
      // 0.25.0 删掉的 [150,700,1600] 三连刷新（每次都会重拉 /messages 并重算隐藏），
      // 这里的两次只是**焦点重试**，只读 DOM、零网络、命中即停。
      setTimeout(attempt, 120)
      setTimeout(attempt, 400)
    }

    const TOAST_HOST_ID = 'dsh-message-ops-toasts'

    /** 自绘 toast 的样式（宿主 devkit 缺席时唯一的反馈通道）。 */
    function ensureToastStyle() {
      if (typeof document === 'undefined' || !document.head) return
      if (document.getElementById('dsh-message-ops-toast-style')) return
      const tag = document.createElement('style')
      tag.id = 'dsh-message-ops-toast-style'
      tag.textContent = [
        // 顶部右侧：避开输入框（底部）与居中正文；窄屏仍留 16px 边距。
        '#' + TOAST_HOST_ID + '{position:fixed;right:16px;top:calc(64px + env(safe-area-inset-top, 0px));display:flex;flex-direction:column;align-items:flex-end;gap:8px;z-index:2147483000;pointer-events:none}',
        '.mopsToast{max-width:min(560px,80vw);padding:8px 12px;border-radius:8px;font-size:13px;line-height:1.5;background:var(--dsw-alias-bg-layer-2,#2c2c2e);color:var(--dsw-alias-label-primary,#0f1115);border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));box-shadow:0 4px 16px rgba(0,0,0,.18)}',
        // 0.57.0：令牌名拼错（宿主只有 `state-warn-primary`）。改对名字，兜底仍取
        // 原来的琥珀色 #c99a06 —— 宿主提供该令牌时跟随主题，不提供时视觉与旧版一致。
        '.mopsToast.warn{border-color:var(--dsw-alias-state-warn-primary,#c99a06)}',
        '.mopsToast.err{border-color:var(--dsw-alias-state-error-primary,#c63b32)}',
        '@media(prefers-reduced-motion:no-preference){.mopsToast{animation:mopsToastIn .16s ease-out}}',
        '@keyframes mopsToastIn{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}',
      ].join('')
      document.head.appendChild(tag)
    }

    /**
     * 宿主 devkit 缺席时的自绘 toast。
     *
     * 背景：本机 0.2.2-rc.5 的 `window.__dshDevkit` **是 undefined**（实测），
     * 于是 `notifyDone` 一直是空操作 —— 回滚成功、恢复失败、409 全都没有任何反馈。
     * 这里补一个最小实现：顶部右侧、3.5s 自动消失、最多 3 条、error 用 alert 播报。
     */
    function showFallbackToast(msg, kind) {
      try {
        if (typeof document === 'undefined' || !document.body) return
        ensureToastStyle()
        let host = document.getElementById(TOAST_HOST_ID)
        if (!host) {
          host = document.createElement('div')
          host.id = TOAST_HOST_ID
          host.setAttribute('aria-live', 'polite')
          document.body.appendChild(host)
        }
        const el = document.createElement('div')
        el.className = 'mopsToast' + (kind === 'error' ? ' err' : kind === 'warn' ? ' warn' : '')
        el.setAttribute('role', kind === 'error' ? 'alert' : 'status')
        el.textContent = msg
        host.appendChild(el)
        // 用 children[0] 而不是 firstChild：真实 DOM 两者等价，但测试/旧引擎里
        // firstChild 可能缺失（undefined 会让 removeChild 抛错，被 catch 后静默失效）。
        while (host.children.length > 3) {
          const oldest = host.children[0]
          if (!oldest) break
          host.removeChild(oldest)
        }
        setTimeout(() => {
          try {
            el.remove()
          } catch {
            /* 已移除 */
          }
        }, 4000)
      } catch (e) {
        console.warn('[message-ops] toast fallback failed:', e)
      }
    }

    function notifyDone(msg, kind) {
      if (!msg) return
      try {
        const dk = window.__dshDevkit
        if (dk && typeof dk.toast === 'function') {
          dk.toast(msg, { kind: kind || 'ok' })
          return
        }
      } catch {
        /* 宿主 toast 抛错 → 走自绘 */
      }
      showFallbackToast(msg, kind)
    }

    function OpsButton(props) {
      const { sessionId, useSessions } = props
      const t = (props && props.t) || __t
      useLocaleRevision()
      const sessions = useSessions ? useSessions(s => s) : undefined
      const summary = sessions && sessions.byId ? sessions.byId[sessionId] : undefined
      const running = summary ? summary.running === true : false

      const openDialog = useCallback(
        event => {
          const detail = { sessionId, title: summary && summary.title ? summary.title : null, running }
          const trigger = event && event.currentTarget
          // 0.80.17：触摸点按不一定聚焦按钮，打开入口显式传入实际触发元素。
          if (trigger && typeof trigger.focus === 'function') detail.trigger = trigger
          window.dispatchEvent(new CustomEvent(EVENT, { detail }))
        },
        [sessionId, summary, running],
      )

      return React.createElement(
        'button',
        {
          type: 'button',
          title: t('button.title'),
          'aria-label': t('button.title'),
          style: btnStyle,
          onClick: openDialog,
        },
        React.createElement(OpsPanelIcon),
      )
    }

    // --- 0.3.0 assistant-actions 官方槽：AI 消息动作区 -------------------------
    // 契约（dsh-cordis-client-runner）：scope session，条目组件收 { messageId } +
    // 标准props（useSessions/sessionId/useSession/useChat…）。0.1.x 无此 key，
    // slots.inject 自动 no-op。
    //
    // 0.23.0 起本槽**不渲染任何按钮**（引用让位宿主、回撤按钮让位行内注入）。
    // 它留下的唯一职责 = 按会话捕获 inputActions（上面 ⚠️ 注释），必须保留注册。
    const CHAT_ACTIONS_SLOT = 'conversation.chat.assistant-actions'
    const CHAT_ACTIONS_ID = 'message-ops-row'

    function MsgSlotActions(props) {
      const { sessionId, inputActions } = props
      // 0.24.0 P4：按会话登记（本组件每条 AI 消息一个实例，必须带 sessionId 隔离）。
      React.useEffect(() => {
        rememberInputActions(sessionId, inputActions)
        return () => forgetInputActions(sessionId, inputActions)
      }, [sessionId, inputActions])
      // 0.23.0：AI 消息动作区**不再注入任何按钮**。
      //
      // 用户反馈：「引用不要每次把一整个上下文重新全部塞给 AI」。核查结论：
      //   · 宿主自带完整划词引用 —— dsh-message-quotes/lib/client.js:48 调
      //     inputActions.insertQuote(text)，注册在 conversation.chat.text-interaction
      //     槽，只在用户选中文字（textInteraction.active !== null）时渲染，
      //     「选中多少引多少」，从不引整条。
      //   · 我们旧按钮用 [data-chat-node-key] 判选区，与宿主的
      //     [data-text-interaction-source] 体系不匹配 → 高频判不出选区 →
      //     退化成 clipQuote(fullText) 把 600 字塞进 composer。
      //   · 而 deriveMessages() 本就遍历 surface.nodes 给出完整历史，
      //     引用当前会话里未被遮蔽的消息 = 同一内容在 prompt 里出现两遍，纯冗余。
      // 所以正确做法是让位给宿主，不再重复造轮子。
      // 引用机械（IconQuote / clipQuote / runQuote / selectionInMessage / 选区归属判定）
      // 与配套的 fullText / seq 解析已随之删除；不得再在本槽重建（docs/DECISIONS.md D-4）。
      //
      // ⚠️ 本组件**必须保留**：它负责按会话捕获 inputActions 到
      // __inputActionsBySession（编辑框 / 面板 / 行内回填都依赖），
      // 删组件会让这些功能静默失效。只 return null，不删注册。
      return null
    }

    // 0.4.2 引入（恢复的标记自动离开活跃列表 = opencode clear 语义）。
    // 0.5.0 脚本化编辑曾误删本函数 → dock 100% 静默失效（P0，0.5.2 恢复）。
    /**
     * 该 marker 是否仍应出现在恢复列表里。
     *
     * 0.27.0：必须判 `shadowed` —— 被后续回撤遮蔽的 marker 已被取代，恢复它等于
     * 绕过后来那次回撤。真机复现：回撤到第二条 → 再回撤到第一条后，dock 仍列出
     * 第一条回撤的待恢复轮；点恢复把已经回撤掉的第二、三条重新放回会话末尾。
     */
    function isActiveMarker(m) {
      return (
        !!m &&
        m.marker === true &&
        m.sourceKind !== 'compact-checkpoint' &&
        m.restoreComplete !== true &&
        m.committed !== true &&
        // 服务端按「被后续回撤的遮蔽集覆盖」算出：只覆盖 marker 自己的自噬记录不算
        m.superseded !== true
      )
    }

    /**

    // ══ 70-revert · 回撤目标选择 + 恢复贴条（dock） ══
     * 一行是否可作为回撤目标：当前 surface 上、未被遮蔽的**真实用户输入**。
     *
     * 不能只判 visible：回撤落盘后最后一条可见节点是 marker 自己（system/message），
     * 注入行（runtime-context / tool-jobs …）也带 role:'user'。旧实现拿它们去 POST，
     * 前者 409「is a revert/delete marker」，后者会把注入行当对话回撤。
     */
    // 0.65.0（R6）：恢复的同步防重集合。React state（`restoring`）在同一 tick 内
    // 不生效，双击/连按 Enter 会各发一发 POST /restore —— 恢复是追加语义，两发都
    // 成功就是两份重放副本。集合在发起时同步占位、请求结束（成功/失败）释放。
    const RESTORE_IN_FLIGHT = new Set()

    function isRevertTarget(row) {
      return (
        !!row &&
        row.seq != null &&
        row.visible === true &&
        row.shadowed !== true &&
        row.role === 'user' &&
        row.sourceKind === 'user' &&
        // 0.33.0：宿主自己做 user 消息 rewind 时会写 user/message + replace 且
        // content 为空；它不是可回撤的“我发的消息”（原先会被 /undo 选中并回撤）。
        row.marker !== true &&
        String(row.fullText ?? '').trim() !== ''
      )
    }

    /**
     * `/messages` 响应 → 回撤目标 / 回填用的行表。
     *
     * 0.28.0：判据以服务端 `sourceKind` 为准（`kind !== 'user'` 一律不是"我发的消息"）。
     * 旧实现只靠一条文本正则挡注入行，覆盖不到的形态会漏进来；更糟的是行表里
     * **根本没有 sourceKind 字段**，而 0.27 的 `pickRevertTarget` 要求它等于 'user'
     * —— 于是 /undo 在生产里永远选不到目标（单元测试用的是手造行，假绿）。
     *
     * @param {object} payload GET /api/message-ops/messages 的响应
     * @returns {Array<object>} 按 seq 升序的用户消息行（含 sourceKind / fullText）
     */
    function revertRowsOf(payload) {
      const norm = x => String(x || '').replace(/\s+/g, '')
      // 兜底正则只服务「没有 sourceKind 的旧载荷」；有字段就按字段判。
      const injected = raw =>
        /^<system-reminder|current\s+runtime\s+context|^<system-Reminder|^background job\s+[\w-]+|^Background subagent\s+[0-9a-f]{8}-|^Agent\s+[0-9a-f]{8}-|^\[model changed:/i.test(
          String(raw || ''),
        )
      return ((payload && payload.messages) || [])
        .filter(m => m && m.role === 'user')
        .map(m => ({
          seq: m.seq,
          role: 'user',
          sourceKind: m.sourceKind == null ? null : String(m.sourceKind),
          sn: norm(m.snippet),
          raw: String(m.snippet == null ? '' : m.snippet),
          fullText: m.fullText ?? null,
          visible: m.visible !== false,
          shadowed: m.shadowed === true,
          // 0.48.2：恢复重放出的副本带 `source.replayedFrom`。它**仍然是**合法回滚
          // 目标（在 surface 上、是用户消息），但 UI 需要能识别「这不是真人这次说的」
          // —— 行表把标记透出来，按钮/面板才可能加「恢复副本」提示（当前不改行为）。
          replayed: m.replayed === true,
          replayedFrom: Number.isSafeInteger(m.replayedFrom) ? m.replayedFrom : null,
          turnStartSeq: m.turnStartSeq ?? null,
        }))
        .filter(r => r.sn && (r.sourceKind === null ? !injected(r.raw) : r.sourceKind === 'user'))
        .sort((a, b) => a.seq - b.seq)
    }

    /** 从尾往头找最后一条可回撤的用户消息；没有返回 null。 */
    function pickRevertTarget(rows) {
      if (!Array.isArray(rows)) return null
      for (let i = rows.length - 1; i >= 0; i--) if (isRevertTarget(rows[i])) return rows[i]
      return null
    }

    /** dock 行标签：优先本轮 upTo（"恢复到哪"），整段行（无 upTo）才退回 marker seq。 */
    function dockRowLabel(row) {
      // 区间行（无待恢复轮）：前缀用被遮蔽区间，而不是 marker 自己的 seq ——
      // 后者会显示成「#3410 · seq 3400..3410」，用户会以为 #3410 是被回撤的消息。
      if (row && row.rangeStart != null) {
        return row.rangeEnd != null && row.rangeEnd !== row.rangeStart ? 'seq ' + row.rangeStart + '..' + row.rangeEnd : 'seq ' + row.rangeStart
      }
      const at = row && row.upTo != null ? row.upTo : row && row.seq
      return '#' + at
    }

    /**
     * 折叠态预览：第一条待恢复轮的**纯内容**（不带行内的「(+n)」计数后缀）。
     * @param {Array<{preview?:string,snippet?:string}>} rows dockRows
     * @returns {string} 预览文本
     */
    function dockPreviewOf(rows) {
      if (!Array.isArray(rows) || rows.length === 0) return ''
      const first = rows[0]
      return (first && (first.preview || first.snippet)) || ''
    }

    /**
     * dock 行文案：`#13 · 第二条…`。
     *
     * 无文本可预览时服务端给的是 `'#' + turnSeq` —— 旧实现再拼一次前缀，出现
     * 「#35 · #35」这种既重复又无信息的行（真机实测）。同值只显示一次。
     */
    function dockRowText(row) {
      const label = dockRowLabel(row)
      const snippet = row && row.snippet ? String(row.snippet) : ''
      if (snippet === '' || snippet === label) return label
      return label + ' · ' + snippet
    }

    function activeMarkers(msgs) {
      // 0.8.0：活跃判定收敛到服务端权威字段 restoreComplete
      // （按 restoredSourceSeqs 进度算；旧 notice 无该字段 → 服务端视为整段已恢复）。
      // 旧的"行内 restoresSeq 集合"客户端判定已删除——按轮步进下部分恢复的标记
      // 也带 restoresSeq，旧逻辑会把它们误杀（实测：第一轮恢复后整条消失）。
      // 0.10.1：再排掉**已提交**的 marker —— 对齐 opencode
      // （用户发出下一条真实消息后，opencode 在 Session.prompt 里自动
      //  SessionRevert.commit() → revert:null → affordance 消失）。
      // 我们是 append-only，marker 不会真消失，所以由服务端按
      // 「marker 之后有无 source.kind==='user' 的真实输入」算出 committed。
      // 0.27.0：再加 `shadowed` 闸（见 isActiveMarker 注释）—— 被后续回撤遮蔽的
      // marker 已失效，恢复它就是绕过那次回撤。
      return (
        (msgs || [])
          .filter(isActiveMarker)
          // 0.80.6：非安全整数 seq 的 marker 无法作为可操作坐标（恢复会 POST 空 seq）。
          .filter(m => Number.isSafeInteger(m.seq))
          // 0.14.0：排掉「自噬 marker」—— 它的 replace 区间恰好覆盖**另一条 marker**
          // （典型是 `startSeq === endSeq === 前一条 marker 的 seq`，content 为空）。
          // 这种记录不是用户做过的回滚，是旧版 dock 拿 marker 当目标留下的残迹；
          // 列出来只会让用户点「恢复」再生成一条同样的垃圾。
          .filter(m => {
            const rng = m.range
            if (!rng || !Number.isSafeInteger(rng.startSeq)) return true
            if (rng.startSeq !== rng.endSeq) return true
            const target = (msgs || []).find(x => x && x.seq === rng.startSeq)
            return !(target && target.marker === true)
          })
      )
    }

    /**
     * activity 信号 → 是否重拉的**纯决策**（0.10.6 · 测试性改造）。
     *
     * 为什么抽出来：三轮测试审计的结论是「客户端 F1 的锁全是形状锁」——整个
     * useEffect 可以被注释掉而 164 条测试全绿（审计 W4 实测）。根因是判定逻辑
     * 埋在 hook 里，node --test 无法执行。抽成纯函数后可用 `new Function` 抽出来
     * **行为测试**（client-perf-locks.test.js:161 已有同款手法，零新依赖）。
     *
     * 语义（三态，返回「推进后的基线」让调用方无脑赋值）：
     *   next == null        → 不动基线（宿主 store 还没就绪）
     *   prev == undefined   → **建基线**。首帧渲染时 activityAt 常先是 null 再被
     *                         填充（或经 lastPromptAt 投影折入），把这次「null→值」
     *                         当成新活动会让开会话白拉一次（实测曾达 6 次 GET）
     *   next <= prev        → 单调门，不动基线（refreshList 可能压低再抬高）
     *   next >  prev        → 真活动：重拉并推进基线
     */
    function activityTransition(prev, next) {
      if (next == null) return { reload: false, baseline: prev }
      if (prev === undefined) return { reload: false, baseline: next }
      if (next <= prev) return { reload: false, baseline: prev }
      return { reload: true, baseline: next }
    }

    // 贴条展开列表的 id：chevron 的 aria-controls 指向它。
    const LIST_ID = 'dsh-message-ops-revert-list'

    function RevertDock(props) {
      const { sessionId, useSessions, inputActions } = props
      if (sessionId) __currentSessionId = sessionId
      const t = (props && props.t) || __t
      useLocaleRevision()
      // 0.24.0 P4：dock 也是 per-session 实例，登记时必须带 sessionId。
      React.useEffect(() => {
        rememberInputActions(sessionId, inputActions)
        return () => forgetInputActions(sessionId, inputActions)
      }, [sessionId, inputActions])
      const sessions = useSessions ? useSessions(s => s) : undefined
      const summary = sessions && sessions.byId ? sessions.byId[sessionId] : undefined
      const running = summary ? summary.running === true : false
      // F1 主路径：宿主 activity 信号（见下方 effect）；null = 无 useSessions 或尚无活动
      const activityAt = summary && typeof summary.updatedAt === 'number' ? summary.updatedAt : null
      const loadRef = useRef(() => {})
      const lastActivityRef = useRef(undefined)
      // R2（审计）：invalidateMessagesMemo() 只丢 memo 引用、**不取消在途 fetch**。
      // 两个并发 load（mount + activity，或 CHANGED + activity）时慢的那个可能后落，
      // setMarkers 会把已正确的 markers 覆盖回去 → dock 重新出现。
      // 0.10.4 的 350/1400ms 延迟事实上起到了串行化作用，删除后重叠概率上升。
      const reqSeqRef = useRef(0)
      const announcedSidRef = useRef(null)
      // 0.33.3（ui-live P2-5）：会话已被删除时不要在坏 id 上反复重拉（实测 80s 9 次 404）。
      const goneRef = useRef(null)
      const sessRef = useRef(sessionId) // 真正的「切了会话」判据（R1 回归修复）
      // 0.80.8：异步结算时判断「组件是否仍停在发起请求的会话」。sessionId 是
      // render 闭包值，切会话后旧闭包仍持有旧值；sidRef 永远指向最新渲染的会话。
      const sidRef = useRef(sessionId)
      sidRef.current = sessionId
      const landedSeqRef = useRef(0) // 已成功落地的最大请求序号（R2：失败不回滚）
      const [open, setOpen] = useState(false)
      const [markers, setMarkers] = useState(null) // 活跃回撤标记（已恢复的自动消失）
      const [shadowCount, setShadowCount] = useState(0) // 标记 range 内被遮蔽消息数（标题口径）
      const [restoring, setRestoring] = useState(null)
      const [confirmDiscard, setConfirmDiscard] = useState(false)
      const [note, setNote] = useState('')
      // 0.80.7：非 404 加载失败的错误态（404 仍是「会话已不存在」→ 清空贴条，不报错误）。
      const [loadError, setLoadError] = useState(null)
      // 0.80.9：错误态重试的 busy 状态与焦点归宿（重试成功 → 头部按钮）。
      const [retrying, setRetrying] = useState(false)
      const [styleInjected, setStyleInjected] = useState(false)
      // 0.80.3（P2-2）：丢弃确认条的键盘/焦点管理。React 在提交阶段先写 ref 再跑
      // effect，因此 effect 里可以直接聚焦确认条按钮；取消/确认/关闭时按意图归还焦点。
      const headRef = useRef(null)
      const discardLinkRef = useRef(null)
      const discardDangerRef = useRef(null)
      const discardCancelRef = useRef(null)
      const confirmBoxRef = useRef(null)
      const discardFocusIntentRef = useRef(null)
      const dockRef = useRef(null)
      const retryRef = useRef(null)
      // 重试成功后的焦点归还意图；retrySeqRef 区分同一组件内先后发起的重试，
      // 避免旧会话/旧重试的结算覆盖新状态。
      const retryFocusIntentRef = useRef(false)
      const retrySeqRef = useRef(0)
      const retryingRef = useRef(false)

      /**
       * 标记是否至少能渲染出一行（有待恢复轮或合法 range）。标记被外部刷新清空 /
       * 变成不可渲染后，贴条会整体卸载；此时必须撤掉展开态与确认态，否则新标记
       * 出现时会把上次未完成的 alertdialog 静默重新武装。
       */
      const markersRenderable = Array.isArray(markers)
        ? markers.some(
            m =>
              (Array.isArray(m.pendingTurns) &&
                m.pendingTurns.some(t => t && typeof t === 'object' && Number.isSafeInteger(t.upTo))) ||
              !!(m.range && Number.isSafeInteger(m.range.startSeq)),
          )
        : false
      useEffect(() => {
        if (markersRenderable) return
        discardFocusIntentRef.current = null
        setOpen(false)
        setConfirmDiscard(false)
      }, [markersRenderable])

      useEffect(() => {
        if (confirmDiscard) {
          const target = discardCancelRef.current || discardDangerRef.current
          if (target && typeof target.focus === 'function') target.focus()
          return
        }
        const intent = discardFocusIntentRef.current
        discardFocusIntentRef.current = null
        if (!intent) return
        const target = intent === 'link' ? discardLinkRef.current : headRef.current
        if (target && typeof target.focus === 'function') target.focus()
      }, [confirmDiscard])

      // 0.80.9：重试成功（错误横幅卸载）后把焦点交还给头部按钮；重试失败时
      // 忽略该意图——错误横幅仍在，焦点本来就留在重试按钮上。错误出现本身
      // 不抢焦点（role=alert 负责播报），展开/收起与 Esc 行为保持不变。
      useEffect(() => {
        if (!retryFocusIntentRef.current || retrying) return
        retryFocusIntentRef.current = false
        if (loadError) return
        const active = document.activeElement
        // 只有焦点确实随重试按钮消失（body / documentElement / 原重试按钮）才归还；
        // 用户在其它控件（含 composer）输入时不抢焦点。
        const lost =
          !active ||
          active === document.body ||
          active === document.documentElement ||
          active === retryRef.current
        if (!lost) return
        const target = headRef.current || (markersRenderable ? dockRef.current : null)
        if (target && typeof target.focus === 'function') {
          target.focus()
          return
        }
        // markers 全部消失时头部/贴条均已卸载：把焦点归还 composer。
        const composer = findComposerTextarea()
        if (composer && typeof composer.focus === 'function') composer.focus()
      }, [loadError, retrying, markersRenderable])

      // 0.33.3：把会话切换广播出去。面板是独立 slot（拿不到 sessionId），没有这个
      // 信号就会一直展示旧会话的列表并对其执行写操作。必须放在 ref 声明之后的
      // effect 里 —— 写在 render 顶部会在 `announcedSidRef` 初始化前访问它（TDZ）。
      useEffect(() => {
        if (!sessionId || typeof window === 'undefined') return
        if (announcedSidRef.current === sessionId) return
        announcedSidRef.current = sessionId
        try {
          window.dispatchEvent(new CustomEvent(SESSION_EVENT, { detail: { sessionId } }))
        } catch {
          /* CustomEvent 不可用（旧宿主/测试桩）时静默 */
        }
      }, [sessionId])

      // opencode SessionRevertDock 视觉（v2 布局，DSH 令牌等价映射）
      useEffect(() => {
        if (styleInjected || typeof document === 'undefined') return
        if (document.getElementById('dsh-message-ops-dock-style')) {
          setStyleInjected(true)
          return
        }
        const tag = document.createElement('style')
        tag.id = 'dsh-message-ops-dock-style'
        tag.textContent = [
          // 容器：对齐官方独立 dock 卡片（Todo/Goal/Timeline/Queue）——
          // box-sizing:border-box + width:calc(100% - 2*side-clearance - 4*dock-inset) +
          // max-width:calc(card-max-width - 4*dock-inset)，左右各内缩 16px 与输入卡对齐；
          // 外观无实 border（hairline 走 --dsw-elevation-panel），菜单表面 + 背景模糊。
          // margin-bottom 把 composerStack 的 6px gap 压成 **1px 视觉贴合**（贴条是输入卡前最后一个 dock）。
          // CSS 变量全部带 fallback，旧宿主缺变量时仍保持 16/8/912/6/12px 几何。
          '.mopsRd{box-sizing:border-box;flex:none;width:calc(100% - 2 * var(--dsh-composer-side-clearance,16px) - 4 * var(--dsh-composer-dock-inset,8px));max-width:calc(var(--dsh-composer-card-max-width,912px) - 4 * var(--dsh-composer-dock-inset,8px));margin-inline:auto;margin-bottom:calc(1px - var(--dsh-composer-stack-gap,6px));overflow:hidden;border:0;--dsw-elevation-stroke-color:var(--dsw-alias-border-l1,rgba(128,128,128,.25));border-radius:var(--dsw-radius-md,12px);background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1,#1e1e20));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));box-shadow:var(--dsw-elevation-panel,0 0 0 .5px var(--dsw-alias-border-l1,rgba(128,128,128,.25)),0 3px 8px 0 rgba(0,0,0,.08),0 0 16px 0 rgba(0,0,0,.05));--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2,var(--dsw-alias-border-l2,rgba(128,128,128,.3)));--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2,var(--dsw-alias-border-l3,rgba(128,128,128,.45)))}',
          // 紧邻贴条的前一个 dock（典型是 QueueDock，order 20）自带负 margin-bottom
          // 贴住输入卡；贴条移到 order 100 后它不再紧邻输入卡，负 margin 会与贴条重叠 3px。
          // slot item 包裹层是 display:contents，实际 flex item 是其子元素，故用 :has()
          // 选中“下一个兄弟里有 .mopsRd”的 slot item，只中和它的 margin-bottom（Todo/Goal/
          // Timeline 底边距本就是 0，不受影响）。
          '[data-slot="conversation.input.dock"] > [data-slot-item]:has(+ [data-slot-item] > .mopsRd) > *{margin-bottom:0}',
          // 头部 36px（对齐官方单行卡片）：图标 + label + 折叠预览 + 旋转 chevron
          '.mopsRdHead{box-sizing:border-box;display:flex;width:100%;height:36px;align-items:center;gap:8px;padding:4px 5px 4px 12px;cursor:pointer;user-select:none;font:inherit;text-align:left;color:inherit;background:none;border:0;border-radius:0}',
          '.mopsRdIcon{display:inline-flex;color:var(--dsw-alias-label-tertiary,#9a9aa0);flex:none}',
          '.mopsRdLabel{font-size:13px;font-weight:500;line-height:20px;letter-spacing:-.04px;flex:none;cursor:pointer;color:var(--dsw-alias-label-primary,inherit)}',
          '.mopsRdLabelCollapsed{color:var(--dsw-alias-label-secondary,#a8a8ae)}',
          '.mopsRdPreview{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:400;line-height:20px;letter-spacing:-.04px;cursor:pointer;color:var(--dsw-alias-label-secondary,#61666b)}',
          '.mopsRdChevronWrap{margin-left:auto;flex:none;display:inline-flex;align-items:center}',
          '.mopsRdChevron{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;color:var(--dsw-alias-label-tertiary,#9a9aa0)}',
          '.mopsRdNote{padding:2px 12px 8px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#a8a8ae)}',
          '.mopsRdError{display:flex;align-items:center;gap:8px;padding:6px 12px 8px;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#c63b32)}',
          '.mopsRdErrorText{flex:1;min-width:0;overflow-wrap:anywhere}',
          '.mopsRdRetry{flex:none;font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:6px;cursor:pointer;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2))}',
          '.mopsRdRetry[aria-disabled="true"]{opacity:.55;cursor:default}',
          // 列表：24px 行 + neutral 小按钮（非文字链）
          '.mopsRdList{display:flex;flex-direction:column;gap:8px;max-height:168px;overflow-y:auto;padding:1px 12px 12px}',
          '.mopsRdRow{display:flex;height:24px;min-width:0;align-items:center;gap:8px}',
          '.mopsRdRowText{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:400;line-height:20px;letter-spacing:-.04px;color:var(--dsw-alias-label-secondary,#a8a8ae)}',
          '.mopsRdRestore{flex:none;font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:6px;cursor:pointer;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));opacity:1}',
          '.mopsRdRestore:disabled{opacity:.45;cursor:default}',
          // 底部「放弃恢复（丢弃）」：quiet 文字链 + 二次确认条；危险动作用 error 色
          '.mopsRdFoot{padding:0 12px 10px;display:flex;flex-direction:column;gap:6px}',
          '.mopsRdDiscardLink{align-self:flex-start;font:inherit;font-size:12px;line-height:18px;padding:0;border:0;background:none;cursor:pointer;color:var(--dsw-alias-label-secondary,#61666b);text-decoration:underline;text-underline-offset:2px}',
          '.mopsRdDiscardLink:hover{color:var(--dsw-alias-label-secondary,#a8a8ae)}',
          '.mopsRdDiscardLink:disabled{opacity:.45;cursor:default;text-decoration:none}',
          '.mopsRdConfirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}',
          '.mopsRdConfirmText{flex:1;min-width:140px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary,inherit)}',
          '.mopsRdDanger{flex:none;font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:6px;cursor:pointer;color:#fff;background:var(--dsw-alias-state-error-primary,#e5484d);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 75%,#000);border:1px solid transparent}',
          '.mopsRdDanger:disabled{opacity:.5;cursor:default}',
          '.mopsRdCancel{flex:none;font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:6px;cursor:pointer;color:var(--dsw-alias-label-secondary,#a8a8ae);background:none;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2))}',
        ].join('')
        document.head.appendChild(tag)
        setStyleInjected(true)
      }, [styleInjected])

      useEffect(() => {
        let alive = true
        // F3：切会话先清空上一个会话的贴条状态 —— 否则新会话在首拉返回前
        // 会显示旧会话的回撤行，点了会用「新会话 id + 旧 seq」真的落盘。
        goneRef.current = null
        setMarkers(null)
        setShadowCount(0)
        setRestoring(null)
        setNote('')
        setLoadError(null)
        retryingRef.current = false
        setRetrying(false)
        retryFocusIntentRef.current = false
        retrySeqRef.current += 1
        setOpen(false)
        setConfirmDiscard(false)
        discardFocusIntentRef.current = null
        const onChange = () => load()
        window.addEventListener(CHANGED_EVENT, onChange)
        // 0.59.0：其它标签页/窗口写盘成功也会广播 `changed`（见 00-core 的
        // `subscribeXtabChanges`）。本贴条按同一会话过滤后重拉一次；
        // 不可见标签页由总线延后到 visibilitychange，卸载（切会话/HMR）即退订。
        const offXtab = subscribeXtabChanges(change => {
          const ids = typeof xtabChangeIds === 'function' ? xtabChangeIds(change) : []
          if (ids.length > 0 && !ids.some(id => id === bareSessionId(sessionId))) return
          void load()
        })
        const load = () => {
          if (goneRef.current === sessionId) return Promise.resolve()
          const reqSeq = ++reqSeqRef.current // 发起序号（防慢响应覆盖快响应）
          // R1（复审实测）：fetchMessagesJson 有 MSG_COALESCE_MS=1000 共用窗——
          // 既有 scan 观察器在 T+200ms 已取到**落盘批窗(200ms)之前**的旧响应，
          // 本路径若不先失效 memo，会原样复用它 → committed 仍是 false → 弹窗不清。
          // emitChanged() 自己就是先 invalidate 再发事件，这里同款红线。
          invalidateMessagesMemo()
          // 0.59.0：与注入器共用 00-core 的**全量视图**增量缓存（`view:'full'`）。
          // 命中游标时只回 `seq > since` 的增量行（服务端发现前缀变化才回
          // `full:true` → 整表替换）；`cursor:null`（只读尾窗）自动退回全量。
          // 这样一次跨标签页写不再让贴条与注入器各自整表重拉一份。
          return loadPanelMessages(sessionId, 'full')
            .then(({ data, rows, stale }) => {
              if (!alive || stale === true || !data || !data.ok) return
              // R2：只有**最新发起且仍未被更新的请求**的结果才允许落地。
              // 注意不能只看 reqSeq 是否等于当前发起序号 —— 后发请求若失败（fetchMessagesJson
              // 对非 2xx / ok!==true 会 throw，被下面 catch 吞掉），它的序号已被占用，
              // 先发那次**成功的**好响应就会被这里丢弃 → markers 停在旧值且无重试。
              // 故另记一个「已落地序号」，失败不回滚它。
              if (reqSeq <= landedSeqRef.current) return
              landedSeqRef.current = reqSeq
              setLoadError(null)
              // 0.52.0：尾窗只读（会话日志过大）时贴条没有意义 —— 恢复会被服务端 413
              // 拒绝，残留的「恢复」按钮就是死操作。直接收起贴条。
              // 0.55.0：同上 —— 只读尾窗才收起贴条；裸 partial（>500 帧）照常工作。
              if (data.partial === true && data.partialReason === 'log-too-large') {
                setMarkers([])
                setShadowCount(0)
                setOpen(false)
                return
              }
              // `rows` 恒为**完整**行表（增量响应只有新增行，不能直接当行表用）。
              const msgs = rows || []
              syncSyntheticTurnStyle(msgs, sessionId)
              const act = activeMarkers(msgs)
              setMarkers(act)
              // 0.80.2（P2-6）：标题口径 = 标记 range 内 own（回滚/删除）遮蔽的去重
              // seq 数。旧实现按 visible=false 会把编辑替换（editShadowed）与宿主压缩
              // （ownShadowed:false）也算进「已回撤」。旧 payload 缺字段时由
              // shadowKindOf 按 revert 兼容回退。
              const seen = new Set()
              for (const mk of act) {
                // 0.23.0（深挖 S-2）：服务端 buildDerived 用 readReplaceOp 把 range
                // 覆盖成 {startSeq,endSeq}，而旧代码只读 {start,end} → 计数恒为 0。
                // 两种形状都兼容，并防御旧缓存里仍是 {start,end} 的情况。
                const rng = mk.range || {}
                const start = Number.isSafeInteger(rng.startSeq) ? rng.startSeq : Number.isSafeInteger(rng.start) ? rng.start : mk.seq
                const end = Number.isSafeInteger(rng.endSeq) ? rng.endSeq : Number.isSafeInteger(rng.end) ? rng.end : start
                for (const m of msgs) {
                  if (
                    m &&
                    typeof m.seq === 'number' &&
                    m.seq >= start &&
                    m.seq <= end &&
                    shadowKindOf(m) === 'revert'
                  ) {
                    seen.add(m.seq)
                  }
                }
              }
              setShadowCount(seen.size)
            })
            .catch(reason => {
              // 0.80.7：卸载/切会话或已有更新的成功落地后，旧请求的错误不得覆盖当前态。
              // 0.80.8：旧请求失败不得覆盖当前态（含新请求在途时的短暂错误）。
              if (!alive || reqSeq < landedSeqRef.current || reqSeq !== reqSeqRef.current) return
              // 0.39.1：判据可以用 `reason.status` 了（0.38.0 起 opsError 会挂 status）。
              // 真实服务端 404 的文案是 `session log not found`（不含「404」），只按文案
              // 匹配会让闸门恒 false → 会话被删/移走后每次 CHANGED/activity 都重打一次
              // 404（0.33.3 注释里「80s 9 次 404」要堵的就是这个口子）。
              const status = reason && reason.status
              if (status === 404 || /404/.test(String((reason && reason.message) || reason))) {
                goneRef.current = sessionId
                // 0.51.0（dock-audit D2）：404 = 会话日志已不存在（被外部删除/移走/回收站
                // purge）。旧实现只设 goneRef，**保留上一次渲染出来的贴条行** —— 用户看到
                // 一个指向已删除会话的可点「恢复」按钮，点下去才 404。这里与 restoreRow
                // 的 404 分支同口径清空（摘行 + 收起 + 清计数），dock 立即消失。
                setLoadError(null)
                setMarkers([])
                setShadowCount(0)
                setOpen(false)
                return
              }
              // 0.80.7：非 404 失败（500/网络）不再静默保留旧 markers —— 显示本地化
              // 错误横幅 + 重试按钮；旧 markers 保留作上下文，但操作在错误态下禁用。
              setLoadError(errText(reason, t('panel.loadFail')))
            })
        }

        // F1（复审后重做）：宿主在 user/message(source.kind==='user') 时会
        // `ctx.emit("api-session/activity", id, event.time)`
        // （$B/dsh-api-session-controller/lib/index.js:2890-2896），客户端
        // :3624 收到后抬高 summary.updatedAt（:3002 case "activity"）——
        // 这是与服务端 markCommitted **完全同判据**的一等信号。
        //
        // 第一版用 MutationObserver 盯 DOM 属性，复审判定为次优：
        //  - 判据靠近似（data-chat-flow-kind / 13:input-message 会命中注入行）
        //  - 多挂第三个 body-subtree 观察器
        //  - ready 门控在首拉失败时永久失效
        // 本组件本就经 useSessions 读 summary（running 同源依赖），零新增依赖。
        loadRef.current = load
        load()

        return () => {
          alive = false
          loadRef.current = () => {}
          window.removeEventListener(CHANGED_EVENT, onChange)
          if (offXtab) offXtab()
        }
      }, [sessionId])

      // F1 主路径：宿主 activity 信号抬高 updatedAt → 重拉。
      // lastActivityRef 让 mount 那次（与初始值相等）不触发，避免开会话双请求。
      //
      // R2（复审推翻原「闪一下」定性，实为**弹窗可能一直不消失**）：
      //   宿主在 session.append 后**同步** emit api-session/activity
      //   （$B/dsh-api-session-controller/lib/index.js:2890-2896），而落盘是
      //   **异步批窗**（$B/dsh-session/lib/index.js:1406 "hot path never blocks
      //   on I/O"；persistence-jsonl:187 buffered/batchTimer）。
      //   我们的 GET 读磁盘 + derivedCache 按 mtimeMs+size 失效（index.js:376），
      //   拉取链 ≈30-150ms **几乎必然早于落盘** → 服务端 markCommitted 看不到
      //   新 user 消息 → committed 仍是 false。
      //   而 updatedAt 每条消息只跳变一次、scan 走 fetchRows 碰不到 markers、
      //   宿主输入也不发 CHANGED_EVENT —— **没有第二次触发**，弹窗会一直留到
      //   下一条消息或一次插件写操作。这正是用户原话的病灶。
      //   故：有界重试，直到 dock 清空或重试耗尽（每条消息最多 3 次 GET）。
      // R1（审计）：原为 `= undefined`，但若切会话时 activityAt **不变**
      // （同毫秒 createdAt / 都为 null 且新会话 summary 未进 store），
      // 下游 effect 的依赖未变 → 不执行 → 基线永远停在 undefined →
      // **用户切会话后的第一条消息撞上基线分支被吞，无任何 reload**（原 bug 上移一层）。
      // 重置到「当前」值：变了则基线=B（下游 B<=B 直接 return，不多拉）；
      // 没变则基线=null，下次真实跳变 `x <= null` 为 false → 正常 load。
      // ⚠️ 必须**只有一个** effect。上一版拆成「重置 + 判定」两段、且重置段的依赖
      // 带上了 activityAt —— 同一次 commit 里 React 按声明顺序 flush，重置先把基线
      // 写成当前值，判定再拿到 T(B,B) → next <= prev → **活动信号被 100% 吃掉**，
      // F1 主路径彻底哑火（第四轮架构复审实跑抓出）。判据必须是「sessionId 真的
      // 变了」（sessRef），而不是「依赖数组里出现了 activityAt」。
      //
      // R1 原目标同样要达成：切会话时基线重置为**新会话当前值**（而非 undefined）——
      // 置 undefined 时若 activityAt 不变，下游不执行、基线永远 undefined，
      // 切会话后用户第一条消息撞上「建基线」分支被吞。
      useEffect(() => {
        if (sessRef.current !== sessionId) {
          sessRef.current = sessionId
          lastActivityRef.current = activityAt // 切会话：以新会话当前值为基线
          return
        }
        const step = activityTransition(lastActivityRef.current, activityAt)
        lastActivityRef.current = step.baseline
        if (step.reload) loadRef.current()
      }, [sessionId, activityAt])

      // 行内反馈 4s 后淡出（toast 只是增强，宿主没提供 devkit 时这里是唯一反馈）
      useEffect(() => {
        if (!note) return undefined
        const timer = setTimeout(() => setNote(''), 4000)
        return () => clearTimeout(timer)
      }, [note])

      // 0.80.7：错误横幅（非 404 加载失败）与重试入口。404 已在 load 的 catch 中清空。
      // 0.80.9：重试期间按钮 aria-busy/aria-disabled（不用原生 disabled，避免焦点
      // 掉到 body）；同步防重避免连点重复 GET；成功/失败/切会话均复位。
      const retryLoad = () => {
        if (retrying || retryingRef.current) return
        retryingRef.current = true
        const startedSid = sidRef.current
        const token = ++retrySeqRef.current
        retryFocusIntentRef.current = true
        setRetrying(true)
        Promise.resolve()
          .then(() => {
            const retry = loadRef.current
            return typeof retry === 'function' ? retry() : undefined
          })
          .catch(() => {})
          .finally(() => {
            if (token !== retrySeqRef.current) return
            if (bareSessionId(sidRef.current) !== bareSessionId(startedSid)) return
            retryingRef.current = false
            setRetrying(false)
          })
      }
      const errorBanner = loadError
        ? React.createElement(
            'div',
            { className: 'mopsRdError', role: 'alert', 'aria-busy': retrying ? 'true' : undefined },
            React.createElement('span', { className: 'mopsRdErrorText' }, loadError),
            React.createElement(
              'button',
              {
                type: 'button',
                className: 'mopsRdRetry',
                ref: retryRef,
                'aria-busy': retrying ? 'true' : undefined,
                'aria-disabled': retrying ? 'true' : undefined,
                onClick: retryLoad,
              },
              t('panel.retry'),
            ),
          )
        : null

      // 0.19.0（spec §3.4）：去掉「markers 变化就自动折叠」。
      // 用户反馈：点开 dock 后一操作就被收回去，很烦。折叠状态只由用户
      // 点击 header / chevron 改变；恢复=重放的语义与文案保持不变。
      // 注意：不能整个删掉这个 useEffect 的「早退之前」位置约束 —— 这里只是
      // 不再写 setOpen(false)，Hooks 顺序不受影响（下方无其它 Hook 依赖它）。
      if (!markers || !markers.length) {
        if (!errorBanner) return null
        return React.createElement(
          'div',
          { className: 'mopsRd', role: 'region', 'aria-label': t('panel.loadFail'), ref: dockRef, tabIndex: -1 },
          errorBanner,
        )
      }

      // 0.39.0：丢弃（discard）——服务端早已支持「只停用标记、不重放」，但 UI 只有
      // 「恢复」。用户在「这段对话我不想要了、也不想它回到会话末尾」时无处可去
      // （只能留着贴条）。语义对应 opencode 的 revert.commit：放弃回撤内容。
      const discardAll = () => {
        if (restoring != null || running || loadError) return
        const targets = [...new Set((markers || []).map(m => m.seq))]
        if (!targets.length) return
        const stillCurrent = () => bareSessionId(sidRef.current) === bareSessionId(sessionId)
        const inFlightKey = bareSessionId(sessionId) + ':discard'
        if (RESTORE_IN_FLIGHT.has(inFlightKey)) return
        RESTORE_IN_FLIGHT.add(inFlightKey)
        discardFocusIntentRef.current = 'head'
        setConfirmDiscard(false)
        setRestoring('discard')
        setNote('')
        const doneText = t('dock.discardDone')
        Promise.resolve()
          .then(async () => {
            for (const seq of targets) {
              // 0.80.3（P2-8）：走统一写出口（15s 自适应超时 + 503 一次退避重试），
              // 每个 marker 一个独立 opId（同一 opId 不同参数会被服务端幂等表拒绝）。
              const r = await postWithLockRetry(
                '/api/message-ops/restore',
                { sessionId, seq, discard: true },
                { opId: newOpId() },
              )
              if (!r.ok) throw opsError(r.status, r.data)
            }
            return targets.length
          })
          .then(() => {
            notifyDone(doneText)
            if (!stillCurrent()) return
            setNote(doneText)
            setMarkers([])
            setShadowCount(0)
            setOpen(false)
            emitChanged({ sessionId, kind: 'discard' })
            if (__refreshSurface) __refreshSurface(sessionId)
          })
          .catch(reason => {
            const status = reason && reason.status
            const isGone = status === 404
            const text = status === 409 ? t('dock.stale') : errText(reason, t('errorPrefix'))
            notifyDone(text, 'error')
            if (!stillCurrent()) return
            setNote(text)
            if (isGone) {
              setMarkers([])
              setShadowCount(0)
              setOpen(false)
            }
            if (isGone || status === 409) emitChanged()
          })
          .finally(() => {
            RESTORE_IN_FLIGHT.delete(inFlightKey)
            if (stillCurrent()) setRestoring(prev => (prev === 'discard' ? null : prev))
          })
      }

      const restoreRow = row => {
        if (restoring != null || running || loadError) return
        const stillCurrent = () => bareSessionId(sidRef.current) === bareSessionId(sessionId)
        const displayKey = rowKey(row)
        // 0.80.8：防重集合必须按会话隔离 —— 旧 key 只有 seq:upTo，跨会话同 key
        // 在途时另一个会话的恢复会被静默跳过。
        const key = bareSessionId(sessionId) + ':' + displayKey
        if (RESTORE_IN_FLIGHT.has(key)) return
        RESTORE_IN_FLIGHT.add(key)
        setRestoring(displayKey)
        const opId = newOpId()
        Promise.resolve()
          .then(() =>
            // 0.80.3（P2-8）：统一走 postWithLockRetry（自适应超时 + 503 一次退避），
            // 带 opId 让服务端幂等表识别「同一次恢复动作」的重试。
            postWithLockRetry(
              '/api/message-ops/restore',
              row.upTo != null ? { sessionId, seq: row.seq, upToSeq: row.upTo } : { sessionId, seq: row.seq },
              { opId },
            ),
          )
          .then(async r => {
            if (!r.ok) throw opsError(r.status, r.data)
            const data = r.data
            const doneText = t('done.restore', {
              n: String(data.restoredCount != null ? data.restoredCount : '?'),
              s: String(data.skipped != null ? data.skipped : 0),
            })
            notifyDone(doneText)
            if (!stillCurrent()) return
            setNote(doneText)
            // 0.30.0：复位只留在 finally —— 重拉（约 30–150ms）窗口内按钮不能再次可点，
            // 否则连点会重复重放同一批消息。
            // 0.5.0：恢复后重建会话视图（重放消息立即可见）
            // 0.26.0：统一走 safeOpenSession（失败 warn —— 审计 §2.3 指出的 6 处吞错之一）
            // F2：POST 期间用户可能已切到别的会话（组件不取消在途 promise）。
            // 切走了就别 openSession 把人拽回 A —— 反馈照常给，视图不动。
            if (!stillCurrent() || bareSessionId(__currentSessionId) !== bareSessionId(sessionId)) {
              setNote(doneText)
              return
            }
            safeOpenSession(sessionId, 'dock-restore')
            // 0.9.1：重放的消息带**新 seq**，被恢复的行必须解除 hidden；dock 的
            // marker 列表要按权威数据重算（restoreComplete 会变 true）后重拉。
            emitChanged({ sessionId, kind: 'restore' })
            // 0.25.0（手感）：三连 [150,700,1600] 改成「立即一次」（__refreshSurface
            // 自带 300ms 尾随防抖）。恢复是**重放**语义：重放出来的消息带新 seq，
            // 被恢复的行必须解除 hidden —— 这条兜底路径必须留，只是不再让用户白等。
            if (__refreshSurface) __refreshSurface(sessionId)
            // F8：本地先摘掉这一行（给即时反馈，且重拉失败时不留下可点的死行）。
            setMarkers(prev => (prev ? prev.filter(m => m.seq !== row.seq) : prev))
            // 0.80.19：按会话判断写代际 —— 无关会话的 stage/缓存作废不得跳过本次直读；
            // 本会话写代际变化（或全局清全部）仍然作废这次直读。
            const restoreGen = panelMessagesWriteSnapshot(sessionId)
            const restoreReqSeq = reqSeqRef.current
            const fresh = await fetchMessagesJson('/api/message-ops/messages?sessionId=' + encodeURIComponent(sessionId)).catch(() => null)
            // 0.80.6：等待期间用户可能已切到别的会话；旧会话的 marker 不得写进新会话视图。
            if (!stillCurrent() || bareSessionId(__currentSessionId) !== bareSessionId(sessionId)) return
            // 0.80.18：等待期间又发生写操作/新一轮刷新时，这次直读可能是写前响应：
            // 不得拿过期行表覆盖更新的 markers（由其触发的重拉负责落地）。
            if (panelMessagesWriteSnapshot(sessionId) !== restoreGen || reqSeqRef.current !== restoreReqSeq) return
            if (fresh && fresh.ok) setMarkers(activeMarkers(fresh.messages || []))
            else loadRef.current()
          })
          .catch(reason => {
            const status = reason && reason.status
            const isStale = status === 409 || /409/.test(String(reason.message || ''))
            const isGone = status === 404
            const text = isStale ? t('dock.stale') : errText(reason, t('errorPrefix'))
            notifyDone(text, 'error')
            if (!stillCurrent()) return
            setNote(text)
            // 409（标记已被后续回撤取代 / 已恢复）时这一行已经失效：重拉列表把它摘掉，
            // 否则用户会对着一个点了就报错的死按钮继续点。
            // 0.36.2（ui-errors P3-1）：404 = 会话日志已不存在（被外部删除/移走）。
            // 与 409 同分支摘行，并直接隐藏 dock —— 否则留下一个点了就报错的死行。
            if (isStale || isGone) emitChanged()
            if (isGone) {
              setMarkers([])
              setShadowCount(0)
              setOpen(false)
            }
          })
          .finally(() => {
            RESTORE_IN_FLIGHT.delete(key)
            if (stillCurrent()) setRestoring(prev => (prev === displayKey ? null : prev))
          })
      }

      const cancelDiscard = () => {
        discardFocusIntentRef.current = 'link'
        setConfirmDiscard(false)
      }

      const onConfirmKeyDown = e => {
        if (!confirmDiscard || !e) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          cancelDiscard()
          return
        }
        if (e.key !== 'Tab') return
        const buttons = [discardDangerRef.current, discardCancelRef.current].filter(Boolean)
        if (!buttons.length) return
        const active = typeof document !== 'undefined' ? document.activeElement : null
        const first = buttons[0]
        const last = buttons[buttons.length - 1]
        const focus = el => {
          if (el && typeof el.focus === 'function') el.focus()
        }
        if (!buttons.includes(active)) {
          e.preventDefault()
          e.stopPropagation()
          focus(e.shiftKey ? last : first)
          return
        }
        if (e.shiftKey && active === first) {
          e.preventDefault()
          e.stopPropagation()
          focus(last)
        } else if (!e.shiftKey && active === last) {
          e.preventDefault()
          e.stopPropagation()
          focus(first)
        }
      }

      // 0.5.2（P2）：标题报「被遮蔽消息数」而非标记数——一个 revert 可遮蔽数百条。
      // 0.33.3（ui-live P2-1）：恢复是重放，遮蔽数**不会**随恢复减少，而展开行是按
      // 「待恢复轮」列的 —— 只看 26 却只有 3 行会被读成 23 条丢了。有 pending 时
      // 标题同时报「待恢复轮 + 仍遮蔽条数」，把两个口径分开。
      const pendingTurns = (markers || []).reduce(
        (n, mk) => n + (Array.isArray(mk.pendingTurns) ? mk.pendingTurns.length : 0),
        0,
      )
      const label =
        pendingTurns > 0
          ? t('dock.titlePending', { n: String(pendingTurns), m: String(shadowCount) })
          : shadowCount > 0
            ? t('dock.title', { n: String(shadowCount) })
            : t('dock.titleTurns', { n: String(markers.length) })

      // 0.8.0：行 = 待恢复"轮"（对齐 opencode 按轮步进）；无可重放轮的标记
      // 保留旧式整段行（空区间 → 停用 notice 路径）。restoring 键区分同标记多轮。
      const rowKey = row => (row.upTo != null ? row.seq + ':' + row.upTo : String(row.seq))
      const rowEl = row =>
        React.createElement(
          'div',
          { key: rowKey(row), className: 'mopsRdRow' },
          React.createElement('span', { className: 'mopsRdRowText', title: dockRowText(row) }, dockRowText(row)),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'mopsRdRestore',
              disabled: restoring != null || running || !!loadError,
              // 运行中/加载失败禁用时 title 必须说「为什么不能点」，而不是继续讲恢复语义（RD-1）。
              // 0.10.2 专家组评估结论：唯一「严重度=高」的真实缺口是 restore 为**重放**语义 ——
              // 消息带新 seq 落到会话末尾，**不会回到原位**（引擎 SurfaceOp 只有 append/replace，
              // 不存在解除遮蔽的原语）。用户点下去看到消息"搬家到底部"会以为出 bug，
              // 所以把语义写在按钮上，别让人靠猜。
              title: loadError ? loadError : running ? t('panel.running') : t('dock.restoreHint'),
              onClick: () => restoreRow(row),
            },
            restoring === rowKey(row) ? t('dock.restoring') : t('dock.restore'),
          ),
        )
      const dockRows = []
      for (const mk of markers || []) {
        // 0.14.0（dock 文案修复）：`mk.snippet` 是 **marker 自己**的正文 ——
        // 也就是「[消息回滚] 已回滚到 seq N…」这句拼接文案本身。
        // 用户看到「#3417 · [消息回滚] 已回滚到 seq 3410…」，点「恢复」后
        // 日志里又落一条遮蔽 marker 自己的空 replace（实测 5 次）。
        // 正确口径：这一行代表的是「被 marker 遮蔽的那段对话」，文案必须取自
        // range 区间里的真实内容；区间取不到才显示序号。
        const rng = mk.range && Number.isSafeInteger(mk.range.startSeq) ? mk.range : null
        // 预览文案必须描述「被遮蔽的那段」，不能是 marker 自己的 notice 文本。
        // 区间退化成单点且恰好是另一条 marker 时，这条 marker 是**冗余生成**的，
        // 直接标出来，别让用户以为它是一轮真实对话。
        const span = rng ? (rng.endSeq > rng.startSeq ? 'seq ' + rng.startSeq + '..' + rng.endSeq : '#' + rng.startSeq) : ''
        const rangeSnippet = span
        // 0.80.6：pendingTurns 来自网络响应，非法项（null/非对象/缺安全整数 upTo）
        // 会让渲染抛错或生成点了就失败的死行 —— 跳过它们，只渲染可恢复的轮。
        const pendingTurns = Array.isArray(mk.pendingTurns)
          ? mk.pendingTurns.filter(t => t && typeof t === 'object' && Number.isSafeInteger(t.upTo))
          : []
        if (pendingTurns.length > 0) {
          for (const t of pendingTurns) {
            const preview = String(t.preview == null ? '' : t.preview)
            dockRows.push({
              seq: mk.seq,
              upTo: t.upTo,
              preview,
              snippet: preview + (Number.isSafeInteger(t.count) && t.count > 1 ? ' (+' + (t.count - 1) + ')' : ''),
            })
          }
        } else if (rng) {
          dockRows.push({ seq: mk.seq, preview: rangeSnippet, snippet: rangeSnippet, rangeStart: rng.startSeq, rangeEnd: rng.endSeq })
        }
      }

      // 没有任何可恢复行（老版本/外部写入的、没有 range 的 marker）→ 整个贴条不渲染，
      // 否则用户点开的是一个空盒子。
      if (dockRows.length === 0) {
        if (!errorBanner) return null
        return React.createElement(
          'div',
          { className: 'mopsRd', role: 'region', 'aria-label': t('panel.loadFail'), ref: dockRef, tabIndex: -1 },
          errorBanner,
        )
      }
      // 折叠态预览 = 第一条待恢复轮的内容（不是 marker 自己的「[消息回滚] …seq N」notice）。
      const preview = dockPreviewOf(dockRows)

      // 装饰性 chevron：展开/收起由头部 button 负责（避免嵌套交互元素）
      const chevron = React.createElement(
        'span',
        { className: 'mopsRdChevron' },
        React.createElement(
          'svg',
          {
            width: 14,
            height: 14,
            viewBox: '0 0 16 16',
            fill: 'none',
            // 折叠态朝下（点它展开）、展开态朝上（点它收起）—— 旧实现是反的。
            style: { transform: open ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform .15s ease' },
          },
          React.createElement('path', {
            d: 'M4 6l4 4 4-4',
            stroke: 'currentColor',
            strokeWidth: 1.3,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          }),
        ),
      )

      return React.createElement(
        'div',
        { className: 'mopsRd', role: 'region', 'aria-label': label, ref: dockRef },
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'mopsRdHead',
            ref: headRef,
            // 头部自己就是展开/收起控件：键盘可达、有 aria-expanded/aria-controls；
            // chevron 只是装饰（aria-hidden），避免嵌套交互元素。
            'aria-expanded': open,
            // 列表只在展开时挂载：折叠态不得输出指向不存在节点的 aria-controls。
            'aria-controls': open ? LIST_ID : undefined,
            onClick: () => {
              if (open) {
                discardFocusIntentRef.current = null
                setConfirmDiscard(false)
              }
              setOpen(v => !v)
            },
          },
          React.createElement(
            'span',
            { className: 'mopsRdIcon' },
            React.createElement(
              'svg',
              { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none' },
              React.createElement('path', {
                d: 'M2.5 8a5.5 5.5 0 1 0 1.6-3.9',
                stroke: 'currentColor',
                strokeWidth: 1.2,
                strokeLinecap: 'round',
              }),
              React.createElement('path', {
                d: 'M2.2 2.8v3h3',
                stroke: 'currentColor',
                strokeWidth: 1.2,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              }),
            ),
          ),
          React.createElement('span', { className: 'mopsRdLabel' + (open ? ' mopsRdLabelCollapsed' : '') }, label),
          open ? null : React.createElement('span', { className: 'mopsRdPreview', title: preview }, preview),
          React.createElement('span', { className: 'mopsRdChevronWrap', 'aria-hidden': 'true' }, chevron),
        ),
        errorBanner,
        note
          ? React.createElement('div', { className: 'mopsRdNote', role: 'status' }, note)
          : null,
        open ? React.createElement('div', { id: LIST_ID, className: 'mopsRdList' }, dockRows.map(rowEl)) : null,
        open
          ? React.createElement(
              'div',
              { className: 'mopsRdFoot' },
              confirmDiscard
                ? React.createElement(
                    'div',
                    {
                      className: 'mopsRdConfirm',
                      role: 'alertdialog',
                      'aria-label': t('dock.discardYes'),
                      ref: confirmBoxRef,
                      onKeyDown: onConfirmKeyDown,
                    },
                    React.createElement('span', { className: 'mopsRdConfirmText' }, t('dock.discardConfirm', { n: String(shadowCount) })),
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        className: 'mopsRdDanger',
                        ref: discardDangerRef,
                        disabled: restoring != null || running || !!loadError,
                        onClick: discardAll,
                      },
                      restoring === 'discard' ? t('dock.discarding') : t('dock.discardYes'),
                    ),
                    React.createElement(
                      'button',
                      { type: 'button', className: 'mopsRdCancel', ref: discardCancelRef, onClick: cancelDiscard },
                      t('dock.discardCancel'),
                    ),
                  )
                : React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'mopsRdDiscardLink',
                      ref: discardLinkRef,
                      disabled: restoring != null || running || !!loadError,
                      title: loadError ? loadError : t('dock.discardHint'),
                      onClick: () => {
                        if (restoring != null || running || loadError) return
                        discardFocusIntentRef.current = null
                        setConfirmDiscard(true)
                      },
                    },
                    t('dock.discardLink'),
                  ),
            )
          : null,
      )
    }

    // ══ 80-inject · DOM 注入：用户消息动作行 / 可见性 / 扫描 ══

    // --- 侧栏行菜单注入（DOM 级，同 session-delete 模式） ------------------------

    function findOpenSessionRow() {
      var rows = document.querySelectorAll('[class*=sessionRow]')
      for (var i = 0; i < rows.length; i++) {
        if (String(rows[i].className || '').indexOf('menuOpen') >= 0) return rows[i]
      }
      return null
    }

    // --- 0.7.0 用户消息「回滚」按钮（DOM 注入，挂在官方动作行内）-------------------
    // 官方用户消息的动作行 = .xzv4MW_actions（含 Copy，height28，位于消息下方 16px），
    // 可见性由宿主 [data-actions-reveal] 控制。把按钮 append 进该行、与 Copy 同级同层，
    // 可见性天然继承宿主动作行（不再自己玩 hover）。0.6.0 的 absolute 覆盖教训见 README「历史事故记录」#2。
    //
    // 0.80.6：0.3.0-rc.3 / 0.4.0 宿主在官方动作行 Copy 与 Branch 之间提供了
    // `conversation.chat.user-actions` 槽（owner 传 durable { messageId }）。
    // 槽可用时按钮由 React 随官方栏同步渲染，不再依赖 200ms 后的 DOM 扫描；
    // 旧宿主（无该槽声明，inject 不回调）与 steering 行继续走下面的 DOM 注入 fallback。
    const USER_ACTIONS_SLOT = 'conversation.chat.user-actions'
    const USER_ACTIONS_SLOT_ID = 'message-ops-user-actions'
    var __mopsUserActionsSlotAvailable = false
    var __mopsSlotRunRevert = null
    var __mopsSlotRunEdit = null
    var __mopsRequestScan = null
    // 0.80.7：槽按钮共享受限状态（partial 只读尾窗 / 行表加载失败）。槽组件与注入器
    // 不在同一个函数作用域，用最小订阅表在状态切换时触发槽重渲染（返回空）；
    // 同时 removeUserActions 不再直接摘除 React 槽按钮，只摘插件自建 DOM 按钮。
    var __mopsSlotBlocked = false
    var __mopsSlotBlockedListeners = new Set()
    var setSlotBlocked = value => {
      const next = value === true
      if (__mopsSlotBlocked === next) return
      __mopsSlotBlocked = next
      for (const fn of Array.from(__mopsSlotBlockedListeners)) {
        try {
          fn()
        } catch {
          /* 单个订阅方失败不影响其它槽实例 */
        }
      }
    }
    function useSlotBlocked() {
      const [, setRev] = useState(0)
      useEffect(() => {
        const fn = () => setRev(v => v + 1)
        __mopsSlotBlockedListeners.add(fn)
        return () => {
          __mopsSlotBlockedListeners.delete(fn)
        }
      }, [])
      return __mopsSlotBlocked
    }

    /**
     * 官方 `conversation.chat.user-actions` 条目：与 Copy / Branch 同排渲染
     * 回撤（左）与铅笔（右）。点击仍走注入器闭包里的 `runUserRevert` /
     * `runUserEdit`（同一套配对、busy、就地编辑链路），不另造第二条路径。
     */
    function UserActionsSlot(props) {
      const messageId = props && props.messageId
      const t = (props && props.t) || __t
      useLocaleRevision()
      const slotBlocked = useSlotBlocked()
      useEffect(() => {
        if (typeof __mopsRequestScan === 'function') __mopsRequestScan()
      }, [messageId, props && props.sessionId])
      if (messageId === undefined || messageId === null || messageId === '') return null
      // 0.80.7：partial 只读尾窗或行表加载失败时，槽不渲染可点的死按钮。
      if (slotBlocked) return null
      const click = (kind, e) => {
        if (e && typeof e.preventDefault === 'function') e.preventDefault()
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
        const btn = e && e.currentTarget
        if (!btn || btn.disabled) return
        const block = typeof btn.closest === 'function' ? btn.closest('[data-chat-node-key]') : null
        if (!block) return
        const sid = props && props.sessionId
        if (kind === 'revert') {
          if (typeof __mopsSlotRunRevert === 'function') __mopsSlotRunRevert(btn, block, sid)
        } else if (typeof __mopsSlotRunEdit === 'function') {
          __mopsSlotRunEdit(btn, block, sid)
        }
      }
      const revertSvg =
        '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" stroke="currentColor" stroke-width="1.2"/><path d="M2.2 2.8v3h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      const editSvg =
        '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="none"><path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M11.9 1.4a1.6 1.6 0 0 1 2.3 0l.4.4a1.6 1.6 0 0 1 0 2.3l-1 1-2.7-2.7 1-1ZM9.8 3.5l2.7 2.7-6.9 6.9a1 1 0 0 1-.4.2l-2.6.7a.5.5 0 0 1-.6-.6l.7-2.6a1 1 0 0 1 .2-.4l6.9-6.9Z"/></svg>'
      return React.createElement(
        React.Fragment,
        null,
        React.createElement('button', {
          type: 'button',
          className: 'mopsUserRevert',
          'data-mops-slot': '1',
          'data-mops-first': '1',
          title: t('slot.revertPrivacyHint'),
          'aria-label': t('slot.revert'),
          onClick: e => click('revert', e),
          dangerouslySetInnerHTML: { __html: revertSvg },
        }),
        React.createElement('button', {
          type: 'button',
          className: 'mopsUserEdit',
          'data-mops-slot': '1',
          title: t('slot.editHint'),
          'aria-label': t('slot.edit'),
          onClick: e => click('edit', e),
          dangerouslySetInnerHTML: { __html: editSvg },
        }),
      )
    }

    function installUserRevertInjector() {
      // 0.48.2（HMR 回归）：安装标记按**模块实例**判重，不再是布尔。
      // 同模块重复 apply（profile 重复 insert / 测试重复调用）→ 直接复用；
      // 新模块（HMR 重新求值）→ 先 dispose 旧实例的监听器/观察器/定时器再装新的。
      // 旧写法只置 true：HMR 后新模块的注入器根本不装（`__refreshSurface` 恒 null，
      // 写后不刷新），旧闭包却继续用旧模块的 `__currentSessionId` 打标 —— 切会话后
      // 整页按钮变「定位不到 seq」。
      const prevInstall = window.__MOPS_USER_REVERT_INSTALLED
      if (prevInstall && prevInstall.token === MODULE_TOKEN) return prevInstall
      if (prevInstall && typeof prevInstall.dispose === 'function') {
        try {
          prevInstall.dispose()
        } catch {
          /* 旧实例清理失败不阻断新实例安装 */
        }
      }
      var disposed = false
      var disposers = []
      var install = {
        token: MODULE_TOKEN,
        dispose: () => {
          if (disposed) return
          disposed = true
          for (const fn of disposers.splice(0)) {
            try {
              fn()
            } catch {
              /* 单个清理失败不影响其余 */
            }
          }
          try {
            if (window.__MOPS_USER_REVERT_INSTALLED === install) delete window.__MOPS_USER_REVERT_INSTALLED
          } catch {
            /* 清理标记失败不影响已释放的资源 */
          }
        },
      }
      window.__MOPS_USER_REVERT_INSTALLED = install
      var rowsCache = { sid: null, rows: null, at: 0, running: false }
      // 0.80.7：当前会话「无任何可用行表」的加载失败标记（仅用于槽按钮显隐）。
      // 已有同一会话旧行表时继续沿用旧数据，不把按钮当死按钮隐藏。
      var rowsFailureSid = null
      var refreshSlotBlocked = () => {
        const sid = __currentSessionId
        if (!sid) {
          setSlotBlocked(false)
          return
        }
        const bare = bareSessionId(sid)
        const sameCache = rowsCache && rowsCache.sid && bareSessionId(rowsCache.sid) === bare
        const blocked = (sameCache && rowsCache.partial === true) || rowsFailureSid === bare
        setSlotBlocked(blocked)
      }
      // 0.73.0：索引快照的代数。只有**新响应**落地才递增，纯缓存复用沿用旧值；
      // `ensureAssign` 的签名包含它，保证「新索引到了」一定重跑一次配对。
      var surfaceIdxRev = 0
      // 0.80.2：stage 摘要指纹（缓存命中路径据此发现 stage/cancel 变化并重新叠加）。
      var stageKeyOf = st => (st ? String(st.kind || '') + '|' + String(st.seq) + '|' + (st.upToSeq == null ? '' : String(st.upToSeq)) : '')
      // 0.73.0：缺锚点强制刷新的节流（同一会话 500ms 内只绕一次读合并）。
      var missingForce = { sid: null, at: 0 }
      var peekRowsCache = () => rowsCache
      __peekRowsCache = peekRowsCache

      /**
       * 用一份**完整行表**重建注入器缓存（`rowsCache`）并返回 node-key 索引。
       *
       * 0.59.0：数据来源是 00-core 的全量视图缓存（零请求复用）或
       * `loadPanelMessages(sid,'full')`（有游标时带 `since`，服务端前缀变化才
       * 退全量）。必须是 **full** 视图行：`buildIndex` 依赖 `type/turn/step`
       * （回合 chrome 与 assistant/tool 行的 node-key 映射），compact 不投影它们。
       * @param {string} sid 会话 id（两种拼写都接受）
       * @param {{rows:Array, turnEndSeq?:object|null, running?:boolean, partial?:boolean,
       *   partialReason?:string|null, partialFromSeq?:number|null, rev?:number}} entry
       *   行表与响应元数据；`rev` 缺省沿用当前会话的旧代数（纯缓存复用）。
       * @returns {object} 重建后的 node-key 索引
       */
      var adoptSurfaceRows = (sid, entry) => {
        // 0.66.2（缓存命中）：stage 由客户端本地叠加（服务端只给摘要），
        // 这样 `since` 增量不必因为「有人点了回撤」而全部降级成全量。
        const allRows = applyStageToRows(Array.isArray(entry && entry.rows) ? entry.rows : [], entry && entry.stage)
        const sideSid = bareSessionId(sid)
        const rev = Number.isSafeInteger(entry && entry.rev)
          ? entry.rev
          : rowsCache.sid === sideSid && Number.isSafeInteger(rowsCache.rev)
            ? rowsCache.rev
            : 0
        const idx = buildIndex({ messages: allRows, turnEndSeq: (entry && entry.turnEndSeq) || null })
        // `rowsCache.rows` 的读者（/undo、就地编辑、行内按钮）要的是**用户消息行表**
        // （`revertRowsOf` 的 `{seq, sourceKind, fullText…}` 投影），不是全部消息行 ——
        // 全量视图行表只用于重建 node-key 索引；两个口径分清楚，别拿 allRows 直接顶替。
        const rows = revertRowsOf({ messages: allRows })
        // 0.80.2：行缓存还要保留遮蔽归属（edit / own），否则编辑/回滚写成功后的
        // 本地缓存行会丢掉 `editShadowed` / `ownShadowed`，被面板按旧 payload 规则
        // 误归为「已回滚」或「宿主压缩」。旧 payload 没有这两个字段时保持缺省（不写
        // false），`shadowKindOf` 才能继续按 revert 兼容回退。
        {
          const attrBySeq = new Map()
          for (const m of allRows) {
            if (m && Number.isSafeInteger(m.seq)) attrBySeq.set(m.seq, m)
          }
          for (const r of rows) {
            const m = attrBySeq.get(r.seq)
            if (!m) continue
            if (typeof m.editShadowed === 'boolean') r.editShadowed = m.editShadowed
            if (typeof m.ownShadowed === 'boolean') r.ownShadowed = m.ownShadowed
          }
        }
        // 合成 turn 的宿主过程行（「Completed in 1s」）藏行规则与取数同源。
        syncSyntheticTurnStyle(allRows, sideSid)
        // 0.52.0/0.55.0：只有「只读尾窗」才是真 partial（写会被 413 拒绝）。
        const partial = !!(entry && entry.partial === true && entry.partialReason === 'log-too-large')
        rowsCache = {
          sid: sideSid,
          rows: rows,
          idx: idx,
          at: Date.now(),
          rev: rev,
          stageKey: stageKeyOf(entry && entry.stage),
          running: !!(entry && entry.running === true),
          partial: partial,
          partialFromSeq: entry && Number.isSafeInteger(entry.partialFromSeq) ? entry.partialFromSeq : null,
        }
        if (rowsFailureSid === sideSid) rowsFailureSid = null
        if (partial) {
          try {
            removeUserActions(document)
          } catch {
            /* never crash the UI */
          }
        }
        refreshSlotBlocked()
        return idx
      }

      /**
       * @param {string} sidIn 会话 id（两种拼写都接受）
       * @param {{force?:boolean}} [opts] 点击路径传 `force` —— 绕过 500ms 缺锚点节流，
       *   保证一次点击必定拿到（或至少发起）一次真实增量请求。
       */
      var fetchRows = (sidIn, opts) => {
        // 0.9.7：统一按**裸 uuid** 作缓存键。调用方有的传 `session-xxx`（scan /
        // /undo 的 rawSid）有的传裸 uuid（/redo 的 bareSessionId）—— 混用会让
        // rowsCache.sid 在两个键之间来回横跳，每次都是缓存未命中（白白多发 GET）。
        const sid = bareSessionId(sidIn)
        const sameSession = rowsCache.sid === sid && Array.isArray(rowsCache.rows)
        const cached = peekPanelMessages(sid, 'full')
        // 0.52.0/0.55.0：只读尾窗（partial）没有可写目标，取数路径保持原样，
        // 也不拿「缺 seq」去触发刷新（尾窗本来就不覆盖全部消息）。
        if (sameSession && rowsCache.partial) return Promise.resolve(rowsCache)
        // 0.80.2：panel 读缓存的 stage 变了（本地 stage/cancel 等）→ 不能复用旧
        // rowsCache（它还是叠加前的可见性/按钮状态），必须重新 adopt。
        const stageChanged = !!(cached && stageKeyOf(cached.stage) !== (rowsCache.stageKey || ''))
        // 0.73.0：8s 缓存只在**当前渲染块都能在索引里找到**时才复用。普通发送不会
        // 推进 __surfaceChangeAt，旧实现因此把「发送前的行表」当成终局复用到用户
        // 手动回撤/写盘/刷新之前 —— 新消息永远 unmatched（按钮暗、点了报定位不到）。
        // 点击路径（force）必须穿透 8s 缓存：running 状态是写前判断的一部分，
        // 旧快照里的 running=true 会把「回合已结束、可以回撤」误报成运行中。
        if (
          !(opts && opts.force) &&
          sameSession &&
          !stageChanged &&
          Date.now() - rowsCache.at < 8000 &&
          !anchorsMissingFromIndex(rowsCache.idx)
        ) {
          return Promise.resolve(rowsCache)
        }
        // 0.59.0：取数走 00-core 的**全量视图**增量缓存（贴条/注入器刷新同源）。
        // 命中游标时只回 `seq > since` 的增量行（前缀变化才 full:true），
        // 不再每次扫描都整表重拉；`cursor:null`（只读尾窗）自动退回全量。
        // 行表判据单点仍由 adoptSurfaceRows → buildIndex/revertRowsOf 同口径处理。
        let forcedNow = false
        if (cached && cached.at >= __surfaceChangeAt) {
          // 0.80.2：缓存条目现在自带 stage 摘要（loadPanelMessages 保存 / stage 变化
          // 由 setPanelMessagesStage 更新），缓存命中路径按它重新叠加 staged 行。
          adoptSurfaceRows(sid, {
            ...cached,
            stage: (cached && cached.stage) || null,
            rev: sameSession ? rowsCache.rev : 0,
          })
          if (!(opts && opts.force) && (rowsCache.partial || !anchorsMissingFromIndex(rowsCache.idx))) {
            return Promise.resolve(rowsCache)
          }
          // 缺锚点：这份快照不能当终局。绕过 1s 读合并（否则同 URL 的已结算响应
          // 会原样返回旧行），继续走 since 增量；hover 抖动时按 500ms 节流收敛。
          const now = Date.now()
          const mayForce = !!(opts && opts.force) || missingForce.sid !== sid || now - missingForce.at >= 500
          // 节流命中：不拿已结算的读合并响应冒充新数据，直接交回旧行表
          // （按钮保持亮态，下一次 scan / 点击会再试）。
          if (!mayForce) return Promise.resolve(rowsCache)
          missingForce = { sid: sid, at: now }
          invalidateMessagesMemo()
          forcedNow = true
        }
        // force 且没有全量快照可 adopt：仍要绕过 1s 读合并，否则 running 可能是旧值。
        if (opts && opts.force && !forcedNow) {
          invalidateMessagesMemo()
          forcedNow = true
        }
        return loadPanelMessages(sid, 'full')
          .then(result => {
            // 0.80.16：请求在途期间被取代/删除/切会话/写代际作废时，loadPanelMessages
            // 返回 stale:true；不得把旧行表 adopt 进来覆盖当前视图。
            if (result && result.stale === true) return rowsCache
            const { data, rows } = result
            adoptSurfaceRows(sid, {
              rows,
              stage: data && data.stage,
              turnEndSeq: data && data.turnEndSeq,
              running: data && data.running,
              partial: data && data.partial,
              partialReason: data && data.partialReason,
              partialFromSeq: data && data.partialFromSeq,
              rev: ++surfaceIdxRev,
            })
            return rowsCache
          })
          .catch(() => {
            if (rowsCache.sid === sid) return rowsCache
            rowsFailureSid = bareSessionId(sid)
            refreshSlotBlocked()
            return null
          })
      }

      // ═══ 0.9.1 宿主 node-key ↔ 日志 seq 的精确映射 ═══════════════════════════
      // dsh transcript 刻意不折叠（surface.d.ts:51-63 "replacement copies stay
      // model-only"），回滚只能在渲染层按 `data-chat-node-key` 精确查表（零启发式）。
      // 背景长文与「40 字符前缀匹配」事故见 README「0.9.1 / 0.9.2 · 回滚「真的生效了」」。
      var parseNodeKey = k => {
        var m = /^(\d+):/.exec(k || '')
        if (!m) return null
        var digits = m[1].length
        var kindLen = Number(m[1])
        var start = digits + 1
        if (!Number.isSafeInteger(kindLen) || kindLen <= 0 || k.length < start + kindLen) return null
        return { kind: k.slice(start, start + kindLen), id: k.slice(start + kindLen) }
      }

      /**
       * 从 /api/message-ops/messages 的响应构建全部查表。
       * 两条铁律：① 索引只认唯一 id；② 缺数据一律返回 undefined（调用方保持可见）。
       */
      var buildIndex = payload => {
        var list = (payload && payload.messages) || []
        // 0.9.1：回合页脚/过程条不是消息，用 turn/end 的 seq 定位（边界常落在 turn 内部，
        // 用 turn/start 会漏判该回合的页脚）
        var turnEnd = (payload && payload.turnEndSeq) || null
        var byMessageId = new Map()
        var byTurnStep = new Map()
        var byCallId = new Map()
        var byTurn = new Map()
        var shadowed = new Set() // 落在 replace 区间内 = 已被回滚（transcript 藏行判据）
        var visibleTurns = new Set() // 含至少一条**未被遮蔽**消息的 turn 号（回合 chrome）
        for (var i = 0; i < list.length; i++) {
          var m = list[i]
          if (!m || typeof m.seq !== 'number') continue
          if (m.id != null) {
            var k = String(m.id)
            // restore 是「重放」语义 → 原件与副本可能同 id 并存。
            // ⚠️ 0.26.0（审计 §4.1）：这里**只保留最新 seq 一个值**。
            // 0.9.1 曾额外维护 `dupByMessageId`（收集同 id 的全部 seq）+ `seqOfNodeKey`
            // 返回 `hit.all`，声称供「隐藏判据取任一 seq 越过 fence」用 —— 但 0.9.1 的
            // `fences` 判据早已换成 `idx.shadowed`（见 applySurfaceVisibility），
            // 生产里**没有任何读取方会读 `hit.all`**（grep `hit.all` = 0）。
            // 测试（test/surface-visibility.test.js）当时测的是它自己手抄的副本，
            // 于是「生产 0 读者 / 测试绿」= 假绿灯。0.26.0 删掉：索引只留被消费的字段。
            byMessageId.set(k, m.seq) // 最新（当前 surface 上的那条）
          }
          if (m.type === 'assistant/message' && m.turn != null && m.step != null) {
            byTurnStep.set(m.turn + ':' + m.step, m.seq)
          }
          if (m.type === 'tool/call' && m.id != null) byCallId.set(String(m.id), m.seq)
          if (m.turn != null && !byTurn.has(String(m.turn))) byTurn.set(String(m.turn), m.seq)
          // 0.9.6：藏行判据用 shadowed（replace 区间），**不用** m.visible（模型 surface）。
          // visible 在 live 路径下对 tool/call 恒 false → 拿它当判据会把整页工具行全藏，
          // 故这里连集合都不建（判据样本见 test/surface-visibility.test.js）。
          if (m.shadowed === true) shadowed.add(m.seq)
          // system/message 是系统提示（含 turn 号但从不出现在 transcript），
          // 不能拿它作为「本轮还有可见消息」的证据，否则整轮回撤后
          // turn-process / turn-error chrome 会残留。
          else if (m.turn != null && m.type !== 'system/message') visibleTurns.add(String(m.turn))
        }
        // turnEnd 优先：它对「该 turn 内一条消息都没有」的情况仍然有效
        if (turnEnd) for (const k in turnEnd) if (Object.prototype.hasOwnProperty.call(turnEnd, k)) byTurn.set(k, turnEnd[k])
        // ⚠️ 返回形状 = **被消费的字段全集**（多一个字段 = 多一份要维护却没人读的状态）：
        //   byMessageId / byTurnStep / byCallId / byTurn → seqOfNodeKey 查表
        //   shadowed                                    → applySurfaceVisibility 藏行判据
        //   visibleTurns                                → 回合 chrome 的藏行判据
        //   total                                       → ensureAssign 的 dataSig（变化重算）
        return { byMessageId, byTurnStep, byCallId, byTurn, shadowed, visibleTurns, total: list.length }
      }

      /** node-key → `{ kind, seq[, turn] }`（**只返回查到的 seq**；同 id 只留最新，见 buildIndex）。 */
      var seqOfNodeKey = (key, idx) => {
        var parsed = parseNodeKey(key)
        if (!parsed || !idx) return null
        var id = parsed.id
        switch (parsed.kind) {
          case 'input-message': // user / steering / turn-trigger
          case 'developer-message':
          case 'trajectory-note': {
            const hit = idx.byMessageId.get(id)
            return hit === undefined ? null : { kind: parsed.kind, seq: hit }
          }
          case 'assistant-step': {
            const hit = idx.byTurnStep.get(id)
            return hit === undefined ? null : { kind: parsed.kind, seq: hit }
          }
          case 'tool-call': {
            const hit = idx.byCallId.get(id)
            return hit === undefined ? null : { kind: parsed.kind, seq: hit }
          }
          case 'turn-tail':
          case 'turn-process':
          case 'turn-error':
          case 'turn-max-tokens':
          case 'model-retry': {
            const hit = idx.byTurn.get(id)
            // 这类是**回合 chrome**，id 就是 turn 号 —— 判据要按「这个 turn 还有
            // 没有可见消息」而不是按 seq，因为 turn/end 本身多半不在 surface 上。
            return hit === undefined ? null : { kind: parsed.kind, seq: hit, turn: id }
          }
          default:
            return null // compaction / command / workflow-run 等不参与
        }
      }

      /**
       * 把 transcript 行按模型 surface 可见性打上 hidden。
       * 用 `hidden="until-found"`（与宿主 useSearchableHidden 同款）：Ctrl+F 仍能搜到，
       * 且宿主的分页锚点选择器 `[data-chat-paging-anchor]:not(:empty):not([hidden])`
       * 会自动跳过这些行，滚动恢复不受影响。
       *
       * ⚠️ `seq == null` ⇒ **移除 hidden**（保持可见）。把「查不到」当成「被遮蔽」
       *   是唯一会误藏用户内容的路径。
       */
      var applySurfaceVisibility = (root, idx) => {
        if (!idx) return { hidden: 0, unresolved: 0, shown: 0 }
        // 0.9.7（P2-1）：root 既可传 document/元素（调用方自查），也可直接传
        // 已经查好的行集合 —— ensureAssign 每次都要算 rows.length 当签名，
        // 传集合避免同一次扫描里 querySelectorAll 跑两遍。
        var rows =
          root && typeof root.querySelectorAll === 'function'
            ? root.querySelectorAll('[data-chat-node-key]')
            : root || document.querySelectorAll('[data-chat-node-key]')
        var hidden = 0,
          unresolved = 0,
          shown = 0
        for (var i = 0; i < rows.length; i++) {
          var row = rows[i]
          // 0.9.6 藏行判据 = **replace 区间（shadowed）**；revertFences→visible→shadowed
          // 演进史（含 4792/4793 全藏事故）见 README「历史事故记录」#4。
          var hit = seqOfNodeKey(row.getAttribute('data-chat-node-key'), idx)
          // 0.9.7（P2-1）幂等跳写：判据与执行时机**一字未改**，只在
          // 「目标状态 ≠ 当前状态」时才碰属性 —— 省掉全表几百次无效写。
          if (hit === null) {
            unresolved++
            if (row.hasAttribute('hidden')) row.removeAttribute('hidden')
            continue
          }
          var shouldHide
          if (hit.turn !== undefined) {
            // 回合 chrome：本 turn 还有未被遮蔽的消息就露出
            shouldHide = !idx.visibleTurns.has(String(hit.turn))
          } else {
            // 消息/工具类：**是否落在 replace 区间内**（= 被回滚掉了）。
            // ⚠️ 不能用 visible（模型 surface）——live 路径下 tool/call 恒不在 surface，
            //    会把整页工具行全藏（实测 157 行藏 152 行）。
            shouldHide = idx.shadowed.has(hit.seq)
          }
          if (shouldHide) {
            hidden++
            if (row.getAttribute('hidden') !== 'until-found') row.setAttribute('hidden', 'until-found')
          } else {
            shown++
            if (row.hasAttribute('hidden')) row.removeAttribute('hidden')
          }
        }
        // 过程分组（data-step-process）没有 data-chat-node-key：例如
        // 「已注入上下文」组。它挂在 data-chat-flow-key 的 input-message 上，
        // 该输入消息被回撤时整组必须隐藏，否则失败回合的状态行没了、注入上下文还在。
        if (typeof document !== 'undefined') {
          var processRows = document.querySelectorAll('[data-step-process="true"]')
          for (var p = 0; p < processRows.length; p++) {
            var processRow = processRows[p]
            if (processRow.hasAttribute('data-chat-node-key')) continue
            var flowKey = processRow.getAttribute('data-chat-flow-key')
            var shouldHideGroup = false
            if (typeof flowKey === 'string' && flowKey !== '') {
              try {
                var parts = JSON.parse(flowKey)
                if (Array.isArray(parts)) {
                  for (var q = 0; q < parts.length; q++) {
                    if (typeof parts[q] !== 'string') continue
                    var partHit = seqOfNodeKey(parts[q], idx)
                    if (partHit !== null && idx.shadowed.has(partHit.seq)) {
                      shouldHideGroup = true
                      break
                    }
                  }
                }
              } catch {
                // Non-JSON flow key: leave the group visible rather than guess.
              }
            }
            if (shouldHideGroup) {
              hidden++
              if (processRow.getAttribute('hidden') !== 'until-found') processRow.setAttribute('hidden', 'until-found')
            } else {
              shown++
              if (processRow.hasAttribute('hidden')) processRow.removeAttribute('hidden')
            }
          }
        }
        return { hidden, unresolved, shown }
      }

      /**
       * 0.79.0：pending steering 气泡（`data-pending-steering="true"`）不是已落盘的用户消息：
       * 它没有 `data-chat-node-key` / seq，只能走官方 `session/updateQueue` 撤回。
       * 本地回显（`data-submission-echo`）同样没有 seq，且 Host 尚未接收入队：
       * 两种都不是用户消息锚点，不得注入回滚/编辑按钮。
       */
      var isPendingSteeringRow = el => {
        if (!el || typeof el.closest !== 'function') return false
        return !!el.closest('[data-pending-steering]')
      }
      /** 本地提交回显（`data-submission-echo`）同样不是 durable 用户消息。 */
      var isSubmissionEchoRow = el => {
        if (!el || typeof el.closest !== 'function') return false
        return !!el.closest('[data-submission-echo]')
      }
      var isNonDurableUserRow = el => isPendingSteeringRow(el) || isSubmissionEchoRow(el)
      /**
       * 动作行 → **块级**用户消息锚点（0.48.2）。
       *
       * 宿主把用户发言渲染成 `data-chat-flow-kind="user"`（正常发送）或
       * `"steering"`（运行中插话；宿主 CSS 里与 user 同组排版）的 flowItem，
       * 动作行在 flowItem **内部**的 `*_userRow` 里。块级锚点必须是**带
       * `data-chat-node-key` 的那一层**：打标（`data-mops-seq`）与藏行都按 node-key
       * 查表，停在中间的 `*_userRow` 上会拿到一个查不到 seq 的元素 ——
       * 旧实现正是这样：steering 消息的按钮恒 disabled（「定位不到 seq」）。
       *
       * 非用户类 flow（`question-reply` / `turn-tail` / 过程行 / 工具行）一律返回
       * null：不给内部节点挂用户动作（社区 PR #5 的判据；question-reply 的
       * sourceKind 是 `user-question-reply`，本来就不是「我发的消息」）。
       *
       * 整棵子树都没有 node-key 的极老宿主：退回类名后缀（保持 0.9.0 语义），
       * 且 `*_userRow` 用**整段 token** 形状校验（`HOST_CLS.userRowShape`），
       * 不用裸子串误命中 `foo_userRowBar`。
       */
      var userAnchorOf = row => {
        if (!row || typeof row.closest !== 'function') return null
        if (isNonDurableUserRow(row)) return null
        const keyed = row.closest('[data-chat-node-key]')
        if (keyed) {
          const flow = keyed.getAttribute('data-chat-flow-kind')
          if (flow === 'user' || flow === 'steering') return keyed
          // 没有 flow 属性的老宿主：按**命中行**的类名后缀认用户行
          // （`*_userRow` 用整段 token 形状校验，`_userStack`/`_bubble` 只作旧类名兜底）。
          if (flow == null) {
            const hit = row.closest('[class*="_userRow"], [class*="_userStack"], [class*="_bubble"]')
            const looksUser =
              !!hit && (isHostUserRow(hit) || /_userStack|_bubble/.test(String(hit.className || '')))
            if (looksUser) return keyed
          }
          return null
        }
        const rowEl = row.closest('[class*="_userRow"]')
        if (rowEl) {
          // 精确 hash 快路径 + 形状兜底（与 actionsRowsIn 的「精确优先」同一口径）。
          const tokens = String(rowEl.className || '').split(/\s+/)
          if (tokens.includes(HOST_CLS.userRow) || isHostUserRow(rowEl)) return rowEl
        }
        return row.closest('[class*="_userStack"], [class*="_bubble"]')
      }
      // 用户消息锚点：一条消息一个块，从官方动作行反查最近的 keyed flowItem。
      var userAnchors = () => {
        const out = []
        const seen = new Set()
        const add = el => {
          if (el && !seen.has(el)) {
            seen.add(el)
            out.push(el)
          }
        }
        for (const r of actionsRowsIn(document)) {
          const anchor = userAnchorOf(r)
          if (anchor) add(anchor)
        }
        // 回退：属性锚点（宿主没渲染动作行时也能挂上）
        for (const k of document.querySelectorAll('[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"]')) {
          if (isNonDurableUserRow(k)) continue
          add(k.getAttribute('data-chat-node-key') ? k : k.closest('[data-chat-node-key]') || k)
        }
        return out
      }
      /**
       * 0.73.0：当前渲染的用户块里，有没有 node-key 的 id 不在索引里。
       *
       * 只看 `input-message` 锚点（回撤/编辑按钮的目标）；hidden 行（已被 replace
       * 遮蔽）不参与 —— 它们不是可写目标，拿它们触发刷新只会变成无休止请求。
       * @param {object} idx adoptSurfaceRows 返回的 node-key 索引
       * @returns {boolean} 有块缺 seq 映射
       */
      var anchorsMissingFromIndex = idx => {
        if (!idx || !idx.byMessageId) return true
        for (const b of userAnchors()) {
          if (b.hasAttribute && b.hasAttribute('hidden')) continue
          const parsed = parseNodeKey(b.getAttribute('data-chat-node-key'))
          if (!parsed || parsed.kind !== 'input-message') continue
          if (!idx.byMessageId.has(parsed.id)) return true
        }
        return false
      }
      // 0.9.0：把配对结果反映到按钮可用性上。
      // 0.73.0：配不上（data-mops-unmatched）不再禁用/置灰 —— 点击路径会先补配对；
      // 只有 busy（写请求在途）才禁用，避免重复提交。
      var syncEnabled = (block, btn) => {
        if (!btn) return
        // 0.80.2：已被遮蔽/隐藏（含 staged 行）的块上按钮不可用；缓存命中时
        // applySurfaceVisibility 打完 hidden 后由 ensureAssign 同步到这里。
        if (block && typeof block.hasAttribute === 'function' && block.hasAttribute('hidden')) {
          btn.disabled = true
          return
        }
        // 0.18.0/0.20.0：两种按钮各有自己的提示文案（编辑按钮不能写 revert 的 hint）
        // 0.21.0：回滚按钮统一用「带隐私提示」的 title —— syncEnabled 会在
        // 注入后重设 title，若这里仍用 slot.revert 会覆盖掉 ensureBtn 里的隐私提示。
        const isEdit = btn.classList.contains('mopsUserEdit')
        const hintKey = isEdit ? 'slot.editHint' : 'slot.revertPrivacyHint'
        const ok = block.getAttribute('data-mops-seq')
        if (ok) {
          // 🔴 0.26.0 红线：**铅笔任何时候都可点**。
          //
          // 打开编辑框是纯读，不需要 idle；真正会被服务端 409 拦住的是
          // 「保存并发送」，那一层已经由编辑框里的发送按钮 aria-disabled + edit.running 拦住。
          // 所以这里绝不允许出于「会话运行中」把入口 disabled —— 那正是用户投诉
          // 「运行时铅笔根本无法点击」的形态。
          //
          // 0.24~0.25 里这条路径本来就只改 title/attr、没动 disabled（已用真实浏览器
          // 138 点采样 + 原生鼠标点击验证过：运行中 disabled=false、可点开）。
          // 保留 running 字样是**告知**，不是禁用；视觉上只做轻微淡化，不再用
          // 0.5 那样容易被读成「禁用」的透明度。
          // F6：点击后到写请求收敛前，按钮处于 busy —— scan 每帧都会跑，
          // 这里若无条件 disabled=false，同一次意图会被重复点出第二次 POST。
          if (btn.getAttribute('data-mops-busy') === '1') {
            btn.disabled = true
            return
          }
          btn.disabled = false
          // F11：running 只在缓存属于当前会话时可信（切会话的 200ms 窗口内
          // 旧会话的 running 会把新会话的按钮/编辑器说成「运行中」）。
          const cacheSid = rowsCache.sid
          const sameSession = !cacheSid || !__currentSessionId || bareSessionId(cacheSid) === bareSessionId(__currentSessionId)
          const running = sameSession && rowsCache.running === true
          if (isEdit) {
            btn.title = running ? __t('edit.running') : __t(hintKey)
            // running 是「可点但发送要等」的信号：写进 aria 与 data-*，样式只做
            // 非常轻的提示（0.82 仍清晰可辨，不像 disabled 的 0.4/0.5）
            if (running) {
              btn.setAttribute('data-mops-running', '1')
              btn.setAttribute('aria-label', __t('edit.running'))
            } else {
              btn.removeAttribute('data-mops-running')
              btn.setAttribute('aria-label', __t('slot.edit'))
            }
          } else {
            // 0.73.0：运行中把原因写在 title/aria（不置灰）—— 服务端写路径必 409，
            // 但入口仍可点，点击后本地提示先停止。
            btn.title = running ? __t('slot.revertRunning') : __t(hintKey)
            if (running) {
              btn.setAttribute('data-mops-running', '1')
              btn.setAttribute('aria-label', __t('slot.revertRunning'))
            } else {
              btn.removeAttribute('data-mops-running')
              btn.setAttribute('aria-label', __t('slot.revert'))
            }
          }
          btn.removeAttribute('data-mops-unmatched')
        } else {
          // 0.73.0：未配到 seq 不再禁用/置灰。按钮保持亮态可点 —— 点击路径会先
          // ensureAssign，fetchRows 见到「当前块缺 seq」就强制增量刷新再取 seq；
          // 配不上才由点击路径给出本地化提示。只有 busy 时刻禁用（防重复提交）。
          btn.disabled = btn.getAttribute('data-mops-busy') === '1'
          btn.title = __t(hintKey)
          btn.removeAttribute('data-mops-running')
          btn.setAttribute('data-mops-unmatched', '1')
        }
      }
      /** 块内全部插件按钮一起同步（回滚 / 编辑 / 分叉同一动作行）。 */
      var syncBlockButtons = block => {
        if (!block || !block.querySelectorAll) return
        // 逐个选择器查询（不用逗号并集）：测试用极简 DOM 不支持逗号选择器，
        // 且真实 DOM 结果等价。
        for (const sel of ['.mopsUserRevert', '.mopsUserEdit']) {
          for (const b of block.querySelectorAll(sel)) syncEnabled(block, b)
        }
      }
      var assignSeqs = (sid, cache, anchors) => {
        const idx = cache && cache.idx
        if (!idx) return
        // 0.9.1：node-key 查表，替代旧的 40 字符前缀包含匹配（实测 4 条错 2 条）
        for (const b of anchors || userAnchors()) {
          b.removeAttribute('data-mops-seq')
          b.removeAttribute('data-mops-unmatched')
          const hit = seqOfNodeKey(b.getAttribute('data-chat-node-key'), idx)
          const seq = hit === null ? null : hit.seq
          if (seq === null || seq === undefined) {
            b.setAttribute('data-mops-unmatched', '1')
            syncBlockButtons(b)
            continue
          }
          b.setAttribute('data-mops-seq', String(seq))
          syncBlockButtons(b)
        }
      }
      // 按钮可用性在 assignSeqs 内部**同步**更新（与打标同一次循环）——
      // 之前放在 fetch 回调里做事后全局扫描，会与 DOM 注入/重排竞态，导致
      // 块已打上 seq 而按钮仍是禁用态（实测：block seq=[8,54]，按钮 disabled=true）。
      // 按钮可用性与 transcript 隐藏都在这里统一落地（同一批数据，避免竞态）
      //
      // 0.9.7（P2-1）三签名门控。scan **无条件**调 ensureAssign 是故意的
      // （早先做成「只在没打标时刷」→ 界面停在旧状态），所以门控只放在
      // assignSeqs 的全量 DOM 改写上，三者全等才跳过：
      //   dataSig   —— 索引代数 rev / idx.total / shadowed.size / visibleTurns.size
      //                （数据变了或新索引落地都必须重算）
      //   domSig    —— transcript 行数（行集合变了必须重算）
      //   anchorSig —— 每个 user 块的 node-key + 打标状态（宿主重建块 / CHANGED
      //               摘牌后 node-key 相同但打标为空，靠这里发现）
      // 🔴 applySurfaceVisibility 仍然**无条件**执行，藏行判据与时机一字未改。
      var assignSig = null
      var anchorSigOf = anchors => {
        let s = ''
        for (let i = 0; i < anchors.length; i++) {
          const b = anchors[i]
          s +=
            (b.getAttribute('data-chat-node-key') || '') +
            '=' +
            (b.getAttribute('data-mops-seq') || (b.hasAttribute('data-mops-unmatched') ? '?' : '-')) +
            ','
        }
        return s
      }
      var sigOf = (sid, dataSig, rowsLen, anchors) => bareSessionId(sid) + '|' + dataSig + '|' + rowsLen + '|' + anchorSigOf(anchors)
      var ensureAssign = (sid, opts) =>
        fetchRows(sid, opts).then(cache => {
          if (!cache || !cache.idx) return cache
          // 0.48.2：会话已切走就别把旧会话的 idx 应用到新会话的 DOM。
          // node-key 跨会话不重合，旧 idx 只会把新会话所有块打成 unmatched（一帧
          // 「全部禁用」），下一次 scan 才自愈；这里直接放弃，交给新会话自己的 scan。
          // 点击路径传入的 sid 是**点击那一刻**的会话：此时跳过配对不会发错 seq
          // （块的 data-mops-seq 来自该会话上一次成功配对；拿不到就报「定位不到」）。
          if (__currentSessionId && bareSessionId(sid) !== bareSessionId(__currentSessionId)) return cache
          const idx = cache.idx
          const rows = document.querySelectorAll('[data-chat-node-key]')
          // 0.73.0：rev 进签名 —— 缺 id 的快照与补齐后的快照即便 total 相同，
          // 也必须重跑一次 assignSeqs，否则 unmatched 会被签名门控钉死。
          const dataSig = (cache.rev || 0) + '/' + idx.total + '/' + idx.shadowed.size + '/' + idx.visibleTurns.size
          const anchors = userAnchors()
          const before = sigOf(sid, dataSig, rows.length, anchors)
          if (before !== assignSig) {
            assignSeqs(sid, cache, anchors)
            // 存**改写之后**的真实签名：下一次直接相等就跳过，不用跑两轮才收敛
            assignSig = sigOf(sid, dataSig, rows.length, anchors)
          }
          applySurfaceVisibility(rows, idx)
          // hidden 变了以后按钮状态也要同步（staged/遮蔽行不得留可用按钮）。
          for (const b of anchors) syncBlockButtons(b)
          // 0.80.2（P2-4）：宿主重建块后首次 scan 时 data-mops-seq 刚由本函数打上，
          // 立即再试一次重挂编辑器（不能等下一次 scan）。
          if (typeof rehydrateInlineEdit === 'function') rehydrateInlineEdit()
          return cache
        })
      // 0.7.0：点击时先**同步完成**配对（打标是异步 fetch 的结果，
      // 早先点在未打标的按钮上会静默失败 = 用户反馈的"点了没用"）。
      /** 从块上读取合法的 seq；缺失 / 空串 / 负数 / 非规范十进制整数返回 null（不得把缺失当成 0）。 */
      var seqOfBlock = block => {
        if (!block || typeof block.getAttribute !== 'function') return null
        const raw = block.getAttribute('data-mops-seq')
        if (raw == null) return null
        const text = String(raw).trim()
        if (!/^\d+$/.test(text)) return null
        const seq = Number(text)
        return Number.isSafeInteger(seq) ? seq : null
      }
      var runUserRevert = (btn, block, sidOverride) => {
        const rawSid = sidOverride || __currentSessionId || currentConversationSessionId()
        if (!rawSid) return
        btn.disabled = true
        if (btn && btn.setAttribute) btn.setAttribute('data-mops-busy', '1')
        // 0.32.2（回归修复）：busy 必须由**整条写链**的 finally 摘除。
        // 旧实现内层链没有 return，外层 then 立刻完成，内层 finally 只复位
        // disabled、永不删 data-mops-busy；而 scan 每帧按 busy 把按钮设回
        // disabled → 一次失败（409/500/断网）就让该行回撤按钮永久禁用。
        const release = () => {
          if (btn && btn.removeAttribute) btn.removeAttribute('data-mops-busy')
          syncEnabled(block, btn)
        }
        // 0.25.0（手感）：ensureAssign 内部第一件事就是 fetchRows，并把同一个
        // cache 返回出来 —— 旧实现在它后面再 fetchRows(rawSid) 一次是纯重复
        // （命中 8s 缓存只是空转，未命中时平白多打一次 GET /messages）。
        // 复用返回值即可；只有 ensureAssign 彻底拿不到数据（网络失败 → null）
        // 时才补一次，避免「一次抖动就让这次点击变成点了没用」。
        Promise.resolve()
          .then(() => ensureAssign(rawSid, { force: true }))
          .then(cache => cache || fetchRows(rawSid, { force: true }))
          .then(cache => {
            const rows = cache && cache.rows
            // 0.73.0：运行中服务端必 409（session is running; stop it first）。
            // 放在**强制刷新之后**判断：take 的是这次响应里的 running，而不是可能
            // 过期的旧缓存（否则回合刚结束时会把可回撤误报成运行中）。
            const cacheSid = rowsCache.sid
            const sameSession = !cacheSid || bareSessionId(cacheSid) === bareSessionId(rawSid)
            if (sameSession && rowsCache.running === true) {
              notifyDone(__t('slot.revertRunning'), 'warn')
              return undefined
            }
            // 0.9.1：seq 来自 node-key 精确查表，**不再**做文本前缀匹配验证
            // （旧的前缀包含匹配实测 4 条错 2 条 —— "继续" 命中 "继续，…"）。
            const seq = seqOfBlock(block)
            const row = seq === null ? null : rows && rows.find(r => r.seq === seq)
            if (!row) {
              ensureAssign(rawSid, { force: true })
              notifyDone(__t('errorPrefix') + __t('slot.revertUnmatched'), 'error')
              return undefined
            }
            btn.disabled = true
            return fetchWithTimeout('/api/message-ops/revert', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: rawSid, seq: row.seq }),
            }).then(async res => {
              const r = await readOpsJson(res)
              if (!r.ok) throw opsError(r.status, r.data)
              // 0.23.0（深挖）：先回填再报成功，回填失败要让用户知道。
              // 旧实现先 notifyDone(done.revert) 再 refillComposer 且丢弃返回值 →
              // 用户看到「已回滚」却拿到空输入框（0.14.0 踩过的同一类静默失败）。
              // 0.17.0（冲突 C2）：按钮路径原先漏了「立刻标遮蔽」，
              // 导致刷新窗口内重复点击会拿已遮蔽的 seq 去 POST → 409。
              markRowsShadowedFrom(row.seq, r.data && r.data.shadowedSeqs, 'revert')
              // 收尾单点在 afterWrite（emitChanged / safeOpenSession / 重算隐藏）。
              // 0.23.0：回填失败要让用户知道（旧实现报「已回滚」却给出空输入框）。
              const filled = refillComposer(rawSid, row.seq)
              // 0.48.3：回填成功就把焦点送回 composer。0.48.2 只修了选择器没接调用点，
              // 真机实测回滚后 1.5s 焦点仍在 BODY（详见 60-session 的
              // focusComposerAfterWrite 注释）。失败/未回填不抢焦点。
              if (filled) focusComposerAfterWrite(rawSid)
              afterWrite(rawSid, filled ? __t('done.revert') : __t('done.revertNoRefill'), filled ? undefined : 'warn')
            })
          })
          // 0.32.2：外层补 catch —— ensureAssign/fetchRows 的拒绝此前会逸出成
          // unhandled rejection，且按钮停在 disabled。
          .catch(reason => {
            // 0.73.0：服务端 409 的运行中文案本地化（缓存里的 running 可能已过期，
            // 这条分支是服务端兜底）。
            const status = reason && (reason.status || (reason.data && reason.data.status))
            const message = String((reason && (reason.message || (reason.data && reason.data.error))) || '')
            if (Number(status) === 409 && /running/i.test(message)) {
              notifyDone(__t('slot.revertRunning'), 'warn')
              return
            }
            notifyDone(timeoutText(reason, __t('errorPrefix')), 'error')
          })
          .finally(release)
      }
      /**
       * 0.20.0 铅笔编辑按钮：与回滚**同一动作行**，插在回滚与分叉之间。
       *
       * 语义 = 在这条消息行里就地展开编辑区（0.28.0 起，不再是浮动层）；
       * **点「保存并发送」那一刻**才写独立 edit marker 并重发。点按钮本身零写操作。
       *
       * 与 0.19.0 删掉的行内编辑的区别：那版只是把原文**回填 composer**
       * （`refillComposer`），跟回滚回填是同一件事，所以被判为重复入口而删除。
       * 这一版是独立编辑框 + 延迟回撤，是用户明确要求的产品行为。
       *
       * 图标取官方 `edit-outline` 几何（16 viewBox，填充几何 —— 与分叉图标同族写法）。
       */
      /**
       * 取得（必要时创建）本条消息的**插件动作行**，返回 `{ host, created }`。
       *
       * 审计 §3.2：`ensureBtn` / `ensureEditBtn` 原先是两段**逐字相同**的
       * 「查宿主动作行 → 查不到就建一个 `mopsUserActionsRow`」。
       * 合并成一个函数不是为了省 4 行，而是为了消灭一个真实风险：
       * 若宿主将来只提供 `TS9iAW_actions`、不再有 `xzv4MW_actions`，两个工厂会
       * **各自**建一行 → 同一条消息下出现**两个**插件动作行（回滚/铅笔分两排），
       * 这正是 0.16.0「撑裂行高」事故的同一类形态。
       *
       * 现在只有这一处会建行：先到先得，后来的复用同一个 host。
       */
      var ensureActionsHost = block => {
        // ① 宿主动作行（可见性跟随 hover 显隐，首选）
        let host = block.querySelector('[class*="' + HOST_CLS.actions + '"]')
        // ①b hash 漂移兜底：宿主换版本后 `HOST_CLS.actions` 会 0 命中（issue #10：
        //     0.2.2-rc.5 的动作行是 `1KfHza_actions`）。不兜底就只能退回 ② 的自建行 ——
        //     按钮还在，但不跟随官方 hover 显隐，行高也与官方行脱节。
        //     形状正则来自 `HOST_CLS.actionsShape`（单点定义，避免再散落一份 hash 知识）。
        if (!host && typeof block.querySelectorAll === 'function') {
          for (const el of block.querySelectorAll('[class*="_actions"]')) {
            if (isCredibleActionsRow(el, block)) {
              host = el
              break
            }
          }
        }
        if (host) return { host: host, created: false }
        // ② **我们上一轮建的兜底行**：必须一起查，否则第二个工厂查不到就再建一行
        //    （原实现正是这样：`ensureBtn` 建了一行、`ensureEditBtn` 又建一行 →
        //     同一条消息两排插件按钮，0.16.0「撑裂行高」事故的同一形态）。
        host = block.querySelector('[class*="mopsUserActionsRow"]')
        if (host) return { host: host, created: false }
        host = document.createElement('div')
        host.className = 'mopsUserActionsRow'
        block.appendChild(host)
        return { host: host, created: true }
      }

      var hasClassToken = (el, token) =>
        String((el && el.className) || '')
          .split(/\s+/)
          .includes(token)
      var insideNode = (el, root) => {
        let n = el
        while (n) {
          if (n === root) return true
          n = n.parentElement || n._parent || null
        }
        return false
      }
      /**
       * 0.80.6：官方槽可用且该动作行里有槽挂载点/槽按钮时，按钮由 React 管；
       * DOM 注入不得在官方行里再塞一份（否则 React 槽与 DOM 注入会各渲染一对）。
       * steering 行的 extraActions 为 null（无槽容器）→ 仍走 DOM fallback。
       */
      var slotOwnsHost = host => {
        if (__mopsUserActionsSlotAvailable !== true || !host || typeof host.querySelector !== 'function') return false
        if (host.querySelector('[data-mops-slot="1"]')) return true
        if (host.querySelector('[data-slot="' + USER_ACTIONS_SLOT + '"]')) return true
        return false
      }
      /**
       * 0.80.6：把已有按钮迁移/去重到官方动作行，并移除空的 `.mopsUserActionsRow`。
       * 场景：
       *   · 官方 Copy 行动作行晚于首次 scan 挂载：旧自建行里的按钮搬进官方行；
       *   · React 重渲染后同时出现槽按钮与旧 DOM 按钮：优先保留槽按钮，删重复；
       *   · 宿主替换动作行节点：新行没有按钮，由 ensureBtn/ensureEditBtn 重新创建。
       * 无官方行动作行时不做任何事（保留自建行 fallback）。
       */
      var reconcileUserActionHost = block => {
        if (!block || typeof block.querySelectorAll !== 'function') return
        let host = block.querySelector('[class*="' + HOST_CLS.actions + '"]')
        if (!host) {
          for (const el of block.querySelectorAll('[class*="_actions"]')) {
            if (isCredibleActionsRow(el, block)) {
              host = el
              break
            }
          }
        }
        if (!host) return
        const collect = cls => Array.from(block.querySelectorAll('.' + cls))
        const pick = (all, hostEl) => {
          const inHost = all.filter(el => insideNode(el, hostEl))
          const slot = inHost.find(el => el.getAttribute && el.getAttribute('data-mops-slot') === '1')
          if (slot) return slot
          if (inHost.length > 0) return inHost[0]
          return all[0] || null
        }
        const allReverts = collect('mopsUserRevert')
        const allEdits = collect('mopsUserEdit')
        const revert = pick(allReverts, host)
        const edit = pick(allEdits, host)
        if (revert && !insideNode(revert, host)) host.appendChild(revert)
        if (edit && !insideNode(edit, host)) host.appendChild(edit)
        if (revert && edit) {
          const pr = revert.parentElement || revert._parent
          const pe = edit.parentElement || edit._parent
          if (pr && pr === pe && pr.insertBefore && typeof pr.children !== 'undefined') {
            const atR = Array.prototype.indexOf.call(pr.children, revert)
            const atE = Array.prototype.indexOf.call(pr.children, edit)
            if (atR > atE) pr.insertBefore(revert, edit)
          }
        }
        for (const el of allReverts) {
          if (el !== revert && typeof el.remove === 'function') el.remove()
        }
        for (const el of allEdits) {
          if (el !== edit && typeof el.remove === 'function') el.remove()
        }
        for (const el of block.querySelectorAll('[class*="mopsUserActionsRow"]')) {
          if (el === host || hasClassToken(el, 'mopsPendingActionsRow') || insideNode(el, host)) continue
          if (typeof el.remove === 'function') el.remove()
        }
      }

      // ═══ 0.79.0 · pending steering 气泡撤回入口 ═══════════════════════════════
      // 官方 QueueDock 只给 next-turn 队列项提供删除按钮；next-step 的 pending
      // steering 气泡由 `PendingSteeringBubble` 渲染，只有 Copy，没有撤回入口。
      // 这里在气泡的宿主动作行追加「撤回」按钮，点击走官方 session/state +
      // session/updateQueue（对应宿主 agent.inbox.remove），不改官方文件。
      var pendingSteeringRowsOf = root => {
        var out = []
        try {
          var found = (root || document).querySelectorAll('[data-pending-steering]')
          for (var i = 0; i < found.length; i++) {
            var row = found[i]
            if (row.hasAttribute && row.hasAttribute('data-submission-echo')) continue
            out.push(row)
          }
        } catch {
          /* noop */
        }
        return out
      }
      var pendingBubbleText = row => {
        if (!row || typeof row.querySelector !== 'function') return ''
        var node = null
        try {
          node = row.querySelector('[data-message-bubble]') || row.querySelector('[class*="_bubble"]')
        } catch {
          node = null
        }
        var raw = node ? node.textContent : row.textContent
        return String(raw == null ? '' : raw)
      }
      var normPendingText = text => String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
      var pendingQueueTextOf = item => {
        var content = item && item.content
        if (!Array.isArray(content)) return ''
        var parts = []
        for (var i = 0; i < content.length; i++) {
          var b = content[i]
          if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
        }
        return parts.join('')
      }
      var pendingRpcIdOf = () => {
        try {
          if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
        } catch {
          /* fallthrough */
        }
        return 'mops-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
      }
      var pendingRpcError = (message, status, code) => {
        var err = new Error(message || 'rpc failed')
        if (Number.isFinite(status)) err.status = status
        if (code) err.code = code
        return err
      }
      /** 官方 gateway RPC：POST /api/<method>，body = client-request。 */
      var officialRpc = (method, request) =>
        fetchWithTimeout(
          '/api/' + method,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              type: 'client-request',
              rpcId: pendingRpcIdOf(),
              method: method,
              payload: { args: { request: request } },
            }),
          },
          15000,
        ).then(res =>
          Promise.resolve()
            .then(() => res.json())
            .catch(() => null)
            .then(data => ({ status: Number(res.status) || 0, httpOk: res.ok === true, body: data })),
        )
      var ensurePendingActionsHost = row => {
        var host = null
        try {
          var actions = row.querySelectorAll('[class*="_actions"]')
          for (var i = 0; i < actions.length; i++) {
            if (isCredibleActionsRow(actions[i], row)) {
              host = actions[i]
              break
            }
          }
        } catch {
          host = null
        }
        if (host) return host
        try {
          host = row.querySelector('[class*="mopsPendingActionsRow"]')
        } catch {
          host = null
        }
        if (host) return host
        host = document.createElement('div')
        host.className = 'mopsUserActionsRow mopsPendingActionsRow'
        row.appendChild(host)
        return host
      }
      /** 清掉旧版本误注入到 pending 气泡上的回滚/编辑按钮（HMR 后无需刷新页面）。 */
      var cleanPendingRow = row => {
        try {
          var old = row.querySelectorAll('.mopsUserRevert')
          for (var i = 0; i < old.length; i++) old[i].remove()
          var oldEdit = row.querySelectorAll('.mopsUserEdit')
          for (var j = 0; j < oldEdit.length; j++) oldEdit[j].remove()
          var seqs = row.querySelectorAll('[data-mops-seq]')
          for (var k = 0; k < seqs.length; k++) seqs[k].removeAttribute('data-mops-seq')
          var unmatched = row.querySelectorAll('[data-mops-unmatched]')
          for (var m = 0; m < unmatched.length; m++) unmatched[m].removeAttribute('data-mops-unmatched')
          if (row.hasAttribute('data-mops-seq')) row.removeAttribute('data-mops-seq')
          if (row.hasAttribute('data-mops-unmatched')) row.removeAttribute('data-mops-unmatched')
        } catch {
          /* noop */
        }
      }
      var ensurePendingWithdrawBtn = row => {
        // 0.79.1：本地提交回显（data-submission-echo）不在 Host 队列里，不能撤回；
        // 悬停路径与 scan 路径都必须跳过它。
        if (!row || (row.hasAttribute && row.hasAttribute('data-submission-echo'))) return null
        var existing = row.querySelector('.mopsPendingWithdraw')
        if (existing) {
          if (existing.getAttribute('data-mops-pending-busy') !== '1') {
            var hint = __t('pending.withdrawHint')
            if (existing.title !== hint) existing.title = hint
            var label = __t('pending.withdraw')
            if (existing.getAttribute('aria-label') !== label) existing.setAttribute('aria-label', label)
          }
          return existing
        }
        cleanPendingRow(row)
        var host = ensurePendingActionsHost(row)
        var btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'mopsPendingWithdraw'
        btn.title = __t('pending.withdrawHint')
        btn.setAttribute('aria-label', __t('pending.withdraw'))
        btn.innerHTML =
          '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" stroke="currentColor" stroke-width="1.2"/><path d="M2.2 2.8v3h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        btn.addEventListener('click', e => {
          if (e && typeof e.preventDefault === 'function') e.preventDefault()
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
          if (btn.disabled) return
          runPendingWithdraw(btn, row)
        })
        host.appendChild(btn)
        return btn
      }
      var runPendingWithdraw = (btn, row) => {
        // 0.79.1：优先取气泡所在的会话容器（多面板/切换瞬间 dock 缓存可能还是上一个会话）。
        var rawSid = pendingSessionIdOf(row)
        if (!rawSid) {
          notifyDone(__t('pending.failedUnavailable'), 'error')
          return
        }
        if (btn.getAttribute('data-mops-pending-busy') === '1') return
        btn.disabled = true
        btn.setAttribute('data-mops-pending-busy', '1')
        btn.setAttribute('aria-busy', 'true')
        btn.title = __t('pending.withdrawing')
        var release = () => {
          if (btn && typeof btn.removeAttribute === 'function') {
            btn.removeAttribute('data-mops-pending-busy')
            btn.removeAttribute('aria-busy')
          }
          if (btn) {
            btn.disabled = false
            btn.title = __t('pending.withdrawHint')
          }
        }
        var wanted = normPendingText(pendingBubbleText(row))
        Promise.resolve()
          .then(() => officialRpc('session/state', { sessionId: rawSid }))
          .then(out => {
            if (!out.httpOk || !out.body || out.body.type !== 'server-response') {
              throw pendingRpcError('session/state failed (HTTP ' + out.status + ')', out.status)
            }
            var result = out.body.result
            if (!result || result.ok !== true) {
              var err = (result && result.error) || {}
              throw pendingRpcError(err.message || err.code || 'session/state failed', out.status, err.code)
            }
            var value = result.value || {}
            var queue = Array.isArray(value.queue) ? value.queue : []
            var steering = []
            for (var i = 0; i < queue.length; i++) {
              var item = queue[i]
              if (item && item.placement === 'steering' && typeof item.id === 'string' && item.id !== '') steering.push(item)
            }
            if (steering.length === 0) {
              notifyDone(__t('pending.gone'), 'warn')
              return undefined
            }
            var textMatches = []
            for (var j = 0; j < steering.length; j++) {
              if (normPendingText(pendingQueueTextOf(steering[j])) === wanted) textMatches.push(steering[j])
            }
            var target = null
            if (textMatches.length === 1) target = textMatches[0]
            else if (textMatches.length > 1) {
              var sameTextRows = pendingSteeringRowsOf(document).filter(r => normPendingText(pendingBubbleText(r)) === wanted)
              var textIndex = sameTextRows.indexOf(row)
              if (textIndex >= 0 && textIndex < textMatches.length) target = textMatches[textIndex]
            } else {
              var rows = pendingSteeringRowsOf(document)
              if (rows.length === steering.length) {
                var index = rows.indexOf(row)
                if (index >= 0) target = steering[index]
              }
            }
            if (!target) {
              notifyDone(__t('pending.unmatched'), 'warn')
              return undefined
            }
            return officialRpc('session/updateQueue', {
              sessionId: rawSid,
              itemId: target.id,
              action: { kind: 'remove' },
            }).then(res => {
              if (!res.httpOk || !res.body || res.body.type !== 'server-response') {
                throw pendingRpcError('session/updateQueue failed (HTTP ' + res.status + ')', res.status)
              }
              var upd = res.body.result
              if (!upd || upd.ok !== true) {
                var uerr = (upd && upd.error) || {}
                if (uerr.code === 'session/queue-item-not-found') {
                  notifyDone(__t('pending.gone'), 'warn')
                  return
                }
                throw pendingRpcError(uerr.message || uerr.code || 'session/updateQueue failed', res.status, uerr.code)
              }
              notifyDone(__t('pending.done'))
            })
          })
          .catch(reason => {
            var code = reason && reason.code
            if (code === 'session/queue-item-not-found') {
              notifyDone(__t('pending.gone'), 'warn')
              return
            }
            if (code === 'session/not-found') {
              notifyDone(__t('pending.unmatched'), 'warn')
              return
            }
            notifyDone(errText(reason, __t('pending.failed')), 'error')
          })
          .finally(release)
      }
      var scanPendingSteering = () => {
        try {
          var rows = pendingSteeringRowsOf(document)
          for (var i = 0; i < rows.length; i++) ensurePendingWithdrawBtn(rows[i])
        } catch {
          /* noop */
        }
      }
      var pendingSessionIdOf = row => {
        try {
          var host = row && typeof row.closest === 'function' ? row.closest('[data-conversation-session]') : null
          var sid = host && typeof host.getAttribute === 'function' ? host.getAttribute('data-conversation-session') : ''
          if (sid) return sid
        } catch {
          /* noop */
        }
        return currentConversationSessionId()
      }
      /** 0.79.0：当前会话 id：dock 渲染时写的 `__currentSessionId` 优先，其次宿主会话容器属性。 */
      var currentConversationSessionId = () => {
        if (__currentSessionId) return __currentSessionId
        try {
          var host = document.querySelector('[data-conversation-session]')
          var sid = host && typeof host.getAttribute === 'function' ? host.getAttribute('data-conversation-session') : ''
          if (sid) return sid
        } catch {
          /* noop */
        }
        return ''
      }

      var ensureEditBtn = block => {
        const { host } = ensureActionsHost(block)
        const existing = host.querySelector('.mopsUserEdit')
        if (existing) {
          syncEnabled(block, existing)
          return existing
        }
        if (slotOwnsHost(host)) return null
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'mopsUserEdit'
        btn.setAttribute('data-mops-dom', '1')
        btn.title = __t('slot.editHint')
        btn.setAttribute('aria-label', __t('slot.edit'))
        // 铅笔：官方 edit-outline 的几何（与分支图标同为 fill 几何，不用 stroke）
        btn.innerHTML =
          '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="none">' +
          '<path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M11.9 1.4a1.6 1.6 0 0 1 2.3 0l.4.4a1.6 1.6 0 0 1 0 2.3l-1 1-2.7-2.7 1-1ZM9.8 3.5l2.7 2.7-6.9 6.9a1 1 0 0 1-.4.2l-2.6.7a.5.5 0 0 1-.6-.6l.7-2.6a1 1 0 0 1 .2-.4l6.9-6.9Z"/>' +
          '</svg>'
        btn.addEventListener('click', e => {
          e.preventDefault()
          e.stopPropagation()
          if (btn.disabled) return
          runUserEdit(btn, block)
        })
        host.appendChild(btn)
        syncEnabled(block, btn)
        return btn
      }

      /**
       * 0.20.0 行内编辑入口：解析 seq → 在消息行里就地展开编辑区（0.28.0 起不再用浮层）。
       *
       * 这一步**纯读**：`ensureAssign` / `fetchRows` 只读 `/api/message-ops/messages`，
       * 不发任何写请求、不改草稿。真正的写操作全在 `sendEditAndResend` 里，
       * 由用户在编辑框里点「保存并发送」才触发。
       */
      var runUserEdit = (btn, block, sidOverride) => {
        const sid = sidOverride || __currentSessionId || currentConversationSessionId()
        if (!sid) return
        // 0.80.2（P1-3）：保存中的编辑器不得被切换/收起（它还有在途发送）。
        if (inlineEdit && typeof inlineEdit.isSaving === 'function' && inlineEdit.isSaving() === true) return
        // 同一条再点铅笔 = 立即收起（0.28.1：同步判断，不等 /messages 往返；
        // 等待期也不再把按钮 disabled —— disabled 会丢键盘焦点）。
        if (inlineEdit && inlineEdit.block === block) {
          closeInlineEdit()
          return
        }
        // 0.80.2（P2-1）：同步置 busy，scan 的 syncEnabled 不会在加载窗口重新启用按钮。
        if (btn && typeof btn.setAttribute === 'function') btn.setAttribute('data-mops-busy', '1')
        btn.disabled = true
        Promise.resolve()
          .then(() => ensureAssign(sid, { force: true }))
          // ensureAssign 内部已经走 fetchRows(force)；只有彻底取不到时才补一次兜底，
          // 避免一次点击发出第二次 /messages（since 游标已被第一次更新 → 重复请求）。
          .then(cache => cache || fetchRows(sid, { force: true }))
          .then(cache => {
            const rows = cache && cache.rows
            const seq = seqOfBlock(block)
            const row = seq === null ? null : rows && rows.find(r => r.seq === seq)
            if (!row) {
              notifyDone(__t('errorPrefix') + __t('slot.editUnmatched'), 'error')
              return
            }
            if (!Number.isSafeInteger(seq) || seq < 0) {
              notifyDone(__t('slot.editUnmatched'), 'warn')
              return
            }
            // 0.28.0：就地编辑 —— 不再派发事件/浮层，直接在这条消息行里挂编辑器。
            // row.fullText 是 /messages 给出的全文（user 行本就是 messageTextFull），
            // 不用 snippet、也不用再打一次 /text。
            openInlineEdit(btn, block, row, sid)
          })
          .catch(reason => {
            notifyDone(errText(reason, __t('errorPrefix')), 'error')
          })
          .finally(() => {
            // 0.26.0/0.73.0：收尾交给 syncEnabled（按 busy 与配对状态决定可用性）。
            // 0.73.0 起未配对不再置灰：点击会先强制增量刷新再取 seq。
            if (btn && btn.removeAttribute) btn.removeAttribute('data-mops-busy')
            syncEnabled(block, btn)
          })
      }

      // 三个按钮的顺序由 DOM 顺序决定：回滚在前（破坏性更高），编辑居中，分叉最后（非破坏）。
      var ensureBtn = block => {
        // 官方动作行（含 Copy）：把按钮放到这一行里，与 Copy 同级
        const { host } = ensureActionsHost(block)
        let btn = host.querySelector('.mopsUserRevert')
        if (btn) {
          syncEnabled(block, btn)
          return btn
        }
        if (slotOwnsHost(host)) return null
        btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'mopsUserRevert'
        btn.setAttribute('data-mops-dom', '1')
        // 0.21.0：行内回滚按钮不经过面板确认框，隐私告知必须挂在这里（hover 可见）
        btn.title = __t('slot.revertPrivacyHint')
        btn.setAttribute('aria-label', __t('slot.revert'))
        btn.innerHTML =
          '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" stroke="currentColor" stroke-width="1.2"/><path d="M2.2 2.8v3h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        btn.addEventListener('click', e => {
          e.preventDefault()
          e.stopPropagation()
          if (btn.disabled) return
          runUserRevert(btn, block)
        })
        host.appendChild(btn)
        // 0.30.1：这组插件按钮的第一颗打标记 —— CSS 用 [data-mops-first] 画分隔线，
        // 旧选择器 :first-of-type 永远命中宿主的「时间文本」而不是我们的按钮（实测 0 命中）。
        if (!host.querySelector('[data-mops-first="1"]')) btn.setAttribute('data-mops-first', '1')
        // 0.9.7（P2-1）：新按钮按块的**当前**打标状态立刻同步一次。
        // 门控之后 assignSeqs 可能被跳过（签名未变），靠这里保证「宿主重建了
        // 动作行 → 按钮重新挂上」这种情况仍然是 disabled/title 正确的。
        syncEnabled(block, btn)
        return btn
      }

      /**
       * 0.52.0：把注入过的动作按钮从宿主行里摘掉（尾窗只读模式用）。
       * 只摘**我们自己**加的节点（`.mopsUserRevert` / `.mopsUserEdit` / `.mopsIeWrap`），
       * 宿主自己的复制/点赞按钮原样保留。
       */
      var removeUserActions = root => {
        try {
          const doc = root || document
          const nodes = doc.querySelectorAll('.mopsUserRevert, .mopsUserEdit, .mopsIeWrap')
          for (const node of nodes) {
            // 0.80.7：槽按钮归 React 所有（data-mops-slot=1）。直接摘除会让 React 树
            // 持有已脱落节点（后续重渲染/卸载可能抛 NotFoundError），改由槽组件
            // 根据受限状态返回 null 与 syncEnabled 的 hidden 分支禁用。
            if (node.getAttribute && node.getAttribute('data-mops-slot') === '1') continue
            node.remove()
          }
        } catch {
          /* 摘除失败不影响会话 */
        }
      }
      var ensureUserActions = block => {
        if (block && typeof block.hasAttribute === 'function' && block.hasAttribute('hidden')) return
        // 0.20.0：铅笔回归，但语义变了 —— 独立编辑框 + 点「保存并发送」才写独立 edit marker，
        // 不再是 0.18.0 那种「只回填 composer」的伪编辑。
        // 0.23.0：行内 fork 按钮已删 —— dsh 官方在 AI 回合尾部已有
        // sessions.fork（conversation.chat.assistant-actions / TurnTailNodeView）。
        // 分叉能力统一由官方按钮 + 面板 branch（同样走官方 sessions.fork）承担。
        reconcileUserActionHost(block)
        const first = ensureBtn(block)
        ensureEditBtn(block)
        // 宿主重建动作行后旧按钮可能被替换：保证标记只落在第一颗上
        if (first && !first.hasAttribute('data-mops-first')) {
          const rows = actionsRowsIn(block)
          let marked = null
          for (const row of rows) {
            marked = row.querySelector('[data-mops-first="1"]')
            if (marked) break
          }
          if (!marked) first.setAttribute('data-mops-first', '1')
        }
        syncBlockButtons(block)
      }
      // 0.9.7（P0-2 读合并）/ 0.25.0（手感）：写操作后的兜底刷新 = **一次**真网络请求。
      //
      // 历史：写操作后曾排 150/700/1600ms 三连调用，指望「DOM 重建在不同时刻完成，
      // 多打几档总能补上」。而本函数自身有防抖（窗口内重复调用只留最后一次），
      // 三连实际只跑一发 —— 但落点固定在 1500ms 后，用户点完回撤要**白等 1.6 秒**
      // 才看到灰。0.25.0 改成：调用方写后**立即**调一次（本函数立刻按防抖排程），
      // 防抖窗口 1500ms → **300ms**（尾随），既够宿主完成 openSession 的 DOM 重挂，
      // 又不让用户干等。
      // 🔴 红线：这一档是「视图重建后重算隐藏」的兜底，绝不能砍成 0 —— 300ms 是
      // 「一帧/两帧 + 一次重挂预算」，宁可多 300ms 也不许没有。
      // 调用当下立刻 rowsCache.at = 0 —— 紧随其后的 scan 因此能用
      // 共享窗口里的新鲜载荷先把隐藏刷对，不必等兜底那一发。
      var refreshTimer = null
      var refreshDeadline = 0
      // 卸载代次：dispose（HMR 换新模块）后旧实例的尾随刷新必须作废，
      // 否则旧闭包会把旧会话的 idx 刷到新 DOM 上。放在本片段内声明，
      // 使按片段抽取执行的测试（perf-handfeel 1c/1d）也能拿到它。
      var refreshEpoch = 0
      var refreshSurface = sid => {
        const id = sid || __currentSessionId
        if (!id) return
        if (rowsCache) rowsCache.at = 0 // 强制重取权威数据
        const now = Date.now()
        const epoch = refreshEpoch
        if (!refreshTimer) refreshDeadline = now + 300
        clearTimeout(refreshTimer)
        refreshTimer = setTimeout(
          () => {
            refreshTimer = null
            try {
              if (epoch !== refreshEpoch) return
              // 会话已切走就别把旧会话的 idx 刷到新会话的 DOM 上
              if (bareSessionId(__currentSessionId) !== bareSessionId(id)) return
              // 0.59.0：**不再自建全量 GET**。
              //  ① 优先复用 00-core 里「同一次变更之后」已经拉到的全量视图行表
              //     （跨标签页时来自贴条的广播刷新，本地写后来自贴条的 CHANGED
              //     刷新）→ 零请求；
              //  ② 没有覆盖本次变更的快照才走 `loadPanelMessages(id,'full')`：
              //     有游标时带 `since`（服务端前缀未变就是小增量），`cursor:null`
              //     （只读尾窗）或前缀变化时才是一次全量。
              const cached = peekPanelMessages(id, 'full')
              if (cached && cached.at >= __surfaceChangeAt) {
                const idx = adoptSurfaceRows(id, { ...cached, stage: (cached && cached.stage) || null })
                applySurfaceVisibility(document, idx)
                // 广播刷新只更新行表与藏行；按钮打标、就地编辑区的结算都要等 scan。
                // 不在这里补一拍，被回滚的目标会留下一个藏在 `hidden` 块里的编辑器：
                // 用户看不到它，改动也不会落草稿，直到下一次滚动/hover 才结算。
                scan()
                return
              }
              loadPanelMessages(id, 'full')
                .then(result => {
                  if (epoch !== refreshEpoch) return
                  // 0.80.16：作废响应（stale:true）不得 adopt 旧行表或重算隐藏。
                  if (result && result.stale === true) return
                  const { data, rows } = result
                  const idx = adoptSurfaceRows(id, {
                    rows,
                    stage: data && data.stage,
                    turnEndSeq: data && data.turnEndSeq,
                    running: data && data.running,
                    partial: data && data.partial,
                    partialReason: data && data.partialReason,
                    partialFromSeq: data && data.partialFromSeq,
                  })
                  applySurfaceVisibility(document, idx)
                  // 跨标签页写后回调里 onChanged() 已摘掉 data-mops-seq，且
                  // applySurfaceVisibility 只改 hidden 属性（不在 MutationObserver
                  // 的 attributeFilter 里）—— 不主动 scan 就没人重新打标，也没人
                  // 结算就地编辑器。
                  scan()
                })
                .catch(() => {})
            } catch {
              /* noop */
            }
          },
          Math.max(0, refreshDeadline - now),
        )
      }
      __refreshSurface = refreshSurface
      var scan = () => {
        try {
          if (disposed) return
          const sid = __currentSessionId
          if (!sid) return
          refreshSlotBlocked()
          // 0.52.0：尾窗只读会话不注入任何动作按钮（写操作会被服务端 413 拒绝）。
          if (rowsCache && rowsCache.partial && bareSessionId(rowsCache.sid) === bareSessionId(sid)) {
            removeUserActions(document)
            // 0.79.0：只读尾窗会话仍可撤回 pending steering（宿主 updateQueue 不写会话日志）。
            scanPendingSteering()
            return
          }
          const blocks = userAnchors()
          for (const b of blocks) {
            ensureUserActions(b)
            // 0.25.0：running 变了要立刻同步按钮 title（否则要等 8s 缓存过期）。
            // 用缓存值，零额外请求。
            syncBlockButtons(b)
          }
          // 0.79.0：pending steering 气泡（next-step 队列）走 updateQueue 撤回，与已落盘消息分开处理。
          scanPendingSteering()
          // 0.28.0：宿主重建消息块后把就地编辑区挂回去（文本随元素保留）。
          rehydrateInlineEdit()
          // 运行态随宿主刷新（编辑器开着时会话开始/停止运行）
          paintInlineEdit()
          // 0.80.2：重试 UI 按当前会话同步（切会话后不把旧会话的重试条留在屏上）
          syncEditRetryUi()
          // 0.9.1：**始终**刷新（原先只在按钮未打标时刷）——
          // 打标后 transcript 再变化（openSession 重建 / 分页 / restore 重放）
          // 就再也不会重算隐藏，导致「界面停在旧状态，必须重载页面才对」。
          ensureAssign(sid)
        } catch {
          /* 注入失败不影响会话 */
        }
      }
      var slotRequestScan = () => {
        if (!disposed) scan()
      }
      var slotRunRevert = (btn, block, sid) => runUserRevert(btn, block, sid)
      var slotRunEdit = (btn, block, sid) => runUserEdit(btn, block, sid)
      __mopsRequestScan = slotRequestScan
      __mopsSlotRunRevert = slotRunRevert
      __mopsSlotRunEdit = slotRunEdit
      disposers.push(() => {
        if (__mopsRequestScan === slotRequestScan) __mopsRequestScan = null
        if (__mopsSlotRunRevert === slotRunRevert) __mopsSlotRunRevert = null
        if (__mopsSlotRunEdit === slotRunEdit) __mopsSlotRunEdit = null
      })
      // 触发：hover / 滚动 / DOM 变化 / 变更事件
      var onMouseover = e => {
        try {
          if (disposed) return
          if (!e || !e.target || !e.target.closest) return
          // 0.79.0：pending steering 气泡的撤回入口（宿主可能只重渲染气泡本身，
          // 不重走 scan）；与用户动作按钮共用同一个 mouseover 监听，避免重复挂监听。
          var pendingRow = e.target.closest('[data-pending-steering]')
          if (pendingRow) {
            if (!(pendingRow.hasAttribute && pendingRow.hasAttribute('data-submission-echo'))) {
              ensurePendingWithdrawBtn(pendingRow)
            }
            return
          }
          if (!__currentSessionId) return
          // 0.48.2：不再把 `Sixlwa_userRow` 这个**全 hash** 写进选择器（宿主换构建即失配）。
          // 稳定属性 user/steering 在前，`_userRow` 后缀只当 hash-immune 候选；
          // 候选是否真是用户消息由 userAnchorOf 的 flow-kind 判据决定。
          const hit = e.target.closest(
            '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [class*="_userRow"]',
          )
          if (!hit) return
          const block = userAnchorOf(hit)
          if (!block) return
          ensureUserActions(block)
          if (!block.hasAttribute('data-mops-seq')) ensureAssign(__currentSessionId)
        } catch {
          /* noop */
        }
      }
      document.addEventListener('mouseover', onMouseover, { passive: true })
      disposers.push(() => document.removeEventListener('mouseover', onMouseover))
      // 0.25.0（手感）：滚动走 rAF 合并。
      //
      // 改前：`scroll` 上一次事件跑一次 `scan()`，而 scan 每次要做 **3 次全文档
      // querySelectorAll**（userAnchors / data-chat-node-key / 块内动作行）。
      // 滚动是每帧多次派发的高频事件 —— 长会话里肉眼可见地发涩。
      // 改后：一帧内不管派发多少次，只跑一次 scan（rAF 合并，天然对齐宿主渲染节奏）。
      // 不改成 MO 的 scheduleScan()（200ms 尾随）：那是为「宿主重建块」服务的防抖，
      // 拿它接滚动会让藏行/打标慢半拍，手感更差。
      var rafPending = false
      var rafHandle = null
      var onScroll = () => {
        if (disposed || rafPending) return
        rafPending = true
        var run = () => {
          rafHandle = null
          rafPending = false
          if (disposed) return
          scan()
        }
        // 老宿主/测试环境没有 rAF 时退回宏任务，语义仍是「合并到下一拍」
        try {
          if (typeof window.requestAnimationFrame === 'function') {
            rafHandle = { kind: 'raf', id: window.requestAnimationFrame(run) }
          } else {
            rafHandle = { kind: 'timeout', id: setTimeout(run, 16) }
          }
        } catch {
          rafHandle = null
          rafPending = false
          scan()
        }
      }
      window.addEventListener('scroll', onScroll, { passive: true })
      disposers.push(() => window.removeEventListener('scroll', onScroll))
      try {
        // 0.9.7（P1-2）回调过滤 + maxWait。
        // ① 过滤：整个 document.body 的 childList 海量 mutation（流式文本、
        //    chunk 重排）里，绝大多数与「打标 / 藏行」无关。只认本插件真正
        //    关心的四类节点。🔴 判据宁可**漏判放行**（多扫一次 ~0.4ms）也不可
        //    误杀 —— 漏了就是「遮蔽行不更新」。新增子树可能是祖先容器，
        //    matches() 与 querySelector() 两者都试；过滤自身抛错一律放行。
        // ② 防抖 trailing 200ms + maxWait 1000ms：纯 trailing 在连续 mutation
        //    下会**无限推迟**，流式输出时新挂载的遮蔽行会长时间保持可见 ——
        //    这是正确性问题，不只是性能。
        // ③ attributeFilter 只盯 data-chat-node-key：本插件不写该属性（写的是
        //    data-mops-seq / hidden），所以不会被自己触发成环。
        // ④ `data-chat-flow-kind` / `class*` 只认 **added/removed 节点**（attributeFilter
        //    不含 className 与 flow-kind，见下方 observe 选项）；hash 单点见 HOST_CLS。
        var MO_SEL =
          '[data-chat-node-key],[data-chat-flow-kind="user"],[class*="' + HOST_CLS.actions + '"],[class*="_actions"],[class*="_userRow"],[data-turn-tail],[data-pending-steering]'
        var scanPendingSince = 0
        var scheduleScan = () => {
          var now = Date.now()
          if (!scan._t) {
            scanPendingSince = now
          } else if (now - scanPendingSince >= 1000) {
            clearTimeout(scan._t)
            scan._t = null
            scanPendingSince = 0
            scan()
            return
          }
          clearTimeout(scan._t)
          scan._t = setTimeout(() => {
            scan._t = null
            scanPendingSince = 0
            scan()
          }, 200)
        }
        var mo = new MutationObserver(records => {
          try {
            for (var i = 0; i < records.length; i++) {
              var rec = records[i]
              if (rec.type === 'attributes') {
                var tgt = rec.target
                if (tgt && tgt.nodeType === 1 && typeof tgt.matches === 'function' && tgt.matches(MO_SEL)) {
                  scheduleScan()
                  return
                }
                continue
              }
              var added = rec.addedNodes
              for (var j = 0; j < added.length; j++) {
                var n = added[j]
                if (!n || n.nodeType !== 1) continue
                if (
                  (typeof n.matches === 'function' && n.matches(MO_SEL)) ||
                  (typeof n.querySelector === 'function' && n.querySelector(MO_SEL))
                ) {
                  scheduleScan()
                  return
                }
              }
            }
          } catch {
            scheduleScan()
          }
        })
        mo.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-chat-node-key'],
        })
        disposers.push(() => mo.disconnect())
      } catch {
        /* noop */
      }
      var onChanged = event => {
        try {
          document.querySelectorAll('[data-mops-seq]').forEach(b => b.removeAttribute('data-mops-seq'))
        } catch {
          /* noop */
        }
        try {
          var detail = event && event.detail
          if (
            detail &&
            detail.kind === 'session-delete' &&
            detail.sessionId &&
            typeof dropStagedDraftsForSession === 'function'
          ) {
            dropStagedDraftsForSession(detail.sessionId)
          }
        } catch {
          /* 草稿追踪清理失败不影响视图刷新 */
        }
      }
      window.addEventListener(CHANGED_EVENT, onChanged)
      disposers.push(() => window.removeEventListener(CHANGED_EVENT, onChanged))
      // 0.80.2：会话切换事件 → 重试 UI 立即同步（不依赖下一次 scan 的时机）。
      var onSessionChangedForRetry = () => {
        try {
          syncEditRetryUi()
          refreshSlotBlocked()
        } catch {
          /* noop */
        }
      }
      window.addEventListener(SESSION_EVENT, onSessionChangedForRetry)
      disposers.push(() => window.removeEventListener(SESSION_EVENT, onSessionChangedForRetry))
      // HMR/卸载清理独立重试 UI 与待重试状态（不泄漏 DOM/状态）。
      disposers.push(() => disposeEditRetryUi())
      // 0.59.0：其它标签页/窗口写盘成功 → 摘掉本页已打的 seq 标并重算遮蔽
      //（`__refreshSurface` 自带 300ms 尾随 + 读合并，与 dock 的同一发请求共享 memo，
      // 不额外打网络）。广播带了会话维度且不是当前会话时不动 —— 否则会把旧会话的
      // idx 刷到新会话 DOM 上（与 ensureAssign 的同款红线）。
      var offXtab = subscribeXtabChanges(change => {
        var ids = typeof xtabChangeIds === 'function' ? xtabChangeIds(change) : []
        if (ids.length > 0 && __currentSessionId && !ids.some(id => id === bareSessionId(__currentSessionId))) return
        try {
          if (typeof xtabChangeHasKind === 'function' && xtabChangeHasKind(change, 'session-delete') && typeof dropStagedDraftsForSession === 'function') {
            for (var deletedId of ids) dropStagedDraftsForSession(deletedId)
          }
        } catch {
          /* noop */
        }
        onChanged()
        // 0.59.0：记下「这次变更的触发时刻」——__refreshSurface 只复用**这之后**
        // 拉到的全量视图行表（贴条的广播刷新会先落缓存），避免拿旧快照刷 DOM。
        __surfaceChangeAt = Date.now()
        if (__refreshSurface) __refreshSurface()
      })
      disposers.push(() => {
        if (offXtab) offXtab()
      })
      // 卸载时清掉在途定时器：rAF 合并的滚动、300ms 兜底刷新、200ms 扫描防抖。
      // 不清的话旧闭包会在卸载后再跑一次 scan，拿旧 sid 给新会话的 DOM 打标。
      disposers.push(() => {
        if (rafHandle) {
          try {
            if (rafHandle.kind === 'raf') {
              if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafHandle.id)
            } else {
              clearTimeout(rafHandle.id)
            }
          } catch {
            /* 取消失败时 run 内的 disposed 守卫仍会阻止 scan */
          }
          rafHandle = null
        }
        rafPending = false
        refreshEpoch += 1
        if (refreshTimer) clearTimeout(refreshTimer)
        refreshTimer = null
        if (scan && scan._t) clearTimeout(scan._t)
        if (scan) scan._t = null
      })
      disposers.push(() => {
        if (__refreshSurface === refreshSurface) __refreshSurface = null
        if (__peekRowsCache === peekRowsCache) __peekRowsCache = null
      })
      // 0.80.21：卸载/HMR 时摘除**本模块自建**的 DOM 节点（按钮、pending 撤回、
      // 就地编辑区）。旧实现只卸监听器，宿主保留同一消息块时旧按钮仍留在 DOM 里，
      // 其 click 闭包指向已 dispose 的旧模块（旧 __currentSessionId / 旧行缓存）；
      // 新模块的 ensureBtn 又会复用这些旧节点 → 点击仍走旧闭包（跨会话写错 targets）。
      // React 槽按钮（data-mops-slot=1）归宿主 React 树所有，不能直接摘。
      disposers.push(() => {
        try {
          // 保留用户已改但未发送的文本（与 rehydrateInlineEdit 切会话同口径）：
          // HMR/卸载不能静默吞掉正在编辑的内容。
          if (
            typeof inlineEdit !== 'undefined' &&
            inlineEdit &&
            inlineEdit.ta &&
            typeof inlineEdit.ta.value === 'string' &&
            inlineEdit.ta.value !== inlineEdit.original &&
            typeof stageDraft === 'function'
          ) {
            stageDraft(inlineEdit.rawSid, inlineEdit.ta.value)
          }
        } catch {
          /* 草稿回写失败不阻断关闭 */
        }
        try {
          if (typeof closeInlineEdit === 'function') closeInlineEdit('detach')
        } catch {
          /* 编辑器已关闭/抽取执行环境无此函数 */
        }
        try {
          const nodes = document.querySelectorAll(
            '.mopsUserRevert, .mopsUserEdit, .mopsPendingWithdraw, .mopsIeWrap',
          )
          for (const node of nodes) {
            if (node.getAttribute && node.getAttribute('data-mops-slot') === '1') continue
            try {
              node.remove()
            } catch {
              /* 已移除 */
            }
          }
        } catch {
          /* 清理失败不阻断卸载 */
        }
        try {
          for (const id of ['dsh-message-ops-user-revert-style', 'dsh-message-ops-inline-edit-style']) {
            const tag = typeof document.getElementById === 'function' ? document.getElementById(id) : null
            if (tag && typeof tag.remove === 'function') tag.remove()
          }
        } catch {
          /* 样式清理失败不阻断卸载 */
        }
      })
      // 样式：与官方 action 按钮同款（28px、ghost），可见性继承宿主动作行
      try {
        if (!document.getElementById('dsh-message-ops-user-revert-style')) {
          const tag = document.createElement('style')
          tag.id = 'dsh-message-ops-user-revert-style'
          tag.textContent = [
            // 不再用 absolute + :hover：按钮作为宿主动作行的子元素，
            // 由宿主 [data-actions-reveal] 统一控制显隐（触屏也跟着宿主走）。
            // 0.16.0 视觉对齐 opencode（sst/opencode @82229fb7 实测规格）：
            //   · 图标 14px / 描边 1.2（opencode IconButton size="small"）
            //   · 颜色 #808080（--v2-icon-icon-muted，映射到 DSH 的 label-tertiary）
            //   · 圆角 4px（opencode）而非宿主默认 6px —— 按钮本身是我们注入的，
            //     radius 可自由设置；只有 28px 尺寸受宿主动作行高度物理约束
            //     （宿主 .xzv4MW_actions 已定 height:28px，改小会撑裂行高）。
            //   · 无淡入动画（opencode 源码注释明写 "Hover actions show and hide
            //     at once, without a fade"）—— 显隐完全交给宿主 [data-actions-reveal]。
            '.mopsUserRevert,.mopsUserEdit,.mopsPendingWithdraw{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:none;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary,#808080);cursor:pointer;padding:0;flex:none}',
            '.mopsUserRevert svg,.mopsUserEdit svg,.mopsPendingWithdraw svg{width:14px;height:14px;display:block}',
            '.mopsUserRevert:hover,.mopsUserEdit:hover,.mopsPendingWithdraw:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,#6b6b70)}',
            '.mopsUserRevert:disabled,.mopsUserEdit:disabled,.mopsPendingWithdraw:disabled{opacity:.4;cursor:default;background:transparent}',
            '.mopsUserEdit[data-mops-running="1"]{opacity:.82}',
            '.mopsUserEdit[data-mops-running="1"]:hover{opacity:1}',
            // 0.79.1：focus-visible 必须用高对比前景令牌；border-l2 在浅色只有 10% 黑、
            // 深色只有 12% 白，焦点环对比度不足 3:1（实测浅 1.2:1 / 深 1.5:1）。
            '.mopsUserRevert:focus-visible,.mopsUserEdit:focus-visible,.mopsPendingWithdraw:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,var(--dsw-alias-label-primary,#4d6bfe));outline-offset:1px}',
            // 0.79.0：pending steering 的撤回按钮同样与官方 Copy 分隔，避免误触。
            '.mopsPendingWithdraw{margin-left:10px;position:relative}',
            '.mopsPendingWithdraw::before{content:"";position:absolute;left:-9px;top:50%;transform:translateY(-50%);width:1px;height:14px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.28));pointer-events:none}',
            // 0.18.0：用户反馈「点时间图标也会回撤」——根因不是绑定错误，而是
            // 我们的按钮被 appendChild 到宿主 .actions 行末尾，而该行在
            // data-clock="start"（用户消息）时第一个子元素就是**时间文本**：
            //   [时间文本 padding-right:12px] 8px [复制] 8px [回滚][编辑][分叉]
            // 触屏上 28px 按钮的命中区紧贴时间文本，点时间很容易滑到回滚上。
            // 修：给插件按钮组加一道**视觉与命中分隔**（左侧细线 + 额外间距），
            // 让"消息元信息（时间/复制）"和"破坏性操作"在视觉上分成两组。
            '.mopsUserRevert[data-mops-first="1"]{margin-left:10px;position:relative}',
            '.mopsUserRevert[data-mops-first="1"]::before{content:"";position:absolute;left:-9px;top:50%;transform:translateY(-50%);width:1px;height:14px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.28));pointer-events:none}',
            '.mopsUserActionsRow{height:28px;display:flex;align-items:center;gap:8px;margin-left:-6px}',
            '@media (hover:none){.mopsUserActionsRow{opacity:1}}',
          ].join('')
          document.head.appendChild(tag)
        }
      } catch {
        /* style 注入失败不影响功能 */
      }
      return install
    }

    // ══ 85-sidebar · 斜杠命令（undo/redo）+ locale 适配 ══

    // --- apply ------------------------------------------------------------------

    function adoptLocale(locale, ctx) {
      if (!locale) return
      __locale = locale
      try {
        if (typeof locale.register === 'function') {
          ctx.effect(() => locale.register(NS, { zh: zhDict, en: enDict }))
        }
      } catch {
        /* namespace already registered: keep existing copy */
      }
    }

    // ═══ 0.9.3 /undo —— opencode 招牌交互 ═════════════════════════════════════
    //
    // 「我说的那句话不对」→ 一个命令 → 消息从 transcript 消失 + 原文回输入框。
    // 走**官方斜杠命令管线**（`ctx.inputTriggers.registerSource`），不自己劫持键盘，
    // 因此：菜单分组、搜索、Enter 裁决、composer 状态机全部由宿主负责。
    //
    // 契约（dsh-client-ui-input-trigger/lib/types/client/contract.d.ts）：
    //   registerSource({ trigger:'/', name, candidates(session,req), onPick(pick),
    //                     matchEnter?(session,line,signal,envelope) })
    //   PickOutcome = {claim} | {insert} | {text,continue?} | 'handled' | undefined
    //   undefined = 「不是我的」，交回管线；'handled' = 已消费，**不要**当成消���发出去。
    var UNDO_CANDIDATES = [
      { name: 'undo', value: 'undo', icon: 'undo' },
      { name: 'redo', value: 'redo', icon: 'redo' },
    ]
    var __undoSourceName = 'message-ops'

    /**
     * 找到当前会话里最后一条**可回滚**的用户消息。
     *
     * ⚠️ 必须挑 surface 上的那一条。`restore` 是「重放」语义 → 原件被遮蔽、副本带**新 seq**
     * 落在日志尾部。若无脑取最后一条，就会挑到那个副本，而副本不在模型 surface 上，
     * 服务端会以 `surface replace: start seq N not found in surface` 拒绝（实测）。
     * 回滚的前提就是「目标在 surface 上」，所以先筛 visible。
     */
    var lastRevertable = (cacheArg, currentSidArg) => {
      // 参数可选：生产调用零参（读全局），测试可注入以便真执行会话守卫。
      const cache = cacheArg || (__peekRowsCache ? __peekRowsCache() : null)
      if (!cache || !Array.isArray(cache.rows)) return null
      // 0.32.2：缓存必须属于当前会话。切会话后首次取数失败时 rowsCache 仍是
      // 上一个会话（fetchRows 的 catch 不改写缓存），旧实现会把 A 的 seq 写到
      // B 的 /revert 请求上 —— B 中同号若恰是真实用户消息就会被误回撤。
      // refillComposer 早就有这条闸；/undo 是唯一漏网的读缓存入口。
      const now = bareSessionId(currentSidArg !== undefined ? currentSidArg : __currentSessionId)
      if (!now || bareSessionId(cache.sid) !== now) return null
      // 0.11.3：必须同时排除 shadowed。只用 visible 会在「回滚刚落盘、索引还没刷新」
      // 的窗口里再次选中已被遮蔽的 seq → 服务端 409
      // `surface replace: start seq N not found in surface`（实测 2026-10-25）。
      // 0.27.0：目标必须是**真实用户输入**。回撤落盘后最后一条可见节点是 marker
      // 自己（system/message），旧实现会把它当目标 → /undo 必 409；注入行
      // （role:'user' + source.kind!=='user'）与助手消息同样不该成为回撤目标。
      return pickRevertTarget(cache.rows)
    }

    /** 执行 undo/redo。返回 true 表示确实动过盘。 */
    /** __currentSessionId 来自 DOM dataset，可能带 `session-` 前缀；API 只要裸 uuid。 */
    var bareSessionId = id => String(id || '').replace(/^session-/, '')
    /** 写盘成功后的统一收尾：通知、刷新、重放隐藏。 */
    /**
     * 写盘成功后的统一收尾。
     *
     * ⚠️ `rawSid` 必须是**带 `session-` 前缀**的 id：`uiWorkspace.openSession`
     * 内部 `sessions.retain(bare)` 只认 `session-<uuid>`（manager.js resolveTarget），
     * 传裸 uuid 会抛 `unknown session <bare>` —— 而外层 `catch { }` 静默吞掉，
     * 结果「视图重建」这条路径**从来没生效过**，只剩 150/700/1600ms 的 DOM 打补丁。
     * 本文件其它调用点（对话框 :403、:684、:858、:1229）传的都是带前缀的，
     * 只有 /undo /redo 因为先 `bareSessionId` 而传错。
     */
    var afterWrite = (rawSid, okMsg, level) => {
      notifyDone(okMsg, level)
      // emitChanged = 作废消息读缓存 + 清 rowsCache TTL + 广播 CHANGED
      // （dock 重拉 / 已打标 seq 摘牌），一次写只做一次。
      emitChanged()
      // 0.48.2：写完成时用户可能已经切到别的会话 —— 此时不能把界面**拉回**旧会话。
      // `safeOpenSession` 是全局导航动作（`uiWorkspace.openSession`），不判当前会话
      // 就会在慢请求落定时抢走用户正在看的会话。仍停在同一会话才重建视图；
      // 当前会话未知（dock 未挂载/老宿主）时保持旧行为。
      const stillHere = !__currentSessionId || bareSessionId(__currentSessionId) === bareSessionId(rawSid)
      // 0.26.0：统一走 safeOpenSession。原实现只在 __MOPS_DEBUG 下才 warn，
      // 而这段注释本身就把「静默吞掉 → 视图重建从未生效」写成了事故档案 ——
      // 现在无条件 warn（排障时不必先知道要开哪个开关）。
      if (stillHere) safeOpenSession(rawSid, 'after-write')
      const bare = bareSessionId(rawSid)
      // 0.25.0（手感）：三连 [150,700,1600] → 立即一次（__refreshSurface 自带
      // 300ms 尾随防抖）。视图重建后的「重算隐藏」兜底必须留，只是不再白等 1.6s。
      if (__refreshSurface) __refreshSurface(bare)
    }

    /**
     * 回填 composer（opencode 语义：回滚后把被删掉的那句原文还给输入框）。
     *
     * 0.9.6 统一出口 —— 此前「5 个入口只有 2 个回填」的事故史见 README「历史事故记录」#5。
     *
     * 0.11.3 修「回滚成功但输入框还是空的」：
     *   宿主 `inputActions.setDraft()` **只改编辑器，不落 localStorage**；
     *   只有 `persistDraft()`（→ 内部 persistCurrentDraft）才写
     *   `dsh.conversation.<sessionId>`。而所有回滚入口紧接着都调
     *   `openSession()` 重挂会话视图，挂载时 shell 会
     *   `setDraft(readConversationDraft(sessionId))` —— 从 localStorage 重读。
     *   于是刚回填的文本被旧草稿（常见为空）覆盖回去，用户看到的就是空输入框。
     *   修法：回填后立刻 `persistDraft()` 落盘，让重建读到的就是同一份草稿。
     *
     * 取文本规则：rowsCache 里 seq <= boundary 的最后一条带 fullText 的行。
     *   - /undo        → boundary 就是被回滚的那条用户消息 → 取到它自己 ✓
     *   - AI 时钟按钮  → boundary 是 AI 消息 seq → 取到它之前那条用户消息 ✓
     * 会话不匹配时直接放弃（不跨会话写，避免串台）。
     */
    /**
     * 回滚成功后立刻把本地行缓存标成已遮蔽（0.17.0 · 冲突 C2）。
     *
     * 为什么必须做：回滚成功后到视图刷新完成之间有一个窗口期，
     * `rowsCache.rows[*].shadowed` 还是旧值。此时用户再点同一行按钮
     * （或另一行更靠后的），`runUserRevert` 会拿**已被遮蔽的 seq** 去
     * POST /revert → 服务端 409 `start seq N not found in surface`。
     *
     * 原先只有 `/undo` 路径（`runUndo`）做了这件事，按钮路径漏了 ——
     * 同一语义两套实现、其中一套少了护栏。这里抽成共享函数，两条路径都调。
     *
     * @param boundarySeq - 本次回滚/编辑的目标 seq；>= 它的都已不可再回滚
     * @param exactSeqs - 服务端回传的**精确**遮蔽集（0.65.0）。给了就只标这些行：
     *   `>= boundary` 只是客户端猜测，服务端规划会跳过 marker / 非 surface 节点，
     *   猜测集与真实集不一致时会把没被回滚的行也显示成「已回滚」。
     * @param kind - 遮蔽归属：`'edit'` = 本插件编辑替换；缺省/`'revert'`/未知值
     *   一律回退为回滚/删除语义（旧调用兼容）。命中行同步写入
     *   `editShadowed` / `ownShadowed`，面板的 `shadowKindOf` 才能与权威 payload 一致。
     */
    var markRowsShadowedFrom = (boundarySeq, exactSeqs, kind) => {
      const cache = __peekRowsCache ? __peekRowsCache() : null
      if (!cache || !Array.isArray(cache.rows)) return
      const exact = Array.isArray(exactSeqs) ? new Set(exactSeqs) : null
      const isEdit = kind === 'edit'
      for (const r of cache.rows) {
        if (!r || typeof r.seq !== 'number') continue
        if (!(exact ? exact.has(r.seq) : r.seq >= boundarySeq)) continue
        r.shadowed = true
        if (isEdit) {
          r.editShadowed = true
          r.ownShadowed = false
        } else {
          r.ownShadowed = true
          r.editShadowed = false
        }
      }
      cache.at = 0
    }

    var refillComposer = (rawSid, boundarySeq) => {
      try {
        const cache = __peekRowsCache ? __peekRowsCache() : null
        if (!cache || !Array.isArray(cache.rows)) return false
        const want = bareSessionId(rawSid)
        if (bareSessionId(cache.sid) !== want) return false
        const rows = cache.rows.filter(r => r && typeof r.seq === 'number' && r.seq <= boundarySeq && r.fullText)
        if (!rows.length) return false
        const text = rows[rows.length - 1].fullText
        // ── 0.14.0（回填失效修复）────────────────────────────────────────────
        // 旧实现：`__inputActions.setDraft(text)` + `persistDraft()`，然后调用方
        // **紧接着** `openSession(sid)` 重建整个会话视图。重建会卸载并重挂
        // 编辑器，新挂载走 `readConversationDraft(sid)` 从 localStorage 初始化 ——
        // 也就是说「回填」实际取决于 persistDraft 是否成功落盘，而再叠上
        // `bindDraftPersistence` 的时序（见 0.13.1 MED-4），失败时
        // 用户看到「已回滚」却拿不到原文。
        //
        // 唯一无竞态的路径：**直接写宿主的草稿存储键**（writeSessionDraft），
        // 与 fork 回填同一机制。它是 openSession 之后读到的权威值，不依赖
        // 编辑器是否已挂载、也不依赖 inputActions 此刻绑在哪个会话上。
        const persisted = writeSessionDraft(rawSid, text)
        // 再尽力更新活着的编辑器（视图没重建的路径，例如 dock 内联恢复）。
        // 0.24.0 P4：按 rawSid 取该会话自己的 InputActions；取不到就跳过 ——
        // 绝不能用别的会话的编辑器，那会把原文写进用户正在看的另一个会话。
        let editorSet = false
        const liveActions = inputActionsFor(rawSid)
        if (liveActions && typeof liveActions.setDraft === 'function') {
          try {
            liveActions.setDraft(text)
            editorSet = true
          } catch (e) {
            console.warn('[message-ops] setDraft failed:', e)
          }
        }
        // 诚实返回：落盘成功（openSession 后必能读到）或活着编辑器已更新，任一即为真。
        // 不再用 `|| true` —— 那会让调用方永远看不到失败。
        return persisted || editorSet
      } catch (e) {
        // 原来这里 `catch {}` 完全静默 —— 失败了连痕迹都没有，排查时看不到
        console.warn('[message-ops] setDraft failed:', e)
        return false
      }
    }

    /**
     * /undo —— 回滚最后一条**在模型 surface 上**的用户消息，原文回填输入框。
     * 目标必须是 surface 上的那条：restore 是「重放」语义，副本带新 seq 落在日志
     * 尾部但不在 surface 上，服务端会以 `surface replace: start seq N not found in surface` 拒绝。
     */
    var runUndo = () => {
      const rawSid = __currentSessionId
      const sid = bareSessionId(rawSid)
      if (!sid) {
        notifyDone(__t('undo.none') || '没有可回滚的消息', 'error')
        return false
      }
      const target = lastRevertable()
      if (!target) {
        notifyDone(__t('undo.none') || '没有可回滚的消息', 'error')
        return false
      }
      // 0.66.0（opencode 对齐）：/undo 与按钮路径同一语义 —— 先 stage（~5ms 返回），
      // 界面立刻截断；提交由「发消息前（agent/pre-step）/ 定时器」或显式提交触发。
      // 旧服务端没有 stage 能力时（404/405）退回直接写，行为与 0.65.0 完全一致。
      postStageOrDirect(sid, target.seq)
        .then(async r => {
          // postStageOrDirect 已返回解析后的结果（不是 Response），不要再 readOpsJson。
          if (!r.ok) throw opsError(r.status, r.data)
          // 0.11.3：立刻把本行标成已遮蔽，否则 afterWrite 的异步刷新窗里
          // 再点一次 /undo 仍会选中同一个 seq → 409。
          markRowsShadowedFrom(target.seq, r.data && r.data.shadowedSeqs, 'revert')
          // 与 opencode 的 `/undo` 一致：回滚那一刻就把原文放回输入框（而不是等提交）。
          // 撤销（stage/cancel）后文本留在编辑器里 —— opencode 的 `/redo` 同样不清空。
          const filled = refillComposer(rawSid, target.seq)
          if (filled) focusComposerAfterWrite(rawSid)
          const stagedNote = r.data && r.data.staged === true ? __t('undo.staged') : ''
          afterWrite(rawSid, stagedNote || (filled ? __t('undo.done.undo') : __t('done.revertNoRefill')), filled ? undefined : 'warn')
        })
        .catch(reason => notifyDone(errText(reason, __t('errorPrefix')), 'error'))
      return true
    }

    /**
     * /redo —— 恢复**最新一条未恢复的 marker**。
     *
     * ⚠️ 0.9.5 修正：先前把 `lastRevertable()`（用户**消息** seq）传给 /restore，
     * 但 `opsRestore` 走 `planRestore(events, restoreSeq)` —— 它要的是 **marker seq**
     * （dock 传的 row.seq 就来自 activeMarkers）。传消息 seq 会找不到 marker 空转。
     *
     * 在途闸（0.51.1）：连按两次 /redo 会发两个 POST —— 第一个已把 marker 恢复，
     * 第二个必然撞上服务端「marker already restored / superseded」的 409，用户白
     * 吃一条错误 toast。用模块级布尔（斜杠管线直接调用，没有组件实例），`finally`
     * 复位；在途期间再次触发直接忽略。GET /messages 也在这段窗口内，故首次调用
     * 一进来就置位，失败/无 marker 的早退同样经 `finally` 释放。
     */
    var __redoBusy = false
    var runRedo = () => {
      if (__redoBusy) return false
      const rawSid = __currentSessionId
      const sid = bareSessionId(rawSid)
      if (!sid) return false
      __redoBusy = true
      // 0.66.5（G1 / F19，对齐 opencode 的 `unrevert()`）：/redo 的首要语义是
      // **取消尚未提交的回滚**。stage 还在（尚未写日志）时，取消是免费的；
      // 旧实现只找「已提交的 marker」，于是「点回撤 → 点 /redo」什么都不发生。
      fetchMessagesJson('/api/message-ops/messages?sessionId=' + encodeURIComponent(sid))
        .then(d => {
          if (!d || !d.ok) throw new Error((d && d.error) || 'messages unavailable')
          if (d.stage) {
            return postStageCancel(sid).then(r => {
              if (!r.ok) throw opsError(r.status, r.data)
              afterWrite(rawSid, __t('undo.done.rewind'))
            })
          }
          const markers = activeMarkers(d.messages || [])
          if (!markers.length) {
            notifyDone(__t('undo.none.redo') || '没有可恢复的回滚', 'error')
            return null
          }
          const mk = markers[markers.length - 1] // 最新一条未恢复标记
          return postWithLockRetry(
            '/api/message-ops/restore',
            { sessionId: sid, seq: mk.seq },
            { opId: newOpId() },
          ).then(r => {
            if (!r.ok) throw opsError(r.status, r.data)
            // afterWrite 契约：rawSid 必须带 session- 前缀（传裸 uuid 会抛
            // `sessions.retain: unknown session` 并被外层 catch 静默吞掉）
            afterWrite(rawSid, __t('undo.done.redo'))
          })
        })
        .catch(reason => notifyDone(errText(reason, __t('errorPrefix')), 'error'))
        .finally(() => {
          __redoBusy = false
        })
      return true
    }

    var runUndoRedo = kind => (kind === 'redo' ? runRedo() : runUndo())

    /** 注册 /undo /redo 到官方斜杠管线。服务缺失时安静 no-op。 */
    // 0.80.21：斜杠源注册状态按「服务实例 + active apply 计数」管理（与注入器的
    // 模块实例判重 / 0.80.5 共享资源计数同模式）。旧实现是模块级一次性布尔：
    // 纯卸载只释放了 source，布尔却永久为 true → 同模块重新启用后 /undo /redo
    // 再也不注册；双 ctx 共享时第一个卸载也会把第二个仍在用的 source 摘掉。
    var __undoReg = null
    var doRegisterUndoSlash = (ctx, it) => {
      if (!it || typeof it.registerSource !== 'function') return
      let reg = __undoReg
      if (!reg || reg.service !== it) {
        try {
          const source = {
            trigger: '/',
            name: __undoSourceName,
            order: 20,
            showGroupTitle: true,
            // ⚠️ 必须返回 **Promise**：宿主在 InputTriggerController.fetchCandidates 里
            //    直接 `source.candidates(...).then(...)`，同步返回数组会抛
            //    `source.candidates(...).then is not a function`，整个菜单静默失效。
            candidates: async (session, req) => {
              const q = String((req && req.query) || '')
                .trim()
                .toLowerCase()
              return UNDO_CANDIDATES.filter(c => !q || c.name.includes(q)).map(c => ({
                name: c.name,
                icon: c.icon,
                label: c.name === 'undo' ? __t('undo.label') || '回滚上一条消息' : __t('redo.label') || '恢复上一条被回滚的消息',
                description:
                  c.name === 'undo'
                    ? __t('undo.desc') || '移除最后一条用户消息，原文回填输入框'
                    : __t('redo.desc') || '把回滚掉的消息重新放回对话',
                value: c.value,
              }))
            },
            onPick: pick => {
              const v = pick && pick.candidate && pick.candidate.value
              if (v !== 'undo' && v !== 'redo') return undefined
              runUndoRedo(v)
              return 'handled'
            },
            // Enter 直接执行：`/undo` 不必先在菜单里选中
            matchEnter: (session, line) => {
              const t = String(line || '')
                .trim()
                .toLowerCase()
              if (t !== '/undo' && t !== '/redo') return undefined
              runUndoRedo(t === '/redo' ? 'redo' : 'undo')
              return 'handled'
            },
          }
          const dispose = it.registerSource(source)
          reg = {
            service: it,
            dispose: typeof dispose === 'function' ? dispose : null,
            owners: 0,
          }
          __undoReg = reg
        } catch (e) {
          if (window.__MOPS_DEBUG) console.warn('[message-ops] /undo 注册失败:', e)
          return
        }
      }
      reg.owners += 1
      let released = false
      const release = () => {
        if (released) return
        released = true
        reg.owners -= 1
        if (reg.owners > 0) return
        if (__undoReg === reg) __undoReg = null
        if (reg.dispose) {
          try {
            reg.dispose()
          } catch (e) {
            if (window.__MOPS_DEBUG) console.warn('[message-ops] /undo 注销失败:', e)
          }
        }
      }
      try {
        if (ctx && typeof ctx.effect === 'function') {
          ctx.effect(() => release)
          return
        }
      } catch (e) {
        if (window.__MOPS_DEBUG) console.warn('[message-ops] /undo 生命周期挂接失败:', e)
      }
      // 极简宿主没有 effect：保留旧行为（不自动清理，避免注册了却立刻作废）
      reg.owners = Math.max(reg.owners, 1)
    }

    var registerUndoSlash = ctx => {
      // ⚠️ cordis 的 inject 回调**第一个参数是服务本身**，不是 ctx。
      //    早先写成 `registerUndoSlash(sub.ctx || sub)` → 在服务对象上找 .get
      //    必然是 undefined → 静默不注册（表现为 /undo 根本不出现）。
      const it = typeof ctx.get === 'function' ? ctx.get('inputTriggers') : null
      if (it) {
        doRegisterUndoSlash(ctx, it)
        return
      }
      try {
        // ⚠️ cordis inject 回调收到的是**注入命名空间**，服务在其同名字段下
        //    （与本文件 `ctx.inject(['uiWorkspace'], sub => sub.uiWorkspace || sub)` 同模式）。
        //    直接把 sub 当服务用会抛 `cannot get property "registerSource" without inject`。
        ctx.inject(['inputTriggers'], sub => {
          doRegisterUndoSlash(ctx, sub && (sub.inputTriggers || sub))
        })
      } catch (e) {}
    }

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
    /** 5 分钟兜底刷新（每次重拉后续约，不是一次性 setTimeout）。 */
    var TRASH_REFRESH_MS = 300000
    /** 失败后自动重试延迟（单 timer，成功后清除；与 5 分钟兜底/3s 回焦节流独立）。 */
    var TRASH_RETRY_MS = 10000
    /** 共享条目快照的新鲜窗口：偏好切换/重挂时复用，避免重复请求 `/session/trash`。 */
    var TRASH_STORE_FRESH_MS = 5000
    /** 回焦/回页刷新的最小间隔：避免焦点风暴与标签页抖动触发请求风暴（2–5s 量级）。 */
    var TRASH_RESUME_THROTTLE_MS = 3000
    /** 偏好缓存：设置分区已移除，默认用浮层胶囊（0.54.0 的形态），保证无会话时也能进回收站。 */
    var __uiPrefs = { v: 1, trashLocation: 'floating' }
    /** 是否已至少完成一次 `/prefs` 读取（失败也置 true，回退默认 floating）。 */
    var __uiPrefsLoaded = false
    /** 在途的 `/prefs` 请求：同时挂载的多个入口共享同一发，避免双份请求。 */
    var __uiPrefsInflight = null

    /** 旧偏好 `settings`（入口在设置页）随分区移除，按浮层胶囊兜底。 */
    function normalizeTrashLocation(value) {
      if (!value || TRASH_LOCATIONS.indexOf(value) < 0) return null
      return value === 'settings' ? 'floating' : value
    }

    /** 当前偏好（同步读缓存；组件用 `useUiPrefs()` 订阅变化）。 */
    function uiPrefs() {
      return __uiPrefs
    }

    /** 偏好是否已经完成首次读取（组件据此决定要不要按默认值提前拉取回收站）。 */
    function uiPrefsLoaded() {
      return __uiPrefsLoaded
    }

    /** 读偏好（GET /prefs）；失败保留缓存，不抛给 UI；并发调用共享同一发请求。 */
    async function loadUiPrefs() {
      if (__uiPrefsInflight) return __uiPrefsInflight
      const request = (async () => {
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
        } finally {
          __uiPrefsLoaded = true
        }
      })()
      __uiPrefsInflight = request
      try {
        return await request
      } finally {
        if (__uiPrefsInflight === request) __uiPrefsInflight = null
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
      __uiPrefsLoaded = true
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
        // 只有偏好变化（或无 kind 的旧事件）才重读 /prefs；删会话/回滚等广播
        // 由各自的订阅者处理，这里重读只会多打一发 GET。
        const onChanged = event => {
          const detail = event && event.detail
          if (detail && detail.kind && detail.kind !== 'prefs') return
          refresh()
        }
        window.addEventListener(CHANGED_EVENT, onChanged)
        // 只在「偏好变化」的广播上重读：回收站的增删由 `useTrashEntries` 订阅并重读，
        // 两处都订阅会让一次广播变成两次防抖投递（胶囊测试实测 2 ≠ 1）。
        const offXtab = subscribeXtabChanges(change => {
          const hasPrefs =
            change &&
            (change.kind === 'prefs' ||
              (Array.isArray(change.kinds) && change.kinds.indexOf('prefs') >= 0))
          if (!hasPrefs) return
          refresh()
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
      return normalizeTrashEntries(r.data.entries)
    }

    /**
     * 过滤畸形回收站条目（0.80.6）：服务端响应 / 旧缓存里的 null、非对象、
     * 缺少可操作 trashId 的条目会让 TrashRows 渲染抛错，或被当成可点击的死行。
     * @param {*} entries 响应 `entries` 字段
     * @returns {Array<object>}
     */
    function normalizeTrashEntries(entries) {
      if (!Array.isArray(entries)) return []
      const out = []
      for (const item of entries) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const id = item.trashId
        if (!((typeof id === 'string' && id !== '') || (typeof id === 'number' && Number.isFinite(id)))) continue
        // 0.80.8：标题/会话 id/状态/到期时间等字段也必须可渲染 —— 对象值直接交给
        // React 会抛「Objects are not valid as a React child」，非法 expiresAt 会
        // 让 new Date(...).toLocaleDateString() 抛错。统一收敛为安全标量。
        const text = value => (typeof value === 'string' ? value : undefined)
        out.push({
          ...item,
          trashId: id,
          title: text(item.title),
          sessionId: text(item.sessionId),
          state: text(item.state),
          expiresAt: typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) ? item.expiresAt : undefined,
          cascadeOf: text(item.cascadeOf),
          corrupt: item.corrupt === true,
          purgePending: item.purgePending === true,
        })
      }
      return out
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
    // ── 0.80.3（P2-8）：共享条目存储 ────────────────────────────────────────
    // 旧实现每个挂载的 hook 各自拉一次 `/session/trash`、各自挂 5 分钟一次性定时器；
    // 回收站胶囊与侧栏入口同时挂载 → 双份请求。同时入口组件即使当前位置不匹配，
    // 也在顶部无条件调用 hook → 两个位置都白拉一次。这里改为：
    //   · 条目存在模块级共享存储（快照 + 单飞请求 + 5s 新鲜窗口）；
    //   · 只有 enabled=true 的入口（当前偏好所在位置）才订阅事件 / 排兜底定时器；
    //   · 兜底刷新每次重拉后续约下一个 5 分钟；
    //   · 订阅者归零时解绑事件 / 关闭跨页通道 / 清掉定时器。
    var __trashStore = {
      entries: [],
      state: 'idle',
      error: null,
      loadedAt: 0,
      inflight: null,
      queuedForce: null,
      subscribers: new Set(),
      timer: null,
      retryTimer: null,
      listeners: null,
      lastResumeAt: 0,
    }

    function clearTrashRetry() {
      if (__trashStore.retryTimer != null) {
        clearTimeout(__trashStore.retryTimer)
        __trashStore.retryTimer = null
      }
    }

    function armTrashRetry() {
      if (__trashStore.retryTimer != null || __trashStore.subscribers.size === 0) return
      __trashStore.retryTimer = setTimeout(() => {
        __trashStore.retryTimer = null
        if (__trashStore.subscribers.size === 0) return
        void loadTrashEntriesShared({ force: true })
      }, TRASH_RETRY_MS)
    }

    function trashSnapshot() {
      return { entries: __trashStore.entries, state: __trashStore.state, error: __trashStore.error }
    }

    function notifyTrashSubscribers() {
      const snapshot = trashSnapshot()
      for (const notify of Array.from(__trashStore.subscribers)) {
        try {
          notify(snapshot)
        } catch {
          /* 单个订阅者渲染失败不影响其它入口 */
        }
      }
    }

    /** 拉取回收站条目：并发共享单飞；force 绕过新鲜窗口（广播/兜底/手动 reload）。 */
    function loadTrashEntriesShared(options) {
      const force = !!(options && options.force)
      if (__trashStore.inflight) {
        if (!force) return __trashStore.inflight
        // 单飞进行中收到强制刷新（写盘广播/兜底/手动 reload）：不能直接复用旧请求，
        // 否则旧快照落地后这次强制刷新被吞掉，新条目要等 5 分钟兜底或下一次事件。
        if (__trashStore.queuedForce) return __trashStore.queuedForce
        const prior = __trashStore.inflight
        const queued = prior
          .catch(() => {})
          .then(() => {
            if (__trashStore.queuedForce === queued) __trashStore.queuedForce = null
            if (__trashStore.inflight === prior) __trashStore.inflight = null
            return loadTrashEntriesShared({ force: true })
          })
        __trashStore.queuedForce = queued
        return queued
      }
      if (
        !force &&
        __trashStore.loadedAt > 0 &&
        Date.now() - __trashStore.loadedAt < TRASH_STORE_FRESH_MS
      ) {
        return Promise.resolve(__trashStore.entries)
      }
      const request = (async () => {
        try {
          const next = await fetchTrashEntries()
          __trashStore.entries = next
          __trashStore.state = 'ready'
          __trashStore.error = null
          __trashStore.loadedAt = Date.now()
          clearTrashRetry()
          notifyTrashSubscribers()
          return next
        } catch (reason) {
          __trashStore.state = 'error'
          __trashStore.error = errText(reason, __t('errorPrefix'))
          armTrashRetry()
          notifyTrashSubscribers()
          return __trashStore.entries
        }
      })()
      __trashStore.inflight = request
      request.finally(() => {
        if (__trashStore.inflight === request) __trashStore.inflight = null
      })
      return request
    }

    /** 排程下一次 5 分钟兜底刷新；每次到点重拉完成后续约。 */
    function armTrashFallback() {
      if (__trashStore.timer != null || __trashStore.subscribers.size === 0) return
      __trashStore.timer = setTimeout(() => {
        __trashStore.timer = null
        if (__trashStore.subscribers.size === 0) return
        void loadTrashEntriesShared({ force: true }).then(() => {
          if (__trashStore.subscribers.size > 0) armTrashFallback()
        })
      }, TRASH_REFRESH_MS)
    }

    /** 共享存储的订阅/退订：第一个订阅者绑定窗口事件，最后一个解绑并清理定时器。 */
    function retainTrashStore(notify) {
      __trashStore.subscribers.add(notify)
      if (__trashStore.subscribers.size === 1) {
        const onChanged = event => {
          const detail = event && event.detail
          if (detail && detail.kind === 'prefs') return
          void loadTrashEntriesShared({ force: true })
        }
        // 0.80.13：外部/直连 `POST /session/delete` 不经过插件事件总线；页面重新获得
        // 焦点、标签页回到可见或 bfcache 恢复（pageshow）时，若共享 store 已有订阅且
        // 不是首次加载在途，按最小间隔节流强制重拉一次 `/session/trash`。
        const onResume = () => {
          if (__trashStore.subscribers.size === 0) return
          if (__trashStore.loadedAt === 0 && __trashStore.state === 'idle' && __trashStore.inflight) return
          const now = Date.now()
          if (__trashStore.lastResumeAt > 0 && now - __trashStore.lastResumeAt < TRASH_RESUME_THROTTLE_MS) return
          __trashStore.lastResumeAt = now
          void loadTrashEntriesShared({ force: true })
        }
        const doc = typeof document !== 'undefined' ? document : null
        const onVisibility = () => {
          if (!doc) return
          if (doc.visibilityState === 'hidden' || doc.hidden === true) return
          onResume()
        }
        window.addEventListener(CHANGED_EVENT, onChanged)
        window.addEventListener(SESSION_EVENT, onChanged)
        window.addEventListener('focus', onResume)
        window.addEventListener('pageshow', onResume)
        if (doc && typeof doc.addEventListener === 'function') {
          doc.addEventListener('visibilitychange', onVisibility)
        }
        const offXtab = subscribeXtabChanges(change => {
          if (change && change.kind === 'prefs') return
          void loadTrashEntriesShared({ force: true })
        })
        __trashStore.listeners = { onChanged, offXtab, onResume, onVisibility, doc }
        armTrashFallback()
        // 0.80.16：失败态下最后一个订阅者卸载会清掉 10s retry timer；若在 5s
        // 新鲜窗口内重挂载，loadTrashEntriesShared() 会直接返回缓存错误快照而不
        // 发请求，必须在这里补回自动重试，否则只剩 5 分钟兜底。
        if (__trashStore.state === 'error') armTrashRetry()
      }
      let released = false
      return () => {
        if (released) return
        released = true
        __trashStore.subscribers.delete(notify)
        if (__trashStore.subscribers.size > 0) return
        const listeners = __trashStore.listeners
        __trashStore.listeners = null
        if (listeners) {
          window.removeEventListener(CHANGED_EVENT, listeners.onChanged)
          window.removeEventListener(SESSION_EVENT, listeners.onChanged)
          window.removeEventListener('focus', listeners.onResume)
          window.removeEventListener('pageshow', listeners.onResume)
          if (listeners.doc && typeof listeners.doc.removeEventListener === 'function') {
            listeners.doc.removeEventListener('visibilitychange', listeners.onVisibility)
          }
          if (listeners.offXtab) listeners.offXtab()
        }
        __trashStore.lastResumeAt = 0
        if (__trashStore.timer != null) {
          clearTimeout(__trashStore.timer)
          __trashStore.timer = null
        }
        clearTrashRetry()
      }
    }

    /**
     * 回收站条目 hook。
     * @param {boolean} [enabled] 只有当前位置的入口传 true：false 时既不订阅也不请求
     *   （hook 仍无条件调用，满足 React hooks 顺序约束）。
     */
    function useTrashEntries(enabled) {
      const active = enabled !== false
      const [snapshot, setSnapshot] = useState(() => trashSnapshot())
      const load = useCallback(() => loadTrashEntriesShared({ force: true }), [])
      useEffect(() => {
        if (!active) return undefined
        let alive = true
        const sync = next => {
          if (alive) setSnapshot(next)
        }
        sync(trashSnapshot())
        void loadTrashEntriesShared()
        const release = retainTrashStore(sync)
        return () => {
          alive = false
          release()
        }
      }, [active])
      return { entries: snapshot.entries, state: snapshot.state, error: snapshot.error, reload: load }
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
      const entries = normalizeTrashEntries(props && props.entries)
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
  },
})
