/**
 * 0.37.3：message_ops 工具注册路径真执行（此前只有「注册失败会 warn」，成功无证据）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
const { _internals } = await import('../src/index.js')
const registerToolTolerantly = _internals.registerToolTolerantly

function fakeCtx({ tools } = {}) {
  const registered = []
  const injected = []
  const registry = tools === undefined ? undefined : { register: def => registered.push(def) }
  const ctx = {
    get: name => (name === 'tools' ? registry : undefined),
    inject(deps, fn) {
      injected.push(deps.join(','))
      if (registry) fn({ tools: registry })
    },
    on: () => () => {},
    effect: fn => fn(),
  }
  return { ctx, registered, injected }
}

const stubLoader = async () => options => ({ ...options, __stub: true })

test('tools 服务在场：注册 defineTool 结果并打印成功日志', async () => {
  const { ctx, registered, injected } = fakeCtx({ tools: {} })
  const logs = []
  const orig = console.log
  console.log = (...args) => logs.push(args.join(' '))
  try {
    assert.equal(registerToolTolerantly(ctx, stubLoader), undefined)
    await new Promise(r => setTimeout(r, 0))
  } finally {
    console.log = orig
  }
  assert.equal(registered.length, 1, '必须调用一次 tools.register')
  assert.equal(registered[0].name, 'message_ops')
  assert.equal(registered[0].__stub, true, '用的是注入的 defineTool')
  assert.ok(logs.some(l => l.includes('tool registered: message_ops')), '成功要有可观测日志')
  assert.deepEqual(injected, [], 'tools 直接可见时不该再 inject')
})

test('tools 服务后到：inject 回调收到「命名空间对象」（无 .get）也要能注册', async () => {
  // 真机 cordis 语义：sub 是 `{ tools }` 命名空间，没有 get 方法。
  const registered = []
  const registry = { register: def => registered.push(def) }
  const baseCtx = {
    get: () => undefined,
    inject: (deps, fn) => fn({ tools: registry }),
    on: () => () => {},
    effect: fn => fn(),
  }
  registerToolTolerantly(baseCtx, stubLoader)
  await new Promise(r => setTimeout(r, 0))
  assert.equal(registered.length, 1, 'inject 回调里补注册一次')
  assert.equal(registered[0].name, 'message_ops')
})

test('defineTool 加载失败：只 warn、不抛（HTTP 面不受影响）', async () => {
  const { ctx, registered } = fakeCtx({ tools: {} })
  const warns = []
  const orig = console.warn
  console.warn = (...args) => warns.push(args.join(' '))
  try {
    registerToolTolerantly(ctx, async () => { throw Object.assign(new Error('missing'), { code: 'ERR_MODULE_NOT_FOUND' }) })
    await new Promise(r => setTimeout(r, 0))
  } finally {
    console.warn = orig
  }
  assert.equal(registered.length, 0)
  assert.ok(warns.some(w => w.includes('ERR_MODULE_NOT_FOUND')), '失败必须点名原因')
  void ctx
})
