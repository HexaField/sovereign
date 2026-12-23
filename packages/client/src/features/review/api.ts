// The Review view's two reads: the thread's PRs with their branches and worktrees, and the commit graph of some
// branches of one checkout. Server: packages/server/src/routes/thread-review.ts and packages/git/src/scm/routes.ts.

import { apiFetch } from '../../lib/api.js'
import type { ScmBranchReview, ScmGraph, ScmWorktree } from '../scm/types.js'

export interface ReviewPr {
  taskId: string
  number: number
  title: string
  url: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  checks: 'pending' | 'passing' | 'failing' | 'unknown' | null
  head: string | null
  base: string | null
  /** When the PR last changed on the forge (ISO); null while it is not synced */
  updatedAt: string | null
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

export interface ReviewRepo {
  repo: string
  /** The main checkout; null = this repo has no checkout here */
  checkout: { id: string; path: string } | null
  worktrees: ScmWorktree[]
  prs: ReviewPr[]
}

export interface ReviewApi {
  review(threadId: string, signal?: AbortSignal): Promise<ReviewRepo[]>
  graph(checkout: string, branches: Array<{ head: string; base: string }>, signal?: AbortSignal): Promise<ScmGraph>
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

export const reviewApi: ReviewApi = {
  review: async (threadId, signal) =>
    (
      await json<{ repos: ReviewRepo[] }>(
        await apiFetch(`api/threads/${encodeURIComponent(threadId)}/review`, signal ? { signal } : undefined)
      )
    ).repos,
  graph: async (checkout, branches, signal) =>
    json<ScmGraph>(await apiFetch(graphPath(checkout, branches), signal ? { signal } : undefined))
}
