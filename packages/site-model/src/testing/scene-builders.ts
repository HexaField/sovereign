// Scenes and a brute-force ray tracer for the renderer tests. The tracer shares no code with the rasteriser: it turns
// each pixel into a ray (undoing `k1` by Newton steps) and intersects the triangles one by one.

import { rotation, type CameraPose, type ImageSize } from '../camera.js'
import type { Scene } from '../geometry.js'

export interface TestBox {
  id: string
  /** Engine frame, metres. */
  min: [number, number, number]
  max: [number, number, number]
  colour?: [number, number, number]
}

const BOX_TRIANGLES = [
  [0, 2, 1],
  [0, 3, 2],
  [4, 5, 6],
  [4, 6, 7],
  [0, 1, 5],
  [0, 5, 4],
  [1, 2, 6],
  [1, 6, 5],
  [2, 3, 7],
  [2, 7, 6],
  [3, 0, 4],
  [3, 4, 7]
]

function corners(b: TestBox): number[][] {
  const [x0, y0, z0] = b.min
  const [x1, y1, z1] = b.max
  return [
    [x0, y0, z0],
    [x1, y0, z0],
    [x1, y1, z0],
    [x0, y1, z0],
    [x0, y0, z1],
    [x1, y0, z1],
    [x1, y1, z1],
    [x0, y1, z1]
  ]
}

/** A scene of boxes and loose triangles (9 numbers each, with an object id and a colour). */
export function makeScene(
  boxes: TestBox[],
  triangles: { id: string; xyz: number[]; colour?: [number, number, number] }[] = []
): Scene {
  const ids: string[] = []
  const positions: number[] = []
  const objectOf: number[] = []
  const colours: number[] = []
  const objectIndex = (id: string): number => {
    let i = ids.indexOf(id)
    if (i < 0) i = ids.push(id) - 1
    return i
  }
  for (const b of boxes) {
    const c = corners(b)
    const o = objectIndex(b.id)
    for (const t of BOX_TRIANGLES) {
      for (const v of t) positions.push(...c[v]!)
      objectOf.push(o)
      colours.push(...(b.colour ?? [200, 100, 50]))
    }
  }
  for (const t of triangles) {
    const o = objectIndex(t.id)
    positions.push(...t.xyz)
    objectOf.push(o)
    colours.push(...(t.colour ?? [10, 200, 10]))
  }
  return {
    objects: ids.map((id) => ({ id, ancestors: [] })),
    positions: Float64Array.from(positions),
    objectOf: Uint32Array.from(objectOf),
    colours: Uint8Array.from(colours),
    replaced: [],
    unmatchedReplaces: []
  }
}

/** The triangle index (or -1) seen at each pixel centre, and the camera-space depth of the hit. */
export function trace(scene: Scene, pose: CameraPose, size: ImageSize): { tri: Int32Array; depth: Float64Array } {
  const r = rotation(pose.yaw, pose.pitch, pose.roll)
  const tri = new Int32Array(size.widthPx * size.heightPx).fill(-1)
  const depth = new Float64Array(size.widthPx * size.heightPx).fill(Infinity)
  const n = scene.objectOf.length
  const p = scene.positions
  for (let py = 0; py < size.heightPx; py++) {
    for (let px = 0; px < size.widthPx; px++) {
      const dx = (px + 0.5 - size.widthPx / 2) / pose.focalPx
      const dy = (py + 0.5 - size.heightPx / 2) / pose.focalPx
      const rho = Math.hypot(dx, dy)
      // r (1 + k1 r²) = rho, from r = rho
      let q = rho
      for (let i = 0; i < 40; i++) q -= (q * (1 + pose.k1 * q * q) - rho) / (1 + 3 * pose.k1 * q * q)
      const k = rho === 0 ? 1 : q / rho
      const cam = [dx * k, 1, -dy * k]
      const dir = [0, 1, 2].map((a) => r[a]![0]! * cam[0]! + r[a]![1]! * cam[1]! + r[a]![2]! * cam[2]!)
      let best = Infinity
      for (let t = 0; t < n; t++) {
        const h = intersect(pose.position, dir, p, t * 9)
        if (h !== undefined && h < best) {
          best = h
          tri[py * size.widthPx + px] = t
          depth[py * size.widthPx + px] = h * cam[1]!
        }
      }
    }
  }
  return { tri, depth }
}

/** Möller–Trumbore, both sides. The distance along the ray, or undefined. */
function intersect(o: readonly number[], d: number[], p: Float64Array, at: number): number | undefined {
  const e1 = [p[at + 3]! - p[at]!, p[at + 4]! - p[at + 1]!, p[at + 5]! - p[at + 2]!]
  const e2 = [p[at + 6]! - p[at]!, p[at + 7]! - p[at + 1]!, p[at + 8]! - p[at + 2]!]
  const h = [d[1]! * e2[2]! - d[2]! * e2[1]!, d[2]! * e2[0]! - d[0]! * e2[2]!, d[0]! * e2[1]! - d[1]! * e2[0]!]
  const a = e1[0]! * h[0]! + e1[1]! * h[1]! + e1[2]! * h[2]!
  if (Math.abs(a) < 1e-12) return undefined
  const s = [o[0]! - p[at]!, o[1]! - p[at + 1]!, o[2]! - p[at + 2]!]
  const u = (s[0]! * h[0]! + s[1]! * h[1]! + s[2]! * h[2]!) / a
  if (u < 0 || u > 1) return undefined
  const q = [s[1]! * e1[2]! - s[2]! * e1[1]!, s[2]! * e1[0]! - s[0]! * e1[2]!, s[0]! * e1[1]! - s[1]! * e1[0]!]
  const v = (d[0]! * q[0]! + d[1]! * q[1]! + d[2]! * q[2]!) / a
  if (v < 0 || u + v > 1) return undefined
  const t = (e2[0]! * q[0]! + e2[1]! * q[1]! + e2[2]! * q[2]!) / a
  return t > 1e-9 ? t : undefined
}

/** Pixels where `got` and `want` differ and the reference has no edge within one pixel: these are real errors. */
export function mismatchesAwayFromEdges(
  want: Int32Array,
  got: Int32Array,
  size: ImageSize,
  idOf: (tri: number) => number
): number[] {
  const bad: number[] = []
  const at = (x: number, y: number): number =>
    want[y * size.widthPx + x]! < 0 ? -1 : idOf(want[y * size.widthPx + x]!)
  const gotId = (i: number): number => (got[i]! < 0 ? -1 : idOf(got[i]!))
  for (let y = 0; y < size.heightPx; y++) {
    for (let x = 0; x < size.widthPx; x++) {
      const i = y * size.widthPx + x
      if (at(x, y) === gotId(i)) continue
      let edge = false
      for (let dy = -1; dy <= 1 && !edge; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const [nx, ny] = [x + dx, y + dy]
          if (nx < 0 || ny < 0 || nx >= size.widthPx || ny >= size.heightPx) continue
          if (at(nx, ny) !== at(x, y)) {
            edge = true
            break
          }
        }
      if (!edge) bad.push(i)
    }
  }
  return bad
}
