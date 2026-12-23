import { describe, expect, it } from 'vitest'
import type { ChangeGraph, DiffSymbol } from '../contract.js'
import type { GraphEdge, GraphNode } from '../graph.js'
import { nodeSemanticId } from '../identity.js'
import type { ChangedFile } from '../ports.js'
import { changed, link, sym } from '../structure/fixtures.js'
import { changeGraph, type ChangeGraphInput } from './graph.js'
import { changeUnits } from './units.js'

const side = (nodes: GraphNode[], edges: GraphEdge[] = []): ChangeGraphInput['base'] => ({
  snapshot: { nodes, edges },
  testRanges: new Map(),
  packages: new Map()
})
const graph = (base: ChangeGraphInput['base'], head: ChangeGraphInput['head'], files: ChangedFile[]) =>
  changeGraph({ base, head, files, units: changeUnits({ base, head, files }) })

const nameOf = (g: ChangeGraph, id: string) => g.symbols.find((s) => s.id === id)!.name
const statuses = (g: ChangeGraph) => g.symbols.map((s) => `${s.name} ${s.status}`).sort()
const edges = (g: ChangeGraph) =>
  g.edges.map((e) => `${nameOf(g, e.source)} ${e.kind} ${nameOf(g, e.target)} ${e.status}`).sort()
const symbol = (g: ChangeGraph, name: string): DiffSymbol => g.symbols.find((s) => s.name === name)!

const fn = (name: string, file: string, lines: [number, number], extra: Partial<GraphNode> = {}) =>
  sym('function', name, file, lines, extra)

/*
 * a.ts base: edit(1-3) → helper, gone(5-7) → util, edit → gone
 * a.ts head: edit(1-4) → fresh, fresh(6-8) → helper
 * u.ts (unchanged): helper, util, bystander → edit
 */
const helper = fn('helper', 'u.ts', [1, 2])
const util = fn('util', 'u.ts', [4, 5])
const bystander = fn('bystander', 'u.ts', [7, 8])
const editBase = fn('edit', 'a.ts', [1, 3], { signature: '(a: number): void' })
const gone = fn('gone', 'a.ts', [5, 7])
const editHead = fn('edit', 'a.ts', [1, 4], { signature: '(a: number,\n  b: number): void' })
const fresh = fn('fresh', 'a.ts', [6, 8])
const base = side(
  [helper, util, bystander, editBase, gone],
  [link(editBase, helper), link(gone, util), link(editBase, gone), link(bystander, editBase)]
)
const head = side(
  [helper, util, bystander, editHead, fresh],
  [link(editHead, fresh), link(fresh, helper), link(bystander, editHead)]
)
const files = [changed('a.ts', [[2, 6, 2, 7]])]

describe('changeGraph', () => {
  it('draws the changed symbols and the unchanged ones at the other end of an added or removed edge', () => {
    expect(statuses(graph(base, head, files))).toEqual([
      'edit changed',
      'fresh added',
      'gone removed',
      'helper unchanged',
      'util unchanged'
    ])
  })

  it('marks edges added or removed, from sources in changed files only', () => {
    // bystander → edit sits in an unchanged file
    expect(edges(graph(base, head, files))).toEqual([
      'edit calls fresh added',
      'edit calls gone removed',
      'edit calls helper removed',
      'fresh calls helper added',
      'gone calls util removed'
    ])
  })

  it('keeps an edge both sides have only between two changed symbols', () => {
    const b = fn('b', 'a.ts', [5, 6])
    const a = fn('a', 'a.ts', [1, 3])
    const s = side([a, b, helper], [link(a, b), link(a, helper), link(a, a)])
    const g = graph(s, s, [changed('a.ts', [[2, 5, 2, 5]])])
    expect(edges(g)).toEqual(['a calls b kept'])
    expect(statuses(g)).toEqual(['a changed', 'b changed'])
  })

  it('follows only the edge kinds that carry structure, after hygiene', () => {
    const a = fn('a', 'a.ts', [1, 3])
    const h = side(
      [a, helper, util],
      [link(a, helper, 'imports'), link(a, util, 'calls', { metadata: { confidence: 0.1 } })]
    )
    expect(graph(side([]), h, [changed('a.ts', [[0, 0, 1, 3]])]).edges).toEqual([])
  })

  it('gives signatures on one line, and the previous one only when it differs', () => {
    const g = graph(base, head, files)
    expect(symbol(g, 'edit').signature).toBe('(a: number, b: number): void')
    expect(symbol(g, 'edit').previousSignature).toBe('(a: number): void')
    // the id is the head's, though the signature change gave the base another one
    expect(symbol(g, 'edit').id).toBe(nodeSemanticId(editHead))
    const same = fn('same', 'a.ts', [1, 3], { signature: '(): void' })
    const s = side([same])
    expect(graph(s, s, [changed('a.ts', [[2, 1, 2, 1]])]).symbols[0]).not.toHaveProperty('previousSignature')
    const long = fn('long', 'a.ts', [1, 3], { signature: 'x'.repeat(400) })
    expect(graph(side([]), side([long]), [changed('a.ts', [[0, 0, 1, 3]])]).symbols[0].signature).toHaveLength(160)
  })

  it('calls a symbol moved when its file changes', () => {
    const was = fn('f', 'old.ts', [1, 3], { signature: '()' })
    const now = fn('f', 'new.ts', [10, 12], { signature: '()' })
    const g = graph(side([was]), side([now]), [changed('old.ts', [[1, 3, 0, 0]]), changed('new.ts', [[9, 0, 10, 3]])])
    expect(g.symbols).toEqual([
      expect.objectContaining({ name: 'f', status: 'moved', filePath: 'new.ts', line: 10, endLine: 12 })
    ])
    expect(g.symbols[0].unit).toBe('new.ts#f')
    expect(g.symbols[0]).toMatchObject({ baseFilePath: 'old.ts', baseLine: 1, baseEndLine: 3 })
  })

  it('gives a changed symbol its base range, and an added or removed one none', () => {
    const g = graph(base, head, files)
    expect(symbol(g, 'edit')).toMatchObject({ filePath: 'a.ts', line: 1, endLine: 4 })
    expect(symbol(g, 'edit')).toMatchObject({ baseFilePath: 'a.ts', baseLine: 1, baseEndLine: 3 })
    expect(symbol(g, 'fresh')).not.toHaveProperty('baseLine')
    expect(symbol(g, 'gone')).not.toHaveProperty('baseLine')
  })

  it('names the change unit of each changed symbol and of no other', () => {
    const g = graph(base, head, files)
    expect(g.symbols.map((s) => [s.name, s.unit])).toEqual([
      ['edit', 'a.ts#edit'],
      ['gone', 'a.ts#gone'],
      ['fresh', 'a.ts#fresh'],
      ['helper', undefined],
      ['util', undefined]
    ])
  })

  it('puts a drawn symbol in the class that holds it, drawing that class as a container', () => {
    const cls = sym('class', 'Grants', 'a.ts', [1, 20])
    const other = sym('class', 'Store', 'u.ts', [1, 9])
    const save = sym('method', 'save', 'u.ts', [2, 3])
    const old = sym('method', 'revoke', 'a.ts', [3, 5])
    const add = sym('method', 'mint', 'a.ts', [3, 5])
    const b = side([cls, old, other, save], [link(cls, old, 'contains'), link(other, save, 'contains')])
    const h = side(
      [cls, add, other, save],
      [link(cls, add, 'contains'), link(other, save, 'contains'), link(add, save)]
    )
    // line 3 is inside the methods, so the class itself is unchanged
    const g = graph(b, h, [changed('a.ts', [[3, 3, 3, 3]])])
    expect(statuses(g)).toEqual([
      'Grants container',
      'Store container',
      'mint added',
      'revoke removed',
      'save unchanged'
    ])
    const parentOf = (name: string) => nameOf(g, symbol(g, name).parent!)
    expect([parentOf('mint'), parentOf('revoke'), parentOf('save')]).toEqual(['Grants', 'Grants', 'Store'])
    expect(symbol(g, 'Grants')).not.toHaveProperty('unit')
  })

  it('flags test code by path and by inline test range', () => {
    const inline = fn('checks', 'a.rs', [10, 12])
    const code = fn('run', 'a.rs', [1, 3])
    const spec = fn('spec', 'a.test.ts', [1, 3])
    const h = { ...side([inline, code, spec]), testRanges: new Map([['a.rs', [[9, 20] as [number, number]]]]) }
    const g = graph(side([]), h, [changed('a.rs', [[0, 0, 1, 12]]), changed('a.test.ts', [[0, 0, 1, 3]])])
    expect(g.symbols.map((s) => [s.name, s.test])).toEqual([
      ['run', false],
      ['checks', true],
      ['spec', true]
    ])
  })

  it('gives the same graph whatever order the snapshots list things in', () => {
    const reversed = (s: ChangeGraphInput['base']) => ({
      ...s,
      snapshot: { nodes: [...s.snapshot.nodes].reverse(), edges: [...s.snapshot.edges].reverse() }
    })
    const g = graph(base, head, files)
    expect(graph(reversed(base), reversed(head), files)).toEqual(g)
    expect(g.symbols.map((s) => `${s.filePath}:${s.line}`)).toEqual(['a.ts:1', 'a.ts:5', 'a.ts:6', 'u.ts:1', 'u.ts:4'])
    expect(g.edges).toEqual([...g.edges].sort((a, b) => (`${a.source}${a.target}` < `${b.source}${b.target}` ? -1 : 1)))
  })
})
