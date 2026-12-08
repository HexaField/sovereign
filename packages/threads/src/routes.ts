// Threads — REST API endpoints

import { Router, type Response } from 'express'
import type { ThreadManager } from './types.js'
import type { ForwardHandler } from './forward.js'
import { parseOpenFiles } from './open-files.js'
import { FolderError } from './threads.js'
import {
  deriveSessionKey,
  harnessNameForBackendKind,
  threadBackendKindFor,
  toolProfileKindError,
  type AgentBackend,
  type AgentBackendKind,
  type CallListen,
  type BackendRouter,
  type OpenFiles,
  type ParsedTurn,
  type SessionSummary,
  type SubagentSummary,
  type ThreadInfo,
  type ThreadSessionBinding,
  routeAvailability,
  type AgentRoute,
  type RouteContext,
  type RouteRole
} from '@sovereign/core'
import type { CronService } from '@sovereign/scheduler'

// Threads uses a richer routing surface (all/forKind) than the minimal core
// BackendRouter — declare the local extension here so we don't pull in the
// full @sovereign/agent-backend implementation.
interface RoutingBackend extends BackendRouter {
  all(): Array<{ kind: string; backend: AgentBackend }>
  forKind(kind: AgentBackendKind): AgentBackend | undefined
  default(): AgentBackend
  /** Record a thread→session→backend binding so forSession resolves later. */
  bindThread(record: { threadKey: string; sessionKey: string; backendKind: AgentBackendKind }): unknown
  /** Look up a thread/session binding (used to report a thread's bound harness). */
  lookup?(sessionKey: string): { backendKind: string; cwd?: string } | undefined
}

/** The slice of a harness profile (`agentBackend.harnesses`) these routes read. */
export interface HarnessProfileInfo {
  adapter: string
  model?: string
  endpoint?: string
  allowedRoots?: string[]
}

/** Live config access for the harness-profile routes — read at request time. */
export interface HarnessRoutesConfig {
  profiles: () => Record<string, HarnessProfileInfo>
  endpoints?: () => Record<string, { local: boolean }>
  /** Profile a new thread binds to when the request names none (agentBackend.defaultHarness). */
  defaultName?: () => string | undefined
  /** Profile subagents inherit when a thread names none (subagentDefaults.harness,
   *  or the legacy subagentDefaults.backend kind mapped to a profile). */
  subagentDefault?: () => string | undefined
  /** The runner's cwd guard as a route check: returns the refusal message, or
   *  undefined when the cwd may run on `harness`. Server wires it (private
   *  dirs, allowedRoots); ACP thread PATCH/POST calls it. */
  checkHarnessCwd?: (harness: string, cwd: string) => string | undefined
}

/**
 * Agent routes for the thread settings (`GET/PUT /api/threads/:key/routes`).
 * The server builds it over config, the secret store and the harness runner;
 * these routes only check a route with `routeAvailability` and store it.
 */
export interface AgentRoutesService {
  /** Ask the model endpoints for their models (cached), before `context` is read. */
  refresh(): Promise<void>
  /** What a route is checked against: the catalogue, harnesses, logins and keys present, for a role in a folder.
   *  For the thread role, a harness that gets a folder of its own is checked against that one. */
  context(role: RouteRole, cwd: string | undefined, thread?: ThreadInfo): RouteContext
  /**
   * The route a thread runs on for a role: the stored one, else the one its
   * harness profile and model give. `inherited` when the subagent route comes
   * from the global subagent defaults.
   */
  current(thread: ThreadInfo, role: RouteRole): { route: AgentRoute; inherited?: boolean }
  /** The harness profile, model and endpoint that run a route; undefined when no profile has its harness. */
  run(route: AgentRoute): { profile: string; model: string; endpoint?: string } | undefined
  /**
   * The folder a thread works in on this run: `chosen` (that one or an error), else the first allowed of
   * its saved folder, `sessionCwd`, its membrane's workspaces and the profile's allowed roots.
   * Undefined for a harness that runs in the session's folder (Claude Code, the local LLM).
   */
  folder(
    thread: ThreadInfo,
    run: { profile: string; endpoint?: string },
    opts?: { sessionCwd?: string; chosen?: string }
  ): { cwd: string } | { error: string } | undefined
  /** The folders to choose from for this run, `~/…` under the home directory. */
  folderChoices(run: { profile: string; endpoint?: string }): string[]
  /** A folder as the choices write it. */
  displayFolder(cwd: string): string
}

/** A request body's route, or undefined when it is not four non-empty strings. */
function bodyRoute(raw: unknown): AgentRoute | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const { harness, provider, model, version } = r
  for (const v of [harness, provider, model, version]) if (typeof v !== 'string' || !v) return undefined
  return { harness, provider, model, version } as AgentRoute
}

/** Aggregate `getActivityMap()` across every enabled backend in a routing
 *  setup. Returns short-key → lastActivity (max across backends so a
 *  re-bound thread always picks up the freshest reading). */
async function collectActivityMap(b: RoutingBackend | AgentBackend | undefined): Promise<Map<string, number>> {
  const merged = new Map<string, number>()
  if (!b) return merged
  const instances =
    'all' in b && typeof (b as RoutingBackend).all === 'function'
      ? (b as RoutingBackend).all().map((i) => i.backend)
      : [b as AgentBackend]
  for (const inst of instances) {
    if (!inst.getActivityMap) continue
    try {
      const m = await inst.getActivityMap()
      for (const [k, v] of m) {
        const prev = merged.get(k) ?? 0
        if (v > prev) merged.set(k, v)
      }
    } catch {
      /* ignore */
    }
  }
  return merged
}

/**
 * Minimal AskUserQuestion store surface consumed by the pending/submit routes.
 * The concrete store lives in `@sovereign/agent-backend`; declaring the shape
 * inline here avoids a threads→agent-backend dependency cycle.
 */
export interface AskUserQuestionRouteStore {
  submit(
    toolCallId: string,
    answers: {
      questions: unknown[]
      answers: Record<string, string>
      annotations?: Record<string, { custom?: boolean; notes?: string }>
    }
  ): boolean
  abort(toolCallId: string, reason?: string): void
  listPending(threadId?: string): Array<{
    toolCallId: string
    threadId: string
    input: { questions: unknown[] }
    createdAt: number
  }>
}

/** The most threads one reorder may name. */
const MAX_REORDER = 1000

/** What the thread routes ask of a call thread's input (the server builds it over AD4M). */
export interface CallInputHooks {
  check(
    toolProfile: unknown,
    listen: unknown
  ): { ok: true; listen: CallListen | undefined } | { ok: false; status: 400 | 409; error: string }
  start(thread: ThreadInfo): void
  stop(threadId: string): void
}

/**
 * The `tile` of a create body as a base URL, or null when it is not one. Only a
 * loopback http origin passes: the server sends requests to it on the agent's behalf.
 */
function tileOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return null
  const url = new URL(raw)
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  const bare = url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password
  return url.protocol === 'http:' && loopback && bare ? url.origin : null
}

export function createThreadRoutes(
  threadManager: ThreadManager,
  forwardHandler: ForwardHandler,
  opts?: {
    chatModule?: ThreadSessionBinding
    backend?: RoutingBackend | AgentBackend
    cronService?: CronService
    askUserQuestionStore?: AskUserQuestionRouteStore
    /** Context management config getter: the Layer 1 filter's enabled flag. */
    getContextManagementConfig?: () => { filter?: { enabled?: boolean } }
    /** Harness profiles + endpoints (`agentBackend.harnesses` / `agentBackend.endpoints`), read live. */
    harnesses?: HarnessRoutesConfig
    /** Agent routes: the catalogue, availability and route → profile. Unset: the routes API answers 501. */
    agentRoutes?: AgentRoutesService
    /** A call thread's input (`listen`): validates the body, starts and stops the waker input. */
    callInput?: CallInputHooks
    /** Harness and model of a `toolProfile: 'call'` thread that names none (`calls.*`), read at every create. */
    callDefaults?: () => { harness: string; model: string }
  }
): Router {
  const router = Router()

  function routingBackend(): RoutingBackend | null {
    const b = opts?.backend
    return b && 'forKind' in b ? (b as RoutingBackend) : null
  }

  /** The profile name a thread's harness setting reads as: the stored field,
   *  else the profile whose adapter serves the bound (or default) backend. */
  function harnessOfThread(thread: ThreadInfo): string | undefined {
    if (thread.harness) return thread.harness
    const profiles = opts?.harnesses?.profiles() ?? {}
    const routing = routingBackend()
    const kind = routing?.lookup?.(thread.id)?.backendKind ?? routing?.default().kind ?? null
    return kind ? harnessNameForBackendKind(kind, profiles) : undefined
  }

  /** The profile name a thread's subagent harness reads as: the stored field,
   *  else the profile whose adapter matches the legacy `subagentBackend` kind. */
  function subagentHarnessOfThread(thread: ThreadInfo): string | undefined {
    if (thread.subagentHarness) return thread.subagentHarness
    return harnessNameForBackendKind(thread.subagentBackend, opts?.harnesses?.profiles() ?? {})
  }

  /** Reads map the legacy subagentBackend field onto a profile name — the
   *  stored record is never rewritten just to migrate it. */
  function decorateThread(thread: ThreadInfo): ThreadInfo {
    const harness = harnessOfThread(thread)
    const subagentHarness = subagentHarnessOfThread(thread)
    return {
      ...thread,
      ...(harness ? { harness } : {}),
      ...(subagentHarness ? { subagentHarness } : {})
    }
  }

  /** Resolve a generic AgentBackend for backwards-compat callers. */
  function backendForSession(sessionKey: string): AgentBackend | null {
    const b = opts?.backend
    if (!b) return null
    if ('forSession' in b && typeof (b as RoutingBackend).forSession === 'function') {
      return (b as RoutingBackend).forSession(sessionKey)
    }
    return b as AgentBackend
  }

  /** Give a thread's session its context window. The session may not exist
   *  yet (it starts on the first message); the backend keeps the value for it. */
  async function applyContextWindow(threadKey: string, value: number | undefined): Promise<void> {
    const sessionKey = opts?.chatModule?.getSessionKeyForThread(threadKey) ?? deriveSessionKey(threadKey)
    try {
      await backendForSession(sessionKey)?.setSessionContextWindow?.(sessionKey, value)
    } catch {
      /* best-effort — the thread record still holds the value */
    }
  }

  function defaultBackend(): AgentBackend | null {
    const b = opts?.backend
    if (!b) return null
    if ('default' in b && typeof (b as RoutingBackend).default === 'function') {
      return (b as RoutingBackend).default()
    }
    return b as AgentBackend
  }

  router.get('/api/threads', (req, res) => {
    // Accept both `orgId` (legacy wire alias) and `workspaceId` / `membraneId`
    // as filter params. `orgId` is translated to `workspaceId` server-side.
    const filter: Record<string, unknown> = {}
    if (req.query.workspaceId) filter.workspaceId = req.query.workspaceId
    else if (req.query.orgId) filter.workspaceId = req.query.orgId
    if (req.query.membraneId) filter.membraneId = req.query.membraneId
    if (req.query.projectId) filter.projectId = req.query.projectId
    // Exclude archived threads by default; caller opts in with ?active=false.
    filter.active = req.query.active !== 'false'
    const threads = threadManager.list(filter as never)

    // `lastActivity` goes out as stored. Session file times are not activity:
    // a restart or a settings change rewrites those files.
    res.json({ threads: threads.map(decorateThread) })
  })

  // Static-path GETs must be registered BEFORE `/api/threads/:key` (Express
  // matches in registration order; `:key` would otherwise eat
  // "active-subagents" / "gateway-sessions" and return 404 Thread not found).

  // Presence threads lookup — clients (voice, ambient surfaces) use this
  // to find the two role-flagged threads. `internal` is the ambient inbound
  // target; `gateway` is the user's primary text-chat surface. Either may be
  // null if not yet provisioned. See plans/presence-thread-spec.md.
  router.get('/api/threads/presence', (_req, res) => {
    res.json({
      internal: threadManager.getPresenceThread('internal') ?? null,
      gateway: threadManager.getPresenceThread('gateway') ?? null
    })
  })

  // Bulk active subagents grouped by parent thread.
  router.get('/api/threads/active-subagents', async (_req, res) => {
    try {
      const routing = opts?.backend
      if (!routing || !('all' in routing)) {
        res.json({ subagents: {} })
        return
      }
      const result: Record<string, Array<{ sessionKey: string; label: string; status: string; task: string }>> = {}
      for (const inst of (routing as RoutingBackend).all()) {
        let subagentSessions: SessionSummary[] = []
        try {
          subagentSessions = await inst.backend.listSessions({ kind: 'subagent' })
        } catch {
          continue
        }
        for (const s of subagentSessions) {
          const status = s.agentStatus || 'done'
          // `waiting`: a run between turns, waiting on its background tasks. Not finished.
          const isActive = ['running', 'working', 'thinking', 'waiting'].includes(status)
          if (!isActive) continue
          if (!s.parentKey) continue
          // Bare-UUID scheme: parentKey is the parent thread's id (or, for
          // nested subagents, the parent subagent's bare id). Coerce any
          // lingering legacy compound form to bare.
          let threadKey = s.parentKey
          if (s.parentKey === 'agent:main:main') threadKey = 'main'
          else if (s.parentKey.startsWith('agent:main:thread:'))
            threadKey = s.parentKey.replace('agent:main:thread:', '')
          else if (s.parentKey.startsWith('agent:main:subagent:'))
            threadKey = s.parentKey.replace('agent:main:subagent:', '')
          if (!result[threadKey]) result[threadKey] = []
          result[threadKey].push({
            sessionKey: s.key,
            label: s.label || s.key.split(':subagent:')[1]?.slice(0, 8) || 'Subagent',
            status: status === 'running' ? 'working' : status,
            task: s.task || s.label || ''
          })
        }
      }
      res.json({ subagents: result })
    } catch {
      res.status(500).json({ error: 'Failed to list subagents' })
    }
  })

  // Runtime sessions endpoint — aggregates main/thread sessions from every
  // enabled backend and merges with the local thread registry.
  router.get('/api/threads/gateway-sessions', async (_req, res) => {
    try {
      const localThreads = threadManager.list() as any[]
      // Build a lookup keyed by BOTH the bare UUID and the thread's label.
      // The session listing from each backend may report either form for
      // historic data (canonical key was `agent:main:thread:<key>` where
      // `<key>` was the label-or-key; we accept either at the join here).
      const localMap = new Map<string, any>()
      for (const t of localThreads) {
        localMap.set(t.id, t)
        if (t.label) localMap.set(t.label, t)
      }

      const merged: Array<{
        key: string
        shortKey: string
        kind: string
        label: string
        lastActivity?: number
        membraneId?: string
        workspaceIds?: string[]
        localLabel?: string
        isRegistered: boolean
      }> = []

      const routing = opts?.backend
      if (routing && 'all' in routing) {
        for (const inst of (routing as RoutingBackend).all()) {
          let sessions: SessionSummary[] = []
          try {
            sessions = await inst.backend.listSessions()
          } catch {
            continue
          }
          for (const s of sessions) {
            if (s.kind !== 'main' && s.kind !== 'thread') continue
            let shortKey = s.key
            if (shortKey.startsWith('agent:main:')) shortKey = shortKey.slice('agent:main:'.length)
            if (shortKey.startsWith('thread:')) shortKey = shortKey.slice('thread:'.length)
            const local = localMap.get(s.key) || localMap.get(shortKey)
            merged.push({
              key: s.key,
              shortKey,
              kind: s.kind,
              label: s.label || shortKey,
              lastActivity: s.lastActivity,
              membraneId: local?.membraneId,
              workspaceIds: local?.workspaceIds,
              localLabel: local?.label,
              isRegistered: !!local
            })
          }
        }
      }

      res.json({ sessions: merged })
    } catch (err: any) {
      console.error('Failed to list sessions:', err.message)
      res.status(500).json({ error: 'Failed to list sessions' })
    }
  })

  router.get('/api/threads/:key/messages', (req, res) => {
    const events = threadManager.getEvents(req.params.key, {
      limit: Number(req.query.limit) || 50,
      offset: Number(req.query.offset) || 0
    })
    res.json({ messages: events })
  })

  router.get('/api/threads/:key', (req, res) => {
    const thread = threadManager.get(req.params.key)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    const events = threadManager.getEvents(req.params.key, {
      limit: Number(req.query.limit) || 50,
      offset: Number(req.query.offset) || 0
    })
    res.json({ thread: decorateThread(thread), events })
  })

  router.post('/api/threads', async (req, res) => {
    const {
      label,
      entities,
      orgId: legacyOrgId,
      workspaceIds: bodyWorkspaceIds,
      membraneId: bodyMembraneId,
      backend: backendKindRaw,
      harness: bodyHarness,
      contextWindow: bodyContextWindow,
      presence: bodyPresence,
      subagentBackend: bodySubagentBackend,
      subagentHarness: bodySubagentHarness,
      subagentModel: bodySubagentModel,
      model: bodyModelRaw,
      toolProfile: bodyToolProfile,
      ephemeral: bodyEphemeral,
      listen: bodyListen,
      tile: bodyTile,
      cwd
    } = req.body ?? {}
    const workspaceIds = bodyWorkspaceIds ?? (legacyOrgId && legacyOrgId !== '_global' ? [legacyOrgId] : undefined)
    const contextWindow = typeof bodyContextWindow === 'number' && bodyContextWindow > 0 ? bodyContextWindow : undefined
    const presenceRole = bodyPresence === 'internal' || bodyPresence === 'gateway' ? bodyPresence : undefined
    const toolProfile = typeof bodyToolProfile === 'string' && bodyToolProfile ? bodyToolProfile : undefined
    const callDefaults = toolProfile === 'call' && opts?.harnesses ? opts.callDefaults?.() : undefined
    // The harness profile is the one selector — a `harness` name maps to the
    // backend kind its adapter serves. `backend` stays for compatibility.
    let backendKind = backendKindRaw as AgentBackendKind | undefined
    let harness = typeof bodyHarness === 'string' && bodyHarness ? bodyHarness : undefined
    // The folder of a thread on a CLI harness, saved on the thread.
    let folder: string | undefined
    if (!harness && backendKind === undefined) harness = callDefaults?.harness
    if (harness) {
      const profile = opts?.harnesses?.profiles()[harness]
      if (!profile) return res.status(400).json({ error: `Unknown harness profile "${harness}"` })
      const kind = threadBackendKindFor(profile)
      if (!kind) return res.status(400).json({ error: `Harness "${harness}" cannot run a thread` })
      // The ACP backend refuses a bad cwd on send; refuse the bind here too.
      if (kind === 'acp' && typeof cwd === 'string' && cwd) {
        const err = opts?.harnesses?.checkHarnessCwd?.(harness, cwd)
        if (err) return res.status(400).json({ error: err })
        folder = cwd
      } else if (kind === 'acp') {
        const draft = { harness, membraneId: bodyMembraneId } as ThreadInfo
        const found = opts?.agentRoutes?.folder(draft, { profile: harness })
        if (found && 'error' in found) return res.status(400).json({ error: found.error })
        folder = found?.cwd
      }
      backendKind = kind
    } else if (backendKind === undefined && opts?.harnesses) {
      const name = opts.harnesses.defaultName?.() ?? 'claude'
      backendKind = threadBackendKindFor(opts.harnesses.profiles()[name]) ?? undefined
    }
    if (toolProfile && backendKind) {
      const refusal = toolProfileKindError(backendKind)
      if (refusal) return res.status(400).json({ error: refusal })
      // A backend that is not enabled would leave the thread on the default one.
      const routing = routingBackend()
      if (routing && !routing.forKind(backendKind)) {
        return res.status(400).json({ error: `Backend "${backendKind}" is not enabled` })
      }
    }
    // `calls.model` belongs to `calls.harness`: another harness keeps its own default model.
    const usesDefaultHarness =
      !!callDefaults &&
      (harness
        ? harness === callDefaults.harness
        : backendKind === threadBackendKindFor(opts?.harnesses?.profiles()[callDefaults.harness]))
    const rawModel = bodyModelRaw || (usesDefaultHarness ? callDefaults.model : undefined)
    // Normalise model: strip a provider prefix if the caller sent "provider/model".
    const model =
      typeof rawModel === 'string' && rawModel ? rawModel.slice(rawModel.indexOf('/') + 1) || undefined : undefined
    const tile = bodyTile === undefined ? undefined : tileOrigin(bodyTile)
    if (tile === null) {
      return res.status(400).json({ error: 'tile must be an http URL on 127.0.0.1, [::1] or localhost, with no path' })
    }
    if (tile && toolProfile !== 'call') {
      return res.status(400).json({ error: 'tile is only for a call thread (toolProfile "call")' })
    }
    if (
      typeof bodySubagentHarness === 'string' &&
      bodySubagentHarness &&
      !opts?.harnesses?.profiles()[bodySubagentHarness]
    ) {
      return res.status(400).json({ error: `Unknown harness profile "${bodySubagentHarness}"` })
    }
    const listenCheck = opts?.callInput?.check(bodyToolProfile, bodyListen)
    if (listenCheck && !listenCheck.ok) return res.status(listenCheck.status).json({ error: listenCheck.error })
    const listen = listenCheck?.listen
    let thread
    try {
      thread = threadManager.create({
        label,
        entities,
        workspaceIds,
        membraneId: bodyMembraneId,
        contextWindow,
        ...(presenceRole ? { presence: presenceRole } : {}),
        ...(harness ? { harness } : {}),
        ...(typeof bodySubagentBackend === 'string' ? { subagentBackend: bodySubagentBackend } : {}),
        ...(typeof bodySubagentHarness === 'string' && bodySubagentHarness
          ? { subagentHarness: bodySubagentHarness }
          : {}),
        ...(typeof bodySubagentModel === 'string' ? { subagentModel: bodySubagentModel } : {}),
        ...(model ? { model } : {}),
        ...(toolProfile ? { toolProfile } : {}),
        ...(tile ? { tile } : {}),
        ...(bodyEphemeral === true ? { ephemeral: true } : {}),
        ...(listen ? { listen } : {})
      })
    } catch (err) {
      return res.status(400).json({ error: (err as Error).message })
    }
    if (folder) threadManager.update(thread.id, { cwd: folder })
    // Optional: pre-bind the thread to a specific backend (e.g. 'claude-code')
    // so the routing layer picks the right adapter on the first message.
    if (backendKind && opts?.backend && 'forKind' in opts.backend) {
      const routing = opts.backend as RoutingBackend
      const targetBackend = routing.forKind(backendKind)
      if (targetBackend) {
        try {
          // The adapter's own registry callback persists the binding.
          // Pass `orgId` for backend-side bookkeeping (separate concern from
          // thread.workspaceIds — backends still use orgId to scope cwd etc).
          const sessionOrgId = legacyOrgId ?? (workspaceIds && workspaceIds.length > 0 ? workspaceIds[0] : undefined)
          await targetBackend.createSession(label, {
            threadKey: thread.id,
            kind: 'thread',
            ...(folder ? { cwd: folder } : typeof cwd === 'string' && cwd ? { cwd } : {}),
            ...(sessionOrgId ? { orgId: sessionOrgId } : {}),
            ...(contextWindow ? { contextWindow } : {}),
            ...(harness ? { harness } : {}),
            ...(model ? { model: { provider: 'anthropic', model } } : {})
          })
        } catch (err: any) {
          console.error(`[threads] failed to bind thread "${thread.id}" to backend "${backendKind}":`, err.message)
        }
      }
    } else if (contextWindow) {
      await applyContextWindow(thread.id, contextWindow)
    }
    opts?.callInput?.start(thread)
    res.status(201).json({ thread: decorateThread(thread) })
  })

  // Manual order (drag to reorder). Body: { ids: string[], pinned?: boolean }:
  // one list group (pinned or not) in its new order; `pinned` moves every
  // listed thread into that group (a drag across the pinned line). Every
  // changed thread goes out on `thread.updated` as { sortOrder, pinnedAt? }.
  router.post('/api/threads/reorder', (req, res) => {
    const { ids, pinned } = req.body ?? {}
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > MAX_REORDER ||
      !ids.every((id) => typeof id === 'string' && id.length > 0)
    ) {
      return res.status(400).json({ error: `ids must be 1–${MAX_REORDER} thread ids` })
    }
    if (new Set(ids).size !== ids.length) return res.status(400).json({ error: 'ids must not repeat' })
    if (pinned !== undefined && typeof pinned !== 'boolean') {
      return res.status(400).json({ error: 'pinned must be a boolean' })
    }
    const unknown = (ids as string[]).find((id) => !threadManager.get(id))
    if (unknown) return res.status(404).json({ error: `Thread not found: ${unknown}` })
    try {
      const changed = threadManager.reorder(ids, pinned === undefined ? {} : { pinned })
      res.json({ threads: (ids as string[]).map((id) => threadManager.get(id)), changed: changed.length })
    } catch (err) {
      if (err instanceof FolderError) return res.status(err.status).json({ error: err.message })
      throw err
    }
  })

  // User-made folders (one level: threads inside folders). Folder changes go
  // out on `thread.folders` { folders }; a thread filed or unfiled goes out on
  // `thread.updated` { folderId, sortOrder: null }.
  const folderFail = (res: Response, err: unknown) => {
    if (err instanceof FolderError) return res.status(err.status).json({ error: err.message })
    throw err
  }

  router.get('/api/thread-folders', (_req, res) => {
    res.json({ folders: threadManager.listFolders() })
  })

  router.post('/api/thread-folders', (req, res) => {
    try {
      res.status(201).json({ folder: threadManager.createFolder(req.body?.name) })
    } catch (err) {
      folderFail(res, err)
    }
  })

  router.patch('/api/thread-folders/:id', (req, res) => {
    try {
      const folder = threadManager.renameFolder(req.params.id, req.body?.name)
      if (!folder) return res.status(404).json({ error: 'Folder not found' })
      res.json({ folder })
    } catch (err) {
      folderFail(res, err)
    }
  })

  // Deletes the folder only: its threads go back to the main list.
  router.delete('/api/thread-folders/:id', (req, res) => {
    if (!threadManager.deleteFolder(req.params.id)) return res.status(404).json({ error: 'Folder not found' })
    res.json({ success: true })
  })

  // Body: { folderId: string | null } — into that folder, or back to the main list.
  router.put('/api/threads/:key/folder', (req, res) => {
    const folderId = req.body?.folderId
    if (folderId !== null && (typeof folderId !== 'string' || !folderId)) {
      return res.status(400).json({ error: 'folderId must be a folder id or null' })
    }
    try {
      const thread = threadManager.moveToFolder(req.params.key, folderId)
      if (!thread) return res.status(404).json({ error: 'Thread not found' })
      res.json({ thread })
    } catch (err) {
      folderFail(res, err)
    }
  })

  router.delete('/api/threads/:key', (req, res) => {
    // Any thread may be archived, presence threads included: archiving clears
    // the role and the presence module puts a fresh thread in its place.
    const thread = threadManager.get(req.params.key)
    // Ending an ephemeral thread (a call) always stops its agent: the call is over, even a queued turn.
    const busy =
      !!thread &&
      !thread.archived &&
      (thread.ephemeral === true || (!!thread.agentStatus && thread.agentStatus !== 'idle'))
    const deleted = threadManager.delete(req.params.key)
    if (!deleted) return res.status(404).json({ error: 'Thread not found' })
    if (thread) opts?.callInput?.stop(thread.id)
    const sessionKey = opts?.chatModule?.getSessionKeyForThread(req.params.key) ?? deriveSessionKey(req.params.key)
    // A deleted thread must not keep a turn running in the background.
    if (busy) {
      backendForSession(sessionKey)
        ?.abort(sessionKey)
        .catch(() => {
          /* best-effort — the thread is already archived */
        })
    }
    // Nor may its subagents keep running — children (Claude subagents and
    // harness runs) can be live while the parent turn is idle, so this runs
    // whether or not `busy` was set. Fire and forget, like the abort above.
    const b = opts?.backend
    const instances: AgentBackend[] =
      b && 'all' in b && typeof (b as RoutingBackend).all === 'function'
        ? (b as RoutingBackend).all().map((i) => i.backend)
        : b
          ? [b as AgentBackend]
          : []
    for (const inst of instances) {
      inst
        .listSubagents(sessionKey)
        .then((children) => {
          for (const child of children) {
            if (child.status === 'idle') continue
            backendForSession(child.sessionKey)
              ?.stopSubagent?.(child.sessionKey)
              ?.catch(() => {
                /* best-effort — the thread is already archived */
              })
          }
        })
        .catch(() => {
          /* best-effort — the thread is already archived */
        })
    }
    res.json({ success: true })
  })

  router.patch('/api/threads/:key', async (req, res) => {
    const {
      label,
      orgId: legacyOrgId,
      workspaceIds: bodyWorkspaceIds,
      membraneId,
      contextWindow: bodyContextWindow,
      presence: bodyPresence,
      subagentBackend: bodySubagentBackend,
      subagentHarness: bodySubagentHarness,
      subagentModel: bodySubagentModel,
      model: bodyModel,
      pinnedRepoPath: bodyPinnedRepoPath,
      pinned,
      openFiles: bodyOpenFiles,
      harness: bodyHarness
    } = req.body
    // The harness profile is the one selector: `harness` names a profile whose
    // adapter maps to a thread-capable backend; `subagentHarness` names any
    // profile ('' clears). Both 400 on an unknown profile.
    let harnessPatch: { harness?: string | null; cwd?: string } = {}
    if (bodyHarness !== undefined) {
      const profile = bodyHarness ? opts?.harnesses?.profiles()[bodyHarness] : undefined
      if (bodyHarness && !profile) {
        return res.status(400).json({ error: `Unknown harness profile "${bodyHarness}"` })
      }
      const kind = profile ? threadBackendKindFor(profile) : null
      if (profile && !kind) {
        return res.status(400).json({ error: `Harness "${bodyHarness}" cannot run a thread` })
      }
      const refusal = kind && threadManager.get(req.params.key)?.toolProfile ? toolProfileKindError(kind) : undefined
      if (refusal) return res.status(400).json({ error: refusal })
      harnessPatch = { harness: bodyHarness || null }
      // An ACP thread refuses a cwd outside the profile's allowedRoots or in a
      // private directory — give it a folder it may work in, or refuse the switch
      // up front (the backend guards sendMessage too).
      if (profile && kind === 'acp') {
        const sessionCwd = routingBackend()?.lookup?.(req.params.key)?.cwd
        const current = threadManager.get(req.params.key)
        if (opts?.agentRoutes && current) {
          const found = opts.agentRoutes.folder(current, { profile: bodyHarness }, { sessionCwd })
          if (found && 'error' in found) return res.status(400).json({ error: found.error })
          if (found) harnessPatch.cwd = found.cwd
        } else {
          const err = sessionCwd ? opts?.harnesses?.checkHarnessCwd?.(bodyHarness, sessionCwd) : undefined
          if (err) return res.status(400).json({ error: err })
        }
      }
    }
    let subagentHarnessPatch: { subagentHarness?: string | null } = {}
    if (bodySubagentHarness !== undefined) {
      if (bodySubagentHarness && !opts?.harnesses?.profiles()[bodySubagentHarness]) {
        return res.status(400).json({ error: `Unknown harness profile "${bodySubagentHarness}"` })
      }
      subagentHarnessPatch = { subagentHarness: bodySubagentHarness || null }
    }
    if (label !== undefined && (typeof label !== 'string' || !label.trim())) {
      return res.status(400).json({ error: 'label must be a non-empty string' })
    }
    if (pinned !== undefined && typeof pinned !== 'boolean') {
      return res.status(400).json({ error: 'pinned must be a boolean' })
    }
    // The open files of the file view: `{ paths, active }`, or null to clear.
    let openFilesPatch: { openFiles?: OpenFiles | null } = {}
    if (bodyOpenFiles === null) openFilesPatch = { openFiles: null }
    else if (bodyOpenFiles !== undefined) {
      const parsed = parseOpenFiles(bodyOpenFiles)
      if ('error' in parsed) return res.status(400).json({ error: parsed.error })
      openFilesPatch = parsed
    }
    // Translate legacy `orgId` body field. Empty/`_global` → empty array
    // so a PATCH with `orgId: '_global'` actually moves a thread to global.
    const workspaceIds =
      bodyWorkspaceIds !== undefined
        ? bodyWorkspaceIds
        : legacyOrgId !== undefined
          ? legacyOrgId === '_global'
            ? []
            : [legacyOrgId]
          : undefined
    const contextWindow =
      bodyContextWindow !== undefined
        ? typeof bodyContextWindow === 'number' && bodyContextWindow > 0
          ? bodyContextWindow
          : undefined
        : undefined
    // Translate the wire form for `presence` into the ThreadManager patch.
    //   undefined   → don't touch
    //   null/false  → clear role
    //   'internal' | 'gateway' → set role
    const presencePatch: { presence?: 'internal' | 'gateway' | null } =
      bodyPresence === undefined
        ? {}
        : bodyPresence === null || bodyPresence === false
          ? { presence: null }
          : bodyPresence === 'internal' || bodyPresence === 'gateway'
            ? { presence: bodyPresence }
            : {}
    let thread
    try {
      thread = threadManager.update(req.params.key, {
        label: label?.trim(),
        membraneId,
        workspaceIds,
        ...(bodyContextWindow !== undefined ? { contextWindow } : {}),
        ...presencePatch,
        ...openFilesPatch,
        ...harnessPatch,
        ...subagentHarnessPatch,
        ...(bodySubagentBackend !== undefined ? { subagentBackend: bodySubagentBackend ?? null } : {}),
        ...(bodySubagentModel !== undefined ? { subagentModel: bodySubagentModel ?? null } : {}),
        ...(bodyModel !== undefined ? { model: bodyModel ?? null } : {}),
        ...(bodyPinnedRepoPath !== undefined ? { pinnedRepoPath: bodyPinnedRepoPath ?? null } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
        // A harness or model set on its own replaces a saved route: the route reads from them again.
        ...(bodyHarness !== undefined || bodyModel !== undefined ? { route: null } : {}),
        ...(bodySubagentHarness !== undefined || bodySubagentBackend !== undefined || bodySubagentModel !== undefined
          ? { subagentRoute: null }
          : {})
      })
    } catch (err) {
      return res.status(400).json({ error: (err as Error).message })
    }
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    if (bodyContextWindow !== undefined) await applyContextWindow(thread.id, contextWindow)
    // A harness change rebinds the session through the same path PATCH
    // /backend uses (history seeded; the old transcript untouched).
    if (bodyHarness) {
      const kind = threadBackendKindFor(opts?.harnesses?.profiles()[bodyHarness])!
      const rebound = await rebindThreadBackend(thread, kind)
      if (rebound !== true) return res.status(rebound.status).json(rebound.body)
    }
    res.json({ thread: decorateThread(thread) })
  })

  /** Rebind a thread's session to another backend kind: read the current
   *  history, create the session on the target kind seeded with it, and
   *  update the registry binding. Shared by PATCH /backend and PATCH {harness}. */
  async function rebindThreadBackend(
    thread: ThreadInfo,
    newKind: AgentBackendKind
  ): Promise<true | { status: number; body: unknown }> {
    const routing = routingBackend()
    if (!routing) return { status: 500, body: { error: 'No routing backend available' } }
    const refusal = thread.toolProfile ? toolProfileKindError(newKind) : undefined
    if (refusal) return { status: 400, body: { error: refusal } }
    const targetBackend = routing.forKind(newKind)
    if (!targetBackend) return { status: 400, body: { error: `Backend "${newKind}" not enabled` } }

    const threadKey = thread.id
    try {
      const sessionKey = opts?.chatModule?.getSessionKeyForThread(threadKey) ?? deriveSessionKey(threadKey)

      // Read full history from the CURRENT backend BEFORE switching.
      // This preserves the conversation for the new backend.
      let seedHistory: ParsedTurn[] = []
      try {
        const currentBackend = routing.forSession(sessionKey)
        seedHistory = await currentBackend.getFullHistory(sessionKey)
      } catch {
        // Old backend may not have history — proceed without seed
      }

      // Create session on the target backend, seeded with prior conversation
      await targetBackend.createSession(thread.label, {
        threadKey,
        kind: 'thread',
        ...(thread.harness ? { harness: thread.harness } : {}),
        ...(newKind === 'acp' && thread.cwd ? { cwd: thread.cwd } : {}),
        ...(thread.model ? { model: { provider: '', model: thread.model } } : {}),
        ...(thread.contextWindow ? { contextWindow: thread.contextWindow } : {}),
        ...(seedHistory.length > 0 ? { seedHistory } : {})
      })

      // Update the registry binding so future messages route to the new backend.
      routing.bindThread({
        threadKey,
        sessionKey,
        backendKind: newKind
      })
      return true
    } catch (err) {
      return { status: 500, body: { error: 'Failed to switch backend', detail: (err as Error).message } }
    }
  }

  router.post('/api/threads/:key/entities', (req, res) => {
    const thread = threadManager.addEntity(req.params.key, req.body)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    res.json({ thread })
  })

  router.delete('/api/threads/:key/entities/:entityType/:entityRef', (req, res) => {
    const thread = threadManager.removeEntity(req.params.key, req.params.entityType as never, req.params.entityRef)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    res.json({ thread })
  })

  router.post('/api/threads/:key/forward', (req, res) => {
    const result = forwardHandler.forward(req.body.sourceThread ?? req.params.key, req.params.key, req.body)
    if (!result.success) return res.status(400).json({ error: result.error })
    res.json({ success: true })
  })

  router.get('/api/threads/:key/events', (req, res) => {
    const events = threadManager.getEvents(req.params.key, {
      limit: Number(req.query.limit) || 50,
      offset: Number(req.query.offset) || 0,
      since: req.query.since ? Number(req.query.since) : undefined
    })
    res.json({ events })
  })

  // ── Thread preview (latest message) ──────────────────────────────────

  router.get('/api/threads/:key/preview', async (req, res) => {
    const threadKey = req.params.key
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })

    let lastMessage: string | null = null

    try {
      const sessionKey = opts?.chatModule?.getSessionKeyForThread(threadKey) ?? deriveSessionKey(threadKey)
      const backend = backendForSession(sessionKey)
      if (backend) {
        const { turns } = await backend.getHistory(sessionKey)
        for (let i = turns.length - 1; i >= 0; i--) {
          const t = turns[i]
          if ((t.role === 'assistant' || t.role === 'user') && t.content) {
            const text = t.content
              .replace(/<antThinking>[\s\S]*?<\/antThinking>/g, '')
              .replace(/\[\[\s*(?:reply_to_current|reply_to:\s*[^\]]*|audio_as_voice)\s*\]\]/g, '')
              .trim()
            if (text && text !== 'NO_REPLY' && text !== 'HEARTBEAT_OK') {
              lastMessage = text.length > 120 ? text.slice(0, 120) + '...' : text
              break
            }
          }
        }
      }
    } catch {
      /* fall through */
    }

    res.json({
      lastMessage,
      agentStatus: thread.agentStatus ?? 'idle'
    })
  })

  // ── Thread preview messages (last N typed entries for rich card rendering) ──
  router.get('/api/threads/:key/preview-messages', async (req, res) => {
    const threadKey = req.params.key
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })

    const limit = Math.min(parseInt(req.query.limit as string) || 5, 20)
    type PreviewEntry = { type: string; text: string }
    const entries: PreviewEntry[] = []

    try {
      const sessionKey = opts?.chatModule?.getSessionKeyForThread(threadKey) ?? deriveSessionKey(threadKey)
      const backend = backendForSession(sessionKey)
      if (backend) {
        const { turns } = await backend.getHistory(sessionKey)
        for (let i = turns.length - 1; i >= 0 && entries.length < limit; i--) {
          const turn = turns[i] as any
          if (turn.role === 'user' && turn.content) {
            const text = turn.content.slice(0, 120)
            if (text && text !== 'NO_REPLY' && text !== 'HEARTBEAT_OK') {
              entries.push({ type: 'user', text })
            }
          } else if (turn.role === 'assistant') {
            if (turn.workItems) {
              for (const w of turn.workItems.slice(-3)) {
                if (w.type === 'tool_call') {
                  entries.push({ type: 'tool_call', text: w.name || 'tool' })
                } else if (w.type === 'thinking' && w.output) {
                  entries.push({ type: 'thinking', text: w.output.slice(0, 80) })
                }
              }
            }
            if (turn.content) {
              entries.push({ type: 'assistant', text: turn.content.slice(0, 120) })
            }
          } else if (turn.role === 'system' && turn.content) {
            entries.push({ type: 'assistant', text: turn.content.slice(0, 80) })
          }
        }
      }
    } catch {
      /* ignore */
    }

    res.json({
      messages: entries.slice(-limit),
      agentStatus: thread.agentStatus ?? 'idle'
    })
  })

  // ── Thread management endpoints ──────────────────────────────────────

  router.get('/api/threads/:key/session-info', async (_req, res) => {
    const threadKey = _req.params.key
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })

    try {
      const sessionKey = opts?.chatModule?.getSessionKeyForThread(threadKey) ?? deriveSessionKey(threadKey)
      const backend = backendForSession(sessionKey)
      const meta = backend ? await backend.getSessionMeta(sessionKey) : null
      // No session yet: report the model the first message starts on (the backend default),
      // not null, which left the settings panel showing the first family in its list.
      const fallback = meta?.model
        ? null
        : await backend?.listAvailableModels().then(
            (m) => m.defaultModel,
            () => null
          )
      const slash = fallback ? fallback.indexOf('/') : -1

      res.json({
        model: meta?.model ?? (fallback ? fallback.slice(slash + 1) : null),
        modelProvider: meta?.modelProvider ?? (fallback && slash > 0 ? fallback.slice(0, slash) : null),
        contextTokens: meta?.contextTokens ?? null,
        totalTokens: meta?.totalTokens ?? 0,
        inputTokens: meta?.inputTokens ?? 0,
        outputTokens: meta?.outputTokens ?? 0,
        compactionCount: meta?.compactionCount ?? 0,
        thinkingLevel: meta?.thinkingLevel ?? null,
        reasoningEffort: meta?.reasoningEffort ?? null,
        agentStatus: thread.agentStatus ?? 'idle',
        backendKind: meta?.backendKind ?? null,
        sessionKey
      })
    } catch {
      res.json({
        model: null,
        modelProvider: null,
        contextTokens: null,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        compactionCount: 0,
        thinkingLevel: null,
        reasoningEffort: null,
        agentStatus: thread.agentStatus ?? 'idle',
        sessionKey: null
      })
    }
  })

  // ── Context Management health — the Layer 1 filter ─────────────────
  // The live status of the tool-output filter, for the Service Health dropdown.
  router.get('/api/threads/:key/context-health', async (_req, res) => {
    const threadKey = _req.params.key
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })

    const layer1Enabled = opts?.getContextManagementConfig?.()?.filter?.enabled !== false

    let filterStats: {
      trimCount: number
      trimBytesReclaimed: number
      dedupCount: number
      dedupBytesReclaimed: number
    } | null = null

    try {
      const sessionKey = opts?.chatModule?.getSessionKeyForThread(threadKey) ?? deriveSessionKey(threadKey)
      const status = await backendForSession(sessionKey)?.getContextManagementStatus?.(sessionKey)
      if (status?.filter) filterStats = status.filter
    } catch {
      // Fall through — the response below still carries the config-derived
      // enabled flag even when the live session lookup fails.
    }

    res.json({
      healthy: layer1Enabled,
      layer1: {
        enabled: layer1Enabled,
        trimCount: filterStats?.trimCount ?? 0,
        trimBytesReclaimed: filterStats?.trimBytesReclaimed ?? 0,
        dedupCount: filterStats?.dedupCount ?? 0,
        dedupBytesReclaimed: filterStats?.dedupBytesReclaimed ?? 0
      }
    })
  })

  // ── MCP Status — per-thread MCP server health ──────────────────────
  // User-triggered check: query MCP server connection status for the
  // session bound to this thread. Never auto-teardown — previous attempt
  // at auto-verification caused destructive session teardown on init.
  router.get('/api/threads/:key/mcp-status', async (req, res) => {
    const threadKey = req.params.key
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })

    const sessionKey = opts?.chatModule?.getSessionKeyForThread(threadKey) ?? deriveSessionKey(threadKey)
    const backend = backendForSession(sessionKey)
    if (!backend?.getMcpStatus) {
      return res.json({ servers: [], backendKind: backend?.kind ?? null })
    }

    try {
      const servers = await backend.getMcpStatus(sessionKey)
      res.json({ servers, backendKind: backend.kind })
    } catch (err: any) {
      res.status(500).json({ error: err?.message ?? 'MCP status check failed' })
    }
  })

  // ── MCP Reconnect — re-establish MCP for a thread's session ────────
  // User-triggered reconnect of the session's MCP servers. Must never fire automatically.
  router.post('/api/threads/:key/mcp-reconnect', async (req, res) => {
    const threadKey = req.params.key
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })

    const sessionKey = opts?.chatModule?.getSessionKeyForThread(threadKey) ?? deriveSessionKey(threadKey)
    const backend = backendForSession(sessionKey)
    if (!backend?.reconnectMcp) {
      return res.status(400).json({ error: 'Backend does not support MCP reconnect' })
    }

    try {
      const result = await backend.reconnectMcp(sessionKey)
      res.json({ ok: true, ...result })
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message ?? 'MCP reconnect failed' })
    }
  })

  // ── AskUserQuestion — pending list + submit ──────────────────────────
  // Sovereign holds Claude Code `AskUserQuestion` tool calls open in the
  // agent-backend PreToolUse hook until the user submits answers here. The
  // pending list is the source of truth for the inline question card the
  // client renders below the requesting turn. Note the sessionKey → threadKey
  // resolution: the store keys by sessionKey (which for the primary agent
  // equals the threadKey via deriveSessionKey); subagent AskUserQuestion calls
  // would key by the subagent's sessionKey and are surfaced under the parent
  // thread by resolving through opts.chatModule.
  router.get('/api/threads/:key/questions/pending', (req, res) => {
    const threadKey = req.params.key
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    if (!opts?.askUserQuestionStore) return res.json({ pending: [] })
    const sessionKey = opts.chatModule?.getSessionKeyForThread(threadKey) ?? deriveSessionKey(threadKey)
    const pending = opts.askUserQuestionStore.listPending(sessionKey)
    res.json({ pending })
  })

  router.post('/api/threads/:key/questions/:toolCallId/answer', (req, res) => {
    const threadKey = req.params.key
    const toolCallId = req.params.toolCallId
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    if (!opts?.askUserQuestionStore) return res.status(503).json({ error: 'AskUserQuestion store not wired' })
    const body = (req.body ?? {}) as {
      questions?: unknown[]
      answers?: Record<string, string>
      annotations?: Record<string, { custom?: boolean; notes?: string }>
    }
    if (!Array.isArray(body.questions) || typeof body.answers !== 'object' || body.answers === null) {
      return res.status(400).json({ error: 'Body must include {questions, answers}' })
    }
    const ok = opts.askUserQuestionStore.submit(toolCallId, {
      questions: body.questions,
      answers: body.answers,
      annotations: body.annotations
    })
    if (!ok) return res.status(404).json({ error: 'No pending question with that tool_use_id' })
    res.json({ ok: true })
  })

  router.delete('/api/threads/:key/questions/:toolCallId', (req, res) => {
    const toolCallId = req.params.toolCallId
    if (!opts?.askUserQuestionStore) return res.status(503).json({ error: 'AskUserQuestion store not wired' })
    opts.askUserQuestionStore.abort(toolCallId, 'user cancelled')
    res.json({ ok: true })
  })

  router.post('/api/threads/clear-lock', (req, res) => {
    const { sessionKey } = req.body ?? {}
    if (!sessionKey) return res.status(400).json({ error: 'sessionKey required' })
    const thread = threadManager.get(sessionKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    threadManager.update(thread.id, { agentStatus: 'idle' })
    res.json({ success: true, thread })
  })

  router.post('/api/threads/stop', (req, res) => {
    const { sessionKey } = req.body ?? {}
    if (!sessionKey) return res.status(400).json({ error: 'sessionKey required' })
    const thread = threadManager.get(sessionKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    threadManager.update(thread.id, { agentStatus: 'idle' })
    res.json({ success: true, thread })
  })

  router.get('/api/models', async (req, res) => {
    try {
      // ?harness=<profile> lists the models that profile can run. ?backend=<kind>
      // stays for compatibility; omitted falls back to the default backend.
      const harnessName = req.query.harness as string | undefined
      if (harnessName !== undefined) {
        const profile = opts?.harnesses?.profiles()[harnessName]
        if (!profile) return res.status(400).json({ error: `Unknown harness profile "${harnessName}"` })
        const kind = threadBackendKindFor(profile)
        const backend = kind ? routingBackend()?.forKind(kind) : undefined
        if (backend) return res.json(await backend.listAvailableModels())
        return res.json({ models: profile.model ? [profile.model] : [], defaultModel: profile.model ?? null })
      }
      const backendKind = req.query.backend as AgentBackendKind | undefined
      let backend: AgentBackend | null | undefined
      if (backendKind && opts?.backend && 'forKind' in opts.backend) {
        backend = (opts.backend as RoutingBackend).forKind(backendKind)
      }
      if (!backend) backend = defaultBackend()
      if (!backend) return res.json({ models: [], defaultModel: null })
      const result = await backend.listAvailableModels()
      res.json(result)
    } catch {
      res.json({ models: [], defaultModel: null })
    }
  })

  // ── Harness profiles — the one selector for threads and subagents ──────
  // `thread`: the profile's adapter can run a thread today. `subagent`: every
  // profile can run an agents_spawn subagent.
  router.get('/api/harnesses', (_req, res) => {
    const profiles = opts?.harnesses?.profiles() ?? {}
    const endpoints = opts?.harnesses?.endpoints?.() ?? {}
    res.json({
      harnesses: Object.entries(profiles).map(([name, p]) => ({
        name,
        adapter: p.adapter,
        ...(p.model ? { model: p.model } : {}),
        ...(p.endpoint ? { endpoint: { name: p.endpoint, local: endpoints[p.endpoint]?.local ?? false } } : {}),
        thread: threadBackendKindFor(p) !== null,
        subagent: true
      })),
      // The profile an unset (Inherit) subagent harness resolves to, so the
      // client renders the same effective profile agents_spawn would use.
      subagentDefault: opts?.harnesses?.subagentDefault?.() ?? 'claude'
    })
  })

  // ── Backend listing — enabled backends + connection status ──────────
  router.get('/api/backends', (_req, res) => {
    if (!opts?.backend || !('all' in opts.backend)) {
      return res.json({ backends: [], defaultBackend: null })
    }
    const routing = opts.backend as RoutingBackend
    // A session owner (the harness runs) is not a backend a thread can pick.
    const all = routing.all().filter((inst) => !inst.backend.ownsSession)
    const def = routing.default()
    res.json({
      backends: all.map((inst) => ({
        kind: inst.kind,
        status: inst.backend.status()
      })),
      defaultBackend: def?.kind ?? null
    })
  })

  router.get('/api/efforts', async (req, res) => {
    try {
      // Accept ?backend=<kind> to query efforts from a specific backend.
      // Falls back to the default backend when omitted (back-compat).
      const backendKind = req.query.backend as AgentBackendKind | undefined
      let backend: AgentBackend | null | undefined
      if (backendKind && opts?.backend && 'forKind' in opts.backend) {
        backend = (opts.backend as RoutingBackend).forKind(backendKind)
      }
      if (!backend) backend = defaultBackend()
      if (!backend || !backend.listAvailableEfforts) {
        return res.json({ efforts: [], defaultEffort: null })
      }
      const result = await backend.listAvailableEfforts()
      res.json(result)
    } catch {
      res.json({ efforts: [], defaultEffort: null })
    }
  })

  router.patch('/api/threads/:key/context-window', async (req, res) => {
    const threadKey = req.params.key
    const { contextWindow } = req.body ?? {}
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    const value = typeof contextWindow === 'number' && contextWindow > 0 ? contextWindow : undefined
    threadManager.update(threadKey, { contextWindow: value })
    await applyContextWindow(threadKey, value)
    res.json({ success: true, contextWindow: value, thread: { ...thread, contextWindow: value } })
  })

  router.patch('/api/threads/:key/effort', async (req, res) => {
    const threadKey = req.params.key
    const { effort } = req.body ?? {}
    if (!effort) return res.status(400).json({ error: 'effort required' })
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    try {
      const sessionKey = opts?.chatModule?.getSessionKeyForThread(threadKey) ?? deriveSessionKey(threadKey)
      const backend = backendForSession(sessionKey)
      if (!backend) return res.status(500).json({ error: 'No backend available' })
      if (!backend.setSessionEffort) return res.status(400).json({ error: 'Backend does not support reasoning effort' })
      await backend.setSessionEffort(sessionKey, effort)
      res.json({ success: true, effort, thread })
    } catch (err) {
      res.status(500).json({ error: 'Failed to update effort', detail: (err as Error).message })
    }
  })

  router.post('/api/threads/switch-effort', async (req, res) => {
    const { sessionKey, effort } = req.body ?? {}
    if (!sessionKey) return res.status(400).json({ error: 'sessionKey required' })
    if (!effort) return res.status(400).json({ error: 'effort required' })
    const thread = threadManager.get(sessionKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    try {
      const derivedKey = opts?.chatModule?.getSessionKeyForThread(sessionKey) ?? deriveSessionKey(sessionKey)
      const backend = backendForSession(derivedKey)
      if (!backend) return res.status(500).json({ error: 'No backend available' })
      if (!backend.setSessionEffort) return res.status(400).json({ error: 'Backend does not support reasoning effort' })
      await backend.setSessionEffort(derivedKey, effort)
      res.json({ success: true, effort, thread })
    } catch (err) {
      res.status(500).json({ error: 'Failed to update effort', detail: (err as Error).message })
    }
  })

  router.patch('/api/threads/:key/model', async (req, res) => {
    const threadKey = req.params.key
    const { model } = req.body ?? {}
    if (!model) return res.status(400).json({ error: 'model required' })
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })

    try {
      const sessionKey = opts?.chatModule?.getSessionKeyForThread(threadKey) ?? deriveSessionKey(threadKey)
      const backend = backendForSession(sessionKey)
      if (!backend) return res.status(500).json({ error: 'No backend available' })
      const slashIdx = model.indexOf('/')
      const provider = slashIdx > 0 ? model.slice(0, slashIdx) : ''
      const modelName = slashIdx > 0 ? model.slice(slashIdx + 1) : model
      await backend.setSessionModel(sessionKey, provider, modelName)
      threadManager.update(threadKey, { model: modelName, route: null })
      res.json({ success: true, model, thread })
    } catch (err) {
      res.status(500).json({ error: 'Failed to update model', detail: (err as Error).message })
    }
  })

  // ── Agent routes: harness → provider → model → version, per role ────
  /** Each role's route and what it may choose from: the answer of GET and PUT alike. */
  const routesBody = (routes: AgentRoutesService, thread: ThreadInfo) => {
    const decorated = decorateThread(thread)
    const cwd = routingBackend()?.lookup?.(thread.id)?.cwd
    const main = routes.current(decorated, 'thread')
    const sub = routes.current(decorated, 'subagent')
    // The folder choice, for a main agent whose harness takes one.
    const run = routes.run(main.route)
    const found = run ? routes.folder(decorated, run, { sessionCwd: cwd }) : undefined
    const folder =
      run && found
        ? { cwd: 'cwd' in found ? routes.displayFolder(found.cwd) : '', choices: routes.folderChoices(run) }
        : undefined
    return {
      main: { route: main.route, context: routes.context('thread', cwd, decorated), ...(folder ? { folder } : {}) },
      subagent: { route: sub.route, inherited: !!sub.inherited, context: routes.context('subagent', cwd) }
    }
  }

  router.get('/api/threads/:key/routes', async (req, res) => {
    const routes = opts?.agentRoutes
    if (!routes) return res.status(501).json({ error: 'Agent routes are not available' })
    const thread = threadManager.resolve(req.params.key)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    await routes.refresh()
    res.json(routesBody(routes, thread))
  })

  /**
   * Save a thread's routes. `route` moves the thread: its harness profile
   * (rebinding the session when the backend changes) and its model. `cwd` sets
   * the folder of a CLI-harness thread (on its own: for the current route).
   * `subagentRoute` sets the subagent harness and model; `null` returns to the
   * global subagent defaults. A route `routeAvailability` refuses gets 400 with
   * the reason, the level it failed at and the role; nothing is saved.
   */
  router.put('/api/threads/:key/routes', async (req, res) => {
    const routes = opts?.agentRoutes
    if (!routes) return res.status(501).json({ error: 'Agent routes are not available' })
    const thread = threadManager.resolve(req.params.key)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })
    const body = (req.body ?? {}) as { route?: unknown; subagentRoute?: unknown; cwd?: unknown }
    const cwd = routingBackend()?.lookup?.(thread.id)?.cwd
    if (body.cwd !== undefined && (typeof body.cwd !== 'string' || !body.cwd)) {
      return res.status(400).json({ error: 'cwd must be a folder', role: 'thread' })
    }
    const chosen = body.cwd as string | undefined
    await routes.refresh()
    const decorated = decorateThread(thread)
    const mainRoute = body.route ?? (chosen ? routes.current(decorated, 'thread').route : undefined)
    let folder: string | undefined

    const checked: Array<{ role: RouteRole; route: AgentRoute }> = []
    for (const [role, raw] of [
      ['thread', mainRoute],
      ['subagent', body.subagentRoute]
    ] as const) {
      if (raw === undefined || (role === 'subagent' && raw === null)) continue
      const route = bodyRoute(raw)
      if (!route) return res.status(400).json({ error: 'A route needs harness, provider, model and version', role })
      const checkedThread = chosen ? { ...decorated, cwd: chosen } : decorated
      const verdict = routeAvailability(route, routes.context(role, cwd, checkedThread))
      if (!verdict.ok) return res.status(400).json({ error: verdict.reason, level: verdict.level, role })
      const run = routes.run(route)
      if (!run) {
        return res.status(400).json({ error: `No harness profile runs ${route.harness}`, level: 'harness', role })
      }
      // Refused here, before anything is saved.
      const kind = threadBackendKindFor(opts?.harnesses?.profiles()[run.profile] ?? { adapter: route.harness })
      const refusal = role === 'thread' && thread.toolProfile && kind ? toolProfileKindError(kind) : undefined
      if (refusal) return res.status(400).json({ error: refusal, level: 'harness', role })
      if (role === 'thread') {
        const found = routes.folder(decorated, run, { sessionCwd: cwd, chosen })
        if (found && 'error' in found) {
          return res.status(400).json({ error: found.error, level: 'harness', role })
        }
        folder = found?.cwd
      }
      checked.push({ role, route })
    }

    for (const { role, route } of checked) {
      const run = routes.run(route)!
      if (role === 'subagent') {
        threadManager.update(thread.id, {
          subagentRoute: route,
          subagentHarness: run.profile,
          subagentModel: run.model
        })
        continue
      }
      const profiles = opts?.harnesses?.profiles() ?? {}
      const kind = threadBackendKindFor(profiles[run.profile] ?? { adapter: route.harness })
      if (!kind) {
        return res.status(400).json({ error: `${route.harness} cannot run a thread`, level: 'harness', role })
      }
      const before = decorateThread(thread).harness
      const boundKind = routingBackend()?.lookup?.(thread.id)?.backendKind
      threadManager.update(thread.id, {
        harness: run.profile,
        model: run.model,
        route,
        ...(folder ? { cwd: folder } : {})
      })
      // A new profile, or a session bound to another backend, rebinds (history
      // seeded); a thread with no session yet starts on the saved profile.
      if (before !== run.profile || (boundKind !== undefined && boundKind !== kind)) {
        const rebound = await rebindThreadBackend(thread, kind)
        if (rebound !== true) return res.status(rebound.status).json(rebound.body)
      } else {
        const sessionKey = opts?.chatModule?.getSessionKeyForThread(thread.id) ?? deriveSessionKey(thread.id)
        try {
          await backendForSession(sessionKey)?.setSessionModel(sessionKey, '', run.model)
        } catch {
          /* the session may not exist yet; it starts on the thread's model */
        }
      }
    }
    if (body.subagentRoute === null) {
      threadManager.update(thread.id, { subagentRoute: null, subagentHarness: null, subagentModel: null })
    }

    const saved = threadManager.get(thread.id)!
    res.json({ thread: decorateThread(saved), ...routesBody(routes, saved) })
  })

  // ── Backend switch — rebind a thread to a different backend ─────────
  router.patch('/api/threads/:key/backend', async (req, res) => {
    const threadKey = req.params.key
    const { backend: newKind } = req.body ?? {}
    if (!newKind) return res.status(400).json({ error: 'backend required' })
    const thread = threadManager.get(threadKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })

    const rebound = await rebindThreadBackend(thread, newKind as AgentBackendKind)
    if (rebound !== true) return res.status(rebound.status).json(rebound.body)
    res.json({ success: true, backend: newKind, thread })
  })

  router.post('/api/threads/switch-model', async (req, res) => {
    const { sessionKey, model } = req.body ?? {}
    if (!sessionKey) return res.status(400).json({ error: 'sessionKey required' })
    if (!model) return res.status(400).json({ error: 'model required' })
    const thread = threadManager.get(sessionKey)
    if (!thread) return res.status(404).json({ error: 'Thread not found' })

    try {
      const derivedKey = opts?.chatModule?.getSessionKeyForThread(sessionKey) ?? deriveSessionKey(sessionKey)
      const backend = backendForSession(derivedKey)
      if (!backend) return res.status(500).json({ error: 'No backend available' })
      const slashIdx = model.indexOf('/')
      const provider = slashIdx > 0 ? model.slice(0, slashIdx) : ''
      const modelName = slashIdx > 0 ? model.slice(slashIdx + 1) : model
      await backend.setSessionModel(derivedKey, provider, modelName)
      res.json({ success: true, model, thread })
    } catch (err) {
      res.status(500).json({ error: 'Failed to update model', detail: (err as Error).message })
    }
  })

  // Subagent listing — children of a thread, aggregated across enabled backends.
  router.get('/api/threads/:key/subagents', async (req, res) => {
    try {
      const threadKey = req.params.key
      const parentSessionKey =
        threadKey === 'main'
          ? 'agent:main:main'
          : threadKey.startsWith('agent:')
            ? threadKey
            : `agent:main:thread:${threadKey}`
      const routing = opts?.backend
      const subagents: SubagentSummary[] = []
      if (routing && 'all' in routing) {
        for (const inst of (routing as RoutingBackend).all()) {
          try {
            const list = await inst.backend.listSubagents(parentSessionKey)
            subagents.push(...list)
          } catch {
            /* ignore per-backend errors */
          }
        }
      }
      res.json({ subagents })
    } catch (err: any) {
      console.error('Failed to list subagents:', err.message)
      res.status(500).json({ error: 'Failed to list subagents' })
    }
  })

  // Thread / subagent history — fetch chat history for a session
  // Thread cron jobs endpoint
  router.get('/api/threads/:key/crons', async (req, res) => {
    const cronService = opts?.cronService
    if (!cronService) return res.json({ crons: [] })
    try {
      const threadKey = req.params.key
      const jobs = await Promise.race([
        cronService.list(true),
        new Promise<any[]>((_, reject) => setTimeout(() => reject(new Error('cron list timeout')), 5000))
      ]).catch(() => [] as any[])
      res.json({ crons: jobs.filter((j) => j.threadKey === threadKey) })
    } catch (err: any) {
      res.status(500).json({ error: err.message })
    }
  })

  // Session tree — flat list of threads at top level (no special "main"
  // root any more), each with their subagents as children. Returned as an
  // array so the UI renders the drawer with N independent threads.
  router.get('/api/sessions/tree', async (_req, res) => {
    const threads = threadManager.list()
    const now = Date.now()

    interface SessionNode {
      id: string
      kind: 'thread' | 'subagent' | 'cron' | 'cron-run' | 'event-agent'
      label: string
      parentId: string | null
      updatedAt: number
      totalTokens: number
      children: SessionNode[]
    }

    const activityMap = await collectActivityMap(opts?.backend)

    /** Index by thread UUID so subagent attachment is O(1). */
    const threadNodes = new Map<string, SessionNode>()

    const topLevel: SessionNode[] = []
    for (const t of threads) {
      const overlayTs = activityMap.get(t.id) ?? 0
      const node: SessionNode = {
        id: t.id,
        kind: 'thread',
        label: t.label,
        parentId: null,
        updatedAt: Math.max(overlayTs, t.lastActivity ?? 0, t.createdAt ?? 0) || now,
        totalTokens: 0,
        children: []
      }
      topLevel.push(node)
      threadNodes.set(t.id, node)
    }

    // Populate totalTokens for threads with recent activity.
    try {
      const activeIds = [...activityMap.keys()].filter((id) => threadNodes.has(id))
      if (activeIds.length > 0) {
        const metas = await Promise.allSettled(
          activeIds.map(async (id) => {
            const sessionKey = opts?.chatModule?.getSessionKeyForThread(id) ?? deriveSessionKey(id)
            const backend = backendForSession(sessionKey)
            const meta = backend ? await backend.getSessionMeta(sessionKey) : null
            return { id, tokens: meta?.totalTokens ?? 0 }
          })
        )
        for (const r of metas) {
          if (r.status === 'fulfilled' && r.value.tokens > 0) {
            const node = threadNodes.get(r.value.id)
            if (node) node.totalTokens = r.value.tokens
          }
        }
      }
    } catch {
      /* best-effort — tree still works without token counts */
    }

    // Attach subagents under their parent threads.
    try {
      const routing = opts?.backend
      const instances: AgentBackend[] =
        routing && 'all' in routing && typeof (routing as RoutingBackend).all === 'function'
          ? (routing as RoutingBackend).all().map((i) => i.backend)
          : routing
            ? [routing as AgentBackend]
            : []

      const allSubagents: SubagentSummary[] = []
      const subagentSessions: SessionSummary[] = []
      for (const inst of instances) {
        try {
          allSubagents.push(...(await inst.listSubagents()))
        } catch {
          /* ignore */
        }
        try {
          subagentSessions.push(...(await inst.listSessions({ kind: 'subagent' })))
        } catch {
          /* ignore */
        }
      }
      // childId → parentId (both UUIDs in the new model).
      const parentMap = new Map<string, string>()
      for (const s of subagentSessions) {
        if (s.parentKey) parentMap.set(s.key, s.parentKey)
      }
      for (const sub of allSubagents) {
        const parentId = parentMap.get(sub.sessionKey)
        if (!parentId) continue
        const parentNode = threadNodes.get(parentId)
        if (!parentNode) continue
        const updatedAt = sub.lastActivity ?? activityMap.get(sub.sessionKey) ?? now
        parentNode.children.push({
          id: sub.sessionKey,
          kind: 'subagent',
          label: sub.label ?? sub.sessionKey.slice(0, 8),
          parentId: parentNode.id,
          updatedAt,
          totalTokens: 0,
          children: []
        })
      }
    } catch {
      /* backend unavailable — flat tree only */
    }

    // Sort: threads by activity, subagents within each thread by activity.
    topLevel.sort((a, b) => b.updatedAt - a.updatedAt)
    for (const node of topLevel) {
      if (node.children.length > 0) node.children.sort((a, b) => b.updatedAt - a.updatedAt)
    }

    // Trim stale subagents (>24h since their parent's latest activity).
    const DAY_MS = 24 * 60 * 60 * 1000
    for (const node of topLevel) {
      node.children = node.children.filter((sub) => now - sub.updatedAt < DAY_MS)
    }

    res.json({ tree: topLevel })
  })

  return router
}

// Legacy export for backwards compat
const router = Router()
router.get('/api/threads', (_req, res) => res.status(501).json({ error: 'Use createThreadRoutes()' }))
export { router as threadRoutes }
