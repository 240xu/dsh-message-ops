/**
 * 0.80.9 服务端安全/健壮性加固（真实 HTTP socket + 文件系统 TOCTOU/权限）。
 *
 * 覆盖可证实缺陷：
 *  - 真实 HTTP：前置拒绝（415/405/fence 401/403）不消费请求体却保持 keep-alive，
 *    慢/未发完 body 会长期占住连接；应回 Connection: close 并关闭 socket。
 *  - 真实 HTTP：慢流 30s deadline 需要测试钩子验证 408 + close；chunked 排空/超限、
 *    Content-Length 预拒、客户端中途 abort 均按预期。
 *  - stage-store：lstat→readFile 窗口可用 symlink 换读外部文件（O_NOFOLLOW+fstat）；
 *    既有目录/文件权限未收紧到 0700/0600；有界读取。
 *  - prefs：既有目录权限未收紧到 0700。
 *  - session-trash：manifest/目录权限非 0700/0600；manifest.json.tmp 固定路径可被
 *    symlink 预置 → 写穿外部文件并 rename 成 symlink；manifest 读取 lstat→readFile
 *    窗口与无界读取。
 *  - delete-core：deleteProducedFile 对 FIFO/socket 等特殊文件应显式 not-a-file。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { makeTempDir } from './_tmp.js'

const HOME = makeTempDir('iso-h9-home-')
process.env.DSH_HOME = HOME
process.env.DSH_MESSAGE_OPS_DEBUG = ''

const stageStore = await import('../src/stage-store.js')
const prefs = await import('../src/prefs.js')
const trash = await import('../src/session-trash.js')
const auth = await import('../src/auth.js')
const main = await import('../src/index.js')
const managerModule = await import('../src/merged/manager/index.js')
const { deleteProducedFile } = await import('../src/merged/manager/delete-core.js')
const { resetCapturedServicesForTests: resetManagerCaptured } = await import('../src/merged/manager/session-data.js')
const { encodeSessionFile } = await import('../src/session-file.js')

const SID = 'session-a1b2c3d4-1111-4222-8333-444455556666'
const DLJ = 'application/json'
const HOST = 'host: 127.0.0.1\r\n'
const BASE = 1799000000000
/**
 * 服务端主动关闭应远快于 keep-alive 超时（Node 默认 5s）；原 600ms 预算在高负载下
 * 会因调度延迟假红（实测接近 600ms）。关闭上限放宽到 2.5s，waitMs 取 3s：
 * 若服务端未主动关闭，等待计时器 destroy 后 closeMs≈waitMs 会超过上限而失败。
 */
const CLOSE_BUDGET_MS = 2500
const CLOSE_WAIT_MS = 3000

function tempHome(t) {
  const home = makeTempDir('iso-h9-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    fs.rmSync(home, { recursive: true, force: true })
  })
  return home
}

function modeOf(p) {
  return fs.statSync(p).mode & 0o777
}

// ---------------------------------------------------------------------------
// 真实 HTTP 服务（主插件 + 管理端）
// ---------------------------------------------------------------------------

async function bootMainRoutes() {
  main._internals.setStageCommitDelayMsForTests(0)
  const routes = new Map()
  const host = { register(spec) { if (spec.kind === 'exact') routes.set(spec.path, spec.handler); return () => {} } }
  const connection = { requestRejection: () => false }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: n => (n === 'webServer' ? host : n === 'connection' ? connection : undefined),
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  }
  const log = console.log
  console.log = () => {}
  try { main.apply(ctx) } finally { console.log = log }
  return routes
}

function startServer(t, resolveHandler) {
  const server = http.createServer((req, res) => {
    const handler = resolveHandler(new URL(req.url, 'http://x').pathname)
    if (!handler) { res.writeHead(404); res.end('not found'); return }
    Promise.resolve(handler(req, res)).catch(error => {
      server.emit('handler-error', error)
    })
  })
  const unhandled = []
  const onHandlerError = error => unhandled.push(error)
  server.on('handler-error', onHandlerError)
  t.after(() => new Promise(resolve => server.close(resolve)))
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, unhandled }))
  })
}

/**
 * 在真实 TCP socket 上发原始请求，收集响应与 socket 关闭时刻。
 * @returns {Promise<{status:number, raw:string, closed:boolean, closeMs:number|null, firstByteMs:number|null}>}
 */
function rawHttp(port, { bytes, send, waitMs = 900, keepOpen = false }) {
  return new Promise(resolve => {
    const started = Date.now()
    const sock = net.connect(port, '127.0.0.1', async () => {
      sock.write(bytes)
      if (send) {
        try { await send(sock) } catch { /* peer closed: expected on early reject */ }
      }
    })
    let data = Buffer.alloc(0)
    let closed = false
    let closeMs = null
    let firstByteMs = null
    let done = false
    const finish = () => {
      if (done) return
      done = true
      if (!closed) sock.destroy()
      const raw = data.toString('utf8')
      const match = /^HTTP\/1\.1 (\d{3})/.exec(raw)
      resolve({
        status: match ? Number(match[1]) : 0,
        raw,
        closed,
        closeMs,
        firstByteMs,
      })
    }
    sock.on('data', chunk => {
      if (firstByteMs === null) firstByteMs = Date.now() - started
      data = Buffer.concat([data, chunk])
    })
    sock.on('error', () => { /* expected EPIPE/ECONNRESET */ })
    sock.on('close', () => { closed = true; closeMs = Date.now() - started; finish() })
    if (keepOpen) setTimeout(finish, waitMs)
    else setTimeout(() => { if (!closed) sock.destroy(); setTimeout(finish, 20) }, waitMs)
  })
}

test('真实 HTTP：前置 415 拒绝带未消费请求体必须 Connection: close 并迅速关闭连接', async t => {
  const routes = await bootMainRoutes()
  const { port } = await startServer(t, p => routes.get(p))
  const result = await rawHttp(port, {
    bytes: `POST /api/message-ops/revert HTTP/1.1\r\n${HOST}content-type: text/plain\r\ncontent-length: 1048576\r\n\r\n{`,
    waitMs: CLOSE_WAIT_MS,
  })
  assert.equal(result.status, 415)
  assert.match(result.raw, /connection: close/i, '未读取 body 的 415 必须关闭连接')
  assert.equal(result.closed, true, '连接必须被服务端关闭，不能挂到 keep-alive timeout')
  assert.ok(result.closeMs !== null && result.closeMs < CLOSE_BUDGET_MS, `关闭太慢: ${result.closeMs}ms`)
})

test('真实 HTTP：主路由 405 拒绝带未消费请求体必须关闭连接', async t => {
  const routes = await bootMainRoutes()
  const { port } = await startServer(t, p => routes.get(p))
  const result = await rawHttp(port, {
    bytes: `GET /api/message-ops/revert HTTP/1.1\r\n${HOST}content-length: 500\r\n\r\n{`,
    waitMs: CLOSE_WAIT_MS,
  })
  assert.equal(result.status, 405)
  assert.match(result.raw, /connection: close/i)
  assert.equal(result.closed, true)
})

test('真实 HTTP：管理端 415 / 405 前置拒绝带未消费请求体也必须关闭连接', async t => {
  resetManagerCaptured()
  const routes = new Map()
  const services = {
    workspaceRegistry: { list: () => [], requireState: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }) },
    sessions: { get: () => undefined, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
  }
  const ctx = {
    get: name => services[name],
    inject: (deps, fn) => {
      if (Array.isArray(deps) && deps.includes('webServer')) {
        fn({
          webServer: { register: r => (routes.set(r.path, r.handler), () => {}) },
          effect: fn2 => { if (typeof fn2 === 'function') fn2(); return () => {} },
        })
      }
      return () => {}
    },
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    on: () => () => {},
  }
  managerModule.apply(ctx)
  const handler = routes.get('/session-manager/api')
  const { port } = await startServer(t, p => (p.startsWith('/session-manager/api') ? handler : undefined))
  const r415 = await rawHttp(port, {
    bytes: `POST /session-manager/api/list HTTP/1.1\r\n${HOST}content-type: text/plain\r\ncontent-length: 10000\r\n\r\n{`,
    waitMs: CLOSE_WAIT_MS,
  })
  assert.equal(r415.status, 415)
  assert.match(r415.raw, /connection: close/i, '管理端 415 未读 body 必须关连接')
  assert.equal(r415.closed, true)
  const r405 = await rawHttp(port, {
    bytes: `GET /session-manager/api/list HTTP/1.1\r\n${HOST}content-length: 500\r\n\r\n{`,
    waitMs: CLOSE_WAIT_MS,
  })
  assert.equal(r405.status, 405)
  assert.match(r405.raw, /connection: close/i, '管理端 405 未读 body 必须关连接')
  assert.equal(r405.closed, true)
})

test('真实 HTTP：慢流请求体在 deadline 到点后返回 408 JSON + Connection: close 并关闭 socket', async t => {
  const routes = await bootMainRoutes()
  const { port } = await startServer(t, p => routes.get(p))
  main._internals.setBodyReadTimeoutMsForTests(120)
  t.after(() => main._internals.setBodyReadTimeoutMsForTests(undefined))
  const result = await rawHttp(port, {
    bytes: `POST /api/message-ops/revert HTTP/1.1\r\n${HOST}content-type: application/json\r\ncontent-length: 100\r\n\r\n{`,
    // 全量并行跑时负载较高；90ms 是正常耗时，放宽等待避免时序 flake（仍断言 413+close）。
    waitMs: 5000,
  })
  assert.equal(result.status, 408, `应返回 408，实际 ${result.status}: ${result.raw.slice(0, 120)}`)
  assert.match(result.raw, /connection: close/i)
  assert.equal(result.closed, true, '408 后必须关闭连接')
  assert.match(result.raw, /"ok":false/)
})

test('真实 HTTP：chunked 超限排空回 413 且可复用连接；超过 4MB 排空上限回 413+close', async t => {
  const routes = await bootMainRoutes()
  const { port } = await startServer(t, p => routes.get(p))
  // (a) 2MB chunked（在 4MB 排空预算内）→ 413 且连接仍可复用
  const sock = net.connect(port, '127.0.0.1')
  await new Promise(resolve => sock.once('connect', resolve))
  let received = ''
  let sawFirst = false
  const firstResponse = new Promise(resolve => {
    sock.on('data', d => {
      received += d.toString()
      if (!sawFirst && received.includes('{"ok":false')) { sawFirst = true; resolve() }
    })
  })
  let buf = ''
  sock.write(`POST /api/message-ops/revert HTTP/1.1\r\n${HOST}content-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n`)
  const piece = 'x'.repeat(64 * 1024)
  for (let sent = 0; sent < 2 * 1024 * 1024; sent += piece.length) {
    buf += piece.length.toString(16) + '\r\n' + piece + '\r\n'
    sock.write(buf); buf = ''
    await new Promise(r => setImmediate(r))
  }
  sock.write('0\r\n\r\n')
  await firstResponse
  const first = received
  received = ''
  sock.write(`GET /api/message-ops/prefs HTTP/1.1\r\n${HOST}\r\n`)
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 5000)
    const onData = d => {
      received += d.toString()
      if (received.includes('{"ok":true')) { clearTimeout(timer); sock.removeListener('data', onData); resolve() }
    }
    sock.on('data', onData)
  })
  sock.destroy()
  assert.match(first, /^HTTP\/1\.1 413/)
  assert.match(received, /^HTTP\/1\.1 200/, '排空预算内的 413 后连接必须仍可复用且无响应错位')

  // (b) >5MB chunked（超 4MB 排空上限）→ 413 + connection: close
  const big = await rawHttp(port, {
    bytes: `POST /api/message-ops/revert HTTP/1.1\r\n${HOST}content-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n`,
    send: async s => {
      const chunk = 'y'.repeat(64 * 1024)
      for (let sent = 0; sent < 6 * 1024 * 1024; sent += chunk.length) {
        try { s.write(chunk.length.toString(16) + '\r\n' + chunk + '\r\n') } catch { break }
        await new Promise(r => setImmediate(r))
      }
    },
    // 6MB chunked 需先写入约 5MB 才会触发服务端 4MB 排空上限；全量套件并行时
    // 客户端 setImmediate 循环 + 服务端排空在 CPU 竞争下可能超过 900ms。
    // waitMs 只是防挂死上限（close 事件先到即返回），断言仍要求 413 + close。
    waitMs: 10_000,
  })
  assert.equal(big.status, 413)
  assert.match(big.raw, /connection: close/i)
  assert.equal(big.closed, true)
})

test('真实 HTTP：Content-Length 超 1MB 预拒不读流；客户端中途 abort 不产生 unhandled rejection', async t => {
  const routes = await bootMainRoutes()
  const { port, unhandled } = await startServer(t, p => routes.get(p))
  const big = await rawHttp(port, {
    bytes: `POST /api/message-ops/revert HTTP/1.1\r\n${HOST}content-type: application/json\r\ncontent-length: 10485760\r\n\r\n`,
    waitMs: CLOSE_WAIT_MS,
  })
  assert.equal(big.status, 413)
  assert.match(big.raw, /connection: close/i)
  assert.equal(big.closed, true)
  assert.ok(big.firstByteMs !== null && big.firstByteMs < CLOSE_BUDGET_MS, '声明超限应立即响应')

  // 客户端发送部分 chunked body 后直接 RST
  await rawHttp(port, {
    bytes: `POST /api/message-ops/revert HTTP/1.1\r\n${HOST}content-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n`,
    send: async s => {
      s.write('10\r\n{"sessionId":"x"')
      await new Promise(r => setTimeout(r, 30))
      s.destroy()
    },
    waitMs: CLOSE_WAIT_MS,
  })
  await new Promise(r => setTimeout(r, 80))
  assert.deepEqual(unhandled, [], '客户端 abort 不得产生 handler rejection')
  // 服务仍健康
  const ok = await rawHttp(port, {
    bytes: `GET /api/message-ops/prefs HTTP/1.1\r\n${HOST}\r\n`,
    waitMs: CLOSE_WAIT_MS,
  })
  assert.equal(ok.status, 200)
})

test('真实 HTTP：TE/CL 混淆与半关闭由 HTTP parser 拒绝并关闭连接（不进入 handler）', async t => {
  const routes = await bootMainRoutes()
  const { port, unhandled } = await startServer(t, p => routes.get(p))
  const confused = await rawHttp(port, {
    bytes: `POST /api/message-ops/revert HTTP/1.1\r\n${HOST}content-type: application/json\r\ntransfer-encoding: chunked\r\ncontent-length: 10\r\n\r\n2\r\n{}\r\n0\r\n\r\n`,
    waitMs: CLOSE_WAIT_MS,
  })
  assert.equal(confused.status, 400)
  assert.equal(confused.closed, true)
  // Content-Length 10 但只发 2 字节后 FIN（短体半关闭）
  const short = await rawHttp(port, {
    bytes: `POST /api/message-ops/revert HTTP/1.1\r\n${HOST}content-type: application/json\r\ncontent-length: 10\r\n\r\n{}`,
    send: async sock => { await new Promise(r => setTimeout(r, 20)); sock.end() },
    waitMs: CLOSE_WAIT_MS,
  })
  assert.equal(short.status, 400)
  assert.equal(short.closed, true)
  assert.deepEqual(unhandled, [])
})

// ---------------------------------------------------------------------------
// stage-store TOCTOU / 权限 / 有界读
// ---------------------------------------------------------------------------

test('stage：lstat→open 窗口被 symlink 替换时 O_NOFOLLOW 拒绝读取外部文件', (t) => {
  tempHome(t)
  stageStore.resetStageWarningsForTests()
  fs.rmSync(stageStore.stageDir(), { recursive: true, force: true })
  const valid = stageStore.writeStage({ sessionId: SID, kind: 'revert', seq: 2 })
  const file = stageStore.stagePath(SID)
  const outside = path.join(HOME, 'outside-stage.json')
  const { events } = (() => {
    // 外部文件是另一份合法 stage（seq 999）——旧实现会读进它
    fs.writeFileSync(outside, JSON.stringify({ ...valid, seq: 999 }))
    return { events: [] }
  })()
  void events
  const realLstat = fs.lstatSync
  const realOpen = fs.openSync
  let swapped = false
  const swap = () => {
    if (swapped) return
    swapped = true
    fs.rmSync(file, { force: true })
    fs.symlinkSync(outside, file)
  }
  // 旧实现走 lstat→readFile；新实现直接 open(O_NOFOLLOW)。两处都注入「检查后替换」
  // 竞态窗口，确保新实现即使命中 open 也因 O_NOFOLLOW 失败。
  fs.lstatSync = function patched(target, ...rest) {
    if (!swapped && String(target) === file) swap()
    return realLstat.call(this, target, ...rest)
  }
  fs.openSync = function patched(target, ...rest) {
    if (!swapped && String(target) === file) swap()
    return realOpen.call(this, target, ...rest)
  }
  try {
    const got = stageStore.readStage(SID)
    assert.equal(got, null, '检查后换 symlink 必须被 O_NOFOLLOW 拒绝，不得读外部 stage')
  } finally {
    fs.lstatSync = realLstat
    fs.openSync = realOpen
  }
})

test('stage：lstat 后被换大文件/并发增长时 fstat 有界读取拒绝超限', (t) => {
  tempHome(t)
  stageStore.resetStageWarningsForTests()
  fs.rmSync(stageStore.stageDir(), { recursive: true, force: true })
  fs.mkdirSync(stageStore.stageDir(), { recursive: true, mode: 0o700 })
  const file = path.join(stageStore.stageDir(), stageStore.bareStageId(SID) + '.json')
  const big = JSON.stringify({
    v: 1,
    sessionId: SID,
    kind: 'revert',
    seq: 2,
    upToSeq: null,
    createdAt: BASE,
    expiresAt: Date.now() + 60_000,
    commitAt: Date.now() + 60_000,
    pad: 'z'.repeat(stageStore.MAX_STAGE_FILE_BYTES + 2048),
  })
  fs.writeFileSync(file, big)
  const realLstat = fs.lstatSync
  fs.lstatSync = function patched(target, ...rest) {
    const stat = realLstat.call(this, target, ...rest)
    if (String(target) === file) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: 10 })
    }
    return stat
  }
  try {
    assert.equal(stageStore.readStage(SID), null, '必须以真实 fstat 大小拒绝超限文件')
  } finally {
    fs.lstatSync = realLstat
  }
})

test('stage：写入收紧既有目录到 0700，文件 0600', (t) => {
  tempHome(t)
  const dir = stageStore.stageDir()
  fs.mkdirSync(dir, { recursive: true })
  fs.chmodSync(dir, 0o755)
  stageStore.writeStage({ sessionId: SID, kind: 'revert', seq: 2 })
  assert.equal(modeOf(dir), 0o700, 'stage 目录权限必须收紧为 0700')
  assert.equal(modeOf(stageStore.stagePath(SID)), 0o600, 'stage 文件权限必须为 0600')
})

// ---------------------------------------------------------------------------
// prefs 权限 / 有界读
// ---------------------------------------------------------------------------

test('prefs：写入收紧既有目录到 0700，文件 0600', (t) => {
  tempHome(t)
  const file = prefs.prefsPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.chmodSync(path.dirname(file), 0o755)
  prefs.writePrefs({ trashLocation: 'sidebar' })
  assert.equal(modeOf(path.dirname(file)), 0o700)
  assert.equal(modeOf(file), 0o600)
})

test('prefs：fstat 后文件增长时有界读取不吞入超出上限的内容', (t) => {
  tempHome(t)
  const file = prefs.prefsPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const big = JSON.stringify({ v: 1, trashLocation: 'floating', pad: 'p'.repeat(prefs.MAX_PREFS_BYTES + 2048) })
  fs.writeFileSync(file, big)
  const realFstat = fs.fstatSync
  fs.fstatSync = function patched(fd, ...rest) {
    const stat = realFstat.call(this, fd, ...rest)
    if (stat.isFile()) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: 10 })
    }
    return stat
  }
  try {
    assert.deepEqual(prefs.readPrefs(), { ...prefs.DEFAULT_PREFS }, '超出上限的读取必须回退默认值')
  } finally {
    fs.fstatSync = realFstat
  }
})

// ---------------------------------------------------------------------------
// session-trash 权限 / symlink / 有界读
// ---------------------------------------------------------------------------

function trashFixture(t, { onDelete } = {}) {
  const home = tempHome(t)
  const dir = path.join(home, 'sessions', '--proj--', SID)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'fake-frame')
  const proj = new Map([[SID, { rows: { title: { val: '会话标题' } } }]])
  const projTable = {
    get: k => proj.get(k),
    delete: async k => { if (onDelete) await onDelete(k); proj.delete(k) },
    put: async (k, v) => { proj.set(k, v) },
    entries: () => proj.entries(),
  }
  const wsTable = { entries: () => [], put: async () => {} }
  const sd = {
    get(name) {
      if (name === 'session_projcache') return { table: () => projTable }
      if (name === 'workspace') return { table: () => wsTable, global: { get: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }), set: async () => {} } }
      return undefined
    },
  }
  const ctx = {
    get(name) {
      if (name === 'storageDomain') return sd
      if (name === 'agents') return { get: () => undefined }
      if (name === 'sessions') return { get: () => undefined, flush: async () => {} }
      return undefined
    },
  }
  return { home, dir, ctx }
}

test('session-trash：manifest 与目录权限为 0700/0600', async t => {
  const { ctx, home } = trashFixture(t)
  const out = await trash.deleteSessionToTrash(ctx, SID, '会话标题')
  const entry = path.join(trash.trashRoot(), out.trashId)
  const manifest = path.join(entry, 'manifest.json')
  assert.equal(modeOf(entry), 0o700, 'trash 条目目录必须 0700')
  assert.equal(modeOf(manifest), 0o600, 'manifest 必须 0600')
  assert.equal(modeOf(path.join(home, 'trash')), 0o700, 'trash 根必须 0700')
  const dataDir = path.join(entry, 'data')
  assert.equal(modeOf(dataDir), 0o700, 'data 目录必须 0700')
})

test('session-trash：预置 manifest.json.tmp symlink 不得写穿外部文件', async t => {
  const { ctx, home } = trashFixture(t, {
    onDelete: async () => {
      const entries = fs.readdirSync(trash.trashRoot(), { withFileTypes: true }).filter(e => e.isDirectory())
      const tmp = path.join(trash.trashRoot(), entries[0].name, 'manifest.json.tmp')
      fs.symlinkSync(victim, tmp)
    },
  })
  const victim = path.join(home, 'victim.txt')
  fs.writeFileSync(victim, 'ORIGINAL-CONTENT')
  let failed = false
  try {
    await trash.deleteSessionToTrash(ctx, SID, '会话标题')
  } catch {
    failed = true
  }
  assert.equal(fs.readFileSync(victim, 'utf8'), 'ORIGINAL-CONTENT', 'victim 文件不得被 manifest 写入')
  const entries = fs.readdirSync(trash.trashRoot(), { withFileTypes: true })
    .filter(e => e.isDirectory() && /^\d+-[0-9a-f]{8}$/.test(e.name))
  for (const entry of entries) {
    const manifest = path.join(trash.trashRoot(), entry.name, 'manifest.json')
    if (fs.existsSync(manifest)) {
      assert.equal(fs.lstatSync(manifest).isSymbolicLink(), false, 'manifest.json 不得成为 symlink')
    }
  }
  assert.ok(failed || entries.length >= 1)
})

test('session-trash：manifest 读取 lstat→open 窗口被 symlink 替换时拒绝；超大 manifest 有界拒绝', async t => {
  const { ctx } = trashFixture(t)
  const out = await trash.deleteSessionToTrash(ctx, SID, '会话标题')
  const entryRoot = path.join(trash.trashRoot(), out.trashId)
  const manifestPath = path.join(entryRoot, 'manifest.json')
  const original = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const outside = path.join(path.dirname(entryRoot), 'outside-manifest.json')
  fs.writeFileSync(outside, JSON.stringify({ ...original, title: 'OUTSIDE-TITLE' }))
  const realLstat = fs.lstatSync
  let swapped = false
  fs.lstatSync = function patched(target, ...rest) {
    const stat = realLstat.call(this, target, ...rest)
    if (!swapped && String(target) === manifestPath) {
      swapped = true
      fs.rmSync(manifestPath, { force: true })
      fs.symlinkSync(outside, manifestPath)
    }
    return stat
  }
  try {
    const listed = await trash.listTrash(ctx)
    const row = listed.find(e => e.trashId === out.trashId)
    if (row && !row.corrupt) {
      assert.notEqual(row.title, 'OUTSIDE-TITLE', '不得跟随替换后的 symlink 读取外部 manifest')
    }
  } finally {
    fs.lstatSync = realLstat
  }

  // 有界读取：新建一个合法但超大的 manifest 条目，必须按 corrupt 处理而不是整份解析
  const bigId = `${Date.now()}-deadbeef`
  const bigRoot = path.join(trash.trashRoot(), bigId)
  fs.mkdirSync(path.join(bigRoot, 'data', '--proj--', SID), { recursive: true })
  const bigManifest = JSON.stringify({ ...original, trashId: bigId, title: 'BIG-TITLE', pad: 'q'.repeat(5 * 1024 * 1024) })
  fs.writeFileSync(path.join(bigRoot, 'manifest.json'), bigManifest)
  const listedBig = await trash.listTrash(ctx)
  const bigRow = listedBig.find(e => e.trashId === bigId)
  assert.ok(bigRow && bigRow.corrupt === true, '超大 manifest 必须按 corrupt 处理')
})

// ---------------------------------------------------------------------------
// delete-core：特殊文件（FIFO）
// ---------------------------------------------------------------------------

test('deleteProducedFile：FIFO 等特殊文件显式 403 not-a-file，不执行 unlink', async t => {
  resetManagerCaptured()
  const workspace = fs.realpathSync(makeTempDir('iso-h9-ws-'))
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  const fifo = path.join(workspace, 'pipe.fifo')
  execFileSync('mkfifo', [fifo])
  const sid = SID
  const events = [{ type: 'tool/call', seq: 0, time: 1, data: { name: 'write', arguments: JSON.stringify({ file_path: fifo }) } }]
  const liveSession = { header: { id: sid, cwd: workspace }, seq: 1, snapshotEvents: () => events }
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: () => liveSession }
      if (name === 'sessionPersistence') return { stat: async () => undefined, list: async () => [] }
      if (name === 'workspaceRegistry') return { list: () => [{ path: workspace }] }
      return undefined
    },
  }
  await assert.rejects(
    () => deleteProducedFile(ctx, fifo, sid),
    error => error.status === 403 && error.code === 'not-a-file',
  )
  assert.equal(fs.lstatSync(fifo).isFIFO(), true, 'FIFO 必须保持不动')
})

// ---------------------------------------------------------------------------
// auth：坏 cookie 风暴不得高频打 credentials；并发探测单飞
// ---------------------------------------------------------------------------

test('auth：缓存 secret 失配时 1s 限频单飞重探测，失败风暴不放大 credentials 读取', async t => {
  auth._resetWebAuth()
  const secret = Buffer.alloc(32, 5)
  auth._setWebAuthSecret(secret)
  let calls = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const credentials = {
    async modifyRecord() {
      calls += 1
      await gate
      return undefined
    },
  }
  const ctx = { get: name => (name === 'credentials' ? credentials : undefined) }
  const bad = { headers: { host: 'example.test', cookie: 'dsh-auth-xxx=v1.aaaa.bbbb' } }
  const pending = Promise.all([auth.webAuthGate(ctx, bad), auth.webAuthGate(ctx, bad), auth.webAuthGate(ctx, bad)])
  await new Promise(r => setTimeout(r, 20))
  assert.equal(calls, 1, '并发重探测必须单飞')
  release()
  await pending
  for (let i = 0; i < 5; i += 1) await auth.webAuthGate(ctx, bad)
  assert.equal(calls, 1, '1s 限频窗口内不得重复读取 credentials')
  auth._resetWebAuth()
})

test.after(() => {
  main._internals.setBodyReadTimeoutMsForTests?.(undefined)
  fs.rmSync(HOME, { recursive: true, force: true })
})
