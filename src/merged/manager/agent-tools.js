/**
 * Runtime switches for the two optional model-facing tools.
 *
 * The tools stay owned by their plugins: this module only edits the profile
 * row config (`exposeAgentTool`) through the Host's `configEditor`, which
 * reloads the row and therefore registers or removes the tool.
 *
 * @module dsh-session-manager/agent-tools
 */
import { OpsError, serviceOf } from './session-data.js'

/** The tool switches shown at the bottom of the Session manager section. */
export const AGENT_TOOLS = [
  {
    id: 'session-delete',
    // 0.77.0 代码级合并：delete 不再是独立插件行；开关写进 message-ops 的
    // 合并配置键，由 message-ops apply 重新装配 delete Host。
    pluginId: '@240xu/dsh-message-ops',
    module: '@240xu/dsh-message-ops',
    configKey: 'exposeSessionDeleteTool',
    tool: 'workbench_session_delete',
  },
  {
    id: 'message-ops',
    pluginId: '@240xu/dsh-message-ops',
    module: '@240xu/dsh-message-ops',
    configKey: 'exposeAgentTool',
    tool: 'message_ops',
  },
]

/** @param id - switch id. @returns the target definition, or `undefined`. */
function targetOf(id) {
  return AGENT_TOOLS.find((target) => target.id === id)
}

/**
 * Resolve the config-editor write method across DSH releases.
 * 0.2.2 exposes `edit(entry, change)`; 0.2.3 added `editRow` as the row-level name.
 * @param editor - config editor service.
 * @returns a bound write function, or undefined when the service cannot write.
 */
function editMethodOf(editor) {
  if (typeof editor.editRow === 'function') return editor.editRow.bind(editor)
  if (typeof editor.edit === 'function') return editor.edit.bind(editor)
  return undefined
}

/**
 * Read the effective row config for one target.
 * @param editor - config editor service.
 * @param target - switch definition.
 * @returns the matching configuration row, or `null`.
 */
function findRow(editor, target) {
  const rows = editor.configuration()
  const byId = rows.find((row) => row.entry?.options?.id === target.pluginId)
  if (byId !== undefined) return byId
  const byModule = rows.filter((row) => row.entry?.options?.name === target.module)
  return byModule.length === 1 ? byModule[0] : null
}

/** @param row - configuration() row. @returns whether its effective config enables the tool. */
function enabledOf(row, target) {
  const config = {
    ...(row.inherited ?? {}),
    ...(row.entry?.options?.config ?? {}),
    ...(row.override ?? {}),
  }
  return config[target.configKey] === true
}

/**
 * Current state of both switches.
 * @param ctx - plugin context.
 * @returns `{ available, tools }`; `available: false` when configEditor is absent.
 */
export function agentToolsState(ctx) {
  const editor = serviceOf(ctx, 'configEditor')
  if (editor === undefined || typeof editor.configuration !== 'function' || editMethodOf(editor) === undefined) {
    return {
      available: false,
      reason: '当前 Harness 没有可写的 configEditor，无法从界面切换',
      tools: AGENT_TOOLS.map((target) => ({
        id: target.id,
        tool: target.tool,
        plugin: target.module,
        enabled: false,
        available: false,
      })),
    }
  }
  return {
    available: true,
    tools: AGENT_TOOLS.map((target) => {
      const row = findRow(editor, target)
      return {
        id: target.id,
        tool: target.tool,
        plugin: target.module,
        enabled: row === null ? false : enabledOf(row, target),
        available: row !== null,
        reason: row === null ? '插件行未加载或不是唯一匹配' : undefined,
      }
    }),
  }
}

/**
 * Enable or disable one optional tool by writing its plugin row config.
 * @param ctx - plugin context.
 * @param id - switch id.
 * @param enabled - desired value.
 * @returns the updated state.
 * @throws {OpsError} 400/404/501/409 on invalid input, missing row, absent editor, or reload failure.
 */
export async function setAgentTool(ctx, id, enabled) {
  const target = targetOf(id)
  if (target === undefined) throw new OpsError(`unknown agent tool switch "${id}"`, 400, 'bad-request')
  if (typeof enabled !== 'boolean') throw new OpsError('enabled must be a boolean', 400, 'bad-request')
  const editor = serviceOf(ctx, 'configEditor')
  const edit = editor === undefined ? undefined : editMethodOf(editor)
  if (edit === undefined) {
    throw new OpsError('config editor is not available', 501, 'unsupported')
  }
  const row = findRow(editor, target)
  if (row === null) throw new OpsError(`plugin row for ${target.tool} is not available`, 404, 'not-found')
  try {
    await edit(row.entry, (current, inherited) => ({
      ...inherited,
      ...current,
      [target.configKey]: enabled,
    }))
  } catch (error) {
    // 宿主原始错误可能带 profile 绝对路径/内部细节：只进服务端日志，响应体给可操作文案。
    console.warn(
      '[message-ops] set-agent-tool config write failed:',
      error instanceof Error ? error.message : String(error),
    )
    throw new OpsError(
      `保存 ${target.tool} 开关失败：宿主拒绝写入插件配置，请查看 dsh 服务日志后重试`,
      409,
      'config-write-failed',
    )
  }
  return agentToolsState(ctx)
}
