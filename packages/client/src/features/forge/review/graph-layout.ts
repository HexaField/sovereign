// The graph diff's layout, by ELK: folder → file → holding symbol → symbol,
// layered left to right. Pure: symbols and links in, boxes and lines out.

import type { DiffEdge, DiffSymbol } from '@sovereign/graphcoder-core/contract'
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api.js'
import type { VisibleGraph } from './review-model.js'

export interface LayoutBox {
  /** `dir:<path>`, `file:<path>` or the symbol's id */
  id: string
  type: 'dir' | 'file' | 'holder' | 'symbol'
  x: number
  y: number
  w: number
  h: number
  label: string
  /** The folder or file path */
  path: string
  symbol?: DiffSymbol
}

export interface LayoutLine {
  edge: DiffEdge
  points: Array<[number, number]>
}

export interface GraphLayout {
  /** Holders come before what they hold */
  boxes: LayoutBox[]
  lines: LayoutLine[]
  width: number
  height: number
}

/** About one character of 11.5 px text */
const CHAR = 6.6
const NODE_H = 26
const GAP = 24

const dirPath = (file: string) => file.split('/').slice(0, -1).join('/') || '.'
const baseName = (file: string) => file.split('/').pop() ?? file

/** A symbol's box fits its name and its kind. */
const textWidth = (s: DiffSymbol) => Math.round((s.name.length + s.kind.length + 1) * CHAR + 24)

// Every compound repeats the algorithm and hierarchy handling: links cross compound borders, so ELK lays the whole
// hierarchy out as one graph.
const SHARED = { 'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.hierarchyHandling': 'INCLUDE_CHILDREN' }
const ROOT = {
  ...SHARED,
  'elk.spacing.nodeNode': '14',
  'elk.layered.spacing.nodeNodeBetweenLayers': '36',
  'elk.spacing.edgeNode': '10',
  'elk.layered.spacing.edgeNodeBetweenLayers': '12'
}
const PAD = { ...SHARED, 'elk.padding': '[top=26,left=10,bottom=10,right=10]' }
/** A compound at least as wide as its label */
const padFor = (width: number) => ({
  ...PAD,
  'elk.nodeSize.constraints': 'MINIMUM_SIZE',
  'elk.nodeSize.minimum': `(${width},40)`
})

type Info = Pick<LayoutBox, 'type' | 'label' | 'path' | 'symbol'>

export async function layoutGraph(graph: VisibleGraph): Promise<GraphLayout> {
  if (!graph.symbols.length) return { boxes: [], lines: [], width: 0, height: 0 }
  const nodes = new Map<string, ElkNode>()
  const info = new Map<string, Info>()
  const parentOf = new Map<string, string>()
  const root: ElkNode = { id: 'root', layoutOptions: ROOT, children: [], edges: [] }
  nodes.set(root.id, root)
  const add = (id: string, parent: string, node: Omit<ElkNode, 'id'>, about: Info): void => {
    const made: ElkNode = { id, children: [], edges: [], ...node }
    nodes.set(id, made)
    info.set(id, about)
    parentOf.set(id, parent)
  }

  const shown = new Set(graph.symbols.map((s) => s.id))
  const holders = new Set(graph.symbols.flatMap((s) => (s.parent && shown.has(s.parent) ? [s.parent] : [])))
  for (const s of graph.symbols) {
    const dir = `dir:${dirPath(s.filePath)}`
    const file = `file:${s.filePath}`
    if (!nodes.has(dir))
      add(dir, root.id, { layoutOptions: PAD }, { type: 'dir', label: dirPath(s.filePath), path: dirPath(s.filePath) })
    if (!nodes.has(file)) {
      const label = baseName(s.filePath)
      const width = Math.round(label.length * CHAR + 24)
      add(file, dir, { layoutOptions: padFor(width) }, { type: 'file', label, path: s.filePath })
    }
    const held = holders.has(s.id)
    add(
      s.id,
      s.parent && shown.has(s.parent) ? s.parent : file,
      held ? { layoutOptions: padFor(textWidth(s)) } : { width: Math.max(90, textWidth(s)), height: NODE_H },
      { type: held ? 'holder' : 'symbol', label: s.name, path: s.filePath, symbol: s }
    )
  }
  for (const [id, parent] of parentOf) nodes.get(parent)!.children!.push(nodes.get(id)!)

  // Each link sits in the lowest compound that holds both ends, so ELK routes it there.
  const chain = (id: string): string[] => {
    const out: string[] = []
    for (let c: string | undefined = id; c; c = parentOf.get(c)) out.push(c)
    return out
  }
  graph.edges.forEach((e, i) => {
    const theirs = new Set(chain(parentOf.get(e.target)!))
    const common = chain(parentOf.get(e.source)!).find((c) => theirs.has(c)) ?? root.id
    nodes.get(common)!.edges!.push({ id: `e${i}`, sources: [e.source], targets: [e.target] })
  })

  // ELK's hierarchical mode stacks unlinked folders in one tall column. So the folders split into linked parts (union
  // find over the links between folders), ELK lays out each part, and the parts pack in rows near a 2:1 shape.
  const top = (id: string): string => {
    let c = id
    while (parentOf.get(c) !== root.id) c = parentOf.get(c)!
    return c
  }
  const joined = new Map(root.children!.map((c) => [c.id, c.id]))
  const find = (id: string): string => (joined.get(id) === id ? id : find(joined.get(id)!))
  const rootEdges = root.edges as ElkExtendedEdge[]
  for (const e of rootEdges) joined.set(find(top(e.sources[0])), find(top(e.targets[0])))
  const parts = new Map<string, ElkNode>()
  for (const c of root.children!) {
    const key = find(c.id)
    if (!parts.has(key)) parts.set(key, { id: root.id, layoutOptions: ROOT, children: [], edges: [] })
    parts.get(key)!.children!.push(c)
  }
  for (const e of rootEdges) parts.get(find(top(e.sources[0])))!.edges!.push(e)

  // Loaded on first use: ELK is large, and only the graph diff needs it.
  const { default: ELK } = await import('elkjs/lib/elk.bundled.js')
  const elk = new ELK()
  const laid = await Promise.all([...parts.values()].map((p) => elk.layout(p)))
  laid.sort((a, b) => b.height! - a.height!)

  const area = laid.reduce((sum, o) => sum + (o.width! + GAP) * (o.height! + GAP), 0)
  const rowWidth = Math.max(...laid.map((o) => o.width!), Math.sqrt(2 * area))
  const boxes: LayoutBox[] = []
  const lines: LayoutLine[] = []
  // ELK gives each child relative to its parent, and each link relative to its compound.
  const walk = (node: ElkNode, offsetX: number, offsetY: number): void => {
    const x = offsetX + (node.x ?? 0)
    const y = offsetY + (node.y ?? 0)
    const about = info.get(node.id)
    if (about) boxes.push({ id: node.id, x, y, w: node.width!, h: node.height!, ...about })
    for (const e of (node.edges ?? []) as ElkExtendedEdge[])
      for (const s of e.sections ?? [])
        lines.push({
          edge: graph.edges[Number(e.id.slice(1))],
          points: [s.startPoint, ...(s.bendPoints ?? []), s.endPoint].map((p) => [p.x + x, p.y + y])
        })
    for (const c of node.children ?? []) walk(c, x, y)
  }
  let x = 0
  let y = 0
  let rowHeight = 0
  let width = 0
  for (const part of laid) {
    if (x && x + part.width! > rowWidth) {
      x = 0
      y += rowHeight + GAP
      rowHeight = 0
    }
    part.x = x
    part.y = y
    walk(part, 0, 0)
    width = Math.max(width, x + part.width!)
    x += part.width! + GAP
    rowHeight = Math.max(rowHeight, part.height!)
  }
  return { boxes, lines, width, height: y + rowHeight }
}
