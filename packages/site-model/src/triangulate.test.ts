import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { project } from './camera.js'
import { loadSite, type Site } from './site.js'
import { observePoint, ray, TriangulationRefusal } from './triangulate.js'
import {
  gaussian,
  IMAGE,
  pixelOf,
  ROOM_CAMERA,
  roomPose,
  roomToSite,
  writeRoomSite,
  Y_UP_METRES,
  Z_UP_MM,
  type RoomCamera,
  type RoomPoint,
  type Variant
} from './testing/synthetic-site.js'

/** Camera two: from the right front corner, looking left at the door. */
const CAMERA_B: RoomCamera = {
  position: [4.6, 1.5, 3.8],
  yawDeg: 29,
  pitchDeg: -1,
  rollDeg: -1,
  focalPx: 1560,
  k1: -0.04
}

function cameraRecord(v: Variant, c: RoomCamera): Record<string, unknown> {
  return {
    position: roomToSite(v, c.position),
    yawDeg: c.yawDeg,
    pitchDeg: c.pitchDeg,
    rollDeg: c.rollDeg,
    focalPx: c.focalPx,
    k1: c.k1
  }
}

function photoEntry(v: Variant, c: RoomCamera, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    image: 'photos/x.jpg',
    sizePx: [IMAGE.widthPx, IMAGE.heightPx],
    exif: { make: 'Acme', model: 'RoomCam 7', focalEquiv: 26 },
    camera: cameraRecord(v, c),
    ...extra
  }
}

function setup(v: Variant, photos: Record<string, RoomCamera>, manifest: Record<string, unknown> = {}): Site {
  const dir = mkdtempSync(join(tmpdir(), 'site-model-tri-'))
  writeRoomSite(dir, v, {
    manifest: { photoSources: ['tape'], ...manifest },
    photos: Object.fromEntries(Object.entries(photos).map(([id, c]) => [id, photoEntry(v, c)]))
  })
  return loadSite(dir)
}

const DOOR_FRAME: RoomPoint[] = [
  [2, 0, 0],
  [3, 0, 0],
  [2, 2, 0],
  [3, 2, 0]
]

describe('ray', () => {
  it('is the inverse of project for a registered photo (round trip, both unit variants)', () => {
    for (const v of [Y_UP_METRES, Z_UP_MM]) {
      const site = setup(v, { a: ROOM_CAMERA })
      for (const p of DOOR_FRAME) {
        const inner: RoomPoint = [p[0], p[1], p[2]]
        const px = pixelOf(ROOM_CAMERA, inner)
        const r = ray(site, 'a', px)
        // The point, in the engine frame, lies on the ray
        const world = [inner[0], -inner[2], inner[1]]
        const t = [0, 1, 2].reduce((s, i) => s + (world[i]! - r.origin[i]!) * r.direction[i]!, 0)
        const miss = [0, 1, 2].map((i) => r.origin[i]! + t * r.direction[i]! - world[i]!)
        expect(Math.hypot(...miss)).toBeLessThan(1e-6)
        expect(
          project(roomPose(ROOM_CAMERA), IMAGE, [
            r.origin[0] + 3 * r.direction[0],
            r.origin[1] + 3 * r.direction[1],
            r.origin[2] + 3 * r.direction[2]
          ]).pixel
        ).toBeDefined()
      }
    }
  })

  it('refuses a photo with no registered camera, and names it', () => {
    const site = setup(Y_UP_METRES, {})
    expect(() => ray(site, 'room-1', [100, 100])).toThrow(TriangulationRefusal)
    try {
      ray(site, 'room-1', [100, 100])
    } catch (e) {
      expect((e as TriangulationRefusal).reason).toBe('no-camera')
      expect((e as Error).message).toMatch(/room-1/)
    }
  })

  it('throws a site error for a photo that is not in photos.json', () => {
    const site = setup(Y_UP_METRES, { a: ROOM_CAMERA })
    expect(() => ray(site, 'nope', [1, 1])).toThrow(/nope/)
  })
})

describe('two photos: ray intersection', () => {
  // Two cameras 4 m apart, 3 m from the door, about 75° between their rays
  const LEFT: RoomCamera = {
    position: [0.5, 1.2, 2.6],
    yawDeg: -38,
    pitchDeg: -2,
    rollDeg: 1,
    focalPx: 1560,
    k1: -0.04
  }
  const RIGHT: RoomCamera = {
    position: [4.5, 1.2, 2.6],
    yawDeg: 38,
    pitchDeg: -2,
    rollDeg: -1,
    focalPx: 1560,
    k1: -0.04
  }

  function errorsMm(v: Variant, seeds: number[]): { errors: number[]; sigmas: number[] } {
    const unit = v.units === 'mm' ? 1000 : 1
    const site = setup(v, { a: LEFT, b: RIGHT })
    const errors: number[] = []
    const sigmas: number[] = []
    for (const seed of seeds) {
      const rand = gaussian(seed)
      for (const p of DOOR_FRAME) {
        const r = observePoint(site, {
          pixels: [
            { photo: 'a', pixel: pixelOf(LEFT, p, 3, rand) },
            { photo: 'b', pixel: pixelOf(RIGHT, p, 3, rand) }
          ]
        })
        expect(r.method).toBe('ray')
        const truth = roomToSite(v, p)
        errors.push((Math.hypot(...r.position.map((x, i) => x - truth[i]!)) / unit) * 1000)
        sigmas.push((r.sigma / unit) * 1000)
      }
    }
    return { errors, sigmas }
  }

  it('returns the four door-frame corners within 20 mm at 3 px noise (units m, Y up and mm, Z up)', () => {
    for (const v of [Y_UP_METRES, Z_UP_MM]) {
      const { errors } = errorsMm(v, [11])
      expect(Math.max(...errors)).toBeLessThan(20)
    }
  })

  it('over 40 noise draws: RMS under 12 mm, 95th percentile under 20 mm, and the sigma is the right size', () => {
    const { errors, sigmas } = errorsMm(
      Y_UP_METRES,
      Array.from({ length: 40 }, (_, i) => i + 1)
    )
    const rms = Math.sqrt(errors.reduce((s, e) => s + e * e, 0) / errors.length)
    const sorted = [...errors].sort((a, b) => a - b)
    expect(rms).toBeLessThan(12)
    expect(sorted[Math.floor(sorted.length * 0.95)]!).toBeLessThan(20)
    // The reported sigma is the major axis of the covariance: the 3D rms error is near it (between 0.7 and 2 times)
    const sigma = sigmas.reduce((s, v) => s + v, 0) / sigmas.length
    expect(rms / sigma).toBeGreaterThan(0.7)
    expect(rms / sigma).toBeLessThan(2)
  })

  it('averages the error down: 3 noisy photos beat 2 on the sigma', () => {
    const third: RoomCamera = {
      position: [2.5, 1.6, 4.5],
      yawDeg: 0,
      pitchDeg: 0,
      rollDeg: 0,
      focalPx: 1560,
      k1: -0.04
    }
    const site = setup(Y_UP_METRES, { a: ROOM_CAMERA, b: CAMERA_B, c: third })
    const p: RoomPoint = [2, 2, 0]
    const rand = gaussian(3)
    const px = (c: RoomCamera) => pixelOf(c, p, 3, rand)
    const two = observePoint(site, {
      pixels: [
        { photo: 'a', pixel: px(ROOM_CAMERA) },
        { photo: 'b', pixel: px(CAMERA_B) }
      ]
    })
    const three = observePoint(site, {
      pixels: [
        { photo: 'a', pixel: px(ROOM_CAMERA) },
        { photo: 'b', pixel: px(CAMERA_B) },
        { photo: 'c', pixel: px(third) }
      ]
    })
    expect(three.sigma).toBeLessThan(two.sigma)
  })

  it('refuses near-parallel rays and names the angle', () => {
    const close: RoomCamera = { ...ROOM_CAMERA, position: [0.31, 1.5, 3.7] }
    const site = setup(Y_UP_METRES, { a: ROOM_CAMERA, b: close })
    const p: RoomPoint = [2, 2, 0]
    try {
      observePoint(site, {
        pixels: [
          { photo: 'a', pixel: pixelOf(ROOM_CAMERA, p) },
          { photo: 'b', pixel: pixelOf(close, p) }
        ]
      })
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(TriangulationRefusal)
      expect((e as TriangulationRefusal).reason).toBe('near-parallel')
      expect((e as Error).message).toMatch(/angle/)
    }
  })

  it('takes the minimum angle from the manifest, not from the code', () => {
    const wide: RoomCamera = { ...ROOM_CAMERA, position: [0.6, 1.5, 3.7] }
    const p: RoomPoint = [2, 2, 0]
    const input = () => ({
      pixels: [
        { photo: 'a', pixel: pixelOf(ROOM_CAMERA, p) },
        { photo: 'b', pixel: pixelOf(wide, p) }
      ]
    })
    const loose = setup(Y_UP_METRES, { a: ROOM_CAMERA, b: wide })
    expect(observePoint(loose, input()).method).toBe('ray')
    const strict = setup(Y_UP_METRES, { a: ROOM_CAMERA, b: wide }, { gates: { minRayAngleDeg: 20 } })
    expect(() => observePoint(strict, input())).toThrow(/near-parallel|angle/)
  })

  it('refuses rays that cross behind the cameras', () => {
    // Two cameras turned away from each other: the lines meet behind both
    const left: RoomCamera = { position: [1, 1.5, 4], yawDeg: 25, pitchDeg: 0, rollDeg: 0, focalPx: 1560, k1: 0 }
    const right: RoomCamera = { position: [4, 1.5, 4], yawDeg: -25, pitchDeg: 0, rollDeg: 0, focalPx: 1560, k1: 0 }
    const site = setup(Y_UP_METRES, { l: left, r: right })
    try {
      observePoint(site, {
        pixels: [
          { photo: 'l', pixel: [1000, 750] },
          { photo: 'r', pixel: [1000, 750] }
        ]
      })
      expect.unreachable()
    } catch (e) {
      expect((e as TriangulationRefusal).reason).toBe('behind-camera')
    }
  })

  it('needs two different photos for a ray', () => {
    const site = setup(Y_UP_METRES, { a: ROOM_CAMERA })
    expect(() =>
      observePoint(site, {
        pixels: [
          { photo: 'a', pixel: [900, 700] },
          { photo: 'a', pixel: [1000, 700] }
        ]
      })
    ).toThrow(/different photos/)
  })
})

describe('one photo: ray and surface', () => {
  // Camera 1.7 m high, the ground point 8 m away on the ground, at the image centre.
  const HEIGHT = 1.7
  const RANGE = 8
  const F = 1669
  const drop = Math.atan2(HEIGHT, RANGE)
  const cam: RoomCamera = {
    position: [0, HEIGHT, RANGE],
    yawDeg: 0,
    pitchDeg: (-drop * 180) / Math.PI,
    rollDeg: 0,
    focalPx: F,
    k1: 0
  }
  const centre: [number, number] = [IMAGE.widthPx / 2, IMAGE.heightPx / 2]

  function oneShot(rmsPx: number | undefined, manifest: Record<string, unknown> = {}): Site {
    const dir = mkdtempSync(join(tmpdir(), 'site-model-tri1-'))
    writeRoomSite(dir, Y_UP_METRES, {
      manifest: { photoSources: ['tape'], ...manifest },
      photos: { shot: photoEntry(Y_UP_METRES, cam, rmsPx === undefined ? {} : { registration: { rmsPx } }) }
    })
    return loadSite(dir)
  }

  it('finds the ground point, and its sigma matches the analytic value within 20 %', () => {
    // Analytic: a row of error moves the point along the view by h / (f sin²α) per pixel (α: angle below the horizon)
    const perPixel = HEIGHT / (F * Math.sin(drop) ** 2)
    // The spec's own calculation: about 0.024 m per pixel at 8 m range, 1.7 m high, f 1669
    expect(perPixel).toBeGreaterThan(0.024 * 0.95)
    expect(perPixel).toBeLessThan(0.024 * 1.05)
    for (const sigmaPx of [3, 14.6]) {
      const site = oneShot(sigmaPx)
      const r = observePoint(site, { pixels: [{ photo: 'shot', pixel: centre }] })
      expect(r.method).toBe('ray-surface')
      expect(r.position[0]).toBeCloseTo(0, 6)
      expect(r.position[1]).toBeCloseTo(0, 6)
      expect(r.position[2]).toBeCloseTo(0, 6)
      const expected = perPixel * sigmaPx
      expect(Math.abs(r.sigma - expected) / expected).toBeLessThan(0.2)
    }
    // The spec's figure for the 14.6 px registration: about 0.34 m
    const r = observePoint(oneShot(14.6), { pixels: [{ photo: 'shot', pixel: centre }] })
    expect(Math.abs(r.sigma - 0.34) / 0.34).toBeLessThan(0.2)
  })

  it('uses the ground surface: spot heights move the hit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-model-tri1-'))
    // The ground rises 0.5 m under and beyond the point: the ray meets it nearer
    writeRoomSite(dir, Y_UP_METRES, {
      photos: { shot: photoEntry(Y_UP_METRES, cam) },
      ground: [{ p: [-20, 0.5, -20] }, { p: [20, 0.5, -20] }, { p: [20, 0.5, 20] }, { p: [-20, 0.5, 20] }]
    })
    const site = loadSite(dir)
    const r = observePoint(site, { pixels: [{ photo: 'shot', pixel: centre }] })
    expect(r.position[1]).toBeCloseTo(0.5, 5)
    expect(r.position[2]).toBeGreaterThan(0.5)
  })

  it('takes a declared plane, in the site up axis and units', () => {
    const site = oneShot(undefined)
    const r = observePoint(site, {
      pixels: [{ photo: 'shot', pixel: centre }],
      surface: { kind: 'plane', height: 0.5 }
    })
    expect(r.position[1]).toBeCloseTo(0.5, 6)
    const mm = setup(Z_UP_MM, { a: { ...cam } })
    const m = observePoint(mm, { pixels: [{ photo: 'a', pixel: centre }], surface: { kind: 'plane', height: 500 } })
    expect(m.position[2]).toBeCloseTo(500, 3)
  })

  it('grows the sigma at a grazing angle', () => {
    const site = oneShot(undefined)
    const near = observePoint(site, { pixels: [{ photo: 'shot', pixel: centre }] })
    const far = observePoint(site, { pixels: [{ photo: 'shot', pixel: [centre[0], centre[1] - 100] }] })
    expect(far.sigma).toBeGreaterThan(near.sigma * 1.5)
  })

  it('refuses a ray that is near-parallel to the surface, and names the angle', () => {
    const site = oneShot(undefined)
    // Rows well above the centre look at the horizon
    try {
      observePoint(site, { pixels: [{ photo: 'shot', pixel: [centre[0], centre[1] - 280] }] })
      expect.unreachable()
    } catch (e) {
      expect((e as TriangulationRefusal).reason).toBe('grazing')
      expect((e as Error).message).toMatch(/°/)
    }
  })

  it('refuses a surface behind the camera', () => {
    const site = oneShot(undefined)
    // A plane above the camera: the downward ray meets it only behind
    try {
      observePoint(site, { pixels: [{ photo: 'shot', pixel: centre }], surface: { kind: 'plane', height: 3 } })
      expect.unreachable()
    } catch (e) {
      expect((e as TriangulationRefusal).reason).toBe('behind-camera')
    }
  })
})
