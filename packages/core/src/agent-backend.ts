// Agent Backend — Shared Types & Interfaces

// Forward declaration: the agent-backend layer ships a routing implementation
// that resolves a session key to its owning backend. Lower-layer modules
// (scheduler, cron-service) consume this minimal contract so they can route
// sendMessage calls without depending on the agent-backend package.
//
// The full implementation in @sovereign/agent-backend's `RoutingBackend`
// extends this with `default()`, `forKind()`, etc. Lower layers only need
// `forSession`.
export interface BackendRouter {
  forSession(sessionKey: string): import('./agent-backend.js').AgentBackend
}

/** File attachment with metadata — threaded from the UI through the chat
 *  module to the agent backend so content blocks use the correct MIME type
 *  instead of blindly assuming image/png. */
export interface Attachment {
  /** Original filename (e.g. "data.csv"). */
  name: string
  /** MIME type from the browser's File.type (e.g. "text/csv", "image/png").
   *  Falls back to "application/octet-stream" when unknown. */
  mediaType: string
  /** Raw file content. Present for binary types (images, PDFs) that need
   *  inline encoding. Absent for text-based files — the agent reads those
   *  from disk via the `path` field instead. */
  data?: Buffer
  /** Absolute path to the file on disk. The agent backend emits a path
   *  reference for text-based files so the LLM reads the file with its
   *  Read tool rather than receiving the full content inline. */
  path?: string
}

/**
 * Connection status of the agent backend.
 */
export type BackendConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'error'

/**
 * Agent activity status.
 */
export type AgentStatus = 'idle' | 'working' | 'thinking'

/**
 * Identifies which concrete backend implementation owns a session/event.
 * Sovereign supports multiple backends concurrently (one per thread).
 * A stored record may still name the retired `'pi'` kind — readers treat an
 * unknown kind as "route to the default backend" (see the factory's
 * resolveBackend fallback); the kind itself is no longer selectable.
 */
export type AgentBackendKind = 'claude-code' | 'local-llm' | 'harness' | 'acp'

/**
 * Harness adapters whose `HarnessAdapter` declares ACP support
 * (`threadCapable`): they can run a thread on a long-lived ACP session.
 * Devin first. The flag lives on the adapter (`agent-backend/harness/`), the
 * kind mapping here needs the id — keep the two in sync; this is the single
 * place to extend.
 */
const ACP_THREAD_ADAPTERS: readonly string[] = ['devin']

/**
 * The thread-capable backend kind a harness profile's adapter maps to, or
 * null when the adapter cannot run a thread.
 */
export function threadBackendKindFor(profile: { adapter: string } | null | undefined): AgentBackendKind | null {
  if (!profile) return null
  if (profile.adapter === 'claude') return 'claude-code'
  if (profile.adapter === 'local-llm') return 'local-llm'
  if (ACP_THREAD_ADAPTERS.includes(profile.adapter)) return 'acp'
  return null
}

/**
 * The adapter id that serves a thread backend kind — the inverse of
 * `threadBackendKindFor`. 'acp' has no fixed adapter: it maps back through
 * the session's stored profile (`harnessNameForBackendKind` handles that).
 */
export function harnessAdapterForBackendKind(kind: string | null | undefined): string | null {
  if (kind === 'claude-code') return 'claude'
  if (kind === 'local-llm') return 'local-llm'
  return null
}

/**
 * The configured profile name whose adapter serves a backend kind — how a
 * thread's legacy `subagentBackend` (a kind string) reads as a harness
 * profile. Falls back to the conventional default profile names when no
 * profile of that adapter is configured.
 */
export function harnessNameForBackendKind(
  kind: string | null | undefined,
  profiles: Record<string, { adapter: string }>
): string | undefined {
  // 'acp' is served by whichever ACP-capable profile the thread bound to —
  // with no stored name, any ACP-capable profile stands in.
  if (kind === 'acp') {
    return Object.keys(profiles).find((name) => threadBackendKindFor(profiles[name]) === 'acp')
  }
  const adapter = harnessAdapterForBackendKind(kind)
  if (!adapter) return undefined
  return (
    Object.keys(profiles).find((name) => profiles[name]?.adapter === adapter) ??
    (adapter === 'claude' ? 'claude' : adapter === 'local-llm' ? 'local' : undefined)
  )
}

/**
 * A single unit of agent work: tool call, result, thinking block, or system event.
 */
export interface WorkItem {
  type: 'tool_call' | 'tool_result' | 'thinking' | 'system_event'
  toolCallId?: string
  name?: string
  input?: string
  output?: string
  icon?: string
  timestamp: number
}

/**
 * Backend-classified discriminator for system-style turns.
 *
 * Each backend adapter is responsible for tagging system/envelope turns with
 * a `TurnKind` so the UI can render the right card variant without knowing
 * the backend-specific envelope grammar. `variant` is the canonical kind,
 * `label` is what the card header shows, and `firedAt` / `payload` carry
 * structured fields extracted from the envelope (cron schedule time,
 * task-notification fields, sdk-invoke arguments, etc.).
 */
export type TurnKindVariant =
  | 'cron-fired'
  | 'task-notification'
  | 'sdk-invoke'
  | 'compaction'
  | 'agent-error'
  | 'hook-output'
  | 'session-resumed'
  | 'subagent-result'

export interface TurnKind {
  variant: TurnKindVariant
  label: string
  /** Wall-clock time the envelope was issued (cron fire time, notification time). */
  firedAt?: number
  /** Structured fields extracted from the envelope. */
  payload?: Record<string, unknown>
}

/**
 * A complete conversation turn with role, content, timestamp, work items, and thinking blocks.
 */
export interface ParsedTurn {
  role: 'user' | 'assistant' | 'system'
  content: string
  timestamp: number
  workItems: WorkItem[]
  thinkingBlocks: string[]
  pending?: boolean
  /** True when the send request failed (network error, server error) */
  sendFailed?: boolean
  /** True while the agent is actively producing this turn */
  streaming?: boolean
  /**
   * Backend-attached classification for system/envelope turns. When present,
   * the UI renders this turn as an expandable card (header from `label`,
   * timestamp from `firedAt`) instead of a normal user/assistant bubble.
   */
  kind?: TurnKind
  /**
   * How the underlying message arrived — voice, AD4M, webhook, etc. Carries
   * the modality string plus an optional friendly device label; routing
   * identifiers (deviceId, ad4m addresses) stay server-side. Populated on
   * user turns whose queue entry carries an origin, or parsed client-side
   * from a `[modality]` or `[modality:deviceName]` prefix in persisted
   * content (see packages/chat/src/chat.ts pumpQueue).
   */
  origin?: { modality: string; deviceName?: string }
}

/**
 * Events emitted by the AgentBackend. The optional `backendKind` field lets
 * consumers route per-backend; existing consumers that ignore it keep working.
 */
export interface AgentBackendEvents {
  /** Streaming tokens from the agent */
  'chat.stream': { sessionKey: string; text: string; backendKind?: AgentBackendKind }
  /** Agent completed a turn */
  'chat.turn': { sessionKey: string; turn: ParsedTurn; backendKind?: AgentBackendKind }
  /** Agent status changed */
  'chat.status': { sessionKey: string; status: AgentStatus; backendKind?: AgentBackendKind }
  /** Agent is performing work (tool calls, thinking) */
  'chat.work': { sessionKey: string; work: WorkItem; backendKind?: AgentBackendKind }
  /** Context compaction started/completed */
  'chat.compacting': { sessionKey: string; active: boolean; backendKind?: AgentBackendKind }
  /** Error from the agent */
  'chat.error': { sessionKey: string; error: string; retryAfterMs?: number; backendKind?: AgentBackendKind }
  /** Session info (on connect or session switch) */
  'session.info': { sessionKey: string; label?: string; history: ParsedTurn[]; backendKind?: AgentBackendKind }
  /** Backend connection state changed */
  'backend.status': {
    status: BackendConnectionStatus
    reason?: string
    errorType?: string
    backendKind?: AgentBackendKind
  }
  /** A session was recycled: its transcript pruned, to resume on the next message. */
  'session.recycled': {
    sessionKey: string
    preTokens: number
    postTokens: number
    reclaimedBytes: number
    method: 'recycle' | 'auto-recycle'
    backendKind?: AgentBackendKind
  }
  /** A subagent was spawned by a parent session */
  'subagent.spawned': {
    parentKey: string
    childKey: string
    task: string
    label?: string
    backendKind?: AgentBackendKind
  }
  /** A subagent finished its task */
  'subagent.completed': {
    parentKey: string
    childKey: string
    result: string
    label?: string
    /** agents_spawn runs: how long the run took. */
    durationMs?: number
    tokenUsage?: TokenUsage
    backendKind?: AgentBackendKind
    /** Set for agents_spawn runs: the message to deliver into the parent thread. */
    parentMessage?: string
  }
  /** A subagent failed */
  'subagent.failed': {
    parentKey: string
    childKey: string
    error: string
    label?: string
    durationMs?: number
    /** The run was cut off rather than failing: `agents_stop`, or its timeout. */
    ended?: 'stopped' | 'timed-out'
    backendKind?: AgentBackendKind
    /** Set for agents_spawn runs: the message to deliver into the parent thread. */
    parentMessage?: string
  }
}

/**
 * Token accounting for a turn or session.
 */
export interface TokenUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}

/**
 * Classification of a session as exposed by a backend.
 */
export type SessionKind = 'main' | 'thread' | 'cron' | 'subagent' | 'unknown'

/**
 * Lightweight summary of a backend session — used for listing UIs.
 */
export interface SessionSummary {
  /** Canonical session key the backend uses for routing (`agent:main:thread:<x>` etc.) */
  key: string
  /** Backend-specific id (Pi UUID, Claude Code UUID). */
  backendSessionId?: string
  kind: SessionKind
  label?: string
  lastActivity?: number
  agentStatus?: string
  /** For subagent sessions: key of the parent session that spawned this one. */
  parentKey?: string
  task?: string
  /** Working directory of the session (the Forge overlay maps a subagent's cwd → branch → change). */
  cwd?: string
  /** For a running subagent: when its run started (ms). */
  startedAt?: number
}

/**
 * Summary of a subagent session attached to a parent.
 */
export interface SubagentSummary {
  sessionKey: string
  label: string
  status: string
  lastActivity?: number
  task?: string
}

/**
 * Reasoning effort level. Mirrors the Claude Agent SDK `EffortLevel` —
 * `'low' | 'medium' | 'high' | 'xhigh' | 'max'` — and is forwarded to the
 * SDK as `options.effort`. `xhigh` is Opus-4.7 only and falls back to `high`
 * on other models; `max` is "select models only" and falls back where
 * unsupported.
 */
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** New-thread default. A thread keeps whatever level it is set to. */
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'medium'

/**
 * One selectable model in the backend's curated catalog. Lets the UI offer a
 * two-axis picker — model *family* (Opus / Sonnet / Haiku) and *version*
 * (a "Latest" alias, or a pinned release like `4.6`) — instead of a single
 * flat list. `id` is the provider-qualified string passed back to
 * `setSessionModel` (e.g. `anthropic/claude-opus-4-6` or `anthropic/opus`).
 */
export interface ModelCatalogEntry {
  /** Provider-qualified id used for selection + PATCH. */
  id: string
  /** Provider, e.g. `anthropic`. */
  provider: string
  /** Family/group key used to bucket versions, e.g. `opus`. */
  family: string
  /** Human label for the family, e.g. `Opus`. */
  familyLabel: string
  /** Pinned version within the family (e.g. `4.6`), or `null` for the "latest" alias. */
  version: string | null
  /** Display label for the version option, e.g. `Latest` or `4.6`. */
  versionLabel: string
}

/**
 * Per-session metadata — used by the session-info panel and model switching UIs.
 */
export interface SessionMeta {
  sessionKey: string
  model?: string | null
  modelProvider?: string | null
  contextTokens?: number | null
  totalTokens?: number | null
  inputTokens?: number | null
  outputTokens?: number | null
  compactionCount?: number | null
  thinkingLevel?: string | null
  /** Reasoning effort forwarded to the SDK's `options.effort`. */
  reasoningEffort?: ReasoningEffort | null
  task?: string | null
  label?: string | null
  parentKey?: string | null
  /** Backend-specific session UUID (e.g. Claude Code JSONL UUID). */
  backendSessionId?: string | null
  /** Absolute path to the backend session file (e.g. Claude Code JSONL). */
  backendSessionFile?: string | null
  /** Wall-clock ms of the last context recycle (Layer 2). Null when never recycled. */
  lastRecycleAt?: number | null
  /** Which backend kind owns this session. */
  backendKind?: AgentBackendKind | null
}

/**
 * Detailed context-budget report for the system view.
 */
export interface ContextBudget {
  source: 'mock' | 'sovereign'
  generatedAt: number
  provider?: string
  model?: string
  workspaceDir?: string
  bootstrapMaxChars?: number
  systemPrompt?: { chars: number; projectContextChars?: number; nonProjectContextChars?: number }
  injectedWorkspaceFiles?: Array<{ path: string; chars: number }>
  skills?: { promptChars: number; entries: Array<{ name: string; chars: number }> }
  tools?: { listChars: number; schemaChars: number; entries: Array<{ name: string; chars: number }> }
  session?: { contextTokens?: number | null }
  fileContents?: Record<string, string>
  disabledTools?: string[]
  disabledSkills?: string[]
}

/**
 * Backend-specific device-identity info (used by `/api/system/devices`).
 */
export interface DeviceInfo {
  backendKind: AgentBackendKind
  deviceId: string
  connectionStatus: string
}

/**
 * Options for creating a backend session.
 */
export interface CreateSessionOptions {
  /** Logical thread key Sovereign wants to associate with this session. */
  threadKey?: string
  kind?: SessionKind
  /** For subagents: the parent session that owns this child. */
  parentSessionKey?: string
  /** Optional working directory hint for backends that respect it. */
  cwd?: string
  model?: { provider: string; model: string }
  thinkingLevel?: string
  /** Reasoning effort forwarded to the SDK. */
  reasoningEffort?: ReasoningEffort
  /** Context window size in tokens. Values above 200k enable the 1M-context beta. */
  contextWindow?: number
  systemPromptOverride?: string
  /** Harness profile name (`agentBackend.harnesses`) the session runs through —
   *  read by the ACP thread backend; the other backends ignore it. */
  harness?: string
  /** Prior conversation history to seed into the session. Used when migrating
   *  a thread from one backend to another — the new backend receives the old
   *  conversation so the model has context and the UI shows history. */
  seedHistory?: ParsedTurn[]
}

/**
 * Options for spawning a subagent from a parent session.
 */
export interface SpawnSubagentOptions {
  task: string
  label?: string
  /** Working directory for the child (a repo or worktree). */
  cwd?: string
  model?: { provider: string; model: string }
  thinkingLevel?: string
  timeoutMs?: number
  /** Resolved harness profile name ('claude' for the built-in subagent). */
  harness?: string
}

/**
 * Layer 1 context-filter telemetry — mirrors `ContextFilter.stats()` in the
 * claude-code adapter. Present only for backends that run a real-time
 * tool-output filter for the session.
 */
export interface ContextFilterStats {
  trimCount: number
  trimBytesReclaimed: number
  dedupCount: number
  dedupBytesReclaimed: number
  signatureStripCount: number
  seenHashes: number
  turnCounter: number
}

/**
 * Snapshot of Sovereign's built-in context management (Layer 1 filter +
 * Layer 2 recycle) for one session. Backends without native context
 * management omit `getContextManagementStatus` entirely.
 */
export interface ContextManagementStatus {
  /** Layer 1 filter telemetry, or null when this session runs no filter. */
  filter: ContextFilterStats | null
  /** Recycles completed since process start (in-memory only — resets on restart). */
  recycleCount: number
  /** Wall-clock ms of the last recycle, or null when the session never recycled. */
  lastRecycleAt: number | null
}

/**
 * Per-MCP-server connection status — used by the health popover.
 */
export interface McpServerStatus {
  name: string
  status: 'connected' | 'disconnected' | 'unknown'
  error?: string
}

/**
 * Abstract interface for agent backend implementations.
 * The server proxies between the client and this interface.
 */
export interface AgentBackend {
  /** Backend identity — for routing, UI, telemetry. Required on all implementations. */
  readonly kind: AgentBackendKind

  /** Connect to the agent backend */
  connect(): Promise<void>
  /** Disconnect from the agent backend */
  disconnect(): Promise<void>
  /** Current connection status */
  status(): BackendConnectionStatus
  /** Send a chat message to a session */
  sendMessage(sessionKey: string, text: string, attachments?: Attachment[]): Promise<void>
  /** Abort in-progress generation for a session */
  abort(sessionKey: string): Promise<void>
  /**
   * Start the session's next prompt in a new backend session (no transcript
   * carried over), after any prompt already queued. The thread history stays.
   * Only backends that can do it implement it (acp).
   */
  resetSession?(sessionKey: string): Promise<void>
  /** Create a new session */
  createSession(label?: string, opts?: CreateSessionOptions): Promise<string>
  /** Get conversation history for a session, optionally paginated.
   *  `before` — cursor: return only turns with timestamp < this value.
   *  `limit` — page size (default: all when no cursor, 50 when cursor set). */
  getHistory(
    sessionKey: string,
    opts?: { before?: number; limit?: number }
  ): Promise<{ turns: ParsedTurn[]; hasMore: boolean; oldestTimestamp?: number }>
  getFullHistory(sessionKey: string): Promise<ParsedTurn[]>
  /** Load pre-compaction archived history, optionally paginated.
   *  `before` — cursor: return only turns with timestamp < this value.
   *  `limit` — page size (default 50). */
  getArchivedHistory?(
    sessionKey: string,
    opts?: { before?: number; limit?: number }
  ): Promise<{ turns: ParsedTurn[]; hasMore: boolean; oldestTimestamp?: number; archiveCount: number }>
  /** Register a callback for backend events */
  on<K extends keyof AgentBackendEvents>(event: K, handler: (data: AgentBackendEvents[K]) => void): void
  /** Unregister a callback */
  off<K extends keyof AgentBackendEvents>(event: K, handler: (data: AgentBackendEvents[K]) => void): void

  /** List sessions managed by this backend. Replaces direct sessions.json reads. */
  listSessions(filter?: { kind?: SessionKind; parentKey?: string }): Promise<SessionSummary[]>
  /** List subagents (children) of a parent session, or all subagents if no parent. */
  listSubagents(parentKey?: string): Promise<SubagentSummary[]>
  /** Get metadata for a single session (model, tokens, compaction, etc.). */
  getSessionMeta(sessionKey: string): Promise<SessionMeta | null>
  /** Update the model bound to a session. */
  setSessionModel(sessionKey: string, provider: string, model: string): Promise<void>
  /**
   * List models available to this backend. `models` is the flat list of
   * provider-qualified ids (back-compat); `catalog`, when present, carries the
   * structured family/version metadata the UI uses to render a two-axis picker.
   */
  listAvailableModels(): Promise<{
    models: string[]
    defaultModel: string | null
    catalog?: ModelCatalogEntry[]
  }>
  /** Update the reasoning effort bound to a session. Optional — backends that don't expose effort no-op. */
  setSessionEffort?(sessionKey: string, effort: ReasoningEffort): Promise<void>
  /** Update the context window size for a session. Takes effect on next session start. */
  setSessionContextWindow?(sessionKey: string, contextWindow: number | undefined): Promise<void>
  /** List reasoning-effort levels available to this backend. */
  listAvailableEfforts?(): Promise<{ efforts: ReasoningEffort[]; defaultEffort: ReasoningEffort }>
  /** Get the context-budget report for a session. */
  getContextBudget(sessionKey: string): Promise<ContextBudget | null>

  /**
   * OPTIONAL — recycle a session: interrupt the live query, prune the JSONL
   * transcript, resume with a smaller context. Returns a summary of reclaimed
   * tokens/bytes, or null if the session has no live query or recycle failed.
   */
  recycleSession?(
    sessionKey: string,
    opts?: { force?: boolean }
  ): Promise<{
    preTokens: number
    postTokens: number
    reclaimedTokens: number
    reclaimedBytes: number
    method: 'cozempic' | 'native'
  } | null>

  /**
   * OPTIONAL — snapshot of Sovereign's built-in context management (Layer 1
   * filter telemetry + Layer 2 recycle count) for a session. Returns null
   * when the backend tracks no live state for the given session key.
   */
  getContextManagementStatus?(sessionKey: string): Promise<ContextManagementStatus | null>

  /**
   * OPTIONAL — query MCP server connection status for a session. Returns
   * per-server name+status so the UI can show which MCP servers are live.
   * Backends that don't run MCP servers omit this entirely.
   */
  getMcpStatus?(sessionKey: string): Promise<McpServerStatus[]>

  /**
   * OPTIONAL — attempt to reconnect MCP servers for a session. Returns
   * the list of servers that were reconnected. Must be user-triggered
   * and non-blocking — never auto-teardown on init.
   */
  reconnectMcp?(sessionKey: string): Promise<{ reconnected: string[]; failed: string[] }>

  /** OPTIONAL — backends that natively support subagents implement this. */
  spawnSubagent?(parentSessionKey: string, opts: SpawnSubagentOptions): Promise<string>
  /** OPTIONAL — end a running spawned subagent. */
  stopSubagent?(childKey: string): Promise<void>
  /** OPTIONAL — backends with a device identity. */
  getDeviceInfo?(): DeviceInfo | null

  /**
   * Resolve a logical session key to the path of the backend's JSONL file (if any).
   * Returns `null` for backends that don't keep a JSONL on disk.
   * Used for fast history reads and live-poll views.
   */
  getSessionFilePath?(sessionKey: string): string | null

  /**
   * OPTIONAL — returns the last-activity wall time (ms) for every session
   * the backend knows about, regardless of whether it's currently running.
   *
   * Must be cheap: backends should derive timestamps from file mtimes or
   * registry/index lookups — NEVER load conversation contents. This feeds
   * the ThreadDrawer "5m ago" labels and the threads-list sort order;
   * calling it on every render must remain O(sessions) and IO-bounded by a
   * stat per session at worst.
   *
   * Map keys are *both* canonical session keys and the equivalent thread
   * key (so callers don't have to know the encoding) — e.g. an entry for
   * `agent:main:thread:foo` will also appear under `foo`, and
   * `agent:main:main` will also appear under `main`. Backends that don't
   * know about a session simply omit it.
   */
  getActivityMap?(): Promise<Map<string, number>>
  /**
   * Set on a backend that owns only the sessions it starts itself (the
   * agents_spawn harness runs): routing sends a key here when this answers
   * true, before the registry and the default backend.
   */
  ownsSession?(sessionKey: string): boolean
}

/**
 * A message forwarded from one thread to another.
 */
export interface ForwardedMessage {
  /** Original message content (markdown) */
  originalContent: string
  /** Who sent the original message */
  originalRole: 'user' | 'assistant' | 'system'
  /** Unix timestamp of the original message */
  originalTimestamp: number
  /** Thread key where the message originated */
  sourceThread: string
  /** Human-readable source thread label */
  sourceThreadLabel: string
  /** Optional commentary added by the user when forwarding */
  commentary?: string
  /** File attachments from the original message */
  attachments?: string[]
}
