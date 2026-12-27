import { describe, expect, it } from 'vitest'
import { project, type CameraPose, type ImageSize } from './camera.js'
import { rasterise } from './raster.js'
import { makeScene, mismatchesAwayFromEdges, trace, type TestBox } from './testing/scene-builders.js'

const SQUARE: ImageSize = { widthPx: 200, heightPx: 200 }
const LOOK_ALONG_Y: CameraPose = { position: [0, 0, 0], yaw: 0, pitch: 0, roll: 0, focalPx: 100, k1: 0 }
const deg = Math.PI / 180

/** Pixels (x, y) that carry a triangle. */
function covered(tri: Int32Array, size: ImageSize): [number, number][] {
  const out: [number, number][] = []
  tri.forEach((t, i) => {
    if (t >= 0) out.push([i % size.widthPx, Math.floor(i / size.widthPx)])
  })
  return out
}

describe('rasteriser: a box from a known camera', () => {
  it('a frontal box covers exactly the pixels of its projected rectangle', () => {
    // The front face is at y = 10 and spans x and z from -1 to 1: pixels 90..110 on both axes (centre 100, f = 100)
    const scene = makeScene([{ id: 'box', min: [-1, 10, -1], max: [1, 12, 1] }])
    const r = rasterise(scene, LOOK_ALONG_Y, SQUARE)
    const px = covered(r.triangle, SQUARE)
    expect(px.length).toBe(20 * 20)
    expect(Math.min(...px.map((p) => p[0]))).toBe(90)
    expect(Math.max(...px.map((p) => p[0]))).toBe(109)
    expect(Math.min(...px.map((p) => p[1]))).toBe(90)
    expect(Math.max(...px.map((p) => p[1]))).toBe(109)
    // depth is the distance along the view direction: the front face
    expect(r.depth[100 * 200 + 100]).toBeCloseTo(10, 9)
  })

  it('an oblique, rolled box with lens distortion lies in the rectangle that the shared projection gives', () => {
    const pose: CameraPose = {
      position: [-2, -3, 0.5],
      yaw: -20 * deg,
      pitch: -5 * deg,
      roll: 3 * deg,
      focalPx: 120,
      k1: -0.06
    }
    const size: ImageSize = { widthPx: 160, heightPx: 120 }
    const box: TestBox = { id: 'box', min: [0, 4, -1], max: [2, 6, 1] }
    const r = rasterise(makeScene([box]), pose, size)
    const px = covered(r.triangle, size)
    expect(px.length).toBeGreaterThan(200)
    const corners = [box.min[0], box.max[0]].flatMap((x) =>
      [box.min[1], box.max[1]].flatMap((y) =>
        [box.min[2], box.max[2]].map((z) => project(pose, size, [x, y, z]).pixel!)
      )
    )
    expect(Math.abs(Math.min(...px.map((p) => p[0])) - Math.min(...corners.map((c) => c[0])))).toBeLessThanOrEqual(1)
    expect(Math.abs(Math.max(...px.map((p) => p[0] + 1)) - Math.max(...corners.map((c) => c[0])))).toBeLessThanOrEqual(
      1
    )
    expect(Math.abs(Math.min(...px.map((p) => p[1])) - Math.min(...corners.map((c) => c[1])))).toBeLessThanOrEqual(1)
    expect(Math.abs(Math.max(...px.map((p) => p[1] + 1)) - Math.max(...corners.map((c) => c[1])))).toBeLessThanOrEqual(
      1
    )
  })

  it('matches a ray tracer pixel for pixel, apart from pixels on an edge, with distortion on and off', () => {
    const size: ImageSize = { widthPx: 160, heightPx: 120 }
    for (const k1 of [0, -0.1, 0.1]) {
      const pose: CameraPose = {
        position: [-1, -2, 0.3],
        yaw: 15 * deg,
        pitch: 4 * deg,
        roll: -2 * deg,
        focalPx: 110,
        k1
      }
      const scene = makeScene([
        { id: 'a', min: [-2, 3, -1], max: [0, 5, 1] },
        { id: 'b', min: [1, 6, -1.5], max: [4, 9, 2] },
        // a long wall: its edges are long curves under distortion
        { id: 'wall', min: [-40, 14, -2], max: [40, 14.2, 3] }
      ])
      const got = rasterise(scene, pose, size)
      const want = trace(scene, pose, size)
      const bad = mismatchesAwayFromEdges(want.tri, got.triangle, size, (t) => scene.objectOf[t]!)
      expect(bad, `k1 ${k1}`).toEqual([])
      // and the edge pixels are few
      let diff = 0
      for (let i = 0; i < want.tri.length; i++) {
        const [a, b] = [want.tri[i]!, got.triangle[i]!]
        if ((a < 0 ? -1 : scene.objectOf[a]) !== (b < 0 ? -1 : scene.objectOf[b])) diff++
      }
      expect(diff, `k1 ${k1}`).toBeLessThan(40)
    }
  })
})

describe('rasteriser: depth', () => {
  it('a near box hides a far one, whatever the order of the triangles', () => {
    const near: TestBox = { id: 'near', min: [-1, 8, -1], max: [1, 9, 1] }
    const far: TestBox = { id: 'far', min: [0, 12, -1], max: [3, 13, 1] }
    const [a, b] = [makeScene([near, far]), makeScene([far, near])]
    const [ra, rb] = [rasterise(a, LOOK_ALONG_Y, SQUARE), rasterise(b, LOOK_ALONG_Y, SQUARE)]
    const name = (s: typeof a, t: number): string => (t < 0 ? '' : s.objects[s.objectOf[t]!]!.id)
    for (let i = 0; i < SQUARE.widthPx * SQUARE.heightPx; i++) {
      expect(name(a, ra.triangle[i]!)).toBe(name(b, rb.triangle[i]!))
      expect(ra.depth[i]).toBe(rb.depth[i])
    }
    // x = 0.4 m, z = 0: the near face (y = 8) is at pixel 100 + 100 · 0.4 / 8 = 105; the far box starts at x = 0
    const at = 100 * 200 + 105
    expect(name(a, ra.triangle[at]!)).toBe('near')
    expect(ra.depth[at]).toBeCloseTo(8, 9)
    // x = 2 m: only the far box (its front face, y = 12, at pixel 100 + 100 · 2 / 12 = 116.7)
    const out = 100 * 200 + 116
    expect(name(a, ra.triangle[out]!)).toBe('far')
    expect(ra.depth[out]).toBeCloseTo(12, 9)
  })
})

describe('rasteriser: the near plane', () => {
  const size: ImageSize = { widthPx: 160, heightPx: 120 }

  it('a floor triangle that starts behind the camera does not flip over the horizon', () => {
    const pose: CameraPose = { position: [0, 0, 0], yaw: 0, pitch: 0, roll: 0, focalPx: 110, k1: -0.08 }
    // The floor is 1.5 m below the camera, from 20 m behind it to 40 m ahead
    const scene = makeScene([], [{ id: 'floor', xyz: [-30, -20, -1.5, 30, -20, -1.5, 0, 40, -1.5] }])
    const got = rasterise(scene, pose, size)
    const px = covered(got.triangle, size)
    expect(px.length).toBeGreaterThan(1000)
    // The floor is below the camera: every pixel is below the horizon row (60)
    expect(Math.min(...px.map((p) => p[1]))).toBeGreaterThanOrEqual(60)
    const want = trace(scene, pose, size)
    expect(mismatchesAwayFromEdges(want.tri, got.triangle, size, () => 0)).toEqual([])
  })

  it('a wall that runs from beside the camera to far ahead paints no band across the image', () => {
    for (const k1 of [0, -0.08, 0.08]) {
      const pose: CameraPose = { position: [0, 0, 0], yaw: 0, pitch: 0, roll: 0, focalPx: 110, k1 }
      // 0.3 m to the right of the camera, from 5 m behind it to 30 m ahead
      const scene = makeScene(
        [],
        [
          { id: 'wall', xyz: [0.3, -5, -1, 0.3, 30, -1, 0.3, 30, 2] },
          { id: 'wall', xyz: [0.3, -5, -1, 0.3, 30, 2, 0.3, -5, 2] }
        ]
      )
      const got = rasterise(scene, pose, size)
      const want = trace(scene, pose, size)
      expect(
        mismatchesAwayFromEdges(want.tri, got.triangle, size, () => 0),
        `k1 ${k1}`
      ).toEqual([])
      // nothing on the left half of the image
      expect(covered(got.triangle, size).filter((p) => p[0] < 80)).toEqual([])
    }
  })

  it('draws nothing for a triangle that is behind the camera or outside the field of view', () => {
    const scene = makeScene(
      [],
      [
        { id: 'behind', xyz: [-1, -5, -1, 1, -5, -1, 0, -5, 1] },
        { id: 'aside', xyz: [100, 5, -1, 101, 5, -1, 100, 5, 1] }
      ]
    )
    expect(covered(rasterise(scene, LOOK_ALONG_Y, SQUARE).triangle, SQUARE)).toEqual([])
  })

  it('a camera in the middle of a box sees its inside from both sides of each triangle', () => {
    const scene = makeScene([{ id: 'room', min: [-5, -5, -5], max: [5, 5, 5] }])
    const r = rasterise(scene, LOOK_ALONG_Y, SQUARE)
    expect(covered(r.triangle, SQUARE).length).toBe(200 * 200)
    expect(r.depth[100 * 200 + 100]).toBeCloseTo(5, 6)
  })
})
