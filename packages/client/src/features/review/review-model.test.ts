import { describe, expect, it } from 'vitest'
import type { ScmGraph, ScmWorktree } from '../scm/types.js'
import type { ReviewPr, ReviewRepo } from './api.js'
import {
  aheadBehind,
  dirtyWorktrees,
  graphLanes,
  graphRows,
  owned,
  refPills,
  shortPath,
  uncommittedId
} from './review-model.js'

const wt = (id: string, path: string, head: string, uncommitted = 0, isMain = false): ScmWorktree => ({
  id,
  path,
  isMain,
  branch: null,
  head,
  uncommitted
})

const commit = (sha: string, ...parents: string[]) => ({
  sha,
  parents,
  author: 'Alex',
  date: '',
  subject: sha,
  refs: []
})

const pr = (number: number, tip: string, mergeBase: string, worktree: ScmWorktree | null): ReviewPr => ({
  taskId: `t${number}`,
  number,
  title: '',
  url: '',
  state: 'open',
  checks: null,
  head: `f${number}`,
  base: 'main',
  nodeId: null,
  membrane: null,
  branch: {
    head: `f${number}`,
    base: 'main',
    tip,
    remoteOnly: false,
    mergeBase,
    ahead: 1,
    behind: 0,
    worktree: worktree?.id ?? null
  },
  worktree
})

// base ← a1 ← a2 (worktree A, dirty)      base ← b1 (no worktree)
const wtA = wt('A', '/work/app-a', 'a2', 3)
const prs = [pr(1, 'a2', 'base', wtA), pr(2, 'b1', 'base', null)]
const repo: ReviewRepo = { repo: 'acme/app', checkout: { id: 'M', path: '/work/app' }, worktrees: [wtA], prs }
const graph: ScmGraph = {
  checkout: 'M',
  truncated: false,
  commits: [commit('a2', 'a1'), commit('b1', 'base'), commit('a1', 'base'), commit('base')]
}

describe('graphRows', () => {
  it('puts an uncommitted row for each dirty worktree of a PR above the commits', () => {
    expect(dirtyWorktrees(repo)).toEqual([wtA])
    const rows = graphRows(repo, graph)
    expect(rows.map((r) => r.id)).toEqual([uncommittedId(wtA), 'a2', 'b1', 'a1', 'base'])
    // It hangs off the commit its worktree is at: the same lane
    const lanes = graphLanes(rows)
    expect(lanes.rows[0].outs).toEqual([{ to: 0, color: 0 }])
    expect(lanes.rows[1].col).toBe(0)
  })

  it('leaves out an uncommitted row whose commit is not in the graph', () => {
    expect(graphRows(repo, { ...graph, commits: [commit('b1', 'base'), commit('base')] }).map((r) => r.id)).toEqual([
      'b1',
      'base'
    ])
  })

  it('has no rows without a graph', () => {
    expect(graphRows(repo, undefined)).toEqual([])
  })
})

describe('owned', () => {
  const rows = graphRows(repo, graph)
  it('is everything with no PR chosen', () => {
    expect(owned(rows, [])).toBeNull()
  })
  it('is a PR’s commits up to the merge base and its uncommitted row', () => {
    expect([...owned(rows, [prs[0]])!].sort()).toEqual(['a1', 'a2', uncommittedId(wtA)].sort())
    expect([...owned(rows, [prs[1]])!]).toEqual(['b1'])
  })
  it('joins several PRs', () => {
    expect(owned(rows, prs)!.size).toBe(4)
  })
})

describe('labels', () => {
  it('shortens a path to its last two parts', () => {
    expect(shortPath('/home/alex/work/app-fix')).toBe('…/work/app-fix')
    expect(shortPath('/work/app')).toBe('/work/app')
  })
  it('reads ahead and behind', () => {
    expect(aheadBehind({ ahead: 2, behind: 1 })).toBe('↑2 ↓1')
    expect(aheadBehind({ ahead: 0, behind: 3 })).toBe('↓3')
    expect(aheadBehind({ ahead: 0, behind: 0 })).toBe('')
    expect(aheadBehind(null)).toBe('')
  })
  it('names where a branch is checked out, but not in the main checkout', () => {
    const c = {
      ...commit('x'),
      refs: [
        { name: 'f1', kind: 'branch' as const, worktree: 'A' },
        { name: 'main', kind: 'branch' as const, worktree: 'M' },
        { name: 'origin/f1', kind: 'remote' as const }
      ]
    }
    expect(refPills(c, [wtA, wt('M', '/work/app', 'x', 0, true)])).toEqual([
      { name: 'f1', kind: 'branch', worktree: '/work/app-a', synced: true },
      { name: 'main', kind: 'branch' }
    ])
    // An origin branch with no local branch at the commit keeps its pill
    expect(refPills({ ...commit('y'), refs: [{ name: 'origin/f1', kind: 'remote' as const }] }, [])).toEqual([
      { name: 'origin/f1', kind: 'remote' }
    ])
  })
})
