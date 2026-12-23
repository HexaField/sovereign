// The graph diff of a change: the symbols it touches and the code edges it adds,
// removes or keeps between them, keyed by semantic id so both sides of the
// change meet. Narrowed to the change: the changed symbols, every edge with a
// changed end whose source sits in a changed file, the unchanged symbols at the
// other end of an added or removed edge, and what holds each drawn symbol.

import type { ChangeGraph, ChangeUnit, DiffEdge, DiffSymbol } from '../contract.js'
import { byCodeUnit } from '../diff/compute.js'
import type { GraphEdge, GraphNode } from '../graph.js'
import { createEdgeHygiene, testCodeOf } from '../hygiene.js'
import { nodeSemanticId } from '../identity.js'
import type { ChangedFile } from '../ports.js'
import { changedSymbols } from '../structure/changes.js'
import type { StructureSide } from '../structure/compute.js'
import { CONTAINER_KINDS } from './units.js'

type Side = Pick<StructureSide, 'snapshot' | 'testRanges' | 'packages'>

export interface ChangeGraphInput {
  /** The merge base */
  base: Side
  head: Side
  /** The zero-context diff from base to head (`parseUnifiedDiff`) */
  files: readonly ChangedFile[]
  /** The change's units (`changeUnits` of the same input): a changed symbol names its unit */
  units: readonly ChangeUnit[]
}

/** The edge kinds that carry structure */
const EDGE_KINDS: ReadonlySet<GraphEdge['kind']> = new Set([
  'calls',
  'instantiates',
  'extends',
  'implements',
  'overrides',
  'references',
  'type_of',
  'returns'
])

const SIGNATURE_LIMIT = 160
const signatureOf = (n: GraphNode) => (n.signature ?? '').replace(/\s+/g, ' ').slice(0, SIGNATURE_LIMIT)

const byPlace = (a: GraphNode, b: GraphNode) => byCodeUnit(a.filePath, b.filePath) || a.startLine - b.startLine

interface Drawn {
  node: GraphNode
  status: DiffSymbol['status']
  test: boolean
  /** The base side of a changed or moved symbol */
  previous?: GraphNode
}

interface SideEdge {
  source: string
  target: string
  kind: string
  sourceNode: GraphNode
  targetNode: GraphNode
}

export function changeGraph({ base, head, files, units: changeUnitList }: ChangeGraphInput): ChangeGraph {
  const changes = changedSymbols(base.snapshot.nodes, head.snapshot.nodes, files)
  const headTest = testCodeOf(head.testRanges)
  const baseTest = testCodeOf(base.testRanges)

  // A modified symbol's base node goes by its head's id, also after a signature change gave it another one
  const aliases = new Map(changes.modified.map((m) => [m.base.id, nodeSemanticId(m.head)]))
  const headKey = (n: GraphNode) => nodeSemanticId(n)
  const baseKey = (n: GraphNode) => aliases.get(n.id) ?? nodeSemanticId(n)

  // Head symbols first: a head node wins over a base node of the same id
  const drawn = new Map<string, Drawn>()
  const draw = (key: string, entry: Drawn) => {
    if (!drawn.has(key)) drawn.set(key, entry)
  }
  for (const node of changes.added) draw(headKey(node), { node, status: 'added', test: headTest(node) })
  for (const m of changes.modified) {
    const status = m.base.filePath === m.head.filePath ? 'changed' : 'moved'
    draw(headKey(m.head), { node: m.head, status, test: headTest(m.head), previous: m.base })
  }
  for (const node of changes.removed) draw(baseKey(node), { node, status: 'removed', test: baseTest(node) })
  const changed = new Set(drawn.keys())

  const changedFiles = new Set(files.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path])))
  const edgesOf = (side: Side, keyOf: (n: GraphNode) => string) => {
    const byId = new Map(side.snapshot.nodes.map((n) => [n.id, n]))
    const hygiene = createEdgeHygiene(side.snapshot.nodes, {
      packages: side.packages,
      testRanges: side.testRanges,
      keepTestSource: () => true
    })
    const out = new Map<string, SideEdge>()
    for (const e of hygiene.trusted(side.snapshot.edges.filter((e) => EDGE_KINDS.has(e.kind)))) {
      const sourceNode = byId.get(e.source)!
      const targetNode = byId.get(e.target)!
      if (!changedFiles.has(sourceNode.filePath)) continue
      const source = keyOf(sourceNode)
      const target = keyOf(targetNode)
      if (source === target || !(changed.has(source) || changed.has(target))) continue
      out.set(`${source}|${target}|${e.kind}`, { source, target, kind: e.kind, sourceNode, targetNode })
    }
    return out
  }
  const baseEdges = edgesOf(base, baseKey)
  const headEdges = edgesOf(head, headKey)

  // A kept edge shows only between two changed symbols: an unchanged end joins only through an added or removed edge
  const edges: Array<SideEdge & { status: DiffEdge['status'] }> = []
  for (const [key, e] of headEdges) {
    if (!baseEdges.has(key)) edges.push({ ...e, status: 'added' })
    else if (changed.has(e.source) && changed.has(e.target)) edges.push({ ...e, status: 'kept' })
  }
  for (const [key, e] of baseEdges) if (!headEdges.has(key)) edges.push({ ...e, status: 'removed' })
  edges.sort((a, b) => byCodeUnit(a.source, b.source) || byCodeUnit(a.target, b.target) || byCodeUnit(a.kind, b.kind))

  // Unchanged ends, from the head side where the symbol is still there
  const headNodes = new Map<string, GraphNode>()
  for (const n of [...head.snapshot.nodes].sort(byPlace)) {
    if (!headNodes.has(headKey(n))) headNodes.set(headKey(n), n)
  }
  for (const e of edges) {
    for (const [key, end] of [
      [e.source, e.sourceNode],
      [e.target, e.targetNode]
    ] as const) {
      const inHead = e.status === 'removed' ? headNodes.get(key) : end
      const node = inHead ?? end
      draw(key, { node, status: 'unchanged', test: (inHead ? headTest : baseTest)(node) })
    }
  }

  const containersOf = (side: Side) => {
    const byId = new Map(side.snapshot.nodes.map((n) => [n.id, n]))
    const out = new Map<string, GraphNode>()
    for (const e of side.snapshot.edges) {
      const source = byId.get(e.source)
      if (e.kind === 'contains' && source && CONTAINER_KINDS.has(source.kind)) out.set(e.target, source)
    }
    return out
  }
  const baseContainers = containersOf(base)
  const headContainers = containersOf(head)
  const parents = new Map<string, string>()
  // Over a copy: a container added here gets no parent of its own
  for (const [key, { node, status }] of [...drawn]) {
    const inHead = status === 'removed' ? undefined : headContainers.get(node.id)
    const holder = inHead ?? baseContainers.get(node.id)
    if (!holder) continue
    const parent = (inHead ? headKey : baseKey)(holder)
    if (parent === key) continue
    draw(parent, { node: holder, status: 'container', test: (inHead ? headTest : baseTest)(holder) })
    parents.set(key, parent)
  }

  // A removed unit's place is on the base side, every other unit's on the head side
  const placeOf = (removed: boolean, path: string, line: number | undefined, name: string | undefined) =>
    `${removed}|${path}|${line}|${name}`
  const units = new Map(
    changeUnitList
      .filter((u) => u.kind === 'symbol')
      .map((u) => [placeOf(u.status === 'removed', u.path, u.line, u.name), u.id])
  )

  const symbols = [...drawn].map(([id, { node, status, test, previous }]): DiffSymbol => {
    const parent = parents.get(id)
    const signature = signatureOf(node)
    const before = previous ? signatureOf(previous) : ''
    const unit = changed.has(id)
      ? units.get(placeOf(status === 'removed', node.filePath, node.startLine, node.name))
      : undefined
    return {
      id,
      name: node.name,
      kind: node.kind,
      filePath: node.filePath,
      line: node.startLine,
      endLine: node.endLine,
      ...(previous
        ? { baseFilePath: previous.filePath, baseLine: previous.startLine, baseEndLine: previous.endLine }
        : {}),
      status,
      test,
      ...(parent ? { parent } : {}),
      ...(signature ? { signature } : {}),
      ...(before && before !== signature ? { previousSignature: before } : {}),
      ...(unit ? { unit } : {})
    }
  })

  return {
    symbols: symbols.sort((a, b) => byCodeUnit(a.filePath, b.filePath) || a.line - b.line || byCodeUnit(a.id, b.id)),
    edges: edges.map(({ source, target, kind, status }) => ({ source, target, kind, status }))
  }
}
