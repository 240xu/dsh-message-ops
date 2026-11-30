/**
 * 0.39.0：操作面板（OpsPanel）的确认层 / 409 运行态 / 分支动作用例（真执行）。
 *
 * 已有 client-render-panel.test.js 覆盖：打开事件、消息行、Tab、会话切换、加载失败重试。
 * 本文件补：
 *   · 整会话删除的 expectedTitle 闸（空/错标题禁用，完全匹配才发 POST）
 *   · 删除失败留在确认层、可重试；成功后的请求体/toast/关闭
 *   · 写操作 409 → 面板自动切「运行中」→ 有限重查把 running 同步回权威值后解锁
 *   · 分叉按钮的出现条件（仅用户消息、未遮蔽、非运行中、未 busy）
 *   · 分叉成功：官方 sessions.fork 的边界参数、全文写入子会话草稿、成功横幅
 *   · 分叉取全文失败：文案必须点名「不会用摘要代替」，且不得调 fork
 *
 * 一律注入 devkit toast 捕获 + 定时器隔离（见 test/_timers.js）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers, waitFor } from './_timers.js'

const src = readSource()
const BARE = '22222222-3333-4444-8555-666666666666'
const SID = 'session-' + BARE
const PANEL = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'

function res(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}
const okRes = body => res(200, { ok: true, ...body })

function captureToasts(h) {
  const toasts = []
  h.g.window.__dshDevkit = { toast: (msg, opts) => toasts.push({ msg: String(msg), kind: opts && opts.kind }) }
  return toasts
}

function openPanel(h, detail = {}) {
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '面板会话', ...detail } }))
}

const userRow = (seq, extra = {}) => ({ seq, role: 'user', visible: true, shadowed: false, snippet: '用户问题' + seq, fullText: '用户问题全文' + seq, ...extra })
const assistantRow = (seq, extra = {}) => ({ seq, role: 'assistant', visible: true, shadowed: false, snippet: '助手回答' + seq, ...extra })

const buttonOf = (h, className, re) =>
  h.findAll(n => n.type === 'button' && n.props.className === className && (!re || re.test(h.textOf(n))))[0]
const pickRow = async (h, seq) => {
  const node = h.findAll(n => n.props && n.props.id === 'mops-opt-' + seq)[0]
  assert.ok(node, '消息行 #' + seq + ' 必须已渲染')
  h.click(node)
  await h.settle()
}
const deleteTitleInput = h => h.findAll(n => n.type === 'input' && n.props.id === 'mops-delete-title-input')[0]

test('删除整条会话：expectedTitle 完全匹配才允许提交；请求体/收尾/toast 正确', async () => {
  const timers = quarantineTimers()
  const state = { posts: [] }
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: '面板标题', confirmTitle: '确认标题' },
        running: false,
        messages: [userRow(2), assistantRow(3)],
      })
    }
    if (url === '/api/message-ops/session/delete') {
      state.posts.push(JSON.parse(init.body))
      return okRes({})
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()

    const del = buttonOf(h, 'mopsDanger')
    assert.equal(del.props.disabled, false, '信息就绪、非运行中 → 可进入确认层')
    h.click(del)
    await h.settle()

    const input = deleteTitleInput(h)
    assert.ok(input, '确认层必须有标题输入框')
    assert.equal(input.props.placeholder, '确认标题', 'placeholder 用服务端 confirmTitle（不是可见标题）')
    assert.equal(input.props.disabled, false)
    assert.equal(input.props.autoFocus, true, '打开确认层应聚焦输入框')

    const confirmBtn = () => buttonOf(h, 'mopsAction danger', /确认删除/)
    assert.equal(confirmBtn().props.disabled, true, '空输入不能删')
    input.props.onChange({ target: { value: '面板标题' } })
    h.flush()
    assert.equal(confirmBtn().props.disabled, true, '可见标题 ≠ expectedTitle → 仍禁用')
    assert.equal(state.posts.length, 0, '闸未通过前不得发请求')
    input.props.onChange({ target: { value: '  确认标题  ' } })
    h.flush()
    // 客户端与服务端都按 trim 后比较（src/session-trash.js:537），前后空白不改变判定
    assert.equal(confirmBtn().props.disabled, false, '首尾空白按 trim 容忍（两端同口径）')
    input.props.onChange({ target: { value: '确认标题' } })
    h.flush()
    assert.equal(confirmBtn().props.disabled, false, '完全匹配才解除')

    h.click(confirmBtn())
    await h.settle()
    assert.deepEqual(state.posts, [{ sessionId: SID, confirmTitle: '确认标题' }], 'POST 体用面板会话 id + 用户输入的标题')
    assert.equal(toasts.length, 1)
    assert.equal(toasts[0].msg, '会话已移入回收站')
    assert.equal(toasts[0].kind, 'ok')
    assert.equal(h.tree(), null, '删除成功后关闭面板（不再靠整页 reload）')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('删除失败：错误留在确认层内、输入不丢，可原样重试成功', async () => {
  const timers = quarantineTimers()
  const state = { deletes: 0, posts: [] }
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: '面板标题', confirmTitle: '确认标题' },
        running: false,
        messages: [userRow(2)],
      })
    }
    if (url === '/api/message-ops/session/delete') {
      state.deletes += 1
      state.posts.push(JSON.parse(init.body))
      if (state.deletes === 1) return res(500, { ok: false, error: 'delete boom' })
      return okRes({})
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    h.click(buttonOf(h, 'mopsDanger'))
    await h.settle()
    const input = deleteTitleInput(h)
    input.props.onChange({ target: { value: '确认标题' } })
    h.flush()

    h.click(buttonOf(h, 'mopsAction danger', /确认删除/))
    await h.settle()
    assert.match(h.text(), /操作失败：delete boom/, '失败必须在确认层里可见')
    assert.ok(deleteTitleInput(h), '确认层不能因为失败被拆掉')
    assert.equal(deleteTitleInput(h).props.value, '确认标题', '已输入的标题不能丢')
    assert.equal(buttonOf(h, 'mopsAction danger', /确认删除/).props.disabled, false, 'busy 复位 → 可重试')
    assert.equal(h.tree() === null, false, '失败不得关面板')
    assert.equal(toasts.length, 0, '删除失败不报成功 toast')

    h.click(buttonOf(h, 'mopsAction danger', /确认删除/))
    await h.settle()
    assert.equal(state.deletes, 2, '重试确实再次提交')
    assert.equal(toasts[0].msg, '会话已移入回收站')
    assert.equal(h.tree(), null)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('写操作 409：面板切「运行中」→ 有限重查同步权威 running 后解锁', async () => {
  const timers = quarantineTimers()
  const state = { resolve409: null, revertPosts: 0, running: false }
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话' }, running: state.running, messages: [userRow(2), assistantRow(3)] })
    }
    if (String(url).startsWith('/api/message-ops/text')) return okRes({})
    if (url === '/api/message-ops/revert') {
      state.revertPosts += 1
      return new Promise(resolve => {
        state.resolve409 = () => resolve(res(409, { ok: false, error: 'session is running; stop it first' }))
      })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    await pickRow(h, 2)

    h.click(buttonOf(h, 'mopsAction primary', /回滚到此条/))
    await h.settle()
    assert.equal(buttonOf(h, 'mopsAction danger', /确认回滚/).props.disabled, false)
    h.click(buttonOf(h, 'mopsAction danger', /确认回滚/))
    await new Promise(r => setTimeout(r, 0)) // 让挂起中的 revert 请求真正发出
    h.flush()

    const section = h.findAll(n => n.type === 'section')[0]
    assert.equal(section.props['aria-busy'], 'true', '在途动作 → 面板 aria-busy')
    assert.equal(buttonOf(h, 'mopsAction danger', /处理中…/).props.disabled, true, '在途按钮禁用并报「处理中…」')
    assert.equal(state.revertPosts, 1, '确认后只发一次请求')

    state.resolve409()
    await h.settle()
    assert.match(h.text(), /session is running; stop it first/, '409 的服务端原因必须在确认层里可见')
    assert.equal(buttonOf(h, 'mopsAction primary', /回滚到此条/).props.disabled, true, '回滚按钮应随 running 变灰')
    assert.equal(h.findAll(n => n.type === 'div' && n.props.className === 'mopsBanner warn').length, 0, '确认层开着时不叠两层提示')

    h.click(buttonOf(h, 'mopsAction', /取消/))
    await h.settle()
    assert.match(h.text(), /会话正在运行：回滚、删除、分支需先停止。/)
    assert.equal(buttonOf(h, 'mopsAction primary', /回滚到此条/).props.disabled, true)
    assert.equal(buttonOf(h, 'mopsDanger').props.disabled, true, '运行中禁止删整会话')
    assert.equal(h.findAll(n => n.type === 'section')[0].props['aria-busy'], undefined, '动作落地后不再 busy')

    // 1s/3s/8s 有限重查：服务端报告已停止 → 自动解锁（PA-1）。
    // 等「横幅消失」这个可观测不变量，而不是 sleep(1200) 赌 1s 定时器按时触发。
    const unlocked = await waitFor(async () => {
      await h.settle()
      return !/会话正在运行/.test(h.text())
    })
    assert.ok(unlocked, '有限重查必须把 running 同步回权威值（3s 内横幅仍未消失）')
    assert.equal(buttonOf(h, 'mopsAction primary', /回滚到此条/).props.disabled, false, '停止运行后按钮重新可用')
    assert.equal(h.findAll(n => n.type === 'section')[0].props['aria-busy'], undefined)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('分叉按钮条件：仅用户消息 + 未遮蔽 + 非运行中；成功后边界/草稿/横幅正确', async () => {
  const timers = quarantineTimers()
  const forks = []
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: '面板会话' },
        running: false,
        messages: [userRow(2, { turnStartSeq: 5 }), assistantRow(3), userRow(6, { visible: false, shadowed: true, fullText: '已回滚全文' })],
      })
    }
    if (String(url).startsWith('/api/message-ops/text')) return okRes({ text: '正文全文' })
    return okRes({})
  }
  const services = { sessions: { fork: async opts => { forks.push(opts); return 'child-1' } } }
  const h = mountClient(src, { fetch, services })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    const forkBtn = () => buttonOf(h, 'mopsAction', /从此条分叉/)
    assert.equal(forkBtn(), undefined, '未选中任何消息时不渲染动作按钮')

    await pickRow(h, 3)
    assert.equal(forkBtn().props.disabled, true, 'AI 消息不能分叉')
    assert.equal(forkBtn().props.title, '分叉只对用户消息可用（AI 消息没有可回填的原文）')
    assert.equal(buttonOf(h, 'mopsAction primary', /回滚到此条/).props.disabled, true, 'AI 消息也不能回滚')

    await pickRow(h, 2)
    assert.equal(forkBtn().props.disabled, false, '用户消息可分叉')
    assert.equal(forkBtn().props.title, '复制此条之前的对话到新会话，并把此条原文放回新会话输入框')

    const toggle = h.findAll(n => n.type === 'input' && n.props.type === 'checkbox')[0]
    toggle.props.onChange({ target: { checked: true } })
    h.flush()
    await h.settle()
    await pickRow(h, 6)
    assert.equal(forkBtn().props.disabled, true, '已遮蔽的消息不能分叉')
    assert.equal(buttonOf(h, 'mopsAction primary', /回滚到此条/).props.disabled, true, '已遮蔽的消息不能回滚')

    await pickRow(h, 2)
    h.click(forkBtn())
    // 等全文取数（150ms 尾随防抖）真正完成：以 sessions.fork 被调用为可观测事件，
    // 不再 sleep(220) 赌防抖定时器在慢机上按时触发。
    const forked = await waitFor(async () => {
      await h.settle()
      return forks.length > 0
    })
    assert.ok(forked, '分叉必须真的调用 sessions.fork（3s 内未发生 = 全文取数/防抖卡住）')
    await h.settle()

    assert.deepEqual(forks, [{ sessionId: SID, atSeq: 4, increaseTitle: true }], 'atSeq = turnStartSeq-1（before 语义的闭区间边界）')
    assert.equal(h.g.localStorage.getItem('dsh.conversation.child-1'), JSON.stringify({ draft: '正文全文' }), '原文全文写进子会话草稿')
    assert.match(h.text(), /已分叉：新会话 child-1/)
    assert.equal(toasts[0].msg, '已分叉：新会话 child-1')
    assert.equal(toasts[0].kind, 'ok')
    assert.ok(buttonOf(h, 'mopsAction primary', /打开新会话/), '成功横幅带「打开新会话」入口')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('分叉取全文失败：点名「不会用摘要代替」，且不得调用 fork', async () => {
  const timers = quarantineTimers()
  const forks = []
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话' }, running: false, messages: [userRow(2), assistantRow(3)] })
    }
    if (String(url).startsWith('/api/message-ops/text')) return res(500, { ok: false, error: 'text boom' })
    return okRes({})
  }
  const services = { sessions: { fork: async opts => { forks.push(opts); return 'child-1' } } }
  const h = mountClient(src, { fetch, services })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    await pickRow(h, 2)
    // 等「摘要回退提示」出现（可观测不变量），不赌 150ms 防抖 + 失败落地的墙钟。
    const noteShown = await waitFor(async () => {
      await h.settle()
      return h.findAll(n => n.props && n.props.className === 'mopsDetailNote').length === 1
    })
    assert.ok(noteShown, '全文取数失败必须在有限时间内回退并标注「只是摘要」')
    await h.settle()
    const note = h.findAll(n => n.props && n.props.className === 'mopsDetailNote')
    assert.equal(note.length, 1, '全文失败必须显式标注「这只是摘要」')
    assert.equal(h.textOf(note[0]), '原文读取失败，这里只是前 160 字摘要，不是完整消息。')

    h.click(buttonOf(h, 'mopsAction', /从此条分叉/))
    const refused = await waitFor(async () => {
      await h.settle()
      return /读取原文失败，无法分叉/.test(h.text())
    })
    assert.ok(refused, '取全文失败必须在有限时间内给出「无法分叉」文案')
    await h.settle()
    assert.equal(forks.length, 0, '取不到全文时绝不 fork（那会把 160 字摘要写进新会话）')
    assert.match(h.text(), /读取原文失败，无法分叉（不会用摘要代替）。/)
    assert.equal(toasts.length, 0)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('运行中：回滚/遮蔽/分叉/删会话全部禁用且 title 说明原因', async () => {
  const timers = quarantineTimers()
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话' }, running: true, messages: [userRow(2), assistantRow(3)] })
    }
    if (String(url).startsWith('/api/message-ops/text')) return okRes({ text: '正文' })
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h, { running: true })
    await h.settle()
    assert.equal(h.findAll(n => n.type === 'div' && n.props.className === 'mopsBanner warn').length, 1, '运行中必须有常驻提示')
    assert.match(h.text(), /会话正在运行：回滚、删除、分支需先停止。/)

    await pickRow(h, 2)
    assert.equal(buttonOf(h, 'mopsAction primary', /回滚到此条/).props.disabled, true)
    assert.equal(buttonOf(h, 'mopsAction danger', /遮蔽此条/).props.disabled, true)
    assert.equal(buttonOf(h, 'mopsAction', /从此条分叉/).props.disabled, true, '运行中分叉也禁用（宿主会拒绝运行中源会话）')
    const del = buttonOf(h, 'mopsDanger')
    assert.equal(del.props.disabled, true)
    assert.equal(del.props.title, '会话正在运行：回滚、删除、分支需先停止。', '禁用按钮要讲清原因')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('回滚成功：POST 裸/带前缀约定、toast/横幅、行内立即变「已回滚」并广播 CHANGED', async () => {
  const timers = quarantineTimers()
  const posts = []
  const changes = []
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({ session: { id: BARE, title: '面板会话' }, running: false, messages: [userRow(2), assistantRow(3), assistantRow(4)] })
    }
    if (String(url).startsWith('/api/message-ops/text')) return okRes({ text: '正文' })
    if (url === '/api/message-ops/revert') {
      posts.push(JSON.parse(init.body))
      return okRes({})
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  const toasts = captureToasts(h)
  h.g.window.addEventListener('dsh-message-ops:changed', () => changes.push(1))
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    await pickRow(h, 2)
    const before = changes.length

    h.click(buttonOf(h, 'mopsAction primary', /回滚到此条/))
    await h.settle()
    h.click(buttonOf(h, 'mopsAction danger', /确认回滚/))
    await h.settle()

    assert.deepEqual(posts, [{ sessionId: SID, seq: 2 }], '面板回滚提交 {sessionId, seq}（面板 target 保留带前缀的会话 id）')
    assert.equal(toasts.length, 1)
    assert.equal(toasts[0].msg, '回滚已生效')
    assert.equal(toasts[0].kind, 'ok')
    assert.match(h.text(), /回滚已生效/, '面板内也要留可见的成功横幅')
    assert.ok(changes.length > before, '写成功后必须 broadcast CHANGED（dock/缓存据此重算）')

    // 本地先把该条标成已回滚：默认（含已回滚关闭）列表立即隐藏这些行，
    // 动作按钮随之失效，不必等服务端重拉。
    assert.equal(h.findAll(n => n.props && n.props.id === 'mops-opt-2').length, 0, '被回滚的行默认从列表隐藏')
    assert.match(h.text(), /没有可显示的消息。/)
    assert.match(h.text(), /可见 0 · 已回滚 3/, '底部计数按本地已遮蔽状态立即更新')
    assert.equal(buttonOf(h, 'mopsAction primary', /回滚到此条/).props.disabled, true, '同一行不得再可回滚')
    assert.equal(h.findAll(n => n.type === 'button' && /确认回滚/.test(h.textOf(n))).length, 0, '成功后退出确认层')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('遮蔽单条：只遮蔽选中那一条（与回滚的「从此条起全遮蔽」不同），确认层与文案正确', async () => {
  const timers = quarantineTimers()
  const posts = []
  const fetch = async (url, init) => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: BARE, title: '面板会话' },
        running: false,
        messages: [userRow(2), assistantRow(3), assistantRow(4)],
      })
    }
    if (String(url).startsWith('/api/message-ops/text')) return okRes({ text: '正文' })
    if (url === '/api/message-ops/delete') {
      posts.push(JSON.parse(init.body))
      return okRes({})
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  const toasts = captureToasts(h)
  try {
    h.mount(h.component(PANEL), {})
    await h.settle()
    openPanel(h)
    await h.settle()
    await pickRow(h, 3) // AI 消息：可遮蔽、不可回滚

    h.click(buttonOf(h, 'mopsAction danger', /遮蔽此条/))
    await h.settle()
    assert.match(h.text(), /仅遮蔽 #3？/, '确认层标题点名目标 seq')
    assert.match(h.text(), /将遮蔽这 1 条消息，其他内容不动/, '正文说明只动一条')
    h.click(buttonOf(h, 'mopsAction danger', /确认遮蔽/))
    await h.settle()

    assert.deepEqual(posts, [{ sessionId: SID, seq: 3 }], '遮蔽单条走 /delete + 选中 seq')
    assert.equal(toasts[0].msg, '已遮蔽')
    assert.equal(toasts[0].kind, 'ok')

    // 只有 #3 被遮蔽：#4 仍在列表（不是「从此条起」）
    assert.equal(h.findAll(n => n.props && n.props.id === 'mops-opt-3').length, 0, '#3 从默认列表隐藏')
    assert.equal(h.findAll(n => n.props && n.props.id === 'mops-opt-4').length, 1, '#4 不得被连带遮蔽')
  } finally {
    h.dispose()
    timers.restore()
  }
})
