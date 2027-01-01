// Resolve the Claude Code adapter's config from the Sovereign ConfigStore.

import path from 'node:path'
import type { ConfigStore } from '@sovereign/config'
import type { ClaudeCodeConfig } from './types.js'
import { defaultAgentDir } from './path-encoding.js'
import { configuredMcpServers } from '../mcp/servers.js'

export function claudeCodeConfigFromStore(
  configStore: ConfigStore,
  dataDir: string,
  configDir?: string,
  /** Workspace directories of the orgs: repos live here, whatever the cwd. */
  orgRoots: string[] = [],
  /** The code-edit MCP server script; null when it is not built. Default: resolved. */
  codeEditEntry?: string | null
): ClaudeCodeConfig {
  const home = process.env.HOME ?? ''

  const cwd =
    configStore.get<string>('agentBackend.claudeCode.cwd')?.trim() ||
    configStore.get<string>('workspace.root')?.trim() ||
    path.join(home, 'workspaces')

  // The configured MCP servers (mcp/servers.ts); each session's set is picked from them by role.
  const mcpServers = configuredMcpServers(configStore, dataDir, { cwd, configDir, orgRoots, codeEditEntry })
  const agentDir = configStore.get<string>('agentBackend.claudeCode.agentDir')?.trim() || defaultAgentDir(home)
  const defaultModel = configStore.get<string>('agentBackend.claudeCode.defaultModel')?.trim() || undefined
  const modelContextWindows =
    configStore.get<Record<string, number>>('agentBackend.claudeCode.modelContextWindows') || undefined

  const threadDisallowedTools = configStore.get<string[]>('agentBackend.claudeCode.threadDisallowedTools')
  const threadExtraSkills = configStore.get<string[] | 'all'>('agentBackend.claudeCode.threadExtraSkills')

  const contextManagement = configStore.get<{ filter?: Record<string, unknown> }>('contextManagement') ?? undefined

  // LiteLLM proxy — env vars take precedence over config store so the overlay
  // can be injected per-run (e.g. from a Docker Compose env section or systemd
  // EnvironmentFile) without touching persisted config.
  const litellmUrl =
    process.env.SOVEREIGN_LITELLM_URL?.trim() ||
    configStore.get<string>('agentBackend.claudeCode.litellm.url')?.trim() ||
    undefined
  const litellmApiKey =
    process.env.SOVEREIGN_LITELLM_API_KEY?.trim() ||
    configStore.get<string>('agentBackend.claudeCode.litellm.apiKey')?.trim() ||
    undefined

  return {
    dataDir,
    configDir,
    cwd,
    agentDir,
    defaultModel,
    modelContextWindows,
    threadDisallowedTools,
    threadExtraSkills,
    mcpServers: Object.keys(mcpServers).length > 0 ? mcpServers : undefined,
    contextManagement,
    litellm: litellmUrl ? { url: litellmUrl, apiKey: litellmApiKey } : undefined
  }
}

/** Return a getter that re-reads Claude Code config from the store on every
 *  call. Backends that accept `() => ClaudeCodeConfig` use this so config
 *  changes take effect without a restart. */
export function claudeCodeConfigGetter(
  configStore: ConfigStore,
  dataDir: string,
  configDir?: string,
  orgRoots: () => string[] = () => [],
  codeEditEntry?: string | null
): () => ClaudeCodeConfig {
  return () => claudeCodeConfigFromStore(configStore, dataDir, configDir, orgRoots(), codeEditEntry)
}
