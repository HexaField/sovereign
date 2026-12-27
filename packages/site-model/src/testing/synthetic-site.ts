// A synthetic site for the tests: a rectangular room, 5 m by 4 m by 2.6 m, defined in metres with Y up (the glTF
// convention), written either as it is or converted to a Z-up site in millimetres. Photos are made by projecting
// the anchors through known cameras with noise. The names here are the test's own: nothing in it is a real place.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { project, type CameraPose, type ImageSize } from '../camera.js'
import { boxMesh, buildGlb } from './glb-builder.js'

export interface Variant {
  units: 'm' | 'mm'
  up: 'y' | 'z'
}

export const Y_UP_METRES: Variant = { units: 'm', up: 'y' }
export const Z_UP_MM: Variant = { units: 'mm', up: 'z' }

export const IMAGE: ImageSize = { widthPx: 2000, heightPx: 1500 }

export type RoomPoint = [number, number, number]

export interface RoomAnchor {
  id: string
  /** Metres, Y up: x along the back wall, y up, z towards the viewer. The back wall is z = 0. */
  p: RoomPoint
  kind?: 'point' | 'vertical' | 'ground'
  source?: string
  sigma?: number
  heightAbove?: number
}

/** Twelve anchors: back-wall corners, a door on the back wall, a window on the right wall, two marks. */
export const ROOM_ANCHORS: RoomAnchor[] = [
  { id: 'back-right-floor', p: [5, 0, 0] },
  { id: 'back-right-ceiling', p: [5, 2.6, 0] },
  { id: 'door-bottom-left', p: [2, 0, 0] },
  { id: 'door-bottom-right', p: [3, 0, 0] },
  { id: 'door-top-left', p: [2, 2, 0] },
  { id: 'door-top-right', p: [3, 2, 0] },
  { id: 'window-low-near', p: [5, 1, 2.4] },
  { id: 'window-low-far', p: [5, 1, 1.2] },
  { id: 'window-high-near', p: [5, 1.9, 2.4] },
  { id: 'window-high-far', p: [5, 1.9, 1.2] },
  { id: 'right-wall-mark-low', p: [5, 0, 2.8] },
  { id: 'right-wall-mark-high', p: [5, 2.6, 2.8] }
]

/** The camera of the main test photo, in room coordinates. Angles in degrees. */
export const ROOM_CAMERA = {
  position: [0.3, 1.5, 3.7] as RoomPoint,
  yawDeg: -50,
  pitchDeg: -2,
  rollDeg: 1,
  focalPx: 1560,
  k1: -0.04
}

export type RoomCamera = typeof ROOM_CAMERA

/** Room coordinates (Y up, metres) to the site's frame and units. Written out here, apart from the engine's. */
export function roomToSite(v: Variant, p: readonly number[]): RoomPoint {
  const s = v.units === 'mm' ? 1000 : 1
  return v.up === 'y' ? [p[0]! * s, p[1]! * s, p[2]! * s] : [p[0]! * s, -p[2]! * s, p[1]! * s]
}

/** The camera as the engine frame holds it (metres, Z up). */
export function roomPose(c: RoomCamera): CameraPose {
  const d = Math.PI / 180
  return {
    position: [c.position[0], -c.position[2], c.position[1]],
    yaw: c.yawDeg * d,
    pitch: c.pitchDeg * d,
    roll: c.rollDeg * d,
    focalPx: c.focalPx,
    k1: c.k1
  }
}

/** A seeded normal random generator (mulberry32 and Box–Muller). */
export function gaussian(seed: number): () => number {
  let a = seed >>> 0
  const uniform = (): number => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return () => Math.sqrt(-2 * Math.log(uniform() || 1e-12)) * Math.cos(2 * Math.PI * uniform())
}

/** The pixel of a room point seen by a camera, with Gaussian noise (pixels). Throws when it is out of view. */
export function pixelOf(
  camera: RoomCamera,
  p: readonly number[],
  noisePx = 0,
  rand: () => number = gaussian(1)
): [number, number] {
  const pr = project(roomPose(camera), IMAGE, [p[0]!, -p[2]!, p[1]!])
  if (!pr.pixel) throw new Error(`point ${p.join(',')} is behind the camera`)
  const [u, v] = pr.pixel
  if (u < 0 || u > IMAGE.widthPx || v < 0 || v > IMAGE.heightPx) throw new Error(`point ${p.join(',')} is out of view`)
  return [u + noisePx * rand(), v + noisePx * rand()]
}

export interface RoomSiteOptions {
  anchors?: RoomAnchor[]
  /** Extra keys for site.json. */
  manifest?: Record<string, unknown>
  photos?: Record<string, unknown>
  /** ground.json spots in room coordinates. */
  ground?: { p: RoomPoint; source?: string; sigma?: number }[]
}

export const LENS_PROFILE = {
  make: 'Acme',
  model: 'RoomCam 7',
  focalEquiv: 26,
  focalPx: 1500,
  widthPx: 2000,
  k1: 0,
  sigmaFocalFraction: 0.1,
  sigmaK1: 0.1,
  evidence: []
}

/** Write the room as a site folder. */
export function writeRoomSite(dir: string, v: Variant, opts: RoomSiteOptions = {}): void {
  mkdirSync(dir, { recursive: true })
  const unit = v.units === 'mm' ? 1000 : 1
  const write = (name: string, data: unknown): void => writeFileSync(join(dir, name), JSON.stringify(data, null, 2))
  write('site.json', {
    name: 'Test room',
    version: 1,
    units: v.units,
    up: v.up,
    sources: [
      { tag: 'tape', meaning: 'measured with a tape' },
      { tag: 'plan', meaning: 'read off a plan' }
    ],
    anchorSources: ['tape'],
    groundZ: 0,
    ...opts.manifest
  })
  write(
    'anchors.json',
    (opts.anchors ?? ROOM_ANCHORS).map((a) => ({
      id: a.id,
      position: roomToSite(v, a.p),
      source: a.source ?? 'tape',
      sigma: (a.sigma ?? 0.005) * unit,
      kind: a.kind ?? 'point',
      ...(a.heightAbove !== undefined ? { heightAbove: a.heightAbove * unit } : {})
    }))
  )
  if (opts.ground) {
    write(
      'ground.json',
      opts.ground.map((g) => {
        const [x, y, z] = roomToSite(v, g.p)
        return { x, y, z, source: g.source ?? 'tape', sigma: (g.sigma ?? 0.01) * unit }
      })
    )
  }
  write('lenses.json', [LENS_PROFILE])
  write('photos.json', {
    'room-1': {
      image: 'photos/room-1.jpg',
      sizePx: [IMAGE.widthPx, IMAGE.heightPx],
      exif: { make: 'Acme', model: 'RoomCam 7', focalEquiv: 26 }
    },
    ...opts.photos
  })
}

/**
 * The room's own geometry: the back wall, the right wall and the floor as one GLB (Y up, metres, which is also the
 * room's own axes), and the door and window as `primitives.json` in the site's frame and units. The door is a box on
 * the back wall (x 2..3, height 2); the window is a box on the right wall (z 1.2..2.4, y 1..1.9).
 */
export function writeRoomGeometry(dir: string, v: Variant): void {
  mkdirSync(join(dir, 'geometry'), { recursive: true })
  const slabs: [string, number[], number[]][] = [
    ['wall-back', [0, 0, -0.1], [5, 2.6, 0]],
    ['wall-right', [5, 0, 0], [5.1, 2.6, 4]],
    ['floor', [0, -0.1, 0], [5, 0, 4]]
  ]
  const positions: number[][] = []
  const indices: number[][] = []
  for (const [, min, max] of slabs) {
    const m = boxMesh(min!, max!)
    positions.push(m.positions)
    indices.push(m.indices)
  }
  writeFileSync(
    join(dir, 'geometry', 'room.glb'),
    buildGlb({
      nodes: slabs.map(([name], i) => ({ name, mesh: i })),
      meshes: slabs.map((_, i) => ({
        primitives: [{ positions: positions[i]!, indices: indices[i]!, material: i === 2 ? 1 : 0 }]
      })),
      materials: [
        { name: 'plaster', baseColorFactor: [0.8, 0.75, 0.65, 1] },
        { name: 'boards', baseColorFactor: [0.4, 0.25, 0.12, 1] }
      ],
      roots: [0, 1, 2]
    })
  )
  const unit = v.units === 'mm' ? 1000 : 1
  const turn = (p: RoomPoint): RoomPoint => roomToSite(v, p)
  const size = (p: RoomPoint): RoomPoint => {
    // a size follows the axes of the site, not its origin
    const [x, y, z] = [p[0] * unit, p[1] * unit, p[2] * unit]
    return v.up === 'y' ? [x, y, z] : [x, z, y]
  }
  writeFileSync(
    join(dir, 'geometry', 'primitives.json'),
    JSON.stringify(
      [
        {
          id: 'door',
          kind: 'door',
          shape: 'box',
          material: 'door',
          centre: turn([2.5, 1, 0.05]),
          size: size([1, 2, 0.1]),
          rotationDeg: 0
        },
        {
          id: 'window',
          kind: 'window',
          shape: 'box',
          material: 'glass',
          centre: turn([5.05, 1.45, 1.8]),
          size: size([0.1, 0.9, 1.2]),
          rotationDeg: 0
        }
      ],
      null,
      2
    )
  )
}

/** `site.json` keys for the room's primitive colours. */
export const ROOM_MATERIALS = { materials: { door: '#6b3a1e', glass: '#7fb4d6' } }

/** The main test photo with its camera record in the site's frame and units (what `register --save` writes). */
export function roomPhotoWithCamera(v: Variant): Record<string, unknown> {
  return {
    'room-1': {
      image: 'photos/room-1.jpg',
      sizePx: [IMAGE.widthPx, IMAGE.heightPx],
      exif: { make: 'Acme', model: 'RoomCam 7', focalEquiv: 26 },
      camera: {
        position: roomToSite(v, ROOM_CAMERA.position),
        yawDeg: ROOM_CAMERA.yawDeg,
        pitchDeg: ROOM_CAMERA.pitchDeg,
        rollDeg: ROOM_CAMERA.rollDeg,
        focalPx: ROOM_CAMERA.focalPx,
        k1: ROOM_CAMERA.k1
      }
    }
  }
}
