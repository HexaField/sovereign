// A thread's GitHub items: the PRs and issues it owns (@sovereign/tasks
// ownership.ts), for the Work tab of the thread's Decisions panel. Each item
// carries its Forge `nodeId` and `membrane` (forge-node.ts, the review route's
// rule; `nodeId` null while no sync holds it), so the tab can open its card.
//
//   GET  /api/threads/:id/items[?done=1]            the pending items the thread owns (not merged or closed);
//                                                   done=1 adds its latest finished ones
//   POST /api/threads/:id/items { item }            take one: a URL or owner/repo#n
//   POST /api/threads/:id/items/:taskId/move { threadId }
//   POST /api/threads/:id/items/:taskId/release
//
// Each answers with the thread's items after the change. A refusal (an author
// not in forge.trustedAuthors, a finished item, an unknown thread) is a 4xx
// with `error`, the reason the panel shows.
//
// WS channel 'tasks' carries the task events (task.updated, task.reassigned,
// task.state_changed, task.created) so the panel refreshes when an owner
// changes elsewhere.

import { Router } from 'express'
import type { Response } from 'express'
import type { EventBus } from '@sovereign/core'
import type { WsHandler } from '@sovereign/primitives'
import type { ItemOwnership, OwnedItem } from '@sovereign/tasks'
import { forgeNodeOf, type ForgeNodeDeps, type ForgeNodeRef } from './forge-node.js'

export interface ThreadItemRouteDeps {
  ownership: Pick<ItemOwnership, 'listOwned' | 'take' | 'move' | 'release'>
  /** The sync caches' view of an item's activity (`ForgeService.activityOf`); unset or undefined: the item has none. */
  activity?: (repo: string, number: number) => ItemActivityInfo | undefined
  /** Places each item in the Forge, by the rule the review route uses (`forgeNodeOf`); unset: no item has a node. */
  forgeNode?: ForgeNodeDeps
}

export interface ItemActivityInfo {
  updatedAt: string
  ownActivityAt?: string
  mergeable?: boolean
}

/** An owned item with what the forge caches know of its activity: the Work tab's row. */
export type ThreadItem = OwnedItem & {
  /** ISO time of the last action by anyone (the forge's updated time). */
  activityAt?: string
  /** ISO time of the last action by our own login that the poll can date. */
  ownActivityAt?: string
  /** false = conflicts with the base. */
  mergeable?: boolean
} & ForgeNodeRef

/** Route ids are the uuid part of "task://<uuid>"; a full encoded id works too. */
function taskIdOf(param: string): string {
  const decoded = decodeURIComponent(param)
  return decoded.startsWith('task://') ? decoded : `task://${decoded}`
}

function fail(res: Response, err: unknown): void {
  const msg = (err as Error).message ?? String(err)
  const status = /author not in forge\.trustedAuthors/.test(msg)
    ? 403
    : /not found/i.test(msg)
      ? 404
      : / is (completed|cancelled)$|not owned/.test(msg)
        ? 409
        : /not a |no thread above|needs|unrecognised|only github|invalid|want /i.test(msg)
          ? 400
          : 500
  res.status(status).json({ error: msg })
}

export function createThreadItemRoutes(deps: ThreadItemRouteDeps): Router {
  const router = Router()
  const { ownership } = deps

  const NO_NODE: ForgeNodeRef = { nodeId: null, membrane: null }
  const withForge = (list: OwnedItem[], threadId: string): Promise<ThreadItem[]> =>
    Promise.all(
      list.map(async (i) => {
        const a = deps.activity?.(i.repo, i.number)
        const node = deps.forgeNode ? await forgeNodeOf(deps.forgeNode, i, threadId) : NO_NODE
        if (!a) return { ...i, ...node }
        return {
          ...i,
          activityAt: a.updatedAt,
          ...(a.ownActivityAt ? { ownActivityAt: a.ownActivityAt } : {}),
          ...(a.mergeable !== undefined ? { mergeable: a.mergeable } : {}),
          ...node
        }
      })
    )
  /** The thread's items after a change: pending ones, finished ones too when `done` is set. */
  const itemsOf = async (threadId: string, done = false): Promise<ThreadItem[]> =>
    withForge(await ownership.listOwned(threadId, { done }), threadId)

  /** The task, if the thread owns it; else a 409 already sent. */
  async function owned(threadId: string, taskId: string, res: Response): Promise<boolean> {
    const items = await ownership.listOwned(threadId)
    if (items.some((i) => i.taskId === taskId)) return true
    res.status(409).json({ error: 'This thread does not own that item.' })
    return false
  }

  router.get('/api/threads/:id/items', async (req, res) => {
    try {
      res.json({ items: await itemsOf(req.params.id, req.query.done === '1') })
    } catch (err) {
      fail(res, err)
    }
  })

  router.post('/api/threads/:id/items', async (req, res) => {
    const item = typeof req.body?.item === 'string' ? req.body.item.trim() : ''
    if (!item) {
      res.status(400).json({ error: 'Give a GitHub URL or owner/repo#number.' })
      return
    }
    try {
      const claim = await ownership.take(item, req.params.id)
      res.json({ claim, items: await itemsOf(req.params.id) })
    } catch (err) {
      fail(res, err)
    }
  })

  router.post('/api/threads/:id/items/:taskId/move', async (req, res) => {
    const to = typeof req.body?.threadId === 'string' ? req.body.threadId : ''
    if (!to) {
      res.status(400).json({ error: 'Pick a thread.' })
      return
    }
    const taskId = taskIdOf(req.params.taskId)
    try {
      if (!(await owned(req.params.id, taskId, res))) return
      const claim = await ownership.move(taskId, to)
      res.json({ claim, items: await itemsOf(req.params.id) })
    } catch (err) {
      fail(res, err)
    }
  })

  router.post('/api/threads/:id/items/:taskId/release', async (req, res) => {
    const taskId = taskIdOf(req.params.taskId)
    try {
      if (!(await owned(req.params.id, taskId, res))) return
      await ownership.release(taskId)
      res.json({ items: await itemsOf(req.params.id) })
    } catch (err) {
      fail(res, err)
    }
  })

  return router
}

export const TASK_WS_EVENTS = ['task.created', 'task.updated', 'task.reassigned', 'task.state_changed'] as const

/** WS channel 'tasks': the task events, with their payloads. */
export function registerTasksChannel(
  ws: Pick<WsHandler, 'registerChannel' | 'broadcastToChannel'>,
  bus: Pick<EventBus, 'on'>
): () => void {
  ws.registerChannel('tasks', { serverMessages: [...TASK_WS_EVENTS], clientMessages: [] })
  const offs = TASK_WS_EVENTS.map((type) =>
    bus.on(type, (event) => {
      ws.broadcastToChannel('tasks', {
        type,
        ...(event.payload as Record<string, unknown>),
        timestamp: event.timestamp
      })
    })
  )
  return () => offs.forEach((off) => off())
}
