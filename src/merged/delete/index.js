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
import { defineTool } from '@deepseek-ai/dsh-tools'
import { validateConfig } from './config.js'
import { captureServices, deleteSession } from '../manager/delete-core.js'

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
  ctx.tools.register(defineTool({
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
      const sessionId = String(args.sessionId ?? '').trim()
      try {
        const result = await deleteSession(ctx, sessionId)
        return [
          `deleted: ${result.sessionId}`,
          `agent stopped: ${result.stopped}`,
          `live session detached: ${result.detached}`,
          `log directory removed: ${result.dirRemoved}`,
          `projection row removed: ${result.projRemoved}`,
          `workspace accounting removed: ${result.workspaceRemoved}`,
        ].join('\n')
      } catch (error) {
        return `delete failed: ${error instanceof Error ? error.message : String(error)}`
      }
    },
  }))
}

export { apply, inject, name, validateConfig }
