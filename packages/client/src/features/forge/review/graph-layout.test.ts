import { describe, expect, it } from 'vitest'
import { layoutGraph, type LayoutBox } from './graph-layout.js'
import { visibleGraph } from './review-model.js'
import { structure } from './review-fixture.js'

const inside = (a: LayoutBox, b: LayoutBox) =>
  a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w + 0.5 && a.y + a.h <= b.y + b.h + 0.5
const apart = (a: LayoutBox, b: LayoutBox) =>
  a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y

describe('layoutGraph', () => {
  const graph = visibleGraph(structure.graph, { tests: true, units: null })

  it('nests folder, file, holder and symbol, and routes every link', async () => {
    const laid = await layoutGraph(graph)
    const box = (id: string) => laid.boxes.find((b) => b.id === id)!
    expect(box('dir:src').type).toBe('dir')
    expect(box('file:src/store.ts').type).toBe('file')
    expect(box('Store').type).toBe('holder')
    expect(box('save').type).toBe('symbol')
    expect(inside(box('file:src/store.ts'), box('dir:src'))).toBe(true)
    expect(inside(box('Store'), box('file:src/store.ts'))).toBe(true)
    expect(inside(box('save'), box('Store'))).toBe(true)
    expect(inside(box('trim'), box('file:src/util/text.ts'))).toBe(true)
    expect(apart(box('save'), box('load'))).toBe(true)
    expect(laid.lines).toHaveLength(graph.edges.length)
    for (const line of laid.lines) expect(line.points.length).toBeGreaterThanOrEqual(2)
    for (const b of laid.boxes) {
      expect(b.x + b.w).toBeLessThanOrEqual(laid.width + 0.5)
      expect(b.y + b.h).toBeLessThanOrEqual(laid.height + 0.5)
    }
    // Holders are drawn before what they hold.
    const order = laid.boxes.map((b) => b.id)
    expect(order.indexOf('Store')).toBeLessThan(order.indexOf('save'))
  })

  it('starts and ends a link on its own boxes', async () => {
    const laid = await layoutGraph(graph)
    const touches = ([x, y]: [number, number], b: LayoutBox) =>
      x >= b.x - 1 && x <= b.x + b.w + 1 && y >= b.y - 1 && y <= b.y + b.h + 1
    for (const { edge, points } of laid.lines) {
      expect(touches(points[0], laid.boxes.find((b) => b.id === edge.source)!)).toBe(true)
      expect(touches(points[points.length - 1], laid.boxes.find((b) => b.id === edge.target)!)).toBe(true)
    }
  })

  it('packs unlinked folders without overlap', async () => {
    const alone = graph.symbols.map((s, i) => ({ ...s, parent: undefined, filePath: `d${i}/f.ts` }))
    const laid = await layoutGraph({ symbols: alone, edges: [] })
    const dirs = laid.boxes.filter((b) => b.type === 'dir')
    expect(dirs).toHaveLength(alone.length)
    for (const [i, a] of dirs.entries()) for (const b of dirs.slice(i + 1)) expect(apart(a, b)).toBe(true)
    expect(laid.width).toBeGreaterThan(dirs[0].w * 2)
  })

  it('lays out nothing as nothing', async () => {
    expect(await layoutGraph({ symbols: [], edges: [] })).toEqual({ boxes: [], lines: [], width: 0, height: 0 })
  })
})
