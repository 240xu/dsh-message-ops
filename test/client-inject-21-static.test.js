/**
 * 0.80.21 · 客户端 DOM 注入面静态锁：
 * 所有 innerHTML / dangerouslySetInnerHTML 赋值必须是静态字符串字面量或同文件
 * 的静态字符串常量（SVG 图标），不得拼接任何标题/消息/错误/服务端字段/URL 数据。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const sources = [
  ...readdirSync(join(root, 'src/client')).filter(f => f.endsWith('.js')).sort().map(f => 'src/client/' + f),
  'src/merged/manager/client.js',
  'src/merged/delete/client.js',
]

/** 去掉 JS 注释（保留字符串内容），避免注释里的示例代码误报。 */
function stripComments(code) {
  let out = ''
  let i = 0
  let quote = null
  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\') {
        out += next || ''
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** 从 `=` 后取静态赋值表达式（跟踪字符串/括号，止于顶层换行或分号）。 */
function readExpr(code, start) {
  let i = start
  let quote = null
  let depth = 0
  let out = ''
  while (i < code.length) {
    const ch = code[i]
    if (quote) {
      out += ch
      if (ch === '\\') {
        out += code[i + 1] || ''
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1
    if (depth < 0) break
    if (depth === 0 && ch === ';') break
    if (depth === 0 && ch === '\n') {
      const before = out.replace(/\s+$/, '')
      const rest = code.slice(i + 1).match(/^\s*/)[0]
      const after = code[i + 1 + rest.length]
      if (!before.endsWith('+') && after !== '+' && !/^\.\w/.test(code.slice(i + 1 + rest.length))) break
    }
    out += ch
    i += 1
  }
  return out.trim()
}

/** 收集同文件中 `const/let/var NAME = '<静态字面量>'` 常量。 */
function staticConstants(code) {
  const map = new Map()
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])((?:\\.|(?!\2)[^\\])*)\2/g
  let m
  while ((m = re.exec(code))) map.set(m[1], true)
  return map
}

function assertStaticStringExpr(expr, consts, where) {
  // 去掉括号与空白，必须由「静态字符串字面量」和「已声明静态常量」通过 + 连接组成。
  const compact = expr.replace(/\s+/g, '')
  assert.ok(compact.length > 0, `${where}: 空赋值`)
  assert.equal(/_html\s*:/.test(compact), false, `${where}: 不得出现非预期对象`)
  const parts = compact.split('+')
  for (const part of parts) {
    if (/^(['"])(?:\\.|(?!\1)[^\\])*\1$/.test(part)) continue
    if (/^[A-Za-z_$][\w$]*$/.test(part) && consts.has(part)) continue
    assert.fail(`${where}: 非静态注入表达式片段 ${part}（表达式 ${compact.slice(0, 160)}）`)
  }
}

for (const rel of sources) {
  const raw = readFileSync(join(root, rel), 'utf8')
  const code = stripComments(raw)
  const consts = staticConstants(code)

  test(`${rel}: 所有 innerHTML 赋值必须为静态字面量/常量`, () => {
    const re = /\binnerHTML\s*=\s*/g
    let m
    while ((m = re.exec(code))) {
      const expr = readExpr(code, re.lastIndex)
      assertStaticStringExpr(expr, consts, `${rel}@${code.slice(0, re.lastIndex).split('\n').length}`)
    }
  })

  test(`${rel}: dangerouslySetInnerHTML 仅允许静态常量`, () => {
    const re = /dangerouslySetInnerHTML\s*:\s*\{\s*__html\s*:\s*([^}]+)\}/g
    let m
    while ((m = re.exec(code))) {
      assertStaticStringExpr(m[1], consts, `${rel} dangerouslySetInnerHTML`)
    }
  })

  test(`${rel}: 无其它 HTML 注入/动态脚本 sink`, () => {
    assert.doesNotMatch(code, /\binsertAdjacentHTML\b/, '不得使用 insertAdjacentHTML')
    assert.doesNotMatch(code, /\.outerHTML\s*=/, '不得写 outerHTML')
    assert.doesNotMatch(code, /\bdocument\.write\s*\(/, '不得使用 document.write')
    assert.doesNotMatch(code, /\.(?:href|src|formAction)\s*=\s*(?!['"])/, '不得把动态值写入 href/src/formAction')
    assert.doesNotMatch(code, /\.setAttribute\(\s*['"]on[a-z]+['"]/i, '不得写内联事件处理器属性')
    const setAttr = /\bsetAttribute\(\s*([^,]+),/g
    let m
    while ((m = setAttr.exec(code))) {
      const name = m[1].trim()
      assert.ok(/^(['"])[^'"]+\1$/.test(name), `setAttribute 名称必须为字面量，实际 ${name}`)
    }
  })
}

test('静态注入检测器自检：动态拼接/计算表达式必须被拒绝，静态常量必须放行', () => {
  const consts = staticConstants("const SVG_PATH = '<path d=\"M0 0\"/>'")
  assert.doesNotThrow(() => assertStaticStringExpr("'<svg>' + SVG_PATH + '</svg>'", consts, 'literal+const'))
  assert.throws(() => assertStaticStringExpr("'<b>' + title", consts, 'dynamic-ident'), /非静态/)
  assert.throws(() => assertStaticStringExpr('`<i>${title}</i>`', consts, 'template'), /非静态/)
  assert.throws(() => assertStaticStringExpr('renderIcon()', consts, 'call'), /非静态/)
  assert.throws(() => assertStaticStringExpr("'<b>' + item.title", consts, 'member'), /非静态/)
})
