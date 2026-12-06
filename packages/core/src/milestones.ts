// Milestone resolution — pure. Every node of a membrane with milestones has one milestone, from the first
// of these that applies (`MilestoneSource`): its own tag; the tag of its stream, nearest first up the parent
// chain to the goal; the earliest milestone of the open items that need it; the latest milestone of the items
// it needs (these two repeated until nothing changes); else the last milestone.

import { leafState, type ForgeMilestone, type ResolvedMilestone, type WorkNode } from './forge.js'

export interface MilestoneInput {
  /** The membrane's milestones in time order. None: nothing resolves. */
  milestones: ForgeMilestone[]
  nodes: Array<Pick<WorkNode, 'id' | 'kind' | 'state' | 'workstreams'> & Partial<Pick<WorkNode, 'closedReason'>>>
  streams: Array<{ id: string; parentId?: string }>
  /** Tags by node or stream id: a milestone id (the user's, else rethink's). */
  tags: Record<string, string>
  /** `from` needs `to`: the membrane's `depends-on` edges and a change's `base` edge (another change or the base branch). */
  edges: Array<{ from: string; to: string }>
}

/** The milestone of every node, by node id. */
export function resolveMilestones(input: MilestoneInput): Map<string, ResolvedMilestone> {
  const { milestones, nodes, streams, tags, edges } = input
  const out = new Map<string, ResolvedMilestone>()
  if (!milestones.length) return out

  const index = new Map(milestones.map((m, i) => [m.id, i]))
  const parentOf = new Map(streams.map((s) => [s.id, s.parentId]))
  const tagged = (id: string): number | undefined => {
    const t = tags[id]
    return t === undefined ? undefined : index.get(t)
  }
  const at = new Map<string, number>()
  const set = (id: string, i: number, r: Omit<ResolvedMilestone, 'id'>) => {
    at.set(id, i)
    out.set(id, { id: milestones[i].id, ...r })
  }

  for (const n of nodes) {
    const own = tagged(n.id)
    if (own !== undefined) {
      set(n.id, own, { source: 'own' })
      continue
    }
    for (const s of n.workstreams) {
      const seen = new Set<string>()
      for (let id: string | undefined = s; id && !seen.has(id); id = parentOf.get(id)) {
        seen.add(id)
        const t = tagged(id)
        if (t !== undefined) {
          set(n.id, t, { source: 'stream', from: id })
          break
        }
      }
      if (at.has(n.id)) break
    }
  }
  const fixed = new Set(at.keys())

  const open = new Set(nodes.filter((n) => leafState(n) === 'open').map((n) => n.id))
  const needers = new Map<string, string[]>() // id → the open items that need it
  const needed = new Map<string, string[]>() // id → the items it needs
  for (const e of edges) {
    if (e.from === e.to) continue
    if (open.has(e.from)) needers.set(e.to, [...(needers.get(e.to) ?? []), e.from])
    needed.set(e.from, [...(needed.get(e.from) ?? []), e.to])
  }
  const pick = (ids: string[] | undefined, better: (a: number, b: number) => boolean) => {
    let best: { id: string; i: number } | undefined
    for (const id of ids ?? []) {
      const i = at.get(id)
      if (i !== undefined && (!best || better(i, best.i))) best = { id, i }
    }
    return best
  }

  // Each pass re-reads the neighbours' milestones; one that never changes ends it. The bound stops a cycle that keeps flipping.
  for (let pass = 0; pass <= nodes.length; pass++) {
    let changed = false
    for (const n of nodes) {
      if (fixed.has(n.id)) continue
      const by = pick(needers.get(n.id), (a, b) => a < b)
      const follows = by ? undefined : pick(needed.get(n.id), (a, b) => a > b)
      const via = by ?? follows
      if (!via) continue
      const source = by ? 'needed-by' : 'needs'
      const now = out.get(n.id)
      if (now && at.get(n.id) === via.i && now.from === via.id && now.source === source) continue
      set(n.id, via.i, { source, from: via.id })
      changed = true
    }
    if (!changed) break
  }

  for (const n of nodes) {
    if (!at.has(n.id)) set(n.id, milestones.length - 1, { source: 'default' })
  }

  // A node with a tag that an item of an earlier milestone needs keeps the tag, and says so.
  for (const n of nodes) {
    if (!fixed.has(n.id)) continue
    const sooner = pick(needers.get(n.id), (a, b) => a < b)
    if (sooner && sooner.i < at.get(n.id)!) out.get(n.id)!.neededSooner = milestones[sooner.i].id
  }
  return out
}
