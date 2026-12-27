/**
 * 0.29.x · **磁盘路径**恢复的真执行锁（store-miss / lazy-view）。
 *
 * 为什么单独锁：磁盘路径是自己分配 seq/time、拼一个 zstd 帧写下去，和 live 路径
 * 的 `session.append` 完全两套代码；历史上「v3/v4 形状写错 → 整份日志被拒」
 * 就出在这里。本文件按真实签名调 `_internals.opsRestore`，只伪造「拿不到 sessions
 * 服务」这一件事（ctx.get 恒 undefined → acquireSession 返回 null → 磁盘分支）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-restore-disk-')

const { encodeSessionFile, readSessionFile } = await import('../src/session-file.js')
const { _internals } = await import('../src/index.js')

const opsRestore = _internals.opsRestore
const SID = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const TURN = 2
const MARKER = 7

function fixtureEvents() {
  const ev = (seq, type, data, extra) => ({ type, seq, time: 1790000000000 + seq, data, ...(extra || {}) })
  return [
    ev(0, 'turn/start', { turn: 1, reason: { kind: 'user' } }),
    ev(1, 'step/start', { turn: 1, step: 1 }),
    ev(2, 'system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' }),
    ev(3, 'user/message', { content: [{ type: 'text', text: '第一问' }], source: { kind: 'user' }, role: 'user', id: 'u3' }, { surfaceOp: 'append' }),
    ev(4, 'assistant/message', { turn: 1, step: 1, message: { id: 'a4', role: 'assistant', source: { kind: 'model', provider: 'test', model: 'test' }, content: [{ type: 'text', text: '第一答' }] }, stream: [] }, { surfaceOp: 'append' }),
    ev(5, 'step/end', { turn: 1, step: 1 }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(
      MARKER,
      'system/message',
      {
        turn: 1,
        step: 1,
        message: { id: 'mk', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '[消息回滚] 已回滚到 seq 3 之后的 2 个节点' }] },
      },
      { sourceEventSeqs: [3, 4], surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 } },
    ),
  ]
}

/** 写一份 v4 日志（0.33.1 起磁盘写只支持 v4；v3 会被显式 409）。 */
function writeSessionLog(version = 4) {
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-restore-disk', SID)
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, 'session.v' + version + '.jsonl.zstd')
  fs.writeFileSync(
    logPath,
    encodeSessionFile({ type: 'session', version, id: SID, createdAt: 1, cwd: '/tmp/restore-disk', delegationDepth: 0 }, fixtureEvents()),
  )
  return logPath
}

const emptyCtx = { get: () => undefined }

test('⓪ 磁盘路径拒绝写 v3 日志（v3 的 system source 形状会让整份日志被拒）', async () => {
  const logPath = writeSessionLog(3)
  const before = fs.readFileSync(logPath)
  await assert.rejects(
    () => opsRestore(emptyCtx, SID, MARKER),
    (e) => e.status === 409 && /format v3/.test(e.message),
    'v3 必须 409，而不是写出一条宿主无法加载的 system/message',
  )
  assert.deepEqual(fs.readFileSync(logPath), before, '拒绝时文件必须逐字节不变')
})

test('① 磁盘路径 restore：真的落盘 notice + 两条重放 + 窗口闭合', async () => {
  // 先把 ⓪ 留下的 v3 文件清掉，避免同目录两个版本并存时读到旧文件
  fs.rmSync(path.join(process.env.DSH_HOME, 'sessions', 'proj-restore-disk'), { recursive: true, force: true })
  writeSessionLog(4)
  const out = await opsRestore(emptyCtx, SID, MARKER)
  assert.equal(out.ok, true)
  assert.equal(out.disk, true, 'store-miss 必须走磁盘分支')
  assert.equal(out.restoredCount, 2)
  assert.deepEqual(out.restoredSourceSeqs, [3, 4])

  const { header, events } = await readSessionFile(path.join(process.env.DSH_HOME, 'sessions', 'proj-restore-disk', SID, 'session.v4.jsonl.zstd'))
  assert.equal(header.version, 4, '磁盘路径不得改写 header 版本')
  const notice = events.find(e => e.data && e.data.restoresSeq === MARKER)
  assert.ok(notice, '必须写入恢复 notice（dock 靠 restoresSeq 收敛）')
  assert.deepEqual(notice.data.restoredSourceSeqs, [3, 4], '进度字段必须落盘，否则下一轮会重复重放')
  // 0.40.0（D3）：记账 notice 在**最后**（先重放、全部成功才记账）
  assert.ok(notice.seq > Math.max(...events.filter(e => e.type === 'user/message' || e.type === 'assistant/message').map(e => e.seq)), 'notice 必须是最后一条消息事件')
  const replays = events.filter(e => e.seq > MARKER && (e.type === 'user/message' || e.type === 'assistant/message'))
  assert.equal(replays.length, 2, '两条重放消息都在 notice 之前')
  assert.deepEqual(replays.map(e => e.type), ['user/message', 'assistant/message'], '重放顺序 = 源事件顺序')
  // 重放副本的 source：user 必须仍是 user（宿主只认 kind==='user' 才渲染成用户气泡），
  // 并带 replayedFrom 供「副本不算真实输入」的判据；assistant 保留原 model source。
  const userReplay = replays.find(e => e.type === 'user/message')
  assert.equal(userReplay.data.source.kind, 'user', '用户副本的 source 必须是 user（否则恢复后不可见）')
  assert.equal(userReplay.data.source.replayedFrom, 3, '必须标记来源 seq（committed 判据靠它）')
  const asstReplay = replays.find(e => e.type === 'assistant/message')
  assert.equal(asstReplay.data.message.source.kind, 'model', '助手副本保留原 model source')
  const windowClose = events.filter(e => e.type === 'step/end' || e.type === 'turn/end').slice(-2)
  assert.deepEqual(windowClose.map(e => e.type), ['step/end', 'turn/end'], '合成窗口必须闭合（否则内存里 turn 永远开着）')
  assert.equal(windowClose[0].data.turn, TURN)
})

test('② 磁盘路径 discard：零重放、notice 带 discarded、restoredCount 与 live 同口径（0）', async () => {
  // 换一份全新日志，避免上一轮的 notice 干扰「待恢复」判断
  fs.rmSync(path.join(process.env.DSH_HOME, 'sessions', 'proj-restore-disk'), { recursive: true, force: true })
  writeSessionLog(4)
  const out = await opsRestore(emptyCtx, SID, MARKER, undefined, true)
  assert.equal(out.ok, true)
  assert.equal(out.discarded, true)
  assert.equal(out.restoredCount, 0, 'discard = 停用标记、零重放；live 路径也是 0')

  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-restore-disk', SID)
  const { events } = await readSessionFile(path.join(dir, fs.readdirSync(dir)[0]))
  const notice = events.find(e => e.data && e.data.restoresSeq === MARKER)
  assert.equal(notice.data.discarded, true)
  assert.equal(notice.data.restoredSourceSeqs, undefined, '空数组不写字段（与 buildRestoreNoticeEvent 口径一致）')
  const replays = events.filter(e => e.seq > notice.seq && e.data && e.data.message && e.data.message.role === 'user')
  assert.deepEqual(replays, [], 'discard 不重放任何消息')
})

test('③ 磁盘路径 restore 的 seq 连续且严格递增（裸 zstd 写、无引擎校验兜底）', async () => {
  fs.rmSync(path.join(process.env.DSH_HOME, 'sessions', 'proj-restore-disk'), { recursive: true, force: true })
  writeSessionLog(4)
  const before = await readSessionFile(path.join(process.env.DSH_HOME, 'sessions', 'proj-restore-disk', SID, fs.readdirSync(path.join(process.env.DSH_HOME, 'sessions', 'proj-restore-disk', SID))[0]))
  const out = await opsRestore(emptyCtx, SID, MARKER)
  const dir = path.join(process.env.DSH_HOME, 'sessions', 'proj-restore-disk', SID)
  const after = await readSessionFile(path.join(dir, fs.readdirSync(dir)[0]))
  const added = after.events.slice(before.events.length)
  assert.equal(added[0].seq, out.eventSeqs[0], '返回的 eventSeqs 必须与真正写入的 seq 一致')
  for (let i = 1; i < added.length; i++) assert.equal(added[i].seq, added[i - 1].seq + 1, 'seq 必须连续（断号会让宿主拒读）')
  assert.equal(after.header.version, 4, 'v4 日志保持 v4')
})
