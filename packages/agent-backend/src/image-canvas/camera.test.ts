import { describe, expect, it } from 'vitest'
import { calibrateCamera, focalPixels, type CameraInput } from './camera.js'
import { readFocal35mm } from './exif.js'

// A 400x225 photo: two verticals that lean in towards a vanishing point far below the frame, 2 m apart on the ground.
const input: CameraInput = {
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
}

describe('focalPixels', () => {
  it('turns the 35 mm equivalent into pixels on the 4:3 sensor frame', () => {
    expect(focalPixels(23, 4000)).toBeCloseTo((23 / 43.27) * 5000, 9)
    expect(focalPixels(23, 400)).toBeCloseTo(focalPixels(23, 4000) / 10, 9)
  })
})

describe('calibrateCamera', () => {
  const cam = calibrateCamera(input)

  it('puts the vertical vanishing point on both vertical lines', () => {
    const [vu, vv] = cam.data.verticalVanishingPoint!
    for (const [[tu, tv], [bu, bv]] of input.verticals) {
      const cross = (bu - tu) * (vv - tv) - (bv - tv) * (vu - tu)
      expect(Math.abs(cross)).toBeLessThan(1e-6 * Math.hypot(vu, vv))
    }
  })

  it('makes the two bases the measured distance apart, and the origin under the first base', () => {
    const a = cam.worldToDesign(cam.pixelToPlane(239, 200)!)
    const b = cam.worldToDesign(cam.pixelToPlane(310, 159)!)
    expect(a[0]).toBeCloseTo(0, 9)
    expect(Math.hypot(b[0] - a[0], b[1] - a[1])).toBeCloseTo(2, 9)
    // X runs along the bases and Y points away from the camera.
    expect(b[0]).toBeGreaterThan(1.9)
    expect(cam.worldToDesign(cam.pixelToPlane(320, 148)!)[1]).toBeCloseTo(0, 9)
    expect(cam.worldToDesign(cam.pixelToPlane(320, 120)!)[1]).toBeGreaterThan(0)
  })

  it('scales the camera height and the design with the base distance', () => {
    const twice = calibrateCamera({ ...input, baseDistanceM: 4 })
    expect(twice.data.heightM / cam.data.heightM).toBeCloseTo(2, 9)
    const p = cam.worldToDesign(cam.pixelToPlane(300, 150)!)
    const q = twice.worldToDesign(twice.pixelToPlane(300, 150)!)
    expect(q[1] / p[1]).toBeCloseTo(2, 9)
  })

  it('round-trips a pixel through a plane at any height', () => {
    for (const z of [0, 0.5, 1.4]) {
      const w = cam.pixelToPlane(280, 170, z)!
      expect(w[2]).toBeCloseTo(z, 9)
      const [u, v] = cam.project(w)
      expect(u).toBeCloseTo(280, 6)
      expect(v).toBeCloseTo(170, 6)
    }
  })

  it('has no ground point at or above the horizon', () => {
    expect(cam.pixelToPlane(200, 0)).toBeNull()
  })

  it('measures the height of a point above the ground', () => {
    const g = cam.pixelToPlane(290, 180)!
    const [, v] = cam.project([g[0], g[1], 0.8])
    expect(cam.heightAbove(g, v)).toBeCloseTo(0.8, 6)
  })

  it('reports the pitch of the camera below the horizon', () => {
    // The vertical vanishing point is the image of straight down: its angle from the optical axis is 90 degrees minus the pitch.
    const [vu, vv] = cam.data.verticalVanishingPoint!
    const angleFromAxis = Math.atan(Math.hypot(vu - 200, vv - 112.5) / cam.data.focalPx)
    expect(cam.pitchDeg).toBeCloseTo(90 - (angleFromAxis * 180) / Math.PI, 6)
    expect(cam.pitchDeg).toBeGreaterThan(0)
  })

  it('rejects input it cannot solve', () => {
    expect(() => calibrateCamera({ ...input, baseDistanceM: 0 })).toThrow(/baseDistanceM/)
    expect(() => calibrateCamera({ ...input, verticals: [input.verticals[0], input.verticals[0]] })).toThrow(
      /same line/
    )
    expect(() =>
      calibrateCamera({
        ...input,
        verticals: [
          [
            [243, 0],
            [239, 10]
          ],
          [
            [320, 0],
            [310, 20]
          ]
        ]
      })
    ).toThrow(/horizon/)
  })
})

describe('readFocal35mm', () => {
  /** A TIFF block: IFD0 holds a pointer to an Exif IFD that holds tag 0xA405. */
  function tiff(le: boolean, type: number, prefix = ''): Buffer {
    const b = Buffer.alloc(8 + 2 + 12 + 4 + 2 + 12 + 4)
    const w16 = (v: number, o: number) => (le ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o))
    const w32 = (v: number, o: number) => (le ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o))
    b.write(le ? 'II' : 'MM', 0, 'latin1')
    w16(42, 2)
    w32(8, 4)
    w16(1, 8)
    w16(0x8769, 10)
    w16(4, 12)
    w32(1, 14)
    w32(26, 18)
    w16(1, 26)
    w16(0xa405, 28)
    w16(type, 30)
    w32(1, 32)
    if (type === 3) w16(23, 36)
    else w32(23, 36)
    return Buffer.concat([Buffer.from(prefix, 'latin1'), b])
  }

  it('reads the tag from little and big endian blocks, with or without the Exif prefix', () => {
    expect(readFocal35mm(tiff(true, 3))).toBe(23)
    expect(readFocal35mm(tiff(false, 3))).toBe(23)
    expect(readFocal35mm(tiff(true, 4, 'Exif\0\0'))).toBe(23)
  })

  it('answers undefined for no block, junk, a truncated block or a missing tag', () => {
    expect(readFocal35mm(undefined)).toBeUndefined()
    expect(readFocal35mm(Buffer.from('not exif at all'))).toBeUndefined()
    expect(readFocal35mm(tiff(true, 3).subarray(0, 30))).toBeUndefined()
    const other = tiff(true, 3)
    other.writeUInt16LE(0xa406, 28)
    expect(readFocal35mm(other)).toBeUndefined()
  })
})
