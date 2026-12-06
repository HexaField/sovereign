// Forge layout — pure: nodes, edges, streams, milestones and stored positions in, world coordinates out.
//
// X has a fixed "now" divider at x = 0:
//   past    (x < 0)  closed/merged items, right edge at their close date (History);
//   regions (x > 0)  one per milestone, in the config's order (one "Open work" region with none).
//                    Every open or planned item sits in the region of its milestone; the region's
//                    goal tree stands at its right edge.
// Inside a region (`milestoneLayout`) an item's column is the longest chain of items that need it:
// column 0, beside the tree, holds what nothing needs, one block per stream in tree order, each up to
// `blockWidth` cards wide, done work first; a prerequisite sits a column left of everything that needs
// it, in the free row nearest the mean row of those items. Goals line up across regions: a goal's
// blocks start on one row in every region.
// The goal tree of a region (`tree:<region>:<stream>` cards) has a column per tree depth, roots
// furthest right; a card sits at the mean height of its items and child cards.
// A card the user dragged keeps its stored place (`CanvasPosition`, region-local x, world y); auto
// placed cards keep clear of it. A stored place in a region other than the node's milestone stays
// where the user put it and is marked `outside` until a re-layout.
// Past items keep their time x; their rows follow their edge neighbours and their stream's cards.
//
// Every sort ends on the id, so the same graph always gives the same layout.

import type {
  CanvasPosition,
  ForgeMilestone,
  StreamProgress,
  WorkEdge,
  WorkNode,
  WorkStream,
  Zone
} from '@sovereign/core'
import { leafState } from '@sovereign/core/forge'
import { stackModel, type StackModel } from './stacks.js'

export const DAY_MS = 86_400_000
export const PX_PER_DAY = 160
export const NODE_W = 200
export const NODE_H = 44
export const ROW_H = 60
export const COL_W = 240
/** Gap between the "now" divider and the first region. */
export const NOW_GAP = 40
/** Past nodes end at least this far left of the divider. */
export const PAST_GAP = 24
/** Space between two regions: a thin strip of the background, so the bands read apart. */
export const REGION_GAP = 24
/** Space inside a region's edges. */
export const REGION_PAD = 24
/** Space between a region's items and its goal tree. */
export const TREE_GAP = 56
/** A region is at least this wide: three cards, so its header (name, counts) has room. */
export const MIN_REGION_W = 2 * COL_W + NODE_W
/** Minimum horizontal space between two past units sharing a row. */
export const UNIT_GAP = 16
/** Minimum vertical space between two cards of one tree column. */
export const CARD_GAP = 16
/** Passes that pull past units towards their connections. */
export const LAYOUT_PASSES = 4
/** The one region of a membrane without milestones. */
export const OPEN_REGION = 'open'

export interface PlacedNode {
  id: string
  x: number
  y: number
  w: number
  h: number
  /** What the node belongs to: `stream:<id>` (its owning stream on the canvas), `repo:<owner/name>` or `other`. */
  group: string
  /** Row on the shared grid. */
  row: number
  zone: Zone
  /** The region it is drawn in (not set for the past). */
  region?: string
  /** An item: the tree card of its stream in its milestone's region. */
  card?: string
  /** Placed by the user (a stored position). */
  stored?: true
  /** Stored in a region other than its milestone's. */
  outside?: true
  /** In the group of an epic it is only related to (not owned by): drawn with a related cue. */
  related?: true
  /** A goal-tree card: the id of the work stream it stands for (`depth` is then its tree depth, 0 = a root). */
  stream?: string
  depth?: number
}

/** A goal-tree connector: child card → parent card. */
export interface TreeLink {
  from: string
  to: string
}

/** An item → the card of the stream it belongs to (`related`: only related, with "Owned + related"). */
export interface MemberLink {
  from: string
  to: string
  related?: true
}

/** A branch drawn as a horizontal line from its fork point to its change. */
export interface BranchLine {
  nodeId: string
  y: number
  x0: number
  x1: number
  /** The fork lies before the loaded window: drawn with an "older" marker. */
  clipped: boolean
}

/** A milestone's band right of now. */
export interface Region {
  id: string
  name: string
  note?: string
  x0: number
  x1: number
  /** Its open items and its done work (the past included). */
  open: number
  done: number
}

export interface Layout {
  nodes: Map<string, PlacedNode>
  branches: BranchLine[]
  /** Edges with both ends placed, endpoints resolved through `alias`, deduped and sorted. */
  edges: WorkEdge[]
  /** Branch nodes drawn as their change: branch id → change id. */
  alias: Map<string, string>
  regions: Region[]
  bounds: { minX: number; maxX: number; minY: number; maxY: number }
  now: number
  /**
   * The goal trees: card id → the stream it stands for, child → parent connectors, item → card
   * connectors, and each card's progress over its region's items.
   */
  tree: {
    cards: Map<string, WorkStream>
    links: TreeLink[]
    members: MemberLink[]
    progress: Map<string, StreamProgress>
  }
  /** PR stacks and pairs, for the frames and badges the renderer draws. */
  stacks: StackModel
}

export interface LayoutInput {
  nodes: WorkNode[]
  edges: WorkEdge[]
  /** The streams the canvas draws as tree cards; one whose parent is not listed is a root. */
  workstreams: WorkStream[]
  /** ms epoch the "now" divider stands for. */
  now: number
  /** ms epoch of the loaded window's start; branch lines older than this are clipped. */
  since?: number
  /** "Owned + related": a node no drawn stream owns belongs to one it is related to. */
  related?: boolean
  /** The membrane's milestones in time order; none gives one "Open work" region. */
  milestones?: ForgeMilestone[]
  /** Where the user put cards. */
  positions?: CanvasPosition[]
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

const CARD_PREFIX = 'tree:'
/** The id of a stream's tree card in a region. Region ids hold no ':'. */
export const treeCardId = (region: string, streamId: string): string => `${CARD_PREFIX}${region}:${streamId}`
/** The stream a tree card stands for; null for any other id. */
export const streamOfCard = (id: string): string | null => {
  if (!id.startsWith(CARD_PREFIX)) return null
  const at = id.indexOf(':', CARD_PREFIX.length)
  return at < 0 ? null : id.slice(at + 1)
}

export function timeToX(t: number, now: number): number {
  return ((t - now) / DAY_MS) * PX_PER_DAY
}

export function xToTime(x: number, now: number): number {
  return now + (x / PX_PER_DAY) * DAY_MS
}

const ms = (iso: string | undefined): number => {
  if (!iso) return NaN
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : NaN
}

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length
export const rowY = (row: number): number => row * ROW_H + (ROW_H - NODE_H) / 2
const push = <K, V>(m: Map<K, V[]>, k: K, v: V): void => {
  const list = m.get(k)
  if (list) list.push(v)
  else m.set(k, [v])
}

/** Finished work: in the past, or in a closing state. */
export const isDone = (n: Pick<WorkNode, 'zone' | 'state'>): boolean =>
  n.zone === 'past' || n.state === 'merged' || n.state === 'done' || n.state === 'closed' || n.state === 'cancelled'

/** Order inside a stream block: done work first, then running, open, paused, planned. */
const STATE_RANK: Record<WorkNode['state'], number> = {
  merged: 0,
  done: 0,
  closed: 0,
  cancelled: 0,
  in_progress: 1,
  open: 2,
  draft: 2,
  paused: 3,
  planned: 4
}

/** The regions a membrane's milestones make, in order. */
export const regionsOf = (milestones: ForgeMilestone[] | undefined): ForgeMilestone[] =>
  milestones?.length ? milestones : [{ id: OPEN_REGION, name: 'Open work' }]

/** Streams in tree order: parents before children, siblings as the server lists them. */
export function orderStreams(streams: WorkStream[]): WorkStream[] {
  return streamTree(streams).order
}

export interface StreamTree {
  /** Depth-first, parents before children, siblings in input order. */
  order: WorkStream[]
  /** 0 for a root. */
  depth: Map<string, number>
  /** Child → parent, within the list; a parent outside it or a cycle makes a root. */
  parent: Map<string, string>
  /** Parent → children, in order. */
  children: Map<string, string[]>
}

/** The tree the listed streams form among themselves. */
export function streamTree(streams: WorkStream[]): StreamTree {
  const ids = new Set(streams.map((s) => s.id))
  const kids = new Map<string, WorkStream[]>()
  const roots: WorkStream[] = []
  for (const s of streams) {
    if (s.parentId && ids.has(s.parentId) && s.parentId !== s.id) push(kids, s.parentId, s)
    else roots.push(s)
  }
  const order: WorkStream[] = []
  const depth = new Map<string, number>()
  const parent = new Map<string, string>()
  const children = new Map<string, string[]>()
  const walk = (s: WorkStream, d: number, from?: string): void => {
    if (depth.has(s.id)) return
    depth.set(s.id, d)
    if (from) {
      parent.set(s.id, from)
      push(children, from, s.id)
    }
    order.push(s)
    for (const c of kids.get(s.id) ?? []) walk(c, d + 1, s.id)
  }
  for (const r of roots) walk(r, 0)
  // A parent cycle leaves streams unreached; the first of each becomes a root.
  for (const s of streams) walk(s, 0)
  return { order, depth, parent, children }
}

function groupOf(node: WorkNode, streamRank: Map<string, number>, related: boolean): string {
  const first = (ids: string[]): string | undefined => {
    let best: string | undefined
    let bestRank = Infinity
    for (const s of ids) {
      const r = streamRank.get(s)
      if (r !== undefined && r < bestRank) {
        bestRank = r
        best = s
      }
    }
    return best
  }
  const best = first(node.workstreams) ?? (related ? first(node.relatedStreams ?? []) : undefined)
  if (best) return `stream:${best}`
  if (node.repo) return `repo:${node.repo}`
  return 'other'
}

const streamOfGroup = (g: string): string | undefined => (g.startsWith('stream:') ? g.slice(7) : undefined)

/** The node belongs to an epic it is related to but not owned by. */
const relatedIn = (n: WorkNode, group: string): boolean => {
  const id = streamOfGroup(group)
  return id !== undefined && !n.workstreams.includes(id) && (n.relatedStreams ?? []).includes(id)
}

/** Branch nodes that are the head of a change in the same repo collapse into that change. */
export function branchAliases(nodes: WorkNode[]): Map<string, string> {
  const heads = new Map<string, string>()
  for (const n of [...nodes].sort(byId)) {
    if (n.kind !== 'change' || !n.branch?.head) continue
    const key = `${n.repo ?? ''}\u0000${n.branch.head}`
    const prev = heads.get(key)
    // Several changes from one branch: the open one, else the newest, owns it.
    if (!prev) heads.set(key, n.id)
    else {
      const p = nodes.find((x) => x.id === prev)!
      const better =
        (n.zone !== 'past' && p.zone === 'past') || (n.zone === p.zone && ms(n.updatedAt) > ms(p.updatedAt))
      if (better) heads.set(key, n.id)
    }
  }
  const alias = new Map<string, string>()
  for (const n of nodes) {
    if (n.kind !== 'branch') continue
    const name = n.branch?.head ?? n.title
    const owner = heads.get(`${n.repo ?? ''}\u0000${name}`)
    if (owner) alias.set(n.id, owner)
  }
  return alias
}

/** Edge kinds where `from` needs `to`: a dependency, or a head PR on its base. */
export const isPrerequisite = (e: Pick<WorkEdge, 'kind'>): boolean => e.kind === 'depends-on' || e.kind === 'base'

function edgeOrder(a: WorkEdge, b: WorkEdge): number {
  return a.from < b.from
    ? -1
    : a.from > b.from
      ? 1
      : a.to < b.to
        ? -1
        : a.to > b.to
          ? 1
          : a.kind < b.kind
            ? -1
            : a.kind > b.kind
              ? 1
              : 0
}

/** Rectangles overlap (strictly, touching edges do not count). */
export function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

// ── Inside a region ─────────────────────────────────────────────────

/** How many cards wide a stream block of column 0 may grow, for a region of `n` items. */
export const blockWidth = (n: number): number => Math.max(2, Math.round(Math.sqrt(n / 12)))

/**
 * Each item's column: the longest chain of items that need it (0: nothing listed needs it).
 * `needs` holds [needer, prerequisite] pairs; an edge that closes a cycle adds nothing.
 */
export function chainColumns(ids: string[], needs: Array<[string, string]>): Map<string, number> {
  const set = new Set(ids)
  const needers = new Map<string, string[]>()
  for (const [a, b] of needs) if (a !== b && set.has(a) && set.has(b)) push(needers, b, a)
  const col = new Map<string, number>()
  const onPath = new Set<string>()
  const visit = (id: string): number => {
    const known = col.get(id)
    if (known !== undefined) return known
    if (onPath.has(id)) return -1
    onPath.add(id)
    let c = 0
    for (const n of needers.get(id) ?? []) c = Math.max(c, visit(n) + 1)
    onPath.delete(id)
    col.set(id, c)
    return c
  }
  for (const id of [...ids].sort()) visit(id)
  return col
}

export interface MilestoneItem {
  id: string
  /** Its stream block: the node's group (`stream:<id>`, `repo:<name>` or `other`). */
  block: string
  /** Order inside the block (done first). */
  rank: number
}

export interface MilestoneLayoutInput {
  items: MilestoneItem[]
  /** [needer, prerequisite] pairs among the items. */
  needs: Array<[string, string]>
  /** Block order: streams in tree order, then the rest. */
  blocks: string[]
  /** The first row of a block (a goal's row, shared across regions); blocks never overlap. */
  blockRow?: Map<string, number>
  /** User-placed cards, region-local: auto placed cards keep clear of them. */
  fixed?: Rect[]
}

export interface MilestoneLayout {
  /** Region-local places. */
  at: Map<string, { x: number; y: number; col: number }>
  /** The right edge of the items. */
  right: number
}

/** Lay out one region's items (region-local coordinates; the region's tree goes right of `right`). */
export function milestoneLayout(input: MilestoneLayoutInput): MilestoneLayout {
  const { items, fixed = [] } = input
  const col = chainColumns(
    items.map((i) => i.id),
    input.needs
  )
  const maxCol = Math.max(0, ...col.values())
  const k = blockWidth(items.length)
  const blockRank = new Map(input.blocks.map((b, i) => [b, i]))
  const rankOf = (b: string): number => blockRank.get(b) ?? input.blocks.length
  const sorted = [...items].sort(
    (a, b) =>
      rankOf(a.block) - rankOf(b.block) ||
      (a.block < b.block ? -1 : a.block > b.block ? 1 : 0) ||
      a.rank - b.rank ||
      byId(a, b)
  )

  const taken = new Map<number, Set<number>>()
  const free = (x: number, row: number): boolean =>
    !taken.get(x)?.has(row) && !fixed.some((f) => rectsOverlap(f, { x, y: rowY(row), w: NODE_W, h: NODE_H }))
  const at = new Map<string, { x: number; y: number; col: number }>()
  const rowOf = new Map<string, number>()
  const put = (id: string, x: number, row: number, c: number): void => {
    const set = taken.get(x)
    if (set) set.add(row)
    else taken.set(x, new Set([row]))
    rowOf.set(id, row)
    at.set(id, { x, y: rowY(row), col: c })
  }

  // Column 0: a block per stream, up to k cards wide, rows filled left to right.
  const x0 = REGION_PAD + maxCol * COL_W
  const blocks = new Map<string, MilestoneItem[]>()
  for (const it of sorted) if (col.get(it.id) === 0) push(blocks, it.block, it)
  let width = 0
  let cursor = 0
  for (const [block, list] of blocks) {
    const start = Math.max(cursor, input.blockRow?.get(block) ?? 0)
    width = Math.max(width, Math.min(k, list.length))
    list.forEach((it, i) => {
      const x = x0 + (i % k) * COL_W
      let row = start + Math.floor(i / k)
      while (!free(x, row)) row++
      put(it.id, x, row, 0)
      cursor = Math.max(cursor, row + 1)
    })
  }

  // Further columns: a prerequisite takes the free row nearest the mean row of what needs it.
  const needers = new Map<string, string[]>()
  for (const [a, b] of input.needs) push(needers, b, a)
  for (let c = 1; c <= maxCol; c++) {
    const x = REGION_PAD + (maxCol - c) * COL_W
    const want = new Map<string, number>()
    const list = sorted.filter((it) => col.get(it.id) === c)
    for (const it of list) {
      const rows = (needers.get(it.id) ?? []).map((n) => rowOf.get(n)).filter((r) => r !== undefined)
      want.set(it.id, rows.length ? mean(rows) : 0)
    }
    list.sort((a, b) => want.get(a.id)! - want.get(b.id)!)
    for (const it of list) {
      const target = Math.max(0, Math.round(want.get(it.id)!))
      for (let d = 0; ; d++) {
        const row = [target + d, target - d].find((r) => r >= 0 && free(x, r))
        if (row === undefined) continue
        put(it.id, x, row, c)
        break
      }
    }
  }
  const right = items.length ? x0 + (Math.max(1, width) - 1) * COL_W + NODE_W : REGION_PAD
  return { at, right }
}

/**
 * The goal tree of one region: a column per depth right of `start`, roots furthest right. A card sits
 * at the mean y of its items and child cards, cards of a column never overlap, auto placed cards keep
 * clear of `fixed`, and a `stored` place wins. Returns region-local places and the right edge.
 */
export function placeTree(
  streams: WorkStream[],
  tree: StreamTree,
  itemYs: Map<string, number[]>,
  start: number,
  fixed: Rect[],
  stored: Map<string, { x: number; y: number }>
): { at: Map<string, { x: number; y: number }>; right: number } {
  const at = new Map<string, { x: number; y: number }>()
  if (!streams.length) return { at, right: start }
  const ids = new Set(streams.map((s) => s.id))
  const rank = new Map(streams.map((s, i) => [s.id, i]))
  const depthOf = (s: string): number => tree.depth.get(s) ?? 0
  const maxDepth = Math.max(...streams.map((s) => depthOf(s.id)))
  for (let d = maxDepth; d >= 0; d--) {
    const x = start + (maxDepth - d) * COL_W
    const want = new Map<string, number>()
    const list = streams.filter((s) => depthOf(s.id) === d)
    for (const s of list) {
      const ys = [
        ...(itemYs.get(s.id) ?? []),
        ...(tree.children.get(s.id) ?? []).filter((c) => ids.has(c)).map((c) => at.get(c)!.y)
      ]
      want.set(s.id, ys.length ? mean(ys) : 0)
    }
    list.sort((a, b) => want.get(a.id)! - want.get(b.id)! || rank.get(a.id)! - rank.get(b.id)!)
    let floor = -Infinity
    for (const s of list) {
      const own = stored.get(s.id)
      if (own) {
        at.set(s.id, own)
        continue
      }
      let y = Math.max(want.get(s.id)!, floor)
      for (let hit = fixed.find((f) => rectsOverlap(f, { x, y, w: NODE_W, h: NODE_H })); hit; ) {
        y = hit.y + hit.h + CARD_GAP
        hit = fixed.find((f) => rectsOverlap(f, { x, y, w: NODE_W, h: NODE_H }))
      }
      floor = y + NODE_H + CARD_GAP
      at.set(s.id, { x, y })
    }
  }
  return { at, right: start + maxDepth * COL_W + NODE_W }
}

// ── The past ────────────────────────────────────────────────────────

interface Unit {
  id: string
  group: string
  x: number
  /** Leftmost x the unit occupies (its branch line's fork, clipped). */
  start: number
  end: number
  fork?: { x: number; clipped: boolean }
  row: number
}

/** The past's row grid: each row holds the [start, end] spans of its units, so units never overlap. */
class Grid {
  private rows: Array<Array<[number, number]>> = []
  private fits(r: number, u: Unit): boolean {
    return (this.rows[r] ?? []).every(([s, e]) => u.end + UNIT_GAP <= s || e + UNIT_GAP <= u.start)
  }
  /** Put the unit in the free row nearest `want` (below wins a tie), never above row 0. */
  place(u: Unit, want: number): number {
    const at = Math.max(0, Math.round(want))
    for (let d = 0; ; d++) {
      for (const r of d ? [at + d, at - d] : [at]) {
        if (r < 0 || !this.fits(r, u)) continue
        ;(this.rows[r] ??= []).push([u.start, u.end])
        return r
      }
    }
  }
}

// ── The whole canvas ────────────────────────────────────────────────

export function computeLayout(input: LayoutInput): Layout {
  const { now } = input
  const clipX = input.since !== undefined ? timeToX(input.since, now) : -Infinity
  const nodes = [...input.nodes].sort(byId)
  const alias = branchAliases(nodes)
  const nodeById = new Map(nodes.filter((n) => !alias.has(n.id)).map((n) => [n.id, n]))
  const resolve = (id: string): string => alias.get(id) ?? id

  const tree = streamTree(input.workstreams)
  const streams = tree.order
  const streamById = new Map(streams.map((s) => [s.id, s]))
  // A drawn stream's plan is the document behind its cards, not an item of its own.
  const planOf = new Map<string, string>()
  for (const s of streams) if (s.plan && nodeById.has(s.plan) && !planOf.has(s.plan)) planOf.set(s.plan, s.id)
  const live = [...nodeById.values()].filter((n) => !planOf.has(n.id))
  const streamRank = new Map(streams.map((s, i) => [s.id, i]))
  const groupById = new Map(live.map((n) => [n.id, groupOf(n, streamRank, input.related === true)]))
  const rootOf = (s: string): string => {
    let r = s
    while (tree.parent.has(r)) r = tree.parent.get(r)!
    return r
  }

  // ── Regions and their items ──
  const milestones = regionsOf(input.milestones)
  const regionIds = new Set(milestones.map((m) => m.id))
  const lastRegion = milestones[milestones.length - 1].id
  const regionOf = (n: WorkNode): string => (n.milestone && regionIds.has(n.milestone.id) ? n.milestone.id : lastRegion)
  const items = live.filter((n) => n.zone !== 'past')
  const itemRegion = new Map(items.map((n) => [n.id, regionOf(n)]))

  const needs: Array<[string, string]> = []
  {
    const seen = new Set<string>()
    for (const e of [...input.edges].sort(edgeOrder)) {
      if (!isPrerequisite(e)) continue
      const a = resolve(e.from)
      const b = resolve(e.to)
      const key = `${a}\u0000${b}`
      if (a === b || seen.has(key) || !groupById.has(a) || !groupById.has(b)) continue
      seen.add(key)
      needs.push([a, b])
    }
  }
  const needersOf = new Map<string, string[]>()
  const prereqsOf = new Map<string, string[]>()
  for (const [a, b] of needs) {
    push(needersOf, b, a)
    push(prereqsOf, a, b)
  }

  // Which streams have a card in which region: those with work there, and their ancestors.
  // A stream with no open work anywhere stands in the region its own tag names, else the last.
  const cardStreams = new Map<string, Set<string>>(milestones.map((m) => [m.id, new Set()]))
  const addCard = (region: string, s: string | undefined): void => {
    for (let c = s; c !== undefined; c = tree.parent.get(c)) cardStreams.get(region)!.add(c)
  }
  for (const n of items) addCard(itemRegion.get(n.id)!, streamOfGroup(groupById.get(n.id)!))
  const hasCard = new Set([...cardStreams.values()].flatMap((set) => [...set]))
  for (const s of streams)
    if (!hasCard.has(s.id)) addCard(s.milestone && regionIds.has(s.milestone) ? s.milestone : lastRegion, s.id)
  const cardExists = (region: string, s: string): boolean => cardStreams.get(region)?.has(s) === true

  // Stored places that still mean something: an item's in any region, a tree card's in its own.
  const stored = new Map<string, CanvasPosition>()
  for (const p of input.positions ?? []) {
    if (!regionIds.has(p.region)) continue
    const s = streamOfCard(p.id)
    if (s !== null ? p.id === treeCardId(p.region, s) && cardExists(p.region, s) : itemRegion.has(p.id))
      stored.set(p.id, p)
  }
  const fixed = new Map<string, Rect[]>(milestones.map((m) => [m.id, []]))
  for (const p of stored.values()) fixed.get(p.region)!.push({ x: p.x, y: p.y, w: NODE_W, h: NODE_H })

  // Goals line up across regions: a goal's band starts on the same row everywhere, as tall as it needs.
  const blocks = [
    ...streams.map((s) => `stream:${s.id}`),
    ...[...new Set(groupById.values())].filter((g) => !g.startsWith('stream:')).sort()
  ]
  const autoByRegion = new Map<string, MilestoneItem[]>(milestones.map((m) => [m.id, []]))
  for (const n of items)
    if (!stored.has(n.id))
      autoByRegion
        .get(itemRegion.get(n.id)!)!
        .push({ id: n.id, block: groupById.get(n.id)!, rank: STATE_RANK[n.state] ?? 2 })
  const goalOf = (block: string): string => {
    const s = streamOfGroup(block)
    return s === undefined ? '' : rootOf(s)
  }
  const bandRows = new Map<string, number>()
  for (const list of autoByRegion.values()) {
    const col = chainColumns(
      list.map((i) => i.id),
      needs
    )
    const k = blockWidth(list.length)
    const perBlock = new Map<string, number>()
    for (const it of list) if (col.get(it.id) === 0) perBlock.set(it.block, (perBlock.get(it.block) ?? 0) + 1)
    const perGoal = new Map<string, number>()
    for (const [b, count] of perBlock) perGoal.set(goalOf(b), (perGoal.get(goalOf(b)) ?? 0) + Math.ceil(count / k))
    for (const [g, rows] of perGoal) bandRows.set(g, Math.max(bandRows.get(g) ?? 0, rows))
  }
  const goalRow = new Map<string, number>()
  {
    let row = 0
    for (const g of [...streams.filter((s) => !tree.parent.has(s.id)).map((s) => s.id), '']) {
      const rows = bandRows.get(g)
      if (!rows) continue
      goalRow.set(g, row)
      row += rows
    }
  }
  const blockRow = new Map(blocks.map((b) => [b, goalRow.get(goalOf(b)) ?? 0]))

  // ── Each region, in local coordinates: items, then its goal tree. ──
  const local = new Map<string, { region: string; x: number; y: number }>()
  for (const p of stored.values()) local.set(p.id, { region: p.region, x: p.x, y: p.y })
  const widths = new Map<string, number>()
  for (const m of milestones) {
    const list = autoByRegion.get(m.id)!
    const inRegion = new Set(list.map((i) => i.id))
    const auto = milestoneLayout({
      items: list,
      needs: needs.filter(([a, b]) => inRegion.has(a) && inRegion.has(b)),
      blocks,
      blockRow,
      fixed: fixed.get(m.id)
    })
    for (const [id, p] of auto.at) local.set(id, { region: m.id, x: p.x, y: p.y })
    const itemYs = new Map<string, number[]>()
    for (const n of items) {
      const s = streamOfGroup(groupById.get(n.id)!)
      if (s !== undefined && itemRegion.get(n.id) === m.id) push(itemYs, s, local.get(n.id)!.y)
    }
    const storedCards = new Map<string, { x: number; y: number }>()
    for (const s of cardStreams.get(m.id)!) {
      const p = stored.get(treeCardId(m.id, s))
      if (p) storedCards.set(s, p)
    }
    const treeAt = placeTree(
      streams.filter((s) => cardExists(m.id, s.id)),
      tree,
      itemYs,
      auto.right + TREE_GAP,
      fixed.get(m.id)!,
      storedCards
    )
    for (const [s, p] of treeAt.at) local.set(treeCardId(m.id, s), { region: m.id, ...p })
    let right = Math.max(MIN_REGION_W, (treeAt.at.size ? treeAt.right : auto.right) + REGION_PAD)
    for (const f of fixed.get(m.id)!) right = Math.max(right, f.x + f.w + REGION_PAD)
    widths.set(m.id, right)
  }
  const regionX = new Map<string, number>()
  {
    let x = NOW_GAP
    for (const m of milestones) {
      regionX.set(m.id, x)
      x += widths.get(m.id)! + REGION_GAP
    }
  }

  const placed = new Map<string, PlacedNode>()
  const rowOfY = (y: number): number => Math.round((y - (ROW_H - NODE_H) / 2) / ROW_H)
  for (const n of items) {
    const at = local.get(n.id)!
    const group = groupById.get(n.id)!
    const s = streamOfGroup(group)
    const p = stored.get(n.id)
    placed.set(n.id, {
      id: n.id,
      x: regionX.get(at.region)! + at.x,
      y: at.y,
      w: NODE_W,
      h: NODE_H,
      group,
      row: rowOfY(at.y),
      zone: n.zone,
      region: at.region,
      ...(s !== undefined ? { card: treeCardId(itemRegion.get(n.id)!, s) } : {}),
      ...(p ? { stored: true as const } : {}),
      ...(p && p.region !== itemRegion.get(n.id) ? { outside: true as const } : {}),
      ...(relatedIn(n, group) ? { related: true as const } : {})
    })
  }
  const cards = new Map<string, WorkStream>()
  const links: TreeLink[] = []
  for (const m of milestones) {
    for (const s of streams) {
      if (!cardExists(m.id, s.id)) continue
      const id = treeCardId(m.id, s.id)
      const at = local.get(id)!
      cards.set(id, s)
      placed.set(id, {
        id,
        x: regionX.get(m.id)! + at.x,
        y: at.y,
        w: NODE_W,
        h: NODE_H,
        group: `stream:${s.id}`,
        row: rowOfY(at.y),
        zone: 'future',
        region: m.id,
        depth: tree.depth.get(s.id) ?? 0,
        stream: s.id,
        ...(stored.has(id) ? { stored: true as const } : {})
      })
      const parent = tree.parent.get(s.id)
      if (parent !== undefined) links.push({ from: id, to: treeCardId(m.id, parent) })
    }
  }

  // An item links to its stream's card unless an item of its own stream needs it (that one carries the link).
  const members: MemberLink[] = []
  for (const n of items) {
    const p = placed.get(n.id)!
    if (!p.card) continue
    const sameStream = (needersOf.get(n.id) ?? []).some(
      (a) => groupById.get(a) === p.group && itemRegion.get(a) === itemRegion.get(n.id)
    )
    if (!sameStream) members.push({ from: n.id, to: p.card, ...(p.related ? { related: true as const } : {}) })
  }

  // ── The past: time x; rows pulled towards edge neighbours and the stream's cards. ──
  const forkOf = (n: WorkNode, nodeX: number): { x: number; clipped: boolean } | undefined => {
    if (n.kind !== 'change' && n.kind !== 'branch') return undefined
    const t = ms(n.createdAt)
    if (!Number.isFinite(t)) return undefined
    const fx = Math.min(timeToX(t, now), nodeX)
    return fx < clipX ? { x: clipX, clipped: true } : { x: fx, clipped: false }
  }
  const units: Unit[] = []
  for (const n of live) {
    if (n.zone !== 'past') continue
    const t = ms(n.closedAt) || ms(n.updatedAt) || ms(n.createdAt) || now
    const x = Math.min(timeToX(t, now), -PAST_GAP) - NODE_W
    const fork = forkOf(n, x)
    units.push({
      id: n.id,
      group: groupById.get(n.id)!,
      x,
      start: fork ? Math.min(fork.x, x) : x,
      end: x + NODE_W,
      fork,
      row: 0
    })
  }
  const streamRow = new Map<string, number>()
  for (const s of streams) {
    const ys = [...cards.keys()].filter((id) => cards.get(id)!.id === s.id).map((id) => placed.get(id)!.row)
    if (ys.length) streamRow.set(s.id, mean(ys))
  }
  const cardRowOf = (s: string | undefined): number | undefined => {
    for (let c = s; c !== undefined; c = tree.parent.get(c)) if (streamRow.has(c)) return streamRow.get(c)
    return undefined
  }
  const unitById = new Map(units.map((u) => [u.id, u]))
  const neighbours = new Map<string, string[]>()
  for (const e of input.edges) {
    const a = resolve(e.from)
    const b = resolve(e.to)
    if (a === b) continue
    if (unitById.has(a) && (unitById.has(b) || placed.has(b))) push(neighbours, a, b)
    if (unitById.has(b) && (unitById.has(a) || placed.has(a))) push(neighbours, b, a)
  }
  const rowNow = (id: string): number => unitById.get(id)?.row ?? placed.get(id)!.row
  const groupRank = new Map(blocks.map((g, i) => [g, i]))
  const unitOrder = (a: Unit, b: Unit): number => a.start - b.start || a.x - b.x || byId(a, b)
  for (let pass = 0; pass <= LAYOUT_PASSES; pass++) {
    const want = new Map<Unit, number>()
    for (const u of units) {
      const pulls = pass ? (neighbours.get(u.id) ?? []).map(rowNow) : []
      const card = cardRowOf(streamOfGroup(u.group))
      if (card !== undefined) pulls.push(card)
      want.set(u, pulls.length ? mean(pulls) : (groupRank.get(u.group) ?? 0))
    }
    const grid = new Grid()
    for (const u of [...units].sort((a, b) => want.get(a)! - want.get(b)! || a.row - b.row || unitOrder(a, b)))
      u.row = grid.place(u, want.get(u)!)
  }
  const branches: BranchLine[] = []
  for (const u of units) {
    const n = nodeById.get(u.id)!
    placed.set(u.id, {
      id: u.id,
      x: u.x,
      y: rowY(u.row),
      w: NODE_W,
      h: NODE_H,
      group: u.group,
      row: u.row,
      zone: 'past',
      ...(relatedIn(n, u.group) ? { related: true as const } : {})
    })
    if (u.fork && u.fork.x < u.x)
      branches.push({ nodeId: u.id, y: rowY(u.row) + NODE_H / 2, x0: u.fork.x, x1: u.x, clipped: u.fork.clipped })
  }
  branches.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0))

  // ── Each card's progress over its region: leaves count at the nearest card up their stream. ──
  const progress = new Map<string, StreamProgress>(
    [...cards.keys()].map((id) => [id, { done: 0, total: 0, blocked: 0 }])
  )
  const regionCount = new Map(milestones.map((m) => [m.id, { open: 0, done: 0 }]))
  for (const n of live) {
    const region = itemRegion.get(n.id) ?? regionOf(n)
    const count = regionCount.get(region)!
    if (isDone(n)) count.done++
    else count.open++
    const leaf = leafState(n)
    if (leaf === undefined || leaf === 'cancelled') continue
    let s = streamOfGroup(groupById.get(n.id)!)
    while (s !== undefined && !cardExists(region, s)) s = tree.parent.get(s)
    if (s === undefined) continue
    const p = progress.get(treeCardId(region, s))!
    p.total++
    if (leaf === 'done') p.done++
    else if ((prereqsOf.get(n.id) ?? []).some((b) => !isDone(nodeById.get(b)!))) p.blocked++
  }
  for (const s of [...streams].reverse()) {
    const parent = tree.parent.get(s.id)
    if (parent === undefined) continue
    for (const m of milestones) {
      if (!cardExists(m.id, s.id)) continue
      const a = progress.get(treeCardId(m.id, s.id))!
      const b = progress.get(treeCardId(m.id, parent))!
      b.done += a.done
      b.total += a.total
      b.blocked += a.blocked
    }
  }

  // ── Edges through aliases, both ends placed; a stream or its plan stands for its card. ──
  const cardFor = (s: string, near: string): string | undefined => {
    const region = placed.get(near)?.region
    if (region !== undefined && cardExists(region, s)) return treeCardId(region, s)
    const first = milestones.find((m) => cardExists(m.id, s))
    return first && treeCardId(first.id, s)
  }
  const end = (id: string, other: string): string | undefined => {
    const s = streamById.has(id) ? id : planOf.get(id)
    return s !== undefined ? cardFor(s, resolve(other)) : resolve(id)
  }
  const seen = new Set<string>()
  const edges: WorkEdge[] = []
  for (const e of [...input.edges].sort(edgeOrder)) {
    const from = end(e.from, e.to)
    const to = end(e.to, e.from)
    if (from === undefined || to === undefined || from === to || !placed.has(from) || !placed.has(to)) continue
    const key = `${from}\u0000${to}\u0000${e.kind}`
    if (seen.has(key)) continue
    seen.add(key)
    edges.push(from === e.from && to === e.to ? e : { ...e, from, to })
  }

  const regions: Region[] = milestones.map((m) => ({
    id: m.id,
    name: m.name,
    ...(m.note ? { note: m.note } : {}),
    x0: regionX.get(m.id)!,
    x1: regionX.get(m.id)! + widths.get(m.id)!,
    ...regionCount.get(m.id)!
  }))
  let minX = 0
  let maxY = rowY(1)
  for (const p of placed.values()) {
    minX = Math.min(minX, p.x)
    maxY = Math.max(maxY, p.y + p.h + (ROW_H - NODE_H) / 2)
  }
  for (const b of branches) minX = Math.min(minX, b.x0)
  return {
    nodes: placed,
    branches,
    edges,
    alias,
    regions,
    bounds: { minX, maxX: regions[regions.length - 1].x1, minY: 0, maxY },
    now,
    tree: { cards, links, members, progress },
    stacks: stackModel(new Map(nodes.map((n) => [n.id, n])), input.edges)
  }
}
