// Triangulation: pixels of registered photos to a position and a sigma.
//
// Two or more photos: least-squares intersection of the rays (`intersectRays`). One photo: the ray meets a surface
// (`intersectSurface`): the ground surface of the site, or a plane the caller names. Every number is in the engine frame
// (metres, Z up) until `observePoint`, which gives the site's units. The only projection is camera.ts: `pixelRay`
// inverts `project`, and the reprojection check here calls `project`.
//
// Sigma. A pixel has one standard deviation `sigmaPx`: the larger of the manifest's `pixelSigmaPx` and the photo's
// registration RMS. Two or more rays: each ray's lateral sigma at its range is `range * sigmaAngle`, the sigma of the
// intersection is the covariance `(sum w P)^-1` with `w = 1 / lateralSigma²` and `P` the projector perpendicular to
// the ray, reduced to the scalar major axis (the square root of its largest eigenvalue). One photo and a surface:
// the pixel is moved by one sigma along each image axis, the ray is cast again, and the displacements of the hit
// give the covariance, so the range, the grazing angle, k1 and the place in the image are all in it. The sigma of a
// ground spot and the sigma of the registered camera itself are not added.

import { pixelRay, project, type CameraPose, type ImageSize, type WorldRay } from './camera.js'
import { SiteError } from './errors.js'
import { fromInternal, lengthFromInternal, lengthToInternal } from './frame.js'
import type { Ground } from './ground.js'
import { cameraPose } from './ledger.js'
import { invert, type Mat, type Vec3 } from './linalg.js'
import type { Site } from './site.js'

export type RefusalReason = 'no-camera' | 'no-ray' | 'near-parallel' | 'grazing' | 'behind-camera'

/** The triangulation will not give a position, and says why. The reason is for a program; the message is for a person. */
export class TriangulationRefusal extends Error {
  readonly reason: RefusalReason
  constructor(reason: RefusalReason, message: string) {
    super(message)
    this.name = 'TriangulationRefusal'
    this.reason = reason
  }
}

const DEG = Math.PI / 180
const dot = (a: readonly number[], b: readonly number[]): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!
const sub = (a: readonly number[], b: readonly number[]): Vec3 => [a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!]
const norm = (a: readonly number[]): number => Math.hypot(a[0]!, a[1]!, a[2]!)

interface Registered {
  pose: CameraPose
  size: ImageSize
  /** One standard deviation of a picked pixel. */
  sigmaPx: number
}

function registered(site: Site, photoId: string): Registered {
  const photo = site.photos[photoId]
  if (!photo) throw new SiteError(`photo "${photoId}" is not in photos.json`)
  const cam = cameraPose(site, photoId)
  if (!cam) {
    throw new TriangulationRefusal('no-camera', `photo "${photoId}" has no registered camera: register it first`)
  }
  const rms = (photo.registration as { rmsPx?: unknown } | undefined)?.rmsPx
  const sigmaPx = Math.max(site.settings.pixelSigmaPx, typeof rms === 'number' && Number.isFinite(rms) ? rms : 0)
  return { ...cam, sigmaPx }
}

function castRay(cam: Registered, photoId: string, pixel: readonly number[]): WorldRay {
  const r = pixelRay(cam.pose, cam.size, pixel)
  if (!r) {
    throw new TriangulationRefusal(
      'no-ray',
      `pixel ${pixel[0]},${pixel[1]} of photo "${photoId}" is outside what the lens model can invert (k1 ${cam.pose.k1})`
    )
  }
  return r
}

/** The world ray of a pixel of a registered photo (engine frame, metres). */
export function ray(site: Site, photoId: string, pixel: readonly number[]): WorldRay {
  return castRay(registered(site, photoId), photoId, pixel)
}

/** The square root of the largest eigenvalue of a symmetric 3×3 matrix, and its eigenvector (power iteration). */
function majorAxis(m: Mat): { sigma: number; axis: Vec3 } {
  let v: Vec3 = [0.8, 0.5, 0.3]
  let lambda = 0
  for (let i = 0; i < 200; i++) {
    const w: Vec3 = [dot(m[0]!, v), dot(m[1]!, v), dot(m[2]!, v)]
    const n = norm(w)
    if (n === 0) return { sigma: 0, axis: v }
    lambda = n
    v = [w[0] / n, w[1] / n, w[2] / n]
  }
  return { sigma: Math.sqrt(lambda), axis: v }
}

/** The angle (radians) that the ray turns for one pixel: the largest singular value of d(direction)/d(pixel). */
function angularPerPixel(cam: Registered, photoId: string, pixel: readonly number[]): number {
  const d0 = castRay(cam, photoId, pixel).direction
  const jx = sub(castRay(cam, photoId, [pixel[0]! + 1, pixel[1]!]).direction, d0)
  const jy = sub(castRay(cam, photoId, [pixel[0]!, pixel[1]! + 1]).direction, d0)
  const a = dot(jx, jx)
  const b = dot(jx, jy)
  const c = dot(jy, jy)
  const mean = (a + c) / 2
  return Math.sqrt(mean + Math.sqrt(((a - c) / 2) ** 2 + b * b))
}

export interface RayInput {
  /** Names the ray in a refusal. */
  label: string
  ray: WorldRay
  /** One standard deviation of the ray's direction, radians. */
  sigmaAngle: number
}

export interface RayIntersection {
  /** Engine frame, metres. */
  position: Vec3
  /** The major axis of the covariance, metres. */
  sigma: number
  covariance: Mat
  /** The direction of the major axis. */
  axis: Vec3
  /** Root mean square of the distances from the point to the rays, metres. */
  residual: number
  /** Distance from each camera to the point along its ray, metres. */
  ranges: number[]
  /** The widest angle between two rays, degrees. */
  widestAngleDeg: number
}

/**
 * Least-squares intersection of two or more rays. Refuses when the widest angle between the rays is below
 * `minAngleDeg` (they are near-parallel: the point along them is not fixed), and when the point lies at or behind a
 * camera.
 */
export function intersectRays(inputs: readonly RayInput[], minAngleDeg: number): RayIntersection {
  if (inputs.length < 2) throw new SiteError('a ray intersection needs two or more rays')
  let widest = 0
  for (let i = 0; i < inputs.length; i++) {
    for (let j = i + 1; j < inputs.length; j++) {
      const c = Math.min(1, Math.max(-1, dot(inputs[i]!.ray.direction, inputs[j]!.ray.direction)))
      widest = Math.max(widest, Math.acos(c))
    }
  }
  const widestAngleDeg = widest / DEG
  if (widestAngleDeg < minAngleDeg) {
    throw new TriangulationRefusal(
      'near-parallel',
      `the rays are near-parallel: the widest angle between them is ${widestAngleDeg.toFixed(2)}°, below the minimum ${minAngleDeg}°. Use a photo taken from further to the side`
    )
  }
  // Normal matrix of sum w |P (x - o)|², P = I - d dᵀ. The first pass weighs by direction sigma alone, then twice by range.
  let ranges = inputs.map(() => 1)
  let a: Mat = []
  let x: Vec3 = [0, 0, 0]
  for (let pass = 0; pass < 3; pass++) {
    a = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0]
    ]
    const b = [0, 0, 0]
    inputs.forEach((inp, k) => {
      const w = 1 / (ranges[k]! * inp.sigmaAngle) ** 2
      const d = inp.ray.direction
      const o = inp.ray.origin
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
          const p = (r === c ? 1 : 0) - d[r]! * d[c]!
          a[r]![c]! += w * p
          b[r]! += w * p * o[c]!
        }
      }
    })
    const inv = invert(a)
    if (!inv) {
      throw new TriangulationRefusal('near-parallel', 'the rays are parallel: they do not meet in one point')
    }
    x = [0, 1, 2].map((r) => dot(inv[r]!, b)) as Vec3
    ranges = inputs.map((inp) => Math.max(dot(sub(x, inp.ray.origin), inp.ray.direction), 1e-6))
  }
  const covariance = invert(a)!
  inputs.forEach((inp) => {
    if (dot(sub(x, inp.ray.origin), inp.ray.direction) <= 0) {
      throw new TriangulationRefusal(
        'behind-camera',
        `the rays meet behind the camera of ${inp.label}: the point cannot be where they cross`
      )
    }
  })
  const dist = inputs.map((inp) => {
    const v = sub(x, inp.ray.origin)
    const t = dot(v, inp.ray.direction)
    return norm([v[0] - t * inp.ray.direction[0], v[1] - t * inp.ray.direction[1], v[2] - t * inp.ray.direction[2]])
  })
  const residual = Math.sqrt(dist.reduce((s, v) => s + v * v, 0) / dist.length)
  const major = majorAxis(covariance)
  return {
    position: x,
    sigma: major.sigma,
    covariance,
    axis: major.axis,
    residual,
    ranges,
    widestAngleDeg
  }
}

/** A surface that a ray can meet: the site ground, or a plane at a height (engine frame, metres). */
export type Surface = Pick<Ground, 'heightAt'>

export interface SurfaceHit {
  position: Vec3
  /** Distance from the camera along the ray, metres. */
  range: number
  /** The angle between the ray and the surface's local plane, degrees. */
  grazingDeg: number
}

/** The first hit of a ray with the surface: a fixed-point walk on the height, a plane per step. */
export function hitSurface(r: WorldRay, surface: Surface, minGrazingDeg: number, what = 'the ray'): SurfaceHit {
  const o = r.origin
  const d = r.direction
  const minSin = Math.sin(minGrazingDeg * DEG)
  let z = surface.heightAt(o[0], o[1])
  let t = 0
  for (let i = 0; i < 80; i++) {
    if (Math.abs(d[2]) < minSin * 0.999) {
      throw new TriangulationRefusal(
        'grazing',
        `${what} runs near-parallel to the surface: ${(Math.asin(Math.abs(d[2])) / DEG).toFixed(2)}° from the horizontal, below the minimum ${minGrazingDeg}°`
      )
    }
    t = (z - o[2]) / d[2]
    if (!(t > 0)) {
      throw new TriangulationRefusal(
        'behind-camera',
        `the surface is behind the camera: ${what} meets the height ${z.toFixed(3)} m at ${t.toFixed(2)} m along it`
      )
    }
    const next = surface.heightAt(o[0] + t * d[0], o[1] + t * d[1])
    if (Math.abs(next - z) < 1e-9) break
    z = next
  }
  const p: Vec3 = [o[0] + t * d[0], o[1] + t * d[1], z]
  // The local plane from the height gradient (central differences over 5 cm)
  const h = 0.05
  const gx = (surface.heightAt(p[0] + h, p[1]) - surface.heightAt(p[0] - h, p[1])) / (2 * h)
  const gy = (surface.heightAt(p[0], p[1] + h) - surface.heightAt(p[0], p[1] - h)) / (2 * h)
  const n: Vec3 = [-gx, -gy, 1]
  const nn = norm(n)
  const grazingDeg = Math.asin(Math.min(1, Math.abs(dot(d, n)) / nn)) / DEG
  if (grazingDeg < minGrazingDeg) {
    throw new TriangulationRefusal(
      'grazing',
      `${what} meets the surface at ${grazingDeg.toFixed(2)}°, below the minimum ${minGrazingDeg}°`
    )
  }
  return { position: p, range: t, grazingDeg }
}

export interface SurfaceIntersection extends SurfaceHit {
  /** The major axis of the covariance of the hit, metres. */
  sigma: number
  covariance: Mat
}

/**
 * One photo and a surface. `cast` gives the ray of any pixel. The hit of the picked pixel is the position; the hits of
 * the pixel moved by one `sigmaPx` along each image axis give the covariance.
 */
export function intersectSurface(
  cast: (pixel: readonly number[]) => WorldRay,
  pixel: readonly number[],
  sigmaPx: number,
  surface: Surface,
  minGrazingDeg: number,
  what: string
): SurfaceIntersection {
  const hit = hitSurface(cast(pixel), surface, minGrazingDeg, what)
  const along = (axis: 0 | 1): Vec3 => {
    const hi = [pixel[0]!, pixel[1]!]
    const lo = [pixel[0]!, pixel[1]!]
    hi[axis]! += sigmaPx
    lo[axis]! -= sigmaPx
    const a = hitSurface(cast(hi), surface, minGrazingDeg, what).position
    const b = hitSurface(cast(lo), surface, minGrazingDeg, what).position
    return [(a[0] - b[0]) / 2, (a[1] - b[1]) / 2, (a[2] - b[2]) / 2]
  }
  const jx = along(0)
  const jy = along(1)
  const covariance: Mat = [0, 1, 2].map((r) => [0, 1, 2].map((c) => jx[r]! * jx[c]! + jy[r]! * jy[c]!))
  return { ...hit, sigma: majorAxis(covariance).sigma, covariance }
}

/** What a caller names as the surface of a one-photo observation. A height is in the site's length unit, on its up axis. */
export type SurfaceSpec = { kind: 'ground' } | { kind: 'plane'; height: number }

export interface PixelPick {
  photo: string
  /** In the EXIF-upright original photo, as in the correspondence files. */
  pixel: readonly number[]
}

export interface PointRequest {
  pixels: readonly PixelPick[]
  /** One pixel only. Default: the ground surface. */
  surface?: SurfaceSpec
}

/** A triangulated position, in the site's frame and units. */
export interface PointObservation {
  method: 'ray' | 'ray-surface'
  position: number[]
  /** One standard deviation: the major axis of the covariance. */
  sigma: number
  /** Root mean square distance from the point to the rays. 0 for a surface hit. */
  residual: number
  /** The reprojection of the position into each photo, against the picked pixel. */
  reprojection: { photo: string; pixel: number[]; residualPx: number }[]
  /** Pixel sigma used for each photo. */
  sigmaPx: Record<string, number>
  /** `ray`: the widest angle between the rays. `ray-surface`: the angle between the ray and the surface. Degrees. */
  angleDeg: number
  /** Distance from each camera to the position, in site units. */
  ranges: Record<string, number>
}

/**
 * Turn picked pixels into a position and a sigma. Two or more different photos: the least-squares intersection of
 * the rays (method `ray`). One photo: the ray meets the surface (method `ray-surface`). A refusal throws
 * `TriangulationRefusal`; bad input throws `SiteError`.
 */
export function observePoint(site: Site, req: PointRequest): PointObservation {
  const picks = req.pixels
  if (picks.length === 0) throw new SiteError('observe point needs at least one pixel')
  for (const p of picks) {
    if (p.pixel.length !== 2 || !p.pixel.every((v) => Number.isFinite(v))) {
      throw new SiteError(`pixel of photo "${p.photo}" must be two numbers`)
    }
  }
  const cams = picks.map((p) => registered(site, p.photo))
  const gates = site.settings.gates
  const sigmaPx = Object.fromEntries(picks.map((p, i) => [p.photo, cams[i]!.sigmaPx]))
  const toSite = (v: Vec3): number[] => fromInternal(site.frame, v)
  const len = (m: number): number => lengthFromInternal(site.frame, m)

  const reproject = (position: Vec3): PointObservation['reprojection'] =>
    picks.map((p, i) => {
      const pr = project(cams[i]!.pose, cams[i]!.size, position).pixel
      return pr
        ? { photo: p.photo, pixel: pr, residualPx: Math.hypot(pr[0] - p.pixel[0]!, pr[1] - p.pixel[1]!) }
        : { photo: p.photo, pixel: [], residualPx: Infinity }
    })

  if (picks.length === 1) {
    const pick = picks[0]!
    const cam = cams[0]!
    const spec = req.surface ?? { kind: 'ground' }
    const surface: Surface =
      spec.kind === 'ground'
        ? site.ground
        : {
            heightAt: (
              (z: number) => () =>
                z
            )(lengthToInternal(site.frame, spec.height))
          }
    const hit = intersectSurface(
      (px) => castRay(cam, pick.photo, px),
      pick.pixel,
      cam.sigmaPx,
      surface,
      gates.minGrazingDeg,
      `the ray of photo "${pick.photo}"`
    )
    return {
      method: 'ray-surface',
      position: toSite(hit.position),
      sigma: len(hit.sigma),
      residual: 0,
      reprojection: reproject(hit.position),
      sigmaPx,
      angleDeg: hit.grazingDeg,
      ranges: { [pick.photo]: len(hit.range) }
    }
  }

  if (req.surface !== undefined) {
    throw new SiteError(
      'a surface is for one pixel: give one pixel and a surface, or two or more pixels and no surface'
    )
  }
  if (new Set(picks.map((p) => p.photo)).size !== picks.length) {
    throw new SiteError(
      'the pixels must come from different photos: two pixels of one photo give two rays from one point'
    )
  }
  const inputs: RayInput[] = picks.map((p, i) => ({
    label: `photo "${p.photo}"`,
    ray: castRay(cams[i]!, p.photo, p.pixel),
    sigmaAngle: cams[i]!.sigmaPx * angularPerPixel(cams[i]!, p.photo, p.pixel)
  }))
  const hit = intersectRays(inputs, gates.minRayAngleDeg)
  return {
    method: 'ray',
    position: toSite(hit.position),
    sigma: len(hit.sigma),
    residual: len(hit.residual),
    reprojection: reproject(hit.position),
    sigmaPx,
    angleDeg: hit.widestAngleDeg,
    ranges: Object.fromEntries(picks.map((p, i) => [p.photo, len(hit.ranges[i]!)]))
  }
}
