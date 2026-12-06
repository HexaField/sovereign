// The units a change map must cover: each symbol the change adds, changes,
// moves or removes, and per file the changed lines that lie outside all of
// those symbols (or the whole file when none of its symbols changed).

import type { GraphNode, NodeKind } from '../graph.js'
import { isTestPath } from '../hygiene.js'
import type { ChangedFile } from '../ports.js'
import { byCodeUnit } from '../diff/compute.js'
import { changedSymbols, groupBy } from '../structure/changes.js'
import { testCodeOf, type StructureSide } from '../structure/compute.js'
import { hunkLines } from '../structure/unified-diff.js'

export interface ChangeUnit {
  /** `<path>#<chain>[@kind[~n]]` for a symbol, `<path>` for a file; never holds whitespace */
  id: string
  kind: 'symbol' | 'file'
  /** The head path; the base path of a removed symbol or a deleted file */
  path: string
  status: 'added' | 'changed' | 'moved' | 'removed' | 'file'
  test: boolean
  symbolKind?: NodeKind
  name?: string
  /** 1-based, on the side `path` is of */
  line?: number
  endLine?: number
  signature?: string
}

/** One side of the change: its index snapshot and its inline test code */
export type ChangeUnitsSide = Pick<StructureSide, 'snapshot' | 'testRanges'>

export interface ChangeUnitsInput {
  /** The merge base */
  base: ChangeUnitsSide
  head: ChangeUnitsSide
  /** The zero-context diff from base to head (`parseUnifiedDiff`) */
  files: readonly ChangedFile[]
}

/** The kinds whose name is part of the id of a symbol inside them */
const CONTAINER_KINDS: ReadonlySet<NodeKind> = new Set([
  'class',
  'struct',
  'interface',
  'trait',
  'enum',
  'namespace',
  'module'
])

/** A path or a name as an id writes it: entries of the binding block are separated by whitespace */
export function idText(text: string): string {
  return text.replace(/\s+/g, '_')
}

/** Turns a side's nodes into symbol units: id from the containers' names, test flag from the side's test code */
function unitsOf(side: ChangeUnitsSide): (n: GraphNode, status: ChangeUnit['status']) => ChangeUnit {
  const byId = new Map(side.snapshot.nodes.map((n) => [n.id, n]))
  const containerOf = new Map<string, GraphNode>()
  for (const e of side.snapshot.edges) {
    const source = byId.get(e.source)
    if (e.kind === 'contains' && source && CONTAINER_KINDS.has(source.kind)) containerOf.set(e.target, source)
  }
  const isTest = testCodeOf(side.testRanges)
  return (n, status) => {
    const chain = [n.name]
    const seen = new Set([n.id])
    for (let c = containerOf.get(n.id); c && !seen.has(c.id); c = containerOf.get(c.id)) {
      seen.add(c.id)
      chain.unshift(c.name)
    }
    return {
      id: idText(`${n.filePath}#${chain.join('.')}`),
      kind: 'symbol',
      path: n.filePath,
      status,
      test: isTest(n),
      symbolKind: n.kind,
      name: n.name,
      line: n.startLine,
      endLine: n.endLine,
      ...(n.signature ? { signature: n.signature } : {})
    }
  }
}

const byLine = (a: ChangeUnit, b: ChangeUnit) => (a.line ?? 0) - (b.line ?? 0)

const sharedIds = (units: ChangeUnit[]) => [...groupBy(units, (u) => u.id).values()].filter((g) => g.length > 1)

/** Units that share an id each get `@<kind>`; those that still share one, `~n` in start-line order */
function makeIdsUnique(units: ChangeUnit[]): void {
  for (const group of sharedIds(units)) for (const u of group) u.id += `@${u.symbolKind}`
  for (const group of sharedIds(units)) group.sort(byLine).forEach((u, i) => (u.id += `~${i + 1}`))
}

/** Whether a hunk side has a line that no changed symbol of the file holds */
function hasLineOutside(start: number, count: number, symbols: GraphNode[] = []): boolean {
  const range = hunkLines(start, count)
  if (!range) return false
  for (let line = range[0]; line <= range[1]; line++) {
    if (!symbols.some((s) => s.startLine <= line && s.endLine >= line)) return true
  }
  return false
}

/** Every unit of the change, by path; in a file the file unit comes first, then the symbols in line order */
export function changeUnits({ base, head, files }: ChangeUnitsInput): ChangeUnit[] {
  const changes = changedSymbols(base.snapshot.nodes, head.snapshot.nodes, files)
  const headUnit = unitsOf(head)
  const baseUnit = unitsOf(base)
  const symbols = [
    ...changes.added.map((n) => headUnit(n, 'added')),
    ...changes.modified.map((m) => headUnit(m.head, m.base.filePath === m.head.filePath ? 'changed' : 'moved')),
    ...changes.removed.map((n) => baseUnit(n, 'removed'))
  ]
  makeIdsUnique(symbols)

  const byFile = (nodes: GraphNode[]) => groupBy(nodes, (n) => n.filePath)
  const headSpans = byFile([...changes.added, ...changes.modified.map((m) => m.head)])
  const baseSpans = byFile([...changes.removed, ...changes.modified.map((m) => m.base)])
  const fileUnits = new Map<string, ChangeUnit>()
  for (const f of files) {
    const inHead = headSpans.get(f.path)
    const inBase = baseSpans.get(f.oldPath ?? f.path)
    const uncovered =
      (!inHead && !inBase) ||
      f.hunks.some(
        (h) => hasLineOutside(h.headStart, h.headLines, inHead) || hasLineOutside(h.baseStart, h.baseLines, inBase)
      )
    if (!uncovered) continue
    fileUnits.set(f.path, { id: idText(f.path), kind: 'file', path: f.path, status: 'file', test: isTestPath(f.path) })
  }

  return [...fileUnits.values(), ...symbols].sort(
    (a, b) => byCodeUnit(a.path, b.path) || byLine(a, b) || byCodeUnit(a.id, b.id)
  )
}
