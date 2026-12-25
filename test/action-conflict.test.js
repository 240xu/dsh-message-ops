/**
 * 动作入口回归锁 —— 0.19.0 收敛，0.20.0 反转（编辑入口以**编辑框**形式回归）。
 *
 * 历史：
 *   0.19.0 审计发现 profile 已装 message-edit 插件，于是删掉了本插件自己的
 *          panel.edit / 行内铅笔 / 老 setDraft 路径（spec §9）。
 *   0.20.0 用户新指令：铅笔要回来，但**必须是独立编辑框 + 点「发送并回撤」才写**
 *          （spec §10，覆盖 §9 的删铅笔决定）。
 *
 * 因此本文件的锁从「本插件不再有编辑入口」翻转为：
 *   - 面板仍然**没有** panel.edit（§10.2：面板不恢复编辑）
 *   - 行内铅笔回归，但语义是打开编辑浮层，不是回填 composer
 *   - 老 `setDraft(pickedMsg.fullText)` 路径仍然不许回来（回填统一走 refillComposer）
 *
 * 保留的锁：C2（防 409 护栏两条回滚路径共用）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

function block(name) {
  let at = src.indexOf('function ' + name)
  if (at === -1) at = src.indexOf('var ' + name + ' =')
  if (at === -1) at = src.indexOf('const ' + name + ' =')
  assert.notEqual(at, -1, `找不到 ${name}`)
  let depth = 0
  let started = false
  for (let i = at; i < src.length; i++) {
    if (src[i] === '{') {
      depth++
      started = true
    } else if (src[i] === '}') {
      depth--
      if (started && depth === 0) return src.slice(at, i + 1)
    }
  }
  throw new Error(`块未闭合：${name}`)
}

// ── 0.20.0 · 编辑入口以「独立编辑框」形式回归（spec §10 覆盖 §9）────────────
test('0.20/0.28：行内铅笔回归 —— ensureEditBtn / runUserEdit 存在，且走就地编辑', () => {
  for (const name of ['ensureEditBtn', 'runUserEdit']) {
    assert.ok(new RegExp('(function|var|const)\\s+' + name + '\\b').test(src), `缺 ${name}（0.20.0 已恢复铅笔入口）`)
  }
  assert.match(block('runUserEdit'), /openInlineEdit\(/, '铅笔必须在消息行里就地展开编辑区')
  assert.ok(/function openInlineEdit/.test(src), '必须有 openInlineEdit 实现')
})

test('0.20：铅笔不等于「回填 composer」——runUserEdit 不许调 refillComposer', () => {
  // 0.18.0 那版铅笔只是 refillComposer 的别名（被判为与回滚重复而删除）。
  // 0.20.0 的契约是「打开编辑框，点发送那一刻才回撤」，所以绝不能退化成回填。
  assert.doesNotMatch(block('runUserEdit'), /refillComposer\(/, '铅笔退化成回填输入框 = 0.18 的旧 bug')
})

test('0.20：面板仍然没有 panel.edit（spec §10.2 只恢复行内铅笔）', () => {
  assert.doesNotMatch(src, /'panel\.edit'/, '面板编辑入口仍然删除（§10.2 第 3 条）')
  assert.doesNotMatch(src, /'panel\.editHint'/, 'panel.editHint 也已删')
})

test('0.23：用户消息动作行 = 回撤 → 编辑 两个按钮（分叉让位官方）', () => {
  const fn = block('ensureUserActions')
  const revertAt = fn.indexOf('ensureBtn(')
  const editAt = fn.indexOf('ensureEditBtn(')
  assert.ok(revertAt >= 0, '缺回撤')
  assert.ok(editAt >= 0, '缺铅笔编辑')
  assert.ok(revertAt < editAt, '顺序 回撤 → 编辑')
  assert.equal(fn.indexOf('ensureForkBtn('), -1, '行内分叉已删（官方 AI 回合尾部已有 sessions.fork）')
})

test('老 setDraft 回填路径仍然不许回来（回填统一由 refillComposer 承担）', () => {
  assert.doesNotMatch(src, /__inputActions\.setDraft\(pickedMsg\.fullText\)/, '老路径已删，别在 0.20 复活')
})

// ── C2 · 防 409 护栏必须两条回滚路径共用 ──────────────────────────────────────
test('C2：markRowsShadowedFrom 是共享函数（不是某条路径私有）', () => {
  assert.match(src, /var markRowsShadowedFrom = /, '护栏必须是具名共享函数')
  const fn = block('markRowsShadowedFrom')
  assert.match(fn, /shadowed = true/, '必须把 >= 边界的行标成已遮蔽')
  assert.match(fn, /cache\.at = 0/, '必须让缓存失效以触发重算')
  assert.match(fn, /kind === 'edit'/, '必须按 kind 区分编辑替换与回滚/删除归属')
  assert.match(fn, /editShadowed = true/, '编辑命中行必须标 editShadowed')
  assert.match(fn, /ownShadowed = false/, '编辑命中行不得标成 ownShadowed')
  assert.match(fn, /ownShadowed = true/, '回退/删除命中行必须标 ownShadowed')
  assert.match(fn, /editShadowed = false/, '回退/删除命中行不得标成 editShadowed')
})

test('C2：两条回滚路径都调用同一护栏', () => {
  const btn = block('runUserRevert')
  const undo = block('runUndo')
  assert.match(btn, /markRowsShadowedFrom\(/, '按钮路径必须调用护栏（原先漏了 → 重复点击 409）')
  assert.match(undo, /markRowsShadowedFrom\(/, '/undo 路径必须调用同一个护栏')
  assert.match(btn, /markRowsShadowedFrom\(row\.seq, [^)]*'revert'\)/, '按钮路径必须显式传 revert 归属')
  assert.match(undo, /markRowsShadowedFrom\([^)]*'revert'\)/, '/undo 路径必须显式传 revert 归属')
})

test('C2：护栏必须在 refill 之前调用（否则回填后又立刻重算会闪）', () => {
  const btn = block('runUserRevert')
  const guardAt = btn.indexOf('markRowsShadowedFrom(')
  const refillAt = btn.indexOf('refillComposer(')
  assert.ok(guardAt >= 0 && refillAt > guardAt, '先标遮蔽，再回填')
})

// ── 0.19.0 · AI 消息动作区只留引用（时钟回撤已删）────────────────────────────
test('0.19：AI 动作槽不再渲染时钟/回撤按钮', () => {
  assert.doesNotMatch(src, /IconClock/, 'IconClock 已删')
  assert.doesNotMatch(src, /,\s*'revert',\s*runRevert\b/, 'revert 动作不再出现在 AI 槽')
  assert.doesNotMatch(src, /const runRevert = \(/, 'runRevert 已删')
})

test('0.23：AI 动作槽不再注入引用按钮（让位宿主划词引用），但组件仍捕获 inputActions', () => {
  // 0.23.0：宿主已有划词引用（dsh-message-quotes → insertQuote），我们的按钮
  // 选区体系不匹配、会退化成塞 600 字全文，且引用未遮蔽消息本就是冗余。
  assert.doesNotMatch(src, /return act\(React\.createElement\(IconQuote,/, '不再渲染引用按钮')
  assert.match(src, /return null\s*\}\s*\n\s*\/\/ 0\.4\.2|return null/, '动作槽 return null')
  // 组件必须保留：inputActions 捕获是编辑框/面板/回填的依赖
  // 0.24.0 P4：捕获改为按会话登记（__inputActionsBySession），不再是裸赋值。
  assert.match(src, /rememberInputActions\(sessionId, inputActions\)/, 'inputActions 捕获仍在（按会话）')
  assert.match(src, /__inputActionsBySession/, '必须是按会话隔离的 Map')
})
