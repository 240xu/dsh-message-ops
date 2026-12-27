/**
 * 0.80.9 · RevertDock 加载错误态的可访问性 / 焦点契约（真执行 DOM harness）。
 *
 *   · 错误出现不抢焦点（role=alert 负责播报）；
 *   · 重试按钮可聚焦，重试期间 aria-disabled/aria-busy 正确且重复点击不再发请求；
 *   · 重试成功清除错误，焦点落到恢复后的头部按钮，不丢在 body；
 *   · 重试再次失败保留错误横幅与重试焦点，按钮恢复可操作；
 *   · 错误态下展开/收起、Esc 撤回确认条仍可用；切会话复位错误与重试态。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const DOCK_ID = 'message-ops-revert-dock'
const CHANGED_EVENT = 'dsh-message-ops:changed'
const SID_A = 'session-11111111-aaaa-4bbb-8ccc-aaaaaaaaaaaa'
const SID_B = 'session-22222222-aaaa-4bbb-8ccc-bbbbbbbbbbbb'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

function deferred() {
  let resolve, reject
  const promise = new Promise((res_, rej_) => { resolve = res_; reject = rej_ })
  return { promise, resolve, reject }
}

function messagesPayload(sid) {
  return okRes({
    session: { id: sid },
    running: false,
    messages: [
      { seq: 10, role: 'user', visible: true, shadowed: false, snippet: '问题' },
      ...[11, 12, 13, 14, 15].map(seq => ({ seq, role: 'user', visible: false, shadowed: true, snippet: '旧' + seq })),
      {
        seq: 20,
        role: 'system',
        marker: true,
        sourceKind: 'host',
        restoreComplete: false,
        committed: false,
        superseded: false,
        shadowed: false,
        visible: true,
        range: { startSeq: 10, endSeq: 19 },
        pendingTurns: [{ upTo: 15, count: 1, preview: '第一轮' }],
        snippet: '[消息回滚]',
      },
    ],
  })
}

const headOf = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdHead')[0]
const alertOf = h => h.findAll(n => n.props && n.props.role === 'alert')[0]
const retryOf = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdRetry')[0]
const discardLinkOf = h => h.findAll(n => n.type === 'button' && n.props && n.props.className === 'mopsRdDiscardLink')[0]
const confirmBoxOf = h => h.findAll(n => n.props && n.props.role === 'alertdialog')[0]

function fakeFocusable(h, name) {
  return {
    name,
    focused: 0,
    focus() {
      this.focused += 1
      h.document.activeElement = this
    },
  }
}

test('RevertDock 错误态：错误出现不抢焦点；重试按钮可聚焦且 busy 语义正确', async () => {
  const timers = quarantineTimers()
  const state = { calls: 0, hold: null }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      state.calls += 1
      if (state.hold) return state.hold()
      return res(500, { ok: false, error: 'boom' })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    const sentinel = fakeFocusable(h, 'sentinel')
    h.document.activeElement = sentinel
    h.mount(h.component(DOCK_ID), { sessionId: SID_A })
    await h.settle()
    assert.ok(alertOf(h), '前置：错误横幅可见')
    assert.equal(h.document.activeElement, sentinel, '错误出现不得抢焦点')
    const retry = retryOf(h)
    assert.ok(retry, '必须有重试按钮')
    assert.equal(retry.props.type, 'button', '重试按钮必须显式 type=button')
    assert.ok(retry.props.ref, '重试按钮必须持有 ref 以管理焦点')
    assert.ok(!retry.props['aria-busy'], '空闲重试按钮不得标 aria-busy')
    assert.ok(!retry.props.disabled, '空闲重试按钮不得禁用')
    const fakeRetry = fakeFocusable(h, 'retry')
    retry.props.ref.current = fakeRetry
    fakeRetry.focus()
    assert.equal(h.document.activeElement, fakeRetry, '重试按钮必须可聚焦')

    // 第一次重试挂起：必须进入 busy 且重复点击不重发
    const d1 = deferred()
    state.hold = () => d1.promise
    h.click(retryOf(h))
    await new Promise(r => setTimeout(r, 0))
    h.flush()
    const busyRetry = retryOf(h)
    assert.equal(busyRetry.props['aria-busy'], 'true', '重试期间按钮必须 aria-busy=true')
    assert.equal(busyRetry.props['aria-disabled'], 'true', '重试期间按钮必须 aria-disabled=true')
    assert.equal(busyRetry.props.disabled, undefined, '保持可聚焦：不得用原生 disabled 把焦点丢掉')
    const callsAfterFirst = state.calls
    // 直接再次触发 onClick（键盘/鼠标快速重复）不得发第二次请求
    busyRetry.props.onClick({ preventDefault() {}, stopPropagation() {} })
    await new Promise(r => setTimeout(r, 0))
    assert.equal(state.calls, callsAfterFirst, 'busy 期间重复点击不得重复请求')
    assert.equal(h.document.activeElement, fakeRetry, '重试期间焦点保持在按钮上')

    // 重试成功：错误消失、重试态复位
    d1.resolve(messagesPayload(SID_A))
    await new Promise(r => setTimeout(r, 0))
    await h.settle()
    assert.equal(alertOf(h), undefined, '重试成功必须清除错误横幅')
    assert.ok(headOf(h), '重试成功必须出现贴条头部')
    assert.equal(retryOf(h), undefined, '重试成功后重试按钮随错误横幅卸载')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('RevertDock 错误态：标记已存在时重试成功把焦点交给头部按钮；失败保留焦点在重试按钮', async () => {
  const timers = quarantineTimers()
  const state = { mode: 'ok', calls: 0 }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      state.calls += 1
      if (state.mode === '500') return res(500, { ok: false, error: 'boom' })
      return messagesPayload(SID_A)
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID_A })
    await h.settle()
    const headRef = headOf(h).props.ref
    const fakeHead = fakeFocusable(h, 'head')
    headRef.current = fakeHead

    // 刷新失败：旧 markers 保留，错误横幅出现
    const sentinel = fakeFocusable(h, 'sentinel')
    h.document.activeElement = sentinel
    state.mode = '500'
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID_A, kind: 'restore' } }))
    await h.settle()
    assert.ok(alertOf(h), '前置：错误横幅出现')
    assert.equal(h.document.activeElement, sentinel, '错误出现不抢焦点（原焦点不动）')

    // 保留 markers 的头部仍可展开/收起
    const expanded0 = headOf(h).props['aria-expanded']
    h.click(headOf(h))
    await h.settle()
    assert.notEqual(headOf(h).props['aria-expanded'], expanded0, '错误态下头部仍可展开/收起')
    h.click(headOf(h))
    await h.settle()

    // 重试失败：焦点仍在重试按钮、错误保留、busy 复位
    state.mode = '500'
    const retry = retryOf(h)
    const fakeRetry = fakeFocusable(h, 'retry')
    retry.props.ref.current = fakeRetry
    fakeRetry.focus()
    h.click(retry)
    await h.settle()
    assert.ok(alertOf(h), '重试失败错误横幅仍在')
    assert.equal(h.document.activeElement, fakeRetry, '重试失败后焦点不得丢，留在重试按钮')
    const retry2 = retryOf(h)
    assert.ok(!retry2.props['aria-busy'], '失败后 busy 必须复位')
    assert.ok(retry2.props['aria-disabled'] !== true, '失败后 aria-disabled 必须复位')

    // 重试成功：焦点交给头部按钮（此时 headRef.current 已挂）
    state.mode = 'ok'
    fakeRetry.focus()
    h.click(retry2)
    await h.settle()
    assert.equal(alertOf(h), undefined, '成功后错误横幅消失')
    assert.equal(h.document.activeElement, fakeHead, '重试成功后焦点必须落到头部按钮，不丢在 body')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('RevertDock 错误态：Esc 仍可撤回丢弃确认条；切会话复位错误与重试态', async () => {
  const timers = quarantineTimers()
  const state = { sid: SID_A, mode: 'ok' }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      const sid = new URL(String(url), 'http://x').searchParams.get('sessionId') || ''
      if (state.mode === '500') return res(500, { ok: false, error: 'boom' })
      return messagesPayload(sid)
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID_A })
    await h.settle()
    h.click(headOf(h))
    await h.settle()
    // 打开丢弃确认条
    const link = discardLinkOf(h)
    const linkRef = link.props.ref
    const fakeLink = fakeFocusable(h, 'link')
    linkRef.current = fakeLink
    h.click(link)
    await h.settle()
    assert.ok(confirmBoxOf(h), '前置：确认条打开')
    // 错误到达：确认条仍在、Esc 仍撤回并把焦点还给触发链接
    state.mode = '500'
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT, { detail: { sessionId: SID_A, kind: 'restore' } }))
    await h.settle()
    assert.ok(alertOf(h), '前置：错误横幅出现')
    const box = confirmBoxOf(h)
    assert.ok(box, '错误态下确认条保持可见（由 Esc/取消处理）')
    const ev = {
      key: 'Escape',
      prevented: false,
      stopped: false,
      preventDefault() { this.prevented = true },
      stopPropagation() { this.stopped = true },
    }
    box.props.onKeyDown(ev)
    await h.settle()
    assert.equal(ev.prevented, true, 'Esc preventDefault')
    assert.equal(ev.stopped, true, 'Esc stopPropagation')
    assert.equal(confirmBoxOf(h), undefined, 'Esc 收起确认条')
    assert.equal(h.document.activeElement, fakeLink, 'Esc 后焦点回到触发链接')
    assert.ok(alertOf(h), 'Esc 只退确认层，不误清错误横幅')

    // 切会话：新会话正常加载，错误/展开/重试态都复位
    state.mode = 'ok'
    h.mount(h.component(DOCK_ID), { sessionId: SID_B })
    await h.settle()
    assert.equal(alertOf(h), undefined, '切会话后错误必须复位')
    assert.ok(headOf(h), '新会话贴条正常出现')
    assert.equal(headOf(h).props['aria-expanded'], false, '切会话后展开态复位')
  } finally {
    h.dispose()
    timers.restore()
  }
})
