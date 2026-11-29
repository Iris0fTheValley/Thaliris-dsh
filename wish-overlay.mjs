// The Wish policy is shared by every declaration that selects the `wish` overlay.
export const DEFAULT_WISH_PRESETS = Object.freeze([Object.freeze({
  id: 'wish-标准',
  name: 'wish-标准',
  description: '通过 Codex / Observatory 调度与审查工作。',
  order: 11,
  extends: 'standard',
  overlay: 'wish',
})])

const excludedModules = [
  '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh',
  '@deepseek-ai/dsh-tool-bash-persistent', '@deepseek-ai/dsh-tool-pwsh-persistent',
  '@deepseek-ai/dsh-tool-terminal', '@deepseek-ai/dsh-terminal', '@deepseek-ai/dsh-terminal-bash',
  '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-jobs',
  '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control',
  '@deepseek-ai/dsh-tool-subagent-control/list-agents',
  '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc',
  '@deepseek-ai/dsh-agent-tool-presentation',
  '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools',
  '@deepseek-ai/dsh-mcp-client', 'cordis:include', '@deepseek-ai/cordis-plugin-include',
]

const deniedTools = [
  'write', 'edit', 'apply_patch', 'bash', 'pwsh',
  'terminal_open', 'terminal_send', 'terminal_signal', 'terminal_close', 'job_kill',
  'schedule_create', 'schedule_update', 'schedule_delete',
  'subagent', 'subagent_fork', 'subagent_send', 'subagent_cancel', 'workflow',
  'plugin_manager', 'plugin_market',
]

const readonlyGlobalTools = ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'job_list', 'job_output']

export function wishOverlay(bridge) {
  return {
    excludeModules: excludedModules,
    pluginConfig: {
      '@deepseek-ai/dsh-tool-fs': { write: false, edit: false },
      // A complete persona (e.g. Minimal) suppresses every other prompt section.
      // Keep its text and runtime-context setting, but permit the Wish section.
      '@deepseek-ai/dsh-persona': { complete: false },
    },
    appendPlugins: [
      { id: 'wish-section', name: new URL('./wish-section.mjs', import.meta.url).href,
        config: { bridgeConfigured: Boolean(bridge), deniedTools, readonlyGlobalTools } },
      ...(bridge ? [{
        id: 'wish-mcp',
        name: '@deepseek-ai/dsh-mcp-client',
        config: {
          serverName: 'codex', transport: 'stdio', command: bridge.command, args: [bridge.entrypoint],
          ...(bridge.home === undefined ? {} : { env: { OBSERVATORY_HOME: bridge.home } }),
          ...(bridge.toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs: bridge.toolCallTimeoutMs }),
          failOnStartupError: true,
        },
      }] : []),
    ],
  }
}
