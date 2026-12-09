import { describe, it, expect } from 'vitest'
import { canvasVisibility, textFocus } from './focus.js'
import { NOW, issue } from './test-fixtures.js'

const R = 'demo-org/engine'
const a = issue(R, 1, { title: 'Parser rewrite', workstreams: ['w'], concept: { repo: R, page: 'parser.md' } })
const b = issue(R, 2, { title: 'Parser tests', concept: { none: true } })
const c = issue(R, 3, { title: 'Docs', state: 'closed', workstreams: ['w'] })
const nodes = [a, b, c]
const ctx = { now: NOW }

describe('focus sets', () => {
  it('a text focus takes what the search matches; blank text is no focus', () => {
    expect(textFocus({ text: '  ' }, nodes, ctx)).toBeNull()
    expect(textFocus({ text: 'parser' }, nodes, ctx)).toEqual(new Set([a.id, b.id]))
  })
})

describe('canvasVisibility', () => {
  it('dims what lies outside the picked focus or the search and keeps it drawn', () => {
    const v = canvasVisibility(nodes, { showClosed: true }, ctx, new Set([a.id, c.id]))
    expect(v.visible).toEqual(new Set([a.id, b.id, c.id]))
    expect(v.dimmed).toEqual(new Set([b.id]))
    const t = canvasVisibility(nodes, { text: 'docs', showClosed: true }, ctx, null)
    expect(t.visible.size).toBe(3)
    expect(t.dimmed).toEqual(new Set([a.id, b.id]))
  })

  it('still hides by a filter; nothing dims without a focus', () => {
    const other = issue('demo-org/web', 4, { title: 'Web' })
    const v = canvasVisibility([...nodes, other], { repos: [R], showClosed: true }, ctx, null)
    expect(v.visible).toEqual(new Set([a.id, b.id, c.id]))
    expect(v.focus).toBeNull()
    expect(v.dimmed.size).toBe(0)
  })

  it('hides closed work by default, except what the search matches', () => {
    expect(canvasVisibility(nodes, {}, ctx, null).visible).toEqual(new Set([a.id, b.id]))
    const t = canvasVisibility(nodes, { text: 'docs' }, ctx, null)
    expect(t.visible).toEqual(new Set([a.id, b.id, c.id]))
    expect(t.dimmed).toEqual(new Set([a.id, b.id]))
    expect(canvasVisibility(nodes, { text: 'parser' }, ctx, null).visible).toEqual(new Set([a.id, b.id]))
  })
})
