/**
 * 0.80.24 服务端磁盘/FS 故障注入审计回归（server-fault-24）：
 *  1. xproc 锁释放时读锁失败（EACCES）不得让一次已成功的写入变成失败：释放是
 *     best-effort，只 warn；任务结果必须原样返回。
 *  2. 会话日志被 FIFO 占位时，同步/异步读取与删除确认路径不得阻塞或跟随非普通
 *     文件：快速拒绝或按「读不到」降级，不挂死请求。
 *
 * 临时目录统一 `makeTempDir('iso-sf24-*')`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { makeTempDir } from './_tmp.js'

const SID = 'session-f2400000-1111-4222-8333-444455556666'
const BARE = SID.slice('session-'.length)
const SESSION_FILE_URL = new URL('../src/session-file.js', import.meta.url).href
const TRASH_URL = new URL('../src/session-trash.js', import.meta.url).href

function tempDir(suffix) {
  return makeTempDir('iso-sf24-' + suffix + '-')
}

function runChild(script, { env = {}, timeoutMs = 8000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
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
      resolve({ code: -1, out, err: err + String(error), killed })
    })
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ code, out, err, killed })
    })
  })
}

test('xproc 锁释放时读锁 EACCES：任务成功结果必须保留，释放失败只 warn', async () => {
  const { withXprocLock, xprocLockPathOf } = await import('../src/xproc-lock.js')
  const dir = tempDir('xproc-release')
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, 'x')
  const lockPath = xprocLockPathOf(logPath)
  let seenInfo = null
  let result = 'not-run'
  try {
    result = await withXprocLock(logPath, () => {
      // 模拟持锁期间锁文件权限被外部改成不可读（释放时 open 得 EACCES）
      fs.chmodSync(lockPath, 0o000)
      seenInfo = fs.existsSync(lockPath)
      return 'committed'
    })
  } finally {
    try { fs.chmodSync(lockPath, 0o600) } catch { /* best effort */ }
  }
  assert.equal(seenInfo, true, '锁文件应已创建')
  assert.equal(result, 'committed', '释放失败不得把已成功写入改写成 500/异常')
})

test('FIFO 占位会话日志：读取与删除确认不得阻塞（子进程超时即失败）', async () => {
  const home = tempDir('fifo-log')
  const dir = path.join(home, 'sessions', 'proj-fifo', SID)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  execFileSync('mkfifo', [path.join(dir, 'session.v4.jsonl.zstd')])
  const script = `
const sf = await import(${JSON.stringify(SESSION_FILE_URL)})
const trash = await import(${JSON.stringify(TRASH_URL)})
const sid = ${JSON.stringify(SID)}
const out = {}
for (const [name, fn] of [
  ['readSessionFile', () => sf.readSessionFile(${JSON.stringify(path.join(dir, 'session.v4.jsonl.zstd'))})],
  ['readSessionHeader', () => sf.readSessionHeader(${JSON.stringify(path.join(dir, 'session.v4.jsonl.zstd'))})],
  ['readSessionPrefix', () => sf.readSessionPrefix(${JSON.stringify(path.join(dir, 'session.v4.jsonl.zstd'))})],
  ['readSessionFileAsync', () => sf.readSessionFileAsync(${JSON.stringify(path.join(dir, 'session.v4.jsonl.zstd'))})],
]) {
  try { await fn(); out[name] = 'resolved' } catch (e) { out[name] = 'rejected:' + String(e && e.message || e).slice(0, 120) }
}
const conf = await trash.resolveDeleteConfirmation({ get: () => undefined }, sid)
out.confirmTitle = conf.confirmTitle
console.log('RESULT:' + JSON.stringify(out))
`
  const r = await runChild(script, { env: { DSH_HOME: home } })
  assert.equal(r.killed, false, `子进程阻塞在 FIFO 上被超时杀死（stderr: ${r.err.slice(0, 200)}）`)
  assert.equal(r.code, 0, `child 退出码 ${r.code}: ${r.err.slice(0, 400)}`)
  const match = /RESULT:(\{.*\})/.exec(r.out)
  assert.ok(match, `缺少结果输出：${r.out.slice(0, 300)}`)
  const out = JSON.parse(match[1])
  for (const name of ['readSessionFile', 'readSessionHeader', 'readSessionPrefix', 'readSessionFileAsync']) {
    assert.match(out[name], /^rejected:/, `${name} 必须快速拒绝非普通文件，实际 ${out[name]}`)
  }
  assert.equal(out.confirmTitle, SID, '删除确认在日志不可读时应降级为 sessionId，而非挂死')
})

test('会话日志是符号链接：读取拒绝跟随，且不读外部文件', async () => {
  const { readSessionFile, encodeSessionFile } = await import('../src/session-file.js')
  const home = tempDir('symlink-log')
  const outside = tempDir('symlink-outside')
  const victim = path.join(outside, 'session.v4.jsonl.zstd')
  fs.writeFileSync(
    victim,
    encodeSessionFile({ type: 'session', version: 4, id: SID, createdAt: 1, cwd: '/tmp', delegationDepth: 0 }, []),
  )
  const link = path.join(home, 'session.v4.jsonl.zstd')
  fs.symlinkSync(victim, link)
  assert.throws(() => readSessionFile(link), /not a regular file|symbolic/i, '符号链接日志不得被跟随读取')
  assert.ok(fs.existsSync(victim), '外部文件保持不变')
})
