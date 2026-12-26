import type { Decision, GoalStatus, WorkEdge, WorkNode, WorkStream } from '@sovereign/core'
import { describe, expect, it } from 'vitest'
import { computeGoalState, goalMarkers, type GoalFacts } from './goal-state.js'

const R = 'acme-labs/widget'
const id = (n: number) => `github:github.com/${R}#${n}`

function pr(n: number, state: WorkNode['state'], ws: string[] = ['goal'], over: Partial<WorkNode> = {}): WorkNode {
  return {
    id: id(n),
    kind: 'change',
    forge: 'github',
    state,
    title: `PR ${n}`,
    zone: 'present',
    assignees: [],
    reviewers: [],
    labels: [],
    workstreams: ws,
    repo: R,
    number: n,
    createdAt: `2026-10-0${Math.min(n, 9)}T00:00:00Z`,
    updatedAt: '2026-10-01T00:00:00Z',
    ...over
  }
}
const stream = (sid: string, over: Partial<WorkStream> = {}): WorkStream => ({
  id: sid,
  name: sid,
  membrane: 'acme',
  memberCount: 0,
  status: 'active',
  ...over
})
const edge = (from: string, to: string, kind: WorkEdge['kind']): WorkEdge => ({
  from,
  to,
  kind,
  dashed: false,
  source: 'sync'
})
const decision = (n: number, ref: string, status: Decision['status'] = 'open'): Decision => ({
  id: `forge-decision://acme/${n}`,
  membrane: 'acme',
  question: `Question ${n}?`,
  source: { kind: 'node', ref },
  status,
  createdAt: `2026-10-0${n}T00:00:00Z`
})

const goalOf = (over: Partial<GoalFacts['goal']> = {}): GoalFacts['goal'] => ({
  id: 'goal://g',
  anchor: { kind: 'stream', ref: 'goal' },
  intentionSource: { kind: 'stream', ref: 'goal' },
  targetConcepts: [],
  ...over
})

const verdict = (level: 'confirmed' | 'dismissed') => ({ level, at: '2026-10-02T00:00:00Z', basisHash: 'h' })

function facts(over: Partial<GoalFacts> & { nodes?: WorkNode[]; edges?: WorkEdge[]; streams?: WorkStream[] } = {}) {
  const { nodes = [], edges = [], streams = [stream('goal')], ...rest } = over
  return {
    goal: goalOf(),
    graph: { nodes, edges, workstreams: streams },
    decisions: [],
    children: [],
    ...rest
  } satisfies GoalFacts
}

/** 9 leaves, 5 done, 4 open, 2 of the open ones waiting on an open PR outside the stream. */
function nineLeaves(): Pick<GoalFacts, 'graph'>['graph'] {
  const nodes = [
    ...[1, 2, 3, 4, 5].map((n) => pr(n, 'merged')),
    pr(6, 'open'),
    pr(7, 'open'),
    pr(8, 'open'),
    pr(9, 'open'),
    pr(20, 'open', [])
  ]
  const edges = [edge(id(8), id(20), 'depends-on'), edge(id(9), id(20), 'depends-on')]
  return { nodes, edges, workstreams: [stream('goal')] }
}

describe('computeGoalState', () => {
  it('9 leaves, 5 done, 2 blocked: blocked, 5/9, two blockers that name what they wait on', () => {
    const s = computeGoalState({ ...facts(), graph: nineLeaves() })
    expect(s.status).toBe('blocked')
    expect([s.progressDone, s.progressTotal, s.progressBlocked]).toEqual([5, 9, 2])
    expect(s.blockers).toHaveLength(2)
    expect(s.blockers[0]).toEqual({ text: 'PR 8 is waiting on PR 20', evidence: [id(8), id(20)] })
    // The open leaves that can move come first.
    expect(s.remaining).toEqual(['PR 6', 'PR 7', 'PR 8', 'PR 9'])
  })

  it('lists five remaining leaves at most', () => {
    const nodes = [1, 2, 3, 4, 5, 6, 7].map((n) => pr(n, 'open'))
    const s = computeGoalState(facts({ nodes }))
    expect(s.remaining).toHaveLength(5)
    expect(s.progressTotal).toBe(7)
    expect(s.status).toBe('on_track')
  })

  it('has no leaves: not started; every leaf done: done', () => {
    expect(computeGoalState(facts()).status).toBe('not_started')
    expect(computeGoalState(facts({ nodes: [pr(1, 'merged')] })).status).toBe('done')
  })

  it('a paused stream is paused; a confirmed drift is drifted; drift does not hide done', () => {
    const open = [pr(1, 'open')]
    expect(computeGoalState(facts({ nodes: open, streams: [stream('goal', { status: 'paused' })] })).status).toBe(
      'paused'
    )
    const confirmed = goalOf({ driftVerdict: verdict('confirmed') })
    expect(computeGoalState(facts({ nodes: open, goal: confirmed })).status).toBe('drifted')
    expect(computeGoalState(facts({ nodes: [pr(1, 'merged')], goal: confirmed })).status).toBe('done')
  })

  it('a dismissed drift verdict does not make the goal drifted', () => {
    const dismissed = goalOf({ driftVerdict: verdict('dismissed') })
    expect(computeGoalState(facts({ nodes: [pr(1, 'open')], goal: dismissed })).status).toBe('on_track')
  })

  it('the parent is done only when every child item is done', () => {
    const nodes = [pr(1, 'merged')]
    const kid = (status: GoalStatus) => ({ id: 'goal://k', anchor: { kind: 'stream' as const, ref: 'kid' }, status })
    expect(computeGoalState(facts({ nodes, children: [kid('done')] })).status).toBe('done')
    expect(computeGoalState(facts({ nodes, children: [kid('on_track')] })).status).toBe('on_track')
    expect(computeGoalState(facts({ nodes, children: [kid('done'), kid('on_track')] })).status).not.toBe('done')
  })

  it('a blocked child blocks the parent and adds one blocker line', () => {
    const s = computeGoalState(
      facts({
        nodes: [pr(1, 'open')],
        children: [{ id: 'goal://k', anchor: { kind: 'stream', ref: 'kid' }, status: 'blocked' }]
      })
    )
    expect(s.status).toBe('blocked')
    expect(s.blockers).toEqual([{ text: '1 sub-goal blocked', evidence: ['kid'] }])
  })

  it('open questions are the open decisions that name the goal; resolved and other ones stay out', () => {
    const decisions = [
      decision(1, 'goal'),
      decision(2, 'goal', 'resolved'),
      decision(3, 'other'),
      decision(4, 'goal://g')
    ]
    const s = computeGoalState(facts({ nodes: [pr(1, 'open')], decisions }))
    expect(s.openQuestions.map((q) => q.decisionId)).toEqual([decisions[0]!.id, decisions[3]!.id])
    expect(s.evidence.map((e) => e.kind)).toEqual(['change', 'decision', 'decision'])
  })

  it('concept progress is set only with target concepts and a changed-pages input', () => {
    const goal = goalOf({ targetConcepts: ['a.md', 'b.md', 'c.md'] })
    const base = facts({ goal, nodes: [pr(1, 'open')] })
    expect(computeGoalState(base).conceptProgress).toBeUndefined()
    expect(computeGoalState({ ...base, changedConceptPages: new Set(['a.md', 'z.md']) }).conceptProgress).toEqual({
      changed: 1,
      total: 3
    })
    expect(computeGoalState({ ...facts(), changedConceptPages: new Set(['a.md']) }).conceptProgress).toBeUndefined()
  })

  it('a thread anchor has no stream leaves: not started, all numbers zero, nothing listed', () => {
    const thread = goalOf({
      anchor: { kind: 'thread', ref: 'thread-1' },
      intentionSource: { kind: 'thread', ref: 'thread-1' }
    })
    const s = computeGoalState({ ...facts({ nodes: [pr(1, 'open')] }), goal: thread })
    expect(s).toMatchObject({
      status: 'not_started',
      progressDone: 0,
      progressTotal: 0,
      progressBlocked: 0,
      remaining: [],
      blockers: [],
      openQuestions: [],
      evidence: []
    })
    expect(s.conceptProgress).toBeUndefined()
  })

  it('a pinned stream that left the graph reads as not started', () => {
    const s = computeGoalState(facts({ streams: [] }))
    expect(s).toMatchObject({ status: 'not_started', progressTotal: 0, remaining: [] })
  })

  describe('basisHash covers concept facts only', () => {
    const hash = (over: Partial<GoalFacts> & { nodes?: WorkNode[] } = {}) =>
      computeGoalState(facts({ nodes: [pr(1, 'open')], ...over })).basisHash

    it('is the same for the same facts, whatever the order of the graph', () => {
      const a = computeGoalState({ ...facts(), graph: nineLeaves() }).basisHash
      const reordered = nineLeaves()
      reordered.nodes.reverse()
      reordered.edges.reverse()
      expect(computeGoalState({ ...facts(), graph: reordered }).basisHash).toBe(a)
    })

    it('does not move when a PR, a leaf or a decision changes', () => {
      expect(hash({ nodes: [pr(1, 'merged')] })).toBe(hash({ nodes: [pr(1, 'open')] }))
      expect(hash({ nodes: [pr(1, 'open'), pr(2, 'open')] })).toBe(hash())
      expect(hash({ decisions: [decision(1, 'goal')] })).toBe(hash())
    })

    it('moves when the target concepts, the changed pages, the source or the verdict change', () => {
      const base = hash()
      const withConcepts = hash({ goal: goalOf({ targetConcepts: ['a.md'] }) })
      const seen = new Set<string>([base, withConcepts])
      seen.add(hash({ goal: goalOf({ targetConcepts: ['a.md'] }), changedConceptPages: new Set(['a.md']) }))
      seen.add(hash({ changedConceptPages: new Set(['z.md']) }))
      seen.add(hash({ goal: goalOf({ intentionSource: { kind: 'plan', ref: 'plan:acme/x.md' } }) }))
      seen.add(hash({ goal: goalOf({ driftVerdict: verdict('confirmed') }) }))
      expect(seen.size).toBe(6)
    })

    it('moves when the intention text changes, and not for the same text', () => {
      const withText = (text?: string) =>
        hash({ intentionTexts: new Map(text === undefined ? [] : [['goal://g', text]]) })
      expect(withText('Let people sign in.')).toBe(withText('Let people sign in.'))
      expect(withText('Let people sign in with a passkey.')).not.toBe(withText('Let people sign in.'))
      expect(withText('Let people sign in.')).not.toBe(withText())
      // The text of another goal does not move this goal's hash.
      expect(hash({ intentionTexts: new Map([['goal://other', 'x']]) })).toBe(withText())
    })

    it('does not depend on the order of the concepts or of the changed pages', () => {
      expect(
        hash({ goal: goalOf({ targetConcepts: ['b.md', 'a.md'] }), changedConceptPages: new Set(['y', 'x']) })
      ).toBe(hash({ goal: goalOf({ targetConcepts: ['a.md', 'b.md'] }), changedConceptPages: new Set(['x', 'y']) }))
    })
  })
})

describe('goalMarkers', () => {
  it('Behind: no assessment, or an assessment of other facts', () => {
    expect(goalMarkers({ currentHash: 'h' })).toEqual({ behind: true })
    expect(goalMarkers({ assessment: { basisHash: 'old' }, currentHash: 'h' }).behind).toBe(true)
    expect(goalMarkers({ assessment: { basisHash: 'h' }, currentHash: 'h' }).behind).toBe(false)
  })

  it('has no Stale marker', () => {
    expect(Object.keys(goalMarkers({ currentHash: 'h' }))).toEqual(['behind'])
  })
})
