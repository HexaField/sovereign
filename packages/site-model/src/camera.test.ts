import { describe, expect, it } from 'vitest'
import { inImage, pixelRay, project, rotation, toCamera, type CameraPose } from './camera.js'

const size = { widthPx: 2000, heightPx: 1000 }
const level: CameraPose = { position: [0, 0, 0], yaw: 0, pitch: 0, roll: 0, focalPx: 1000, k1: 0 }

describe('projection', () => {
  it('puts a point straight ahead on the principal point', () => {
    const r = project(level, size, [0, 10, 0])
    expect(r.pixel).toEqual([1000, 500])
    expect(r.depth).toBeCloseTo(10)
  })

  it('looks along +Y at zero yaw: +X is right, +Z is up (hand-computed pixels)', () => {
    // Point 1 m right and 0.5 m up at 10 m: u = 0.1, v = -0.05
    const r = project(level, size, [1, 10, 0.5])
    expect(r.pixel![0]).toBeCloseTo(1000 + 1000 * 0.1)
    expect(r.pixel![1]).toBeCloseTo(500 - 1000 * 0.05)
  })

  it('turns left with positive yaw and looks up with positive pitch', () => {
    const left = project({ ...level, yaw: Math.PI / 2 }, size, [-10, 0, 0])
    expect(left.pixel![0]).toBeCloseTo(1000)
    const up = project({ ...level, pitch: 0.2 }, size, [0, 10, 10 * Math.tan(0.2)])
    expect(up.pixel![1]).toBeCloseTo(500)
  })

  it('applies k1 on normalised coordinates', () => {
    const r = project({ ...level, k1: -0.1 }, size, [2, 10, 0])
    const u = 0.2
    expect(r.pixel![0]).toBeCloseTo(1000 + 1000 * u * (1 - 0.1 * u * u))
  })

  it('has no pixel for a point behind the camera', () => {
    expect(project(level, size, [0, -5, 0]).pixel).toBeUndefined()
  })

  it('round trip: camera coordinates rotate back to the world', () => {
    const cam: CameraPose = { ...level, position: [1, 2, 3], yaw: 0.4, pitch: -0.2, roll: 0.05 }
    const p = [4, 9, 2]
    const d = toCamera(cam, p)
    // world = C + R d
    const r = rotation(cam.yaw, cam.pitch, cam.roll)
    const back = [0, 1, 2].map((i) => cam.position[i]! + r[i]![0]! * d[0] + r[i]![1]! * d[1] + r[i]![2]! * d[2])
    back.forEach((v, i) => expect(v).toBeCloseTo(p[i]!, 9))
  })
})

describe('pixelRay', () => {
  const size = { widthPx: 2000, heightPx: 1000 }
  const pose = (k1: number): CameraPose => ({
    position: [1, -2, 1.6],
    yaw: 0.5,
    pitch: -0.15,
    roll: 0.04,
    focalPx: 1500,
    k1
  })

  it('round trip with project: the ray of a projected point passes through the point (k1 of both signs)', () => {
    let tested = 0
    for (const k1 of [-0.08, 0, 0.05]) {
      const cam = pose(k1)
      for (const p of [
        [-3.8, 6.8, 1.6],
        [-2, 7, 2.5],
        [-5, 6, 0.5],
        [-1, 8, 3],
        [-4, 5, 2]
      ]) {
        const pr = project(cam, size, p)
        // Only points inside the image: beyond the turning point of the radial curve two points share a pixel
        if (!pr.pixel || !inImage(size, pr.pixel)) continue
        tested++
        const ray = pixelRay(cam, size, pr.pixel)
        expect(ray).toBeDefined()
        const t =
          (p[0]! - ray!.origin[0]) * ray!.direction[0] +
          (p[1]! - ray!.origin[1]) * ray!.direction[1] +
          (p[2]! - ray!.origin[2]) * ray!.direction[2]
        const miss = [0, 1, 2].map((i) => ray!.origin[i]! + t * ray!.direction[i]! - p[i]!)
        expect(Math.hypot(...miss)).toBeLessThan(1e-7)
        expect(t).toBeGreaterThan(0)
        expect(Math.hypot(...ray!.direction)).toBeCloseTo(1, 12)
      }
    }
    expect(tested).toBeGreaterThanOrEqual(12)
  })

  it('the image centre looks along the optical axis, and the origin is the camera position', () => {
    const cam = { ...pose(0), yaw: 0, pitch: 0, roll: 0 }
    const ray = pixelRay(cam, size, [1000, 500])!
    expect(ray.origin).toEqual(cam.position)
    expect(ray.direction[0]).toBeCloseTo(0, 12)
    expect(ray.direction[1]).toBeCloseTo(1, 12)
    expect(ray.direction[2]).toBeCloseTo(0, 12)
  })

  it('has no ray where the distortion model cannot be inverted', () => {
    const cam = pose(-2)
    expect(pixelRay(cam, size, [0, 0])).toBeUndefined()
  })
})
