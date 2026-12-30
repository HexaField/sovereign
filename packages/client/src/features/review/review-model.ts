// The Review view as plain functions: which rows the graph shows, how a PR row reads, which commits a PR owns.

import type { ScmGraph, ScmGraphCommit, ScmWorktree } from '../scm/types.js'
import type { ReviewPr, ReviewRepo } from './api.js'
import { branchCommits, layoutLanes, type LaneInput, type Lanes } from './graph-lanes.js'

export type GraphRow =
  | {
      kind: 'commit'
      id: string
      commit: ScmGraphCommit
      /** A run of merges of the base branch into a PR branch, folded into this row (the newest of the run) */
      fold?: BaseMergeFold
    }
  | { kind: 'uncommitted'; id: string; worktree: ScmWorktree }

export interface BaseMergeFold {
  /** How many merge commits the row stands for */
  count: number
  /** The branch that was merged in: the PR's base */
  base: string | null
}

/** The id of a worktree's "Uncommitted changes" row */
export const uncommittedId = (worktree: Pick<ScmWorktree, 'id'>): string => `wt:${worktree.id}`

/** Worktrees of the thread's PR branches that have uncommitted files; they are the rows atop the graph. */
export function dirtyWorktrees(repo: ReviewRepo): ScmWorktree[] {
  const seen = new Set<string>()
  const out: ScmWorktree[] = []
  for (const pr of repo.prs) {
    const w = pr.worktree
    if (!w || w.uncommitted <= 0 || seen.has(w.id)) continue
    seen.add(w.id)
    out.push(w)
  }
  return out
}

/** One row per dirty worktree, then one per commit: each uncommitted row hangs off the commit its worktree is at. */
export function graphRows(repo: ReviewRepo, graph: ScmGraph | undefined): GraphRow[] {
  const folded = foldBaseMerges(
    graph?.commits ?? [],
    repo.prs,
    repo.worktrees.map((w) => w.head)
  )
  const shas = new Set(folded.map((f) => f.commit.sha))
  const dirty = dirtyWorktrees(repo).filter((w) => shas.has(w.head))
  return [
    ...dirty.map((w): GraphRow => ({ kind: 'uncommitted', id: uncommittedId(w), worktree: w })),
    ...folded.map(
      (f): GraphRow => ({
        kind: 'commit',
        id: f.commit.sha,
        commit: f.commit,
        ...(f.fold ? { fold: f.fold } : {})
      })
    )
  ]
}

/**
 * Folds the merges of the base branch into a PR branch. A commit is one when it is on the PR's own branch (reachable
 * from its tip, not past its merge base), its first parent is too, and none of its other parents is: they belong to
 * the base, or lie below the graph's cut. A run is merges that follow one another through their first parents, with
 * no other commit pointing at the inner ones and no branch name on them; a run of two or more is one row, the newest
 * merge, which then leads straight to the commit below the run. A single merge stays a commit. `keep` holds shas
 * that must stay rows (a worktree's head). Merging another PR's branch is not a base merge: its commits are on the
 * branch, so its parents count as own.
 */
export function foldBaseMerges(
  commits: ScmGraphCommit[],
  prs: ReviewPr[],
  keep: Iterable<string> = []
): Array<{ commit: ScmGraphCommit; fold?: BaseMergeFold }> {
  const input: LaneInput[] = commits.map((c) => ({ id: c.sha, parents: c.parents }))
  const byId = new Map(commits.map((c) => [c.sha, c]))
  const kept = new Set(keep)
  const baseOf = new Map<string, string | null>()
  for (const pr of prs) {
    if (!pr.branch?.tip) continue
    const own = branchCommits(input, pr.branch.tip, pr.branch.mergeBase)
    for (const c of commits) {
      if (baseOf.has(c.sha) || !own.has(c.sha) || c.parents.length < 2) continue
      if (own.has(c.parents[0]) && c.parents.slice(1).every((p) => !own.has(p))) baseOf.set(c.sha, pr.base)
    }
  }
  const children = new Map<string, number>()
  for (const c of commits) for (const p of c.parents) children.set(p, (children.get(p) ?? 0) + 1)

  const consumed = new Set<string>()
  const out: Array<{ commit: ScmGraphCommit; fold?: BaseMergeFold }> = []
  for (const c of commits) {
    if (consumed.has(c.sha)) continue
    if (!baseOf.has(c.sha)) {
      out.push({ commit: c })
      continue
    }
    const run = [c]
    for (;;) {
      const next = byId.get(run[run.length - 1].parents[0])
      if (
        !next ||
        !baseOf.has(next.sha) ||
        consumed.has(next.sha) ||
        kept.has(next.sha) ||
        children.get(next.sha) !== 1 ||
        next.refs.length
      )
        break
      run.push(next)
    }
    if (run.length < 2) {
      out.push({ commit: c })
      continue
    }
    for (const r of run) consumed.add(r.sha)
    out.push({
      commit: { ...c, parents: run[run.length - 1].parents.slice(0, 1) },
      fold: { count: run.length, base: baseOf.get(c.sha) ?? null }
    })
  }
  return out
}

/** The text of a folded row: "dev merged 3×" */
export const foldLabel = (fold: BaseMergeFold): string => `${fold.base ?? 'The base'} merged ${fold.count}×`

function laneInput(rows: GraphRow[]): LaneInput[] {
  return rows.map((r) => ({
    id: r.id,
    parents: r.kind === 'commit' ? r.commit.parents : [r.worktree.head]
  }))
}

export function graphLanes(rows: GraphRow[]): Lanes {
  return layoutLanes(laneInput(rows))
}

/** The ids of the rows a set of PRs owns: their commits, and their worktrees' uncommitted rows. Empty set = all. */
export function owned(rows: GraphRow[], prs: ReviewPr[]): Set<string> | null {
  if (!prs.length) return null
  const input = laneInput(rows)
  const ids = new Set<string>()
  for (const pr of prs) {
    if (!pr.branch?.tip) continue
    for (const id of branchCommits(input, pr.branch.tip, pr.branch.mergeBase)) ids.add(id)
    if (pr.worktree) ids.add(uncommittedId(pr.worktree))
  }
  return ids
}

/** The last path segments of a worktree: `…/work/app-fix`, whatever the home. */
export function shortPath(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join('/')}`
}

export const shortSha = (sha: string): string => sha.slice(0, 7)

/** "2 ahead, 1 behind" as `↑2 ↓1`; nothing when level or unknown. */
export function aheadBehind(branch: { ahead: number; behind: number } | null): string {
  if (!branch) return ''
  return [branch.ahead ? `↑${branch.ahead}` : '', branch.behind ? `↓${branch.behind}` : ''].filter(Boolean).join(' ')
}

export const STATE_COLOR: Record<ReviewPr['state'], string> = {
  open: 'var(--c-success, #3fb950)',
  draft: 'var(--c-text-muted)',
  merged: 'var(--c-accent, #a371f7)',
  closed: 'var(--c-danger, #f85149)'
}

export const CI_COLOR: Record<string, string> = {
  passing: 'var(--c-success, #3fb950)',
  failing: 'var(--c-danger, #f85149)',
  pending: 'var(--c-warning, #d29922)'
}

export const CI_LABEL: Record<string, string> = {
  passing: 'CI passing',
  failing: 'CI failing',
  pending: 'CI running'
}

/** The branch lane colours: one per lane index, wrapping. */
const LANE_COLORS = ['#58a6ff', '#3fb950', '#d29922', '#f778ba', '#a371f7', '#39c5cf', '#ff7b72', '#79c0ff']
export const laneColor = (index: number): string => LANE_COLORS[index % LANE_COLORS.length]

/** The pills of a commit: local branches (marked `synced` when their `origin/` twin is here too), the other `origin/*`, where each branch is checked out. */
export interface RefPill {
  name: string
  kind: 'branch' | 'remote'
  /** Short worktree path when a worktree has the branch checked out */
  worktree?: string
  /** The branch's `origin/…` counterpart points at the same commit, so it has no pill of its own */
  synced?: true
}

export function refPills(commit: ScmGraphCommit, worktrees: ScmWorktree[]): RefPill[] {
  const branchOf = (remote: string): string => remote.slice(remote.indexOf('/') + 1)
  const local = new Set(commit.refs.filter((r) => r.kind === 'branch').map((r) => r.name))
  const remote = new Set(commit.refs.filter((r) => r.kind === 'remote').map((r) => branchOf(r.name)))
  return commit.refs
    .filter((r) => r.kind === 'branch' || !local.has(branchOf(r.name)))
    .map((r) => {
      const w = r.worktree ? worktrees.find((x) => x.id === r.worktree) : undefined
      return {
        name: r.name,
        kind: r.kind,
        ...(w && !w.isMain ? { worktree: shortPath(w.path) } : {}),
        ...(r.kind === 'branch' && remote.has(r.name) ? { synced: true } : {})
      }
    })
}

// ── Time horizon, groups by next action, stacks ──────────────────────────

export type Horizon = 'today' | 'week' | 'month' | 'all'

export const HORIZONS: ReadonlyArray<{ id: Horizon; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: 'week', label: 'This week' },
  { id: 'month', label: 'This month' },
  { id: 'all', label: 'All' }
]

export const DAY_MS = 86_400_000

/** The first moment inside a horizon: local midnight; 7 days back; 30 days back; everything. */
export function horizonStart(horizon: Horizon, now: number): number {
  if (horizon === 'all') return -Infinity
  if (horizon === 'today') {
    const d = new Date(now)
    d.setHours(0, 0, 0, 0)
    return d.getTime()
  }
  return now - (horizon === 'week' ? 7 : 30) * DAY_MS
}

/** When a PR last moved: its update time, or now while its worktree has uncommitted changes. Null = unknown. */
export function lastActivity(pr: ReviewPr, now: number): number | null {
  if (pr.worktree && pr.worktree.uncommitted > 0) return now
  const t = pr.updatedAt ? Date.parse(pr.updatedAt) : NaN
  return Number.isNaN(t) ? null : t
}

/** Whether a last activity is inside the horizon; with no known activity only All holds it. */
export const inHorizon = (activity: number | null, horizon: Horizon, now: number): boolean =>
  horizon === 'all' || (activity !== null && activity >= horizonStart(horizon, now))

export type Group = 'needs-you' | 'waiting' | 'in-progress' | 'done' | 'parked'

/** The groups in the order the list shows them, which is also how urgent they are. */
export const GROUPS: ReadonlyArray<{ id: Group; label: string }> = [
  { id: 'needs-you', label: 'Needs you' },
  { id: 'waiting', label: 'Waiting' },
  { id: 'in-progress', label: 'In progress' },
  { id: 'done', label: 'Done' },
  { id: 'parked', label: 'Parked' }
]

/** A PR with nothing for 7 days, no worktree and nothing asked of anyone is parked. */
export const PARKED_AFTER_MS = 7 * DAY_MS

/** CI failing, changes requested or conflicts with the base: the next move is the user's. The Work tab shares it. */
export const needsYou = (pr: Pick<ReviewPr, 'checks' | 'reviewState' | 'mergeable'>): boolean =>
  pr.checks === 'failing' || pr.reviewState === 'changes_requested' || pr.mergeable === false

/** A review or CI is still pending: the next move is someone else's. */
export const isWaiting = (pr: Pick<ReviewPr, 'checks' | 'reviewState'>): boolean =>
  pr.reviewState === 'pending' || pr.checks === 'pending'

/**
 * The next action of a PR. Merged and closed are Done whatever their last CI said. Then: Needs you (CI failing, changes
 * requested, conflicts with the base), Waiting (a review or CI is pending), In progress (a worktree, or uncommitted
 * changes). The rest is Parked when it has been quiet for 7 days, else In progress too: it moved lately.
 */
export function groupOf(pr: ReviewPr, now: number): Group {
  if (pr.state === 'merged' || pr.state === 'closed') return 'done'
  if (needsYou(pr)) return 'needs-you'
  if (isWaiting(pr)) return 'waiting'
  if (pr.worktree) return 'in-progress'
  const at = lastActivity(pr, now)
  return at === null || at < now - PARKED_AFTER_MS ? 'parked' : 'in-progress'
}

const groupIndex = (g: Group): number => GROUPS.findIndex((x) => x.id === g)

/**
 * The open PRs that build on one another, as chains and trees: a PR whose base branch is another open PR's head
 * nests under that PR. Each result lists a root first, then everything under it, depth first. A PR on its own is a
 * list of one; merged and closed PRs never nest. Two PRs with the same head: the lower number is the parent. A loop
 * of bases (a→b→a) breaks at its lowest-numbered PR, which then is a root.
 */
export function buildStacks(prs: ReviewPr[]): ReviewPr[][] {
  const live = prs.filter((p) => p.state === 'open' || p.state === 'draft')
  const parent = new Map<ReviewPr, ReviewPr>()
  for (const p of live) {
    if (!p.base) continue
    const candidates = live.filter((q) => q !== p && q.head !== null && q.head === p.base)
    if (!candidates.length) continue
    parent.set(
      p,
      candidates.reduce((a, b) => (b.number < a.number ? b : a))
    )
  }
  for (const start of live) {
    const walked = new Map<ReviewPr, number>()
    const path: ReviewPr[] = []
    let cur: ReviewPr | undefined = start
    while (cur && !walked.has(cur)) {
      walked.set(cur, path.length)
      path.push(cur)
      cur = parent.get(cur)
    }
    if (cur) {
      const loop = path.slice(walked.get(cur))
      parent.delete(loop.reduce((a, b) => (b.number < a.number ? b : a)))
    }
  }
  const children = new Map<ReviewPr, ReviewPr[]>()
  for (const p of live) {
    const up = parent.get(p)
    if (up) children.set(up, [...(children.get(up) ?? []), p])
  }
  const tree = (root: ReviewPr): ReviewPr[] => [root, ...(children.get(root) ?? []).flatMap(tree)]
  return prs.flatMap((p) => (parent.has(p) ? [] : [tree(p)]))
}

/** One row of the list: a PR, or a stack of PRs shown as its root. */
export interface ListItem {
  /** `owner/repo#root number` */
  key: string
  repo: ReviewRepo
  /** Root first; one entry = a plain PR */
  prs: ReviewPr[]
  /** The most urgent group among the PRs */
  group: Group
  /** The latest activity among the PRs; null = none known */
  activity: number | null
}

export const isStack = (item: ListItem): boolean => item.prs.length > 1

export const itemKey = (repo: ReviewRepo, pr: ReviewPr): string => `${repo.repo}#${pr.number}`

function itemOf(repo: ReviewRepo, prs: ReviewPr[], now: number): ListItem {
  const times = prs.map((p) => lastActivity(p, now)).filter((t): t is number => t !== null)
  return {
    key: itemKey(repo, prs[0]),
    repo,
    prs,
    group: prs.map((p) => groupOf(p, now)).reduce((a, b) => (groupIndex(b) < groupIndex(a) ? b : a)),
    activity: times.length ? Math.max(...times) : null
  }
}

/** The rows of the main list: every PR of every repo, a stack as one. A stack takes its most urgent / latest member's group and activity. */
export const listItems = (repos: ReviewRepo[], now: number): ListItem[] =>
  repos.flatMap((r) => buildStacks(r.prs).map((chain) => itemOf(r, chain, now)))

/** The rows of an opened stack: each member on its own, in stack order. */
export const stackItems = (item: ListItem, now: number): ListItem[] => item.prs.map((p) => itemOf(item.repo, [p], now))

/** The items inside the horizon, and how many PRs it leaves out. */
export function withinHorizon(items: ListItem[], horizon: Horizon, now: number): { shown: ListItem[]; hidden: number } {
  const shown = items.filter((i) => inHorizon(i.activity, horizon, now))
  const count = (list: ListItem[]) => list.reduce((n, i) => n + i.prs.length, 0)
  return { shown, hidden: count(items) - count(shown) }
}

export interface ItemGroup {
  id: Group
  label: string
  items: ListItem[]
}

/** The non-empty groups in order; inside one, the latest activity first (unknown last), else as given. */
export function groupItems(items: ListItem[]): ItemGroup[] {
  return GROUPS.flatMap((g) => {
    const mine = items
      .filter((i) => i.group === g.id)
      .map((item, n) => ({ item, n }))
      .sort((a, b) => (b.item.activity ?? -Infinity) - (a.item.activity ?? -Infinity) || a.n - b.n)
      .map((x) => x.item)
    return mine.length ? [{ ...g, items: mine }] : []
  })
}

/** The PRs a list shows: its groups' items' PRs, Parked only when it is open. */
export const listedPrs = (groups: ItemGroup[], parkedOpen: boolean): ReviewPr[] =>
  groups.filter((g) => g.id !== 'parked' || parkedOpen).flatMap((g) => g.items.flatMap((i) => i.prs))

/**
 * The branches the graph route is asked for: each PR with a tip, a head and a base, once. A PR built on another PR of
 * the list is asked against the base of the bottom one: the route stops each branch at the parents of its merge base,
 * so with the parent PR's tip as the base, the parent's own commits would drop out of the graph.
 */
export function graphBranches(prs: ReviewPr[]): Array<{ head: string; base: string }> {
  const byHead = new Map(prs.flatMap((p) => (p.head ? [[p.head, p] as const] : [])))
  const baseOf = (p: ReviewPr): string | null => {
    const seen = new Set<string>()
    let base = p.base
    while (base && !seen.has(base)) {
      seen.add(base)
      const below = byHead.get(base)
      if (!below || below.head === p.head || !below.base) break
      base = below.base
    }
    return base
  }
  const seen = new Set<string>()
  return prs.flatMap((p) => {
    const base = baseOf(p)
    if (!p.branch?.tip || !p.head || !base) return []
    const key = `${p.head}:${base}`
    if (seen.has(key)) return []
    seen.add(key)
    return [{ head: p.head, base }]
  })
}
