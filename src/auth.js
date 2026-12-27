/**
 * HTTP 信任围栏与浏览器 cookie 鉴权（0.28.0 从 ops-core.js 拆出）。
 *
 * 为什么单独成文件：ops-core 是「纯逻辑规划层」，而这里是**安全边界**——
 * 混在一起会让读代码的人以为回撤规划与鉴权是一回事，也让安全评审必须翻过
 * 上千行规划代码。职责边界：本文件只回答「这个请求能不能进来」。
 *
 * 既有导入面不变：ops-core.js 仍转出这些名字。
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

// ---------------------------------------------------------------------------
// HTTP 信任围栏（评审 P0）：插件经 webServer.register 挂载的路由不经过宿主
// connection RPC 面的 isTrustedApiRequest 围栏（dsh-src
// packages/client/connection/src/api-request-trust.ts），必须自建。三层：
//   1. Host 必须是回环地址 → 挡 DNS rebinding（伪造 Host 的攻击页直接 403）；
//   2. sec-fetch-site: cross-site 拒绝 → 挡跨站浏览器请求；
//   3. Origin 存在时必须与 Host 同源 → 挡其余跨站 POST/GET。
// 非浏览器客户端（curl / Agent 工具 / 宿主自身）不带 sec-fetch-site 与
// Origin，且 Host 均为回环 → 天然放行，无需 token。
// ---------------------------------------------------------------------------

function headerOf(headers, name) {
  const value = headers && headers[name]
  return typeof value === 'string' ? value : undefined
}

function parseAuthority(authority) {
  try {
    return new URL(`http://${authority}`)
  } catch {
    return undefined
  }
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

/** 与 slv-check 同款的信任判定（回环 Host + 非 cross-site + Origin 同源）。 */
export function isTrustedApiRequest(req) {
  const host = headerOf(req && req.headers, 'host')
  if (host === undefined) return false
  const hostUrl = parseAuthority(host)
  if (hostUrl === undefined) return false
  if (!isLoopbackHostname(hostUrl.hostname)) return false
  if (headerOf(req.headers, 'sec-fetch-site') === 'cross-site') return false
  const origin = headerOf(req.headers, 'origin')
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

/**
 * 写操作 CSRF 防护：Content-Type 必须 application/json（允许 ;charset=… 后缀）。
 * 为何不需要一次性 token：浏览器对**所有** POST（含 text/plain 绕预检的
 * 那条路）都会附带 Origin 头，第 3 层 Origin 同源校验已覆盖跨站 POST；
 * Content-Type 约束是纵深防御（阻止非 JSON 客户端误写），而自定义头
 * （如 X-Requested-With）天然触发 CORS 预检，与 Origin 校验等价，故
 * 引入 token 只增加握手复杂度而不增加安全性——围栏已足够（论证记录于此）。
 */
export function isJsonContentType(req) {
  const ct = headerOf(req && req.headers, 'content-type') || ''
  return ct.split(';')[0].trim().toLowerCase() === 'application/json'
}

// ---------------------------------------------------------------------------
// 0.10.8 · web 前端鉴权对齐（GET 也要过宿主的浏览器认证门）
// ---------------------------------------------------------------------------
// 宿主侧实况（全局 dsh 0.2.0-rc.2 的 dsh-client-connection/lib/index.js）：
//   admit(request)（:742-749）对每一条 /api 前缀请求（含 GET）都要求
//   browserAuth 认证——根 token 只在 authorizeIndex 换 cookie：GET /<token>
//   → 铸 HttpOnly+SameSite=Strict 的签名 cookie（名 = dsh-auth-<b64url(
//   sha256(authority))>，载荷 v{1|2}.<b64url(json)>.<b64url(hmac-sha256)>
//   secret 32 字节，存 credentials 记录 client-connection/browser-session）
//   → 重定向 ./；此后每条 /api 都凭 cookie 过 admit，无 cookie → 401。
//   前端取数是同源 fetch（默认凭证）——cookie 自动随行，**全程没有
//   Authorization 头，也没有 ?token= 打到 /api**。
// 插件路由此前只跑 isTrustedApiRequest（该围栏自述 "is not an auth layer"），
// 同机无凭证进程 GET 即可整卷消息/全文（宿主同条件 401——审计缺口）。
// 对齐修法（选型理由见报告）：前端本来就带 cookie → 围栏里**校验同款
// cookie**；secret 经 credentials 服务的合法读法取（no-op modifyRecord，
// 勿写勿落盘）。无 credentials 服务 = 老宿主 → 保留旧围栏；有服务但记录
// 缺失/格式升级 → **fail-closed** 并告警，避免永久 allow-all。
// 非浏览器 GET（curl 等）从 200 变 401 = 与宿主对齐的有意行为变化。

const AUTH_RECORD_KEY = 'client-connection/browser-session'
const AUTH_COOKIE_PREFIX = 'dsh-auth-'
const AUTH_STORED_SECRET_VERSION = 1
const AUTH_SECRET_BYTES = 32

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u

function encodeBase64Url(value) {
  return Buffer.from(value).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

function decodeBase64Url(value) {
  if (!BASE64URL_PATTERN.test(value) || value.length % 4 === 1) return undefined
  const padding = '='.repeat((4 - (value.length % 4)) % 4)
  const decoded = Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/') + padding, 'base64')
  return encodeBase64Url(decoded) === value ? decoded : undefined
}

/** 宿主 requestAudience 的口径：HTTP 用 url.host；TLS 用 url.origin。插件
 * 读不到监听面协议，两种拼写都试（名字与载荷 authority 用**同一个**拼写
 * 配对校验，跨拼写伪造照样被拒）。 */
function cookieAuthorityCandidates(hostHeader) {
  try {
    const url = new URL(`http://${hostHeader}`)
    return [url.host, `https://${url.host}`]
  } catch {
    return []
  }
}

/** 宿主 cookieValue：按分号切段取**第一个**同名区的值（无解码语义）。 */
function cookieValue(rawCookie, name) {
  if (typeof rawCookie !== 'string') return undefined
  for (const segment of rawCookie.split(';')) {
    const at = segment.indexOf('=')
    if (at === -1 || segment.slice(0, at).trim() !== name) continue
    return segment.slice(at + 1).trim()
  }
  return undefined
}

/** 宿主 decodeCookie 的镜像：三段结构 + HMAC + 载荷形状（v1 浏览器 peer / v2 带操作者 id）。 */
function decodeBrowserAuthCookie(value, secret) {
  const parts = value.split('.')
  const [version, body, encodedSignature] = parts
  if (parts.length !== 3 || (version !== 'v1' && version !== 'v2') || body === undefined || encodedSignature === undefined) return undefined
  const actualSignature = decodeBase64Url(encodedSignature)
  if (actualSignature === undefined) return undefined
  const expectedSignature = createHmac('sha256', secret).update(body).digest()
  if (actualSignature.length !== expectedSignature.length || !timingSafeEqual(actualSignature, expectedSignature)) return undefined
  const bodyBytes = decodeBase64Url(body)
  if (bodyBytes === undefined) return undefined
  let decoded
  try {
    decoded = JSON.parse(bodyBytes.toString('utf8'))
  } catch {
    return undefined
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return undefined
  if (decoded.version !== 1 && decoded.version !== 2) return undefined
  if (version !== `v${decoded.version}`) return undefined
  if (typeof decoded.authority !== 'string' || decoded.authority === '') return undefined
  if (typeof decoded.issuedAt !== 'number' || !Number.isSafeInteger(decoded.issuedAt)) return undefined
  if (typeof decoded.expiresAt !== 'number' || !Number.isSafeInteger(decoded.expiresAt)) return undefined
  const payload = { version: decoded.version, authority: decoded.authority, issuedAt: decoded.issuedAt, expiresAt: decoded.expiresAt }
  if (decoded.version === 1) return payload
  if (typeof decoded.id !== 'string' || decoded.id.length === 0) return undefined
  return { ...payload, id: decoded.id }
}

/**
 * 校验请求是否携带**有效**的宿主浏览器认证 cookie。
 * @returns 载荷（通过）或 undefined（未认证）。返回值只当布尔用。
 */
export function browserAuthPayload(req, secret) {
  if (secret == null) return undefined
  const host = headerOf(req && req.headers, 'host')
  if (host === undefined) return undefined
  const rawCookie = headerOf(req.headers, 'cookie')
  if (rawCookie === undefined) return undefined
  const now = Date.now()
  for (const authority of cookieAuthorityCandidates(host)) {
    const value = cookieValue(rawCookie, AUTH_COOKIE_PREFIX + encodeBase64Url(createHash('sha256').update(authority).digest()))
    if (value === undefined) continue
    const payload = decodeBrowserAuthCookie(value, secret)
    // payload.authority 与产生名字的同一个拼写配对（宿主同样的绑定语义）。
    if (payload === undefined || payload.authority !== authority) continue
    // 宿主 authenticate(:555 附近) 的时效三条；expiresAt-issuedAt 的 maxAge
    // 窗口不复制（host 可配 cookieMaxAgeDays，插件复制会误杀合法长龄 cookie）。
    if (payload.issuedAt > now || payload.expiresAt <= now || payload.expiresAt <= payload.issuedAt) continue
    return payload
  }
  return undefined
}

/**
 * 经 credentials 服务读宿主 BrowserAuth 签名 secret。**唯一读法**：
 * no-op modifyRecord（mutate 返回 undefined = 记录未动、返回 current），
 * 不落盘不经 argv。宿主无该成分 / 记录缺失 / 格式或长度不符 → null。
 * 调用方据此决定老宿主降级还是 fail-closed（有 credentials 服务即后者）。
 * @param {object|undefined} credentials ctx.get("credentials")
 * @returns {Promise<Buffer|null>}
 */
export async function loadBrowserAuthSecret(credentials) {
  if (!credentials) return null
  let modifyRecord
  try {
    modifyRecord = credentials.modifyRecord
  } catch (error) {
    console.warn(
      '[message-ops] BrowserAuth credentials probe failed (modifyRecord access):',
      String((error && error.message) || error),
    )
    return null
  }
  if (typeof modifyRecord !== 'function') return null
  let record
  try {
    record = await modifyRecord.call(credentials, AUTH_RECORD_KEY, async () => undefined)
  } catch (error) {
    console.warn(
      '[message-ops] BrowserAuth credentials probe failed (modifyRecord):',
      String((error && error.message) || error),
    )
    return null
  }
  try {
    if (record === undefined || record === null || typeof record !== 'object' || record.kind !== 'grant') return null
    const payload = record.payload
    if (!payload || typeof payload !== 'object' || payload.version !== AUTH_STORED_SECRET_VERSION) return null
    if (typeof payload.secret !== 'string') return null
    const secret = decodeBase64Url(payload.secret)
    if (!secret || secret.length !== AUTH_SECRET_BYTES) return null
    return secret
  } catch {
    return null
  }
}

// 进程级 memo：secret 一次命中就终身持有（宿主 create 只在缺失时铸新记录，
// 正常进程内不会换代）；探测失败 10s 内不重试，401 风暴不会打爆 credential 锁。
const WEB_AUTH_RETRY_MS = 10_000
/** 缓存 secret 校验失败后的重探测最小间隔：吸收坏 cookie 风暴，又能尽快发现宿主轮换。 */
const WEB_AUTH_RECHECK_MS = 1_000
let __webAuthSecret = null
let __webAuthProbeAt = 0
let __webAuthRecheckAt = 0
let __webAuthProbe = null
let __webAuthWarned = false

/** 测试钩子：直接注入/清除 secret，绕开 credentials 服务。 */
export function _setWebAuthSecret(secret) {
  __webAuthSecret = secret
}
export function _resetWebAuth() {
  __webAuthSecret = null
  __webAuthProbeAt = 0
  __webAuthRecheckAt = 0
  __webAuthProbe = null
  __webAuthWarned = false
}

/**
 * 围栏的鉴权半段：取活跃 secret（含单飞探测与 10s 失败 memo）。
 * secret 存在但请求未携有效 cookie → false（路由层回 401）；
 * 无 credentials 服务（老宿主）→ true = 旧围栏；有服务但记录不可读 → false（fail-closed）。
 * @param {object|undefined} ctx 插件 ctx（get("credentials")）
 * @param {object} req http 请求
 */
export async function webAuthGate(ctx, req) {
  let credentials = null
  try {
    credentials = ctx && typeof ctx.get === 'function' ? ctx.get('credentials') : null
  } catch {
    /* legacy ctx */
  }

  if (__webAuthSecret !== null) {
    if (browserAuthPayload(req, __webAuthSecret) !== undefined) return true
    // 缓存 secret 不匹配：宿主可能轮换了 browser-session secret。限频单飞重探测，
    // 命中新 secret 立即替换缓存；探测失败/无 credentials 时保持 fail-closed。
    if (!credentials) return false
    let modifyRecord
    try {
      modifyRecord = credentials.modifyRecord
    } catch {
      return false
    }
    if (typeof modifyRecord !== 'function') return false
    const now = Date.now()
    if (__webAuthProbe === null && now - __webAuthRecheckAt >= WEB_AUTH_RECHECK_MS) {
      __webAuthRecheckAt = now
      __webAuthProbe = loadBrowserAuthSecret(credentials)
        .then(
          secret => {
            // 探测失败（null）不保留旧 secret（fail-closed），同时记入冷路径的 10s
            // 负缓存时间：否则下一次请求立刻再触发一次 credentials 读取。
            if (secret === null) __webAuthProbeAt = Date.now()
            else __webAuthProbeAt = 0
            __webAuthSecret = secret
            return secret
          },
          () => {
            __webAuthProbeAt = Date.now()
            __webAuthSecret = null
            return null
          },
        )
        .finally(() => {
          __webAuthProbe = null
        })
    }
    if (__webAuthProbe === null) return false
    let fresh
    try {
      fresh = await __webAuthProbe
    } catch {
      return false
    }
    return fresh !== null && browserAuthPayload(req, fresh) !== undefined
  }

  if (!credentials) return true
  let modifyRecord
  try {
    modifyRecord = credentials.modifyRecord
  } catch (error) {
    if (!__webAuthWarned) {
      __webAuthWarned = true
      console.warn(
        '[message-ops] BrowserAuth 鉴权已启用但 credentials.modifyRecord 不可访问——GET 鉴权 fail-closed:',
        String((error && error.message) || error),
      )
    }
    return false
  }
  if (typeof modifyRecord !== 'function') return true

  const now = Date.now()
  if (__webAuthProbe === null && now - __webAuthProbeAt >= WEB_AUTH_RETRY_MS) {
    __webAuthProbeAt = now
    __webAuthProbe = loadBrowserAuthSecret(credentials)
      .then(secret => {
        __webAuthSecret = secret
        if (secret === null && !__webAuthWarned) {
          __webAuthWarned = true
          console.warn(
            '[message-ops] BrowserAuth cookie 鉴权已启用但 `client-connection/browser-session` 记录不可读' +
              '——GET 鉴权 fail-closed；请检查该记录是否存在',
          )
        }
        return secret
      })
      .finally(() => {
        __webAuthProbe = null
      })
  }

  if (__webAuthProbe === null) return false
  let secret
  try {
    secret = await __webAuthProbe
  } catch (error) {
    if (!__webAuthWarned) {
      __webAuthWarned = true
      console.warn(
        '[message-ops] BrowserAuth secret probe rejected——GET 鉴权 fail-closed:',
        String((error && error.message) || error),
      )
    }
    return false
  }
  return secret !== null && browserAuthPayload(req, secret) !== undefined
}
