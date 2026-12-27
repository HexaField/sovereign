import type { Decision, GoalView, WorkEdge, WorkNode, WorkStream } from '@sovereign/core'
import { describe, expect, it } from 'vitest'
import { buildFactSheet, factSheetRefs, renderFactSheet } from './goal-fact-sheet.js'
import { computeGoalState } from './goal-state.js'
import type { IntentionReader } from './goal-source.js'

const R = 'acme-labs/widget'
const node = (
  n: number,
  state: WorkNode['state'],
  kind: WorkNode['kind'] = 'change',
  over: Partial<WorkNode> = {}
): WorkNode => ({
  id: `github:github.com/${R}#${n}`,
  kind,
  forge: 'github',
  state,
  title: `Item ${n}`,
  zone: 'present',
  assignees: [],
  reviewers: [],
  labels: [],
  workstreams: ['goal'],
  repo: R,
  number: n,
  createdAt: `2026-10-0${n}T00:00:00Z`,
  updatedAt: '2026-10-01T00:00:00Z',
  ...over
})
const stream: WorkStream = { id: 'goal', name: 'Login', membrane: 'acme', memberCount: 0, status: 'active' }
const decision: Decision = {
  id: 'forge-decision://acme/1',
  membrane: 'acme',
  question: 'Which provider?',
  source: { kind: 'node', ref: 'goal' },
  status: 'open',
  createdAt: '2026-10-01T00:00:00Z'
}
const item = {
  id: 'goal://stream/goal',
  anchor: { kind: 'stream' as const, ref: 'goal' },
  intentionSource: { kind: 'stream' as const, ref: 'goal' },
  targetConcepts: ['auth', 'auth/login']
}

function view(
  over: { assessment?: GoalView['assessment']; changed?: string[]; nodes?: WorkNode[]; edges?: WorkEdge[] } = {}
): GoalView {
  const nodes = over.nodes ?? [node(1, 'merged'), node(2, 'open'), node(3, 'open')]
  const state = computeGoalState({
    goal: item,
    graph: { nodes, edges: over.edges ?? [], workstreams: [stream] },
    decisions: [decision],
    children: [],
    changedConceptPages: over.changed ? new Set(over.changed) : undefined
  })
  return {
    ...item,
    membrane: 'acme',
    title: 'Login',
    stored: false,
    ...state,
    ...(over.assessment ? { assessment: over.assessment } : {})
  }
}

const reader = (text?: string): IntentionReader & { reads: number } => {
  const r = {
    reads: 0,
    async read(source: { kind: 'stream'; ref: string }) {
      r.reads++
      return text ? { text, source, at: '2026-09-01T00:00:00Z' } : undefined
    }
  }
  return r as IntentionReader & { reads: number }
}

const noConcepts = { prs: [] as Array<{ node: WorkNode; pages?: string[] }> }

describe('buildFactSheet', () => {
  it('holds the intention read live, the numbers, the open leaves and the open decisions', async () => {
    const r = reader('Let people sign in.')
    const sheet = await buildFactSheet({ goal: view(), children: [], concepts: noConcepts, intention: r })
    expect(r.reads).toBe(1)
    expect(sheet.intention).toMatchObject({ text: 'Let people sign in.', source: item.intentionSource })
    expect(sheet.progress).toEqual({ status: 'on_track', done: 1, total: 3, blocked: 0 })
    expect(sheet.openLeaves.map((l) => l.title)).toEqual(['Item 2', 'Item 3'])
    expect(sheet.decisions).toEqual([{ ref: decision.id, question: 'Which provider?' }])
  })

  it('marks a blocked leaf', async () => {
    const nodes = [node(1, 'open'), node(2, 'open'), node(3, 'open', 'issue')]
    const edges: WorkEdge[] = [
      { from: nodes[0]!.id, to: nodes[2]!.id, kind: 'depends-on', dashed: false, source: 'sync' }
    ]
    const sheet = await buildFactSheet({
      goal: view({ nodes, edges }),
      children: [],
      concepts: noConcepts,
      intention: reader('x')
    })
    expect(sheet.progress.blocked).toBe(1)
    expect(sheet.openLeaves.find((l) => l.ref === nodes[0]!.id)?.blocked).toBe(true)
  })

  it('has no intention when the source holds none, and the sheet still builds', async () => {
    const sheet = await buildFactSheet({ goal: view(), children: [], concepts: noConcepts, intention: reader() })
    expect(sheet.intention).toBeUndefined()
    expect(renderFactSheet(sheet)).toContain('The source holds no intention text.')
  })

  it('carries the child cards state line and status, and the previous state text', async () => {
    const child: GoalView = {
      ...view(),
      id: 'goal://stream/kid',
      anchor: { kind: 'stream', ref: 'kid' },
      title: 'Kid',
      assessment: assessment('Kid is half done.', 'Half done.')
    }
    const sheet = await buildFactSheet({
      goal: view({ assessment: assessment('Old text.', 'Old line.') }),
      children: [child],
      concepts: noConcepts,
      intention: reader('x')
    })
    expect(sheet.children).toEqual([{ ref: 'kid', title: 'Kid', status: 'on_track', stateLine: 'Half done.' }])
    expect(sheet.previousStateText).toBe('Old text.')
  })

  it('carries the target concepts, the changed pages and the concept progress', async () => {
    const concepts = { changedPages: new Set(['auth', 'billing']), prs: [] }
    const sheet = await buildFactSheet({
      goal: view({ changed: ['auth', 'billing'] }),
      children: [],
      concepts,
      intention: reader('x')
    })
    expect(sheet.targetConcepts).toEqual(['auth', 'auth/login'])
    expect(sheet.changedConceptPages).toEqual(['auth', 'billing'])
    expect(sheet.conceptProgress).toEqual({ changed: 1, total: 2 })
  })

  it('lists the drift candidates, and every ref in the sheet is citable', async () => {
    const pr = node(1, 'merged')
    const concepts = { changedPages: new Set(['x', 'y']), prs: [{ node: pr, pages: ['x', 'y'] }] }
    const sheet = await buildFactSheet({
      goal: view({ changed: ['x', 'y'] }),
      children: [],
      concepts,
      intention: reader('x')
    })
    expect(sheet.driftCandidates).toHaveLength(1)
    const refs = factSheetRefs(sheet)
    expect(refs.has(pr.id)).toBe(true)
    expect(refs.has('x')).toBe(true)
    expect(refs.has(decision.id)).toBe(true)
    expect(refs.has('auth/login')).toBe(true) // a target concept
    expect(refs.has('not-in-sheet')).toBe(false)
  })

  it('cites every script blocker evidence ref', async () => {
    const nodes = [node(1, 'open'), node(2, 'open', 'issue')]
    const edges: WorkEdge[] = [
      { from: nodes[0]!.id, to: nodes[1]!.id, kind: 'depends-on', dashed: false, source: 'sync' }
    ]
    const g = view({ nodes, edges })
    const sheet = await buildFactSheet({ goal: g, children: [], concepts: noConcepts, intention: reader('x') })
    const refs = factSheetRefs(sheet)
    for (const b of g.blockers) for (const e of b.evidence) expect(refs.has(e)).toBe(true)
  })
})

describe('renderFactSheet', () => {
  it('is deterministic and shows each ref beside its text', async () => {
    const a = await buildFactSheet({
      goal: view(),
      children: [],
      concepts: noConcepts,
      intention: reader('Let people sign in.')
    })
    const b = await buildFactSheet({
      goal: view(),
      children: [],
      concepts: noConcepts,
      intention: reader('Let people sign in.')
    })
    const text = renderFactSheet(a)
    expect(renderFactSheet(b)).toBe(text)
    expect(text).toContain('Let people sign in.')
    expect(text).toContain('1 of 3 done')
    expect(text).toContain(`[${decision.id}] Which provider?`)
    expect(text).toContain(`[${node(2, 'open').id}] Item 2`)
  })

  it('names the previous state text so the model edits it', async () => {
    const sheet = await buildFactSheet({
      goal: view({ assessment: assessment('Old text.', 'Old line.') }),
      children: [],
      concepts: noConcepts,
      intention: reader('x')
    })
    expect(renderFactSheet(sheet)).toContain('Old text.')
  })
})

function assessment(stateText: string, stateLine: string): NonNullable<GoalView['assessment']> {
  return {
    id: 'goal-assessment://1',
    goal: 'g',
    membrane: 'acme',
    title: 't',
    status: 'on_track',
    progressDone: 1,
    progressTotal: 2,
    progressBlocked: 0,
    stateLine,
    stateText,
    openQuestions: [],
    blockers: [],
    confidence: 0.9,
    basisHash: 'h',
    assessedAt: '2026-10-01T00:00:00Z'
  }
}
