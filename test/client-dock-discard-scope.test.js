/**
 * 0.51.1（dock-audit）：「不再恢复，直接丢弃」是**全域动作**（遍历所有 active marker），
 * 但确认文案旧版只说总遮蔽数、用「这段对话」描述 —— 用户会以为只丢弃当前这一段。
 *
 * 本文件用 `_render.js` 真执行 RevertDock，并直接校验 i18n 字典：
 *   · zh 确认弹层明示「所有回撤记录」「共 N 条已回撤消息」「之后无法从贴条恢复」
 *     「内容仍留在会话里，可搜索」；
 *   · en 端用假 locale 真执行，出现英文对应词（ALL / reverted messages / searchable），
 *     证明文案来自字典而不是硬编码；
 *   · zh / en 字典占位符集合一致（同一 key 都用 {n}）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountClient } from './_render.js'
import { readSource } from './_source.js'

const src = readSource()
const SID = 'session-45454545-1111-4222-8333-444455556666'
const DOCK_ID = 'message-ops-revert-dock'
const CJK = /[\u3400-\u9fff]/

/** 从源码里截出 `const <name> = { … }` 的对象字面量并求值（与 client-panel-replay-copy 同款）。 */
function grabDict(name) {
  const marker = `const ${name} = {`
  const i = src.indexOf(marker)
  assert.ok(i >= 0, `源码里找不到 ${name}`)
  const start = src.indexOf('{', i)
  let depth = 0
  let quote = null
  let esc = false
  let j = start
  for (; j < src.length; j++) {
    const c = src[j]
    if (quote) {
      if (esc) {
        esc = false
        continue
      }
      if (c === '\\') {
        esc = true
        continue
      }
      if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        j++
        break
      }
    }
  }
  assert.equal(depth, 0, `${name} 对象字面量没闭合`)
  return new Function(`return (${src.slice(start, j)})`)()
}

const zh = grabDict('zhDict')
const en = grabDict('enDict')
const placeholders = s => (String(s).match(/\{[a-zA-Z]+\}/g) || []).sort().join()

/** 单 marker、range 内 9 条被遮蔽 —— shadowCount = 9（与客户端标题口径一致）。 */
function backend() {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    seq: 10 + i,
    role: 'user',
    visible: i === 0,
    shadowed: i > 0,
    snippet: '旧' + (10 + i),
  }))
  const marker = {
    seq: 30,
    role: 'system',
    marker: true,
    sourceKind: 'host',
    restoreComplete: false,
    committed: false,
    superseded: false,
    shadowed: false,
    visible: true,
    range: { startSeq: 10, endSeq: 19 },
    pendingTurns: [{ upTo: 12, count: 1, preview: '一轮' }],
    snippet: '[消息回滚]',
  }
  const fetch = async url => {
    if (String(url).startsWith('/api/message-ops/messages')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, session: { id: SID }, running: false, shadowedCount: 9, messages: [...rows, marker] }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  return { fetch }
}

const head = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdHead')[0]
const discardLink = h => h.findAll(n => n.type === 'button' && n.props.className === 'mopsRdDiscardLink')[0]
const confirmBox = h => h.findAll(n => n.props && n.props.role === 'alertdialog' && n.props.className === 'mopsRdConfirm')[0]

/** mount dock → 展开 → 点「不再恢复，直接丢弃」→ 二次确认条出现。 */
async function openDiscardConfirm(h) {
  h.mount(h.component(DOCK_ID), { sessionId: SID })
  await h.settle()
  h.click(head(h))
  await h.settle()
  h.click(discardLink(h))
  await h.settle()
}

test('zh：丢弃确认文案明示「所有回撤记录」+ 条数 + 无法从贴条恢复 + 内容可搜索', async () => {
  const h = mountClient(src, { fetch: backend().fetch })
  try {
    await openDiscardConfirm(h)
    const box = confirmBox(h)
    assert.ok(box, '点丢弃必须先出现二次确认层')
    const text = h.textOf(box)
    assert.match(text, /所有回撤记录/, '必须明示丢弃的是**所有**回撤记录: ' + text)
    assert.match(text, /共 9 条已回撤消息/, '必须带已回撤消息条数: ' + text)
    assert.match(text, /不只是当前这一段/, '必须消除「只丢当前这一段」的误解: ' + text)
    assert.match(text, /无法从贴条恢复/, '必须说明之后不能从贴条恢复: ' + text)
    assert.match(text, /内容仍留在会话里，可搜索/, '必须说明内容仍在会话里且可搜索: ' + text)
  } finally {
    h.dispose()
  }
})

test('en：假 locale 真执行，确认文案出现英文对应词（不是硬编码中文）', async () => {
  const locale = {
    translate: (_ns, key) => (Object.hasOwn(en, key) ? en[key] : key),
    subscribe: () => () => {},
  }
  const h = mountClient(src, { fetch: backend().fetch, services: { locale } })
  try {
    await openDiscardConfirm(h)
    const box = confirmBox(h)
    assert.ok(box, 'en 端同样必须先出现二次确认层')
    const text = h.textOf(box)
    assert.match(text, /ALL revert records/, 'en 必须明示 ALL revert records: ' + text)
    assert.match(text, /9 reverted messages/, 'en 必须带条数: ' + text)
    assert.match(text, /not just the current section/, 'en 必须消除范围误解: ' + text)
    assert.match(text, /searchable/, 'en 必须说明内容可搜索: ' + text)
    assert.doesNotMatch(text, CJK, 'en 弹层不得混入中文: ' + text)
  } finally {
    h.dispose()
  }
})

test('i18n 字典：dock.discardConfirm / dock.discardHint 两侧都有、占位符一致、语言正确', () => {
  for (const key of ['dock.discardConfirm', 'dock.discardHint']) {
    assert.ok(key in zh, 'zhDict 缺 ' + key)
    assert.ok(key in en, 'enDict 缺 ' + key)
    assert.equal(placeholders(zh[key]), placeholders(en[key]), key + ' 占位符集合两侧必须一致')
    assert.ok(CJK.test(zh[key]), 'zhDict[' + key + '] 必须是中文')
    assert.ok(!CJK.test(en[key]), 'enDict[' + key + '] 不得混入中文')
  }
  assert.match(zh['dock.discardConfirm'], /所有/, 'zh 确认文案必须含「所有」')
  assert.match(en['dock.discardConfirm'], /ALL/, 'en 确认文案必须含「ALL」')
  assert.equal(placeholders(zh['dock.discardConfirm']), '{n}')
  assert.equal(placeholders(en['dock.discardConfirm']), '{n}')
})
