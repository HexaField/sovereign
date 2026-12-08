// The ruler — pure counts over the cards in focus: goals in view, cards drawn before a
// prerequisite, and the priority order inside each region.
// The direction (a prerequisite left of what needs it) is shown, never enforced.

import type { WorkEdge, WorkNode } from '@sovereign/core'
import { isDone, isPrerequisite, type PlacedNode } from './layout.js'
import { isLit, type Scene } from './scene.js'

/** More goals in view than this reads as a scattered focus: the ruler shows the count in red. */
export const MAX_GOALS = 5
/** Slack before a prerequisite counts as right of its needer. */
const SLACK = 4

/**
 * A prerequisite edge drawn the wrong way: the prerequisite (`to`) lies right of the card that needs
 * it (`from`), both unfinished. Read live from the placed cards, so a drag shows it at once.
 */
export function isConflict(e: WorkEdge, nodes: Map<string, PlacedNode>, nodesById: Map<string, WorkNode>): boolean {
  const a = nodesById.get(e.from)
  const b = nodesById.get(e.to)
  const pa = nodes.get(e.from)
  const pb = nodes.get(e.to)
  if (!a || !b || !pa || !pb || !isPrerequisite(e, b) || isDone(a) || isDone(b)) return false
  return pb.x > pa.x + SLACK
}

export interface Ruler {
  /** Goals with a lit card. */
  goals: number
  /** In-focus cards drawn left of an in-focus prerequisite. */
  late: Set<string>
  /** Open in-focus cards: 1-based order inside their region, by x then y. */
  priority: Map<string, number>
  /** Region id → its open cards in focus. */
  inFocus: Map<string, number>
}

export function computeRuler(scene: Scene): Ruler {
  const { layout, nodesById } = scene
  const lit = (id: string): boolean => isLit(scene, id)
  const late = new Set<string>()
  for (const e of layout.edges) if (lit(e.from) && lit(e.to) && isConflict(e, layout.nodes, nodesById)) late.add(e.from)
  const goals = new Set<string>()
  for (const [id, s] of layout.tree.cards) if (lit(id)) goals.add(s.id)
  const byRegion = new Map<string, PlacedNode[]>()
  for (const p of layout.nodes.values()) {
    const n = nodesById.get(p.id)
    if (!n || p.region === undefined || !lit(p.id) || isDone(n)) continue
    const list = byRegion.get(p.region)
    if (list) list.push(p)
    else byRegion.set(p.region, [p])
  }
  const priority = new Map<string, number>()
  const inFocus = new Map<string, number>()
  for (const [region, list] of byRegion) {
    list.sort((a, b) => a.x - b.x || a.y - b.y || (a.id < b.id ? -1 : 1))
    list.forEach((p, i) => priority.set(p.id, i + 1))
    inFocus.set(region, list.length)
  }
  return { goals: goals.size, late, priority, inFocus }
}
