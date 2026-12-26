// Goal tree roll-up — pure. A work stream is a node of a tree (one parent at
// most); its leaves are the PRs, issues and task-only tasks it owns. A stream's
// progress counts the leaves of its whole subtree: done of total (cancelled
// ones left out), and the open ones blocked behind another open PR (the Kanban
// rule: a PR whose base is another open PR; an issue whose open closing PRs are
// all blocked) or behind an unfinished `depends-on` target. A PR that closes a
// leaf issue of the same subtree rides on that issue instead of counting twice.
// Archived sub-streams leave their parent's count.

import { leafState, type StreamProgress, type WorkEdge, type WorkNode, type WorkStream } from '@sovereign/core'

export { leafState }

const isOpenChange = (n: WorkNode | undefined): n is WorkNode =>
  !!n && n.kind === 'change' && (n.state === 'open' || n.state === 'draft')

/**
 * Open leaves waiting on another open PR, or on an unfinished `depends-on` target:
 * a node that is neither done nor cancelled, or a stream (not archived) with an open
 * leaf in its subtree. A dependency from a stream holds every open leaf of its subtree.
 */
export function blockedLeaves(nodes: WorkNode[], edges: WorkEdge[], streams: WorkStream[]): Set<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const blocked = new Set<string>()
  for (const e of edges) {
    if (e.kind === 'base' && e.from !== e.to && isOpenChange(byId.get(e.from)) && isOpenChange(byId.get(e.to)))
      blocked.add(e.from)
  }
  const needs = edges.filter((e) => e.kind === 'depends-on' && e.from !== e.to)
  if (needs.length) {
    const trees = subtrees(streams)
    const status = new Map(streams.map((s) => [s.id, s.status]))
    const leavesOf = (sid: string) => {
      const tree = trees.get(sid)
      return tree ? nodes.filter((n) => leafState(n) !== undefined && n.workstreams.some((w) => tree.has(w))) : []
    }
    const unfinished = (id: string): boolean => {
      const n = byId.get(id)
      if (n) {
        const s = leafState(n)
        return s ? s === 'open' : !['done', 'cancelled', 'merged', 'closed'].includes(n.state)
      }
      return status.has(id) && status.get(id) !== 'archived' && leavesOf(id).some((l) => leafState(l) === 'open')
    }
    for (const e of needs) {
      if (!unfinished(e.to)) continue
      const from = byId.get(e.from)
      for (const l of from ? [from] : leavesOf(e.from)) if (leafState(l) === 'open') blocked.add(l.id)
    }
  }
  const closers = new Map<string, string[]>() // open issue → its open closing PRs
  for (const e of edges) {
    const to = byId.get(e.to)
    if (e.kind !== 'closes' || !isOpenChange(byId.get(e.from)) || to?.kind !== 'issue' || to.state !== 'open') continue
    closers.set(e.to, [...(closers.get(e.to) ?? []), e.from])
  }
  for (const [issue, prs] of closers) if (prs.every((p) => blocked.has(p))) blocked.add(issue)
  return blocked
}

/** Each stream's subtree: itself and every sub-stream below it that is not archived. */
export function subtrees(streams: WorkStream[]): Map<string, Set<string>> {
  const children = new Map<string, WorkStream[]>()
  for (const s of streams) {
    if (!s.parentId || s.parentId === s.id) continue
    children.set(s.parentId, [...(children.get(s.parentId) ?? []), s])
  }
  const out = new Map<string, Set<string>>()
  for (const s of streams) {
    const seen = new Set([s.id])
    const queue = [s.id]
    while (queue.length) {
      for (const c of children.get(queue.shift()!) ?? []) {
        if (seen.has(c.id) || c.status === 'archived') continue
        seen.add(c.id)
        queue.push(c.id)
      }
    }
    out.set(s.id, seen)
  }
  return out
}

/** A stream's counted leaves, by state. `blocked` is a subset of `open`. */
export interface StreamLeaves {
  done: WorkNode[]
  open: WorkNode[]
  blocked: WorkNode[]
}

/** Every stream's counted leaves over its subtree (cancelled ones and PRs that ride on a leaf issue left out). */
export function streamLeaves(streams: WorkStream[], nodes: WorkNode[], edges: WorkEdge[]): Map<string, StreamLeaves> {
  const leaves = nodes.filter((n) => n.workstreams.length && leafState(n) !== undefined)
  const blocked = blockedLeaves(nodes, edges, streams)
  const closes = new Map<string, string[]>() // change → issues it closes
  for (const e of edges) if (e.kind === 'closes') closes.set(e.from, [...(closes.get(e.from) ?? []), e.to])

  const out = new Map<string, StreamLeaves>()
  for (const [id, tree] of subtrees(streams)) {
    const inTree = leaves.filter((n) => n.workstreams.some((w) => tree.has(w)))
    const ids = new Set(inTree.map((n) => n.id))
    const l: StreamLeaves = { done: [], open: [], blocked: [] }
    for (const n of inTree) {
      if (n.kind === 'change' && closes.get(n.id)?.some((i) => ids.has(i))) continue
      const s = leafState(n)
      if (s === 'cancelled') continue
      if (s === 'done') l.done.push(n)
      else {
        l.open.push(n)
        if (blocked.has(n.id)) l.blocked.push(n)
      }
    }
    out.set(id, l)
  }
  return out
}

/** Every stream's progress over its subtree. */
export function streamProgress(
  streams: WorkStream[],
  nodes: WorkNode[],
  edges: WorkEdge[]
): Map<string, StreamProgress> {
  return new Map(
    [...streamLeaves(streams, nodes, edges)].map(([id, l]) => [
      id,
      { done: l.done.length, total: l.done.length + l.open.length, blocked: l.blocked.length }
    ])
  )
}

/** The streams with their `progress` set. */
export function withProgress(streams: WorkStream[], nodes: WorkNode[], edges: WorkEdge[]): WorkStream[] {
  const p = streamProgress(streams, nodes, edges)
  return streams.map((s) => ({ ...s, progress: p.get(s.id) ?? { done: 0, total: 0, blocked: 0 } }))
}
