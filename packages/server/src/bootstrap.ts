// Sovereign server bootstrap — instantiates every module, mounts routes, and
// returns the handles the entry point needs for shutdown.
//
// The entry point owns transport (HTTP/WS), config loading, and the listen
// call — everything else lives here so `index.ts` stays at a glance.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type express from 'express'
import type http from 'node:http'
import type https from 'node:https'
import type { WebSocketServer } from 'ws'
import { harnessNameForBackendKind, prWatchWantsCi, trustedAuthorsOf, type EventBus } from '@sovereign/core'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

import { createScheduler } from '@sovereign/scheduler'
import { createSchedulerRoutes } from '@sovereign/scheduler'
import { createCronMonitor } from '@sovereign/scheduler'
import { registerNotificationsChannel } from '@sovereign/notifications'
import { createOrgManager } from '@sovereign/orgs'
import { createOrgRoutes } from '@sovereign/orgs'
import { getRemotes as getProjectRemotes } from '@sovereign/orgs'
import { createMembraneManager } from '@sovereign/membranes'
import { createMembraneRoutes } from '@sovereign/membranes'
import { createFileService } from '@sovereign/files'
import { createFileRouter } from '@sovereign/files'
import { registerFilesChannel } from '@sovereign/files'
import { createMultiRootFileWatcher } from '@sovereign/files'
import { createGitCli } from '@sovereign/git'
import { createThreadGitRoutes, createRepoTracker } from '@sovereign/git'
import { createScmService, createScmRoutes, registerScmChannel, type ScmPr } from '@sovereign/git'
import { createWorktreeManager } from '@sovereign/worktrees'
import { createCodeIndex, createCodeIndexRouter } from '@sovereign/code-index'
import { mountGraphcoder } from './graphcoder.js'
import { createRethinkThreads } from './forge-rethink-threads.js'
import { createWorktreeRouter } from '@sovereign/worktrees'
import { createConfigRouter } from '@sovereign/config'
import type { ConfigStore, SovereignConfig } from '@sovereign/config'
import { createIssueTracker } from '@sovereign/issues'
import { createRadicleManager } from '@sovereign/radicle'
import { createRadicleRouter } from '@sovereign/radicle'
import { createPlanningService } from '@sovereign/planning'
import { createDraftStore } from '@sovereign/drafts'
import { createDraftRouter } from '@sovereign/drafts'
import { serverOrigin, wireAgentBackend } from '@sovereign/agent-backend'
import { harnessCwdError } from '@sovereign/agent-backend'
import { createPersonalityCompiler } from '@sovereign/agent-backend'
import { resumeActiveSessions } from '@sovereign/agent-backend'
import { createVoiceLlmClients } from './voice-llm.js'
import type {
  TaskMcpDeps,
  PrWatchMcpDeps,
  DecisionMcpDeps,
  ActionMcpDeps,
  GoalMcpDeps,
  ForgeMcpDeps
} from '@sovereign/agent-backend'
import { usageSinceFromFile, createImageQueue } from '@sovereign/agent-backend'
import { createThreadManager } from '@sovereign/threads'
import { createChatModule } from '@sovereign/chat'
import { createChatRoutes } from '@sovereign/chat'
import { registerChatWs } from '@sovereign/chat'
import { createThreadRoutes } from '@sovereign/threads'
import { createCallInput } from './call-input.js'
import { registerThreadsWs } from '@sovereign/threads'
import { createForwardHandler } from '@sovereign/threads'
import { createVoiceModule, createVoiceResponse, createSpeakRoute, spokenSummaryMessages } from '@sovereign/voice'
import { createVoiceRoutes } from '@sovereign/voice'
import { registerVoiceStreamChannel } from '@sovereign/voice'
import { createConversationSummary, createConversationSummaryRoutes } from '@sovereign/voice'
import { createSystemModule } from '@sovereign/system'
import { createSystemRoutes, registerEventsChannel } from '@sovereign/system'
import { createHealthHistory } from '@sovereign/system'
import { createDeviceMonitor, createNetworkMonitor } from '@sovereign/system'
import { registerLogsChannel } from '@sovereign/system'
import { createEventStream } from '@sovereign/system'
import { wireBusLogging } from '@sovereign/system'
import { registerDefaultModules } from '@sovereign/system'
import { createLocalModels, createLocalModelsRoutes, registerLocalModelsWs } from '@sovereign/local-models'
import { createNotifications } from '@sovereign/notifications'
import { createEmbeddingsIndexer } from './embeddings-indexer.js'
import { createConceptImpactPort } from './goal-concept-port.js'
import { createFirstUserMessageReader, createRepoCheckouts, startGoalJob } from './goal-wiring.js'
import { embedText } from '@sovereign/embeddings'
import { createNotificationRoutes } from '@sovereign/notifications'
import {
  createPresenceTracker,
  createMuteStore,
  createThreadPresenceRoutes,
  registerPresenceWs,
  wirePresenceOrchestrator
} from '@sovereign/thread-presence'
import { createBrowserService, BrowserUnavailableError } from '@sovereign/browser'
import { createExportRoutes } from './routes/export-pdf.js'
import { createThreadItemRoutes, registerTasksChannel } from './routes/thread-items.js'
import { createThreadReviewRoutes } from './routes/thread-review.js'
import type { ForgeNodeDeps } from './routes/forge-node.js'
import { createPrWatchService, ciOnly } from './pr-watch/service.js'
import { createHazardService } from './hazards/service.js'
import { createForgeRegistry } from '@sovereign/forges'
import {
  createForgeRouter,
  createForgeService,
  createRethinkRouter,
  createRethinkRunner,
  createSystemOneClassifier,
  membraneOfActionId,
  projectOfRepo,
  mountGoalRoutes,
  registerForgeChannel,
  registerGoalChannel,
  startRethinkSchedule,
  type ForgeService,
  type ScopeSource
} from '@sovereign/work-graph'
import { createTimelineRouter, createTimelineService, registerTimelineChannel } from '@sovereign/timeline'
import { createAd4mService, createAuthoredStore, startAuthoredRecorder } from '@sovereign/ad4m'
import { createPresenceModule, createAd4mPoster, createSimpleConversation } from '@sovereign/presence'
import {
  createTaskService,
  createForgePersistence,
  createForgeTaskPort,
  createTaskImporter,
  createTaskRoutes,
  createItemOwnership
} from '@sovereign/tasks'
import { createDashboardRoutes } from './dashboard/routes.js'
import { createMeetingsService } from '@sovereign/meetings'
import { wireStatusAggregator } from './status/wiring.js'
import { createWsHandler } from '@sovereign/primitives'

const execFileAsync = promisify(execFile)

export interface BootstrapInput {
  app: express.Express
  server: http.Server | https.Server
  wss: WebSocketServer
  bus: EventBus
  configDir: string
  dataDir: string
  configStore: ConfigStore
}

export interface BootstrapResult {
  shutdown: () => void
}

const authMiddleware = (_req: any, _res: any, next: any) => next()

export function bootstrapServer(input: BootstrapInput): BootstrapResult {
  const { app, server, wss, bus, configDir, dataDir, configStore } = input
  const wsHandler = createWsHandler(bus)
  const cfg: SovereignConfig = configStore.get()

  // Scheduler + notifications
  const scheduler = createScheduler(bus, dataDir)
  scheduler.init()
  registerNotificationsChannel(wsHandler, bus)

  // Orgs + bootstrap global workspace + per-project services
  const orgManager = createOrgManager(bus, dataDir)
  const globalPath = cfg.workspace.globalPath || path.join(dataDir, 'orgs', '_global')
  if (!orgManager.getOrg('_global')) {
    fs.mkdirSync(globalPath, { recursive: true })
    orgManager.createOrg({ id: '_global', name: 'Global', path: globalPath, provider: 'radicle' })
  }
  try {
    orgManager.autoDetectProjects('_global')
  } catch {
    /* non-fatal */
  }
  app.use('/api', createOrgRoutes(orgManager, authMiddleware))

  // Membranes — social/privacy layer over orgs. Backed by
  // `<dataDir>/membranes.json` (created lazily on first write). Decouples
  // "who can see this" (membrane) from "which git provider hosts this"
  // (org). See `@sovereign/membranes` for the schema.
  const membraneManager = createMembraneManager(bus, dataDir)
  app.use('/api', createMembraneRoutes(membraneManager, authMiddleware))

  const fileService = createFileService(bus)
  const fileProjectResolver = (projectId: string): string => {
    for (const org of orgManager.listOrgs()) {
      const p = orgManager.listProjects(org.id).find((pr) => pr.id === projectId)
      if (p) return p.repoPath
    }
    return projectId
  }
  app.use(
    '/api/files',
    createFileRouter(fileService, undefined, fileProjectResolver, {
      workspaceRoot: cfg.workspace.root,
      workspaceExclude: [dataDir],
      uploadsDir: path.join(dataDir, 'uploads'),
      maxUploadBytes: () => configStore.get<number>('uploads.maxFileMb') * 1024 * 1024,
      getRoots: () => orgManager.listOrgs().map((o) => ({ id: o.id, name: o.name, path: o.path }))
    })
  )
  registerFilesChannel(wsHandler, bus)

  // Watch ALL org roots for file changes, not just the global workspace.
  // Each org path gets its own fs.watch instance via the multi-root watcher.
  const watchRoots = [
    ...new Set(
      orgManager
        .listOrgs()
        .map((o) => o.path)
        .filter((p) => fs.existsSync(p))
    )
  ]
  const fileWatcher = createMultiRootFileWatcher(bus, watchRoots)
  fileWatcher.start()

  // Code index: keeps every codegraph index under the org roots in step with
  // the files on disk, driven by the watcher above. CODEGRAPH_INDEX=off opts out.
  const codeIndex = createCodeIndex({
    bus,
    getOrgRoots: () => orgManager.listOrgs().map((o) => o.path),
    enabled: (process.env.CODEGRAPH_INDEX ?? '').trim().toLowerCase() !== 'off'
  })
  app.use(createCodeIndexRouter(codeIndex, authMiddleware))
  codeIndex.start().catch((err: any) => console.error('[code-index] failed to start:', err?.message ?? err))

  const worktreeManager = createWorktreeManager(bus, dataDir, {
    getProject: (orgId, projectId) => {
      const p = orgManager.getProject(orgId, projectId)
      return p ? { repoPath: p.repoPath, defaultBranch: p.defaultBranch ?? 'main' } : undefined
    }
  })
  app.use(createWorktreeRouter(worktreeManager, authMiddleware))

  // Graphcoder: code structure over the code index. Behind `graphcoder.enabled`,
  // read at boot; off, nothing of it is mounted. On, the Forge gets the
  // structure of each open PR through `graphcoder.structureOf`; the goal job reads the concept impact of merged PRs.
  const graphcoder = mountGraphcoder(app, {
    enabled: cfg.graphcoder.enabled,
    codeIndex,
    dataDir,
    requireAuth: authMiddleware
  })

  // Config router
  app.use('/api/config', createConfigRouter(configStore))
  const getRemotes = (orgId: string, projectId: string) => getProjectRemotes(orgManager, orgId, projectId)
  const issueTracker = createIssueTracker(bus, dataDir, getRemotes)
  const radicleManager = createRadicleManager(bus, dataDir)
  app.use('/api/radicle', createRadicleRouter(radicleManager))

  // Planning + drafts
  const draftStore = createDraftStore(dataDir)
  const planningService = createPlanningService(bus, dataDir, {
    issueTracker,
    listOrgIds: () => orgManager.listOrgs().map((o: any) => o.id),
    draftStore
  })
  app.use(createDraftRouter(draftStore, { issueTracker, getRemotes }))

  // Personality compiler — assembles `~/.claude/CLAUDE.md` as an exact
  // concatenation of the source files listed in `config.personality`. Owns
  // the whole file. Recompiles on (a) source `.md` file changes (via fs.watch)
  // and (b) `config.personality` changes (via configStore.onChange).
  const personalityDir = cfg.personality.sourceDir || cfg.workspace.root
  // Derive outputPath from config, not from HOME — non-production contexts
  // must never write to the production ~/.claude/CLAUDE.md.
  const agentDir = cfg.agentBackend.claudeCode.agentDir || path.join(os.homedir(), '.claude')
  const personalityCompiler = personalityDir
    ? createPersonalityCompiler({
        sourceDir: personalityDir,
        outputPath: path.join(agentDir, 'CLAUDE.md'),
        manifest: { files: cfg.personality.files, separator: cfg.personality.separator }
      })
    : null
  if (personalityCompiler) {
    try {
      personalityCompiler.compile()
    } catch (err: unknown) {
      console.error('[personality] initial compile failed:', (err as Error)?.message ?? err)
    }
    personalityCompiler.start()
    configStore.onChange('personality', () => {
      const next = configStore.get<SovereignConfig['personality']>('personality')
      personalityCompiler.setManifest({ files: next.files, separator: next.separator })
    })
  }
  const threadManager = createThreadManager(bus, dataDir, {
    membraneWorkspaceIds: (id) => membraneManager.getMembrane(id)?.workspaceIds
  })

  // Timeline: one line per thing that happened (forge, CI, turns, subagents,
  // scheduler), from the bus. Started this early so boot-time turns (resume) land too.
  const timeline = createTimelineService({ bus, dataDir, labelOf: (id) => threadManager.get(id)?.label })
  app.use(createTimelineRouter(timeline, authMiddleware))
  registerTimelineChannel(wsHandler, timeline)
  timeline.start()
  // First-boot seed (config-driven via `cfg.seed`). The runtime makes NO
  // standing assumptions about which threads or membranes exist — this just
  // gives a fresh install one usable thread + its membrane. Both pieces are
  // opt-out (empty config value) and idempotent:
  //   • the default membrane is created only if its id is set AND absent;
  //   • the default thread is created only when the registry is EMPTY, so we
  //     never re-mint it once the user has threads of their own (and never
  //     duplicate across boots).
  if (cfg.seed.membraneId && !membraneManager.getMembrane(cfg.seed.membraneId)) {
    membraneManager.createMembrane({
      id: cfg.seed.membraneId,
      name: cfg.seed.membraneName || cfg.seed.membraneId
    })
  }
  if (cfg.seed.threadLabel && threadManager.list().length === 0) {
    threadManager.create({ label: cfg.seed.threadLabel, membraneId: cfg.seed.membraneId || undefined })
  }

  // Voice / Recordings / Meetings (config-driven URLs; hot-reloadable)
  const voiceModule = createVoiceModule(bus, {
    transcribeUrl: cfg.voice.transcribeUrl || undefined,
    ttsUrl: cfg.voice.ttsUrl || undefined,
    // Qwen3-TTS on ROCm iGPU needs up to 90s for cold kernel compilation
    // on unseen tensor shapes. The default 30s kills most first-run synths.
    timeoutMs: 120_000
  })
  configStore.onChange('voice', () => {
    const next = configStore.get<SovereignConfig['voice']>('voice')
    voiceModule.updateConfig({ transcribeUrl: next.transcribeUrl || undefined, ttsUrl: next.ttsUrl || undefined })
  })
  // Late-binding: presenceModule + chatModule create after voice routes,
  // so capture a mutable ref that gets filled once both initialise.
  let voiceForward:
    | ((text: string, opts?: { deviceId?: string; deviceName?: string }) => Promise<{ delivered: boolean }>)
    | undefined
  let voiceGatewayId: (() => string | undefined) | undefined
  app.use(
    createVoiceRoutes(voiceModule, {
      forwardToPresence: (text, opts) => {
        if (!voiceForward) return Promise.resolve({ delivered: false })
        return voiceForward(text, opts)
      }
    })
  )

  const meetingsService = createMeetingsService(bus, dataDir)

  // System / events / notifications / browser
  const logsChannel = registerLogsChannel(wsHandler, bus, dataDir)
  const healthHistory = createHealthHistory()
  const eventStream = createEventStream(bus)
  const notificationsModule = createNotifications(bus, dataDir)
  app.use(createNotificationRoutes(notificationsModule, notificationsModule.pushManager))
  // Browser service degrades gracefully — a missing Chromium warns but never
  // crashes startup. The service itself handles a null executable path, but
  // wrap construction as a safety net against any unforeseen init failure.
  let browserService: ReturnType<typeof createBrowserService>
  try {
    browserService = createBrowserService(dataDir)
  } catch (err) {
    console.error('[browser] service creation failed — browser tools unavailable:', (err as Error)?.message ?? err)
    // Provide a stub that rejects every call with a clear message.
    browserService = {
      async open() {
        throw new Error('browser: service unavailable (init failed)')
      },
      async act() {
        throw new Error('browser: service unavailable (init failed)')
      },
      async close() {},
      list() {
        return []
      },
      async printPdf() {
        throw new BrowserUnavailableError('browser: service unavailable (init failed)')
      },
      async dispose() {}
    }
  }
  app.use(createExportRoutes(browserService))

  let teardownCallInput: () => void = () => {}
  // Who wrote what in AD4M: the waker routes a reply, or a mention soon after a thread wrote in
  // the space, to that thread. Read at each use, so a config change applies to the next wake.
  const ad4mRouting = () => (configStore.get() as SovereignConfig).ad4m.routing
  const ad4mAuthored = createAuthoredStore({
    file: path.join(dataDir, 'ad4m-authored.json'),
    retainMs: () => ad4mRouting().retainMs
  })
  // AD4M integration (optional — only if host configured)
  const ad4mService = cfg.ad4m.host
    ? createAd4mService(
        {
          host: cfg.ad4m.host,
          tokenFile: path.join(dataDir, 'ad4m-token.json'),
          agentName: cfg.identity.agentName,
          wake: () => (configStore.get() as SovereignConfig).ad4m.wake,
          routing: {
            store: ad4mAuthored,
            config: ad4mRouting,
            threadExists: (threadId) => !!threadManager.get(threadId),
            // presenceModule is created below; the waker asks at wake time.
            presenceThread: () => presenceModule.internalThreadId() ?? undefined
          }
        },
        bus,
        notificationsModule
      )
    : undefined

  if (ad4mService) {
    ad4mService.mountRoutes(app)
    startAuthoredRecorder(bus, ad4mAuthored)
  }

  // Boot-time resume summary, populated after the resume sweep finishes.
  // Exposed on /api/dashboard/resume-summary (R19) so the UI can render the
  // "Last restart resumed N sessions" tile.
  let lastResumeReport: {
    at: number
    counts: { tier1: number; tier2: number; tier3: number; invalidated: number }
    total: number
  } | null = null

  // Presence module — owns the two presence threads (internal +
  // gateway), the response tools, and the watch list. Wired
  // before the agent backend so its tools can be registered into the MCP
  // server. The chat handles are swapped in after createChatModule below
  // (deferred, holder pattern). See plans/presence-thread-spec.md.
  const presenceDataDir = path.join(dataDir, 'presence')
  const chatHandleHolder: {
    postAssistantTurn(threadId: string, content: string): void
    sendToThread(threadId: string, text: string, origin: import('@sovereign/core').MessageOrigin): Promise<void>
  } = {
    postAssistantTurn(threadId) {
      console.warn(`[presence] chat sender not yet wired — dropping turn for ${threadId}`)
    },
    async sendToThread(threadId) {
      console.warn(`[presence] chat sender not yet wired — dropping inbound for ${threadId}`)
    }
  }
  const presenceModule = createPresenceModule({
    bus,
    threadManager,
    dataDir: presenceDataDir,
    voice: voiceModule,
    ws: {
      sendBinaryTo: (deviceId: string, channel: string, payload: Buffer) =>
        (wsHandler as any).sendBinaryTo?.(deviceId, channel, payload) ?? false,
      sendTo: (deviceId: string, payload: Record<string, unknown>) =>
        (wsHandler as any).sendTo?.(deviceId, payload) ?? false
    },
    ad4m: ad4mService ? createAd4mPoster(ad4mService.client()) : undefined,
    chat: {
      postAssistantTurn: (t: string, c: string) => chatHandleHolder.postAssistantTurn(t, c),
      sendToThread: (t, text, origin) => chatHandleHolder.sendToThread(t, text, origin)
    },
    autoCreate: true,
    internalLabel: 'presence-internal',
    gatewayLabel: 'presence',
    autoCreateMembraneId: cfg.seed?.membraneId || 'personal'
  })
  // Fill the late-binding ref so voice transcriptions reach the gateway thread.
  // Voice node transcriptions go to the gateway (same as dashboard voice) —
  // the user expects to see their spoken message as a user turn in the main chat.
  voiceGatewayId = () => presenceModule.gatewayThreadId() ?? undefined
  voiceForward = async (text, opts) => {
    const gatewayId = presenceModule.gatewayThreadId()
    if (!gatewayId) return { delivered: false }
    try {
      await chatHandleHolder.sendToThread(gatewayId, text, {
        modality: 'voice',
        ...(opts?.deviceId ? { deviceId: opts.deviceId } : {}),
        ...(opts?.deviceName ? { deviceName: opts.deviceName } : {})
      })
      return { delivered: true }
    } catch (err) {
      console.warn('[voice] gateway forward failed:', (err as Error)?.message)
      return { delivered: false }
    }
  }

  const presenceMcpDeps = {
    internalThreadId: () => presenceModule.internalThreadId(),
    gatewayThreadId: () => presenceModule.gatewayThreadId(),
    tools: presenceModule.tools
  }
  // Presence files live alongside the personality sources in configDir
  // (not hardcoded to HOME — tests must never touch production paths).
  const presenceInternalFile = path.join(configDir, 'PRESENCE_INTERNAL.md')
  const presenceGatewayFile = path.join(configDir, 'PRESENCE_GATEWAY.md')
  const presenceMemoryFile = path.join(configDir, 'PRESENCE_MEMORY.md')

  // ── Task service ────────────────────────────────────────────────────
  // Tasks (and Forge views + related edges) live in the `sovereign-forge`
  // AD4M perspective. Reads come from an in-memory copy; writes go to AD4M,
  // or to <dataDir>/tasks/outbox.jsonl while AD4M is down, replayed in order
  // when it returns. A restart with AD4M down loads <dataDir>/tasks/snapshot.json.
  // Without AD4M configured, the snapshot alone persists them.
  const forgePersistence = createForgePersistence({ ad4m: ad4mService?.client(), dataDir })
  const taskStore = forgePersistence.taskStore
  const taskService = createTaskService({ store: taskStore, bus })
  /** A thread's membrane: the default membrane of tasks it creates. */
  const membraneOfThread = (threadId: string) => threadManager.get(threadId)?.membraneId

  // PR watcher: methods are bound once the chat layer exists (it delivers the
  // notifications); the MCP tools appear from then on.
  const prWatchMcpDeps: PrWatchMcpDeps = {}
  // Forge rethink tools: bound once the forge service exists.
  const forgeMcpDeps: ForgeMcpDeps = {}
  // decision_open / decision_close: bound once the forge service exists.
  const decisionMcpDeps: DecisionMcpDeps = {}
  // action_list / action_open / action_update / action_done: bound once the forge service exists.
  const actionMcpDeps: ActionMcpDeps = {}
  // goal_list (read-only): bound only when the goal job exists (goals.enabled at boot).
  const goalMcpDeps: GoalMcpDeps = {}
  // image_generate: one queue, one job at a time. The result enters the asking thread like a PR watch
  // message: queued, never interrupting a turn, shown as a system card. Config is read at each call and again when a job starts.
  const imageGenConfig = () => configStore.get<SovereignConfig['imageGen']>('imageGen')
  const imageQueue = createImageQueue({
    config: imageGenConfig,
    dataDir,
    notify: async (threadKey, text) => {
      if (!threadManager.get(threadKey)) {
        console.warn(`[image-gen] thread ${threadKey} no longer exists — dropping its image result`)
        return
      }
      await chatModule.handleSend(threadKey, text, undefined, { synthRole: 'system' })
    }
  })
  const imageGenMcpDeps = {
    submit: (req: Parameters<typeof imageQueue.submit>[0]) => imageQueue.submit(req)
  }

  const taskMcpDeps: TaskMcpDeps = {
    create: (opts) =>
      taskService.create({
        ...(opts as any),
        membrane: opts.membrane ?? membraneOfThread(opts.sourceThreadId) ?? null
      }),
    update: (taskId, opts) => taskService.update(taskId, opts as any) as any,
    get: (taskId) => taskService.get(taskId) as any,
    list: (filter) => taskService.list(filter as any) as any,
    link: (parentId, childId, sourceThreadId) => taskService.link(parentId, childId, sourceThreadId),
    unlink: (parentId, childId, sourceThreadId) => taskService.unlink(parentId, childId, sourceThreadId),
    summary: (resolveLabel) => taskService.summary(resolveLabel ?? ((id) => threadManager.get(id)?.label)) as any
  }

  // Agent backend (the only construction cycle)
  const {
    routingBackend,
    backend,
    cronService,
    claudeCodeBackend,
    sessionsRegistry,
    activeSessions,
    createSovereignMcpInstance,
    createSubagentMcpInstance,
    createForgeMcpInstance,
    askUserQuestionStore,
    metrics,
    agentRoutes,
    modelLock
  } = wireAgentBackend({
    bus,
    dataDir,
    configDir,
    // The listening port, so an instance on another port reaches its own MCP endpoints.
    sovereignOrigin: () => serverOrigin(server, () => configStore.get<number>('server.port')),
    configStore,
    scheduler,
    orgManager,
    membraneManager,
    threadManager,
    planningService,
    issueTracker,
    meetingsService,
    notificationsModule,
    browserService,
    presence: presenceMcpDeps,
    tasks: taskMcpDeps,
    prWatch: prWatchMcpDeps,
    forge: forgeMcpDeps,
    decisions: decisionMcpDeps,
    actions: actionMcpDeps,
    goals: goalMcpDeps,
    imageGen: imageGenMcpDeps,
    presenceInternalFile,
    presenceGatewayFile,
    presenceMemoryFile
  })
  app.use(createSchedulerRoutes(scheduler, cronService))

  // Sovereign MCP over Streamable HTTP — session-scoped transport.
  // Each initialize request creates a fresh McpServer + transport pair.
  // Internal agent sessions use in-process injection (no HTTP round-trip).
  // This endpoint serves external MCP clients:
  //   claude mcp add --transport http sovereign http://127.0.0.1:5801/api/mcp
  {
    const sessions = new Map<string, StreamableHTTPServerTransport>()
    const isInit = (body: any) => typeof body === 'object' && body !== null && body.method === 'initialize'

    async function handleMcp(req: any, res: any) {
      const sessionId = req.headers['mcp-session-id'] as string | undefined
      if (sessionId && sessions.has(sessionId)) {
        return sessions.get(sessionId)!.handleRequest(req, res, req.body)
      }
      // Stale or unknown session ID — MCP spec §6.4 requires 404 so the client
      // knows to reinitialize rather than treat the request as malformed (400).
      if (sessionId && !sessions.has(sessionId)) {
        console.warn(`[mcp] Unknown session ${sessionId} — returning 404 so client reinitializes`)
        return res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found — please reinitialize' },
          id: null
        })
      }
      if (!sessionId && isInit(req.body)) {
        // Extract the Sovereign session key from ?session= so each MCP instance
        // has reliable thread attribution without a global variable.
        const callerSessionKey = new URL(req.url, 'http://localhost').searchParams.get('session') ?? undefined
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() })
        const server = createSovereignMcpInstance(callerSessionKey)
        await server.connect(transport)
        transport.onclose = () => {
          if (transport.sessionId) {
            console.log(`[mcp] Session ${transport.sessionId} closed`)
            sessions.delete(transport.sessionId)
          }
        }
        await transport.handleRequest(req, res, req.body)
        if (transport.sessionId) {
          sessions.set(transport.sessionId, transport)
          console.log(`[mcp] Session ${transport.sessionId} initialized (${sessions.size} active)`)
        }
        return
      }
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Bad MCP request — missing session or not initialize' },
        id: null
      })
    }

    app.post('/api/mcp', handleMcp)
    app.get('/api/mcp', handleMcp)
    app.delete('/api/mcp', (req: any, res: any) => {
      const sessionId = req.headers['mcp-session-id'] as string | undefined
      if (sessionId) {
        sessions.get(sessionId)?.close()
        sessions.delete(sessionId)
      }
      res.status(200).end()
    })
    console.log('[sovereign] MCP HTTP endpoint ready at /api/mcp')
  }

  // Scoped Sovereign MCP endpoints:
  // - /api/mcp/subagent: only the 5 tools subagents actually need (browser +
  //   embeddings). Keeps the schema payload small so local-LLM subagents spend
  //   less prefill time on irrelevant tools.
  // - /api/mcp/forge?session=<thread>: the forge_* tools alone, for a Forge
  //   rethink thread on a harness (Devin). Any other thread gets no tools.
  for (const scope of [
    { path: '/api/mcp/subagent', tag: 'mcp/subagent', what: '5 tools', make: () => createSubagentMcpInstance() },
    {
      path: '/api/mcp/forge',
      tag: 'mcp/forge',
      what: 'forge tools of a rethink thread',
      make: (caller?: string) => (caller ? createForgeMcpInstance(caller) : undefined)
    }
  ]) {
    const sessions = new Map<string, StreamableHTTPServerTransport>()
    const isInit = (body: any) => typeof body === 'object' && body !== null && body.method === 'initialize'

    async function handleScopedMcp(req: any, res: any) {
      const sessionId = req.headers['mcp-session-id'] as string | undefined
      if (sessionId && sessions.has(sessionId)) {
        return sessions.get(sessionId)!.handleRequest(req, res, req.body)
      }
      if (sessionId && !sessions.has(sessionId)) {
        console.warn(`[${scope.tag}] Unknown session ${sessionId} — returning 404 so client reinitializes`)
        return res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found — please reinitialize' },
          id: null
        })
      }
      const caller = new URL(req.url, 'http://localhost').searchParams.get('session') ?? undefined
      const server = !sessionId && isInit(req.body) ? scope.make(caller) : undefined
      if (server) {
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() })
        await server.connect(transport)
        transport.onclose = () => {
          if (transport.sessionId) {
            console.log(`[${scope.tag}] Session ${transport.sessionId} closed`)
            sessions.delete(transport.sessionId)
          }
        }
        await transport.handleRequest(req, res, req.body)
        if (transport.sessionId) {
          sessions.set(transport.sessionId, transport)
          console.log(`[${scope.tag}] Session ${transport.sessionId} initialized (${sessions.size} active)`)
        }
        return
      }
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Bad MCP request — missing session or not initialize' },
        id: null
      })
    }

    app.post(scope.path, handleScopedMcp)
    app.get(scope.path, handleScopedMcp)
    app.delete(scope.path, (req: any, res: any) => {
      const sessionId = req.headers['mcp-session-id'] as string | undefined
      if (sessionId) {
        sessions.get(sessionId)?.close()
        sessions.delete(sessionId)
      }
      res.status(200).end()
    })
    console.log(`[sovereign] MCP HTTP endpoint ready at ${scope.path} (${scope.what})`)
  }

  // Chat + threads (after routing/cron exist)
  const chatModule = createChatModule(bus, backend, threadManager, {
    dataDir,
    modelLock,
    wsHandler,
    activeSessions: {
      setInFlight: (sessionKey, info) => activeSessions.setInFlight(sessionKey, info)
    }
  })

  // Wire the deferred chat handles now that chatModule exists.
  //   • postAssistantTurn — used by `presence_reply_text`. Delegates to
  //     chatModule.injectExternalTurn which broadcasts, emits the bus
  //     event (triggering push notifications + digest), touches the
  //     thread's lastActivity, and synthesizes idle status. The turn is
  //     NOT written into the SDK's JSONL (session owns that file).
  //   • sendToThread — used by gateway → internal forwarding
  //     (`presence_internal_send`) and any other surface that wants to
  //     drop a user-typed message into Hex's internal stream with an
  //     explicit origin.
  // See R5 + R7.
  chatHandleHolder.postAssistantTurn = (threadId, content) => {
    chatModule.injectExternalTurn(threadId, content)
  }
  chatHandleHolder.sendToThread = async (threadId, text, origin) => {
    await chatModule.handleSend(threadId, text, undefined, { origin, via: 'agent' })
  }

  // Late-bind importItem and sendPrompt onto taskMcpDeps. These require
  // chatModule, which exists only after the chat layer. An imported PR or
  // issue is then polled by the forge service (tracked items), not here.
  // Because sharedMcpDeps (in wiring.ts) holds a reference to this
  // object, any future MCP server instance picks up these methods when
  // createSovereignMcpInstance builds a fresh tools array per session.
  const taskImporter = createTaskImporter({
    taskService,
    sendToThread: async (threadId, text) => {
      await chatModule.handleSend(threadId, text, undefined, {
        origin: { modality: 'text' as const }
      })
    },
    exec: (cmd, args) => execFileAsync(cmd, args, { maxBuffer: 16 * 1024 * 1024 }),
    // Read live, so a PATCH /api/config applies to the next import
    trustedAuthors: (membrane) =>
      trustedAuthorsOf(configStore.get<SovereignConfig['forge']>('forge')?.trustedAuthors, membrane)
  })
  taskMcpDeps.importItem = async (opts) => {
    const result = await taskImporter.import({
      ...opts,
      membrane: opts.membrane ?? membraneOfThread(opts.threadId ?? opts.sourceThreadId) ?? null
    })
    return result as any
  }

  taskMcpDeps.sendPrompt = async (taskId, prompt) => {
    const task = await taskService.get(taskId)
    if (!task) throw new Error(`Task not found: ${taskId}`)
    if (!task.threadId) throw new Error(`Task ${taskId} has no assigned thread — assign one first.`)
    await chatModule.handleSend(task.threadId, prompt, undefined, {
      origin: { modality: 'text' as const },
      via: 'agent'
    })
  }

  const prWatch = createPrWatchService({
    dataDir,
    bus,
    notify: async (threadKey, text, notifyOpts) => {
      if (!threadManager.get(threadKey)) {
        console.warn(`[pr-watch] thread ${threadKey} no longer exists — dropping its PR watch notification`)
        return
      }
      // Same path as a cron fire: queued, never interrupting, shown as a system card.
      await chatModule.handleSend(threadKey, text, undefined, {
        synthRole: 'system',
        ...(notifyOpts?.replaceKey ? { replaceKey: notifyOpts.replaceKey } : {})
      })
    },
    // The thread's membrane decides whose text a message may carry; read live,
    // so a PATCH /api/config applies to the next poll.
    trustedAuthors: (threadKey) =>
      trustedAuthorsOf(
        configStore.get<SovereignConfig['forge']>('forge')?.trustedAuthors,
        membraneOfThread(threadKey) ?? null
      )
  })
  // One owner thread per GitHub item (@sovereign/tasks ownership.ts): a thread
  // that watches a PR owns its task, and every watch on the item delivers to
  // the task's thread, whoever sets it.
  const itemOwnership = createItemOwnership({
    tasks: taskService,
    watches: prWatch,
    bus,
    // The importer's path, trusted-author check first; no threadId, so no prompt.
    // A ref is a PR; typed input is a URL or owner/repo#n, PR or issue (the importer asks GitHub).
    ensureTask: async (item, owner) => {
      const target =
        typeof item !== 'string'
          ? { url: `https://github.com/${item.repo}/pull/${item.number}` }
          : /^https?:\/\//.test(item.trim())
            ? { url: item.trim() }
            : { ref: item.trim() }
      return (
        await taskImporter.import({ ...target, membrane: membraneOfThread(owner) ?? null, sourceThreadId: owner })
      ).task
    },
    isThread: (id) => Boolean(threadManager.get(id)),
    parentOf: async (key) => {
      for (const inst of routingBackend.all()) {
        const sessions = await inst.backend.listSessions({ kind: 'subagent' }).catch(() => [])
        const s = sessions.find((x) => x.key === key || x.backendSessionId === key)
        if (s?.parentKey) return s.parentKey
      }
      return undefined
    },
    // The PR watch's own delivery path: queued, never interrupting a turn.
    notify: async (threadId, text) => {
      if (!threadManager.get(threadId)) return
      await chatModule.handleSend(threadId, text, undefined, { synthRole: 'system' })
    },
    label: (id) => threadManager.get(id)?.label
  })
  const stopItemOwnership = itemOwnership.start()
  /** Where an owned PR or issue sits in the Forge (`forgeNodeOf`), for the IDE's Work view. */
  const itemForgeNode: ForgeNodeDeps = {
    membraneOf: async (taskId, threadId) =>
      (await taskService.get(taskId))?.membrane ?? membraneOfThread(threadId) ?? null,
    changeOf: (repo, number) => forgeServiceRef?.changeOf(repo, number),
    issueOf: (repo, number) => forgeServiceRef?.issueOf(repo, number)
  }
  // The Work view's take, move and release; 'tasks' WS refreshes it. Its list is the thread review route below.
  app.use(createThreadItemRoutes({ ownership: itemOwnership }))
  const stopTasksChannel = registerTasksChannel(wsHandler, bus)
  prWatchMcpDeps.watch = async (opts) => {
    const result = await prWatch.watch(opts)
    if (opts.target.kind !== 'pr') return result
    const owner = await itemOwnership.claim({ repo: opts.repo, number: opts.target.number }, opts.threadKey)
    if (!owner) return result
    const watch = prWatch.list().find((w) => w.id === result.watch.id) ?? result.watch
    return { ...result, watch, owner }
  }
  prWatchMcpDeps.list = (threadKey) => prWatch.list(threadKey)
  prWatchMcpDeps.unwatch = (id) => prWatch.unwatch(id)
  prWatch.start()

  // Hazard monitor: VicEmergency + CFA for the configured property. Alerts go to
  // the presence thread the same way CI results do, only past the bar in rules.ts.
  const hazards = createHazardService({
    dataDir,
    config: () => configStore.get<SovereignConfig['hazards']>('hazards') ?? cfg.hazards,
    notify: async (text) => {
      const gatewayId = presenceModule.gatewayThreadId()
      if (!gatewayId) throw new Error('no presence thread to alert')
      await chatModule.handleSend(gatewayId, text, undefined, { synthRole: 'system' })
    }
  })
  hazards.start()
  // What the monitor currently holds (alerted items, the district outlook, feed health).
  app.get('/api/hazards', (_req, res) => {
    res.json(hazards.status())
  })

  // Forge (packages/work-graph). Its tasks are the task graph above, through
  // the TaskPort (TaskService for task writes, so task.* events are emitted;
  // the meta store for views and suggested edges). Always
  // running: forge.enabled (hot) gates the membrane syncs and the overlay,
  // while PR and issue tasks no membrane sync reads are polled one by one
  // either way. It starts once both stores have loaded.
  const forgeConfig = () => configStore.get<SovereignConfig['forge']>('forge') ?? cfg.forge
  // Loop 1's decision-model tier (forge.classifier, read per call) and Loop 2's
  // runner: the membrane's forge-rethink thread, the forge_* tools, run reports.
  const forgeClassifier = createSystemOneClassifier({
    config: () => forgeConfig()?.classifier,
    log: (m) => console.warn(`[forge] ${m}`)
  })
  const forgeScope: ScopeSource = {
    getMembrane: (id) => membraneManager.getMembrane(id),
    listMembranes: () => membraneManager.listMembranes(),
    getOrg: (id) => orgManager.getOrg(id),
    listProjects: (orgId) => orgManager.listProjects(orgId)
  }
  const liveThread = (id: string) => {
    const t = threadManager.get(id)
    return t && !t.archived ? t : undefined
  }
  const createMembraneThread = (membrane: string, label: string) =>
    threadManager.create({ label, membraneId: membrane }).id
  // Rethink threads run on forge.rethink.harness (ACP, Devin by default), a new session per run.
  const rethinkThreads = createRethinkThreads({
    harness: () => forgeConfig()?.rethink?.harness ?? 'devin',
    profiles: () => configStore.get<SovereignConfig['agentBackend']['harnesses']>('agentBackend.harnesses') ?? {},
    threads: threadManager,
    workspaceIds: (membrane) => membraneManager.getMembrane(membrane)?.workspaceIds ?? [],
    orgPath: (orgId) => orgManager.getOrg(orgId)?.path,
    routing: routingBackend,
    boundKind: (id) => sessionsRegistry.getByThread(id)?.backendKind,
    chat: chatModule
  })
  let forgeServiceRef: ForgeService | undefined
  const forgeRethink = createRethinkRunner({
    dataDir,
    service: () => {
      if (!forgeServiceRef) throw new Error('forge has not started')
      return forgeServiceRef
    },
    threads: {
      find: (membrane, label) =>
        threadManager.list({ membraneId: membrane }).find((t) => t.label === label && !t.archived)?.id,
      exists: (id) => Boolean(liveThread(id)),
      membraneOf: (id) => liveThread(id)?.membraneId,
      create: (membrane, label) => rethinkThreads.create(membrane, label),
      fresh: (id) => rethinkThreads.fresh(id),
      abort: (id) => rethinkThreads.abort(id),
      label: (id) => liveThread(id)?.label,
      busy: (id) => (liveThread(id)?.agentStatus ?? 'idle') !== 'idle',
      // Like a cron fire: queued, never interrupting, shown as a system card.
      send: async (id, text) => {
        await chatModule.handleSend(id, text, undefined, { synthRole: 'system', via: 'rethink' })
      },
      onStatus: (id, cb) => {
        const h = (d: { threadId?: string; status?: string }) => {
          if (d.threadId === id && d.status) cb(d.status)
        }
        chatModule.chatEvents.on('chat.status', h)
        return () => chatModule.chatEvents.off('chat.status', h)
      }
    },
    drafts: {
      create: (d) => draftStore.create(d)
    },
    projectOf: (membrane, repo) => projectOfRepo(forgeScope, membrane, repo),
    usage: async (threadId, sinceMs) => {
      const key = chatModule.getSessionKeyForThread(threadId) ?? threadId
      const file = routingBackend.forSession(key).getSessionFilePath?.(key)
      if (!file) return undefined
      const u = await usageSinceFromFile(file, sinceMs)
      return {
        tokens: u.added,
        input: u.inputTokens,
        output: u.outputTokens,
        cacheWrite: u.cacheWrite,
        cacheRead: u.cacheRead
      }
    },
    bus
  })
  const forgeService = createForgeService({
    dataDir,
    config: forgeConfig,
    scope: forgeScope,
    forgeRegistry: createForgeRegistry({
      github: forgeConfig().githubToken ? { token: forgeConfig().githubToken } : {},
      ...(forgeConfig().githubApiUrl ? { githubHosts: { 'github.com': { apiUrl: forgeConfig().githubApiUrl } } } : {})
    }),
    tasks: createForgeTaskPort({ service: taskService, meta: forgePersistence.meta }),
    bus,
    threads: {
      createThread: async (membrane, label) => createMembraneThread(membrane, label),
      sendToThread: async (threadId, text) => {
        await chatModule.handleSend(threadId, text, undefined, { origin: { modality: 'text' as const } })
      },
      // Like PR watch: queued, never interrupting, shown as a system card.
      notify: async (threadId, text) => {
        if (!threadManager.get(threadId)) return
        await chatModule.handleSend(threadId, text, undefined, { synthRole: 'system' })
      },
      presence: (threadId) => {
        const t = threadManager.get(threadId)
        return t ? { label: t.label, status: t.agentStatus } : undefined
      }
    },
    classifier: forgeClassifier,
    runRethink: (membrane, digest, opts) => forgeRethink.run(membrane, digest, opts),
    rethinkNotes: (membrane) => forgeRethink.notes(membrane),
    subagents: {
      list: async () => {
        const out: Array<{ key: string; label: string; parentThreadId: string; cwd?: string; startedAt: number }> = []
        for (const inst of routingBackend.all()) {
          const sessions = await inst.backend.listSessions({ kind: 'subagent' }).catch(() => [])
          for (const s of sessions) {
            const st = s.agentStatus ?? 'done'
            if (!s.parentKey || !['running', 'working', 'thinking', 'waiting'].includes(st)) continue
            out.push({
              key: s.key,
              label: s.label ?? s.key.slice(0, 8),
              parentThreadId: s.parentKey,
              ...(s.cwd ? { cwd: s.cwd } : {}),
              startedAt: s.startedAt ?? s.lastActivity ?? Date.now()
            })
          }
        }
        return out
      }
    },
    prWatch: {
      list: () =>
        prWatch.list().map((w) => ({
          threadKey: w.threadKey,
          repo: w.repo,
          target: w.target,
          createdAt: w.createdAt,
          events: w.events,
          // Unset on a watch stored before the fine kinds: the Forge reads it with the old meaning.
          eventsVersion: w.eventsVersion,
          // CI-only watches wait on CI until they end; longer ones until CI reports for the head.
          ciWaiting: prWatchWantsCi(w.events) && (ciOnly(w) || !w.ciDone)
        }))
    },
    ...(graphcoder ? { structureOf: graphcoder.structureOf } : {})
  })
  forgeServiceRef = forgeService
  app.use(createForgeRouter(forgeService, authMiddleware))
  app.use(createRethinkRouter(forgeRethink, authMiddleware))
  registerForgeChannel(wsHandler, bus)
  forgeMcpDeps.membraneOf = (threadId) => forgeRethink.membraneOfThread(threadId)
  forgeMcpDeps.call = (threadId, name, args) => forgeRethink.tool(threadId, name, args)
  // A decision's membrane defaults to the calling thread's; its resolution reaches its thread
  // through the forge service's sendToThread (chatModule.handleSend, as task_send_prompt).
  decisionMcpDeps.open = async (input) => {
    const membrane = input.membrane ?? membraneOfThread(input.createdBy)
    if (!membrane) throw new Error('This thread has no membrane: pass `membrane` (a membrane id) to decision_open.')
    return forgeService.decisions.open(membrane, input)
  }
  decisionMcpDeps.close = (id, resolution) => forgeService.decisions.close(id, resolution)
  // Actions: the same membrane default as decisions. An action id names its membrane, so update and
  // done need only the id; asking about one reaches its thread through the same sendToThread.
  actionMcpDeps.list = async (input) => {
    const membrane = input.membrane ?? membraneOfThread(input.calledBy)
    if (!membrane) throw new Error('This thread has no membrane: pass `membrane` (a membrane id) to action_list.')
    return forgeService.actions.list(membrane, input.status)
  }
  actionMcpDeps.open = async (input) => {
    const membrane = input.membrane ?? membraneOfThread(input.createdBy)
    if (!membrane) throw new Error('This thread has no membrane: pass `membrane` (a membrane id) to action_open.')
    return forgeService.actions.open(membrane, input)
  }
  const actionMembrane = (id: string) => {
    const membrane = membraneOfActionId(id)
    if (!membrane) throw new Error(`Not an action id: ${id}`)
    return membrane
  }
  actionMcpDeps.update = ({ id, ...patch }) => forgeService.actions.update(actionMembrane(id), id, patch)
  actionMcpDeps.done = (id, status, note) => forgeService.actions.close(id, status, note)
  const stopRethinkSchedule = startRethinkSchedule({ scheduler, bus, service: () => forgeService })
  // Goal-state job (goals.enabled; off by default). With it: the read-only /api/goals routes, the `goals` WS channel and
  // the goal_list tool. No write route, because nothing tells a person's request from an agent's yet.
  const goalJob = startGoalJob({
    bus,
    meta: forgePersistence.meta,
    config: {
      get: (key) => configStore.get(key) as never,
      getSecret: (name) => configStore.getSecret(name)
    },
    forge: forgeService,
    scope: forgeScope,
    tasks: { get: async (id) => (await taskService.get(id)) ?? undefined },
    membranes: membraneManager,
    firstUserMessage: createFirstUserMessageReader({
      sessionKeyOf: (threadId) => chatModule.getSessionKeyForThread(threadId),
      history: async (sessionKey) => (await backend.getHistory(sessionKey)).turns
    }),
    embed: (text, prefix) => embedText(text, prefix),
    taskMembrane: async (taskId) => (await taskService.get(taskId))?.membrane ?? undefined,
    // Only with GraphCoder on: a merged PR's concept pages come from its structure of the merge commit.
    ...(graphcoder
      ? {
          concepts: createConceptImpactPort({
            change: (repo, number) => forgeService.changeOf(repo, number),
            checkouts: createRepoCheckouts({ forge: forgeService, scope: forgeScope }),
            git: graphcoder.git,
            structureOf: graphcoder.structureOf,
            log: (m) => console.log(`[goals] ${m}`)
          })
        }
      : {}),
    log: (m) => console.log(`[goals] ${m}`)
  })
  let stopGoalChannel: (() => void) | undefined
  if (goalJob) {
    mountGoalRoutes(
      app,
      {
        history: (membrane, query) => goalJob.service.history(membrane, query),
        cards: (membrane) => goalJob.cards(membrane),
        wake: (membrane) => goalJob.wake(membrane)
      },
      authMiddleware
    )
    stopGoalChannel = registerGoalChannel(wsHandler, bus)
    goalMcpDeps.list = async (input) => {
      const membrane = input.membrane ?? membraneOfThread(input.calledBy)
      if (!membrane) throw new Error('This thread has no membrane: pass `membrane` (a membrane id) to goal_list.')
      return goalJob.cards(membrane)
    }
  }
  void Promise.all([taskStore.settled(), forgePersistence.meta.settled()])
    .then(() => forgeService.start())
    .catch((err) => console.warn('[forge] start failed:', (err as Error).message))

  // Task REST API — serves the client sidebar panel and task detail views.
  app.use(
    createTaskRoutes({
      taskService,
      pollTask: (taskId) => forgeService.pollTask(taskId),
      sendToThread: async (threadId, text) => {
        await chatModule.handleSend(threadId, text, undefined, {
          origin: { modality: 'text' as const }
        })
      },
      resolveLabel: (threadId) => threadManager.get(threadId)?.label,
      importer: taskImporter,
      meta: forgePersistence.meta,
      membraneOf: membraneOfThread
    })
  )

  // AD4M → presence-internal thread injection. Mentions land on the
  // long-lived internal thread with origin metadata so the agent can choose
  // to reply via `presence_reply_ad4m`. The waker emits per-perspective info
  // in `event.payload.context` for the origin envelope. See R7.
  if (ad4mService) {
    bus.on('ad4m.thread.message', async (event) => {
      const { text, context, routed } = event.payload as {
        threadKey: string
        threadLabel: string
        text: string
        /** Set when the waker found the thread that wrote in the space: its own wording of the wake. */
        routed?: { kind: 'explicit' | 'probable'; threadId: string; text: string }
        context?: {
          perspectiveUuid: string
          channelAddress?: string
          messageAddress: string
          body?: string
        }
      }
      const internalId = presenceModule.internalThreadId()
      const origin: import('@sovereign/core').MessageOrigin = {
        modality: 'ad4m',
        ad4m: context
          ? {
              perspectiveUuid: context.perspectiveUuid,
              channelAddress: context.channelAddress ?? '',
              messageAddress: context.messageAddress
            }
          : { perspectiveUuid: '', channelAddress: '', messageAddress: '' }
      }
      // A reply, or a mention soon after a thread wrote in the space, goes to that thread. One that
      // is gone, or a send that fails, falls back to presence-internal: the mention is not lost.
      // (presence-internal itself wrote there: its plain wake below is the right one.)
      if (routed && routed.threadId !== internalId && threadManager.get(routed.threadId)) {
        try {
          await chatModule.handleSend(routed.threadId, routed.text, undefined, { origin })
          return
        } catch (err: unknown) {
          console.error(
            `[ad4m] delivery to thread ${routed.threadId} failed, sending to presence-internal:`,
            (err as Error)?.message
          )
        }
      }
      if (!internalId) {
        console.warn('[ad4m] no presence-internal thread configured — dropping mention')
        return
      }
      try {
        await chatModule.handleSend(internalId, text, undefined, { origin })
      } catch (err: unknown) {
        console.error('[ad4m] presence-internal thread message injection failed:', (err as Error)?.message)
      }
    })
  }

  // Shared by voice response + conversation summary below — both pair a
  // completed turn with recent thread history via the same session lookup.
  const getRecentTurns = async (threadId: string, limit: number): Promise<Array<{ role: string; content: string }>> => {
    const sessionKey = chatModule.getSessionKeyForThread(threadId)
    if (!sessionKey) return []
    try {
      const { turns } = await backend.getHistory(sessionKey, { limit })
      return turns.slice(-limit).map((t: any) => ({ role: t.role ?? 'user', content: t.content ?? '' }))
    } catch {
      return []
    }
  }

  // ── Voice response (auto-TTS for voice-originated messages) ────────
  // Generates immediate spoken acknowledgments and post-response summaries
  // for voice-originated messages using the local-llm for text generation
  // and the configured TTS service for audio synthesis.
  //
  // The `summarizeForSimpleConversation` closure gets wired into the
  // simple-conversation module so text-originated assistant turns receive
  // real LLM summaries instead of truncated raw text.
  let summarizeForSimpleConversation: ((text: string) => Promise<string>) | undefined
  let stopVoiceReplies: (() => void) | undefined
  let stopSimpleConversation: (() => void) | undefined
  const { voiceLlm, summaryLlm } = createVoiceLlmClients(configStore, dataDir)
  {
    const voiceResponse = createVoiceResponse({
      bus,
      dataDir,
      synthesize: (text: string) => voiceModule.synthesize(text),
      synthesizeStream: (text, onChunk, options) =>
        voiceModule.synthesizeStream(
          text,
          (chunk) =>
            onChunk({
              index: chunk.index,
              total: chunk.total,
              sentence: chunk.sentence,
              audio: chunk.audio,
              durationMs: chunk.durationMs,
              done: chunk.done
            }),
          options
        ),
      llm: voiceLlm,
      getRecentTurns,
      sendToDeviceName: (deviceName, msg, hints) => {
        // Text reaches every connection under the name; audio plays on one.
        if (!msg.audio) {
          wsHandler.sendToDeviceName(deviceName, msg as any)
          return undefined
        }
        return wsHandler.sendSpeechToDeviceName(deviceName, msg as any, hints)
      },
      isDeviceConnected: (deviceName: string) => wsHandler.isDeviceNameConnected(deviceName),
      // Nothing under the device name is connected (phone backgrounded or
      // locked): push the spoken text instead.
      pushFallback: (threadId: string, text: string) => {
        void notificationsModule.pushManager.sendAll({ type: 'voice.reply', text, threadId })
        console.log(`[voice-push-fallback] device offline — push notification sent: "${text.slice(0, 60)}"`)
      },
      getDeviceName: (deviceId: string) => wsHandler.getDeviceName(deviceId),
      getLastActiveDeviceName: () => wsHandler.getLastActiveDeviceName(),
      config: () => {
        const v = configStore.get<SovereignConfig['voice']>('voice')
        return {
          autoTts: v?.autoTts ?? false,
          ttsUrl: v?.ttsUrl ?? '',
          ackDelayMs: v?.ackDelayMs ?? 1500,
          ackSystemPrompt: v?.prompts?.ackSystem ?? '',
          summarySystemPrompt: v?.prompts?.summarySystem ?? ''
        }
      }
    })

    // The spoken version of a text, written with the voice reply prompt.
    const summarizeForSpeech = async (text: string): Promise<string> => {
      const v = configStore.get<SovereignConfig['voice']>('voice')
      const completion = await voiceLlm.complete(spokenSummaryMessages(text, v?.prompts?.summarySystem))
      return completion.choices?.[0]?.message?.content?.trim() || ''
    }

    // ── Streaming STT and the speech playback protocol (WS) ───────────
    // Registered with or without STT: players report playback here.
    registerVoiceStreamChannel({
      ws: wsHandler,
      transcribeUrl: () => configStore.get<SovereignConfig['voice']>('voice')?.transcribeUrl || cfg.voice.transcribeUrl,
      speech: voiceResponse,
      // Push-to-talk on a voice node streams here and lands in the presence thread.
      presence: {
        threadId: () => voiceGatewayId?.(),
        send: (text, opts) => (voiceForward ? voiceForward(text, opts) : Promise.resolve({ delivered: false }))
      }
    })

    // "Play aloud" on an assistant message.
    app.use(
      createSpeakRoute({
        speech: voiceResponse,
        getDeviceName: (deviceId) => wsHandler.getDeviceName(deviceId),
        isDeviceConnected: (deviceName) => wsHandler.isDeviceNameConnected(deviceName),
        ttsUrl: () => configStore.get<SovereignConfig['voice']>('voice')?.ttsUrl ?? '',
        summarize: summarizeForSpeech,
        synthesize: (text) => voiceModule.synthesize(text)
      })
    )

    // Expose the summarize function for the simple-conversation module
    // so text-originated turns get real LLM summaries, not truncation.
    summarizeForSimpleConversation = summarizeForSpeech

    // TTS override state query — clients fetch on thread switch / reconnect
    app.get('/api/voice/tts-override', (req, res) => {
      const threadId = req.query.threadId as string
      if (!threadId) return res.status(400).json({ error: 'threadId query param required' })
      res.json(voiceResponse.getTtsOverride(threadId))
    })

    // Broadcast TTS override state changes to all connected clients so
    // toggling on one device updates every tab/device in real time.
    bus.on('voice.tts-override.state', (e) => {
      const payload = (e.payload ?? {}) as { threadId?: string; enabled?: boolean; deviceName?: string | null }
      if (!payload.threadId) return
      wsHandler.broadcastToChannel('chat', {
        type: 'voice.tts-override.state',
        threadId: payload.threadId,
        enabled: payload.enabled,
        deviceName: payload.deviceName
      })
    })

    stopVoiceReplies = voiceResponse.shutdown
  }

  // ── Voice error → presence-internal self-heal ─────────────────────
  // Critical voice/TTS failures emit `voice.error` on the bus. Route
  // them to the internal presence thread so the agent can diagnose and
  // recover (e.g. restart F5-TTS, alert the user).
  bus.on('voice.error', (event) => {
    const {
      stage,
      message,
      threadId: errorThreadId
    } = (event.payload ?? {}) as {
      stage?: string
      message?: string
      threadId?: string
    }
    const internalId = presenceModule.internalThreadId()
    if (!internalId) return
    const errorText = [
      `[system:voice-error]`,
      `stage: ${stage ?? 'unknown'}`,
      `error: ${message ?? 'unknown'}`,
      errorThreadId ? `thread: ${errorThreadId}` : null
    ]
      .filter(Boolean)
      .join('\n')
    void chatModule.handleSend(internalId, errorText, undefined, {
      origin: { modality: 'text' as const },
      via: 'system'
    })
  })

  // ── Conversation summary (rolling summary bubble, presence gateway
  // thread only) ──────────────────────────────────────────────────────
  // Uses `summaryLlm` from createVoiceLlmClients (voice-llm.ts), which
  // follows the voice LLM endpoint like voice response above. Owns the
  // GET /api/threads/:threadId/summary route.
  {
    const conversationSummary = createConversationSummary({
      bus,
      llm: summaryLlm,
      getRecentTurns,
      config: () => {
        const v = configStore.get<SovereignConfig['voice']>('voice')
        const gateway = threadManager.getPresenceThread('gateway')
        return {
          enabled: v?.conversationSummary ?? false,
          gatewayThreadId: gateway?.id ?? null,
          systemPrompt: v?.prompts?.conversationSummarySystem ?? ''
        }
      }
    })
    app.use(createConversationSummaryRoutes(conversationSummary))

    // Push every update to the chat WS channel so the header bubble
    // refreshes live, without a page reload.
    bus.on('chat.summary.updated', (e) => {
      const payload = (e.payload ?? {}) as { threadId?: string; summary?: string }
      if (!payload.threadId || !payload.summary) return
      wsHandler.broadcastToChannel('chat', {
        type: 'chat.summary',
        threadId: payload.threadId,
        summary: payload.summary
      })
    })

    // Expose for shutdown
    ;(app as any).__conversationSummary = conversationSummary
  }

  // ── Simple conversation (user↔Hex dialogue, presence gateway) ─────
  // Collects user messages + Hex's outbound replies (reply_voice /
  // reply_text) into a chronological log — the voice-level conversation
  // stripped of internal reasoning and tool calls. Powers the summary
  // bubble's "simple conversation" toggle.
  {
    const simpleConversation = createSimpleConversation({
      bus,
      config: () => {
        const gateway = threadManager.getPresenceThread('gateway')
        return { gatewayThreadId: gateway?.id ?? null }
      },
      dataDir: path.join(dataDir, 'presence'),
      summarize: summarizeForSimpleConversation,
      history: async (threadId) => {
        const sessionKey = chatModule.getSessionKeyForThread(threadId)
        if (!sessionKey) return []
        return (await backend.getHistory(sessionKey)).turns
      }
    })

    // REST endpoint — the client calls it while a thread's simple view shows.
    app.get('/api/threads/:id/simple-conversation', async (req, res) => {
      const threadId = req.params.id
      if (!threadManager.get(threadId)) return res.status(404).json({ error: 'unknown thread' })
      res.json({ entries: await simpleConversation.open(threadId) })
    })

    // Push new entries to the chat WS channel for live client updates.
    bus.on('presence.simple-conversation.updated', (e) => {
      const payload = (e.payload ?? {}) as {
        threadId?: string
        entry?: { role: string; text: string; modality: string; timestamp: string }
        total?: number
      }
      if (!payload.entry) return
      wsHandler.broadcastToChannel('chat', {
        type: 'chat.simple-conversation',
        threadId: payload.threadId,
        entry: payload.entry,
        total: payload.total
      })
    })

    ;(app as any).__simpleConversation = simpleConversation
    stopSimpleConversation = simpleConversation.shutdown
  }

  registerChatWs(wsHandler, chatModule, bus)
  // Derive the llama-server base URL from the services.external registry — the
  // canonical source for "where does this process live", independent of whether
  // the localLlm agent-backend is enabled. Used by /api/llm/slots to proxy slot
  // status for the client's prefill-progress indicator.
  const chatRoutesLlamaService = (
    configStore.get<SovereignConfig['services']['external']>('services.external') ?? []
  ).find((s) => s.name === 'llama')
  const chatRoutesLlamaUrl = chatRoutesLlamaService
    ? chatRoutesLlamaService.healthUrl.replace(chatRoutesLlamaService.path ?? '/health', '')
    : undefined
  app.use(
    createChatRoutes(chatModule, backend, dataDir, {
      llamaBaseUrl: chatRoutesLlamaUrl,
      maxUploadMb: () => configStore.get<number>('uploads.maxFileMb')
    })
  )

  // Thread-centric git routes — resolve threadId → workspace projects → repo paths.
  // Resolution: threadId → thread.workspaceIds[0] → org → projects[].repoPath.
  // Each project's repoPath points to an actual git repository root.
  // Diffs a user opens run in git's interactive lane; context builds and repo
  // tracking in the background lane, behind them.
  const gitCliInstance = createGitCli()
  const backgroundGit = createGitCli({ lane: 'background' })

  // Track which repos each thread's agent has touched via tool call paths.
  // Persists to disk so tracked repos survive server restarts.
  const repoTracker = createRepoTracker(backgroundGit, {
    persistPath: path.join(dataDir, 'agent-backend', 'repo-tracker.json')
  })
  bus.on('chat.work', (event) => {
    const payload = event.payload as { sessionKey: string; work: { type: string; name?: string; input?: string } }
    if (payload.work?.type !== 'tool_call') return
    // Session keys use bare UUIDs (e.g. "26e2fc25-...") — the threadId IS the key.
    // Legacy prefixed keys ("agent:main:thread:<id>") also handled for safety.
    const sk = payload.sessionKey
    const threadId = sk.includes(':thread:') ? sk.split(':thread:').pop()! : sk
    if (threadId) {
      repoTracker.trackWorkItem(threadId, payload.work.name, payload.work.input)
    }
  })
  // A thread's repo list: repos it touched in the last 7 days plus its pinned
  // repo, on disk only, no temp checkouts unless pinned. The tracker keeps the
  // full history. A repo recorded before touch times were kept counts as touched
  // at the thread's last activity.
  const THREAD_REPO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
  app.use(
    createThreadGitRoutes(
      gitCliInstance,
      async (threadId) => {
        const thread = threadManager.get(threadId)
        return repoTracker.viewRepos(threadId, {
          sinceMs: Date.now() - THREAD_REPO_WINDOW_MS,
          pinned: thread?.pinnedRepoPath ? [thread.pinnedRepoPath] : [],
          untimedAt: thread?.lastActivity
        })
      },
      { contextGit: backgroundGit }
    )
  )

  // The repo model (/api/scm + the `scm` WS channel): a thread's repos (the
  // view above) or an org's checkouts and worktrees, their status, changes and
  // diffs. The PR of a branch comes from the work graph's cache, never GitHub.
  const threadRepoView = (threadId: string): string[] | undefined => {
    const thread = threadManager.get(threadId)
    if (!thread) return undefined
    return repoTracker.viewRepos(threadId, {
      sinceMs: Date.now() - THREAD_REPO_WINDOW_MS,
      pinned: thread.pinnedRepoPath ? [thread.pinnedRepoPath] : [],
      untimedAt: thread.lastActivity
    })
  }
  const scmService = createScmService({
    threadRepos: threadRepoView,
    orgProjects: (orgId) =>
      orgManager.getOrg(orgId) ? orgManager.listProjects(orgId).map((p) => p.repoPath) : undefined,
    roots: () => [...orgManager.listOrgs().map((o) => o.path), cfg.workspace.root].filter(Boolean),
    prFor: (checkoutPath, branch): ScmPr | null => {
      const c = forgeService.changeForBranch(checkoutPath, branch)
      const number = c ? Number(c.ref.id) : NaN
      if (!c || !Number.isInteger(number)) return null // a Radicle patch id is a hash, not a number
      const checks = c.checks?.state
      return {
        number,
        url: c.url,
        state: c.state,
        ci: checks === 'passing' || checks === 'failing' || checks === 'pending' ? checks : 'unknown'
      }
    }
  })
  app.use('/api/scm', createScmRoutes(scmService))
  app.use(
    createThreadReviewRoutes({
      ownership: itemOwnership,
      ...itemForgeNode,
      // The forge starts later: ask it lazily.
      activity: (repo, number) => forgeServiceRef?.activityOf(repo, number),
      checkoutPaths: (threadId) => [
        ...(threadRepoView(threadId) ?? []),
        ...orgManager.listOrgs().flatMap((o) => orgManager.listProjects(o.id).map((p) => p.repoPath))
      ],
      scm: scmService
    })
  )
  const scmChannel = registerScmChannel({ ws: wsHandler, scm: scmService, bus, coveredRoots: watchRoots })
  // A call thread's waker input: lines of the call record in AD4M become thread messages.
  const callsConfig = () => ({ ...cfg.calls, ...configStore.get<SovereignConfig['calls']>('calls') })
  const callInput = createCallInput({
    ad4m: ad4mService,
    calls: callsConfig,
    send: (threadId, text, contextOnly) => chatModule.handleSend(threadId, text, undefined, { contextOnly }),
    report: (threadId, error) => {
      console.warn(`[calls] ${threadId}: ${error}`)
      const data = { threadId, error, retryAfterMs: 0 }
      wsHandler.broadcastToChannel('chat', { type: 'chat.error', ...data })
      chatModule.chatEvents.emit('chat.error', data)
    }
  })
  teardownCallInput = () => callInput.stopAll()
  app.use(
    createThreadRoutes(threadManager, createForwardHandler(bus, threadManager), {
      callInput,
      callDefaults: callsConfig,
      chatModule,
      backend: routingBackend,
      cronService,
      askUserQuestionStore,
      modelLock,
      getContextManagementConfig: () =>
        configStore.get<SovereignConfig['contextManagement']>('contextManagement') ?? cfg.contextManagement,
      agentRoutes,
      harnesses: {
        profiles: () => configStore.get<SovereignConfig['agentBackend']['harnesses']>('agentBackend.harnesses') ?? {},
        endpoints: () => configStore.get<SovereignConfig['agentBackend']['endpoints']>('agentBackend.endpoints') ?? {},
        defaultName: () => configStore.get<string>('agentBackend.defaultHarness') ?? 'claude',
        subagentDefault: () => {
          const name = configStore.get<string>('agentBackend.subagentDefaults.harness')
          if (name) return name
          const legacy = configStore.get<string>('agentBackend.subagentDefaults.backend')
          if (!legacy) return undefined
          const profiles = configStore.get<SovereignConfig['agentBackend']['harnesses']>('agentBackend.harnesses') ?? {}
          return harnessNameForBackendKind(legacy, profiles)
        },
        // The same guard the runner and the ACP thread backend enforce on a
        // process's cwd: the PATCH/POST refusal is a friendly 400, the backend
        // check on sendMessage stays authoritative.
        checkHarnessCwd: (name, cwd) => {
          const profile =
            configStore.get<SovereignConfig['agentBackend']['harnesses']>('agentBackend.harnesses')?.[name]
          if (!profile) return `Unknown harness profile "${name}"`
          return harnessCwdError({
            cwd,
            home: process.env.HOME ?? '',
            name,
            profile,
            endpoints: configStore.get<SovereignConfig['agentBackend']['endpoints']>('agentBackend.endpoints') ?? {},
            deniedRoots: [dataDir, ...(configDir ? [configDir] : [])]
          })
        }
      }
    })
  )

  // The scheduled context-cleanup sweep is retired. Earlier boots registered
  // its job in the scheduler's store; take it out so it never fires unhandled.
  if (scheduler) {
    for (const j of scheduler.list()) {
      if ((j.payload?.kind as string) === 'system-context-cleanup') scheduler.remove(j.id)
    }
  }
  // Forward AskUserQuestion lifecycle events from the bus to the chat WS
  // channel so every connected client learns of new pending questions +
  // submissions in real time. The chat.work / chat.turn round-trip handles
  // the tool_result surface separately (the SDK echoes the answer JSON as a
  // user-role tool_result once the hook resolves), so these events are just
  // for the inline question card's own pending → answered transition.
  for (const evt of ['question.pending', 'question.answered', 'question.aborted'] as const) {
    bus.on(evt, (e: { timestamp: string; payload?: unknown }) => {
      wsHandler.broadcastToChannel('chat', {
        type: evt,
        timestamp: e.timestamp,
        ...((e.payload ?? {}) as Record<string, unknown>)
      })
    })
  }
  registerThreadsWs(wsHandler as any, threadManager, bus)

  // Now that chatModule exists, wire its `handleSend` as the cron-fire path
  // so cron messages enter the chat queue + broadcast like any user send.
  // Without this, the user-message portion of a cron fire only surfaced in
  // the open thread after a manual refresh.
  const setInjectChatMessage = (cronService as any).setInjectChatMessage as
    | ((fn?: (threadId: string, text: string, opts?: { kind?: 'cron' | 'subagent' }) => Promise<void>) => void)
    | undefined
  if (typeof setInjectChatMessage === 'function') {
    setInjectChatMessage((threadId, text, opts) =>
      chatModule.handleSend(threadId, text, undefined, {
        synthRole: opts?.kind ? 'system' : 'user',
        ...(opts?.kind ? { via: opts.kind } : {})
      })
    )
  }

  // Thread presence + push orchestration. Listens on the bus for
  // `chat.turn.completed` and `chat.message.sent`, and on the new `presence`
  // WS channel for thread.focus / thread.blur. Together: when an agent turn
  // completes and no device has the thread focused (and the thread isn't
  // muted), increment `unreadCount` and send a Web Push to every subscribed
  // device. Any iteration (focus or send) clears unread and asks subscribers
  // to dismiss matching-tag notifications. See `plans/push-notifications-spec.md`.
  const presence = createPresenceTracker()
  const muteStore = createMuteStore(dataDir)
  app.use(createThreadPresenceRoutes(muteStore))
  const presenceWs = registerPresenceWs(wsHandler as any, presence, bus, (threadId) => {
    bus.emit({
      type: 'thread.focused',
      timestamp: new Date().toISOString(),
      source: 'presence',
      payload: { threadId }
    })
  })
  const presenceOrchestrator = wirePresenceOrchestrator({
    bus,
    presence,
    muteStore,
    threadManager,
    push: notificationsModule.pushManager
  })

  // System module + routes
  const externalServices = configStore.get<SovereignConfig['services']['external']>('services.external') ?? []
  const systemModule = createSystemModule(bus, dataDir, {
    wsHandler,
    getAgentBackendStatus: () => backend.status(),
    getModelConfig: () => ({
      models: configStore.get<string[]>('models.available'),
      defaultModel: configStore.get<string>('models.default') || null
    }),
    externalServices,
    // Honour SEMBLE_BIN for non-standard installs; empty string opts out.
    sembleBin: process.env.SEMBLE_BIN ?? 'semble',
    getCodeIndexHealth: () => codeIndex.health()
  })
  // Device monitor — collects system metrics from local + remote tailnet devices.
  // Discovery-first: `tailscale status --json` provides the device registry.
  // Optional `deviceOverrides` in config let the user set SSH aliases, labels,
  // watched services, or exclude specific peers — keyed by tailscale HostName.
  const deviceMonitor = createDeviceMonitor({
    overrides: configStore.get<Record<string, any>>('deviceOverrides') ?? {},
    cacheTtlMs: 30_000,
    sshTimeoutMs: 8_000
  })
  // Network map — live topology for the System → Network tab. Overrides keyed
  // by a LAN IP name LAN-only devices (`"10.20.30.216": { "label": "Printer" }`).
  const networkMonitor = createNetworkMonitor({
    overrides: configStore.get<Record<string, any>>('deviceOverrides') ?? {},
    deviceMonitor
  })

  let personalityWatcherActive = !!personalityCompiler
  const systemRoutes = createSystemRoutes({
    system: systemModule,
    logsChannel,
    dataDir,
    healthHistory,
    routingBackend,
    activeSessions,
    eventStream,
    bus,
    getIdentity: () => ({
      agentName: configStore.get<string>('identity.agentName'),
      agentIcon: configStore.get<string>('identity.agentIcon')
    }),
    getPersonalityInfo: () => {
      const outputPath = path.join(agentDir, 'CLAUDE.md')
      try {
        const stat = fs.statSync(outputPath)
        return { compiledAt: stat.mtimeMs, size: stat.size, watcherActive: personalityWatcherActive, outputPath }
      } catch {
        return { compiledAt: null, size: 0, watcherActive: personalityWatcherActive, outputPath }
      }
    },
    getThreadMeta: (key: string) => {
      const t = threadManager.get(key)
      if (!t) return null
      return { label: t.label, membraneId: t.membraneId }
    },
    pushManager: {
      allSubscriptions: () => notificationsModule.pushManager.allSubscriptions(),
      getVapidPublicKey: () => notificationsModule.pushManager.getVapidPublicKey()
    },
    agentDir,
    metrics,
    deviceMonitor,
    networkMonitor,
    contextMetrics: { projectsDir: path.join(agentDir, 'projects') }
  })
  app.use(systemRoutes)
  // Local model servers: state, start, stop and load (System → Local models).
  const localModels = createLocalModels({
    config: () => configStore.get('localModels'),
    emit: (type, payload) => bus.emit({ type, source: 'local-models', timestamp: new Date().toISOString(), payload }),
    log: (message) => console.log(`[local-models] ${message}`)
  })
  app.use(createLocalModelsRoutes(localModels))
  // Notes → local vector store (embeddings_search): first run a minute after boot, then on an interval.
  const stopEmbeddingsIndexer = createEmbeddingsIndexer({
    configDir,
    dbPath: path.join(dataDir, 'embeddings.db'),
    getConfig: () => (configStore.get() as SovereignConfig).embeddings.index,
    log: {
      info: (m) => console.log(m),
      warn: (m) => console.warn(m)
    }
  }).start()
  registerLocalModelsWs(wsHandler, bus)
  registerEventsChannel(wsHandler, eventStream)
  wireBusLogging(bus, logsChannel)
  registerDefaultModules(systemModule)

  app.use(
    createDashboardRoutes({ orgManager, threadManager, notifications: notificationsModule, system: systemModule })
  )
  app.get('/api/dashboard/resume-summary', (_req, res) => {
    res.json(lastResumeReport ?? { at: null, counts: { tier1: 0, tier2: 0, tier3: 0, invalidated: 0 }, total: 0 })
  })

  // Status aggregator + WS connection handler
  const statusAggregator = wireStatusAggregator({
    bus,
    wss,
    wsHandler,
    chatModule,
    voiceModule,
    radicleManager,
    configStore,
    planningService,
    systemModule
  })

  // Connect backends, then run the boot-time resume sweep (R10).
  // resumeActiveSessions is a no-op when no entries exist, so a clean boot
  // pays no cost. Runs *before* WS connections are accepted so any UI
  // reconnecting sees the resumed state. The report is exposed via
  // /api/dashboard/resume-summary (R19).
  void routingBackend
    .connectAll()
    .then(() =>
      resumeActiveSessions({
        activeSessions,
        routingBackend,
        bus,
        getAllQueues: () => chatModule.messageQueue.getAllQueues(),
        replayQueueHead: (id) => chatModule.retryQueued(id),
        dropQueueHead: (id) => chatModule.cancelQueued(id),
        sendContinuation: async (threadKey, text) => {
          // `synthRole: 'system'` keeps the resume prompt out of the transcript
          // as a phantom user message — the user never typed it. The client
          // folds the resulting system turn into the preceding assistant turn's
          // work list (see `absorbFoldableTurn`), so a restart shows up as one
          // unobtrusive row rather than a fake bubble.
          await chatModule.handleSend(threadKey, text, undefined, { synthRole: 'system' })
        }
      })
        .then((report) => {
          lastResumeReport = { at: Date.now(), counts: report.counts, total: report.outcomes.length }
          // No auto-start of the presence internal thread — the LLM
          // session starts lazily on the first real inbound message
          // (voice, AD4M mention, digest, gateway forward). Presence
          // memory + health status get injected at that point via the
          // append resolver.
        })
        .catch((err: any) => console.error('[resume] orchestrator failed:', err?.message ?? err))
    )
    .catch((err: any) => console.error('Failed to connect agent backend(s):', err.message))
  const cronMonitor = createCronMonitor({ cronService, wsHandler, pollIntervalMs: 30_000 })
  setTimeout(() => cronMonitor.start(), 5000)

  return {
    shutdown() {
      // Speech first: it aborts its LLM and TTS calls and withdraws the
      // replies the presence view still waits for. Then the view writes the
      // turns it held for them.
      stopVoiceReplies?.()
      stopSimpleConversation?.()
      // Forge next: it writes tasks. Then the task + Forge meta snapshots
      // (the outbox is already on disk).
      timeline.stop()
      forgeService.stop()
      forgePersistence.dispose()
      prWatch.dispose()
      stopItemOwnership()
      stopTasksChannel()
      stopRethinkSchedule()
      goalJob?.stop()
      stopGoalChannel?.()
      forgeRethink.stop()
      hazards.stop()
      teardownCallInput()
      ad4mService?.close()
      scmChannel.stop()
      fileWatcher.stop()
      codeIndex.stop()
      scheduler.destroy()
      cronMonitor.stop()
      // Flush active-sessions FIRST, then freeze it so the async teardown
      // from disconnectAll cannot overwrite the flushed entries on disk.
      // Without freeze: disconnectAll fires abort → finally block emits
      // idle → markIdle → remove → sync write, erasing every entry after
      // the flush already persisted them.
      activeSessions.flush()
      activeSessions.freeze()
      routingBackend.disconnectAll().catch(() => {})
      // Flush remaining file-backed caches synchronously.
      sessionsRegistry.flush()
      claudeCodeBackend?.flushState()
      chatModule.flushState()
      personalityWatcherActive = false
      personalityCompiler?.stop()
      browserService.dispose().catch(() => {})
      statusAggregator.destroy()
      systemRoutes.dispose().catch(() => {})
      localModels.dispose()
      stopEmbeddingsIndexer()
      systemModule.dispose()
      eventStream.dispose()
      presenceOrchestrator.destroy()
      presenceWs.destroy()
      notificationsModule.dispose()
      wss.close()
      server.close()
    }
  }
}
