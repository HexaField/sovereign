import { describe, expect, it } from 'vitest'
import type { ConceptTree } from '@sovereign/core'
import { change, task } from './test-fixtures.js'
import {
  CONCEPT_NONE,
  CONCEPT_UNPLACED,
  conceptButtonLabel,
  conceptChoices,
  conceptFocus,
  conceptFromValue,
  conceptRows,
  conceptValue,
  intersectFocus,
  parseAxis,
  toggleConcept
} from './concept-model.js'

const trees: ConceptTree[] = [
  {
    repo: 'org/app',
    ref: 'abc',
    pages: [
      { id: 'README.md', title: 'Overview', parent: null },
      { id: 'sync.md', title: 'Sync', parent: 'README.md' },
      { id: 'sync/peers.md', title: 'Peers', parent: 'sync.md' },
      { id: 'auth.md', title: 'Auth', parent: 'README.md' }
    ]
  }
]
const at = (page: string) => ({ repo: 'org/app', page })

const nodes = [
  task('a', { concept: at('sync/peers.md') }),
  task('b', { concept: at('sync.md') }),
  task('c', { concept: at('auth.md'), state: 'done' }),
  task('d', { concept: { none: true } }),
  task('e'),
  change('org/app', 1, { concept: at('auth.md') })
]

describe('axis', () => {
  it('defaults to goals', () => {
    expect(parseAxis(null)).toBe('goals')
    expect(parseAxis('concepts')).toBe('concepts')
    expect(parseAxis('x')).toBe('goals')
  })
})

describe('conceptRows', () => {
  it('lists pages in index order with counts over each subtree, then the special rows', () => {
    const rows = conceptRows(trees, nodes)
    expect(rows.map((r) => [r.title, r.depth, r.open, r.all])).toEqual([
      ['Overview', 0, 3, 4],
      ['Sync', 1, 2, 2],
      ['Peers', 2, 1, 1],
      ['Auth', 1, 1, 2],
      ['Not in the mental models', 0, 1, 1],
      ['Not placed yet', 0, 1, 1]
    ])
    expect(rows.filter((r) => r.special).map((r) => r.key)).toEqual([CONCEPT_NONE, CONCEPT_UNPLACED])
  })

  it('leaves out a special row with nothing in it', () => {
    expect(conceptRows(trees, [task('a', { concept: at('sync.md') })]).some((r) => r.special)).toBe(false)
  })
})

describe('conceptFocus', () => {
  it('is null with no pick', () => {
    expect(conceptFocus({}, trees, nodes)).toBeNull()
  })

  it('takes the picked page and everything below it', () => {
    const f = conceptFocus({ concepts: ['org/app:sync.md'] }, trees, nodes)!
    expect([...f].sort()).toEqual(['task:a', 'task:b'])
  })

  it('takes several picks and the special keys', () => {
    const f = conceptFocus({ concepts: ['org/app:auth.md', CONCEPT_NONE, CONCEPT_UNPLACED] }, trees, nodes)!
    expect([...f].sort()).toEqual([nodes[5].id, 'task:c', 'task:d', 'task:e'].sort())
  })

  it('toggles a pick on and off', () => {
    const on = toggleConcept({ dim: true }, 'k')
    expect(on).toEqual({ dim: true, concepts: ['k'] })
    expect(toggleConcept(toggleConcept(on, 'j'), 'k').concepts).toEqual(['j'])
    expect(toggleConcept(on, 'k')).toEqual({ dim: true })
  })

  it('intersects two focuses', () => {
    expect(intersectFocus(null, null)).toBeNull()
    expect(intersectFocus(new Set(['a']), null)).toEqual(new Set(['a']))
    expect(intersectFocus(new Set(['a', 'b']), new Set(['b', 'c']))).toEqual(new Set(['b']))
  })
})

describe('the select', () => {
  it('names pages by their path below the root, the repo only when there are several trees', () => {
    expect(conceptChoices(trees).map((c) => c.label)).toEqual(['Overview', 'Sync', 'Sync › Peers', 'Auth'])
    const other: ConceptTree = { repo: 'org/web', ref: 'def', pages: [{ id: 'README.md', title: 'Web', parent: null }] }
    expect(conceptChoices([...trees, other]).map((c) => c.label)).toEqual([
      'org/app › Overview',
      'org/app › Sync',
      'org/app › Sync › Peers',
      'org/app › Auth',
      'org/web › Web'
    ])
  })

  it('round-trips a node concept through the select value', () => {
    expect(conceptValue(nodes[0])).toBe('org/app:sync/peers.md')
    expect(conceptValue(nodes[3])).toBe(CONCEPT_NONE)
    expect(conceptValue(nodes[4])).toBe('')
    expect(conceptFromValue('org/app:sync/peers.md', trees)).toEqual(at('sync/peers.md'))
    expect(conceptFromValue(CONCEPT_NONE, trees)).toEqual({ none: true })
    expect(conceptFromValue('', trees)).toBeNull()
  })
})

describe('conceptButtonLabel', () => {
  it('counts the picks', () => {
    expect(conceptButtonLabel({})).toBe('Concepts')
    expect(conceptButtonLabel({ concepts: [] })).toBe('Concepts')
    expect(conceptButtonLabel({ concepts: ['a', 'b'] })).toBe('Concepts (2 picked)')
  })
})
