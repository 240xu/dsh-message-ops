#!/usr/bin/env node
/**
 * 端点文档一致性闸。
 *
 * 背景：README 的「## 端点」表是调用方唯一的接口文档；实际路由注册在
 * `src/index.js`（`host.register({ kind:'exact', path:'/api/message-ops/…', handler })`，
 * 方法校验写在 handler 里，`sessionAction('/api/…', …)` 是共享注册辅助函数），以及
 * 合并路由 `src/merged/manager/index.js`（`webServer.register({ kind:'prefix',
 * path:'/session-manager/api' })` + 文件内 `API_METHODS` 白名单，方法写在路径末尾）。
 * 两边人肉同步会漂：0.53–0.54 就出现过 `/text` 契约过期。
 *
 * 判定规则（退出码：有 error → 1；只有 warning → 0）：
 *   ① ERROR  README 表里的每个「方法 + 路径」都必须真实注册。
 *   ② ERROR  `src/index.js` 里真实注册的每条路由都必须在 README 出现。
 *   ③ ERROR  路径里声明的查询参数与 handler 实际读取的查询参数集合必须一致。
 *            判定规则（刻意写死，避免误报/漏报靠感觉）：
 *            - README 路径里声明的每个参数，handler 必须用 `searchParams.get('x')` 读取；
 *            - handler 读取的每个参数，必须「在 README 路径里声明」；
 *            - 唯一例外：参数在**该行说明文字**里以 `x=`（或 `` `x` ``）形式记录，
 *              视为已文档化 —— 用于可选参数写在正文里的情况
 *              （如 `/messages` 的 `&view=compact` 写在说明列而不是路径列）。
 *            - POST 请求体参数不在本闸范围（README 在说明列用 `{…}` 记录）。
 *   ④ WARN   方法无法从 handler 静态判定（没有 `req.method` 校验）→ 按「任意方法」放行。
 *   ⑤ WARN   注册路径不是字面量（变量/参数）→ 无法校验，列出位置供人工确认。
 *            同文件辅助函数（`sessionAction('…')`）按调用点字面量还原，不算动态。
 *   ⑥ ERROR  `src/merged/**` 的 prefix 路由（`/session-manager/api`）必须在 README
 *            出现；README 该行说明必须用反引号列出 `API_METHODS` 的每个方法，
 *            源码新增方法而 README 未记录同样报错。
 *
 * 用法：
 *   node scripts/verify-endpoint-docs.mjs [--root <dir>]
 *
 * 测试通过 `findEndpointDocProblems({ readmeText, indexSource })` 直接调用纯函数。
 *
 * @module scripts/verify-endpoint-docs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tokenize, matchBracket, tokenDepths, declarationRegion } from './lib/scan-js.mjs'

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

/** README 里「## 端点」这一节的标题行。 */
const SECTION_HEADING_RE = /^##\s+端点\s*$/
/** 下一个一/二级标题（`###` 不算，端点表后面紧跟 `### 0.x` 小节）。 */
const NEXT_HEADING_RE = /^#{1,2}\s/

const escapeRegExp = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 解析 README 的「## 端点」markdown 表。
 *
 * @param {string} readmeText
 * @returns {{rows: Array<{method: string, path: string, declared: Set<string>, description: string, line: number}>, sectionLine: number}}
 */
export function parseReadmeEndpoints(readmeText) {
  const lines = String(readmeText).split('\n')
  const headingIndex = lines.findIndex(line => SECTION_HEADING_RE.test(line))
  if (headingIndex < 0) return { rows: [], sectionLine: 0 }

  const rows = []
  for (let i = headingIndex + 1; i < lines.length; i++) {
    const line = lines[i]
    if (NEXT_HEADING_RE.test(line)) break
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) continue

    let cells = trimmed.split('|')
    if (cells.length && cells[0].trim() === '') cells = cells.slice(1)
    if (cells.length && cells[cells.length - 1].trim() === '') cells = cells.slice(0, -1)
    cells = cells.map(c => c.trim())
    if (cells.length < 2) continue
    if (cells.every(c => /^:?-{2,}:?$/.test(c) || c === '')) continue // 分隔行
    if (cells[0] === '方法' || cells[1] === '路径') continue // 表头

    const method = cells[0].toUpperCase()
    if (!HTTP_METHODS.has(method)) continue
    const pathCell = cells[1].replace(/`/g, '').trim()
    if (!pathCell.startsWith('/')) continue
    const questionIndex = pathCell.indexOf('?')
    const routePath = questionIndex < 0 ? pathCell : pathCell.slice(0, questionIndex)
    const query = questionIndex < 0 ? '' : pathCell.slice(questionIndex + 1)
    const declared = new Set(
      query
        .split('&')
        .map(part => part.split('=')[0].trim())
        .filter(Boolean),
    )
    rows.push({ method, path: routePath, declared, description: cells.slice(2).join(' | '), line: i + 1 })
  }
  return { rows, sectionLine: headingIndex + 1 }
}

/** 从一段 handler token 里读 `req.method` 比较，得到允许的方法集合（空 = 未判定）。 */
function methodsFromRegion(tokens) {
  const allowed = new Set()
  const denied = new Set()
  for (let i = 0; i < tokens.length - 4; i++) {
    if (tokens[i].type !== 'id' || tokens[i].value !== 'req') continue
    if (tokens[i + 1].type !== 'punct' || tokens[i + 1].value !== '.') continue
    if (tokens[i + 2].type !== 'id' || tokens[i + 2].value !== 'method') continue
    const op = tokens[i + 3]
    const literal = tokens[i + 4]
    if (op.type !== 'punct' || literal.type !== 'str') continue
    if (op.value === '!==' || op.value === '!=') allowed.add(literal.value.toUpperCase())
    else if (op.value === '===' || op.value === '==') denied.add(literal.value.toUpperCase())
  }
  if (allowed.size) return [...allowed]
  if (denied.size) {
    // `req.method === 'GET'` 之后仍有逻辑：视为「只接受 GET」以外的未知，交给人工
    return []
  }
  return []
}

/** 从一段 handler token 里读 `searchParams.get('x')`，得到查询参数集合。 */
function queryParamsFromRegion(tokens) {
  const params = new Set()
  for (let i = 0; i < tokens.length - 4; i++) {
    if (tokens[i].type !== 'id' || tokens[i].value !== 'searchParams') continue
    if (tokens[i + 1].type !== 'punct' || tokens[i + 1].value !== '.') continue
    if (tokens[i + 2].type !== 'id' || tokens[i + 2].value !== 'get') continue
    if (tokens[i + 3].type !== 'punct' || tokens[i + 3].value !== '(') continue
    if (tokens[i + 4].type === 'str') params.add(tokens[i + 4].value)
  }
  return [...params]
}

/** 把一段声明/表达式收窄到「第一个 `=> { … }` 函数体」；找不到就原样返回。 */
function narrowToFirstArrowBlock(tokens) {
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i].type !== 'punct' || tokens[i].value !== '=>') continue
    if (tokens[i + 1].type !== 'punct' || tokens[i + 1].value !== '{') continue
    const end = matchBracket(tokens, i + 1)
    if (end < 0) continue
    return tokens.slice(i + 1, end + 1)
  }
  return tokens
}

/** 找同名声明（`const <name> =`），返回声明区间下标；找不到返回 null。 */
function findDeclaration(tokens, depths, nameIndex, name) {
  for (let i = nameIndex - 1; i >= 0; i--) {
    const tk = tokens[i]
    if (tk.type !== 'id' || tk.value !== name) continue
    const prev = tokens[i - 1]
    if (!prev || prev.type !== 'id' || !['const', 'let', 'var'].includes(prev.value)) continue
    const next = tokens[i + 1]
    if (!next || next.type !== 'punct' || next.value !== '=') continue
    return declarationRegion(tokens, depths, i)
  }
  return null
}

/**
 * 解析 `src/index.js` 里真实注册的路由。
 *
 * 识别两种注册形态：
 *   1. `host.register({ kind:'exact', path:'/api/…', handler })` —— 路径是字面量；
 *   2. `helper('/api/…', …)` —— helper 是同文件里含 `host.register` 的注册辅助函数
 *      （当前是 `sessionAction`），路径取调用点字面量，方法/查询参数取 helper 体内 handler。
 *
 * @param {string} indexSource
 * @returns {{routes: Array<{path: string, methods: string[], params: string[], line: number}>, dynamic: Array<{line: number}>}}
 */
export function parseRegisteredRoutes(indexSource) {
  const tokens = tokenize(indexSource)
  const depths = tokenDepths(tokens)
  const routes = []
  const dynamic = []
  /** 已由调用点字面量还原的辅助函数声明区间（用于消掉「动态路径」告警）。 */
  const helperRegions = []
  /** 直接包 `host.register` 的局部辅助函数声明（如 0.80.10 的 registerRoute wrapper）。 */
  const directRegisterHelpers = new Map()
  for (let i = 1; i < tokens.length - 1; i++) {
    if (tokens[i].type !== 'id') continue
    const prev = tokens[i - 1]
    if (!prev || prev.type !== 'id' || !['const', 'let', 'var'].includes(prev.value)) continue
    if (tokens[i + 1].type !== 'punct' || tokens[i + 1].value !== '=') continue
    const decl = declarationRegion(tokens, depths, i)
    if (!decl) continue
    const declTokens = tokens.slice(decl.start, decl.end)
    let hasHostRegister = false
    for (let k = 0; k < declTokens.length - 2; k++) {
      if (
        declTokens[k].type === 'id' &&
        declTokens[k].value === 'host' &&
        declTokens[k + 1].value === '.' &&
        declTokens[k + 2].type === 'id' &&
        declTokens[k + 2].value === 'register'
      ) {
        hasHostRegister = true
        break
      }
    }
    if (hasHostRegister) directRegisterHelpers.set(tokens[i].value, decl)
  }
  const isRegisterHelperDecl = declTokens => {
    for (let k = 0; k < declTokens.length - 2; k++) {
      const tk = declTokens[k]
      if (tk.type === 'id' && tk.value === 'host' && declTokens[k + 1].value === '.' && declTokens[k + 2].value === 'register') {
        return true
      }
      if (tk.type === 'id' && directRegisterHelpers.has(tk.value) && declTokens[k + 1]?.value === '(') return true
    }
    return false
  }

  // 1) host.register({ … })
  for (let i = 0; i < tokens.length - 3; i++) {
    if (tokens[i].type !== 'id' || tokens[i].value !== 'host') continue
    if (tokens[i + 1].type !== 'punct' || tokens[i + 1].value !== '.') continue
    if (tokens[i + 2].type !== 'id' || tokens[i + 2].value !== 'register') continue
    if (tokens[i + 3].type !== 'punct' || tokens[i + 3].value !== '(') continue
    const parenIndex = i + 3
    const closeParen = matchBracket(tokens, parenIndex)
    if (closeParen < 0) continue
    const argTokens = tokens.slice(parenIndex + 1, closeParen)
    const propDepth = depths[parenIndex + 1] + 1 // `{` 之后是属性层
    const propIndices = []
    for (let k = parenIndex + 1; k < closeParen; k++) {
      if (depths[k] === propDepth && tokens[k].type === 'id' && (tokens[k].value === 'path' || tokens[k].value === 'handler')) {
        propIndices.push(k)
      }
    }
    const readProp = name => {
      const at = propIndices.find(k => tokens[k].value === name)
      if (at === undefined) return null
      if (tokens[at + 1].type !== 'punct' || tokens[at + 1].value !== ':') return null
      const out = []
      for (let k = at + 2; k < closeParen; k++) {
        if (depths[k] === propDepth && tokens[k].type === 'punct' && (tokens[k].value === ',' || tokens[k].value === '}')) break
        out.push(tokens[k])
      }
      return out
    }
    const pathTokens = readProp('path')
    const handlerTokens = readProp('handler')
    if (!pathTokens || pathTokens.length !== 1 || pathTokens[0].type !== 'str') {
      dynamic.push({ tokenIndex: i, line: tokens[i].line })
      continue
    }
    let region = argTokens
    if (handlerTokens && handlerTokens.length) {
      const first = handlerTokens[0]
      if (first.type === 'id' && first.value === 'async') {
        region = handlerTokens
      } else if (first.type === 'punct' && first.value === '(') {
        region = handlerTokens
      } else if (first.type === 'id') {
        const decl = findDeclaration(tokens, depths, i, first.value)
        if (decl) region = narrowToFirstArrowBlock(tokens.slice(decl.start, decl.end))
      }
    }
    routes.push({
      path: pathTokens[0].value,
      methods: methodsFromRegion(region),
      params: queryParamsFromRegion(region),
      line: tokens[i].line,
      kind: 'register',
    })
  }

  // 2) 同文件注册辅助函数的调用点：helper('/api/…', …)
  const helperCache = new Map()
  for (let i = 0; i < tokens.length - 2; i++) {
    if (tokens[i].type !== 'id') continue
    if (tokens[i + 1].type !== 'punct' || tokens[i + 1].value !== '(') continue
    if (tokens[i + 2].type !== 'str' || !tokens[i + 2].value.startsWith('/')) continue
    const name = tokens[i].value
    if (name === 'register' || name === 'require' || name === 'import') continue
    if (!helperCache.has(name)) helperCache.set(name, findDeclaration(tokens, depths, i, name))
    const decl = helperCache.get(name)
    if (!decl) continue
    const declTokens = tokens.slice(decl.start, decl.end)
    // 只认「helper 体里有 host.register（或调用直接注册 helper）」的辅助函数，
    // 避免把普通函数调用当路由。
    if (!isRegisterHelperDecl(declTokens)) continue
    const body = narrowToFirstArrowBlock(declTokens)
    routes.push({
      path: tokens[i + 2].value,
      methods: methodsFromRegion(body),
      params: queryParamsFromRegion(body),
      line: tokens[i].line,
      kind: 'helper-call',
    })
    helperRegions.push(decl)
  }

  // 3) 对象字面量 wrapper 调用：helper({ kind:'exact', path:'/api/…', handler })
  //    0.80.10 起主插件路由经 registerRoute(spec) 包一层（GET 带 body 统一
  //    Connection: close），因此路径/方法从 wrapper 调用点的对象字面量读取。
  const wrapperCallCache = new Map()
  for (let i = 0; i < tokens.length - 3; i++) {
    if (tokens[i].type !== 'id') continue
    if (tokens[i + 1].type !== 'punct' || tokens[i + 1].value !== '(') continue
    if (tokens[i + 2].type !== 'punct' || tokens[i + 2].value !== '{') continue
    const name = tokens[i].value
    if (name === 'register' || name === 'require' || name === 'import') continue
    if (!wrapperCallCache.has(name)) wrapperCallCache.set(name, findDeclaration(tokens, depths, i, name))
    const decl = wrapperCallCache.get(name)
    if (!decl) continue
    const declTokens = tokens.slice(decl.start, decl.end)
    if (!isRegisterHelperDecl(declTokens)) continue
    const objectOpen = i + 2
    const closeBrace = matchBracket(tokens, objectOpen)
    if (closeBrace < 0) continue
    const propDepth = depths[objectOpen] + 1
    const propIndices = []
    for (let k = objectOpen + 1; k < closeBrace; k++) {
      if (depths[k] === propDepth && tokens[k].type === 'id' && (tokens[k].value === 'path' || tokens[k].value === 'handler')) {
        propIndices.push(k)
      }
    }
    const readProp = propName => {
      const at = propIndices.find(k => tokens[k].value === propName)
      if (at === undefined) return null
      if (tokens[at + 1].type !== 'punct' || tokens[at + 1].value !== ':') return null
      const out = []
      for (let k = at + 2; k < closeBrace; k++) {
        if (depths[k] === propDepth && tokens[k].type === 'punct' && (tokens[k].value === ',' || tokens[k].value === '}')) break
        out.push(tokens[k])
      }
      return out
    }
    const pathTokens = readProp('path')
    const handlerTokens = readProp('handler')
    // 该调用点无论路径是否字面量，都说明 wrapper 声明（以及声明内嵌的
    // `host.register({...spec})`）被实际使用；inner 的动态告警由 helperRegions
    // 抑制，真无法还原的调用点在下方单独记录，避免被同文件其它字面量调用掩盖。
    helperRegions.push(decl)
    if (!pathTokens || pathTokens.length !== 1 || pathTokens[0].type !== 'str') {
      dynamic.push({ tokenIndex: i, line: tokens[i].line })
      continue
    }
    let region = handlerTokens || []
    if (handlerTokens && handlerTokens.length) {
      const first = handlerTokens[0]
      if (first.type === 'id' && first.value !== 'async') {
        const hdecl = findDeclaration(tokens, depths, i, first.value)
        if (hdecl) region = narrowToFirstArrowBlock(tokens.slice(hdecl.start, hdecl.end))
      }
    }
    routes.push({
      path: pathTokens[0].value,
      methods: methodsFromRegion(region),
      params: queryParamsFromRegion(region),
      line: tokens[i].line,
      kind: 'wrapper-call',
    })
  }

  // 被辅助函数调用点还原过的动态路径注册不再重复告警：只保留「真没还原出来」的
  const unexplained = dynamic.filter(d => !helperRegions.some(r => d.tokenIndex >= r.start && d.tokenIndex < r.end))
  return { routes, dynamic: unexplained.map(d => ({ line: d.line })) }
}

/** 找同名 `function <name>(…) { … }` 的函数体 token 区间；找不到返回 null。 */
function findFunctionRegion(tokens, name) {
  for (let i = 0; i < tokens.length - 2; i++) {
    if (tokens[i].type !== 'id' || tokens[i].value !== 'function') continue
    if (tokens[i + 1].type !== 'id' || tokens[i + 1].value !== name) continue
    let paramOpen = -1
    for (let k = i + 2; k < tokens.length; k++) {
      if (tokens[k].type === 'punct' && tokens[k].value === '(') {
        paramOpen = k
        break
      }
      if (tokens[k].type === 'punct' && tokens[k].value !== '(') break
    }
    if (paramOpen < 0) return null
    const paramClose = matchBracket(tokens, paramOpen)
    if (paramClose < 0) return null
    let bodyOpen = -1
    for (let k = paramClose + 1; k < tokens.length; k++) {
      if (tokens[k].type === 'punct' && tokens[k].value === '{') {
        bodyOpen = k
        break
      }
      if (tokens[k].type === 'punct' && tokens[k].value !== ')') break
    }
    if (bodyOpen < 0) return null
    const bodyEnd = matchBracket(tokens, bodyOpen)
    if (bodyEnd < 0) return null
    return tokens.slice(bodyOpen, bodyEnd + 1)
  }
  return null
}

/** 读 `const API_METHODS = new Set([...])` 里的字符串方法表；找不到返回 null。 */
function apiMethodsFromTokens(tokens) {
  for (let i = 0; i < tokens.length - 3; i++) {
    if (tokens[i].type !== 'id' || tokens[i].value !== 'API_METHODS') continue
    const prev = tokens[i - 1]
    const next = tokens[i + 1]
    if (!prev || !['const', 'let', 'var'].includes(prev.value)) continue
    if (!next || next.type !== 'punct' || next.value !== '=') continue
    let open = -1
    for (let k = i + 2; k < tokens.length; k++) {
      if (tokens[k].type === 'punct' && tokens[k].value === '[') {
        open = k
        break
      }
      if (tokens[k].type === 'punct' && (tokens[k].value === ';' || tokens[k].value === '}')) break
    }
    if (open < 0) return null
    const close = matchBracket(tokens, open)
    if (close < 0) return null
    const methods = []
    for (let k = open + 1; k < close; k++) {
      if (tokens[k].type === 'str' && tokens[k].value !== '') methods.push(tokens[k].value)
    }
    return [...new Set(methods)]
  }
  return null
}

/** 读一个 `register({ … })` 调用点里的属性 token（只读顶层属性）。 */
function readRegisterProps(tokens, depths, parenIndex) {
  const closeParen = matchBracket(tokens, parenIndex)
  if (closeParen < 0) return null
  const propDepth = depths[parenIndex + 1] + 1
  const propIndices = []
  for (let k = parenIndex + 1; k < closeParen; k++) {
    if (depths[k] === propDepth && tokens[k].type === 'id') {
      const next = tokens[k + 1]
      if (next && next.type === 'punct' && next.value === ':') propIndices.push(k)
    }
  }
  const readProp = name => {
    const at = propIndices.find(k => tokens[k].value === name)
    if (at === undefined) return null
    const out = []
    for (let k = at + 2; k < closeParen; k++) {
      if (depths[k] === propDepth && tokens[k].type === 'punct' && (tokens[k].value === ',' || tokens[k].value === '}')) break
      out.push(tokens[k])
    }
    return out
  }
  return { closeParen, readProp }
}

/**
 * 解析 `src/merged/**` 里的 HTTP 路由注册（`webServer.register`）。
 *
 * 合并路由没有独立插件入口：`webServer.register({ kind:'prefix', path:
 * '/session-manager/api' })` 只注册前缀，真实方法在 `API_METHODS` 白名单里，
 * 由 handler 按路径末尾分发。这里把 prefix 路由还原成 `{ path, methods,
 * apiMethods }`，供 README 覆盖率校验；`ctx.tools.register` / `ctx.slots.register`
 * 不是 HTTP 路由，不扫描。
 *
 * @param {string} source merged 文件源码
 * @param {string} [file] 文件名（报错定位）
 * @returns {{routes: Array<{path: string, methods: string[], params: string[], line: number, kind: string, apiMethods: string[]|null, file: string}>, dynamic: Array<{line: number}>}}
 */
export function parseMergedRoutes(source, file = 'src/merged/manager/index.js') {
  const tokens = tokenize(source)
  const depths = tokenDepths(tokens)
  const apiMethods = apiMethodsFromTokens(tokens)
  const routes = []
  const dynamic = []

  for (let i = 0; i < tokens.length - 4; i++) {
    if (tokens[i].type !== 'id' || tokens[i].value !== 'webServer') continue
    if (tokens[i + 1].type !== 'punct' || tokens[i + 1].value !== '.') continue
    if (tokens[i + 2].type !== 'id' || tokens[i + 2].value !== 'register') continue
    if (tokens[i + 3].type !== 'punct' || tokens[i + 3].value !== '(') continue
    const parsed = readRegisterProps(tokens, depths, i + 3)
    if (!parsed) continue
    const kindTokens = parsed.readProp('kind')
    const pathTokens = parsed.readProp('path')
    const handlerTokens = parsed.readProp('handler')
    const kind = kindTokens && kindTokens.length === 1 && kindTokens[0].type === 'str' ? kindTokens[0].value : ''
    if (!pathTokens || pathTokens.length !== 1 || pathTokens[0].type !== 'str') {
      dynamic.push({ line: tokens[i].line })
      continue
    }
    if (kind !== 'prefix' && kind !== 'exact') {
      dynamic.push({ line: tokens[i].line })
      continue
    }
    let region = null
    if (handlerTokens && handlerTokens.length) {
      const first = handlerTokens[0]
      if (first.type === 'id') {
        region = findFunctionRegion(tokens, first.value)
      }
    }
    // prefix 的方法校验通常在 handler 调用的 `handleRequest` 里；退到整文件扫描。
    const methodRegion = region ?? tokens
    const methods = methodsFromRegion(methodRegion.length ? methodRegion : tokens)
    routes.push({
      path: pathTokens[0].value,
      methods,
      params: queryParamsFromRegion(methodRegion),
      line: tokens[i].line,
      kind: kind === 'prefix' ? 'merged-prefix' : 'merged-exact',
      apiMethods: kind === 'prefix' ? apiMethods : null,
      file,
    })
  }
  return { routes, dynamic }
}

/**
 * 纯函数：比较 README 端点表与 `src/index.js` 实际注册，返回差异清单。
 *
 * @param {{readmeText: string, indexSource: string, readmeFile?: string, indexFile?: string, mergedSources?: Array<{file: string, text: string}>}} input
 * @returns {{errors: Array<object>, warnings: Array<object>, stats: object}}
 */
export function findEndpointDocProblems(input) {
  const readmeFile = input.readmeFile ?? 'README.md'
  const indexFile = input.indexFile ?? 'src/index.js'
  const mergedSources = Array.isArray(input.mergedSources) ? input.mergedSources : []
  const errors = []
  const warnings = []

  const { rows, sectionLine } = parseReadmeEndpoints(input.readmeText)
  const base = parseRegisteredRoutes(input.indexSource)
  const routes = base.routes.map(route => ({ ...route, file: indexFile }))
  const dynamic = base.dynamic.map(d => ({ ...d, file: indexFile }))
  for (const source of mergedSources) {
    const parsed = parseMergedRoutes(source.text, source.file)
    routes.push(...parsed.routes)
    for (const d of parsed.dynamic) dynamic.push({ ...d, file: source.file })
  }

  const stats = {
    readmeFile,
    indexFile,
    sectionLine,
    readmeRows: rows.length,
    registeredRoutes: routes.length,
    indexRoutes: base.routes.length,
    mergedRoutes: routes.length - base.routes.length,
    mergedSources: mergedSources.map(s => s.file),
  }

  if (!sectionLine) {
    errors.push({ kind: 'readme-section-missing', message: `README 里找不到「## 端点」小节（${readmeFile}）` })
    return { errors, warnings, stats }
  }
  if (rows.length === 0) {
    errors.push({ kind: 'readme-table-empty', message: `「## 端点」小节里没有解析到端点行（${readmeFile}:${sectionLine}）` })
    return { errors, warnings, stats }
  }
  if (routes.length === 0) {
    const where = [indexFile, ...mergedSources.map(s => s.file)].join(' / ')
    errors.push({ kind: 'no-registered-routes', message: `在 ${where} 里没有解析到任何路由注册` })
    return { errors, warnings, stats }
  }

  const routesByPath = new Map()
  for (const route of routes) {
    if (!routesByPath.has(route.path)) routesByPath.set(route.path, [])
    routesByPath.get(route.path).push(route)
  }

  // ① / ③ README → 注册
  const documentedPaths = new Set()
  for (const row of rows) {
    documentedPaths.add(row.path)
    const matches = routesByPath.get(row.path)
    if (!matches) {
      errors.push({
        kind: 'readme-route-missing',
        file: readmeFile,
        line: row.line,
        message: `README 记录的端点未注册：${row.method} ${row.path}`,
      })
      continue
    }
    const matchedFile = matches[0].file ?? indexFile
    const methods = [...new Set(matches.flatMap(m => m.methods))]
    if (methods.length > 0 && !methods.includes(row.method)) {
      errors.push({
        kind: 'method-mismatch',
        file: readmeFile,
        line: row.line,
        message: `方法不一致：README 写 ${row.method} ${row.path}，handler 只接受 ${methods.join('/')}（注册处 ${matchedFile}:${matches[0].line}）`,
      })
    }
    if (methods.length === 0) {
      warnings.push({
        kind: 'method-unknown',
        file: matchedFile,
        line: matches[0].line,
        message: `handler 没有静态可判定的方法校验，按「任意方法」放行：${row.path}`,
      })
    }

    // 合并路由：README 该行说明必须逐个记录 API_METHODS 里的方法（反引号包裹）。
    for (const match of matches) {
      if (!Object.hasOwn(match, 'apiMethods')) continue
      if (!match.apiMethods || match.apiMethods.length === 0) {
        errors.push({
          kind: 'merged-method-table-missing',
          file: match.file ?? indexFile,
          line: match.line,
          message: `合并路由 ${row.method} ${match.path} 找不到可解析的 API_METHODS 白名单（声明处 ${match.file ?? indexFile}:${match.line}）`,
        })
        continue
      }
      for (const method of match.apiMethods) {
        if (row.description.includes('`' + method + '`')) continue
        errors.push({
          kind: 'merged-method-undocumented',
          file: readmeFile,
          line: row.line,
          message: `合并路由 ${row.method} ${match.path}：README 未记录方法 '${method}'（说明列用反引号列出 \`${method}\`）`,
        })
      }
    }

    const params = new Set(matches.flatMap(m => m.params))
    for (const param of row.declared) {
      if (!params.has(param)) {
        errors.push({
          kind: 'declared-param-not-read',
          file: readmeFile,
          line: row.line,
          message: `${row.method} ${row.path}：README 声明了查询参数 '${param}'，但 handler 没有 searchParams.get('${param}')（注册处 ${matchedFile}:${matches[0].line}）`,
        })
      }
    }
    for (const param of params) {
      if (row.declared.has(param)) continue
      const documented = new RegExp(`(^|[^A-Za-z0-9_$])${escapeRegExp(param)}\\s*=`).test(row.description) || row.description.includes('`' + param + '`')
      if (documented) continue
      errors.push({
        kind: 'read-param-undocumented',
        file: readmeFile,
        line: row.line,
        message: `${row.method} ${row.path}：handler 读取了查询参数 '${param}'，但 README 路径没声明、说明里也没有 \`${param}=\` 记录`,
      })
    }
  }

  // ② 注册 → README
  for (const route of routes) {
    if (documentedPaths.has(route.path)) continue
    const where = route.file ?? indexFile
    const extra =
      route.kind === 'merged-prefix' && route.apiMethods && route.apiMethods.length
        ? `（合并路由方法表：${route.apiMethods.join('/')}）`
        : ''
    errors.push({
      kind: 'registered-route-undocumented',
      file: where,
      line: route.line,
      message: `已注册但 README 未记录：${route.methods.length ? route.methods.join('/') : 'ANY'} ${route.path}${extra}`,
    })
  }

  // ⑤ 无法校验的动态注册
  for (const d of dynamic) {
    warnings.push({
      kind: 'dynamic-route-path',
      file: d.file ?? indexFile,
      line: d.line,
      message: '注册路径不是字面量，无法校验（辅助函数调用点会单独还原）',
    })
  }

  return { errors, warnings, stats }
}

/** 默认仓库根目录（脚本上一级）。 */
function defaultRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

/** 渲染可读报告。 */
export function formatEndpointReport(report) {
  const lines = []
  const { errors, warnings, stats } = report
  lines.push('端点文档一致性闸')
  lines.push(`README：${stats.readmeFile}:${stats.sectionLine}「## 端点」表 ${stats.readmeRows} 行`)
  lines.push(`实际注册：${stats.indexFile} ${stats.indexRoutes ?? stats.registeredRoutes} 条路由`)
  if (stats.mergedSources && stats.mergedSources.length) {
    lines.push(`合并路由：${stats.mergedSources.join('、')} ${stats.mergedRoutes} 条路由`)
  }
  lines.push('')

  const byKind = (...kinds) => errors.filter(e => kinds.includes(e.kind))
  const mark = ok => (ok ? '✓' : '✗')

  const missing = byKind('readme-route-missing')
  lines.push(`${mark(missing.length === 0)} README 里的端点都已注册`)
  for (const e of missing) lines.push(`  - ${e.file}:${e.line} ${e.message}`)

  const undocumented = byKind('registered-route-undocumented')
  lines.push(`${mark(undocumented.length === 0)} 已注册的路由都在 README 里`)
  for (const e of undocumented) lines.push(`  - ${e.file}:${e.line} ${e.message}`)

  const methodProblems = byKind('method-mismatch')
  lines.push(`${mark(methodProblems.length === 0)} 方法一致`)
  for (const e of methodProblems) lines.push(`  - ${e.file}:${e.line} ${e.message}`)

  const paramProblems = byKind('declared-param-not-read', 'read-param-undocumented')
  lines.push(`${mark(paramProblems.length === 0)} 查询参数一致`)
  for (const e of paramProblems) lines.push(`  - ${e.file}:${e.line} ${e.message}`)

  const mergedProblems = byKind('merged-method-undocumented', 'merged-method-table-missing')
  if (stats.mergedSources && stats.mergedSources.length) {
    lines.push(`${mark(mergedProblems.length === 0)} 合并路由方法表已文档化`)
    for (const e of mergedProblems) lines.push(`  - ${e.file}:${e.line} ${e.message}`)
  }

  for (const e of byKind('readme-section-missing', 'readme-table-empty', 'no-registered-routes')) lines.push(`✗ ${e.message}`)

  if (warnings.length) {
    lines.push('')
    lines.push(`⚠ 无法静态校验 ${warnings.length} 处（警告，不失败）`)
    for (const w of warnings) lines.push(`  - ${w.file}:${w.line} ${w.message}`)
  }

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
    console.log('用法：node scripts/verify-endpoint-docs.mjs [--root <dir>]')
    return
  }
  let readmeText
  let indexSource
  const mergedSources = []
  try {
    readmeText = fs.readFileSync(path.join(args.root, 'README.md'), 'utf8')
    indexSource = fs.readFileSync(path.join(args.root, 'src', 'index.js'), 'utf8')
    for (const file of ['src/merged/manager/index.js', 'src/merged/delete/index.js']) {
      mergedSources.push({ file, text: fs.readFileSync(path.join(args.root, file), 'utf8') })
    }
  } catch (err) {
    console.error(`✗ 读取 README.md / src/index.js / src/merged/** 失败：${err && err.message ? err.message : err}`)
    process.exit(1)
  }
  const report = findEndpointDocProblems({ readmeText, indexSource, mergedSources })
  console.log(formatEndpointReport(report))
  process.exit(report.errors.length === 0 ? 0 : 1)
}

const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (invokedDirectly) main()
