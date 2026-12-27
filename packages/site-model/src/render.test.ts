import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { project, type CameraPose, type ImageSize } from './camera.js'
import { run } from './cli.js'
import { renderScene, renderSite, type IdsJson } from './render.js'
import { SiteError, loadSite } from './site.js'
import { decodePng } from './testing/png-decode.js'
import { makeScene } from './testing/scene-builders.js'
import {
  IMAGE,
  ROOM_CAMERA,
  ROOM_MATERIALS,
  Y_UP_METRES,
  Z_UP_MM,
  roomPhotoWithCamera,
  roomPose,
  writeRoomGeometry,
  writeRoomSite,
  type Variant
} from './testing/synthetic-site.js'

const GOLDEN = join(import.meta.dirname, 'testing', 'golden', 'room-ids.json')
const FRAME = { units: 'm', up: 'y' } as const
const FRONTAL: CameraPose = { position: [0, 0, 0], yaw: 0, pitch: 0, roll: 0, focalPx: 100, k1: 0 }
const SQUARE: ImageSize = { widthPx: 200, heightPx: 200 }

function roomSite(v: Variant, withCamera = true): string {
  const dir = mkdtempSync(join(tmpdir(), 'site-model-render-'))
  writeRoomSite(dir, v, { manifest: ROOM_MATERIALS, photos: withCamera ? roomPhotoWithCamera(v) : {} })
  writeRoomGeometry(dir, v)
  return dir
}

function render(dir: string, size?: string): { out: string; ids: IdsJson; stdout: string } {
  const out = mkdtempSync(join(tmpdir(), 'site-model-out-'))
  const lines: string[] = []
  const code = run(
    ['render', '--site', dir, '--photo', 'room-1', ...(size ? ['--size', size] : []), '--out', out],
    (s) => lines.push(s)
  )
  expect(code).toBe(0)
  return { out, ids: JSON.parse(readFileSync(join(out, 'ids.json'), 'utf8')) as IdsJson, stdout: lines.join('\n') }
}

const hex = (r: number, g: number, b: number): string =>
  '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')

describe('renderScene', () => {
  const box = makeScene([{ id: 'box', min: [-1, 10, -1], max: [1, 12, 1], colour: [200, 100, 50] }])

  it('writes the guide in flat colour, transparent where nothing is drawn', () => {
    const r = renderScene(box, FRONTAL, { photo: SQUARE, size: SQUARE, frame: FRAME })
    const g = decodePng(r.guide)
    expect([g.width, g.height, g.channels, g.bitDepth]).toEqual([200, 200, 4, 8])
    const at = (x: number, y: number): number[] =>
      Array.from(g.samples.subarray((y * 200 + x) * 4, (y * 200 + x) * 4 + 4))
    expect(at(100, 100)).toEqual([200, 100, 50, 255])
    expect(at(89, 100)).toEqual([0, 0, 0, 0])
    expect(at(110, 100)).toEqual([0, 0, 0, 0])
  })

  it('writes the depth as a 16-bit grey PNG whose scale is in ids.json', () => {
    const r = renderScene(box, FRONTAL, { photo: SQUARE, size: SQUARE, frame: FRAME })
    const d = decodePng(r.depth)
    expect([d.channels, d.bitDepth]).toEqual([1, 16])
    // the front face is 10 m away: metres, 0.001 m a step
    expect(r.idsJson.depth).toEqual({ unit: 'm', scale: 0.001, none: 0, kind: 'z' })
    expect(d.samples[100 * 200 + 100]! * r.idsJson.depth.scale).toBeCloseTo(10, 6)
    expect(d.samples[0]).toBe(0)
  })

  it('chooses a depth step that fits 16 bits, in the site units', () => {
    const far = makeScene([{ id: 'far', min: [-20, 900, -20], max: [20, 905, 20] }])
    const r = renderScene(far, FRONTAL, { photo: SQUARE, size: SQUARE, frame: FRAME })
    // 900 m does not fit 65535 steps of 0.001 or of 0.01; a step of 0.1 does
    expect(r.idsJson.depth.scale).toBe(0.1)
    expect(decodePng(r.depth).samples[100 * 200 + 100]! * r.idsJson.depth.scale).toBeCloseTo(900, 6)
    const mm = renderScene(box, FRONTAL, { photo: SQUARE, size: SQUARE, frame: { units: 'mm', up: 'z' } })
    expect(mm.idsJson.depth).toMatchObject({ unit: 'mm', scale: 1 })
    expect(decodePng(mm.depth).samples[100 * 200 + 100]).toBe(10000)
  })

  it('gives each object one colour in ids.png and lists its pixel count and bounding box', () => {
    const two = makeScene([
      { id: 'near', min: [-1.2, 8, -1.2], max: [1.2, 9, 1.2] },
      { id: 'far', min: [0, 12, -1], max: [3, 13, 1] }
    ])
    const r = renderScene(two, FRONTAL, { photo: SQUARE, size: SQUARE, frame: FRAME })
    const ids = decodePng(r.ids)
    expect([ids.channels, ids.bitDepth]).toEqual([3, 8])
    expect(r.idsJson.background).toBe('#000000')
    const [far, near] = r.idsJson.objects
    expect([far!.id, near!.id]).toEqual(['far', 'near'])
    expect(near!.colour).not.toBe(far!.colour)
    expect(r.idsJson.colours[near!.colour]).toBe('near')
    // near face: y = 8, x and z within ±1.2 → pixels 85 .. 115, so 30 pixels wide
    expect(near!.bbox).toEqual([85, 85, 114, 114])
    expect(near!.pixels).toBe(30 * 30)
    // The pixel counts are what the PNG holds
    const counts = new Map<string, number>()
    for (let i = 0; i < 200 * 200; i++) {
      const c = hex(ids.samples[i * 3]!, ids.samples[i * 3 + 1]!, ids.samples[i * 3 + 2]!)
      counts.set(c, (counts.get(c) ?? 0) + 1)
    }
    for (const o of r.idsJson.objects) expect(counts.get(o.colour), o.id).toBe(o.pixels)
    expect(counts.get('#000000')! + near!.pixels + far!.pixels).toBe(200 * 200)
  })

  it('draws the outline of each object on a transparent image, on the pixels of the nearer object', () => {
    const r = renderScene(box, FRONTAL, { photo: SQUARE, size: SQUARE, frame: FRAME })
    const l = decodePng(r.lines)
    expect(l.channels).toBe(4)
    const on: [number, number][] = []
    for (let i = 0; i < 200 * 200; i++) if (l.samples[i * 4 + 3]! > 0) on.push([i % 200, Math.floor(i / 200)])
    // the ring of the 20 × 20 square at 90..109 is 76 pixels
    expect(on.length).toBe(76)
    for (const [x, y] of on) expect(x === 90 || x === 109 || y === 90 || y === 109, `${x},${y}`).toBe(true)
    // a pixel inside the box has no line
    expect(l.samples[(100 * 200 + 100) * 4 + 3]).toBe(0)

    // two boxes: the line between them is on the near box
    const two = makeScene([
      { id: 'near', min: [-1.2, 8, -1.2], max: [1.2, 9, 1.2] },
      { id: 'far', min: [-3, 14, -3], max: [3, 15, 3] }
    ])
    const t = renderScene(two, FRONTAL, { photo: SQUARE, size: SQUARE, frame: FRAME })
    const lt = decodePng(t.lines)
    const alpha = (x: number, y: number): number => lt.samples[(y * 200 + x) * 4 + 3]!
    expect(alpha(85, 100)).toBe(255) // first column of the near face
    expect(alpha(84, 100)).toBe(0) // the far face next to it has no line there
  })

  it('scales the photo to the size and crops at the centre, as the guide is scaled for the image model', () => {
    // the 20 × 20 square at 90..110 on a 200 × 200 photo
    const half = renderScene(box, FRONTAL, { photo: SQUARE, size: { widthPx: 100, heightPx: 50 }, frame: FRAME })
    // cover: scale 0.5 (100/200 over 50/200); the square lands on 45..55 and 20..30
    expect(half.idsJson.objects[0]!.bbox).toEqual([45, 20, 54, 29])
    const wide = renderScene(box, FRONTAL, { photo: SQUARE, size: { widthPx: 400, heightPx: 100 }, frame: FRAME })
    // scale 2; the rows 30..70 survive the crop
    expect(wide.idsJson.objects[0]!.bbox).toEqual([180, 30, 219, 69])
    expect(decodePng(wide.ids).width).toBe(400)
  })
})

describe('renderSite and the render command on the synthetic room', () => {
  it('shows the door where the shared projection puts it, at the photo size, within one pixel', () => {
    const dir = roomSite(Y_UP_METRES)
    const { ids } = render(dir)
    const door = ids.objects.find((o) => o.id === 'door')!
    expect(door).toBeDefined()
    const pose = roomPose(ROOM_CAMERA)
    // The front face of the door box: x 2..3, y 0..2, z 0.1 (room axes are Y up, engine is [x, -z, y]). Lens
    // distortion bends its edges, so sample along the four edges and take the extent of those pixels.
    const edge: [number, number][] = []
    // The camera is left of the door, so the left side face (x = 2, from the wall at z = 0 to the front at z = 0.1)
    // shows as well as the front face.
    for (let i = 0; i <= 200; i++) {
      const t = i / 200
      const points: [number, number, number][] = [
        [2 + t, -0.1, 0],
        [2 + t, -0.1, 2],
        [2, -0.1, 2 * t],
        [3, -0.1, 2 * t],
        [2, -0.1 * t, 0],
        [2, -0.1 * t, 2],
        [2, 0, 2 * t]
      ]
      for (const p of points) edge.push(project(pose, IMAGE, p).pixel!)
    }
    const [x0, y0, x1, y1] = [
      Math.min(...edge.map((c) => c[0])),
      Math.min(...edge.map((c) => c[1])),
      Math.max(...edge.map((c) => c[0])),
      Math.max(...edge.map((c) => c[1]))
    ]
    expect(Math.abs(door.bbox[0] - x0)).toBeLessThanOrEqual(1)
    expect(Math.abs(door.bbox[1] - y0)).toBeLessThanOrEqual(1)
    expect(Math.abs(door.bbox[2] + 1 - x1)).toBeLessThanOrEqual(1)
    expect(Math.abs(door.bbox[3] + 1 - y1)).toBeLessThanOrEqual(1)
  })

  it('gives the same ids.json for the same room in millimetres with Z up', () => {
    const a = render(roomSite(Y_UP_METRES), '400x300')
    const b = render(roomSite(Z_UP_MM), '400x300')
    expect(b.ids.objects).toEqual(a.ids.objects)
    expect(b.ids.colours).toEqual(a.ids.colours)
    expect(readFileSync(join(b.out, 'ids.png')).equals(readFileSync(join(a.out, 'ids.png')))).toBe(true)
    // the depth is in the site's own units
    expect(a.ids.depth.unit).toBe('m')
    expect(b.ids.depth.unit).toBe('mm')
  })

  it('matches the golden ids.json of the synthetic room (UPDATE_GOLDEN=1 rewrites it)', () => {
    const { ids } = render(roomSite(Y_UP_METRES), '400x300')
    if (process.env.UPDATE_GOLDEN) {
      mkdirSync(join(import.meta.dirname, 'testing', 'golden'), { recursive: true })
      writeFileSync(GOLDEN, JSON.stringify(ids, null, 2) + '\n')
    }
    expect(existsSync(GOLDEN)).toBe(true)
    expect(ids).toEqual(JSON.parse(readFileSync(GOLDEN, 'utf8')))
    expect(ids.objects.map((o) => o.id)).toEqual(['door', 'floor', 'wall-back', 'wall-right', 'window'])
  })

  it('writes guide, depth, ids, lines, ids.json and camera.json, and prints a summary', () => {
    const { out, stdout, ids } = render(roomSite(Z_UP_MM), '400x300')
    for (const f of ['guide.png', 'depth.png', 'ids.png', 'lines.png', 'ids.json', 'camera.json'])
      expect(existsSync(join(out, f)), f).toBe(true)
    const summary = JSON.parse(stdout)
    expect(summary).toMatchObject({ photo: 'room-1', size: [400, 300], objects: 5 })
    expect(ids.photo).toBe('room-1')
    // the guide takes the flat colour of the material: the door from site.json, the wall from the GLB
    const g = decodePng(readFileSync(join(out, 'guide.png')))
    const door = ids.objects.find((o) => o.id === 'door')!
    const [cx, cy] = [Math.round((door.bbox[0] + door.bbox[2]) / 2), Math.round((door.bbox[1] + door.bbox[3]) / 2)]
    expect(Array.from(g.samples.subarray((cy * 400 + cx) * 4, (cy * 400 + cx) * 4 + 4))).toEqual([
      0x6b, 0x3a, 0x1e, 255
    ])
    const camera = JSON.parse(readFileSync(join(out, 'camera.json'), 'utf8'))
    // the camera of the output: the focal length scales with the size
    expect(camera.sizePx).toEqual([400, 300])
    expect(camera.focalPx).toBeCloseTo(ROOM_CAMERA.focalPx * 0.2, 9)
    expect(camera.position).toEqual([300, -3700, 1500])
  })

  it('renders the photo size when --size is absent', () => {
    const { ids } = render(roomSite(Y_UP_METRES))
    expect(ids.size).toEqual([2000, 1500])
  })

  it('replaces hides the object in the render', () => {
    const dir = roomSite(Y_UP_METRES)
    const file = join(dir, 'geometry', 'primitives.json')
    const prims = JSON.parse(readFileSync(file, 'utf8'))
    prims[0].replaces = ['wall-back']
    writeFileSync(file, JSON.stringify(prims))
    const { ids } = render(dir, '400x300')
    expect(ids.objects.map((o) => o.id)).not.toContain('wall-back')
    expect(ids.replaced).toEqual(['wall-back'])
  })

  it('refuses a photo with no camera, an unknown photo, and a bad size, with exit 1 messages from the loader', () => {
    const dir = roomSite(Y_UP_METRES, false)
    const out = mkdtempSync(join(tmpdir(), 'site-model-out-'))
    const go = (args: string[]): void => void run(['render', '--site', dir, ...args, '--out', out], () => {})
    expect(() => go(['--photo', 'room-1'])).toThrow(SiteError)
    expect(() => go(['--photo', 'room-1'])).toThrow(/no camera/)
    expect(() => go(['--photo', 'nope'])).toThrow(/nope/)
    expect(() => renderSite(loadSite(roomSite(Y_UP_METRES)), 'room-1', 'wide', out)).toThrow(/size/)
  })
})
