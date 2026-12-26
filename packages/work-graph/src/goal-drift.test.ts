import type { WorkNode } from '@sovereign/core'
import { describe, expect, it } from 'vitest'
import { MEASURED_PAIRS } from './goal-embedding-pairs.fixture.js'
import {
  cosineSimilarity,
  DRIFT_OUTSIDE_SHARE,
  DRIFT_SIMILARITY_MIN,
  driftCandidates,
  type EmbeddingPort
} from './goal-drift.js'

const node = (n: number, title = `PR ${n}`): WorkNode => ({
  id: `github:github.com/acme-labs/widget#${n}`,
  kind: 'change',
  forge: 'github',
  state: 'merged',
  title,
  zone: 'past',
  assignees: [],
  reviewers: [],
  labels: [],
  workstreams: ['goal'],
  repo: 'acme-labs/widget',
  number: n,
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-10-01T00:00:00Z'
})

/** Two fixed vectors for the intention and for each PR title. */
function embeddings(table: Record<string, number[]>): EmbeddingPort & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async embed(text) {
      calls.push(text)
      const v = table[text]
      if (!v) throw new Error(`no vector for ${text}`)
      return v
    }
  }
}

describe('cosineSimilarity', () => {
  it('is 1 for the same direction, 0 for orthogonal, -1 for opposite', () => {
    expect(cosineSimilarity([1, 2], [2, 4])).toBeCloseTo(1)
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0)
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1)
  })
  it('is 0 for a zero vector or a length mismatch', () => {
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0)
    expect(cosineSimilarity([1], [1, 1])).toBe(0)
  })
})

describe('concept signal', () => {
  const target = ['auth', 'auth/login']

  it('flags a PR whose shifted pages lie mostly outside the target set, with those pages as evidence', async () => {
    const out = await driftCandidates({ prs: [{ node: node(1), pages: ['billing', 'billing/tax', 'auth'] }], target })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      ref: node(1).id,
      signal: 'concepts',
      outside: ['billing', 'billing/tax']
    })
    expect(out[0]!.share).toBeCloseTo(2 / 3)
  })

  it('does not flag a PR whose pages are inside the target set', async () => {
    expect(await driftCandidates({ prs: [{ node: node(1), pages: ['auth', 'auth/login'] }], target })).toEqual([])
  })

  // Why DRIFT_OUTSIDE_SHARE is 0.5, "more than half". A PR that shifts one page inside and one outside the set is
  // half on target: that is not "mostly outside", so no candidate. Two of three outside is a majority: a candidate.
  // A threshold of "half or more" would flag the split PR, and a card would show drift for work that is half on target.
  it('uses a strict majority: half outside is no candidate, more than half is', async () => {
    expect(DRIFT_OUTSIDE_SHARE).toBe(0.5)
    const half = await driftCandidates({ prs: [{ node: node(1), pages: ['auth', 'billing'] }], target })
    expect(half).toEqual([])
    const third = await driftCandidates({ prs: [{ node: node(2), pages: ['auth', 'auth/login', 'billing'] }], target })
    expect(third).toEqual([])
    const majority = await driftCandidates({ prs: [{ node: node(3), pages: ['auth', 'billing', 'tax'] }], target })
    expect(majority).toHaveLength(1)
  })

  it('does not use embeddings for a PR with known concepts, and none for a PR that shifts no page', async () => {
    const e = embeddings({})
    const out = await driftCandidates({
      prs: [{ node: node(1), pages: [] }],
      target,
      intention: 'Ship login',
      embeddings: e
    })
    expect(out).toEqual([])
    expect(e.calls).toEqual([])
  })
})

describe('embedding fallback', () => {
  // The vectors are made by hand, so this test pins the rule, not the value of the threshold on real text.
  // The threshold on real text is pinned by 'DRIFT_SIMILARITY_MIN on measured nomic-embed-text pairs' below.
  const intention = [1, 0]
  const onTopic = [0.9, 0.436] // cosine 0.9
  const offTopic = [0.2, 0.98] // cosine about 0.2
  const table = (extra: Record<string, number[]> = {}) => ({
    'Ship login': intention,
    'Fix login redirect': onTopic,
    'Rework invoice export': offTopic,
    ...extra
  })

  it('splits an on-topic title from an off-topic one at the threshold', async () => {
    expect(cosineSimilarity(intention, onTopic)).toBeGreaterThan(DRIFT_SIMILARITY_MIN)
    expect(cosineSimilarity(intention, offTopic)).toBeLessThan(DRIFT_SIMILARITY_MIN)
    const out = await driftCandidates({
      prs: [
        { node: node(1, 'Fix login redirect') }, // no concept data
        { node: node(2, 'Rework invoice export') }
      ],
      target: ['auth'],
      intention: 'Ship login',
      embeddings: embeddings(table())
    })
    expect(out.map((c) => c.ref)).toEqual([node(2).id])
    expect(out[0]).toMatchObject({ signal: 'embedding', outside: [] })
    expect(out[0]!.similarity).toBeLessThan(DRIFT_SIMILARITY_MIN)
  })

  it('treats a similarity equal to the threshold as on topic', async () => {
    const at = [DRIFT_SIMILARITY_MIN, Math.sqrt(1 - DRIFT_SIMILARITY_MIN ** 2)]
    const out = await driftCandidates({
      prs: [{ node: node(1, 'Edge') }],
      target: [],
      intention: 'Ship login',
      embeddings: embeddings(table({ Edge: at }))
    })
    expect(out).toEqual([])
  })

  it('uses embeddings for every PR when the goal has no target set', async () => {
    const out = await driftCandidates({
      prs: [{ node: node(1, 'Rework invoice export'), pages: ['billing'] }],
      target: [],
      intention: 'Ship login',
      embeddings: embeddings(table())
    })
    expect(out).toHaveLength(1)
    expect(out[0]!.signal).toBe('embedding')
  })

  it('finds no candidate without an embedding port, without an intention, or when the port fails', async () => {
    const prs = [{ node: node(1, 'Rework invoice export') }]
    expect(await driftCandidates({ prs, target: [], intention: 'Ship login' })).toEqual([])
    expect(await driftCandidates({ prs, target: [], embeddings: embeddings(table()) })).toEqual([])
    expect(await driftCandidates({ prs, target: [], intention: 'Unknown', embeddings: embeddings(table()) })).toEqual(
      []
    )
  })

  it('leaves the decision-model verdict unset: the script does not classify', async () => {
    const out = await driftCandidates({ prs: [{ node: node(1), pages: ['x', 'y'] }], target: ['auth'] })
    expect(out[0]).not.toHaveProperty('classification')
  })
})

describe('DRIFT_SIMILARITY_MIN on measured nomic-embed-text pairs', () => {
  const on = MEASURED_PAIRS.filter((p) => p.onTopic)
  const off = MEASURED_PAIRS.filter((p) => !p.onTopic)
  const flagged = (p: { similarity: number }) => p.similarity < DRIFT_SIMILARITY_MIN

  it('has real measurements of both kinds', () => {
    expect(on.length).toBeGreaterThanOrEqual(8)
    expect(off.length).toBeGreaterThanOrEqual(8)
  })

  it('flags most off-topic titles', () => {
    expect(off.filter(flagged).length / off.length).toBeGreaterThanOrEqual(0.8)
  })

  it('flags at most one on-topic title in ten', () => {
    expect(on.filter(flagged).length / on.length).toBeLessThanOrEqual(0.1)
  })

  it('sits inside the measured band, between the on-topic floor and the off-topic ceiling', () => {
    const onFloor = Math.min(...on.map((p) => p.similarity))
    const offCeiling = Math.max(...off.map((p) => p.similarity))
    expect(DRIFT_SIMILARITY_MIN).toBeGreaterThanOrEqual(onFloor)
    expect(DRIFT_SIMILARITY_MIN).toBeLessThanOrEqual(offCeiling)
  })
})
