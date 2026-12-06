// The node card's Plan section — pure. Where a node's milestone comes from, in words; what it depends on and
// what needs it; and which nodes it may newly depend on (those that would not close a loop).

import type { ResolvedMilestone, WorkEdge, WorkNode, WorkStream } from '@sovereign/core'
import { leafState } from '@sovereign/core/forge'
import { shortRef } from './card-model.js'

/** Where a node's milestone comes from, in words: "own tag", or "from Auth" (the stream whose tag it takes). */
export const milestoneSource = (m: ResolvedMilestone, streams: Pick<WorkStream, 'id' | 'name'>[]): string =>
  m.source === 'own' ? 'own tag' : `from ${streams.find((s) => s.id === m.from)?.name ?? 'its stream'}`

export interface DependencyItem {
  /** The node at the other end; undefined when it is not loaded (a stream, or outside the window). */
  node?: WorkNode
  /** Its id, loaded or not. */
  id: string
  edge: WorkEdge
  /** The user added it, so the card can remove it. */
  removable: boolean
}

const item = (edge: WorkEdge, id: string, byId: Map<string, WorkNode>): DependencyItem => ({
  node: byId.get(id),
  id,
  edge,
  removable: edge.source === 'user'
})

/** What the node depends on: its prerequisites. */
export const dependsOn = (id: string, edges: WorkEdge[], byId: Map<string, WorkNode>): DependencyItem[] =>
  edges.filter((e) => e.kind === 'depends-on' && e.from === id).map((e) => item(e, e.to, byId))

/** What needs the node. */
export const neededBy = (id: string, edges: WorkEdge[], byId: Map<string, WorkNode>): DependencyItem[] =>
  edges.filter((e) => e.kind === 'depends-on' && e.to === id).map((e) => item(e, e.from, byId))

/** Every id the node depends on, directly or through others. */
function prerequisites(from: string, edges: WorkEdge[]): Set<string> {
  const next = new Map<string, string[]>()
  for (const e of edges) if (e.kind === 'depends-on') next.set(e.from, [...(next.get(e.from) ?? []), e.to])
  const seen = new Set<string>()
  const todo = [from]
  while (todo.length) {
    for (const t of next.get(todo.pop()!) ?? []) {
      if (seen.has(t)) continue
      seen.add(t)
      todo.push(t)
    }
  }
  return seen
}

/** Whether `id` may newly depend on `target`: it does not already, and `target` does not (at any distance) depend on `id`. */
export const canDepend = (id: string, target: string, edges: WorkEdge[]): boolean =>
  id !== target &&
  !edges.some((e) => e.kind === 'depends-on' && e.from === id && e.to === target) &&
  !prerequisites(target, edges).has(id)

/**
 * The nodes the add box offers for `id`: work that would not close a loop, matching `query` (words of the
 * title, label or ref), at most `limit`. Newest update first.
 */
export function dependencyCandidates(
  id: string,
  query: string,
  nodes: WorkNode[],
  edges: WorkEdge[],
  limit = 8
): WorkNode[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  return nodes
    .filter((n) => leafState(n) === 'open' || leafState(n) === 'done')
    .filter((n) => canDepend(id, n.id, edges))
    .filter((n) => {
      const hay = `${n.label ?? ''} ${n.title} ${shortRef(n)}`.toLowerCase()
      return words.every((w) => hay.includes(w))
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit)
}
