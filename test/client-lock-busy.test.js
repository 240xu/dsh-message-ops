/**
 * 0.58.0（并发面）：面板对**同会话写排队超时（503）**的反馈与重试策略。
 *
 * 服务端契约：同一个会话还有写没完成时，排队等待超时返回 503 + `Retry-After: 2`，
 * 文案是英文（服务端文案不按 locale 分支）。客户端必须：
 *  ① 把 503 换成**本地化**文案「另一个操作仍在进行，请稍后重试」（zh / en 各一份）；
 *  ② 最多**一次** 600ms 退避重试 —— 503 不是 409「会话正在运行」那种状态冲突，
 *     前一个写会自己结束；但也不能无限重试（两次都忙就明确报给用户，而不是后台
 *     无限转圈把界面拖成「看起来卡死」）。
 *  ③ 其它失败（404/409/500）不套用这条重试，保持原有语义。
 *
 * 用例分两层：源码/字典契约（快） + 真 DOM 行为（mountClient，真点按钮、真计时）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'
import { waitFor } from './_timers.js'

const panelSrc = readSource('../src/client/30-panel.js')
const i18nSrc = readSource('../src/client/10-i18n.js')
const bundleSrc = readSource()
const SID = 'session-12121212-3434-4565-8787-909090909090'
const PANEL_ID = 'message-ops-dialog'
const OPEN_EVENT = 'dsh-message-ops:open'
const LOCK_BUSY_ZH = '另一个操作仍在进行，请稍后重试'
const LOCK_BUSY_EN = 'Another message operation is still running; retry in a moment.'

// ═══════════════════════════════════════════════════════════════════════════
// 1. 字典：zh / en 各一份，文案就是产品承诺的那句
// ═══════════════════════════════════════════════════════════════════════════
test('i18n：503 文案 zh / en 各一份且与产品承诺一致', () => {
  assert.ok(i18nSrc.includes("'panel.lockBusy': '" + LOCK_BUSY_ZH + "'"), 'zh 字典必须有一条「另一个操作仍在进行，请稍后重试」')
  assert.ok(i18nSrc.includes("'panel.lockBusy': '" + LOCK_BUSY_EN + "'"), 'en 字典必须有一条对应的英文文案')
  // 重试提示（第一次 503 后、退避期间给用户看的过渡文案）
  assert.match(i18nSrc, /'panel\.lockBusyRetrying': '[^']*(自动重试|retrying)/i, '必须有「正在自动重试一次」的过渡文案')
  // 两本字典键集一致（gate 会全量校验；这里锁住本次新增的两个 key 都在）。
  for (const key of ['panel.lockBusy', 'panel.lockBusyRetrying']) {
    const count = i18nSrc.split("'" + key + "'").length - 1
    assert.ok(count >= 2, key + ' 必须在 zh 与 en 两本字典里各出现一次，实际 ' + count)
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2. 源码契约：四个写入口统一走 postWithLockRetry，且只有一次 600ms 退避
// ═══════════════════════════════════════════════════════════════════════════
test('面板写入口：503 → 一次 600ms 退避重试，最终用本地化文案报错', () => {
  const flatPanel = panelSrc.replace(/\s+/g, ' ')
  const flatBundleFor503 = bundleSrc.replace(/\s+/g, ' ')
  // 0.62.0：helper 从面板内联提升为共享出口（60-session），面板与侧栏删除对话框共用。
  assert.match(bundleSrc.replace(/\s+/g, ' '), /var postWithLockRetry = async \(url, payload, options\) =>/, '必须有一个统一的写请求重试 helper')
  assert.match(flatBundleFor503, /if \(!r\.ok && r\.status === 503\) \{ notifyDone\(__t\('panel\.lockBusyRetrying'\), 'warn'\) await new Promise\(resolve => setTimeout\(resolve, 600\)\) r = await attempt\(\) \}/, '第一次 503 必须退避 600ms 后重试且只重试一次')
  assert.match(flatBundleFor503, /if \(!r\.ok && r\.status === 503\) throw opsError\(503, \{ error: __t\('panel\.lockBusy'\) \}\)/, '两次都 503 时必须用本地化文案')
  // 重试次数是**写死的一次**：attempt 调用点恰好两个（首次 + 一次重试），没有循环。
  assert.equal((flatBundleFor503.match(/await attempt\(\)/g) || []).length, 2, '不得出现 >1 次退避重试（更不得无限重试）')
  // 四个写入口都改走 helper；不得再有绕过它的裸 fetch。
  // stage 三个出口是**多行**调用（helper 定义里换行），单独用宽松匹配断言。
  for (const endpoint of ["'/api/message-ops/' + mode", "'/api/message-ops/session/delete'", "'/api/message-ops/session/restore'", "'/api/message-ops/session/purge'"]) {
    assert.ok(flatPanel.includes('postWithLockRetry(' + endpoint), endpoint + ' 必须走 postWithLockRetry')
    assert.equal(flatPanel.includes('fetchWithTimeout(' + endpoint), false, endpoint + ' 不得再直接 fetch（会绕过重试策略）')
  }
  // 0.64.0：写入口都收敛到这个共享出口 —— 面板 4、偏好保存 1、回收站恢复/永久删除
  // （共享动作层）2 = 7。数字变化本身就是“又接了一个写入口”的证据。
  // 0.66.0：+3 stage（落定/提交/撤销）+1 `postStageOrDirect` 的回退写（旧服务端路径）= 11。
  // 0.68.0：+2 —— 批量删除、一键清空回收站 = 13；0.68.1：+1 批量还原 = 14。
  // 0.74.0：侧栏删除对话框移除（它的 1 个写入口随之消失）。
  // 0.80.3：+3 —— 贴条 restore（1）+ discard（1）+ /redo 的 /restore（1）= 17。
  // 0.80.32：-2 —— 删除零引用的 saveUiPrefs（偏好保存）与 postRestoreEntry（共享恢复；
  // 面板内恢复一直直发 POST）= 15。
  assert.equal((flatBundleFor503.match(/postWithLockRetry\(/g) || []).length, 15, '写入口必须全部走 postWithLockRetry（面板 4 + stage 3 + stage 回退 1 + 批量/清空 2 + 批量还原 1 + 贴条/discard/redo restore 3 + 侧栏 1）')
  // 0.68.2：这些出口改成**多行**调用（第三个参数 opId），按 URL 片段断言即可。
  for (const stageUrl of ["'/api/message-ops/stage'", "'/api/message-ops/stage/commit'", "'/api/message-ops/stage/cancel'"]) {
    assert.ok(flatBundleFor503.includes(stageUrl), stageUrl + ' 必须存在且有写出口')
  }
  for (const batchUrl of ["'/api/message-ops/session/delete-batch'", "'/api/message-ops/session/purge-all'", "'/api/message-ops/session/restore-batch'"]) {
    assert.ok(flatBundleFor503.includes('postWithLockRetry(' + batchUrl), batchUrl + ' 必须走 postWithLockRetry')
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3. 构建产物同步：src/client.js 必须包含同一段逻辑（生成物漂移会直接失效）
// ═══════════════════════════════════════════════════════════════════════════
test('构建产物 src/client.js 含同样的 503 处理（build-client 未漂移）', () => {
  const flatBundle = bundleSrc.replace(/\s+/g, ' ')
  assert.match(flatBundle, /var postWithLockRetry = async \(url, payload, options\) =>/)
  assert.match(flatBundle, /setTimeout\(resolve, 600\)/)
  assert.match(flatBundle, /__t\('panel\.lockBusy'\)/)
  assert.ok(bundleSrc.includes(LOCK_BUSY_ZH), '构建产物必须带上 zh 文案')
  assert.ok(bundleSrc.includes(LOCK_BUSY_EN), '构建产物必须带上 en 文案')
})

// ═══════════════════════════════════════════════════════════════════════════
// 4. 真 DOM：连续两次 503 → 恰好两次请求、600ms 退避、横幅显示本地化文案
// ═══════════════════════════════════════════════════════════════════════════
const TRASHED = { trashId: '1790000000000-abcdef12', sessionId: SID, title: '并发生会话', state: 'trashed', deletedAt: 1, expiresAt: 2 }

/** 回收站恢复请求按队列返回预设响应（其余接口一律成功空响应）。 */
function backend(restoreResponses) {
  const calls = []
  const restore = []
  const fetchImpl = async (url, init) => {
    const method = (init && init.method) || 'GET'
    calls.push({ url, method })
    if (url.startsWith('/api/message-ops/messages')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, session: { id: SID }, running: false, total: 0, visibleCount: 0, shadowedCount: 0, messages: [] }) }
    }
    if (url.startsWith('/api/message-ops/session/trash')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, entries: [TRASHED] }) }
    }
    if (url.startsWith('/api/message-ops/session/restore')) {
      restore.push({ url, at: Date.now() })
      const next = restoreResponses[Math.min(restore.length - 1, restoreResponses.length - 1)]
      return next()
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  return { calls, restore, fetchImpl }
}

async function openTrashTab(h) {
  h.mount(h.component(PANEL_ID), {})
  await h.settle()
  h.g.window.dispatchEvent(new h.g.CustomEvent(OPEN_EVENT, { detail: { sessionId: SID, title: '并发生会话' } }))
  await h.settle()
  const tab = h.findAll(n => n.type === 'button' && n.props.id === 'mops-tab-trash')[0]
  assert.ok(tab, '回收站 tab 必须存在')
  h.click(tab)
  await h.settle()
}

/**
 * 轮询到面板文本匹配（React 树只在 `runtime.flush()` 时重渲染，所以每轮先 settle
 * 再读文本；不能只等墙钟）。
 * @param {object} h mountClient harness
 * @param {RegExp} re 期望文本
 * @param {number} timeoutMs 超时
 * @returns {Promise<boolean>} 是否在超时前出现
 */
async function waitForPanelText(h, re, timeoutMs) {
  return waitFor(
    async () => {
      await h.settle()
      return re.test(h.text())
    },
    { timeoutMs, stepMs: 25 },
  )
}

/** 点恢复按钮（正常条目的 Restore）。 */
function clickRestore(h) {
  const button = h.findAll(n => n.type === 'button' && n.props.className === 'mopsAction' && /恢复|Restore/i.test(h.textOf(n)))[0]
  assert.ok(button, '正常条目必须有恢复按钮')
  h.click(button)
}

const busy = () => ({ ok: false, status: 503, json: async () => ({ ok: false, error: 'another write operation is still running on session session-1212…9090' }) })

test('连续两次 503：只重试一次（共两次请求），600ms 后才重试，横幅用本地化文案', async () => {
  const be = backend([busy, busy])
  const h = mountClient(bundleSrc, { fetch: be.fetchImpl })
  try {
    await openTrashTab(h)
    const t0 = Date.now()
    clickRestore(h)
    assert.equal(await waitForPanelText(h, new RegExp(LOCK_BUSY_ZH), 10_000), true, '横幅必须显示「另一个操作仍在进行，请稍后重试」，实际文本: ' + h.text())
    const elapsed = Date.now() - t0
    assert.equal(be.restore.length, 2, '必须恰好两次恢复请求（一次重试，不得无限重试），实际 ' + be.restore.length)
    assert.ok(elapsed >= 500, '两次尝试之间必须有 600ms 退避（实际整体 ' + elapsed + 'ms）')
    // 第二次请求必须晚于第一次约 600ms。
    const gap = be.restore[1].at - be.restore[0].at
    assert.ok(gap >= 500, '退避间隔必须 ≈600ms，实际 ' + gap + 'ms')
    // 用户看到的是本地化文案，不是服务端英文原串。
    assert.doesNotMatch(h.text(), /another write operation is still running/i, '面板不得原样显示服务端英文 503 文案')
  } finally {
    h.dispose()
  }
})

test('503 一次后成功：重试生效，恢复成功（不会把 503 当永久失败）', async () => {
  const be = backend([busy, () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })])
  const h = mountClient(bundleSrc, { fetch: be.fetchImpl })
  try {
    await openTrashTab(h)
    clickRestore(h)
    assert.equal(await waitForPanelText(h, /已恢复|Restored/, 10_000), true, '重试成功后必须显示恢复成功，实际: ' + h.text())
    assert.equal(be.restore.length, 2, '恰好一次重试')
    assert.equal(new RegExp(LOCK_BUSY_ZH).test(h.text()), false, '成功后不得残留 503 文案')
  } finally {
    h.dispose()
  }
})

test('非 503 失败（409）不触发退避重试：保持原有语义', async () => {
  const be = backend([() => ({ ok: false, status: 409, json: async () => ({ ok: false, error: 'trash entry is an incomplete delete (state=moving)' }) })])
  const h = mountClient(bundleSrc, { fetch: be.fetchImpl })
  try {
    await openTrashTab(h)
    const t0 = Date.now()
    clickRestore(h)
    assert.equal(await waitForPanelText(h, /操作失败|failed/i, 10_000), true, '409 必须立即报错，实际: ' + h.text())
    // 高负载下 500ms 墙钟上限会假红；功能判据是「不重试」（restore.length===1）+
    // 错误态可见，上限放宽到 3s（仍能发现额外的整秒级等待）。
    assert.ok(Date.now() - t0 < 3000, '409 不得走 600ms 退避（实际 ' + (Date.now() - t0) + 'ms）')
    assert.equal(be.restore.length, 1, '409 不得重试')
  } finally {
    h.dispose()
  }
})
