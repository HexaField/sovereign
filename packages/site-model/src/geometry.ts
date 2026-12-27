// The geometry loader: the `geometry/` folder of a site becomes one list of triangles in the engine frame (metres, Z
// up), each with an object id and a flat colour. Two kinds of file are read:
//
//   - `*.glb` and `*.gltf`: glTF is metres with Y up whatever the manifest says (see gltf.ts). A node name is an object
//     id.
//   - `primitives.json`: boxes, upright cylinders and prisms in the site's own axes and units. `shape` is `box`,
//     `cylinder` or `prism`. The horizontal pair of a cylinder centre or a prism corner is (x, y) for a Z-up site and
//     (x, z) for a Y-up site; `z` is the range along the site's up axis. `rotationDeg` turns a box counter-clockwise
//     seen from above.
//
// An object may name ids that it `replaces`. Those objects, and every object below a replaced node, are left out.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SiteError } from './errors.js'
import { toInternal, unitScale } from './frame.js'
import { DEFAULT_COLOUR, parseGltf, type Rgb } from './gltf.js'
import type { Site } from './site.js'

export interface SceneObject {
  id: string
  /** Names of the nodes above it, nearest first. */
  ancestors: string[]
}

export interface Scene {
  /** The visible objects, sorted by id. */
  objects: SceneObject[]
  /** Nine numbers for each triangle: three vertices, engine frame, metres. */
  positions: Float64Array
  /** For each triangle, an index into `objects`. */
  objectOf: Uint32Array
  /** Three sRGB bytes for each triangle. */
  colours: Uint8Array
  /** The ids that some object replaced and that matched an object. Sorted. */
  replaced: string[]
  /** The ids that some object replaced and that matched nothing. Sorted. */
  unmatchedReplaces: string[]
}

interface Raw {
  id: string
  ancestors: string[]
  replaces: string[]
  positions: number[]
  colours: number[]
  file: string
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const numbers = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(isNum)

export function parseHex(text: string): Rgb | undefined {
  const m = /^#([0-9a-fA-F]{6})$/.exec(text)
  if (!m) return undefined
  const n = parseInt(m[1]!, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/** Ear clipping of a simple polygon, in any winding. Triples of vertex indices. */
function triangulate(poly: [number, number][]): [number, number, number][] {
  const area = poly.reduce((s, p, i) => {
    const q = poly[(i + 1) % poly.length]!
    return s + p[0] * q[1] - q[0] * p[1]
  }, 0)
  const order = poly.map((_, i) => i)
  if (area < 0) order.reverse()
  const cross = (a: number, b: number, c: number): number =>
    (poly[b]![0] - poly[a]![0]) * (poly[c]![1] - poly[a]![1]) -
    (poly[b]![1] - poly[a]![1]) * (poly[c]![0] - poly[a]![0])
  const inside = (p: number, a: number, b: number, c: number): boolean =>
    cross(a, b, p) >= -1e-12 && cross(b, c, p) >= -1e-12 && cross(c, a, p) >= -1e-12
  const out: [number, number, number][] = []
  let guard = order.length * order.length + 8
  while (order.length > 3 && guard-- > 0) {
    let clipped = false
    for (let i = 0; i < order.length; i++) {
      const [a, b, c] = [order[(i + order.length - 1) % order.length]!, order[i]!, order[(i + 1) % order.length]!]
      if (cross(a, b, c) <= 1e-12) continue
      if (order.some((p) => p !== a && p !== b && p !== c && inside(p, a, b, c))) continue
      out.push([a, b, c])
      order.splice(i, 1)
      clipped = true
      break
    }
    if (!clipped) break
  }
  if (order.length === 3) out.push([order[0]!, order[1]!, order[2]!])
  return out
}

type P3 = [number, number, number]

/** A prism: the polygon (engine frame, metres) from `z0` to `z1`. */
function prismTriangles(poly: [number, number][], z0: number, z1: number): P3[][] {
  const tris: P3[][] = []
  for (const [a, b, c] of triangulate(poly)) {
    tris.push([[...poly[a]!, z0] as P3, [...poly[b]!, z0] as P3, [...poly[c]!, z0] as P3])
    tris.push([[...poly[a]!, z1] as P3, [...poly[b]!, z1] as P3, [...poly[c]!, z1] as P3])
  }
  for (let i = 0; i < poly.length; i++) {
    const [p, q] = [poly[i]!, poly[(i + 1) % poly.length]!]
    tris.push([[...p, z0] as P3, [...q, z0] as P3, [...q, z1] as P3])
    tris.push([[...p, z0] as P3, [...q, z1] as P3, [...p, z1] as P3])
  }
  return tris
}

const CYLINDER_SEGMENTS = 32

function primitiveTriangles(site: Site, p: Record<string, unknown>, id: string): P3[][] {
  const file = 'geometry/primitives.json'
  const s = unitScale(site.frame.units)
  const zUp = site.frame.up === 'z'
  // Horizontal pair (a, b) and height v, site axes and units, to engine metres
  const horizontal = (a: number, b: number): [number, number] => [a * s, (zUp ? b : -b) * s]
  const shape = p.shape ?? p.kind
  if (shape === 'box') {
    if (!numbers(p.centre, 3)) throw new SiteError(`${file}: "${id}" needs centre [x, y, z]`)
    if (!numbers(p.size, 3) || p.size.some((v) => v < 0))
      throw new SiteError(`${file}: "${id}" needs size [x, y, z], each 0 or more`)
    const rot = p.rotationDeg === undefined ? 0 : p.rotationDeg
    if (!isNum(rot)) throw new SiteError(`${file}: "${id}" rotationDeg must be a number`)
    const c = toInternal(site.frame, p.centre)
    const size = p.size.map((v) => v * s)
    const [hx, hy, hz] = zUp ? [size[0]! / 2, size[1]! / 2, size[2]! / 2] : [size[0]! / 2, size[2]! / 2, size[1]! / 2]
    const [cos, sin] = [Math.cos((rot * Math.PI) / 180), Math.sin((rot * Math.PI) / 180)]
    const corner = (sx: number, sy: number, sz: number): P3 => {
      const [dx, dy] = [sx * hx!, sy * hy!]
      return [c[0] + dx * cos - dy * sin, c[1] + dx * sin + dy * cos, c[2] + sz * hz!]
    }
    const v = [
      corner(-1, -1, -1),
      corner(1, -1, -1),
      corner(1, 1, -1),
      corner(-1, 1, -1),
      corner(-1, -1, 1),
      corner(1, -1, 1),
      corner(1, 1, 1),
      corner(-1, 1, 1)
    ]
    const faces = [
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
    return faces.map((f) => f.map((i) => v[i]!))
  }
  const range = (): [number, number] => {
    if (!numbers(p.z, 2) || p.z[0]! > p.z[1]!)
      throw new SiteError(`${file}: "${id}" needs z [low, high] along the up axis`)
    return [p.z[0]! * s, p.z[1]! * s]
  }
  if (shape === 'cylinder') {
    if (!numbers(p.centre, 2)) throw new SiteError(`${file}: "${id}" needs centre [a, b], the horizontal pair`)
    if (!isNum(p.radius) || p.radius <= 0) throw new SiteError(`${file}: "${id}" needs a radius above 0`)
    const [z0, z1] = range()
    const [cx, cy] = horizontal(p.centre[0]!, p.centre[1]!)
    const r = p.radius * s
    const ring: [number, number][] = []
    for (let i = 0; i < CYLINDER_SEGMENTS; i++) {
      const a = (2 * Math.PI * i) / CYLINDER_SEGMENTS
      ring.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
    }
    return prismTriangles(ring, z0, z1)
  }
  if (shape === 'prism') {
    if (!Array.isArray(p.polygon) || p.polygon.length < 3 || !p.polygon.every((q) => numbers(q, 2))) {
      throw new SiteError(`${file}: "${id}" needs a polygon of at least three [a, b] corners`)
    }
    const [z0, z1] = range()
    return prismTriangles(
      (p.polygon as number[][]).map((q) => horizontal(q[0]!, q[1]!)),
      z0,
      z1
    )
  }
  throw new SiteError(`${file}: "${id}" has shape "${String(shape)}"; use box, cylinder or prism`)
}

export function loadScene(site: Site): Scene {
  const dir = join(site.dir, 'geometry')
  const raws: Raw[] = []
  const owner = new Map<string, string>()
  const claim = (id: string, file: string): void => {
    const first = owner.get(id)
    if (first !== undefined && first !== file) {
      throw new SiteError(`the object id "${id}" is in both ${first} and ${file}`)
    }
    owner.set(id, file)
  }
  const glMaterials = new Map<string, Rgb>()
  const manifestMaterials = new Map<string, Rgb>()
  for (const [name, hex] of Object.entries(site.manifest.materials ?? {})) {
    const rgb = parseHex(hex)
    if (!rgb) throw new SiteError(`site.json: materials "${name}" must be a colour like #rrggbb`)
    manifestMaterials.set(name, rgb)
  }

  if (existsSync(dir)) {
    const names = readdirSync(dir)
      .filter((n) => /\.(glb|gltf)$/i.test(n))
      .sort()
    for (const name of names) {
      const file = `geometry/${name}`
      const parsed = parseGltf(file, readFileSync(join(dir, name)), (uri) => readFileSync(join(dir, uri)))
      for (const [m, rgb] of parsed.materials) if (!glMaterials.has(m)) glMaterials.set(m, rgb)
      for (const o of parsed.objects) {
        claim(o.id, file)
        raws.push({ ...o, file })
      }
    }
    const primFile = join(dir, 'primitives.json')
    if (existsSync(primFile)) {
      let list: unknown
      try {
        list = JSON.parse(readFileSync(primFile, 'utf8'))
      } catch (e) {
        throw new SiteError(`geometry/primitives.json: not valid JSON (${(e as Error).message})`)
      }
      if (!Array.isArray(list)) throw new SiteError('geometry/primitives.json: must be a list')
      list.forEach((p, i) => {
        if (!isObject(p) || typeof p.id !== 'string' || p.id === '')
          throw new SiteError(`geometry/primitives.json[${i}]: id is missing`)
        const id = p.id
        claim(id, 'geometry/primitives.json')
        const tris = primitiveTriangles(site, p, id)
        const material = typeof p.material === 'string' ? p.material : undefined
        const kind = typeof p.kind === 'string' ? p.kind : undefined
        const colour =
          (material !== undefined ? (manifestMaterials.get(material) ?? glMaterials.get(material)) : undefined) ??
          (kind !== undefined ? manifestMaterials.get(kind) : undefined) ??
          DEFAULT_COLOUR
        const replaces = Array.isArray(p.replaces) ? p.replaces.filter((r): r is string => typeof r === 'string') : []
        raws.push({
          id,
          ancestors: [],
          replaces,
          positions: tris.flat(2),
          colours: tris.flatMap(() => colour),
          file: 'geometry/primitives.json'
        })
      })
    }
  }

  const wanted = new Set(raws.flatMap((r) => r.replaces))
  const matched = new Set<string>()
  const visible: Raw[] = []
  for (const r of raws) {
    const names = [r.id, ...r.ancestors]
    const hit = names.filter((n) => wanted.has(n))
    if (hit.length > 0) for (const n of hit) matched.add(n)
    else visible.push(r)
  }
  visible.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const positions: number[] = []
  const colours: number[] = []
  const objectOf: number[] = []
  visible.forEach((r, i) => {
    for (const v of r.positions) positions.push(v)
    for (const v of r.colours) colours.push(v)
    for (let t = 0; t < r.positions.length / 9; t++) objectOf.push(i)
  })
  return {
    objects: visible.map((r) => ({ id: r.id, ancestors: r.ancestors })),
    positions: Float64Array.from(positions),
    objectOf: Uint32Array.from(objectOf),
    colours: Uint8Array.from(colours),
    replaced: [...matched].sort(),
    unmatchedReplaces: [...wanted].filter((w) => !matched.has(w)).sort()
  }
}
