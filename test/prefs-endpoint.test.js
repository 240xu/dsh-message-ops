/**
 * 0.64.0 · `GET|POST /api/message-ops/prefs` 的真执行用例。
 *
 * 这是设置页「回收站入口显示位置」的持久化出口：GET 只读、POST 原子写偏好文件；
 * 非法值 400、非 JSON 415、非 GET/POST 405。夹具与 session-info-endpoint 同构
 * （假宿主 + mock req/res 直接喂真实 handler）。
 */
import test from 'node:test'
import { makeTempDir } from './_tmp.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = makeTempDir('dsh-msgops-prefs-ep-')
const { apply } = await import('../src/index.js')
const { prefsPath } = await import('../src/prefs.js')

function makeHost() {
  const routes = new Map()
  const ctx = {
    get(name) {
      if (name === 'webServer') return { register: r => routes.set(r.path, r.handler) }
      return undefined
    },
    inject() {},
    effect: fn => fn(),
  }
  apply(ctx)
  return routes
}

const mockReq = (method, body, headers) => ({
  method,
  url: '/api/message-ops/prefs',
  headers: { host: '127.0.0.1', ...(headers || {}) },
  async *[Symbol.asyncIterator]() {
    if (body !== undefined) yield Buffer.from(body)
  },
})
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

const route = makeHost().get('/api/message-ops/prefs')
const call = async (method, body, headers) => {
  const res = mockRes()
  await route(mockReq(method, body, headers), res)
  let parsed = null
  try {
    parsed = JSON.parse(res.body)
  } catch {
    /* 非 JSON 响应（网关层错误）保留原文 */
  }
  return { status: res.status, body: res.body, data: parsed }
}
const jsonHeaders = { 'content-type': 'application/json' }

test('GET 默认：settings，且不创建文件', async () => {
  const r = await call('GET')
  assert.equal(r.status, 200)
  assert.deepEqual(r.data, { ok: true, prefs: { v: 1, trashLocation: 'settings' } })
  assert.equal(fs.existsSync(prefsPath()), false)
})

test('POST 合法值：写盘并回读；GET 跟随', async () => {
  const r = await call('POST', JSON.stringify({ trashLocation: 'sidebar' }), jsonHeaders)
  assert.equal(r.status, 200)
  assert.deepEqual(r.data.prefs, { v: 1, trashLocation: 'sidebar' })
  const g = await call('GET')
  assert.equal(g.data.prefs.trashLocation, 'sidebar')
})

test('POST 非法值 → 400（不写盘）', async () => {
  const before = fs.readFileSync(prefsPath(), 'utf8')
  for (const bad of ['dock', 'Settings', 1, null, {}]) {
    const r = await call('POST', JSON.stringify({ trashLocation: bad }), jsonHeaders)
    assert.equal(r.status, 400, `trashLocation=${JSON.stringify(bad)} 必须 400`)
    assert.match(r.data.error, /invalid trashLocation/)
  }
  assert.equal(fs.readFileSync(prefsPath(), 'utf8'), before, '非法写入不得改动偏好文件')
})

test('POST 缺字段：保持当前值（幂等）', async () => {
  const r = await call('POST', JSON.stringify({}), jsonHeaders)
  assert.equal(r.status, 200)
  assert.equal(r.data.prefs.trashLocation, 'sidebar', '不传字段不应重置')
})

test('POST 非 JSON Content-Type → 415', async () => {
  const r = await call('POST', JSON.stringify({ trashLocation: 'floating' }), { 'content-type': 'text/plain' })
  assert.equal(r.status, 415)
})

test('POST 非对象 body / 非 JSON body → 400', async () => {
  const r1 = await call('POST', JSON.stringify(['floating']), jsonHeaders)
  assert.equal(r1.status, 400)
  const r2 = await call('POST', '{ not json', jsonHeaders)
  assert.equal(r2.status, 400)
})

test('PUT → 405', async () => {
  const r = await call('PUT', JSON.stringify({ trashLocation: 'floating' }), jsonHeaders)
  assert.equal(r.status, 405)
})

test('损坏偏好文件：GET 仍 200 返回默认值，文件保留', async () => {
  fs.writeFileSync(prefsPath(), '{ broken')
  const r = await call('GET')
  assert.equal(r.status, 200)
  assert.equal(r.data.prefs.trashLocation, 'settings')
  assert.equal(fs.readFileSync(prefsPath(), 'utf8'), '{ broken')
})

test('新实例（模拟重启）读取已持久化的值', async () => {
  fs.rmSync(prefsPath(), { force: true })
  await call('POST', JSON.stringify({ trashLocation: 'floating' }), jsonHeaders)
  const routes2 = makeHost()
  const handler2 = routes2.get('/api/message-ops/prefs')
  const res = mockRes()
  await handler2(mockReq('GET'), res)
  assert.equal(JSON.parse(res.body).prefs.trashLocation, 'floating')
})
