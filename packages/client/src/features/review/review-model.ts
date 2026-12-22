// The Review view as plain functions: which rows the graph shows, how a PR row reads, which commits a PR owns.

import type { ScmGraph, ScmGraphCommit, ScmWorktree } from '../scm/types.js'
import type { ReviewPr, ReviewRepo } from './api.js'
import { branchCommits, layoutLanes, type LaneInput, type Lanes } from './graph-lanes.js'

export type GraphRow =
  | { kind: 'commit'; id: string; commit: ScmGraphCommit }
  | { kind: 'uncommitted'; id: string; worktree: ScmWorktree }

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
  const commits = graph?.commits ?? []
  const shas = new Set(commits.map((c) => c.sha))
  const dirty = dirtyWorktrees(repo).filter((w) => shas.has(w.head))
  return [
    ...dirty.map((w): GraphRow => ({ kind: 'uncommitted', id: uncommittedId(w), worktree: w })),
    ...commits.map((c): GraphRow => ({ kind: 'commit', id: c.sha, commit: c }))
  ]
}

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
