/**
 * 0.80.13 服务端审计回归：FIFO 阻塞、stage 启动清扫 symlink 写穿、
 * manifest 短写死循环、管理端 415 对 Content-Length: 0 误关连接、
 * 自动提交失败代际 Map 在 cancel 后残留误抑制新 stage 计数。
 *
 * 临时目录统一 `/tmp/iso-sa13-*`；每个用例自清理。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'

const TMP_DIRS = []
after(() => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* already gone */ }
  }
})

function tempDir(prefix) {
  const dir = fs.mkdtempSync('/tmp/iso-sa13-' + prefix)
  TMP_DIRS.push(dir)
  return dir
}

const SID = 'session-a13a0000-1111-4222-8333-444455556666'
const BARE = SID.slice('session-'.length)
const STAGE_URL = new URL('../src/stage-store.js', import.meta.url).href
const TRASH_URL = new URL('../src/session-trash.js', import.meta.url).href
const PREFS_URL = new URL('../src/prefs.js', import.meta.url).href

function runChild(script, { env = {}, args = [], timeoutMs = 2500 } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    let killed = false
    const timer = setTimeout(() => {
      killed = true
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }, timeoutMs)
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('error', error => {
      clearTimeout(timer)
      resolve({ code: -1, signal: null, out, err: err + String(error), killed })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, out, err, killed })
    })
  })
}

function fifoAt(target) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  execFileSync('mkfifo', [target])
}

// ---------------------------------------------------------------------------
// FIFO 不得阻塞同步读（0.80.9 去掉 lstat 预检后直接 open 的回归）
// ---------------------------------------------------------------------------

test('stage：FIFO 占位 stage 文件不被阻塞读取，按 null 忽略', async () => {
  const home = tempDir('fifo-stage-')
  const dir = path.join(home, 'message-ops', 'stage')
  fifoAt(path.join(dir, BARE + '.json'))
  const script = `const m = await import(${JSON.stringify(STAGE_URL)}); console.log('RESULT:' + JSON.stringify(m.readStage(${JSON.stringify(SID)})))`
  const result = await runChild(script, { env: { DSH_HOME: home } })
  assert.equal(result.killed, false, `readStage 阻塞在 FIFO 上被超时杀死（stderr: ${result.err.slice(0, 200)}）`)
  assert.equal(result.code, 0, `child 退出码 ${result.code}: ${result.err.slice(0, 300)}`)
  assert.match(result.out, /RESULT:null/, `FIFO stage 必须按 null 忽略，实际：${result.out}`)
})

test('session-trash：FIFO 占位 manifest.json 不让 listTrash 挂死，按 corrupt 列出', async () => {
  const home = tempDir('fifo-trash-')
  const trashId = '1799000000000-deadbeef'
  fifoAt(path.join(home, 'trash', 'session-ops', trashId, 'manifest.json'))
  const script = `const m = await import(${JSON.stringify(TRASH_URL)}); const rows = await m.listTrash({ get: () => undefined }); console.log('RESULT:' + JSON.stringify(rows))`
  const result = await runChild(script, { env: { DSH_HOME: home } })
  assert.equal(result.killed, false, `listTrash 阻塞在 FIFO 上被超时杀死（stderr: ${result.err.slice(0, 200)}）`)
  assert.equal(result.code, 0, `child 退出码 ${result.code}: ${result.err.slice(0, 300)}`)
  const match = /RESULT:(\[.*\])/s.exec(result.out)
  assert.ok(match, `缺少结果输出：${result.out.slice(0, 300)}`)
  const rows = JSON.parse(match[1])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].trashId, trashId)
  assert.equal(rows[0].corrupt, true, 'FIFO manifest 必须按损坏条目列出')
})

test('prefs：lstat→open 竞态将文件换成 FIFO 时 readPrefs 不被阻塞，回退默认值', async () => {
  const home = tempDir('fifo-prefs-')
  const dir = path.join(home, 'message-ops')
  const file = path.join(dir, 'prefs.json')
  const fifo = path.join(dir, 'swap.fifo')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, JSON.stringify({ v: 1, trashLocation: 'sidebar' }))
  execFileSync('mkfifo', [fifo])
  const script = `
import fs from 'node:fs'
const p = await import(${JSON.stringify(PREFS_URL)})
const file = p.prefsPath()
const fifo = ${JSON.stringify(fifo)}
const real = fs.lstatSync
let swapped = false
fs.lstatSync = function (target, ...rest) {
  const st = real.call(this, target, ...rest)
  if (!swapped && String(target) === file) {
    swapped = true
    fs.renameSync(fifo, file)
  }
  return st
}
const out = p.readPrefs()
console.log('RESULT:' + JSON.stringify(out))
`
  const result = await runChild(script, { env: { DSH_HOME: home } })
  assert.equal(result.killed, false, `readPrefs 阻塞在 FIFO 上被超时杀死（stderr: ${result.err.slice(0, 200)}）`)
  assert.equal(result.code, 0, `child 退出码 ${result.code}: ${result.err.slice(0, 300)}`)
  const match = /RESULT:(\{.*\})/.exec(result.out)
  assert.ok(match, `缺少结果输出：${result.out.slice(0, 300)}`)
  assert.deepEqual(JSON.parse(match[1]), { v: 1, trashLocation: 'settings' })
})

// ---------------------------------------------------------------------------
// stage 启动清扫的 symlink TOCTOU（readdir→lstat 后条目被替换成 symlink）
// ---------------------------------------------------------------------------

test('stage 启动清扫：readdir 后条目换成 symlink 时不得跟随读取/写穿目标文件', async () => {
  const home = tempDir('stage-symlink-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const stageDir = path.join(home, 'message-ops', 'stage')
  const victim = path.join(home, 'victim.json')
  const victimBody = JSON.stringify({ v: 1, kind: 'revert', seq: 2, victim: 'keep-me' })
  const stageBody = JSON.stringify({ v: 1, kind: 'revert', seq: 2 })
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(victim, victimBody, { mode: 0o600 })
  const stageFile = path.join(stageDir, BARE + '.json')
  fs.writeFileSync(stageFile, stageBody, { mode: 0o600 })

  const main = await import('../src/index.js')
  const realReaddir = fs.readdirSync
  let swapped = false
  fs.readdirSync = function patched(target, ...rest) {
    const entries = realReaddir.call(this, target, ...rest)
    if (!swapped && String(target) === stageDir) {
      swapped = true
      fs.rmSync(stageFile, { force: true })
      fs.symlinkSync(victim, stageFile)
    }
    return entries
  }
  const realWarn = console.warn
  console.warn = () => {}
  try {
    const out = main._internals.dropUnreadableStagesForTests()
    assert.equal(out.adopted, 0, 'symlink 条目不得被当作 stage 回填')
    assert.equal(fs.readFileSync(victim, 'utf8'), victimBody, '不得跟随 symlink 改写目标文件')
    assert.equal(fs.lstatSync(stageFile).isSymbolicLink(), true, 'symlink 条目应保持原样')
  } finally {
    fs.readdirSync = realReaddir
    console.warn = realWarn
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})

// ---------------------------------------------------------------------------
// session-trash writeAllFd：writeSync 返回 0 不得死循环
// ---------------------------------------------------------------------------

test('session-trash：写入 manifest 时 writeSync 返回 0 → 快速失败（EIO）并清理 tmp，不死循环', async () => {
  const home = tempDir('manifest-zero-write-')
  const dir = path.join(home, 'sessions', 'proj-zero', SID)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'fake-frame')
  const script = `
import fs from 'node:fs'
import path from 'node:path'
const { deleteSessionToTrash } = await import(${JSON.stringify(TRASH_URL)})
const sid = ${JSON.stringify(SID)}
const proj = new Map([[sid, { rows: { title: { val: '会话标题' } } }]])
const projTable = { get: k => proj.get(k), delete: async k => { proj.delete(k) }, put: async (k, v) => { proj.set(k, v) }, entries: () => proj.entries() }
const wsTable = { entries: () => [], put: async () => {} }
const sd = { get(name) {
  if (name === 'session_projcache') return { table: () => projTable }
  if (name === 'workspace') return { table: () => wsTable, global: { get: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }), set: async () => {} } }
  return undefined
} }
const ctx = { get(name) {
  if (name === 'storageDomain') return sd
  if (name === 'agents') return { get: () => undefined }
  if (name === 'sessions') return { get: () => undefined, flush: async () => {} }
  return undefined
} }
const realWrite = fs.writeSync
let hits = 0
fs.writeSync = function (fd, ...rest) {
  try {
    const target = fs.readlinkSync('/proc/self/fd/' + fd)
    if (target.endsWith('manifest.json.tmp')) { hits += 1; return 0 }
  } catch { /* not a proc fd */ }
  return realWrite.call(this, fd, ...rest)
}
try {
  await deleteSessionToTrash(ctx, sid, '会话标题')
  console.log('RESULT:OK') 
} catch (error) {
  console.log('RESULT:ERROR:' + String((error && error.message) || error) + ':HITS=' + hits)
}
`
  const result = await runChild(script, { env: { DSH_HOME: home }, timeoutMs: 3000 })
  assert.equal(result.killed, false, 'writeSync 返回 0 时 writeAllFd 死循环，被超时杀死')
  assert.equal(result.code, 0, `child 退出码 ${result.code}: ${result.err.slice(0, 300)}`)
  assert.match(result.out, /RESULT:ERROR:.*(EIO|manifest).*HITS=1/s, `必须一次零写后失败并清理，实际：${result.out.slice(0, 300)}`)
})

// ---------------------------------------------------------------------------
// 管理端 415 对 Content-Length: 0 不得误关 keep-alive
// ---------------------------------------------------------------------------

test('管理端：POST 415 但 Content-Length: 0（无未消费 body）保持连接复用', async t => {
  const { apply: managerApply } = await import('../src/merged/manager/index.js')
  const { resetCapturedServicesForTests } = await import('../src/merged/manager/session-data.js')
  resetCapturedServicesForTests()
  const routes = new Map()
  const services = {
    workspaceRegistry: { archivedSessionIds: [], pinnedSessionIds: [], async archiveSession() {}, async unarchiveSession() {} },
    sessions: { get: () => undefined, list: () => [] },
    agents: { get: () => undefined },
    sessionPersistence: { list: async () => [], stat: async () => undefined },
  }
  const webServer = { register(route) { routes.set(route.path, route.handler); return () => {} } }
  const ctx = {
    get: name => services[name],
    inject: (deps, fn) => {
      if (Array.isArray(deps) && deps.includes('webServer')) {
        fn({ webServer, effect: cb => { if (typeof cb === 'function') cb(); return () => {} } })
      }
      return () => {}
    },
    effect: cb => (typeof cb === 'function' ? cb() : cb),
    on: () => () => {},
  }
  managerApply(ctx)
  const handler = routes.get('/session-manager/api')
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => server.emit('handler-error', error))
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const raw = await new Promise(resolve => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        `POST /session-manager/api/list HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: text/plain\r\ncontent-length: 0\r\n\r\n` +
          `GET /session-manager/api/list HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n`,
      )
    })
    let data = ''
    let closed = false
    let done = false
    const finish = () => {
      if (done) return
      done = true
      const serverClosed = closed
      if (!closed) sock.destroy()
      resolve({ data, closed: serverClosed })
    }
    sock.on('data', chunk => { data += chunk.toString() })
    sock.on('error', () => {})
    sock.on('close', () => { closed = true; finish() })
    setTimeout(finish, 700)
  })
  assert.match(raw.data, /^HTTP\/1\.1 415/, `首个响应应为 415：${raw.data.slice(0, 200)}`)
  assert.match(raw.data, /"code":"unsupported-media-type"/)
  assert.equal((raw.data.match(/HTTP\/1\.1 405/g) || []).length, 1, `415 后应继续响应管线中的 GET：${raw.data.slice(0, 400)}`)
  assert.doesNotMatch(raw.data, /connection:\s*close/i, '无 body 的 415 不应强制关闭连接')
  assert.equal(raw.closed, false, '无 body 的 415 后连接应保持复用')
})

// ---------------------------------------------------------------------------
// 0.80.12 自动提交失败代际：cancel 后旧代际记录必须清理
// ---------------------------------------------------------------------------

function seedSession(home, sid) {
  const dir = path.join(home, 'sessions', 'proj-audit', sid)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
    { type: 'system/message', seq: 2, time: 1002, data: { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, surfaceOp: 'append' },
    { type: 'user/message', seq: 3, time: 1003, data: { turn: 1, step: 1, message: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q' }] } }, surfaceOp: 'append' },
    { type: 'step/end', seq: 4, time: 1004, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: 1005, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  return import('../src/session-file.js').then(({ encodeSessionFile }) => {
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile({ type: 'session', version: 4, id: sid, createdAt: 1, cwd: '/tmp/iso-sa13-audit', delegationDepth: 0 }, events))
  })
}

test('自动提交失败代际 Map：cancel 后同代际新 stage 不得被旧记录误抑制 autoAttempts 计数', async t => {
  const home = tempDir('stage-gen-')
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  })
  await seedSession(home, SID)
  const main = await import('../src/index.js')
  main._internals.resetBootSweepLatchForTests()
  const routes = new Map()
  const host = { register(spec) { if (spec.kind === 'exact') routes.set(spec.path, spec.handler); return () => {} } }
  const connection = { requestRejection: () => false }
  const ctx = {
    effect: fn => (typeof fn === 'function' ? fn() : fn),
    get: n => (n === 'webServer' ? host : n === 'connection' ? connection : undefined),
    inject: (_deps, fn) => fn(ctx),
    on: () => () => {},
  }
  const { log, warn } = console
  console.log = () => {}
  console.warn = () => {}
  try { main.apply(ctx, { stageCommitDelayMs: 15 }) } finally { console.log = log; console.warn = warn }

  const call = async (url, body) => {
    const payload = JSON.stringify(body)
    const req = {
      method: 'POST',
      url,
      headers: { host: '127.0.0.1:3099', 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(payload) },
    }
    const res = {
      status: null,
      headers: null,
      text: '',
      body: null,
      writeHead(status, headers) { this.status = status; this.headers = headers || {} },
      end(text) { this.text = text === undefined ? '' : String(text); this.body = text === undefined ? null : JSON.parse(this.text) },
    }
    await routes.get(url)(req, res)
    return res
  }
  const waitForAutoAttempts = async (expected, timeoutMs = 2500) => {
    const deadline = Date.now() + timeoutMs
    let last = null
    while (Date.now() < deadline) {
      last = main._internals.readStage(SID, { allowExpired: true })
      if (last && last.autoAttempts === expected) return last
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    return last
  }

  const first = await call('/api/message-ops/stage', { sessionId: SID, kind: 'revert', seq: 2 })
  assert.equal(first.status, 200, first.text)
  const firstStage = main._internals.readStage(SID, { allowExpired: true })
  const afterFirst = await waitForAutoAttempts(1)
  assert.equal(afterFirst && afterFirst.autoAttempts, 1, `第一次失败应计 1 次，实际 ${afterFirst && afterFirst.autoAttempts}`)

  const cancelled = await call('/api/message-ops/stage/cancel', { sessionId: SID })
  assert.equal(cancelled.status, 200, cancelled.text)
  assert.equal(cancelled.body.cancelled, true)

  // 冻结 Date.now 让第二次 stage 与第一次同 createdAt/seq/kind（同一代际）。
  const frozen = firstStage.createdAt
  const realNow = Date.now
  let second
  Date.now = () => frozen
  try {
    second = await call('/api/message-ops/stage', { sessionId: SID, kind: 'revert', seq: 2 })
  } finally {
    Date.now = realNow
  }
  assert.equal(second.status, 200, second.text)
  const afterSecond = await waitForAutoAttempts(1)
  assert.equal(afterSecond && afterSecond.autoAttempts, 1, `cancel 后同代际新 stage 失败仍必须计 1 次（旧代际记录不得残留），实际 ${afterSecond && afterSecond.autoAttempts}`)
  await call('/api/message-ops/stage/cancel', { sessionId: SID })
})
