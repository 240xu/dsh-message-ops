/**
 * 客户端测试用的极小 DOM（只实现生产代码真正用到的那一小撮 API）。
 *
 * 用途：给 `src/client.js` 的**真执行**测试提供可查询、可事件派发的节点树
 * （就地编辑按 `[class*=userRow]` / `[class*=actions]` / `data-mops-seq` 找挂载点）。
 *
 * 约定：
 *   · 选择器只支持生产代码实际用到的四种形态：`tag`、`.class`、`#id`、
 *     `[attr="value"]`、`[class*="substr"]`、`[attr^="prefix"]`；
 *   · `isConnected` 以带 `_doc` 标记的 document 为根（与浏览器语义一致）；
 *   · 不实现布局：`getBoundingClientRect` 恒为 0 —— 就地编辑不需要坐标，
 *     需要坐标的旧浮层已被删除（这本身就是回归面）。
 */

let docRef = null

/** 极小的元素。 */
export class El {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase()
    // 生产代码用 `nodeType !== 1` 过滤非元素节点（MutationObserver 回调里），
    // 假 DOM 必须给出同样的取值，否则侧栏注入的调度分支永远走不到。
    this.nodeType = 1
    this.children = []
    this.attributes = {}
    this.style = {}
    this.className = ''
    this.id = ''
    this.textContent = ''
    this.value = ''
    this.rows = 0
    this.disabled = false
    this.hidden = false
    this.parentElement = null
    this._parent = null
    this._listeners = {}
  }

  /**
   * 0.62.0：极小的 `innerHTML` 支持 —— 只按**顶层标签**建子元素（不解析嵌套/
   * 不解析文本），足够覆盖「图标标记 + 文案 span」这类注入项。生产代码用
   * innerHTML 只为把 SVG 塞进菜单项；这里要的是 `querySelector('span')` 能命中。
   */
  set innerHTML(html) {
    this._html = String(html == null ? '' : html)
    this.children = []
    const tags = [...this._html.matchAll(/<([a-zA-Z][\w-]*)([^>]*)>/g)].map(m => m[1])
    for (const tag of tags) {
      if (['path', 'defs', 'linearGradient', 'stop'].includes(tag)) continue
      const child = new El(tag)
      child.parentElement = this
      child._parent = this
      this.children.push(child)
    }
  }

  get innerHTML() {
    return this._html || ''
  }

  appendChild(child) {
    child.parentElement = this
    child._parent = this
    this.children.push(child)
    return child
  }

  insertBefore(child, ref) {
    const at = ref === undefined || ref === null ? -1 : this.children.indexOf(ref)
    child.parentElement = this
    child._parent = this
    if (at < 0) this.children.push(child)
    else this.children.splice(at, 0, child)
    return child
  }

  removeChild(child) {
    this.children = this.children.filter(x => x !== child)
    child.parentElement = null
    child._parent = null
    return child
  }

  remove() {
    if (this._parent) this._parent.removeChild(this)
  }

  get isConnected() {
    let node = this
    while (node) {
      if (node._doc === true) return true
      node = node._parent
    }
    return false
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value)
    if (name === 'id') this.id = String(value)
    if (name === 'class') this.className = String(value)
  }

  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null
  }

  hasAttribute(name) {
    return Object.hasOwn(this.attributes, name)
  }

  removeAttribute(name) {
    delete this.attributes[name]
  }

  addEventListener(type, fn) {
    ;(this._listeners[type] ||= []).push(fn)
  }

  removeEventListener(type, fn) {
    this._listeners[type] = (this._listeners[type] || []).filter(x => x !== fn)
  }

  /** 测试用：派发一个 DOM 风格事件（带 preventDefault / stopPropagation）。 */
  dispatch(type, patch) {
    let prevented = false
    const event = Object.assign(
      {
        type,
        target: this,
        preventDefault() {
          prevented = true
        },
        stopPropagation() {},
      },
      patch || {},
    )
    for (const fn of this._listeners[type] || []) fn(event)
    // 冒泡：生产代码只在 textarea 上监听，冒泡到父级不会重复触发
    if (this._parent) this._parent.dispatchBubble(type, event)
    return { prevented }
  }

  dispatchBubble(type, event) {
    for (const fn of this._listeners[type] || []) fn(event)
    if (this._parent) this._parent.dispatchBubble(type, event)
  }

  focus() {
    if (docRef) docRef.activeElement = this
  }

  setSelectionRange() {}

  getBoundingClientRect() {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }
  }

  get classList() {
    const self = this
    const list = () => String(self.className || '').split(/\s+/).filter(Boolean)
    return {
      contains: name => list().includes(name),
      add(...names) {
        self.className = Array.from(new Set([...list(), ...names])).join(' ')
      },
      remove(...names) {
        self.className = list().filter(x => !names.includes(x)).join(' ')
      },
    }
  }

  /** 与浏览器同名 API：生产代码的 MutationObserver 过滤用 `n.matches('[role=menu]')`。 */
  matches(selector) {
    return matches(this, selector)
  }

  querySelectorAll(selector) {
    const out = []
    const walk = node => {
      for (const child of node.children) {
        if (matches(child, selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null
  }

  /** 与浏览器同名 API：焦点陷阱用 `box.contains(activeElement)` 判断焦点归属。 */
  contains(node) {
    let cur = node
    while (cur) {
      if (cur === this) return true
      cur = cur._parent
    }
    return false
  }

  closest(selector) {
    let node = this
    while (node) {
      if (matches(node, selector)) return node
      node = node._parent
    }
    return null
  }
}

/** 选择器匹配（只覆盖生产代码用到的形态）。 */
function matches(el, selector) {
  const raw = String(selector || '').trim()
  if (raw === '') return false
  // 0.80.6：生产代码的 userAnchors / removeUserActions / MO_SEL 使用逗号选择器列表，
  // 假 DOM 也要按浏览器语义「任一分段命中即命中」，否则 fallback 路径在测试里恒 0 命中。
  if (raw.includes(',')) {
    return raw
      .split(',')
      .some(part => matches(el, part.trim()))
  }
  const sel = raw
  let m = sel.match(/^\[class\*="([^"]*)"\]$/)
  if (m) return String(el.className || '').includes(m[1])
  m = sel.match(/^\[([\w-]+)="([^"]*)"\]$/)
  if (m) {
    const key = m[1]
    if (key === 'class') return String(el.className || '') === m[2]
    if (Object.hasOwn(el.attributes, key)) return el.attributes[key] === m[2]
    return String(el[key] ?? '') === m[2]
  }
  m = sel.match(/^\[([\w-]+)\^="([^"]*)"\]$/)
  if (m) return String(el.getAttribute(m[1]) || '').startsWith(m[2])
  // 0.62.0：补上**无引号**的属性选择器与属性存在性选择器。生产代码用的就是
  // `[role=menu]` / `[class*=sessionRow]` / `[data-dsh-message-ops-delete]` 这种写法，
  // 旧实现只认带引号的形式 → 侧栏注入分支在测试里永远是「找不到菜单/会话行」。
  m = sel.match(/^\[([\w-]+)=([^\]"']*)\]$/)
  if (m) {
    const key = m[1]
    if (key === 'class') return String(el.className || '') === m[2]
    if (Object.hasOwn(el.attributes, key)) return el.attributes[key] === m[2]
    return String(el[key] ?? '') === m[2]
  }
  m = sel.match(/^\[([\w-]+)\*=([^\]"']*)\]$/)
  if (m) return String(el.className || el.getAttribute(m[1]) || '').includes(m[2])
  m = sel.match(/^\[([\w-]+)\^=([^\]"']*)\]$/)
  if (m) return String(el.getAttribute(m[1]) || '').startsWith(m[2])
  m = sel.match(/^\[([\w-]+)\]$/)
  if (m) return Object.hasOwn(el.attributes, m[1])
  if (sel.startsWith('.')) return String(el.className || '').split(/\s+/).includes(sel.slice(1))
  if (sel.startsWith('#')) return el.id === sel.slice(1)
  return el.tagName === sel.toUpperCase()
}

/** 建一棵挂到 document.body 的测试树，并把 window/document 临时装到 globalThis。 */
export function installDom() {
  const document = {
    _doc: true,
    body: new El('body'),
    head: new El('head'),
    activeElement: null,
    createElement: tag => new El(tag),
    createTextNode: text => ({ textContent: String(text) }),
    getElementById(id) {
      const all = this.body.querySelectorAll('#' + id).concat(this.head.querySelectorAll('#' + id))
      return all[0] || null
    },
    querySelector: sel => document.body.querySelector(sel),
    querySelectorAll: sel => document.body.querySelectorAll(sel),
    _listeners: new Map(),
    addEventListener(type, fn) {
      const set = this._listeners.get(type) || new Set()
      set.add(fn)
      this._listeners.set(type, set)
    },
    removeEventListener(type, fn) {
      const set = this._listeners.get(type)
      if (set) set.delete(fn)
    },
    /**
     * 测试用：把一批 mutation 记录投递给已连接的观察器（真实浏览器由引擎投递，
     * 假 DOM 没有引擎，只能由测试在完成 DOM 变更后显式触发）。
     */
    _flushMutations(records) {
      for (const obs of this._mutationObservers || []) {
        if (!obs.connected) continue
        try {
          obs._cb(records, obs)
        } catch {
          /* 观察器回调抛错不应打断测试的其它断言 */
        }
      }
    },
    /** 测试用：派发 document 级事件（生产代码的焦点陷阱/Esc 监听走这里）。 */
    _dispatch(type, patch) {
      let prevented = false
      const event = Object.assign(
        {
          type,
          target: this.activeElement,
          preventDefault() {
            prevented = true
          },
          stopPropagation() {},
        },
        patch || {},
      )
      for (const fn of this._listeners.get(type) || []) fn(event)
      return { prevented }
    },
  }
  document.body._doc = true
  document.head._doc = true
  docRef = document

  const g = {
    window: {
      _listeners: new Map(),
      addEventListener(type, fn) {
        const set = this._listeners.get(type) || new Set()
        set.add(fn)
        this._listeners.set(type, set)
      },
      removeEventListener(type, fn) {
        const set = this._listeners.get(type)
        if (set) set.delete(fn)
      },
      dispatchEvent(event) {
        for (const fn of this._listeners.get(event && event.type) || []) fn(event)
        return true
      },
      innerWidth: 1200,
      innerHeight: 900,
      __ModuleLoader__: null,
      requestAnimationFrame: fn => setTimeout(fn, 0),
    },
    document,
    localStorage: {
      _m: new Map(),
      getItem(key) {
        return this._m.has(key) ? this._m.get(key) : null
      },
      setItem(key, value) {
        this._m.set(key, String(value))
      },
      removeItem(key) {
        this._m.delete(key)
      },
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    MutationObserver: class {
      constructor(cb) {
        this._cb = cb
        this._target = null
        this.options = null
        this.connected = false
        ;(document._mutationObservers ||= new Set()).add(this)
      }
      observe(target, options) {
        this._target = target
        this.options = options || null
        this.connected = true
      }
      disconnect() {
        this.connected = false
      }
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    CustomEvent: class {
      constructor(type, options) {
        this.type = type
        this.detail = options && options.detail
      }
    },
  }
  const saved = {}
  for (const key of Object.keys(g)) {
    saved[key] = globalThis[key]
    globalThis[key] = g[key]
  }
  const restore = () => {
    for (const key of Object.keys(g)) {
      if (saved[key] === undefined) delete globalThis[key]
      else globalThis[key] = saved[key]
    }
    docRef = null
  }
  return { g, document, restore }
}

/** 同步作用域内安装 DOM 桩（结束后恢复全局）。 */
export function withDom(run) {
  const dom = installDom()
  try {
    return run(dom.g)
  } finally {
    dom.restore()
  }
}

/**
 * 加载 `src/client.js` 并取出工厂返回的 `__test` 面。
 * @param g - withDom 提供的全局桩
 * @param source - client.js 源码
 * @param extra - 额外 require 命中（测试替身）
 */
export function loadPlugin(g, source, extra) {
  let api = null
  const hits = []
  g.window.__ModuleLoader__ = {
    load({ factory }) {
      api = factory(id => {
        hits.push(id)
        if (id === 'react') {
          return {
            useState: value => [typeof value === 'function' ? value() : value, () => {}],
            useEffect() {},
            useLayoutEffect() {},
            useRef: value => ({ current: value }),
            useCallback: fn => fn,
            useMemo: fn => fn(),
            createElement: () => null,
            Fragment: {},
          }
        }
        if (extra && Object.hasOwn(extra, id)) return extra[id]
        return {}
      })
    },
  }
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'localStorage', 'fetch', 'MutationObserver', 'ResizeObserver', 'CustomEvent', source)(
    g.window,
    g.document,
    g.localStorage,
    g.fetch,
    g.MutationObserver,
    g.ResizeObserver,
    g.CustomEvent,
  )
  if (api === null) throw new Error('插件工厂未执行（window.__ModuleLoader__.load 未被调用）')
  api.__requiredIds = hits
  return api
}

/**
 * 造一个「用户消息块」：block > userRow > (userStack, actions)。
 * @param seq - 消息 seq（写进 data-mops-seq）
 * @param fullTextSource - 不参与：块本身只承载结构
 */
export function userBlock(seq) {
  const block = new El('div')
  block.setAttribute('data-chat-flow-kind', 'user')
  block.setAttribute('data-mops-seq', String(seq))
  block.setAttribute('data-chat-node-key', '13:input-message' + seq)
  const row = new El('div')
  row.className = 'Sixlwa_userRow'
  const stack = new El('div')
  stack.className = 'Sixlwa_userStack'
  const bubble = new El('div')
  bubble.className = '_bubble_x_1'
  stack.appendChild(bubble)
  const actions = new El('div')
  actions.className = 'xzv4MW_actions'
  row.appendChild(stack)
  row.appendChild(actions)
  block.appendChild(row)
  return { block, row, stack, bubble, actions }
}
