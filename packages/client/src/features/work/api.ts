// The Work view's two reads: the thread's PRs and issues (PRs with their branches and worktrees), and the commit graph
// of some branches of one checkout; and its three writes: take, move and release an item. Server:
// packages/server/src/routes/thread-review.ts, thread-items.ts and packages/git/src/scm/routes.ts.

import { apiFetch } from '../../lib/api.js'
import type { ScmBranchReview, ScmGraph, ScmWorktree } from '../scm/types.js'

/** A PR or an issue the thread owns. An issue has no branch, CI, review or worktree. */
export interface WorkItem {
  taskId: string
  kind: 'pr' | 'issue'
  number: number
  title: string
  url: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  checks: 'pending' | 'passing' | 'failing' | 'unknown' | null
  /** The one-line status the agent working on the item wrote; null = none */
  transientState: string | null
  /** Comments at the last poll; null = not read */
  comments: number | null
  head: string | null
  base: string | null
  /** The last action by anyone on the forge (ISO); null while it is not synced */
  updatedAt: string | null
  /** The last action by our own login (ISO); null = none known */
  ownActivityAt: string | null
  /** false = conflicts with the base; null = unknown */
  mergeable: boolean | null
  /** Where the reviews stand; null = none asked or given */
  reviewState: 'approved' | 'changes_requested' | 'pending' | null
  /** The Forge node of the PR and the membrane to read it in; null while the PR is not synced */
  nodeId: string | null
  membrane: string | null
  branch: ScmBranchReview | null
  worktree: ScmWorktree | null
}

export interface WorkRepo {
  repo: string
  /** The main checkout; null = this repo has no checkout here */
  checkout: { id: string; path: string } | null
  worktrees: ScmWorktree[]
  prs: WorkItem[]
}

export interface WorkApi {
  items(threadId: string, signal?: AbortSignal): Promise<WorkRepo[]>
  graph(checkout: string, branches: Array<{ head: string; base: string }>, signal?: AbortSignal): Promise<ScmGraph>
}

/** Who owns an item. Each resolves when done and rejects with the server's reason. */
export interface ItemsApi {
  /** Take an item for the thread: a URL or owner/repo#n. Resolves with the item's task id. */
  add(threadId: string, item: string): Promise<string>
  move(threadId: string, taskId: string, toThread: string): Promise<void>
  release(threadId: string, taskId: string): Promise<void>
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error || `Request failed (${res.status})`)
  }
  return (await res.json()) as T
}

function graphPath(checkout: string, branches: Array<{ head: string; base: string }>): string {
  const q = new URLSearchParams()
  for (const b of branches) q.append('branch', `${b.head}:${b.base}`)
  return `api/scm/${encodeURIComponent(checkout)}/graph?${q}`
}

export const workApi: WorkApi = {
  items: async (threadId, signal) =>
    (
      await json<{ repos: WorkRepo[] }>(
        await apiFetch(`api/threads/${encodeURIComponent(threadId)}/review`, signal ? { signal } : undefined)
      )
    ).repos,
  graph: async (checkout, branches, signal) =>
    json<ScmGraph>(await apiFetch(graphPath(checkout, branches), signal ? { signal } : undefined))
}

const itemsPath = (threadId: string) => `api/threads/${encodeURIComponent(threadId)}/items`
const post = async <T = unknown>(path: string, body?: unknown): Promise<T> =>
  json<T>(
    await apiFetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {})
    })
  )

export const itemsApi: ItemsApi = {
  add: async (threadId, item) =>
    (await post<{ claim: { taskId: string } }>(itemsPath(threadId), { item })).claim.taskId,
  move: async (threadId, taskId, to) =>
    void (await post(`${itemsPath(threadId)}/${encodeURIComponent(taskId)}/move`, { threadId: to })),
  release: async (threadId, taskId) => void (await post(`${itemsPath(threadId)}/${encodeURIComponent(taskId)}/release`))
}

/** A thread as `GET /api/threads` lists it, with what Move and the Forge card's assign picker read. */
export interface ThreadRow {
  id: string
  label: string
  membraneId?: string
  lastActivity?: number
  archived?: boolean
  presence?: string
}

/**
 * Every open thread of every workspace (`GET /api/threads` with no `orgId`) and the membranes' names
 * (`GET /api/membranes`): Move offers any of them, not only the active workspace's. Rejects when the threads cannot be
 * read; the names are optional.
 */
export async function readAllThreads(): Promise<{
  threads: ThreadRow[]
  membranes: Array<{ id: string; name: string }>
}> {
  const [threads, membranes] = await Promise.all([
    apiFetch('api/threads').then((res) => json<{ threads?: ThreadRow[] } | ThreadRow[]>(res)),
    apiFetch('api/membranes')
      .then((res) => json<{ membranes?: Array<{ id: string; name: string }> }>(res))
      .catch(() => ({ membranes: [] }))
  ])
  return { threads: Array.isArray(threads) ? threads : (threads.threads ?? []), membranes: membranes.membranes ?? [] }
}
