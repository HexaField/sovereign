import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadScene, type Scene } from './geometry.js'
import { loadSite } from './site.js'
import { boxMesh, buildGlb, buildGltfText, type TestGlb } from './testing/glb-builder.js'
import { Y_UP_METRES, Z_UP_MM, writeRoomSite, type Variant } from './testing/synthetic-site.js'

/** A room site with these geometry files (name → bytes or text), loaded. */
function siteWith(
  variant: Variant,
  geometry: Record<string, Buffer | string | unknown>,
  manifest: Record<string, unknown> = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'site-model-geom-'))
  writeRoomSite(dir, variant, { manifest })
  mkdirSync(join(dir, 'geometry'))
  for (const [name, data] of Object.entries(geometry)) {
    const body = Buffer.isBuffer(data) || typeof data === 'string' ? data : JSON.stringify(data)
    writeFileSync(join(dir, 'geometry', name), body)
  }
  return loadSite(dir)
}

/** Min and max of the engine-frame vertices of one object. */
function bounds(scene: Scene, id: string): { min: number[]; max: number[] } {
  const index = scene.objects.findIndex((o) => o.id === id)
  expect(index, `object ${id}`).toBeGreaterThanOrEqual(0)
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (let t = 0; t < scene.objectOf.length; t++) {
    if (scene.objectOf[t] !== index) continue
    for (let k = 0; k < 9; k++) {
      min[k % 3] = Math.min(min[k % 3]!, scene.positions[t * 9 + k]!)
      max[k % 3] = Math.max(max[k % 3]!, scene.positions[t * 9 + k]!)
    }
  }
  // `+ 0` turns -0 into 0, which toEqual tells apart
  return { min: min.map((v) => +v.toFixed(6) + 0), max: max.map((v) => +v.toFixed(6) + 0) }
}

const wall = (extra: Partial<TestGlb> = {}): TestGlb => ({
  nodes: [{ name: 'wall', mesh: 0 }],
  meshes: [{ primitives: [{ ...boxMesh([1, 0, 2], [3, 2, 2.5]), material: 0 }] }],
  materials: [{ name: 'plaster', baseColorFactor: [1, 0.5, 0, 1] }],
  ...extra
})

describe('glTF loader', () => {
  it('reads a GLB as Y-up metres whatever the manifest says, into the engine frame (Z up, metres)', () => {
    // glTF (x, y, z) is engine [x, -z, y]
    const expected = { min: [1, -2.5, 0], max: [3, -2, 2] }
    for (const variant of [Z_UP_MM, Y_UP_METRES]) {
      const scene = loadScene(siteWith(variant, { 'wall.glb': buildGlb(wall()) }))
      expect(scene.objects.map((o) => o.id)).toEqual(['wall'])
      expect(scene.objectOf.length).toBe(12)
      expect(bounds(scene, 'wall')).toEqual(expected)
    }
  })

  it('applies node transforms: translation, scale, rotation, a matrix, down a chain of parents', () => {
    const cube = { primitives: [boxMesh([0, 0, 0], [1, 1, 1])] }
    const q = Math.SQRT1_2
    const scene = loadScene(
      siteWith(Y_UP_METRES, {
        't.glb': buildGlb({
          nodes: [
            { name: 'parent', translation: [10, 0, 0], children: [1, 2, 3] },
            { name: 'scaled', mesh: 0, scale: [2, 3, 4] },
            // 90 degrees about glTF Y: (1, 0, 0) goes to (0, 0, -1)
            { name: 'turned', mesh: 0, rotation: [0, q, 0, q], translation: [0, 0, 5] },
            { name: 'matrixed', mesh: 0, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 7, 0, 1] }
          ],
          meshes: [cube]
        })
      })
    )
    // glTF world → engine [x, -z, y]
    // the scaled cube is 2 wide (x), 3 high (y), 4 deep (z)
    expect(bounds(scene, 'scaled')).toEqual({ min: [10, -4, 0], max: [12, 0, 3] })
    expect(bounds(scene, 'turned')).toEqual({ min: [10, -5, 0], max: [11, -4, 1] })
    expect(bounds(scene, 'matrixed')).toEqual({ min: [10, -1, 7], max: [11, 0, 8] })
  })

  it('reads 8, 16 and 32-bit indices, no indices, a byte stride, and a .gltf with a data URI', () => {
    const tri = [0, 0, 0, 1, 0, 0, 0, 1, 0]
    for (const index of ['u8', 'u16', 'u32'] as const) {
      const scene = loadScene(
        siteWith(Y_UP_METRES, {
          'a.glb': buildGlb({
            nodes: [{ name: 'a', mesh: 0 }],
            meshes: [{ primitives: [{ positions: tri, indices: [0, 1, 2] }] }],
            index
          })
        })
      )
      expect(scene.objectOf.length, index).toBe(1)
    }
    const flat = loadScene(
      siteWith(Y_UP_METRES, {
        'a.glb': buildGlb({
          nodes: [{ name: 'a', mesh: 0 }],
          meshes: [{ primitives: [{ positions: [...tri, ...tri] }] }]
        })
      })
    )
    expect(flat.objectOf.length).toBe(2)
    const strided = loadScene(
      siteWith(Y_UP_METRES, {
        'a.glb': buildGlb({
          nodes: [{ name: 'a', mesh: 0 }],
          meshes: [{ primitives: [{ positions: tri, indices: [0, 1, 2] }] }],
          stride: true
        })
      })
    )
    expect(bounds(strided, 'a')).toEqual({ min: [0, 0, 0], max: [1, 0, 1] })
    const text = loadScene(siteWith(Y_UP_METRES, { 'a.gltf': buildGltfText(wall()) }))
    expect(bounds(text, 'wall')).toEqual({ min: [1, -2.5, 0], max: [3, -2, 2] })
  })

  it('reads a triangle strip and a fan', () => {
    const quad = [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]
    const strip = loadScene(
      siteWith(Y_UP_METRES, {
        's.glb': buildGlb({ nodes: [{ name: 's', mesh: 0 }], meshes: [{ primitives: [{ positions: quad, mode: 5 }] }] })
      })
    )
    expect(strip.objectOf.length).toBe(2)
    const fan = loadScene(
      siteWith(Y_UP_METRES, {
        'f.glb': buildGlb({ nodes: [{ name: 'f', mesh: 0 }], meshes: [{ primitives: [{ positions: quad, mode: 6 }] }] })
      })
    )
    expect(fan.objectOf.length).toBe(2)
  })

  it('takes the flat base colour of the material, converted from linear to sRGB, and grey when there is none', () => {
    const scene = loadScene(siteWith(Y_UP_METRES, { 'wall.glb': buildGlb(wall()) }))
    // linear 1, 0.5, 0 → sRGB 255, 188, 0
    expect(Array.from(scene.colours.subarray(0, 3))).toEqual([255, 188, 0])
    const none = loadScene(
      siteWith(Y_UP_METRES, {
        'a.glb': buildGlb({
          nodes: [{ name: 'a', mesh: 0 }],
          meshes: [{ primitives: [{ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0] }] }]
        })
      })
    )
    expect(Array.from(none.colours.subarray(0, 3))).toEqual([204, 204, 204])
  })

  it('names each mesh node by its node name; an unnamed node takes the nearest named parent, else file and index', () => {
    const tri = { primitives: [{ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0] }] }
    const scene = loadScene(
      siteWith(Y_UP_METRES, {
        'g.glb': buildGlb({
          nodes: [
            { name: 'house', children: [1, 2] },
            { mesh: 0 },
            { name: 'door', mesh: 0, children: [3] },
            { mesh: 0 },
            { mesh: 0 }
          ],
          meshes: [tri],
          roots: [0, 4]
        })
      })
    )
    expect(scene.objects.map((o) => o.id).sort()).toEqual(['door', 'g.glb#node4', 'house'])
    // the unnamed child of "door" is part of "door"
    expect(scene.objectOf.length).toBe(4)
  })

  it('errors name the file: duplicate ids, a scale that is not metres, an axis that is not Y up', () => {
    const tri = { primitives: [{ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0] }] }
    expect(() =>
      loadScene(
        siteWith(Y_UP_METRES, {
          'dup.glb': buildGlb({
            nodes: [
              { name: 'a', mesh: 0 },
              { name: 'a', mesh: 0 }
            ],
            meshes: [tri],
            roots: [0, 1]
          })
        })
      )
    ).toThrow(/dup\.glb.*"a"/)
    expect(() =>
      loadScene(siteWith(Y_UP_METRES, { 'mm.glb': buildGlb({ ...wall(), assetExtras: { units: 'mm' } }) }))
    ).toThrow(/mm\.glb.*metres/)
    expect(() =>
      loadScene(siteWith(Y_UP_METRES, { 'zup.glb': buildGlb({ ...wall(), assetExtras: { units: 'm', up: 'z' } }) }))
    ).toThrow(/zup\.glb.*Y up/)
    expect(() => loadScene(siteWith(Y_UP_METRES, { 'bad.glb': Buffer.from('not a glb at all, really') }))).toThrow(
      /bad\.glb/
    )
    const a = buildGlb(wall())
    expect(() => loadScene(siteWith(Y_UP_METRES, { 'a.glb': a, 'b.glb': a }))).toThrow(
      /"wall".*(a\.glb.*b\.glb|b\.glb.*a\.glb)/
    )
  })
})

describe('primitives.json', () => {
  const prims = [
    { id: 'crate', kind: 'box', shape: 'box', material: 'wood', centre: [2, 3, 1], size: [2, 1, 2], rotationDeg: 0 },
    { id: 'turned', kind: 'box', shape: 'box', material: 'wood', centre: [0, 0, 1], size: [4, 2, 2], rotationDeg: 90 },
    { id: 'drum', kind: 'cylinder', shape: 'cylinder', material: 'steel', centre: [5, 6], radius: 0.5, z: [0, 2] },
    {
      id: 'step',
      kind: 'prism',
      shape: 'prism',
      material: 'wood',
      polygon: [
        [0, 0],
        [2, 0],
        [0, 1]
      ],
      z: [0.5, 1]
    }
  ]
  const colours = { materials: { wood: '#8a6a40', steel: '#a0a8b0' } }

  it('builds boxes, upright cylinders and prisms in a Z-up millimetre site, in the engine frame', () => {
    const mm = prims.map((p) => JSON.parse(JSON.stringify(p)))
    for (const p of mm) {
      if (p.centre) p.centre = p.centre.map((v: number) => v * 1000)
      if (p.size) p.size = p.size.map((v: number) => v * 1000)
      if (p.radius) p.radius *= 1000
      if (p.z) p.z = p.z.map((v: number) => v * 1000)
      if (p.polygon) p.polygon = p.polygon.map((q: number[]) => q.map((v) => v * 1000))
    }
    const scene = loadScene(siteWith(Z_UP_MM, { 'primitives.json': mm }, colours))
    expect(scene.objects.map((o) => o.id).sort()).toEqual(['crate', 'drum', 'step', 'turned'])
    expect(bounds(scene, 'crate')).toEqual({ min: [1, 2.5, 0], max: [3, 3.5, 2] })
    // 90 degrees turns the 4 × 2 footprint into 2 × 4, about its centre
    expect(bounds(scene, 'turned')).toEqual({ min: [-1, -2, 0], max: [1, 2, 2] })
    const drum = bounds(scene, 'drum')
    expect(drum.min).toEqual([4.5, 5.5, 0])
    expect(drum.max).toEqual([5.5, 6.5, 2])
    expect(bounds(scene, 'step')).toEqual({ min: [0, 0, 0.5], max: [2, 1, 1] })
    // the material name maps to the site's colour
    const i = scene.objects.findIndex((o) => o.id === 'crate')
    const t = Array.from(scene.objectOf).indexOf(i)
    expect(Array.from(scene.colours.subarray(t * 3, t * 3 + 3))).toEqual([0x8a, 0x6a, 0x40])
  })

  it('reads a Y-up site: the horizontal pair is x and z, the range is on y, and the object has the same engine place', () => {
    const yUp = [
      { id: 'drum', kind: 'cylinder', shape: 'cylinder', material: 'steel', centre: [5, -6], radius: 0.5, z: [0, 2] },
      { id: 'crate', kind: 'box', shape: 'box', material: 'wood', centre: [2, 1, -3], size: [2, 2, 1], rotationDeg: 0 }
    ]
    const scene = loadScene(siteWith(Y_UP_METRES, { 'primitives.json': yUp }, colours))
    expect(bounds(scene, 'drum')).toEqual({ min: [4.5, 5.5, 0], max: [5.5, 6.5, 2] })
    expect(bounds(scene, 'crate')).toEqual({ min: [1, 2.5, 0], max: [3, 3.5, 2] })
  })

  it('names the file when a primitive is not valid', () => {
    expect(() => loadScene(siteWith(Z_UP_MM, { 'primitives.json': [{ id: 'x', shape: 'sphere' }] }))).toThrow(
      /primitives\.json.*"x"/
    )
    expect(() => loadScene(siteWith(Z_UP_MM, { 'primitives.json': [{ ...prims[0], size: [1, 1] }] }))).toThrow(
      /primitives\.json.*"crate"/
    )
  })
})

describe('replaces', () => {
  const crate = {
    id: 'crate',
    kind: 'box',
    shape: 'box',
    material: 'wood',
    centre: [2, 1, -3],
    size: [2, 2, 1],
    rotationDeg: 0
  }

  it('hides the objects a primitive replaces, and the objects below a replaced node', () => {
    const house = buildGlb({
      nodes: [
        { name: 'house', children: [1, 2] },
        { name: 'house/wall', mesh: 0 },
        { name: 'house/roof', mesh: 0 },
        { name: 'shed', mesh: 0 }
      ],
      meshes: [{ primitives: [{ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0] }] }],
      roots: [0, 3]
    })
    const plain = loadScene(siteWith(Y_UP_METRES, { 'house.glb': house }))
    expect(plain.objects.map((o) => o.id).sort()).toEqual(['house/roof', 'house/wall', 'shed'])

    const one = loadScene(
      siteWith(Y_UP_METRES, { 'house.glb': house, 'primitives.json': [{ ...crate, replaces: ['house/wall'] }] })
    )
    expect(one.objects.map((o) => o.id).sort()).toEqual(['crate', 'house/roof', 'shed'])
    expect(one.replaced).toEqual(['house/wall'])

    const parent = loadScene(
      siteWith(Y_UP_METRES, { 'house.glb': house, 'primitives.json': [{ ...crate, replaces: ['house'] }] })
    )
    expect(parent.objects.map((o) => o.id).sort()).toEqual(['crate', 'shed'])
  })

  it('reads `replaces` from the extras of a glTF node, and lists the ids that match nothing', () => {
    const glb = buildGlb({
      nodes: [
        { name: 'new-wall', mesh: 0, extras: { replaces: ['old-wall', 'no-such-thing'] } },
        { name: 'old-wall', mesh: 0 }
      ],
      meshes: [{ primitives: [{ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0] }] }],
      roots: [0, 1]
    })
    const scene = loadScene(siteWith(Y_UP_METRES, { 'w.glb': glb }))
    expect(scene.objects.map((o) => o.id)).toEqual(['new-wall'])
    expect(scene.replaced).toEqual(['old-wall'])
    expect(scene.unmatchedReplaces).toEqual(['no-such-thing'])
  })
})

describe('a site with no geometry folder', () => {
  it('loads an empty scene', () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-model-geom-'))
    writeRoomSite(dir, Y_UP_METRES)
    const scene = loadScene(loadSite(dir))
    expect(scene.objects).toEqual([])
    expect(scene.objectOf.length).toBe(0)
  })
})
