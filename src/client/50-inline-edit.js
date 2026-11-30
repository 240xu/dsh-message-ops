    // ══ 50-inline-edit · 就地编辑（气泡下、动作行上） ══
    const IE_STYLE_ID = 'dsh-message-ops-inline-edit-style'
    const IE_CLASS = 'mopsIeWrap'
    /** 当前打开的编辑器。宿主重建块时会换掉 DOM，靠它按 seq 重挂（文本不丢）。 */
    let inlineEdit = null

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
          '.mopsIeHint{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#8a8a8e)}',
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
     * 发送成功后不还原：那一行会被回撤重建，旧按钮已不在 DOM 里。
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

    /** 回撤已成功但发送被拒：文本放回该会话草稿（并更新活着的编辑器）。 */
    function stageDraft(rawSid, text) {
      try {
        writeSessionDraft(rawSid, text)
      } catch (e) {
        console.warn('[message-ops] writeSessionDraft failed:', e)
      }
      const live = inputActionsFor(rawSid)
      if (live && typeof live.setDraft === 'function') {
        try {
          live.setDraft(text)
        } catch (e) {
          console.warn('[message-ops] setDraft failed:', e)
        }
      }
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
     * @param deps - 可注入副作用（测试用：send / notify / running / stageDraft）
     */
    function openInlineEdit(btn, block, row, rawSidArg, deps) {
      const rawSid = rawSidArg || __currentSessionId
      if (!rawSid || !row) return
      const sid = bareSessionId(rawSid)
      const seq = row.seq
      if (!Number.isSafeInteger(seq)) return
      // 同一条再点铅笔 = 收起（幂等；不会叠出两个编辑区）
      if (inlineEdit && inlineEdit.seq === seq && inlineEdit.block === block) {
        closeInlineEdit()
        return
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

      const hint = document.createElement('div')
      hint.className = 'mopsIeHint'
      // D-3：回撤不是删除，原文仍在本地会话文件里。这句不能删。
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
      const send = (deps && deps.send) || sendEditAndRevert
      const notify = (deps && deps.notify) || notifyDone
      const stash = (deps && deps.stageDraft) || stageDraft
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
        // 0.32.2：回撤步必须有超时。sendEditAndRevert 明令不许依赖模块级 helper
        // （它能被单独抽取执行），所以超时通过 deps.fetch 注入；saving 才不会
        // 因为后端挂起而永久为 true（按钮 aria-disabled + textarea readOnly）。
        const result = await send({
          sessionId: sid,
          rawSessionId: rawSid,
          seq: seq,
          text: text,
          deps: { fetch: (url, init) => fetchWithTimeout(url, init, 15000) },
        })
        saving = false
        if (result.ok) {
          notify(result.submitted ? __t('edit.doneSubmitted') : __t('edit.manual'))
          closeInlineEdit('sent')
          focusComposer()
          return
        }
        if (result.stage === 'send') {
          // 回撤已生效、视图已重建 —— 编辑区所在的节点很可能已经没了。
          // 不赌「浮层活过重建」：文本直接放回输入框，用户按回车即可重发。
          stash(rawSid, text)
          notify(__t('edit.sendFailed') + (result.reason || ''), 'warn')
          closeInlineEdit('sent')
          focusComposer()
          return
        }
        // 回撤失败（或参数非法）：编辑区与文本都必须保留。
        // 0.33.3（ui-live P2-3）：15s 超时的 AbortError message 是英文原文，
        // 走本地化超时文案（与面板同一口径），不把 "The operation was aborted." 摊给用户。
        const reasonText = /abort/i.test(String(result.reason || '')) ? __t('panel.timeout') : result.reason || ''
        fail((result.stage === 'revert' ? __t('edit.failed') : '') + reasonText)
        paint()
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
        if (e.key === 'Escape') {
          e.preventDefault()
          if (!saving) closeInlineEdit()
          return
        }
        if (e.target !== ta) return
        if (e.key !== 'Enter' || e.shiftKey) return
        // IME 组词中的 Enter 是选词，不是提交（keyCode 229 是旧引擎的组词信号）
        if (e.isComposing || e.keyCode === 229) return
        e.preventDefault()
        submit()
      })

      inlineEdit = { seq: seq, rawSid: rawSid, el: wrap, block: block, ta: ta, btn: btn || null, focused: false, sel: null, paint: paint, original: ta.value }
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
     * 会话切换或该行已不存在 → 关闭。
     */
    function rehydrateInlineEdit() {
      if (!inlineEdit) return
      // 只有「确实切到了另一个会话」才关；当前会话未知（测试/宿主尚未挂载）时不猜。
      if (__currentSessionId && inlineEdit.rawSid !== __currentSessionId) {
        // IE-13：切会话时编辑区会被摘掉。改过的文本必须落回**原会话**草稿，
        // 否则用户打了一半的字凭空消失（原先 detach 分支不保存）。
        const text = inlineEdit.ta ? inlineEdit.ta.value : ''
        if (text && text !== inlineEdit.original) stageDraft(inlineEdit.rawSid, text)
        closeInlineEdit('detach')
        return
      }
      if (inlineEdit.el.isConnected) return
      const target = Array.from(document.querySelectorAll('[data-chat-flow-kind="user"]')).find(
        b => b.getAttribute('data-mops-seq') === String(inlineEdit.seq),
      )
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
