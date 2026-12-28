/**
 * 0.48.2 · 客户端 DOM 注入器的真执行回归（社区 issue #1/#7/#9/#10 的第二层）。
 *
 * 本文件补的是 0.48.1 真机验证没有自动化覆盖的三块：
 *   1. **apply 幂等 / HMR 接管**：window 安装标记必须是「按模块实例判重」的
 *      记录（token + dispose），不能是一次性布尔 —— 布尔在 HMR 重新求值后会让
 *      新模块的注入器根本不装（`__refreshSurface` 恒 null），旧闭包却继续用旧
 *      模块的 `__currentSessionId` 打标（切会话后整页按钮「定位不到 seq」）。
 *   2. **锚点判据**：宿主的用户发言有 `data-chat-flow-kind="user"` 与
 *      `"steering"` 两种（CSS 同组排版）；块级锚点必须是带 `data-chat-node-key`
 *      的 flowItem，不能停在中间的 `*_userRow`（没有 node-key → 按钮恒 disabled）。
 *      非用户类 flow（question-reply / turn-tail）不得注入用户动作。
 *   3. **MO 自触发**：插件自己的写入（按钮/自建行/属性）是否会命中
 *      `MO_SEL` / `attributeFilter` 而成环 —— issue #7 的第二层原因。
 *
 * 手法：手写极小 DOM（只实现生产代码用到的选择器形态 + 事件/观察器计数），
 * `new Function` 加载 `src/client.js` 真执行；同一 `window` 上二次求值模拟 HMR。
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { blockAt } from './_source.js'
import { quarantineTimers } from './_timers.js'
import { captureTimers } from './_timers.js'

const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

// 文件级定时器隔离：插件安装/渲染排出的 toast（3.5s）/ note（4s）定时器不是断言对象，
// 留着只会让测试进程等满 4s 才退出（实测本文件白付 ~4s）。
let fileTimers = null
before(() => {
  fileTimers = quarantineTimers()
})
after(() => {
  fileTimers.restore()
})

// ═══════════════════════════════════════════════════════════════════════════
// 极小 DOM：逗号选择器 / closest / 事件与 MutationObserver 计数
// ═══════════════════════════════════════════════════════════════════════════
let docRef = null
let mutationLog = []

function record(rec) {
  mutationLog.push(rec)
}

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    nodeType: 1,
    children: [],
    attributes: {},
    style: {},
    id: '',
    textContent: '',
    value: '',
    rows: 0,
    disabled: false,
    hidden: false,
    parentElement: null,
    _parent: null,
    _listeners: {},
    appendChild(c) {
      c.parentElement = this
      c._parent = this
      this.children.push(c)
      record({ kind: 'childList', target: this, added: [c], removed: [] })
      return c
    },
    insertBefore(c, ref) {
      const at = ref == null ? -1 : this.children.indexOf(ref)
      c.parentElement = this
      c._parent = this
      if (at < 0) this.children.push(c)
      else this.children.splice(at, 0, c)
      record({ kind: 'childList', target: this, added: [c], removed: [] })
      return c
    },
    removeChild(c) {
      this.children = this.children.filter(x => x !== c)
      c.parentElement = null
      c._parent = null
      record({ kind: 'childList', target: this, added: [], removed: [c] })
      return c
    },
    remove() {
      if (this._parent) this._parent.removeChild(this)
    },
    get isConnected() {
      let n = this
      while (n) {
        if (n._doc === true) return true
        n = n._parent
      }
      return false
    },
    setAttribute(k, v) {
      this.attributes[k] = String(v)
      if (k === 'id') this.id = String(v)
      if (k === 'class') this.className = String(v)
      record({ kind: 'attr', target: this, name: k })
    },
    getAttribute(k) {
      return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null
    },
    hasAttribute(k) {
      return Object.hasOwn(this.attributes, k)
    },
    removeAttribute(k) {
      delete this.attributes[k]
      record({ kind: 'attr-remove', target: this, name: k })
    },
    addEventListener(t, fn) {
      ;(this._listeners[t] ||= []).push(fn)
    },
    removeEventListener(t, fn) {
      this._listeners[t] = (this._listeners[t] || []).filter(x => x !== fn)
    },
    dispatch(type, patch) {
      const event = Object.assign({ type, target: this, preventDefault() {}, stopPropagation() {} }, patch || {})
      for (const fn of [...(this._listeners[type] || [])]) fn(event)
      if (this._parent) this._parent.dispatchBubble(type, event)
      return event
    },
    dispatchBubble(type, event) {
      for (const fn of [...(this._listeners[type] || [])]) fn(event)
      if (this._parent) this._parent.dispatchBubble(type, event)
    },
    focus() {
      if (docRef) docRef.activeElement = this
    },
    setSelectionRange() {},
    scrollIntoView() {},
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }
    },
    get classList() {
      const self = this
      const list = () => String(self.className || '').split(/\s+/).filter(Boolean)
      return {
        contains: n => list().includes(n),
        add(...names) {
          self.className = Array.from(new Set([...list(), ...names])).join(' ')
        },
        remove(...names) {
          self.className = list().filter(x => !names.includes(x)).join(' ')
        },
      }
    },
    querySelectorAll(sel) {
      const out = []
      const walk = node => {
        for (const child of node.children) {
          if (matches(child, sel)) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null
    },
    closest(sel) {
      let n = this
      while (n) {
        if (n.nodeType === 1 && matches(n, sel)) return n
        n = n._parent
      }
      return null
    },
    matches(sel) {
      return matches(this, sel)
    },
  }
  // className 与 attribute 双向同步（生产代码混用 `el.className = x` 与
  // `el.getAttribute('class')` —— 形状校验读的是后者）。
  let cls = ''
  Object.defineProperty(el, 'className', {
    enumerable: true,
    get: () => cls,
    set: v => {
      cls = String(v)
      el.attributes.class = cls
    },
  })
  return el
}

/** 选择器子集：逗号分段 + `[class*="x"]` / `[attr="v"]` / `[attr]` / `[attr^=]` / `.cls` / `#id` / tag。 */
function matches(el, selector) {
  return String(selector || '')
    .split(',')
    .some(part => matchesOne(el, part.trim()))
}

function matchesOne(el, sel) {
  if (!el || el.nodeType !== 1 || sel === '') return false
  let m = sel.match(/^\[class\*="([^"]*)"\]$/)
  if (m) return String(el.className || '').includes(m[1])
  m = sel.match(/^\[([\w-]+)="([^"]*)"\]$/)
  if (m) {
    if (m[1] === 'class') return String(el.className || '') === m[2]
    return el.getAttribute(m[1]) === m[2]
  }
  m = sel.match(/^\[([\w-]+)\^="([^"]*)"\]$/)
  if (m) return String(el.getAttribute(m[1]) || '').startsWith(m[2])
  m = sel.match(/^\[([\w-]+)\]$/)
  if (m) return el.hasAttribute(m[1])
  m = sel.match(/^([\w-]+)((?:\[[^\]]+\])+)$/)
  if (m) {
    if (el.tagName !== m[1].toUpperCase()) return false
    return (m[2].match(/\[[^\]]+\]/g) || []).every(r => matchesOne(el, r))
  }
  if (sel.startsWith('.')) return String(el.className || '').split(/\s+/).includes(sel.slice(1))
  if (sel.startsWith('#')) return el.id === sel.slice(1)
  if (/^[\w-]+$/.test(sel)) return el.tagName === sel.toUpperCase()
  return false
}

/**
 * 建一个带事件/观察器计数的环境。
 * @param {Function} fetchImpl 按 URL 返回响应
 */
function createEnv(fetchImpl) {
  const body = makeEl('body')
  const head = makeEl('head')
  body._doc = true
  head._doc = true
  docRef = null
  const document = {
    _doc: true,
    body,
    head,
    documentElement: { clientWidth: 1200, hasAttribute: () => false },
    activeElement: null,
    createElement: t => makeEl(t),
    createTextNode: t => ({ nodeType: 3, textContent: String(t) }),
    getElementById(id) {
      return body.querySelectorAll('#' + id).concat(head.querySelectorAll('#' + id))[0] || null
    },
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener(t, fn) {
      ;(this._listeners.get(t) || this._listeners.set(t, new Set()).get(t)).add(fn)
      this._addCount.set(t, (this._addCount.get(t) || 0) + 1)
    },
    removeEventListener(t, fn) {
      const set = this._listeners.get(t)
      if (set) set.delete(fn)
      this._removeCount.set(t, (this._removeCount.get(t) || 0) + 1)
    },
    dispatchEvent(event) {
      for (const fn of [...(this._listeners.get(event && event.type) || [])]) fn(event)
      return true
    },
    _listeners: new Map(),
    _addCount: new Map(),
    _removeCount: new Map(),
    listenerCount(t) {
      return (this._listeners.get(t) || new Set()).size
    },
  }
  docRef = document
  const windowListeners = new Map()
  const window = {
    _listeners: windowListeners,
    addEventListener(t, fn) {
      const set = windowListeners.get(t) || new Set()
      set.add(fn)
      windowListeners.set(t, set)
    },
    removeEventListener(t, fn) {
      const set = windowListeners.get(t)
      if (set) set.delete(fn)
    },
    dispatchEvent(event) {
      for (const fn of [...(windowListeners.get(event && event.type) || [])]) fn(event)
      return true
    },
    listenerCount(t) {
      return (windowListeners.get(t) || new Set()).size
    },
    innerWidth: 1200,
    innerHeight: 900,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    __ModuleLoader__: null,
    __dshDevkit: undefined,
  }
  const observers = []
  class MutationObserver {
    constructor(cb) {
      this.cb = cb
      this.records = []
      this.options = null
      this.disconnected = false
      this.observedTarget = null
      observers.push(this)
    }
    observe(target, options) {
      this.observedTarget = target
      this.options = options
    }
    disconnect() {
      this.disconnected = true
    }
    takeRecords() {
      const out = this.records
      this.records = []
      return out
    }
  }
  const fetchCalls = []
  const g = {
    window,
    document,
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
    fetch: async (url, init) => {
      fetchCalls.push({ url: String(url), init })
      return fetchImpl(String(url), init)
    },
    MutationObserver,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    CustomEvent: class {
      constructor(type, o) {
        this.type = type
        this.detail = o && o.detail
      }
    },
    navigator: { languages: ['zh-CN'], language: 'zh-CN' },
  }
  return { g, document, window, body, head, observers, fetchCalls }
}

/** 是否 body 的子孙（含自身）。 */
function under(root, node) {
  let n = node
  while (n) {
    if (n === root) return true
    n = n._parent
  }
  return false
}

/** 把插件自己产生的 DOM 变更按真实 MO 语义投递给观察器。 */
function deliverMutations(env) {
  const log = mutationLog
  mutationLog = []
  let delivered = 0
  const perObserver = []
  for (const mo of env.observers) {
    if (mo.disconnected || !mo.options) continue
    const records = []
    for (const rec of log) {
      if (!mo.options.subtree || !under(env.body, rec.target)) continue
      if (rec.kind === 'childList' && mo.options.childList) {
        records.push({ type: 'childList', target: rec.target, addedNodes: rec.added, removedNodes: rec.removed })
        continue
      }
      if (rec.kind !== 'attr' || !mo.options.attributes) continue
      if (mo.options.attributeFilter && !mo.options.attributeFilter.includes(rec.name)) continue
      records.push({ type: 'attributes', target: rec.target, attributeName: rec.name })
    }
    if (records.length) {
      delivered += records.length
      perObserver.push({ mo, records })
      mo.cb(records)
    }
  }
  return { records: log, delivered, perObserver }
}

// ═══════════════════════════════════════════════════════════════════════════
// 插件加载 / apply / 会话设置
// ═══════════════════════════════════════════════════════════════════════════
/** 在同一个 env（同一 window）上**重新求值**一次 bundle —— 等价于宿主 HMR。 */
function loadModule(env, extraRequire) {
  const g = env.g
  let api = null
  g.window.__ModuleLoader__ = {
    load({ factory }) {
      api = factory(id => {
        if (id === 'react') {
          return {
            useState: v => [typeof v === 'function' ? v() : v, () => {}],
            useEffect() {},
            useLayoutEffect() {},
            useRef: v => ({ current: v }),
            useCallback: fn => fn,
            useMemo: fn => fn(),
            createElement: () => null,
            Fragment: 'f',
          }
        }
        if (extraRequire && Object.hasOwn(extraRequire, id)) return extraRequire[id]
        return {}
      })
    },
  }
  const saved = {}
  for (const k of Object.keys(g)) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k)
    try {
      globalThis[k] = g[k]
    } catch {
      /* 不可写全局（navigator）跳过 */
    }
  }
  try {
    // eslint-disable-next-line no-new-func
    new Function(
      'window',
      'document',
      'localStorage',
      'fetch',
      'MutationObserver',
      'ResizeObserver',
      'CustomEvent',
      'navigator',
      src,
    )(g.window, g.document, g.localStorage, g.fetch, g.MutationObserver, g.ResizeObserver, g.CustomEvent, g.navigator)
  } finally {
    for (const k of Object.keys(g)) {
      if (saved[k] === undefined) delete globalThis[k]
      else Object.defineProperty(globalThis, k, saved[k])
    }
  }
  assert.ok(api, '插件工厂未执行（window.__ModuleLoader__.load 未被调用）')
  assert.ok(api.__test, '插件必须导出 __test 面')
  return api
}

/** 最小 cordis ctx：slots 记录 + 其余服务可注入。 */
function applyPlugin(api, services = {}) {
  const slots = new Map()
  const disposers = []
  const ctx = {
    get(name) {
      return Object.hasOwn(services, name) ? services[name] : undefined
    },
    inject(deps, fn) {
      const available = deps.filter(d => Object.hasOwn(services, d))
      if (available.length === 0) return
      const sub = {}
      for (const d of available) sub[d] = services[d]
      try {
        fn(sub)
      } catch {
        /* 缺其它服务时静默（与宿主 inject 失败语义一致） */
      }
    },
    on() {
      return () => {}
    },
    effect(fn) {
      const out = typeof fn === 'function' ? fn() : fn
      if (typeof out === 'function') disposers.push(out)
      return out
    },
    slots: {
      inject(_name, fn) {
        fn()
      },
      register(meta, component) {
        slots.set(meta.id || meta.name, { meta, component })
        return () => slots.delete(meta.id || meta.name)
      },
    },
  }
  api.apply(ctx)
  return {
    ctx,
    slots,
    unload() {
      for (const fn of disposers.splice(0).reverse()) {
        try {
          fn()
        } catch {
          /* noop */
        }
      }
    },
  }
}

/** 通过 dock 组件的生产渲染路径设置 `__currentSessionId`（组件 render 时赋值）。 */
function setSession(slots, sessionId) {
  const dock = slots.get('message-ops-revert-dock')
  assert.ok(dock, '缺 dock 槽注册（RevertDock 是 __currentSessionId 的唯一写入点）')
  dock.component({ sessionId, useSessions: () => ({ byId: {} }) })
}

const flush = async (n = 10) => {
  for (let i = 0; i < n; i += 1) await new Promise(r => setTimeout(r, 0))
}


/** 会话消息夹具（full 视图字段）。 */
function sessionPayload(sid, rows) {
  return {
    ok: true,
    running: false,
    session: { id: sid, title: 't' },
    messages: rows.map((r, i) => ({
      seq: r.seq,
      type: 'user/message',
      role: 'user',
      id: r.id,
      snippet: '消息 ' + r.id,
      fullText: '消息 ' + r.id,
      sourceKind: r.sourceKind || 'user',
      visible: true,
      shadowed: false,
      turn: 1,
      ...(r.replayed ? { replayed: true, replayedFrom: 1 } : {}),
    })),
  }
}

/** 按 URL 里的 sessionId 返回不同会话载荷。 */
function makeFetch(bySession) {
  // 插件按**裸 uuid** 取数（fetchRows 会剥掉 `session-` 前缀），夹具键归一。
  const byBare = {}
  for (const [k, v] of Object.entries(bySession)) byBare[String(k).replace(/^session-/, '')] = v
  return async url => {
    const m = /sessionId=([^&]+)/.exec(String(url))
    const sid = m ? decodeURIComponent(m[1]) : ''
    const body = byBare[sid] || { ok: true, running: false, messages: [] }
    return { ok: true, status: 200, json: async () => body }
  }
}

/**
 * 造一条宿主用户消息的 DOM：
 *   flowItem(data-chat-flow-kind, data-chat-node-key) > *Row(class) > (stack, actions(class))
 */
function buildMessage(env, { kind, key, rowClass = 'Sixlwa_userRow', actionsClass = 'xzv4MW_actions' }) {
  const block = makeEl('div')
  block.className = 'EvIC1a_flowItem'
  if (kind !== undefined) block.setAttribute('data-chat-flow-kind', kind)
  if (key !== undefined) block.setAttribute('data-chat-node-key', key)
  block.setAttribute('data-chat-turn', '1')
  const row = makeEl('div')
  row.className = rowClass
  const stack = makeEl('div')
  stack.className = 'Sixlwa_userStack'
  const actions = makeEl('div')
  actions.className = actionsClass
  const copy = makeEl('button')
  copy.className = 'copyBtn'
  copy.textContent = 'Copy'
  actions.appendChild(copy)
  row.appendChild(stack)
  row.appendChild(actions)
  block.appendChild(row)
  env.body.appendChild(block)
  return { block, row, actions, copy }
}

/** 数 `[data-chat-node-key]` 查询次数 = scan 走到 ensureAssign 的次数（每次恰好 1 次）。 */
function countScans(env) {
  let n = 0
  const original = env.document.querySelectorAll
  env.document.querySelectorAll = sel => {
    if (String(sel) === '[data-chat-node-key]') n += 1
    return original.call(env.document, sel)
  }
  return {
    get count() {
      return n
    },
    reset() {
      n = 0
    },
    restore() {
      env.document.querySelectorAll = original
    },
  }
}

const SID_A = 'session-aaaaaaaa-1111-4222-8333-444455556666'
const SID_B = 'session-bbbbbbbb-1111-4222-8333-444455556666'

const PAYLOAD_A = sessionPayload('aaaaaaaa-1111-4222-8333-444455556666', [
  { seq: 5, id: 'A' },
  { seq: 9, id: 'B' },
])
const PAYLOAD_B = sessionPayload('bbbbbbbb-1111-4222-8333-444455556666', [{ seq: 12, id: 'C' }])

function freshEnv() {
  mutationLog = []
  return createEnv(makeFetch({ [SID_A]: PAYLOAD_A, [SID_B]: PAYLOAD_B }))
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · apply 幂等（同一模块、同一 ctx 调两次）
// ═══════════════════════════════════════════════════════════════════════════
test('1 apply 两次：DOM 监听器 / MutationObserver 不翻倍，安装记录仍是同一个', async () => {
  const env = freshEnv()
  const api = loadModule(env)
  const { ctx, slots } = applyPlugin(api)
  await flush()

  const docMouseover = env.document.listenerCount('mouseover')
  const winScroll = env.window.listenerCount('scroll')
  const observers = env.observers.length
  const install = env.g.window.__MOPS_USER_REVERT_INSTALLED
  assert.equal(docMouseover, 1, '第一次 apply 后 mouseover 监听器恰好 1 个')
  assert.equal(winScroll, 1, '第一次 apply 后 scroll 监听器恰好 1 个')
  assert.equal(observers, 1, '第一次 apply 后恰好 1 个 MutationObserver（注入器；侧栏入口已移交 dsh-session-delete）')
  // 记录对象光「是对象」抓不到「布尔标记」回归：必须点名 token + dispose 两项能力
  // （HMR 判重靠同 token、接管靠旧 dispose），否则 `= true` 的一次性标记也能过。
  assert.deepEqual(Object.keys(install).sort(), ['dispose', 'token'], '安装记录必须恰好是 {token, dispose}（布尔标记无法支撑 HMR 判重/接管）')
  assert.equal(typeof install.dispose, 'function', '安装记录必须带 dispose（HMR 时旧监听器才卸得掉）')

  // 同一 ctx 再 apply 一次（profile 重复 insert / 测试重复调用）
  api.apply(ctx)
  await flush()
  assert.equal(env.document.listenerCount('mouseover'), docMouseover, '重复 apply 不许再挂 mouseover')
  assert.equal(env.window.listenerCount('scroll'), winScroll, '重复 apply 不许再挂 scroll')
  assert.equal(env.observers.length, observers, '重复 apply 不许再建 MutationObserver')
  assert.equal(env.g.window.__MOPS_USER_REVERT_INSTALLED, install, '同一模块重复 apply 必须复用同一个安装记录（不 dispose 重装）')
  // 行为：重复 apply 后注入器仍工作（没被自己 dispose 掉）
  setSession(slots, SID_A)
  const m = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(m.block.getAttribute('data-mops-seq'), '5', '重复 apply 后按钮仍应拿到 seq')
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · HMR：新模块必须接管旧监听器（布尔标记会让新模块「假装修好了」）
// ═══════════════════════════════════════════════════════════════════════════
test('2 HMR 换模块：旧监听器被卸掉，新模块按新会话打标（布尔标记下必红）', async () => {
  const env = freshEnv()
  const mod1 = loadModule(env)
  const first = applyPlugin(mod1)
  setSession(first.slots, SID_A)
  const m1 = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(m1.block.getAttribute('data-mops-seq'), '5', '第一模块：会话 A 的消息 A 打标 5')
  assert.equal(env.document.listenerCount('mouseover'), 1)

  // HMR：bundle 重新求值 + 宿主对新的 ctx 再 apply 一次（旧 fiber 已被 dispose）
  const mod2 = loadModule(env)
  const second = applyPlugin(mod2)
  setSession(second.slots, SID_B)
  // 宿主重建 transcript：旧块消失，新块出现
  env.body.removeChild(m1.block)
  const m2 = buildMessage(env, { kind: 'user', key: '13:input-messageC' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()

  assert.equal(env.document.listenerCount('mouseover'), 1, 'HMR 后 mouseover 监听器仍只许 1 个（旧的必须被 dispose）')
  assert.equal(env.window.listenerCount('scroll'), 1, 'HMR 后 scroll 监听器仍只许 1 个')
  const injectorMOs = env.observers.filter(o => o.options && o.options.attributes)
  assert.equal(injectorMOs.length, 2, '两个模块各建过 1 个注入器观察器')
  assert.equal(injectorMOs[0].disconnected, true, '旧模块的观察器必须被 disconnect')
  assert.equal(injectorMOs[1].disconnected, false, '新模块的观察器必须是活的')
  assert.equal(
    m2.block.getAttribute('data-mops-seq'),
    '12',
    'HMR 后必须用**新模块**的 __currentSessionId（B）打标；旧闭包会拿 A 的 idx → 打不上（unmatched）',
  )
  const btn = m2.block.querySelector('.mopsUserRevert')
  assert.ok(btn && btn.disabled === false, 'HMR 后新会话的按钮必须可用')
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · 锚点：steering / question-reply / turn-tail
// ═══════════════════════════════════════════════════════════════════════════
test('3 steering 用户消息：锚到带 node-key 的 flowItem，按钮拿到 seq 且可用', async () => {
  const env = freshEnv()
  const api = loadModule(env)
  const { slots } = applyPlugin(api)
  setSession(slots, SID_A)
  // 宿主把「运行中插话」渲染成 data-chat-flow-kind="steering"（与 user 同组排版）
  const m = buildMessage(env, { kind: 'steering', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()

  const btn = m.block.querySelector('.mopsUserRevert')
  assert.ok(btn, 'steering 消息也必须注入回滚按钮（它是用户发的消息）')
  assert.equal(m.block.getAttribute('data-mops-seq'), '5', '打标必须落在 flowItem（带 node-key 的那层）')
  assert.equal(btn.disabled, false, '按钮必须可用（旧实现锚到无 node-key 的 userRow → 恒 disabled）')
  assert.equal(btn.hasAttribute('data-mops-unmatched'), false)
  assert.equal(m.row.getAttribute('data-mops-seq'), null, '中间的 userRow 不该被打标')
})

test('3b question-reply / turn-tail 的动作行不注入用户动作（不留死按钮）', async () => {
  const env = freshEnv()
  const api = loadModule(env)
  const { slots } = applyPlugin(api)
  setSession(slots, SID_A)
  const qr = buildMessage(env, { kind: 'question-reply', key: '13:input-messageQ' })
  const tail = buildMessage(env, { kind: 'turn-tail', key: '18:turn-tail1', rowClass: 'TS9iAW_root', actionsClass: 'xzv4MW_actions' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(qr.block.querySelector('.mopsUserRevert'), null, 'question-reply（sourceKind=user-question-reply）不是「我发的消息」')
  assert.equal(tail.block.querySelector('.mopsUserRevert'), null, 'turn-tail 是回合页脚，不是用户消息（0.9.0 事故形态）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · MO 自触发（issue #7 的第二层原因）
// ═══════════════════════════════════════════════════════════════════════════
test('4 插件自己的写入不命中 MO_SEL / attributeFilter：注入期 0 次自触发扫描', async () => {
  const env = freshEnv()
  const api = loadModule(env)
  const { slots } = applyPlugin(api)
  setSession(slots, SID_A)
  const m = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  // 从**空 DOM 开始**记录插件注入期的全部写入（按钮 / 自建行 / 属性）
  mutationLog = []
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  env.document.dispatchEvent({ type: 'mouseover', target: m.copy, preventDefault() {}, stopPropagation() {} })
  await flush()
  // 反复悬停 + 滚动（按钮已存在 → 插件只写属性，不新增节点）
  for (let i = 0; i < 20; i += 1) {
    env.document.dispatchEvent({ type: 'mouseover', target: m.copy, preventDefault() {}, stopPropagation() {} })
  }
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  const selfMutations = mutationLog
  const counter = countScans(env)
  // 从源码里取真实的 MO_SEL（消费 HOST_CLS.actions 拼出来的那份），不手抄。
  const HOST_CLS = new Function(blockAt(src, 'const HOST_CLS = ') + '; return HOST_CLS')()
  const moAt = src.indexOf('var MO_SEL =')
  const moEnd = src.indexOf('var scanPendingSince', moAt)
  const MO_SEL = new Function('HOST_CLS', src.slice(moAt, moEnd) + '; return MO_SEL')(HOST_CLS)
  counter.reset()
  // 确定性推进 200ms trailing 防抖（不 sleep 墙钟）：插件自触发若有排程，flush 会真的跑出 scan。
  const scanTimers = captureTimers()
  const delivery = deliverMutations(env)
  await scanTimers.flush()
  scanTimers.restore()
  counter.restore()

  // 插件确实写了属性（否则「不自触发」是空断言）
  const wroteFirst = selfMutations.some(r => r.kind === 'attr' && r.name === 'data-mops-first')
  const wroteSeq = selfMutations.some(r => r.kind === 'attr' && r.name === 'data-mops-seq')
  assert.ok(wroteFirst || wroteSeq, '悬停期插件必须写过自己的属性（data-mops-first / data-mops-seq）')
  // attributeFilter 只认 data-chat-node-key —— 插件写的属性一个都不在过滤面里
  const injectorMO = env.observers.find(o => o.options && o.options.attributes)
  assert.deepEqual(injectorMO.options.attributeFilter, ['data-chat-node-key'], 'attributeFilter 必须只盯宿主写的 data-chat-node-key')
  const injectorHits = delivery.perObserver.filter(x => x.mo === injectorMO)
  // childList 记录会被 MO 投递给注入器（attributeFilter 只过滤属性）—— 关键在于
  // 注入器的**回调判据**是否会因此 scheduleScan。这里按生产代码的逻辑复算一遍：
  //   attributes → target.matches(MO_SEL)；childList → added.matches(MO_SEL) ||
  //   added.querySelector(MO_SEL)。插件自己插入的节点/写的属性一个都不该命中。
  for (const hit of injectorHits) {
    for (const rec of hit.records) {
      if (rec.type === 'attributes') {
        assert.equal(matches(rec.target, MO_SEL), false, '插件写的属性目标不得命中 MO_SEL：' + rec.attributeName)
        continue
      }
      for (const n of rec.addedNodes || []) {
        const hitSelf = matches(n, MO_SEL)
        const hitInside = typeof n.querySelector === 'function' ? !!n.querySelector(MO_SEL) : false
        assert.equal(hitSelf || hitInside, false, '插件插入的节点不得命中 MO_SEL（否则自触发成环）')
      }
    }
  }
  assert.equal(counter.count, 0, '自写入触发的 scan 次数必须为 0（10 秒窗口同样为 0）')
  // 自建行 / 按钮的类名不命中 MO_SEL（子串判据的边界）
  const row = makeEl('div')
  row.className = 'mopsUserActionsRow'
  const btn = makeEl('button')
  btn.className = 'mopsUserRevert'
  assert.equal(matches(row, MO_SEL), false, '自建行 mopsUserActionsRow 不得命中 MO_SEL')
  assert.equal(matches(btn, MO_SEL), false, '插件按钮不得命中 MO_SEL')
})

test('4b 对照：宿主新增节点确实会被 MO 投递并触发 1 次扫描（断言非空转）', async () => {
  const env = freshEnv()
  const api = loadModule(env)
  const { slots } = applyPlugin(api)
  setSession(slots, SID_A)
  buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()

  const counter = countScans(env)
  mutationLog = []
  // 宿主新增一条用户消息（真实外部变更）
  buildMessage(env, { kind: 'user', key: '13:input-messageB' })
  const scanTimers = captureTimers()
  try {
    const delivery = deliverMutations(env)
    assert.ok(delivery.delivered >= 1, '宿主新增的 user flowItem 必须被 MO 投递')
    await scanTimers.flush()
  } finally {
    scanTimers.restore()
    counter.restore()
  }
  assert.equal(counter.count, 1, '一次宿主变更必须恰好触发 1 次扫描（200ms trailing 防抖合并）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · mountInlineEdit：hash 漂移时不被 `_group_actions` 子串带偏
// ═══════════════════════════════════════════════════════════════════════════
test('5 行内编辑挂载点：hash 漂移 + 干扰类名时仍插在宿主动作行之前', async () => {
  const env = freshEnv()
  const api = loadModule(env)
  const { slots } = applyPlugin(api)
  setSession(slots, SID_A)
  // 动作行 hash 漂移（0.2.2-rc.5 Desktop 形态），且 row 里先有一个含 `_actions` 子串的干扰元素
  const m = buildMessage(env, { kind: 'user', key: '13:input-messageA', actionsClass: '1KfHza_actions' })
  const noise = makeEl('div')
  noise.className = '_group_actions'
  m.row.insertBefore(noise, m.actions)
  const btn = makeEl('button')
  btn.className = 'mopsUserEdit'
  m.actions.appendChild(btn)

  api.__test.openInlineEdit(btn, m.block, { seq: 5, fullText: '消息 A' }, SID_A)
  const wrap = m.block.querySelector('.mopsIeWrap')
  assert.ok(wrap, '编辑区必须挂进 DOM')
  assert.equal(wrap.parentElement, m.row, '编辑区挂在用户行里')
  const idx = el => m.row.children.indexOf(el)
  assert.equal(idx(wrap), idx(m.actions) - 1, '编辑区必须紧贴宿主动作行之前')
  assert.ok(idx(noise) < idx(wrap), '干扰元素 `_group_actions` 必须留在编辑区之前（裸子串选择器会把它当成宿主动作行）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 6 · 块被复用（node-key 变了）：点击前重新配对，不得把回滚发到旧 seq
// ═══════════════════════════════════════════════════════════════════════════
test('6 块复用（node-key 改指另一条消息）：点击时重配对，POST 的 seq 必须是新消息的', async () => {
  const env = freshEnv()
  const api = loadModule(env)
  const { slots } = applyPlugin(api)
  setSession(slots, SID_A)
  const m = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  const btn = m.block.querySelector('.mopsUserRevert')
  assert.equal(m.block.getAttribute('data-mops-seq'), '5')

  // 模拟宿主把同一个块元素复用给另一条消息（node-key 改写，内容换掉）
  m.block.setAttribute('data-chat-node-key', '13:input-messageB')
  m.block.setAttribute('data-chat-turn', '2')
  // 用户在新内容上点回滚
  btn.dispatch('click')
  await flush()

  const post = env.fetchCalls.find(c => String(c.url).includes('/api/message-ops/revert'))
  assert.ok(post, '点击必须发出 /revert')
  assert.equal(JSON.parse(post.init.body).seq, 9, '必须回滚到新消息的 seq（9），不能沿用旧的 data-mops-seq=5')
})

// ═══════════════════════════════════════════════════════════════════════════
// 7 · focusComposer：composer 不在消息列（data-chat-flow）里
// ═══════════════════════════════════════════════════════════════════════════
test('7 focusComposer：从 data-composer-seat 找编辑器（旧选择器只在消息列里找，恒 0 命中）', () => {
  const document = {
    _doc: true,
    activeElement: null,
    querySelector(sel) {
      if (sel === '[data-composer-seat]') return seat
      if (sel === '[data-conversation-content]') return content
      if (sel === '[data-chat-flow]') return flow
      return null
    },
  }
  const editor = { focus() { document.activeElement = editor } }
  const seat = { querySelector: sel => (sel === '[contenteditable="true"]' ? editor : null) }
  const content = { querySelector: sel => (sel === '[contenteditable="true"]' ? editor : null) }
  // 消息列里没有 contenteditable（旧实现只在这里找）
  const flow = { querySelector: () => null }
  const fn = blockAt(src, 'function focusComposer()')
  assert.ok(fn, '找不到 focusComposer')
  // 0.48.3：composer 查找拆成了 composerEditor()，抽取时两个都要带上。
  const editorFn = blockAt(src, 'function composerEditor()')
  assert.ok(editorFn, '找不到 composerEditor')
  // eslint-disable-next-line no-new-func
  const impl = new Function('document', '__currentSessionId', editorFn + '\n' + fn + '\nreturn focusComposer')(document, 'session-x')
  impl()
  assert.equal(document.activeElement, editor, '焦点必须送回 composer（seat 在消息列之外）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 8 · 恢复副本（replayed）仍是可回滚目标，但行表必须带上副本标记
// ═══════════════════════════════════════════════════════════════════════════
test('8 replayed 副本：行表带 replayed/replayedFrom，且仍是合法回滚目标（结论见报告）', () => {
  const env = freshEnv()
  const api = loadModule(env)
  const rows = api.__test.revertRowsOf({
    messages: [
      { seq: 5, role: 'user', sourceKind: 'user', snippet: '原件', fullText: '原件', visible: false, shadowed: true },
      { seq: 30, role: 'user', sourceKind: 'user', snippet: '副本', fullText: '副本', visible: true, shadowed: false, replayed: true, replayedFrom: 5 },
    ],
  })
  const copy = rows.find(r => r.seq === 30)
  assert.ok(copy, '恢复副本必须出现在可回滚行表里（它在 surface 上、是用户消息）')
  assert.equal(copy.replayed, true, '副本必须可被 UI 识别（replayed）')
  assert.equal(copy.replayedFrom, 5, '副本必须带来源 seq（replayedFrom）')
  assert.equal(api.__test.pickRevertTarget(rows)?.seq, 30, '最后一条可回滚目标是副本（当前语义：允许在副本上回滚）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 9 · 切会话竞态：旧会话的 idx / 导航不得作用到新会话
// ═══════════════════════════════════════════════════════════════════════════
test('9 旧会话的 idx 不得应用到新会话 DOM（ensureAssign 会话闸）', async () => {
  let releaseA = null
  const env = createEnv(async url => {
    const s = String(url)
    if (s.includes('sessionId=aaaa')) await new Promise(r => (releaseA = r))
    const m = /sessionId=([^&]+)/.exec(s)
    const sid = m ? decodeURIComponent(m[1]) : ''
    const body = sid.startsWith('aaaa')
      ? PAYLOAD_A
      : sid.startsWith('bbbb')
        ? PAYLOAD_B
        : { ok: true, running: false, messages: [] }
    return { ok: true, status: 200, json: async () => body }
  })
  const api = loadModule(env)
  const { slots } = applyPlugin(api)
  setSession(slots, SID_A)
  const mA = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' }) // scan → fetch 会话 A（挂起）
  await flush(8)
  assert.equal(typeof releaseA, 'function', '会话 A 的 /messages 必须已在途（夹具自检）')

  // 用户切到会话 B，宿主重建 transcript
  setSession(slots, SID_B)
  env.body.removeChild(mA.block)
  const mC = buildMessage(env, { kind: 'user', key: '13:input-messageC' })
  // 放行 A 的响应：旧实现会把 A 的 idx 应用到 B 的 DOM（C 被打成 unmatched）
  releaseA()
  await flush(10)
  assert.equal(mC.block.hasAttribute('data-mops-unmatched'), false, '旧会话的 idx 不得把新会话的块打成 unmatched')
  assert.equal(mC.block.getAttribute('data-mops-seq'), null, '更不得打上旧会话的 seq')

  // 新会话自己的 scan 正常打标
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(mC.block.getAttribute('data-mops-seq'), '12', '新会话的 scan 必须正常打标')
})

test('10 写完成时已切会话：不得把界面拉回旧会话（afterWrite 会话闸）', async () => {
  let releaseRevert = null
  const env = createEnv(async (url, init) => {
    const s = String(url)
    if (s.includes('/api/message-ops/revert')) await new Promise(r => (releaseRevert = r))
    const m = /sessionId=([^&]+)/.exec(s)
    const sid = m ? decodeURIComponent(m[1]) : ''
    if (s.includes('/api/message-ops/messages')) {
      const body = sid.startsWith('aaaa') ? PAYLOAD_A : sid.startsWith('bbbb') ? PAYLOAD_B : { ok: true, running: false, messages: [] }
      return { ok: true, status: 200, json: async () => body }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  })
  const opened = []
  const api = loadModule(env)
  const { slots } = applyPlugin(api, { uiWorkspace: { openSession: sid => opened.push(sid) } })
  setSession(slots, SID_A)
  const m = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  const btn = m.block.querySelector('.mopsUserRevert')
  assert.ok(btn, '按钮必须已注入')
  btn.dispatch('click')
  await flush(8)
  assert.equal(typeof releaseRevert, 'function', '/revert 必须已在途（夹具自检）')

  // 请求在途时用户切到会话 B
  setSession(slots, SID_B)
  releaseRevert()
  await flush(10)
  assert.deepEqual(opened, [], '写完成时已切走 → 不得 openSession 旧会话（否则把用户拉回去）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 13 · 回滚成功后焦点回到 composer（0.48.3：0.48.2 只修选择器、没接调用点）
// ═══════════════════════════════════════════════════════════════════════════
test('13 行内回滚成功后焦点送回 composer；用户在别处时不抢', async () => {
  const env = freshEnv()
  // 宿主 composer：`[data-composer-seat]` 里放一个 contenteditable
  const seat = makeEl('div')
  seat.setAttribute('data-composer-seat', '')
  const editor = makeEl('div')
  editor.setAttribute('contenteditable', 'true')
  seat.appendChild(editor)
  env.body.appendChild(seat)
  env.document.activeElement = null // 页面无焦点归属（宿主重建视图后的常见状态）

  const api = loadModule(env)
  const { slots } = applyPlugin(api)
  setSession(slots, SID_A)
  const m = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  const btn = m.block.querySelector('.mopsUserRevert')
  assert.ok(btn, '必须有回滚按钮')

  btn.dispatch('click')
  await flush()
  assert.ok(env.fetchCalls.some(c => String(c.url).includes('/api/message-ops/revert')), '必须发出 /revert')
  assert.equal(env.document.activeElement, editor, '回滚成功后焦点必须送回 composer')

  // 反例：用户已经把焦点放在别处（例如面板/菜单）→ 不得抢
  env.document.activeElement = null
  const other = makeEl('button')
  env.body.appendChild(other)
  other.focus()
  const m2 = buildMessage(env, { kind: 'user', key: '13:input-messageB', text: '第二条' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  const btn2 = m2.block.querySelector('.mopsUserRevert')
  btn2.dispatch('click')
  await flush()
  assert.equal(env.document.activeElement, other, '用户在别的元素上持有焦点时不许抢')
})

// ═══════════════════════════════════════════════════════════════════════════
// 0.73.0 · 动作可用性：缺锚点立即增量刷新 + 未配对不再是禁用态
//
// 实机复现：新会话发送一条消息，2s 后 Copy 亮、Revert/Edit 均 disabled=true，
// title「Cannot locate this message seq」；10s 后 hover 才自愈。根因是
// `fetchRows` 把「发送前的全量行表」按 `cached.at >= __surfaceChangeAt` 一直复用
// （普通发送不推进 __surfaceChangeAt），新消息永远 unmatched。
// ═══════════════════════════════════════════════════════════════════════════

/** 可切换「新消息是否已落盘」的消息接口桩（含 since 增量分支）。 */
function availabilityFetch(all, state) {
  return async url => {
    const u = String(url)
    if (!u.includes('/api/message-ops/messages')) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    state.messageCalls.push(u)
    const visible = state.committed ? all : all.filter(m => m.seq <= state.priorMaxSeq)
    const total = visible.length
    const cursor = visible.reduce((a, m) => Math.max(a, m.seq), 0)
    const sinceMatch = /[?&]since=(\d+)/.exec(u)
    if (sinceMatch) {
      const since = Number(sinceMatch[1])
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          running: state.running === true,
          full: false,
          messages: visible.filter(m => m.seq > since),
          total,
          cursor,
        }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        running: state.running === true,
        full: true,
        messages: visible.slice(),
        total,
        cursor,
      }),
    }
  }
}

const AVAIL_ROWS = sessionPayload('aaaaaaaa-1111-4222-8333-444455556666', [
  { seq: 5, id: 'A' },
  { seq: 9, id: 'B' },
]).messages

test('0.73.0 A：新消息缺索引 → 按钮亮态 + 立即 since 增量；补齐后打标可用', async () => {
  const state = { committed: false, priorMaxSeq: 5, running: false, messageCalls: [] }
  const env = createEnv(availabilityFetch(AVAIL_ROWS, state))
  const api = loadModule(env)
  const { slots } = applyPlugin(api)
  setSession(slots, SID_A)

  const ma = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(ma.block.getAttribute('data-mops-seq'), '5', '已落盘消息先打标')
  assert.equal(state.messageCalls.length, 1, '首拉是全量')

  // 用户刚发出的新消息：宿主已渲染块，但落盘快照里还没有它
  const mb = buildMessage(env, { kind: 'user', key: '13:input-messageB' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()

  const btnB = mb.block.querySelector('.mopsUserRevert')
  assert.ok(btnB, '必须注入回滚按钮')
  assert.equal(btnB.disabled, false, '未配对也必须亮态可点（旧实现是 disabled）')
  assert.equal(btnB.hasAttribute('data-mops-unmatched'), true, '诊断标记保留（不参与禁用）')
  assert.ok(state.messageCalls.some(u => /[?&]since=/.test(u)), '缺锚点必须绕过缓存走 since 增量，不等 8s')

  // 落盘完成：下一次 scan 的增量必须把 id B 补进索引
  state.committed = true
  // 缺锚点强制刷新按 500ms 节流（后台扫描）；点击路径另有 force，不受此限。
  await new Promise(r => setTimeout(r, 520))
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(mb.block.getAttribute('data-mops-seq'), '9', '增量补齐后必须打标')
  assert.equal(btnB.disabled, false, '配对后按钮仍然亮')
  assert.equal(btnB.hasAttribute('data-mops-unmatched'), false, '配对后必须清掉 unmatched')

  // 已配对后再扫 / 再 hover：复用缓存，不再打 /messages
  const before = state.messageCalls.length
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(state.messageCalls.length, before, '全部配对后必须复用缓存，零额外请求')

  // 点击路径用刚配到的 seq 发 POST（不再出现「点了报定位不到」）
  btnB.dispatch('click')
  await flush()
  const post = env.fetchCalls.filter(c => String(c.url).includes('/api/message-ops/revert'))
  assert.equal(post.length, 1, '点击必须发出一次 /revert')
  assert.equal(JSON.parse(post[0].init.body).seq, 9, 'POST 的 seq 必须是增量补齐后的 9')
})

test('0.73.0 B：hidden 的回滚遮罩行不触发强制刷新（防请求风暴）', async () => {
  const state = { committed: false, priorMaxSeq: 5, running: false, messageCalls: [] }
  const env = createEnv(availabilityFetch(AVAIL_ROWS, state))
  const api = loadModule(env)
  const { slots } = applyPlugin(api)
  setSession(slots, SID_A)
  const ma = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(state.messageCalls.length, 1)

  // 一条已被 replace 遮蔽的行：没有可写目标，它的 id 缺失不得触发刷新
  const hidden = buildMessage(env, { kind: 'user', key: '13:input-messageC' })
  hidden.block.setAttribute('hidden', 'until-found')
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(state.messageCalls.length, 1, 'hidden 行不参与缺锚点判定，不得新增 /messages 请求')
})

test('0.73.0 C：运行中点击回撤 → 本地提示，零 POST', async () => {
  const state = { committed: true, priorMaxSeq: 5, running: true, messageCalls: [] }
  const env = createEnv(availabilityFetch(AVAIL_ROWS, state))
  const api = loadModule(env)
  const { slots } = applyPlugin(api)
  setSession(slots, SID_A)
  const m = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  const btn = m.block.querySelector('.mopsUserRevert')
  assert.ok(btn)
  assert.equal(btn.disabled, false, '运行中入口不置灰')
  assert.equal(btn.hasAttribute('data-mops-running'), true, '运行中必须有可见提示标记')
  assert.match(btn.title, /运行|running/i, 'title 必须说明运行中')

  btn.dispatch('click')
  await flush()
  assert.equal(
    env.fetchCalls.filter(c => String(c.url).includes('/api/message-ops/revert')).length,
    0,
    '运行中不得发必 409 的 POST（必须先提示停止会话）',
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 0.80.3（P2-8）· 纯卸载释放资源；HMR 旧清理不得误杀新实例
// ═══════════════════════════════════════════════════════════════════════════
test('1b 纯卸载：注入器 dispose 移除监听 / 断开 MO / 取消滚动 rAF / 清空安装标记，重装仍工作', async () => {
  const env = freshEnv()
  const api = loadModule(env)
  const first = applyPlugin(api)
  setSession(first.slots, SID_A)
  const m = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  let cancelled = 0
  let pendingRaf = null
  env.window.requestAnimationFrame = fn => {
    pendingRaf = fn
    return 77
  }
  env.window.cancelAnimationFrame = id => {
    if (id === 77) cancelled += 1
  }
  env.window.dispatchEvent({ type: 'scroll' })
  assert.ok(pendingRaf, 'scroll 应排程一次 rAF')
  assert.equal(env.document.listenerCount('mouseover'), 1)
  assert.equal(env.window.listenerCount('scroll'), 1)
  const mo = env.observers.find(o => o.options && o.options.attributes)
  assert.equal(mo.disconnected, false)

  first.unload()
  assert.equal(cancelled, 1, '卸载必须取消待执行的滚动 rAF')
  assert.equal(env.document.listenerCount('mouseover'), 0, 'document mouseover 监听必须移除')
  assert.equal(env.window.listenerCount('scroll'), 0, 'window scroll 监听必须移除')
  assert.equal(env.window.listenerCount('dsh-message-ops:changed'), 0, 'CHANGED 监听必须移除')
  assert.equal(env.window.listenerCount('dsh-message-ops:session-changed'), 0, 'SESSION 监听必须移除')
  assert.equal(mo.disconnected, true, 'MutationObserver 必须 disconnect')
  assert.equal(env.g.window.__MOPS_USER_REVERT_INSTALLED, undefined, '纯卸载后安装标记必须清空')
  const before = env.fetchCalls.length
  // 即使旧 rAF 回调被外部误调，也不得再 scan / 发请求。
  pendingRaf()
  await flush()
  assert.equal(env.fetchCalls.length, before, '卸载后旧回调不得再触发 scan/请求')

  // 同模块重新启用（无新模块接管）仍可正常安装并注入。
  const again = applyPlugin(api)
  setSession(again.slots, SID_A)
  env.window.requestAnimationFrame = fn => {
    fn()
    return 1
  }
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(env.document.listenerCount('mouseover'), 1)
  assert.ok(env.g.window.__MOPS_USER_REVERT_INSTALLED, '重新启用后安装标记应重建')
  assert.equal(m.block.getAttribute('data-mops-seq'), '5', '重新启用后注入器仍能打标')
  again.unload()
})

test('1c 同模块卸载后重新 apply：/undo /redo 斜杠源必须重新注册，且重复 apply 不重复注册', () => {
  const env = freshEnv()
  const sources = []
  const it = {
    registerSource(source) {
      sources.push(source)
      return () => {
        const at = sources.indexOf(source)
        if (at >= 0) sources.splice(at, 1)
      }
    },
  }
  const api = loadModule(env)
  const first = applyPlugin(api, { inputTriggers: it })
  assert.equal(sources.length, 1, '首次 apply 必须注册 /undo 源')
  first.unload()
  assert.equal(sources.length, 0, '卸载必须释放 /undo 源（ctx.effect disposer）')
  const again = applyPlugin(api, { inputTriggers: it })
  assert.equal(sources.length, 1, '同模块重新启用必须重新注册 /undo 源（不得被脏的 __undoRegistered 永久阻断）')
  again.unload()
  assert.equal(sources.length, 0, '再次卸载也必须释放 /undo 源')
})

test('1d 同模块双 ctx 共享：/undo 源只注册一次，任一 ctx 卸载不误杀仍在运行的实例', () => {
  const env = freshEnv()
  const sources = []
  const it = {
    registerSource(source) {
      sources.push(source)
      return () => {
        const at = sources.indexOf(source)
        if (at >= 0) sources.splice(at, 1)
      }
    },
  }
  const api = loadModule(env)
  const first = applyPlugin(api, { inputTriggers: it })
  const second = applyPlugin(api, { inputTriggers: it })
  assert.equal(sources.length, 1, '双 ctx 共享同一 inputTriggers 只注册一次 /undo 源')
  first.unload()
  assert.equal(sources.length, 1, '一个 ctx 卸载不得释放仍被第二个 ctx 使用的 /undo 源')
  second.unload()
  assert.equal(sources.length, 0, '最后一个 ctx 卸载才释放 /undo 源')
})

test('2c HMR / 纯卸载：旧 DOM 注入按钮不得沿用旧闭包；卸载摘除自建按钮与残留编辑器', async () => {
  const env = freshEnv()
  const mod1 = loadModule(env)
  const first = applyPlugin(mod1)
  setSession(first.slots, SID_A)
  const m = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  const oldBtn = m.block.querySelector('.mopsUserRevert')
  const oldEdit = m.block.querySelector('.mopsUserEdit')
  assert.ok(oldBtn && oldEdit, 'mod1 已注入回撤/编辑按钮')

  // HMR：新模块接管，宿主保留同一 DOM 块（未重建 transcript）
  const mod2 = loadModule(env)
  const second = applyPlugin(mod2)
  setSession(second.slots, SID_B)
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  const newBtn = m.block.querySelector('.mopsUserRevert')
  const newEdit = m.block.querySelector('.mopsUserEdit')
  assert.ok(newBtn && newEdit, '新模块扫描后必须仍有按钮')
  assert.notEqual(newBtn, oldBtn, '旧按钮点击闭包属于旧模块，必须移除并由新模块重建')
  assert.notEqual(newEdit, oldEdit, '旧编辑按钮点击闭包属于旧模块，必须移除并由新模块重建')
  assert.equal(oldBtn.isConnected, false, '旧按钮必须从 DOM 摘除')
  assert.equal(oldEdit.isConnected, false, '旧编辑按钮必须从 DOM 摘除')
  assert.equal(m.block.querySelectorAll('.mopsUserRevert').length, 1, '不得出现双回撤按钮')
  assert.equal(m.block.querySelectorAll('.mopsUserEdit').length, 1, '不得出现双编辑按钮')

  // 纯卸载：插件自建按钮、残留 pending 撤回按钮与就地编辑区都必须摘除
  const staleIe = makeEl('div')
  staleIe.className = 'mopsIeWrap'
  env.body.appendChild(staleIe)
  const stalePending = makeEl('button')
  stalePending.className = 'mopsPendingWithdraw'
  env.body.appendChild(stalePending)
  second.unload()
  assert.equal(m.block.querySelector('.mopsUserRevert'), null, '卸载后自建回撤按钮必须摘除')
  assert.equal(m.block.querySelector('.mopsUserEdit'), null, '卸载后自建编辑按钮必须摘除')
  assert.equal(staleIe.isConnected, false, '卸载后残留的就地编辑区必须摘除')
  assert.equal(stalePending.isConnected, false, '卸载后残留的 pending 撤回按钮必须摘除')

  // 重新启用同模块仍能正常注入（无脏状态）
  const again = applyPlugin(mod2)
  setSession(again.slots, SID_B)
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.ok(m.block.querySelector('.mopsUserRevert'), '重新启用后回撤按钮应重新注入')
  assert.ok(m.block.querySelector('.mopsUserEdit'), '重新启用后编辑按钮应重新注入')
  again.unload()
})

test('2b HMR：旧模块 ctx 清理晚于新模块接管时，不得 dispose 新注入器/清掉新标记', async () => {
  const env = freshEnv()
  const mod1 = loadModule(env)
  const first = applyPlugin(mod1)
  setSession(first.slots, SID_A)
  const m1 = buildMessage(env, { kind: 'user', key: '13:input-messageA' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(m1.block.getAttribute('data-mops-seq'), '5')

  const mod2 = loadModule(env)
  const second = applyPlugin(mod2)
  setSession(second.slots, SID_B)
  env.body.removeChild(m1.block)
  const m2 = buildMessage(env, { kind: 'user', key: '13:input-messageC' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(m2.block.getAttribute('data-mops-seq'), '12')
  const install2 = env.g.window.__MOPS_USER_REVERT_INSTALLED
  assert.ok(install2, '新模块已接管安装标记')

  // 宿主随后才回收旧 fiber：旧 cleanup 绝不能杀掉新模块的注入器。
  first.unload()
  await flush()
  assert.equal(env.g.window.__MOPS_USER_REVERT_INSTALLED, install2, '旧清理不得删除/替换新安装标记')
  assert.equal(env.document.listenerCount('mouseover'), 1, '新模块 mouseover 保持')
  assert.equal(env.window.listenerCount('scroll'), 1, '新模块 scroll 保持')
  const injectorMOs = env.observers.filter(o => o.options && o.options.attributes)
  assert.equal(injectorMOs[1].disconnected, false, '新模块观察器保持连接')

  env.body.removeChild(m2.block)
  const m3 = buildMessage(env, { kind: 'user', key: '13:input-messageC' })
  env.window.dispatchEvent({ type: 'scroll' })
  await flush()
  assert.equal(m3.block.getAttribute('data-mops-seq'), '12', '旧清理后新注入器仍能工作')
  second.unload()
})

test('0.80.3 小项：data-mops-seq 缺失不得被当成 0（不得回滚 seq=0）；actions 兜底走可信判据', () => {
  // 行为回归通过源码契约 + 真执行均可；这里锁住关键判据（完整 DOM 行为由注入器
  // 真执行用例覆盖）：
  assert.match(src, /var seqOfBlock = block =>/, '必须集中解析 data-mops-seq')
  assert.match(src, /Number\.isSafeInteger\(seq\) \? seq : null/, '缺失/非法必须返回 null 而不是 Number(null)=0')
  assert.doesNotMatch(src, /const seq = Number\(block\.getAttribute\('data-mops-seq'\)\)/, '不得再把缺失属性直接 Number()')
  assert.match(src, /if \(isCredibleActionsRow\(el, block\)\)/, 'ensureActionsHost 兜底必须检查 data-clock 可信判据')
})
