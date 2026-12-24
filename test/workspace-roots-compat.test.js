/**
 * DSH 0.4 兼容 · workspaceRoots 同时接受 0.3 与 0.4 的 workspace 形状。
 *
 * 0.3：Workspace 暴露 `path` 字段。
 * 0.4（workspace domain v3）：Workspace 不再有 `path`，改由
 *   `defaultEnvironmentId` 指向环境，`registry.environments.mainDirectory(id)`
 *   返回主目录；环境记录缺失时该方法抛 `EnvironmentUnknownError`。
 *
 * 直接调用 workspaceRoots / deleteProducedFile，使用临时目录与假 ctx，
 * 不依赖真实宿主、profile 或会话。
 */
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { workspaceRoots, resetCapturedServicesForTests } = await import('../src/merged/manager/session-data.js')
const { deleteProducedFile } = await import('../src/merged/manager/delete-core.js')

beforeEach(() => resetCapturedServicesForTests())

/** 建一个临时目录，测试结束后删除。 */
function tempDir(t, prefix = 'mops-wsroots-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return fs.realpathSync(dir)
}

/** 只暴露 workspaceRegistry（以及可选服务）的最小 ctx。 */
function makeCtx(services = {}) {
  return {
    get(name) {
      return services[name]
    },
  }
}

/** 构造一条带 code 的 EnvironmentUnknownError 形状错误。 */
function environmentUnknownError(id) {
  const error = new Error(`no environment has the id '${id}'`)
  error.name = 'EnvironmentUnknownError'
  error.code = 'ENVIRONMENT_UNKNOWN'
  return error
}

test('0.3 形状：workspace.path 解析为 realpath 根', async t => {
  const dir = tempDir(t)
  const ctx = makeCtx({
    workspaceRegistry: {
      list: () => [{ path: dir, sessionIds: ['session-a'] }],
    },
  })
  assert.deepEqual(await workspaceRoots(ctx), [dir])
})

test('0.4 形状：defaultEnvironmentId 经 environments.mainDirectory 解析', async t => {
  const dir = tempDir(t)
  const asked = []
  const ctx = makeCtx({
    workspaceRegistry: {
      list: () => [{ id: 'ws-1', defaultEnvironmentId: 'env-1', sessionIds: ['session-a'] }],
      environments: {
        mainDirectory(id) {
          asked.push(id)
          return dir
        },
      },
    },
  })
  assert.deepEqual(await workspaceRoots(ctx), [dir])
  assert.deepEqual(asked, ['env-1'], '必须按 workspace 的 defaultEnvironmentId 取主目录')
})

test('0.4 mainDirectory 抛 EnvironmentUnknownError：跳过该 workspace，不拖垮其它 workspace', async t => {
  const good = tempDir(t)
  const ctx = makeCtx({
    workspaceRegistry: {
      list: () => [
        { id: 'ws-broken', defaultEnvironmentId: 'env-missing' },
        { id: 'ws-good', defaultEnvironmentId: 'env-good' },
      ],
      environments: {
        mainDirectory(id) {
          if (id === 'env-missing') throw environmentUnknownError(id)
          return good
        },
      },
    },
  })
  assert.deepEqual(await workspaceRoots(ctx), [good])
})

test('realpath 失败时保留声明路径（0.3 与 0.4 形状都适用）', async t => {
  const base = tempDir(t)
  const missingLegacy = path.join(base, 'legacy-gone')
  const missingEnv = path.join(base, 'env-gone')
  const ctx = makeCtx({
    workspaceRegistry: {
      list: () => [
        { path: missingLegacy },
        { defaultEnvironmentId: 'env-1' },
      ],
      environments: {
        mainDirectory: () => missingEnv,
      },
    },
  })
  assert.deepEqual(await workspaceRoots(ctx), [path.resolve(missingLegacy), path.resolve(missingEnv)])
})

test('无 workspaceRegistry 或 registry 无 list：返回空数组', async () => {
  assert.deepEqual(await workspaceRoots(makeCtx({})), [])
  assert.deepEqual(await workspaceRoots(makeCtx({ workspaceRegistry: {} })), [])
})

test('registry.list() 为空：返回空数组', async () => {
  const ctx = makeCtx({ workspaceRegistry: { list: () => [] } })
  assert.deepEqual(await workspaceRoots(ctx), [])
})

test('旧宿主 workspace.path 优先于 defaultEnvironmentId，且不访问 environments', async t => {
  const legacy = tempDir(t)
  const envDir = tempDir(t)
  let asked = 0
  const ctx = makeCtx({
    workspaceRegistry: {
      list: () => [{ path: legacy, defaultEnvironmentId: 'env-1' }],
      environments: {
        mainDirectory() {
          asked++
          return envDir
        },
      },
    },
  })
  assert.deepEqual(await workspaceRoots(ctx), [legacy])
  assert.equal(asked, 0, '有 path 时不得再走 0.4 环境解析')
})

test('0.4 workspace 缺少 environments 服务：跳过无 path 的项，不崩溃', async t => {
  const legacy = tempDir(t)
  const ctx = makeCtx({
    workspaceRegistry: {
      list: () => [{ defaultEnvironmentId: 'env-1' }, { path: legacy }],
    },
  })
  assert.deepEqual(await workspaceRoots(ctx), [legacy])
})

test('0.4 注册表下 deleteProducedFile 能删除工作区内产出文件', async t => {
  const workspace = tempDir(t, 'mops-ws-produce-')
  const file = path.join(workspace, 'out.txt')
  fs.writeFileSync(file, 'produced')
  const sessionId = 'session-eeeeeeee-0000-4000-8000-000000000001'
  const events = [
    {
      type: 'tool/call',
      seq: 0,
      time: 1,
      data: { name: 'write', arguments: JSON.stringify({ file_path: file }) },
    },
  ]
  const services = {
    sessions: {
      get: id => (id === sessionId
        ? { header: { id: sessionId, cwd: workspace }, seq: events.length, snapshotEvents: () => events }
        : undefined),
    },
    sessionPersistence: {
      stat: async () => undefined,
      list: async () => [],
    },
    workspaceRegistry: {
      list: () => [{ id: 'ws-1', defaultEnvironmentId: 'env-1' }],
      environments: { mainDirectory: () => workspace },
    },
  }
  const ctx = makeCtx(services)
  const result = await deleteProducedFile(ctx, file, sessionId)
  assert.deepEqual(result, { path: file, deleted: true })
  assert.equal(fs.existsSync(file), false)
})
