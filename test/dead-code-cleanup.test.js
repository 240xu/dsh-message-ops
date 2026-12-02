/**
 * 0.25.0 死代码清理的「不得复活」锁。
 *
 * 背景：本插件 0.23.0 起 AI 消息动作槽（`conversation.chat.assistant-actions`）
 * 已 `return null`（引用让位宿主 dsh-message-quotes，D-4；行内 fork 让位官方，
 * D-5），但支撑那套 UI 的机械一直留在源码里：自绘引用链路、两套 messageId→seq
 * 索引、无消费方的全局兜底变量、React 版分叉图标组件，以及只剩字典定义的死 key。
 * 0.25.0 把它们全部删除（详见 docs/DECISIONS.md 与工单 A）。
 *
 * 这个文件锁的是**删除本身**：将来谁想重新加回来，必须先在 DECISIONS 里过一遍
 * 产品决策（尤其 D-1 铅笔 / D-2 面板 / D-4 引用 / D-5 分叉），不能「顺手修复」。
 *
 * 断言口径：只看**代码形态**，容忍注释 —— 源码注释里会解释这些符号为什么删，
 * 那是文档，不是复活。
 *
 * 0.34.0（B5 审计）：不再锁**局部变量/常量/组件名**（如 `const graphemes =`）——
 * 局部符号重命名不该让回归变红。只保留导出 API / i18n key / 跨模块接缝等关键符号。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readSource, flat, blockAt } from './_source.js'

const src = readSource()

/** 去掉注释行与空行后的纯代码（注释里提到「已删」「D-4」等不算复活）。 */
function codeOnly(text) {
  return String(text || '')
    .split('\n')
    .filter(line => {
      const t = line.trim()
      return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t === '')
    })
    .join('\n')
}

const code = codeOnly(src)

/** 断言 zh / en 两侧都没有这个 i18n key（单侧残留会被 P0-4 的序列锁抓到）。 */
function assertKeyGone(key, why) {
  const re = new RegExp(`'${key.replace(/\./g, '\\.')}':`)
  assert.doesNotMatch(code, re, `i18n key '${key}' 不得复活：${why}`)
}

// ═══════════════════════════════════════════════════════════════════════════
// 1 · 自建引用机械（0.23.0 起不可达；引用让位宿主 dsh-message-quotes，D-4）
// ═══════════════════════════════════════════════════════════════════════════
test('1 · 引用动作仍归宿主（本地不得再调 insertQuote）', () => {
  // 0.34.0（B5）：不再锁 IconQuote / QuoteFallback / QUOTE_MAX_CHARS / quoteSegmenter /
  // graphemes / clipQuote / ownerOf / selectionInMessage / runQuote 这些**局部符号名**
  // —— 局部实现重命名不该让回归变红。只保留宿主接缝这一条关键符号。
  assert.doesNotMatch(code, /inputActions\s*\.\s*insertQuote\s*\(/, 'insertQuote 归宿主 text-interaction 槽')
})

test('1 · rowsCache 必须带出 fullText（回填依赖）', () => {
  // 0.34.0（B5）：删掉「MsgSlotActions 的局部 state 名不得复活」的断言，只保留活契约。
  assert.match(code, /fullText:\s*m\.fullText\s*\?\?\s*null/, 'rowsCache 仍必须带出 fullText（回填依赖）')
})

test('1 · MsgSlotActions 必须只剩「捕获 inputActions + return null」', () => {
  const body = blockAt(src, 'function MsgSlotActions(props)')
  assert.ok(body, 'MsgSlotActions 必须仍存在（删了会让编辑框/面板/回填静默失效）')
  const flatBody = flat(body)
  assert.match(flatBody, /rememberInputActions\(sessionId, inputActions\)/, '捕获 inputActions 的 effect 必须保留')
  assert.match(flatBody, /forgetInputActions\(sessionId, inputActions\)/, '卸载清理也必须保留')
  assert.match(flatBody, /return null/, '该槽不渲染任何按钮')
  // 0.34.0（B5）：act 工厂 / busy state / revealSession 是局部符号名，不再锁。
})

test('1 · 5 个引用 i18n key 在 zh / en 两侧都已删除', () => {
  for (const k of ['slot.quote', 'quote.done', 'quote.unavailable', 'quote.sourcePrefix', 'quote.doneWithSource']) {
    assertKeyGone(k, '引用按钮已随 D-4 删除，这些 key 只剩字典定义')
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2 · __seqIndexCache / __fullTextCache 双索引（0.25.0 收敛到 rowsCache）
// ═══════════════════════════════════════════════════════════════════════════
test('2 · rowsCache 必须是 messageId→seq / 全文的唯一来源', () => {
  // 0.34.0（B5）：不再锁 __seqIndexCache / __fullTextCache / SEQ_INDEX_EVENT /
  // syncSeqIndex 等已删局部符号名（重命名或换实现不该让回归变红）。
  // 单一来源仍是关键符号：注入器的行缓存必须存在。
  assert.match(code, /var rowsCache = \{ sid: null, rows: null, at: 0, running: false \}/, 'rowsCache 必须是唯一行缓存')
})

// ═══════════════════════════════════════════════════════════════════════════
// 3 · __inputActions 全局兜底（0.24.0 起按会话 Map 才是权威）
// ═══════════════════════════════════════════════════════════════════════════
test('3 · InputActions 权威面 = 按会话 Map', () => {
  // 0.34.0（B5）：不再锁「裸 __inputActions 变量名不得复活」；
  // 权威访问面是跨模块接缝，必须保留。
  assert.match(code, /var __inputActionsBySession = new Map\(\)/, '按会话 Map 必须存在')
  assert.match(code, /function inputActionsFor\(sessionId\)/, '按会话读取器必须存在')
  assert.match(code, /function sessionKeyOf\(sessionId\)/, '会话键归一必须存在')
})

test('3 · 回填路径仍按会话取 InputActions（不得回退到「最后一次已知」）', () => {
  const fn = blockAt(src, 'var refillComposer =')
  assert.ok(fn, 'refillComposer 必须存在')
  assert.match(flat(fn), /inputActionsFor\(rawSid\)/, '必须按会话取，取不到就走明确失败路径')
})

// ═══════════════════════════════════════════════════════════════════════════
// 4 · BranchIcon React 组件（0 处渲染，分叉几何只留 branchIconMarkup）
// ═══════════════════════════════════════════════════════════════════════════
test('4 · trashIconMarkup 是侧栏删除项的唯一直写入口（0.62.0 起）', () => {
  // 0.62.0：侧栏菜单项由「消息操作」换成「删除会话」，唯一图标入口随之改为
  // `trashIconMarkup`。分叉图标已无消费方（面板头部用 list-pen 的 React 图标），
  // 因此 branch 那套常量与工厂一并删除 —— 留着就是死代码。
  assert.match(code, /const TRASH_PATH\s*=\s*'M5\.5 4\.5h5/, 'TRASH_PATH 必须保留（唯一几何来源）')
  assert.match(code, /function trashIconMarkup\(size\)/, 'markup 工厂必须保留（侧栏菜单在在用）')
  assert.match(code, /item\.innerHTML = trashIconMarkup\(16\)/, '侧栏菜单项必须用该工厂')
  assert.equal(/function branchIconMarkup/.test(code), false, '已无消费方的分叉图标工厂必须删除')
})

// ═══════════════════════════════════════════════════════════════════════════
// 5 · 行内分叉遗留 key（D-5 已删行内 fork；slot.forkUnavailable 必须保留）
// ═══════════════════════════════════════════════════════════════════════════
test('5 · 六组行内分叉 key 在 zh / en 两侧都已删除', () => {
  for (const k of ['slot.fork', 'slot.forkHint', 'slot.forkDone', 'fork.official', 'fork.unavailable', 'toast.openNew']) {
    assertKeyGone(k, '行内 fork 已删（D-5），这些 key 只剩字典定义')
  }
})

test('5 · slot.forkUnavailable 必须保留（面板 branch 仍走它）', () => {
  // 0.34.0（B5）：原实现两次 match 同一份 src（zh 与 en 实际锁的是同一条），
  // en 断言恒与 zh 同真。改为在各自字典块内独立断言。
  const zhBody = blockAt(src, 'const zhDict = {')
  const enBody = blockAt(src, 'const enDict = {')
  assert.ok(zhBody && enBody, 'zh / en 字典必须都存在')
  assert.match(zhBody, /'slot\.forkUnavailable':\s*'[^']+'/, "zh 侧 'slot.forkUnavailable' 必须保留且非空")
  assert.match(enBody, /'slot\.forkUnavailable':\s*'[^']+'/, "en 侧 'slot.forkUnavailable' 必须保留且非空")
  assert.match(flat(blockAt(src, 'async function forkFromUserMessage')), /slot\.forkUnavailable/, 'forkFromUserMessage 仍必须用它报错')
})

// ═══════════════════════════════════════════════════════════════════════════
// 6 · 其它 0 消费方的死 key
// ═══════════════════════════════════════════════════════════════════════════
test('6 · done.delete / action.reload / dock.shadowedN / edit.done 已删除', () => {
  for (const k of ['done.delete', 'action.reload', 'dock.shadowedN', 'edit.done']) {
    assertKeyGone(k, '0 处消费（仅 zh+en 字典定义本身）')
  }
  // 近邻的活 key 必须还在（防止「删多了」）
  for (const k of ['done.revert', 'done.revertNoRefill', 'dock.title', 'edit.doneSubmitted']) {
    assert.match(src, new RegExp(`'${k.replace(/\./g, '\\.')}':`), `活 key '${k}' 不能误删`)
  }
})

test('0.30 P0：面板键盘导航走全文（不许把 detail 降级成 snippet 再拿去分叉）', () => {
  const at = src.indexOf('const handleListKeyDown = e => {')
  assert.ok(at >= 0, '找不到 handleListKeyDown')
  const block = src.slice(at, src.indexOf('\n      }', src.indexOf('scrollRowIntoView(next)', at)))
  assert.match(block, /pick\(row\)/, '方向键选中必须走 pick（取全文），否则 detail 只有 160 字')
  assert.doesNotMatch(src, /previewRow/, 'previewRow（只塞 snippet 的实现）必须删除')
})

test('0.30 P0：分叉前必须拿全文，取不到就明确失败', () => {
  const at = src.indexOf("mode === 'branch'")
  assert.ok(at >= 0)
  const block = src.slice(at, at + 1400)
  assert.match(block, /await loadPanelText\(actionSid, picked\.seq\)/, '分叉前必须按 seq 取全文')
  assert.match(block, /panel\.textFail/, '取不到全文要报错取消，不许拿 snippet 分叉')
})

test('6 · i18n 两侧 key 序列仍完全一致（删 key 必须 zh/en 同删）', () => {
  const zhAt = src.indexOf('const zhDict = {')
  const enAt = src.indexOf('const enDict = {')
  assert.ok(zhAt >= 0 && enAt >= 0, '两本字典必须存在')
  const grab = at => [...blockAt(src, src.slice(at, at + 16)).matchAll(/'([a-zA-Z][\w.]*)':/g)].map(m => m[1])
  const zh = grab(zhAt)
  const en = grab(enAt)
  assert.ok(zh.length >= 90, `zhDict key 数量异常（${zh.length}）`)  // 0.30.0：删掉 6 个浮层时代遗留 key 后 96
  assert.deepEqual(zh, en, 'zh / en key 序列必须逐项相同（含顺序）')
})
