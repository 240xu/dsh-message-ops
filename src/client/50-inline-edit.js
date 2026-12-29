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
          '.mopsIeText:focus{border-color:var(--dsw-alias-state-business-primary,#4d6bfe);box-shadow:0 0 0 2px rgba(77,107,254,.35);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 24%,transparent)}',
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
