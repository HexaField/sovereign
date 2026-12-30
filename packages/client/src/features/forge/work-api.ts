// The thread's items API for the Work tab (packages/server/src/routes/thread-items.ts): list, take, move, release.
// Each answers with the thread's pending items after the change; the tab reloads with `done` to keep finished ones.

import { apiFetch } from '../../lib/api.js'
import { wsStore } from '../../ws/index.js'
import type { WorkItem } from './work-model.js'

export interface ItemsApi {
  /** The thread's items; with `done`, its latest merged and closed ones too. */
  list(threadId: string, done?: boolean): Promise<WorkItem[]>
  /** Resolves when taken; rejects with the server's reason. */
  add(threadId: string, item: string): Promise<void>
  move(threadId: string, taskId: string, toThread: string): Promise<void>
  release(threadId: string, taskId: string): Promise<void>
}

/** Subscribe to the task events that can change a thread's items; returns the unsubscribe. */
export type TaskEvents = (onChange: () => void) => () => void

const TASK_EVENTS = ['task.updated', 'task.reassigned', 'task.state_changed', 'task.created']

async function items(res: Response): Promise<WorkItem[]> {
  const body = (await res.json().catch(() => ({}))) as { items?: WorkItem[]; error?: string }
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
  return body.items ?? []
}

const base = (threadId: string) => `/api/threads/${encodeURIComponent(threadId)}/items`
const post = (path: string, body?: unknown) =>
  apiFetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {})
  })

export const itemsApi: ItemsApi = {
  list: async (threadId, done) => items(await apiFetch(done ? `${base(threadId)}?done=1` : base(threadId))),
  add: async (threadId, item) => void (await items(await post(base(threadId), { item }))),
  move: async (threadId, taskId, to) =>
    void (await items(await post(`${base(threadId)}/${encodeURIComponent(taskId)}/move`, { threadId: to }))),
  release: async (threadId, taskId) =>
    void (await items(await post(`${base(threadId)}/${encodeURIComponent(taskId)}/release`)))
}

export const wsTaskEvents: TaskEvents = (onChange) => {
  wsStore.subscribe(['tasks'])
  const offs = TASK_EVENTS.map((type) => wsStore.on(type, onChange))
  return () => {
    offs.forEach((off) => off())
    wsStore.unsubscribe(['tasks'])
  }
}
