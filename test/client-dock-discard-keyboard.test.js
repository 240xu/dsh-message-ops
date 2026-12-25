/**
 * 0.80.3 · 回撤贴条「丢弃确认条」的键盘与焦点契约（真执行）。
 *
 * 点击「不再恢复，直接丢弃」后出现的 `role=alertdialog` 确认条必须：
 *   · 打开时把焦点移进确认条（默认落在更安全的「取消」按钮）；
 *   · Esc 取消并 stopPropagation（不惊动外层），焦点归还触发链接；
 *   · Tab / Shift+Tab 限制在确认条的两个按钮间循环（外部焦点拉回第一项）；
 *   · 确认丢弃后焦点落到仍存在的头部按钮，而不是留在被卸载的确认按钮上；
 *   · 收起贴条会撤掉确认条，再次展开不残留确认态。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const SID = 'session-45454545-1111-4222-8333-444455556666'
const DOCK_ID = 'message-ops-revert-dock'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

function backend() {
  const state = { restoreBodies: [], hold: null, discarded: false }
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      const rows = Array.from({ length: 10 }, (_, i) => ({
        seq: 10 + i,
        role: 'user',
        visible: i === 0,
        shadowed: i > 0,
        snippet: '旧' + (10 + i),
      }))
      const marker = {
        seq: 30,
        role: 'system',
        marker: true,
        sourceKind: 'host',
        restoreComplete: state.discarded === true,
        committed: false,
        superseded: false,
        shadowed: false,
        visible: true,
        range: { startSeq: 10, endSeq: 19 },
        pendingTurns: [{ upTo: 12, count: 1, preview: '一轮' }],
        snippet: '[消息回滚]',
      }
      return okRes({ session: { id: SID }, running: false, shadowedCount: 9, messages: [...rows, marker] })
    }
    if (String(url) === '/api/message-ops/restore') {
      const body = JSON.parse(init.body)
      state.restoreBodies.push(body)
      if (state.hold) {
        return new Promise(resolve => {
          state.release = () => {
            state.discarded = true
            resolve(okRes({ discarded: true, restoredCount: 0, skipped: 0 }))
          }
        })
      }
      state.discarded = true
      return okRes({ discarded: true, restoredCount: 0, skipped: 0 })
    }
    return okRes({})
  }
  return { state, fetch }
}

const head = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0]
const discardLink = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdDiscardLink')[0]
const confirmBox = h => h.findAll(n => n.props && n.props.role === 'alertdialog' && n.props.className === 'mopsRdConfirm')[0]
const dangerBtn = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdDanger')[0]
const cancelBtn = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdCancel')[0]

/** 最小可聚焦替身：focus() 记录并更新 document.activeElement。 */
function fakeButton(h, name) {
  return {
    name,
    focused: 0,
    focus() {
      this.focused += 1
      h.document.activeElement = this
    },
  }
}

async function expand(h) {
  h.click(head(h))
  await h.settle()
}

/** 第一次展开确认条，捕获会跨渲染复用的 ref 对象与按钮 vnode。 */
async function openConfirm(h) {
  await expand(h)
  const headRef = head(h).props.ref
  const linkRef = discardLink(h).props.ref
  h.click(discardLink(h))
  await h.settle()
  const box = confirmBox(h)
  assert.ok(box, '前置：必须出现确认条')
  const cancel = cancelBtn(h)
  const danger = dangerBtn(h)
  return { headRef, linkRef, box, cancel, danger, cancelRef: cancel.props.ref, dangerRef: danger.props.ref }
}

test('确认条焦点：打开落在取消按钮；取消后归还触发链接；再次打开仍正确', async () => {
  const timers = quarantineTimers()
  const be = backend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    const first = await openConfirm(h)
    const fakeLink = fakeButton(h, 'discardLink')
    const fakeCancel = fakeButton(h, 'discardCancel')
    const fakeDanger = fakeButton(h, 'discardDanger')
    first.linkRef.current = fakeLink
    first.cancelRef.current = fakeCancel
    first.dangerRef.current = fakeDanger

    // 点取消：确认条撤掉，焦点回到触发链接
    h.click(cancelBtn(h))
    await h.settle()
    assert.equal(confirmBox(h), undefined, '取消后确认条消失')
    assert.ok(discardLink(h), '触发链接回归')
    assert.equal(h.document.activeElement, fakeLink, '取消后焦点必须归还触发链接')

    // 再次打开：初始焦点落在确认条内的取消按钮（更安全的默认项）
    const fakeLink2 = fakeLink
    first.linkRef.current = fakeLink2
    h.click(discardLink(h))
    await h.settle()
    assert.ok(confirmBox(h), '确认条重新打开')
    assert.equal(h.document.activeElement, fakeCancel, '打开确认条后初始焦点必须移进确认条（取消按钮）')
    assert.equal(fakeDanger.focused, 0, '初始焦点不得落在危险按钮上')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('Esc 取消确认条：preventDefault + stopPropagation，焦点回触发链接，不发请求', async () => {
  const timers = quarantineTimers()
  const be = backend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    const { box, linkRef, cancelRef, dangerRef } = await openConfirm(h)
    const fakeLink = fakeButton(h, 'discardLink')
    linkRef.current = fakeLink
    cancelRef.current = fakeButton(h, 'cancel')
    dangerRef.current = fakeButton(h, 'danger')

    const ev = {
      key: 'Escape',
      prevented: false,
      stopped: false,
      preventDefault() {
        this.prevented = true
      },
      stopPropagation() {
        this.stopped = true
      },
    }
    assert.equal(typeof box.props.onKeyDown, 'function', '确认条必须自己处理 Esc/Tab 键盘事件')
    box.props.onKeyDown(ev)
    await h.settle()
    assert.equal(ev.prevented, true, 'Esc 必须 preventDefault')
    assert.equal(ev.stopped, true, 'Esc 必须 stopPropagation（不关闭外层面板/不惊动其他监听）')
    assert.equal(confirmBox(h), undefined, 'Esc 收起确认条')
    assert.ok(discardLink(h), 'Esc 后触发链接可见')
    assert.equal(h.document.activeElement, fakeLink, 'Esc 后焦点回到触发链接')
    assert.equal(be.state.restoreBodies.length, 0, 'Esc 不得发丢弃请求')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('确认条 Tab 陷阱：正向/反向在确认/取消之间循环，外部焦点拉回第一项', async () => {
  const timers = quarantineTimers()
  const be = backend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    const { cancelRef, dangerRef } = await openConfirm(h)
    const fakeDanger = fakeButton(h, 'danger')
    const fakeCancel = fakeButton(h, 'cancel')
    dangerRef.current = fakeDanger
    cancelRef.current = fakeCancel

    const press = (active, key, shiftKey, extra = {}) => {
      h.document.activeElement = active
      const ev = {
        key,
        shiftKey: !!shiftKey,
        prevented: false,
        stopped: false,
        preventDefault() {
          this.prevented = true
        },
        stopPropagation() {
          this.stopped = true
        },
        ...extra,
      }
      confirmBox(h).props.onKeyDown(ev)
      return ev
    }

    // 初始焦点在最后一个按钮（取消），Tab 必须回卷到第一个（确认/危险按钮）
    let ev = press(fakeCancel, 'Tab', false)
    assert.equal(ev.prevented, true, '末项 Tab 必须拦截默认跳转')
    assert.equal(ev.stopped, true, '确认条的焦点陷阱必须 stopPropagation')
    assert.equal(h.document.activeElement, fakeDanger, '末项 Tab 回卷到确认条第一项')

    // 第一项 Shift+Tab 反向回卷到最后一项
    ev = press(fakeDanger, 'Tab', true)
    assert.equal(ev.prevented, true, '首项 Shift+Tab 必须拦截默认跳转')
    assert.equal(h.document.activeElement, fakeCancel, '首项 Shift+Tab 反向回卷到末项')

    // 焦点在确认条外（例如脚本移动焦点）：Tab 拉回第一项，Shift+Tab 拉回末项
    const outside = fakeButton(h, 'outside')
    ev = press(outside, 'Tab', false)
    assert.equal(ev.prevented, true)
    assert.equal(h.document.activeElement, fakeDanger, '外部焦点 Tab 拉回第一项')
    ev = press(outside, 'Tab', true)
    assert.equal(ev.prevented, true)
    assert.equal(h.document.activeElement, fakeCancel, '外部焦点 Shift+Tab 拉回末项')

    // 中间项不拦截（浏览器自然移动）
    ev = press(fakeDanger, 'Tab', false)
    assert.equal(ev.prevented, false, '非边界 Tab 交给浏览器默认移动')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('确认丢弃：焦点落到头部按钮（不留在被卸载按钮上）；成功后贴条消失且请求带 discard+opId', async () => {
  const timers = quarantineTimers()
  const be = backend()
  be.state.hold = true
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    const { headRef, linkRef, cancelRef, dangerRef } = await openConfirm(h)
    const fakeHead = fakeButton(h, 'head')
    const fakeLink = fakeButton(h, 'link')
    headRef.current = fakeHead
    linkRef.current = fakeLink
    cancelRef.current = fakeButton(h, 'cancel')
    dangerRef.current = fakeButton(h, 'danger')

    h.click(dangerBtn(h))
    await h.settle()
    assert.equal(confirmBox(h), undefined, '确认后确认条收起')
    assert.equal(h.document.activeElement, fakeHead, '焦点必须落到仍存在的头部按钮，而不是 body')
    assert.equal(be.state.restoreBodies.length, 1, '确认后立即发出丢弃请求')
    assert.equal(be.state.restoreBodies[0].discard, true)
    assert.equal(typeof be.state.restoreBodies[0].opId, 'string', '丢弃请求必须带 opId')
    assert.ok(be.state.restoreBodies[0].opId.length > 0)

    be.state.release()
    await h.settle()
    assert.equal(h.tree(), null, '丢弃成功后贴条消失')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('收起贴条会撤掉确认条：再次展开回到普通入口，不残留确认态', async () => {
  const timers = quarantineTimers()
  const be = backend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    await openConfirm(h)
    assert.ok(confirmBox(h))
    // 点头部折叠
    h.click(head(h))
    await h.settle()
    assert.equal(confirmBox(h), undefined, '折叠后确认条不渲染')
    h.click(head(h))
    await h.settle()
    assert.equal(confirmBox(h), undefined, '再次展开不得残留确认条')
    assert.ok(discardLink(h), '再次展开显示普通丢弃入口')
  } finally {
    h.dispose()
    timers.restore()
  }
})
