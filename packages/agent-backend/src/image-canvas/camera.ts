// Pinhole camera calibrated to one photo: a port of the reference camera model.
//
// Pixel coordinates are those of the EXIF-oriented photo. The world frame is in metres: Z up, Z = 0 the ground
// plane, X from vertical A's base to vertical B's base (made horizontal), Y horizontal and away from the camera.
// The design frame is the world frame moved so that its origin is under vertical A in X and on the origin edge in Y.

export type Vec3 = [number, number, number]
export type Px = [number, number]

/** Width of the sensor diagonal of a 35 mm frame, in mm. */
const DIAGONAL_35MM = 43.27

/** The camera numbers a calibration file holds. */
export interface CameraData {
  focalPx: number
  principal: Px
  /** Vertical vanishing point, in pixels. Null when both verticals are parallel in the image. */
  verticalVanishingPoint: Px | null
  /** Rows: the world X, Y and Z axes in camera coordinates. */
  rotation: [Vec3, Vec3, Vec3]
  heightM: number
  /** Design origin in world coordinates. */
  origin: Vec3
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const scale = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k]
const norm = (a: Vec3) => Math.hypot(a[0], a[1], a[2])
const unit = (a: Vec3): Vec3 => scale(a, 1 / norm(a))
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0]
]

/** Focal length in pixels from the 35 mm equivalent. The photo is a 4:3 sensor frame, cropped to its width. */
export function focalPixels(focal35mm: number, width: number): number {
  return (focal35mm / DIAGONAL_35MM) * Math.hypot(width, (width * 3) / 4)
}

export class Camera {
  readonly data: CameraData
  private readonly up: Vec3

  constructor(data: CameraData) {
    this.data = data
    this.up = data.rotation[2]
  }

  /** The unit ray of a pixel, in camera coordinates. */
  private ray(u: number, v: number): Vec3 {
    const { focalPx: f, principal } = this.data
    return unit([(u - principal[0]) / f, (v - principal[1]) / f, 1])
  }

  /** Camera-frame point where the pixel's ray meets the horizontal plane at world height z. Null at or above the horizon. */
  planeCam(u: number, v: number, z: number): Vec3 | null {
    const r = this.ray(u, v)
    const d = dot(r, this.up)
    if (d >= -1e-9) return null
    return scale(r, (z - this.data.heightM) / d)
  }

  private toWorld(p: Vec3): Vec3 {
    const [x, y, z] = this.data.rotation
    return [dot(x, p), dot(y, p), dot(z, p) + this.data.heightM]
  }

  toCam(p: Vec3): Vec3 {
    const [x, y, z] = this.data.rotation
    const q: Vec3 = [p[0], p[1], p[2] - this.data.heightM]
    return [
      x[0] * q[0] + y[0] * q[1] + z[0] * q[2],
      x[1] * q[0] + y[1] * q[1] + z[1] * q[2],
      x[2] * q[0] + y[2] * q[1] + z[2] * q[2]
    ]
  }

  /** The pixel of a world point. Meaningless for a point behind the camera: clip first. */
  project(p: Vec3): Px {
    const c = this.toCam(p)
    return [
      (this.data.focalPx * c[0]) / c[2] + this.data.principal[0],
      (this.data.focalPx * c[1]) / c[2] + this.data.principal[1]
    ]
  }

  /** The world point on the horizontal plane at height z that a pixel shows. Null for a pixel at or above the horizon. */
  pixelToPlane(u: number, v: number, z = 0): Vec3 | null {
    const p = this.planeCam(u, v, z)
    return p && this.toWorld(p)
  }

  /** Height of the point straight above a ground point that appears at image row v. */
  heightAbove(ground: Vec3, v: number): number {
    let lo = ground[2] - 0.5
    let hi = ground[2] + 5
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2
      if (this.project([ground[0], ground[1], mid])[1] > v) lo = mid
      else hi = mid
    }
    return (lo + hi) / 2
  }

  designToWorld(p: Vec3): Vec3 {
    const o = this.data.origin
    return [p[0] + o[0], p[1] + o[1], p[2] + o[2]]
  }

  worldToDesign(p: Vec3): Vec3 {
    return sub(p, this.data.origin)
  }

  /** Camera pitch below the horizon, in degrees. */
  get pitchDeg(): number {
    // The world down axis in camera coordinates is -up; its component along the optical axis is the sine of the pitch.
    return (Math.asin(-this.up[2]) * 180) / Math.PI
  }
}

export interface CameraInput {
  size: Px
  focalPx: number
  /** [top, base] of two vertical edges. */
  verticals: [[Px, Px], [Px, Px]]
  baseDistanceM: number
  originEdgePx: Px
}

const line = (p: Px, q: Px): Vec3 => cross([p[0], p[1], 1], [q[0], q[1], 1])

/** Calibrate from two vertical edges, the distance between their bases and the pixel that sets the design origin's Y. */
export function calibrateCamera(input: CameraInput): Camera {
  const { size, focalPx, verticals, baseDistanceM, originEdgePx } = input
  const principal: Px = [size[0] / 2, size[1] / 2]
  const [[topA, baseA], [topB, baseB]] = verticals
  if (!(baseDistanceM > 0)) throw new Error('baseDistanceM must be more than 0')
  const vpH = cross(line(topA, baseA), line(topB, baseB))
  if (norm(vpH) < 1e-9) throw new Error('the two vertical edges are the same line')
  // Parallel image lines meet at infinity (vpH[2] = 0): the direction is still right, the sign follows the lines.
  const finite = Math.abs(vpH[2]) > 1e-12
  const vp = finite ? ([vpH[0] / vpH[2], vpH[1] / vpH[2]] as Px) : null
  const hom: Vec3 = finite ? [vp![0], vp![1], 1] : vpH
  const down = unit([(hom[0] - principal[0] * hom[2]) / focalPx, (hom[1] - principal[1] * hom[2]) / focalPx, hom[2]])
  const up = scale(down, -1)

  // Every ground distance scales linearly with the camera height: solve with height 1, then rescale.
  const unitCam = new Camera({
    focalPx,
    principal,
    verticalVanishingPoint: vp,
    rotation: [[1, 0, 0], [0, 1, 0], up],
    heightM: 1,
    origin: [0, 0, 0]
  })
  const groundA = unitCam.planeCam(baseA[0], baseA[1], 0)
  const groundB = unitCam.planeCam(baseB[0], baseB[1], 0)
  if (!groundA || !groundB)
    throw new Error('a vertical base is at or above the horizon: check the pixel pairs ([top, base])')
  const span = norm(sub(groundB, groundA))
  if (span < 1e-9) throw new Error('the two vertical bases are the same point')
  const heightM = baseDistanceM / span

  let xc = sub(groundB, groundA)
  xc = unit(sub(xc, scale(up, dot(xc, up))))
  let yc = cross(up, xc) // right-handed with X and Z = up
  if (yc[2] < 0) yc = scale(yc, -1) // Y points away from the camera
  const camera = new Camera({
    focalPx,
    principal,
    verticalVanishingPoint: vp,
    rotation: [xc, yc, up],
    heightM,
    origin: [0, 0, 0]
  })
  const a = camera.pixelToPlane(baseA[0], baseA[1])!
  const edge = camera.pixelToPlane(originEdgePx[0], originEdgePx[1])
  if (!edge) throw new Error('originEdgePx is at or above the horizon')
  return new Camera({ ...camera.data, origin: [a[0], edge[1], 0] })
}
