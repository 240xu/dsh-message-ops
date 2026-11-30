/**
 * 0.48.0：`collapsedSnippet` 与旧实现逐字符等价（性能改造不能改语义）。
 *
 * 旧实现：`text.replace(/\s+/g, ' ').trim().slice(0, limit)` —— 对全文做正则替换后截断。
 * 新实现：边扫描边折叠、凑满上限即停（常见文本只扫前 ~200 字符）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { collapsedSnippet } = await import('../src/session-file.js')
const legacy = (text, limit = 160) => text.replace(/\s+/g, ' ').trim().slice(0, limit)

const WS = [' ', '\t', '\n', '\r', '\f', '\v', '\u00a0', '\u1680', '\u2000', '\u2005', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff']

test('边界样例：与旧实现逐字符等价', () => {
  const cases = [
    '',
    '   ',
    '  hello   world  ',
    'a'.repeat(200),
    'x '.repeat(120),
    '\n\n\t zz \u00a0\u3000 yy ',
    'a' + ' '.repeat(500) + 'b',
    'a'.repeat(159) + ' ' + 'b'.repeat(20),
    'a'.repeat(160) + ' trailing',
    '中文　全角空格　混排 with ascii',
    WS.join(''),
    '\u3000\u3000中文\u3000',
  ]
  for (const text of cases) {
    assert.equal(collapsedSnippet(text), legacy(text), '样例不一致: ' + JSON.stringify(text.slice(0, 20)))
  }
})

test('非 160 上限同样等价', () => {
  for (const limit of [0, 1, 5, 40, 120]) {
    for (const text of ['  abc   def  ', 'a'.repeat(300), 'x '.repeat(100), '  ']) {
      assert.equal(collapsedSnippet(text, limit), legacy(text, limit), `limit=${limit}`)
    }
  }
})

test('随机对拍（12000 组，含各类空白与超长文本）', () => {
  let seed = 42
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const gen = length => {
    let out = ''
    for (let i = 0; i < length; i += 1) {
      const r = rand()
      if (r < 0.35) out += WS[Math.floor(rand() * WS.length)]
      else if (r < 0.9) out += String.fromCharCode(97 + Math.floor(rand() * 26))
      else out += String.fromCharCode(0x4e00 + Math.floor(rand() * 200))
    }
    return out
  }
  for (let i = 0; i < 12000; i += 1) {
    const text = gen(1 + Math.floor(rand() * 400))
    const limit = 160
    const actual = collapsedSnippet(text, limit)
    const expected = legacy(text, limit)
    if (actual !== expected) {
      assert.fail(`随机不一致 len=${text.length} limit=${limit}\nactual=${JSON.stringify(actual)}\nexpect=${JSON.stringify(expected)}`)
    }
  }
})

test('性能：20k 事件规模的文本量与旧实现同结果（含长文本，单位毫秒级）', () => {
  // 语义锁之外的最小性能守卫：新实现处理 9MB 级文本明显快于旧实现（此处只断言结果正确）。
  const rows = []
  for (let i = 0; i < 2000; i += 1) rows.push(`${' 段落 '.repeat(300)} 第 ${i} 行 `)
  for (const text of rows) assert.equal(collapsedSnippet(text), legacy(text))
})
