// A z-buffer rasteriser for the guide images. It draws the triangles of a scene from a camera pose through the same
// projection as everything else (`projectCameraPoint` in camera.ts, which is where `k1` acts).
//
// Order of work for each triangle, which matters:
//   1. Move the vertices to camera space (x right, y forward, z up).
//   2. Clip the polygon in camera space against the near plane and four side planes. Lens distortion is not applied
//      yet. A vertex behind the camera, pushed through `k1` first, comes out on the wrong side of the image and the
//      face flips; clipped first, it never exists.
//   3. Project. Under `k1` a straight 3D edge is a curve on the image, so each triangle splits into four until its
//      edges are straight to a small fraction of a pixel.
//   4. Fill with edge functions at the pixel centres, both windings (a surface is seen from either side), and keep the
//      nearer depth at each pixel. Ties keep the first triangle.

import { projectCameraPoint, rotation, toCameraWith, type CameraPose, type ImageSize } from './camera.js'
import type { Scene } from './geometry.js'

/** Nearest depth that is drawn, metres. */
export const NEAR = 0.01
/** A projected edge may leave its chord by this many pixels before the triangle splits. */
const FLATNESS_PX = 0.1
const MAX_SPLIT_DEPTH = 6

export interface Raster {
  width: number
  height: number
  /** The scene triangle at each pixel, row by row, or -1. */
  triangle: Int32Array
  /** Depth along the viewing direction at each pixel, or Infinity. */
  depth: Float64Array
}

type P = [number, number, number]

/** The half-width, on the plane y = 1, of the box that holds everything the image can show. */
function visibleHalfWidth(pose: CameraPose, size: ImageSize): number {
  const rho = Math.hypot(size.widthPx / 2, size.heightPx / 2) / pose.focalPx
  const k1 = pose.k1
  if (k1 === 0) return rho
  // Undo r (1 + k1 r²) = rho by bisection, on the part where the map rises
  const peak = k1 < 0 ? 1 / Math.sqrt(-3 * k1) : Infinity
  let [lo, hi] = [0, Math.min(rho * 4 + 1, peak)]
  if (hi * (1 + k1 * hi * hi) < rho) lo = hi
  else
    for (let i = 0; i < 80; i++) {
      const mid = (lo + hi) / 2
      if (mid * (1 + k1 * mid * mid) < rho) lo = mid
      else hi = mid
    }
  const r = lo === hi ? lo : (lo + hi) / 2
  // Past the peak the map folds back. The corner of the box is √2 times as far out as its side.
  return k1 < 0 ? Math.min(r, peak / Math.SQRT2) : r
}

/** Sutherland–Hodgman against `a·x + b·y + c·z >= 0`. */
function clip(poly: P[], a: number, b: number, c: number, d: number): P[] {
  const out: P[] = []
  for (let i = 0; i < poly.length; i++) {
    const [p, q] = [poly[i]!, poly[(i + 1) % poly.length]!]
    const [fp, fq] = [a * p[0] + b * p[1] + c * p[2] + d, a * q[0] + b * q[1] + c * q[2] + d]
    if (fp >= 0) out.push(p)
    if (fp >= 0 !== fq >= 0) {
      const t = fp / (fp - fq)
      out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t])
    }
  }
  return out
}

export function rasterise(scene: Scene, pose: CameraPose, size: ImageSize): Raster {
  const { widthPx: width, heightPx: height } = size
  const triangle = new Int32Array(width * height).fill(-1)
  const depth = new Float64Array(width * height).fill(Infinity)
  const r = rotation(pose.yaw, pose.pitch, pose.roll)
  const half = visibleHalfWidth(pose, size)
  const distorted = pose.k1 !== 0

  const fill = (id: number, a: P, b: P, c: P): void => {
    const pa = projectCameraPoint(pose, size, a)
    const pb = projectCameraPoint(pose, size, b)
    const pc = projectCameraPoint(pose, size, c)
    if (!pa.pixel || !pb.pixel || !pc.pixel) return
    const [ax, ay] = pa.pixel
    const [bx, by] = pb.pixel
    const [cx, cy] = pc.pixel
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
    if (!(Math.abs(area) > 1e-12)) return
    const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5))
    const x1 = Math.min(width - 1, Math.floor(Math.max(ax, bx, cx) - 0.5))
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5))
    const y1 = Math.min(height - 1, Math.floor(Math.max(ay, by, cy) - 0.5))
    if (x0 > x1 || y0 > y1) return
    const [wa, wb, wc] = [1 / pa.depth, 1 / pb.depth, 1 / pc.depth]
    const inv = 1 / area
    // Neighbours that split differently leave gaps of up to FLATNESS_PX between their straight edges; a pixel centre
    // that close to an edge counts as inside. Without distortion nothing splits, and the test is exact.
    const slack = distorted ? FLATNESS_PX * Math.abs(inv) : 0
    const [s0, s1, s2] = [
      slack * Math.hypot(cx - bx, cy - by),
      slack * Math.hypot(ax - cx, ay - cy),
      slack * Math.hypot(bx - ax, by - ay)
    ]
    for (let y = y0; y <= y1; y++) {
      const py = y + 0.5
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5
        // Barycentric weights; the sign of `area` is divided out, so both windings fill
        const l0 = ((bx - px) * (cy - py) - (by - py) * (cx - px)) * inv
        const l1 = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) * inv
        const l2 = 1 - l0 - l1
        if (l0 < -s0 || l1 < -s1 || l2 < -s2) continue
        const z = 1 / (l0 * wa + l1 * wb + l2 * wc)
        const i = y * width + x
        if (z < depth[i]!) {
          depth[i] = z
          triangle[i] = id
        }
      }
    }
  }

  const split = (id: number, a: P, b: P, c: P, level: number): void => {
    if (distorted) {
      const verts = [a, b, c].map((v) => projectCameraPoint(pose, size, v).pixel)
      if (verts.some((v) => !v)) return
      let dev = 0
      for (let i = 0; i < 3; i++) {
        const [p, q] = [[a, b, c][i]!, [a, b, c][(i + 1) % 3]!]
        const m = projectCameraPoint(pose, size, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (p[2] + q[2]) / 2]).pixel
        if (!m) return
        const [u, v] = [verts[i]!, verts[(i + 1) % 3]!]
        dev = Math.max(dev, Math.hypot(m[0] - (u[0] + v[0]) / 2, m[1] - (u[1] + v[1]) / 2))
      }
      // Wholly beyond one side of the image, by more than the curve could swing back
      const margin = 2 * dev + 2
      const xs = verts.map((v) => v![0])
      const ys = verts.map((v) => v![1])
      if (
        Math.min(...xs) > width + margin ||
        Math.max(...xs) < -margin ||
        Math.min(...ys) > height + margin ||
        Math.max(...ys) < -margin
      )
        return
      if (dev > FLATNESS_PX && level < MAX_SPLIT_DEPTH) {
        const mid = (p: P, q: P): P => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (p[2] + q[2]) / 2]
        const [ab, bc, ca] = [mid(a, b), mid(b, c), mid(c, a)]
        split(id, a, ab, ca, level + 1)
        split(id, ab, b, bc, level + 1)
        split(id, ca, bc, c, level + 1)
        split(id, ab, bc, ca, level + 1)
        return
      }
    }
    fill(id, a, b, c)
  }

  const n = scene.objectOf.length
  const pos = scene.positions
  for (let t = 0; t < n; t++) {
    let poly: P[] = [0, 1, 2].map(
      (k) => toCameraWith(r, pose, [pos[t * 9 + k * 3]!, pos[t * 9 + k * 3 + 1]!, pos[t * 9 + k * 3 + 2]!]) as P
    )
    // Near plane first, then the four sides: |x| <= half · y and |z| <= half · y
    poly = clip(poly, 0, 1, 0, -NEAR)
    if (poly.length < 3) continue
    poly = clip(poly, -1, half, 0, 0)
    if (poly.length < 3) continue
    poly = clip(poly, 1, half, 0, 0)
    if (poly.length < 3) continue
    poly = clip(poly, 0, half, -1, 0)
    if (poly.length < 3) continue
    poly = clip(poly, 0, half, 1, 0)
    if (poly.length < 3) continue
    for (let k = 1; k + 1 < poly.length; k++) split(t, poly[0]!, poly[k]!, poly[k + 1]!, 0)
  }
  return { width, height, triangle, depth }
}
