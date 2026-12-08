import { describe, it, expect } from 'vitest'
import { computeLayout } from './layout.js'
import { applyPositions, cardsInBox, clampToRegion, mergePositions, movable, moveCards } from './positions.js'
import { MILESTONES, NOW, at, issue, merged } from './test-fixtures.js'

const R = 'demo-org/engine'
const a = issue(R, 1, at('alpha'))
const b = issue(R, 2, at('alpha'))
const c = issue(R, 3, at('beta'))
const old = merged(R, 4, 3)
const layout = () =>
  computeLayout({ nodes: [a, b, c, old], edges: [], workstreams: [], now: NOW, milestones: MILESTONES })

describe('clampToRegion', () => {
  it('keeps a card inside its region and never above the top row', () => {
    const r = { x0: 100, x1: 500 }
    expect(clampToRegion({ x: 50, y: -20, w: 80, h: 30 }, r)).toEqual({ x: 100, y: 0 })
    expect(clampToRegion({ x: 480, y: 40, w: 80, h: 30 }, r)).toEqual({ x: 420, y: 40 })
    expect(clampToRegion({ x: 200, y: 40, w: 80, h: 30 }, r)).toEqual({ x: 200, y: 40 })
  })
})

describe('movable', () => {
  it('lets the user drag open cards in a region, never a past card', () => {
    const l = layout()
    expect(movable(l.nodes.get(a.id))).toBe(true)
    expect(movable(l.nodes.get(old.id))).toBe(false)
    expect(movable(undefined)).toBe(false)
  })
})

describe('moveCards', () => {
  it('moves each card by the drag, region-local and clamped to its own region', () => {
    const l = layout()
    const alpha = l.regions.find((r) => r.id === 'alpha')!
    const pa = l.nodes.get(a.id)!
    const pc = l.nodes.get(c.id)!
    const from = new Map([
      [a.id, { x: pa.x, y: pa.y }],
      [c.id, { x: pc.x, y: pc.y }],
      [old.id, { x: 0, y: 0 }]
    ])
    const out = moveCards(l, from, 10, 25)
    expect(out.map((p) => p.id)).toEqual([a.id, c.id])
    expect(out[0]).toEqual({ id: a.id, region: 'alpha', x: Math.round(pa.x + 10 - alpha.x0), y: Math.round(pa.y + 25) })
    expect(out[1].region).toBe('beta')
    // A drag far right stops at the region's right edge; far up stops at the top row.
    const far = moveCards(l, new Map([[a.id, { x: pa.x, y: pa.y }]]), 1e6, -1e6)[0]
    expect(far.x).toBe(Math.round(alpha.x1 - pa.w - alpha.x0))
    expect(far.y).toBe(0)
  })
})

describe('applyPositions', () => {
  it('puts stored places on the placed cards and returns them; skips unknown cards and regions', () => {
    const l = layout()
    const beta = l.regions.find((r) => r.id === 'beta')!
    const moved = applyPositions(l, [
      { id: c.id, region: 'beta', x: 12, y: 300 },
      { id: 'nope', region: 'beta', x: 0, y: 0 },
      { id: a.id, region: 'gone', x: 0, y: 0 }
    ])
    expect(moved.map((p) => p.id)).toEqual([c.id])
    expect(l.nodes.get(c.id)).toMatchObject({ x: beta.x0 + 12, y: 300 })
  })
})

describe('cardsInBox', () => {
  it('takes the movable cards the box touches that pick accepts, sorted', () => {
    const l = layout()
    const pa = l.nodes.get(a.id)!
    const pb = l.nodes.get(b.id)!
    const box = {
      x: Math.min(pa.x, pb.x),
      y: Math.min(pa.y, pb.y),
      w: Math.abs(pa.x - pb.x) + 1,
      h: Math.abs(pa.y - pb.y) + 1
    }
    expect(cardsInBox(l, box, () => true)).toEqual([a.id, b.id].sort())
    expect(cardsInBox(l, box, (id) => id !== b.id)).toEqual([a.id])
    const po = l.nodes.get(old.id)!
    expect(cardsInBox(l, { x: po.x, y: po.y, w: 1, h: 1 }, () => true)).toEqual([])
  })
})

describe('mergePositions', () => {
  it('replaces a card’s stored place with its newest and keeps the rest', () => {
    const stored = [
      { id: 'x', region: 'alpha', x: 1, y: 1 },
      { id: 'y', region: 'alpha', x: 2, y: 2 }
    ]
    const saved = [{ id: 'x', region: 'beta', x: 9, y: 9 }]
    expect(mergePositions(stored, saved)).toEqual([stored[1], saved[0]])
  })
})
