import { describe, it, expect } from 'vitest'
import { canvasVisibility, conceptFocus, intersectFocus, textFocus } from './focus.js'
import { NOW, issue, stream } from './test-fixtures.js'

const R = 'demo-org/engine'
const a = issue(R, 1, { title: 'Parser rewrite', workstreams: ['w'], concept: { repo: R, page: 'parser.md' } })
const b = issue(R, 2, { title: 'Parser tests', concept: { none: true } })
const c = issue(R, 3, { title: 'Docs', state: 'closed', workstreams: ['w'] })
const nodes = [a, b, c]
const streams = [stream('w', 'Parsing')]
const ctx = { now: NOW }

describe('focus sets', () => {
  it('a concept focus takes the nodes placed under a picked page; none picked is no focus', () => {
    expect(conceptFocus({}, nodes)).toBeNull()
    expect(conceptFocus({ concepts: [`${R}:parser.md`] }, nodes)).toEqual(new Set([a.id]))
  })

  it('a text focus takes what the search matches; blank text is no focus', () => {
    expect(textFocus({ text: '  ' }, nodes, ctx)).toBeNull()
    expect(textFocus({ text: 'parser' }, nodes, ctx)).toEqual(new Set([a.id, b.id]))
  })

  it('intersects the focuses that apply', () => {
    expect(intersectFocus(null, null)).toBeNull()
    expect(intersectFocus(new Set(['x', 'y']), null, new Set(['y', 'z']))).toEqual(new Set(['y']))
  })
})

describe('canvasVisibility', () => {
  it('dims what lies outside a stream, concept or text focus and keeps it drawn', () => {
    const v = canvasVisibility(nodes, [], streams, { workstreams: ['w'], epicNeighbours: false }, ctx)
    expect(v.visible).toEqual(new Set([a.id, b.id, c.id]))
    expect(v.dimmed).toEqual(new Set([b.id]))
    const t = canvasVisibility(nodes, [], streams, { text: 'docs' }, ctx)
    expect(t.visible.size).toBe(3)
    expect(t.dimmed).toEqual(new Set([a.id, b.id]))
  })

  it('still hides by state; nothing dims without a focus', () => {
    const v = canvasVisibility(nodes, [], streams, { states: ['open'] }, ctx)
    expect(v.visible).toEqual(new Set([a.id, b.id]))
    expect(v.focus).toBeNull()
    expect(v.dimmed.size).toBe(0)
  })
})
