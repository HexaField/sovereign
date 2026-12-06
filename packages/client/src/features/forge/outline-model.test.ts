import { describe, expect, it } from 'vitest'
import type { ConceptTree, WorkNode } from '@sovereign/core'
import { conceptPages } from './concept-model.js'
import { itemCount, outlineLines, outlineText, priorityOrder, type OutlineInput } from './outline-model.js'
import { change, edge, iso, merged, stream, task } from './test-fixtures.js'

const goal = stream('g', 'Beta')
const sync = stream('s', 'Sync', { parentId: 'g' })
const auth = stream('a', 'Auth', { parentId: 'g' })

const base = (nodes: WorkNode[], over: Partial<OutlineInput> = {}): OutlineInput => ({
  axis: 'goals',
  nodes,
  shown: new Set(nodes.map((n) => n.id)),
  edges: [],
  streams: [goal, sync, auth],
  pages: [],
  openFolds: new Set(),
  ...over
})

const work = [
  change('org/app', 1705, { workstreams: ['s'], label: 'Send local links', updatedAt: iso(1) }),
  task('t1', { workstreams: ['s'], updatedAt: iso(3) }),
  merged('org/app', 1600, 4, { workstreams: ['s'] }),
  merged('org/app', 1601, 5, { workstreams: ['s'] }),
  change('org/we', 472, { workstreams: ['a'], state: 'draft' })
]

describe('outlineLines, goals', () => {
  it('lists goal, streams and items in tree order with branch drawing', () => {
    const lines = outlineLines(base(work))
    expect(lines.map((l) => l.pre + l.name)).toEqual([
      'Beta',
      '├── Auth',
      '│   └── Change 472',
      '└── Sync',
      '    ├── Send local links',
      '    ├── Task t1',
      '    └── Done (2)'
    ])
  })

  it('shows refs, rolled-up state and done/total', () => {
    const lines = outlineLines(base(work))
    expect(lines.find((l) => l.key === work[0].id)!.right).toBe('In review (#1705)')
    expect(lines.find((l) => l.key === work[4].id)!.right).toBe('Draft (we#472)')
    expect(lines.find((l) => l.key === 's')!.right).toBe('In progress 2/4')
    expect(lines[0].right).toBe('In progress 2/5')
  })

  it('opens a fold to show the done items', () => {
    const lines = outlineLines(base(work, { openFolds: new Set(['s']) }))
    const fold = lines.findIndex((l) => l.kind === 'fold')
    expect(lines[fold].open).toBe(true)
    expect(lines.slice(fold + 1).map((l) => l.name)).toEqual(['Change 1600', 'Change 1601'])
    expect(lines[fold + 1].state).toBe('Done')
  })

  it('applies the filters: hidden items and the streams left empty drop out', () => {
    const shown = new Set([work[4].id])
    const lines = outlineLines(base(work, { shown }))
    expect(lines.map((l) => l.name)).toEqual(['Beta', 'Auth', 'Change 472'])
    expect(itemCount(lines)).toBe(1)
  })

  it('puts items of no drawn stream under "Not in a tree"', () => {
    const lines = outlineLines(base([task('x')]))
    expect(lines.map((l) => l.name)).toEqual(['Not in a tree', 'Task x'])
  })

  it('names the milestone of an item', () => {
    const n = task('m', {
      workstreams: ['s'],
      milestone: { id: 'beta', source: 'own' }
    })
    const lines = outlineLines(base([n], { milestones: [{ id: 'beta', name: 'Open beta' }] }))
    const item = lines.find((l) => l.kind === 'item')!
    expect(item.milestone).toBe('Open beta')
    expect(item.right).toBe('Not started · Open beta')
  })

  it('links a task to its pull request refs', () => {
    const pr = change('org/app', 9, { workstreams: ['s'] })
    const t = task('p', { workstreams: ['s'] })
    const lines = outlineLines(base([pr, t, change('org/app', 10)], { edges: [edge(t, pr, 'plans')] }))
    expect(lines.find((l) => l.key === t.id)!.right).toBe('Not started (#9)')
  })
})

describe('priorityOrder', () => {
  it('orders by region, then x, then y; unplaced nodes follow, newest first', () => {
    const a = task('a', { updatedAt: iso(9) })
    const b = task('b', { updatedAt: iso(8) })
    const c = task('c', { updatedAt: iso(7) })
    const d = task('d', { updatedAt: iso(1) })
    const ms = [
      { id: 'one', name: 'One' },
      { id: 'two', name: 'Two' }
    ]
    const positions = [
      { id: a.id, region: 'two', x: 0, y: 0 },
      { id: b.id, region: 'one', x: 50, y: 0 },
      { id: c.id, region: 'one', x: 10, y: 5 }
    ]
    expect(priorityOrder([a, b, c, d], positions, ms).map((n) => n.id)).toEqual([c.id, b.id, a.id, d.id])
  })

  it('falls back to the update order with no positions', () => {
    const old = task('old', { updatedAt: iso(9) })
    const fresh = task('fresh', { updatedAt: iso(1) })
    expect(priorityOrder([old, fresh]).map((n) => n.id)).toEqual([fresh.id, old.id])
  })

  it('ranks the open items of the outline in that order', () => {
    const lines = outlineLines(base(work, { openFolds: new Set(['s']) }))
    expect(lines.find((l) => l.key === work[0].id)!.rank).toBe(1)
    expect(lines.find((l) => l.key === 'task:t1')!.rank).toBeGreaterThan(1)
    expect(lines.find((l) => l.key === work[2].id)!.rank).toBeUndefined()
  })
})

describe('outlineLines, concepts', () => {
  const trees: ConceptTree[] = [
    {
      repo: 'org/app',
      ref: 'x',
      pages: [
        { id: 'README.md', title: 'Overview', parent: null },
        { id: 'sync.md', title: 'Sync', parent: 'README.md' },
        { id: 'auth.md', title: 'Auth', parent: 'README.md' }
      ]
    }
  ]
  const at = (page: string) => ({ repo: 'org/app', page })
  const nodes = [
    task('a', { concept: at('sync.md') }),
    task('b', { concept: at('auth.md'), state: 'done' }),
    task('c', { concept: { none: true } }),
    task('d')
  ]

  it('lists pages in index order with their items, and the two special groups last', () => {
    const lines = outlineLines(base(nodes, { axis: 'concepts', pages: conceptPages(trees) }))
    expect(lines.map((l) => l.pre + l.name)).toEqual([
      'Overview',
      '├── Sync',
      '│   └── Task a',
      '└── Auth',
      '    └── Done (1)',
      'Not in the mental models',
      '└── Task c',
      'Not placed yet',
      '└── Task d'
    ])
    expect(lines[0].right).toBe('In progress 1/2')
  })
})

describe('outlineText', () => {
  it('writes the tree with dotted leaders to the width', () => {
    const text = outlineText('State of affairs', 'Demo', outlineLines(base(work)))
    const rows = text.split('\n')
    expect(rows[0]).toBe('State of affairs — Demo')
    expect(rows[1]).toBe('│')
    const send = rows.find((r) => r.includes('Send local links'))!
    expect(send).toMatch(/^ {4}├── Send local links \.+ In review \(#1705\)$/)
    expect(send.length).toBe(78)
    expect(rows[rows.length - 1]).toBe('    └── Done (2)')
  })

  it('cuts a name that does not fit', () => {
    const long = task('l', { workstreams: ['s'], label: 'x'.repeat(100) })
    const text = outlineText('T', 'S', outlineLines(base([long])))
    const row = text.split('\n').find((r) => r.includes('…'))!
    expect(row.length).toBe(78)
    expect(row.endsWith('Not started')).toBe(true)
  })
})
