#!/usr/bin/env node
/**
 * i18n 键一致性闸。
 *
 * 背景：`src/client/10-i18n.js` 里 zh / en 两本字典由人肉维护，
 * `src/client/*.js` 用 `__t('key')` / `t('key', {…})` / `loc('key')` 引用。
 * 历史上反复出现四类漂移：新增文案忘了加字典、zh 加了 en 没加、
 * 字典里有但没人用、同一对象里重复键（后者覆盖前者，页面直接显示错语言）。
 *
 * 判定规则（退出码：有 error → 1；只有 warning → 0）：
 *   ① ERROR  zh / en 两本字典的键集合必须完全一致。
 *   ② ERROR  源码里静态引用的每个 key 必须同时存在于两本字典。
 *   ③ WARN   字典里存在但没有静态引用的 key —— 可能是动态构造（`__t(hintKey)`）
 *            或真的成了死键，只告警不失败，输出清单供人工判断。
 *   ④ ERROR  同一 key 的 zh / en 值都非空，且插值占位符集合一致（`{n}` / `{size}` …）。
 *   ⑤ ERROR  **同一个字典对象字面量内**出现重复键：后者覆盖前者。
 *            按对象边界区分，zh 与 en 各有一份同名 key 不算重复。
 *
 * 扫描范围：`src/client/*.js`（源码分片，不是构建产物 `src/client.js`）。
 *
 * 用法：
 *   node scripts/verify-i18n-keys.mjs [--root <dir>]
 *
 * 测试通过 `findI18nProblems(sources)` 直接调用纯函数，不依赖文件系统。
 *
 * @module scripts/verify-i18n-keys
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tokenize } from './lib/scan-js.mjs'

/** 被当作翻译函数的标识符（`const t = (props && props.t) || __t` 里的别名也走 `t`）。 */
const TRANSLATOR_NAMES = new Set(['t', '__t', 'loc'])

/** 字典变量名形状：`zhDict` / `enDict`（未来改名成 `zhUiDict` 也认）。 */
const DICT_NAME_RE = /^(zh|en)[A-Za-z0-9_]*Dict$/

/** 插值占位符：`{n}` / `{size}` / `#{seq}` 里的 `seq`。 */
const PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/**
 * @typedef {{file: string, text: string}} SourceFile
 * @typedef {{kind: string, message: string, file?: string, line?: number, key?: string}} Problem
 * @typedef {{errors: Problem[], warnings: Problem[], stats: object}} I18nReport
 */

/** 把 `sources` 归一化成 `[{file, text}]`。 */
function normalizeSources(sources) {
  if (Array.isArray(sources)) return sources.map(s => ({ file: String(s.file ?? s.path ?? '<source>'), text: String(s.text ?? '') }))
  if (sources && typeof sources === 'object') {
    return Object.entries(sources).map(([file, text]) => ({ file, text: String(text) }))
  }
  return []
}

/** 解析 `const zhDict = { … }` 这类对象字面量。 */
function parseDict(tokens, openIndex) {
  const entries = []
  let depth = 0
  let state = 'key' // key → colon → value
  let curKey = null
  let curKeyToken = null
  let curLine = 0
  let valTokens = []

  const finalize = () => {
    if (curKey === null) return
    const parts = valTokens.filter(t => !(t.type === 'punct' && t.value === '+'))
    const allStrings = parts.every(t => t.type === 'str' || t.type === 'tmpl')
    entries.push({
      key: curKey,
      keyToken: curKeyToken,
      line: curLine,
      value: allStrings ? parts.map(t => t.value).join('') : null,
      valueLine: valTokens.length ? valTokens[0].line : curLine,
    })
    curKey = null
    curKeyToken = null
    valTokens = []
    state = 'key'
  }

  for (let i = openIndex; i < tokens.length; i++) {
    const tk = tokens[i]
    if (tk.type === 'punct') {
      if (tk.value === '{' || tk.value === '[' || tk.value === '(') {
        depth++
        if (depth > 1) valTokens.push(tk)
        continue
      }
      if (tk.value === '}' || tk.value === ']' || tk.value === ')') {
        depth--
        if (depth === 0) {
          finalize()
          return { entries, endIndex: i }
        }
        valTokens.push(tk)
        continue
      }
      if (depth === 1 && tk.value === ',') {
        finalize()
        continue
      }
      if (depth === 1 && tk.value === ':') {
        state = 'value'
        continue
      }
    }
    if (depth === 1 && state === 'key') {
      if (tk.type === 'str' || tk.type === 'id') {
        curKey = tk.value
        curKeyToken = tk
        curLine = tk.line
        state = 'colon'
        continue
      }
    }
    if (depth === 1 && state === 'colon') {
      // 期待 `:`；出现别的东西说明不是简单字面量，标记为不可解析值
      valTokens.push(tk)
      continue
    }
    if (state === 'value') valTokens.push(tk)
  }
  finalize()
  return { entries, endIndex: tokens.length }
}

/** 从 `const zhDict = {` 里取出字典（名字、行号、条目）。 */
function findDicts(tokens, file) {
  const dicts = []
  for (let i = 0; i < tokens.length - 3; i++) {
    const nameTk = tokens[i]
    if (nameTk.type !== 'id' || !DICT_NAME_RE.test(nameTk.value)) continue
    const prev = tokens[i - 1]
    if (!prev || prev.type !== 'id' || !['const', 'let', 'var'].includes(prev.value)) continue
    const eq = tokens[i + 1]
    const open = tokens[i + 2]
    if (!eq || eq.type !== 'punct' || eq.value !== '=') continue
    if (!open || open.type !== 'punct' || open.value !== '{') continue
    const { entries, endIndex } = parseDict(tokens, i + 2)
    dicts.push({
      name: nameTk.value,
      lang: nameTk.value.startsWith('zh') ? 'zh' : 'en',
      line: nameTk.line,
      file,
      entries,
      endIndex,
    })
    i = endIndex
  }
  return dicts
}

/** 提取插值占位符名集合。 */
function placeholders(value) {
  const out = new Set()
  for (const m of String(value).matchAll(PLACEHOLDER_RE)) out.add(m[1])
  return out
}

/** 解析一个 `t(...)` 调用的第一个实参，返回静态 key 与是否动态。 */
function resolveKeyArgs(argTokens) {
  let toks = argTokens
  // 去掉整体包裹的括号
  while (toks.length >= 2 && toks[0].type === 'punct' && toks[0].value === '(' && toks[toks.length - 1].type === 'punct' && toks[toks.length - 1].value === ')') {
    // 只有当首尾括号确实配对时才剥
    let depth = 0
    let paired = true
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i]
      if (tk.type !== 'punct') continue
      if (tk.value === '(') depth++
      else if (tk.value === ')') {
        depth--
        if (depth === 0 && i !== toks.length - 1) {
          paired = false
          break
        }
      }
    }
    if (!paired) break
    toks = toks.slice(1, -1)
  }
  if (toks.length === 1 && (toks[0].type === 'str' || toks[0].type === 'tmpl')) {
    return { keys: [toks[0].value], dynamic: false, line: toks[0].line }
  }
  // 三元表达式：收集所有分支上的字符串字面量（条件部分不算 key）
  let depth = 0
  let questionIndex = -1
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i]
    if (tk.type !== 'punct') continue
    if (tk.value === '(' || tk.value === '[' || tk.value === '{') depth++
    else if (tk.value === ')' || tk.value === ']' || tk.value === '}') depth--
    else if (tk.value === '?' && depth === 0) {
      questionIndex = i
      break
    }
  }
  if (questionIndex >= 0) {
    let colonIndex = -1
    let nested = 0
    depth = 0
    for (let i = questionIndex + 1; i < toks.length; i++) {
      const tk = toks[i]
      if (tk.type !== 'punct') continue
      if (tk.value === '(' || tk.value === '[' || tk.value === '{') depth++
      else if (tk.value === ')' || tk.value === ']' || tk.value === '}') depth--
      else if (depth === 0 && tk.value === '?') nested++
      else if (depth === 0 && tk.value === ':') {
        if (nested === 0) {
          colonIndex = i
          break
        }
        nested--
      }
    }
    if (colonIndex > questionIndex) {
      const a = resolveKeyArgs(toks.slice(questionIndex + 1, colonIndex))
      const b = resolveKeyArgs(toks.slice(colonIndex + 1))
      return { keys: [...a.keys, ...b.keys], dynamic: a.dynamic || b.dynamic, line: toks[0].line }
    }
  }
  return { keys: [], dynamic: true, line: toks.length ? toks[0].line : 0 }
}

/** 扫描一份源码里的静态 key 引用与动态调用。 */
function findKeyRefs(tokens) {
  const refs = []
  const dynamic = []
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i]
    if (tk.type !== 'id' || !TRANSLATOR_NAMES.has(tk.value)) continue
    const prev = tokens[i - 1]
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue // 属性访问
    if (prev && prev.type === 'id' && (prev.value === 'function' || prev.value === 'const' || prev.value === 'let' || prev.value === 'var')) continue
    const open = tokens[i + 1]
    if (!open || open.type !== 'punct' || open.value !== '(') continue
    // 收集第一个实参：到同层 `,` 或 `)` 为止
    const args = []
    let depth = 0
    let end = -1
    for (let j = i + 2; j < tokens.length; j++) {
      const t = tokens[j]
      if (t.type === 'punct') {
        if (t.value === '(' || t.value === '[' || t.value === '{') depth++
        else if (t.value === ')' || t.value === ']' || t.value === '}') {
          if (depth === 0) {
            end = j
            break
          }
          depth--
        } else if (t.value === ',' && depth === 0) {
          end = j
          break
        }
      }
      args.push(t)
    }
    if (end < 0) continue
    const resolved = resolveKeyArgs(args)
    const preview = args.map(t => t.value).join(' ').slice(0, 60)
    if (resolved.dynamic || resolved.keys.length === 0) {
      dynamic.push({ line: tk.line, name: tk.value, preview })
      continue
    }
    for (const key of resolved.keys) refs.push({ key, line: resolved.line || tk.line, name: tk.value })
  }
  return { refs, dynamic }
}

/**
 * 纯函数：给定若干源码文件，返回 i18n 一致性问题清单。
 *
 * @param {SourceFile[]|Record<string, string>} sources 源码文件（`{file, text}` 数组或 `{文件: 文本}` 映射）
 * @returns {I18nReport} `errors` 非空即视为校验失败
 */
export function findI18nProblems(sources) {
  const files = normalizeSources(sources)
  const errors = []
  const warnings = []
  const stats = {
    files: files.map(f => f.file),
    dicts: [],
    zhKeys: 0,
    enKeys: 0,
    staticRefs: 0,
    dynamicCalls: 0,
    unused: 0,
  }

  const dicts = []
  const allRefs = []
  const allDynamic = []
  /** 复用同一批 token 对象：字典 key token 的「身份」要在后面的出现位置统计里排除。 */
  const tokenized = []

  for (const file of files) {
    const tokens = tokenize(file.text)
    tokenized.push({ file, tokens })
    for (const dict of findDicts(tokens, file.file)) dicts.push(dict)
    const { refs, dynamic } = findKeyRefs(tokens)
    for (const ref of refs) allRefs.push({ ...ref, file: file.file })
    for (const d of dynamic) allDynamic.push({ ...d, file: file.file })
  }

  stats.staticRefs = allRefs.length
  stats.dynamicCalls = allDynamic.length
  stats.dicts = dicts.map(d => ({ name: d.name, file: d.file, line: d.line, keys: d.entries.length }))

  const zhDicts = dicts.filter(d => d.lang === 'zh')
  const enDicts = dicts.filter(d => d.lang === 'en')
  if (zhDicts.length === 0 || enDicts.length === 0) {
    errors.push({
      kind: 'dict-missing',
      message:
        zhDicts.length === 0 && enDicts.length === 0
          ? '找不到 zh / en 字典（期望 `const zhDict = { … }` / `const enDict = { … }`）'
          : zhDicts.length === 0
            ? '找不到 zh 字典（期望 `const zhDict = { … }`）'
            : '找不到 en 字典（期望 `const enDict = { … }`）',
    })
    return { errors, warnings, stats }
  }
  if (zhDicts.length > 1 || enDicts.length > 1) {
    errors.push({
      kind: 'dict-duplicate-definition',
      message: `同一语言定义了多本字典：zh=${zhDicts.map(d => d.name).join(',')} en=${enDicts.map(d => d.name).join(',')}`,
    })
  }

  const zh = zhDicts[0]
  const en = enDicts[0]
  stats.zhKeys = zh.entries.length
  stats.enKeys = en.entries.length

  // ⑤ 同一对象内重复键（按对象边界，zh / en 各一份不算重复）
  for (const dict of [zh, en]) {
    const firstSeen = new Map()
    for (const entry of dict.entries) {
      if (firstSeen.has(entry.key)) {
        errors.push({
          kind: 'duplicate-key',
          file: dict.file,
          line: entry.line,
          key: entry.key,
          message: `重复键 '${entry.key}'（${dict.name} 内首次出现于第 ${firstSeen.get(entry.key)} 行，本次出现于第 ${entry.line} 行；后者覆盖前者）`,
        })
      } else {
        firstSeen.set(entry.key, entry.line)
      }
    }
  }

  // 有效值：同一 key 以最后一次出现为准（与 JS 对象字面量语义一致）
  const effective = dict => {
    const map = new Map()
    for (const entry of dict.entries) map.set(entry.key, entry)
    return map
  }
  const zhMap = effective(zh)
  const enMap = effective(en)

  // ① 键集一致
  const missingInEn = [...zhMap.keys()].filter(k => !enMap.has(k))
  const missingInZh = [...enMap.keys()].filter(k => !zhMap.has(k))
  for (const key of missingInEn) {
    errors.push({
      kind: 'key-set-mismatch',
      file: zh.file,
      line: zhMap.get(key).line,
      key,
      message: `key '${key}' 只在 zh 字典里（en 缺失，英文用户会看到 key 本身）`,
    })
  }
  for (const key of missingInZh) {
    errors.push({
      kind: 'key-set-mismatch',
      file: en.file,
      line: enMap.get(key).line,
      key,
      message: `key '${key}' 只在 en 字典里（zh 缺失）`,
    })
  }

  // ② 引用必须存在；③ 未引用只告警
  const referenced = new Set()
  for (const ref of allRefs) {
    referenced.add(ref.key)
    if (!zhMap.has(ref.key) || !enMap.has(ref.key)) {
      const where = !zhMap.has(ref.key) && !enMap.has(ref.key) ? 'zh 与 en 都没有' : !zhMap.has(ref.key) ? 'zh 缺失' : 'en 缺失'
      errors.push({
        kind: 'missing-key',
        file: ref.file,
        line: ref.line,
        key: ref.key,
        message: `引用了不存在的 key '${ref.key}'（${ref.name}(…) 调用；${where}）`,
      })
    }
  }

  // ④ 值非空 + 占位符集合一致（只比较两本字典都有的 key）
  for (const key of zhMap.keys()) {
    const z = zhMap.get(key)
    const e = enMap.get(key)
    if (!e) continue
    for (const [lang, entry] of [
      ['zh', z],
      ['en', e],
    ]) {
      if (entry.value === null) {
        errors.push({
          kind: 'non-static-value',
          file: entry === z ? zh.file : en.file,
          line: entry.line,
          key,
          message: `${lang} 字典 key '${key}' 的值不是静态字符串，无法校验`,
        })
      } else if (String(entry.value).trim() === '') {
        errors.push({
          kind: 'empty-value',
          file: entry === z ? zh.file : en.file,
          line: entry.line,
          key,
          message: `${lang} 字典 key '${key}' 的值为空`,
        })
      }
    }
    if (z.value === null || e.value === null) continue
    const zhPh = placeholders(z.value)
    const enPh = placeholders(e.value)
    const onlyZh = [...zhPh].filter(p => !enPh.has(p))
    const onlyEn = [...enPh].filter(p => !zhPh.has(p))
    if (onlyZh.length || onlyEn.length) {
      errors.push({
        kind: 'placeholder-mismatch',
        file: en.file,
        line: e.line,
        key,
        message:
          `key '${key}' 的插值占位符不一致：` +
          `zh={${[...zhPh].join(',')}} en={${[...enPh].join(',')}}` +
          (onlyZh.length ? `；en 缺 {${onlyZh.join('},{')}}` : '') +
          (onlyEn.length ? `；zh 缺 {${onlyEn.join('},{')}}` : ''),
      })
    }
  }

  // ③ 未引用清单：区分「疑似动态构造」与「完全没出现（可能是死键）」
  //    - 字符串字面量直接出现过：可能是 `const hintKey = 'a'` 之类；
  //    - 作为拼接前缀出现过（`t('panel.' + key)`）：前缀以 `.` 结尾才算，
  //      避免 `'a' + x` 这种短前缀把大量 key 误判成动态。
  //    字典自身的 key token 不算「源码里出现」，否则每个 key 都会被判成动态。
  const dictKeyTokens = new Set()
  for (const dict of dicts) for (const entry of dict.entries) if (entry.keyToken) dictKeyTokens.add(entry.keyToken)
  const literalMentions = new Set()
  const concatPrefixes = new Set()
  for (const { tokens } of tokenized) {
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i]
      if (tk.type !== 'str' && tk.type !== 'tmpl') continue
      if (dictKeyTokens.has(tk)) continue
      literalMentions.add(tk.value)
      const next = tokens[i + 1]
      if (next && next.type === 'punct' && next.value === '+' && tk.value.endsWith('.') && tk.value.length >= 3) {
        concatPrefixes.add(tk.value)
      }
    }
  }
  for (const [key, entry] of zhMap) {
    if (referenced.has(key)) continue
    stats.unused++
    const mentioned = literalMentions.has(key) || [...concatPrefixes].some(prefix => key.startsWith(prefix) && key.length > prefix.length)
    warnings.push({
      kind: 'unused-key',
      file: zh.file,
      line: entry.line,
      key,
      message:
        `字典里存在但无静态引用：'${key}'（zh 第 ${entry.line} 行）` +
        (mentioned ? '；源码里有字符串出现或拼接前缀，可能是动态构造的 key，需人工确认' : '；源码里完全没有以字符串出现，可能是死键'),
    })
  }
  for (const d of allDynamic) {
    warnings.push({
      kind: 'dynamic-key',
      file: d.file,
      line: d.line,
      message: `动态 key 调用，无法静态校验：${d.name}(${d.preview}…)`,
    })
  }

  return { errors, warnings, stats }
}

/** 默认扫描仓库根目录（脚本上一级）。 */
function defaultRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

/** 读取 `src/client/*.js`（源码分片；不含构建产物 `src/client.js`）。 */
export function readClientSources(root) {
  const dir = path.join(root, 'src', 'client')
  const names = fs
    .readdirSync(dir)
    .filter(n => n.endsWith('.js'))
    .sort()
  return names.map(name => ({ file: path.posix.join('src', 'client', name), text: fs.readFileSync(path.join(dir, name), 'utf8') }))
}

/** 渲染可读报告。 */
export function formatI18nReport(report) {
  const lines = []
  const { errors, warnings, stats } = report
  lines.push('i18n 键一致性闸')
  lines.push(`扫描文件：${stats.files.length} 个（${stats.files.join(', ')}）`)
  for (const d of stats.dicts) lines.push(`字典：${d.name} = ${d.keys} 键（${d.file}:${d.line}）`)
  lines.push('')

  const byKind = kind => errors.filter(e => e.kind === kind)
  const mark = ok => (ok ? '✓' : '✗')

  const setMismatch = byKind('key-set-mismatch')
  lines.push(`${mark(setMismatch.length === 0)} zh / en 键集一致（zh ${stats.zhKeys} 键 · en ${stats.enKeys} 键）`)
  for (const e of setMismatch) lines.push(`  - ${e.file}:${e.line} ${e.message}`)

  const missing = byKind('missing-key')
  lines.push(`${mark(missing.length === 0)} 静态引用的 key 全部在字典中（静态引用 ${stats.staticRefs} 处）`)
  for (const e of missing) lines.push(`  - ${e.file}:${e.line} ${e.message}`)

  const dup = byKind('duplicate-key')
  lines.push(`${mark(dup.length === 0)} 同一字典对象内无重复键`)
  for (const e of dup) lines.push(`  - ${e.file} ${e.message}`)

  const valueProblems = [...byKind('empty-value'), ...byKind('non-static-value'), ...byKind('placeholder-mismatch')]
  lines.push(`${mark(valueProblems.length === 0)} zh / en 值非空且插值占位符一致`)
  for (const e of valueProblems) lines.push(`  - ${e.file}:${e.line} ${e.message}`)

  for (const e of byKind('dict-missing')) lines.push(`✗ ${e.message}`)
  for (const e of byKind('dict-duplicate-definition')) lines.push(`✗ ${e.message}`)

  lines.push('')
  lines.push(`⚠ 字典里存在但无静态引用：${stats.unused} 个（警告，不失败；动态构造的 key 也会落在这里）`)
  for (const w of warnings.filter(w => w.kind === 'unused-key')) lines.push(`  - ${w.key}：${w.message}`)
  lines.push(`⚠ 动态 key 调用：${stats.dynamicCalls} 处（警告，无法静态校验）`)
  for (const w of warnings.filter(w => w.kind === 'dynamic-key')) lines.push(`  - ${w.file}:${w.line} ${w.message}`)

  lines.push('')
  lines.push(
    errors.length === 0
      ? `结果：PASS（0 error / ${warnings.length} warning）`
      : `结果：FAIL（${errors.length} error / ${warnings.length} warning）`,
  )
  return lines.join('\n')
}

/** 解析 `--root <dir>`。 */
function parseArgs(argv) {
  const out = { root: defaultRoot() }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') out.root = path.resolve(argv[++i] ?? '.')
    else if (argv[i] === '--help' || argv[i] === '-h') out.help = true
    else throw new Error(`未知参数：${argv[i]}`)
  }
  return out
}

/** CLI 入口。 */
function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(String(err && err.message ? err.message : err))
    process.exit(2)
  }
  if (args.help) {
    console.log('用法：node scripts/verify-i18n-keys.mjs [--root <dir>]')
    return
  }
  let sources
  try {
    sources = readClientSources(args.root)
  } catch (err) {
    console.error(`✗ 读取 src/client/*.js 失败：${err && err.message ? err.message : err}`)
    process.exit(1)
  }
  const report = findI18nProblems(sources)
  console.log(formatI18nReport(report))
  process.exit(report.errors.length === 0 ? 0 : 1)
}

const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (invokedDirectly) main()
