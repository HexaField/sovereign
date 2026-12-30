// One owner thread per GitHub item.
//
// A PR or issue (a task whose provider key is `github:github.com/<owner>/<repo>#<n>`)
// has at most one owner thread: the task's `threadId`. Every PR watch on the
// item delivers to that thread. The rule lives here and nowhere else:
//
//   claim(item, caller)  a thread that watches the item (pr_watch) owns it. The
//                        task is found or made through the importer (its
//                        trusted-author check included); a free item goes to
//                        the caller, an owned one is taken over (`transfer`).
//   take(input, thread)  the same, from the Work tab: a URL or owner/repo#n,
//                        a PR or an issue; a refusal throws its reason.
//   move(task, thread)   the item and its watches go to another thread.
//   release(task)        no owner: the task is unassigned, its watches end.
//   task.reassigned      whoever changed the owner (task_import, task_update,
//                        the Forge), every watch on the item follows it; to
//                        no thread, they end.
//   task.state_changed   completed or cancelled: the item's watches end.
//   thread.deleted       the thread's watches end.
//
// A subagent never owns an item: its claim goes to the thread above it.
// PR watch lives in the server, which depends on tasks; the watches reach this
// module through `ItemWatches`, which the server binds to its PR watch service.

import type { EventBus } from '@sovereign/core'
import type { TaskService } from './service.js'
import type { ChangeState } from '@sovereign/core'
import type { ChecksStatus, ReviewDecision, Task, TaskState } from './types.js'

/** A GitHub item: `repo` is `owner/name`, `number` the PR or issue number. */
export interface ItemRef {
  repo: string
  number: number
}

/** An item to take: a ref, or what a user types (a GitHub URL or `owner/repo#n`). */
export type ItemInput = ItemRef | string

/** A PR watch as this module sees it. */
export interface ItemWatch {
  id: string
  threadKey: string
  repo: string
  target: { kind: string; number?: number }
  /** What the watch reports (comments, reviews, ci, ...). */
  events?: readonly string[]
}

/** The PR watches, bound by the server to its PR watch service. */
export interface ItemWatches {
  list(): ItemWatch[]
  /** Deliver the watch to another thread from now on (persisted). */
  move(id: string, threadKey: string): boolean
  /** End the watch without a message. */
  unwatch(id: string): boolean
}

export interface ItemOwnershipDeps {
  tasks: Pick<TaskService, 'get' | 'update' | 'list'>
  watches: ItemWatches
  /**
   * Find or make the item's task: the importer, which refuses (throws) an
   * author not in forge.trustedAuthors. A ref is a PR (what pr_watch watches).
   */
  ensureTask(item: ItemInput, ownerThread: string): Promise<Task>
  /** Whether `id` is a thread (subagents and other sessions are not). */
  isThread(id: string): boolean
  /** The session that started a subagent session, or undefined. */
  parentOf(sessionKey: string): Promise<string | undefined>
  /** Deliver a message to a thread through the chat queue (the path PR watch messages take). */
  notify(threadId: string, text: string): Promise<void>
  /** A thread's label, for the takeover message. */
  label?(threadId: string): string | undefined
  bus: Pick<EventBus, 'on'>
  log?(message: string): void
}

export interface ClaimResult {
  taskId: string
  owner: string
  /** The owner before the claim (null: the item was free). */
  previous: string | null
}

/** A PR or issue a thread owns; the IDE's Work view lists it (the server's thread review route). */
export interface OwnedItem {
  taskId: string
  kind: 'pr' | 'issue'
  repo: string
  number: number
  title: string
  url: string
  state: ChangeState
  /** CI and review: PRs only. */
  checks?: ChecksStatus
  review?: ReviewDecision
  taskState: TaskState
  /** The one-line status the agent working on the item wrote; null when it wrote none. */
  transientState: string | null
  /** Comments at the last poll (the forge's total count, not only unresolved ones); absent = not read. */
  comments?: number
  /** What the thread's watches on the item report, in first-seen order. */
  events: string[]
}

export interface ItemOwnership {
  /**
   * The caller (a thread, or a subagent: its parent thread) owns the PR from
   * now on, and every watch on it delivers there. Undefined: no owner was
   * set (the caller has no thread, the importer refused the PR, or its task
   * is finished); the caller's watches stay as they are.
   */
  claim(item: ItemRef, callerKey: string): Promise<ClaimResult | undefined>
  /** `claim` that throws why no owner was set. */
  take(item: ItemInput, callerKey: string): Promise<ClaimResult>
  /**
   * The pending PRs and issues a thread owns (open or draft). Merged and closed ones are left out, unless
   * `done` asks for them too: then the {@link DONE_LIMIT} most recently finished of them follow the pending ones.
   */
  listOwned(threadId: string, opts?: { done?: boolean }): Promise<OwnedItem[]>
  /** Hand the item to another thread; the old owner is told. */
  move(taskId: string, toThread: string): Promise<ClaimResult>
  /** The item has no owner from now on: the task is unassigned and the item's watches end. */
  release(taskId: string): Promise<void>
  /** Watches on the item. */
  watchesOf(item: ItemRef): ItemWatch[]
  /** Subscribe the hooks on the bus; returns the unsubscribe. */
  start(): () => void
}

/** Session keys reach us canonical (`agent:main:thread:<id>`) or bare. */
function bareKey(key: string): string {
  if (key === 'agent:main:main') return 'main'
  if (key.startsWith('agent:main:thread:')) return key.slice('agent:main:thread:'.length)
  return key
}

/** The GitHub item a task tracks, if it tracks one. */
export function itemOfTask(task: Pick<Task, 'provider'>): ItemRef | undefined {
  const p = task.provider
  if (p?.kind !== 'change' && p?.kind !== 'issue') return undefined
  const ref = p.refs[0]
  if (!ref || ref.forge !== 'github' || !/^\d+$/.test(ref.id)) return undefined
  return { repo: ref.repo, number: Number(ref.id) }
}

/**
 * The item's own title from its task name. Tasks are named "owner/repo#N Title" (the work graph) or "PR #N: Title" /
 * "Issue #N: Title" (`task_import`); the prefix is removed once, only when it names this item.
 */
export function itemTitle(name: string, item: Pick<ItemRef, 'repo' | 'number'>): string {
  const repo = item.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const prefix = new RegExp(`^(?:${repo}#${item.number}\\s+|(?:PR|Issue) #${item.number}:\\s+)`, 'i')
  return name.replace(prefix, '') || name
}

/** How many finished (merged or closed) items `listOwned({ done: true })` returns. */
export const DONE_LIMIT = 20

function ownedItem(
  task: Pick<Task, 'id' | 'name' | 'state' | 'provider' | 'transientState'>,
  watches: ItemWatch[]
): OwnedItem | undefined {
  const item = itemOfTask(task)
  const p = task.provider
  if (!item || (p?.kind !== 'change' && p?.kind !== 'issue')) return undefined
  const events: string[] = []
  for (const w of watches) for (const e of w.events ?? []) if (!events.includes(e)) events.push(e)
  const base = {
    taskId: task.id,
    ...item,
    title: itemTitle(task.name, item),
    url: p.url,
    taskState: task.state,
    transientState: task.transientState,
    ...(p.unresolvedComments !== undefined ? { comments: p.unresolvedComments } : {}),
    events
  }
  return p.kind === 'change'
    ? { ...base, kind: 'pr', state: p.status, checks: p.checksStatus, review: p.reviewDecision }
    : { ...base, kind: 'issue', state: p.issueState }
}

const sameItem = (w: ItemWatch, item: ItemRef) =>
  w.target.kind === 'pr' && w.target.number === item.number && w.repo.toLowerCase() === item.repo.toLowerCase()

const FINISHED = new Set(['completed', 'cancelled'])
const MAX_HOPS = 8

export function createItemOwnership(deps: ItemOwnershipDeps): ItemOwnership {
  const log = deps.log ?? ((m: string) => console.warn('[ownership]', m))

  /** The thread that owns items for a caller: itself, or the thread above a subagent. */
  async function ownerThreadOf(callerKey: string): Promise<string | undefined> {
    let key = bareKey(callerKey)
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      if (deps.isThread(key)) return key
      const parent = await deps.parentOf(key)
      if (!parent) return undefined
      key = bareKey(parent)
    }
    return undefined
  }

  function watchesOf(item: ItemRef): ItemWatch[] {
    return deps.watches.list().filter((w) => sameItem(w, item))
  }

  function moveWatches(item: ItemRef, owner: string): void {
    for (const w of watchesOf(item)) if (w.threadKey !== owner) deps.watches.move(w.id, owner)
  }

  function endWatches(item: ItemRef): void {
    for (const w of watchesOf(item)) deps.watches.unwatch(w.id)
  }

  /** The task and every watch on the item go to `to`. A pending task starts, as on any assignment. */
  async function assign(task: Task, item: ItemRef, to: string): Promise<void> {
    await deps.tasks.update(task.id, {
      threadId: to,
      ...(task.state === 'pending' ? { state: 'in_progress' as const } : {}),
      sourceThreadId: to
    })
    // task.reassigned moves them too; done here as well so the claim returns with them moved.
    moveWatches(item, to)
  }

  /**
   * The one place an owned item changes hands on a claim: it moves at once,
   * and the old owner is told once, through the chat queue (never mid-turn).
   * An "ask the owner first" option replaces this function.
   */
  async function transfer(task: Task, item: ItemRef, from: string, to: string): Promise<void> {
    await assign(task, item, to)
    const text = `[Forge] ${item.repo}#${item.number} moved to thread ${deps.label?.(to) ?? to}: stop work on it.`
    try {
      await deps.notify(from, text)
    } catch (err) {
      log(`could not tell ${from} that ${item.repo}#${item.number} moved: ${(err as Error).message}`)
    }
  }

  async function take(input: ItemInput, callerKey: string): Promise<ClaimResult> {
    const owner = await ownerThreadOf(callerKey)
    if (!owner) throw new Error(`${callerKey} is not a thread and has no thread above it`)
    const task = await deps.ensureTask(input, owner)
    const item = itemOfTask(task)
    if (!item) throw new Error(`${task.name} is not a GitHub PR or issue`)
    if (FINISHED.has(task.state)) throw new Error(`${item.repo}#${item.number} is ${task.state}`)
    return handTo(task, item, owner)
  }

  async function handTo(task: Task, item: ItemRef, owner: string): Promise<ClaimResult> {
    const previous = task.threadId
    if (previous === owner) moveWatches(item, owner)
    else if (previous) await transfer(task, item, previous, owner)
    else await assign(task, item, owner)
    return { taskId: task.id, owner, previous }
  }

  async function claim(item: ItemRef, callerKey: string): Promise<ClaimResult | undefined> {
    try {
      return await take(item, callerKey)
    } catch (err) {
      log(`${item.repo}#${item.number}: no owner set: ${(err as Error).message}`)
      return undefined
    }
  }

  async function trackedTask(taskId: string): Promise<{ task: Task; item: ItemRef }> {
    const task = await deps.tasks.get(taskId)
    if (!task) throw new Error(`Task ${taskId} not found`)
    const item = itemOfTask(task)
    if (!item) throw new Error(`${task.name} is not a GitHub PR or issue`)
    return { task, item }
  }

  async function move(taskId: string, to: string): Promise<ClaimResult> {
    const toThread = bareKey(to)
    if (!deps.isThread(toThread)) throw new Error(`Thread ${toThread} not found`)
    const { task, item } = await trackedTask(taskId)
    if (FINISHED.has(task.state)) throw new Error(`${item.repo}#${item.number} is ${task.state}`)
    return handTo(task, item, toThread)
  }

  async function release(taskId: string): Promise<void> {
    const { task, item } = await trackedTask(taskId)
    endWatches(item)
    if (task.threadId === null && task.state !== 'in_progress') return
    await deps.tasks.update(task.id, {
      threadId: null,
      // Unassigned work waits: an in-progress task with no thread would look worked on.
      ...(task.state === 'in_progress' ? { state: 'pending' as const } : {}),
      sourceThreadId: task.threadId ?? 'forge'
    })
  }

  async function listOwned(key: string, opts?: { done?: boolean }): Promise<OwnedItem[]> {
    const threadId = bareKey(key)
    const tasks = await deps.tasks.list({ threadId })
    const watches = deps.watches.list().filter((w) => w.threadKey === threadId)
    const owned: OwnedItem[] = []
    const finished: Array<{ item: OwnedItem; at: string }> = []
    for (const task of tasks) {
      const item = itemOfTask(task)
      const o =
        item &&
        ownedItem(
          task,
          watches.filter((w) => sameItem(w, item))
        )
      if (!o) continue
      if (o.state === 'open' || o.state === 'draft') owned.push(o)
      // A finished item stops being polled, so its last poll is about when it ended.
      else if (opts?.done && task.provider && 'lastPolledAt' in task.provider)
        finished.push({ item: o, at: task.provider.lastPolledAt })
    }
    const order = (a: OwnedItem, b: OwnedItem) => a.repo.localeCompare(b.repo) || b.number - a.number
    const recent = finished
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, DONE_LIMIT)
      .map((f) => f.item)
    return [...owned.sort(order), ...recent.sort(order)]
  }

  async function itemOf(taskId: string): Promise<ItemRef | undefined> {
    const task = await deps.tasks.get(taskId)
    return task ? itemOfTask(task) : undefined
  }

  function start(): () => void {
    const run = (what: string, fn: () => Promise<void> | void) => {
      try {
        void Promise.resolve(fn()).catch((err) => log(`${what}: ${(err as Error).message}`))
      } catch (err) {
        log(`${what}: ${(err as Error).message}`)
      }
    }
    const offs = [
      deps.bus.on('task.reassigned', (e) => {
        const p = e.payload as { taskId?: string; newThreadId?: string | null }
        if (!p?.taskId || p.newThreadId === undefined) return
        const owner = p.newThreadId
        run(`reassigned ${p.taskId}`, async () => {
          const item = await itemOf(p.taskId!)
          if (!item) return
          // No owner, no one to deliver to.
          if (owner) moveWatches(item, owner)
          else endWatches(item)
        })
      }),
      deps.bus.on('task.state_changed', (e) => {
        const p = e.payload as { taskId?: string; newState?: string }
        if (!p?.taskId || !FINISHED.has(p.newState ?? '')) return
        run(`finished ${p.taskId}`, async () => {
          const item = await itemOf(p.taskId!)
          if (item) endWatches(item)
        })
      }),
      deps.bus.on('thread.deleted', (e) => {
        const threadId = (e.payload as { threadId?: string })?.threadId
        if (!threadId) return
        run(`thread ${threadId} deleted`, () => {
          for (const w of deps.watches.list()) if (w.threadKey === threadId) deps.watches.unwatch(w.id)
        })
      })
    ]
    return () => offs.forEach((off) => off())
  }

  return { claim, take, listOwned, move, release, watchesOf, start }
}
