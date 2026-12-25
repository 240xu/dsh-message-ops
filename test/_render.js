/**
 * 客户端组件执行测试面（0.37.0）：极小 React hooks 运行时 + 槽捕获。
 *
 * 目标：让 `src/client/*` 的组件**真正执行**（render / effect / setState /
 * 事件回调），而不是只锁源码文本。覆盖范围有意克制：
 *   · 只有一个根组件实例；根组件的 hooks 跨渲染保持；
 *   · 嵌套函数组件每次渲染重建（图标类无 hooks，够用）；
 *   · 不提交 DOM：断言遍历 vnode 树（props/children/文本）；
 *   · effect 在每次渲染后同步执行，setState 触发重渲染（最多 50 轮）。
 *
 * 用法：
 *   const h = mountClient(src, { fetch: async url => ... })
 *   h.mount(h.component('message-ops-revert-dock'), { sessionId })
 *   await h.settle()
 *   h.click(h.find(n => n.type === 'button' && h.textOf(n).includes('恢复')))
 */
import { installDom } from './_dom.js'

function makeRuntime() {
  let current = null
  let roots = []
  let pendingEffects = []

  const sameDeps = (a, b) => {
    if (!a || !b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
    return true
  }

  function hookSlot(init) {
    const fiber = current
    const index = fiber.index++
    if (!(index in fiber.hooks)) fiber.hooks[index] = init()
    return fiber.hooks[index]
  }

  function useState(initial) {
    const cell = hookSlot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    const fiber = current
    const set = next => {
      const value = typeof next === 'function' ? next(cell.value) : next
      if (Object.is(value, cell.value)) return
      cell.value = value
      fiber.dirty = true

    }
    return [cell.value, set]
  }

  function useRef(initial) {
    return hookSlot(() => ({ current: initial }))
  }

  function useEffect(fn, deps) {
    const cell = hookSlot(() => ({ deps: undefined, cleanup: null }))
    if (cell.deps === undefined || !sameDeps(cell.deps, deps)) {
      cell.deps = deps
      pendingEffects.push({ cell, fn })
    }
  }

  function useCallback(fn, deps) {
    const cell = hookSlot(() => ({ fn, deps, fresh: true }))
    // React 语义：deps 逐项比较，不是数组引用比较（每次渲染都是新数组）。
    if (cell.fresh || !sameDeps(cell.deps, deps)) {
      cell.fn = fn
      cell.deps = deps
      cell.fresh = false
    }
    return cell.fn
  }

  function useMemo(fn, deps) {
    const cell = hookSlot(() => ({ value: undefined, deps, fresh: true }))
    if (cell.fresh || !sameDeps(cell.deps, deps)) {
      cell.value = fn()
      cell.deps = deps
      cell.fresh = false
    }
    return cell.value
  }

  const React = {
    useState,
    useEffect,
    useLayoutEffect: useEffect,
    useRef,
    useCallback,
    useMemo,
    Fragment: 'mops-fragment',
    createElement(type, props, ...children) {
      const merged = { ...(props || {}) }
      if (children.length === 1) merged.children = children[0]
      else if (children.length > 1) merged.children = children
      return { type, props: merged }
    },
  }

  const runEffects = () => {
    const list = pendingEffects
    pendingEffects = []
    for (const { cell, fn } of list) {
      try {
        if (typeof cell.cleanup === 'function') cell.cleanup()
      } catch {
        /* 旧 cleanup 失败不阻止新 effect */
      }
      const out = fn()
      cell.cleanup = typeof out === 'function' ? out : null
    }
  }

  function expand(vnode) {
    if (vnode === null || vnode === undefined || vnode === false || vnode === true) return null
    if (typeof vnode === 'string' || typeof vnode === 'number') return { type: '#text', props: {}, text: String(vnode) }
    if (Array.isArray(vnode)) return vnode.map(expand).filter(Boolean)
    if (typeof vnode.type === 'function') {
      const parent = current
      const fiber = { hooks: [], index: 0, dirty: parent ? parent.dirty : false }
      current = fiber
      let out
      try {
        out = vnode.type(vnode.props || {})
      } finally {
        current = parent
      }
      return expand(out)
    }
    const kids = expand(vnode.props && vnode.props.children)
    return { type: vnode.type, props: vnode.props || {}, children: Array.isArray(kids) ? kids : kids ? [kids] : [] }
  }

  function renderOnce() {
    pendingEffects = []
    for (const root of roots) {
      root.dirty = false
      current = root
      root.index = 0
      let out
      try {
        out = root.component(root.props || {})
      } finally {
        current = null
      }
      root.tree = expand(out)
    }
    runEffects()
  }

  function flush() {
    let guard = 0
    do {
      renderOnce()
    } while (roots.some(root => root.dirty) && ++guard < 50)
  }

  return {
    React,
    mount(component, props) {
      roots = [{ component, props, hooks: [], index: 0, dirty: false, tree: null }]
      flush()
    },
    mountMany(entries) {
      roots = entries.map(([component, props]) => ({ component, props, hooks: [], index: 0, dirty: false, tree: null }))
      flush()
    },
    unmount() {
      for (const root of roots) {
        for (const cell of root.hooks) {
          if (cell && typeof cell.cleanup === 'function') {
            try {
              cell.cleanup()
            } catch {
              /* cleanup 失败不阻止其它根卸载 */
            }
          }
        }
      }
      roots = []
    },
    flush,
    get tree() {
      return roots[0] ? roots[0].tree : null
    },
    get trees() {
      return roots.map(root => root.tree)
    },
    get hooks() {
      return roots[0] ? roots[0].hooks : []
    },
  }
}

function walk(node, visit) {
  if (!node) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  visit(node)
  if (node.children) for (const child of node.children) walk(child, visit)
}

/**
 * 安装 DOM 桩并加载 client.js，返回可渲染的 harness。
 * @param {string} source client.js 源码
 * @param {{fetch?: Function, services?: object, broadcastChannel?: Function}} [opts]
 *   注入的 fetch 与服务；`broadcastChannel` 是 `window.BroadcastChannel` 构造器桩
 *   （必须在 factory/apply 之前装上：注入器在 apply 期就订阅跨标签页通道）。
 * @returns {object} harness（dispose 必须调用）
 */
export function mountClient(source, opts = {}) {
  const dom = installDom()
  const g = dom.g
  // 0.59.0：提前装 BroadcastChannel 桩 —— `apply()` 期间注入器就会订阅。
  if (typeof opts.broadcastChannel === 'function') g.window.BroadcastChannel = opts.broadcastChannel
  const fetchCalls = []
  const fetchImpl = opts.fetch || (async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }))
  g.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), init })
    return fetchImpl(String(url), init)
  }

  let api = null
  const runtime = makeRuntime()
  g.window.__ModuleLoader__ = {
    load({ factory }) {
      api = factory(id => (id === 'react' ? runtime.React : {}))
    },
  }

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
    source,
  )(g.window, g.document, g.localStorage, g.fetch, g.MutationObserver, g.ResizeObserver, g.CustomEvent, g.navigator)
  if (!api) throw new Error('插件工厂未执行')

  const slots = new Map()
  const slotList = []
  const effectDisposers = []
  const services = opts.services || {}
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
      if (typeof out === 'function') effectDisposers.push(out)
      return out
    },
    slots: {
      inject(_name, fn) {
        fn()
      },
      register(meta, component) {
        const entry = { meta, component }
        slots.set(meta.id || meta.name, entry)
        slotList.push(entry)
        return () => {
          const at = slotList.indexOf(entry)
          if (at >= 0) slotList.splice(at, 1)
          if (slots.get(meta.id || meta.name) === entry) slots.delete(meta.id || meta.name)
        }
      },
    },
  }
  api.apply(ctx)

  const state = { rt: null }
  const h = {
    api,
    g,
    document: dom.document,
    slots,
    fetchCalls,
    component(id) {
      const hit = slots.get(id)
      return hit && hit.component
    },
    componentBySlot(name, id) {
      const hit = slotList.find(entry => entry.meta.name === name && (id === undefined || entry.meta.id === id))
      return hit && hit.component
    },
    mount(component, props) {
      runtime.mount(component, props)
      state.rt = runtime
      return h
    },
    mountMany(components) {
      runtime.mountMany(components)
      state.rt = runtime
      return h
    },
    unmount() {
      runtime.unmount()
    },
    unload() {
      for (const fn of effectDisposers.splice(0).reverse()) {
        try {
          fn()
        } catch {
          /* 单个插件析构失败不影响其余 */
        }
      }
    },
    flush() {
      runtime.flush()
    },
    async settle(rounds = 10) {
      for (let i = 0; i < rounds; i++) {
        runtime.flush()
        await new Promise(r => setTimeout(r, 0))
      }
      runtime.flush()
    },
    tree() {
      return runtime.tree
    },
    trees() {
      return runtime.trees
    },
    hooks() {
      return runtime.hooks.map(cell => cell && cell.value)
    },
    findAll(predicate) {
      const out = []
      for (const tree of runtime.trees) {
        walk(tree, node => {
          if (predicate(node)) out.push(node)
        })
      }
      return out
    },
    textOf(node) {
      // 只收集**可见**文本：`display:none` / `hidden` 子树里的文字不算
      //（0.58.0 起每行有一个 display:none 的 aria-describedby 说明节点：
      //  读屏可以引用它，但它不是可见文本）。
      const collect = (n, hidden) => {
        if (!n) return ''
        if (Array.isArray(n)) return n.map(c => collect(c, hidden)).join('')
        if (typeof n !== 'object') return ''
        const style = n.props && n.props.style
        const isHidden = hidden || (!!style && style.display === 'none') || (n.props && n.props.hidden === true)
        if (n.tagName === '#text' || n.type === '#text') return isHidden ? '' : String(n.text || '')
        let out = ''
        if (n.children) for (const child of n.children) out += collect(child, isHidden)
        return out
      }
      return collect(node, false)
    },
    text() {
      return runtime.trees.map(tree => h.textOf(tree)).join('')
    },
    click(node) {
      if (!node || !node.props || typeof node.props.onClick !== 'function') throw new Error('node has no onClick')
      node.props.onClick({ preventDefault() {}, stopPropagation() {}, target: {}, currentTarget: {} })
      runtime.flush()
    },
    /** 输入/选择控件的变更（radio/checkbox/select 没有 onClick，用的是 onChange）。 */
    change(node, value) {
      if (!node || !node.props) throw new Error('node has no props')
      const event = {
        target: { value, checked: true },
        currentTarget: { value, checked: true },
        preventDefault() {},
        stopPropagation() {},
      }
      if (typeof node.props.onChange === 'function') node.props.onChange(event)
      else if (typeof node.props.onClick === 'function') node.props.onClick(event)
      else throw new Error('node has no onChange/onClick')
      runtime.flush()
    },
    dispose() {
      dom.restore()
    },
  }
  return h
}
