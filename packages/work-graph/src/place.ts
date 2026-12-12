// Place records — a node's concept, label, milestone and sprint. Pure. Two sources store one record per id each: the
// user's and rethink's. Per field the user's beats rethink's, so a rethink write never shows over a user choice.

import type { ConceptRef, NodePlaceRecord, WorkNode } from '@sovereign/core'

type Fields = Pick<NodePlaceRecord, 'concept' | 'label' | 'milestone' | 'sprint'>
const FIELDS = ['concept', 'label', 'milestone', 'sprint'] as const

/** The stored fields of each id, by source. */
function bySource(records: NodePlaceRecord[]): Map<string, { user?: NodePlaceRecord; rethink?: NodePlaceRecord }> {
  const out = new Map<string, { user?: NodePlaceRecord; rethink?: NodePlaceRecord }>()
  for (const r of records) out.set(r.nodeId, { ...out.get(r.nodeId), [r.source]: r })
  return out
}

/** The fields the user has set on an id (what rethink must not write over). */
export function userPlaceFields(records: NodePlaceRecord[], id: string): Array<keyof Fields> {
  const user = records.find((r) => r.nodeId === id && r.source === 'user')
  return FIELDS.filter((f) => user?.[f] != null)
}

/** Each id's milestone tag, user over rethink. */
export function milestoneTags(records: NodePlaceRecord[]): Record<string, string> {
  const tags: Record<string, string> = {}
  for (const [id, r] of bySource(records)) {
    const tag = r.user?.milestone ?? r.rethink?.milestone
    if (tag) tags[id] = tag
  }
  return tags
}

/**
 * Set `concept`, `label`, `placeSource` and `sprint` on every node (in place). `placeSource` is `user` when the
 * user set the concept or label that shows, else `rethink`; a node with neither shown has none.
 */
export function applyPlaces(nodes: WorkNode[], records: NodePlaceRecord[]): void {
  const stored = bySource(records)
  for (const n of nodes) {
    const r = stored.get(n.id)
    const concept: ConceptRef | undefined = r?.user?.concept ?? r?.rethink?.concept ?? undefined
    const label = r?.user?.label ?? r?.rethink?.label ?? undefined
    if (concept) n.concept = concept
    else delete n.concept
    if (label) n.label = label
    else delete n.label
    if (concept || label) n.placeSource = r?.user?.concept || r?.user?.label ? 'user' : 'rethink'
    else delete n.placeSource
    const sprint = r?.user?.sprint ?? r?.rethink?.sprint ?? undefined
    if (sprint) n.sprint = sprint
    else delete n.sprint
  }
}
