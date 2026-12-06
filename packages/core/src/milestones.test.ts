import { describe, expect, it } from 'vitest'
import { resolveMilestones, type MilestoneInput } from './milestones.js'

const MS = [
  { id: 'closed', name: 'Closed beta' },
  { id: 'open', name: 'Open beta' },
  { id: 'launch', name: 'Launch' }
]

const node = (id: string, workstreams: string[] = [], state: 'open' | 'merged' = 'open') => ({
  id,
  kind: 'change' as const,
  state,
  workstreams
})
/** `from` depends on `to`. */
const needs = (from: string, to: string) => ({ from, to })

const run = (over: Partial<MilestoneInput>) =>
  resolveMilestones({ milestones: MS, nodes: [], streams: [], tags: {}, edges: [], ...over })

describe('resolveMilestones', () => {
  it('resolves nothing when the membrane has no milestones', () => {
    expect(run({ milestones: [], nodes: [node('a')], tags: { a: 'open' } }).size).toBe(0)
  })

  it('own tag wins, over its stream and its links', () => {
    const r = run({
      nodes: [node('a', ['s']), node('b')],
      streams: [{ id: 's' }],
      tags: { a: 'open', s: 'launch' },
      edges: [needs('b', 'a')]
    })
    expect(r.get('a')).toEqual({ id: 'open', source: 'own' })
  })

  it('ignores a tag that names no milestone of the membrane', () => {
    const r = run({ nodes: [node('a')], tags: { a: 'gone' } })
    expect(r.get('a')).toEqual({ id: 'launch', source: 'default' })
  })

  it('takes the tag of the nearest stream up the parent chain, up to the goal', () => {
    const streams = [{ id: 'goal' }, { id: 'mid', parentId: 'goal' }, { id: 'leaf', parentId: 'mid' }]
    const nodes = [node('a', ['leaf']), node('b', ['mid']), node('c', ['leaf'])]
    const r = run({ nodes, streams, tags: { goal: 'launch', mid: 'open' } })
    expect(r.get('a')).toEqual({ id: 'open', source: 'stream', from: 'mid' })
    expect(r.get('b')).toEqual({ id: 'open', source: 'stream', from: 'mid' })
    const r2 = run({ nodes, streams, tags: { goal: 'closed' } })
    expect(r2.get('c')).toEqual({ id: 'closed', source: 'stream', from: 'goal' })
  })

  it('survives a loop in the stream parents', () => {
    const streams = [
      { id: 'x', parentId: 'y' },
      { id: 'y', parentId: 'x' }
    ]
    expect(run({ nodes: [node('a', ['x'])], streams }).get('a')).toEqual({ id: 'launch', source: 'default' })
  })

  it('an untagged item takes the earliest milestone of the open items that need it', () => {
    const r = run({
      nodes: [node('pre'), node('x'), node('y')],
      tags: { x: 'open', y: 'closed' },
      edges: [needs('x', 'pre'), needs('y', 'pre')]
    })
    expect(r.get('pre')).toEqual({ id: 'closed', source: 'needed-by', from: 'y' })
  })

  it('a finished item that needs it does not count; the latest of what it needs follows', () => {
    const r = run({
      nodes: [node('a'), node('done', [], 'merged'), node('p1'), node('p2')],
      tags: { done: 'closed', p1: 'closed', p2: 'open' },
      edges: [needs('done', 'a'), needs('a', 'p1'), needs('a', 'p2')]
    })
    expect(r.get('a')).toEqual({ id: 'open', source: 'needs', from: 'p2' })
  })

  it('needed-by beats needs', () => {
    const r = run({
      nodes: [node('a'), node('up'), node('down')],
      tags: { up: 'launch', down: 'closed' },
      edges: [needs('up', 'a'), needs('a', 'down')]
    })
    expect(r.get('a')).toMatchObject({ id: 'launch', source: 'needed-by', from: 'up' })
  })

  it('passes a milestone along a chain until nothing changes', () => {
    const r = run({
      nodes: [node('top'), node('mid'), node('low')],
      tags: { top: 'closed' },
      edges: [needs('top', 'mid'), needs('mid', 'low')]
    })
    expect(r.get('mid')).toEqual({ id: 'closed', source: 'needed-by', from: 'top' })
    expect(r.get('low')).toEqual({ id: 'closed', source: 'needed-by', from: 'mid' })
  })

  it('an item with no tag and no links takes the last milestone', () => {
    expect(run({ nodes: [node('a')] }).get('a')).toEqual({ id: 'launch', source: 'default' })
  })

  it('terminates on a dependency cycle and still gives every item a milestone', () => {
    const r = run({
      nodes: [node('a'), node('b'), node('c'), node('t')],
      tags: { t: 'open' },
      edges: [needs('a', 'b'), needs('b', 'c'), needs('c', 'a'), needs('t', 'a')]
    })
    for (const id of ['a', 'b', 'c']) expect(r.get(id)).toMatchObject({ id: 'open' })
    const lonely = run({ nodes: [node('a'), node('b')], edges: [needs('a', 'b'), needs('b', 'a')] })
    expect(lonely.get('a')).toEqual({ id: 'launch', source: 'default' })
  })

  it('a tagged item that an earlier milestone needs keeps its tag and shows neededSooner', () => {
    const r = run({
      nodes: [node('lib', ['s']), node('app'), node('later')],
      streams: [{ id: 's' }],
      tags: { s: 'launch', app: 'closed', later: 'launch' },
      edges: [needs('app', 'lib'), needs('later', 'lib')]
    })
    expect(r.get('lib')).toEqual({ id: 'launch', source: 'stream', from: 's', neededSooner: 'closed' })
    const own = run({
      nodes: [node('lib'), node('app')],
      tags: { lib: 'open', app: 'closed' },
      edges: [needs('app', 'lib')]
    })
    expect(own.get('lib')).toEqual({ id: 'open', source: 'own', neededSooner: 'closed' })
  })

  it('no neededSooner when the needing item is in the same or a later milestone, or is finished', () => {
    const r = run({
      nodes: [node('lib'), node('same'), node('fin', [], 'merged')],
      tags: { lib: 'open', same: 'open', fin: 'closed' },
      edges: [needs('same', 'lib'), needs('fin', 'lib')]
    })
    expect(r.get('lib')).toEqual({ id: 'open', source: 'own' })
  })
})
