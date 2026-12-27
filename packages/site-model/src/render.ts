// The renderer: a registered photo and the site's geometry become the guide images for an image model.
//
//   guide.png   flat colour of each surface, transparent where nothing is drawn
//   depth.png   16-bit grey, depth along the view direction in site units; 0 is nothing. The step is in ids.json
//   ids.png     one colour for each object; black is nothing
//   ids.json    colour → object id, with the pixel count and box of each object
//   lines.png   black outline of each object on a transparent image
//   camera.json the camera of the output, in the site's frame and units
//
// The output is drawn straight at the requested size from a camera whose focal length is scaled: the photo is scaled
// to cover the size and cropped at the centre, so the principal point stays at the centre of the output. That equals
// drawing at the photo size and then scaling, and it is sharper.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CameraPose, ImageSize } from './camera.js'
import { SiteError } from './errors.js'
import { lengthFromInternal, toInternal, unitScale, type Frame } from './frame.js'
import { loadScene, type Scene } from './geometry.js'
import { encodePng } from './png.js'
import { rasterise } from './raster.js'
import type { CameraRecord } from './register.js'
import type { Site } from './site.js'

export interface IdsJson {
  version: 1
  photo?: string
  size: [number, number]
  background: '#000000'
  depth: { unit: 'm' | 'mm'; scale: number; none: 0; kind: 'z' }
  /** The visible objects that cover at least one pixel, sorted by id. `bbox` is `[x0, y0, x1, y1]`, inclusive. */
  objects: { id: string; colour: string; pixels: number; bbox: [number, number, number, number] }[]
  colours: Record<string, string>
  /** Ids that an object replaced, and that matched an object. */
  replaced: string[]
  /** Ids named in `replaces` that matched nothing. */
  unmatchedReplaces: string[]
}

export interface Rendered {
  guide: Buffer
  depth: Buffer
  ids: Buffer
  lines: Buffer
  idsJson: IdsJson
  /** The camera of the output, engine frame, metres. */
  camera: CameraPose
}

export interface RenderOptions {
  /** The size of the photo that the pose belongs to. */
  photo: ImageSize
  /** The size to draw. */
  size: ImageSize
  frame: Frame
}

const hex6 = (n: number): string => '#' + n.toString(16).padStart(6, '0')

/** FNV-1a over the id text, 24 bits. */
function idColour(id: string): number {
  let h = 0x811c9dc5
  for (const b of Buffer.from(id, 'utf8')) h = Math.imul(h ^ b, 0x01000193) >>> 0
  return h & 0xffffff
}

/** One colour for each id, never black, never repeated: a clash moves to the next free colour. Sorted id order. */
function assignColours(ids: string[]): number[] {
  const used = new Set<number>([0])
  return ids.map((id) => {
    let c = idColour(id)
    while (used.has(c)) c = (c + 1) & 0xffffff
    used.add(c)
    return c
  })
}

/** The depth step: 1 mm (or 1 m/1000 for a metre site), times a power of ten, the smallest that fits 16 bits. */
function depthScale(frame: Frame, maxDepth: number): number {
  const base = frame.units === 'mm' ? 1 : 0.001
  let scale = base
  for (let k = 0; k < 12 && Math.round(maxDepth / scale) > 65535; k++) scale = Number((scale * 10).toPrecision(12))
  return scale
}

export function renderScene(scene: Scene, pose: CameraPose, opts: RenderOptions): Rendered {
  const { photo, size, frame } = opts
  const s = Math.max(size.widthPx / photo.widthPx, size.heightPx / photo.heightPx)
  const camera: CameraPose = { ...pose, focalPx: pose.focalPx * s }
  const { widthPx: w, heightPx: h } = size
  const r = rasterise(scene, camera, size)

  const objectAt = (i: number): number => (r.triangle[i]! < 0 ? -1 : scene.objectOf[r.triangle[i]!]!)
  // Colours go out in sorted id order, so a colour depends on the ids and not on the order of the scene
  const sorted = scene.objects
    .map((_, i) => i)
    .sort((a, b) =>
      scene.objects[a]!.id < scene.objects[b]!.id ? -1 : scene.objects[a]!.id > scene.objects[b]!.id ? 1 : 0
    )
  const colourOf = new Array<number>(scene.objects.length)
  assignColours(sorted.map((i) => scene.objects[i]!.id)).forEach((c, k) => (colourOf[sorted[k]!] = c))
  const toSite = (m: number): number => lengthFromInternal(frame, m)

  let maxDepth = 0
  for (let i = 0; i < w * h; i++) if (r.triangle[i]! >= 0) maxDepth = Math.max(maxDepth, toSite(r.depth[i]!))
  const scale = depthScale(frame, maxDepth)

  const guide = new Uint8Array(w * h * 4)
  const ids = new Uint8Array(w * h * 3)
  const depth = new Uint16Array(w * h)
  const lines = new Uint8Array(w * h * 4)
  const pixels = new Array<number>(scene.objects.length).fill(0)
  const bbox = scene.objects.map(() => [w, h, -1, -1] as [number, number, number, number])
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const t = r.triangle[i]!
      if (t < 0) continue
      const o = scene.objectOf[t]!
      guide.set([scene.colours[t * 3]!, scene.colours[t * 3 + 1]!, scene.colours[t * 3 + 2]!, 255], i * 4)
      const c = colourOf[o]!
      ids.set([(c >> 16) & 255, (c >> 8) & 255, c & 255], i * 3)
      depth[i] = Math.round(toSite(r.depth[i]!) / scale)
      pixels[o]!++
      const b = bbox[o]!
      b[0] = Math.min(b[0], x)
      b[1] = Math.min(b[1], y)
      b[2] = Math.max(b[2], x)
      b[3] = Math.max(b[3], y)
    }
  }
  // An outline pixel has a neighbour of another object, and is no farther than that neighbour (or it has none)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const o = objectAt(i)
      if (o < 0) continue
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1]
      ] as const) {
        const [nx, ny] = [x + dx, y + dy]
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue
        const j = ny * w + nx
        if (objectAt(j) !== o && r.depth[i]! <= r.depth[j]!) {
          lines.set([0, 0, 0, 255], i * 4)
          break
        }
      }
    }
  }

  const listed = sorted.map((i) => ({ o: scene.objects[i]!, i })).filter(({ i }) => pixels[i]! > 0)
  const idsJson: IdsJson = {
    version: 1,
    size: [w, h],
    background: '#000000',
    depth: { unit: frame.units, scale, none: 0, kind: 'z' },
    objects: listed.map(({ o, i }) => ({ id: o.id, colour: hex6(colourOf[i]!), pixels: pixels[i]!, bbox: bbox[i]! })),
    colours: Object.fromEntries(listed.map(({ o, i }) => [hex6(colourOf[i]!), o.id])),
    replaced: scene.replaced,
    unmatchedReplaces: scene.unmatchedReplaces
  }
  const png = (channels: 1 | 3 | 4, bitDepth: 8 | 16, samples: ArrayLike<number>): Buffer =>
    encodePng({ width: w, height: h, channels, bitDepth, samples })
  return {
    guide: png(4, 8, guide),
    depth: png(1, 16, depth),
    ids: png(3, 8, ids),
    lines: png(4, 8, lines),
    idsJson,
    camera
  }
}

/** `"1376x768"` → a size. */
export function parseSize(text: string): ImageSize {
  const m = /^(\d+)x(\d+)$/i.exec(text.trim())
  if (!m || Number(m[1]) < 1 || Number(m[2]) < 1)
    throw new SiteError(`--size must be <width>x<height> in pixels, like 1376x768 (got "${text}")`)
  return { widthPx: Number(m[1]), heightPx: Number(m[2]) }
}

export interface RenderSummary {
  photo: string
  size: [number, number]
  objects: number
  files: string[]
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** The camera of a registered photo, as a pose in the engine frame. */
export function photoPose(site: Site, photoId: string): { pose: CameraPose; record: CameraRecord; photo: ImageSize } {
  const p = site.photos[photoId]
  if (!p) throw new SiteError(`photos.json: no photo "${photoId}"`)
  const c = p.camera as Partial<CameraRecord> | undefined
  if (!c) throw new SiteError(`photo "${photoId}" has no camera: register it first`)
  if (
    !Array.isArray(c.position) ||
    c.position.length !== 3 ||
    !c.position.every(isNum) ||
    ![c.yawDeg, c.pitchDeg, c.rollDeg, c.focalPx, c.k1].every(isNum)
  ) {
    throw new SiteError(
      `photos.json: the camera of "${photoId}" needs position, yawDeg, pitchDeg, rollDeg, focalPx and k1`
    )
  }
  const deg = Math.PI / 180
  return {
    record: c as CameraRecord,
    photo: { widthPx: p.sizePx[0], heightPx: p.sizePx[1] },
    pose: {
      position: toInternal(site.frame, c.position),
      yaw: c.yawDeg! * deg,
      pitch: c.pitchDeg! * deg,
      roll: c.rollDeg! * deg,
      focalPx: c.focalPx!,
      k1: c.k1!
    }
  }
}

/** Render a registered photo of a site into `outDir`. Without `sizeText` the size is the photo's. */
export function renderSite(site: Site, photoId: string, sizeText: string | undefined, outDir: string): RenderSummary {
  const { pose, record, photo } = photoPose(site, photoId)
  const size = sizeText === undefined ? photo : parseSize(sizeText)
  const scene = loadScene(site)
  const r = renderScene(scene, pose, { photo, size, frame: site.frame })
  const idsJson: IdsJson = { ...r.idsJson, photo: photoId }
  const s = r.camera.focalPx / pose.focalPx
  const camera = {
    photo: photoId,
    frame: { units: site.frame.units, up: site.frame.up },
    sizePx: [size.widthPx, size.heightPx],
    position: record.position,
    yawDeg: record.yawDeg,
    pitchDeg: record.pitchDeg,
    rollDeg: record.rollDeg,
    focalPx: r.camera.focalPx,
    k1: record.k1,
    scale: s,
    metresPerUnit: unitScale(site.frame.units)
  }
  mkdirSync(outDir, { recursive: true })
  const files: [string, Buffer | string][] = [
    ['guide.png', r.guide],
    ['depth.png', r.depth],
    ['ids.png', r.ids],
    ['lines.png', r.lines],
    ['ids.json', JSON.stringify(idsJson, null, 2) + '\n'],
    ['camera.json', JSON.stringify(camera, null, 2) + '\n']
  ]
  for (const [name, data] of files) writeFileSync(join(outDir, name), data)
  return {
    photo: photoId,
    size: [size.widthPx, size.heightPx],
    objects: idsJson.objects.length,
    files: files.map(([n]) => n)
  }
}
