/**
 * 0.33.8 回归锁：客户端 hooks 契约（真机崩过的两类）。
 *
 * ① `useMemo` 用了但没从 React 解构 → `ReferenceError: useMemo is not defined`，
 *    `shell.overlay` 整块崩、点「消息操作」无面板。
 * ② ref 在 render 顶部被使用、但 `const xxx = useRef()` 声明在下面 → TDZ
 *    `Cannot access 'xxx' before initialization`，dock 整块崩。
 *
 * 这类错误单元测试看不出来（组件函数不在 mini React 下执行），用源码结构锁兜住。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readSource } from './_source.js'

const src = readSource()
const core = src.slice(0, src.indexOf('// ══ 10-i18n'))

test('React hooks 必须全部解构：源码里用到的每个 use* 都在解构列表里', () => {
  const m = /const \{([^}]+)\} = React/.exec(core)
  assert.ok(m, '找不到 React hooks 解构')
  const declared = new Set(m[1].split(',').map(s => s.trim()).filter(Boolean))
  const used = new Set()
  for (const hit of src.matchAll(/\b(use[A-Z][A-Za-z]*)\s*\(/g)) used.add(hit[1])
  // 只认 React 官方 hooks（useState/useEffect/useRef/useCallback/useMemo/useLayoutEffect/useReducer）
  const official = [...used].filter(h => ['useState', 'useEffect', 'useRef', 'useCallback', 'useMemo', 'useLayoutEffect', 'useReducer'].includes(h))
  const missing = official.filter(h => !declared.has(h))
  assert.deepEqual(missing, [], `这些 hook 被使用但未从 React 解构：${missing.join(', ')}`)
})

test('OpsPanel 的 hook 全部在 `if (!open) return null` 之前（React #310）', () => {
  // 片段边界：OpsPanel 到 40-edit 段注释（避免 brace 配平被字符串里的括号干扰）。
  const start = src.indexOf('function OpsPanel')
  const end = src.indexOf('// ══ 40-edit', start)
  assert.ok(start >= 0 && end > start, '找不到 OpsPanel 片段边界')
  const panel = src.slice(start, end)
  const gate = panel.indexOf('if (!open) return null')
  assert.ok(gate >= 0, '找不到 open 早退')
  const hookRe = /\b(useState|useEffect|useRef|useCallback|useMemo|useLayoutEffect|useReducer)\s*\(/g
  const after = []
  let m
  while ((m = hookRe.exec(panel))) if (m.index > gate) after.push(m[1])
  assert.deepEqual(after, [], `这些 hook 在条件 return 之后：${after.join(', ')}`)
})

test('每个 ref 的首次使用必须晚于 useRef 声明（防 TDZ 崩组件）', () => {
  // 合并进来的 manager/delete 客户端各有独立 IIFE 作用域；全局按变量名配对会
  // 把 message-ops 的同名 ref 与它们混在一起（假阳性）。这里只检查 message-ops
  // 自身片段；合并客户端在浏览器装配测试中单独验证。
  const mergedStart = src.indexOf('// ══ 86-merged-clients')
  const mergedEnd = src.indexOf('// ══ 87-trash-shared', mergedStart)
  assert.ok(mergedStart >= 0 && mergedEnd > mergedStart, '找不到合并客户端片段边界')
  const own = src.slice(0, mergedStart) + src.slice(mergedEnd)
  const decls = [...own.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*useRef\s*\(/g)].map(m => ({ name: m[1], at: m.index }))
  assert.ok(decls.length > 0, '找不到任何 useRef 声明')
  const bad = []
  for (const d of decls) {
    // `X.current` 或 `X.current =` 的首次出现
    const use = new RegExp(`\\b${d.name}\\.current\\b`).exec(own)
    if (use && use.index < d.at) bad.push(`${d.name}（首次使用 ${use.index} < 声明 ${d.at}）`)
  }
  assert.deepEqual(bad, [], `ref 在声明前被使用（TDZ）：${bad.join('; ')}`)
})


test('确认层内必须显示动作错误（409 不能在确认框里静默）', () => {
  // 0.33.13：真机 P2 —— 409 后确认层仍开着，旧代码在确认层里只渲染 `error`，
  // actionError 被 `!confirmAction` 的横幅条件挡掉 → 用户完全看不到失败。
  const at = src.indexOf("className: 'mopsActionConfirm'")
  assert.ok(at >= 0, '找不到动作确认层')
  const block = src.slice(at, at + 4000)
  assert.match(block, /actionError \|\| error/, '确认层必须渲染 actionError（或 error）')
})
