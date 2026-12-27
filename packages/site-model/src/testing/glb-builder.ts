// A small GLB writer for the tests, so a test builds its own glTF and the loader is checked against a file that the
// loader's author did not write by the same code. Y up, metres, as the glTF specification says.

export interface TestNode {
  name?: string
  mesh?: number
  children?: number[]
  translation?: number[]
  rotation?: number[]
  scale?: number[]
  matrix?: number[]
  extras?: Record<string, unknown>
}

export interface TestPrimitive {
  /** x, y, z for each vertex, glTF axes. */
  positions: number[]
  /** Triangle indices. Absent: the vertices are read in threes. */
  indices?: number[]
  material?: number
  mode?: number
}

export interface TestGlb {
  nodes: TestNode[]
  meshes: { primitives: TestPrimitive[] }[]
  materials?: { name?: string; baseColorFactor?: number[] }[]
  /** Root nodes of the scene. Absent: node 0. */
  roots?: number[]
  assetExtras?: Record<string, unknown>
  /** Index component type. Default 16-bit. */
  index?: 'u8' | 'u16' | 'u32'
  /** Give the positions a byte stride of 16 (4 bytes of padding for each vertex). */
  stride?: boolean
}

const pad4 = (n: number): number => (n + 3) & ~3

/** The glTF JSON and the binary buffer. */
export function buildGltfParts(g: TestGlb): { json: Record<string, unknown>; bin: Buffer } {
  const chunks: Buffer[] = []
  let size = 0
  const bufferViews: object[] = []
  const accessors: object[] = []
  const push = (data: Buffer, extra: object = {}): number => {
    const padded = Buffer.alloc(pad4(data.length))
    data.copy(padded)
    bufferViews.push({ buffer: 0, byteOffset: size, byteLength: data.length, ...extra })
    chunks.push(padded)
    size += padded.length
    return bufferViews.length - 1
  }
  const meshes = g.meshes.map((m) => ({
    primitives: m.primitives.map((p) => {
      const n = p.positions.length / 3
      let view: number
      if (g.stride) {
        const raw = Buffer.alloc(n * 16)
        for (let i = 0; i < n; i++)
          for (let c = 0; c < 3; c++) raw.writeFloatLE(p.positions[i * 3 + c]!, i * 16 + c * 4)
        view = push(raw, { byteStride: 16 })
      } else {
        const raw = Buffer.alloc(n * 12)
        p.positions.forEach((v, i) => raw.writeFloatLE(v, i * 4))
        view = push(raw)
      }
      const min = [0, 1, 2].map((c) => Math.min(...p.positions.filter((_, i) => i % 3 === c)))
      const max = [0, 1, 2].map((c) => Math.max(...p.positions.filter((_, i) => i % 3 === c)))
      accessors.push({ bufferView: view, componentType: 5126, count: n, type: 'VEC3', min, max })
      const prim: Record<string, unknown> = { attributes: { POSITION: accessors.length - 1 }, mode: p.mode ?? 4 }
      if (p.indices) {
        const kind = g.index ?? 'u16'
        const bytes = kind === 'u8' ? 1 : kind === 'u16' ? 2 : 4
        const raw = Buffer.alloc(p.indices.length * bytes)
        p.indices.forEach((v, i) =>
          bytes === 1 ? raw.writeUInt8(v, i) : bytes === 2 ? raw.writeUInt16LE(v, i * 2) : raw.writeUInt32LE(v, i * 4)
        )
        const iv = push(raw)
        accessors.push({
          bufferView: iv,
          componentType: kind === 'u8' ? 5121 : kind === 'u16' ? 5123 : 5125,
          count: p.indices.length,
          type: 'SCALAR'
        })
        prim.indices = accessors.length - 1
      }
      if (p.material !== undefined) prim.material = p.material
      return prim
    })
  }))
  const bin = Buffer.concat(chunks)
  const json: Record<string, unknown> = {
    asset: { version: '2.0', ...(g.assetExtras ? { extras: g.assetExtras } : {}) },
    scene: 0,
    scenes: [{ nodes: g.roots ?? [0] }],
    nodes: g.nodes,
    meshes,
    accessors,
    bufferViews,
    buffers: [{ byteLength: bin.length }]
  }
  if (g.materials) {
    json.materials = g.materials.map((m) => ({
      ...(m.name ? { name: m.name } : {}),
      ...(m.baseColorFactor ? { pbrMetallicRoughness: { baseColorFactor: m.baseColorFactor } } : {})
    }))
  }
  return { json, bin }
}

export function buildGlb(g: TestGlb): Buffer {
  const { json, bin } = buildGltfParts(g)
  const text = Buffer.from(JSON.stringify(json))
  const jsonLen = pad4(text.length)
  const binLen = pad4(bin.length)
  const out = Buffer.alloc(12 + 8 + jsonLen + 8 + binLen, 0x20)
  out.writeUInt32LE(0x46546c67, 0)
  out.writeUInt32LE(2, 4)
  out.writeUInt32LE(out.length, 8)
  out.writeUInt32LE(jsonLen, 12)
  out.writeUInt32LE(0x4e4f534a, 16)
  text.copy(out, 20)
  out.writeUInt32LE(binLen, 20 + jsonLen)
  out.writeUInt32LE(0x004e4942, 24 + jsonLen)
  out.fill(0, 28 + jsonLen)
  bin.copy(out, 28 + jsonLen)
  return out
}

/** A `.gltf` text file with its buffer as a data URI. */
export function buildGltfText(g: TestGlb): string {
  const { json, bin } = buildGltfParts(g)
  ;(json.buffers as { uri?: string }[])[0]!.uri = `data:application/octet-stream;base64,${bin.toString('base64')}`
  return JSON.stringify(json)
}

/** The 12 triangles of an axis-aligned box as 8 vertices and indices (glTF axes). */
export function boxMesh(min: number[], max: number[]): { positions: number[]; indices: number[] } {
  const [x0, y0, z0] = min as [number, number, number]
  const [x1, y1, z1] = max as [number, number, number]
  return {
    positions: [x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1],
    indices: [
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7
    ]
  }
}
