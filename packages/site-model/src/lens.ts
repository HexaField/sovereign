// Lens prior: where the focal length and k1 start, and how tightly they are held.
// Order: a profile of lenses.json that matches the EXIF make, model and 35 mm focal length; then the EXIF focal
// length alone (loose); then a 60° horizontal field of view (very loose). The focal length stays free either way.

export interface LensProfile {
  make: string
  model: string
  /** 35 mm equivalent focal length in mm. */
  focalEquiv: number
  /** Focal length in pixels at the image width `widthPx`. */
  focalPx: number
  widthPx: number
  k1: number
  sigmaFocalFraction: number
  sigmaK1: number
  evidence?: string[]
}

export interface PhotoExif {
  make?: string
  model?: string
  focalEquiv?: number
}

export interface LensPrior {
  focalPx: number
  sigmaFocalPx: number
  k1: number
  sigmaK1: number
  origin: 'profile' | 'exif' | 'default'
  /** Index in lenses.json when the origin is a profile. */
  profile?: number
}

/** The diagonal of a 35 mm frame, in mm. */
export const DIAGONAL_35MM = 43.27

/** Focal length in pixels from the 35 mm equivalent, for a 4:3 sensor frame cropped to the photo's width. */
export function focalPxFromEquiv(focalEquiv: number, widthPx: number): number {
  return (focalEquiv / DIAGONAL_35MM) * Math.hypot(widthPx, (widthPx * 3) / 4)
}

const same = (a: string | undefined, b: string): boolean => (a ?? '').trim().toLowerCase() === b.trim().toLowerCase()

export function selectLensPrior(
  profiles: readonly LensProfile[],
  exif: PhotoExif | undefined,
  widthPx: number
): LensPrior {
  if (exif?.focalEquiv !== undefined) {
    const index = profiles.findIndex(
      (p) => same(exif.make, p.make) && same(exif.model, p.model) && Math.abs(p.focalEquiv - exif.focalEquiv!) < 0.5
    )
    if (index >= 0) {
      const p = profiles[index]!
      const focalPx = p.focalPx * (widthPx / p.widthPx)
      return {
        focalPx,
        sigmaFocalPx: Math.max(p.sigmaFocalFraction * focalPx, 1e-6),
        k1: p.k1,
        sigmaK1: Math.max(p.sigmaK1, 1e-6),
        origin: 'profile',
        profile: index
      }
    }
    const focalPx = focalPxFromEquiv(exif.focalEquiv, widthPx)
    return { focalPx, sigmaFocalPx: 0.2 * focalPx, k1: 0, sigmaK1: 0.1, origin: 'exif' }
  }
  const focalPx = widthPx / 2 / Math.tan(Math.PI / 6)
  return { focalPx, sigmaFocalPx: 0.5 * focalPx, k1: 0, sigmaK1: 0.1, origin: 'default' }
}
