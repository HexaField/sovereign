// Changed concept pages of a goal (plan goal-state-feed.md §4.2, §4.3).
//
// `GoalReadFacts.changedConceptPages` is the set of concept pages that the merged PRs under the goal's stream shifted.
// The source is GraphCoder's concept impact (`ChangeStructure.concepts`). The work graph never imports GraphCoder:
// it asks a small port, and the server wires the real one later. A PR whose concepts are not known adds nothing
// to the set, and it stays in the result so that the drift step can use the embedding fallback for it.

import type { ForgeGraph, GoalAnchor, WorkNode } from '@sovereign/core'
import { subtrees } from './tree.js'

export interface ConceptImpactPort {
  /**
   * The concept pages that the merged PR shifted (a page added, changed or removed: `ConceptTouch.page` is set in
   * `ChangeStructure.concepts`), as the page paths a goal's `targetConcepts` use. `undefined`: no concept data for
   * this PR (no checkout, no concept tree, no cached structure). `[]`: known, and no page shifted.
   */
  changedPages(pr: { repo: string; number: number }): Promise<string[] | undefined>
}

/** One merged PR under the goal, with the pages it shifted. `pages` is undefined when its concepts are not known. */
export interface PrConcepts {
  node: WorkNode
  pages?: string[]
}

export interface GoalConcepts {
  /**
   * Union of the pages that every PR with concept data shifted. Absent when no PR has concept data: the goal then has
   * no concept progress (`GoalReadFacts.changedConceptPages`).
   */
  changedPages?: ReadonlySet<string>
  /** The merged PRs under the goal, oldest id first. */
  prs: PrConcepts[]
}

/**
 * Asks the port once for each merged PR (a `change` node) in the goal's stream or any sub-stream. A thread anchor
 * has no stream, so it has no PRs. A port that throws counts as "no data" for that PR: a read never fails because
 * a checkout is missing.
 */
export async function collectGoalConcepts(
  graph: Pick<ForgeGraph, 'nodes' | 'workstreams'>,
  anchor: GoalAnchor,
  port: ConceptImpactPort
): Promise<GoalConcepts> {
  const tree = anchor.kind === 'stream' ? subtrees(graph.workstreams).get(anchor.ref) : undefined
  if (!tree) return { prs: [] }

  const merged = graph.nodes
    .filter(
      (n) =>
        n.kind === 'change' &&
        n.state === 'merged' &&
        n.repo !== undefined &&
        n.number !== undefined &&
        n.workstreams.some((w) => tree.has(w))
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const prs: PrConcepts[] = await Promise.all(
    merged.map(async (node) => {
      try {
        const pages = await port.changedPages({ repo: node.repo!, number: node.number! })
        return pages ? { node, pages: [...new Set(pages)].sort() } : { node }
      } catch {
        return { node }
      }
    })
  )

  const known = prs.filter((p) => p.pages)
  return known.length ? { changedPages: new Set(known.flatMap((p) => p.pages!)), prs } : { prs }
}
