/**
 * 0.62.0 · `GET /api/message-ops/session/info` 的**真执行**用例。
 *
 * 这个端点是侧栏「删除会话」两级确认的取数口：它必须给出与 `POST /session/delete`
 * **完全同源**的确认标题（否则用户照侧栏标题输入仍会被 400 拒绝 —— 0.61.0 修过的
 * 标题链 bug 会以另一种形态复活），并且必须是只读的（不得搬动任何文件）。
 *
 * 夹具形态与仓库其它 v4 夹具一致（audit-lv2 / compact-payload-budget）：
 * header 是 `{type:'session', version:4, id, createdAt, cwd}`，用户消息正文在
 * `data.content`、来源在 `data.source.kind`。每个用例用**自己的**会话 id ——
 * 本文件共用一个 DSH_HOME，复用 id 会让「不存在 → 404」命中上一个用例的目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-msgops-info-'))
const { encodeSessionFile } = await import('../src/session-file.js')
const { apply } = await import('../src/index.js')

const CWD = '/tmp/mops-info-proj'
let __seq = 0
// uuid 第二段必须 4 位十六进制（服务端 isSessionId 校验）。
const newSid = () => 'session-6f6f6f6f-' + String(++__seq).padStart(4, '0') + '-4222-8333-444455556666'
const bareOf = sid => String(sid).replace(/^session-/, '')

function projRecord(title) {
  return { kind: 'session', rows: { title: { val: title, at: 1 }, sessionId: { val: title } } }
}

/** 造一个会话目录 + v4 日志（可选 header 标题 / `session/title` 事件 / 首条用户消息）。 */
function makeSessionDir(sid, { title = null, eventTitle = null, firstUser = null } = {}) {
  const slug = '--' + CWD.slice(1).replace(/\//g, '-') + '--'
  const dir = path.join(process.env.DSH_HOME, 'sessions', slug, sid)
  fs.mkdirSync(dir, { recursive: true })
  const events = []
  let seq = 0
  const push = (type, data) => events.push({ seq: seq++, time: 1790000000000 + seq, type, data, surfaceOp: 'append' })
  push('turn/start', { turn: 1, reason: { kind: 'user' } })
  push('step/start', { turn: 1, step: 1 })
  push('system/message', { turn: 1, step: 1, message: { id: 'sys-1', role: 'system', content: [{ type: 'text', text: 'be brief' }] } })
  if (firstUser) push('user/message', { turn: 1, step: 1, content: [{ type: 'text', text: firstUser }], source: { kind: 'user' }, role: 'user', id: 'u-1' })
  if (eventTitle) push('session/title', { title: eventTitle })
  const header = { type: 'session', version: 4, id: sid, createdAt: 1, cwd: CWD, ...(title ? { title } : {}) }
  const logPath = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logPath, encodeSessionFile(header, events))
  return { dir, logPath, slug }
}

/** 极小宿主上下文：webServer 注册表 + storageDomain 投影表 + agents。 */
function makeHost({ sid, projTitle = null, running = false }) {
  const routes = new Map()
  const table = new Map()
  const bare = bareOf(sid)
  if (projTitle !== null) table.set(bare, projRecord(projTitle))
  const ctx = {
    get(name) {
      if (name === 'webServer') return { register: r => routes.set(r.path, r.handler) }
      // 投影表走宿主 storageDomain 的 `session_projcache` 域（与生产 projectionTable() 同一路径）。
      if (name === 'storageDomain') {
        return {
          get: domain =>
            domain === 'session_projcache'
              ? { table: () => ({ get: k => table.get(k), entries: () => table.entries() }) }
              : undefined,
        }
      }
      // 与宿主同源判据：`agents.get(sessionId)` 的 `status === 'running'`（不是「有条目」）。
      if (name === 'agents') return { get: id => (running && bareOf(id) === bare ? { status: 'running' } : undefined) }
      return undefined
    },
    inject() {},
    effect: fn => fn(),
  }
  apply(ctx)
  return routes
}

const mockReq = url => ({ method: 'GET', url, headers: { host: '127.0.0.1' }, async *[Symbol.asyncIterator]() {} })
function mockRes() {
  const out = { status: null, body: '' }
  out.writeHead = status => {
    out.status = status
  }
  out.end = b => {
    out.body = b == null ? '' : String(b)
  }
  return out
}
const infoUrl = sid => '/api/message-ops/session/info?sessionId=' + sid

test('session/info：投影标题优先，并且只读（不搬动文件）', async () => {
  const sid = newSid()
  const routes = makeHost({ sid, projTitle: '投影标题' })
  const s = makeSessionDir(sid, { title: 'header 标题', eventTitle: '事件标题', firstUser: '首条用户消息' })
  const before = fs.readdirSync(s.dir)
  const res = mockRes()
  await routes.get('/api/message-ops/session/info')(mockReq(infoUrl(sid)), res)
  assert.equal(res.status, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.session.confirmTitle, '投影标题')
  assert.equal(body.running, false)
  assert.deepEqual(fs.readdirSync(s.dir), before, '只读端点不得改动会话目录')
})

test('session/info：无投影行时用 session/title 事件标题（与 /messages 同源）', async () => {
  const sid = newSid()
  const routes = makeHost({ sid })
  makeSessionDir(sid, { eventTitle: '事件标题', firstUser: '首条用户消息' })
  const res = mockRes()
  await routes.get('/api/message-ops/session/info')(mockReq(infoUrl(sid)), res)
  const body = JSON.parse(res.body)
  assert.equal(res.status, 200)
  assert.equal(body.session.confirmTitle, '事件标题', '必须优先事件标题（与面板 confirmTitle 同链）')
})

test('session/info：无事件标题时退首条用户消息（仅 40 字）', async () => {
  const sid = newSid()
  const routes = makeHost({ sid })
  makeSessionDir(sid, { firstUser: '这是一条很长很长的用户消息，用来验证首条用户消息兜底的截断行为以及标题一致性' })
  const res = mockRes()
  await routes.get('/api/message-ops/session/info')(mockReq(infoUrl(sid)), res)
  const body = JSON.parse(res.body)
  assert.equal(res.status, 200)
  assert.ok(String(body.session.confirmTitle).length <= 40, '兜底标题必须截断到 40 字')
  assert.ok(String(body.session.confirmTitle).startsWith('这是一条很长很长的用户消息'))
})

test('session/info：会话不存在 → 404，且响应不含绝对路径', async () => {
  const sid = newSid()
  const routes = makeHost({ sid })
  const res = mockRes()
  await routes.get('/api/message-ops/session/info')(mockReq(infoUrl(sid)), res)
  assert.equal(res.status, 404)
  assert.doesNotMatch(res.body, new RegExp(process.env.DSH_HOME), '不得泄露数据目录路径')
})

test('session/info：非法 / 缺失 sessionId → 400', async () => {
  const sid = newSid()
  const routes = makeHost({ sid })
  for (const url of ['/api/message-ops/session/info', '/api/message-ops/session/info?sessionId=not-a-session']) {
    const res = mockRes()
    await routes.get('/api/message-ops/session/info')(mockReq(url), res)
    assert.equal(res.status, 400, url + ' 必须 400')
  }
})

test('session/info：非 GET → 405', async () => {
  const sid = newSid()
  const routes = makeHost({ sid })
  const res = mockRes()
  await routes.get('/api/message-ops/session/info')({ method: 'POST', url: infoUrl(sid), headers: { host: '127.0.0.1' } }, res)
  assert.equal(res.status, 405)
})

test('session/info：运行中的会话 running=true（删除会被 409，对话框据此提示）', async () => {
  const sid = newSid()
  const routes = makeHost({ sid, projTitle: '运行中会话', running: true })
  makeSessionDir(sid, { firstUser: 'x' })
  const res = mockRes()
  await routes.get('/api/message-ops/session/info')(mockReq(infoUrl(sid)), res)
  const body = JSON.parse(res.body)
  assert.equal(res.status, 200)
  assert.equal(body.running, true)
})
