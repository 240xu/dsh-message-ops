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
