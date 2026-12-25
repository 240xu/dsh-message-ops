/**
 * 0.80.3 · 面板 staged / deferredPurge / forceArm 的跨会话与回收站视图隔离（真执行）。
 *
 * 旧实现：
 *   · EVENT 打开/切换会话与 trashOnly 入口都不清空 `staged` / `deferredPurge` /
 *     `forceArm` / `stageSupported`，A 会话的待提交横幅会出现在 B 会话或回收站视图；
 *   · `staged` 不记录所属 sessionId，提交/撤销只拿当前 target 的 id，存在跨会话提交风险；
 *   · `/stage/state` 失败（非 2xx 或网络错）时直接 return/静默，旧的本地 stage 横幅残留；
 *   · `/stage/state` 404/405 说明服务端没有该能力，却继续走 stage 写路径。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const A_BARE = 'aaaa0000-1111-4222-8333-444455556666'
const B_BARE = 'bbbb0000-1111-4222-8333-444455556666'
const A = 'session-' + A_BARE
const B = 'session-' + B_BARE
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })
const normSid = raw => {
  const s = String(raw || '')
  return s.startsWith('session-') ? s : 'session-' + s
}
const bare = sid => sid.replace(/^session-/, '')

const row = (seq, role) => ({
  seq,
  role,
  visible: true,
  shadowed: false,
  snippet: (role === 'user' ? '用户问题' : '助手回答') + seq,
  fullText: '全文' + seq,
  time: 1790000000000 + seq,
})
const rowsOf = () => [row(2, 'user'), row(3, 'assistant'), row(4, 'user'), row(5, 'assistant')]

function makeBackend() {
  const state = {
    stageSupported: { [A]: true, [B]: true },
    stages: { [A]: null, [B]: null },
    stageStateMode: { [A]: 'ok', [B]: 'ok' },
    omitStageInMessages: { [A]: false, [B]: false },
    trash: [
      { trashId: 'tP', sessionId: 'session-hold', title: '仍被占用', state: 'pending-move', deletedAt: 1, expiresAt: 2 },
    ],
    purgeDeferred: true,
    posts: [],
  }
  const fetch = async (url, init) => {
    const s = String(url)
    const method = (init && init.method) || 'GET'
    const u = new URL('http://x' + s)
    if (s.startsWith('/api/message-ops/messages')) {
      const sid = normSid(u.searchParams.get('sessionId'))
      return okRes({
        session: { id: bare(sid), title: '面板会话', confirmTitle: '面板会话' },
        running: false,
        total: 4,
        stageSupported: state.stageSupported[sid] === true,
        ...(state.omitStageInMessages[sid] ? {} : { stage: state.stages[sid] }),
        messages: rowsOf(),
      })
    }
    if (s.startsWith('/api/message-ops/stage/state')) {
      const sid = normSid(u.searchParams.get('sessionId'))
      const mode = state.stageStateMode[sid] || 'ok'
      if (mode === 'reject') throw new Error('stage state network down')
      if (mode === '404') return res(404, { ok: false, error: 'not found' })
      if (mode === '500') return res(500, { ok: false, error: 'stage state boom' })
      return okRes({ stage: state.stages[sid] })
    }
    if (s === '/api/message-ops/stage' && method === 'POST') {
      const body = JSON.parse(init.body)
      state.posts.push({ url: s, body })
      const sid = normSid(body.sessionId)
      const stage = { kind: body.kind, seq: body.seq, upToSeq: null, createdAt: 1, commitAt: 2, expiresAt: 3 }
      state.stages[sid] = stage
      return okRes({ stage })
    }
    if (s === '/api/message-ops/stage/commit') {
      const body = JSON.parse(init.body)
      state.posts.push({ url: s, body })
      state.stages[normSid(body.sessionId)] = null
      return okRes({ staged: true, shadowedSeqs: [4, 5] })
    }
    if (s === '/api/message-ops/stage/cancel') {
      const body = JSON.parse(init.body)
      state.posts.push({ url: s, body })
      state.stages[normSid(body.sessionId)] = null
      return okRes({ cancelled: true })
    }
    if (s === '/api/message-ops/revert' || s === '/api/message-ops/delete') {
      const body = JSON.parse(init.body)
      state.posts.push({ url: s, body })
      return okRes({ shadowedSeqs: [body.seq] })
    }
    if (s.startsWith('/api/message-ops/session/trash')) {
      return okRes({ entries: state.trash.map(e => ({ ...e })) })
    }
    if (s === '/api/message-ops/session/purge') {
      const body = JSON.parse(init.body)
      state.posts.push({ url: s, body })
      if (state.purgeDeferred) return okRes({ deferred: true, trashId: body.trashId, title: '仍被占用' })
      state.trash = state.trash.filter(e => e.trashId !== body.trashId)
      return okRes({})
    }
    if (s === '/api/message-ops/session/restore') {
      const body = JSON.parse(init.body)
      state.posts.push({ url: s, body })
      state.trash = state.trash.filter(e => e.trashId !== body.trashId)
      return okRes({})
    }
    if (s.startsWith('/api/message-ops/text')) return okRes({ text: '全文' })
    if (s.startsWith('/api/message-ops/prefs')) return okRes({ prefs: { v: 1, trashLocation: 'floating' } })
    if (s.startsWith('/api/message-ops/search')) return okRes({ results: [] })
    return okRes({})
  }
  return { state, fetch }
}

function makeHub() {
  const channels = new Set()
  const factory = class StubBroadcastChannel {
    constructor(name) {
      this.name = String(name)
      this.closed = false
      this.onmessage = null
      channels.add(this)
    }
    postMessage(data) {
      const payload = typeof structuredClone === 'function' ? structuredClone(data) : JSON.parse(JSON.stringify(data))
      for (const other of Array.from(channels)) {
        if (other === this || other.closed || other.name !== this.name) continue
        if (typeof other.onmessage === 'function') other.onmessage({ data: payload })
      }
    }
    close() {
      this.closed = true
      channels.delete(this)
    }
  }
  return { factory, channels }
}

const openEvent = async (h, detail) => {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail }))
  await h.settle()
}
const mountPanel = async h => {
  h.mount(h.component(PANEL), {})
  await h.settle()
}
const openSession = (h, sid) => openEvent(h, { sessionId: sid, title: '面板会话' })
const openTrashOnly = h => openEvent(h, { trashOnly: true })

async function selectRow(h, seq) {
  const node = h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
  assert.ok(node, `消息行 #${seq} 必须已渲染`)
  h.click(node)
  await h.settle()
}

async function revertViaPanel(h, seq) {
  await selectRow(h, seq)
  const revert = h.findAll(n => n.type === 'button' && /回滚到此条/.test(h.textOf(n)))[0]
  assert.ok(revert, '必须有「回滚到此条」')
  h.click(revert)
  await h.settle()
  const confirm = h.findAll(n => n.type === 'button' && /确认回滚/.test(h.textOf(n)))[0]
  assert.ok(confirm, '必须进入确认层')
  h.click(confirm)
  await h.settle(20)
}

const btnByText = (h, re) => h.findAll(n => n.type === 'button' && re.test(h.textOf(n)))[0]
const purgeBtn = h =>
  h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction danger' && /永久删除/.test(h.textOf(n)))[0]
const forceBtn = h =>
  h.findAll(n => n.type === 'button' && /仍然立即删除|再次点击确认强制删除/.test(h.textOf(n)))[0]

test('跨会话：A 的本地 stage 不带到 B；切到 B 后可在 B 上重新 stage 并提交到 B', async () => {
  const timers = quarantineTimers()
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await mountPanel(h)
    await openSession(h, A)
    await revertViaPanel(h, 4)
    assert.equal(be.state.posts.length, 1)
    assert.equal(be.state.posts[0].url, '/api/message-ops/stage')
    assert.equal(be.state.posts[0].body.sessionId, A)
    assert.match(h.text(), /尚未写入日志/, 'A 会话本地 stage 横幅出现')

    // 切到 B：A 的 staged 横幅不得残留（即使 B 的 /stage/state 探测失败也不得留下旧横幅）
    be.state.stageStateMode[B] = '500'
    await openSession(h, B)
    assert.doesNotMatch(h.text(), /尚未写入日志/, '切到 B 后不得显示 A 的待提交横幅')
    assert.equal(btnByText(h, /立即提交/), undefined, 'B 视图不得出现 A 的提交按钮')
    assert.equal(be.state.posts.filter(p => p.url === '/api/message-ops/stage/commit').length, 0)
    be.state.stageStateMode[B] = 'ok'

    // B 自己的 stage 必须带 B 的 sessionId，并提交到 B
    await revertViaPanel(h, 2)
    const stageB = be.state.posts.at(-1)
    assert.equal(stageB.url, '/api/message-ops/stage')
    assert.equal(stageB.body.sessionId, B, 'B 的 stage 必须绑定 B 会话')
    assert.match(h.text(), /尚未写入日志/)
    h.click(btnByText(h, /立即提交/))
    await h.settle(20)
    const commit = be.state.posts.at(-1)
    assert.equal(commit.url, '/api/message-ops/stage/commit')
    assert.equal(commit.body.sessionId, B, '提交必须提交 B 的 stage，不能用 A 的 id')
    assert.equal(typeof commit.body.opId, 'string')
    assert.equal(be.state.posts.filter(p => p.url === '/api/message-ops/stage/commit').length, 1)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('跨会话：B 服务端自带的 stage 正常显示，且按 B 的条数与 sessionId 提交', async () => {
  const timers = quarantineTimers()
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await mountPanel(h)
    await openSession(h, A)
    await revertViaPanel(h, 4) // A 本地 stage（revert 遮蔽 2 条）
    assert.match(h.text(), /已回撤 2 条/)

    // B 在服务端已有自己的 delete stage（只遮蔽 1 条）
    be.state.stages[B] = { kind: 'delete', seq: 2, upToSeq: null, createdAt: 1, commitAt: 2, expiresAt: 3 }
    await openSession(h, B)
    assert.match(h.text(), /已回撤 1 条/, 'B 应显示服务端自己的 delete stage（1 条），不能沿用 A 的 2 条')
    assert.doesNotMatch(h.text(), /已回撤 2 条/)
    h.click(btnByText(h, /立即提交/))
    await h.settle(20)
    const commit = be.state.posts.at(-1)
    assert.equal(commit.url, '/api/message-ops/stage/commit')
    assert.equal(commit.body.sessionId, B)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('回收站入口与切换会话清空 staged / deferredPurge / forceArm 残留', async () => {
  const timers = quarantineTimers()
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await mountPanel(h)
    await openSession(h, A)
    await revertViaPanel(h, 4)
    assert.match(h.text(), /尚未写入日志/)

    // 进入回收站专用入口：A 的 stage 横幅不得带到回收站视图
    await openTrashOnly(h)
    assert.equal(h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-trash')[0].props['aria-selected'], true)
    assert.match(h.text(), /仍被占用/, '回收站条目正常渲染')
    assert.doesNotMatch(h.text(), /尚未写入日志/, '回收站视图不得显示会话的 stage 横幅')
    assert.equal(btnByText(h, /立即提交/), undefined)

    // 触发延后删除横幅，再点一次进入强制确认态（forceArm）
    h.click(purgeBtn(h))
    await h.settle()
    h.click(purgeBtn(h))
    await h.settle()
    assert.match(h.text(), /重启宿主后自动删除/, '延后删除横幅出现')
    assert.ok(forceBtn(h), '强制删除出口出现')
    h.click(forceBtn(h))
    await h.settle()
    assert.match(h.text(), /再次点击确认强制删除/, '第一次点强制入口只进入确认态')
    assert.equal(be.state.posts.filter(p => p.url === '/api/message-ops/session/purge').length, 1, '确认态不得发强制删除')

    // 打开会话 B：deferredPurge 横幅与 forceArm 都必须清空
    await openSession(h, B)
    assert.doesNotMatch(h.text(), /重启宿主后自动删除/, '切会话后 deferredPurge 横幅必须清空')
    assert.equal(forceBtn(h), undefined, '切会话后强制删除按钮必须消失')
    assert.match(h.text(), /用户问题2/, 'B 会话正常渲染')

    // 再进回收站：旧 deferredPurge 不得回来；重新触发延后删除时 forceArm 必须已撤防
    await openTrashOnly(h)
    assert.doesNotMatch(h.text(), /重启宿主后自动删除/, '重新进入回收站不得残留旧 deferredPurge')
    h.click(purgeBtn(h))
    await h.settle()
    h.click(purgeBtn(h))
    await h.settle()
    assert.match(h.text(), /重启宿主后自动删除/)
    assert.match(h.text(), /仍然立即删除/, 'forceArm 已清空：重新触发后第一次点击前仍是初始文案')
    assert.doesNotMatch(h.text(), /再次点击确认强制删除/)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('/stage/state 404：标记 stage 不可用，写操作回退直接 /revert（不再走 /stage）', async () => {
  const timers = quarantineTimers()
  const be = makeBackend()
  be.state.stageStateMode[A] = '404'
  const h = mountClient(src, { fetch: be.fetch })
  try {
    await mountPanel(h)
    await openSession(h, A)
    await revertViaPanel(h, 4)
    const post = be.state.posts.at(-1)
    assert.equal(post.url, '/api/message-ops/revert', 'stage/state 404 后必须回退直接写路径')
    assert.equal(post.body.sessionId, A)
    assert.equal(be.state.posts.filter(p => p.url === '/api/message-ops/stage').length, 0, '不得再尝试 /stage')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('/stage/state 失败（500 / 网络错）：刷新后清掉旧的本地 stage 残留', async () => {
  const timers = quarantineTimers()
  const hub = makeHub()
  const be = makeBackend()
  const h = mountClient(src, { fetch: be.fetch, broadcastChannel: hub.factory })
  try {
    await mountPanel(h)
    await openSession(h, A)
    await revertViaPanel(h, 4)
    assert.match(h.text(), /尚未写入日志/, '前置：本地 stage 横幅已建立')
    await new Promise(resolve => setTimeout(resolve, 15))

    // 让刷新探测失败（500）且 /messages 不再带 stage：旧实现会保留本地 staged 横幅
    be.state.stageStateMode[A] = '500'
    be.state.omitStageInMessages[A] = true
    be.state.stages[A] = null
    const sender = new (h.g.window.BroadcastChannel)('dsh-message-ops')
    sender.postMessage({ v: 1, type: 'changed', source: 'external-tab', sessionId: A_BARE, kind: 'revert' })
    await new Promise(resolve => setTimeout(resolve, 320))
    await h.settle()
    assert.doesNotMatch(h.text(), /尚未写入日志/, 'stage/state 500 后旧的本地 stage 残留必须清除')
    assert.equal(btnByText(h, /立即提交/), undefined)

    // 网络 reject 同样清掉残留
    await revertViaPanel(h, 4)
    assert.match(h.text(), /尚未写入日志/)
    await new Promise(resolve => setTimeout(resolve, 15))
    be.state.stageStateMode[A] = 'reject'
    sender.postMessage({ v: 1, type: 'changed', source: 'external-tab', sessionId: A_BARE, kind: 'revert' })
    await new Promise(resolve => setTimeout(resolve, 320))
    await h.settle()
    assert.doesNotMatch(h.text(), /尚未写入日志/, 'stage/state 网络失败后旧的本地 stage 残留必须清除')
  } finally {
    h.dispose()
    timers.restore()
  }
})
