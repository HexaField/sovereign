import type { WorkNode, WorkStream } from '@sovereign/core'
import { describe, expect, it } from 'vitest'
import { collectGoalConcepts, type ConceptImpactPort } from './goal-concepts.js'
import { computeGoalState } from './goal-state.js'

const R = 'acme-labs/widget'

function pr(n: number, state: WorkNode['state'], ws: string[], over: Partial<WorkNode> = {}): WorkNode {
  return {
    id: `github:github.com/${R}#${n}`,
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
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    ...over
  }
}
const stream = (id: string, over: Partial<WorkStream> = {}): WorkStream => ({
  id,
  name: id,
  membrane: 'acme',
  memberCount: 0,
  status: 'active',
  ...over
})

/** A port over a fixed table. `calls` lists every question asked. */
function port(table: Record<number, string[] | undefined | Error>) {
  const calls: Array<{ repo: string; number: number }> = []
  const p: ConceptImpactPort = {
    async changedPages(p) {
      calls.push(p)
      const row = table[p.number]
      if (row instanceof Error) throw row
      return row
    }
  }
  return { port: p, calls }
}

const anchor = { kind: 'stream' as const, ref: 'goal' }

describe('collectGoalConcepts', () => {
  it('unions the pages that the merged PRs under the goal shift', async () => {
    const { port: p } = port({ 1: ['auth', 'auth/login'], 2: ['auth', 'billing'] })
    const graph = {
      nodes: [pr(1, 'merged', ['goal']), pr(2, 'merged', ['goal'])],
      edges: [],
      workstreams: [stream('goal')]
    }
    const c = await collectGoalConcepts(graph, anchor, p)
    expect([...c.changedPages!].sort()).toEqual(['auth', 'auth/login', 'billing'])
    expect(c.prs.map((x) => x.pages)).toEqual([
      ['auth', 'auth/login'],
      ['auth', 'billing']
    ])
  })

  it('counts a PR in a sub-stream, and skips open PRs, other streams and issues', async () => {
    const { port: p, calls } = port({ 1: ['a'], 2: ['b'], 3: ['c'], 4: ['d'], 5: ['e'] })
    const graph = {
      nodes: [
        pr(1, 'merged', ['child']),
        pr(2, 'open', ['goal']),
        pr(3, 'merged', ['elsewhere']),
        pr(4, 'closed', ['goal']),
        pr(5, 'merged', ['goal'], { kind: 'issue' })
      ],
      edges: [],
      workstreams: [stream('goal'), stream('child', { parentId: 'goal' }), stream('elsewhere')]
    }
    const c = await collectGoalConcepts(graph, anchor, p)
    expect([...c.changedPages!]).toEqual(['a'])
    expect(calls.map((x) => x.number)).toEqual([1])
  })

  it('adds nothing for a PR with no concept data, and keeps it as unknown', async () => {
    const { port: p } = port({ 1: ['a'], 2: undefined })
    const graph = {
      nodes: [pr(1, 'merged', ['goal']), pr(2, 'merged', ['goal'])],
      edges: [],
      workstreams: [stream('goal')]
    }
    const c = await collectGoalConcepts(graph, anchor, p)
    expect([...c.changedPages!]).toEqual(['a'])
    expect(c.prs.find((x) => x.node.number === 2)?.pages).toBeUndefined()
  })

  it('leaves the set absent when no PR has concept data, so there is no concept progress', async () => {
    const { port: p } = port({ 1: undefined })
    const graph = { nodes: [pr(1, 'merged', ['goal'])], edges: [], workstreams: [stream('goal')] }
    const c = await collectGoalConcepts(graph, anchor, p)
    expect(c.changedPages).toBeUndefined()
  })

  it('keeps an empty set when a PR is known to shift no page', async () => {
    const { port: p } = port({ 1: [] })
    const graph = { nodes: [pr(1, 'merged', ['goal'])], edges: [], workstreams: [stream('goal')] }
    const c = await collectGoalConcepts(graph, anchor, p)
    expect(c.changedPages).toEqual(new Set())
  })

  it('treats a port that throws as no data', async () => {
    const { port: p } = port({ 1: new Error('no checkout'), 2: ['b'] })
    const graph = {
      nodes: [pr(1, 'merged', ['goal']), pr(2, 'merged', ['goal'])],
      edges: [],
      workstreams: [stream('goal')]
    }
    const c = await collectGoalConcepts(graph, anchor, p)
    expect([...c.changedPages!]).toEqual(['b'])
  })

  it('asks nothing for a thread anchor', async () => {
    const { port: p, calls } = port({ 1: ['a'] })
    const graph = { nodes: [pr(1, 'merged', ['goal'])], edges: [], workstreams: [stream('goal')] }
    const c = await collectGoalConcepts(graph, { kind: 'thread', ref: 't1' }, p)
    expect(calls).toEqual([])
    expect(c.changedPages).toBeUndefined()
    expect(c.prs).toEqual([])
  })

  it('feeds the goal state: concept progress counts the target pages that changed', async () => {
    const { port: p } = port({ 1: ['auth'] })
    const graph = { nodes: [pr(1, 'merged', ['goal'])], edges: [], workstreams: [stream('goal')] }
    const c = await collectGoalConcepts(graph, anchor, p)
    const state = computeGoalState({
      goal: {
        id: 'goal://g',
        anchor,
        intentionSource: { kind: 'stream', ref: 'goal' },
        targetConcepts: ['auth', 'billing']
      },
      graph,
      decisions: [],
      children: [],
      changedConceptPages: c.changedPages
    })
    expect(state.conceptProgress).toEqual({ changed: 1, total: 2 })
  })
})
