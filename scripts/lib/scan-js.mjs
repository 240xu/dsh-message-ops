/**
 * 轻量 JS 词法扫描器（无依赖），供仓库一致性闸复用。
 *
 * 只做「识别 token」这一件事，不建 AST：仓库闸需要的是
 *   - 跳过注释（注释里的 `t('key')` 不是引用）、
 *   - 正确跨过字符串 / 模板 / 正则字面量（否则字典值里的 `{n}`、正则里的 `'` 会错位）、
 *   - 拿到每个 token 的起始行号（报错要指到行）。
 *
 * 已知取舍（刻意保持小）：
 *   - 模板字面量整体作为一个 `tmpl` token，不展开 `${...}` 内部；
 *     本仓库 `src/client/*.js` 没有任何模板插值，`src/index.js` 的路由也不写在模板里。
 *   - 正则字面量用「前一个 token 是否允许正则」的通用启发式判定；`}` 之后按除号处理
 *     （本仓库没有「块结束后紧跟正则」的写法）。
 *
 * @module scripts/lib/scan-js
 */

/** 这些标点之后出现的 `/` 视为正则字面量的开头（而不是除号）。 */
const REGEX_PRECEDING_PUNCT = new Set([
  '(',
  ',',
  '=',
  ':',
  '[',
  '!',
  '&',
  '|',
  '?',
  '{',
  ';',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '~',
  '^',
  '=>',
  '&&',
  '||',
  '??',
  '==',
  '===',
  '!=',
  '!==',
  '<=',
  '>=',
  '+=',
  '-=',
  '*=',
  '%=',
  '&=',
  '|=',
  '^=',
  '**',
  '<<',
  '>>',
])

/** 这些关键字之后出现的 `/` 是正则字面量的开头。 */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
])

/** 多字符标点（按长度从长到短贪心匹配）。 */
const MULTI_PUNCT = [
  '>>>=',
  '...',
  '===',
  '!==',
  '**=',
  '<<=',
  '>>=',
  '&&=',
  '||=',
  '??=',
  '=>',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '?.',
  '**',
  '<<',
  '>>',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
  '++',
  '--',
]

const isIdStart = c => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$'
const isIdPart = c => isIdStart(c) || (c >= '0' && c <= '9')
const isDigit = c => c >= '0' && c <= '9'
const isSpace = c => c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\v'

/**
 * 把源码切成 token 序列。
 *
 * token 形状：`{ type: 'id'|'str'|'tmpl'|'num'|'regex'|'punct', value: string, line: number }`。
 * `str` 的 `value` 是反转义后的文本；`tmpl` 是模板字面量的原始内部文本（未反转义）。
 *
 * @param {string} src 源码文本
 * @returns {Array<{type: string, value: string, line: number}>}
 */
export function tokenize(src) {
  const tokens = []
  const n = src.length
  let i = 0
  let line = 1

  const prev = () => (tokens.length ? tokens[tokens.length - 1] : null)
  const regexAllowed = () => {
    const p = prev()
    if (!p) return true
    if (p.type === 'punct') return REGEX_PRECEDING_PUNCT.has(p.value)
    if (p.type === 'id') return REGEX_PRECEDING_KEYWORDS.has(p.value)
    return false
  }
  const push = (type, value, tokenLine) => tokens.push({ type, value, line: tokenLine })

  while (i < n) {
    const c = src[i]

    if (c === '\n') {
      line++
      i++
      continue
    }
    if (isSpace(c)) {
      i++
      continue
    }

    // 注释
    if (c === '/' && src[i + 1] === '/') {
      i += 2
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++
        i++
      }
      i += 2
      continue
    }

    // 字符串字面量
    if (c === "'" || c === '"') {
      const quote = c
      const tokenLine = line
      let j = i + 1
      let value = ''
      while (j < n) {
        const d = src[j]
        if (d === '\\') {
          const esc = src[j + 1]
          if (esc === 'n') value += '\n'
          else if (esc === 't') value += '\t'
          else if (esc === 'r') value += '\r'
          else if (esc === 'b') value += '\b'
          else if (esc === 'f') value += '\f'
          else if (esc === 'v') value += '\v'
          else if (esc === '0') value += '\0'
          else if (esc === '\n') line++
          else if (esc === undefined) {
            /* 结尾反斜杠：忽略 */
          } else value += esc
          j += 2
          continue
        }
        if (d === quote) {
          j++
          break
        }
        if (d === '\n') line++
        value += d
        j++
      }
      push('str', value, tokenLine)
      i = j
      continue
    }

    // 模板字面量（整体一个 token，见模块注释的取舍）
    if (c === '`') {
      const tokenLine = line
      let j = i + 1
      let value = ''
      while (j < n) {
        const d = src[j]
        if (d === '\\') {
          if (src[j + 1] === '\n') line++
          value += src[j + 1] ?? ''
          j += 2
          continue
        }
        if (d === '`') {
          j++
          break
        }
        if (d === '\n') line++
        value += d
        j++
      }
      push('tmpl', value, tokenLine)
      i = j
      continue
    }

    // 正则字面量 / 除号
    if (c === '/') {
      if (regexAllowed()) {
        const tokenLine = line
        let j = i + 1
        let inClass = false
        let closed = false
        while (j < n) {
          const d = src[j]
          if (d === '\\') {
            j += 2
            continue
          }
          if (d === '\n') break
          if (d === '[') inClass = true
          else if (d === ']') inClass = false
          else if (d === '/' && !inClass) {
            j++
            closed = true
            break
          }
          j++
        }
        if (closed) {
          while (j < n && /[a-z]/i.test(src[j])) j++
          push('regex', src.slice(i, j), tokenLine)
          i = j
          continue
        }
        // 没闭合：按除号处理，避免吞掉后面整段代码
      }
      push('punct', '/', line)
      i++
      continue
    }

    // 数字
    if (isDigit(c)) {
      const tokenLine = line
      let j = i + 1
      while (j < n && /[0-9a-fA-FxXoObBeE._n]/.test(src[j])) j++
      push('num', src.slice(i, j), tokenLine)
      i = j
      continue
    }

    // 标识符
    if (isIdStart(c)) {
      const tokenLine = line
      let j = i + 1
      while (j < n && isIdPart(src[j])) j++
      push('id', src.slice(i, j), tokenLine)
      i = j
      continue
    }

    // 标点
    let matched = null
    for (const p of MULTI_PUNCT) {
      if (src.startsWith(p, i)) {
        matched = p
        break
      }
    }
    if (matched) {
      push('punct', matched, line)
      i += matched.length
      continue
    }
    push('punct', c, line)
    i++
  }

  return tokens
}

const OPENERS = { '(': ')', '[': ']', '{': '}' }
const CLOSERS = { ')': '(', ']': '[', '}': '{' }

/**
 * 从 `openIndex` 处的开括号 token 找到匹配的闭括号 token 下标。
 *
 * @param {Array<{type: string, value: string}>} tokens
 * @param {number} openIndex
 * @returns {number} 匹配闭括号的下标；找不到返回 -1
 */
export function matchBracket(tokens, openIndex) {
  const open = tokens[openIndex]
  if (!open || open.type !== 'punct' || !OPENERS[open.value]) return -1
  const stack = [open.value]
  for (let i = openIndex + 1; i < tokens.length; i++) {
    const tk = tokens[i]
    if (tk.type !== 'punct') continue
    if (OPENERS[tk.value]) stack.push(tk.value)
    else if (CLOSERS[tk.value]) {
      if (stack[stack.length - 1] !== CLOSERS[tk.value]) return -1
      stack.pop()
      if (stack.length === 0) return i
    }
  }
  return -1
}

/**
 * 每个 token 之前的括号嵌套深度（开括号本身按「进入前」计）。
 *
 * @param {Array<{type: string, value: string}>} tokens
 * @returns {number[]}
 */
export function tokenDepths(tokens) {
  const depths = new Array(tokens.length)
  let depth = 0
  for (let i = 0; i < tokens.length; i++) {
    depths[i] = depth
    const tk = tokens[i]
    if (tk.type !== 'punct') continue
    if (OPENERS[tk.value]) depth++
    else if (CLOSERS[tk.value]) depth--
  }
  return depths
}

/**
 * 取一条 `const/let/var/function` 声明的 token 区间：从声明名 token 起，
 * 到「同层」的下一个声明、或闭合外层块的括号、或 `;` 为止。
 *
 * 用于「路由路径是字面量，但方法/查询参数写在同文件辅助函数里」的情形
 * （如 `sessionAction('/api/…', …)`），不追求完整语句边界。
 *
 * @param {Array<{type: string, value: string}>} tokens
 * @param {number[]} depths `tokenDepths(tokens)` 的结果
 * @param {number} nameIndex 声明名（`const <name>` 里的 name）下标
 * @returns {{start: number, end: number}} 左闭右开
 */
export function declarationRegion(tokens, depths, nameIndex) {
  const baseDepth = depths[nameIndex]
  for (let i = nameIndex + 1; i < tokens.length; i++) {
    if (depths[i] !== baseDepth) continue
    const tk = tokens[i]
    if (tk.type === 'id' && (tk.value === 'const' || tk.value === 'let' || tk.value === 'var' || tk.value === 'function')) {
      return { start: nameIndex, end: i }
    }
    if (tk.type === 'punct' && (tk.value === '}' || tk.value === ';')) {
      return { start: nameIndex, end: i }
    }
  }
  return { start: nameIndex, end: tokens.length }
}
