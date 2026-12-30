import { describe, expect, it } from 'vitest'
import type { ScmGraph, ScmWorktree } from '../scm/types.js'
import type { WorkItem, WorkRepo } from './api.js'
import {
  aheadBehind,
  ago,
  buildStacks,
  DAY_MS,
  foldBaseMerges,
  foldLabel,
  graphBranches,
  groupItems,
  groupOf,
  horizonStart,
  inHorizon,
  isStack,
  keptPick,
  pickedItem,
  lastActivity,
  listedPrs,
  listItems,
  moveChoices,
  stackItems,
  stateWord,
  withinHorizon,
  dirtyWorktrees,
  graphLanes,
  graphRows,
  owned,
  refPills,
  shortPath,
  uncommittedId
} from './work-model.js'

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

const pr = (number: number, tip: string, mergeBase: string, worktree: ScmWorktree | null): WorkItem => ({
  taskId: `t${number}`,
  kind: 'pr',
  number,
  title: '',
  url: '',
  state: 'open',
  checks: null,
  transientState: null,
  comments: null,
  head: `f${number}`,
  base: 'main',
  updatedAt: null,
  ownActivityAt: null,
  mergeable: null,
  reviewState: null,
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
const repo: WorkRepo = { repo: 'acme/app', checkout: { id: 'M', path: '/work/app' }, worktrees: [wtA], prs }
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

// ── Time horizon, groups, stacks, base merges ──

const NOW = new Date(2026, 11, 23, 15, 0, 0).getTime()
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString()
const daysAgo = (d: number) => hoursAgo(d * 24)
const mk = (number: number, extra: Partial<WorkItem> = {}): WorkItem => ({
  ...pr(number, `t${number}`, 'base', null),
  head: `f${number}`,
  base: 'main',
  ...extra
})
const dirtyWt = wt('W', '/work/w', 'x', 2)

describe('horizon', () => {
  it('starts Today at local midnight, This week 7 days back, This month 30 days back, All never', () => {
    expect(horizonStart('today', NOW)).toBe(new Date(2026, 11, 23).getTime())
    expect(horizonStart('week', NOW)).toBe(NOW - 7 * DAY_MS)
    expect(horizonStart('month', NOW)).toBe(NOW - 30 * DAY_MS)
    expect(horizonStart('all', NOW)).toBe(-Infinity)
  })

  it('takes the last activity as the update time, or now with uncommitted changes', () => {
    expect(lastActivity(mk(1, { updatedAt: hoursAgo(2) }), NOW)).toBe(NOW - 2 * 3_600_000)
    expect(lastActivity(mk(1, { updatedAt: daysAgo(40), worktree: dirtyWt }), NOW)).toBe(NOW)
    expect(lastActivity(mk(1, { updatedAt: daysAgo(40), worktree: wt('C', '/c', 'x', 0) }), NOW)).toBe(
      NOW - 40 * DAY_MS
    )
    expect(lastActivity(mk(1), NOW)).toBeNull()
    expect(lastActivity(mk(1, { updatedAt: 'not a date' }), NOW)).toBeNull()
  })

  it('puts a PR inside the horizon when its activity is; unknown activity only inside All', () => {
    expect(inHorizon(NOW - 3_600_000, 'today', NOW)).toBe(true)
    expect(inHorizon(NOW - 20 * 3_600_000, 'today', NOW)).toBe(false)
    expect(inHorizon(NOW - 6 * DAY_MS, 'week', NOW)).toBe(true)
    expect(inHorizon(NOW - 8 * DAY_MS, 'week', NOW)).toBe(false)
    expect(inHorizon(NOW - 29 * DAY_MS, 'month', NOW)).toBe(true)
    expect(inHorizon(NOW - 31 * DAY_MS, 'month', NOW)).toBe(false)
    expect(inHorizon(null, 'month', NOW)).toBe(false)
    expect(inHorizon(null, 'all', NOW)).toBe(true)
  })

  it('counts the PRs it hides, stack members included', () => {
    const stack = [
      mk(1, { head: 'a', updatedAt: daysAgo(40) }),
      mk(2, { head: 'b', base: 'a', updatedAt: daysAgo(40) })
    ]
    const r: WorkRepo = {
      ...repo,
      prs: [...stack, mk(3, { updatedAt: hoursAgo(1) }), mk(4, { updatedAt: daysAgo(3) })]
    }
    const { shown, hidden } = withinHorizon(listItems([r], NOW), 'today', NOW)
    expect(shown.map((i) => i.key)).toEqual(['acme/app#3'])
    expect(hidden).toBe(3)
    expect(withinHorizon(listItems([r], NOW), 'all', NOW).hidden).toBe(0)
  })
})

describe('groupOf', () => {
  const recent = hoursAgo(5)
  it('needs you: CI failing, changes requested, or conflicts', () => {
    expect(groupOf(mk(1, { checks: 'failing', updatedAt: recent }), NOW)).toBe('needs-you')
    expect(groupOf(mk(1, { reviewState: 'changes_requested' }), NOW)).toBe('needs-you')
    expect(groupOf(mk(1, { mergeable: false }), NOW)).toBe('needs-you')
    expect(groupOf(mk(1, { mergeable: null }), NOW)).not.toBe('needs-you')
  })
  it('needs you wins over waiting and in progress', () => {
    expect(groupOf(mk(1, { checks: 'failing', reviewState: 'pending', worktree: dirtyWt }), NOW)).toBe('needs-you')
  })
  it('is ready: an open PR with CI passing and nothing pending, approved or not', () => {
    expect(groupOf(mk(1, { checks: 'passing' }), NOW)).toBe('ready')
    expect(groupOf(mk(1, { checks: 'passing', reviewState: 'approved', worktree: dirtyWt }), NOW)).toBe('ready')
    expect(groupOf(mk(1, { checks: 'passing', reviewState: 'pending' }), NOW)).toBe('waiting')
    expect(groupOf(mk(1, { checks: 'passing', mergeable: false }), NOW)).toBe('needs-you')
  })
  it('never calls a draft or an issue ready', () => {
    expect(groupOf(mk(1, { state: 'draft', checks: 'passing', updatedAt: recent }), NOW)).toBe('in-progress')
    expect(groupOf(mk(1, { kind: 'issue', checks: 'passing', updatedAt: recent }), NOW)).toBe('in-progress')
    // A draft still needs you when its CI fails
    expect(groupOf(mk(1, { state: 'draft', checks: 'failing' }), NOW)).toBe('needs-you')
  })
  it('waits on a pending review or pending CI', () => {
    expect(groupOf(mk(1, { reviewState: 'pending' }), NOW)).toBe('waiting')
    expect(groupOf(mk(1, { checks: 'pending', worktree: dirtyWt }), NOW)).toBe('waiting')
  })
  it('parks a quiet issue like a quiet PR', () => {
    expect(groupOf(mk(1, { kind: 'issue', head: null, base: null, branch: null, updatedAt: daysAgo(9) }), NOW)).toBe(
      'parked'
    )
    expect(groupOf(mk(1, { kind: 'issue', state: 'closed' }), NOW)).toBe('done')
  })
  it('is in progress with a worktree, or lately moved', () => {
    expect(groupOf(mk(1, { worktree: wt('C', '/c', 'x', 0), updatedAt: daysAgo(90) }), NOW)).toBe('in-progress')
    expect(groupOf(mk(1, { updatedAt: daysAgo(2) }), NOW)).toBe('in-progress')
  })
  it('is done when merged or closed, whatever CI said', () => {
    expect(groupOf(mk(1, { state: 'merged', checks: 'failing' }), NOW)).toBe('done')
    expect(groupOf(mk(1, { state: 'closed', worktree: dirtyWt }), NOW)).toBe('done')
  })
  it('parks an open PR with no worktree and no activity for 7 days (or none known)', () => {
    expect(groupOf(mk(1, { updatedAt: daysAgo(8) }), NOW)).toBe('parked')
    expect(groupOf(mk(1), NOW)).toBe('parked')
    expect(groupOf(mk(1, { updatedAt: daysAgo(6) }), NOW)).toBe('in-progress')
  })
})

describe('buildStacks', () => {
  const nums = (stacks: WorkItem[][]) => stacks.map((s) => s.map((p) => p.number))

  it('nests a PR under the PR whose head is its base, root first', () => {
    const prs = [mk(3, { head: 'c', base: 'b' }), mk(1, { head: 'a', base: 'main' }), mk(2, { head: 'b', base: 'a' })]
    expect(nums(buildStacks(prs))).toEqual([[1, 2, 3]])
  })

  it('keeps PRs on their own as lists of one, in order', () => {
    expect(nums(buildStacks([mk(5), mk(4)]))).toEqual([[5], [4]])
  })

  it('makes one stack of a fork: two PRs on one parent', () => {
    const prs = [
      mk(1, { head: 'a' }),
      mk(2, { head: 'b', base: 'a' }),
      mk(3, { head: 'c', base: 'a' }),
      mk(4, { head: 'd', base: 'c' })
    ]
    expect(nums(buildStacks(prs))).toEqual([[1, 2, 3, 4]])
  })

  it('does not nest under a merged or closed PR, and leaves those PRs single', () => {
    const prs = [mk(1, { head: 'a', state: 'merged' }), mk(2, { head: 'b', base: 'a' })]
    expect(nums(buildStacks(prs))).toEqual([[1], [2]])
  })

  it('breaks a loop of bases at its lowest number, and never nests a PR under itself', () => {
    const loop = [mk(2, { head: 'b', base: 'a' }), mk(1, { head: 'a', base: 'b' })]
    expect(nums(buildStacks(loop))).toEqual([[1, 2]])
    expect(nums(buildStacks([mk(7, { head: 'x', base: 'x' })]))).toEqual([[7]])
    const tail = [mk(1, { head: 'a', base: 'b' }), mk(2, { head: 'b', base: 'a' }), mk(3, { head: 'c', base: 'b' })]
    expect(nums(buildStacks(tail))).toEqual([[1, 2, 3]])
  })

  it('picks the lower number when two PRs have the same head', () => {
    const prs = [mk(1, { head: 'a' }), mk(2, { head: 'a' }), mk(3, { head: 'c', base: 'a' })]
    expect(nums(buildStacks(prs))).toEqual([[1, 3], [2]])
  })
})

describe('list items', () => {
  const stackRepo: WorkRepo = {
    ...repo,
    prs: [
      mk(1, { head: 'a', title: 'Root', updatedAt: daysAgo(20) }),
      mk(2, { head: 'b', base: 'a', updatedAt: hoursAgo(1), checks: 'failing' }),
      mk(3, { head: 'c', base: 'b', updatedAt: daysAgo(20) }),
      mk(4, { head: 'solo', updatedAt: hoursAgo(2), worktree: dirtyWt })
    ]
  }

  it('makes a stack one item with the most urgent group and the latest activity of its members', () => {
    const [stack, solo] = listItems([stackRepo], NOW)
    expect(stack).toMatchObject({ key: 'acme/app#1', group: 'needs-you', activity: NOW - 3_600_000 })
    expect(isStack(stack)).toBe(true)
    expect(stack.prs.map((p) => p.number)).toEqual([1, 2, 3])
    expect(solo).toMatchObject({ key: 'acme/app#4', group: 'in-progress' })
    expect(isStack(solo)).toBe(false)
  })

  it('brings an old stack into the horizon through its newest member', () => {
    expect(withinHorizon(listItems([stackRepo], NOW), 'today', NOW).shown.map((i) => i.key)).toEqual([
      'acme/app#1',
      'acme/app#4'
    ])
  })

  it('opens a stack as one item per member, each in its own group', () => {
    const [stack] = listItems([stackRepo], NOW)
    expect(stackItems(stack, NOW).map((i) => [i.key, i.group])).toEqual([
      ['acme/app#1', 'parked'],
      ['acme/app#2', 'needs-you'],
      ['acme/app#3', 'parked']
    ])
  })

  it('groups in order, drops empty groups, and sorts a group by latest activity', () => {
    const r: WorkRepo = {
      ...repo,
      prs: [
        mk(1, { updatedAt: daysAgo(9) }),
        mk(2, { state: 'merged', updatedAt: hoursAgo(1) }),
        mk(3, { worktree: dirtyWt, updatedAt: hoursAgo(9) }),
        mk(4, { updatedAt: hoursAgo(3), reviewState: 'pending' }),
        mk(5, { updatedAt: hoursAgo(2), reviewState: 'pending' })
      ]
    }
    const groups = groupItems(listItems([r], NOW))
    expect(groups.map((g) => [g.id, g.label, g.items.map((i) => i.prs[0].number)])).toEqual([
      ['waiting', 'Waiting', [5, 4]],
      ['in-progress', 'In progress', [3]],
      ['parked', 'Parked', [1]],
      ['done', 'Done', [2]]
    ])
  })

  describe('sorts', () => {
    const r: WorkRepo = {
      ...repo,
      prs: [
        mk(1, { checks: 'failing', updatedAt: hoursAgo(9), ownActivityAt: hoursAgo(1) }),
        mk(2, { checks: 'failing', updatedAt: hoursAgo(5) }),
        mk(3, { checks: 'passing', updatedAt: hoursAgo(7), ownActivityAt: hoursAgo(6) }),
        mk(4, { state: 'draft', updatedAt: hoursAgo(2), ownActivityAt: hoursAgo(8) }),
        mk(5, { state: 'merged', updatedAt: hoursAgo(1) }),
        mk(6, { head: 'six', updatedAt: hoursAgo(4) }),
        mk(7, { head: 'seven', base: 'six', updatedAt: hoursAgo(3) })
      ]
    }
    const ids = (groups: ReturnType<typeof groupItems>) =>
      groups.map((g) => [g.id, g.label, g.items.map((i) => i.prs.map((p) => p.number))])

    it('Priority: the groups, a stack as one item, newest first inside a group', () => {
      expect(ids(groupItems(listItems([r], NOW), 'priority', NOW))).toEqual([
        ['needs-you', 'Needs you', [[2], [1]]],
        ['ready', 'Ready', [[3]]],
        ['in-progress', 'In progress', [[4], [6, 7]]],
        ['done', 'Done', [[5]]]
      ])
    })

    it('Latest activity: one unlabelled section, stacks taken apart, newest first; Done stays at the end', () => {
      expect(ids(groupItems(listItems([r], NOW), 'activity', NOW))).toEqual([
        ['all', '', [[4], [7], [6], [2], [3], [1]]],
        ['done', 'Done', [[5]]]
      ])
    })

    it('Latest by us: by our own last action, unknown last', () => {
      expect(ids(groupItems(listItems([r], NOW), 'own', NOW))).toEqual([
        ['all', '', [[1], [3], [4], [7], [6], [2]]],
        ['done', 'Done', [[5]]]
      ])
    })

    it('leaves out empty sections', () => {
      expect(groupItems([], 'own', NOW)).toEqual([])
      expect(groupItems([], 'priority', NOW)).toEqual([])
    })
  })

  it('lists the PRs a list shows: Parked only when open, a stack as all its members', () => {
    const r: WorkRepo = { ...stackRepo, prs: [...stackRepo.prs, mk(9, { updatedAt: daysAgo(30) })] }
    const groups = groupItems(listItems([r], NOW))
    expect(listedPrs(groups, () => false).map((p) => p.number)).toEqual([1, 2, 3, 4])
    expect(listedPrs(groups, (g) => g === 'parked').map((p) => p.number)).toEqual([1, 2, 3, 4, 9])
  })

  it('asks the graph for each PR branch with a tip once', () => {
    const noTip = mk(6, { branch: null })
    expect(graphBranches([mk(1), mk(1), noTip, mk(2, { base: null })])).toEqual([{ head: 'f1', base: 'main' }])
  })

  it('asks for a stacked PR against the base of the bottom one, so no member loses its commits', () => {
    const a = mk(1)
    const b = mk(2, { base: 'f1' })
    const c = mk(3, { base: 'f2' })
    expect(graphBranches([c, b, a])).toEqual([
      { head: 'f3', base: 'main' },
      { head: 'f2', base: 'main' },
      { head: 'f1', base: 'main' }
    ])
    // Alone, a member keeps the base it has: its parent is not in the list.
    expect(graphBranches([c])).toEqual([{ head: 'f3', base: 'f2' }])
  })

  it('stops at a loop of bases', () => {
    const a = mk(1, { base: 'f2' })
    const b = mk(2, { base: 'f1' })
    expect(graphBranches([a, b]).map((x) => x.head)).toEqual(['f1', 'f2'])
  })
})

describe('foldBaseMerges', () => {
  const own = (sha: string, ...parents: string[]) => commit(sha, ...parents)
  const feat = (tip: string, mergeBase: string) => {
    const p = mk(1, { base: 'dev' })
    return { ...p, branch: { ...p.branch!, tip, mergeBase } }
  }
  const shas = (out: ReturnType<typeof foldBaseMerges>) => out.map((o) => o.commit.sha)

  it('folds a run of base merges into one row and leads it to the commit below the run', () => {
    // f1 ← M1 (+m1) ← M2 (+m2) ← M3 (+m3); m3 is the merge base, the last row
    const commits = [
      own('M3', 'M2', 'm3'),
      own('M2', 'M1', 'm2'),
      own('M1', 'f1', 'm1'),
      own('f1', 'm0'),
      own('m3', 'm2')
    ]
    const out = foldBaseMerges(commits, [feat('M3', 'm3')])
    expect(shas(out)).toEqual(['M3', 'f1', 'm3'])
    expect(out[0].fold).toEqual({ count: 3, base: 'dev' })
    expect(out[0].commit.parents).toEqual(['f1'])
    expect(foldLabel(out[0].fold!)).toBe('dev merged 3×')
  })

  it('does not fold a single merge, or merges that work separates', () => {
    const commits = [own('M2', 'f2', 'm2'), own('f2', 'M1'), own('M1', 'f1', 'm1'), own('f1', 'm0'), own('m2', 'm1')]
    const out = foldBaseMerges(commits, [feat('M2', 'm2')])
    expect(shas(out)).toEqual(['M2', 'f2', 'M1', 'f1', 'm2'])
    expect(out.every((o) => !o.fold)).toBe(true)
  })

  it('does not count a merge of another branch of the PR as a base merge', () => {
    // Y is a commit on the PR's own branch: merging it brings in work, not the base
    const commits = [own('M2', 'M1', 'm2'), own('M1', 'f1', 'Y'), own('Y', 'f1'), own('f1', 'm0'), own('m2', 'm1')]
    const out = foldBaseMerges(commits, [feat('M2', 'm2')])
    expect(out.every((o) => !o.fold)).toBe(true)
    expect(shas(out)).toEqual(['M2', 'M1', 'Y', 'f1', 'm2'])
  })

  it('keeps a merge that another commit builds on, one with a branch name, and a worktree head', () => {
    const base = [own('M2', 'M1', 'm2'), own('M1', 'f1', 'm1'), own('f1', 'm0'), own('m2', 'm1')]
    const withChild = [...base, own('other', 'M1')]
    expect(shas(foldBaseMerges(withChild, [feat('M2', 'm2')]))).toContain('M1')
    const named = base.map((c) => (c.sha === 'M1' ? { ...c, refs: [{ name: 'x', kind: 'branch' as const }] } : c))
    expect(shas(foldBaseMerges(named, [feat('M2', 'm2')]))).toContain('M1')
    expect(shas(foldBaseMerges(base, [feat('M2', 'm2')], ['M1']))).toContain('M1')
  })

  it('is how graphRows draws the run: one row, and the uncommitted row still hangs off its commit', () => {
    const p = { ...feat('M3', 'm3'), worktree: wt('W', '/w', 'f1', 2) }
    const r: WorkRepo = { ...repo, worktrees: [p.worktree], prs: [p] }
    const g: ScmGraph = {
      checkout: 'M',
      truncated: false,
      commits: [own('M3', 'M2', 'm3'), own('M2', 'M1', 'm2'), own('M1', 'f1', 'm1'), own('f1', 'm0'), own('m3', 'm2')]
    }
    const rows = graphRows(r, g)
    expect(rows.map((x) => x.id)).toEqual(['wt:W', 'M3', 'f1', 'm3'])
    expect(rows[1]).toMatchObject({ fold: { count: 3 } })
    expect(graphLanes(rows).rows.map((l) => l.id)).toEqual(['wt:W', 'M3', 'f1', 'm3'])
  })
})

describe('stateWord', () => {
  it("uses the Forge's words", () => {
    expect(stateWord(mk(1, { state: 'draft' }))).toBe('Draft')
    expect(stateWord(mk(1, { reviewState: 'approved' }))).toBe('Approved')
    expect(stateWord(mk(1, { reviewState: 'pending' }))).toBe('In review')
    expect(stateWord(mk(1, { state: 'merged' }))).toBe('Done')
    expect(stateWord(mk(1, { state: 'closed' }))).toBe('Closed')
    expect(stateWord(mk(1, { kind: 'issue' }))).toBe('In progress')
    expect(stateWord(mk(1, { kind: 'issue', state: 'closed' }))).toBe('Closed')
  })
})

describe('ago', () => {
  const now = Date.parse('2026-01-02T12:00:00Z')
  it('reads minutes, hours and days; empty when unknown', () => {
    expect(ago('2026-01-02T11:59:50Z', now)).toBe('just now')
    expect(ago('2026-01-02T11:30:00Z', now)).toBe('30m ago')
    expect(ago('2026-01-02T07:00:00Z', now)).toBe('5h ago')
    expect(ago('2025-12-30T12:00:00Z', now)).toBe('3d ago')
    expect(ago(null, now)).toBe('')
    expect(ago('nonsense', now)).toBe('')
  })
})

describe('the picked item', () => {
  const a = pr(1, 'a1', 'm', null)
  const b = pr(2, 'b1', 'm', null)
  const r: WorkRepo = { repo: 'acme/app', checkout: null, worktrees: [], prs: [a, b] }

  it('is the listed item with its repo, or null when nothing or something unlisted is picked', () => {
    expect(pickedItem([r], 't2')).toEqual({ repo: r, pr: b })
    expect(pickedItem([r], null)).toBeNull()
    expect(pickedItem([r], 't9')).toBeNull()
  })

  it('is kept while a read lists it, and forgotten once a read does not (moved or released)', () => {
    expect(keptPick([r], 't1', true)).toBe('t1')
    const without = { ...r, prs: [b] }
    expect(keptPick([without], 't1', true)).toBeNull()
    // Back in the thread later: the pick is gone, so the card does not reopen by itself
    expect(keptPick([r], keptPick([without], 't1', true), true)).toBeNull()
  })

  it('is kept before the first read, and nothing picked stays nothing', () => {
    expect(keptPick([], 't1', false)).toBe('t1')
    expect(keptPick([r], null, true)).toBeNull()
  })
})

describe('moveChoices', () => {
  const membranes = [
    { id: 'widget', name: 'Widget' },
    { id: 'pantry', name: 'Pantry' }
  ]
  const threads = [
    { id: 'a', label: 'Release notes', membraneId: 'pantry', lastActivity: 50 },
    { id: 'b', label: 'Release notes', membraneId: 'widget', lastActivity: 10 },
    { id: 'c', label: 'Old work', membraneId: 'pantry', lastActivity: 90, archived: true },
    { id: 'd', label: '', membraneId: 'pantry', lastActivity: 40 },
    { id: 'e', label: 'Spare', membraneId: 'widget', lastActivity: 20 },
    { id: 'f', label: 'Loose', lastActivity: 99 }
  ]

  it("offers every workspace's open threads, the thread's own membrane first, then the latest active", () => {
    expect(moveChoices(threads, membranes, 'widget').map((t) => t.id)).toEqual(['e', 'b', 'f', 'a', 'd'])
  })

  it('names the membrane of a thread outside the own one, so two threads of one name stay apart', () => {
    const labels = moveChoices(threads, membranes, 'widget').map((t) => t.label)
    expect(labels).toEqual(['Spare', 'Release notes', 'Loose', 'Release notes · Pantry', 'd · Pantry'])
    expect(threads[0].label).toBe('Release notes')
  })

  it('leaves a label alone when the membrane has no known name', () => {
    expect(moveChoices(threads, [], 'widget').find((t) => t.id === 'a')?.label).toBe('Release notes')
  })
})
