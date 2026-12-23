import { describe, expect, it } from 'vitest'
import type { GraphEdge, GraphNode } from '../graph.js'
import type { ChangedFile } from '../ports.js'
import { changed, fileNode, link, sym } from '../structure/fixtures.js'
import { changeUnits, type ChangeUnitsSide } from './units.js'

const side = (nodes: GraphNode[], edges: GraphEdge[] = []): ChangeUnitsSide => ({
  snapshot: { nodes, edges },
  testRanges: new Map()
})
const units = (base: ChangeUnitsSide, head: ChangeUnitsSide, files: ChangedFile[]) => changeUnits({ base, head, files })
const brief = (base: ChangeUnitsSide, head: ChangeUnitsSide, files: ChangedFile[]) =>
  units(base, head, files).map((u) => `${u.id} ${u.status}`)

describe('changeUnits: symbols', () => {
  it('names a symbol by its path and its container chain', () => {
    const ns = sym('namespace', 'Api', 'src/a.ts', [1, 20])
    const cls = sym('class', 'Grants', 'src/a.ts', [2, 19])
    const mint = sym('method', 'mint', 'src/a.ts', [3, 5], { signature: '(id: string): void' })
    const side1 = side([ns, cls], [link(ns, cls, 'contains')])
    const side2 = side([ns, cls, mint], [link(ns, cls, 'contains'), link(cls, mint, 'contains')])
    expect(units(side1, side2, [changed('src/a.ts', [[2, 0, 3, 3]])])).toEqual([
      {
        id: 'src/a.ts#Api.Grants.mint',
        kind: 'symbol',
        path: 'src/a.ts',
        status: 'added',
        test: false,
        symbolKind: 'method',
        name: 'mint',
        line: 3,
        endLine: 5,
        signature: '(id: string): void'
      }
    ])
  })

  it('gives a changed symbol its base range, and a moved one its base file and range', () => {
    const was = sym('function', 'edit', 'src/a.ts', [1, 3])
    const now = sym('function', 'edit', 'src/a.ts', [5, 9])
    const [edit] = units(side([was]), side([now]), [changed('src/a.ts', [[1, 3, 5, 9]])]).filter(
      (u) => u.kind === 'symbol'
    )
    expect(edit).toMatchObject({
      status: 'changed',
      line: 5,
      endLine: 9,
      baseFilePath: 'src/a.ts',
      baseLine: 1,
      baseEndLine: 3
    })
    const old = sym('function', 'f', 'src/old.ts', [2, 4])
    const moved = sym('function', 'f', 'src/new.ts', [10, 12])
    const [mv] = units(side([old]), side([moved]), [
      changed('src/old.ts', [[2, 3, 0, 0]]),
      changed('src/new.ts', [[9, 0, 10, 3]])
    ]).filter((u) => u.kind === 'symbol')
    expect(mv).toMatchObject({
      status: 'moved',
      path: 'src/new.ts',
      baseFilePath: 'src/old.ts',
      baseLine: 2,
      baseEndLine: 4
    })
    const added = units(side([]), side([now]), [changed('src/a.ts', [[0, 0, 5, 5]])]).find((u) => u.kind === 'symbol')
    expect(added).not.toHaveProperty('baseLine')
  })

  it('adds @kind when two units of a file share an id, then ~n in line order', () => {
    const head = [
      sym('interface', 'User', 'src/a.ts', [1, 2]),
      sym('function', 'User', 'src/a.ts', [9, 10], { id: 'second' }),
      sym('function', 'User', 'src/a.ts', [4, 6]),
      sym('function', 'other', 'src/a.ts', [12, 13])
    ]
    const res = units(side([]), side(head), [changed('src/a.ts', [[0, 0, 1, 13]], { status: 'added' })])
    expect(res.filter((u) => u.kind === 'symbol').map((u) => [u.id, u.line])).toEqual([
      ['src/a.ts#User@interface', 1],
      ['src/a.ts#User@function~1', 4],
      ['src/a.ts#User@function~2', 9],
      ['src/a.ts#other', 12]
    ])
  })

  it('writes whitespace in a name or a path as _', () => {
    const route = sym('route', 'GET /api/x', 'src/my routes.ts', [1, 1])
    expect(brief(side([]), side([route]), [changed('src/my routes.ts', [[0, 0, 1, 1]])])).toEqual([
      'src/my_routes.ts#GET_/api/x added'
    ])
  })

  it('uses the base path and chain of a removed symbol', () => {
    const cls = sym('class', 'Old', 'src/a.ts', [1, 9])
    const gone = sym('method', 'gone', 'src/a.ts', [2, 3])
    const res = brief(side([cls, gone], [link(cls, gone, 'contains')]), side([cls]), [
      changed('src/a.ts', [[2, 2, 1, 0]])
    ])
    expect(res).toEqual(['src/a.ts#Old.gone removed'])
  })

  it('flags test code by path and by inline test ranges', () => {
    const inTest = sym('function', 'a', 'src/a.test.ts', [1, 1])
    const inline = sym('function', 'b', 'src/lib.rs', [10, 11])
    const code = sym('function', 'c', 'src/lib.rs', [1, 2])
    const head = {
      ...side([inTest, inline, code]),
      testRanges: new Map([['src/lib.rs', [[8, 20] as [number, number]]]])
    }
    const res = units(side([]), head, [
      changed('src/a.test.ts', [[0, 0, 1, 1]]),
      changed('src/lib.rs', [
        [0, 0, 1, 2],
        [0, 0, 10, 2]
      ])
    ])
    expect(res.map((u) => [u.name, u.test])).toEqual([
      ['a', true],
      ['c', false],
      ['b', true]
    ])
  })
})

describe('changeUnits: files', () => {
  const alpha = sym('function', 'alpha', 'src/a.ts', [3, 5])
  const both = [fileNode('src/a.ts'), alpha]

  it('is silent for a file whose changed lines all lie in changed symbols', () => {
    expect(brief(side(both), side(both), [changed('src/a.ts', [[4, 1, 4, 1]])])).toEqual(['src/a.ts#alpha changed'])
  })

  it('adds a file unit for head lines or base lines outside the changed symbols', () => {
    const expected = ['src/a.ts file', 'src/a.ts#alpha changed']
    expect(
      brief(side(both), side(both), [
        changed('src/a.ts', [
          [0, 0, 1, 1],
          [4, 1, 5, 1]
        ])
      ])
    ).toEqual(expected)
    expect(
      brief(side(both), side(both), [
        changed('src/a.ts', [
          [1, 1, 0, 0],
          [4, 1, 3, 1]
        ])
      ])
    ).toEqual(expected)
  })

  it('makes a file codegraph does not parse one file unit', () => {
    expect(units(side([]), side([]), [changed('docs/a.md', [[1, 1, 1, 2]])])).toEqual([
      { id: 'docs/a.md', kind: 'file', path: 'docs/a.md', status: 'file', test: false }
    ])
  })

  it('makes a file with no hunk and no changed symbol a file unit', () => {
    expect(brief(side([]), side([]), [changed('logo.png', [])])).toEqual(['logo.png file'])
  })

  it('names the symbols of a deleted file by its path, with no file unit when they hold every line', () => {
    const files = [changed('src/a.ts', [[3, 3, 0, 0]], { status: 'deleted' })]
    expect(brief(side(both), side([]), files)).toEqual(['src/a.ts#alpha removed'])
    expect(brief(side([]), side([]), files)).toEqual(['src/a.ts file'])
  })

  it('moves the symbols of a renamed file to the new path', () => {
    const moved = { ...alpha, filePath: 'src/b.ts', id: 'moved' }
    const rename = { status: 'renamed' as const, oldPath: 'src/a.ts' }
    expect(brief(side(both), side([moved]), [changed('src/b.ts', [], rename)])).toEqual(['src/b.ts#alpha moved'])
    expect(brief(side(both), side([moved]), [changed('src/b.ts', [[1, 1, 1, 1]], rename)])).toEqual([
      'src/b.ts file',
      'src/b.ts#alpha moved'
    ])
  })
})
