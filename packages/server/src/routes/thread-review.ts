// The work of a thread, for the IDE's Work view: the PRs and issues it owns (its pending ones and its latest finished
// ones), each PR with the head and base branch, the local checkout of its repo and the worktree that has the head
// branch checked out, and each item with what the agent wrote of it, its comments and its times.
//
//   GET /api/threads/:id/review   { repos: ReviewRepo[] }
//
// The items come from the item ownership (`listOwned` with `done`; take, move and release are thread-items.ts), the
// branches and times from the work graph's caches (never a forge call), the checkout from the thread's repos and the
// org projects, the worktrees and counts from the scm service. `worktrees` holds the main checkout and the worktrees
// of the PR head branches only: a repo has dozens of others and each costs a `git status`. A PR whose repo has no
// local checkout, or whose branch has no worktree, is still listed; a repo of issues only gets no git call. The commit graph and the per-commit diffs are the scm routes (`/api/scm/:checkout/graph`,
// `/changes`, `/diff`). Live updates: the client refreshes on the WS channels `tasks` and `scm`.

import { Router } from 'express'
import type { Change } from '@sovereign/core'
import { discoverRepos } from '@sovereign/forges'
import type { ScmBranchReview, ScmRepoReview, ScmService, ScmWorktree } from '@sovereign/git'
import type { OwnedItem, ItemOwnership } from '@sovereign/tasks'
import { forgeNodeOf, type ForgeNodeDeps } from './forge-node.js'

/** What the sync caches know of an item's activity (`ForgeService.activityOf`). */
export interface ItemActivityInfo {
  updatedAt: string
  ownActivityAt?: string
  mergeable?: boolean
}

/** `changeOf`, `issueOf` and `membraneOf` place each item in the Forge (`forgeNodeOf`), and give its branches and title. */
export interface ThreadReviewDeps extends ForgeNodeDeps {
  ownership: Pick<ItemOwnership, 'listOwned'>
  /** The sync caches' view of an item's activity; unset or undefined: none known. */
  activity?: (repo: string, number: number) => ItemActivityInfo | undefined
  /** Every local checkout path worth matching to a repo: the thread's repos and the orgs' projects. */
  checkoutPaths: (threadId: string) => string[]
  scm: Pick<ScmService, 'review'>
}

export type ReviewVerdict = 'approved' | 'changes_requested' | 'pending'

/** The poll's review decision as a verdict: 'review_required' is still pending, 'unknown' says nothing. */
function verdictOf(decision: OwnedItem['review']): ReviewVerdict | null {
  if (decision === 'review_required') return 'pending'
  return decision === 'approved' || decision === 'changes_requested' ? decision : null
}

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

/** A PR or an issue the thread owns. An issue has no branch, CI, review or worktree. */
export interface ReviewPr {
  taskId: string
  kind: OwnedItem['kind']
  number: number
  /** The item's own title: the cached change's or issue's, else the task name without its "owner/repo#N" / "PR #N:" prefix */
  title: string
  url: string
  state: OwnedItem['state']
  checks: OwnedItem['checks'] | null
  /** The one-line status the agent working on the item wrote; null = none */
  transientState: string | null
  /** Comments at the last poll (the forge's total); null = not read */
  comments: number | null
  /** Null while no sync holds the PR */
  head: string | null
  base: string | null
  /** The last action by anyone (ISO): the cached change's update time, else the sync's; null while no sync holds it */
  updatedAt: string | null
  /** The last action by our own login that the poll can date (ISO); null = none known */
  ownActivityAt: string | null
  /** false = conflicts with the base; null = unknown */
  mergeable: boolean | null
  /** Where the reviews stand; null = none asked or given */
  reviewState: ReviewVerdict | null
  /** The Forge node of the item, and the membrane to ask it in */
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
    const items = await deps.ownership.listOwned(threadId, { done: true })
    const slugs = [...new Set(items.map((i) => i.repo))]
    const known = discoverRepos(deps.checkoutPaths(threadId))
    const pathOf = (slug: string): string | undefined =>
      known.find((r) => r.repo.toLowerCase() === slug.toLowerCase())?.checkouts[0]?.path

    const repos: ReviewRepo[] = []
    for (const slug of slugs) {
      const mine = items.filter((i) => i.repo === slug)
      const changes = new Map(
        mine.flatMap((i) => (i.kind === 'pr' ? [[i.number, deps.changeOf(i.repo, i.number)] as const] : []))
      )
      const checkoutPath = pathOf(slug)
      const specs = mine.flatMap((i) => {
        const c = changes.get(i.number)
        return c?.head.branch ? [{ head: c.head.branch, base: c.base.branch }] : []
      })
      // A repo of issues only has nothing to draw: no git call for it
      const review: ScmRepoReview | undefined =
        checkoutPath && mine.some((i) => i.kind === 'pr') ? await deps.scm.review(checkoutPath, specs) : undefined
      const prs: ReviewPr[] = []
      for (const i of mine) {
        const c = changes.get(i.number)
        const a = deps.activity?.(i.repo, i.number)
        const issue = i.kind === 'issue' ? deps.issueOf?.(i.repo, i.number) : undefined
        const branch = c?.head.branch
          ? (review?.branches.find((b) => b.head === c.head.branch && b.base === c.base.branch) ?? null)
          : null
        prs.push({
          taskId: i.taskId,
          kind: i.kind,
          number: i.number,
          title: c?.title ?? issue?.title ?? i.title,
          url: i.url,
          // The synced change is fresher than the ownership: an owned PR can be merged upstream and still marked open
          state: c?.state ?? i.state,
          checks: i.checks ?? null,
          transientState: i.transientState,
          comments: i.comments ?? null,
          head: c?.head.branch ?? null,
          base: c?.base.branch ?? null,
          updatedAt: c?.updatedAt ?? issue?.updatedAt ?? a?.updatedAt ?? null,
          ownActivityAt: a?.ownActivityAt ?? null,
          mergeable: c?.mergeable ?? a?.mergeable ?? null,
          // The cached change's reviewers, else the last poll's decision
          reviewState: reviewVerdict(c?.reviewers) ?? verdictOf(i.review),
          ...(await forgeNodeOf(deps, i, threadId)),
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
