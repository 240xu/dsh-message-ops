/**
 * HTTP 请求体形状辅助（主插件 index.js 与合并的 session-manager 共用）。
 *
 * 两侧对 bodyless 请求、未消费 body 的 keep-alive 处理与 JSON 深度上限必须
 * 同口径；实现只在这里维护一份，避免任一入口漏掉 `Connection: close` 或深度护栏。
 * @module dsh-message-ops/http-body
 */

/**
 * 解析请求声明的 Content-Length（非法值/非整数视为未声明）。
 * @param {object} req HTTP 请求
 * @returns {number|undefined} 声明的字节数；无法解析时为 undefined
 */
export function declaredContentLength(req) {
  const raw = req && req.headers ? req.headers['content-length'] : undefined
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) return undefined
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : Number.MAX_SAFE_INTEGER
}

/**
 * 请求是否声明了尚未消费的请求体（content-length > 0 或 chunked）。
 * 前置拒绝（415/405/401/403）未读取 body 时必须回 Connection: close，
 * 否则慢/未发完的 body 会占住 keep-alive 连接直到 Node 自身超时。
 * @param {object} req HTTP 请求
 * @returns {boolean} 有未消费请求体时为 true
 */
export function hasRequestBody(req) {
  const headers = req && req.headers
  if (!headers || typeof headers !== 'object') return false
  const encoding = headers['transfer-encoding']
  if (encoding !== undefined && String(encoding).trim() !== '') return true
  const length = headers['content-length']
  if (length === undefined) return false
  const text = String(length).trim()
  return text !== '' && text !== '0'
}

const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * 无需请求体的方法（GET/HEAD/OPTIONS）却声明了 body 时，强制关闭连接。
 *
 * GET/HEAD/OPTIONS 的 handler 不读取 body；Node 的 HTTP parser 会继续等待/解析该
 * body，连接停在 keep-alive 上会被未发完的 body 占住，或把后续请求字节当作 body
 * 消费（keep-alive 污染）。回 `Connection: close` 并关闭 socket，既不消费不可信
 * body，也不影响正常无 body 的 GET（保持 keep-alive）。
 * @param {object} req HTTP 请求
 * @param {object} res HTTP 响应
 * @returns {void}
 */
export function guardBodylessRequest(req, res) {
  if (!req || !BODYLESS_METHODS.has(req.method) || !hasRequestBody(req)) return
  if (res && typeof res.setHeader === 'function') {
    try { res.setHeader('connection', 'close') } catch { /* headers already sent: best effort */ }
  }
  if (res && typeof res === 'object') {
    try { res.shouldKeepAlive = false } catch { /* 旧/桩响应对象没有该属性：忽略 */ }
  }
}

/**
 * JSON 值是否超过允许的嵌套深度（迭代实现，避免深递归栈溢出）。
 * @param {unknown} value 已解析的 JSON 值
 * @param {number} maxDepth 最大深度
 * @returns {boolean} 超限时为 true
 */
export function jsonDepthExceeds(value, maxDepth) {
  const stack = [[value, 0]]
  while (stack.length > 0) {
    const [node, depth] = stack.pop()
    if (node === null || typeof node !== 'object') continue
    if (depth >= maxDepth) return true
    if (Array.isArray(node)) {
      for (const item of node) stack.push([item, depth + 1])
    } else {
      for (const key of Object.keys(node)) stack.push([node[key], depth + 1])
    }
  }
  return false
}
