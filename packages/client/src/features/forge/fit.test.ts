import { describe, it, expect } from 'vitest'
import type { WorkNode } from '@sovereign/core'
import { computeLayout } from './layout.js'
import { buildScene, focusBounds } from './scene.js'
import { fitView, worldToScreen } from './viewport.js'
import { MILESTONES, NOW, at, issue, merged, stream } from './test-fixtures.js'

const R = 'demo-org/shop'

/** Two open items in Alpha and Launch, and two past items a week and two back. */
function shop() {
  const nodes: WorkNode[] = [
    merged(R, 1, 7),
    merged(R, 2, 13),
    issue(R, 3, { ...at('alpha'), title: 'Hold stock' }),
    issue(R, 4, { ...at('launch'), title: 'Bundle prices' })
  ]
  const layout = computeLayout({ nodes, edges: [], workstreams: [], now: NOW, milestones: MILESTONES })
  const scene = (dimmed: string[] = [], scale = 1) =>
    buildScene(layout, new Map(nodes.map((n) => [n.id, n])), new Set(nodes.map((n) => n.id)), new Set(dimmed), scale)
  return { nodes, layout, scene }
}

describe('Fit frames the open work', () => {
  it('leaves the past out and spans each region holding work, headers included', () => {
    const { nodes, layout, scene } = shop()
    const past = layout.nodes.get(nodes[1].id)!
    expect(past.x + past.w).toBeLessThan(0)
    const b = focusBounds(scene())
    expect(b.minX).toBeGreaterThanOrEqual(0)
    const alpha = layout.regions.find((r) => r.id === 'alpha')!
    const launch = layout.regions.find((r) => r.id === 'launch')!
    expect(b.minX).toBe(alpha.x0)
    expect(b.maxX).toBe(launch.x1)
    const card = layout.nodes.get(nodes[2].id)!
    expect(b.minY).toBe(card.y)
    expect(b.maxY).toBe(card.y + card.h)
  })

  it('also leaves the past out when zoomed out to its bands', () => {
    const { scene } = shop()
    const s = scene([], 0.1)
    expect(s.collapsed.bands.length).toBeGreaterThan(0)
    expect(focusBounds(s).minX).toBeGreaterThanOrEqual(0)
  })

  it('with a focus, frames only the regions of the cards in focus', () => {
    const { nodes, layout, scene } = shop()
    const b = focusBounds(scene([nodes[3].id]))
    const alpha = layout.regions.find((r) => r.id === 'alpha')!
    expect(b).toMatchObject({ minX: alpha.x0, maxX: alpha.x1 })
  })

  it('falls back to the past when nothing open is in focus', () => {
    const { nodes, scene } = shop()
    const b = focusBounds(scene([nodes[2].id, nodes[3].id]))
    expect(b.minX).toBeLessThan(0)
    expect(b.maxX).toBeLessThan(0)
  })

  it('counts tree cards as open work', () => {
    const nodes = [merged(R, 1, 30), issue(R, 3, { ...at('beta'), workstreams: ['s'] })]
    const layout = computeLayout({
      nodes,
      edges: [],
      workstreams: [stream('s', 'Search')],
      now: NOW,
      milestones: MILESTONES
    })
    const s = buildScene(layout, new Map(nodes.map((n) => [n.id, n])), new Set(nodes.map((n) => n.id)), new Set(), 1)
    const beta = layout.regions.find((r) => r.id === 'beta')!
    expect(focusBounds(s)).toMatchObject({ minX: beta.x0, maxX: beta.x1 })
  })
})

describe('fitView', () => {
  it('fills the width below the header band, held to the top', () => {
    const v = fitView({ minX: 100, maxX: 2100, minY: 50, maxY: 250 }, 1032, 800, 40, 16)
    expect(v.scale).toBe(0.5)
    expect(worldToScreen(v, 100, 50)).toEqual({ x: 16, y: 56 })
    expect(worldToScreen(v, 2100, 250).x).toBe(1016)
  })

  it('never zooms past full detail, and centres what is small across', () => {
    const v = fitView({ minX: 0, maxX: 200, minY: 0, maxY: 44 }, 1000, 800, 40, 16)
    expect(v.scale).toBe(1)
    expect(worldToScreen(v, 0, 0)).toEqual({ x: 400, y: 56 })
  })

  it('fits a tall rectangle by its height', () => {
    const v = fitView({ minX: 0, maxX: 100, minY: 0, maxY: 2000 }, 1000, 1040, 40, 0)
    expect(v.scale).toBe(0.5)
  })
})
