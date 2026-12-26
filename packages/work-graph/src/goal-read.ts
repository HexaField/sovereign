// The card read — one function builds a membrane's goal cards, for the goal-state job and for the routes.
//
// The job decides what to assess from the Behind marker. The routes show that marker. If each built its own facts,
// the two could disagree. So both call `readGoalCards`: the facts, each goal's live intention text, each goal's concept
// pages, the views from them, and the marker (`goalMarkers`).
//
// Cost of one read: `facts` once, one `goals.list` before the concepts and one after for each goal that has concept
// data, one `intention.read` per goal, and one `concepts.changedPages` per merged PR under each goal. The concept port
// caches (structure of a merge commit on disk, page list of a PR in memory), so a repeat read costs no new analysis.
// The read writes nothing and calls no model.

import type { GoalView } from '@sovereign/core'
import { collectGoalConcepts, type ConceptImpactPort, type GoalConcepts } from './goal-concepts.js'
import type { Intention, IntentionReader } from './goal-source.js'
import type { GoalService } from './goal-service.js'
import { goalMarkers, type GoalReadFacts } from './goal-state.js'

export interface GoalReadDeps {
  goals: Pick<GoalService, 'list'>
  /** The membrane's goal tree and open decisions. It must hold every leaf of every goal. */
  facts(membrane: string): Promise<GoalReadFacts>
  intention: IntentionReader
  /** Without it a goal has no concept data. */
  concepts?: ConceptImpactPort
  log?: (msg: string) => void
}

/** One goal as the read found it. */
export interface GoalCardRead {
  /** The view with no concept data: the roll-up of children and the fact sheet start from it. */
  base: GoalView
  /** The view with this goal's concept pages in its facts. Its `basisHash` is the one the assessment must match. */
  view: GoalView
  /** The facts of this goal: the membrane's facts, every intention text, and this goal's changed concept pages. */
  facts: GoalReadFacts
  concepts: GoalConcepts
  /** The source's text now. Absent when the source holds none, or when `unread`. */
  intention?: Intention
  /** The intention source threw. The card has no intention, and the job skips the goal. */
  unread: boolean
  /** The assessment was made from other facts than the current ones, or there is none. */
  behind: boolean
}

export interface GoalMembraneRead {
  /** The membrane's facts with every intention text. */
  facts: GoalReadFacts
  /** Every goal's base view. */
  views: GoalView[]
  cards: GoalCardRead[]
}

/** What the routes and the tool send: the view, its intention and the Behind marker. */
export type GoalCard = GoalView & { intention?: Intention; behind: boolean }

export const goalCardOf = (c: GoalCardRead): GoalCard => ({
  ...c.view,
  ...(c.intention ? { intention: c.intention } : {}),
  behind: c.behind
})

export async function readGoalCards(deps: GoalReadDeps, membrane: string): Promise<GoalMembraneRead> {
  const log = deps.log ?? ((m: string) => console.log(`[goals] ${m}`))
  const read = await deps.facts(membrane)
  // Each goal's intention, read live. Its text goes into the facts: an edit to it moves the goal's basis hash.
  const intentions = new Map<string, Intention>()
  const intentionTexts = new Map<string, string>()
  const unread = new Set<string>()
  await Promise.all(
    (await deps.goals.list(membrane, read)).map(async (v) => {
      try {
        const found = await deps.intention.read(v.intentionSource)
        if (found?.text) {
          intentions.set(v.id, found)
          intentionTexts.set(v.id, found.text)
        }
      } catch (err) {
        unread.add(v.id)
        log(`${membrane}: intention of ${v.id}: ${(err as Error).message}`)
      }
    })
  )
  const facts: GoalReadFacts = { ...read, intentionTexts }
  const views = await deps.goals.list(membrane, { ...facts, changedConceptPages: undefined })

  const cards: GoalCardRead[] = []
  for (const base of views) {
    if (unread.has(base.id)) {
      cards.push({
        base,
        view: base,
        facts,
        concepts: { prs: [] },
        unread: true,
        behind: goalMarkers({ assessment: base.assessment, currentHash: base.basisHash }).behind
      })
      continue
    }
    // Script: this goal's concept facts, and its basis hash from them.
    const concepts = deps.concepts ? await collectGoalConcepts(facts.graph, base.anchor, deps.concepts) : { prs: [] }
    const goalFacts: GoalReadFacts = { ...facts, changedConceptPages: concepts.changedPages }
    const view = concepts.changedPages
      ? ((await deps.goals.list(membrane, goalFacts)).find((v) => v.id === base.id) ?? base)
      : base
    cards.push({
      base,
      view,
      facts: goalFacts,
      concepts,
      intention: intentions.get(base.id),
      unread: false,
      behind: goalMarkers({ assessment: view.assessment, currentHash: view.basisHash }).behind
    })
  }
  return { facts, views, cards }
}
