/**
 * 0.31.0 · UX 批次的行为锁（源码级，防止「改回去了还绿」）。
 *
 * 这些点在无 React 的测试环境里无法真执行（贴条/面板是 React 组件），
 * 但每一条都对应真实用户可见的错误，锁住关键调用形态比不锁强。
 * 真执行部分见 notify-fallback / edit-inplace / restore-paths。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

test('贴条头部是 button（键盘可达）+ chevron 只是装饰', () => {
  const at = src.indexOf("className: 'mopsRdHead'")
  assert.ok(at > 0)
  const head = src.slice(at - 120, at + 320)
  assert.match(head, /type: 'button'/, '头部必须真的是 button（div+onClick 键盘不可达）')
  assert.match(head, /'aria-expanded': open/, '头部必须带 aria-expanded')
  assert.match(head, /'aria-controls': open \? LIST_ID : undefined/, '头部展开时才输出 aria-controls（折叠态不指向悬空 id）')
  // 头部内不得再嵌 button（嵌套交互元素会被读屏念两遍）
  assert.doesNotMatch(src, /'aria-label': open \? t\('dock\.collapse'\)/, 'chevron 不该再是独立 button')
})

test('贴条：无待恢复行时不渲染空列表', () => {
  // 0.80.7：无待恢复行且无加载错误时仍返回 null；只有错误横幅需要渲染错误壳。
  assert.match(
    src,
    /if \(dockRows\.length === 0\) \{\s*if \(!errorBanner\) return null/,
    '空 dock 会让用户点开一个空盒子；仅错误态渲染错误壳',
  )
})

test('贴条：restoring 只在 finally 复位（重拉窗口内不能重复点）', () => {
  const start = src.indexOf('const restoreRow = row =>')
  assert.ok(start > 0, '找不到 restoreRow')
  const end = src.indexOf('const cancelDiscard = () =>', start)
  assert.ok(end > start, '找不到 restoreRow 的结束边界')
  const body = src.slice(start, end)
  const finallyAt = body.indexOf('.finally(')
  const thenPart = body.slice(0, finallyAt)
  const finallyPart = body.slice(finallyAt)
  assert.doesNotMatch(thenPart, /setRestoring\((null|prev)/, '.then 里提前复位 → 连点会重复重放')
  assert.match(finallyPart, /RESTORE_IN_FLIGHT\.delete\(key\)/, 'finally 必须释放防重集合')
  assert.match(finallyPart, /setRestoring\(prev =>/, 'finally 仍必须复位（仅当前会话/当前行）')
})

test('贴条：409 有本地化说明，不是静默摘行', () => {
  assert.match(src, /dock\.stale/, '409 需要解释（默认静默 → 用户以为恢复成功）')
})

test('编辑区：Esc 挂在整块上（焦点在按钮时也生效）', () => {
  assert.match(src, /wrap\.addEventListener\('keydown'/, 'Esc 只挂 textarea 时，Tab 到按钮就失效')
})

test('编辑区：detach 时把改动写回原会话草稿（不静默丢字）', () => {
  const at = src.indexOf("closeInlineEdit('detach')")
  const block = src.slice(at - 420, at + 20)
  assert.match(block, /stageDraft\(inlineEdit\.rawSid, text\)/, '切换会话必须把改过的文本落草稿')
})

test('面板：分叉前取全文，取不到就报错取消', () => {
  assert.match(src, /await loadPanelText\(actionSid, picked\.seq\)/, '分叉必须拿全文')
  assert.match(src, /panel\.textFail/, '取不到全文要明确失败')
})

test('面板：键盘导航走全文（pick），不再有只塞 snippet 的路径', () => {
  assert.doesNotMatch(src, /previewRow/, 'snippet-only 预览必须删除')
  const at = src.indexOf('const handleListKeyDown')
  const block = src.slice(at, at + 1600)
  assert.match(block, /pick\(row\)/, '方向键必须走取全文路径')
})

test('面板：写请求带超时（后端挂起不能永久锁死弹窗）', () => {
  assert.match(src, /function fetchWithTimeout\(/, '必须有超时封装')
  // 0.58.0（并发面）：四个写请求收敛进 `postWithLockRetry`（503 一次退避重试），
  // 超时封装在出口内部调用 —— 断言改为「出口内部真用 fetchWithTimeout」+「四个写
  // 入口逐个都经出口」，而不是数 4 处字面 `await fetchWithTimeout('/api/...')`
  // （收敛后计数必然下降，数数会把「收敛」误判成「漏改」，也可能放过真正的绕过）。
  // 0.62.0：出口提升为共享（60-session）。
  const at = src.indexOf('var postWithLockRetry = async (url, payload, options) =>')
  assert.ok(at > 0, '必须存在写请求统一出口 postWithLockRetry')
  // 0.68.3：出口里改成多行调用 fetchWithTimeout（带自适应超时），窗口放宽到 1600 字符。
  const body = src.slice(at, at + 1600)
  assert.match(body, /fetchWithTimeout\(/, '统一出口必须用超时封装（挂起不能永久锁死弹窗）')
  assert.match(body, /writeTimeoutMsFor\(/, '超时必须按会话日志大小自适应（0.68.3）')
  for (const entry of [
    "postWithLockRetry('/api/message-ops/' + mode",
    "postWithLockRetry('/api/message-ops/session/delete'",
    "postWithLockRetry('/api/message-ops/session/restore'",
    "postWithLockRetry('/api/message-ops/session/purge'",
  ]) {
    assert.ok(src.includes(entry), '写请求必须经超时统一出口: ' + entry)
  }
})

test('面板：回收站恢复/重新加载时撤防「再点一次删除」', () => {
  assert.match(src, /setPurgeId\(null\)/, '撤防 purge armed 态')
})

test('面板：tabs 有 role=tab/aria-selected；搜索框 Enter 进列表', () => {
  assert.match(src, /role: 'tab'/)
  assert.match(src, /'aria-selected': tab ===/)
  const at = src.indexOf("className: 'mopsSearch'")
  const block = src.slice(at, at + 700)
  assert.match(block, /onKeyDown/, '搜索框必须能 Enter/↓ 进列表')
})

test('反馈：devkit 缺席时自绘 toast 在顶部居中（不挡输入框）', () => {
  assert.match(src, /function showFallbackToast/, 'devkit 缺席必须自绘')
  const at = src.indexOf("'#' + TOAST_HOST_ID + '{position:fixed")
  assert.ok(at > 0)
  assert.match(src.slice(at, at + 160), /top:calc\(64px/, 'toast 不能压在 composer 上（原先 bottom:104px 会盖住输入框）')
})

test('分隔线：第一个插件按钮打 data-mops-first（:first-of-type 永远命中宿主元素）', () => {
  // 方向敏感锁：audit 变异实验证明「只断言存在」时，把守卫取反仍然全绿。
  assert.match(
    src,
    /if \(!host\.querySelector\('\[data-mops-first="1"\]'\)\) btn\.setAttribute\('data-mops-first', '1'\)/,
    '首颗按钮必须打标记（守卫取反会让分隔线静默消失）',
  )
  assert.doesNotMatch(src, /\.mopsUserRevert:first-of-type/, '旧选择器实测 0 命中')
})

/** 取出每个 useEffect(...) 的实参文本（按括号配平），用于查「effect 里调 hook」。 */
function effectBodies(source) {
  const out = []
  let i = 0
  while ((i = source.indexOf('useEffect(', i)) >= 0) {
    const open = source.indexOf('(', i + 9)
    if (open < 0) break
    let depth = 0
    let j = open
    for (; j < source.length; j++) {
      if (source[j] === '(') depth++
      else if (source[j] === ')') {
        depth--
        if (depth === 0) break
      }
    }
    out.push(source.slice(open, j + 1))
    i = j + 1
  }
  return out
}

test('面板/组件：useEffect 里不得调用 hook（真机曾因此整块 shell.overlay 崩溃 #321）', () => {
  const bodies = effectBodies(src)
  assert.ok(bodies.length > 8, '解析到的 useEffect 太少，检查提取器')
  for (const body of bodies) {
    assert.doesNotMatch(
      body,
      /\buse(Callback|Effect|Ref|State|Memo|LayoutEffect)\(/,
      'effect 内出现 hook 调用（React #321「Invalid hook call」）：' + body.replace(/\s+/g, ' ').slice(0, 140),
    )
  }
})

// ── 真执行：面板 Esc 分层 + 请求超时（audit 建议 ③④）────────────────────
import { withDom, loadPlugin } from './_dom.js'

test('面板 Esc：busy 忽略 → 确认层 → 清搜索 → 关闭（纯函数真执行）', () => {
  withDom(g => {
    const { __test } = loadPlugin(g, src)
    const f = __test.panelEscapeAction
    assert.ok(typeof f === 'function', 'panelEscapeAction 必须导出')
    assert.equal(f({ busy: true, confirmDelete: true, confirmAction: 'revert', query: 'x' }), 'ignore')
    assert.equal(f({ busy: false, confirmDelete: true, confirmAction: null, query: '' }), 'closeConfirm')
    assert.equal(f({ busy: false, confirmDelete: false, confirmAction: 'revert', query: 'x' }), 'cancelAction')
    assert.equal(f({ busy: false, confirmDelete: false, confirmAction: null, query: ' 第二条 ' }), 'clearQuery')
    assert.equal(f({ busy: false, confirmDelete: false, confirmAction: null, query: '   ' }), 'close', '空白搜索词不算「有搜索」')
    assert.equal(f({}), 'close')
  })
})

test('fetchWithTimeout：到点 abort，未到点正常 resolve', async t => {
  withDom(g => {
    const { __test } = loadPlugin(g, src)
    assert.ok(typeof __test.fetchWithTimeout === 'function', 'fetchWithTimeout 必须导出')
  })
  // 慢 fetch：只在 signal abort 时拒绝（模拟真实 fetch 行为）
  const hanging = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  withDom(g => {
    const { __test } = loadPlugin(g, src)
    const pending = __test.fetchWithTimeout('/x', {}, 50, hanging)
    t.mock.timers.tick(49)
    let settled = false
    pending.then(() => (settled = true), () => (settled = true))
    t.mock.timers.tick(1)
    return pending.then(
      () => assert.fail('必须 abort'),
      err => {
        assert.equal(err.name, 'AbortError', '超时必须抛 AbortError（面板据此显示「结果未知」）')
        void settled
      },
    )
  })
})

test('fetchWithTimeout：快速响应不受超时影响', async () => {
  let calls = 0
  await new Promise((resolve, reject) => {
    withDom(g => {
      const { __test } = loadPlugin(g, src)
      __test
        .fetchWithTimeout('/x', {}, 50, async () => {
          calls += 1
          return { ok: true, status: 200 }
        })
        .then(r => {
          assert.equal(r.status, 200)
          assert.equal(calls, 1)
          resolve()
        }, reject)
    })
  })
})

test('所有 t(...) 字面量 key 必须在两本字典里存在（防止显示原始 key）', () => {
  const used = new Set()
  // 只收「完整字面量 key」：至少两段、且以词结尾（`t('panel.' + key)` 这类动态拼接跳过）
  for (const m of src.matchAll(/\b(?:__t|t)\(\s*'([a-zA-Z][\w]*(?:\.[\w]+)+)'/g)) used.add(m[1])
  const zhAt = src.indexOf('const zhDict = {')
  const enAt = src.indexOf('const enDict = {')
  assert.ok(zhAt > 0 && enAt > 0, '字典必须存在')
  const grab = at => new Set([...src.slice(at, src.indexOf('\n    }', at)).matchAll(/'([a-zA-Z][\w.]*)':/g)].map(m => m[1]))
  const zh = grab(zhAt)
  const en = grab(enAt)
  const missing = [...used].filter(k => !zh.has(k) || !en.has(k)).sort()
  assert.deepEqual(missing, [], '这些 key 只有使用点、没有文案：' + missing.join(', '))
})
