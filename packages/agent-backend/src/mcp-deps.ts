// Build the SovereignToolDeps bag for the Sovereign MCP server. Lives in
// the agent-backend module so the entry point doesn't need to know how each
// MCP tool wires into the underlying services.

import { randomUUID } from 'node:crypto'
import type {
  PresenceMcpDeps,
  EmbeddingsToolDeps,
  TaskMcpDeps,
  PrWatchMcpDeps,
  SovereignToolDeps
} from './mcp/mcp-server.js'
import type { ActionMcpDeps } from './mcp/action-tools.js'
import type { GoalMcpDeps } from './mcp/goal-tools.js'
import type { SkillMcpDeps } from './mcp/skill-tools.js'
import type { WebSearchMcpDeps } from './mcp/web-search-tools.js'
import type { DecisionMcpDeps } from './mcp/decision-tools.js'
import type { ForgeMcpDeps } from './mcp/forge-tools.js'
import type { ImageGenToolDeps } from './image-gen/image-gen.js'
import type { RoutingBackend } from './factory.js'
import type { CronService } from '@sovereign/scheduler'
import type { OrgManager } from '@sovereign/orgs'
import type { PlanningService } from '@sovereign/planning'
import type { IssueTracker } from '@sovereign/issues'
import type { MeetingsService } from '@sovereign/meetings'
import type { Notifications } from '@sovereign/notifications'
import type { BrowserService } from '@sovereign/browser'
import type { AgentRoute, EventBus, ModelLock, ModelRun } from '@sovereign/core'
import { harnessNameForBackendKind, threadBackendKindFor, unwrapThreadId } from '@sovereign/core'
import type { ThreadManager } from '@sovereign/threads'
import { rootThreadId, sessionKeyToThreadKey } from './wiring.js'
import { tileOfThread } from './call-session.js'
import type { HarnessProfile } from '@sovereign/config'
import { MAX_SUBAGENTS_PER_PARENT } from './claude-code/subagent-runner.js'
import type { HarnessRunner } from './harness/runner.js'

/** Global defaults for subagent routing. Thread-level config takes priority
 *  over these; the call's explicit `harness` and `model` take priority over both. */
export interface SubagentDefaults {
  /** @deprecated Legacy backend kind; still read and mapped to a profile name. */
  backend?: string
  model?: string
  /** Wall-clock limit per subagent; unset: the backend's default. */
  timeoutMinutes?: number
  /** The harness profile agents_spawn uses when the call names none; unset: claude. */
  harness?: string
}

export interface SovereignMcpDepsInput {
  bus: EventBus
  routing: RoutingBackend
  cronService: CronService
  orgManager: OrgManager
  planningService: PlanningService
  issueTracker: IssueTracker
  meetingsService: MeetingsService
  notificationsModule: Notifications
  browserService: BrowserService
  /** Thread manager — used by agents.spawn to resolve per-thread subagent
   *  routing config (subagentBackend / subagentModel). */
  threadManager?: ThreadManager
  /** A subagent may not run on a local model another thread holds. */
  modelLock?: ModelLock
  /** Presence-thread integration. When set, registers the seven presence_*
   *  MCP tools. Sourced from `@sovereign/presence` in bootstrap. */
  presence?: PresenceMcpDeps
  /** Global subagent defaults — config `agentBackend.subagentDefaults`, read at
   *  each spawn. The call's explicit choice, then thread-level config, take priority. */
  subagentDefaults?: () => SubagentDefaults
  /** Embeddings service. When set, registers embeddings_search/index/collections/health
   *  tools in both the Claude Code MCP server and the local-llm backend. */
  embeddings?: EmbeddingsToolDeps
  /** Task service. When set, registers the eight task_* MCP tools. */
  tasks?: TaskMcpDeps
  /** PR watcher (pr_watch / pr_watch_list / pr_unwatch), bound later. */
  prWatch?: PrWatchMcpDeps
  /** Forge rethink tools (forge_*), registered in forge-rethink threads only. */
  forge?: ForgeMcpDeps
  /** decision_open / decision_close, in every thread once bound. */
  decisions?: DecisionMcpDeps
  /** action_list / action_open / action_update / action_done, in every thread once bound. */
  actions?: ActionMcpDeps
  /** goal_list (read-only), in every thread once bound; bound only when goals.enabled. */
  goals?: GoalMcpDeps
  /** image_generate, in every thread; each call checks config imageGen.enabled. */
  imageGen?: ImageGenToolDeps
  /** `skill`, for every caller that is not a Claude Code session. */
  skills?: SkillMcpDeps
  /** `web_search`, for every caller that is not a Claude Code session, while config webSearch.searxngUrl is set. */
  webSearch?: WebSearchMcpDeps
  /** Harness profiles (config `agentBackend.harnesses`) and the runner for the
   *  non-claude ones. Unset: only claude runs. */
  harnesses?: {
    runner: Pick<HarnessRunner, 'spawn' | 'list' | 'has' | 'stop' | 'describe'>
    profiles: () => Record<string, HarnessProfile>
    /** The profile, model and endpoint a thread's subagent route runs on (harness/route.ts). */
    routeRun?: (route: AgentRoute) => { profile: string; model: string; endpoint?: string } | undefined
    /** Working runs of a profile: the counter its maxConcurrent applies to. */
    running?: (harness: string) => number
  }
}

export function buildSovereignMcpDeps(input: SovereignMcpDepsInput): SovereignToolDeps {
  const {
    bus,
    routing,
    cronService,
    orgManager,
    planningService,
    issueTracker,
    meetingsService,
    notificationsModule,
    browserService
  } = input

  /** Resolve a user-facing session/thread key to the canonical session key
   *  used by the owning backend. A thread's session key is its bare id, the
   *  key the chat module and the UI use, so the legacy `agent:main:thread:`
   *  form is unwrapped too. The registry wins when it binds the thread to
   *  another key (local-llm). The old fallback re-added the legacy prefix,
   *  which started a second, hidden session for a thread with no session yet. */
  function resolveSessionKey(sessionKey: string): string {
    if (sessionKey === 'main') return 'agent:main:main'
    if (sessionKey.startsWith('agent:') && !sessionKey.startsWith('agent:main:thread:')) return sessionKey
    const id = unwrapThreadId(sessionKey)
    const record = routing.registry.getByThread(id) ?? routing.registry.getBySession(id)
    // A record can still name the legacy form: it resolves to the same bare key.
    // A record left by an old hidden session (no parent, no thread) does not count.
    const threads = input.threadManager
    const orphan = record && threads && !record.parentSessionKey && !threads.get(unwrapThreadId(record.threadKey ?? id))
    if (record && !orphan) return unwrapThreadId(record.sessionKey)
    return completeThreadId(id)
  }

  /** A key shorter than a full id must name exactly one thread: an unknown
   *  short key would otherwise start a hidden second session. Full-length keys
   *  (a thread with no session yet, a subagent) pass through. */
  function completeThreadId(id: string): string {
    const threads = input.threadManager
    if (!threads || threads.get(id) || id.length >= 36) return id
    const matches = threads.list().filter((t) => t.id.startsWith(id))
    if (matches.length === 1) return matches[0].id
    if (matches.length > 1)
      throw new Error(
        `sessions: ${id} matches ${matches.length} threads (${matches.map((t) => t.id).join(', ')}): give the full id`
      )
    throw new Error(`sessions: no thread or session ${id}: give the full thread id (sessions_list)`)
  }

  /** Running subagents: every backend's live children, then the harness runs. */
  async function listAgents(
    parentKey?: string
  ): Promise<Array<{ sessionKey: string; label: string; status: string; task?: string }>> {
    const out: Array<{ sessionKey: string; label: string; status: string; task?: string }> = []
    for (const inst of routing.all()) {
      try {
        const list = await inst.backend.listSubagents(parentKey)
        // Live only: every subagent ever spawned stays registered as idle,
        // and listing them all cost an agent ~270k characters per call.
        for (const s of list)
          if (s.status !== 'idle')
            out.push({ sessionKey: s.sessionKey, label: s.label, status: s.status, task: s.task })
      } catch {
        /* ignore */
      }
    }
    // Routing lists the harness runs too (harness/backend.ts): each run once.
    for (const r of input.harnesses?.runner.list(parentKey) ?? [])
      if (!out.some((s) => s.sessionKey === r.sessionKey))
        out.push({ sessionKey: r.sessionKey, label: r.label, status: r.status, task: r.task })
    return out
  }

  async function sendToSession(sessionKey: string, text: string): Promise<void> {
    const key = resolveSessionKey(sessionKey)
    // This bypasses the chat queue: say who sent it, so the turn it starts reads as
    // started by another thread (the chat module holds it until the session goes busy).
    bus?.emit({
      type: 'chat.message.injected',
      timestamp: new Date().toISOString(),
      source: 'agent-backend',
      payload: { sessionKey: key, via: 'agent', preview: text.slice(0, 200) }
    })
    await routing.forSession(key).sendMessage(key, text)
  }

  /** A new thread by the same manager create as POST /api/threads: with a membrane (named, else the
   *  caller's) the manager gives it the membrane's workspaces. The prompt goes in like sessions_send. */
  async function createThread(opts: { label: string; membrane?: string; prompt?: string; calledBy?: string }) {
    const threads = input.threadManager!
    const membraneId = opts.membrane || (opts.calledBy ? threads.get(opts.calledBy)?.membraneId : undefined)
    const thread = threads.create({ label: opts.label, ...(membraneId ? { membraneId } : {}) })
    if (opts.prompt?.trim()) await sendToSession(thread.id, opts.prompt)
    return { id: thread.id, label: thread.label, membraneId: thread.membraneId }
  }

  return {
    callTiles: { tileOf: (id) => tileOfThread(input.threadManager, id) },
    cron: {
      createUserMessageCron: async (o) => cronService.createUserMessageCron(o),
      list: async (d) => cronService.list(d),
      remove: async (id) => cronService.remove(id)
    },
    sessions: {
      async list(filter) {
        const out: Array<{ key: string; label?: string; kind?: string }> = []
        for (const inst of routing.all()) {
          if (filter?.backendKind && inst.kind !== filter.backendKind) continue
          try {
            const list = await inst.backend.listSessions()
            for (const s of list) out.push({ key: s.key, label: s.label, kind: s.kind })
          } catch {
            /* ignore per-backend errors */
          }
        }
        return out
      },
      send: sendToSession,
      async history(sessionKey, limit) {
        const key = resolveSessionKey(sessionKey)
        const { turns } = await routing.forSession(key).getHistory(key)
        return turns.slice(-(limit ?? 20)).map((t: any) => ({ role: t.role, content: t.content }))
      }
    },
    ...(input.threadManager ? { threads: { create: createThread } } : {}),
    agents: {
      list: listAgents,
      async spawn(parentKey, opts) {
        const defaults = input.subagentDefaults?.()
        const profiles = input.harnesses?.profiles() ?? {}
        const threadKey = sessionKeyToThreadKey(parentKey)
        const thread = threadKey ? input.threadManager?.get(threadKey) : undefined

        // The harness profile is the one selector. Priority:
        //   1. The call's `harness` arg: an explicit choice for this spawn wins
        //   2. The thread's `subagentHarness` (the legacy `subagentBackend`
        //      kind reads as the profile whose adapter matches)
        //   3. `subagentDefaults.harness` (the legacy `subagentDefaults.backend`
        //      maps the same way)
        //   4. 'claude'
        const threadHarness = thread?.subagentHarness ?? harnessNameForBackendKind(thread?.subagentBackend, profiles)
        const defaultHarness = defaults?.harness ?? harnessNameForBackendKind(defaults?.backend, profiles)
        const chosen = opts.harness ?? threadHarness ?? defaultHarness ?? 'claude'
        // A profile at its cap with an overflow profile runs the spawn there instead of queueing it.
        const cap = profiles[chosen]?.maxConcurrent
        const overflow = profiles[chosen]?.overflow
        const harness =
          overflow && cap !== undefined && (input.harnesses?.running?.(chosen) ?? 0) >= cap ? overflow : chosen
        const profile = profiles[harness]
        // 'claude' always resolves, profile configured or not — it is the
        // built-in subagent (a profile may still tune its model).
        if (!profile && harness !== 'claude') {
          const names = Object.keys(profiles)
          throw new Error(`agents_spawn: unknown harness ${harness} (configured: ${names.join(', ') || 'claude'})`)
        }
        // One limit across every harness: Claude children and harness runs alike.
        const running = (await listAgents(parentKey)).length
        if (running >= MAX_SUBAGENTS_PER_PARENT) {
          throw new Error(
            `agents_spawn: ${running} subagents already run for this thread (max ${MAX_SUBAGENTS_PER_PARENT}); wait for one to finish`
          )
        }
        const kind = threadBackendKindFor(profile) ?? (harness === 'claude' ? 'claude-code' : null)
        // The thread's subagent route (thread settings) names the version and,
        // for a harness that talks to an endpoint, the provider's endpoint.
        const routed =
          thread?.subagentRoute && thread.subagentHarness === harness
            ? input.harnesses?.routeRun?.(thread.subagentRoute)
            : undefined
        const route = routed?.profile === harness ? routed : undefined
        // Another thread's local model is refused: a spawn never takes a model over.
        const checkModel = (run: ModelRun) =>
          input.modelLock?.checkRun(
            input.threadManager && rootThreadId(parentKey, routing.registry, input.threadManager),
            run
          )
        // An ACP-capable adapter (devin) still spawns one-shot subagent runs
        // through the harness runner — 'acp' is the *thread* kind it maps to.
        if (!kind || kind === 'acp') {
          // Other harnesses run their own models: the thread's and the global Claude routing do not apply.
          if (!input.harnesses) throw new Error(`agents_spawn: harness ${harness} needs the harness runner`)
          const endpoint = route?.endpoint ?? profile?.endpoint
          checkModel({
            adapter: profile!.adapter,
            model: opts.model || route?.model || profile?.model || '',
            ...(endpoint ? { endpoint } : {})
          })
          const sessionKey = await input.harnesses.runner.spawn(parentKey, {
            harness,
            ...(opts.harness ? { requestedHarness: opts.harness } : {}),
            task: opts.task,
            cwd: opts.cwd,
            label: opts.label,
            ...(opts.model ? { model: opts.model } : route ? { model: route.model } : {}),
            ...(route?.endpoint ? { endpoint: route.endpoint } : {}),
            ...(defaults?.timeoutMinutes ? { timeoutMs: defaults.timeoutMinutes * 60_000 } : {})
          })
          const model = input.harnesses.runner.list(parentKey).find((r) => r.sessionKey === sessionKey)?.model
          return { sessionKey, harness, ...(model ? { model } : {}) }
        }
        const backend = routing.forKind(kind)
        if (!backend) throw new Error(`agents_spawn: backend "${kind}" not enabled`)
        if (!backend.spawnSubagent) throw new Error('agents_spawn: backend does not support subagent spawn')

        // Model: the call's > the thread's > the global default's > the profile's > the parent's model.
        // A configured model goes with its configured harness: it applies when that names no harness or this one.
        const effectiveModel =
          opts.model ||
          (!threadHarness || threadHarness === harness ? thread?.subagentModel : undefined) ||
          (!defaultHarness || defaultHarness === harness ? defaults?.model : undefined) ||
          profile?.model
        if (kind === 'local-llm') checkModel({ adapter: 'local-llm', model: effectiveModel ?? '' })
        const childKey = await backend.spawnSubagent(parentKey, {
          task: opts.task,
          cwd: opts.cwd,
          label: opts.label,
          harness,
          ...(effectiveModel ? { model: { provider: '', model: effectiveModel } } : {}),
          ...(defaults?.timeoutMinutes ? { timeoutMs: defaults.timeoutMinutes * 60_000 } : {})
        })
        return { sessionKey: childKey, harness, ...(effectiveModel ? { model: effectiveModel } : {}) }
      },
      async stop(sessionKey) {
        if (input.harnesses?.runner.has(sessionKey)) return input.harnesses.runner.stop(sessionKey)
        const backend = routing.forSession(sessionKey)
        if (!backend.stopSubagent) throw new Error('agents_stop: backend does not support stopping subagents')
        await backend.stopSubagent(sessionKey)
      },
      harnesses() {
        return input.harnesses?.runner.describe() ?? []
      }
    },
    notifications: {
      send(opts) {
        const id = randomUUID()
        // A calling thread names itself, so a reader of the notification can
        // open it. The agent's own `entityId` stands only for another caller.
        const record = opts.sessionKey ? routing.registry.getBySession(opts.sessionKey) : undefined
        const caller = unwrapThreadId(record?.threadKey ?? opts.sessionKey ?? '')
        const thread = caller ? input.threadManager?.get(caller) : undefined
        notificationsModule.send({
          id,
          timestamp: new Date().toISOString(),
          severity: (opts.severity as 'info' | 'warning' | 'error' | 'critical') ?? 'info',
          title: opts.title,
          body: opts.body ?? '',
          source: 'sovereign-agent',
          read: false,
          dismissed: false,
          ...(thread ? { entityType: 'thread' as const, entityId: thread.id } : { entityId: opts.entityId })
        })
        return { id }
      }
    },
    planning: {
      async createIssue(o) {
        const result = await planningService.createIssue(o.orgId, {
          remote: o.remote,
          projectId: o.projectId,
          title: o.title,
          body: o.body,
          labels: o.labels,
          assignees: o.assignees
        })
        return {
          id: result.issue.id,
          orgId: result.issue.orgId,
          projectId: result.issue.projectId,
          title: result.issue.title
        }
      },
      async updateIssue(o) {
        const updated = await issueTracker.update(o.orgId, o.projectId, o.issueId, {
          title: o.title,
          body: o.body,
          state: o.state,
          labels: o.labels
        })
        return {
          id: updated.id,
          orgId: updated.orgId,
          projectId: updated.projectId,
          title: updated.title,
          state: updated.state
        }
      }
    },
    orgs: {
      list() {
        return orgManager.listOrgs().map((o: any) => ({ id: o.id, name: o.name, path: o.path }))
      }
    },
    meetings: {
      async list(orgId, limit) {
        const list = await meetingsService.list(orgId, { limit: limit ?? 20 })
        return list.map((m: any) => ({ id: m.id, title: m.title, createdAt: m.createdAt }))
      },
      async read(orgId, id) {
        const m = await meetingsService.get(orgId, id)
        if (!m) return null
        return {
          id: m.id,
          title: m.title,
          transcript: m.transcript?.text,
          summary: m.summary?.text
        }
      }
    },
    browser: {
      async open(o) {
        return browserService.open(o)
      },
      async act(sid, action, opts) {
        return browserService.act(sid, action, opts)
      },
      async close(sid) {
        return browserService.close(sid)
      }
    },
    currentSessionKey() {
      // Base implementation returns undefined. Per-session overrides are injected
      // by createSovereignMcpInstance (Claude Code HTTP path) or by the local-llm
      // executor setting activeLocalSession before each turn.
      return undefined
    },
    ...(input.presence ? { presence: input.presence } : {}),
    ...(input.embeddings ? { embeddings: input.embeddings } : {}),
    ...(input.tasks ? { tasks: input.tasks } : {}),
    ...(input.prWatch ? { prWatch: input.prWatch } : {}),
    ...(input.forge ? { forge: input.forge } : {}),
    ...(input.decisions ? { decisions: input.decisions } : {}),
    ...(input.actions ? { actions: input.actions } : {}),
    ...(input.goals ? { goals: input.goals } : {}),
    ...(input.imageGen ? { imageGen: input.imageGen } : {}),
    ...(input.skills ? { skills: input.skills } : {}),
    ...(input.webSearch ? { webSearch: input.webSearch } : {})
  }
}
