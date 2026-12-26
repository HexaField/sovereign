// Drift candidates found by a script (plan goal-state-feed.md §4.3). No model runs here.
//
// A candidate is a merged PR that may sit away from the goal. Two signals, in this order:
//  1. Concept impact. The PR's shifted pages lie mostly outside the goal's target set. The evidence is those pages.
//  2. Embeddings, the fallback, for a PR with no concept data or a goal with no target set. The cosine similarity of
//     the PR's title and the goal's intention is below `DRIFT_SIMILARITY_MIN`.
// A decision model (Clef-Flash: `on | off | unsure`) will judge each candidate in a later step. This file only
// leaves the seam: `DriftCandidate.classification`, which stays unset until that step sets it.

import type { WorkNode } from '@sovereign/core'
import type { PrConcepts } from './goal-concepts.js'

/**
 * "Mostly outside": strictly more than this share of a PR's shifted pages lie outside the target set. Half is not
 * mostly: a PR with one page in and one page out is half on target, and flagging it would show drift for work
 * that is half the goal's. A strict majority is the smallest share that is "mostly".
 */
export const DRIFT_OUTSIDE_SHARE = 0.5

/**
 * The embedding fallback: a PR title with a cosine similarity to the intention below this value is a candidate.
 * Measured on 19 (intention, title) pairs with nomic-embed-text (`embedText`, `search_query:` on both sides;
 * `goal-embedding-pairs.fixture.ts`): on-topic titles scored 0.517 to 0.924, off-topic 0.406 to 0.525. The classes
 * overlap a little. At 0.52 the fallback flags 8 of 9 off-topic titles and 1 of 10 on-topic titles. A flagged title
 * is only a candidate: a later step judges it. Measure again when the embedding model changes.
 */
export const DRIFT_SIMILARITY_MIN = 0.52

/** The answer of the later decision-model step for one candidate. `on` clears it; the rest goes to the model. */
export type DriftClassification = 'on' | 'off' | 'unsure'

export interface DriftCandidate {
  /** The PR's node id. The model may cite it. */
  ref: string
  title: string
  signal: 'concepts' | 'embedding'
  /** Concept signal: the shifted pages outside the target set. They are the evidence. Empty for the embedding signal. */
  outside: string[]
  /** Concept signal: the share of shifted pages that lie outside the target set, 0 to 1. */
  share?: number
  /** Embedding signal: the cosine similarity of the PR title and the intention. */
  similarity?: number
  /** Set only by the decision-model step. The script never sets it. */
  classification?: DriftClassification
}

/** Embeds one text. The real one is `embedText(text, 'search_query')` from `@sovereign/embeddings`: `.embedding`. */
export interface EmbeddingPort {
  embed(text: string): Promise<number[]>
}

/** Cosine similarity, -1 to 1. A zero vector or two vectors of different length give 0. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!
    na += a[i]! * a[i]!
    nb += b[i]! * b[i]!
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb)
}

export interface DriftInput {
  /** The merged PRs under the goal, from `collectGoalConcepts`. */
  prs: ReadonlyArray<PrConcepts>
  /** The goal's target concept pages. */
  target: readonly string[]
  /** The intention text now. Without it the embedding fallback finds nothing. */
  intention?: string
  /** Without it the embedding fallback finds nothing. */
  embeddings?: EmbeddingPort
}

const byRef = (a: DriftCandidate, b: DriftCandidate) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0)

function fromConcepts(node: WorkNode, pages: string[], target: Set<string>): DriftCandidate | undefined {
  if (!pages.length) return undefined
  const outside = pages.filter((p) => !target.has(p))
  const share = outside.length / pages.length
  return share > DRIFT_OUTSIDE_SHARE
    ? { ref: node.id, title: node.title, signal: 'concepts', outside, share }
    : undefined
}

async function fromEmbedding(
  node: WorkNode,
  intention: number[],
  port: EmbeddingPort
): Promise<DriftCandidate | undefined> {
  try {
    const similarity = cosineSimilarity(intention, await port.embed(node.title))
    return similarity < DRIFT_SIMILARITY_MIN
      ? { ref: node.id, title: node.title, signal: 'embedding', outside: [], similarity }
      : undefined
  } catch {
    return undefined // no vector, no verdict
  }
}

/** The drift candidates of one goal, by PR id. A PR that is known to shift no page is no candidate. */
export async function driftCandidates(input: DriftInput): Promise<DriftCandidate[]> {
  const target = new Set(input.target)
  const out: DriftCandidate[] = []
  const needEmbedding: WorkNode[] = []

  for (const { node, pages } of input.prs) {
    if (target.size && pages) {
      const c = fromConcepts(node, pages, target)
      if (c) out.push(c)
    } else needEmbedding.push(node)
  }

  if (needEmbedding.length && input.intention && input.embeddings) {
    let intention: number[] | undefined
    try {
      intention = await input.embeddings.embed(input.intention)
    } catch {
      intention = undefined
    }
    if (intention) {
      const found = await Promise.all(needEmbedding.map((n) => fromEmbedding(n, intention!, input.embeddings!)))
      for (const c of found) if (c) out.push(c)
    }
  }
  return out.sort(byRef)
}
