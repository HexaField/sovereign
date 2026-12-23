// The review of a thread: the PRs it owns, each with the head and base branch, the local checkout of its repo and
// the worktree that has the head branch checked out.
//
//   GET /api/threads/:id/review   { repos: ReviewRepo[] }
//
// The PRs come from the item ownership (the source of GET /api/threads/:id/items), the branches from the work
// graph's caches (never a forge call), the checkout from the thread's repos and the org projects, the worktrees
// and counts from the scm service. `worktrees` holds the main checkout and the worktrees of the PR head branches
// only: a repo has dozens of others and each costs a `git status`. A PR whose repo has no local checkout, or whose branch has no worktree, is
// still listed. The commit graph and the per-commit diffs are the scm routes (`/api/scm/:checkout/graph`,
// `/changes`, `/diff`). Live updates: the client refreshes on the WS channels `tasks` and `scm`.

import { Router } from 'express'
import { refKey, type Change } from '@sovereign/core'
import { discoverRepos } from '@sovereign/forges'
import type { ScmBranchReview, ScmRepoReview, ScmService, ScmWorktree } from '@sovereign/git'
import type { OwnedItem, ItemOwnership } from '@sovereign/tasks'

export interface ThreadReviewDeps {
  ownership: Pick<ItemOwnership, 'listOwned'>
  /** The membrane the PR's task lives in; null when it has none. */
  membraneOf: (taskId: string, threadId: string) => Promise<string | null>
  /** The cached change of a PR; undefined when no sync holds it yet. */
  changeOf: (repo: string, number: number) => Change | undefined
  /** Every local checkout path worth matching to a repo: the thread's repos and the orgs' projects. */
  checkoutPaths: (threadId: string) => string[]
  scm: Pick<ScmService, 'review'>
}

export type ReviewVerdict = 'approved' | 'changes_requested' | 'pending'

/**
 * The verdict of a change's reviews: any change request wins, then a review still asked for (pending), then an
 * approval. Comments and dismissed reviews say nothing. Null when no review counts.
 */
export function reviewVerdict(reviewers: Change['reviewers'] | undefined): ReviewVerdict | null {
  const states = new Set((reviewers ?? []).map((r) => r.state))
  if (states.has('changes_requested')) return 'changes_requested'
  if (states.has('requested')) return 'pending'
  if (states.has('approved')) return 'approved'
  return null
}

export interface ReviewPr {
  taskId: string
  number: number
  /** The PR's own title: the cached change's, else the task name without its "owner/repo#N" / "PR #N:" prefix */
  title: string
  url: string
  state: OwnedItem['state']
  checks: OwnedItem['checks'] | null
  /** Null while no sync holds the PR */
  head: string | null
  base: string | null
  /** When the cached change last changed (ISO); null while no sync holds the PR */
  updatedAt: string | null
  /** false = conflicts with the base; null = unknown */
  mergeable: boolean | null
  /** Where the reviews stand; null = none asked or given */
  reviewState: ReviewVerdict | null
  /** The Forge node of the PR, and the membrane to ask it in */
  nodeId: string | null
  membrane: string | null
  /** The branch in the checkout; null with no checkout or no known head branch */
  branch: ScmBranchReview | null
  /** The worktree that has the head branch checked out; null = none */
  worktree: ScmWorktree | null
}

export interface ReviewRepo {
  repo: string
  /** The repo's main checkout; null when none is on this machine */
  checkout: { id: string; path: string } | null
  worktrees: ScmWorktree[]
  prs: ReviewPr[]
}

export function createThreadReviewRoutes(deps: ThreadReviewDeps): Router {
  const router = Router()

  async function build(threadId: string): Promise<ReviewRepo[]> {
    const items = (await deps.ownership.listOwned(threadId)).filter((i) => i.kind === 'pr')
    const slugs = [...new Set(items.map((i) => i.repo))]
    const known = discoverRepos(deps.checkoutPaths(threadId))
    const pathOf = (slug: string): string | undefined =>
      known.find((r) => r.repo.toLowerCase() === slug.toLowerCase())?.checkouts[0]?.path

    const repos: ReviewRepo[] = []
    for (const slug of slugs) {
      const mine = items.filter((i) => i.repo === slug)
      const changes = new Map(mine.map((i) => [i.number, deps.changeOf(i.repo, i.number)]))
      const checkoutPath = pathOf(slug)
      const specs = mine.flatMap((i) => {
        const c = changes.get(i.number)
        return c?.head.branch ? [{ head: c.head.branch, base: c.base.branch }] : []
      })
      const review: ScmRepoReview | undefined = checkoutPath ? await deps.scm.review(checkoutPath, specs) : undefined
      const prs: ReviewPr[] = []
      for (const i of mine) {
        const c = changes.get(i.number)
        const branch = c?.head.branch
          ? (review?.branches.find((b) => b.head === c.head.branch && b.base === c.base.branch) ?? null)
          : null
        prs.push({
          taskId: i.taskId,
          number: i.number,
          title: c?.title ?? i.title,
          url: i.url,
          // The synced change is fresher than the ownership: an owned PR can be merged upstream and still marked open
          state: c?.state ?? i.state,
          checks: i.checks ?? null,
          head: c?.head.branch ?? null,
          base: c?.base.branch ?? null,
          updatedAt: c?.updatedAt ?? null,
          mergeable: c?.mergeable ?? null,
          reviewState: reviewVerdict(c?.reviewers),
          nodeId: c ? refKey(c.ref) : null,
          membrane: await deps.membraneOf(i.taskId, threadId),
          branch,
          worktree: branch?.worktree ? (review?.worktrees.find((w) => w.id === branch.worktree) ?? null) : null
        })
      }
      repos.push({
        repo: slug,
        checkout: review ? { id: review.checkout, path: review.path } : null,
        worktrees: review?.worktrees ?? [],
        prs
      })
    }
    return repos
  }

  router.get('/api/threads/:id/review', async (req, res) => {
    try {
      res.json({ repos: await build(req.params.id) })
    } catch (err) {
      res.status(500).json({ error: (err as Error).message ?? String(err) })
    }
  })

  return router
}
