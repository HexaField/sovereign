import { describe, it, expect } from 'vitest'
import type { WorkNode } from '@sovereign/core'
import { computeLayout } from './layout.js'
import { computeRuler, isConflict } from './ruler.js'
import { buildScene } from './scene.js'
import { MILESTONES, NOW, at, edge, issue, stream } from './test-fixtures.js'

const R = 'demo-org/engine'
const goal = stream('g', 'Goal')
const sub = stream('s', 'Sub', { parentId: 'g' })
const other = stream('h', 'Other goal')
const a = issue(R, 1, { ...at('alpha'), workstreams: ['s'] })
const b = issue(R, 2, at('launch'))
const c = issue(R, 3, at('beta'))
const d = issue(R, 4, { ...at('beta'), workstreams: ['h'] })
const done = issue(R, 5, { ...at('alpha'), state: 'closed' })
const nodes = [a, b, c, d, done]
const edges = [edge(a, b, 'depends-on')]

function ruler(dimmed: WorkNode[] = [], positions = [{ id: c.id, region: 'alpha', x: 0, y: 400 }]) {
  const layout = computeLayout({
    nodes,
    edges,
    workstreams: [goal, sub, other],
    now: NOW,
    milestones: MILESTONES,
    positions
  })
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const scene = buildScene(layout, byId, new Set(byId.keys()), new Set(dimmed.map((n) => n.id)), 1)
  return { layout, byId, r: computeRuler(scene) }
}

describe('isConflict', () => {
  it('holds when a prerequisite sits right of the card that needs it, both unfinished', () => {
    const { layout, byId } = ruler()
    expect(isConflict(edges[0], layout.nodes, byId)).toBe(true)
    expect(isConflict(edge(b, a, 'depends-on'), layout.nodes, byId)).toBe(false)
    expect(isConflict(edge(a, b, 'references'), layout.nodes, byId)).toBe(false)
    expect(isConflict(edge(a, done, 'depends-on'), layout.nodes, byId)).toBe(false)
  })
})

describe('computeRuler', () => {
  it('counts goals, cards before a prerequisite and cards outside their milestone', () => {
    const { r } = ruler()
    expect(r.goals).toBe(2)
    expect([...r.late]).toEqual([a.id])
    expect(r.outside).toBe(1)
  })

  it('numbers the open cards in each region left to right, skipping done work', () => {
    const { layout, r } = ruler()
    expect(r.priority.has(done.id)).toBe(false)
    const alpha = [...layout.nodes.values()]
      .filter((p) => p.region === 'alpha' && r.priority.has(p.id))
      .sort((x, y) => r.priority.get(x.id)! - r.priority.get(y.id)!)
    expect(alpha.map((p) => p.id).sort()).toEqual([a.id, c.id].sort())
    expect(alpha.map((p) => r.priority.get(p.id))).toEqual(alpha.map((_, i) => i + 1))
    for (let i = 1; i < alpha.length; i++) expect(alpha[i].x).toBeGreaterThanOrEqual(alpha[i - 1].x)
    expect(r.inFocus.get('alpha')).toBe(alpha.length)
    expect(r.inFocus.get('launch')).toBe(1)
  })

  it('covers only the cards in focus', () => {
    const { r } = ruler([b, c, d])
    expect(r.goals).toBe(1)
    expect(r.late.size).toBe(0)
    expect(r.outside).toBe(0)
    expect(r.priority.has(b.id)).toBe(false)
    expect(r.inFocus.get('launch')).toBeUndefined()
  })
})
