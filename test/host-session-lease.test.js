/**
 * 宿主跨进程写锁（session.lock 上的 kernel flock）的回归锁。
 *
 * 0.58.0 的跨进程写实验（docs/verification/2026-12-01-0.58.0-xproc-lock-probe.md）
 * 证明：插件在 store-miss / lazy-view 路径上用 `O_APPEND` 直接追加 zstd 帧，
 * 既不拿也不看宿主的 lease。这条测试锁住**宿主保护本身**——同一会话目录上，
 * 一个进程持有写句柄时，另一个进程 `open(id,"write")` 必须抛
 * `SessionAlreadyOwnedError`，释放后才能打开——这样将来若宿主换成无跨进程语义的
 * 持久层，本插件「磁盘写没有第二道跨进程闸」的结论会被显式打断。
 *
 * 真起子进程（不是同进程两次 open）：宿主在进程内还有 `writers` 台账，
 * 同进程重复 open 本来就拒；只有两个独立进程才能证明是**跨进程** lease。
 * 宿主缺失时整文件跳过（与 test/host-gate.test.js 同口径）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { encodeSessionFile } from '../src/session-file.js'
import { findHost } from './_host.js'

const HOST = findHost()
const HOST_READY =
  !!HOST.root &&
  fs.existsSync(`${HOST.root}/node_modules/@deepseek-ai/cordis/lib/index.js`) &&
  fs.existsSync(`${HOST.root}/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js`)
const hostSkip = HOST_READY ? false : `host checkout not found or missing lease modules (set DSH_HOST): ${HOST.root ?? 'null'}`

/** 起一个子进程：open(id,"write") 后打印 OPENED 并保持占用（直到被杀）。 */
function startHolder(helper, root, sid) {
  const child = spawn(process.execPath, [helper, root, sid, 'hold'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const lines = []
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => lines.push(...chunk.split('\n').filter(Boolean)))
  return { child, lines }
}

/** 起一个子进程尝试 open(id,"write")，返回是否被拒。 */
function tryContender(helper, root, sid) {
  const child = spawn(process.execPath, [helper, root, sid, 'try'], { stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise((resolve, reject) => {
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, out: out.trim(), err: err.trim() }))
  })
}

async function waitForLine(holder, prefix, timeoutMs = 10_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (holder.lines.some(line => line.startsWith(prefix))) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return false
}

test('宿主跨进程写 lease：另一进程的 write open 必须被拒，释放后可重开', { skip: hostSkip }, async () => {
  const home = makeTempDir('mops-host-lease-')
  const root = path.join(home, 'sessions')
  const sid = 'session-3c5f0a52-1d7b-4a6e-9a3e-2b4c5d6e7f80'
  const dir = path.join(root, '_no-cwd', sid)
  fs.mkdirSync(dir, { recursive: true })
  const header = { type: 'session', version: 4, id: sid, createdAt: Date.now(), isSeeded: false, delegationDepth: 0 }
  const events = [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
    { type: 'step/end', seq: 2, time: 1002, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 3, time: 1003, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), encodeSessionFile(header, events))

  const cordis = pathToFileURL(path.join(HOST.root, 'node_modules/@deepseek-ai/cordis/lib/index.js')).href
  const jsonl = pathToFileURL(path.join(HOST.root, 'node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js')).href
  const helper = path.join(home, 'lease-helper.mjs')
  fs.writeFileSync(
    helper,
    `import { Context } from ${JSON.stringify(cordis)}\n` +
      `import { JsonlSessionPersistence } from ${JSON.stringify(jsonl)}\n` +
      `const [, , root, sid, mode] = process.argv\n` +
      `const persistence = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })\n` +
      `try {\n` +
      `  const handle = await persistence.open(sid, 'write')\n` +
      `  if (mode === 'hold') {\n` +
      `    console.log('OPENED')\n` +
      `    setInterval(() => {}, 60_000)\n` +
      `    await new Promise(() => {})\n` +
      `  }\n` +
      `  console.log('OPENED')\n` +
      `  await handle.close()\n` +
      `} catch (error) {\n` +
      `  console.log('REFUSED', error && error.name)\n` +
      `}\n`,
  )

  const holder = startHolder(helper, root, sid)
  try {
    assert.equal(await waitForLine(holder, 'OPENED'), true, '第一个进程必须能拿到写句柄')
    assert.equal(fs.existsSync(path.join(dir, 'session.lock')), true, '跨进程 lease 落成 session.lock 文件')

    const refused = await tryContender(helper, root, sid)
    assert.match(refused.out, /REFUSED SessionAlreadyOwnedError/, `第二个进程必须被跨进程 lease 拒绝，实际输出: ${refused.out} ${refused.err}`)

    const exited = new Promise(resolve => {
      if (holder.child.exitCode !== null) return resolve()
      holder.child.once('exit', resolve)
    })
    let exitGuard = null
    const guard = new Promise(resolve => { exitGuard = setTimeout(resolve, 5000) })
    holder.child.kill('SIGTERM')
    await Promise.race([exited, guard])
    clearTimeout(exitGuard)
    const reopened = await tryContender(helper, root, sid)
    assert.match(reopened.out, /^OPENED$/m, `持锁进程退出后必须能重新打开，实际输出: ${reopened.out} ${reopened.err}`)
  } finally {
    holder.child.kill('SIGKILL')
    fs.rmSync(home, { recursive: true, force: true })
  }
})
