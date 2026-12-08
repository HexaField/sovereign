// Milestone resolution — pure. A node of a membrane with milestones takes the first of these that applies
// (`MilestoneSource`): its own tag; the tag of its stream, nearest first up the parent chain to the goal.
// Neither: the node is untagged (no entry), and the canvas puts it in "Not scheduled".

import type { ForgeMilestone, ResolvedMilestone, WorkNode } from './forge.js'

export interface MilestoneInput {
  /** The membrane's milestones in time order. None: nothing resolves. */
  milestones: ForgeMilestone[]
  nodes: Array<Pick<WorkNode, 'id' | 'workstreams'>>
  streams: Array<{ id: string; parentId?: string }>
  /** Tags by node or stream id: a milestone id (the user's, else rethink's). */
  tags: Record<string, string>
}

/** The milestone of every tagged node, by node id. An untagged node has no entry. */
export function resolveMilestones(input: MilestoneInput): Map<string, ResolvedMilestone> {
  const { milestones, nodes, streams, tags } = input
  const out = new Map<string, ResolvedMilestone>()
  if (!milestones.length) return out

  const known = new Set(milestones.map((m) => m.id))
  const parentOf = new Map(streams.map((s) => [s.id, s.parentId]))
  const tagOf = (id: string): string | undefined => (known.has(tags[id]) ? tags[id] : undefined)

  for (const n of nodes) {
    const own = tagOf(n.id)
    if (own) {
      out.set(n.id, { id: own, source: 'own' })
      continue
    }
    for (const s of n.workstreams) {
      const seen = new Set<string>()
      for (let id: string | undefined = s; id && !seen.has(id); id = parentOf.get(id)) {
        seen.add(id)
        const t = tagOf(id)
        if (t) {
          out.set(n.id, { id: t, source: 'stream', from: id })
          break
        }
      }
      if (out.has(n.id)) break
    }
  }
  return out
}
