// Canonical thread data shape — the single serializable contract shared by
// the server (registry, routes, scheduler) and the client (stores, UI).
//
// Threads are identified by a bare UUID `id` end-to-end (post-UUID refactor);
// `label` is the mutable display name. There is deliberately NO `key` field —
// the old human-key model is gone, and keeping a single source of truth here
// means a stale `thread.key` access anywhere is a compile error.

import type { AgentStatus } from './agent-backend.js'
import type { AgentRoute } from './agent-route.js'

export type EntityType = 'branch' | 'issue' | 'pr' | 'file'

/**
 * Reference to a git-provider entity attached to a thread. `orgId` identifies
 * which org/provider hosts the entity (for issue/PR/branch routing); it does
 * NOT determine the thread's membrane — that's `ThreadInfo.membraneId`.
 */
export interface EntityBinding {
  orgId: string
  projectId: string
  entityType: EntityType
  entityRef: string
}

/** The files open in a thread's workspace. Every device on the thread shows the same list. */
export interface OpenFiles {
  /** Absolute paths, in tab order, each once. */
  paths: string[]
  /** The file shown: one of `paths`, or null. */
  active: string | null
}

/** The input mode of a call thread. */
export interface CallListen {
  mode: 'stt' | 'waker'
  /** waker: the perspective UUID on the agent's AD4M executor. */
  perspective?: string
  /** waker: the call record's IRI (`ad4m://obj/…`). */
  record?: string
}

export interface ThreadInfo {
  /**
   * Opaque, immutable UUID — primary key everywhere in the codebase.
   * URLs, registry rows, scheduler payloads, chat session mappings, etc.
   * all reference this. Set once at creation; never reassigned.
   */
  id: string
  /**
   * Human-readable display name. Mutable. Not unique. May contain anything.
   * The UI renders this; no part of the routing or storage layer should
   * branch on it.
   */
  label: string
  /**
   * Primary membrane (social/privacy context) that owns this thread.
   * Undefined = unassigned (rare — only for legacy threads whose membrane
   * couldn't be inferred during migration).
   */
  membraneId?: string
  /**
   * Code contexts (orgIds from @sovereign/orgs) attached to this thread.
   * A thread may span multiple repos; the first entry is the conventional
   * default for UI resolution. Empty array = no code context.
   */
  workspaceIds: string[]
  entities: EntityBinding[]
  /** Context window size in tokens. When set above the default (200k),
   *  the backend enables the 1M-context beta. Unset = model default. */
  contextWindow?: number
  /** Role this thread plays in the presence system.
   *    - `'internal'`  Agent's stream-of-consciousness. Receives ambient
   *                    inbound (voice, AD4M, watched-thread digests).
   *                    Carries PRESENCE_INTERNAL.md + PRESENCE_MEMORY.md. Has the
   *                    `presence_reply_*` tools.
   *                    NOT push-notified.
   *    - `'gateway'`   User's text-chat surface. Carries PRESENCE_GATEWAY.md. Normal Claude Code thread
   *                    with its own session. Has the `presence_internal_*`
   *                    tools to forward to / read internal state.
   *  At most one thread carries each role. See `plans/presence-thread-spec.md`. */
  presence?: 'internal' | 'gateway'
  /**
   * Harness profile this thread runs on (a name in `agentBackend.harnesses`).
   * The profile's adapter maps to the backend kind the session binds to.
   * Unset = the backend bound through the sessions registry (the default).
   */
  harness?: string
  /**
   * The working folder of a thread on a CLI harness (Devin, OpenCode, Pi), saved
   * with its route. Claude Code and the local LLM keep their session's folder.
   */
  cwd?: string
  /**
   * Harness profile for subagents spawned from this thread. When set,
   * `agents_spawn` routes to it unless the call passes an explicit `harness`.
   * Unset = inherit the global subagent defaults (else `claude`).
   */
  subagentHarness?: string
  /**
   * @deprecated Legacy name for `subagentHarness` holding a backend kind
   * ('claude-code' | 'local-llm'). Still honoured on read — it maps to the
   * configured profile whose adapter matches — but new writes use
   * `subagentHarness`, which supersedes this field.
   */
  subagentBackend?: string
  /**
   * Default model for subagents spawned from this thread.
   * Format: model id string (e.g. `'default'`, a local-llm model name,
   * or `'anthropic/claude-sonnet-4-20250514'`).
   * Unset = backend default.
   */
  subagentModel?: string
  /**
   * Preferred model for this thread's own inference session.
   * When set, session creation / rehydration uses this model instead
   * of the backend default. Updated via PATCH /api/threads/:key/model.
   * Format: bare model id (e.g. `'qwen3.8-27b-rocmfp4'`).
   */
  model?: string
  /**
   * Tool profile of a local-llm thread (a key of `agentBackend.localLlm.toolProfiles`):
   * the thread gets exactly those tools. Set at creation only. Unset = the general tool set.
   */
  toolProfile?: string
  /**
   * How a call thread (`toolProfile: 'call'`) gets its lines. `stt`: a participant process posts them.
   * `waker`: Sovereign reads the call record `record` in AD4M perspective `perspective` and feeds the
   * lines in itself. Set at creation only.
   */
  listen?: CallListen
  /** Base URL of the tile edit API of a call thread's video tile (loopback http). Set at creation only. */
  tile?: string
  /**
   * An ephemeral thread (a live call): it starts with no memory and ends with its work.
   * Once archived it takes no more messages and starts no more turns; its history stays.
   * Set at creation only.
   */
  ephemeral?: boolean
  /**
   * The thread's agent route (harness, provider, model, version), set in the
   * thread settings. `harness` and `model` above follow it; unset = the route
   * those two give (see agent-route.ts).
   */
  route?: AgentRoute
  /**
   * The route subagents spawned from this thread run on; `subagentHarness` and
   * `subagentModel` follow it. Unset = the global subagent defaults.
   */
  subagentRoute?: AgentRoute
  /** Absolute repo path pinned to this thread. The diff panel shows only
   *  this repo and auto-selects it. Unset = show all repos. */
  pinnedRepoPath?: string
  /** When the user pinned this thread to the top of the thread lists (ms).
   *  Pinned threads list first, most recently pinned first. Unset = not pinned.
   *  Unrelated to `pinnedRepoPath`. Set via PATCH /api/threads/:key `{ pinned }`. */
  pinnedAt?: number
  /** The thread's place in the user's manual order (drag to reorder), lower
   *  first, within its group (pinned or not). Unset = never placed by hand:
   *  the thread lists show it above the hand-placed ones. Set via
   *  POST /api/threads/reorder; cleared when the thread is pinned or unpinned. */
  sortOrder?: number
  /** The user-made folder (`ThreadFolder.id`) holding this thread. Unset = the
   *  main list. One level: a folder holds threads, never other folders.
   *  Set via PUT /api/threads/:key/folder; cleared when its folder is deleted. */
  folderId?: string
  /** The files open in the file view. Set with PATCH /api/threads/:key. Unset = none yet. */
  openFiles?: OpenFiles
  /**
   * Time (ms) of the last real activity: a message sent to the thread, or
   * output or a reply from its agent's run. Settings changes, status events and
   * restarts do not move it.
   */
  lastActivity: number
  unreadCount: number
  /** `'working'` while a turn of this thread's own agent runs. Live state. */
  agentStatus: AgentStatus
  /** Subagents of this thread (nested ones included) running now. Live state. */
  runningSubagents: number
  createdAt: number
  archived: boolean
}

/**
 * A folder the user made and named in the thread lists, holding related threads
 * (`ThreadInfo.folderId`). Folders do not nest. Stored in
 * `<dataDir>/thread-folders.json`; served by `/api/thread-folders`.
 */
export interface ThreadFolder {
  /** Opaque UUID. */
  id: string
  /** Display name, trimmed, 1–80 characters, unique ignoring case. */
  name: string
  createdAt: number
}
