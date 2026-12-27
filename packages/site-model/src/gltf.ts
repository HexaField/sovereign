// A glTF 2.0 reader in plain code, for the renderer: GLB or `.gltf` (the buffer inline as a data URI, or in a file
// beside it), node transforms, accessors with indices and byte strides, and the flat base colour of each material. No
// textures, no animation, no skinning. glTF is metres with Y up whatever the site's manifest says, so every vertex
// goes to the engine frame (metres, Z up) by `[x, y, z] → [x, -z, y]`. A file that says otherwise is a site-data error
// that names the file.

import { SiteError } from './errors.js'

export type Rgb = [number, number, number]

export interface GltfObject {
  /** The node name. An unnamed node belongs to the nearest named parent, else it is `<file>#node<index>`. */
  id: string
  /** Named nodes above it, nearest first. */
  ancestors: string[]
  /** Ids that this object hides (from `extras.replaces` of its nodes). */
  replaces: string[]
  /** Engine-frame vertices, nine numbers for each triangle. */
  positions: number[]
  /** sRGB bytes, three for each triangle. */
  colours: number[]
}

export interface GltfFile {
  objects: GltfObject[]
  /** Flat colour of each named material. */
  materials: Map<string, Rgb>
}

/** The guide colour of a material that has none: light grey. */
export const DEFAULT_COLOUR: Rgb = [204, 204, 204]

interface Json {
  [key: string]: any
}

const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
const TYPE_COUNT: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }

/** glTF colour factors are linear; PNG colours are sRGB. */
function srgbByte(linear: number): number {
  const c = Math.min(1, Math.max(0, linear))
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055
  return Math.round(s * 255)
}

/** Split a GLB into its JSON and its binary chunk. */
function readGlb(file: string, bytes: Buffer): { json: Json; bin: Buffer | undefined } {
  if (bytes.length < 20 || bytes.readUInt32LE(0) !== 0x46546c67) throw new SiteError(`${file}: not a GLB file`)
  if (bytes.readUInt32LE(4) !== 2) throw new SiteError(`${file}: GLB version ${bytes.readUInt32LE(4)}, not 2`)
  let at = 12
  let json: Json | undefined
  let bin: Buffer | undefined
  while (at + 8 <= bytes.length) {
    const len = bytes.readUInt32LE(at)
    const type = bytes.readUInt32LE(at + 4)
    const body = bytes.subarray(at + 8, at + 8 + len)
    if (type === 0x4e4f534a) {
      try {
        json = JSON.parse(body.toString('utf8')) as Json
      } catch (e) {
        throw new SiteError(`${file}: the JSON chunk is not valid (${(e as Error).message})`)
      }
    } else if (type === 0x004e4942 && !bin) bin = body
    at += 8 + len
  }
  if (!json) throw new SiteError(`${file}: the GLB has no JSON chunk`)
  return { json, bin }
}

type Matrix = number[]

const IDENTITY: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

/** Column-major 4×4 product `a · b`. */
function mul(a: Matrix, b: Matrix): Matrix {
  const out = new Array<number>(16).fill(0)
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r]! += a[k * 4 + r]! * b[c * 4 + k]!
  return out
}

function localMatrix(node: Json): Matrix {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) return node.matrix as Matrix
  const [tx, ty, tz] = (node.translation as number[] | undefined) ?? [0, 0, 0]
  const [qx, qy, qz, qw] = (node.rotation as number[] | undefined) ?? [0, 0, 0, 1]
  const [sx, sy, sz] = (node.scale as number[] | undefined) ?? [1, 1, 1]
  const n = Math.hypot(qx!, qy!, qz!, qw!) || 1
  const [x, y, z, w] = [qx! / n, qy! / n, qz! / n, qw! / n]
  // rotation matrix columns, then scaled by the scale of each axis
  return [
    (1 - 2 * (y * y + z * z)) * sx!,
    2 * (x * y + z * w) * sx!,
    2 * (x * z - y * w) * sx!,
    0,
    2 * (x * y - z * w) * sy!,
    (1 - 2 * (x * x + z * z)) * sy!,
    2 * (y * z + x * w) * sy!,
    0,
    2 * (x * z + y * w) * sz!,
    2 * (y * z - x * w) * sz!,
    (1 - 2 * (x * x + y * y)) * sz!,
    0,
    tx!,
    ty!,
    tz!,
    1
  ]
}

export function parseGltf(file: string, bytes: Buffer, readSibling: (uri: string) => Buffer): GltfFile {
  let json: Json
  let glbBin: Buffer | undefined
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x46546c67) ({ json, bin: glbBin } = readGlb(file, bytes))
  else {
    try {
      json = JSON.parse(bytes.toString('utf8')) as Json
    } catch (e) {
      throw new SiteError(`${file}: not a GLB file and not valid glTF JSON (${(e as Error).message})`)
    }
  }
  if (typeof json.asset?.version !== 'string' || !json.asset.version.startsWith('2')) {
    throw new SiteError(`${file}: asset.version must be 2.x`)
  }
  const extras = json.asset.extras as Json | undefined
  if (extras?.units !== undefined && extras.units !== 'm') {
    throw new SiteError(`${file}: asset.extras.units is "${String(extras.units)}"; a glTF file is in metres`)
  }
  if (extras?.up !== undefined && String(extras.up).toLowerCase() !== 'y') {
    throw new SiteError(
      `${file}: asset.extras.up is "${String(extras.up)}"; a glTF file is Y up (the site's own axes are for its JSON files)`
    )
  }

  const buffers: Buffer[] = ((json.buffers as Json[] | undefined) ?? []).map((b, i) => {
    if (b.uri === undefined) {
      if (i === 0 && glbBin) return glbBin
      throw new SiteError(`${file}: buffer ${i} has no uri and no GLB binary chunk`)
    }
    const uri = String(b.uri)
    if (uri.startsWith('data:')) {
      const comma = uri.indexOf(',')
      if (comma < 0 || !uri.slice(0, comma).endsWith(';base64'))
        throw new SiteError(`${file}: buffer ${i} is a data URI that is not base64`)
      return Buffer.from(uri.slice(comma + 1), 'base64')
    }
    try {
      return readSibling(decodeURIComponent(uri))
    } catch (e) {
      throw new SiteError(`${file}: buffer ${i} (${uri}) cannot be read (${(e as Error).message})`)
    }
  })

  const accessor = (
    index: number
  ): { count: number; read: (i: number, c: number) => number; components: number; type: string } => {
    const a = (json.accessors as Json[] | undefined)?.[index]
    if (!a) throw new SiteError(`${file}: accessor ${index} does not exist`)
    if (a.sparse) throw new SiteError(`${file}: accessor ${index} is sparse, which the reader does not support`)
    const view = (json.bufferViews as Json[] | undefined)?.[a.bufferView]
    if (!view) throw new SiteError(`${file}: accessor ${index} has no bufferView`)
    const buf = buffers[view.buffer ?? 0]
    const size = COMPONENT_BYTES[a.componentType as number]
    const components = TYPE_COUNT[a.type as string]
    if (!buf || !size || !components) throw new SiteError(`${file}: accessor ${index} has an unsupported type`)
    const stride = (view.byteStride as number | undefined) ?? size * components
    const base = (view.byteOffset ?? 0) + (a.byteOffset ?? 0)
    if (a.count > 0 && base + (a.count - 1) * stride + size * components > buf.length) {
      throw new SiteError(`${file}: accessor ${index} reads past the end of its buffer`)
    }
    const type = a.componentType as number
    const read = (i: number, c: number): number => {
      const at = base + i * stride + c * size
      if (type === 5126) return buf.readFloatLE(at)
      if (type === 5125) return buf.readUInt32LE(at)
      if (type === 5123) return buf.readUInt16LE(at)
      if (type === 5122) return buf.readInt16LE(at)
      if (type === 5121) return buf.readUInt8(at)
      return buf.readInt8(at)
    }
    if (a.normalized && type !== 5126)
      throw new SiteError(`${file}: accessor ${index} is normalised integer data, which the reader does not support`)
    return { count: a.count as number, read, components, type: a.type as string }
  }

  const materialColour = (index: number | undefined): Rgb => {
    if (index === undefined) return DEFAULT_COLOUR
    const m = (json.materials as Json[] | undefined)?.[index]
    const f = m?.pbrMetallicRoughness?.baseColorFactor as number[] | undefined
    if (!f) return m ? [255, 255, 255] : DEFAULT_COLOUR
    return [srgbByte(f[0]!), srgbByte(f[1]!), srgbByte(f[2]!)]
  }

  const materials = new Map<string, Rgb>()
  ;((json.materials as Json[] | undefined) ?? []).forEach((m, i) => {
    if (typeof m.name === 'string') materials.set(m.name, materialColour(i))
  })

  const nodes = (json.nodes as Json[] | undefined) ?? []
  const parent = new Map<number, number>()
  nodes.forEach((n, i) => ((n.children as number[] | undefined) ?? []).forEach((c) => parent.set(c, i)))
  const scene = (json.scenes as Json[] | undefined)?.[json.scene ?? 0]
  const roots: number[] = (scene?.nodes as number[] | undefined) ?? nodes.map((_, i) => i).filter((i) => !parent.has(i))

  const objects = new Map<string, GltfObject>()
  const named = new Set<string>()
  const base = file.split('/').pop()!

  const addMesh = (meshIndex: number, id: string, ancestors: string[], replaces: string[], world: Matrix): void => {
    const mesh = (json.meshes as Json[] | undefined)?.[meshIndex]
    if (!mesh) throw new SiteError(`${file}: mesh ${meshIndex} does not exist`)
    let obj = objects.get(id)
    if (!obj) objects.set(id, (obj = { id, ancestors, replaces: [], positions: [], colours: [] }))
    for (const r of replaces) if (!obj.replaces.includes(r)) obj.replaces.push(r)
    for (const prim of (mesh.primitives as Json[]) ?? []) {
      const mode = (prim.mode as number | undefined) ?? 4
      if (mode < 4) continue
      const pos = prim.attributes?.POSITION as number | undefined
      if (pos === undefined) throw new SiteError(`${file}: a primitive of mesh ${meshIndex} has no POSITION`)
      const acc = accessor(pos)
      const raw = (json.accessors as Json[])[pos]!
      if (acc.type !== 'VEC3' || raw.componentType !== 5126) throw new SiteError(`${file}: POSITION must be float VEC3`)
      const v = new Float64Array(acc.count * 3)
      for (let i = 0; i < acc.count; i++) {
        const [x, y, z] = [acc.read(i, 0), acc.read(i, 1), acc.read(i, 2)]
        const wx = world[0]! * x + world[4]! * y + world[8]! * z + world[12]!
        const wy = world[1]! * x + world[5]! * y + world[9]! * z + world[13]!
        const wz = world[2]! * x + world[6]! * y + world[10]! * z + world[14]!
        v[i * 3] = wx
        v[i * 3 + 1] = -wz
        v[i * 3 + 2] = wy
      }
      let index: (i: number) => number = (i) => i
      let count = acc.count
      if (prim.indices !== undefined) {
        const ia = accessor(prim.indices as number)
        count = ia.count
        index = (i) => ia.read(i, 0)
      }
      const tris: number[] = []
      if (mode === 4) for (let i = 0; i + 2 < count; i += 3) tris.push(index(i), index(i + 1), index(i + 2))
      else if (mode === 5)
        for (let i = 0; i + 2 < count; i++)
          tris.push(...(i % 2 ? [index(i + 1), index(i), index(i + 2)] : [index(i), index(i + 1), index(i + 2)]))
      else if (mode === 6) for (let i = 1; i + 1 < count; i++) tris.push(index(0), index(i), index(i + 1))
      else continue
      const colour = materialColour(prim.material as number | undefined)
      for (const t of tris) {
        if (!(t >= 0 && t < acc.count))
          throw new SiteError(`${file}: an index (${t}) is outside the ${acc.count} vertices`)
      }
      for (let k = 0; k < tris.length; k += 3) {
        for (let c = 0; c < 3; c++)
          obj.positions.push(v[tris[k + c]! * 3]!, v[tris[k + c]! * 3 + 1]!, v[tris[k + c]! * 3 + 2]!)
        obj.colours.push(...colour)
      }
    }
  }

  const walk = (
    index: number,
    parentWorld: Matrix,
    owner: string | undefined,
    above: string[],
    depth: number
  ): void => {
    const node = nodes[index]
    if (!node) throw new SiteError(`${file}: node ${index} does not exist`)
    if (depth > 64) throw new SiteError(`${file}: the node tree is deeper than 64 levels, or has a cycle`)
    const world = mul(parentWorld, localMatrix(node))
    let ownerId = owner
    let ancestors = above
    if (typeof node.name === 'string' && node.name !== '') {
      if (named.has(node.name))
        throw new SiteError(`${file}: the node name "${node.name}" is used twice, and a name is an object id`)
      named.add(node.name)
      if (owner !== undefined) ancestors = [owner, ...above]
      ownerId = node.name
    }
    if (node.mesh !== undefined) {
      const rep = (node.extras as Json | undefined)?.replaces
      const replaces = Array.isArray(rep) ? rep.filter((r): r is string => typeof r === 'string') : []
      addMesh(node.mesh as number, ownerId ?? `${base}#node${index}`, ancestors, replaces, world)
    }
    for (const c of (node.children as number[] | undefined) ?? []) walk(c, world, ownerId, ancestors, depth + 1)
  }
  for (const r of roots) walk(r, IDENTITY, undefined, [], 0)
  return { objects: [...objects.values()], materials }
}
