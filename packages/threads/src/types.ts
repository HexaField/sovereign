// Threads — Types
//
// The canonical serializable thread shape (`ThreadInfo`, `EntityBinding`,
// `EntityType`) lives in @sovereign/core so the client and server share ONE
// definition — a stale `thread.key` access then fails to compile everywhere.
// Re-exported here for back-compat with the many `@sovereign/threads` importers.

import type { AgentRoute, EntityType, EntityBinding, OpenFiles, ThreadFolder, ThreadInfo } from '@sovereign/core'

export type { EntityType, EntityBinding, OpenFiles, ThreadFolder, ThreadInfo } from '@sovereign/core'

export interface ThreadEvent {
  threadId: string
  event: unknown
  entityBinding: EntityBinding
  timestamp: number
}

export interface ThreadFilter {
  membraneId?: string
  /**
   * Match threads attached to a given workspace (orgId). Matches if:
   *   - `workspaceIds` includes the value, OR
   *   - any `entities[].orgId` matches, OR
   *   - the special value `_global` AND the thread has no workspaces /
   *     no entity bindings (i.e. lives in the global bucket).
   *
   * Replaces the old `orgId` filter; the wire API at `/api/threads?orgId=X`
   * is still accepted and translated to this field.
   */
  workspaceId?: string
  projectId?: string
  entityType?: EntityType
  active?: boolean
  archived?: boolean
}

export interface ForwardedMessage {
  originalContent: string
  originalRole: 'user' | 'assistant' | 'system'
  originalTimestamp: number
  sourceThread: string
  sourceThreadLabel: string
  commentary?: string
  attachments?: string[]
}

export interface ThreadManager {
  /**
   * Create a new thread. `label` is required (no more "the key IS the label").
   * Returns the freshly minted record including its UUID `id`.
   */
  create(opts: {
    label: string
    entities?: EntityBinding[]
    membraneId?: string
    workspaceIds?: string[]
    contextWindow?: number
    presence?: 'internal' | 'gateway'
    harness?: string
    subagentBackend?: string
    subagentHarness?: string
    subagentModel?: string
    model?: string
    toolProfile?: string
    listen?: import('@sovereign/core').CallListen
    tile?: string
    ephemeral?: boolean
  }): ThreadInfo
  /** Get by UUID. */
  get(id: string): ThreadInfo | undefined
  /** Get by display label. Returns the first match; labels are not unique. */
  getByLabel(label: string): ThreadInfo | undefined
  /**
   * Resolve a "thread reference" from any input the user / agent / URL might
   * provide: UUID (preferred) → exact label → undefined. Used at every
   * route boundary so we can accept either form without parsing kludges
   * scattered through callers.
   */
  resolve(idOrLabel: string): ThreadInfo | undefined
  update(
    id: string,
    patch: {
      label?: string
      membraneId?: string
      workspaceIds?: string[]
      contextWindow?: number
      /** Set to `'internal'` or `'gateway'` to assign a role; pass `null` to clear. */
      presence?: 'internal' | 'gateway' | null
      /** Set to a harness profile name to bind the thread; `null` to clear. */
      harness?: string | null
      /** Set to a backend kind string to override subagent backend; `null` to clear. */
      subagentBackend?: string | null
      /** Set to a harness profile name for subagents; `null` to clear. Supersedes `subagentBackend`. */
      subagentHarness?: string | null
      /** Set to a model id to override subagent model; `null` to clear. */
      subagentModel?: string | null
      /** Set the thread's preferred model; `null` to clear. */
      model?: string | null
      /** Pin the thread to the top of the thread lists (`pinnedAt` = now), or unpin it. */
      pinned?: boolean
      /** Set the working folder of a CLI-harness thread (`ThreadInfo.cwd`). */
      cwd?: string
      /** Set the thread's agent route; `null` to clear. */
      route?: AgentRoute | null
      /** Set the subagent route; `null` to clear. */
      subagentRoute?: AgentRoute | null
      /** Set the repo the diff panel is pinned to; `null` to clear. */
      pinnedRepoPath?: string | null
      /** Set the files open in the file view (checked by `parseOpenFiles`); `null` to clear. */
      openFiles?: OpenFiles | null
      /** Reset the live working state (`clear-lock`, `stop`). Turn events set it; it is never stored. */
      agentStatus?: 'idle'
    }
  ): ThreadInfo | undefined
  /**
   * Put threads in the user's manual order: `ids` is one list group (pinned or
   * not) in its new order; they take `sortOrder`s in that order, reusing the
   * places they held (see `sort-order.ts`). `pinned` moves every listed thread
   * into that group (a drag across the pinned line). Not activity: leaves
   * `lastActivity` alone. Persists, emits `thread.updated` per changed thread,
   * and returns the changed threads. Throws on an unknown or repeated id.
   */
  reorder(ids: string[], opts?: { pinned?: boolean }): ThreadInfo[]
  /**
   * User-made folders (one level: threads inside folders, never folders inside
   * folders). Folder changes emit `thread.folders` with the whole list; a thread
   * moving in or out emits `thread.updated` `{ folderId, sortOrder: null }`.
   */
  listFolders(): ThreadFolder[]
  /** Throws `FolderError` on an empty, too long or already used name. */
  createFolder(name: string): ThreadFolder
  /** Returns undefined for an unknown folder; throws `FolderError` on a bad name. */
  renameFolder(id: string, name: string): ThreadFolder | undefined
  /** Deletes the folder, never its threads: they go back to the main list. False for an unknown folder. */
  deleteFolder(id: string): boolean
  /**
   * Move a thread into a folder (`folderId`) or back to the main list (`null`).
   * It lands at the top of its new list, as a thread never placed by hand; a pin
   * stays. Not activity. Returns undefined for an unknown thread; throws
   * `FolderError` for an unknown folder.
   */
  moveToFolder(threadId: string, folderId: string | null): ThreadInfo | undefined
  /** Returns the single thread carrying the given presence role, or null when
   *  none exists. At most one thread per role; see `plans/presence-thread-spec.md`. */
  getPresenceThread(role: 'internal' | 'gateway'): ThreadInfo | null
  list(filter?: ThreadFilter): ThreadInfo[]
  delete(id: string): boolean
  addEntity(id: string, entity: EntityBinding): ThreadInfo | undefined
  removeEntity(id: string, entityType: EntityType, entityRef: string): ThreadInfo | undefined
  getEntities(id: string): EntityBinding[]
  getThreadsForEntity(entity: EntityBinding): ThreadInfo[]
  addEvent(id: string, event: ThreadEvent): void
  /** Record real activity at `at` (default: now). `lastActivity` only moves forward. */
  touch(id: string, at?: number): void
  getEvents(id: string, opts?: { limit?: number; offset?: number; since?: number }): ThreadEvent[]
  /** Increment a thread's `unreadCount`, persist, and broadcast `thread.updated`.
   *  Returns the new count, or `undefined` if the thread doesn't exist. */
  markUnreadIncrement(id: string): number | undefined
  /** Reset `unreadCount` to 0. Returns true iff the count actually changed. */
  clearUnread(id: string): boolean
}
