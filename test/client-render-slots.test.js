/**
 * 0.39.0：AI 动作条目（MsgSlotActions）与 /undo //redo 斜杠注册的真执行测试。
 *
 * 锁的行为契约：
 *   · MsgSlotActions 不渲染任何按钮（引用让位宿主），但**必须**按会话登记
 *     inputActions —— 删组件会让编辑框/面板/行内回填静默失效；
 *     会话键归一（session-<uuid> 与裸 uuid 同一会话）；forget 只在实例仍是登记的
 *     那一个时才删除（防止同会话新挂的实例被旧 cleanup 摘掉）。
 *   · /undo /redo 走官方斜杠管线 `ctx.inputTriggers.registerSource`：
 *     candidates 必须返回 Promise（宿主直接 .then）、按 query 过滤、中英文案来自字典；
 *     matchEnter('/undo') 必须返回 'handled'（否则宿主管线会把命令当普通消息发出）；
 *     onPick 只认 undo/redo，其它返回 undefined（交回管线）。
 *   · /undo 的端到端：缓存必须属于当前会话（切会话后旧 seq 绝不能写到新会话）、
 *     成功后把原文写回宿主草稿存储键、并立刻本地标遮蔽（第二次 /undo 选上一条）。
 *   · /redo 用 **marker seq**（不是用户消息 seq）调 /restore，成功后广播 CHANGED。
 *
 * 说明：cordis 的 `ctx.inject` 后到路径（get 拿不到服务）与本文件同一实现
 * `doRegisterUndoSlash`，桩无法模拟「get undefined 但 inject 有服务」的两套 ctx，
 * 故只执行 get 就绪路径；inject 分支由 test/undo-slash.test.js 的源码锁负责。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const BARE = '44444444-5555-4666-8777-888888888888'
const BARE_B = '99999999-aaaa-4bbb-8ccc-dddddddddddd'
const SID = 'session-' + BARE
const SID_B = 'session-' + BARE_B
const ASST_ACTIONS_ID = 'message-ops-row'
const DOCK_ID = 'message-ops-revert-dock'
const CHANGED_EVENT = 'dsh-message-ops:changed'
const DRAFT_KEY = 'dsh.conversation.'

function res(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}
const okRes = body => res(200, { ok: true, ...body })

function captureToasts(h) {
  const toasts = []
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg: String(msg), kind: opts && opts.kind }) }
  return toasts
}

/** 官方斜杠管线替身：收集 registerSource 调用并暴露 source。 */
function fakeInputTriggers() {
  const sources = []
  return {
    sources,
    registerSource(source) {
      sources.push(source)
      return () => {
        const at = sources.indexOf(source)
        if (at >= 0) sources.splice(at, 1)
      }
    },
  }
}

const undoSource = h => {
  const it = h.g.window.__MOPS_TEST_INPUT_TRIGGERS
  return it && it.sources[0]
}

const sessionRows = (sid, rowsByBare) => rowsByBare[sid] || []
const userMsg = (seq, text, extra = {}) => ({
  seq,
  role: 'user',
  sourceKind: 'user',
  visible: true,
  shadowed: false,
  snippet: text,
  fullText: text,
  ...extra,
})

/**
 * 挂上会话并把 injector 的 rowsCache 真正填好（滚动 → rAF → scan → ensureAssign）。
 *
 * 0.53.1：这条链是异步的，旧写法 `sleep(60)` 是在赌它跑完 —— 慢机上
 * `/messages` 回得慢一点，rowsCache 仍指向旧会话，后续断言就假红。
 * 现在等 `__test.peekRowsCache()` 这个只读快照落到目标会话（行数 > 0）。
 * @param h harness
 * @param {string} [bareSid] 期望的裸 uuid（默认 BARE）
 */
async function primeRowsCache(h, bareSid = BARE) {
  h.g.window.dispatchEvent({ type: 'scroll' })
  const ok = await waitFor(() => {
    const cache = h.api.__test.peekRowsCache()
    return !!cache && cache.sid === bareSid && cache.rows > 0
  })
  assert.ok(ok, '滚动后 rowsCache 必须在超时前落地；实际: ' + JSON.stringify(h.api.__test.peekRowsCache()))
  await h.settle()
}

test('MsgSlotActions：不渲染按钮，但按会话登记 inputActions（键归一 + forget 只摘旧实例）', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src)
  try {
    assert.equal(typeof h.component(ASST_ACTIONS_ID), 'function', 'assistant-actions 槽必须仍注册（组件不可删）')
    const actionsA = { setDraft() {}, persistDraft() {}, submit() {} }
    h.mount(h.component(ASST_ACTIONS_ID), { sessionId: SID, inputActions: actionsA })
    await h.settle()
    assert.equal(h.tree(), null, '该槽 0.23.0 起不渲染任何按钮（引用能力让位宿主）')
    assert.equal(h.findAll(n => n.type === 'button').length, 0)

    const api = h.api.__test
    assert.equal(api.inputActionsFor(SID), actionsA, '按 session-<uuid> 原样可取回')
    assert.equal(api.inputActionsFor(BARE), actionsA, '裸 uuid 与 session-<uuid> 视为同一会话')
    assert.equal(api.sessionKeyOf('session-x'), 'x')
    assert.equal(api.sessionKeyOf(''), null)
    assert.equal(api.sessionKeyOf(42), null, '非字符串不能当会话键')

    const actionsB = { setDraft() {}, persistDraft() {} }
    h.mount(h.component(ASST_ACTIONS_ID), { sessionId: SID_B, inputActions: actionsB })
    await h.settle()
    assert.equal(api.inputActionsFor(BARE), actionsA, 'A 的登记不得被 B 覆盖')
    assert.equal(api.inputActionsFor(BARE_B), actionsB)

    // 旧实例的 cleanup 晚到：不得摘掉同会话新挂的实例
    api.forgetInputActions(SID, actionsB)
    assert.equal(api.inputActionsFor(BARE), actionsA, 'forget 收到别的实例 → 不删除')
    api.forgetInputActions(SID, actionsA)
    assert.equal(api.inputActionsFor(BARE), null, '收到同一个实例 → 删除')

    api.rememberInputActions(SID_B, { setDraft: 'not-a-function' })
    assert.equal(api.inputActionsFor(BARE_B), actionsB, '不合法的 InputActions 不得覆盖已有登记')
    api.rememberInputActions(undefined, actionsB)
    assert.equal(api.inputActionsFor(BARE_B), actionsB, '无会话 id 的登记忽略')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('/undo 斜杠注册：registerSource 契约、candidates 过滤/文案、matchEnter 与 onPick 裁决', async () => {
  const timers = quarantineTimers()
  const it = fakeInputTriggers()
  const h = mountClient(src, { services: { inputTriggers: it } })
  h.g.window.__MOPS_TEST_INPUT_TRIGGERS = it
  const toasts = captureToasts(h)
  try {
    assert.equal(it.sources.length, 1, 'inputTriggers 就绪时必须注册一个 source')
    const source = it.sources[0]
    assert.equal(source.trigger, '/')
    assert.equal(source.name, 'message-ops', '命令分组用插件名')
    assert.equal(source.order, 20)

    const all = source.candidates(null, { query: '' })
    assert.ok(all && typeof all.then === 'function', 'candidates 必须返回 Promise（宿主直接 .then）')
    const cands = await all
    assert.deepEqual(cands.map(c => c.name), ['undo', 'redo'])
    assert.deepEqual(cands.map(c => c.value), ['undo', 'redo'])
    assert.deepEqual(cands.map(c => c.icon), ['undo', 'redo'])
    assert.equal(cands[0].label, '回滚上一条消息')
    assert.equal(cands[0].description, '移除最后一条用户消息，原文回填输入框')
    assert.equal(cands[1].label, '恢复上一条被回滚的消息')
    assert.equal(cands[1].description, '把回滚掉的消息重新放回对话')

    assert.deepEqual((await source.candidates(null, { query: 'UND' })).map(c => c.name), ['undo'], 'query 小写化后前缀过滤')
    assert.deepEqual((await source.candidates(null, { query: ' redo ' })).map(c => c.name), ['redo'], 'query 去空白后过滤')
    assert.deepEqual((await source.candidates(null, {})).map(c => c.name), ['undo', 'redo'], '缺 req 时返回全集')
    assert.deepEqual((await source.candidates(null, undefined)).map(c => c.name), ['undo', 'redo'])

    // 未挂会话：命令被消费但动作失败（只报错、不发写请求）
    assert.equal(source.matchEnter(null, '/undo'), 'handled', '返回 handled 才能阻止宿主把 /undo 当消息发出')
    assert.equal(source.matchEnter(null, ' /UNDO '), 'handled', '首尾空白与大小写都归一')
    assert.equal(source.matchEnter(null, '/redo'), 'handled')
    assert.equal(source.matchEnter(null, '/nope'), undefined, '不是本 source 的命令必须交回管线')
    assert.equal(source.onPick({ candidate: { value: 'undo' } }), 'handled')
    assert.equal(source.onPick({ candidate: { value: 'redo' } }), 'handled')
    assert.equal(source.onPick({ candidate: { value: 'other' } }), undefined, '未知候选交回管线')
    assert.equal(source.onPick(null), undefined)
    assert.equal(source.onPick({}), undefined)

    // 未挂任何组件时 runtime 没有根实例，settle() 无意义；上述动作全部同步完成
    const missing = toasts.filter(t => t.msg === '没有可回滚的消息')
    assert.ok(missing.length >= 1, '无会话/无缓存时 /undo 必须报「没有可回滚的消息」，实际: ' + JSON.stringify(toasts))
    assert.equal(missing[0].kind, 'error')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('/undo 端到端：缓存目标来自当前会话，成功后 POST 裸 uuid + 原文写回草稿 + 立刻遮蔽', async () => {
  const timers = quarantineTimers()
  const posts = []
  let shadowedFrom = null
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      const rows = [
        userMsg(10, '第一句内容', { visible: !(shadowedFrom != null && 10 >= shadowedFrom), shadowed: shadowedFrom != null && 10 >= shadowedFrom }),
        { seq: 12, role: 'assistant', sourceKind: 'assistant', visible: true, shadowed: false, snippet: '回答12' },
        userMsg(13, '第二句内容', { visible: !(shadowedFrom != null && 13 >= shadowedFrom), shadowed: shadowedFrom != null && 13 >= shadowedFrom }),
      ]
      return okRes({ session: { id: BARE }, running: false, messages: rows })
    }
    // 0.66.0（opencode 对齐）：/undo 先发 /stage（只写元数据），旧服务端才退回 /revert。
    // 这里两条都记进 posts —— 断言的是「目标 seq / 裸 uuid / 首次提交」这些语义。
    if (url === '/api/message-ops/stage' || url === '/api/message-ops/revert') {
      const body = JSON.parse(init.body)
      posts.push(body)
      shadowedFrom = body.seq
      return okRes({ ok: true, staged: url.endsWith('/stage') })
    }
    return okRes({})
  }
  const it = fakeInputTriggers()
  const h = mountClient(src, { fetch, services: { inputTriggers: it } })
  h.g.window.__MOPS_TEST_INPUT_TRIGGERS = it
  const toasts = captureToasts(h)
  try {
    const source = undoSource(h)
    // 没有会话也没有缓存：只报错，零 POST
    assert.equal(source.matchEnter(null, '/undo'), 'handled') // 无会话时的判定是同步的
    assert.equal(posts.length, 0, '无目标时不得发 /revert')
    assert.equal(toasts[0].msg, '没有可回滚的消息')
    assert.equal(toasts[0].kind, 'error')

    // 挂上会话 → 注入器扫描把 rowsCache 填好（真实路径，不直接调私有函数）
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    await primeRowsCache(h)
    assert.equal(posts.length, 0, '光挂会话/扫描不得发写请求')

    assert.equal(source.matchEnter(null, '/undo'), 'handled')
    await h.settle()
    assert.equal(posts.length, 1, '/undo 只发一次写请求')
    // 0.68.2：写请求带 opId（幂等重试用）；断言只关心会话/目标本身。
    assert.deepEqual(
      { sessionId: posts[0].sessionId, seq: posts[0].seq },
      { sessionId: BARE, seq: 13 },
      '/undo 选最后一条可见真实用户消息，sessionId 用裸 uuid',
    )
    // 0.66.0：/undo 现在是 stage（未写日志），文案必须如实这么说，而不是「已回滚」。
    assert.equal(toasts.at(-1).msg, '已回撤 · 尚未写入日志（可随时撤销）', 'stage 语义必须在文案上如实反映')
    assert.equal(toasts.at(-1).kind, 'ok')
    const raw = h.g.localStorage.getItem(DRAFT_KEY + SID)
    assert.ok(raw, '必须写宿主草稿键 dsh.conversation.<sessionId>')
    assert.equal(JSON.parse(raw).draft, '第二句内容', '被回滚那条自己的原文回填输入框')

    // 本地立刻标遮蔽：第二次 /undo 必须退到上一条，而不是重复打 seq 13
    assert.equal(source.matchEnter(null, '/undo'), 'handled')
    await h.settle()
    assert.deepEqual({ sessionId: posts[1].sessionId, seq: posts[1].seq }, { sessionId: BARE, seq: 10 }, '被遮蔽的 seq 不得再次成为目标（防 409 重复回撤）')
    assert.equal(JSON.parse(h.g.localStorage.getItem(DRAFT_KEY + SID)).draft, '第一句内容')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('/undo 会话守卫：切到会话 B 后不得拿 A 缓存的 seq 发 /revert', async () => {
  const timers = quarantineTimers()
  const posts = []
  const rowsByBare = {
    [BARE]: [userMsg(5, 'A 的第一句'), { seq: 7, role: 'assistant', sourceKind: 'assistant', visible: true, shadowed: false, snippet: 'A 回答' }],
    [BARE_B]: [userMsg(9, 'B 的第一句')],
  }
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      const sid = new URL('http://x' + url).searchParams.get('sessionId')
      return okRes({ session: { id: sid }, running: false, messages: sessionRows(sid, rowsByBare) })
    }
    if (url === '/api/message-ops/stage' || url === '/api/message-ops/revert') {
      const body = JSON.parse(init.body)
      // 会话守卫：stage 也必须带对会话（裸 uuid），否则同样会写错会话。
      posts.push({ ...body, sessionId: body.sessionId })
      return okRes({ ok: true, staged: url.endsWith('/stage') })
    }
    return okRes({})
  }
  const it = fakeInputTriggers()
  const h = mountClient(src, { fetch, services: { inputTriggers: it } })
  h.g.window.__MOPS_TEST_INPUT_TRIGGERS = it
  const toasts = captureToasts(h)
  try {
    const source = undoSource(h)
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    await primeRowsCache(h)

    // 切到 B：B 的首拉还没回，__currentSessionId 已是 B，而 rowsCache 仍是 A
    h.mount(h.component(DOCK_ID), { sessionId: SID_B })
    assert.equal(source.matchEnter(null, '/undo'), 'handled')
    await h.settle()
    assert.equal(posts.length, 0, '缓存属于 A 时绝不能把 A 的 seq 写到 B 的 /revert')
    assert.equal(toasts.at(-1).msg, '没有可回滚的消息')
    assert.equal(toasts.at(-1).kind, 'error')

    // B 的扫描落地后再 /undo：用 B 自己的目标
    await primeRowsCache(h, BARE_B)
    assert.equal(source.matchEnter(null, '/undo'), 'handled')
    await h.settle()
    assert.deepEqual(posts.map(p => ({ sessionId: p.sessionId, seq: p.seq })), [{ sessionId: BARE_B, seq: 9 }])
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('/redo：无活跃 marker 只报错；有 marker 用 marker seq 调 /restore 并广播 CHANGED', async () => {
  const timers = quarantineTimers()
  const posts = []
  const changes = []
  const withMarker = { value: false }
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      const rows = [userMsg(10, '问题十'), { seq: 11, role: 'user', sourceKind: 'user', visible: false, shadowed: true, snippet: '旧' }]
      if (withMarker.value) {
        rows.push({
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
          pendingTurns: [{ upTo: 15, count: 1, preview: '一轮' }],
          snippet: '[消息回滚]',
        })
      }
      return okRes({ session: { id: BARE }, running: false, messages: rows })
    }
    if (url === '/api/message-ops/restore') {
      posts.push(JSON.parse(init.body))
      return okRes({ restoredCount: 1, skipped: 0 })
    }
    return okRes({})
  }
  const it = fakeInputTriggers()
  const h = mountClient(src, { fetch, services: { inputTriggers: it } })
  h.g.window.__MOPS_TEST_INPUT_TRIGGERS = it
  const toasts = captureToasts(h)
  h.g.window.addEventListener(CHANGED_EVENT, () => changes.push(1))
  try {
    const source = undoSource(h)
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()

    // 无 marker：报错，不写盘
    withMarker.value = false
    assert.equal(source.matchEnter(null, '/redo'), 'handled')
    await h.settle()
    assert.equal(posts.length, 0)
    assert.equal(toasts.at(-1).msg, '没有可恢复的回滚')
    assert.equal(toasts.at(-1).kind, 'error')

    // 有 marker：先让权威数据变（CHANGED 会作废读缓存并让 dock 重拉），再 /redo。
    // 也顺带证明 /redo 不是拿着 1s 读合并窗里的旧 marker 列表乱执行。
    withMarker.value = true
    h.g.window.dispatchEvent(new h.g.CustomEvent(CHANGED_EVENT))
    await h.settle()
    const before = changes.length
    assert.equal(source.matchEnter(null, '/redo'), 'handled')
    await h.settle()
    assert.deepEqual(
      posts.map(p => ({ sessionId: p.sessionId, seq: p.seq })),
      [{ sessionId: BARE, seq: 20 }],
      'seq=20 是 marker seq；不带 upToSeq（整段恢复）',
    )
    assert.ok(posts.every(p => typeof p.opId === 'string' && p.opId.length > 0), '/redo 的 /restore 必须带 opId')
    assert.equal(toasts.at(-1).msg, '已恢复上一条被回滚的消息')
    assert.equal(toasts.at(-1).kind, 'ok')
    assert.ok(changes.length > before, '写盘成功后必须 emitChanged（作废缓存 + dock 重拉）')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('慢机不假红：/messages 延迟 200ms 时「滚动 → rowsCache → /undo」仍靠事件推进', async () => {
  const timers = quarantineTimers()
  const posts = []
  const messageDelays = []
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      const startedAt = Date.now()
      await new Promise(r => setTimeout(r, 200))
      messageDelays.push(Date.now() - startedAt)
      return okRes({ session: { id: BARE }, running: false, messages: [userMsg(10, '慢机下的唯一一句')] })
    }
    if (url === '/api/message-ops/stage' || url === '/api/message-ops/revert') {
      posts.push(JSON.parse(init.body))
      return okRes({ ok: true, staged: url.endsWith('/stage') })
    }
    return okRes({})
  }
  const it = fakeInputTriggers()
  const h = mountClient(src, { fetch, services: { inputTriggers: it } })
  h.g.window.__MOPS_TEST_INPUT_TRIGGERS = it
  const toasts = captureToasts(h)
  try {
    const source = undoSource(h)
    h.mount(h.component(DOCK_ID), { sessionId: SID })

    // 旧写法在这里 sleep(60) 就断言 —— 200ms 的 /messages 还没回来，必假红。
    await primeRowsCache(h)
    assert.ok(messageDelays.length >= 1, 'primeRowsCache 返回时延迟中的 /messages 仍未回来；实际 rowsCache=' + JSON.stringify(h.api.__test.peekRowsCache()))
    assert.ok(messageDelays[0] >= 190, '实测 /messages 延迟: ' + messageDelays[0] + 'ms')
    assert.equal(posts.length, 0, '光挂会话/扫描不得发写请求')

    assert.equal(source.matchEnter(null, '/undo'), 'handled')
    await h.settle()
    assert.deepEqual(posts.map(p => ({ sessionId: p.sessionId, seq: p.seq })), [{ sessionId: BARE, seq: 10 }], '慢机下 /undo 仍取到滚动后落地的缓存目标')
    assert.equal(toasts.at(-1).msg, '已回撤 · 尚未写入日志（可随时撤销）')
    assert.equal(toasts.at(-1).kind, 'ok')
    assert.equal(JSON.parse(h.g.localStorage.getItem(DRAFT_KEY + SID)).draft, '慢机下的唯一一句')
  } finally {
    h.dispose()
    timers.restore()
  }
})
