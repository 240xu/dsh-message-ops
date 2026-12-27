/**
 * 三入口一致性回归（HTTP 路由 / agent 工具 message_ops / 客户端调用）。
 *
 * 同一个业务能力在本插件有三条入口：`apply()` 里注册的 HTTP 路由、`message_ops`
 * 工具的 `execute`、以及面板/贴条发起的 HTTP 调用。本文件锁的是**「三处必须一致」**
 * 的具体契约，而不是各自的内部细节：
 *
 *   1. 读路径：工具 `list` 渲染出的数字/seq 集/snippet 必须与 `GET /messages`
 *      全量视图逐条对得上（路由只是 `opsList` 的一层壳）。
 *   2. 受众差异只允许一条：已回滚（shadowed）原文**只**给恢复 UI（HTTP），
 *      **绝不**进模型上下文（工具）。
 *   3. `view=compact` 只能省字段，不能改客户端读取字段的语义，且
 *      `superseded`/`restoreComplete` 这类「闸门字段」两个视图必须同判。
 *   4. 写闸门：running 409 / 参数 400 在两个入口必须**同一文案**（同一 OpsError），
 *      且被拒时零副作用。
 *   5. 写结果：`restore` 的 restoredCount/skipped/range 在 HTTP body 与工具文本里
 *      必须同值（客户端 70-revert.js 读的就是这几个字段）。
 *   6. 路由表双向覆盖：客户端调用的每个端点在服务端真实注册表里存在，服务端每个
 *      端点也确有客户端调用点（真执行 `apply()` 捕获注册表后比对）。
 *
 * 不启动真实服务器：用假 webServer + 假 ctx 捕获 handler，直接喂 req/res；
 * 工具走 `_internals.registerToolTolerantly` 注册的**真实** ops 表（不是手搭桩）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import url from 'node:url'

const HOME = makeTempDir('mops-entry-parity-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { apply, _internals } = await import('../src/index.js')

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..')
const CWD = '/workspace/parity'
const MODEL = { kind: 'model', provider: 'parity', model: 'parity' }
const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })

/**
 * 写一份 v4 会话日志。`turns` 轮、每轮 user+assistant；`secret` 是**只有第 N 轮
 * user 消息**里出现的标记串（用来证明「原文只出现在该出现的入口」）。
 * @param {string} sid 会话 id
 * @param {{turns:number, secret?:string, secretTurn?:number}} opts 形状
 * @returns {string} 日志路径
 */
function seed(sid, opts = {}) {
  const turns = Number.isSafeInteger(opts.turns) ? opts.turns : 3
  const secretTurn = Number.isSafeInteger(opts.secretTurn) ? opts.secretTurn : turns
  const events = []
  let seq = 0
  const push = (type, data, extra) => events.push(ev(seq++, type, data, extra))
  for (let turn = 1; turn <= turns; turn += 1) {
    push('turn/start', { turn })
    push('step/start', { turn, step: 1 })
    const text = turn === secretTurn && opts.secret ? '问题 ' + turn + ' ' + opts.secret : '问题 ' + turn
    push(
      'user/message',
      { id: 'u' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
      { surfaceOp: 'append' },
    )
    push(
      'assistant/message',
      {
        turn,
        step: 1,
        stream: [],
        message: { id: 'a' + turn, role: 'assistant', source: MODEL, content: [{ type: 'text', text: '回答 ' + turn }] },
      },
      { surfaceOp: 'append' },
    )
    push('step/end', { turn, step: 1 })
    push('turn/end', { turn, reason: { kind: 'completed' } })
  }
  const dir = path.join(HOME, 'sessions', 'proj-parity', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(
    logPath,
    encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: CWD, delegationDepth: 0 }, events),
  )
  return logPath
}

/** 磁盘 ctx：没有宿主服务（HTTP 与工具都只能读盘）。 */
const diskCtx = { get: () => undefined }

/** 假 webServer + 假 ctx：`apply()` 注册的 handler 全部捕获；工具走真实注册路径。 */
async function boot({ agents = null } = {}) {
  const routes = new Map()
  const host = {
    register: spec => {
      routes.set(spec.path, spec.handler)
      return () => {}
    },
  }
  const connection = { requestRejection: () => false }
  const services = { webServer: host, connection, ...(agents ? { agents } : {}) }
  const baseCtx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: name => services[name],
    inject: (_deps, fn) => fn(baseCtx),
    on: () => () => {},
  }
  const log = console.log
  const warn = console.warn
  console.log = () => {}
  console.warn = () => {}
  try {
    _internals.resetCapturedServicesForTests()
    apply(baseCtx)
  } finally {
    console.log = log
    console.warn = warn
  }
  // 工具入口：同一 ctx + 真实 ops 表（registerToolTolerantly 内部构建），
  // 只把 defineTool 换成捕获桩，避免依赖未安装的 @deepseek-ai/dsh-tools。
  let spec = null
  const toolCtx = {
    ...baseCtx,
    get: name => (name === 'tools' ? { register: s => ((spec = s), () => {}) } : services[name]),
  }
  const log2 = console.log
  console.log = () => {}
  try {
    _internals.registerToolTolerantly(toolCtx, async () => s => s)
    // loader 是 promise 链（生产里是动态 import）：等它落地再断言。
    await new Promise(resolve => setImmediate(resolve))
  } finally {
    console.log = log2
  }
  assert.ok(spec, '工具必须通过 registerToolTolerantly 注册成功（否则本文件的工具体断言无意义）')
  return { routes, spec, ctx: baseCtx }
}

/** 直接喂 req/res 调已注册的 handler。 */
async function call(routes, method, urlPath, { body } = {}) {
  const handler = routes.get(urlPath.split('?')[0])
  assert.ok(handler, `路由未注册: ${urlPath.split('?')[0]}`)
  const req = {
    method,
    url: urlPath,
    headers: { host: '127.0.0.1:3099', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
  const res = {
    status: null,
    payload: null,
    writeHead(status) {
      this.status = status
    },
    end(payload) {
      this.payload = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
  await handler(req, res)
  return res
}

/** 工具执行上下文：目标会话属于 CWD，满足 authorizeTarget 的 workspace 约束。 */
const exec = { agent: { session: { header: { cwd: CWD } } } }

/** 工具结果 → 文本（defineTool 的 output.schema 是 string，测试也按 string 对待）。 */
const textOf = out => (typeof out === 'string' ? out : JSON.stringify(out))

/** 工具文本里的消息行 → [{seq, visible, role, snippet}]。 */
function toolRows(text) {
  const rows = []
  for (const line of text.split('\n')) {
    const m = /^seq (\d+) \[(visible|shadowed)\] ([a-z]+): (.*)$/.exec(line)
    if (m) rows.push({ seq: Number(m[1]), label: m[2], role: m[3], snippet: m[4] })
  }
  return rows
}

/** 工具文本首行数字：`running: false; total: N; visible: M`。 */
function toolHeader(text) {
  const m = /running: (true|false); total: (\d+); visible: (\d+)/.exec(text)
  assert.ok(m, `工具 list 文本缺少数字头: ${text.split('\n')[0]}`)
  return { running: m[1] === 'true', total: Number(m[2]), visible: Number(m[3]) }
}

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

// ---------------------------------------------------------------------------
// 1. 读路径：工具 list ≡ GET /messages（全量视图）
// ---------------------------------------------------------------------------
test('读路径一致：工具 list 的数字/seq 集/snippet 与 GET /messages 全量视图逐条对上', async () => {
  const SID = 'session-10000000-1111-4222-8333-444455556666'
  seed(SID, { turns: 3 })
  const { routes, spec, ctx } = await boot()

  const http = await call(routes, 'GET', `/api/message-ops/messages?sessionId=${SID}`)
  assert.equal(http.status, 200)
  // 路由必须是共用函数的薄壳：同参数下与 opsList 逐字节等价（除 JSON 序列化外同构）。
  const shared = await _internals.opsList(ctx, SID, { compact: false, tailWindow: true })
  // 0.66.0：`stageSupported` 是**传输层能力标记**（客户端据此决定走 stage 还是直接写），
  // 不属于派生内容；除它之外仍必须与 opsList 逐字段相同。
  const { stageSupported, ...payloadWithoutCapability } = http.payload
  assert.equal(stageSupported, true, '服务端必须声明支持 stage')
  assert.deepEqual(payloadWithoutCapability, JSON.parse(JSON.stringify(shared)), 'GET /messages 不得在 opsList 结果之外增删内容字段')

  const toolText = textOf(await spec.execute({ action: 'list', sessionId: SID }, exec))
  const head = toolHeader(toolText)
  assert.equal(head.running, http.payload.running, 'running 必须同源')
  assert.equal(head.total, http.payload.total, 'total 必须同源')
  assert.equal(head.visible, http.payload.visibleCount, 'visible 计数必须同源')

  const rows = toolRows(toolText)
  const httpRows = http.payload.messages
  assert.equal(rows.length, httpRows.length, '工具必须列出与 /messages 同样多的行')
  assert.deepEqual(
    rows.map(r => r.seq),
    httpRows.map(r => r.seq),
    '两入口的行序与 seq 集必须一致（同一 opsList 派生）',
  )
  for (let i = 0; i < rows.length; i += 1) {
    assert.equal(rows[i].snippet, httpRows[i].snippet, `seq ${rows[i].seq} 的 snippet 两入口必须一字不差`)
    assert.equal(rows[i].role, httpRows[i].role, `seq ${rows[i].seq} 的 role 两入口必须一致`)
  }
})

// ---------------------------------------------------------------------------
// 2. 受众差异只允许一条：shadowed 原文给恢复 UI，不给模型
// ---------------------------------------------------------------------------
test('受众差异：shadowed 原文只对 HTTP 可见（恢复 UI 依赖），绝不进模型上下文', async () => {
  const SID = 'session-20000000-1111-4222-8333-444455556666'
  const SECRET = 'ORIGINAL-TEXT-DO-NOT-LEAK-7f3a'
  seed(SID, { turns: 3, secret: SECRET, secretTurn: 3 })
  // 回滚到第 3 轮的**用户消息**（3 轮夹具里 turn3 = seq 12..17，user 在 14）
  const markerSeq = await _internals.opsCommit(diskCtx, 'revert', SID, 14)
  assert.equal(markerSeq.ok, true)

  const { routes, spec } = await boot()
  const http = await call(routes, 'GET', `/api/message-ops/messages?sessionId=${SID}`)
  assert.equal(http.status, 200)

  const shadowed = http.payload.messages.filter(m => m.shadowed === true)
  assert.ok(shadowed.length >= 1, '夹具必须产生 shadowed 行（否则本用例无意义）')
  const hiddenUser = shadowed.find(m => m.role === 'user')
  assert.ok(hiddenUser, 'shadowed 里必须有用户消息')
  assert.equal(hiddenUser.visible, false)
  assert.equal(typeof hiddenUser.fullText, 'string', 'HTTP 必须保留原文（恢复 UI/回填依赖 fullText）')
  assert.match(hiddenUser.fullText, new RegExp(SECRET), 'HTTP 必须能拿到被回滚的原文')

  const toolText = textOf(await spec.execute({ action: 'list', sessionId: SID }, exec))
  assert.ok(!toolText.includes(SECRET), '已回滚原文绝不得通过工具进入模型上下文')
  assert.ok(
    !toolText.includes(`seq ${hiddenUser.seq} [`),
    `已回滚行（seq ${hiddenUser.seq}）不得出现在工具列表里`,
  )
  // 同一份数据：工具的行集必须正好是「未回滚」的那部分，不能多吃也不能少吃。
  const httpVisibleSeqs = http.payload.messages.filter(m => m.shadowed !== true).map(m => m.seq)
  assert.deepEqual(
    toolRows(toolText).map(r => r.seq),
    httpVisibleSeqs,
    '工具 list 只允许丢掉 shadowed 行，别的差异都是漂移',
  )
})

// ---------------------------------------------------------------------------
// 3. view=compact ≡ 全量视图（客户端读取字段的语义）
// ---------------------------------------------------------------------------
test('compact 投影：客户端读取的字段语义与全量视图一致，superseded/restoreComplete 同判', async () => {
  const SID = 'session-30000000-1111-4222-8333-444455556666'
  seed(SID, { turns: 4 })
  // 两次回滚：第二次覆盖第一次 → 第一条 marker 变成 superseded（dock 必须能隐藏它）
  const first = await _internals.opsCommit(diskCtx, 'revert', SID, 14)
  const second = await _internals.opsCommit(diskCtx, 'revert', SID, 8)
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)

  const { routes } = await boot()
  const full = await call(routes, 'GET', `/api/message-ops/messages?sessionId=${SID}`)
  const compact = await call(routes, 'GET', `/api/message-ops/messages?sessionId=${SID}&view=compact`)
  assert.equal(full.status, 200)
  assert.equal(compact.status, 200)
  assert.equal(compact.payload.messages.length, full.payload.messages.length, 'compact 不得少行')
  // 大小写不敏感（0.50.0 契约）：视图切换不能因为大小写静默退化。
  const upper = await call(routes, 'GET', `/api/message-ops/messages?sessionId=${SID}&view=COMPACT`)
  assert.deepEqual(upper.payload.messages, compact.payload.messages, 'view=COMPACT 必须等价于 view=compact')

  // 客户端（面板 canAct / 贴条 isActiveMarker / 行渲染）读取的字段。
  const CLIENT_FIELDS = [
    'seq',
    'role',
    'snippet',
    'time',
    'visible',
    'shadowed',
    'marker',
    'range',
    'id',
    'turnStartSeq',
    'restoreComplete',
    'committed',
    'superseded',
    'replayed',
    'replayedFrom',
  ]
  // `undefined` 与 `false` 是**同一个语义**（客户端全部写成 `=== true`），归一后必须相等。
  const norm = (row, key) => {
    const v = row[key]
    if (v === undefined) return false
    return v
  }
  for (let i = 0; i < full.payload.messages.length; i += 1) {
    const f = full.payload.messages[i]
    const c = compact.payload.messages[i]
    assert.equal(c.seq, f.seq)
    for (const key of CLIENT_FIELDS) {
      assert.deepEqual(norm(c, key), norm(f, key), `seq ${f.seq} 字段 ${key} 在 compact 与全量视图语义不一致`)
    }
  }

  // 闸门字段必须双向同判：superseded 的 marker 两个视图都必须标出来。
  const supersededFull = full.payload.messages.filter(m => m.superseded === true)
  const supersededCompact = compact.payload.messages.filter(m => m.superseded === true)
  assert.equal(supersededFull.length, 1, '夹具必须产生且只产生一个 superseded marker')
  assert.deepEqual(
    supersededCompact.map(m => m.seq),
    supersededFull.map(m => m.seq),
    'compact 漏投影 superseded → 面板/贴条会把已失效 marker 当成可恢复（服务端 409）',
  )
  assert.equal(supersededFull[0].marker, true)
  assert.equal(supersededFull[0].shadowed, true, '被后续回滚覆盖的 marker 必须同时是 shadowed')
})

// ---------------------------------------------------------------------------
// 4. 写闸门一致：running 409 + 参数 400（HTTP 状态与文案 ≡ 工具文案），零副作用
// ---------------------------------------------------------------------------
test('写闸门一致：running 409 与参数 400 在两入口同文案，且被拒时日志零变化', async () => {
  const SID = 'session-40000000-1111-4222-8333-444455556666'
  const logPath = seed(SID, { turns: 3 })
  const RUNNING = 'session is running; stop it first'
  const agents = { get: id => (id === SID || id === SID.replace(/^session-/, '') ? { status: 'running' } : undefined) }
  const { routes, spec } = await boot({ agents })
  const before = sha256(logPath)

  for (const action of ['revert', 'delete']) {
    const httpRes = await call(routes, 'POST', `/api/message-ops/${action}`, { body: { sessionId: SID, seq: 2 } })
    assert.equal(httpRes.status, 409, `${action}: HTTP 必须 409`)
    assert.equal(httpRes.payload.error, RUNNING)
    const toolText = textOf(await spec.execute({ action, sessionId: SID, seq: 2 }, exec))
    assert.equal(
      toolText,
      `${action} failed (409): ${RUNNING}`,
      `${action}: 工具文案必须与 HTTP 同一句 OpsError（0.55.0 起工具文本带状态码）`,
    )
  }
  const restoreHttp = await call(routes, 'POST', '/api/message-ops/restore', { body: { sessionId: SID, seq: 2 } })
  assert.equal(restoreHttp.status, 409, 'restore: HTTP 必须 409')
  assert.equal(restoreHttp.payload.error, RUNNING)
  const restoreTool = textOf(await spec.execute({ action: 'restore', sessionId: SID, seq: 2 }, exec))
  assert.equal(
    restoreTool,
    `restore failed (409): ${RUNNING}`,
    'restore: 工具文案必须与 HTTP 同一句 OpsError（0.55.0 起带状态码）',
  )

  // 参数闸门：同一句 OpsError，两个入口都必须 400。
  const badSeqHttp = await call(routes, 'POST', '/api/message-ops/revert', { body: { sessionId: SID, seq: 'abc' } })
  assert.equal(badSeqHttp.status, 400)
  assert.equal(badSeqHttp.payload.error, 'invalid seq')
  assert.equal(
    textOf(await spec.execute({ action: 'revert', sessionId: SID, seq: 'abc' }, exec)),
    'revert failed (400): invalid seq',
    '非法 seq 两入口必须同文案',
  )

  const badSessionHttp = await call(routes, 'POST', '/api/message-ops/delete', { body: { seq: 2 } })
  assert.equal(badSessionHttp.status, 400)
  assert.equal(badSessionHttp.payload.error, 'invalid sessionId')
  assert.equal(
    textOf(await spec.execute({ action: 'delete', sessionId: '', seq: 2 }, exec)),
    'delete failed (400): invalid sessionId',
    '缺 sessionId 两入口必须同文案',
  )

  const badUpToHttp = await call(routes, 'POST', '/api/message-ops/restore', {
    body: { sessionId: SID, seq: 26, upToSeq: 'x' },
  })
  assert.equal(badUpToHttp.status, 400)
  assert.equal(badUpToHttp.payload.error, 'invalid upToSeq')
  assert.equal(
    textOf(await spec.execute({ action: 'restore', sessionId: SID, seq: 26, upToSeq: 'x' }, exec)),
    'restore failed (400): invalid upToSeq',
    '非法 upToSeq 两入口必须同文案',
  )

  assert.equal(sha256(logPath), before, '所有被闸门拒绝的请求都不得改动会话日志')
})

// ---------------------------------------------------------------------------
// 5. 写结果字段一致：restore 的 restoredCount/skipped/range
// ---------------------------------------------------------------------------
test('写结果一致：restore 的 restoredCount/skipped/range 在 HTTP body 与工具文本同值', async () => {
  // 两份**完全相同**的夹具（restore 会写日志，不能让两个入口跑在同一份上）。
  const SID_HTTP = 'session-50000000-1111-4222-8333-444455556661'
  const SID_TOOL = 'session-50000000-1111-4222-8333-444455556662'
  seed(SID_HTTP, { turns: 3 })
  seed(SID_TOOL, { turns: 3 })
  const markerHttp = (await _internals.opsCommit(diskCtx, 'revert', SID_HTTP, 14)).eventSeq
  const markerTool = (await _internals.opsCommit(diskCtx, 'revert', SID_TOOL, 14)).eventSeq
  assert.equal(markerHttp, markerTool, '同形夹具的 marker seq 必须相同（否则下面的同值断言没有意义）')

  const { routes, spec } = await boot()
  const httpRes = await call(routes, 'POST', '/api/message-ops/restore', {
    body: { sessionId: SID_HTTP, seq: markerHttp },
  })
  assert.equal(httpRes.status, 200)
  const body = httpRes.payload
  assert.equal(body.ok, true)

  const toolText = textOf(await spec.execute({ action: 'restore', sessionId: SID_TOOL, seq: markerTool }, exec))
  // 工具文本：`restore ok: replayed N message(s) from range A..B (S skipped); appended event seqs ...`
  const m = /^restore ok: replayed (\d+) message\(s\) from range (\d+)\.\.(\d+) \((\d+) skipped\);/.exec(toolText)
  assert.ok(m, `工具 restore 文本形状漂移: ${toolText}`)
  assert.equal(Number(m[1]), body.restoredCount, 'restoredCount 两入口必须同值')
  assert.equal(Number(m[2]), body.range.startSeq, 'range.startSeq 两入口必须同值')
  assert.equal(Number(m[3]), body.range.endSeq, 'range.endSeq 两入口必须同值')
  assert.equal(Number(m[4]), body.skipped, 'skipped 两入口必须同值')
  assert.ok(Array.isArray(body.eventSeqs) && body.eventSeqs.length > 0, 'HTTP 必须回 eventSeqs（客户端进度条依赖）')
})

// ---------------------------------------------------------------------------
// 6. 路由表双向覆盖（真执行 apply() 捕获注册表后与客户端调用点比对）
// ---------------------------------------------------------------------------
test('入口覆盖：客户端每个调用点都在真实注册表里，且每个服务端端点都有客户端调用点', async () => {
  const { routes } = await boot()
  const clientDir = path.join(ROOT, 'src', 'client')
  const files = fs.readdirSync(clientDir).filter(f => f.endsWith('.js'))

  /** 客户端调用点：字面量路径 + `30-panel.js` 的 `'/api/message-ops/' + mode`（mode ∈ revert|delete）。 */
  const clientPaths = new Set()
  for (const file of files) {
    // 只扫**代码行**：注释里出现的路径（如 `统一读 /api/message-ops/*`）不是调用点。
    const source = fs
      .readFileSync(path.join(clientDir, file), 'utf8')
      .split('\n')
      .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n')
    // 字面量可以带查询串（面板 search 就是 `'/api/message-ops/search?sessionId=' + ...`）。
    for (const hit of source.matchAll(/['"`](\/api\/message-ops\/[^'"`\s]+)['"`]/g)) clientPaths.add(hit[1].split('?')[0])
    // 动态拼接（30-panel.js:714，mode 只会是 revert|delete —— branch 在 fetch 之前就 return 了）
    if (/'\/api\/message-ops\/' \+ mode/.test(source)) {
      clientPaths.add('/api/message-ops/revert')
      clientPaths.add('/api/message-ops/delete')
    }
  }

  const serverPaths = new Set(routes.keys())
  assert.ok(serverPaths.size >= 10, `服务端路由数量异常: ${serverPaths.size}`)

  for (const clientPath of clientPaths) {
    assert.ok(serverPaths.has(clientPath), `客户端调用了不存在的端点: ${clientPath}`)
  }
  for (const serverPath of serverPaths) {
    assert.ok(clientPaths.has(serverPath), `服务端端点没有任何客户端调用点（死端点）: ${serverPath}`)
  }
})
