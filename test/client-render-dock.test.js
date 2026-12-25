/**
 * 0.37.0：回撤贴条（RevertDock）真执行测试。
 *
 * 用 test/_render.js 的极小 hooks 运行时真正 mount 组件：执行 load effect、
 * 渲染行、点击「恢复」、处理 500、切会话。此前 client.js 只有源码文本锁。
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { quarantineTimers } from './_timers.js'

// 文件级定时器隔离：mount 时排出的 toast（3.5s）/ dock note（4s）定时器不是断言对象，
// 留着只会让测试进程等满 4s 才退出（实测每个文件白付 ~3.9s）。
let fileTimers = null
before(() => {
  fileTimers = quarantineTimers()
})
after(() => {
  fileTimers.restore()
})

const src = readSource()
const SID = 'session-aaaaaaaa-1111-4222-8333-444455556666'
const SID2 = 'session-bbbbbbbb-1111-4222-8333-444455556666'
const DOCK_ID = 'message-ops-revert-dock'

function marker(seq, pendingRows) {
  return {
    seq,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: pendingRows.length === 0,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    range: { startSeq: 10, endSeq: 19 },
    pendingTurns: pendingRows,
    snippet: '[消息回滚]',
  }
}

/** 有状态后端：GET /messages 反映当前 pending；POST /restore 减少一轮。 */
function makeBackend({ pending = 2, restoreStatus = 200 } = {}) {
  const state = { pending, restoreStatus, shadowed: 5, restoreBodies: [] }
  const rowsFor = sid => {
    const pendingRows = Array.from({ length: state.pending }, (_, i) => ({
      upTo: 15 + i * 4,
      count: 1,
      preview: '第 ' + (i + 1) + ' 轮问题',
    }))
    return {
      ok: true,
      session: { id: sid },
      running: false,
      total: 2,
      visibleCount: 1,
      shadowedCount: state.shadowed,
      turnEndSeq: {},
      messages: [
        { seq: 10, role: 'user', visible: true, shadowed: false, snippet: '问题' },
        // 标题的「仍被回撤」= range 内 visible===false 的行数（不是 shadowedCount 字段）
        ...[11, 12, 13, 14, 15, 16, 17, 18, 19].map(seq => ({ seq, role: 'user', visible: false, shadowed: true, snippet: '旧' + seq })),
        marker(20, pendingRows),
      ],
    }
  }
  const fetch = async (url, init) => {
    if (url.startsWith('/api/message-ops/messages')) {
      const sid = new URL('http://x' + url).searchParams.get('sessionId')
      return { ok: true, status: 200, json: async () => rowsFor(sid) }
    }
    if (url === '/api/message-ops/restore') {
      state.restoreBodies.push(JSON.parse(init.body))
      if (state.restoreStatus !== 200) {
        return { ok: false, status: state.restoreStatus, json: async () => ({ ok: false, error: 'boom' }) }
      }
      state.pending = Math.max(0, state.pending - 1)
      return { ok: true, status: 200, json: async () => ({ ok: true, restoredCount: 1, skipped: 0 }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  return { state, fetch }
}

function findButton(h, needle) {
  return h.findAll(n => n.type === 'button' && h.textOf(n).includes(needle))[0]
}
const restoreButtons = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdRestore')

test('贴条真执行：mount → 加载标记 → 展开 → 按轮恢复（upToSeq 透传）', async () => {
  const backend = makeBackend({ pending: 2 })
  const h = mountClient(src, { fetch: backend.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    assert.match(h.text(), /2 轮待恢复（共 9 条仍被回撤）/, '标题按 pendingTurns + shadowed 计数')
    assert.equal(backend.state.restoreBodies.length, 0)

    // 折叠态没有恢复按钮；点头部展开
    assert.equal(restoreButtons(h).length, 0, '折叠态不得直接渲染恢复按钮')
    h.click(findButton(h, '2 轮待恢复'))
    await h.settle()
    assert.equal(restoreButtons(h).length, 2, '展开后每个待恢复轮一行')

    h.click(restoreButtons(h)[0])
    await h.settle()
    assert.deepEqual(
      (({ sessionId, seq, upToSeq }) => ({ sessionId, seq, upToSeq }))(backend.state.restoreBodies[0]),
      { sessionId: SID, seq: 20, upToSeq: 15 },
      '按轮恢复必须带 upToSeq',
    )
    assert.equal(typeof backend.state.restoreBodies[0].opId, 'string', '按轮恢复必须带 opId')
    assert.ok(backend.state.restoreBodies[0].opId.length > 0)
    assert.match(h.text(), /1 轮待恢复（共 9 条仍被回撤）/, '恢复一轮后计数递减')
  } finally {
    h.dispose()
  }
})

test('贴条真执行：恢复全部后 dock 消失（marker restoreComplete）', async () => {
  const backend = makeBackend({ pending: 1 })
  const h = mountClient(src, { fetch: backend.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(findButton(h, '1 轮待恢复'))
    await h.settle()
    h.click(restoreButtons(h)[0])
    await h.settle()
    assert.equal(h.tree(), null, '无活跃标记时整个贴条不渲染')
  } finally {
    h.dispose()
  }
})

test('贴条真执行：恢复 500 → dock 内错误可见且按钮可重试', async () => {
  const backend = makeBackend({ pending: 1, restoreStatus: 500 })
  const h = mountClient(src, { fetch: backend.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    h.click(findButton(h, '1 轮待恢复'))
    await h.settle()
    h.click(restoreButtons(h)[0])
    await h.settle()
    assert.match(h.text(), /boom/, '服务端错误必须显示在贴条内')
    assert.equal(restoreButtons(h).length, 1, '失败后按钮必须还在，允许重试')
  } finally {
    h.dispose()
  }
})

test('贴条真执行：切会话重新拉取，不拿旧会话的行', async () => {
  const backend = makeBackend({ pending: 2 })
  const h = mountClient(src, { fetch: backend.fetch })
  try {
    h.mount(h.component(DOCK_ID), { sessionId: SID })
    await h.settle()
    assert.match(h.text(), /2 轮待恢复/)

    backend.state.pending = 1
    h.mount(h.component(DOCK_ID), { sessionId: SID2 })
    await h.settle()
    const urls = h.fetchCalls.filter(c => c.url.startsWith('/api/message-ops/messages')).map(c => c.url)
    assert.ok(urls.some(u => u.includes(SID2.replace(/^session-/, ''))), '切会话必须重新拉新会话（客户端用裸 uuid）')
    assert.match(h.text(), /1 轮待恢复/)
  } finally {
    h.dispose()
  }
})
