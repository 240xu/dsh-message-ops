/**
 * 0.28.0 · 铅笔就地编辑的契约锁（结构与编排）
 *
 * 来源：docs/superpowers/specs/2026-11-06-message-actions-ux-design.md §10
 * + 2026-11-28 重写设计（docs/superpowers/specs/2026-11-28-revert-edit-rewrite-design.md）。
 *
 * 契约：
 *   按钮   ensureEditBtn / .mopsUserEdit / slot.edit / slot.editHint / 官方 edit-outline 几何
 *   入口   runUserEdit → openInlineEdit（就地展开，不再派发事件/浮层）
 *   行为   Enter 保存、Shift+Enter 换行、Esc 取消（详见 test/edit-inplace.test.js 真 DOM 测试）
 *   发送   先 POST /edit → 标遮蔽 → emitChanged → openSession → 官方 prompt（queue）
 *   全文   row.fullText（`/messages` 的 messageTextFull），绝不拿 snippet 顶替
 *
 * 本文件锁**契约与编排**，不锁排版；DOM 行为在 edit-inplace.test.js。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { flat, blockAt } from './_source.js'

const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const f = flat(src)

/** 定位一个具名函数/箭头函数块；名字三种写法都认。 */
function fn(names) {
  const list = Array.isArray(names) ? names : [names]
  for (const name of list) {
    for (const needle of [`function ${name}`, `var ${name} =`, `const ${name} =`]) {
      const at = src.indexOf(needle)
      if (at === -1) continue
      const block = blockAt(src, needle)
      if (block) return block
    }
  }
  return null
}

function mustFn(names, label) {
  const block = fn(names)
  assert.ok(block, `找不到 ${label || [].concat(names).join(' / ')}`)
  return flat(block)
}

/** 从某段代码里按「块」找内层函数（用于取 catch / cancel 分支）。 */
function blockAfter(text, needle) {
  const at = text.indexOf(needle)
  if (at === -1) return null
  return blockAt(text, needle)
}

/**
 * 定位「编辑并重新发送」的**实现体**：0.80.0 起只有 `sendEditAndResend` 一处编排。
 */
function sendLogic() {
  for (const needle of ['function sendEditAndResend', 'var sendEditAndResend =', 'const sendEditAndResend =']) {
    const b = blockAfter(src, needle)
    if (b && b.includes('/api/message-ops/edit')) return b
  }
  return null
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 铅笔按钮：存在 / 图标是铅笔 / 与回撤同一动作行
// ═══════════════════════════════════════════════════════════════════════════
test('1.5 点击铅笔走 runUserEdit → openInlineEdit（就地编辑），不把原文回填 composer', () => {
  const fn = blockAfter(src, 'var runUserEdit')
  assert.match(fn, /openInlineEdit\(/, '铅笔必须打开就地编辑区')
  assert.doesNotMatch(fn, /refillComposer\(/, '铅笔退化成回填输入框 = 0.18 的旧 bug')
  assert.ok(/function openInlineEdit/.test(src), '必须有就地编辑器实现')
  assert.ok(/function ensureIeStyle/.test(src), '就地编辑样式必须随实现存在')
})

test('1.1 ensureEditBtn 存在，注入 .mopsUserEdit，并挂进官方动作行（.xzv4MW_actions）', () => {
  const body = mustFn('ensureEditBtn')
  assert.match(body, /mopsUserEdit/, '按钮类名必须是 .mopsUserEdit（样式与测试都靠它识别）')
  // 0.26.0：宿主 hash 抽成 HOST_CLS 单点常量。断言改为「消费常量」而非字面量
  // （否则抽常量后本行仍绿 —— 常量定义行还在文件里，锁强度会退化成「定义存在」）。
  assert.match(body, /HOST_CLS\.actions|ensureActionsHost\(/, '必须复用宿主官方动作行（经 HOST_CLS 单点），可见性才能跟随 hover 显隐')
  assert.match(body, /slot\.edit/, 'title / aria-label 用 slot.edit')
})

test('1.2 铅笔图标是官方 edit-outline 几何，不是复制/时钟/分叉', () => {
  const body = mustFn('ensureEditBtn')
  assert.match(body, /EDIT_ICON_SVG/, 'ensureEditBtn 应复用共享铅笔图标常量')
  const at = src.indexOf('const EDIT_ICON_SVG =')
  const icon = at >= 0 ? src.slice(at, at + 600) : ''
  assert.match(icon, /M11\.9 1\.4/, '图标必须是官方 edit-outline 的 path 前缀（铅笔）')
  assert.doesNotMatch(icon, /M13\.0762 1\.37207/, '不能复用分叉图标（BranchIcon 几何）')
  assert.doesNotMatch(icon, /IconCopyOutlineRegular/, '不能是复制图标')
  assert.doesNotMatch(icon, /M2\.5 8a5\.5 5\.5 0 1 0 1\.6-3\.9/, '不能是时钟/回撤图标')
})

test('0.23 动作行顺序：回撤 → 编辑（分叉让位官方）', () => {
  const body = mustFn('ensureUserActions')
  const revertAt = body.indexOf('ensureBtn(')
  const editAt = body.indexOf('ensureEditBtn(')
  assert.notEqual(revertAt, -1, '缺回撤按钮')
  assert.notEqual(editAt, -1, '缺铅笔编辑按钮')
  assert.equal(body.indexOf('ensureForkBtn('), -1, '行内分叉已删（让位官方）')
  assert.ok(revertAt < editAt, '回撤必须在编辑之前（破坏性从左到右递减）')
})

test('0.23 块级同步覆盖两个按钮；syncEnabled 对铅笔用 slot.editHint', () => {
  const sync = mustFn('syncBlockButtons')
  assert.match(sync, /mopsUserRevert/, '同步范围缺 mopsUserRevert')
  assert.match(sync, /mopsUserEdit/, '同步范围缺 mopsUserEdit（否则编辑按钮永远禁用）')
  assert.doesNotMatch(sync, /mopsUserFork/, '行内分叉已删，不再参与同步')

  const enabled = mustFn('syncEnabled')
  assert.match(enabled, /mopsUserEdit/, 'syncEnabled 必须能区分铅笔按钮')
  assert.match(enabled, /slot\.editHint/, '铅笔的 hint 是 slot.editHint（不能都写 revert）')
})

test('2.3b sendEditAndResend 自己兜底补 session- 前缀（rawSessionId 缺省时）', () => {
  const send = mustFn('sendEditAndResend')
  assert.match(
    send,
    /'session-'\s*\+\s*sessionId|`session-\$\{sessionId\}`|"session-"\s*\+\s*sessionId/,
    '缺前缀时必须自行补 session-（openSession 只认带前缀）',
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 「取消」零副作用
// ═══════════════════════════════════════════════════════════════════════════
test('4.1 先 POST /edit，成功之后才写草稿（顺序不可颠倒）', () => {
  const send = sendLogic()
  assert.ok(send, '找不到「编辑并重新发送」的实现体（sendEditAndResend）')
  const s = flat(send)
  const editAt = s.indexOf('/api/message-ops/edit')
  // 写入用注入别名（doWrite / writeSessionDraft），两种写法都认
  const writeAt = [s.indexOf('doWrite('), s.indexOf('writeSessionDraft(')].filter(i => i !== -1).sort((a, b) => a - b)[0]
  assert.notEqual(editAt, -1, '发送必须先调 /api/message-ops/edit')
  assert.doesNotMatch(s, /\/api\/message-ops\/revert/, '编辑不得再调用回撤端点（独立编辑线）')
  assert.ok(writeAt != null && writeAt !== -1, '发送成功后必须落盘草稿（doWrite / writeSessionDraft）')
  assert.ok(editAt < writeAt, '顺序错了：必须编辑写入成功后再写草稿（点发送才写日志）')
  assert.match(s, /writeSessionDraft/, '默认写入实现必须是 writeSessionDraft（同 fork/回填机制）')
})

test('4.2 编辑写入失败：编排层在任何副作用之前早退', () => {
  const send = flat(sendLogic() || '')
  assert.ok(send, '找不到「编辑并重新发送」的实现体')
  // 失败判据那一行（`!res.ok || !data.ok` / `stage: 'edit'` 的早退）
  const failAt = send.search(/data\.ok\s*!==\s*true|!data\s*\|\|\s*data\.ok|stage:\s*'edit'/)
  assert.ok(failAt >= 0, '缺编辑写入失败的判定与早退')
  for (const token of [
    'markRowsShadowedFrom(',
    'markShadowed(',
    'doWrite(',
    'doSetDraft(',
    'doPersistDraft(',
    'doEmitChanged(',
    'doOpenSession(',
    'doSubmit(',
  ]) {
    const at = send.indexOf(token)
    if (at === -1) continue
    assert.ok(at > failAt, `${token} 出现在失败早退之前 —— 编辑写入失败时不得有后续副作用`)
  }
})

test('4.3 成功后依次：标遮蔽 → emitChanged → openSession → 官方 prompt（且不再写草稿）', () => {
  const send = sendLogic()
  assert.ok(send, '找不到「编辑并重新发送」的实现体')
  const s = flat(send || '')
  // 0.26.0 契约：官方 prompt 是唯一发送面，所以成功路径只该有这四个阶段。
  // 「写草稿 / setDraft / persistDraft / inputActions.submit」全部退场 ——
  // 它们会让改后的文本残留在 composer 里（用户明确反对「UI 上再复现一遍」）。
  const stages = [
    ['markRowsShadowedFrom(', 'markShadowed('],
    ['doEmitChanged(', 'emitChanged('],
    ['doOpenSession(', 'openSessionById('],
    ['doPrompt(', 'promptEditedText('],
  ]
  let last = -1
  for (const names of stages) {
    const hits = names.map(n => s.lastIndexOf(n)).filter(i => i !== -1)
    assert.ok(hits.length > 0, `成功后必须调用 ${names.join(' 或 ')}`)
    const at = Math.max(...hits)
    assert.ok(at > last, `${names[0]} 顺序不对（必须在前一阶段之后）`)
    last = at
  }
  // 负向锁：新路径**不得**再写草稿 / 驱动 composer（那是被删掉的旧编排）
  assert.doesNotMatch(s, /doSetDraft\(|doPersistDraft\(/, '成功路径不得再同步 composer 草稿（新契约走官方 prompt）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 7 · i18n：新增 key 两侧齐全、顺序一致、语言正确
// ═══════════════════════════════════════════════════════════════════════════
const EDIT_KEYS = [
  'slot.edit',
  'slot.editHint',
  'slot.editUnmatched',
  'edit.title',
  'edit.placeholder',
  'edit.cancel',
  'edit.send',
  'edit.sending',
  'edit.sendFailed',
  'edit.empty',
  'edit.failed',
  'edit.doneSubmitted',
  'edit.manual',
  // 0.55.1：诚实反馈 / 编辑目标失效（插在 edit.manual 之后，与实现同序）
  'edit.manualUnsaved',
  // 0.57.0：跨消息切换时丢弃未保存编辑的提示（与实现同序）
  'edit.discardedOnSwitch',
  'edit.targetGone',
  'edit.targetGoneKept',
  'edit.running',
  'edit.replaceHint',
  'edit.shortcut',
  // 0.80.2：发送被拒后的独立重试界面（与实现同序）
  'edit.retryTitle',
  'edit.retryReason',
  'edit.retrySend',
  'edit.retrySending',
  'edit.retryAbandon',
  'edit.retryAbandonHint',
  'edit.retryAbandoned',
  'edit.retryNote',
  // 0.80.2：保存中切换编辑器的提示（与实现同序）
  'edit.savingBusy',
]

function grabDict(name) {
  const at = src.indexOf(`const ${name} = {`)
  assert.notEqual(at, -1, `找不到 ${name}`)
  const block = blockAt(src, `const ${name} = {`)
  const out = {}
  for (const m of block.matchAll(/'([a-zA-Z][\w.]*)':\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)) {
    out[m[1]] = m[2] ?? m[3]
  }
  return out
}

function dictKeyOrder(name) {
  const block = blockAt(src, `const ${name} = {`)
  return [...block.matchAll(/'([a-zA-Z][\w.]*)':/g)].map(m => m[1])
}

test('7.1 20 个新增 key 在 zh / en 两侧都存在', () => {
  const zh = grabDict('zhDict')
  const en = grabDict('enDict')
  const missingZh = EDIT_KEYS.filter(k => !(k in zh))
  const missingEn = EDIT_KEYS.filter(k => !(k in en))
  assert.deepEqual(missingZh, [], `zhDict 缺：${missingZh.join(', ')}`)
  assert.deepEqual(missingEn, [], `enDict 缺：${missingEn.join(', ')}`)
})

test('7.2 zh 是中文、en 不是中文；占位符集合一致', () => {
  const zh = grabDict('zhDict')
  const en = grabDict('enDict')
  const cjk = /[\u3400-\u9fff]/
  const names = s => (String(s).match(/\{[a-zA-Z]+\}/g) || []).sort()
  for (const k of EDIT_KEYS) {
    assert.ok(cjk.test(zh[k]), `zhDict['${k}'] 不是中文：${zh[k]}`)
    assert.ok(!cjk.test(en[k]), `enDict['${k}'] 混进中文：${en[k]}`)
    assert.deepEqual(names(zh[k]), names(en[k]), `占位符集合不一致：${k}`)
  }
})

test('7.3 zh / en key 序列一致，且编辑 key 成块紧接 slot.forkUnavailable', () => {
  const zhKeys = dictKeyOrder('zhDict')
  const enKeys = dictKeyOrder('enDict')
  assert.deepEqual(zhKeys, enKeys, 'zh / en key 序列必须完全一致（含顺序）')
  // 块序按实现里的实际序列锁（0.30.0 删掉了浮层时代遗留的 subtitle/loading/loadFail/retry/resend）。
  // 不再手抄一份「应该是什么」的常量 —— 直接从 EDIT_KEYS 推：它已经按实现顺序列好，
  // 只需断言它整体紧接 slot.forkUnavailable 之后、且顺序逐项相等。
  for (const keys of [zhKeys, enKeys]) {
    const anchor = keys.indexOf('slot.forkUnavailable')
    assert.notEqual(anchor, -1, '缺 slot.forkUnavailable 锚点')
    assert.deepEqual(
      keys.slice(anchor + 1, anchor + 1 + EDIT_KEYS.length),
      EDIT_KEYS,
      '编辑 key 必须紧接 slot.forkUnavailable 之后成块插入且顺序不变',
    )
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 8 · 真执行：直接跑编排函数（若实现方导出 __test.sendEditAndResend）
// ═══════════════════════════════════════════════════════════════════════════

/** 极小 DOM + 最小宿主桩，只为让插件工厂跑完并交出 __test。 */
class El {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase()
    this.children = []
    this.attributes = {}
    this.style = {}
    this.classList = {
      _s: new Set(),
      add(c) {
        this._s.add(c)
      },
      contains(c) {
        return this._s.has(c)
      },
      get value() {
        return [...this._s].join(' ')
      },
    }
    this._listeners = {}
    this.parentElement = null
    this.className = ''
    this.disabled = false
  }
  appendChild(c) {
    c.parentElement = this
    this.children.push(c)
    return c
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v)
  }
  getAttribute(k) {
    return k in this.attributes ? this.attributes[k] : null
  }
  hasAttribute(k) {
    return k in this.attributes
  }
  removeAttribute(k) {
    delete this.attributes[k]
  }
  addEventListener(t, fn) {
    ;(this._listeners[t] ||= []).push(fn)
  }
  matches() {
    return false
  }
  querySelectorAll(sel) {
    const out = []
    const match = c => {
      if (sel === 'svg path') return c.tagName === 'PATH'
      if (sel === 'svg') return c.tagName === 'SVG'
      if (sel === 'use') return c.tagName === 'USE'
      return false
    }
    const walk = n => {
      for (const c of n.children) {
        if (match(c)) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null
  }
  closest() {
    return null
  }
}

function withDom(run) {
  const body = new El('body')
  const g = {
    window: {
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      __MOPS_DEBUG: false,
      __ModuleLoader__: null,
    },
    document: {
      body,
      head: new El('head'),
      documentElement: { clientWidth: 1200 },
      activeElement: null,
      getElementById: () => null,
      createElement: t => new El(t),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    localStorage: {
      _m: new Map(),
      getItem(k) {
        return this._m.has(k) ? this._m.get(k) : null
      },
      setItem(k, v) {
        this._m.set(k, String(v))
      },
      removeItem(k) {
        this._m.delete(k)
      },
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    CustomEvent: class {
      constructor(t, o) {
        this.type = t
        this.detail = o?.detail
      }
    },
  }
  const saved = {}
  for (const k of Object.keys(g)) {
    saved[k] = globalThis[k]
    globalThis[k] = g[k]
  }
  try {
    return run(g)
  } finally {
    for (const k of Object.keys(g)) {
      if (saved[k] === undefined) delete globalThis[k]
      else globalThis[k] = saved[k]
    }
  }
}

/** 加载插件取出 __test 面（每个用例独立加载，避免共享模块状态）。 */
function loadPlugin(g) {
  let api = null
  g.window.__ModuleLoader__ = {
    load({ factory }) {
      api = factory(id => {
        if (id === 'react') {
          return {
            useState: v => [typeof v === 'function' ? v() : v, () => {}],
            useEffect() {},
            useRef: v => ({ current: v }),
            useCallback: fn => fn,
            createElement: () => null,
            Fragment: {},
          }
        }
        return {}
      })
    },
  }
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'localStorage', 'fetch', 'MutationObserver', 'ResizeObserver', 'CustomEvent', src)(
    g.window,
    g.document,
    g.localStorage,
    g.fetch,
    g.MutationObserver,
    g.ResizeObserver,
    g.CustomEvent,
  )
  assert.ok(api, '插件工厂未执行（window.__ModuleLoader__.load 未被调用）')
  return api
}

/**
 * 构造实现接受的 deps（键名与 `sendEditAndResend` 里 `deps.*` 的读取一一对应：
 * fetch / markRowsShadowedFrom / emitChanged / openSessionById / **prompt**
 * （老宿主降级路径还会读 writeSessionDraft / readSessionDraft）。
 *
 * ⚠️ 用错键名会静默落回真实实现（例如 prompt 落到 promptEditedText 后因为没有
 * sessions 服务而走降级分支），结果是「看起来成功但其实没发送」——
 * 所以这里集中一处构造，别在用例里手写。
 */
function makeDeps(calls, opts) {
  const o = opts || {}
  return {
    fetch: async url => {
      calls.push(['fetch', String(url)])
      return o.editOk === false
        ? { ok: false, status: 409, json: async () => ({ ok: false, error: 'session is running' }) }
        : { ok: true, status: 200, json: async () => ({ ok: true }) }
    },
    writeSessionDraft: (id, t) => {
      calls.push(['writeSessionDraft', id, t])
      return true
    },
    readSessionDraft: () => null,
    markRowsShadowedFrom: () => calls.push(['markRowsShadowedFrom']),
    setDraft: () => calls.push(['setDraft']),
    persistDraft: () => calls.push(['persistDraft']),
    emitChanged: () => calls.push(['emitChanged']),
    openSessionById: () => calls.push(['openSessionById']),
    // 0.26.0（官方发送面）：prompt(text, mode) 是唯一提交通道。
    // 记录**全部实参**，测试据此断言 mode === 'queue' 与发送文本。
    prompt: (t, mode) => {
      calls.push(['prompt', t, mode])
      return Promise.resolve(o.promptResult || { ok: true, accepted: true })
    },
  }
}

test('8.1 真执行：编辑写入失败时零写盘（若 __test.sendEditAndResend 存在）', () => {
  return withDom(g => {
    const { __test } = loadPlugin(g)
    const fnSend = __test && __test.sendEditAndResend
    assert.equal(typeof fnSend, 'function', '__test.sendEditAndResend 必须导出（否则真执行静默蒸发）')
    const calls = []
    const deps = makeDeps(calls, { editOk: false })
    return Promise.resolve(fnSend({ sessionId: 'uuid', rawSessionId: 'session-uuid', seq: 12, text: '改后文本', deps })).then(out => {
      assert.equal(out && out.ok, false, '编辑写入失败必须返回 ok:false')
      assert.equal(out.stage, 'edit', '失败阶段必须是 edit')
      const after = calls.map(c => c[0]).filter(n => n !== 'fetch')
      assert.deepEqual(after, [], '编辑写入失败时不得有任何后续副作用（写盘/重建/提交）')
    })
  })
})

test('8.2 真执行：编辑写入成功时顺序为 edit → 标遮蔽 → emitChanged → openSession → 官方 prompt', () => {
  return withDom(g => {
    const { __test } = loadPlugin(g)
    const fnSend = __test && __test.sendEditAndResend
    assert.equal(typeof fnSend, 'function', '__test.sendEditAndResend 必须导出（否则真执行静默蒸发）')
    const calls = []
    const deps = makeDeps(calls, { editOk: true })
    return Promise.resolve(fnSend({ sessionId: 'uuid', rawSessionId: 'session-uuid', seq: 12, text: '改后文本', deps })).then(out => {
      assert.equal(out && out.ok, true, '编辑写入成功应返回 ok:true')
      assert.equal(out.stage, 'done', '成功阶段必须是 done')
      assert.equal(out.submitted, true, '官方 prompt 被接受时 submitted 必须是 true')
      assert.equal(out.mode, 'official', '成功路径必须是官方发送面（不是降级草稿）')
      const names = calls.map(c => c[0])
      const at = n => names.indexOf(n)
      assert.equal(names[0], 'fetch', '第一个副作用必须是 POST /edit')
      assert.match(calls[0][1], /\/api\/message-ops\/edit/, '第一个请求必须是 /edit')
      assert.doesNotMatch(calls[0][1], /\/api\/message-ops\/revert/, '不得再调用 /revert')
      assert.ok(at('markRowsShadowedFrom') > 0, '成功后必须标遮蔽（防 409 护栏）')
      assert.ok(at('emitChanged') > at('markRowsShadowedFrom'), 'emitChanged 在标遮蔽之后')
      assert.ok(at('openSessionById') > at('emitChanged'), 'openSession 在 emitChanged 之后')
      assert.ok(at('prompt') > at('openSessionById'), '官方 prompt 必须在视图重建之后（否则遮蔽还没落地）')
      // 负向锁：旧编排的两个阶段不得出现（写草稿会让文本残留 composer）
      assert.equal(at('writeSessionDraft'), -1, '官方 prompt 路径**不得**再写草稿（会残留重复文本）')
      assert.equal(at('setDraft'), -1, '官方 prompt 路径不得再驱动 composer 的 setDraft')
      // prompt 必须是 queue 模式且只带一个 text part
      const prompt = calls.find(c => c[0] === 'prompt')
      assert.equal(prompt[2], 'queue', "prompt 必须用 'queue' 模式（追加一轮，不打断）")
      assert.equal(prompt[1], '改后文本', 'prompt 发送的必须是用户改后的文本')
      return null
    })
  })
})

test('9.1 真执行：编辑写入失败时官方 prompt 零调用（零副作用）', () => {
  return withDom(g => {
    const { __test } = loadPlugin(g)
    assert.equal(typeof __test.sendEditAndResend, 'function', '编排层必须导出（否则真执行静默蒸发）')
    const calls = []
    const deps = makeDeps(calls, { editOk: false })
    return Promise.resolve(
      __test.sendEditAndResend({ sessionId: 'uuid', rawSessionId: 'session-uuid', seq: 12, text: '改后文本', deps }),
    ).then(out => {
      assert.equal(out.ok, false, '编辑写入失败必须返回 ok:false')
      assert.equal(out.stage, 'edit', '失败阶段必须是 edit')
      assert.equal(calls.filter(c => c[0] === 'prompt').length, 0, '编辑写入失败时绝不许发送（会发出与编辑无关的消息）')
      assert.deepEqual(
        calls.map(c => c[0]).filter(n => n !== 'fetch'),
        [],
        '编辑写入失败时不得有任何后续副作用',
      )
    })
  })
})

test('9.2 真执行：prompt 抛错 → 返回 stage send / ok:false，不吞异常', () => {
  return withDom(g => {
    const { __test } = loadPlugin(g)
    const calls = []
    const deps = makeDeps(calls, { editOk: true })
    deps.prompt = () => {
      calls.push(['prompt'])
      throw new Error('prompt boom')
    }
    return Promise.resolve(
      __test.sendEditAndResend({ sessionId: 'uuid', rawSessionId: 'session-uuid', seq: 12, text: '改后文本', deps }),
    ).then(out => {
      // 编辑已经成功 → 不能报「编辑失败」，否则用户会被误导去重试编辑（必然 409）
      assert.equal(out.ok, false, 'prompt 抛错必须返回 ok:false')
      assert.equal(out.stage, 'send', "编辑成功后的发送失败必须单列 stage:'send'")
      assert.equal(out.submitted, false, '不许把失败谎报成已提交')
      assert.match(String(out.reason), /prompt boom/, '必须把原始错误带出来（不吞）')
      assert.equal(calls.filter(c => c[0] === 'prompt').length, 1, 'prompt 只尝试一次，不做隐藏重试')
    })
  })
})

test('9.3 真执行：官方发送面缺席 → 唯一降级（写草稿 + 回读），只有一个 manual 分支', () => {
  return withDom(g => {
    const { __test } = loadPlugin(g)
    const calls = []
    const deps = makeDeps(calls, { editOk: true })
    // 模拟老宿主：sessions 服务缺席
    deps.prompt = () => Promise.resolve({ ok: false, unavailable: true, reason: 'sessions service unavailable' })
    // 回读返回写入的值 → persisted 必须为 true
    deps.readSessionDraft = () => '改后文本'
    return Promise.resolve(
      __test.sendEditAndResend({ sessionId: 'uuid', rawSessionId: 'session-uuid', seq: 12, text: '改后文本', deps }),
    ).then(out => {
      assert.equal(out.ok, true, '降级路径写盘成功仍算 ok（不能让用户以为整个操作失败）')
      assert.equal(out.submitted, false, '降级路径没有真的发送，submitted 必须是 false')
      assert.equal(out.mode, 'manual', '降级路径必须显式标记 mode=manual')
      assert.equal(out.manual, true, '降级路径必须带 manual 标记供组件选文案')
      assert.equal(out.persisted, true, '回读一致时 persisted 必须为 true')
      const names = calls.map(c => c[0])
      assert.equal(names.filter(n => n === 'writeSessionDraft').length, 1, '降级只写一次草稿（不复制第二套 composer）')
      assert.equal(names.filter(n => n === 'setDraft').length, 0, '降级也不许驱动 composer 的活编辑器')
    })
  })
})

test('9.4 真执行：降级路径写盘后回读到不一致 → persisted=false（如实报失败）', () => {
  return withDom(g => {
    const { __test } = loadPlugin(g)
    const deps = makeDeps([], { editOk: true })
    deps.prompt = () => Promise.resolve({ ok: false, unavailable: true, reason: 'no sessions' })
    deps.readSessionDraft = () => '别的内容'
    return Promise.resolve(
      __test.sendEditAndResend({ sessionId: 'uuid', rawSessionId: 'session-uuid', seq: 12, text: '改后文本', deps }),
    ).then(out => {
      assert.equal(out.mode, 'manual')
      assert.equal(out.persisted, false, '回读不一致必须如实报 persisted=false（不许假装成功）')
    })
  })
})

test('8.3 真执行：applied=true 时跳过编辑写入与视图重建，只发一次官方 prompt（重新发送）', () => {
  return withDom(g => {
    const { __test } = loadPlugin(g)
    const calls = []
    const deps = makeDeps(calls, { editOk: true })
    return Promise.resolve(
      __test.sendEditAndResend({
        sessionId: 'uuid',
        rawSessionId: 'session-uuid',
        seq: 12,
        text: '改后文本',
        deps,
        applied: true,
      }),
    ).then(out => {
      assert.equal(out.ok, true, '重新发送必须成功')
      assert.equal(out.stage, 'done')
      assert.equal(calls.filter(c => c[0] === 'fetch').length, 0, '同一 seq 再编辑必然 409，重新发送不得再 POST /edit')
      assert.equal(calls.filter(c => c[0] === 'openSessionById').length, 0, '重新发送不需要再重建视图')
      assert.equal(calls.filter(c => c[0] === 'prompt').length, 1, '重新发送只发一次 prompt')
    })
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// 10 · 0.24.0 P4：InputActions 必须按会话隔离（跨会话污染防护）
// ═══════════════════════════════════════════════════════════════════════════
test('10.1 结构：__inputActions 不再是唯一权威，按会话 Map 才是', () => {
  assert.match(src, /var __inputActionsBySession = new Map\(\)/, '必须有按会话的 Map')
  assert.match(src, /function inputActionsFor\(/, '必须有按会话读取的访问器')
  assert.match(src, /function rememberInputActions\(/, '必须有按会话登记')
  assert.match(src, /function forgetInputActions\(/, '必须有按会话卸载清理')
})

test('10.2 真执行：两个会话各自登记，互不覆盖（旧实现会串到最后一个）', () => {
  return withDom(g => {
    const { __test } = loadPlugin(g)
    const mkIA = name => {
      const calls = []
      return {
        name,
        calls,
        setDraft: v => calls.push([name, 'setDraft', v]),
        persistDraft: () => calls.push([name, 'persist']),
        submit: () => calls.push([name, 'submit']),
      }
    }
    const iaA = mkIA('A')
    const iaB = mkIA('B')

    __test.rememberInputActions('session-aaa', iaA)
    __test.rememberInputActions('session-bbb', iaB)

    // 核心断言：后登记的 B 不得顶掉 A
    assert.equal(__test.inputActionsFor('session-aaa'), iaA, 'A 会话必须仍取到自己的 InputActions')
    assert.equal(__test.inputActionsFor('session-bbb'), iaB, 'B 会话取到自己的')

    // 归一：带前缀与裸 uuid 视为同一会话
    assert.equal(__test.inputActionsFor('aaa'), iaA, '裸 uuid 必须命中带前缀登记的同一会话')
    assert.equal(__test.inputActionsFor('session-bbb'), __test.inputActionsFor('bbb'), '两种拼写必须等价')

    // 未知会话必须返回 null（明确失败路径，不许退到「最后一次已知」）
    assert.equal(__test.inputActionsFor('session-unknown'), null, '未知会话必须返回 null，不得回退到别的会话')
    assert.equal(__test.inputActionsFor(''), null, '空 sessionId 必须返回 null')
  })
})

test('10.3 真执行：卸载只删自己的，且不误删同会话的新实例', () => {
  return withDom(g => {
    const { __test } = loadPlugin(g)
    const mkIA = name => ({ name, setDraft() {}, persistDraft() {} })
    const oldA = mkIA('oldA')
    const newA = mkIA('newA')
    const iaB = mkIA('B')

    __test.rememberInputActions('session-aaa', oldA)
    __test.rememberInputActions('session-bbb', iaB)
    // 同会话重挂：新实例顶替旧实例
    __test.rememberInputActions('session-aaa', newA)
    assert.equal(__test.inputActionsFor('session-aaa'), newA, '重挂后应取新实例')

    // 旧实例的卸载回调晚到 —— 不得把新实例删掉
    __test.forgetInputActions('session-aaa', oldA)
    assert.equal(__test.inputActionsFor('session-aaa'), newA, '旧实例的迟到卸载不得删掉新实例')

    // 真正卸载
    __test.forgetInputActions('session-aaa', newA)
    assert.equal(__test.inputActionsFor('session-aaa'), null, '卸载后应取不到')
    assert.equal(__test.inputActionsFor('session-bbb'), iaB, 'B 会话不受 A 卸载影响')
  })
})

test('10.4 真执行：refill 路径取不到本会话 InputActions 时，绝不用别的会话的编辑器', () => {
  return withDom(g => {
    const { __test } = loadPlugin(g)
    const calls = []
    const iaOther = { setDraft: v => calls.push(['other', v]), persistDraft: () => calls.push(['other-persist']) }
    // 只有「别的会话」登记过
    __test.rememberInputActions('session-other', iaOther)

    assert.equal(__test.inputActionsFor('session-mine'), null, '本会话未登记时必须为 null')
    // 直接断言访问器不返回别人的对象
    assert.notEqual(__test.inputActionsFor('session-mine'), iaOther, '绝不能返回别的会话的 InputActions')
    assert.deepEqual(calls, [], '未发生任何跨会话写入')
  })
})
