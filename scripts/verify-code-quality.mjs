#!/usr/bin/env node
/**
 * 静态代码质量门禁（零外部依赖，只用 Node 标准库）。
 *
 * 扫描范围：
 *   - `src/**`（排除生成物 `src/client.js`、`src/client/86-merged-clients.js`）；
 *   - `scripts/**`、`bench/**`（`.js` / `.mjs`）；
 *   - `test/**`（`.js` / `.mjs`）**仅**做 `unused-import` 检查；用例里的 fixture
 *     字符串/临时脚本需要其余规则豁免，不套用 debugger/任务标记/eval/console 等规则，
 *     也不做顶层声明与语法检查（`node --test` 自己会加载并执行用例）。
 *
 * 判定规则（退出码：有 error → 1；只有 warning → 0；参数错误 → 2）：
 *   - syntax       独立模块经 `node --check` 通过。`src/client/*.js` 是拼接片段
 *                  （片段之间甚至共享跨文件块注释），单个片段不是独立模块；
 *                  它们由生成物 `src/client.js` 的语法检查兜底（构建漂移另有测试锁）。
 *   - unused-import `src/**` 静态 import 的本地绑定在代码/模板插值中至少被引用一次；
 *                  注释与普通字符串里的同名文字不算引用；副作用 import 不检查。
 *                  同一规则也覆盖 `scripts/**`、`bench/**` 与 `test/**`。
 *   - unused-declaration
 *                  非导出的顶层 `const/let/function` 在整个扫描集中无任何引用
 *                  （排除声明自身；导出、跨文件引用、模板插值、对象简写都算引用）。
 *                  不扫客户端源片段（`src/client/*.js`、`src/merged/<name>/client.js`）
 *                  与 `test/**`（用例夹具常含未使用声明/副作用初始化）：
 *                  片段会拼进同一作用域，且有并行改动，按单文件判定易误报。
 *   - no-debugger    禁止 `debugger` 语句。
 *   - todo-marker    注释中不得残留遗留任务标记。
 *   - no-tmp-path    `src/**` 不得硬编码 `/tmp/` 路径。
 *   - no-eval        `src/**` 不得运行时 `eval(...)` / `new Function(...)`。
 *   - no-console-log `src/**` 不得留裸 `console.log`；`src/host-services.js` 的
 *                    debug 出口与 `src/index.js` 明确的功能日志前缀在白名单里。
 *   - svg-data-uri / svg-aria-hidden
 *                    客户端源片段不得用 `data:image/svg+xml`；内联 `<svg>` 标签
 *                    必须带 `aria-hidden="true"`。
 *   - i18n-dead-key / i18n-missing-key
 *                    `src/client/10-i18n.js` 不得保留死键 `panel.purgedDirect`，
 *                    且 zh / en 两本字典都要保留动态使用的 `panel.all`。
 *   - dead-icon-constant
 *                    `src/merged/manager/client.js` 不得保留 `ICON_TRASH` /
 *                    `ICON_CHECK` 死常量。
 *   - trash-path-duplicate（WARN）
 *                    `TRASH_PATH` 存在多份不同字面量定义时只告警不失败。
 *
 * 输出格式：`[quality] <file>:<line> <rule>: <message>`。
 *
 * 用法：
 *   node scripts/verify-code-quality.mjs [--root <dir>] [--json] [--help]
 *
 * 测试可直接调用异步纯扫描入口 `scanCodeQuality({ root })`。
 *
 * @module scripts/verify-code-quality
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tokenize, tokenDepths } from './lib/scan-js.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 构建产物：不参与代码规则扫描（语法由构建测试与生成物检查覆盖）。 */
const EXCLUDED_GENERATED = new Set([
  'src/client.js',
  'src/client/86-merged-clients.js',
  'src/86-merged-clients.js',
])

/** 语法检查并发度：控制子进程数量，全仓扫描保持在秒级。 */
const SYNTAX_CONCURRENCY = 8
const SYNTAX_TIMEOUT_MS = 15000

/** `src/index.js` 中允许保留的明确功能日志（按消息前缀稳定匹配，不依赖行号）。 */
const ALLOWED_INDEX_LOG_RE =
  /^\[message-ops\] (?:tool registered: message_ops|session services: |probe failed: |captured services: |agent tool disabled|deferred purge swept:)/

/** 翻译字典 key：字符串字面量后紧跟冒号，且前一个 token 是 `{` 或 `,`。 */
function isDictionaryKeyToken(tokens, index) {
  const tk = tokens[index]
  if (!tk || (tk.type !== 'str' && tk.type !== 'tmpl')) return false
  const colon = tokens[index + 1]
  if (!colon || colon.type !== 'punct' || colon.value !== ':') return false
  const prev = tokens[index - 1]
  return !!(prev && prev.type === 'punct' && (prev.value === '{' || prev.value === ','))
}

function isClientSource(rel) {
  return /^src\/client\/[^/]+\.js$/.test(rel) || /^src\/merged\/[^/]+\/client\.js$/.test(rel)
}

function posixRelative(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/')
}

/** 收集待扫描文件（按相对路径排序，跨平台稳定）。 */
function listScanFiles(root) {
  const files = []
  const walk = dir => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.isFile() || !/\.m?js$/.test(entry.name)) continue
      const rel = posixRelative(root, full)
      if (EXCLUDED_GENERATED.has(rel)) continue
      files.push({ rel, abs: full })
    }
  }
  for (const sub of ['src', 'scripts', 'bench', 'test']) walk(path.join(root, sub))
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  return files
}

/** 轻量注释收集器：跳过字符串/模板字面量，只返回 `//` 与 `/* ... *\/` 注释。 */
function collectComments(src) {
  const comments = []
  const n = src.length
  let i = 0
  let line = 1
  while (i < n) {
    const c = src[i]
    if (c === '\n') {
      line++
      i++
      continue
    }
    if (c === '/' && src[i + 1] === '/') {
      const startLine = line
      let text = ''
      i += 2
      while (i < n && src[i] !== '\n') {
        text += src[i]
        i++
      }
      comments.push({ line: startLine, text })
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      const startLine = line
      let text = ''
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++
        text += src[i]
        i++
      }
      i += 2
      comments.push({ line: startLine, text })
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c
      i++
      while (i < n) {
        const d = src[i]
        if (d === '\\') {
          if (src[i + 1] === '\n') line++
          i += 2
          continue
        }
        if (d === '\n') line++
        if (d === quote) {
          i++
          break
        }
        i++
      }
      continue
    }
    i++
  }
  return comments
}

function checkDebuggerTokens(rel, tokens, errors) {
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i]
    if (tk.type !== 'id' || tk.value !== 'debugger') continue
    const prev = tokens[i - 1]
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue
    const next = tokens[i + 1]
    if (next && next.type === 'punct' && next.value === ':') continue
    errors.push({ file: rel, line: tk.line, rule: 'no-debugger', message: '禁止遗留 debugger 语句', severity: 'error' })
  }
}

function checkTodoMarkers(rel, text, errors) {
  for (const comment of collectComments(text)) {
    const markerRe = /\b(?:TODO|FIXME|XXX)\b/g
    let match
    while ((match = markerRe.exec(comment.text))) {
      const before = comment.text.slice(0, match.index)
      const line = comment.line + (before.match(/\n/g)?.length ?? 0)
      errors.push({ file: rel, line, rule: 'todo-marker', message: `注释中残留 ${match[0]} 标记`, severity: 'error' })
    }
  }
}

function checkUnusedImports(rel, tokens, errors) {
  const importIndexes = new Set()
  const bindings = []
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i]
    if (tk.type !== 'id' || tk.value !== 'import') continue
    const prev = tokens[i - 1]
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue
    const next = tokens[i + 1]
    if (!next) continue
    if (next.type === 'punct' && (next.value === '(' || next.value === '.')) continue
    if (next.type === 'str') {
      importIndexes.add(i)
      importIndexes.add(i + 1)
      i += 1
      continue
    }
    let j = i + 1
    const local = []
    if (tokens[j] && tokens[j].type === 'id' && tokens[j].value !== 'from') {
      local.push({ name: tokens[j].value, line: tokens[j].line })
      j++
      if (tokens[j] && tokens[j].type === 'punct' && tokens[j].value === ',') j++
    }
    if (tokens[j] && tokens[j].type === 'punct' && tokens[j].value === '*') {
      if (
        tokens[j + 1] &&
        tokens[j + 1].type === 'id' &&
        tokens[j + 1].value === 'as' &&
        tokens[j + 2] &&
        tokens[j + 2].type === 'id'
      ) {
        local.push({ name: tokens[j + 2].value, line: tokens[j + 2].line })
        j += 3
      } else {
        continue
      }
    } else if (tokens[j] && tokens[j].type === 'punct' && tokens[j].value === '{') {
      j++
      while (j < tokens.length && !(tokens[j].type === 'punct' && tokens[j].value === '}')) {
        const spec = tokens[j]
        if (spec.type === 'id' || spec.type === 'str') {
          const asTok = tokens[j + 1]
          if (
            asTok &&
            asTok.type === 'id' &&
            asTok.value === 'as' &&
            tokens[j + 2] &&
            tokens[j + 2].type === 'id'
          ) {
            local.push({ name: tokens[j + 2].value, line: tokens[j + 2].line })
            j += 3
          } else {
            if (spec.type === 'id') local.push({ name: spec.value, line: spec.line })
            j++
          }
        } else {
          j++
        }
        if (tokens[j] && tokens[j].type === 'punct' && tokens[j].value === ',') j++
      }
      if (tokens[j] && tokens[j].type === 'punct' && tokens[j].value === '}') j++
    }
    if (tokens[j] && tokens[j].type === 'id' && tokens[j].value === 'from') j++
    else continue
    if (!tokens[j] || tokens[j].type !== 'str') continue
    const end = j
    for (let k = i; k <= end; k++) importIndexes.add(k)
    for (const binding of local) bindings.push(binding)
    i = end
  }
  if (bindings.length === 0) return

  const counts = new Map()
  for (const binding of bindings) counts.set(binding.name, 0)
  for (let i = 0; i < tokens.length; i++) {
    if (importIndexes.has(i)) continue
    const tk = tokens[i]
    if (tk.type === 'id' && counts.has(tk.value)) {
      counts.set(tk.value, counts.get(tk.value) + 1)
    } else if (tk.type === 'tmpl') {
      for (const match of tk.value.matchAll(/[A-Za-z_$][\w$]*/g)) {
        if (counts.has(match[0])) counts.set(match[0], counts.get(match[0]) + 1)
      }
    }
  }
  for (const binding of bindings) {
    if ((counts.get(binding.name) ?? 0) === 0) {
      errors.push({
        file: rel,
        line: binding.line,
        rule: 'unused-import',
        message: `未使用的 import：${binding.name}`,
        severity: 'error',
      })
    }
  }
}

/** 声明前 3 个 token 内出现 `export` 即视为导出（覆盖 default/async 组合）。 */
function isExportedDeclaration(tokens, index) {
  for (let j = index - 1, steps = 0; steps < 3 && j >= 0; steps++, j--) {
    const tk = tokens[j]
    if (tk.type !== 'id') return false
    if (tk.value === 'export') return true
    if (tk.value !== 'default' && tk.value !== 'async') return false
  }
  return false
}

/**
 * 收集顶层简单声明：`const/let NAME = ...` 与 `function NAME(...)`。
 * 跳过长解构、匿名/具名函数表达式与导出声明（保守策略，避免误报）。
 */
function collectTopLevelDeclarations(rel, tokens, depths) {
  const declarations = []
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i]
    if (tk.type !== 'id' || depths[i] !== 0) continue
    if (tk.value === 'const' || tk.value === 'let') {
      if (isExportedDeclaration(tokens, i)) continue
      const name = tokens[i + 1]
      const after = tokens[i + 2]
      if (!name || name.type !== 'id') continue
      if (!after || after.type !== 'punct' || !['=', ';', ','].includes(after.value)) continue
      declarations.push({ rel, name: name.value, line: name.line, index: i + 1 })
      continue
    }
    if (tk.value !== 'function') continue
    if (isExportedDeclaration(tokens, i)) continue
    const prev = tokens[i - 1]
    if (prev && prev.type === 'punct' && prev.value !== '}' && prev.value !== ';') continue
    if (prev && prev.type === 'id' && prev.value === 'async') {
      const beforeAsync = tokens[i - 2]
      if (beforeAsync && beforeAsync.type === 'punct' && beforeAsync.value !== '}' && beforeAsync.value !== ';') {
        continue
      }
    }
    let j = i + 1
    if (tokens[j] && tokens[j].type === 'punct' && tokens[j].value === '*') j++
    const name = tokens[j]
    const paren = tokens[j + 1]
    if (!name || name.type !== 'id') continue
    if (!paren || paren.type !== 'punct' || paren.value !== '(') continue
    declarations.push({ rel, name: name.value, line: name.line, index: j })
  }
  return declarations
}

/** 全仓标识符使用表：每个文件的计数 + 名字出现过的文件集合（模板插值按标识符词法展开）。 */
function collectIdentifierUsage(sources) {
  const fileCounts = new Map()
  const filesByName = new Map()
  for (const [rel, entry] of sources) {
    const counts = new Map()
    const add = name => {
      counts.set(name, (counts.get(name) ?? 0) + 1)
      let files = filesByName.get(name)
      if (!files) {
        files = new Set()
        filesByName.set(name, files)
      }
      files.add(rel)
    }
    for (const tk of entry.tokens) {
      if (tk.type === 'id') add(tk.value)
      else if (tk.type === 'tmpl') {
        for (const match of tk.value.matchAll(/[A-Za-z_$][\w$]*/g)) add(match[0])
      }
    }
    fileCounts.set(rel, counts)
  }
  return { fileCounts, filesByName }
}

function checkUnusedDeclarations(sources, errors) {
  const { fileCounts, filesByName } = collectIdentifierUsage(sources)
  for (const [rel, entry] of sources) {
    if (isClientSource(rel) || rel.startsWith('test/')) continue
    const depths = tokenDepths(entry.tokens)
    for (const decl of collectTopLevelDeclarations(rel, entry.tokens, depths)) {
      const ownReferences = (fileCounts.get(rel)?.get(decl.name) ?? 0) - 1
      if (ownReferences > 0) continue
      let referencedElsewhere = false
      for (const other of filesByName.get(decl.name) ?? []) {
        if (other !== rel) {
          referencedElsewhere = true
          break
        }
      }
      if (referencedElsewhere) continue
      errors.push({
        file: rel,
        line: decl.line,
        rule: 'unused-declaration',
        message: `未使用的顶层声明：${decl.name}`,
        severity: 'error',
      })
    }
  }
}

function checkTmpPaths(rel, tokens, errors) {
  for (const tk of tokens) {
    if ((tk.type === 'str' || tk.type === 'tmpl') && tk.value.includes('/tmp/')) {
      errors.push({
        file: rel,
        line: tk.line,
        rule: 'no-tmp-path',
        message: '硬编码 /tmp/ 路径（应使用 os.tmpdir() 或可配置路径）',
        severity: 'error',
      })
    }
  }
}

function checkEvalUsage(rel, tokens, errors) {
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i]
    if (tk.type !== 'id') continue
    if (tk.value === 'eval') {
      const prev = tokens[i - 1]
      if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue
      const next = tokens[i + 1]
      if (next && next.type === 'punct' && next.value === '(') {
        errors.push({ file: rel, line: tk.line, rule: 'no-eval', message: '禁止运行时 eval(...)', severity: 'error' })
      }
    } else if (tk.value === 'new') {
      const name = tokens[i + 1]
      const paren = tokens[i + 2]
      if (
        name &&
        name.type === 'id' &&
        name.value === 'Function' &&
        paren &&
        paren.type === 'punct' &&
        paren.value === '('
      ) {
        errors.push({ file: rel, line: tk.line, rule: 'no-eval', message: '禁止运行时 new Function(...)', severity: 'error' })
      }
    }
  }
}

function checkConsoleLog(rel, tokens, errors) {
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i]
    if (tk.type !== 'id' || tk.value !== 'console') continue
    const dot = tokens[i + 1]
    const log = tokens[i + 2]
    const paren = tokens[i + 3]
    if (!dot || dot.type !== 'punct' || (dot.value !== '.' && dot.value !== '?.')) continue
    if (!log || log.type !== 'id' || log.value !== 'log') continue
    if (!paren || paren.type !== 'punct' || paren.value !== '(') continue
    if (rel === 'src/host-services.js') continue
    if (rel === 'src/index.js') {
      const arg = tokens[i + 4]
      if (arg && (arg.type === 'str' || arg.type === 'tmpl') && ALLOWED_INDEX_LOG_RE.test(arg.value)) continue
    }
    errors.push({
      file: rel,
      line: tk.line,
      rule: 'no-console-log',
      message: '裸 console.log（请改用受 DSH_MESSAGE_OPS_DEBUG 控制的日志或 console.warn）',
      severity: 'error',
    })
  }
}

function checkClientHygiene(rel, tokens, errors) {
  const dataUriRe = /data:image\/svg\+xml/i
  for (const tk of tokens) {
    if (tk.type !== 'str' && tk.type !== 'tmpl') continue
    const value = tk.value
    if (dataUriRe.test(value)) {
      errors.push({
        file: rel,
        line: tk.line,
        rule: 'svg-data-uri',
        message: '禁止 data:image/svg+xml data URI（内联 SVG 应使用字符串常量）',
        severity: 'error',
      })
    }
    const lower = value.toLowerCase()
    let at = lower.indexOf('<svg')
    while (at >= 0) {
      const nextChar = value[at + 4]
      if (nextChar !== undefined && /[a-z0-9_-]/i.test(nextChar)) {
        at = lower.indexOf('<svg', at + 4)
        continue
      }
      const close = value.indexOf('>', at)
      if (close < 0) {
        errors.push({
          file: rel,
          line: tk.line,
          rule: 'svg-aria-hidden',
          message: 'SVG 标签缺少 aria-hidden="true"（标签未闭合）',
          severity: 'error',
        })
        break
      }
      const tag = value.slice(at, close + 1)
      if (!/\baria-hidden\s*=\s*["']true["']/i.test(tag)) {
        errors.push({
          file: rel,
          line: tk.line,
          rule: 'svg-aria-hidden',
          message: `SVG 标签缺少 aria-hidden="true"：${tag.slice(0, 80)}`,
          severity: 'error',
        })
      }
      at = lower.indexOf('<svg', close + 1)
    }
  }
}

function checkI18n(rel, tokens, errors) {
  const keys = []
  for (let i = 0; i < tokens.length; i++) {
    if (isDictionaryKeyToken(tokens, i)) keys.push(tokens[i])
  }
  for (const tk of keys) {
    if (tk.value === 'panel.purgedDirect') {
      errors.push({
        file: rel,
        line: tk.line,
        rule: 'i18n-dead-key',
        message: 'i18n 残留死键 panel.purgedDirect',
        severity: 'error',
      })
    }
  }
  const allCount = keys.filter(tk => tk.value === 'panel.all').length
  if (allCount < 2) {
    errors.push({
      file: rel,
      line: 1,
      rule: 'i18n-missing-key',
      message: `10-i18n.js 必须在 zh/en 两本字典保留 panel.all（当前 ${allCount} 处）`,
      severity: 'error',
    })
  }
}

function checkManagerIcons(rel, tokens, errors) {
  const seen = new Set()
  const deadNames = new Set(['ICON_TRASH', 'ICON_CHECK'])
  for (const tk of tokens) {
    if (tk.type !== 'id' || !deadNames.has(tk.value) || seen.has(tk.value)) continue
    seen.add(tk.value)
    errors.push({
      file: rel,
      line: tk.line,
      rule: 'dead-icon-constant',
      message: `manager client 不应保留死常量 ${tk.value}`,
      severity: 'error',
    })
  }
}

function collectTrashPathDefinitions(rel, tokens, definitions) {
  for (let i = 0; i < tokens.length - 3; i++) {
    const tk = tokens[i]
    if (tk.type !== 'id' || tk.value !== 'TRASH_PATH') continue
    const prev = tokens[i - 1]
    const eq = tokens[i + 1]
    const value = tokens[i + 2]
    if (!prev || prev.type !== 'id' || !['const', 'let', 'var'].includes(prev.value)) continue
    if (!eq || eq.type !== 'punct' || eq.value !== '=') continue
    if (!value || (value.type !== 'str' && value.type !== 'tmpl')) continue
    definitions.push({ file: rel, line: tk.line, value: value.value })
  }
}

function checkTrashPathDuplicates(definitions, warnings) {
  if (definitions.length < 2) return
  const distinct = new Set(definitions.map(d => d.value))
  if (distinct.size < 2) return
  const where = definitions.map(d => `${d.file}:${d.line}`).join(', ')
  warnings.push({
    file: definitions[0].file,
    line: definitions[0].line,
    rule: 'trash-path-duplicate',
    message: `TRASH_PATH 存在 ${definitions.length} 处不同定义：${where}（建议收敛到共享常量）`,
    severity: 'warning',
  })
}

function checkSyntaxOne(rel, abs, cwd) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--check', abs], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: SYNTAX_TIMEOUT_MS,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (code, error) => {
      if (settled) return
      settled = true
      resolve({ rel, abs, code, error, stdout, stderr })
    }
    child.stdout.on('data', chunk => {
      stdout += chunk
    })
    child.stderr.on('data', chunk => {
      stderr += chunk
    })
    child.on('error', error => finish(null, error))
    child.on('close', (code, signal) => finish(code, signal ? new Error(`signal ${signal}`) : null))
  })
}

function syntaxViolationFromResult(result) {
  if (result.code === 0 && !result.error) return null
  const output = (result.stderr || result.stdout || '').trim()
  const outputLines = output.split(/\r?\n/).filter(line => line.trim() !== '')
  let line = 1
  for (const candidate of outputLines) {
    const match = /:(\d+)\s*$/.exec(candidate)
    if (match) {
      line = Number(match[1])
      break
    }
  }
  const firstLine = outputLines[0] ?? ''
  const detail = result.error
    ? result.error.message
    : firstLine.split(result.abs).join(result.rel)
  return {
    file: result.rel,
    line,
    rule: 'syntax',
    message: `node --check 失败：${detail}`,
    severity: 'error',
  }
}

async function runSyntaxChecks(root, targets) {
  const violations = []
  let next = 0
  const worker = async () => {
    while (true) {
      const index = next++
      if (index >= targets.length) return
      const target = targets[index]
      const result = await checkSyntaxOne(target.rel, target.abs, root)
      const violation = syntaxViolationFromResult(result)
      if (violation) violations.push(violation)
    }
  }
  const workerCount = Math.min(SYNTAX_CONCURRENCY, targets.length)
  await Promise.all(Array.from({ length: workerCount }, worker))
  return violations
}

function sortViolations(list) {
  return list.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.rule.localeCompare(b.rule) ||
      a.message.localeCompare(b.message),
  )
}

/**
 * 扫描一个仓库根目录并返回结构化结果。
 * @param {{root?: string}} [options]
 * @returns {Promise<{ok: boolean, root: string, files: string[], errors: object[], warnings: object[], stats: object}>}
 */
export async function scanCodeQuality(options = {}) {
  const root = path.resolve(String(options.root ?? REPO_ROOT))
  let rootStat
  try {
    rootStat = fs.statSync(root)
  } catch {
    throw new Error(`root is not a directory: ${root}`)
  }
  if (!rootStat.isDirectory()) throw new Error(`root is not a directory: ${root}`)

  const files = listScanFiles(root)
  const errors = []
  const warnings = []
  const sources = new Map()
  for (const file of files) {
    try {
      const text = fs.readFileSync(file.abs, 'utf8')
      if (file.rel.startsWith('test/')) {
        if (!/\bimport\b/.test(text)) continue
        checkUnusedImports(file.rel, tokenize(text), errors)
        continue
      }
      sources.set(file.rel, { text, tokens: tokenize(text) })
    } catch (error) {
      errors.push({
        file: file.rel,
        line: 1,
        rule: 'read-error',
        message: `无法读取文件：${error && error.message ? error.message : String(error)}`,
        severity: 'error',
      })
    }
  }

  const syntaxTargets = files.filter(
    file => !file.rel.startsWith('src/client/') && !file.rel.startsWith('test/'),
  )
  const clientBundle = path.join(root, 'src', 'client.js')
  if (fs.existsSync(clientBundle) && fs.statSync(clientBundle).isFile()) {
    syntaxTargets.push({ rel: 'src/client.js', abs: clientBundle })
  }
  const syntaxPromise = runSyntaxChecks(root, syntaxTargets)

  const trashPathDefinitions = []
  for (const [rel, entry] of sources) {
    const { text, tokens } = entry
    checkUnusedImports(rel, tokens, errors)
    if (rel.startsWith('src/')) {
      checkTmpPaths(rel, tokens, errors)
      checkEvalUsage(rel, tokens, errors)
      checkConsoleLog(rel, tokens, errors)
    }
    if (isClientSource(rel)) checkClientHygiene(rel, tokens, errors)
    if (rel === 'src/client/10-i18n.js') checkI18n(rel, tokens, errors)
    if (rel === 'src/merged/manager/client.js') checkManagerIcons(rel, tokens, errors)
    checkDebuggerTokens(rel, tokens, errors)
    checkTodoMarkers(rel, text, errors)
    collectTrashPathDefinitions(rel, tokens, trashPathDefinitions)
  }
  checkUnusedDeclarations(sources, errors)
  checkTrashPathDuplicates(trashPathDefinitions, warnings)

  const syntaxViolations = await syntaxPromise
  errors.push(...syntaxViolations)
  sortViolations(errors)
  sortViolations(warnings)

  return {
    ok: errors.length === 0,
    root,
    files: files.map(file => file.rel),
    errors,
    warnings,
    stats: {
      files: files.length,
      syntaxChecked: syntaxTargets.length,
      errors: errors.length,
      warnings: warnings.length,
    },
  }
}

/**
 * 生成 CLI 文本输出。
 * @param {Awaited<ReturnType<typeof scanCodeQuality>>} report
 * @returns {string}
 */
export function formatQualityReport(report) {
  const lines = []
  for (const violation of report.errors) {
    lines.push(`[quality] ${violation.file}:${violation.line} ${violation.rule}: ${violation.message}`)
  }
  for (const warning of report.warnings) {
    lines.push(`[quality] ${warning.file}:${warning.line} ${warning.rule}: ${warning.message} (warning)`)
  }
  lines.push(
    `[quality] summary: ${report.errors.length} error, ${report.warnings.length} warning, ${report.stats.files} files scanned`,
  )
  return lines.join('\n')
}

const HELP = [
  'usage: node scripts/verify-code-quality.mjs [--root <dir>] [--json] [--help]',
  '',
  'rules: syntax, unused-import, unused-declaration, no-debugger, todo-marker, no-tmp-path, no-eval,',
  '       no-console-log, svg-data-uri, svg-aria-hidden, i18n-dead-key,',
  '       i18n-missing-key, dead-icon-constant, trash-path-duplicate (warning)',
  'exit:  0 ok (warnings allowed), 1 lint errors, 2 usage error',
].join('\n')

function parseArgs(argv) {
  const args = { root: REPO_ROOT, json: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--json') {
      args.json = true
    } else if (arg === '--root') {
      const value = argv[++i]
      if (!value || value.startsWith('--')) throw new Error('missing value for --root')
      args.root = path.resolve(value)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return args
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error && error.message ? error.message : String(error))
    process.exitCode = 2
    return
  }
  if (args.help) {
    console.log(HELP)
    process.exitCode = 0
    return
  }
  let report
  try {
    report = await scanCodeQuality({ root: args.root })
  } catch (error) {
    console.error(error && error.message ? error.message : String(error))
    process.exitCode = 2
    return
  }
  if (args.json) console.log(JSON.stringify(report, null, 2))
  else console.log(formatQualityReport(report))
  process.exitCode = report.errors.length === 0 ? 0 : 1
}

const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (invokedDirectly) await main()
