// Claude Code AgentBackend — uses @anthropic-ai/claude-agent-sdk in-process
// to host a per-thread session per Sovereign thread. Subagents, hooks, MCP
// tools, compaction events, and history all flow through the SDK; the
// adapter translates them to Sovereign's event bus.
//
// Design intent: Sovereign owns the context surface end-to-end.
//
// - `settingSources: ['user', 'local']` — loads user-level (~/.claude/
//   settings.json: plugins, MCP servers, user hooks) and local-level
//   (.claude/settings.local.json) but DROPS the project-level source.
//   The project source is the only legitimate source of CLAUDE.md walk-up
//   per the SDK, but it also pulled in `<cwd>/.claude/settings.json` —
//   which cozempic's installer mirrors from the user file, producing
//   duplicate hook matchers (one per source) and double-firing every
//   shell command per event. Dropping `'project'` eliminates that
//   duplication at its source.
// - Global `~/.claude/CLAUDE.md` is loaded explicitly by Sovereign and
//   prepended to the membrane append below, so Hex's compiled personality
//   still reaches every session even with the project source disabled.
// - Sovereign-specific overrides retained: state-tracking hooks,
//   `sovereign` MCP server, scheduling-tool redirect, bypass-permissions
//   for trusted local execution.

import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk'
import type {
  Options as SdkOptions,
  Query as SdkQuery,
  SDKUserMessage,
  HookEvent,
  HookInput,
  HookCallbackMatcher,
  McpSdkServerConfigWithInstance,
  SdkBeta
} from '@anthropic-ai/claude-agent-sdk'

import type {
  AgentBackend,
  AgentBackendKind,
  Attachment,
  BackendConnectionStatus,
  ContextBudget,
  ContextManagementStatus,
  ModelCatalogEntry,
  ParsedTurn,
  ReasoningEffort,
  SessionKind,
  SessionMeta,
  SessionSummary,
  SpawnSubagentOptions,
  SubagentSummary,
  WorkItem
} from '@sovereign/core'
import { DEFAULT_REASONING_EFFORT, REASONING_EFFORTS } from '@sovereign/core'

import { createBackendEmitter, createWriteThroughStore } from '@sovereign/primitives'
import type { WriteThroughStore } from '@sovereign/primitives'
import {
  parseClaudeCodeTurns,
  normalizeClaudeCodeEntry,
  readAllClaudeCodeMessages,
  readRecentClaudeCodeMessages,
  latestUsageFromFile,
  findSessionFile
} from './history.js'
import { dispatchSdkMessage } from './events.js'
import { defaultAgentDir, projectsDirForCwd, sessionJsonlPath } from './path-encoding.js'
import { withEditRoot } from './config.js'
import {
  PROVIDER,
  DEFAULT_CONTEXT_WINDOW,
  MODEL_CATALOG,
  bareModelName,
  familyForModel,
  nativeContextWindow
} from './model-catalog.js'
import {
  buildSubagentSystemPrompt,
  MAX_SUBAGENTS_PER_PARENT,
  subagentMcpServers,
  SUBAGENT_BUILTIN_TOOLS,
  SUBAGENT_AUTO_COMPACT_WINDOW,
  THREAD_AUTO_COMPACT_WINDOW,
  SUBAGENT_TIMEOUT_MS
} from './subagent-runner.js'
import { formatSubagentResult, subagentEndedError } from '@sovereign/core'
import { ensureAd4mSkill, findUnreachableAgentModels } from './personality.js'
import type { ClaudeAdapterInternal, ClaudeCodeConfig, ClaudeSessionState, SubagentRun, ToolPolicy } from './types.js'
import { createContextFilter } from './context-filter.js'
import { createThreadSurface } from './thread-surface.js'
import type { ContextFilter, ContextFilterConfig } from './context-filter.js'
import type { DeviceInfo } from '@sovereign/core'
import type { ActiveSessions } from '../active-sessions.js'
import { archiveRawToolOutput, listSessionArchives, pageArchivedTurns } from '../history-archive.js'
import { readHistoryLog, historyLogExists, mergeIntoHistoryLog } from '../history-log.js'
import { attachmentToContentBlock } from './attachment.js'
import { publishDenial, publishReason } from '../publish-guard.js'

const KIND: AgentBackendKind = 'claude-code'

const DEFAULT_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'LS']
const DEFAULT_MODEL_FALLBACK = 'claude-opus-5-5'

/**
 * Fetch model list from a LiteLLM proxy's `/v1/models` endpoint and convert
 * to `ModelCatalogEntry[]`. Returns an empty array on any fetch/parse error
 * so callers can fall back to the static catalog gracefully. LiteLLM returns
 * OpenAI-compat format: `{ data: [{ id, ... }, ...] }`.
 */
async function fetchLiteLlmModels(proxyUrl: string): Promise<ModelCatalogEntry[]> {
  try {
    const url = proxyUrl.replace(/\/$/, '') + '/v1/models'
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) return []
    const json = (await res.json()) as { data?: Array<{ id: string; display_name?: string }> }
    const items = Array.isArray(json?.data) ? json.data : []
    return items
      .filter((m) => m?.id && typeof m.id === 'string')
      .map((m) => {
        const id = m.id as string
        // Attempt family resolution; returns null for non-Claude ids.
        const family = familyForModel(id) ?? 'external'
        return {
          id: `${PROVIDER}/${id}`,
          provider: PROVIDER,
          family,
          familyLabel: m.display_name ?? id,
          version: null,
          versionLabel: m.display_name ?? id
        } satisfies ModelCatalogEntry
      })
  } catch {
    return []
  }
}

/**
 * Read the user's global Claude Code personality file
 * (`~/.claude/CLAUDE.md`). Sovereign's personality compiler writes here.
 * Threads get it here, once, at the front of the system prompt (it caches
 * well); `CLAUDE_CODE_DISABLE_CLAUDE_MDS` stops the SDK loading it a second
 * time as an attachment. Returns empty string when the file is missing or
 * unreadable; the thread then runs with the membrane context alone.
 */
function readGlobalPersonality(agentDir: string): string {
  try {
    return fs.readFileSync(path.join(agentDir, 'CLAUDE.md'), 'utf8')
  } catch {
    return ''
  }
}

const SUBAGENT_SESSION_PREFIX = 'agent:main:subagent:'
const THREAD_SESSION_PREFIX = 'agent:main:thread:'

/**
 * Coerce any session/thread reference to its bare id. Bare-UUID scheme:
 * threads are keyed by Thread.id (UUID), subagents by the SDK
 * backendSessionId. Legacy `agent:main:thread:<x>` / `agent:main:subagent:<x>`
 * / `agent:main:main` compound forms are stripped so lingering legacy callers
 * — and pre-migration on-disk data read before the one-shot migration runs —
 * still resolve.
 */
function bareId(value: string): string {
  if (!value) return value
  if (value.startsWith(THREAD_SESSION_PREFIX)) return value.slice(THREAD_SESSION_PREFIX.length)
  if (value.startsWith(SUBAGENT_SESSION_PREFIX)) return value.slice(SUBAGENT_SESSION_PREFIX.length)
  if (value === 'agent:main:main') return 'main'
  return value
}

// SDK built-in scheduling tools. These depend on `claude daemon` which we
// deliberately do not run — their schedules would never fire and would
// bypass Sovereign's message queue (no audit trail, no UI visibility).
// PreToolUse denies them with a redirect to the Sovereign equivalent.
// See plans/claude-code-wakeup-bridge-spec.md (revision 3).
const WAKEUP_TOOLS = new Set(['ScheduleWakeup', 'CronCreate', 'CronList', 'CronDelete'])
// MCP-exposed tool names (the SDK prefixes user-registered MCP tools with
// `mcp__<server-name>__`; see mcp-server.ts where the server is named
// 'sovereign'). Spell the FULL exposed name in the redirect so the agent
// doesn't have to guess the namespace convention.
const WAKEUP_REDIRECT: Record<string, string> = {
  ScheduleWakeup: 'mcp__sovereign__cron_create with schedule={kind:"oneshot", at:"<future ISO>"}',
  CronCreate: 'mcp__sovereign__cron_create',
  CronList: 'mcp__sovereign__cron_list',
  CronDelete: 'mcp__sovereign__cron_delete'
}

// In bypass and auto permission modes the CLI adds a "bash-first" reminder
// that tells the model to edit files with sed, heredocs or short scripts
// instead of Edit/Write. Those edits fail silently and skip the diff review,
// so turn the steer off. The variable is an internal CLI flag (read from the
// bundled CLI of @anthropic-ai/claude-agent-sdk 0.3.332);
// bash-first-steer.test.ts runs the real CLI and fails if an upgrade renames it.
export const BASH_FIRST_OFF_ENV = { CLAUDE_CODE_THRIFTY_SONIC: '0' }

export interface ClaudeCodeBackend extends AgentBackend {
  /** Synchronously flush all file-backed state. Called on shutdown (R5). */
  flushState(): void
}

export interface ClaudeCodeBackendDeps {
  /** Sovereign-native MCP server registered into every session. Optional for tests. */
  sovereignMcpServer?: McpSdkServerConfigWithInstance
  /** This server's own origin (`serverOrigin`), read per session: its MCP
   *  endpoints are the sessions' `sovereign` server. Unset: they have none. */
  sovereignOrigin?: () => string
  /** The restrictions of a session whose thread has a tool profile (a call):
   *  no built-in tools, no skills, only the call tools of the `sovereign`
   *  server, and its own system prompt. */
  callSession?: (sessionKey: string) => import('../call-session.js').CallSession | undefined
  /** Whether `key` is a thread the UI shows. When set, a session with no
   *  parent runs only under a thread key: nothing can start or resume a
   *  session no one can see. Unset (tests): no check. */
  isThread?: (key: string) => boolean
  /** Registry callbacks used to persist + look up sessions/subagents. Optional for tests. */
  registry?: {
    upsertSession(record: {
      sessionKey: string
      backendSessionId: string
      threadKey: string
      backendSessionFile?: string
      label?: string
      parentSessionKey?: string
      orgId?: string
      cwd?: string
      model?: string
      effort?: ReasoningEffort
      contextWindow?: number
    }): void
    /**
     * Look up a previously-persisted session by canonical key. Used on lazy
     * resume so a sendMessage to an unknown in-memory key picks up the
     * backendSessionId from disk instead of generating a fresh UUID.
     */
    lookupSession?(sessionKey: string): {
      backendSessionId: string
      backendSessionFile?: string
      label?: string
      parentSessionKey?: string
      orgId?: string
      cwd?: string
      model?: string
      effort?: ReasoningEffort
      contextWindow?: number
    } | null
  }
  /**
   * Per-session/per-org PreToolUse policy. Defaults to permit-all when omitted.
   * Returning `{ decision: 'deny', reason }` blocks the tool call and surfaces
   * `reason` to the agent as the tool_result.
   */
  toolPolicy?: ToolPolicy
  /**
   * Canonical liveness index across backends. The adapter writes to it on
   * every status transition + subagent hook so a restart can resume (R3).
   * Optional for tests.
   */
  activeSessions?: ActiveSessions
  /**
   * Per-session system-prompt append. Called once when a session loop
   * starts; the returned text follows the global `~/.claude/CLAUDE.md` in
   * the thread's system prompt. Sovereign uses this to inject
   * membrane-scoped context — see `@sovereign/membranes`. Returning
   * `undefined` adds nothing. Safe to omit.
   */
  resolveAppendSystemPrompt?: (sessionKey: string) => string | undefined
  /** Override sdkQuery for tests; defaults to the SDK's query(). */
  sdkQuery?: typeof sdkQuery
  /**
   * Pending-question registry for Claude Code's built-in `AskUserQuestion`
   * tool. When present, the PreToolUse hook holds AskUserQuestion calls open
   * until the user submits answers through Sovereign's UI, then returns the
   * answers as the tool_result. When absent, calls fall through to the SDK's
   * default (which auto-errors with "Answer questions?").
   */
  askUserQuestionStore?: import('./ask-user-question-store.js').AskUserQuestionStore
  /** Shared metrics accumulator. Optional — when absent, no metrics emitted. */
  metrics?: import('../metrics.js').MetricsAccumulator
}

/** Persisted slice of `ClaudeSessionState` — everything serialisable. Live OS
 * handles (`liveQuery`, `abortController`, `pushUserMessage`, `endInput`,
 * `iteratorDone`) are re-created by `startSessionLoop` on demand and are
 * never written to disk. Per R2. */
interface PersistedClaudeSessionState {
  backendSessionId: string
  cwd: string
  model: string | null
  effort?: ReasoningEffort
  contextWindow?: number
  agentStatus: ClaudeSessionState['agentStatus']
  label?: string
  parentSessionKey?: string
  harness?: string
  /** agents_spawn run: start time, and whether the parent got its message. */
  run?: { startedAt: number; done?: boolean }
  streamLastLength: number
  thinkingAccum: string
  textAccum: string[]
  lastUsage?: ClaudeSessionState['lastUsage']
  sessionFile?: string
  compactionCount?: number
}

const SESSION_STATE_SCHEMA_VERSION = 1

export function createClaudeCodeBackend(
  configOrGetter: ClaudeCodeConfig | (() => ClaudeCodeConfig),
  deps: ClaudeCodeBackendDeps = {}
): ClaudeCodeBackend {
  const getConfig = typeof configOrGetter === 'function' ? configOrGetter : () => configOrGetter
  const emitter = createBackendEmitter(KIND)
  const internal: ClaudeAdapterInternal = {
    connectionStatus: 'disconnected',
    sessions: new Map(),
    subagentToParent: new Map()
  }

  // Reverse index from the SDK's session_id (backendSessionId) to our session
  // state. Every SDK hook input carries `session_id` — using this map to
  // resolve the owning session is race-free, unlike the legacy `activeSessionKey`
  // global which gets overwritten by every concurrent iterator iteration. Two
  // sessions running concurrently (e.g. cron-driven thread fires while you're
  // chatting in another) would otherwise see hook emissions cross-attributed.
  const sessionsByBackendId = new Map<string, ClaudeSessionState>()
  function indexSession(state: ClaudeSessionState): void {
    sessionsByBackendId.set(state.backendSessionId, state)
  }

  const home = process.env.HOME ?? ''

  // Read dataDir once at construction — it derives state-store paths that
  // cannot safely change mid-flight.
  const initConfig = getConfig()
  const dataDir = initConfig.dataDir

  /** Build the MCP server map from the latest config + deps.  Called per
   *  session creation so a refreshed AD4M token takes effect immediately.
   *  Subagents get a fixed set (see `selectSubagentMcpServers`), a call
   *  session this server's `sovereign` endpoint alone.
   *  When `sessionKey` is provided, it is embedded in the MCP URL as a query
   *  parameter so the Sovereign HTTP endpoint can attribute tool calls to the
   *  correct thread — eliminating the race-prone global activeSessionKey. */
  function resolveMcpServers(
    opts: { isSubagent?: boolean; sessionKey?: string; cwd?: string } = {}
  ): Record<string, any> {
    const { isSubagent = false, sessionKey, cwd } = opts
    const cfg = getConfig()
    const origin = deps.sovereignOrigin?.()
    // Subagents get a fixed set (codegraph, semble, code, narrow sovereign).
    // Their settingSources skip ~/.claude.json, so its user-scope servers
    // are merged in there.
    if (isSubagent) {
      const claudeJsonPath = path.join(home, '.claude.json')
      return subagentMcpServers(cfg.mcpServers ?? {}, { cwd, claudeJsonPath, origin })
    }
    const isCall = !!sessionKey && !!deps.callSession?.(sessionKey)
    const servers: Record<string, any> = isCall ? {} : { ...cfg.mcpServers }
    // The symbol editor may also write in the session's own cwd.
    if (cwd && servers.code) servers.code = withEditRoot(servers.code, cwd)
    // Sovereign tools: the /api/mcp endpoint, with ?session= for per-session
    // attribution (and, for a call session, the server's own tool filter).
    // alwaysLoad: true keeps sovereign tools in context at turn 1 (no ToolSearch).
    delete servers.sovereign
    if (origin) {
      const query = sessionKey ? `?session=${encodeURIComponent(sessionKey)}` : ''
      servers.sovereign = { type: 'http' as const, url: `${origin}/api/mcp${query}`, alwaysLoad: true }
    }
    return servers
  }

  function contextWindowFor(model: string | null | undefined): number {
    if (!model) return DEFAULT_CONTEXT_WINDOW
    const bare = bareModelName(model)
    const family = familyForModel(bare)
    const windows = getConfig().modelContextWindows ?? {}
    const configured = windows[bare] ?? (family ? windows[family] : undefined) ?? windows[model]
    if (configured) return configured
    return family ? nativeContextWindow(bare) : DEFAULT_CONTEXT_WINDOW
  }
  const query = deps.sdkQuery ?? sdkQuery
  const threadSurface = createThreadSurface()

  // Agent definitions that name a model a Claude session cannot reach fail
  // with HTTP 404 on every call — say so at startup. The check never throws.
  const initAgentDir = initConfig.agentDir ?? defaultAgentDir(home)
  for (const a of findUnreachableAgentModels(initAgentDir)) {
    console.warn(
      `[claude-code] agent "${a.name}" (${a.file}) names model "${a.model}": Claude sessions send subagent calls to Anthropic, so every call to it fails with HTTP 404. Use a Claude model or "inherit".`
    )
  }

  // Best-effort, never fatal. No `.claude/CLAUDE.md` is seeded in a cwd: one
  // there makes Claude Code skip every AGENTS.md below it.
  try {
    const initCwd = initConfig.cwd ?? process.cwd()
    fs.mkdirSync(initCwd, { recursive: true })
    const initMcp = resolveMcpServers()
    if (initMcp['ad4m'] && initConfig.configDir) ensureAd4mSkill(initConfig.configDir, initAgentDir)
  } catch {
    /* user may have a read-only cwd in tests */
  }

  // ── Persistence (R2, R3) ──────────────────────────────────────────────
  // Per-session state under <dataDir>/agent-backend/claude-code-state/<sessionKey>.json
  // and the global active-session-pointer.json. Both rehydrated on adapter
  // construction so a restart resumes the last known state.
  const sessionStateStore: WriteThroughStore<PersistedClaudeSessionState> = createWriteThroughStore({
    dirPath: path.join(dataDir, 'agent-backend', 'claude-code-state'),
    version: SESSION_STATE_SCHEMA_VERSION,
    debounceMs: 250,
    label: 'claude-code-state'
  })
  // NOTE: The former `activeSessionKey` global and its persistence file
  // (`active-session-pointer.json`) have been removed. MCP tool calls now
  // receive session attribution via the ?session= query parameter on the
  // HTTP MCP endpoint — each MCP instance gets a fixed `currentSessionKey`
  // at creation time, eliminating the race where concurrent sessions
  // stomped on each other's global pointer.

  function persistState(state: ClaudeSessionState): void {
    sessionStateStore.set(state.sessionKey, {
      backendSessionId: state.backendSessionId,
      cwd: state.cwd,
      model: state.model,
      effort: state.effort,
      contextWindow: state.contextWindow,
      agentStatus: state.agentStatus,
      label: state.label,
      parentSessionKey: state.parentSessionKey,
      harness: state.harness,
      run: state.run && { startedAt: state.run.startedAt, done: state.run.done },
      streamLastLength: state.streamLastLength,
      thinkingAccum: state.thinkingAccum,
      textAccum: state.textAccum,
      lastUsage: state.lastUsage,
      sessionFile: state.sessionFile,
      compactionCount: state.compactionCount
    })
  }

  /** A session's Layer 1 context filter, unless the config turns filtering off. */
  function newContextFilter(): ContextFilter | undefined {
    const filterCfg = getConfig().contextManagement?.filter
    return filterCfg?.enabled !== false
      ? createContextFilter(filterCfg as Partial<ContextFilterConfig> | undefined)
      : undefined
  }

  function rehydrate(): void {
    for (const { key, value } of sessionStateStore.entries()) {
      const state: ClaudeSessionState = {
        sessionKey: key,
        backendSessionId: value.backendSessionId,
        cwd: value.cwd,
        model: value.model,
        effort: value.effort ?? DEFAULT_REASONING_EFFORT,
        contextWindow: value.contextWindow,
        // Reset any non-idle status on restart — nothing is actually running.
        // The resume orchestrator re-activates sessions that need to continue.
        agentStatus: 'idle',
        label: value.label,
        parentSessionKey: value.parentSessionKey,
        harness: value.harness,
        compactionCount: value.compactionCount ?? 0,
        // In memory only: a restored session gets a fresh one, as a new session does.
        contextFilter: newContextFilter(),
        streamLastLength: value.streamLastLength,
        thinkingAccum: value.thinkingAccum,
        textAccum: value.textAccum,
        lastUsage: value.lastUsage,
        sessionFile: value.sessionFile
      }
      internal.sessions.set(key, state)
      indexSession(state)
      if (value.run) state.run = { ...value.run }
      if (value.parentSessionKey) {
        internal.subagentToParent.set(value.backendSessionId, value.parentSessionKey)
        // An agents_spawn run cut off by the restart: tell the parent once
        // listeners are attached (they register after construction).
        if (state.run && !state.run.done) {
          const s = state
          setImmediate(() => finishRun(s, 'Sovereign restarted while it ran; the task did not finish'))
        } else if (value.agentStatus === 'working' || value.agentStatus === 'thinking') {
          // Other subagents that were working before the restart are abandoned —
          // they can't resume across a process boundary. Emit a system turn so
          // the parent thread's transcript shows what happened.
          console.warn(`[claude-code] subagent ${key} was ${value.agentStatus} at shutdown — marking abandoned`)
          emitter.emit('chat.turn', {
            sessionKey: value.parentSessionKey,
            turn: {
              role: 'system' as const,
              content: `⚠️ Subagent abandoned (${value.label ?? key}) — was ${value.agentStatus} when Sovereign restarted. The task did not complete.`,
              timestamp: Date.now(),
              workItems: [],
              thinkingBlocks: []
            }
          })
        }
      }
    }
  }
  rehydrate()
  // Sessions on disk that belong to no thread and no parent: inert now (every
  // start goes through assertVisible), named once so they can be cleared.
  if (deps.isThread) {
    const hidden = [...internal.sessions.values()].filter(
      (s) => !s.parentSessionKey && !deps.isThread!(bareId(s.sessionKey))
    )
    if (hidden.length)
      console.warn(
        `[claude-code] ${hidden.length} stored sessions belong to no thread and will not run: ${hidden.map((s) => s.sessionKey).join(', ')}`
      )
  }

  // Active-sessions index — written through on every status transition + subagent hook (R8).
  const activeSessions = deps.activeSessions

  /** Mark a session as active in the liveness index. Idempotent. */
  function markActive(state: ClaudeSessionState, reason: string): void {
    // An agents_spawn child never resumes after a restart: the parent gets a
    // failure instead (rehydrate), so the resume orchestrator must not see it.
    if (!activeSessions || state.run) return
    const reg = deps.registry?.lookupSession?.(state.sessionKey) ?? null
    const threadKey = reg && 'threadKey' in (reg as object) ? (reg as { threadKey?: string }).threadKey : undefined
    // Bare-UUID scheme: the sessionKey already IS the thread id. Prefer the
    // registry's threadKey when present, else fall back to the (bare) key.
    const inferredThreadKey = threadKey ?? bareId(state.sessionKey)
    const status: 'working' | 'thinking' = state.agentStatus === 'thinking' ? 'thinking' : 'working'
    let lastJsonlSize: number | undefined
    if (state.sessionFile) {
      try {
        lastJsonlSize = fs.statSync(state.sessionFile).size
      } catch {
        /* file not yet created */
      }
    }
    activeSessions.upsert({
      sessionKey: state.sessionKey,
      threadKey: inferredThreadKey,
      backendKind: KIND,
      backendSessionId: state.backendSessionId,
      backendSessionFile: state.sessionFile,
      cwd: state.cwd,
      orgId: reg?.orgId,
      agentStatus: status,
      lastTransitionAt: Date.now(),
      lastTransitionReason: reason,
      lastJsonlSize
    })
  }

  /** Drop a session from the liveness index. Idempotent. */
  function markIdle(state: ClaudeSessionState): void {
    activeSessions?.remove(state.sessionKey)
  }

  // Internal subscription: every emission that changes durable state is
  // mirrored to disk so a restart resumes from the last transition (R1–R3).
  emitter.on('chat.status', (data) => {
    const state = internal.sessions.get(data.sessionKey)
    if (!state) return
    if (data.status === 'idle') markIdle(state)
    else markActive(state, `status:${data.status}`)
    persistState(state)
  })
  emitter.on('chat.work', (data) => {
    const state = internal.sessions.get(data.sessionKey)
    if (!state) return
    persistState(state)
    if (!activeSessions) return
    let lastJsonlSize: number | undefined
    if (state.sessionFile) {
      try {
        lastJsonlSize = fs.statSync(state.sessionFile).size
      } catch {
        /* missing */
      }
    }
    activeSessions.bumpActivity(state.sessionKey, {
      lastJsonlSize,
      lastAssistantMessageAt: Date.now()
    })
  })
  emitter.on('chat.turn', (data) => {
    const state = internal.sessions.get(data.sessionKey)
    if (!state) return
    if (state.run && !state.run.done && data.turn.role === 'assistant' && data.turn.content?.trim()) {
      state.run.lastText = data.turn.content
    }
    persistState(state)
  })
  // agents_spawn runs end on their turn's result (see startSessionLoop); the
  // Stop hook marks the session idle before that result arrives.
  emitter.on('chat.error', (data) => {
    const run = internal.sessions.get(data.sessionKey)?.run
    if (run && !run.done) run.error = data.error
  })

  /** End an agents_spawn run once: one parent message, result or failure. */
  function finishRun(state: ClaudeSessionState, failure?: string, ended?: 'stopped' | 'timed-out'): void {
    const run = state.run
    const parentKey = state.parentSessionKey
    if (!run || run.done || !parentKey) return
    run.done = true
    if (run.timer) clearTimeout(run.timer)
    run.timer = undefined
    persistState(state)
    // The child's CLI process has nothing left to do. A cut-off run (stop,
    // timeout) kills it outright: an in-band interrupt can wait forever on a
    // wedged process. A finished one exits once its input closes.
    if (failure) state.abortController?.abort()
    setImmediate(() => state.endInput?.())
    const childKey = state.sessionKey
    // An error result fails the run even after some text; the text goes along.
    const error = failure ?? run.error ?? (run.lastText ? undefined : 'ended without a result')
    const durationMs = Date.now() - run.startedAt
    const parentMessage = formatSubagentResult({
      label: state.label ?? childKey,
      sessionKey: childKey,
      durationMs,
      result: run.lastText,
      error
    })
    const about = { parentKey, childKey, durationMs, ...(state.label ? { label: state.label } : {}) }
    if (error) emitter.emit('subagent.failed', { ...about, error, parentMessage, ...(ended ? { ended } : {}) })
    else emitter.emit('subagent.completed', { ...about, result: run.lastText ?? '', parentMessage })
  }
  emitter.on('subagent.spawned', (data) => {
    if (!data.parentKey) return
    const backendId = bareId(data.childKey)
    activeSessions?.addSubagent(data.parentKey, {
      agentId: backendId,
      label: data.label,
      startedAt: Date.now()
    })
  })
  for (const event of ['subagent.completed', 'subagent.failed'] as const) {
    emitter.on(event, (data) => {
      if (data.parentKey) activeSessions?.removeSubagent(data.parentKey, bareId(data.childKey))
    })
  }

  function setStatus(status: BackendConnectionStatus, reason?: string) {
    internal.connectionStatus = status
    emitter.emit('backend.status', { status, reason })
  }

  // Bare-UUID identity scheme: a session's canonical key IS its bare id.
  // Thread sessions are keyed by the Thread.id (UUID); subagents by their
  // SDK-assigned backendSessionId; an unbound session falls back to its own
  // backend id.
  function canonicalSessionKey(opts: { kind?: SessionKind; threadKey?: string; backendSessionId: string }): string {
    if (opts.kind === 'subagent') return opts.backendSessionId
    if (opts.threadKey) return bareId(opts.threadKey)
    return opts.backendSessionId
  }

  function ensureSessionState(opts: {
    sessionKey: string
    backendSessionId: string
    cwd?: string
    model?: string
    effort?: ReasoningEffort
    contextWindow?: number
    label?: string
    parentSessionKey?: string
    harness?: string
  }): ClaudeSessionState {
    let state = internal.sessions.get(opts.sessionKey)
    if (state) return state
    const cfg = getConfig()
    const cfgAgentDir = cfg.agentDir ?? defaultAgentDir(home)
    const cfgCwd = cfg.cwd ?? process.cwd()
    const sessionFile = sessionJsonlPath(cfgAgentDir, opts.cwd ?? cfgCwd, opts.backendSessionId)
    const contextFilter = newContextFilter()

    state = {
      sessionKey: opts.sessionKey,
      backendSessionId: opts.backendSessionId,
      cwd: opts.cwd ?? cfgCwd,
      model: opts.model ?? cfg.defaultModel ?? DEFAULT_MODEL_FALLBACK,
      effort: opts.effort ?? DEFAULT_REASONING_EFFORT,
      contextWindow: opts.contextWindow,
      agentStatus: 'idle',
      label: opts.label,
      parentSessionKey: opts.parentSessionKey,
      harness: opts.harness,
      contextFilter,
      streamLastLength: 0,
      thinkingAccum: '',
      textAccum: [],
      sessionFile
    }
    internal.sessions.set(opts.sessionKey, state)
    indexSession(state)
    return state
  }

  function persistRegistry(state: ClaudeSessionState, threadKey: string, orgId?: string) {
    deps.registry?.upsertSession({
      sessionKey: state.sessionKey,
      backendSessionId: state.backendSessionId,
      threadKey,
      backendSessionFile: state.sessionFile,
      label: state.label,
      parentSessionKey: state.parentSessionKey,
      orgId,
      cwd: state.cwd,
      model: state.model ?? undefined,
      effort: state.effort,
      contextWindow: state.contextWindow
    })
  }

  function lookupSessionOrgId(sessionKey: string): string | undefined {
    const existing = deps.registry?.lookupSession?.(sessionKey)
    return existing?.orgId
  }

  /** Resolve the session that owns a hook firing. Every `HookInput` carries
   * `session_id` (the SDK's backend UUID) — using this map is race-free,
   * unlike reading the legacy `activeSessionKey` global which gets stomped
   * by every concurrent iterator iteration. */
  function stateForHook(input: HookInput): ClaudeSessionState | undefined {
    const sid = (input as { session_id?: string }).session_id
    if (!sid) return undefined
    return sessionsByBackendId.get(sid)
  }

  function buildHooks(): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
    const onSessionStart = async (input: HookInput) => {
      if (input.hook_event_name !== 'SessionStart') return { continue: true }
      // Don't emit idle on compact/resume — the model may still have an active
      // turn. Only emit idle on genuine session starts (startup, clear, fork).
      const source = (input as Record<string, unknown>).source as string | undefined
      if (source === 'compact' || source === 'resume') return { continue: true }
      const state = stateForHook(input)
      if (state) emitter.emit('chat.status', { sessionKey: state.sessionKey, status: 'idle' })
      return { continue: true }
    }
    const onUserPromptSubmit = async (_input: HookInput) => {
      // Acknowledge — no-op. Logged elsewhere via chat.message.sent on the bus.
      return { continue: true }
    }
    // Track tool start times for duration measurement — keyed by tool_use_id.
    const toolStartTimes = new Map<string, number>()

    const onPreToolUse = async (input: HookInput) => {
      if (input.hook_event_name !== 'PreToolUse') return { continue: true }
      const inp = input as Extract<HookInput, { hook_event_name: 'PreToolUse' }>
      const state = stateForHook(input)

      // A subagent's own messages never reach the parent's stream, so a long
      // foreground Agent call looks silent to the chat layer's stuck-turn
      // watchdog. Re-announce the parent's busy status, at most once a minute.
      if ((inp as { agent_id?: string }).agent_id && state && state.agentStatus !== 'idle') {
        const now = Date.now()
        if (now - (state.lastSubagentBeatAt ?? 0) >= 60_000) {
          state.lastSubagentBeatAt = now
          emitter.emit('chat.status', { sessionKey: state.sessionKey, status: state.agentStatus })
        }
      }

      // Redirect SDK built-in scheduling tools to Sovereign equivalents.
      // Runs before the toolPolicy check so the redirect applies regardless
      // of per-org allowlists and even when no session/policy is bound.
      // cron_create auto-resolves the calling thread — no threadKey needed.
      if (WAKEUP_TOOLS.has(inp.tool_name)) {
        const target = WAKEUP_REDIRECT[inp.tool_name]
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse' as const,
            permissionDecision: 'deny' as const,
            permissionDecisionReason:
              `This Sovereign-managed session does not support ${inp.tool_name}. ` +
              `Use ${target} instead — it schedules through Sovereign's own ` +
              `scheduler which fires the prompt back into this thread via the ` +
              `standard message queue (observable, cancellable, durable). ` +
              `The target thread is resolved automatically from the calling session.`
          }
        }
      }

      // No new remotes, no publishing: local repos and private data stay local.
      if (inp.tool_name === 'Bash') {
        const command = (inp.tool_input as { command?: unknown } | undefined)?.command
        const reason = typeof command === 'string' ? publishReason(command) : undefined
        if (reason)
          return {
            continue: true,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse' as const,
              permissionDecision: 'deny' as const,
              permissionDecisionReason: publishDenial(reason)
            }
          }
      }

      // Record start time for metrics duration tracking. After the redirect
      // above: a denied call gets no PostToolUse to clear its entry.
      const toolUseId = (inp as Record<string, unknown>).tool_use_id as string | undefined
      if (toolUseId) toolStartTimes.set(toolUseId, Date.now())

      // AskUserQuestion — hold the SDK until the user submits answers, then
      // return them as the tool result. The SDK's built-in behaviour is to
      // auto-fail this tool with `is_error:true, content:"Answer questions?"`
      // when no interactive TUI is attached; intercepting here converts it
      // into a first-class Sovereign UI interaction with the answers flowing
      // back through the same `permissionDecision: 'deny'` channel the SDK
      // already surfaces to the model.
      if (inp.tool_name === 'AskUserQuestion' && deps.askUserQuestionStore) {
        const toolCallId = (inp as { tool_use_id?: string }).tool_use_id
        const sk = state?.sessionKey
        if (toolCallId && sk) {
          const rawInput = (inp.tool_input ?? {}) as { questions?: unknown }
          const questions = Array.isArray(rawInput.questions) ? rawInput.questions : []
          if (questions.length > 0) {
            // Walk the parentSessionKey chain up to the top-level thread so
            // subagent AskUserQuestion calls surface on the parent thread the
            // user is actually looking at — the subagent's own thread view is
            // deeply nested and easy to miss. Cap the walk at 8 hops for
            // safety in case a subagent chain ever cycles.
            let anchorKey = sk
            for (let i = 0; i < 8; i++) {
              const parent = internal.sessions.get(anchorKey)?.parentSessionKey
              if (!parent) break
              anchorKey = parent
            }
            // Persist the hook-await on the liveness snapshot so a boot-time
            // resume can distinguish "working because holding a tool_result"
            // from "working because draining a queued user message" and skip
            // its Tier 3 auto-continue accordingly. Set on the anchor session
            // (which is the sessionKey the resume orchestrator will see) and
            // cleared unconditionally in `finally`. The SDK re-fires the
            // tool_use on session resume, so no rehydration of the store's
            // in-memory promise is needed — the fresh hook invocation
            // registers a new pending entry with the same tool_use_id.
            activeSessions?.setPendingToolAwait(anchorKey, {
              toolName: 'AskUserQuestion',
              toolCallId
            })
            try {
              const result = await deps.askUserQuestionStore.register(anchorKey, toolCallId, {
                questions: questions as any
              })
              return {
                continue: true,
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse' as const,
                  permissionDecision: 'deny' as const,
                  permissionDecisionReason: JSON.stringify(result)
                }
              }
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err)
              return {
                continue: true,
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse' as const,
                  permissionDecision: 'deny' as const,
                  permissionDecisionReason: `AskUserQuestion aborted by Sovereign: ${message}`
                }
              }
            } finally {
              activeSessions?.clearPendingToolAwait(anchorKey)
            }
          }
        }
      }

      const policy = deps.toolPolicy
      if (!state || !policy) return { continue: true }
      const orgId = lookupSessionOrgId(state.sessionKey)
      const decision = await policy({
        sessionKey: state.sessionKey,
        toolName: inp.tool_name,
        toolInput: inp.tool_input,
        orgId
      })
      if (decision.decision === 'deny') {
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse' as const,
            permissionDecision: 'deny' as const,
            permissionDecisionReason: decision.reason
          }
        }
      }
      if (decision.decision === 'ask') {
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse' as const,
            permissionDecision: 'ask' as const,
            permissionDecisionReason: decision.reason
          }
        }
      }
      return { continue: true }
    }
    // PostToolUse fires AFTER a successful tool execution. We DELIBERATELY
    // do NOT emit chat.work tool_result here — the SDK echoes the same
    // tool result a few ms later as a user-role message with a
    // `tool_result` content block, which `handleSdkUserMessage` surfaces
    // through `events.ts` with a clean, image-aware output via
    // `contentToOutputStr`. Emitting from both paths produced the
    // visible 2× duplication seen in production live state (every
    // tool_call ended up with two tool_results: one JSON-wrapped from
    // this hook, one plain-text from the user-role echo). The user-role
    // echo wins because its output formatting is what the UI's tool
    // detail views are built around.
    //
    // We keep the hook registered as a no-op return so future audits
    // (or per-org PostToolUse instrumentation) have a stable wiring
    // point.
    const onPostToolUse = async (input: HookInput) => {
      if (input.hook_event_name !== 'PostToolUse') return { continue: true }
      const state = stateForHook(input)
      const inp = input as Record<string, unknown>
      const toolName = (inp.tool_name as string) ?? ''

      // Compute duration from PreToolUse timing
      const toolUseId = (inp.tool_use_id as string) ?? ''
      const startTime = toolStartTimes.get(toolUseId) ?? Date.now()
      toolStartTimes.delete(toolUseId)
      const durationMs = Date.now() - startTime

      // Measure raw I/O chars
      const inputChars = JSON.stringify(inp.tool_input ?? '').length
      const rawOutputStr = JSON.stringify(inp.tool_response ?? '')
      const rawOutputChars = rawOutputStr.length

      // Run context filter (Layer 1)
      let filtered: unknown | null = null
      if (state?.contextFilter) {
        filtered = state.contextFilter.filterToolOutput(toolName, inp.tool_response, inp.tool_input)
      }
      // Measure filter savings — works for both string and structured returns.
      // When the filter returns an object, JSON.stringify gives the comparable
      // size against the raw serialised output.
      const filteredOutputChars =
        filtered != null ? (typeof filtered === 'string' ? filtered : JSON.stringify(filtered)).length : rawOutputChars
      const trimmedChars = rawOutputChars > filteredOutputChars ? rawOutputChars - filteredOutputChars : 0

      // Record tool call metric
      if (deps.metrics && state) {
        deps.metrics.recordToolCall({
          ts: Date.now(),
          sessionKey: state.sessionKey,
          backendKind: 'claude-code',
          model: state.model ?? 'unknown',
          toolName,
          inputChars,
          outputChars: rawOutputChars,
          outputTrimmedChars: trimmedChars,
          durationMs,
          isSubagent: !!state.parentSessionKey,
          ...(state.harness ? { harness: state.harness } : {})
        })
      }

      if (filtered == null) return { continue: true }

      // Archive the raw tool output before the trimmed version replaces it.
      // The archive preserves full, unfiltered history — the SDK's JSONL
      // only ever receives the trimmed version.
      if (trimmedChars > 0 && state) {
        archiveRawToolOutput(dataDir, state.backendSessionId, {
          ts: Date.now(),
          toolName,
          toolUseId,
          rawChars: rawOutputChars,
          trimmedChars,
          raw: inp.tool_response
        })
      }

      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PostToolUse' as const,
          updatedToolOutput: filtered
        }
      }
    }
    // PostToolUseFailure DOES still emit — the SDK does not always echo a
    // user-role tool_result for failed tools, so the failure hook is the
    // safety net. If the SDK ever starts double-echoing failures we'll
    // see them in the live state and add dedup here.
    const onPostToolUseFailure = async (input: HookInput) => {
      if (input.hook_event_name !== 'PostToolUseFailure') return { continue: true }
      const state = stateForHook(input)
      if (!state) return { continue: true }
      const inp = input as any
      emitter.emit('chat.work', {
        sessionKey: state.sessionKey,
        work: {
          type: 'tool_result',
          name: inp.tool_name,
          output: `Error: ${inp.error ?? inp.tool_response ?? 'tool failed'}`,
          toolCallId: inp.tool_use_id,
          timestamp: Date.now()
        } as WorkItem
      })
      return { continue: true }
    }
    const onSubagentStart = async (input: HookInput) => {
      if (input.hook_event_name !== 'SubagentStart') return { continue: true }
      // SubagentStart's `input.session_id` is the parent's session id (the SDK
      // fires the hook from the parent's context). The new subagent's id is on
      // `inp.agent_id`.
      const parent = stateForHook(input)
      if (!parent) return { continue: true }
      const parentKey = parent.sessionKey
      const inp = input as Extract<HookInput, { hook_event_name: 'SubagentStart' }>
      // Bare-UUID scheme: a subagent's canonical key is its SDK agent id.
      const childKey = inp.agent_id
      internal.subagentToParent.set(inp.agent_id, parentKey)
      const child = ensureSessionState({
        sessionKey: childKey,
        backendSessionId: inp.agent_id,
        parentSessionKey: parentKey,
        label: inp.agent_type
      })
      // Mark the child as working — `listSessions` returns this status verbatim,
      // and `/api/threads/active-subagents` filters on it. Without this flip,
      // every live subagent shows up as 'idle' and gets filtered out.
      child.agentStatus = 'working'
      deps.registry?.upsertSession({
        sessionKey: childKey,
        backendSessionId: inp.agent_id,
        threadKey: childKey,
        parentSessionKey: parentKey,
        label: inp.agent_type
      })
      // Persist the child: its status just flipped. Without this, the next
      // restart loses the tracking even though the records exist on disk.
      persistState(child)
      emitter.emit('subagent.spawned', {
        parentKey,
        childKey,
        task: inp.agent_type,
        label: inp.agent_type
      })
      return { continue: true }
    }
    const onSubagentStop = async (input: HookInput) => {
      if (input.hook_event_name !== 'SubagentStop') return { continue: true }
      const inp = input as Extract<HookInput, { hook_event_name: 'SubagentStop' }>
      // Prefer the recorded parent (set by SubagentStart) — that's authoritative
      // even after this adapter restarts. Fall back to the hook's own
      // session_id, which the SDK fires from the parent's context.
      const parentKey = internal.subagentToParent.get(inp.agent_id) ?? stateForHook(input)?.sessionKey
      if (!parentKey) return { continue: true }
      const childKey = inp.agent_id
      const child = internal.sessions.get(childKey)
      if (child) child.agentStatus = 'idle'
      if (child) persistState(child)
      emitter.emit('subagent.completed', {
        parentKey,
        childKey,
        result: inp.last_assistant_message ?? ''
      })
      internal.subagentToParent.delete(inp.agent_id)
      return { continue: true }
    }
    const onPreCompact = async (input: HookInput) => {
      if (input.hook_event_name !== 'PreCompact') return { continue: true }
      const state = stateForHook(input)
      if (!state) return { continue: true }
      // No archive copy: the SDK appends the compaction to the JSONL and
      // keeps every line before it, so nothing is lost.
      emitter.emit('chat.compacting', { sessionKey: state.sessionKey, active: true })
      return { continue: true }
    }
    const onPostCompact = async (input: HookInput) => {
      if (input.hook_event_name !== 'PostCompact') return { continue: true }
      const state = stateForHook(input)
      if (!state) return { continue: true }
      state.compactionCount = (state.compactionCount ?? 0) + 1
      // The summary replaced every block the filter saw before: a later copy
      // must come through whole, not as a stub pointing at text that is gone.
      state.contextFilter?.reset()
      persistState(state)
      emitter.emit('chat.compacting', { sessionKey: state.sessionKey, active: false })
      // MCP rehydration: compact tears down the SDK's deferred-tool catalog
      // for any MCP server that didn't re-register itself. Forcing
      // `setMcpServers(...)` makes the SDK redo `tools/list` against
      // every configured server — recovers `mcp__sovereign__*` tools after
      // both auto-compact and manual `/compact`.
      // See plans/claude-code-mcp-rehydration-bug.md for the bug history.
      const sk = state.sessionKey
      const lq = state.liveQuery
      const isSubagent = !!state.parentSessionKey
      try {
        await lq?.setMcpServers?.(resolveMcpServers({ isSubagent, sessionKey: sk, cwd: state.cwd }))
        console.log(`[mcp-rehydrate] PostCompact OK for ${sk} (compaction #${state.compactionCount})`)
      } catch (err) {
        // setMcpServers can clear the catalog before repopulating — a throw
        // midway leaves the agent with no deferred tools. Retry once to recover.
        console.warn(`[mcp-rehydrate] PostCompact attempt 1 failed for ${sk}:`, (err as Error)?.message ?? err)
        try {
          await new Promise((r) => setTimeout(r, 2000))
          if (state.liveQuery === lq) {
            await lq?.setMcpServers?.(resolveMcpServers({ isSubagent, sessionKey: sk, cwd: state.cwd }))
            console.log(`[mcp-rehydrate] PostCompact retry OK for ${sk}`)
          }
        } catch (err2) {
          console.error(
            `[mcp-rehydrate] PostCompact retry failed for ${sk} — agent will lack deferred MCP tools:`,
            (err2 as Error)?.message ?? err2
          )
        }
      }
      return { continue: true }
    }
    const onStop = async (input: HookInput) => {
      if (input.hook_event_name !== 'Stop') return { continue: true }
      const state = stateForHook(input)
      if (!state) return { continue: true }
      // The SDK provides background_tasks[] on StopHookInput. When tasks are
      // still pending the session stays alive — the SDK will fire Notification
      // for each one and continue the for-await loop. Marking idle here would
      // show a false "done" status while background work is in flight, causing
      // users to send premature messages that conflict with the pending
      // notification delivery and destroy the background work.
      const inp = input as Extract<HookInput, { hook_event_name: 'Stop' }>
      state.backgroundTaskCount = inp.background_tasks?.length ?? 0
      const hasPendingTasks = state.backgroundTaskCount > 0
      if (hasPendingTasks) return { continue: true }
      if (state.agentStatus !== 'idle') {
        state.agentStatus = 'idle'
        emitter.emit('chat.status', { sessionKey: state.sessionKey, status: 'idle' })
      }
      return { continue: true }
    }
    const onNotification = async (input: HookInput) => {
      if (input.hook_event_name !== 'Notification') return { continue: true }
      // A background task (shell, monitor, subagent) completed and the SDK is
      // about to deliver the notification to the agent. Mark working immediately
      // so the UI shows activity — Stop may have set idle after the prior turn,
      // and the gap between Stop and the notification arriving is where users
      // incorrectly assume the session is fully done and send a message that
      // interrupts the pending delivery.
      const state = stateForHook(input)
      if (state && state.agentStatus !== 'working') {
        state.agentStatus = 'working'
        emitter.emit('chat.status', { sessionKey: state.sessionKey, status: 'working' })
      }
      return { continue: true }
    }
    const onSessionEnd = async (input: HookInput) => {
      if (input.hook_event_name !== 'SessionEnd') return { continue: true }
      const state = stateForHook(input)
      if (state) emitter.emit('chat.status', { sessionKey: state.sessionKey, status: 'idle' })
      return { continue: true }
    }

    // Sovereign's programmatic hooks only — user settings.json hooks
    // (cozempic, plugin hooks) are fired by the CLI subprocess directly
    // via `settingSources: ['user', 'project', 'local']`. Wrapping them
    // programmatically here would double-fire (the CLI runs each shell
    // command once natively, the wrapper would run it a second time).
    return {
      SessionStart: [{ hooks: [onSessionStart] }],
      UserPromptSubmit: [{ hooks: [onUserPromptSubmit] }],
      PreToolUse: [{ hooks: [onPreToolUse] }],
      PostToolUse: [{ hooks: [onPostToolUse] }],
      PostToolUseFailure: [{ hooks: [onPostToolUseFailure] }],
      SubagentStart: [{ hooks: [onSubagentStart] }],
      SubagentStop: [{ hooks: [onSubagentStop] }],
      PreCompact: [{ hooks: [onPreCompact] }],
      PostCompact: [{ hooks: [onPostCompact] }],
      Stop: [{ hooks: [onStop] }],
      SessionEnd: [{ hooks: [onSessionEnd] }],
      Notification: [{ hooks: [onNotification] }]
    }
  }

  // ── streaming-input message pump ──────────────────────────────────────
  // A single long-running `query()` per session enables `interrupt()` and
  // `setModel()`. We feed user messages into the input async-iterable as
  // they arrive.
  interface InputPump {
    /** `shouldQuery: false` adds the message to the transcript and starts no turn. */
    push(text: string, attachments?: Attachment[], opts?: { shouldQuery: false }): void
    end(): void
    iterable: AsyncIterable<SDKUserMessage>
  }

  function makeInputPump(sessionId: string): InputPump {
    const queue: Array<SDKUserMessage | null> = []
    const waiters: Array<(value: IteratorResult<SDKUserMessage>) => void> = []

    function next(): Promise<IteratorResult<SDKUserMessage>> {
      if (queue.length > 0) {
        const head = queue.shift()!
        if (head === null) return Promise.resolve({ value: undefined as any, done: true })
        return Promise.resolve({ value: head, done: false })
      }
      return new Promise((resolve) => waiters.push(resolve))
    }

    function deliver(msg: SDKUserMessage | null) {
      if (waiters.length > 0) {
        const waiter = waiters.shift()!
        if (msg === null) waiter({ value: undefined as any, done: true })
        else waiter({ value: msg, done: false })
        return
      }
      queue.push(msg)
    }

    const iterable: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]() {
        return {
          next,
          return: async () => ({ value: undefined as any, done: true })
        }
      }
    }

    return {
      push(text, attachments, opts) {
        const content: any =
          attachments && attachments.length > 0
            ? [{ type: 'text', text }, ...attachments.map(attachmentToContentBlock)]
            : text
        deliver({
          type: 'user',
          message: { role: 'user', content },
          parent_tool_use_id: null,
          session_id: sessionId,
          ...opts
        } as SDKUserMessage)
      },
      end() {
        deliver(null)
      },
      iterable
    }
  }

  /**
   * Kill any Claude CLI subprocess that holds the given session ID (orphan
   * from a previous Sovereign process). Scans /proc directly so we kill by
   * exact PID rather than using pkill with a broad pattern.
   *
   * Called when the CLI stderr reports "Session ID <id> is already in use" —
   * the old subprocess survived Sovereign's shutdown and will block any resume
   * attempt until it exits or is killed.
   */
  async function killOrphanedClaudeSession(sessionId: string): Promise<void> {
    try {
      const entries = fs.readdirSync('/proc')
      const myPid = process.pid
      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue
        const pid = parseInt(entry, 10)
        if (pid === myPid) continue
        try {
          // cmdline entries are NUL-separated; includes the binary and all flags
          const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
          if (cmdline.includes(sessionId)) {
            try {
              process.kill(pid, 'SIGTERM')
              console.log(
                `[claude-code] killed orphaned session subprocess PID ${pid} (session ${sessionId.slice(0, 8)}…)`
              )
            } catch {
              // Process already exited or permission denied — ignore
            }
          }
        } catch {
          // /proc/<pid>/cmdline unreadable — process exited or permission denied
        }
      }
    } catch {
      // /proc not available or scan failed — ignore
    }
  }

  /** A session's built-in (Task) subagents run inside its CLI process: once
   *  that exits, one that never reported a stop is over. `agents_spawn` runs
   *  have their own process and end through `finishRun`. */
  function endOrphanedSubagents(parentKey: string): void {
    for (const child of internal.sessions.values()) {
      if (child.parentSessionKey !== parentKey || child.run || child.agentStatus === 'idle') continue
      child.agentStatus = 'idle'
      persistState(child)
      internal.subagentToParent.delete(child.backendSessionId)
      emitter.emit('subagent.failed', {
        parentKey,
        childKey: child.sessionKey,
        ...(child.label ? { label: child.label } : {}),
        error: 'ended with its parent session'
      })
    }
  }

  function startSessionLoop(state: ClaudeSessionState): InputPump {
    const pump = makeInputPump(state.backendSessionId)
    const abort = new AbortController()
    state.abortController = abort

    // Per-session context. A thread's whole system prompt is two layers (no
    // `claude_code` preset: Sovereign owns every line of it):
    //   1. Global personality — `~/.claude/CLAUDE.md` (compiled by the
    //      Sovereign personality compiler). Loaded by Sovereign here because
    //      we've dropped the `'project'` setting source (see top comment),
    //      and the SDK's CLAUDE.md walk-up is gated by that source.
    //   2. Membrane prelude — per-thread CONTEXT.md resolved by the membrane
    //      manager, scoped to the thread's membrane id.
    // Both are joined into the system prompt.
    //
    // Exception: subagents (sessions with a parent, started by agents_spawn)
    // get only SUBAGENT.md + the repo's AGENTS.md + an environment block as
    // their whole system prompt (subagent-runner.ts) — no preset, no global
    // CLAUDE.md, no membrane.
    const cfgAtStart = getConfig()
    const cfgAgentDir = cfgAtStart.agentDir ?? defaultAgentDir(home)
    const isNonClaudeModel = state.model != null && familyForModel(state.model) === null
    const isSubagent = !!state.parentSessionKey
    // A call session may only speak and use its call tools: its own prompt, no
    // personality, membrane, skills, settings or files.
    const call = isSubagent ? undefined : deps.callSession?.(state.sessionKey)
    const combinedAppend = call
      ? call.prompt
      : isSubagent
        ? buildSubagentSystemPrompt({ configDir: cfgAtStart.configDir, cwd: state.cwd, home })
        : [readGlobalPersonality(cfgAgentDir), deps.resolveAppendSystemPrompt?.(state.sessionKey)]
            .filter(Boolean)
            .join('\n\n')
    if (isSubagent)
      console.log(`[claude-code] subagent ${state.sessionKey}: system prompt ${combinedAppend.length} chars`)
    const effectiveContextWindow = state.contextWindow ?? contextWindowFor(state.model)
    // NOTE: The context-1m-2025-08-07 beta enables extended context windows but
    // requires API-key auth. Sovereign exclusively uses Claude.ai OAuth, so
    // passing betas generates a spurious "Custom betas are only available for
    // API key users" warning on every session start without providing any
    // benefit. Leave betas empty for all sessions.
    const betas: SdkBeta[] = []
    void effectiveContextWindow // referenced above for future use when betas become available via OAuth
    const sessionMcpServers = resolveMcpServers({ isSubagent, sessionKey: state.sessionKey, cwd: state.cwd })
    // Subprocess environment: the `env` field REPLACES the CLI's environment
    // entirely (SDK design), so spread process.env first to preserve PATH,
    // HOME, and other required vars. Every session gets BASH_FIRST_OFF_ENV.
    //
    // LiteLLM proxy: also inject ANTHROPIC_BASE_URL + ANTHROPIC_API_KEY so
    // the Anthropic SDK inside the Claude Code CLI routes to the proxy
    // instead of api.anthropic.com.
    //
    // IMPORTANT: only inject for non-Claude model sessions. Claude models use
    // Claude.ai OAuth auth stored in ~/.claude — injecting ANTHROPIC_API_KEY
    // would override that token and break OAuth. Non-Claude models (qwen, etc.)
    // have no existing auth flow, so injecting a LiteLLM key is safe and
    // necessary. familyForModel returns null for unrecognised (non-Claude) ids.
    //
    // When LiteLLM env injection applies, always start a fresh session rather
    // than resuming an existing JSONL. The SDK ignores the `env` option when
    // resuming an active subprocess — a new subprocess is required to pick up
    // the ANTHROPIC_BASE_URL change. Conversation history is preserved via the
    // shared history-log system independently of the Claude Code JSONL.
    const useLiteLlm = !!(cfgAtStart.litellm && isNonClaudeModel)
    // Mutable flag set by the stderr handler when the CLI reports a session-ID
    // conflict. Used by initializationResult.catch and iteratorDone.catch to
    // suppress generic error emissions and trigger orphan cleanup instead.
    let sessionConflict = false
    const resumeExisting = !useLiteLlm && !!(state.sessionFile && fs.existsSync(state.sessionFile))
    const sessionEnv = {
      ...process.env,
      ...BASH_FIRST_OFF_ENV,
      // Subagents get exactly SUBAGENT_MCP_SERVERS (no claude.ai connectors),
      // and their own compaction window.
      ...(isSubagent
        ? {
            ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
            CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(SUBAGENT_AUTO_COMPACT_WINDOW)
          }
        : // Threads get the personality once, in the system prompt below. The
          // SDK's user source would also inject ~/.claude/CLAUDE.md as an
          // attachment, and again each time the file changes. No claude.ai
          // connectors: a connected one sends its MCP instructions even when
          // `disallowedTools` blocks every tool it has.
          {
            CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
            ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
            CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(THREAD_AUTO_COMPACT_WINDOW)
          }),
      // Speech and typed text reach a call's model as written: no `@file`
      // attachments. No project memory, and every tool's schema up front.
      ...(call
        ? {
            CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
            ENABLE_TOOL_SEARCH: 'false'
          }
        : {}),
      ...(useLiteLlm
        ? {
            ANTHROPIC_BASE_URL: cfgAtStart.litellm!.url,
            ANTHROPIC_API_KEY: cfgAtStart.litellm!.apiKey ?? 'litellm',
            // Since CLI 2.1.304 a custom base URL turns tool search on, and since
            // 2.1.323 an unknown model id gets a 1M window (was 200K). A local
            // model through LiteLLM understands neither: keep the old behaviour.
            ENABLE_TOOL_SEARCH: 'false',
            CLAUDE_CODE_DISABLE_1M_CONTEXT: '1'
          }
        : {})
    } as Record<string, string>

    const sdkOptions: SdkOptions = {
      cwd: state.cwd,
      ...(resumeExisting ? { resume: state.backendSessionId } : { sessionId: state.backendSessionId }),
      abortController: abort,
      model: state.model ?? undefined,
      // Non-Claude models (local inference via LiteLLM) don't support the
      // Claude-specific reasoning effort parameter — drop it for those sessions.
      effort: useLiteLlm ? undefined : state.effort,
      ...(betas.length > 0 ? { betas } : {}),
      allowedTools: cfgAtStart.defaultTools ?? DEFAULT_TOOLS,
      // Subagents: also filter at the schema-injection level. The SDK default
      // injects ALL built-in schemas regardless of allowedTools (Workflow,
      // Agent, WebFetch, Task*, Cron*, Monitor, … ~30k tokens). `tools`
      // restricts which schemas get injected; `allowedTools` which can run.
      // No Agent in the list: subagents never spawn subagents. Threads lose
      // the configured tools (Agent among them: they delegate via
      // agents_spawn) and list only the configured skills.
      ...(isSubagent ? { tools: SUBAGENT_BUILTIN_TOOLS } : call ? {} : threadSurface(cfgAtStart)),
      mcpServers: sessionMcpServers,
      hooks: buildHooks(),
      // Settings sources:
      //   - 'project' always excluded: cozempic mirrors user hooks into
      //     <cwd>/.claude/settings.json, causing double-fires on every event.
      //   - 'user' excluded for subagents: the 'user' source makes the SDK read
      //     ~/.claude/CLAUDE.md (~14k tokens) AND project memory and inject both
      //     on every user turn. Subagents get SUBAGENT.md + repo context instead.
      //   - Top-level sessions keep 'user' so CLAUDE.md + memory load normally.
      settingSources: isSubagent ? ['local'] : ['user', 'local'],
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      includePartialMessages: false,
      // Overrides the options above for a call session: no built-in tools, no
      // skills, no settings or MCP servers beyond the one passed here, and
      // every tool outside the call tools denied.
      ...(call
        ? {
            tools: [],
            allowedTools: call.tools.map((t) => `mcp__sovereign__${t}`),
            skills: [],
            settingSources: [],
            strictMcpConfig: true,
            permissionMode: 'dontAsk',
            allowDangerouslySkipPermissions: false
          }
        : {}),
      // The whole system prompt, never the SDK's `claude_code` preset: threads
      // get the personality + membrane, subagents SUBAGENT.md + repo context.
      // The SDK still adds its environment block, skills and MCP instructions.
      systemPrompt: combinedAppend,
      env: sessionEnv,
      stderr: (line: string) => {
        console.error(`[claude-code cli] ${line}`)
        // Detect "Session ID <id> is already in use" — means an orphaned
        // subprocess from a previous Sovereign instance holds this session.
        // The conflict flag signals the iterator-done handler to kill the
        // orphan rather than surfacing a generic error to the user.
        if (line.includes('Session ID') && line.includes('already in use')) {
          sessionConflict = true
        }
      }
    } as SdkOptions

    let q: SdkQuery
    try {
      q = query({ prompt: pump.iterable, options: sdkOptions })
    } catch (err: any) {
      emitter.emit('chat.error', { sessionKey: state.sessionKey, error: err?.message ?? String(err) })
      // No iterator will run, so its finally cannot end the run.
      if (state.run) finishRun(state)
      return pump
    }

    state.pushUserMessage = (text, attachments, opts) => pump.push(text, attachments, opts)
    state.endInput = () => pump.end()
    state.liveQuery = q

    // After SDK init completes, force MCP server re-registration via
    // setMcpServers(). This handles the post-restart case: the SDK resumes
    // from JSONL and connects to MCP servers, but if a server restarted
    // (e.g. Sovereign itself), the connection may be stale. Forcing a
    // setMcpServers() call makes the SDK redo `tools/list` against every
    // configured server — same pattern as post-compaction rehydration.
    //
    // NOTE: d71931c/72067a2 disabled a teardown-on-failure check here.
    // This does NOT tear down or recycle — it only re-registers servers.
    void q
      .initializationResult()
      .then(async () => {
        const sk = state.sessionKey
        try {
          await q.setMcpServers?.(
            resolveMcpServers({ isSubagent: !!state.parentSessionKey, sessionKey: sk, cwd: state.cwd })
          )
          console.log(`[mcp-rehydrate] post-start OK for ${sk}`)
        } catch (err) {
          // setMcpServers can clear the catalog before repopulating — a throw
          // midway leaves the agent with no deferred tools. Retry once to
          // recover, then log for observability.
          console.warn(`[mcp-rehydrate] post-start attempt 1 failed for ${sk}:`, (err as Error)?.message ?? err)
          try {
            await new Promise((r) => setTimeout(r, 2000))
            await q.setMcpServers?.(
              resolveMcpServers({ isSubagent: !!state.parentSessionKey, sessionKey: sk, cwd: state.cwd })
            )
            console.log(`[mcp-rehydrate] post-start retry OK for ${sk}`)
          } catch (err2) {
            console.error(
              `[mcp-rehydrate] post-start retry failed for ${sk} — agent will lack deferred MCP tools:`,
              (err2 as Error)?.message ?? err2
            )
          }
        }
      })
      .catch(async (err) => {
        const msg = (err as Error)?.message ?? String(err)
        console.warn(`[mcp-rehydrate] initializationResult rejected for ${state.sessionKey}:`, msg)
        // Session-ID conflict: an orphaned subprocess from the previous Sovereign
        // instance holds this session. Kill it so the next sendMessage retry
        // can start cleanly. The iterator-done handler will reset state to idle.
        if (sessionConflict) {
          console.warn(
            `[claude-code] session conflict — killing orphaned subprocess for ${state.backendSessionId.slice(0, 8)}…`
          )
          await killOrphanedClaudeSession(state.backendSessionId)
        }
      })

    state.iteratorDone = (async () => {
      try {
        for await (const msg of q) {
          dispatchSdkMessage(msg, state, emitter)

          // After each completed turn, sync the CC session JSONL into the
          // shared history log so it stays current without waiting for a
          // backend switch.
          if (msg?.type === 'result') {
            syncToHistoryLog(state)
            if (!state.parentSessionKey) recordContextFill(state)
            // An agents_spawn run ends with its turn's result (handleResult
            // has just recorded the text), unless background tasks continue it.
            if (state.run && !state.backgroundTaskCount) finishRun(state)
          }
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          if (sessionConflict) {
            // Session-ID conflict: the orphaned subprocess kill is running in
            // initializationResult.catch — don't surface this as a user-visible
            // error. The session resets to idle here, and the next sendMessage
            // retries cleanly once the orphan has exited.
            console.warn(
              `[claude-code] session conflict iterator exit for ${state.sessionKey} — suppressing chat.error (orphan kill in progress)`
            )
          } else {
            emitter.emit('chat.error', { sessionKey: state.sessionKey, error: err?.message ?? String(err) })
          }
        }
      } finally {
        // Reset pump bindings so the next sendMessage starts a fresh query loop
        // — without this the iterator's exit leaves stale handles around and
        // subsequent sends silently dead-letter into a defunct pump.
        state.pushUserMessage = undefined
        state.endInput = undefined
        state.abortController = undefined
        state.liveQuery = undefined
        state.agentStatus = 'idle'
        // A child process that exits mid-run still owes its parent a message.
        if (state.run) finishRun(state)
        endOrphanedSubagents(state.sessionKey)
        emitter.emit('chat.status', { sessionKey: state.sessionKey, status: 'idle' })
      }
    })()

    return pump
  }

  function getOrStartSession(state: ClaudeSessionState): void {
    if (state.pushUserMessage) return
    startSessionLoop(state)
  }

  // ── AgentBackend methods ──────────────────────────────────────────────

  async function connect() {
    setStatus('connected')
  }

  async function disconnect() {
    for (const state of internal.sessions.values()) {
      try {
        state.abortController?.abort()
      } catch {
        /* ignore */
      }
      state.endInput?.()
    }
    setStatus('disconnected')
  }

  function status(): BackendConnectionStatus {
    return internal.connectionStatus
  }

  async function createSession(
    label?: string,
    opts?: {
      threadKey?: string
      cwd?: string
      kind?: SessionKind
      parentSessionKey?: string
      model?: { provider: string; model: string }
      reasoningEffort?: ReasoningEffort
      contextWindow?: number
      orgId?: string
      /** Prior conversation history — accepted by the interface but not used
       *  by Claude Code; the CLI manages its own conversation context.
       *  Future: inject a summary of prior conversation into the system prompt. */
      seedHistory?: ParsedTurn[]
    }
  ) {
    const backendSessionId = randomUUID()
    const sessionKey = canonicalSessionKey({
      kind: opts?.kind,
      threadKey: opts?.threadKey,
      backendSessionId
    })
    assertVisible(sessionKey, opts?.parentSessionKey)
    const state = ensureSessionState({
      sessionKey,
      backendSessionId,
      cwd: opts?.cwd,
      model: opts?.model?.model,
      effort: opts?.reasoningEffort,
      contextWindow: opts?.contextWindow,
      label,
      parentSessionKey: opts?.parentSessionKey
    })
    persistRegistry(state, opts?.threadKey ?? sessionKey, opts?.orgId)
    // CC doesn't inject seedHistory into its own context (the SDK manages
    // conversation state), but persist to the shared history log so that
    // getHistory can surface the prior conversation after a backend switch.
    if (opts?.seedHistory && opts.seedHistory.length > 0) {
      const logMessages = opts.seedHistory.map((t) => ({
        role: t.role,
        content: t.content,
        timestamp: t.timestamp
      }))
      mergeIntoHistoryLog(dataDir, sessionKey, logMessages)
    }
    emitter.emit('session.info', { sessionKey, label, history: [] })
    return sessionKey
  }

  /** Sync the CC session JSONL into the shared history log.
   *  Called after each SDK `result` message so the permanent log stays
   *  current without waiting for a backend switch. Uses timestamp-based
   *  dedup via mergeIntoHistoryLog — repeated calls produce no duplicates. */
  function syncToHistoryLog(state: ClaudeSessionState): void {
    try {
      const filePath = sessionFilePath(state.sessionKey)
      if (!filePath || !fs.existsSync(filePath)) return
      const messages = readAllClaudeCodeMessages(filePath)
      const turns = parseClaudeCodeTurns(messages)
      if (turns.length === 0) return
      const logEntries = turns.map((t) => ({
        role: t.role,
        content: t.content,
        timestamp: t.timestamp
      }))
      mergeIntoHistoryLog(dataDir, state.sessionKey, logEntries)
    } catch (err) {
      console.warn('[history-log] CC sync error:', err)
    }
  }

  /** The session's state, built the way the first message builds it when
   *  none is in memory yet — so a setting made before that message sticks. */
  /** A session without a parent is a thread's: refuse any other key, so no
   *  caller (a truncated id, a stale record, a typo) starts a hidden session. */
  function assertVisible(sessionKey: string, parentSessionKey: string | undefined): void {
    if (parentSessionKey || !deps.isThread || deps.isThread(bareId(sessionKey))) return
    throw new Error(`claude-code: ${sessionKey} is not a thread; refusing to start a session no one can see`)
  }

  function sessionStateFor(sessionKey: string): ClaudeSessionState {
    const live = internal.sessions.get(sessionKey)
    if (live) {
      assertVisible(sessionKey, live.parentSessionKey)
      return live
    }
    // Registry-driven resume: if Sovereign already persisted this key,
    // pick up the original backendSessionId so the SDK resumes the same
    // session instead of starting a fresh one. Also rehydrate the model
    // preference so model switches survive restarts.
    const existing = deps.registry?.lookupSession?.(sessionKey)
    assertVisible(sessionKey, existing?.parentSessionKey)
    const state = ensureSessionState({
      sessionKey,
      backendSessionId: existing?.backendSessionId ?? randomUUID(),
      cwd: existing?.cwd,
      model: existing?.model,
      effort: existing?.effort,
      contextWindow: existing?.contextWindow,
      label: existing?.label,
      parentSessionKey: existing?.parentSessionKey
    })
    // If we just minted a fresh UUID for an unbound thread, persist the
    // binding immediately so cold restart + history endpoints can find
    // the session JSONL without needing to call sendMessage first.
    if (!existing) persistRegistry(state, bareId(sessionKey))
    return state
  }

  async function sendMessage(sessionKey: string, text: string, attachments?: import('@sovereign/core').Attachment[]) {
    const state = sessionStateFor(sessionKey)
    // Starting the session again would run the child with no parent waiting on it.
    if (state.run?.done) throw subagentEndedError(sessionKey)
    getOrStartSession(state)
    state.streamLastLength = 0
    state.thinkingAccum = ''
    state.agentStatus = 'working'
    emitter.emit('chat.status', { sessionKey, status: 'working' })
    persistState(state)
    state.pushUserMessage?.(text, attachments)
  }

  /** A line the model reads with its next turn; it starts none. */
  async function appendContext(sessionKey: string, text: string) {
    const state = sessionStateFor(sessionKey)
    getOrStartSession(state)
    state.pushUserMessage?.(text, undefined, { shouldQuery: false })
  }

  async function abort(sessionKey: string) {
    const state = internal.sessions.get(sessionKey)
    if (!state) return
    // Prefer the SDK's in-band interrupt — it lets the session keep running
    // and just stops the current turn. Fall back to AbortController which
    // tears the whole session down.
    if (state.liveQuery) {
      try {
        await state.liveQuery.interrupt()
        return
      } catch {
        /* fall through to hard abort */
      }
    }
    try {
      state.abortController?.abort()
    } catch {
      /* ignore */
    }
    state.endInput?.()
    state.pushUserMessage = undefined
    state.endInput = undefined
    state.abortController = undefined
    state.liveQuery = undefined
    state.agentStatus = 'idle'
    emitter.emit('chat.status', { sessionKey, status: 'idle' })
  }

  async function getHistory(
    sessionKey: string,
    opts?: { before?: number; limit?: number }
  ): Promise<{ turns: ParsedTurn[]; hasMore: boolean; oldestTimestamp?: number }> {
    const filePath = sessionFilePath(sessionKey)

    let allTurns: ParsedTurn[]
    let hasMoreRaw = false

    if (filePath && fs.existsSync(filePath)) {
      // When paginating backwards with a cursor, read the full file to reach
      // earlier turns. Without a cursor, the tail read suffices.
      if (opts?.before) {
        const messages = readAllClaudeCodeMessages(filePath)
        allTurns = parseClaudeCodeTurns(messages)
      } else {
        const { messages, hasMore } = readRecentClaudeCodeMessages(filePath, 2000)
        allTurns = parseClaudeCodeTurns(messages)
        hasMoreRaw = hasMore
      }
    } else if (historyLogExists(dataDir, sessionKey)) {
      // Fallback: read from the shared history log — covers sessions that
      // were created on another backend (e.g. local-llm) and switched to CC.
      const logMessages = readHistoryLog(dataDir, sessionKey)
      allTurns = logMessages.map((m: any) => ({
        role: m.role ?? 'user',
        content: typeof m.content === 'string' ? m.content : '',
        timestamp: m.timestamp ?? 0,
        workItems: [],
        thinkingBlocks: []
      }))
    } else {
      return { turns: [], hasMore: false }
    }

    // Apply cursor filter
    let filtered = allTurns
    if (opts?.before) {
      filtered = allTurns.filter((t) => t.timestamp < opts.before!)
    }

    // Paginate: take the last `limit` turns
    const limit = opts?.limit ?? (opts?.before ? 50 : filtered.length)
    const hasMore = filtered.length > limit || hasMoreRaw
    const page = filtered.length > limit ? filtered.slice(-limit) : filtered
    const oldestTimestamp = page.length > 0 ? page[0].timestamp : undefined

    return { turns: page, hasMore, oldestTimestamp }
  }

  async function getFullHistory(sessionKey: string): Promise<ParsedTurn[]> {
    const filePath = sessionFilePath(sessionKey)
    if (filePath && fs.existsSync(filePath)) {
      const messages = readAllClaudeCodeMessages(filePath)
      return parseClaudeCodeTurns(messages)
    }
    // Fallback: read from the shared history log when no CC session file exists.
    if (historyLogExists(dataDir, sessionKey)) {
      const logMessages = readHistoryLog(dataDir, sessionKey)
      return logMessages.map((m: any) => ({
        role: m.role ?? 'user',
        content: typeof m.content === 'string' ? m.content : '',
        timestamp: m.timestamp ?? 0,
        workItems: [],
        thinkingBlocks: []
      }))
    }
    return []
  }

  /**
   * Load archived conversation history: the turns older than the live
   * history, from the pre-recycle JSONL snapshots that the retired session
   * recycle wrote. One page per call, newest first, read with async I/O
   * (`pageArchivedTurns`): one session's snapshots can sum to gigabytes.
   */
  async function getArchivedHistory(
    sessionKey: string,
    opts?: { before?: number; limit?: number }
  ): Promise<{ turns: ParsedTurn[]; hasMore: boolean; oldestTimestamp?: number; archiveCount: number }> {
    const sk = bareId(sessionKey)
    const state = internal.sessions.get(sk)
    const backendId = state?.backendSessionId ?? sk

    // Primary lookup: archives filed under the current backendSessionId.
    let archives = await listSessionArchives(dataDir, backendId)

    // Secondary: the registry may hold a different backendSessionId (e.g.
    // after machine migration or SDK session rotation). Check that too.
    if (archives.length === 0) {
      const existing = deps.registry?.lookupSession?.(sk)
      if (existing?.backendSessionId && existing.backendSessionId !== backendId) {
        archives = await listSessionArchives(dataDir, existing.backendSessionId)
      }
    }

    if (archives.length === 0) return { turns: [], hasMore: false, archiveCount: 0 }

    // Archived turns end where the live history starts.
    const liveResult = await getHistory(sessionKey)
    const oldestLiveTs = liveResult.turns.reduce(
      (min, t) => (t.timestamp && t.timestamp < min ? t.timestamp : min),
      Infinity
    )

    const { turns, hasMore } = await pageArchivedTurns(archives, {
      before: Math.min(oldestLiveTs, opts?.before ?? Infinity),
      limit: opts?.limit ?? 50,
      parse: (entries) => {
        const normalized: any[] = []
        for (const entry of entries) {
          const msg = normalizeClaudeCodeEntry(entry)
          if (msg) normalized.push(msg)
        }
        return parseClaudeCodeTurns(normalized)
      }
    })
    const oldestTimestamp = turns.length > 0 ? turns[0].timestamp : undefined

    return { turns, hasMore, oldestTimestamp, archiveCount: archives.length }
  }

  /**
   * Resolve the on-disk JSONL for a subagent. The SDK writes subagent files
   * at a nested layout under the parent's session dir:
   *
   *   <projectsDir>/<parent_session_id>/subagents/agent-<agent_id>.jsonl
   *
   * Returns null when the file or the parent linkage isn't available. Called
   * from `sessionFilePath` only when the top-level lookup misses.
   */
  function findSubagentSessionFile(
    childBackendSessionId: string,
    parentBackendSessionId: string,
    sessionCwd: string
  ): string | null {
    const cfgAgentDir = getConfig().agentDir ?? defaultAgentDir(home)
    const candidate = path.join(
      projectsDirForCwd(cfgAgentDir, sessionCwd),
      parentBackendSessionId,
      'subagents',
      `agent-${childBackendSessionId}.jsonl`
    )
    return fs.existsSync(candidate) ? candidate : null
  }

  function sessionFilePath(sessionKey: string): string | null {
    const state = internal.sessions.get(sessionKey)
    // For subagents we must NOT trust `state.sessionFile` — `ensureSessionState`
    // pre-stamps it with the top-level path (`<projectsDir>/<id>.jsonl`), but
    // the SDK actually writes subagent JSONLs nested under the parent. Probe
    // the nested layout first when we have a parent linkage.
    if (state?.parentSessionKey && state?.backendSessionId) {
      const parent = internal.sessions.get(state.parentSessionKey)
      if (parent?.backendSessionId) {
        const nested = findSubagentSessionFile(state.backendSessionId, parent.backendSessionId, parent.cwd ?? state.cwd)
        if (nested) return nested
      }
    }
    // For non-subagent sessions the pre-stamped path is authoritative even
    // before the SDK has written the JSONL — callers (tests, history routes)
    // rely on this to compute where to write or where the file will be.
    if (state?.sessionFile) return state.sessionFile
    if (state?.backendSessionId) {
      const cfgAgentDir = getConfig().agentDir ?? defaultAgentDir(home)
      const topLevel = findSessionFile(projectsDirForCwd(cfgAgentDir, state.cwd), state.backendSessionId)
      if (topLevel) return topLevel
    }
    // Cold-resume path: no in-memory state yet (post-restart, history fetched
    // before any sendMessage). Fall back to the persisted registry record.
    const existing = deps.registry?.lookupSession?.(sessionKey)
    if (existing?.backendSessionFile) return existing.backendSessionFile
    if (existing?.backendSessionId) {
      const cfgAgentDir = getConfig().agentDir ?? defaultAgentDir(home)
      const sessionCwd = existing.cwd ?? getConfig().cwd ?? process.cwd()
      const topLevel = findSessionFile(projectsDirForCwd(cfgAgentDir, sessionCwd), existing.backendSessionId)
      if (topLevel) return topLevel
      // Cold-resume subagent fallback — look up the parent in the registry
      // and probe the same nested layout.
      if (existing.parentSessionKey) {
        const parentRec = deps.registry?.lookupSession?.(existing.parentSessionKey)
        if (parentRec?.backendSessionId) {
          const nested = findSubagentSessionFile(
            existing.backendSessionId,
            parentRec.backendSessionId,
            parentRec.cwd ?? sessionCwd
          )
          if (nested) return nested
        }
      }
    }
    return null
  }

  async function listSessions(filter?: { kind?: SessionKind; parentKey?: string }): Promise<SessionSummary[]> {
    const out: SessionSummary[] = []
    for (const state of internal.sessions.values()) {
      // Bare-UUID scheme: the key no longer encodes kind. A session with a
      // recorded parent is a subagent; everything else is a thread.
      const kind: SessionKind = state.parentSessionKey ? 'subagent' : 'thread'
      if (filter?.kind && filter.kind !== kind) continue
      if (filter?.parentKey && state.parentSessionKey !== filter.parentKey) continue
      let lastActivity = 0
      if (state.sessionFile) {
        try {
          lastActivity = fs.statSync(state.sessionFile).mtimeMs
        } catch {
          /* JSONL not yet written */
        }
      }
      if (!lastActivity) {
        const active = activeSessions?.get(state.sessionKey)
        lastActivity = active?.lastAssistantMessageAt ?? active?.lastTransitionAt ?? Date.now()
      }
      out.push({
        key: state.sessionKey,
        backendSessionId: state.backendSessionId,
        kind,
        label: state.label,
        lastActivity,
        agentStatus: listedStatus(state),
        parentKey: state.parentSessionKey,
        ...(state.cwd ? { cwd: state.cwd } : {}),
        ...(state.run?.startedAt ? { startedAt: state.run.startedAt } : {})
      })
    }
    return out
  }

  /** sessionKey → ms timestamp of the JSONL's last write. Falls back to
   * `lastUsage`-bearing turns and finally session-state writes so a session
   * with no JSONL yet still reports *something* fresh. */
  async function getActivityMap(): Promise<Map<string, number>> {
    const map = new Map<string, number>()
    for (const state of internal.sessions.values()) {
      let ts = 0
      if (state.sessionFile) {
        try {
          ts = fs.statSync(state.sessionFile).mtimeMs
        } catch {
          /* JSONL not yet written */
        }
      }
      if (!ts) {
        // No JSONL? Fall back to the active-sessions snapshot for live work.
        const active = activeSessions?.get(state.sessionKey)
        ts = active?.lastAssistantMessageAt ?? active?.lastTransitionAt ?? 0
      }
      if (!ts) continue
      map.set(state.sessionKey, ts)
      // Also index by thread key shape so callers don't have to translate.
      if (state.sessionKey === 'agent:main:main') {
        map.set('main', ts)
      } else if (state.sessionKey.startsWith('agent:main:thread:')) {
        map.set(state.sessionKey.slice('agent:main:thread:'.length), ts)
      }
    }
    return map
  }

  /** A run that ended its turn to wait on background tasks is idle but not
   *  finished: it still owes its parent a message, so it lists as waiting. */
  function listedStatus(state: ClaudeSessionState): string {
    return state.run && !state.run.done && state.agentStatus === 'idle' ? 'waiting' : state.agentStatus
  }

  async function listSubagents(parentKey?: string): Promise<SubagentSummary[]> {
    const out: SubagentSummary[] = []
    for (const state of internal.sessions.values()) {
      if (!state.parentSessionKey) continue
      if (parentKey && state.parentSessionKey !== parentKey) continue
      let lastActivity = 0
      if (state.sessionFile) {
        try {
          lastActivity = fs.statSync(state.sessionFile).mtimeMs
        } catch {
          /* JSONL not yet written — fall through to active-sessions snapshot */
        }
      }
      if (!lastActivity) {
        const active = activeSessions?.get(state.sessionKey)
        lastActivity = active?.lastAssistantMessageAt ?? active?.lastTransitionAt ?? Date.now()
      }
      out.push({
        sessionKey: state.sessionKey,
        label: state.label ?? state.backendSessionId.slice(0, 8),
        status: listedStatus(state),
        lastActivity
      })
    }
    return out
  }

  async function getSessionMeta(sessionKey: string): Promise<SessionMeta | null> {
    const state = internal.sessions.get(sessionKey)
    if (!state) return null
    // `totalTokens` = tokens currently filling the context window (what the
    // UI divides by `contextTokens` for the usage bar). For Anthropic that's
    // input + cache_read + cache_creation on the LAST API CALL (the full
    // prompt size for that call). Output tokens leave the window after the
    // turn and are exposed separately.
    //
    // IMPORTANT: `state.lastUsage` contains the SDK's ACCUMULATED usage
    // across all API calls in one agentic turn (tool-use loop). A turn with
    // 50 tool calls accumulates ~50× the actual context fill. We must read
    // the last API call's usage from the JSONL instead.
    let filled = 0
    let inputTokens = 0
    let outputTokens = 0
    if (state.sessionFile && fs.existsSync(state.sessionFile)) {
      const latest = latestUsageFromFile(state.sessionFile)
      inputTokens = latest.inputTokens
      filled = latest.inputTokens + latest.cacheRead + latest.cacheWrite
      outputTokens = latest.outputTokens
    } else if (state.lastUsage) {
      // No JSONL yet (session just created) — fall back to SDK usage.
      inputTokens = state.lastUsage.inputTokens ?? 0
      filled =
        inputTokens + (state.lastUsage.cacheReadInputTokens ?? 0) + (state.lastUsage.cacheCreationInputTokens ?? 0)
      outputTokens = state.lastUsage.outputTokens ?? 0
    }
    return {
      sessionKey,
      model: state.model,
      modelProvider: PROVIDER,
      contextTokens: state.contextWindow ?? contextWindowFor(state.model),
      totalTokens: filled,
      inputTokens,
      outputTokens,
      compactionCount: state.compactionCount ?? 0,
      thinkingLevel: null,
      reasoningEffort: state.effort,
      task: null,
      label: state.label ?? null,
      parentKey: state.parentSessionKey ?? null,
      backendSessionId: state.backendSessionId ?? null,
      backendSessionFile: state.sessionFile ?? null,
      backendKind: KIND
    }
  }

  /** Layer 1 filter telemetry for one session. Feeds the Sovereign UI's
   *  Service Health "Context Management" row. */
  async function getContextManagementStatus(sessionKey: string): Promise<ContextManagementStatus | null> {
    const state = internal.sessions.get(sessionKey)
    if (!state) return null
    return { filter: state.contextFilter?.stats() ?? null }
  }

  /** Query MCP server connection status for a Claude Code session.
   *  The SDK's `mcpServerStatus()` returns an array of `{name, status}`.
   *  Falls back to config-derived server names with 'unknown'. */
  async function getMcpStatus(sessionKey: string): Promise<import('@sovereign/core').McpServerStatus[]> {
    const state = internal.sessions.get(sessionKey)
    if (!state) return []
    const mcpServers = resolveMcpServers({ sessionKey, cwd: state.cwd })
    const serverNames = Object.keys(mcpServers)
    if (!state.liveQuery?.mcpServerStatus) {
      // No live query or SDK build lacks mcpServerStatus — report unknown
      return serverNames.map((name) => ({ name, status: 'unknown' as const }))
    }
    try {
      const sdkStatus = await state.liveQuery.mcpServerStatus()
      if (Array.isArray(sdkStatus)) {
        // SDK returns [{name, status: 'connected'|'failed'|'needs-auth'|'pending'|'disabled'}]
        // Map to our simpler three-state model
        return sdkStatus.map((entry: { name: string; status: string }) => {
          const status =
            entry.status === 'connected'
              ? ('connected' as const)
              : entry.status === 'failed' || entry.status === 'disabled'
                ? ('disconnected' as const)
                : ('unknown' as const)
          return { name: entry.name, status }
        })
      }
    } catch {
      // mcpServerStatus() threw — fall through to unknown
    }
    return serverNames.map((name) => ({ name, status: 'unknown' as const }))
  }

  /** Reconnect MCP servers for a Claude Code session.
   *  Uses per-server `reconnectMcpServer()` or `setMcpServers()` re-registration.
   *  Never restarts the session. */
  async function reconnectMcp(sessionKey: string): Promise<{ reconnected: string[]; failed: string[] }> {
    const state = internal.sessions.get(sessionKey)
    if (!state) return { reconnected: [], failed: [] }
    const mcpServers = resolveMcpServers({ sessionKey, cwd: state.cwd })
    const serverNames = Object.keys(mcpServers)

    // Strategy 1: per-server reconnect via SDK (most targeted)
    if (state.liveQuery?.reconnectMcpServer) {
      const reconnected: string[] = []
      const failed: string[] = []
      for (const name of serverNames) {
        try {
          await state.liveQuery.reconnectMcpServer(name)
          reconnected.push(name)
        } catch {
          failed.push(name)
        }
      }
      return { reconnected, failed }
    }

    // Strategy 2: force full MCP re-registration (same as post-compaction)
    if (state.liveQuery?.setMcpServers) {
      try {
        await state.liveQuery.setMcpServers(mcpServers)
        return { reconnected: serverNames, failed: [] }
      } catch {
        return { reconnected: [], failed: serverNames }
      }
    }

    // No live query — session idle. MCP will re-establish on next sendMessage
    // when startSessionLoop passes resolveMcpServers() to the SDK.
    return { reconnected: [], failed: [] }
  }

  async function setSessionModel(sessionKey: string, provider: string, model: string) {
    // Accept empty provider as a shortcut for "anthropic" so the UI can pass
    // bare aliases when callers haven't reconciled the prefix yet.
    const effectiveProvider = provider || PROVIDER
    if (effectiveProvider !== PROVIDER) {
      throw new Error(`claude-code: only ${PROVIDER} provider is supported (got ${provider})`)
    }
    const state = sessionStateFor(sessionKey)
    state.model = bareModelName(model)
    // Persist so the choice survives a Sovereign restart.
    const existing = deps.registry?.lookupSession?.(sessionKey)
    if (existing) {
      const threadKey = sessionKey.startsWith('agent:main:thread:')
        ? sessionKey.slice('agent:main:thread:'.length)
        : sessionKey
      persistRegistry(state, threadKey, existing.orgId)
    }
    // rehydrate() reads the state store, not the registry — without this an
    // idle session reverts to its old model on the next restart.
    persistState(state)
    // If the session has a live query, switch the running session to the new
    // model immediately so the next user turn uses it without requiring a
    // session restart.
    if (state.liveQuery) {
      try {
        await state.liveQuery.setModel(state.model ?? undefined)
      } catch {
        /* SDK may not support setModel in this build; the change still takes
           effect when a new session loop starts. */
      }
    }
  }

  async function listAvailableModels() {
    // Return `provider/model` form to match the rest of Sovereign (routes
    // that split on '/'). The UI's `selectedModel` derived from
    // `getSessionMeta` (`${modelProvider}/${model}`) only lines up with the
    // dropdown options when these are prefixed too — otherwise the current
    // model never appears as the selected option.
    const staticCatalog: ModelCatalogEntry[] = MODEL_CATALOG.flatMap((c) =>
      c.versions.map((v) => ({
        id: `${PROVIDER}/${v.id}`,
        provider: PROVIDER,
        family: c.family,
        familyLabel: c.familyLabel,
        version: v.version,
        versionLabel: v.versionLabel
      }))
    )

    // When LiteLLM is configured, augment the static catalog with models
    // reported by the proxy. Proxy models that share an id with a static entry
    // are de-duplicated (static wins — it carries richer family/version data).
    const cfg = getConfig()
    const dynamicModels = cfg.litellm ? await fetchLiteLlmModels(cfg.litellm.url) : []
    const staticIds = new Set(staticCatalog.map((e) => e.id))
    const catalog: ModelCatalogEntry[] = [...staticCatalog, ...dynamicModels.filter((e) => !staticIds.has(e.id))]

    return {
      models: catalog.map((e) => e.id),
      defaultModel: (() => {
        const model = cfg.defaultModel ?? DEFAULT_MODEL_FALLBACK
        return `${PROVIDER}/${bareModelName(model)}`
      })(),
      catalog
    }
  }

  async function setSessionEffort(sessionKey: string, effort: ReasoningEffort) {
    if (!REASONING_EFFORTS.includes(effort)) {
      throw new Error(`claude-code: unknown reasoning effort "${effort}"`)
    }
    const state = sessionStateFor(sessionKey)
    state.effort = effort
    // Persist so the choice survives a Sovereign restart.
    const existing = deps.registry?.lookupSession?.(sessionKey)
    if (existing) {
      const threadKey = sessionKey.startsWith('agent:main:thread:')
        ? sessionKey.slice('agent:main:thread:'.length)
        : sessionKey
      persistRegistry(state, threadKey, existing.orgId)
    }
    persistState(state)
    // Best-effort mid-session apply. The SDK only honours `low|medium|high|xhigh`
    // via setSettings — `max` takes effect on the next session loop.
    if (state.liveQuery?.setSettings && effort !== 'max') {
      try {
        await state.liveQuery.setSettings({ effortLevel: effort })
      } catch {
        /* SDK may not expose setSettings in this build; the change still
           takes effect when a new session loop starts. */
      }
    }
  }

  async function setSessionContextWindow(sessionKey: string, contextWindow: number | undefined) {
    const state = sessionStateFor(sessionKey)
    state.contextWindow = contextWindow
    const existing = deps.registry?.lookupSession?.(sessionKey)
    if (existing) {
      const threadKey = sessionKey.startsWith('agent:main:thread:')
        ? sessionKey.slice('agent:main:thread:'.length)
        : sessionKey
      persistRegistry(state, threadKey, existing.orgId)
    }
    persistState(state)
  }

  async function listAvailableEfforts() {
    return {
      efforts: [...REASONING_EFFORTS] as ReasoningEffort[],
      defaultEffort: DEFAULT_REASONING_EFFORT
    }
  }

  async function getContextBudget(sessionKey: string): Promise<ContextBudget | null> {
    const state = internal.sessions.get(sessionKey)
    if (!state) return null
    let usage = state.lastUsage
    if (!usage && state.sessionFile && fs.existsSync(state.sessionFile)) {
      // Fallback to the LAST turn's usage from the JSONL (not cumulative sum).
      const fromFile = latestUsageFromFile(state.sessionFile)
      usage = {
        inputTokens: fromFile.inputTokens,
        outputTokens: fromFile.outputTokens,
        cacheReadInputTokens: fromFile.cacheRead,
        cacheCreationInputTokens: fromFile.cacheWrite,
        totalCostUsd: fromFile.costUsd
      }
    }
    if (!usage) return null
    // Context fill = input + cacheRead + cacheCreate (matches getSessionMeta
    // and recordContextFill — single source of truth).
    const filled = (usage.inputTokens ?? 0) + (usage.cacheReadInputTokens ?? 0) + (usage.cacheCreationInputTokens ?? 0)
    return {
      source: 'sovereign',
      generatedAt: Date.now(),
      provider: 'anthropic',
      model: state.model ?? undefined,
      workspaceDir: state.cwd,
      systemPrompt: { chars: 0 },
      session: { contextTokens: filled },
      fileContents: undefined,
      disabledTools: [],
      disabledSkills: [],
      tools: { listChars: 0, schemaChars: 0, entries: [] },
      skills: { promptChars: 0, entries: [] }
    } as ContextBudget
  }

  /** Record the session's context fill (the last API call's prompt) for the
   *  metrics, after each completed turn. */
  function recordContextFill(state: ClaudeSessionState): void {
    if (!deps.metrics) return
    const maxTokens = state.contextWindow ?? contextWindowFor(state.model)
    if (maxTokens <= 0) return
    // The JSONL's last API call, not `state.lastUsage`: that one sums every
    // call of the turn's tool loop, N times the fill for N tool uses.
    let filled = 0
    if (state.sessionFile && fs.existsSync(state.sessionFile)) {
      const latest = latestUsageFromFile(state.sessionFile)
      filled = latest.inputTokens + latest.cacheRead + latest.cacheWrite
    } else if (state.lastUsage) {
      filled =
        (state.lastUsage.inputTokens ?? 0) +
        (state.lastUsage.cacheReadInputTokens ?? 0) +
        (state.lastUsage.cacheCreationInputTokens ?? 0)
    }
    if (filled <= 0) return
    deps.metrics.recordContextSnapshot({
      ts: Date.now(),
      sessionKey: state.sessionKey,
      backendKind: 'claude-code',
      model: state.model ?? 'unknown',
      totalTokens: filled,
      contextWindow: maxTokens,
      fillPercent: (filled / maxTokens) * 100
    })
  }

  /**
   * agents_spawn: run a task as an independent child session (its own CLI
   * process, slim context, fixed tools — see subagent-runner.ts). Returns the
   * child key at once; the parent receives one message when the run ends
   * (`subagent.completed` / `subagent.failed` with `parentMessage`).
   */
  async function spawnSubagent(parentSessionKey: string, opts: SpawnSubagentOptions): Promise<string> {
    const parentState = internal.sessions.get(parentSessionKey)
    if (!parentState) throw new Error(`claude-code: parent session ${parentSessionKey} unknown`)
    if (parentState.parentSessionKey) throw new Error('agents_spawn: a subagent cannot spawn subagents')
    const running = [...internal.sessions.values()].filter(
      (s) => s.parentSessionKey === parentSessionKey && s.run && !s.run.done
    ).length
    if (running >= MAX_SUBAGENTS_PER_PARENT) {
      throw new Error(
        `agents_spawn: ${running} subagents already run for this thread (max ${MAX_SUBAGENTS_PER_PARENT}); wait for one to finish`
      )
    }
    const cwd = path.resolve(opts.cwd?.replace(/^~(?=\/|$)/, home) || path.join(home, 'workspaces'))
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`agents_spawn: cwd ${cwd} is not a directory`)
    }

    const childKey = randomUUID()
    const childState = ensureSessionState({
      sessionKey: childKey,
      backendSessionId: childKey,
      cwd,
      model: opts.model?.model ?? parentState.model ?? undefined,
      label: opts.label ?? opts.task.slice(0, 60),
      parentSessionKey,
      harness: opts.harness
    })
    const run: SubagentRun = { startedAt: Date.now() }
    const timeoutMs = opts.timeoutMs ?? SUBAGENT_TIMEOUT_MS
    run.timer = setTimeout(
      () => finishRun(childState, `timed out after ${Math.max(1, Math.round(timeoutMs / 60_000))} min`, 'timed-out'),
      timeoutMs
    )
    run.timer.unref?.()
    childState.run = run
    persistRegistry(childState, childKey)
    persistState(childState)
    internal.subagentToParent.set(childKey, parentSessionKey)

    emitter.emit('session.info', { sessionKey: childKey, label: childState.label, history: [] })
    emitter.emit('subagent.spawned', {
      parentKey: parentSessionKey,
      childKey,
      task: opts.task,
      label: childState.label ?? opts.task
    })
    sendMessage(childKey, opts.task).catch((err) => {
      emitter.emit('chat.error', { sessionKey: childKey, error: String(err) })
      finishRun(childState, String(err))
    })
    return childKey
  }

  /** agents_stop: end a running child; the parent gets a failure message. */
  async function stopSubagent(childKey: string): Promise<void> {
    const state = internal.sessions.get(childKey)
    if (!state?.run) throw new Error(`agents_stop: ${childKey} is not an agents_spawn subagent`)
    finishRun(state, 'stopped by the parent', 'stopped')
  }

  function getSessionFilePath(sessionKey: string): string | null {
    return sessionFilePath(sessionKey)
  }

  function getDeviceInfo(): DeviceInfo {
    return {
      backendKind: KIND,
      deviceId: 'local',
      connectionStatus: internal.connectionStatus
    }
  }

  // Helper used by `path` join above for sessionFilePath fallback.
  void path

  const backend: ClaudeCodeBackend = {
    kind: KIND,
    connect,
    disconnect,
    status,
    sendMessage,
    appendContext,
    abort,
    createSession,
    getHistory,
    getFullHistory,
    getArchivedHistory,
    on: emitter.on,
    off: emitter.off,
    listSessions,
    listSubagents,
    getSessionMeta,
    getContextManagementStatus,
    getMcpStatus,
    reconnectMcp,
    setSessionModel,
    listAvailableModels,
    setSessionEffort,
    setSessionContextWindow,
    listAvailableEfforts,
    getContextBudget,
    spawnSubagent,
    stopSubagent,
    getSessionFilePath,
    getActivityMap,
    getDeviceInfo,
    flushState() {
      sessionStateStore.flush()
    }
  }

  return backend
}
