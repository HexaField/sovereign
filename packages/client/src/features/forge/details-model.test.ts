import { describe, expect, it } from 'vitest'
import { canDepend, dependencyCandidates, dependsOn, milestoneSource, neededBy } from './details-model.js'
import { change, edge, stream, task } from './test-fixtures.js'

describe('milestoneSource', () => {
  it('says the milestone is its own tag, or names the stream it comes from', () => {
    const streams = [stream('s1', 'Auth')]
    expect(milestoneSource({ id: 'open', source: 'own' }, streams)).toBe('own tag')
    expect(milestoneSource({ id: 'open', source: 'stream', from: 's1' }, streams)).toBe('from Auth')
    expect(milestoneSource({ id: 'open', source: 'stream', from: 'gone' }, streams)).toBe('from its stream')
  })
})

describe('dependencies', () => {
  const a = task('a')
  const b = task('b')
  const c = task('c')
  const d = task('d', { title: 'Write the docs' })
  const edges = [edge(a, b, 'depends-on', { source: 'user' }), edge(b, c, 'depends-on'), edge(a, d, 'related')]
  const nodes = [a, b, c, d]
  const map = new Map(nodes.map((n) => [n.id, n]))

  it('lists prerequisites and what needs the node, marking the user-added ones removable', () => {
    expect(dependsOn(a.id, edges, map).map((x) => [x.id, x.removable])).toEqual([[b.id, true]])
    expect(dependsOn(b.id, edges, map).map((x) => [x.id, x.removable])).toEqual([[c.id, false]])
    expect(neededBy(b.id, edges, map).map((x) => x.node?.id)).toEqual([a.id])
    expect(neededBy(a.id, edges, map)).toEqual([])
  })

  it('refuses a prerequisite that would close a loop, at any distance', () => {
    expect(canDepend(c.id, a.id, edges)).toBe(false) // c -> a -> b -> c
    expect(canDepend(c.id, b.id, edges)).toBe(false)
    expect(canDepend(b.id, a.id, edges)).toBe(false)
    expect(canDepend(a.id, c.id, edges)).toBe(true) // already needed through b, but no loop
    expect(canDepend(d.id, a.id, edges)).toBe(true)
    expect(canDepend(a.id, a.id, edges)).toBe(false)
    expect(canDepend(a.id, b.id, edges)).toBe(false) // already there
  })

  it('offers only matching nodes that close no loop', () => {
    expect(dependencyCandidates(c.id, 'docs', nodes, edges).map((n) => n.id)).toEqual([d.id])
    expect(dependencyCandidates(a.id, 'docs', nodes, edges).map((n) => n.id)).toEqual([d.id])
    expect(dependencyCandidates(a.id, '', nodes, edges)).toEqual([])
  })

  it('matches a ref and a label, and leaves out cancelled work', () => {
    const p = change('org/app', 77, { label: 'Sign in flow' })
    const x = task('x', { state: 'cancelled', title: 'Sign in old' })
    expect(dependencyCandidates(a.id, '#77', [p, x], []).map((n) => n.id)).toEqual([p.id])
    expect(dependencyCandidates(a.id, 'sign in', [p, x], []).map((n) => n.id)).toEqual([p.id])
  })
})
