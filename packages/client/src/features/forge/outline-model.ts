// The Outline view — pure. Goals axis: the state of affairs, as goals, streams and items in tree order. Concepts
// axis: work by concept, as the mental-model pages in index order with their items. Each line reads
// `label …… State (#1705, we#472)`; done items fold under their parent as "Done (n)" until opened; open items
// stand in priority order. `outlineText` writes the same tree as plain text for a post or a roadmap note.

import type { CanvasPosition, ForgeMilestone, WorkEdge, WorkNode, WorkStream } from '@sovereign/core'
import { leafState } from '@sovereign/core/forge'
import {
  CONCEPT_NONE,
  CONCEPT_NONE_LABEL,
  CONCEPT_UNPLACED,
  CONCEPT_UNPLACED_LABEL,
  nodeConceptKey,
  type Axis,
  type ConceptPageLine
} from './concept-model.js'
import { orderEpics } from './epics-model.js'
import { nodeState, stateText, streamState, type StreamState } from './state-words.js'

export interface OutlineLine {
  kind: 'group' | 'item' | 'fold'
  /** A group's or fold's key (the stream or page); an item's node id. */
  key: string
  /** The tree's branch drawing in front of the name ("│   ├── "). */
  pre: string
  name: string
  /** What stands right of the dotted leaders: "In review (#1705)", "In progress 3/7". Empty for a fold. */
  right: string
  /** An item's state word; a group's rolled-up word. */
  state?: string
  /** An item: 1-based place among the open items in priority order. */
  rank?: number
  /** An item's milestone name. */
  milestone?: string
  /** A fold: whether it is open (its items follow). */
  open?: boolean
  /** A group of the Goals axis: its stream id. */
  streamId?: string
}

export interface OutlineInput {
  axis: Axis
  /** Every loaded node: a group's state rolls up over these. */
  nodes: WorkNode[]
  /** The ids the filters and focus show. */
  shown: Set<string>
  edges: WorkEdge[]
  /** The streams in play (the canvas's tree). */
  streams: WorkStream[]
  /** Concepts axis: the pages, depth first. */
  pages: ConceptPageLine[]
  milestones?: ForgeMilestone[]
  positions?: CanvasPosition[]
  /** Nodes an open decision names. */
  decisionOpen?: Set<string>
  /** Folds the user opened: stream ids and page keys. */
  openFolds: Set<string>
}

/**
 * The nodes in priority order, sooner first: by the region their stored position sits in (milestones in config
 * order), then x, then y. A node with no stored position follows, newest update first. The canvas owns the real
 * order; this is the one function to replace when it exposes it.
 */
export function priorityOrder(
  nodes: WorkNode[],
  positions: CanvasPosition[] = [],
  milestones: ForgeMilestone[] = []
): WorkNode[] {
  const at = new Map(positions.map((p) => [p.id, p]))
  const region = (id: string): number =>
    Math.max(
      0,
      milestones.findIndex((m) => m.id === id)
    )
  const byTime = (a: WorkNode, b: WorkNode): number =>
    b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
  const placed = nodes.filter((n) => at.has(n.id))
  const rest = nodes.filter((n) => !at.has(n.id)).sort(byTime)
  placed.sort((a, b) => {
    const pa = at.get(a.id)!
    const pb = at.get(b.id)!
    return region(pa.region) - region(pb.region) || pa.x - pb.x || pa.y - pb.y || byTime(a, b)
  })
  return [...placed, ...rest]
}

/** "#1705" in the home repo (the one most items live in), "we#472" in another; a task shows its linked PRs'. */
export function refsOf(n: WorkNode, edges: WorkEdge[], byId: Map<string, WorkNode>, home: string | undefined): string {
  const one = (x: WorkNode): string =>
    x.number !== undefined && x.repo ? `${x.repo === home ? '' : (x.repo.split('/').pop() ?? '')}#${x.number}` : ''
  const own = one(n)
  if (own) return own
  return edges
    .filter((e) => e.kind === 'plans' && (e.from === n.id || e.to === n.id))
    .map((e) => byId.get(e.from === n.id ? e.to : e.from))
    .filter((x): x is WorkNode => !!x)
    .map(one)
    .filter(Boolean)
    .join(', ')
}

const homeRepo = (nodes: WorkNode[]): string | undefined => {
  const count = new Map<string, number>()
  for (const n of nodes) if (n.repo) count.set(n.repo, (count.get(n.repo) ?? 0) + 1)
  return [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0]
}

interface Branch {
  line: Omit<OutlineLine, 'pre'>
  kids: Branch[]
}

/** Draw the branches: roots bare, children with ├── and └──, deeper lines carrying │ under an open branch. */
function flatten(branches: Branch[], prefix: string, root: boolean, out: OutlineLine[]): void {
  branches.forEach((b, i) => {
    const last = i === branches.length - 1
    out.push({ ...b.line, pre: root ? '' : prefix + (last ? '└── ' : '├── ') })
    flatten(b.kids, root ? '' : prefix + (last ? '    ' : '│   '), false, out)
  })
}

/** The outline's lines for the axis. */
export function outlineLines(input: OutlineInput): OutlineLine[] {
  const byId = new Map(input.nodes.map((n) => [n.id, n]))
  const decision = (id: string): boolean => input.decisionOpen?.has(id) ?? false
  const home = homeRepo(input.nodes)
  const msName = new Map((input.milestones ?? []).map((m) => [m.id, m.name]))
  const order = (list: WorkNode[]): WorkNode[] => priorityOrder(list, input.positions, input.milestones)
  /** Leaves the filters show; cancelled ones count for nothing. */
  const items = input.nodes.filter(
    (n) => input.shown.has(n.id) && leafState(n) !== undefined && leafState(n) !== 'cancelled'
  )
  const rank = new Map(order(items.filter((n) => leafState(n) === 'open')).map((n, i) => [n.id, i + 1]))

  const itemBranch = (n: WorkNode): Branch => {
    const s = nodeState(n, decision(n.id))
    const refs = refsOf(n, input.edges, byId, home)
    const ms = n.milestone ? msName.get(n.milestone.id) : undefined
    return {
      line: {
        kind: 'item',
        key: n.id,
        name: n.label || n.title,
        right: `${stateText(s)}${refs ? ` (${refs})` : ''}${ms ? ` · ${ms}` : ''}`,
        state: s.word,
        ...(rank.has(n.id) ? { rank: rank.get(n.id) } : {}),
        ...(ms ? { milestone: ms } : {})
      },
      kids: []
    }
  }
  /** Open items in priority order, then `sub` (child groups), then a fold with the done ones. */
  const leaves = (owned: WorkNode[], foldKey: string, sub: Branch[] = []): Branch[] => {
    const done = owned
      .filter((n) => leafState(n) === 'done')
      .sort((a, b) => (b.closedAt ?? b.updatedAt).localeCompare(a.closedAt ?? a.updatedAt))
    const out = [...order(owned.filter((n) => leafState(n) === 'open')).map(itemBranch), ...sub]
    if (done.length) {
      const open = input.openFolds.has(foldKey)
      out.push({
        line: { kind: 'fold', key: foldKey, name: `Done (${done.length})`, right: '', open },
        kids: open ? done.map(itemBranch) : []
      })
    }
    return out
  }
  const group = (key: string, name: string, rolled: StreamState, kids: Branch[], blocked = 0): Branch => ({
    line: {
      kind: 'group',
      key,
      name,
      right: `${rolled.word} ${rolled.done}/${rolled.total}${blocked ? ` · ${blocked} blocked` : ''}`,
      state: rolled.word
    },
    kids
  })

  const roots: Branch[] = []
  if (input.axis === 'goals') {
    const inPlay = new Set(input.streams.map((s) => s.id))
    const kidsOf = new Map<string, WorkStream[]>()
    const tops: WorkStream[] = []
    for (const { stream: s } of orderEpics(input.streams)) {
      if (s.parentId && s.parentId !== s.id && inPlay.has(s.parentId))
        kidsOf.set(s.parentId, [...(kidsOf.get(s.parentId) ?? []), s])
      else tops.push(s)
    }
    const subtreeNodes = (id: string, seen = new Set<string>()): WorkNode[] => {
      if (seen.has(id)) return []
      seen.add(id)
      return [
        ...input.nodes.filter((n) => n.workstreams[0] === id),
        ...(kidsOf.get(id) ?? []).flatMap((c) => subtreeNodes(c.id, seen))
      ]
    }
    const seen = new Set<string>()
    const build = (s: WorkStream): Branch | null => {
      if (seen.has(s.id)) return null
      seen.add(s.id)
      const children = (kidsOf.get(s.id) ?? []).map(build).filter((b): b is Branch => !!b)
      const owned = items.filter((n) => n.workstreams[0] === s.id)
      if (!owned.length && !children.length) return null
      return group(
        s.id,
        s.name,
        streamState(subtreeNodes(s.id), decision),
        leaves(owned, s.id, children),
        s.progress?.blocked
      )
    }
    for (const t of tops) {
      const b = build(t)
      if (b) roots.push({ ...b, line: { ...b.line, streamId: t.id } })
    }
    const loose = items.filter((n) => !n.workstreams[0] || !inPlay.has(n.workstreams[0]))
    if (loose.length)
      roots.push(group('#loose', 'Not in a tree', streamState(loose, decision), leaves(loose, '#loose')))
  } else {
    const keyed = new Map<string, WorkNode[]>()
    for (const n of items) keyed.set(nodeConceptKey(n), [...(keyed.get(nodeConceptKey(n)) ?? []), n])
    const leafNodes = input.nodes.filter((n) => leafState(n) !== undefined)
    const rolled = (keys: Set<string>): StreamState =>
      streamState(
        leafNodes.filter((n) => keys.has(nodeConceptKey(n))),
        decision
      )
    // Pages come depth first: a page's parent is the nearest earlier page one level up.
    interface PageTree {
      page: ConceptPageLine
      kids: PageTree[]
    }
    const tops: PageTree[] = []
    const stack: PageTree[] = []
    for (const page of input.pages) {
      const t: PageTree = { page, kids: [] }
      while (stack.length && stack[stack.length - 1].page.depth >= page.depth) stack.pop()
      ;(stack.length ? stack[stack.length - 1].kids : tops).push(t)
      stack.push(t)
    }
    const build = ({ page: p, kids }: PageTree): Branch | null => {
      if (![...p.keys].some((k) => keyed.has(k))) return null
      const sub = kids.map(build).filter((b): b is Branch => !!b)
      return group(p.key, p.title, rolled(p.keys), leaves(keyed.get(p.key) ?? [], p.key, sub))
    }
    for (const t of tops) {
      const b = build(t)
      if (b) roots.push(b)
    }
    for (const [key, name] of [
      [CONCEPT_NONE, CONCEPT_NONE_LABEL],
      [CONCEPT_UNPLACED, CONCEPT_UNPLACED_LABEL]
    ] as const) {
      if (keyed.has(key)) roots.push(group(key, name, rolled(new Set([key])), leaves(keyed.get(key)!, key)))
    }
  }
  const out: OutlineLine[] = []
  flatten(roots, '', true, out)
  return out
}

export const outlineTitle = (axis: Axis): string => (axis === 'goals' ? 'State of affairs' : 'Work by concept')

export const itemCount = (lines: OutlineLine[]): number => lines.filter((l) => l.kind === 'item').length

/** The outline as text: box-drawing branches and dotted leaders to `width` columns. */
export function outlineText(title: string, scope: string, lines: OutlineLine[], width = 78): string {
  const out = [`${title} — ${scope}`, '│']
  for (const l of lines) {
    let left = l.pre + l.name
    if (!l.right) {
      out.push(left)
      continue
    }
    const room = width - l.right.length - 2
    // Room for the name, a space either side of the leaders and at least one dot.
    if (left.length > room - 1) left = `${left.slice(0, Math.max(0, room - 2))}…`
    out.push(`${left} ${'.'.repeat(Math.max(1, room - left.length))} ${l.right}`)
  }
  return out.join('\n')
}
