import { describe, expect, it } from 'vitest'
import { focalPxFromEquiv, selectLensPrior, type LensProfile } from './lens.js'

const profile: LensProfile = {
  make: 'Acme',
  model: 'RoomCam 7',
  focalEquiv: 26,
  focalPx: 1500,
  widthPx: 2000,
  k1: -0.02,
  sigmaFocalFraction: 0.05,
  sigmaK1: 0.03
}
const other: LensProfile = { ...profile, make: 'Other', model: 'Z1', focalEquiv: 13, focalPx: 700, k1: 0.1 }

describe('lens prior', () => {
  it('turns a 35 mm equivalent into pixels for a 4:3 sensor cropped to the width', () => {
    // 13 mm on a 4000 px wide photo is 1502 px (the formula of the image-canvas camera)
    expect(focalPxFromEquiv(13, 4000)).toBeCloseTo(1502.2, 0)
  })

  it('selects a profile by EXIF make, model and focal length', () => {
    const p = selectLensPrior([other, profile], { make: 'acme ', model: 'roomcam 7', focalEquiv: 26 }, 2000)
    expect(p.origin).toBe('profile')
    expect(p.profile).toBe(1)
    expect(p.focalPx).toBe(1500)
    expect(p.sigmaFocalPx).toBeCloseTo(75)
    expect(p.k1).toBe(-0.02)
    expect(p.sigmaK1).toBe(0.03)
  })

  it('scales the profile to the photo width', () => {
    expect(selectLensPrior([profile], { make: 'Acme', model: 'RoomCam 7', focalEquiv: 26 }, 1000).focalPx).toBe(750)
  })

  it('does not select a profile when the focal length differs (another lens of one phone)', () => {
    const p = selectLensPrior([profile], { make: 'Acme', model: 'RoomCam 7', focalEquiv: 13 }, 2000)
    expect(p.origin).toBe('exif')
    expect(p.focalPx).toBeCloseTo(focalPxFromEquiv(13, 2000))
    expect(p.sigmaFocalPx).toBeCloseTo(0.2 * p.focalPx)
    expect(p.k1).toBe(0)
  })

  it('does not select a profile of another make or model', () => {
    expect(selectLensPrior([profile], { make: 'Other', model: 'RoomCam 7', focalEquiv: 26 }, 2000).origin).toBe('exif')
    expect(selectLensPrior([profile], { make: 'Acme', model: 'RoomCam 8', focalEquiv: 26 }, 2000).origin).toBe('exif')
  })

  it('starts from a 60 degree field of view with no EXIF', () => {
    const p = selectLensPrior([profile], undefined, 2000)
    expect(p.origin).toBe('default')
    expect(p.focalPx).toBeCloseTo(1000 / Math.tan(Math.PI / 6))
    expect(p.sigmaFocalPx).toBeGreaterThan(0.3 * p.focalPx)
  })
})
