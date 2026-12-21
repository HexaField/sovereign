// The guide's geometry: faces of boxes and planes, back-face cull, near-plane clip, painter's order.

import { Camera, type Px, type Vec3 } from './camera.js'

export type Rgb = [number, number, number]

/** Built-in colours: one flat colour per material or face orientation. */
export const COLOURS: Readonly<Record<string, Rgb>> = {
  gravel: [232, 222, 196],
  mulch: [70, 48, 34],
  herbs: [95, 138, 53],
  'timber-top': [222, 184, 132],
  riser: [150, 108, 64],
  'side-timber': [176, 132, 82],
  'wall-face': [196, 150, 96]
}

/** A built-in colour name or [r, g, b] with whole numbers 0 to 255. */
export type ColourSpec = string | number[]

export function parseColour(c: ColourSpec): Rgb {
  if (typeof c === 'string') {
    const rgb = COLOURS[c]
    if (!rgb) throw new Error(`unknown colour "${c}": use one of ${Object.keys(COLOURS).join(', ')} or [r, g, b]`)
    return rgb
  }
  if (c.length !== 3 || c.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`colour must be a name or [r, g, b] with whole numbers from 0 to 255 (got ${JSON.stringify(c)})`)
  }
  return c as Rgb
}

/** An axis-aligned box in design coordinates (metres). The top face takes `topColour`, the four sides `colour`. */
export interface Box {
  x: [number, number]
  y: [number, number]
  z: [number, number]
  colour: ColourSpec
  topColour?: ColourSpec
}

/** A flat quad in design coordinates, in order around its edge. */
export interface Plane {
  points: [Vec3, Vec3, Vec3, Vec3]
  colour: ColourSpec
}

interface Face {
  quad: Vec3[]
  normal: Vec3
  top: boolean
}

/** The top and four sides of a box. The bottom is never seen. */
export function boxFaces(b: Pick<Box, 'x' | 'y' | 'z'>): Face[] {
  const [x0, x1] = b.x
  const [y0, y1] = b.y
  const [z0, z1] = b.z
  return [
    {
      top: true,
      normal: [0, 0, 1],
      quad: [
        [x0, y0, z1],
        [x1, y0, z1],
        [x1, y1, z1],
        [x0, y1, z1]
      ]
    },
    {
      top: false,
      normal: [0, -1, 0],
      quad: [
        [x0, y0, z0],
        [x1, y0, z0],
        [x1, y0, z1],
        [x0, y0, z1]
      ]
    },
    {
      top: false,
      normal: [0, 1, 0],
      quad: [
        [x0, y1, z0],
        [x1, y1, z0],
        [x1, y1, z1],
        [x0, y1, z1]
      ]
    },
    {
      top: false,
      normal: [-1, 0, 0],
      quad: [
        [x0, y0, z0],
        [x0, y1, z0],
        [x0, y1, z1],
        [x0, y0, z1]
      ]
    },
    {
      top: false,
      normal: [1, 0, 0],
      quad: [
        [x1, y0, z0],
        [x1, y1, z0],
        [x1, y1, z1],
        [x1, y0, z1]
      ]
    }
  ]
}

/** Planes closer to the camera than this (camera z, metres) are cut off before projection. */
export const NEAR_PLANE_M = 0.2

/** The part of a polygon in front of the near plane. Fewer than three points means nothing is left. */
export function clipNear(camera: Camera, pts: Vec3[], near = NEAR_PLANE_M): Vec3[] {
  const out: Vec3[] = []
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % pts.length]
    const za = camera.toCam(a)[2]
    const zb = camera.toCam(b)[2]
    if (za > near) out.push(a)
    if (za > near !== zb > near) {
      const t = (near - za) / (zb - za)
      out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])])
    }
  }
  return out
}

export interface DrawnPolygon {
  colour: Rgb
  /** Pixels, after the near-plane clip. */
  px: Px[]
  /** Mean camera depth of the polygon's corners, metres. */
  depth: number
}

/** A plane on the ground (every corner at Z = 0): it lies under everything else. */
const onGround = (pts: Vec3[]) => pts.every((p) => p[2] === 0)

/**
 * Every visible polygon of the scene in drawing order: planes on the ground (Z = 0) first, then the rest, each group
 * far to near by the camera depth of the polygon's centre. Right for boxes that do not overlap.
 */
export function scenePolygons(camera: Camera, boxes: Box[], planes: Plane[]): DrawnPolygon[] {
  const items: { colour: Rgb; world: Vec3[]; depth: number; ground: boolean }[] = []
  const add = (colour: Rgb, design: Vec3[], ground: boolean) => {
    const world = design.map((p) => camera.designToWorld(p))
    const depth = world.reduce((s, p) => s + camera.toCam(p)[2], 0) / world.length
    items.push({ colour, world, depth, ground })
  }
  for (const pl of planes) add(parseColour(pl.colour), pl.points, onGround(pl.points))
  for (const b of boxes) {
    const side = parseColour(b.colour)
    const top = b.topColour === undefined ? side : parseColour(b.topColour)
    for (const f of boxFaces(b)) {
      const c = f.quad.reduce<Vec3>((s, p) => [s[0] + p[0] / 4, s[1] + p[1] / 4, s[2] + p[2] / 4], [0, 0, 0])
      const cw = camera.designToWorld(c)
      const n0 = camera.toCam(cw)
      const n1 = camera.toCam([cw[0] + f.normal[0], cw[1] + f.normal[1], cw[2] + f.normal[2]])
      // The face looks at the camera when its outward normal, in camera space, points against the view of its centre.
      const facing = (n1[0] - n0[0]) * n0[0] + (n1[1] - n0[1]) * n0[1] + (n1[2] - n0[2]) * n0[2] < 0
      if (facing) add(f.top ? top : side, f.quad, false)
    }
  }
  items.sort((a, b) => Number(b.ground) - Number(a.ground) || b.depth - a.depth)
  const out: DrawnPolygon[] = []
  for (const it of items) {
    const clipped = clipNear(camera, it.world)
    if (clipped.length < 3) continue
    out.push({ colour: it.colour, px: clipped.map((p) => camera.project(p)), depth: it.depth })
  }
  return out
}
