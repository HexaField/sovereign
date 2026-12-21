import { describe, expect, it } from 'vitest'
import { calibrateCamera, focalPixels } from './camera.js'
import { boxFaces, clipNear, COLOURS, parseColour, scenePolygons } from './scene.js'

const camera = calibrateCamera({
  size: [400, 225],
  focalPx: focalPixels(23, 400),
  verticals: [
    [
      [243, 0],
      [239, 200]
    ],
    [
      [320, 0],
      [310, 159]
    ]
  ],
  baseDistanceM: 2,
  originEdgePx: [320, 148]
})

describe('parseColour', () => {
  it('takes a built-in name or an [r, g, b]', () => {
    expect(parseColour('gravel')).toEqual([232, 222, 196])
    expect(parseColour('wall-face')).toEqual([196, 150, 96])
    expect(Object.keys(COLOURS)).toEqual([
      'gravel',
      'mulch',
      'herbs',
      'timber-top',
      'riser',
      'side-timber',
      'wall-face'
    ])
    expect(parseColour([1, 2, 3])).toEqual([1, 2, 3])
  })

  it('names the choices when the name is unknown', () => {
    expect(() => parseColour('lava')).toThrow(/unknown colour "lava".*gravel/)
  })

  it('refuses a bad triple', () => {
    expect(() => parseColour([1, 2])).toThrow(/\[r, g, b\]/)
    expect(() => parseColour([1, 2, 256])).toThrow(/0 to 255/)
    expect(() => parseColour([1, 2, 1.5])).toThrow(/whole numbers/)
  })
})

describe('boxFaces', () => {
  it('makes a top and four sides, never a bottom', () => {
    const f = boxFaces({ x: [0, 1], y: [0, 2], z: [0, 3] })
    expect(f).toHaveLength(5)
    expect(f.filter((x) => x.top)).toHaveLength(1)
    expect(f.some((x) => x.normal[2] < 0)).toBe(false)
    // Each outward normal points away from the box centre.
    for (const face of f) {
      const c = face.quad.reduce((s, p) => [s[0] + p[0] / 4, s[1] + p[1] / 4, s[2] + p[2] / 4], [0, 0, 0])
      const out = (c[0] - 0.5) * face.normal[0] + (c[1] - 1) * face.normal[1] + (c[2] - 1.5) * face.normal[2]
      expect(out).toBeGreaterThan(0)
    }
  })
})

describe('clipNear', () => {
  it('keeps what is in front of the plane and cuts the rest on the plane', () => {
    // Camera z of a world point is its depth along the optical axis; walk from in front to behind the camera.
    const front = camera.designToWorld([1, 2, 0])
    const c = camera.data
    const behind: [number, number, number] = [front[0], front[1], front[2]]
    // A point far behind the camera: back along the viewing direction.
    const axis = [c.rotation[0][2], c.rotation[1][2], c.rotation[2][2]]
    const cam: [number, number, number] = [0, 0, c.heightM]
    for (let i = 0; i < 3; i++) behind[i] = cam[i] - 3 * axis[i]
    const poly = [front, behind, [front[0] + 0.5, front[1], front[2]] as [number, number, number]]
    const out = clipNear(camera, poly)
    expect(out.length).toBeGreaterThanOrEqual(3)
    for (const p of out) expect(camera.toCam(p)[2]).toBeGreaterThan(0.2 - 1e-9)
    expect(Math.min(...out.map((p) => camera.toCam(p)[2]))).toBeCloseTo(0.2, 9)
  })

  it('drops a polygon that is wholly behind the near plane', () => {
    const p = camera.designToWorld([0, -50, 0])
    expect(clipNear(camera, [p, [p[0] + 1, p[1], p[2]], [p[0], p[1], p[2] + 1]]).length).toBeLessThan(3)
  })
})

describe('scenePolygons', () => {
  const near = { x: [0.5, 1.5] as [number, number], y: [1, 2] as [number, number], z: [0, 0.4] as [number, number] }

  it('keeps only the faces that look at the camera: top, front and one side of a box', () => {
    const polys = scenePolygons(camera, [{ ...near, colour: 'riser', topColour: 'timber-top' }], [])
    expect(polys).toHaveLength(3)
    expect(polys.filter((p) => p.colour.join() === COLOURS['timber-top'].join())).toHaveLength(1)
    expect(polys.filter((p) => p.colour.join() === COLOURS.riser.join())).toHaveLength(2)
  })

  it('colours the top like the sides when topColour is absent', () => {
    const polys = scenePolygons(camera, [{ ...near, colour: [9, 8, 7] }], [])
    expect(polys.every((p) => p.colour.join() === '9,8,7')).toBe(true)
  })

  it('draws far boxes before near boxes', () => {
    const farBox = {
      x: [0.5, 1.5] as [number, number],
      y: [5, 6] as [number, number],
      z: [0, 0.4] as [number, number],
      colour: [1, 1, 1]
    }
    const nearBox = { ...near, colour: [2, 2, 2] }
    const polys = scenePolygons(camera, [nearBox, farBox], [])
    const first = polys.findIndex((p) => p.colour[0] === 2)
    const last = polys.map((p) => p.colour[0]).lastIndexOf(1)
    expect(last).toBeLessThan(first)
    for (let i = 1; i < polys.length; i++) expect(polys[i].depth).toBeLessThanOrEqual(polys[i - 1].depth)
  })

  it('draws horizontal planes before everything else, even when they are nearer', () => {
    const ground = {
      points: [
        [-1, -1, 0],
        [3, -1, 0],
        [3, 8, 0],
        [-1, 8, 0]
      ] as [any, any, any, any],
      colour: 'gravel'
    }
    const wall = {
      x: [0.5, 1.5] as [number, number],
      y: [6, 7] as [number, number],
      z: [0, 1] as [number, number],
      colour: 'wall-face'
    }
    const polys = scenePolygons(camera, [wall], [ground])
    expect(polys[0].colour).toEqual(COLOURS.gravel)
    expect(polys.slice(1).every((p) => p.colour.join() === COLOURS['wall-face'].join())).toBe(true)
  })

  it('projects a plane without culling, and a clipped polygon is still drawn', () => {
    const behind = {
      points: [
        [0, -60, 0],
        [2, -60, 0],
        [2, 4, 0],
        [0, 4, 0]
      ] as [any, any, any, any],
      colour: 'mulch'
    }
    const polys = scenePolygons(camera, [], [behind])
    expect(polys).toHaveLength(1)
    expect(polys[0].px.every(([u, v]) => Number.isFinite(u) && Number.isFinite(v))).toBe(true)
  })

  it('refuses an unknown colour', () => {
    expect(() => scenePolygons(camera, [{ ...near, colour: 'lava' }], [])).toThrow(/unknown colour/)
  })
})
