    // ══ 86-session-delete · 侧栏「删除会话」两级确认对话框（0.62.0）════
    //
    // 为什么单独一个模块：侧栏菜单注入在 80-inject（DOM + MutationObserver），
    // 而这段交互需要独立的状态机（确认 → 输入标题 → 提交）、焦点陷阱与一次性样式，
    // 塞回注入器会让那个已经 1000+ 行的模块再长一圈。片段共用同一个 factory 闭包，
    // 所以这里直接复用 __t / fetchWithTimeout / readOpsJson / opsError / notifyDone /
    // emitChanged / trashIconMarkup —— 不新增任何跨片段 import。
    //
    // 两级确认的判据在服务端：`POST /session/delete` 要求 confirmTitle 精确等于
    // `session/info` 给出的标题（与面板 `/messages` 的 confirmTitle 同源）。这里
    // 前端提前挡住不一致输入只是省一次往返，服务端仍是最终裁判。

    var DELETE_DIALOG_ID = 'dsh-message-ops-delete-dialog'

    function ensureDeleteDialogStyle() {
      if (document.getElementById(DELETE_DIALOG_ID + '-style')) return
      var tag = document.createElement('style')
      tag.id = DELETE_DIALOG_ID + '-style'
      tag.textContent = [
        '.mopsDeleteScrim{position:fixed;inset:0;z-index:1100;display:flex;align-items:center;justify-content:center;background:rgba(15,17,21,.32)}',
        '.mopsDeleteBox{width:min(420px,calc(100vw - 32px));box-sizing:border-box;padding:18px;border-radius:12px;background:var(--dsw-alias-bg-raised,var(--dsw-alias-bg-base,#fff));color:var(--dsw-alias-label-primary,#0f1115);box-shadow:0 12px 32px rgba(0,0,0,.24);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28))}',
        '.mopsDeleteBox h3{margin:0 0 8px;font-size:15px;line-height:22px;font-weight:600}',
        '.mopsDeleteBody{margin:0 0 12px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#61666b);white-space:pre-wrap}',
        '.mopsDeleteExpected{display:block;margin:0 0 10px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-base,#f6f7f9);border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.24));font-size:13px;line-height:18px;word-break:break-word;user-select:text}',
        '.mopsDeleteHint{display:block;margin:0 0 6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}',
        '.mopsDeleteAck{display:flex;align-items:flex-start;gap:8px;margin:0 0 4px;font-size:13px;line-height:20px;cursor:pointer}',
        '.mopsDeleteAck input{margin:2px 0 0;flex:none;width:16px;height:16px;accent-color:var(--dsw-alias-state-error-primary,#ec1313)}',
        '.mopsDeleteAck:focus-within{outline:2px solid var(--dsw-alias-border-l2,#b8b8b8);outline-offset:2px;border-radius:6px}',
        '.mopsDeleteErr{margin:8px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#ec1313)}',
        '.mopsDeleteActions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}',
        '.mopsDeleteBtn{padding:6px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.4));background:transparent;color:inherit;font:inherit;font-size:13px;line-height:20px;cursor:pointer}',
        '.mopsDeleteBtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14))}',
        '.mopsDeleteBtn[data-primary="1"]{border-color:var(--dsw-alias-state-error-primary,#ec1313);color:var(--dsw-alias-state-error-primary,#ec1313)}',
        '.mopsDeleteBtn[data-primary="1"]:not([disabled]):hover{background:var(--dsw-alias-interactive-bg-hover-danger,rgba(236,19,19,.08))}',
        '.mopsDeleteBtn[disabled]{opacity:.5;cursor:default}',
      ].join('')
      document.head.appendChild(tag)
    }

    function closeSessionDeleteDialog() {
      var dlg = window.__mopsSessionDeleteDialog
      if (!dlg) return
      window.__mopsSessionDeleteDialog = null
      try {
        dlg.teardown()
      } catch {
        /* 已清理 */
      }
    }

    /**
     * 打开「删除会话」两级确认对话框。
     *
     * @param {{sessionId: string, trigger?: Element|null}} options 目标会话与唤起元素
     * @returns {void}
     */
    function openSessionDeleteDialog(options) {
      var sid = String((options && options.sessionId) || '').trim()
      if (!sid) return
      // 单例：重复点（菜单项被连点、或另一入口同时开）时先收掉旧对话框再开新的。
      closeSessionDeleteDialog()
      ensureDeleteDialogStyle()

      var trigger = (options && options.trigger) || null
      var step = 'load' // load → confirm → typing → busy
      var expected = ''
      var info = null
      var disposeIsolation = null

      var scrim = document.createElement('div')
      scrim.className = 'mopsDeleteScrim'
      scrim.setAttribute('data-dsh-message-ops-delete-dialog', '1')

      var box = document.createElement('div')
      box.className = 'mopsDeleteBox'
      box.setAttribute('role', 'dialog')
      box.setAttribute('aria-modal', 'true')
      box.setAttribute('aria-labelledby', DELETE_DIALOG_ID + '-title')
      box.setAttribute('aria-describedby', DELETE_DIALOG_ID + '-body')

      var title = document.createElement('h3')
      title.id = DELETE_DIALOG_ID + '-title'
      title.textContent = __t('menu.deleteSession')

      var body = document.createElement('p')
      body.id = DELETE_DIALOG_ID + '-body'
      body.className = 'mopsDeleteBody'

      var expectedEl = document.createElement('code')
      expectedEl.className = 'mopsDeleteExpected'
      expectedEl.setAttribute('aria-hidden', 'true') // 同一内容在 body 文案里出现

      var hint = document.createElement('span')
      hint.className = 'mopsDeleteHint'

      // 0.67.0（用户要求）：确认不再要求「把整个会话标题重新输入一遍」，改成
      // **一个勾选**。危险动作的安全带仍在：勾选前删除键 disabled，且服务端继续
      // 校验 `confirmTitle`（保留「对话框打开后会话被改名/替换」的陈旧目标保护）。
      var ackWrap = document.createElement('label')
      ackWrap.className = 'mopsDeleteAck'
      var input = document.createElement('input')
      input.type = 'checkbox'
      input.className = 'mopsDeleteInput'
      input.id = DELETE_DIALOG_ID + '-ack'
      var ackText = document.createElement('span')
      ackText.textContent = __t('delete.ack')
      ackWrap.appendChild(input)
      ackWrap.appendChild(ackText)

      var errEl = document.createElement('p')
      errEl.className = 'mopsDeleteErr'
      errEl.setAttribute('role', 'alert')
      errEl.style.display = 'none'

      var actions = document.createElement('div')
      actions.className = 'mopsDeleteActions'
      var cancelBtn = document.createElement('button')
      cancelBtn.type = 'button'
      cancelBtn.className = 'mopsDeleteBtn'
      cancelBtn.textContent = __t('delete.confirmCancel')
      var okBtn = document.createElement('button')
      okBtn.type = 'button'
      okBtn.className = 'mopsDeleteBtn'
      okBtn.setAttribute('data-primary', '1')
      actions.appendChild(cancelBtn)
      actions.appendChild(okBtn)

      box.appendChild(title)
      box.appendChild(body)
      box.appendChild(expectedEl)
      box.appendChild(hint)
      box.appendChild(ackWrap)
      box.appendChild(errEl)
      box.appendChild(actions)
      scrim.appendChild(box)

      function setError(text) {
        if (!text) {
          errEl.style.display = 'none'
          errEl.textContent = ''
          return
        }
        errEl.style.display = ''
        errEl.textContent = text
      }

      function render() {
        setError('')
        if (step === 'load') {
          body.textContent = __t('panel.loading')
          expectedEl.style.display = 'none'
          hint.style.display = 'none'
          ackWrap.style.display = 'none'
          okBtn.style.display = 'none'
          cancelBtn.textContent = __t('delete.confirmCancel')
          return
        }
        // 0.70.0（用户要求）：那个勾选不再是「我确认」式的必勾项，而是**模式开关** ——
        // 不勾 = 移入回收站（7 天可恢复），勾上 = 永久删除（当场彻底、不进回收站）。
        // 因此提交键不再要求勾选；未勾选就是旧的默认行为。
        var permanent = input.checked === true
        body.textContent = permanent ? __t('delete.bodyPurge', { title: expected }) : __t('delete.confirmBody', { title: expected })
        expectedEl.style.display = 'none'
        hint.style.display = 'none'
        ackWrap.style.display = ''
        var running = !!(info && info.running === true)
        var live = !!(info && info.live === true)
        // 补充说明：运行中 → 先停止；live 且**未勾永久删除** → 文件要等宿主重启才清；
        // live 且勾了永久删除 → 不需要重启（摘除内存后当场删净），不再提示重启。
        var note = running
          ? __t('delete.runningBlocked')
          : live && !permanent
            ? __t('delete.liveNote')
            : ''
        hint.style.display = note ? '' : 'none'
        hint.textContent = note
        okBtn.style.display = ''
        okBtn.textContent = step === 'busy' ? __t('panel.busy') : permanent ? __t('delete.submitPurge') : __t('delete.submit')
        cancelBtn.textContent = __t('delete.confirmCancel')
        if (!running && step !== 'busy') okBtn.removeAttribute('disabled')
        else okBtn.setAttribute('disabled', 'disabled')
        if (step === 'busy' || running) {
          input.setAttribute('disabled', 'disabled')
          cancelBtn.setAttribute('disabled', step === 'busy' ? 'disabled' : false)
        } else {
          input.removeAttribute('disabled')
          cancelBtn.removeAttribute('disabled')
        }
      }

      async function submit() {
        if (step === 'busy') return
        if (!expected) return
        if (info && info.running === true) return
        var permanent = input.checked === true
        step = 'busy'
        render()
        try {
          // 写请求统一出口（与面板同一个 postWithLockRetry：503 退避重试 + 超时封装）。
          var r = await postWithLockRetry('/api/message-ops/session/delete', {
            sessionId: sid,
            // 勾选只是 UI 环节；服务端仍要求期望标题（陈旧目标保护）。
            confirmTitle: expected,
            // 0.70.0：勾选 = 永久删除（不进回收站）；未勾选 = 移入回收站。
            mode: permanent ? 'purge' : 'trash',
          })
          if (!r.ok) {
            // 409 有两种：运行中 / 同 id 多目录（ambiguous）。先判后者，否则会被
            // 「先停止会话」的文案误导（用户根本没在跑任何会话）。
            var rawErr = String((r.data && r.data.error) || '')
            var errText409Final =
              r.status === 409 && rawErr.indexOf('ambiguous') >= 0
                ? __t('delete.ambiguous')
                : r.status === 409
                  ? __t('delete.running')
                  : r.status === 404
                    ? __t('delete.notFound')
                    : timeoutText(opsError(r.status, r.data), __t('errorPrefix'))
            step = 'confirm'
            render()
            setError(errText409Final)
            return
          }
          var data = r.data || {}
          // 降级：宿主无法摘除 live 会话 → 服务端改走回收站，必须如实告知（不假装删净）。
          if (data.degraded === 'detach-unavailable') {
            notifyDone(__t('delete.purgeDegraded'), 'warn')
            emitChanged({ sessionId: sid, kind: 'session-delete' })
            closeSessionDeleteDialog()
            return
          }
          var msg =
            data.mode === 'purge'
              ? __t('panel.purgedDirect')
              : data.deferred === true
                ? __t('panel.deletedDeferred')
                : __t('panel.deleted')
          notifyDone(msg)
          emitChanged({ sessionId: sid, kind: 'session-delete' })
          closeSessionDeleteDialog()
        } catch (reason) {
          var netErr = timeoutText(reason, __t('errorPrefix'))
          step = 'confirm'
          render()
          setError(netErr)
        }
      }

      function teardown() {
        try {
          if (disposeIsolation) disposeIsolation()
        } catch {
          /* 已还原 */
        }
        document.removeEventListener('keydown', onKey, true)
        try {
          scrim.remove()
        } catch {
          /* 已移除 */
        }
        try {
          if (trigger && typeof trigger.focus === 'function') trigger.focus()
        } catch {
          /* 唤起元素已消失（菜单关闭）→ 焦点交回宿主 */
        }
      }

      function onKey(event) {
        if (!window.__mopsSessionDeleteDialog) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          if (step !== 'busy') closeSessionDeleteDialog()
          return
        }
        if (event.key !== 'Tab') return
        // 焦点陷阱：对话框里只有这两个按钮与输入框，Tab 永远在其中循环。
        var focusables = [input, cancelBtn, okBtn].filter(function (el) {
          return el && el.style.display !== 'none' && !el.hasAttribute('disabled')
        })
        if (focusables.length === 0) return
        var first = focusables[0]
        var last = focusables[focusables.length - 1]
        if (event.shiftKey && (document.activeElement === first || !box.contains(document.activeElement))) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && (document.activeElement === last || !box.contains(document.activeElement))) {
          event.preventDefault()
          first.focus()
        }
      }

      cancelBtn.addEventListener('click', function () {
        if (step !== 'busy') closeSessionDeleteDialog()
      })
      okBtn.addEventListener('click', function () {
        submit()
      })
      input.addEventListener('change', function () {
        if (step === 'confirm') render()
      })
      scrim.addEventListener('mousedown', function (event) {
        if (event.target === scrim && step !== 'busy') closeSessionDeleteDialog()
      })
      document.addEventListener('keydown', onKey, true)

      document.body.appendChild(scrim)
      window.__mopsSessionDeleteDialog = { teardown: teardown }
      render()

      // 读确认标题（与面板同源）：失败就把错误直接显示在对话框里，不留「永远 loading」。
      fetchWithTimeout('/api/message-ops/session/info?sessionId=' + encodeURIComponent(sid), undefined, __readTimeoutMs)
        .then(readOpsJson)
        .then(function (r) {
          if (!window.__mopsSessionDeleteDialog) return
          if (!r.ok) {
            if (r.status === 404) setError(__t('delete.notFound'))
            else setError(timeoutText(opsError(r.status, r.data), __t('errorPrefix')))
            return
          }
          info = r.data || {}
          var sess = (info && info.session) || {}
          expected = String(sess.confirmTitle || sess.title || '').trim()
          if (!expected) {
            setError(__t('delete.notFound'))
            return
          }
          step = 'confirm'
          render()
          try {
            input.focus()
          } catch {
            /* 焦点失败不影响后续 */
          }
        })
        .catch(function (reason) {
          if (!window.__mopsSessionDeleteDialog) return
          setError(timeoutText(reason, __t('errorPrefix')))
        })
    }
