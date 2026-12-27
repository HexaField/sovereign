// The one projection implementation. The solver, the triangulator, the renderer and every tool call it.
//
// Pinhole camera plus one radial term, in the engine's frame (metres, Z up, camera looks along +Y at zero yaw).
// The principal point is the image centre. `x' = x (1 + k1 r²)` on normalised coordinates.

import { matMul3, type Vec3 } from './linalg.js'

export interface CameraPose {
  /** Engine frame, metres. */
  position: Vec3
  /** Radians. Yaw turns about the up axis (positive turns left, seen from above), pitch looks up when positive. */
  yaw: number
  pitch: number
  roll: number
  focalPx: number
  k1: number
}

export interface ImageSize {
  widthPx: number
  heightPx: number
}

/** Camera-to-world rotation: `Rz(yaw) Rx(pitch) Ry(roll)`. */
export function rotation(yaw: number, pitch: number, roll: number): number[][] {
  const [cy, sy] = [Math.cos(yaw), Math.sin(yaw)]
  const [cp, sp] = [Math.cos(pitch), Math.sin(pitch)]
  const [cr, sr] = [Math.cos(roll), Math.sin(roll)]
  const rz = [
    [cy, -sy, 0],
    [sy, cy, 0],
    [0, 0, 1]
  ]
  const rx = [
    [1, 0, 0],
    [0, cp, -sp],
    [0, sp, cp]
  ]
  const ry = [
    [cr, 0, sr],
    [0, 1, 0],
    [-sr, 0, cr]
  ]
  return matMul3(matMul3(rz, rx), ry)
}

/** A world point in camera coordinates: x right, y forward (depth), z up. */
export function toCamera(cam: CameraPose, p: readonly number[]): Vec3 {
  const r = rotation(cam.yaw, cam.pitch, cam.roll)
  const d = [p[0]! - cam.position[0], p[1]! - cam.position[1], p[2]! - cam.position[2]]
  return [0, 1, 2].map((c) => d[0]! * r[0]![c]! + d[1]! * r[1]![c]! + d[2]! * r[2]![c]!) as Vec3
}

export interface Projection {
  /** Pixel coordinates (x right, y down). Undefined when the point is at or behind the camera. */
  pixel: [number, number] | undefined
  /** Distance along the viewing direction. */
  depth: number
}

/** Pixel of a world point. A point at or behind the camera plane (depth <= 0) has no pixel. */
export function project(cam: CameraPose, size: ImageSize, p: readonly number[]): Projection {
  const d = toCamera(cam, p)
  const depth = d[1]
  if (!(depth > 1e-9)) return { pixel: undefined, depth }
  const u = d[0] / depth
  const v = -d[2] / depth
  const s = 1 + cam.k1 * (u * u + v * v)
  return { pixel: [size.widthPx / 2 + cam.focalPx * u * s, size.heightPx / 2 + cam.focalPx * v * s], depth }
}

export interface WorldRay {
  /** The camera position. Engine frame, metres. */
  origin: Vec3
  /** A unit vector, engine frame. */
  direction: Vec3
}

/**
 * The world ray of a pixel: the inverse of `project`, with the radial term undone. The distorted radius `rd = r (1 + k1
 * r²)` is solved for `r` by Newton's method. A pixel for which the model has no solution (`1 + 3 k1 r² <= 0`, past the
 * turning point of the radial curve) has no ray: undefined.
 */
export function pixelRay(cam: CameraPose, size: ImageSize, pixel: readonly number[]): WorldRay | undefined {
  const ud = (pixel[0]! - size.widthPx / 2) / cam.focalPx
  const vd = (pixel[1]! - size.heightPx / 2) / cam.focalPx
  const rd = Math.hypot(ud, vd)
  let r = rd
  if (cam.k1 !== 0) {
    let converged = false
    for (let i = 0; i < 60; i++) {
      const f = r * (1 + cam.k1 * r * r) - rd
      const df = 1 + 3 * cam.k1 * r * r
      if (!(df > 1e-9)) return undefined
      const step = f / df
      r -= step
      if (Math.abs(step) < 1e-14) {
        converged = true
        break
      }
    }
    if (!converged || !(1 + 3 * cam.k1 * r * r > 1e-9) || r < 0) return undefined
  }
  const s = rd === 0 ? 1 : r / rd
  const dc = [ud * s, 1, -vd * s]
  const norm = Math.hypot(dc[0]!, dc[1]!, dc[2]!)
  const rot = rotation(cam.yaw, cam.pitch, cam.roll)
  const direction = [0, 1, 2].map(
    (i) => (rot[i]![0]! * dc[0]! + rot[i]![1]! * dc[1]! + rot[i]![2]! * dc[2]!) / norm
  ) as Vec3
  return { origin: [cam.position[0], cam.position[1], cam.position[2]], direction }
}

/** Does the pixel lie inside the image? */
export function inImage(size: ImageSize, pixel: readonly [number, number]): boolean {
  return pixel[0] >= 0 && pixel[0] <= size.widthPx && pixel[1] >= 0 && pixel[1] <= size.heightPx
}
