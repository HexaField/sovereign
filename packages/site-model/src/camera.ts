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
  return toCameraWith(rotation(cam.yaw, cam.pitch, cam.roll), cam, p)
}

/** `toCamera` with the rotation of `rotation(...)` computed once by the caller, for many points. */
export function toCameraWith(r: number[][], cam: CameraPose, p: readonly number[]): Vec3 {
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
  return projectCameraPoint(cam, size, toCamera(cam, p))
}

/** Pixel of a point that is already in camera coordinates (x right, y forward, z up). The one place `k1` acts. */
export function projectCameraPoint(cam: CameraPose, size: ImageSize, d: readonly number[]): Projection {
  const depth = d[1]!
  if (!(depth > 1e-9)) return { pixel: undefined, depth }
  const u = d[0]! / depth
  const v = -d[2]! / depth
  const s = 1 + cam.k1 * (u * u + v * v)
  return { pixel: [size.widthPx / 2 + cam.focalPx * u * s, size.heightPx / 2 + cam.focalPx * v * s], depth }
}

/** Does the pixel lie inside the image? */
export function inImage(size: ImageSize, pixel: readonly [number, number]): boolean {
  return pixel[0] >= 0 && pixel[0] <= size.widthPx && pixel[1] >= 0 && pixel[1] <= size.heightPx
}
