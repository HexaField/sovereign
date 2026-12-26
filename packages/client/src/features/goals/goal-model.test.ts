// The goal feed's pure logic: order, tree, concept groups, the words on a card, "since you looked".

import { describe, expect, it } from 'vitest'
import {
  attentionOf,
  baselineFor,
  conceptGroups,
  conceptLabel,
  goalTree,
  progressWords,
  recordWords,
  sinceYouLooked,
  sortGoals,
  type Goal
} from './goal-model.js'
import { assessment, goal } from './goal-fixtures.js'

describe('sortGoals', () => {
  it('puts blocked goals first, then drifted ones, then the rest by title', () => {
    const list: Goal[] = [
      goal({ id: 'z', title: 'Zed', status: 'on_track' }),
      goal({ id: 'a', title: 'Alpha', status: 'on_track' }),
      goal({ id: 'd', title: 'Drifty', status: 'drifted' }),
      goal({ id: 'b2', title: 'Beta', status: 'blocked' }),
      goal({ id: 'b1', title: 'Apple', status: 'blocked' })
    ]
    expect(sortGoals(list).map((g) => g.title)).toEqual(['Apple', 'Beta', 'Drifty', 'Alpha', 'Zed'])
  })
})

describe('goalTree', () => {
  it('nests sub-goals under their parent and sorts each level', () => {
    const tree = goalTree([
      goal({ id: 'p', title: 'Parent', status: 'on_track' }),
      goal({ id: 'c1', title: 'Calm', parent: 'p', status: 'on_track' }),
      goal({ id: 'c2', title: 'Stuck', parent: 'p', status: 'blocked' }),
      goal({ id: 'o', title: 'Orphan', parent: 'gone', status: 'blocked' })
    ])
    expect(tree.map((n) => n.goal.id)).toEqual(['o', 'p'])
    expect(tree[1].children.map((n) => n.goal.id)).toEqual(['c2', 'c1'])
  })
})

describe('conceptGroups', () => {
  it('files a goal under each of its target pages, and goals with none last', () => {
    const groups = conceptGroups([
      goal({ id: 'x', title: 'X', targetConcepts: ['perspectives/sync.md', 'README.md'] }),
      goal({ id: 'y', title: 'Y', targetConcepts: ['perspectives/sync.md'] }),
      goal({ id: 'n', title: 'N', targetConcepts: [] })
    ])
    expect(groups.map((g) => [g.label, g.goals.map((x) => x.id)])).toEqual([
      ['README', ['x']],
      ['Sync', ['x', 'y']],
      ['No concept yet', ['n']]
    ])
  })
  it('names a page by its file name', () => {
    expect(conceptLabel('org/app:perspectives/local-first.md')).toBe('Local first')
  })
})

describe('words', () => {
  it('counts progress and blocked leaves', () => {
    expect(progressWords(goal({ progressDone: 5, progressTotal: 9, progressBlocked: 2 }))).toEqual({
      done: '5 of 9 done',
      blocked: '2 blocked'
    })
    expect(progressWords(goal({ progressDone: 0, progressTotal: 0, progressBlocked: 0 }))).toEqual({
      done: 'No work yet'
    })
  })
  it('puts the status and progress of a record in one phrase', () => {
    expect(recordWords(assessment({ status: 'blocked', progressDone: 5, progressTotal: 9 }))).toBe(
      'Blocked, 5 of 9 done'
    )
    expect(recordWords(assessment({ status: 'not_started', progressDone: 0, progressTotal: 0 }))).toBe('Not started')
  })
  it('lists what needs attention: blocker, drift, then a question', () => {
    const g = goal({
      blockers: [{ text: 'Waiting on review', evidence: [] }],
      openQuestions: [{ text: 'Which store?' }],
      assessment: assessment({ drift: { level: 'possible', text: 'The work now covers billing.', evidence: [] } })
    })
    expect(attentionOf(g).map((a) => a.kind)).toEqual(['blocker', 'drift', 'question'])
    expect(attentionOf(goal({}))).toEqual([])
  })
})

describe('sinceYouLooked', () => {
  const old = assessment({
    id: 'r1',
    assessedAt: '2026-12-01T10:00:00Z',
    progressDone: 3,
    progressTotal: 9,
    status: 'on_track'
  })
  const mid = assessment({
    id: 'r2',
    assessedAt: '2026-12-03T10:00:00Z',
    progressDone: 4,
    progressTotal: 9,
    status: 'on_track'
  })
  const now = assessment({
    id: 'r3',
    assessedAt: '2026-12-05T10:00:00Z',
    progressDone: 5,
    progressTotal: 9,
    status: 'on_track'
  })

  it('picks the newest record at or before the seen time', () => {
    expect(baselineFor([now, mid, old], '2026-12-04T00:00:00Z')?.id).toBe('r2')
    expect(baselineFor([now, mid, old], '2026-12-03T10:00:00Z')?.id).toBe('r2')
    expect(baselineFor([now, mid, old], '2026-11-01T00:00:00Z')).toBeUndefined()
  })
  it('states the difference as one line', () => {
    expect(sinceYouLooked(now, old)).toBe('2 more done.')
    expect(sinceYouLooked({ ...now, status: 'blocked' }, old)).toBe('2 more done. Now blocked.')
    expect(
      sinceYouLooked({ ...now, drift: { level: 'likely', text: 'x', evidence: [] } }, { ...old, drift: undefined })
    ).toBe('2 more done. Drift found.')
  })
  it('says nothing when nothing moved or there is no baseline', () => {
    expect(sinceYouLooked(now, now)).toBeUndefined()
    expect(sinceYouLooked(now, undefined)).toBeUndefined()
    expect(sinceYouLooked(undefined, old)).toBeUndefined()
  })
})
