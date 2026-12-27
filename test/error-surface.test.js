/**
 * 服务端错误面审计（0.57.0 round8 · error-surface）—— **全部真执行**。
 *
 * 契约（每条断言都对应一句可实现的产品承诺）：
 *  1. 状态码语义正确：参数 400 / 不存在 404 / 状态冲突 409 / 载荷过大 413 /
 *     磁盘满 507 / 权限 403 / 未知缺陷 500。**损坏日志与损坏 marker 是 409，不是
 *     404 也不是 500** —— 404 会让客户端把「日志坏了」读成「会话没了」。
 *  2. 文案可操作：说清「为什么」+「怎么办」；同一原因在不同端点、HTTP 面与工具面
 *     必须**同码同文案**（漂移检测）。
 *  3. 不泄露内部路径/堆栈：409/413/507 的响应体不得出现绝对路径或日志文件名；
 *     500 只说 `internal error (details in the dsh server log)`。
 *
 * 失败面来源：`src/index.js` 的路由与 ops*、`src/session-trash.js` 的回收站动作、
 * `src/ops-core.js` 的规划、`src/errors.js` 的映射。本文件直接驱动注册好的
 * handler（假 webServer，与 test/route-contract.test.js 同手法）与 `message_ops`
 * 工具，不启动真实服务器。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'

const HOME = makeTempDir('mops-error-surface-')
process.env.DSH_HOME = HOME

const { encodeSessionFile } = await import('../src/session-file.js')
const { apply, _internals, createMessageOpsTool } = await import('../src/index.js')
const { deleteSessionToTrash, purgeTrash, restoreTrash, trashRoot } = await import('../src/session-trash.js')

const ROOT = path.join(HOME, 'sessions')
const CWD = '/workspace/error-surface'
const OTHER_CWD = '/workspace/somewhere-else'

const SID_OK = 'session-e0000000-1111-4222-8333-000000000001'
const SID_TORN = 'session-e0000000-1111-4222-8333-000000000002'
const SID_CORRUPT = 'session-e0000000-1111-4222-8333-000000000003'
const SID_NOHDR = 'session-e0000000-1111-4222-8333-000000000004'
const SID_WIDE = 'session-e0000000-1111-4222-8333-000000000005'
const SID_AMBIG = 'session-e0000000-1111-4222-8333-000000000006'
const SID_RUN = 'session-e0000000-1111-4222-8333-000000000007'
const SID_LIVE = 'session-e0000000-1111-4222-8333-000000000008'
const SID_TRASH = 'session-e0000000-1111-4222-8333-000000000009'
const SID_CONC = 'session-e0000000-1111-4222-8333-00000000000a'
const SID_XWS = 'session-e0000000-1111-4222-8333-00000000000b'
const SID_READONLY = 'session-e0000000-1111-4222-8333-00000000000c'

const ev = (seq, type, data, extra) => ({ type, seq, time: 1_790_000_000_000 + seq, data, ...(extra || {}) })
const header = (id, cwd = CWD) => ({ type: 'session', version: 4, id, createdAt: 1, cwd, delegationDepth: 0 })
const userMsg = (seq, text) => ev(seq, 'user/message', { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' })
const assistantMsg = (seq, text) =>
  ev(
    seq,
    'assistant/message',
    {
      turn: 1,
      step: 1,
      stream: [],
      message: { id: 'a' + seq, role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text }] },
    },
    { surfaceOp: 'append' },
  )
const marker = (seq, startSeq, endSeq, extra) =>
  ev(
    seq,
    'system/message',
    {
      turn: 1,
      step: 1,
      message: { id: 'm' + seq, role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: `[消息回滚] 已回滚到 seq ${startSeq}` }] },
    },
    { sourceEventSeqs: [startSeq, startSeq + 1], surfaceOp: { op: 'replace', startSeq, endSeq }, ...(extra || {}) },
  )

/** 一份普通会话事件（turn1 闭合：写路径可用）。 */
function plainEvents(id) {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    userMsg(2, '第一问'),
    assistantMsg(3, '第一答'),
    ev(4, 'step/end', { turn: 1, step: 1 }),
    ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

function seed(slug, id, events, { cwd = CWD, version = 4, buffer } = {}) {
  const dir = path.join(ROOT, slug, id)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, buffer ?? encodeSessionFile(header(id, cwd), events))
  return logPath
}

const LOG_OK = seed('proj-errors', SID_OK, plainEvents(SID_OK))
const LOG_TORN = seed('proj-errors', SID_TORN, plainEvents(SID_TORN))
const LOG_CORRUPT = seed('proj-errors', SID_CORRUPT, null, { buffer: Buffer.from('GARBAGE-NOT-A-ZSTD-FRAME') })
const LOG_AMBIG_A = seed('proj-errors', SID_AMBIG, plainEvents(SID_AMBIG))
const LOG_AMBIG_B = seed('proj-other', SID_AMBIG, plainEvents(SID_AMBIG))
seed('proj-errors', SID_RUN, plainEvents(SID_RUN))
const LOG_LIVE = seed('proj-errors', SID_LIVE, plainEvents(SID_LIVE))
seed('proj-errors', SID_TRASH, plainEvents(SID_TRASH))
const LOG_CONC = seed('proj-errors', SID_CONC, plainEvents(SID_CONC))
seed('proj-errors', SID_XWS, plainEvents(SID_XWS), { cwd: OTHER_CWD })
const LOG_READONLY = seed('proj-errors', SID_READONLY, plainEvents(SID_READONLY))
// 损坏 marker：区间超 MAX_SPAN（真实语料里的伪造/损坏形态）→ 读路径必须 409。
seed('proj-errors', SID_WIDE, plainEvents(SID_WIDE).filter(e => e.seq !== 5).concat([marker(5, 2, 9_000_000)]))
// 撕裂尾：好帧 + 6 字节半帧（写入中被杀）。
{
  const good = encodeSessionFile(header(SID_TORN), plainEvents(SID_TORN))
  const half = zstdCompressSync(Buffer.from(JSON.stringify(userMsg(6, '半截')) + '\n'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  })
  fs.writeFileSync(LOG_TORN, Buffer.concat([good, half.subarray(0, 6)]))
}
// 无 header 行：帧结构完好，但没有任何 {type:"session"} 行（旧实现落 500）。
{
  seed('proj-errors', SID_NOHDR, plainEvents(SID_NOHDR)) // 先建目录，再覆盖成无 header 的帧
  const text = plainEvents(SID_NOHDR).map(e => JSON.stringify(e)).join('\n') + '\n'
  fs.writeFileSync(
    path.join(ROOT, 'proj-errors', SID_NOHDR, 'session.v4.jsonl.zstd'),
    zstdCompressSync(Buffer.from(text), { params: { [constants.ZSTD_c_checksumFlag]: 1 } }),
  )
}

// ---------------------------------------------------------------------------
// 假宿主：一次 apply()，服务面用可变 state 驱动（同一进程内测试互不重启插件）。
// ---------------------------------------------------------------------------
const state = {
  running: new Set([SID_RUN]),
  live: new Set([SID_LIVE]),
  rejectHttp: false,
  archiveRejects: false,
  unarchiveRejects: false,
}
const registry = {
  archived: new Set(),
  async archiveSession(id) {
    if (state.archiveRejects) throw new Error('activity still running (injected)')
    this.archived.add(id)
  },
  async unarchiveSession(id) {
    if (state.unarchiveRejects) throw new Error('injected unarchive failure')
    this.archived.delete(id)
  },
  async pinSession() {},
  get archivedSessionIds() {
    return [...this.archived]
  },
}
const services = {
  sessions: { get: id => (state.live.has(id) ? { id } : undefined) },
  agents: { get: id => (state.running.has(id) ? { status: 'running' } : undefined) },
  workspaceRegistry: registry,
}
const routes = new Map()
const host = {
  register(spec) {
    routes.set(spec.path, spec.handler)
    return () => {}
  },
}
const pluginCtx = {
  effect: fn => (typeof fn === 'function' ? fn() : fn),
  get: name => (name === 'webServer' ? host : name === 'connection' ? { requestRejection: () => (state.rejectHttp ? 401 : false) } : services[name]),
  inject: (_deps, fn) => fn({ get: name => services[name] }),
  on: () => () => {},
}
{
  const log = console.log
  console.log = () => {}
  try {
    apply(pluginCtx)
  } finally {
    console.log = log
  }
}

/** 直接喂注册好的 handler（与真实 HTTP 语义一致：method/url/headers/body）。 */
async function call(method, url, { headers = {}, body } = {}) {
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:3099', ...headers },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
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
  const handler = routes.get(url.split('?')[0])
  assert.ok(handler, '路由未注册: ' + url)
  await handler(req, res)
  return { status: res.status, error: res.payload && res.payload.error, payload: res.payload }
}
const post = (url, body, extra = {}) =>
  call('POST', url, { headers: { 'content-type': 'application/json', ...(extra.headers || {}) }, body: JSON.stringify(body), ...extra })

// ---------------------------------------------------------------------------
// 工具面：与生产同形的 ops 绑定 + 真实 authorizeTarget（不注入 stub）。
// ---------------------------------------------------------------------------
const defineTool = definition => definition
const toolCtx = { get: name => services[name] }
const tool = createMessageOpsTool({
  defineTool,
  ctx: toolCtx,
  ops: {
    list: (ctx, id, opts) => _internals.opsList(ctx, id, opts),
    search: (ctx, id, q, opts) => _internals.opsSearch(ctx, id, q, opts),
    text: (ctx, id, seq, opts) => _internals.opsText(id, seq, ctx, opts),
    revert: (ctx, id, seq) => _internals.opsCommit(ctx, 'revert', id, seq),
    delete: (ctx, id, seq) => _internals.opsCommit(ctx, 'delete', id, seq),
    restore: (ctx, id, seq, upToSeq) => _internals.opsRestore(ctx, id, seq, upToSeq),
  },
})
const execAs = cwd => ({ agent: { session: { header: { cwd } } } })
const runTool = async (args, cwd = CWD) => String(await tool.execute(args, execAs(cwd)))

/** 响应体不得出现绝对路径 / 日志文件名（内部路径泄露面）。 */
function assertNoInternalPaths(text, label) {
  assert.doesNotMatch(String(text), /(^|[\s"'(])\/(?:tmp|home|opt|mnt|var)\//, label + ' 不得含绝对路径: ' + text)
  assert.doesNotMatch(String(text), /\.zstd|\.jsonl/, label + ' 不得含日志文件名: ' + text)
}

/** 文案必须可操作：含「为什么」与至少一条下一步动作。 */
function assertActionable(text, label) {
  assert.match(String(text), /repair|retry|free space|permissions|restart|purge|discard|remove|stop|open the session/i, label + ' 必须给出下一步: ' + text)
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. 400：参数非法 —— 五个端点同一句
// ═══════════════════════════════════════════════════════════════════════════
test('400 参数非法：五个端点同码同文案（invalid sessionId / seq / upToSeq / discard）', async () => {
  const cases = [
    ['GET', '/api/message-ops/messages'],
    ['GET', '/api/message-ops/search?q=x'],
    ['GET', '/api/message-ops/text?seq=2'],
    ['POST', '/api/message-ops/revert', { seq: 2 }],
    ['POST', '/api/message-ops/delete', { seq: 2 }],
    ['POST', '/api/message-ops/restore', { seq: 2 }],
    ['POST', '/api/message-ops/session/delete', {}],
  ]
  for (const [method, url, body] of cases) {
    const res = body === undefined ? await call(method, url) : await post(url, body)
    assert.equal(res.status, 400, `${method} ${url} 必须 400（实际 ${res.status} ${JSON.stringify(res.payload)}）`)
    assert.equal(res.error, 'invalid sessionId', `${method} ${url} 必须同一句 invalid sessionId`)
  }
  // 非法 seq / upToSeq / discard / trashId：每类都点名参数，且示例值不被静默强转
  const badSeq = await call('GET', `/api/message-ops/text?sessionId=${SID_OK}&seq=1e3`)
  assert.deepEqual([badSeq.status, badSeq.error], [400, 'invalid seq'])
  for (const bad of ['2', true, 2.5]) {
    const res = await post('/api/message-ops/restore', { sessionId: SID_OK, seq: 2, upToSeq: bad })
    assert.equal(res.status, 400)
    assert.match(res.error, /invalid upToSeq/, '必须点名 upToSeq，实际: ' + res.error)
  }
  const badDiscard = await post('/api/message-ops/restore', { sessionId: SID_OK, seq: 2, discard: 'true' })
  assert.equal(badDiscard.status, 400)
  assert.match(badDiscard.error, /invalid discard \(boolean expected\)/)
  const badTrash = await post('/api/message-ops/session/purge', { trashId: '../etc' })
  assert.deepEqual([badTrash.status, badTrash.error], [400, 'invalid trashId'])
  // 形状非法（JSON 数组 / 标量）也必须点名期望形状，而不是只说 "invalid json"
  for (const shape of [JSON.stringify([1, 2]), JSON.stringify('hello'), JSON.stringify(42), JSON.stringify(null)]) {
    const badShape = await call('POST', '/api/message-ops/revert', {
      headers: { 'content-type': 'application/json' },
      body: shape,
    })
    assert.equal(badShape.status, 400, 'body=' + shape + ' 必须 400')
    assert.equal(badShape.error, 'invalid request body: expected a JSON object with sessionId/seq fields', 'body=' + shape)
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 2. 404：三种「目标不存在」各自点名对象
// ═══════════════════════════════════════════════════════════════════════════
test('404 目标不存在：不存在的会话 / seq / 回收站条目各自可辨认', async () => {
  const missingSid = 'session-ffffffff-1111-4222-8333-000000000000'
  const list = await call('GET', '/api/message-ops/messages?sessionId=' + missingSid)
  assert.deepEqual([list.status, list.error], [404, 'session log not found'])
  const text = await call('GET', `/api/message-ops/text?sessionId=${SID_OK}&seq=999`)
  assert.deepEqual([text.status, text.error], [404, 'seq not found'])
  const seq0 = await call('GET', `/api/message-ops/text?sessionId=${SID_OK}&seq=0`)
  assert.deepEqual([seq0.status, seq0.error], [404, 'no quotable message at seq 0'])
  const commit = await post('/api/message-ops/delete', { sessionId: SID_OK, seq: 999 })
  assert.equal(commit.status, 404)
  assert.match(commit.error, /seq 999 not found in this session log/)
  const sessionDelete = await post('/api/message-ops/session/delete', { sessionId: missingSid })
  assert.deepEqual([sessionDelete.status, sessionDelete.error], [404, 'session not found'])
  const restore = await post('/api/message-ops/session/restore', { trashId: '1700000000000-abcdef12' })
  assert.deepEqual([restore.status, restore.error], [404, 'trash entry not found'])
  const purge = await post('/api/message-ops/session/purge', { trashId: '1700000000000-abcdef12' })
  assert.deepEqual([purge.status, purge.error], [404, 'trash entry not found'])
})

// ═══════════════════════════════════════════════════════════════════════════
// 3. 405 / 415：方法 / Content-Type
// ═══════════════════════════════════════════════════════════════════════════
test('405 方法与 415 Content-Type：文案说明要求', async () => {
  const wrongMethod = await call('GET', '/api/message-ops/revert')
  assert.deepEqual([wrongMethod.status, wrongMethod.error], [405, 'method not allowed'])
  const wrongType = await call('POST', '/api/message-ops/revert', { headers: { 'content-type': 'text/plain' }, body: '{}' })
  assert.deepEqual([wrongType.status, wrongType.error], [415, 'content-type must be application/json'])
})

// ═══════════════════════════════════════════════════════════════════════════
// 4. 409 运行中：四条写入口同码同文案（漂移检测）
// ═══════════════════════════════════════════════════════════════════════════
test('409 会话运行中：四条写入口同码同文案，且零写入', async () => {
  const before = fs.readFileSync(path.join(ROOT, 'proj-errors', SID_RUN, 'session.v4.jsonl.zstd'))
  const expected = 'session is running; stop it first'
  for (const url of ['/api/message-ops/revert', '/api/message-ops/delete', '/api/message-ops/restore']) {
    const res = await post(url, { sessionId: SID_RUN, seq: 2 })
    assert.equal(res.status, 409, url + ' 必须 409')
    assert.equal(res.error, expected, url + ' 文案必须与其它入口一致')
  }
  const sessionDelete = await post('/api/message-ops/session/delete', { sessionId: SID_RUN, confirmTitle: '第一问' })
  assert.equal(sessionDelete.status, 409)
  assert.equal(sessionDelete.error, expected, '会话级删除必须与消息级写入口同一句')
  assert.deepEqual(fs.readFileSync(path.join(ROOT, 'proj-errors', SID_RUN, 'session.v4.jsonl.zstd')), before, '被拒时不得写日志')
})

// ═══════════════════════════════════════════════════════════════════════════
// 5. 409 撕裂尾：具体原因 + 修复动作 + 无绝对路径 + 零字节写入
// ═══════════════════════════════════════════════════════════════════════════
test('409 撕裂尾：说清「撕裂尾 + 打开宿主修复」，不泄路径，且一个字节都不写', async () => {
  const before = fs.readFileSync(LOG_TORN)
  const res = await post('/api/message-ops/revert', { sessionId: SID_TORN, seq: 2 })
  assert.equal(res.status, 409, '撕裂尾是状态冲突（409），不是内部 500')
  assert.match(res.error, /torn tail/, '必须点名撕裂尾（而不是被统一成「corrupt」）')
  assert.match(res.error, /open the session once in the dsh host so it repairs the log/, '必须给出修复动作')
  assert.match(res.error, /no bytes were appended/, '必须告知没有写入（用户可安全重试）')
  assertNoInternalPaths(res.error, '撕裂尾 409')
  assert.deepEqual(fs.readFileSync(LOG_TORN), before, '被拒时日志必须逐字节不变')
  // 工具面同一句（模型不能看到客户端看不到的细节）
  const toolText = await runTool({ action: 'delete', sessionId: SID_TORN, seq: 2 })
  assert.equal(toolText, 'delete failed (409): ' + res.error, 'HTTP 与工具面必须同码同文案')
  // 同族的另一条写闸（header 无 format version）：保留具体原因，不被统一成「corrupt」
  const legacySid = 'session-e0000000-1111-4222-8333-00000000000f'
  const legacyDir = path.join(ROOT, 'proj-errors', legacySid)
  fs.mkdirSync(legacyDir, { recursive: true })
  fs.writeFileSync(
    path.join(legacyDir, 'session.v4.jsonl.zstd'),
    encodeSessionFile({ type: 'session', id: legacySid, createdAt: 1, cwd: CWD, delegationDepth: 0 }, plainEvents(legacySid)),
  )
  const legacy = await post('/api/message-ops/revert', { sessionId: legacySid, seq: 2 })
  assert.equal(legacy.status, 409)
  assert.match(legacy.error, /no numeric format version/, '必须保留具体原因（不是笼统 corrupt）')
  assert.match(legacy.error, /migrates/, '必须给出迁移下一步')
  assertNoInternalPaths(legacy.error, '无版本号 409')
})

// ═══════════════════════════════════════════════════════════════════════════
// 6. 409 损坏日志：读 / 写 / 工具三面同一句修复文案（旧实现部分落 500）
// ═══════════════════════════════════════════════════════════════════════════
test('409 损坏日志：/messages /text /revert 与工具面同一句修复文案，且不泄路径', async () => {
  const expected = 'session log is corrupt or unreadable; open it once in the dsh host to repair, then retry'
  const list = await call('GET', '/api/message-ops/messages?sessionId=' + SID_CORRUPT)
  assert.deepEqual([list.status, list.error], [409, expected], '/messages 必须 409 + 统一修复文案')
  const text = await call('GET', `/api/message-ops/text?sessionId=${SID_CORRUPT}&seq=2`)
  assert.deepEqual([text.status, text.error], [409, expected], '/text 必须同码同文案')
  const revert = await post('/api/message-ops/revert', { sessionId: SID_CORRUPT, seq: 2 })
  assert.deepEqual([revert.status, revert.error], [409, expected], '/revert 必须同码同文案（不是 500）')
  assertNoInternalPaths(list.error, '损坏日志 409')
  const toolText = await runTool({ action: 'list', sessionId: SID_CORRUPT })
  assert.equal(toolText, 'list failed (409): ' + expected, '工具面必须与 HTTP 同一句（旧实现漏状态码、泄内部诊断）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 7. 409 无 header 行（**旧实现落 500**）：读/写两面都必须 409 + 修复指引
// ═══════════════════════════════════════════════════════════════════════════
test('409 无 header 行的日志（旧 500）：读/写两面都必须 409 并给规则修复指引', async () => {
  for (const [label, res] of [
    ['/messages', await call('GET', '/api/message-ops/messages?sessionId=' + SID_NOHDR)],
    ['/search', await call('GET', '/api/message-ops/search?sessionId=' + SID_NOHDR + '&q=x')],
    ['/text', await call('GET', `/api/message-ops/text?sessionId=${SID_NOHDR}&seq=2`)],
    ['/revert', await post('/api/message-ops/revert', { sessionId: SID_NOHDR, seq: 2 })],
  ]) {
    assert.equal(res.status, 409, label + ' 必须 409（旧实现是 500 internal error）')
    assert.equal(res.error, 'session log is corrupt or unreadable; open it once in the dsh host to repair, then retry', label + ' 必须同一句修复文案')
    assertNoInternalPaths(res.error, label)
  }
  // 映射层单测：这条文案此前**根本没被识别**（errorStatusOf 返回 500）
  assert.equal(_internals.errorStatusOf(new Error('session log /x/y/session.v4.jsonl.zstd: no {type:"session"} header line in any frame')), 409)
  assert.equal(_internals.errorStatusOf(new Error('session log /x/y/session.v4.jsonl.zstd: no zstd header frame')), 409)
  assert.equal(_internals.errorStatusOf(new Error('session log /x/y/session.v4.jsonl.zstd: malformed header frame')), 409)
})

// ═══════════════════════════════════════════════════════════════════════════
// 8. 409 损坏 marker 区间（**旧实现是 404**）：不得让客户端误判「会话已删除」
// ═══════════════════════════════════════════════════════════════════════════
test('409 损坏 marker 区间（旧 404）：必须 409 + 可操作，客户端才不会当「会话没了」', async () => {
  const res = await call('GET', '/api/message-ops/messages?sessionId=' + SID_WIDE)
  assert.equal(res.status, 409, '日志内容损坏是状态冲突（409）；404 会让 dock 永久隐藏该会话')
  assert.match(res.error, /corrupt replace marker/, '必须点名「损坏的 replace marker」')
  assert.match(res.error, /exceeds MAX_SPAN/, '必须给出可核对的判据')
  assert.match(res.error, /export the session first/, '必须给出下一步（先导出再修标记）')
  assertActionable(res.error, '损坏 marker')
  assertNoInternalPaths(res.error, '损坏 marker 409')
  // 映射层：session-file 的 404 与 ops-core 的 409 必须收敛成同一个 409
  assert.equal(_internals.errorStatusOf(new (await import('../src/session-file.js')).OpsError('surface replace span too large: [2..9000000] exceeds MAX_SPAN=1000000', 404)), 409)
})

// ═══════════════════════════════════════════════════════════════════════════
// 9. 409 ambiguous：不带绝对路径；路由与回收站模块同一句
// ═══════════════════════════════════════════════════════════════════════════
test('409 同一 id 命中两个 project 目录：不含绝对路径，路由与回收站同文案', async () => {
  const res = await call('GET', '/api/message-ops/messages?sessionId=' + SID_AMBIG)
  assert.equal(res.status, 409)
  assert.match(res.error, /found 2 project directories/, '文案必须报命中数量')
  assert.doesNotMatch(res.error, /proj-errors|proj-other|\/tmp\//, '不得把绝对路径/ slug 拼进响应体（旧实现两个都拼了）')
  assert.match(res.error, /remove the stale copy/, '必须给出下一步')
  let trashError = null
  try {
    await deleteSessionToTrash(pluginCtx, SID_AMBIG, '第一问')
  } catch (err) {
    trashError = err
  }
  assert.ok(trashError, '回收站删除也必须拒歧义')
  assert.equal(trashError.status, 409)
  assert.equal(trashError.message, res.error, '同一原因（歧义）在路由与回收站必须同一句文案')
  void LOG_AMBIG_A
  void LOG_AMBIG_B
})

// ═══════════════════════════════════════════════════════════════════════════
// 10. 403 跨 workspace：只有模型工具有这个维度（HTTP 由围栏授权）
// ═══════════════════════════════════════════════════════════════════════════
test('403 跨 workspace：工具拒绝并说明范围；HTTP 面按围栏授权（无 workspace 维度）', async () => {
  const denied = await runTool({ action: 'list', sessionId: SID_XWS, }, CWD)
  assert.equal(denied, 'list failed (403): target session belongs to another workspace; only sessions whose cwd equals this agent\'s cwd can be read or changed here')
  const allowed = await runTool({ action: 'list', sessionId: SID_XWS }, OTHER_CWD)
  assert.match(allowed, /^session /, '同 workspace 的 agent 必须放行')
  // HTTP：围栏（回环/同源/BrowserAuth）才是授权面 —— 没有 caller cwd 概念。
  const httpOk = await call('GET', '/api/message-ops/messages?sessionId=' + SID_XWS)
  assert.equal(httpOk.status, 200, 'HTTP 路由不按 cwd 拒绝（授权由 fence 负责）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 11. 409 回收站清单损坏（可解析但形状坏，**旧实现落 500**）
// ═══════════════════════════════════════════════════════════════════════════
function trashEntry(id, manifest) {
  const dir = path.join(trashRoot(), id)
  fs.mkdirSync(path.join(dir, 'data', 'proj-errors', SID_OK), { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  return id
}
test('409 回收站清单损坏：可解析但形状坏 → 409 + purge 出口（旧实现 500 internal error）', async () => {
  const badShape = trashEntry('1700000000001-aaaaaaaa', {
    version: 1,
    sessionId: SID_OK,
    state: 'trashed',
    dirs: [{ rel: 'a/b/c' }],
  })
  const res = await post('/api/message-ops/session/restore', { trashId: badShape })
  assert.equal(res.status, 409, '清单形状损坏是状态冲突（409），旧实现是 500 且被脱敏')
  assert.match(res.error, /trash entry is corrupt/)
  assert.match(res.error, /purge it by id instead of restoring/, '必须给出口（同一句用于不可解析清单）')
  assertNoInternalPaths(res.error, '损坏清单 409')
  // 不可解析清单：同一句出口（两条路径必须同码同文案）
  const unreadable = trashEntry('1700000000002-bbbbbbbb', '{not json')
  const res2 = await post('/api/message-ops/session/restore', { trashId: unreadable })
  assert.deepEqual([res2.status, res2.error], [409, 'trash entry is corrupt (unreadable manifest); purge it by id instead of restoring'])
  assert.equal(res.error.slice(0, 23), res2.error.slice(0, 23), '两条损坏路径必须以同一句开头（漂移检测）')
})

// ═══════════════════════════════════════════════════════════════════════════
// 12. 409 purge 活会话：必须说「重启宿主」
// ═══════════════════════════════════════════════════════════════════════════
test('活会话 purge：改为 200 deferred，文案说明「重启宿主后自动删文件」（0.63.0）', async () => {
  const entry = trashEntry('1700000000003-cccccccc', {
    version: 1,
    sessionId: SID_LIVE,
    state: 'pending-move',
    dirs: [{ rel: path.join('proj-errors', SID_LIVE) }],
  })
  const res = await post('/api/message-ops/session/purge', { trashId: entry })
  // 0.63.0：用户已经表达「现在永久删除」，宿主占用文件不是错误 —— 记下意图，
  // 下次宿主启动时补做。响应必须仍是可解析的「成功」，并说清什么时候生效。
  assert.equal(res.status, 200, '活会话永久删除不再 409（改为延后执行）')
  assert.equal(res.payload.deferred, true)
  assert.match(res.payload.reason || '', /still loaded in the host/, '必须说明为什么延后（宿主仍加载）')
  assert.match(res.payload.reason || '', /next starts|restarts/, '必须说明什么时候真正删除')
})

test('force 参数只接受布尔：字符串/数字 → 400（不得当成强制删除）', async () => {
  const entry = trashEntry('1700000000004-dddddddd', {
    version: 1,
    sessionId: SID_LIVE,
    state: 'pending-move',
    dirs: [{ rel: path.join('proj-errors', SID_LIVE) }],
  })
  for (const bad of ['true', 1, {}, []]) {
    const res = await post('/api/message-ops/session/purge', { trashId: entry, force: bad })
    assert.equal(res.status, 400, `force=${JSON.stringify(bad)} 必须 400`)
    assert.match(res.error, /invalid force/)
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 13. 409 unarchive 被宿主拒绝（**旧实现落 500**）
// ═══════════════════════════════════════════════════════════════════════════
test('409 unarchive 被拒（旧 500）：必须说明会话仍被归档 + 重启宿主', async () => {
  state.unarchiveRejects = true
  try {
    const { trashId } = await deleteSessionToTrash(pluginCtx, SID_TRASH, '第一问')
    const res = await post('/api/message-ops/session/restore', { trashId })
    assert.equal(res.status, 409, '宿主拒绝 unarchive 是状态冲突（409），不是内部 500')
    assert.match(res.error, /unarchive failed/)
    assert.match(res.error, /still hidden from the sidebar/, '必须说明用户会看到什么（会话仍隐藏）')
    assert.match(res.error, /restart the dsh host/, '必须给出下一步')
  } finally {
    state.unarchiveRejects = false
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 14. 507 磁盘满：同一次 ENOSPC 在回收站与消息级写入必须同码同风格
// ═══════════════════════════════════════════════════════════════════════════
test('507 磁盘满：回收站清单 ENOSPC 与消息级 append ENOSPC 都是 507 可操作', async () => {
  // ① 回收站：清单 rename 时 ENOSPC（真实注入到 fs.renameSync 调用点）
  const sid = 'session-e0000000-1111-4222-8333-00000000000d'
  seed('proj-errors', sid, plainEvents(sid))
  const realRename = fs.renameSync
  fs.renameSync = (src, dst) => {
    if (String(src).endsWith('manifest.json.tmp')) {
      const error = new Error('ENOSPC: no space left on device (injected)')
      error.code = 'ENOSPC'
      throw error
    }
    return realRename(src, dst)
  }
  try {
    const res = await post('/api/message-ops/session/delete', { sessionId: sid, confirmTitle: '第一问' })
    assert.equal(res.status, 507, '回收站磁盘满必须 507（旧实现已修，此处锁回归）')
    assert.match(res.error, /out of disk space/, '必须说明磁盘满')
    assert.match(res.error, /free space/, '必须给出下一步')
    assert.match(res.error, /session log itself is unchanged/, '必须给出保证（日志未改动）')
    assertNoInternalPaths(res.error, '回收站 507')
  } finally {
    fs.renameSync = realRename
  }
  // ② 消息级：真实 /dev/full 写入（内核返回 ENOSPC，不是注入）
  if (process.platform !== 'linux') return
  const appendError = await _internals.diskAppend('/dev/full', [userMsg(0, '写不进去')]).catch(err => err)
  assert.ok(appendError, '/dev/full 写入必须失败')
  const status = _internals.errorStatusOf(appendError)
  assert.equal(status, 507, '消息级磁盘满必须与回收站同码（旧实现是脱敏 500）')
  const pub = _internals.publicErrorOf(appendError, status)
  assert.match(pub.error, /disk is full|could not be rolled back/, '必须说明结果未知（可能留半帧）')
  assert.match(pub.error, /repairs the log/, '必须给出修复下一步')
  assertNoInternalPaths(pub.error, '消息级 507')
})

// ═══════════════════════════════════════════════════════════════════════════
// 14b. 未知结果：搬目录成功、写清单失败、回滚也失败 → 必须明说「文件可能已被分开」
// ═══════════════════════════════════════════════════════════════════════════
test('507 未知结果：move 成功 + 清单失败 + 回滚失败 → 不谎称「日志未改动」，指向回收站条目', async () => {
  const sid = 'session-e0000000-1111-4222-8333-000000000010'
  seed('proj-errors', sid, plainEvents(sid))
  const realRename = fs.renameSync
  let manifestRenames = 0
  fs.renameSync = (src, dst) => {
    const s = String(src)
    const d = String(dst)
    // 第二次写清单（move 之后的那次）注入 ENOSPC
    if (d.endsWith('manifest.json')) {
      manifestRenames += 1
      if (manifestRenames === 2) {
        const error = new Error('ENOSPC: no space left on device (injected)')
        error.code = 'ENOSPC'
        throw error
      }
    }
    // 回滚搬运（trash → sessions）注入 EACCES：让「回滚也失败」真实发生
    if (s.includes(path.join('trash', 'session-ops')) && d.includes(path.join('sessions', 'proj-errors'))) {
      const error = new Error('EACCES: permission denied (injected rollback)')
      error.code = 'EACCES'
      throw error
    }
    return realRename(src, dst)
  }
  try {
    const res = await post('/api/message-ops/session/delete', { sessionId: sid, confirmTitle: '第一问' })
    assert.equal(res.status, 507, '原始失败原因（磁盘满）决定状态码')
    assert.match(res.error, /could not be moved back/, '必须明说回滚失败')
    assert.match(res.error, /split between the sessions directory and the trash/, '必须报告已知后果（文件可能被分开）')
    assert.match(res.error, /recycle-bin entry/, '必须指向回收站里的那条条目')
    assert.doesNotMatch(res.error, /session log itself is unchanged/, '结果未知时不得声称「日志未改动」')
    assertNoInternalPaths(res.error, '未知结果 507')
  } finally {
    fs.renameSync = realRename
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 15. 403 权限：日志只读 / 回收站目录不可读 —— 都要给「改权限」这一步
// ═══════════════════════════════════════════════════════════════════════════
test('403 权限：日志只读与回收站目录不可读都是 403 + 改权限指引（旧实现 500）', {
  skip: process.getuid && process.getuid() === 0 ? 'root 无视权限位' : false,
}, async () => {
  const before = fs.readFileSync(LOG_READONLY)
  fs.chmodSync(LOG_READONLY, 0o444)
  try {
    const res = await post('/api/message-ops/revert', { sessionId: SID_READONLY, seq: 2 })
    assert.equal(res.status, 403, '写权限不足必须 403（旧实现 500 internal error）')
    assert.match(res.error, /permission denied on the session log/)
    assert.match(res.error, /fix the permissions of the dsh data directory/, '必须给出下一步')
    assertNoInternalPaths(res.error, '日志 403')
    assert.deepEqual(fs.readFileSync(LOG_READONLY), before, '被拒时日志必须不变')
  } finally {
    fs.chmodSync(LOG_READONLY, 0o644)
  }
  const root = trashRoot()
  fs.mkdirSync(root, { recursive: true })
  const mode = fs.statSync(root).mode
  fs.chmodSync(root, 0o000)
  try {
    const res = await call('GET', '/api/message-ops/session/trash')
    assert.equal(res.status, 403, '回收站目录不可读必须 403（旧实现 500 internal error）')
    assert.match(res.error, /permission denied on the trash directory/)
    assert.match(res.error, /fix the permissions of the dsh data directory/)
  } finally {
    fs.chmodSync(root, mode)
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 16. 413：读降级为尾窗（200）/ 写 413 + 放宽方式 / 请求体 413 + 上限
// ═══════════════════════════════════════════════════════════════════════════
test('413 超大会话：读走只读尾窗（200），写 413 并给放宽方式；请求体 413 带上限', async t => {
  _internals.setMaxLogBytes(1) // 绕过 config 下限，直接测闸
  t.after(() => _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES))
  const list = await call('GET', '/api/message-ops/messages?sessionId=' + SID_OK)
  assert.equal(list.status, 200, '/messages 必须降级为只读尾窗而不是 413（0.52.0 契约）')
  assert.equal(list.payload.partial, true)
  const search = await call('GET', `/api/message-ops/search?sessionId=${SID_OK}&q=第一问`)
  assert.equal(search.status, 200, '/search 同样降级（窗口外搜不到必须由 partial 标记，不能 413）')
  for (const [label, res] of [
    ['/revert', await post('/api/message-ops/revert', { sessionId: SID_OK, seq: 2 })],
    ['/restore', await post('/api/message-ops/restore', { sessionId: SID_OK, seq: 2 })],
  ]) {
    assert.equal(res.status, 413, label + ' 写路径必须 413')
    assert.match(res.error, /session log too large to load safely/, '必须说明是日志过大')
    assert.match(res.error, /config\.maxLogBytes/, '必须给出放宽方式')
    assert.match(res.error, /compacting or exporting/, '必须给出首选出路')
    assertNoInternalPaths(res.error, label + ' 413')
  }
  // /text：窗口内但**不是消息行**（结构事件 seq=1）→ 413，且必须给出窗口起点。
  // 这是任务清单里的特别检查项：不能回 404（会被读成「消息不存在」），也不能只说「太大」。
  const textOutOfWindow = await call('GET', `/api/message-ops/text?sessionId=${SID_OK}&seq=1`)
  assert.equal(textOutOfWindow.status, 413, '/text 取不到的行必须 413（不是 404）')
  assert.match(textOutOfWindow.error, /read-only tail window/, '必须说明是只读尾窗')
  assert.match(textOutOfWindow.error, /window starts at seq \d+/, '必须给出窗口起点')
  assert.match(textOutOfWindow.error, /config\.maxLogBytes/, '必须给出放宽方式')
  assertNoInternalPaths(textOutOfWindow.error, '/text 413')
  // /search：尾窗本身无法建立（单帧超过窗口上限）时才 413 —— 此时没有「窗口起点」可
  // 报告（窗口不存在），文案必须仍给放宽方式；窗口可用时走 partial（见上面 200 断言）。
  const searchNoWindow = await _internals
    .opsSearch(pluginCtx, SID_OK, 'x', { tailWindow: true, tailWindowOptions: { maxWindowBytes: 1 } })
    .then(() => null)
    .catch(err => err)
  assert.ok(searchNoWindow, '尾窗无法建立时必须拒绝，不能假装搜过')
  assert.equal(searchNoWindow.status, 413)
  assert.match(searchNoWindow.message, /session log too large to load safely/)
  assert.match(searchNoWindow.message, /config\.maxLogBytes/, '必须给出放宽方式')
  _internals.setMaxLogBytes(_internals.DEFAULT_MAX_LOG_BYTES)
  const tooBig = await call('POST', '/api/message-ops/revert', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: SID_OK, seq: 2, pad: 'a'.repeat(1024 * 1024 + 8) }),
  })
  assert.equal(tooBig.status, 413, '请求体超限必须 413')
  assert.match(tooBig.error, /request body too large \(max 1048576 bytes\)/, '必须给出实际上限')
})

// ═══════════════════════════════════════════════════════════════════════════
// 17. 500 兜底：未知异常只说 internal error（不泄路径/栈），工具面同投影
// ═══════════════════════════════════════════════════════════════════════════
test('500 兜底：未知异常只说 internal error（无路径/栈），工具面同一投影', async () => {
  const unknown = new Error("ENOENT: no such file or directory, open '/home/secret/.dsh/sessions/x/session.v4.jsonl.zstd'")
  assert.equal(_internals.errorStatusOf(unknown), 500)
  const pub = _internals.publicErrorOf(unknown, 500)
  assert.deepEqual(pub, { status: 500, error: 'internal error (details in the dsh server log)' })
  assertNoInternalPaths(pub.error, '未知 500')
  const toolText = await runTool({ action: 'list', sessionId: 'session-ffffffff-1111-4222-8333-000000000000' })
  assert.match(toolText, /^list failed \(404\): session log not found$/, '未知会话是 404；工具面必须带状态码且同 HTTP 文案')
})

// ═══════════════════════════════════════════════════════════════════════════
// 18. 并发：同 seq 两个 delete —— 只成功一个，另一个 409，不写重复 marker
// ═══════════════════════════════════════════════════════════════════════════
test('409 并发写：同 seq 两个 delete 串行化，第二个 409 且不写重复 marker', async () => {
  const before = (await import('../src/session-file.js')).readSessionFile(LOG_CONC).events.length
  const [a, b] = await Promise.all([
    post('/api/message-ops/delete', { sessionId: SID_CONC, seq: 2 }),
    post('/api/message-ops/delete', { sessionId: SID_CONC, seq: 2 }),
  ])
  const statuses = [a.status, b.status].sort((x, y) => x - y)
  assert.deepEqual(statuses, [200, 409], `并发双 delete 必须一个成功一个 409，实际 ${JSON.stringify(statuses)}`)
  const rejected = a.status === 409 ? a : b
  assert.match(rejected.error, /not visible on current surface|not found/, '被拒方必须说明状态已变（可重读后重试）')
  const after = (await import('../src/session-file.js')).readSessionFile(LOG_CONC).events
  const markers = after.filter(e => e.type === 'system/message' && e.data && e.data.turn != null && e.surfaceOp && e.surfaceOp.op === 'replace')
  assert.equal(markers.length, 1, `必须只写一个 marker（实际 ${markers.length}）`)
  assert.equal(after.length > before, true, '成功方必须真的写入')
})

// ═══════════════════════════════════════════════════════════════════════════
// 19. 工具面 = HTTP 面：同码同文案，且剥掉内部 [resolve:] 诊断
// ═══════════════════════════════════════════════════════════════════════════
test('工具面与 HTTP 面同码同文案，且剥掉内部 [resolve:] 诊断', async () => {
  const http = await post('/api/message-ops/delete', { sessionId: SID_OK, seq: 999 })
  assert.equal(http.status, 404)
  assert.doesNotMatch(http.error, /\[resolve:/, 'HTTP 响应体不得带内部诊断')
  const toolText = await runTool({ action: 'delete', sessionId: SID_OK, seq: 999 })
  assert.equal(toolText, 'delete failed (404): ' + http.error, '工具面必须与 HTTP 完全同码同文案')
  assert.doesNotMatch(toolText, /\[resolve:/, '工具面不得把内部诊断喂给模型')
  // 内部诊断本身必须仍然进服务端日志（不能为了脱敏而丢掉排障信息）
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => warns.push(args.join(' '))
  try {
    _internals.publicErrorOf(new (await import('../src/session-file.js')).OpsError('seq 9 not visible on current surface [resolve: captured:miss]', 409), 409)
  } finally {
    console.warn = origWarn
  }
  assert.ok(warns.some(line => line.includes('[resolve: captured:miss]')), '内部诊断必须留在日志里')
})

// ═══════════════════════════════════════════════════════════════════════════
// 20. 宿主服务不可见 / archive 失败：必须说清「重启宿主」或「先停掉活动」
// ═══════════════════════════════════════════════════════════════════════════
test('409 宿主服务不可见 / archive 失败：都给出「重启宿主」或「停掉活动」这一步', async () => {
  // ① live 会话 + workspace registry 不可见 → 不能搬目录（宿主 fd 仍指向文件）
  const savedRegistry = services.workspaceRegistry
  services.workspaceRegistry = undefined
  try {
    const liveDelete = await post('/api/message-ops/session/delete', { sessionId: SID_LIVE, confirmTitle: '第一问' })
    assert.equal(liveDelete.status, 409, '服务不可见时不能假装删除成功')
    assert.match(liveDelete.error, /workspace service is unavailable/)
    assert.match(liveDelete.error, /restart the host/, '必须给出下一步')
    // ② pending-move 条目的 restore：没有 registry 就不能取消归档
    const entry = trashEntry('1700000000004-dddddddd', {
      version: 1,
      sessionId: SID_LIVE,
      state: 'pending-move',
      dirs: [{ rel: path.join('proj-errors', SID_LIVE) }],
      archivedVariant: SID_LIVE,
    })
    const cancelArchive = await post('/api/message-ops/session/restore', { trashId: entry })
    assert.equal(cancelArchive.status, 409)
    assert.match(cancelArchive.error, /workspace service is unavailable/)
    assert.match(cancelArchive.error, /host reloads|restart/, '必须给出下一步')
  } finally {
    services.workspaceRegistry = savedRegistry
  }
  // ③ archive 被宿主拒绝：409 + 「停掉活动」+ 不泄露宿主原文
  state.archiveRejects = true
  try {
    const sid = 'session-e0000000-1111-4222-8333-00000000000e'
    seed('proj-errors', sid, plainEvents(sid))
    const res = await post('/api/message-ops/session/delete', { sessionId: sid, confirmTitle: '第一问' })
    assert.equal(res.status, 409, 'archive 被拒必须 409')
    assert.match(res.error, /archive failed/, '必须点名是 archive 失败')
    assert.match(res.error, /active work/, '必须说明为什么（仍有活动）')
    assert.match(res.error, /stop that work/, '必须给出下一步')
    assert.match(res.error, /restart the dsh host if it persists/, '必须给出兜底下一步')
    assert.doesNotMatch(res.error, /injected/, '不得把宿主原始错误串拼进响应体')
    assertNoInternalPaths(res.error, 'archive 409')
  } finally {
    state.archiveRejects = false
  }
})
