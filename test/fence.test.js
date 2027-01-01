/**
 * dsh-message-ops — 评审修复测试（node --test）。
 * 覆盖：HTTP 信任围栏（P0）、写操作 Content-Type/413、写端 replace 拼写
 * 运行时探测（P1 前向雷）、异步逐帧读取与 partial 语义（P1）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-fence-')

const { isTrustedApiRequest, isJsonContentType, applySurfaceReplace, _resetReplaceShape, OpsError } =
  await import('../src/ops-core.js')
const { encodeSessionFile, readSessionFileAsync, computeShadowed } = await import('../src/session-file.js')
const { apply } = await import('../src/index.js')

// --- 围栏纯函数 ----------------------------------------------------------------

function req(headers) { return { headers } }

test('isTrustedApiRequest：回环 Host 放行（localhost / 127.x / ::1）', () => {
  assert.equal(isTrustedApiRequest(req({ host: 'localhost:3080' })), true)
  assert.equal(isTrustedApiRequest(req({ host: '127.0.0.1:3080' })), true)
  assert.equal(isTrustedApiRequest(req({ host: '127.7.7.7' })), true)
  assert.equal(isTrustedApiRequest(req({ host: "[::1]:3080" })), true)
})

test('isTrustedApiRequest：非回环 Host / 缺 Host 拒绝（DNS rebinding）', () => {
  assert.equal(isTrustedApiRequest(req({ host: 'evil.com:3080' })), false)
  // 2130706433 是十进制 IPv4，WHATWG URL 会规范化为 127.0.0.1 → 本就是回环，放行
  assert.equal(isTrustedApiRequest(req({ host: '2130706433' })), true)
  assert.equal(isTrustedApiRequest(req({})), false)
  assert.equal(isTrustedApiRequest(req({ host: '127.0.0.999' })), false)
  assert.equal(isTrustedApiRequest(req({ host: 'foo.127.0.0.1' })), false)
})

test('isTrustedApiRequest：sec-fetch-site cross-site / Origin 不同源拒绝；同源放行', () => {
  const h = { host: '127.0.0.1:3080' }
  assert.equal(isTrustedApiRequest(req({ ...h, 'sec-fetch-site': 'cross-site' })), false)
  assert.equal(isTrustedApiRequest(req({ ...h, origin: 'http://evil.com' })), false)
  assert.equal(isTrustedApiRequest(req({ ...h, origin: 'http://127.0.0.1:3080' })), true)
  assert.equal(isTrustedApiRequest(req({ ...h, 'sec-fetch-site': 'same-origin' })), true)
  assert.equal(isTrustedApiRequest(req({ ...h, origin: 'not a url' })), false)
})

test('isJsonContentType：application/json（含 charset 后缀）通过，其余拒绝', () => {
  assert.equal(isJsonContentType(req({ 'content-type': 'application/json' })), true)
  assert.equal(isJsonContentType(req({ 'content-type': 'application/json; charset=utf-8' })), true)
  assert.equal(isJsonContentType(req({ 'content-type': 'text/plain' })), false)
  assert.equal(isJsonContentType(req({})), false)
})

// --- 路由级围栏（mock req/res 直接驱动注册的 handler） --------------------------

function makeCtx() {
  const routes = new Map()
  const ctx = {
    get(k) { return k === 'webServer' ? { register: (r) => routes.set(r.path, r.handler) } : undefined },
    inject() {},
    effect(fn) { return fn() },
  }
  apply(ctx)
  return routes
}

function mockReq({ method = 'GET', url = '/', headers = {}, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(body)]
  return {
    method, url, headers,
    async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
  }
}

function mockRes() {
  const out = { status: null, headers: null, body: '' }
  out.writeHead = (status, headers) => { out.status = status; out.headers = headers || {} }
  out.end = (b) => { out.body = b == null ? '' : String(b) }
  return out
}

test('路由级：来源校验已移除（0.61.0）——任意 Host / Origin 都走到业务层，鉴权交给 BrowserAuth cookie', async () => {
  // 0.61.0 起不再有「非回环 Host / cross-site / 异源 Origin → 403」这道闸：用户经
  // `--trusted-host` 暴露的站点（dsh.sepic.space）被它长期 403 打死，而来源信任本就
  // 是宿主 `connection.admit` 的职责。跨站写操作的防线改为宿主铸的 HttpOnly +
  // SameSite=Strict 签名 cookie（跨站请求带不出 → 401），见 web-auth-gate 的用例。
  const routes = makeCtx()
  const res1 = mockRes()
  await routes.get('/api/message-ops/messages')(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: 'evil.com' } }), res1)
  assert.notEqual(res1.status, 403, '不再按 Host 拒绝（实际: ' + res1.status + '）')
  assert.equal(res1.status, 400, '走到业务层（空 sessionId → 400）')
  const res2 = mockRes()
  await routes.get('/api/message-ops/revert')(mockReq({
    method: 'POST', url: '/api/message-ops/revert', headers: { host: '127.0.0.1', 'sec-fetch-site': 'cross-site', origin: 'http://evil.com' },
  }), res2)
  assert.notEqual(res2.status, 403, '不再按 Origin/Sec-Fetch-Site 拒绝')
})

test('路由级：写操作 text/plain 绕预检 → 415；超大 body → 413', async () => {
  const routes = makeCtx()
  const res1 = mockRes()
  await routes.get('/api/message-ops/revert')(mockReq({
    method: 'POST', url: '/api/message-ops/revert',
    headers: { host: '127.0.0.1', 'content-type': 'text/plain' }, body: '{"sessionId":"x","seq":1}',
  }), res1)
  assert.equal(res1.status, 415)

  const big = Buffer.alloc(1024 * 1024 + 1, 0x61).toString()
  const res2 = mockRes()
  await routes.get('/api/message-ops/revert')(mockReq({
    method: 'POST', url: '/api/message-ops/revert',
    headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: big,
  }), res2)
  assert.equal(res2.status, 413)
})


// --- 写端 replace 拼写运行时探测（P1 前向雷） -----------------------------------

function probingSession(failLegacy) {
  const appends = []
  return {
    appends,
    append(type, data, opts) {
      appends.push(opts)
      const op = opts && opts.surfaceOp
      if (failLegacy && op && typeof op === 'object' && op.op === 'replace' && 'startSeq' in op) {
        throw new Error('session event "system/message" carries an invalid replace surfaceOp')
      }
      return { seq: appends.length - 1, type, data, opts }
    },
  }
}

test('applySurfaceReplace：新引擎（拒 startSeq）自动降级 {start,end} 并记住拼写', () => {
  _resetReplaceShape()
  const session = probingSession(true)
  const ev = applySurfaceReplace(session, 3, 4, [3, 4], 'notice')
  assert.equal(ev.seq, 1)
  // appends[0] 是被引擎拒绝的 legacy 尝试，appends[1] 是降级重试
  assert.deepEqual(session.appends[0].surfaceOp, { op: 'replace', startSeq: 3, endSeq: 4 })
  assert.deepEqual(ev.opts.surfaceOp, { op: 'replace', start: 3, end: 4 })
  // 第二次直接用新拼写，不再探测
  const ev2 = applySurfaceReplace(session, 5, 6, [5, 6], 'n2')
  assert.deepEqual(ev2.opts.surfaceOp, { op: 'replace', start: 5, end: 6 })
})

test('applySurfaceReplace：当前引擎（收 startSeq）保持原拼写；无关错误原样抛出', () => {
  _resetReplaceShape()
  const session = probingSession(false)
  applySurfaceReplace(session, 1, 2, [1, 2], 'n')
  assert.deepEqual(session.appends[0].surfaceOp, { op: 'replace', startSeq: 1, endSeq: 2 })
  _resetReplaceShape()
  const boom = { append() { throw new Error('disk on fire') } }
  assert.throws(() => applySurfaceReplace(boom, 1, 1, [1], 'n'), /disk on fire/)
})

// --- 异步逐帧读取 + partial 语义 + 双拼写 computeShadowed -----------------------

test('readSessionFileAsync：事件完整恢复，返回 frameCount；超 frameBudget 置 partial', async () => {
  const id = 'session-aaaa0000-0000-0000-0000-00000000f001'
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-async', id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [{ type: 'user/message', seq: 0, surfaceOp: 'append', data: { message: { role: 'user', content: [{ type: 'text', text: '异步读取' }] } } }]
  const file = path.join(dir, 'session.v3.jsonl.zstd')
  fs.writeFileSync(file, encodeSessionFile({ type: 'session', version: 3, id, createdAt: 1 }, events))

  const r1 = await readSessionFileAsync(file)
  assert.equal(r1.partial, false)
  assert.equal(r1.frameCount, 1)
  assert.equal(r1.events[0].data.message.content[0].text, '异步读取')
  // encodeSessionFile 产生 header 帧 + 1 个事件帧；用最小 frameBudget 触发 partial
  const r2 = await readSessionFileAsync(file, { frameBudget: 0 })
  assert.equal(r2.partial, true)
})

test('computeShadowed：双拼写（startSeq/endSeq 与 start/end）都能推导遮蔽', () => {
  const shadowed = computeShadowed([
    { seq: 0, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 } },
    { seq: 2, surfaceOp: { op: 'replace', start: 2, end: 3 } },
    { seq: 4, surfaceOp: { op: 'replace', startSeq: 4, start: 4 } }, // 半残：非法忽略
  ])
  assert.ok([0, 1, 2, 3].every((s) => shadowed.has(s)))
  assert.ok(!shadowed.has(4))
})

test('路由级：宿主只剩 admit（0.2.2+）时 trusted-host 放行、拒绝映射为 403/401（srv-audit D16）', async () => {
  // 0.2.3 的 connection 没有 requestRejection，只有 admit(request) →
  // {peer} 或 {rejection:status}。旧实现退回「只认回环 Host」→ --trusted-host 整站 403。
  const routes = new Map()
  const admitted = []
  const ctx = {
    get(k) {
      if (k !== 'webServer') return undefined
      return { register: r => routes.set(r.path, r.handler) }
    },
    inject() {},
    effect(fn) { return fn() },
  }
  // 先 apply 一次拿路由，再单独驱动 handler（把 connection 塞进 handler 用的 ctx）
  apply(ctx)
  const handler = routes.get('/api/message-ops/messages')
  const withConn = (admitImpl) => {
    const localRoutes = new Map()
    const ctx2 = {
      get(k) {
        if (k === 'webServer') return { register: r => localRoutes.set(r.path, r.handler) }
        if (k === 'connection') return { admit: admitImpl, isTrustedRequest: () => true }
        return undefined
      },
      inject() {},
      effect(fn) { return fn() },
    }
    apply(ctx2)
    return localRoutes.get('/api/message-ops/messages')
  }

  // ① trusted host：admit 返回 peer（无 rejection）→ 放行到业务层（此处会 400/404，不是 403）
  const okHandler = withConn(request => {
    admitted.push(request.headers.host)
    return { peer: { id: 'p' } }
  })
  const res1 = mockRes()
  await okHandler(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: 'trusted.example.com' } }), res1)
  assert.notEqual(res1.status, 403, 'trusted host 不得被围栏拒绝（实际: ' + res1.status + ' ' + res1.body + '）')
  assert.deepEqual(admitted, ['trusted.example.com'], '围栏必须把请求交给 host admit')

  // ② admit 拒绝 403 → 围栏 403 且文案是 host rejected
  const deny403 = withConn(() => ({ rejection: 403 }))
  const res2 = mockRes()
  await deny403(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: 'evil.com' } }), res2)
  assert.equal(res2.status, 403)
  assert.match(res2.body, /host connection rejected/)

  // ③ admit 拒绝 401 → 围栏 401 且文案 unauthorized
  const deny401 = withConn(() => ({ rejection: 401 }))
  const res3 = mockRes()
  await deny401(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: '127.0.0.1' } }), res3)
  assert.equal(res3.status, 401)
  assert.match(res3.body, /unauthorized/)
  void handler
})

test('宿主服务隔离下 admit 抛错 → 降级静态围栏，绝不全站 401（0.46.1 P0）', async () => {
  // 0.2.3 cordis：admit 内部读 connection.authentication 时按调用方 fiber 校验
  // inject，本插件 inject 为空 → 抛 "without inject"。旧实现把异常当 {rejection:401}
  // → 全站 401（GET 也挂）。必须降级到静态围栏（回环 Host 放行），不是拒绝。
  const warns = []
  const origWarn = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  const build = admitImpl => {
    const localRoutes = new Map()
    const ctx = {
      get(k) {
        if (k === 'webServer') return { register: r => localRoutes.set(r.path, r.handler) }
        if (k === 'connection') return { admit: admitImpl, isTrustedRequest: () => true }
        return undefined
      },
      inject() {},
      effect(fn) { return fn() },
    }
    apply(ctx)
    return localRoutes.get('/api/message-ops/messages')
  }
  try {
    const handler = build(() => {
      throw new Error('cannot get property "connection.authentication" without inject')
    })
    const res = mockRes()
    await handler(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: '127.0.0.1' } }), res)
    assert.notEqual(res.status, 401, 'admit 抛隔离错误时不得回 401（实际: ' + res.status + ' ' + res.body + '）')
    assert.equal(res.status, 400, '回环 Host + 空 sessionId → 走到业务层 400')
    assert.ok(warns.some(l => l.includes('connection.admit unavailable')), '必须告警一次降级原因')
    // 0.61.0：降级后非回环 Host 同样放行到业务层（来源信任交还宿主；跨站写由
    // SameSite=Strict cookie 挡住）。这里断言的是「不再 403」，不是「任意源可读数据」。
    const res2 = mockRes()
    await handler(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: 'ops.example.com' } }), res2)
    assert.notEqual(res2.status, 403, '降级后不得再按 Host 拒绝（实际: ' + res2.status + '）')
    assert.equal(res2.status, 400, '走到业务层（空 sessionId → 400）')
  } finally {
    console.warn = origWarn
  }
  // 真拒绝（{rejection:403}）仍按宿主判定拒绝，不降级
  const handler2 = (() => { const localRoutes = new Map(); const ctx = { get(k) { if (k === 'webServer') return { register: r => localRoutes.set(r.path, r.handler) }; if (k === 'connection') return { admit: () => ({ rejection: 403 }) }; return undefined }, inject() {}, effect(fn){return fn()} }; apply(ctx); return localRoutes.get('/api/message-ops/messages') })()
  const res3 = mockRes()
  await handler2(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: '127.0.0.1' } }), res3)
  assert.equal(res3.status, 403)
  assert.match(res3.body, /host connection rejected/)
})

test('config.trustedHosts：保留为配置面，但 0.61.0 起不再参与拦截（含 cross-site）', async () => {
  // 宿主 0.2.3 + inject=[] 时 connection.admit 不可调用；部署方可显式配置可信 Host。
  const build = () => {
    const localRoutes = new Map()
    const ctx = {
      get(k) {
        if (k === 'webServer') return { register: r => localRoutes.set(r.path, r.handler) }
        if (k === 'connection') return { admit: () => { throw new Error('without inject') } }
        return undefined
      },
      inject() {},
      effect(fn) { return fn() },
    }
    return spec => {
      apply(ctx, spec)
      return localRoutes.get('/api/message-ops/messages')
    }
  }
  const boot = build()

  // ① 已配置：非回环 Host + same-origin → 放行到业务层（空 sessionId → 400，不是 403）
  const handler = boot({ trustedHosts: ['ops.example.com'] })
  const res = mockRes()
  await handler(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: 'ops.example.com', 'sec-fetch-site': 'same-origin', origin: 'https://ops.example.com' } }), res)
  assert.equal(res.status, 400, '配置的可信 Host 必须放行到业务层（实际: ' + res.status + ' ' + res.body + '）')

  // ② 同 Host 但 cross-site / 异源：0.61.0 起也不再 403（来源校验整体移除），
  //    改由 BrowserAuth cookie 挡（此处 mock 无 credentials 服务 = 旧围栏语义，故放行到业务层）
  const resX = mockRes()
  await handler(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: 'ops.example.com', 'sec-fetch-site': 'cross-site' } }), resX)
  assert.notEqual(resX.status, 403, 'cross-site 不再被来源闸拒绝（实际: ' + resX.status + '）')
  const resO = mockRes()
  await handler(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: 'ops.example.com', origin: 'https://evil.example.com' } }), resO)
  assert.notEqual(resO.status, 403, '异源 Origin 不再被来源闸拒绝')

  // ③ 未配置任何可信 Host → 非回环同样放行到业务层
  const handlerEmpty = boot({})
  const resE = mockRes()
  await handlerEmpty(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: 'ops.example.com' } }), resE)
  assert.equal(resE.status, 400, '无 trustedHosts 配置也不再拦非回环 Host（实际: ' + resE.status + '）')
})

test('0.61.0 真实场景：admit 抛隔离错误 + 非回环 Host + 有效 BrowserAuth cookie → 放行（不再 403）', async () => {
  // 用户实际部署：`dsh web --trusted-host dsh.sepic.space`，浏览器经该域名访问。
  // 0.2.3 的 `connection.admit` 因插件未声明 inject 抛隔离错误 → 降级；旧实现要求
  // 回环 Host，于是整站 403（用户看到的 “untrusted request origin (loopback Host …)”）。
  const { _setWebAuthSecret, _resetWebAuth } = await import('../src/ops-core.js')
  const { createHash, createHmac } = await import('node:crypto')
  const secret = Buffer.alloc(32, 3)
  _resetWebAuth()
  _setWebAuthSecret(secret)
  const authority = 'dsh.sepic.space'
  const b64 = v => Buffer.from(v).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
  const now = Date.now()
  const body = b64(JSON.stringify({ version: 1, authority, issuedAt: now, expiresAt: now + 60_000 }))
  const sig = b64(createHmac('sha256', secret).update(body).digest())
  const cookie = `dsh-auth-${b64(createHash('sha256').update(authority).digest())}=v1.${body}.${sig}`

  const localRoutes = new Map()
  const ctx = {
    get(k) {
      if (k === 'webServer') return { register: r => localRoutes.set(r.path, r.handler) }
      if (k === 'connection') return { admit: () => { throw new Error('without inject') } }
      if (k === 'credentials') return { modifyRecord: async () => undefined }
      return undefined
    },
    inject() {},
    effect(fn) { return fn() },
  }
  apply(ctx)
  const handler = localRoutes.get('/api/message-ops/messages')
  const res = mockRes()
  await handler(
    mockReq({
      url: '/api/message-ops/messages?sessionId=x',
      headers: {
        host: authority,
        origin: `https://${authority}`,
        'sec-fetch-site': 'same-origin',
        cookie,
      },
    }),
    res,
  )
  assert.equal(res.status, 400, '非回环 Host + 有效 cookie 必须放行到业务层（实际: ' + res.status + ' ' + res.body + '）')
  // 同一 Host 但没有 cookie → 401（鉴权仍在，跨站写无法借 SameSite=Strict cookie 通过）
  const resNoCookie = mockRes()
  await handler(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: authority } }), resNoCookie)
  assert.equal(resNoCookie.status, 401, '无 cookie 必须 401')
  _resetWebAuth()
})

test('validateConfig：形状非法 fail loud，合法配置规范化（含端口写法拒绝）', async () => {
  const { validateConfig } = (await import('../src/index.js'))._internals
  // 0.51.0：配置增加 maxLogBytes（全量读盘上限），归一化结果必须带上默认值。
  const DEFAULT_MAX = 64 * 1024 * 1024
  // 0.58.0：配置增加 lockWaitTimeoutMs（同会话写排队上限），归一化结果同样带默认值。
  const DEFAULT_LOCK = 10000
  // 0.62.0：新增 exposeAgentTool（agent 工具默认关闭）。
  // 0.66.0：新增 stageCommitDelayMs（待提交动作的自动提交延迟，默认 10s）。
  const DEFAULT_STAGE_DELAY = 10000
  assert.deepEqual(validateConfig(undefined), {
    trustedHosts: [],
    maxLogBytes: DEFAULT_MAX,
    lockWaitTimeoutMs: DEFAULT_LOCK,
    exposeAgentTool: false,
    exposeSessionDeleteTool: false,
    stageCommitDelayMs: DEFAULT_STAGE_DELAY,
  })
  assert.deepEqual(validateConfig({ trustedHosts: ['Ops.Example.COM', 'a.example'] }), {
    trustedHosts: ['ops.example.com', 'a.example'],
    maxLogBytes: DEFAULT_MAX,
    lockWaitTimeoutMs: DEFAULT_LOCK,
    exposeAgentTool: false,
    exposeSessionDeleteTool: false,
    stageCommitDelayMs: DEFAULT_STAGE_DELAY,
  })
  assert.deepEqual(validateConfig({ maxLogBytes: 2 * 1024 * 1024 }), {
    trustedHosts: [],
    maxLogBytes: 2 * 1024 * 1024,
    lockWaitTimeoutMs: DEFAULT_LOCK,
    exposeAgentTool: false,
    exposeSessionDeleteTool: false,
    stageCommitDelayMs: DEFAULT_STAGE_DELAY,
  })
  assert.deepEqual(validateConfig({ exposeAgentTool: true }), {
    trustedHosts: [],
    maxLogBytes: DEFAULT_MAX,
    lockWaitTimeoutMs: DEFAULT_LOCK,
    exposeAgentTool: true,
    exposeSessionDeleteTool: false,
    stageCommitDelayMs: DEFAULT_STAGE_DELAY,
  })
  assert.equal(validateConfig({ stageCommitDelayMs: 0 }).stageCommitDelayMs, 0, '0 = 不自动提交')
  assert.throws(() => validateConfig({ stageCommitDelayMs: -1 }), /stageCommitDelayMs must be an integer/)
  assert.throws(() => validateConfig({ stageCommitDelayMs: 120001 }), /stageCommitDelayMs must be an integer/)
  assert.throws(() => validateConfig({ exposeAgentTool: 'yes' }), /exposeAgentTool must be a boolean/)
  assert.throws(() => validateConfig({ exposeSessionDeleteTool: 'yes' }), /exposeSessionDeleteTool must be a boolean/)
  assert.throws(() => validateConfig({ trustedHosts: 'ops.example.com' }), /must be an array/)
  assert.throws(() => validateConfig({ trustedHosts: [''] }), /non-empty/)
  assert.throws(() => validateConfig({ trustedHosts: ['ops.example.com:443'] }), /bare host/)
  assert.throws(() => validateConfig({ trustHost: ['x'] }), /unknown config key/)
})


test('DSH Desktop 0.4.0-rc.2：fence 用注入作用域的 connection.admit 接受 dsh-desktop-session cookie', async () => {
  // DSH Desktop 0.4.0-rc.2 起，桌面 request 携带每进程私有的 dsh-desktop-session
  // cookie（不再有 dsh-auth-* BrowserAuth cookie）；宿主 connection.admit 认得它，
  // 但本插件 inject=[] 直接调用 admit 会触发 Cordis 4 服务隔离报错并降级到
  // webAuthGate → 桌面端全站 401。修复：apply 用带 connection + connection.authentication
  // 注入的子作用域取 connection，fence 交给宿主统一 admit 判定。
  const localRoutes = new Map()
  const observed = []
  let injectedDeps = null
  const scopedConnection = {
    admit(request) {
      observed.push(request.headers.cookie)
      return request.headers.cookie === 'dsh-desktop-session=desktop-secret'
        ? { peer: { id: 'desktop-peer' } }
        : { rejection: 401 }
    },
  }
  const ctx = {
    get(k) {
      if (k === 'webServer') return { register: r => localRoutes.set(r.path, r.handler) }
      if (k === 'connection') {
        return {
          admit() { throw new Error('cannot get property "connection.authentication" without inject') },
        }
      }
      return undefined
    },
    inject(deps, callback) {
      if (!Array.isArray(deps) || !deps.includes('connection.authentication')) return
      injectedDeps = deps
      callback({
        get(k) { return k === 'connection' ? scopedConnection : undefined },
        effect(fn) { return fn() },
      })
    },
    effect(fn) { return fn() },
  }
  apply(ctx)
  assert.deepEqual(injectedDeps, ['connection', 'connection.authentication'])
  const handler = localRoutes.get('/api/message-ops/messages')

  const res = mockRes()
  await handler(mockReq({
    url: '/api/message-ops/messages?sessionId=x',
    headers: { host: '127.0.0.1:3080', cookie: 'dsh-desktop-session=desktop-secret' },
  }), res)
  assert.equal(res.status, 400, '桌面 cookie 经宿主 admit 放行到业务层（实际: ' + res.status + ' ' + res.body + '）')
  assert.deepEqual(observed, ['dsh-desktop-session=desktop-secret'])

  const resNoCookie = mockRes()
  await handler(mockReq({ url: '/api/message-ops/messages?sessionId=x', headers: { host: '127.0.0.1:3080' } }), resNoCookie)
  assert.equal(resNoCookie.status, 401)
  assert.match(resNoCookie.body, /"error":"unauthorized"/, '拒绝来自宿主 admit，而不是 BrowserAuth 兜底')
  assert.doesNotMatch(resNoCookie.body, /browser auth cookie required/)
})

test('DSH Desktop 0.4.0-rc.2：apply 时 connection 尚未注册也要注册注入，服务就绪后照常走 admit', async () => {
  // 真机启动顺序：message-ops 的 apply 早于宿主 connection 服务注册，此时
  // ctx.get('connection') 为 undefined。旧补丁在 apply 里预检查 connection，导致
  // ctx.inject 根本没注册，admitCtx 永远为 null → 桌面端持续 401。
  const localRoutes = new Map()
  let pendingInject = null
  const scopedConnection = {
    admit(request) {
      return request.headers.cookie === 'dsh-desktop-session=desktop-secret'
        ? { peer: { id: 'desktop-peer' } }
        : { rejection: 401 }
    },
  }
  const ctx = {
    get(k) {
      if (k === 'webServer') return { register: r => localRoutes.set(r.path, r.handler) }
      return undefined // connection / connection.authentication 都还没注册
    },
    inject(deps, callback) {
      if (Array.isArray(deps) && deps.includes('connection.authentication')) pendingInject = callback
    },
    effect(fn) { return fn() },
  }
  apply(ctx)
  assert.equal(typeof pendingInject, 'function', '即使 connection 未就绪也必须注册注入')
  // 服务随后就绪，Cordis 触发注入回调
  pendingInject({
    get(k) { return k === 'connection' ? scopedConnection : undefined },
    effect(fn) { return fn() },
  })
  const handler = localRoutes.get('/api/message-ops/messages')
  const res = mockRes()
  await handler(mockReq({
    url: '/api/message-ops/messages?sessionId=x',
    headers: { host: '127.0.0.1:3080', cookie: 'dsh-desktop-session=desktop-secret' },
  }), res)
  assert.equal(res.status, 400, '桌面 cookie 经宿主 admit 放行到业务层（实际: ' + res.status + ' ' + res.body + '）')
})
