/**
 * Config validation for dsh-session-delete.
 *
 * The agent tool is opt-in: absent config means the Host registers no tool.
 */

/**
 * Validate the plugin config.
 * @param config - cordis plugin config (`undefined` when the row has none).
 * @returns the normalized `{exposeAgentTool}` options.
 * @throws {Error} on a non-object config, unknown keys, or a non-boolean flag.
 */
export function validateConfig(config) {
  if (config === undefined || config === null) return { exposeAgentTool: false }
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('dsh-session-delete: config must be an object')
  }
  const unknown = Object.keys(config).filter((key) => key !== 'exposeAgentTool')
  if (unknown.length > 0) {
    throw new Error(`dsh-session-delete: unknown config key "${unknown[0]}"`)
  }
  if (config.exposeAgentTool !== undefined && typeof config.exposeAgentTool !== 'boolean') {
    throw new Error('dsh-session-delete: exposeAgentTool must be a boolean')
  }
  return { exposeAgentTool: config.exposeAgentTool === true }
}
