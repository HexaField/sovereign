import { describe, expect, it } from 'vitest'
import { createGround, delaunay } from './ground.js'

describe('ground surface', () => {
  it('is a plane at groundZ with no spot', () => {
    expect(createGround([], 0.25).heightAt(3, 4)).toBe(0.25)
  })

  it('interpolates linearly between spots', () => {
    const g = createGround(
      [
        { x: 0, y: 0, z: 0 },
        { x: 10, y: 0, z: 1 },
        { x: 0, y: 10, z: 2 },
        { x: 10, y: 10, z: 3 }
      ],
      0
    )
    // The surface z = 0.1 x + 0.2 y is exact on all four, so any triangulation gives it back
    expect(g.heightAt(5, 5)).toBeCloseTo(1.5)
    expect(g.heightAt(2, 7)).toBeCloseTo(1.6)
    expect(g.heightAt(10, 10)).toBeCloseTo(3)
  })

  it('returns the nearest spot outside the spots', () => {
    const g = createGround(
      [
        { x: 0, y: 0, z: 1 },
        { x: 10, y: 0, z: 2 },
        { x: 0, y: 10, z: 3 }
      ],
      0
    )
    expect(g.heightAt(-5, -5)).toBe(1)
    expect(g.heightAt(30, 1)).toBe(2)
    expect(g.heightAt(1, 40)).toBe(3)
  })

  it('works with one spot, two spots and collinear spots (no triangle)', () => {
    expect(createGround([{ x: 1, y: 1, z: 7 }], 0).heightAt(50, 50)).toBe(7)
    const line = createGround(
      [
        { x: 0, y: 0, z: 1 },
        { x: 1, y: 0, z: 2 },
        { x: 2, y: 0, z: 3 }
      ],
      0
    )
    expect(delaunay(line.spots)).toEqual([])
    expect(line.heightAt(1.9, 5)).toBe(3)
  })

  it('triangulates a square into two triangles', () => {
    const tris = delaunay([
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 }
    ])
    expect(tris).toHaveLength(2)
  })
})
