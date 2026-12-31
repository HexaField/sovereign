// The one place where a site's units and up axis are converted.
//
// Inside the engine every position is in metres, right-handed, with Z up. At zero yaw the camera looks along +Y.
// A site declares its own units (`mm` or `m`) and up axis (`y` or `z`). For `y`, the camera looks along -Z at zero
// yaw (the glTF convention), which maps to +Y here: internal = [x, -z, y]. Angles are the same in both frames:
// the map is a rotation about the X axis, so yaw, pitch and roll keep their sense.

import type { Vec3 } from './linalg.js'

export type Units = 'mm' | 'm'
export type UpAxis = 'y' | 'z'

export interface Frame {
  units: Units
  up: UpAxis
}

/** Metres per site unit. */
export function unitScale(units: Units): number {
  return units === 'mm' ? 0.001 : 1
}

/** A position (or a vector) in the site's frame and units, to the engine's frame and metres. */
export function toInternal(frame: Frame, p: readonly number[]): Vec3 {
  const s = unitScale(frame.units)
  const [x, y, z] = [p[0]! * s, p[1]! * s, p[2]! * s]
  return frame.up === 'z' ? [x, y, z] : [x, -z, y]
}

/** The reverse of `toInternal`. */
export function fromInternal(frame: Frame, p: readonly number[]): Vec3 {
  const s = 1 / unitScale(frame.units)
  const [x, y, z] = [p[0]!, p[1]!, p[2]!]
  return frame.up === 'z' ? [x * s, y * s, z * s] : [x * s, z * s, -y * s]
}

/** A length in site units, to metres. */
export function lengthToInternal(frame: Frame, v: number): number {
  return v * unitScale(frame.units)
}

export function lengthFromInternal(frame: Frame, v: number): number {
  return v / unitScale(frame.units)
}

/** Which internal axis (0 = X, 1 = Y, 2 = Z) a site axis (`x`, `y` or `z`) lies on, and its sign. */
export function axisToInternal(frame: Frame, axis: 'x' | 'y' | 'z'): { index: 0 | 1 | 2; sign: 1 | -1 } {
  if (frame.up === 'z') return { index: axis === 'x' ? 0 : axis === 'y' ? 1 : 2, sign: 1 }
  if (axis === 'x') return { index: 0, sign: 1 }
  if (axis === 'y') return { index: 2, sign: 1 }
  return { index: 1, sign: -1 }
}
