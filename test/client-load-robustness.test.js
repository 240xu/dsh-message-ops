/**
 * 0.80.6 · 客户端加载 / 异常响应 / 渲染健壮性回归。
 *
 * 覆盖：
 *   · 面板 /messages 响应行表含 null/非对象/缺 seq/重复 seq → 清洗去重且选中不崩；
 *   · 面板 /messages 的 messages 非数组 → 进入可重试错误态，不伪装为空会话；
 *   · 面板 stage 字段畸形（非对象 / 非法 kind）→ 不得出现待提交横幅或提交按钮；
 *   · ResizeObserver 缺失/不可构造 → 面板仍可渲染；
 *   · 缺少 AbortController 时 fetchWithTimeout 仍按超时拒绝、manager API 仍可用；
 *   · manager list/details/agent-tools 畸形响应不崩、可重试；复制失败不泄漏 textarea；
 *   · 回收站 entries 含非法项不崩；
 *   · RevertDock 畸形 pendingTurns / 非整数 marker seq 不崩、不生成死行。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

const src = readSource()
const BARE = '88888888-1111-4222-8333-444455556666'
const SID = 'session-' + BARE
const OPEN_EVENT = 'dsh-message-ops:open'
const PANEL_ID = 'message-ops-dialog'
const DOCK_ID = 'message-ops-revert-dock'

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const okRes = body => res(200, { ok: true, ...body })

async function openPanel(h, detail = { sessionId: SID, title: 'T' }) {
  h.mount(h.component(PANEL_ID), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail }))
  await h.settle()
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 面板：畸形行表 / 非数组 messages / 畸形 stage
// ═══════════════════════════════════════════════════════════════════════════
test('面板 /messages 行表：null/非对象/缺 seq 被丢弃，重复 seq 去重，选中不崩', async () => {
  const timers = quarantineTimers()
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: SID, title: 'T', confirmTitle: 'T' },
        running: false,
        cursor: 9,
        messages: [
          null,
          'bogus',
          { role: 'user', snippet: 'no-seq' },
          { seq: '3', role: 'user', snippet: 'string-seq' },
          { seq: 2, role: 'user', visible: true, shadowed: false, snippet: '旧' },
          { seq: 2, role: 'user', visible: true, shadowed: false, snippet: '新' },
        ],
      })
    }
    if (s.startsWith('/api/message-ops/stage/state')) return okRes({ stage: null })
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    await openPanel(h)
    const options = h.findAll(n => n.props && n.props.role === 'option')
    assert.equal(options.length, 1, '非法行必须被丢弃，重复 seq 必须去重')
    assert.match(h.textOf(options[0]), /新/, '同 seq 以最后一次为准')
    h.click(options[0])
    await h.settle()
    assert.ok(h.text().includes('#2'), '选中后详情区应显示合法行')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('面板 /messages：messages 非数组/缺失必须进入错误态并可重试，不得伪装成空会话', async () => {
  const timers = quarantineTimers()
  let calls = 0
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      calls += 1
      return calls === 1 ? okRes({ cursor: 7, messages: 'oops' }) : okRes({ messages: [] })
    }
    if (s.startsWith('/api/message-ops/stage/state')) return okRes({ stage: null })
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    await openPanel(h)
    assert.match(h.text(), /读取失败|Failed to load/, '畸形响应必须显示加载错误')
    const retry = h.findAll(n => n.type === 'button' && /重试|Retry/.test(h.textOf(n)))[0]
    assert.ok(retry, '错误态必须提供重试按钮')
    h.click(retry)
    await h.settle()
    assert.ok(calls >= 2, '重试必须重新发请求')
    assert.doesNotMatch(h.text(), /读取失败|Failed to load/, '服务端恢复后应进入正常状态')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('面板：stage 响应畸形（非对象/非法 kind）不得显示待提交横幅或提交按钮', async () => {
  const timers = quarantineTimers()
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: SID, title: 'T', confirmTitle: 'T' },
        running: false,
        stage: 'bogus',
        stageSupported: true,
        messages: [{ seq: 2, role: 'user', visible: true, shadowed: false, snippet: '问' }],
      })
    }
    if (s.startsWith('/api/message-ops/stage/state')) {
      return okRes({ stage: { kind: 'evil', seq: 'x' } })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    await openPanel(h)
    assert.ok(h.findAll(n => n.props && n.props.role === 'option').length === 1, '前置：行正常渲染')
    const commit = h.findAll(n => n.type === 'button' && /提交|Commit/.test(h.textOf(n)))
    assert.equal(commit.length, 0, '畸形 stage 不得渲染提交按钮')
    assert.doesNotMatch(h.text(), /待提交|pending/i, '畸形 stage 不得渲染待提交横幅')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('面板：ResizeObserver 缺失/不可构造时观察器安装必须 fail-safe（不抛出 effect）', () => {
  // 面板闭包在加载时捕获全局 ResizeObserver；真机里旧引擎可能缺构造器或
  // 策略禁用它，构造抛错若无 try/catch 会让 React effect 抛出、整棵面板树卸载。
  assert.match(src, /typeof ResizeObserver !== 'function'/, '必须先按函数可用性判断')
  const at = src.indexOf('typeof ResizeObserver !== ')
  assert.ok(at >= 0, '找不到 ResizeObserver 守卫')
  const block = src.slice(at, at + 700)
  assert.match(block, /try\s*\{[\s\S]*?new ResizeObserver\(/, '构造/observe 必须包在 try 中')
  assert.match(block, /catch\s*\{/, '构造失败需 catch 降级')
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · 旧环境：缺少 AbortController 时超时/请求仍工作
// ═══════════════════════════════════════════════════════════════════════════
test('fetchWithTimeout：AbortController 缺失时仍按超时拒绝（AbortError）', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src)
  const saved = globalThis.AbortController
  try {
    globalThis.AbortController = undefined
    const p = h.api.__test.fetchWithTimeout('/x', undefined, 20, () => new Promise(() => {}))
    const outcome = await Promise.race([
      p.then(() => 'resolved', err => (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR') ? 'timeout' : 'other')),
      new Promise(resolve => setTimeout(() => resolve('hang'), 200)),
    ])
    assert.equal(outcome, 'timeout', '缺 AbortController 也必须超时而不是永久挂起')
  } finally {
    globalThis.AbortController = saved
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · manager 合并客户端：缺少 AbortController / 畸形响应 / 复制失败
// ═══════════════════════════════════════════════════════════════════════════
const sampleRow = {
  id: 'session-a',
  title: '会话 A',
  archived: false,
  createdAt: Date.UTC(2026, 0, 2, 3, 4, 5),
  sizeBytes: 12,
  cwd: '/tmp',
}

function managerFetch({ list, details, agentTools } = {}) {
  return async url => {
    const u = String(url)
    if (u.endsWith('/list')) return okRes({ value: { sessions: list === undefined ? [sampleRow] : list } })
    if (u.endsWith('/agent-tools')) {
      return okRes({ value: agentTools === undefined ? { available: false, tools: [], reason: 'none' } : agentTools })
    }
    if (u.endsWith('/details')) return okRes({ value: details || { stats: {}, files: [], lineage: {} } })
    return okRes({ value: {} })
  }
}

test('manager：AbortController 缺失时列表仍可用', async () => {
  const timers = quarantineTimers()
  const saved = globalThis.AbortController
  const h = mountClient(src, { fetch: managerFetch() })
  try {
    globalThis.AbortController = undefined
    h.document.documentElement = { lang: 'zh-CN' }
    h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
    await h.settle()
    assert.match(h.text(), /会话 A/, '缺少 AbortController 不得把 API 请求打成错误态')
  } finally {
    globalThis.AbortController = saved
    h.dispose()
    timers.restore()
  }
})

test('manager：list 含 null/缺 id/非字符串 id 行不崩，合法行仍渲染', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, {
    fetch: managerFetch({
      list: [null, { title: 'no id' }, { id: 42, title: 'bad id' }, sampleRow],
    }),
  })
  try {
    h.document.documentElement = { lang: 'zh-CN' }
    h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
    await h.settle()
    assert.match(h.text(), /会话 A/)
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('manager：details.files 含非法项不崩，合法路径仍展示', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, {
    fetch: managerFetch({
      details: {
        stats: { toolCounts: null },
        lineage: null,
        files: [null, { path: 42 }, { path: '/tmp/a.txt' }],
      },
    }),
  })
  try {
    h.document.documentElement = { lang: 'zh-CN' }
    h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
    await h.settle()
    const detailsBtn = h.findAll(n => n.type === 'button' && n.props && 'aria-expanded' in n.props)[0]
    assert.ok(detailsBtn, '必须有详情按钮')
    h.click(detailsBtn)
    await h.settle()
    assert.match(h.text(), /a\.txt/, '合法文件路径应正常显示')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('manager：agent-tools 畸形响应（缺 tools 数组）不崩，降级为可重试提示', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, { fetch: managerFetch({ agentTools: { available: true } }) })
  try {
    h.document.documentElement = { lang: 'zh-CN' }
    h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
    await h.settle()
    const toolsTab = h.findAll(n => n.props && n.props.id === 'ssm-tab-tools')[0]
    assert.ok(toolsTab, '必须有工具页签')
    h.click(toolsTab)
    await h.settle()
    const retry = h.findAll(n => n.type === 'button' && /重试|Retry/.test(h.textOf(n)))[0]
    assert.ok(retry, '畸形 agent-tools 响应必须给可重试入口')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('manager：复制路径时 execCommand 抛错不泄漏 textarea，并显示失败提示', async () => {
  const timers = quarantineTimers()
  const h = mountClient(src, {
    fetch: managerFetch({
      details: { stats: {}, lineage: {}, files: [{ path: '/tmp/a.txt' }] },
    }),
  })
  const savedExec = h.document.execCommand
  try {
    h.document.documentElement = { lang: 'zh-CN' }
    h.document.execCommand = () => {
      throw new Error('copy denied')
    }
    h.mount(h.componentBySlot('settings.section', 'session-manager'), {})
    await h.settle()
    const detailsBtn = h.findAll(n => n.type === 'button' && n.props && 'aria-expanded' in n.props)[0]
    h.click(detailsBtn)
    await h.settle()
    const copyBtn = h.findAll(n => n.type === 'button' && n.props && n.props.className === 'ssm-copyBtn')[0]
    assert.ok(copyBtn, '必须有复制按钮')
    h.click(copyBtn)
    await h.settle()
    const stray = h.document.body.children.filter(el => String(el.tagName).toUpperCase() === 'TEXTAREA')
    assert.equal(stray.length, 0, '复制失败不得把临时 textarea 留在 DOM')
  } finally {
    h.document.execCommand = savedExec
    h.dispose()
    timers.restore()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · 回收站 / 贴条：畸形条目与 marker 不崩
// ═══════════════════════════════════════════════════════════════════════════
test('面板回收站：entries 含 null/非对象条目不崩，合法条目仍可恢复', async () => {
  const timers = quarantineTimers()
  const fetch = async url => {
    const s = String(url)
    if (s === '/api/message-ops/session/trash') {
      return okRes({ entries: [null, 'bogus', { trashId: 't1', title: '救回我', sessionId: SID }] })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(PANEL_ID), {})
    await h.settle()
    h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { trashOnly: true } }))
    await h.settle()
    assert.match(h.text(), /救回我/, '合法回收站条目应渲染')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('RevertDock：marker 的 pendingTurns 含非法项不崩，合法行仍渲染', async () => {
  const timers = quarantineTimers()
  const fetch = async url => {
    const s = String(url)
    if (s.startsWith('/api/message-ops/messages')) {
      return okRes({
        session: { id: SID, title: 'T' },
        running: false,
        messages: [
          {
            seq: 20,
            marker: true,
            sourceKind: 'host',
            restoreComplete: false,
            committed: false,
            superseded: false,
            shadowed: false,
            visible: true,
            range: { startSeq: 10, endSeq: 19 },
            pendingTurns: [null, { preview: '无 upTo' }, { upTo: 15, count: 1, preview: '第一轮' }],
            snippet: '[消息回滚]',
          },
        ],
      })
    }
    return okRes({})
  }
  const h = mountClient(src, { fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    const head = h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0]
    assert.ok(head, '贴条应渲染')
    h.click(head)
    await h.settle()
    assert.match(h.text(), /#15/, '合法 pendingTurn 行应显示')
  } finally {
    h.dispose()
    timers.restore()
  }
})

test('activeMarkers：丢弃 seq 非安全整数的畸形 marker', () => {
  const timers = quarantineTimers()
  const h = mountClient(src)
  try {
    const msgs = [
      {
        seq: 'bad',
        marker: true,
        sourceKind: 'host',
        restoreComplete: false,
        committed: false,
        superseded: false,
        shadowed: false,
        visible: true,
        range: { startSeq: 10, endSeq: 19 },
        pendingTurns: [{ upTo: 15, count: 1, preview: 'x' }],
      },
    ]
    const act = h.api.__test.activeMarkers(msgs)
    assert.equal(act.length, 0, '非整数 seq 的 marker 不得成为可操作行')
  } finally {
    h.dispose()
    timers.restore()
  }
})
