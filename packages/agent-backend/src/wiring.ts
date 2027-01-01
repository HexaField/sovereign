// Composition root for the agent-backend layer. Builds the routing backend,
// the Sovereign MCP server, the cron service, and the per-org tool policy —
// returning concrete refs the entry point binds to chat/threads/scheduler.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  harnessNameForBackendKind,
  threadBackendKindFor,
  type EventBus,
  type AgentBackendKind,
  type ModelLock,
  type ThreadInfo
} from '@sovereign/core'
import { createModelLock, localModelRef, routeModelRef, type LocalModelConfig } from './model-lock.js'
import type { ConfigStore, HarnessProfile, LocalModelServer, ModelEndpoint } from '@sovereign/config'
import { createBackend } from './factory.js'
import { routingAsBackend } from './routing-as-backend.js'
import { createSessionsRegistry } from '@sovereign/primitives'
import { createActiveSessions, type ActiveSessions } from './active-sessions.js'
import {
  createClaudeCodeBackend,
  claudeCodeConfigGetter,
  createAskUserQuestionStore,
  type ClaudeCodeBackend,
  type AskUserQuestionStore
} from './claude-code/index.js'
import {
  createSovereignMcpServer,
  createCallMcpServer,
  createForgeMcpServer,
  SUBAGENT_SOVEREIGN_TOOLS
} from './mcp/index.js'
import { createLocalLlmBackend, localLlmConfigGetter } from './local-llm/index.js'
import { createServedModels, onLocalPort } from './local-llm/served-models.js'
import { createEndpointModels } from './harness/endpoint-models.js'
import { createMetricsAccumulator, type MetricsAccumulator } from './metrics.js'
import { buildSovereignMcpDeps, type SubagentDefaults } from './mcp-deps.js'
import { createEmbeddingsService } from './embeddings-service.js'
import { createHarnessBackend } from './harness/backend.js'
import { createHarnessRunner } from './harness/runner.js'
import { createHarnessSlots } from './harness/spawn.js'
import { createAgentRoutes, type AgentRoutes, type AgentRoutesConfig } from './harness/route.js'
import { createAcpThreadBackend } from './harness/thread.js'
import { sessionMcpSpecs, type McpRole } from './mcp/servers.js'
import { forgeRethinkShape } from './harness/forge-rethink.js'
import { callSessionOf, tileOfThread } from './call-session.js'
import { createCronService, type CronService } from '@sovereign/scheduler'
import type { Scheduler } from '@sovereign/scheduler'
import type { OrgManager } from '@sovereign/orgs'
import type { MembraneManager } from '@sovereign/membranes'
import type { ThreadManager } from '@sovereign/threads'
import type { PlanningService } from '@sovereign/planning'
import type { IssueTracker } from '@sovereign/issues'
import type { MeetingsService } from '@sovereign/meetings'
import type { Notifications } from '@sovereign/notifications'
import type { BrowserService } from '@sovereign/browser'
import type { SessionsRegistry } from '@sovereign/primitives'
import type { AgentBackend } from '@sovereign/core'
import type { RoutingBackend } from './factory.js'

export interface AgentBackendWiringInput {
  bus: EventBus
  dataDir: string
  /** Sovereign config dir — threaded to the Claude Code adapter for config-rooted resources. */
  configDir?: string
  configStore: ConfigStore
  scheduler: Scheduler
  orgManager: OrgManager
  /**
   * Optional. When provided alongside `threadManager`, each Claude Code
   * session gets the membrane's `CONTEXT.md` after the global personality
   * in its system prompt. Missing manager (or missing thread/membrane)
   * is a silent no-op — sessions still run with just the global
   * personality.
   */
  membraneManager?: MembraneManager
  /** Optional. Used together with `membraneManager` to resolve session → thread → membrane. */
  threadManager?: ThreadManager
  planningService: PlanningService
  issueTracker: IssueTracker
  meetingsService: MeetingsService
  notificationsModule: Notifications
  browserService: BrowserService
  /** This server's own origin: the MCP endpoints agent sessions connect back to (`serverOrigin`). */
  sovereignOrigin: () => string
  /** Presence-thread integration. When set, the seven presence_* MCP tools
   *  are registered. Sourced from `@sovereign/presence`. */
  presence?: import('./mcp/mcp-server.js').PresenceMcpDeps
  /** Task service. When set, the eight task_* MCP tools are registered. */
  tasks?: import('./mcp/mcp-server.js').TaskMcpDeps
  /** PR watcher. Its methods are bound later; when set, the pr_watch* MCP tools are registered. */
  prWatch?: import('./mcp/mcp-server.js').PrWatchMcpDeps
  /** Forge rethink runner. Its methods are bound later; the forge_* tools appear in forge-rethink threads. */
  forge?: import('./mcp/forge-tools.js').ForgeMcpDeps
  /** Forge decisions. Bound later; decision_open / decision_close appear in every thread from then on. */
  decisions?: import('./mcp/decision-tools.js').DecisionMcpDeps
  /** Forge actions. Bound later; action_list / action_open / action_update / action_done appear in every thread from then on. */
  actions?: import('./mcp/action-tools.js').ActionMcpDeps
  /** Goal feed, read-only. Bound only when `goals.enabled`; goal_list appears in every thread from then on. */
  goals?: import('./mcp/goal-tools.js').GoalMcpDeps
  /** Local image generation (image_generate); the tool is in every thread and each call checks config imageGen.enabled. */
  imageGen?: import('./image-gen/image-gen.js').ImageGenToolDeps
  /** Path to PRESENCE_INTERNAL.md — appended to the session prompt for the
   *  internal presence thread only. */
  presenceInternalFile?: string
  /** Path to PRESENCE_GATEWAY.md — appended to the session prompt for the
   *  gateway presence thread only. */
  presenceGatewayFile?: string
  /** Path to PRESENCE_MEMORY.md — appended to the session prompt for the
   *  presence thread only. */
  presenceMemoryFile?: string
}

export interface AgentBackendWiringResult {
  /** Who holds each local model. Absent without a thread manager. */
  modelLock?: ModelLock
  routingBackend: RoutingBackend
  backend: AgentBackend
  cronService: CronService
  claudeCodeBackend: ClaudeCodeBackend | undefined
  sessionsRegistry: SessionsRegistry
  activeSessions: ActiveSessions
  sovereignMcpServer: import('@anthropic-ai/claude-agent-sdk').McpSdkServerConfigWithInstance
  /** Creates a fresh McpServer instance bound to the same live deps — use for per-session HTTP transport.
   *  When `callerSessionKey` is provided, the instance's `currentSessionKey()` returns that fixed key,
   *  giving each MCP HTTP session reliable thread attribution without a global variable. */
  createSovereignMcpInstance: (callerSessionKey?: string) => import('@modelcontextprotocol/sdk/server/mcp.js').McpServer
  /** Creates a filtered McpServer instance exposing only the 5 subagent-safe tools (browser + embeddings). */
  createSubagentMcpInstance: () => import('@modelcontextprotocol/sdk/server/mcp.js').McpServer
  /** The forge_* tools alone, for a Forge rethink thread on a harness (`/api/mcp/forge?session=`); empty for any other thread. */
  createForgeMcpInstance: (callerSessionKey: string) => import('@modelcontextprotocol/sdk/server/mcp.js').McpServer
  /** Registry of pending Claude Code `AskUserQuestion` calls awaiting user submission. */
  askUserQuestionStore: AskUserQuestionStore
  /** Agent routes for the thread settings: catalogue, availability, route to profile. */
  agentRoutes: AgentRoutes
  /** Shared metrics accumulator — tool calls, compactions, context snapshots. */
  metrics: MetricsAccumulator
}

function makeToolPolicy(orgManager: OrgManager) {
  return async ({ toolName, orgId }: { toolName: string; orgId?: string }) => {
    if (!orgId) return { decision: 'allow' as const }
    let cfg: Record<string, unknown> | null = null
    try {
      cfg = orgManager.getOrgConfig(orgId) as Record<string, unknown>
    } catch {
      return { decision: 'allow' as const }
    }
    const agentCfg = (cfg?.agent ?? {}) as Record<string, unknown>
    const allow = Array.isArray(agentCfg.toolAllowlist) ? (agentCfg.toolAllowlist as string[]) : null
    const deny = Array.isArray(agentCfg.toolDenylist) ? (agentCfg.toolDenylist as string[]) : null
    if (deny && deny.includes(toolName)) {
      return { decision: 'deny' as const, reason: `Tool '${toolName}' is denied by org '${orgId}' policy.` }
    }
    if (allow && allow.length > 0 && !allow.includes(toolName)) {
      return { decision: 'deny' as const, reason: `Tool '${toolName}' is not in org '${orgId}' allowlist.` }
    }
    return { decision: 'allow' as const }
  }
}

/**
 * Sovereign session keys take the form `agent:main:thread:<key>` for
 * threads and `agent:main:main` for the main "ambient" session. Inverse
 * of `deriveSessionKey`.
 */
export function sessionKeyToThreadKey(sessionKey: string): string | undefined {
  // Bare-UUID scheme: a thread session's key IS the Thread.id. Legacy
  // compound forms are coerced for safety. Subagent sessions resolve to a
  // non-thread id, so `threadManager.get()` simply misses and no membrane
  // context is injected for them — which is the desired behaviour.
  if (!sessionKey) return undefined
  if (sessionKey === 'agent:main:main') return 'main'
  if (sessionKey.startsWith('agent:main:subagent:')) return undefined
  const prefix = 'agent:main:thread:'
  if (sessionKey.startsWith(prefix)) return sessionKey.slice(prefix.length)
  return sessionKey
}

/**
 * Build the per-session system-prompt-append resolver from the membrane
 * + thread managers. Returns `undefined` (= no manager wiring) when
 * either input is missing, so the wiring is safe to call even when the
 * membrane layer isn't enabled.
 *
 * Exported for unit testing. Production wiring uses it internally.
 */
export function makeMembraneAppendResolver(
  membraneManager: MembraneManager | undefined,
  threadManager: ThreadManager | undefined
): ((sessionKey: string) => string | undefined) | undefined {
  if (!membraneManager || !threadManager) return undefined
  return (sessionKey: string): string | undefined => {
    const threadKey = sessionKeyToThreadKey(sessionKey)
    if (!threadKey) return undefined
    const thread = threadManager.get(threadKey)
    if (!thread?.membraneId) return undefined
    const ctx = membraneManager.renderContext(thread.membraneId)
    return ctx ?? undefined
  }
}

/**
 * Wraps the membrane append resolver so that presence sessions get extra
 * prompt layers on top of the membrane context:
 *
 *  - **Internal thread** — PRESENCE_INTERNAL.md + PRESENCE_MEMORY.md + health summary
 *  - **Gateway thread**  — PRESENCE_GATEWAY.md
 *
 * See plans/presence-thread-spec.md (R3).
 *
 * The health summary injects startup service status into the internal
 * thread so the LLM knows which services are available without probing.
 */
export function makePresenceAwareAppendResolver(
  membraneManager: MembraneManager | undefined,
  threadManager: ThreadManager | undefined,
  presence: {
    internalThreadId(): string | null
    gatewayThreadId(): string | null
    internalFile?: string
    gatewayFile?: string
    memoryFile?: string
  },
  /** Late-bound resolver for global subagent defaults (resolved at call time,
   *  not wiring time, so config changes take effect without a restart). */
  getSubagentDefaults?: () => { backend?: string | null; model?: string | null; harness?: string | null },
  /** Late-bound resolver for the configured harness profiles — maps the legacy
   *  backend-kind fields to the profile whose adapter matches. */
  getHarnessProfiles?: () => Record<string, { adapter: string }>
): ((sessionKey: string) => string | undefined) | undefined {
  const base = makeMembraneAppendResolver(membraneManager, threadManager)
  return (sessionKey: string): string | undefined => {
    const parts: string[] = []
    const baseAppend = base?.(sessionKey)
    if (baseAppend) parts.push(baseAppend)
    const threadKey = sessionKeyToThreadKey(sessionKey)
    const internalId = presence.internalThreadId()
    const gatewayId = presence.gatewayThreadId()

    // Internal thread gets its own file + memory.
    if (threadKey && internalId && threadKey === internalId) {
      if (presence.internalFile) {
        try {
          const txt = fs.readFileSync(presence.internalFile, 'utf-8').trim()
          if (txt) parts.push(txt)
        } catch {
          /* missing — skip silently */
        }
      }
      if (presence.memoryFile) {
        try {
          const txt = fs.readFileSync(presence.memoryFile, 'utf-8').trim()
          if (txt) parts.push(`# Presence memory\n\n${txt}`)
        } catch {
          /* missing — skip silently */
        }
      }
    }

    // Gateway thread gets its own file.
    if (threadKey && gatewayId && threadKey === gatewayId && presence.gatewayFile) {
      try {
        const txt = fs.readFileSync(presence.gatewayFile, 'utf-8').trim()
        if (txt) parts.push(txt)
      } catch {
        /* missing — skip silently */
      }
    }

    // Subagent routing — inject when thread or global config specifies
    // subagent routing so the model knows its subagents get routed.
    if (threadKey && threadManager) {
      const thread = threadManager.get(threadKey)
      const defaults = getSubagentDefaults?.()
      const profiles = getHarnessProfiles?.() ?? {}
      const effHarness =
        thread?.subagentHarness ??
        harnessNameForBackendKind(thread?.subagentBackend, profiles) ??
        defaults?.harness ??
        harnessNameForBackendKind(defaults?.backend, profiles)
      const effModel = thread?.subagentModel ?? defaults?.model
      if (effHarness || effModel) {
        const lines: string[] = ['# Subagent Routing Configuration']
        const source =
          thread?.subagentHarness || thread?.subagentBackend || thread?.subagentModel ? 'per-thread' : 'global default'
        lines.push(
          `This thread has ${source} subagent routing configured, as it stood when this session started. It governs Sovereign's \`agents_spawn\`, the way to delegate work to a subagent, when the call names no harness or model.`
        )
        if (effHarness) {
          lines.push(`- \`agents_spawn\` harness: \`${effHarness}\``)
        }
        if (effModel) {
          lines.push(`- \`agents_spawn\` model: \`${effModel}\``)
        }
        lines.push(
          "Priority: the call's `harness` and `model` > the thread's subagent setting > the global default > claude. A setting changed after this session started applies, but this text does not show it: the `agents_spawn` result names the harness and model each run uses."
        )
        parts.push(lines.join('\n'))
      }
    }

    return parts.length > 0 ? parts.join('\n\n') : undefined
  }
}

/** The thread a session works for: itself, or the thread its chain of parent sessions starts at. */
export function rootThreadId(
  sessionKey: string,
  registry: { getBySession(key: string): { parentSessionKey?: string } | null | undefined },
  threads: { get(id: string): unknown }
): string {
  let key = sessionKey
  // Bounded, so a cycle in stored records cannot hang a turn.
  for (let hops = 0; hops < 8; hops++) {
    const id = sessionKeyToThreadKey(key) ?? key
    if (threads.get(id)) return id
    const parent = registry.getBySession(key)?.parentSessionKey
    if (!parent) break
    key = parent
  }
  return sessionKeyToThreadKey(sessionKey) ?? sessionKey
}

export function wireAgentBackend(input: AgentBackendWiringInput): AgentBackendWiringResult {
  const {
    bus,
    dataDir,
    configStore,
    scheduler,
    orgManager,
    membraneManager,
    threadManager,
    planningService,
    issueTracker,
    meetingsService,
    notificationsModule,
    browserService
  } = input

  // Forward declarations so the MCP deps can reach cronService + claudeCode
  // by closure once they exist. Resolved before any MCP tool fires.
  let cronService!: CronService
  let claudeCodeBackend: ClaudeCodeBackend | undefined
  let routingBackend!: RoutingBackend

  const metrics = createMetricsAccumulator()
  const sessionsRegistry = createSessionsRegistry(dataDir)
  const activeSessions = createActiveSessions({ dataDir })
  const askUserQuestionStore = createAskUserQuestionStore(bus)
  // Global subagent defaults — thread config still takes priority. Read from
  // the config store on every call, so a config change applies to the next spawn.
  const subagentDefaults = (): SubagentDefaults => ({
    backend: configStore.get<string>('agentBackend.subagentDefaults.backend') ?? undefined,
    model: configStore.get<string>('agentBackend.subagentDefaults.model') ?? undefined,
    timeoutMinutes: configStore.get<number>('agentBackend.subagentDefaults.timeoutMinutes') ?? undefined,
    harness: configStore.get<string>('agentBackend.subagentDefaults.harness') ?? undefined
  })

  // Embeddings — local vector search over on-machine content. The service
  // initialises lazily (db opens on first tool call, not at boot).
  const embeddingsService = createEmbeddingsService({ dataDir: input.dataDir })

  // agents_spawn with a non-claude harness profile (Devin, Codex, OpenCode, Pi):
  // CLI runs that routing serves as subagent sessions (harness/backend.ts), so
  // their cards, views and parent messages are a Claude subagent's.
  // A session with no parent runs only under a thread the UI shows: the backends
  // refuse any other key, so nothing can start or resume a hidden session.
  // Without a thread manager (tests, embedded uses) there is nothing to check against.
  const threadManagerForGuard = input.threadManager
  // An ended ephemeral thread (a finished call) is no thread: its session takes no more turns.
  const isThread = threadManagerForGuard
    ? (key: string) => {
        const t = threadManagerForGuard.get(key)
        return !!t && !(t.ephemeral && t.archived)
      }
    : undefined

  const harnessProfiles = () => configStore.get<Record<string, HarnessProfile>>('agentBackend.harnesses') ?? {}
  // One config for every harness: the configured MCP servers (and the code server's org edit roots) come from it.
  const orgRoots = () => orgManager.listOrgs().map((o) => o.path)
  const harnessClaudeConfig = claudeCodeConfigGetter(configStore, dataDir, input.configDir, orgRoots)
  // One counter for a profile's maxConcurrent across one-shot runs and ACP thread processes.
  const harnessSlots = createHarnessSlots()
  // An ACP-capable profile (devin, opencode, pi: adapter declares threadCapable) gets the
  // thread backend without a config entry: 'acp' is never user-enabled, it is
  // served whenever such a profile exists.
  const acpProfilesExist = () => Object.values(harnessProfiles()).some((p) => threadBackendKindFor(p) === 'acp')
  /** A session's MCP set by role, in the neutral form: harness processes and local-LLM sessions. */
  const mcpSpecs = (role: McpRole, opts: { cwd?: string; sessionKey?: string }) =>
    sessionMcpSpecs(role, {
      configured: harnessClaudeConfig().mcpServers ?? {},
      ...opts,
      origin: input.sovereignOrigin(),
      claudeJsonPath: `${process.env.HOME ?? ''}/.claude.json`
    })
  const harnessRunner = createHarnessRunner({
    dataDir,
    home: process.env.HOME ?? '',
    configDir: input.configDir,
    profiles: harnessProfiles,
    endpoints: () => configStore.get<Record<string, ModelEndpoint>>('agentBackend.endpoints') ?? {},
    secret: (name) => configStore.getSecret(name) || undefined,
    mcpServers: mcpSpecs,
    activeSessions,
    slots: harnessSlots
  })

  // The unlocked `localModels` servers can change model, so what they serve is
  // read from them rather than from the endpoint lists in config.
  const servedModels = createServedModels({
    managed: (url) =>
      onLocalPort(
        url,
        (configStore.get<LocalModelServer[]>('localModels.servers') ?? [])
          .filter((s) => !s.protected)
          .map((s) => s.port)
      )
  })
  const localLlmConfig = localLlmConfigGetter(configStore, dataDir)
  const servedLocalLlmConfig = () => {
    const cfg = localLlmConfig()
    return { ...cfg, endpoints: servedModels.overlay(cfg.endpoints) }
  }
  const refreshServed = () => servedModels.refresh(localLlmConfig().endpoints)
  const endpointModels = createEndpointModels({ secret: (name) => configStore.getSecret(name) || undefined })
  bus.on('local-models.changed', async () => {
    servedModels.invalidate()
    endpointModels.invalidate()
    await refreshServed()
  })
  void refreshServed()

  // Agent routes (thread settings): the catalogue and what each route can run on, read live.
  const agentRoutes = createAgentRoutes({
    config: () => {
      const cfg = configStore.get<AgentRoutesConfig>('agentBackend') ?? {}
      const endpoints = cfg.localLlm?.endpoints
      return endpoints ? { ...cfg, localLlm: { ...cfg.localLlm!, endpoints: servedModels.overlay(endpoints) } } : cfg
    },
    endpointModels,
    beforeRefresh: refreshServed,
    home: process.env.HOME ?? '',
    dataDir,
    ...(input.configDir ? { configDir: input.configDir } : {}),
    hasSecret: (name) => !!configStore.getSecret(name),
    secret: (name) => configStore.getSecret(name) || undefined,
    membraneFolders: (id) =>
      (input.membraneManager?.getMembrane(id)?.workspaceIds ?? []).flatMap(
        (orgId) => orgManager.getOrg(orgId)?.path ?? []
      )
  })

  // One thread per local model. The lock reads the route each thread runs on, and
  // `beforeTurn` below checks it wherever a turn starts.
  const localModels = (): LocalModelConfig => ({
    localLlm: servedLocalLlmConfig(),
    endpoints: configStore.get<Record<string, ModelEndpoint>>('agentBackend.endpoints') ?? {}
  })
  const modelLock = threadManager
    ? createModelLock({
        dataDir,
        bus,
        threads: threadManager,
        refOf: (thread) => {
          const harness =
            thread.harness ??
            harnessNameForBackendKind(
              sessionsRegistry.getByThread(thread.id)?.backendKind ??
                configStore.get<AgentBackendKind>('agentBackend.default'),
              harnessProfiles()
            )
          const { route } = agentRoutes.current({ ...thread, harness } as ThreadInfo, 'thread')
          return routeModelRef(route, agentRoutes.catalogue(), localModels())
        },
        refOfRun: (run) => localModelRef(run, localModels())
      })
    : undefined

  const backendKindOf = (key: string) => sessionsRegistry.getBySession(key)?.backendKind
  const sharedMcpDeps = buildSovereignMcpDeps({
    bus,
    ...(modelLock ? { modelLock } : {}),
    routing: new Proxy({} as any, { get: (_t, p) => (routingBackend as any)[p as any] }),
    cronService: new Proxy({} as any, { get: (_t, p) => (cronService as any)[p as any] }),
    orgManager,
    threadManager,
    planningService,
    issueTracker,
    meetingsService,
    notificationsModule,
    browserService,
    embeddings: embeddingsService,
    subagentDefaults,
    harnesses: {
      runner: harnessRunner,
      profiles: harnessProfiles,
      routeRun: (route) => agentRoutes.run(route),
      running: harnessSlots.running
    },
    ...(input.presence ? { presence: input.presence } : {}),
    ...(input.tasks ? { tasks: input.tasks } : {}),
    ...(input.prWatch ? { prWatch: input.prWatch } : {}),
    ...(input.forge ? { forge: input.forge } : {}),
    ...(input.decisions ? { decisions: input.decisions } : {}),
    ...(input.actions ? { actions: input.actions } : {}),
    ...(input.goals ? { goals: input.goals } : {}),
    ...(input.imageGen ? { imageGen: input.imageGen } : {}),
    skills: {
      // Sovereign's skills (seeded at boot), then Claude Code's: the first root wins a name.
      roots: () => [
        ...(input.configDir ? [path.join(input.configDir, 'skills')] : []),
        path.join(os.homedir(), '.claude', 'skills')
      ],
      backendKindOf
    },
    webSearch: {
      searxngUrl: () => configStore.get<string>('webSearch.searxngUrl') ?? '',
      backendKindOf
    }
  })
  const sovereignMcpServer = createSovereignMcpServer(sharedMcpDeps)

  // Call threads: the call tools, and what a claude session on one is limited to.
  // The presence thread is the gateway thread, as in presence's reply tools.
  const callTools = {
    presenceThreadId: () => input.presence?.gatewayThreadId() ?? null,
    history: (threadId: string, limit: number) => sharedMcpDeps.sessions.history(threadId, limit),
    send: (threadId: string, text: string) => sharedMcpDeps.sessions.send(threadId, text),
    tileOf: (threadId: string) => tileOfThread(threadManager, threadId)
  }
  const callSession = (sessionKey: string) =>
    callSessionOf(sessionKey, {
      threads: threadManager,
      toolProfiles: () => configStore.get('agentBackend.localLlm.toolProfiles'),
      profilePrompts: () => configStore.get('agentBackend.localLlm.profilePrompts')
    })

  // Global personality — ~/.claude/CLAUDE.md, compiled by the personality
  // compiler. Claude Code reads this via its SDK; local-llm reads it via
  // a dep so it gets the same identity/context.
  const home = process.env.HOME ?? ''
  const globalPersonalityPath = home ? `${home}/.claude/CLAUDE.md` : undefined

  const enabledBackends = configStore.get<string[]>('agentBackend.enabled') as AgentBackendKind[]
  const defaultKind = configStore.get<AgentBackendKind>('agentBackend.default')
  const enabled =
    acpProfilesExist() && !enabledBackends.includes('acp')
      ? [...enabledBackends, 'acp' as AgentBackendKind]
      : enabledBackends

  routingBackend = createBackend({
    enabled,
    default: defaultKind,
    registry: sessionsRegistry,
    enabledKinds: () => {
      const current =
        (configStore.get<AgentBackendKind[]>('agentBackend.enabled') as AgentBackendKind[]) ?? enabledBackends
      return acpProfilesExist() && !current.includes('acp') ? [...current, 'acp' as AgentBackendKind] : current
    },
    owners: [createHarnessBackend(harnessRunner)],
    beforeTurn: (sessionKey) => {
      if (!modelLock || !threadManager) return
      const id = rootThreadId(sessionKey, sessionsRegistry, threadManager)
      // A turn of the thread itself takes a free model; a subagent only needs its thread unblocked.
      if (id === (sessionKeyToThreadKey(sessionKey) ?? sessionKey)) modelLock.claim(id)
      else modelLock.check(id)
    },
    factories: {
      'claude-code': () => {
        const cc = createClaudeCodeBackend(harnessClaudeConfig, {
          sovereignMcpServer,
          sovereignOrigin: input.sovereignOrigin,
          callSession,
          isThread,
          registry: {
            upsertSession(record) {
              sessionsRegistry.upsert({ ...record, backendKind: 'claude-code' })
            },
            lookupSession(sessionKey) {
              const existing = sessionsRegistry.getBySession(sessionKey)
              if (!existing || existing.backendKind !== 'claude-code' || !existing.backendSessionId) return null
              return {
                backendSessionId: existing.backendSessionId,
                backendSessionFile: existing.backendSessionFile,
                label: existing.label,
                parentSessionKey: existing.parentSessionKey,
                orgId: existing.orgId,
                cwd: existing.cwd,
                model: existing.model,
                effort: existing.effort,
                contextWindow: existing.contextWindow
              }
            }
          },
          toolPolicy: makeToolPolicy(orgManager),
          activeSessions,
          askUserQuestionStore,
          resolveAppendSystemPrompt: makePresenceAwareAppendResolver(
            membraneManager,
            threadManager,
            {
              internalThreadId: () => input.presence?.internalThreadId() ?? null,
              gatewayThreadId: () => input.presence?.gatewayThreadId() ?? null,
              internalFile: input.presenceInternalFile,
              gatewayFile: input.presenceGatewayFile,
              memoryFile: input.presenceMemoryFile
            },
            subagentDefaults,
            () => configStore.get<Record<string, HarnessProfile>>('agentBackend.harnesses') ?? {}
          ),
          metrics
        })
        claudeCodeBackend = cc
        return cc
      },
      'local-llm': () => {
        return createLocalLlmBackend(servedLocalLlmConfig, {
          refreshEndpoints: refreshServed,
          metrics,
          dataDir,
          isThread,
          registry: {
            upsertSession(record: Record<string, unknown>) {
              sessionsRegistry.upsert({ ...record, backendKind: 'local-llm' } as never)
            },
            lookupSession(sessionKey: string) {
              const existing = sessionsRegistry.getBySession(sessionKey)
              if (!existing || existing.backendKind !== 'local-llm') return null
              return existing
            }
          },
          resolveSystemPromptAppend: makePresenceAwareAppendResolver(
            membraneManager,
            threadManager,
            {
              internalThreadId: () => input.presence?.internalThreadId() ?? null,
              gatewayThreadId: () => input.presence?.gatewayThreadId() ?? null,
              internalFile: input.presenceInternalFile,
              gatewayFile: input.presenceGatewayFile,
              memoryFile: input.presenceMemoryFile
            },
            subagentDefaults,
            () => configStore.get<Record<string, HarnessProfile>>('agentBackend.harnesses') ?? {}
          ),
          subagentPromptFile: input.configDir ? `${input.configDir}/SUBAGENT.md` : undefined,
          globalPersonalityFile: globalPersonalityPath,
          mcpServers: mcpSpecs,
          callSession,
          threadToolProfile: (sessionKey) => threadManager?.get(sessionKey)?.toolProfile,
          // The local endpoint the thread's route names (its provider `local:<id>`).
          threadEndpoint: (sessionKey) => {
            const route = threadManager?.get(sessionKey)?.route
            return route ? agentRoutes.catalogue()[route.provider]?.localLlmEndpoint : undefined
          },
          callTools
        })
      },
      // One ACP thread backend serves every ACP-capable harness profile — the
      // session record names the profile. Enabled implicitly by the profile's
      // existence (see `acpProfilesExist`), never via agentBackend.enabled.
      acp: () =>
        createAcpThreadBackend({
          dataDir,
          home,
          configDir: input.configDir,
          profiles: harnessProfiles,
          endpoints: () => configStore.get<Record<string, ModelEndpoint>>('agentBackend.endpoints') ?? {},
          secret: (name) => configStore.getSecret(name) || undefined,
          mcpServers: mcpSpecs,
          defaultCwd: () => harnessClaudeConfig().cwd || undefined,
          threadHarness: (sessionKey) => threadManager?.get(sessionKey)?.harness,
          threadCwd: (sessionKey) => threadManager?.get(sessionKey)?.cwd,
          // The endpoint the thread's route names, while that route still names the thread's harness.
          threadEndpoint: (sessionKey) => {
            const thread = threadManager?.get(sessionKey)
            const run = thread?.route ? agentRoutes.run(thread.route) : undefined
            return run && run.profile === thread?.harness ? run.endpoint : undefined
          },
          toolProfileOf: (sessionKey) => threadManager?.get(sessionKey)?.toolProfile,
          // A Forge rethink thread: own rules, the forge tools only, a CLI-enforced deny list.
          threadShape: (sessionKey) =>
            input.forge?.membraneOf?.(sessionKey) ? forgeRethinkShape(sessionKey, input.sovereignOrigin()) : undefined,
          registry: {
            upsertSession(record) {
              sessionsRegistry.upsert({ ...record, backendKind: 'acp' })
            },
            lookupSession(sessionKey) {
              const existing = sessionsRegistry.getBySession(sessionKey)
              if (!existing || existing.backendKind !== 'acp') return null
              return existing
            }
          },
          slots: harnessSlots,
          activeSessions,
          isThread
        })
    }
  })

  // ── Cross-backend subagent completion notification ─────────────────
  // When a subagent on one backend (e.g. local-llm) completes, and its
  // parent runs on a different backend (e.g. claude-code), inject a
  // notification into the parent session so the parent model sees the
  // result without polling.
  routingBackend.on('subagent.completed', (data) => {
    if (data.parentMessage) return deliverToParent(data.parentKey, data.parentMessage)
    const parentRecord = sessionsRegistry.getBySession(data.parentKey) ?? sessionsRegistry.getByThread(data.parentKey)
    const childRecord = sessionsRegistry.getBySession(data.childKey) ?? sessionsRegistry.getByThread(data.childKey)
    if (!parentRecord || !childRecord) return
    // Only inject when the backends differ — same-backend completions are
    // already visible to the parent (claude-code via SDK hooks, local-llm
    // via direct transcript access).
    if (parentRecord.backendKind === childRecord.backendKind) return

    const label = childRecord.label ?? data.childKey
    const resultPreview = (data.result ?? '').slice(0, 4000)
    const notification = `[Task completed: ${label}]\n\n${resultPreview}`

    // Use the routing layer to deliver the notification to the parent's backend.
    const parentBackend = routingBackend.forSession(data.parentKey)
    parentBackend.sendMessage(data.parentKey, notification).catch((err) => {
      console.warn(`[wiring] cross-backend subagent notification failed for ${data.parentKey}:`, err)
    })
  })

  routingBackend.on('subagent.failed', (data) => {
    if (data.parentMessage) return deliverToParent(data.parentKey, data.parentMessage)
    const parentRecord = sessionsRegistry.getBySession(data.parentKey) ?? sessionsRegistry.getByThread(data.parentKey)
    const childRecord = sessionsRegistry.getBySession(data.childKey) ?? sessionsRegistry.getByThread(data.childKey)
    if (!parentRecord || !childRecord) return
    if (parentRecord.backendKind === childRecord.backendKind) return

    const label = childRecord.label ?? data.childKey
    const notification = `[Task failed: ${label}]\n\nError: ${data.error}`

    const parentBackend = routingBackend.forSession(data.parentKey)
    parentBackend.sendMessage(data.parentKey, notification).catch((err) => {
      console.warn(`[wiring] cross-backend subagent failure notification failed for ${data.parentKey}:`, err)
    })
  })

  // Cron fires call `injectChatMessage` (resolved lazily so bootstrap can
  // wire `chatModule.handleSend` after this function returns). When unwired,
  // the service falls back to direct routing — preserves test/CI defaults.
  // `opts.kind` (e.g. 'cron') flows through so the chat module can emit a
  // role-correct synthetic chat.turn (system for cron, user otherwise).
  let chatInjector:
    | ((threadId: string, text: string, opts?: { kind?: 'cron' | 'subagent' }) => Promise<void>)
    | undefined
  const pendingParentMessages: Array<[string, string]> = []
  cronService = createCronService({
    routing: routingBackend,
    threadExists: (key) => {
      const thread = input.threadManager?.get(key)
      return !!thread && !thread.archived
    },
    scheduler,
    bus,
    injectChatMessage: (threadId, text, opts) => {
      if (chatInjector) return chatInjector(threadId, text, opts)
      return routingBackend.forSession(threadId).sendMessage(threadId, text)
    }
  })
  // Expose the setter so bootstrap can plug in the chat module after it's
  // constructed without restructuring the existing return shape.
  ;(cronService as any).setInjectChatMessage = (
    fn: ((threadId: string, text: string, opts?: { kind?: 'cron' | 'subagent' }) => Promise<void>) | undefined
  ): void => {
    chatInjector = fn
    for (const [parentKey, text] of pendingParentMessages.splice(0)) deliverToParent(parentKey, text)
  }

  // agents_spawn results enter the parent thread like a cron fire: queued,
  // never interrupting, shown as a system card. Results that arrive before
  // the chat module is wired (a restart notice) wait for it.
  function deliverToParent(parentKey: string, text: string): void {
    // A deleted parent thread: drop the result rather than wake an archived session.
    if (input.threadManager && !input.threadManager.get(parentKey)) {
      console.warn(`[wiring] parent thread ${parentKey} no longer exists — dropping its subagent result`)
      return
    }
    if (!chatInjector) {
      pendingParentMessages.push([parentKey, text])
      return
    }
    chatInjector(parentKey, text, { kind: 'subagent' }).catch((err) =>
      console.warn(`[wiring] subagent result delivery failed for ${parentKey}:`, err)
    )
  }
  // Harness runs a restart cut off: their parents wait for a result, so tell them.
  harnessRunner.recoverInterrupted()

  return {
    routingBackend,
    backend: routingAsBackend(routingBackend),
    cronService,
    claudeCodeBackend,
    sessionsRegistry,
    metrics,
    activeSessions,
    sovereignMcpServer,
    createSovereignMcpInstance: (callerSessionKey?: string) => {
      // A call session gets a server with its call tools and nothing else.
      const call = callerSessionKey ? callSession(callerSessionKey) : undefined
      if (call) {
        const currentThreadId = () => sessionKeyToThreadKey(callerSessionKey!)
        return createCallMcpServer({ ...callTools, currentThreadId }, call.tools).instance
      }
      // When a session key arrives (from ?session= on the HTTP URL), override
      // currentSessionKey so every tool call in this MCP instance sees the
      // correct thread — no global variable, no race.
      const instanceDeps = callerSessionKey
        ? { ...sharedMcpDeps, currentSessionKey: () => callerSessionKey }
        : sharedMcpDeps
      return createSovereignMcpServer(instanceDeps).instance
    },
    createSubagentMcpInstance: () =>
      createSovereignMcpServer(sharedMcpDeps, { include: SUBAGENT_SOVEREIGN_TOOLS }).instance,
    createForgeMcpInstance: (callerSessionKey: string) =>
      createForgeMcpServer({ ...sharedMcpDeps, currentSessionKey: () => callerSessionKey }).instance,
    askUserQuestionStore,
    agentRoutes,
    modelLock
  }
}
