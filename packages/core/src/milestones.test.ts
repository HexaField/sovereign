import { describe, expect, it } from 'vitest'
import { resolveMilestones, type MilestoneInput } from './milestones.js'

const MS = [
  { id: 'closed', name: 'Closed beta' },
  { id: 'open', name: 'Open beta' },
  { id: 'launch', name: 'Launch' }
]

const node = (id: string, workstreams: string[] = []) => ({ id, workstreams })

const run = (over: Partial<MilestoneInput>) =>
  resolveMilestones({ milestones: MS, nodes: [], streams: [], tags: {}, ...over })

describe('resolveMilestones', () => {
  it('resolves nothing when the membrane has no milestones', () => {
    expect(run({ milestones: [], nodes: [node('a')], tags: { a: 'open' } }).size).toBe(0)
  })

  it('own tag wins over its stream', () => {
    const r = run({ nodes: [node('a', ['s'])], streams: [{ id: 's' }], tags: { a: 'open', s: 'launch' } })
    expect(r.get('a')).toEqual({ id: 'open', source: 'own' })
  })

  it('ignores a tag that names no milestone of the membrane: the node is untagged', () => {
    expect(run({ nodes: [node('a')], tags: { a: 'gone' } }).has('a')).toBe(false)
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
    expect(run({ nodes: [node('a', ['x'])], streams }).has('a')).toBe(false)
  })

  it('an item with no own tag and no tagged stream is untagged, even when the last milestone exists', () => {
    const r = run({ nodes: [node('a'), node('b', ['s'])], streams: [{ id: 's' }] })
    expect(r.size).toBe(0)
  })
})
