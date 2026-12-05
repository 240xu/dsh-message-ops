/**
 * 0.62.0 · 侧栏「删除会话」菜单项 + 两级确认对话框的**真执行**用例。
 *
 * 用 `test/_render.js` 的 `mountClient` 加载真实 client bundle（真 apply、真
 * MutationObserver 调度、真 DOM 树），只把 DOM 与 fetch 换成桩：
 *   · DOM：`test/_dom.js` 的极小实现（0.62.0 起支持 innerHTML 顶层标签与
 *     document 级事件派发，供菜单项与对话框使用）；
 *   · fetch：记录每次调用，按 url 返回构造好的响应。
 *
 * 覆盖：菜单项只在会话行菜单出现 / 无「消息操作」残留 / 点击开对话框 /
 * 第①级取消 → 零删除请求 / 第②级标题不一致不可提交 / 一致 → 恰好一次
 * POST 且 body 正确 / 409 运行中文案 / 404 文案 / 成功 → toast + changed 事件 /
 * Esc 关闭与焦点还原 / aria-modal 与焦点陷阱。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'

const src = readSource()
const SID = 'session-59595959-1111-4222-8333-444455556666'
const BARE = SID.replace('session-', '')
const TITLE = '并发生会话'
const DIALOG_ATTR = '[data-dsh-message-ops-delete-dialog]'
const CHANGED = 'dsh-message-ops:changed'

/** 构造一个「会话行 + 已打开的 [role=menu]」的 DOM 场景。 */
function openSessionMenu(h, { rowKey = 'session:' + SID } = {}) {
  const body = h.document.body
  const menu = h.document.createElement('div')
  menu.setAttribute('role', 'menu')
  body.appendChild(menu)
  const row = h.document.createElement('div')
  row.className = 'sessionRow menuOpen'
  row.setAttribute('data-row-key', rowKey)
  body.appendChild(row)
  // 真实浏览器里宿主渲染菜单会触发 MutationObserver；假 DOM 没有引擎，
  // 由测试显式投递一条「新增 [role=menu]」的 childList 记录。
  h.document._flushMutations([{ type: 'childList', addedNodes: [menu] }])
  return { menu, row }
}

/** 极简服务端：`/session/info` 与 `/session/delete`。 */
function server(overrides = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).includes('/session/info')) {
      if (overrides.info) return overrides.info(calls)
      return { ok: true, status: 200, json: async () => ({ ok: true, session: { id: BARE, title: TITLE, confirmTitle: TITLE }, running: false }) }
    }
    if (String(url).includes('/session/delete')) {
      if (overrides.delete) return overrides.delete(calls)
      return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: BARE, trashId: '1790000000000-abcdef12' }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, entries: [] }) }
  }
  return { calls, fetchImpl }
}

/** 录制跨标签页广播（`emitChanged` 把 detail 只送到 BroadcastChannel）。 */
function withChannel() {
  const sent = []
  const factory = () =>
    class StubBroadcastChannel {
      constructor(name) {
        this.name = String(name)
        this.onmessage = null
        this.closed = false
      }
      postMessage(data) {
        sent.push(data)
      }
      close() {
        this.closed = true
      }
    }
  return { factory, sent }
}

const mountWith = (fetchImpl, opts = {}) => {
  const chan = withChannel()
  const h = mountClient(src, { fetch: fetchImpl, broadcastChannel: chan.factory(), ...opts })
  h.posted = () => chan.sent
  return h
}

/** 找到对话框（笔记：scrim 有 data-dsh-message-ops-delete）。 */
const dialogOf = h => h.document.body.querySelector(DIALOG_ATTR)
/** 对话框内部按类名取零件。 */
const partOf = (h, cls) => {
  const dlg = dialogOf(h)
  return dlg ? dlg.querySelectorAll('.' + cls) : []
}
const btnOf = (h, text) => partOf(h, 'mopsDeleteBtn').find(b => (b.textContent || '').includes(text))

test('侧栏菜单：只注入「删除会话」，不再有「消息操作」项（0.62.0）', async () => {
  const s = server()
  const h = mountWith(s.fetchImpl)
  openSessionMenu(h)
  // 直接调用注入入口的等价路径：菜单节点新增后由观察器调度（真实时间 0ms）。
  await new Promise(r => setTimeout(r, 30))
  const items = h.document.body.querySelectorAll('[data-dsh-message-ops-delete]')
  assert.equal(items.length, 1, '会话行菜单里应恰好一个删除项')
  const legacy = h.document.body.querySelectorAll('[data-dsh-message-ops]')
  assert.equal(legacy.length, 0, '不得再出现「消息操作」菜单项')
  assert.match(src, /__t\('menu\.deleteSession'\)/, '文案键必须是 menu.deleteSession')
  assert.equal(/menu\.ops/.test(src), false, 'menu.ops 键与引用必须删除')
  h.dispose()
})

test('确认层：打开即「说明 + 一个勾选（永久删除开关）」，不点就不产生请求', async () => {
  const s = server()
  const h = mountWith(s.fetchImpl)
  openSessionMenu(h)
  await new Promise(r => setTimeout(r, 30))
  const item = h.document.body.querySelectorAll('[data-dsh-message-ops-delete]')[0]
  item.dispatch('click')
  await new Promise(r => setTimeout(r, 30))
  const dlg = dialogOf(h)
  assert.ok(dlg, '点击后必须打开对话框')
  assert.equal(dlg.querySelector('.mopsDeleteBox').getAttribute('role'), 'dialog')
  assert.equal(dlg.querySelector('.mopsDeleteBox').getAttribute('aria-modal'), 'true')
  const infoReqs = s.calls.filter(c => c.url.includes('/session/info'))
  assert.equal(infoReqs.length, 1, '必须读一次 session/info 拿确认标题')
  // 0.67.0：不再要求抄标题 —— 只有一个勾选，且未勾选时删除键 disabled。
  assert.equal(btnOf(h, '继续'), undefined, '不再有「继续」两级')
  const ack = partOf(h, 'mopsDeleteInput')[0]
  assert.ok(ack, '必须有一个勾选框')
  assert.equal(ack.type, 'checkbox', '确认控件必须是勾选，而不是文本输入')
  assert.ok(partOf(h, 'mopsDeleteAck').length > 0, '勾选必须有可见说明（label）')
  // 0.70.0：勾选不再是「必须确认」，而是**模式开关** —— 不勾 = 移入回收站（默认），
  // 勾上 = 永久删除。所以默认状态下删除键必须可用（否则就等于强制进回收站）。
  const submit0 = btnOf(h, '删除会话')
  assert.ok(submit0, '默认状态就必须有「删除会话」按钮')
  assert.equal(submit0.hasAttribute('disabled'), false, '未勾选 = 默认「移入回收站」，按钮必须可用')
  assert.equal(s.calls.filter(c => c.url.includes('/session/delete')).length, 0, '未点击不得提交删除')
  // 取消 → 关闭且零请求
  btnOf(h, '取消').dispatch('click')
  await new Promise(r => setTimeout(r, 10))
  assert.equal(dialogOf(h), null, '取消后对话框必须关闭')
  assert.equal(s.calls.filter(c => c.url.includes('/session/delete')).length, 0, '取消后零删除请求')
  h.dispose()
})

test('不勾选→移入回收站（mode=trash）；勾选→永久删除（mode=purge），各恰好一次 POST', async () => {
  const s = server()
  const h = mountWith(s.fetchImpl)
  openSessionMenu(h)
  await new Promise(r => setTimeout(r, 30))
  h.document.body.querySelectorAll('[data-dsh-message-ops-delete]')[0].dispatch('click')
  await new Promise(r => setTimeout(r, 30))
  const ack = partOf(h, 'mopsDeleteInput')[0]
  assert.ok(ack, '必须出现勾选框')
  const submit = btnOf(h, '删除会话')
  assert.ok(submit, '必须有删除按钮')
  assert.equal(submit.hasAttribute('disabled'), false, '未勾选时也可删除（默认进回收站）')
  assert.equal(s.calls.filter(c => c.url.includes('/session/delete')).length, 0, '未点击零请求')
  // 勾选 → 按钮变「永久删除」，请求体带 mode:'purge'
  ack.checked = true
  ack.dispatch('change')
  const purgeBtn = btnOf(h, '永久删除')
  assert.ok(purgeBtn, '勾选后按钮文案必须变成「永久删除」')
  assert.equal(purgeBtn.hasAttribute('disabled'), false, '勾选的永久删除必须可提交')
  purgeBtn.dispatch('click')
  await new Promise(r => setTimeout(r, 30))
  const posts = s.calls.filter(c => c.url.includes('/session/delete'))
  assert.equal(posts.length, 1, '恰好一次删除请求')
  const body = JSON.parse(posts[0].init.body)
  assert.deepEqual(
    body,
    { sessionId: SID, confirmTitle: TITLE, mode: 'purge' },
    '勾选后必须显式带 mode=purge（服务端据此不走回收站）',
  )
  assert.equal(dialogOf(h), null, '成功后对话框关闭')
  // 跨标签页/跨面板同步：`emitChanged` 把 detail 只送到 BroadcastChannel
  // （window 事件不带 detail，旧断言在这里是假阳性）。
  const sent = h.posted()
  assert.equal(sent.length, 1, '成功后必须广播一次 changed')
  assert.equal(sent[0].type, 'changed')
  assert.equal(sent[0].kind, 'session-delete')
  assert.equal(sent[0].sessionId, BARE, '广播只带裸 uuid（与其它写操作一致）')
  h.dispose()
})

test('会话运行中（409）→ 显示「先停止会话」文案，且不误报为已删除', async () => {
  const s = server({ delete: () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: 'session is running; stop it first' }) }) })
  const h = mountWith(s.fetchImpl)
  openSessionMenu(h)
  await new Promise(r => setTimeout(r, 30))
  h.document.body.querySelectorAll('[data-dsh-message-ops-delete]')[0].dispatch('click')
  await new Promise(r => setTimeout(r, 30))
  // 0.70.0：不勾选就是默认的「移入回收站」路径，直接点提交即可（邮箱 409 → 文案）。
  btnOf(h, '删除会话').dispatch('click')
  await new Promise(r => setTimeout(r, 30))
  const err = partOf(h, 'mopsDeleteErr')[0]
  assert.ok(String(err.textContent || '').length > 0, '409 必须显示可操作文案')
  assert.equal(dialogOf(h) !== null, true, '失败后对话框保持打开（可重试）')
  h.dispose()
})

test('会话不存在（info 404）→ 对话框显示「不存在或已删除」且不提供提交', async () => {
  const s = server({ info: () => ({ ok: false, status: 404, json: async () => ({ ok: false, error: 'session not found' }) }) })
  const h = mountWith(s.fetchImpl)
  openSessionMenu(h)
  await new Promise(r => setTimeout(r, 30))
  h.document.body.querySelectorAll('[data-dsh-message-ops-delete]')[0].dispatch('click')
  await new Promise(r => setTimeout(r, 30))
  const err = partOf(h, 'mopsDeleteErr')[0]
  assert.match(String(err.textContent || ''), /不存在|已删除/)
  assert.equal(s.calls.filter(c => c.url.includes('/session/delete')).length, 0)
  h.dispose()
})

test('Esc 关闭对话框并把焦点还给唤起元素（可访问性）', async () => {
  const s = server()
  const h = mountWith(s.fetchImpl)
  openSessionMenu(h)
  await new Promise(r => setTimeout(r, 30))
  const item = h.document.body.querySelectorAll('[data-dsh-message-ops-delete]')[0]
  item.dispatch('click')
  await new Promise(r => setTimeout(r, 30))
  h.document._dispatch('keydown', { key: 'Escape' })
  assert.equal(dialogOf(h), null, 'Esc 必须关闭')
  assert.equal(h.document.activeElement, item, '焦点必须回到唤起元素')
  h.dispose()
})

test('焦点陷阱：Tab 在对话框内循环，不会跑到背景', async () => {
  const s = server()
  const h = mountWith(s.fetchImpl)
  openSessionMenu(h)
  await new Promise(r => setTimeout(r, 30))
  h.document.body.querySelectorAll('[data-dsh-message-ops-delete]')[0].dispatch('click')
  await new Promise(r => setTimeout(r, 30))
  const input = partOf(h, 'mopsDeleteInput')[0]
  // 0.70.0：默认状态下提交键可用，所以「最后一个可聚焦元素」是提交键而不是取消键。
  const last = btnOf(h, '删除会话')
  assert.ok(last, '必须有提交键')
  h.document.activeElement = last
  const ev = h.document._dispatch('keydown', { key: 'Tab', shiftKey: false })
  assert.equal(ev.prevented, true, '从最后一个可聚焦元素 Tab 必须被拦截')
  assert.equal(h.document.activeElement, input, '循环回第一个可聚焦元素')
  h.dispose()
})
