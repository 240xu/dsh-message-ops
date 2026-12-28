/**
 * dsh-session-delete — Host half.
 *
 * The sidebar session-menu item and its confirmation dialog are client entries
 * in `lib/client.js`; they call the session manager's
 * `/session-manager/api/delete` endpoint, which owns the one deletion
 * implementation (`dsh-session-manager/delete-core`). The model-facing
 * `workbench_session_delete` tool is opt-in: `config.exposeAgentTool: true`,
 * default off, matching `@240xu/dsh-message-ops`'s tool gate.
 *
 * @module dsh-session-delete
 */
import { validateConfig } from './config.js'
import { captureServices, deleteSession } from '../manager/delete-core.js'
import { OpsError } from '../manager/session-data.js'
import { publicErrorOf } from '../../errors.js'

/**
 * 工具失败文案的统一公共投影（0.80.14）：保留状态码，500 不回显内部 message/路径。
 * @param {unknown} error 失败原因
 * @returns {string} 面向模型的错误文案
 */
export function formatDeleteToolError(error) {
  const status = error && Number.isSafeInteger(error.status) ? error.status : 500
  const pub = publicErrorOf(error, status, 'tool workbench_session_delete')
  return `delete failed (${status}): ${pub.error}`
}

const name = 'dsh-session-delete'
/** The tool registry is needed only when the optional agent tool is enabled. */
const inject = ['tools']

/**
 * Apply the host plugin: the optional agent tool is registered only when enabled.
 * @param ctx - plugin context.
 * @param config - cordis plugin config.
 * @returns nothing.
 */
function apply(ctx, config) {
  const options = validateConfig(config)
  if (!options.exposeAgentTool) return
  captureServices(ctx, ['sessions', 'sessionPersistence', 'workspaceRegistry', 'storageDomain', 'agents'])
  // 0.80.2：宿主包只在启用工具时动态加载（与主插件的容错 loader 同口径）；
  // 顶层静态 import 会让不装宿主依赖的测试/CI 环境整包加载失败。
  import('@deepseek-ai/dsh-tools')
    .then(({ defineTool }) => {
      ctx.tools.register(
        defineTool({
          name: 'workbench_session_delete',
          description: 'Permanently delete one session of this workbench: stops its running task when needed, flushes and detaches the live session, removes both on-disk id spellings, drops the projection-cache row, then cleans the workspace accounting. Refuses only an invalid or unknown id; a running session is stopped first. Subagent descendant sessions are deleted along with it; produced files are left untouched. The client list reloads on its next refresh.',
          parameters: {
            sessionId: {
              type: 'string',
              required: true,
              description: 'The session id to delete, in either the uuid or the session-<uuid> spelling.',
            },
          },
          output: {
            schema: { type: 'string' },
            render(_args, value) {
              return [{ type: 'text', text: value }]
            },
          },
          async execute(args) {
            try {
              // 0.80.22：畸形 args（null/数组/原始值）不得在 try 外解引用抛 TypeError。
              if (!args || typeof args !== 'object' || Array.isArray(args)) {
                throw new OpsError('invalid arguments (JSON object expected)', 400)
              }
              const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
              const result = await deleteSession(ctx, sessionId)
              if (result.degraded) {
                return [
                  `delete degraded: ${result.sessionId}`,
                  `reason: ${result.degraded}`,
                  `live session detached: ${result.detached}`,
                  `log directory removed: ${result.dirRemoved}`,
                  ...(Array.isArray(result.warnings) ? result.warnings.map(warning => `warning: ${warning}`) : []),
                ].join('\n')
              }
              return [
                `deleted: ${result.sessionId}`,
                `agent stopped: ${result.stopped}`,
                `live session detached: ${result.detached}`,
                `log directory removed: ${result.dirRemoved}`,
                `projection row removed: ${result.projRemoved}`,
                `workspace accounting removed: ${result.workspaceRemoved}`,
              ].join('\n')
            } catch (error) {
              return formatDeleteToolError(error)
            }
          },
        }),
      )
    })
    .catch(error => {
      console.warn(
        '[message-ops] merged session-delete tool apply failed:',
        error && error.message ? error.message : String(error),
      )
    })
}

export { apply, inject, name, validateConfig }
