// Claude Code adapter — internal types. All public surface is re-exported
// through `./index.ts`.

import type { AgentStatus, Attachment, BackendConnectionStatus, ReasoningEffort } from '@sovereign/core'
import type { McpEntry } from '../mcp/servers.js'

/** Configuration accepted by `createClaudeCodeBackend`. */
export interface ClaudeCodeConfig {
  /** Sovereign data dir. The adapter lives under `${dataDir}/agent-backend/claude-code/`. */
  dataDir: string
  /**
   * Sovereign config dir (e.g. `~/.sovereign`). Used to locate skills and
   * other config-rooted resources. When absent, features that depend on
   * configDir (e.g. AD4M skill symlink) silently skip.
   */
  configDir?: string
  /**
   * Working directory used as `cwd` for new sessions. Drives CLAUDE.md walk-up
   * and the on-disk session JSONL path layout under `~/.claude/projects/<encoded-cwd>/`.
   * Defaults to `process.cwd()`.
   */
  cwd?: string
  /**
   * Override `CLAUDE_CONFIG_DIR`-equivalent root for sessions and personality.
   * Defaults to `${HOME}/.claude`.
   */
  agentDir?: string
  /** Default model alias used when none is set per-session. */
  defaultModel?: string
  /**
   * Map of model alias → max context window tokens. Returned in
   * `getSessionMeta().contextTokens` so the UI can render a sensible
   * "X / 200k" usage bar. Unknown models fall back to 200_000.
   */
  modelContextWindows?: Record<string, number>
  /** Tools a thread's session may not use (a tool name, or `mcp__<server>`).
   *  Unset: the `@sovereign/config` default. Subagents have their own tool list. */
  threadDisallowedTools?: string[]
  /** Skills a thread's session lists besides `<configDir>/skills`; 'all' lists
   *  every skill. Unset: the `@sovereign/config` default. */
  threadExtraSkills?: string[] | 'all'
  /**
   * The configured MCP servers (`configuredMcpServers`, mcp/servers.ts). Keys
   * are server names. Each session's set is picked from these by role
   * (`sessionMcpServers`).
   */
  mcpServers?: Record<string, McpEntry>
  /**
   * Built-in tool allowlist for new sessions. Defaults to:
   * `Read, Write, Edit, Bash, Grep, Glob, LS`.
   */
  defaultTools?: string[]
  /**
   * If true, the adapter MUST NOT spawn a Claude CLI subprocess — the SDK is
   * used in-process exclusively. Default true; only flip for tests that need
   * to swap the SDK shim.
   */
  inProcessOnly?: boolean
  /**
   * LiteLLM proxy configuration. When set, the Claude Code backend routes all
   * sessions through the proxy by injecting `ANTHROPIC_BASE_URL` into the SDK
   * subprocess environment. LiteLLM receives Anthropic Messages API requests
   * and translates them to any configured backend (e.g. a local llama-server).
   * Model names in thread config drive LiteLLM's routing rules — use vendor/
   * model strings like `qwen3.6-35b` to target local inference, or omit to fall
   * back to the proxy's default. Claude model names route through normally when
   * LiteLLM is configured to forward them to the real Anthropic API.
   */
  litellm?: {
    /** Base URL of the LiteLLM proxy (e.g. 'http://localhost:4000'). */
    url: string
    /**
     * API key forwarded as `ANTHROPIC_API_KEY` to the subprocess.
     * LiteLLM accepts any non-empty string; defaults to 'litellm'.
     */
    apiKey?: string
  }
  /** Context management settings (the Layer 1 filter). Comes from
   *  `configStore.get('contextManagement')`. */
  contextManagement?: {
    filter?: {
      enabled?: boolean
      trimThresholdBytes?: number
      trimMaxLines?: number
      dedupMinBytes?: number
      stripSignatures?: boolean
    }
  }
}

/**
 * Decision returned by a PreToolUse policy. `allow` lets the tool run; `deny`
 * blocks it with `reason` surfaced to the agent; `ask` defers to the user
 * (not currently implemented at the UI surface — treat as allow).
 */
export type ToolPolicyDecision =
  | { decision: 'allow' }
  | { decision: 'deny'; reason: string }
  | { decision: 'ask'; reason?: string }

/** Inputs to a PreToolUse policy check. */
export interface ToolPolicyContext {
  sessionKey: string
  toolName: string
  toolInput: unknown
  /** Org id the parent thread is bound to, if any. */
  orgId?: string
}

/** Per-org / per-session tool-policy callback consulted in PreToolUse. */
export type ToolPolicy = (ctx: ToolPolicyContext) => ToolPolicyDecision | Promise<ToolPolicyDecision>

/** One `agents_spawn` run. The parent gets one message when it ends. */
export interface SubagentRun {
  startedAt: number
  /** Last assistant text: the result the parent receives. */
  lastText?: string
  /** Last error the child reported. */
  error?: string
  /** The parent message went out; later events are ignored. */
  done?: boolean
  timer?: ReturnType<typeof setTimeout>
}

/** Live state for a single Claude Code session held by the adapter. */
export interface ClaudeSessionState {
  /** Canonical Sovereign session key (`agent:main:thread:<x>`). */
  sessionKey: string
  /** UUID Sovereign assigns and pins via the SDK's `sessionId` option. */
  backendSessionId: string
  /** cwd captured at session creation. */
  cwd: string
  /** Model alias / id in effect for the next prompt. */
  model: string | null
  /** Reasoning effort forwarded to the SDK's `options.effort`. */
  effort: ReasoningEffort
  /** Per-session context window override. Values above DEFAULT_CONTEXT_WINDOW enable the 1M beta. */
  contextWindow?: number
  /** Status mirror used to short-circuit duplicate emits. */
  agentStatus: AgentStatus
  /** Optional label persisted to registry. */
  label?: string
  /** Optional parent session key for subagent records. */
  parentSessionKey?: string
  /** Resolved harness profile the subagent runs under ('claude' for the built-in). */
  harness?: string
  /** Set on subagents started by `agents_spawn`: the run the parent awaits. */
  run?: SubagentRun
  /** Per-session context filter instance (Layer 1). Created once per session. */
  contextFilter?: import('./context-filter.js').ContextFilter
  /** Background tasks (shells, monitors, agents) still running at the last Stop. */
  backgroundTaskCount?: number
  /** Last time subagent activity was reported on this (parent) session. */
  lastSubagentBeatAt?: number
  /** Count of SDK compactions (auto or manual) this session. Incremented
   *  by the PostCompact hook. Persisted to sessionStateStore and restored
   *  on rehydrate. */
  compactionCount?: number
  /** Abort controller for the in-flight `query()` (if any). */
  abortController?: AbortController
  /** Input-queue write side for streaming input mode. */
  pushUserMessage?: (text: string, attachments?: Attachment[], opts?: { shouldQuery: false }) => void
  /** Cleanup function that stops the input queue. */
  endInput?: () => void
  /** Promise that resolves when the in-flight query iteration completes. */
  iteratorDone?: Promise<void>
  /** Streaming bookkeeping per-session. */
  streamLastLength: number
  thinkingAccum: string
  /** All text fragments emitted by the agent during the current round.
   * Joined with `\n\n` on handleResult to form the turn's content — the
   * SDK's `msg.result` only carries the FINAL text, so intermediate
   * narration ("About to run ls /tmp") would otherwise be lost from the
   * live chat.turn even though it survives in the JSONL. */
  textAccum: string[]
  /** The MCP tools of a call session. Set, only what the model gives `say` is its reply (streamed,
   *  so spoken) and `textAccum` holds that; its plain text is narration. Unset elsewhere. */
  callTools?: string[]
  /** A call session: the `ask_presence` calls of this turn that have not failed. While there is
   *  one, nothing more is said: the answer arrives as a new message. */
  callAsks?: Set<string>
  /** Aggregate usage carried forward across turns. */
  lastUsage?: ClaudeUsage
  /** Path of the session JSONL on disk (set when known). */
  sessionFile?: string
  /** Handle to the live SDK Query — used to call `setModel`/`interrupt` mid-session. */
  liveQuery?: {
    setModel(model?: string): Promise<void>
    // SDK 0.3.220 widened the return type from `Promise<void>` to
    // `Promise<SDKControlInterruptResponse | undefined>`. We ignore the
    // response payload; `unknown` accepts both shapes without pinning to
    // internal SDK types.
    interrupt(): Promise<unknown>
    /** Mid-session settings merge. Used to switch reasoning effort live; not all
     *  values are reachable this way — `max` only takes effect at session start.
     *  Optional because the SDK build may not expose it. */
    setSettings?(settings: Record<string, unknown>): Promise<void>
    /** Replace the active MCP server registration. Called from the PostCompact
     *  hook to force a fresh `tools/list` against every server so the SDK's
     *  deferred-tool catalog doesn't go stale across compact events. */
    setMcpServers?(servers: Record<string, unknown>): Promise<unknown>
    /** Query per-server MCP connection status. Returns array of
     *  `{name, status}` per configured MCP server. */
    mcpServerStatus?(): Promise<Array<{ name: string; status: string; serverInfo?: unknown }>>
    /** Reconnect a single MCP server by name. */
    reconnectMcpServer?(serverName: string): Promise<void>
  }
}

/** Subset of SDK usage data used for context-budget reporting. */
export interface ClaudeUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  totalCostUsd?: number
}

/** Internal adapter state. */
export interface ClaudeAdapterInternal {
  connectionStatus: BackendConnectionStatus
  sessions: Map<string, ClaudeSessionState>
  /** Subagent → parent session key lookup, derived from SDK SubagentStart. */
  subagentToParent: Map<string, string>
}

/** Result of `sovereign.cron_create`-style operations. */
export interface CronCreateResult {
  id: string
  /** Human-readable description of when it'll fire. */
  schedule: string
}
