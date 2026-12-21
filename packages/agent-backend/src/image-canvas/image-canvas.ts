// The four image canvas operations: grid, calibrate, draw and restore. They run in the server process on sharp; no
// server, no config. Every path is absolute. Errors carry a message the agent can act on.

import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { Camera, calibrateCamera, focalPixels, type CameraData, type Px, type Vec3 } from './camera.js'
import { readFocal35mm } from './exif.js'
import {
  blank,
  blurMask,
  coverTransform,
  loadRgb,
  orientedSize,
  overlaySvg,
  pasteThroughMask,
  polygonMask,
  polygonsSvg,
  resizeCover,
  savePng,
  svgDoc,
  type Raster
} from './raster.js'
import { scenePolygons, type Box, type Plane } from './scene.js'

export const CALIBRATION_VERSION = 1
/** Occluder paste and restore mask edge softness, pixels. */
const MASK_BLUR_SIGMA = 2
/** Longest side of a gridded crop, pixels. */
const GRID_MAX_SIDE = 8000
/** Distance of the red, labelled grid lines, photo pixels. */
const GRID_LABEL_EVERY = 250

export interface Calibration {
  version: number
  photo: string
  size: [number, number]
  focal35mm: number
  verticals: [[Px, Px], [Px, Px]]
  baseDistanceM: number
  originEdgePx: Px
  occluders: Px[][]
  camera: CameraData
}

export interface CalibrateChecks {
  /** A square column of known width: predicted pixel width at its base against the measured one. */
  widths?: { basePx: Px; sizeM: number; measuredPx: number }[]
  /** Bases of further vertical edges: the distance along X from the first vertical's base. */
  verticalBases?: { basePx: Px; expectedM?: number }[]
  /** Points on one straight ground edge parallel to X: each gives a design Y. */
  edgePoints?: Px[]
}

export interface CalibrateRequest {
  photo: string
  focal35mm?: number
  verticals: [[Px, Px], [Px, Px]]
  baseDistanceM: number
  originEdgePx: Px
  occluders?: Px[][]
  checks?: CalibrateChecks
  out?: string
}

export interface CalibrateResult {
  calibration: string
  focalPx: number
  pitchDeg: number
  cameraHeightM: number
  checks: {
    widths: { basePx: Px; predictedPx: number; measuredPx: number; ratio: number }[]
    verticalBases: { basePx: Px; xM: number; spacings: number; expectedM?: number; deltaM?: number }[]
    edge?: { yM: number[]; meanM: number; spreadM: number }
  }
}

function absolute(name: string, p: string): string {
  if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error(`${name} must be an absolute path`)
  return p
}

function existingFile(name: string, p: string): string {
  absolute(name, p)
  let stat: fs.Stats
  try {
    stat = fs.statSync(p)
  } catch {
    throw new Error(`${name} does not exist: ${p}`)
  }
  if (!stat.isFile()) throw new Error(`${name} is not a file: ${p}`)
  return p
}

function outPath(out: string | undefined, fallback: string, ext: string): string {
  const p = out === undefined ? fallback : absolute('out', out)
  if (path.extname(p).toLowerCase() !== ext) throw new Error(`out must end in ${ext}`)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  return p
}

/** `<dir>/<stem of file>.<suffix>`. */
const beside = (file: string, suffix: string) =>
  path.join(path.dirname(file), `${path.basename(file, path.extname(file))}.${suffix}`)

const round = (n: number, digits = 4) => +n.toFixed(digits)

// ── Grid ────────────────────────────────────────────────────────────────────────

export interface GridRequest {
  photo: string
  box: [number, number, number, number]
  step?: number
  scale?: number
}

/** A crop of the photo with a grid, for reading pixel coordinates. Returns the PNG's path. */
export async function imageCanvasGrid(req: GridRequest): Promise<{ path: string; box: number[]; scale: number }> {
  const photo = existingFile('photo', req.photo)
  const step = req.step ?? 50
  const scale = req.scale ?? 2
  if (!Number.isInteger(step) || step < 2) throw new Error(`step must be a whole number of at least 2 pixels`)
  if (!(scale > 0)) throw new Error(`scale must be more than 0`)
  const [W, H] = await orientedSize(photo)
  const [x0, y0, x1, y1] = req.box.map(Math.round)
  if (x0 < 0 || y0 < 0 || x1 > W || y1 > H || x1 <= x0 || y1 <= y0) {
    throw new Error(
      `box [x0, y0, x1, y1] must lie inside the ${W}x${H} photo, with x1 > x0 and y1 > y0 (got [${req.box.join(', ')}])`
    )
  }
  const w = Math.round((x1 - x0) * scale)
  const h = Math.round((y1 - y0) * scale)
  if (w > GRID_MAX_SIDE || h > GRID_MAX_SIDE)
    throw new Error(
      `the crop would be ${w}x${h}; keep each side to ${GRID_MAX_SIDE} pixels or less (use a smaller box or scale)`
    )

  const lines: string[] = []
  const labels: string[] = []
  const label = (x: number, y: number, text: string, anchor: 'start' | 'end') =>
    labels.push(
      `<rect x="${anchor === 'start' ? x : x - text.length * 8 - 6}" y="${y - 13}" width="${text.length * 8 + 6}" height="16" fill="black" fill-opacity="0.65"/>` +
        `<text x="${anchor === 'start' ? x + 3 : x - 3}" y="${y}" text-anchor="${anchor}" font-family="sans-serif" font-size="14" fill="rgb(255,70,70)">${text}</text>`
    )
  const stops = (a: number, b: number) => {
    const set = new Set<number>()
    for (let v = Math.ceil(a / step) * step; v <= b; v += step) set.add(v)
    for (let v = Math.ceil(a / GRID_LABEL_EVERY) * GRID_LABEL_EVERY; v <= b; v += GRID_LABEL_EVERY) set.add(v)
    return [...set]
  }
  for (const gx of stops(x0, x1)) {
    const x = (gx - x0) * scale
    const red = gx % GRID_LABEL_EVERY === 0
    lines.push(
      `<line x1="${x}" y1="0" x2="${x}" y2="${h}" stroke="${red ? 'rgb(255,0,0)' : 'rgb(255,255,0)'}" stroke-opacity="${red ? 0.9 : 0.45}" stroke-width="${red ? 2 : 1}"/>`
    )
    if (red) {
      label(x + 1, 14, String(gx), 'start')
      label(x + 1, h - 4, String(gx), 'start')
    }
  }
  for (const gy of stops(y0, y1)) {
    const y = (gy - y0) * scale
    const red = gy % GRID_LABEL_EVERY === 0
    lines.push(
      `<line x1="0" y1="${y}" x2="${w}" y2="${y}" stroke="${red ? 'rgb(255,0,0)' : 'rgb(255,255,0)'}" stroke-opacity="${red ? 0.9 : 0.45}" stroke-width="${red ? 2 : 1}"/>`
    )
    if (red) {
      label(2, y - 3, String(gy), 'start')
      label(w - 2, y - 3, String(gy), 'end')
    }
  }
  const crop = await sharp(photo)
    .rotate()
    .extract({ left: x0, top: y0, width: x1 - x0, height: y1 - y0 })
    .resize(w, h, { kernel: 'lanczos3' })
    .removeAlpha()
    .raw()
    .toBuffer()
  const gridded = await overlaySvg({ data: crop, width: w, height: h }, svgDoc(w, h, lines.join('') + labels.join('')))
  const out = beside(photo, `grid-${x0}-${y0}-${x1}-${y1}.png`)
  await savePng(gridded, out)
  return { path: out, box: [x0, y0, x1, y1], scale }
}

// ── Calibrate ───────────────────────────────────────────────────────────────────

/** Reads and checks a calibration file. */
export function readCalibration(file: string): { calibration: Calibration; camera: Camera } {
  existingFile('calibration', file)
  let c: Calibration
  try {
    c = JSON.parse(fs.readFileSync(file, 'utf8')) as Calibration
  } catch (err) {
    throw new Error(`calibration is not valid JSON: ${(err as Error).message}`)
  }
  if (c?.version !== CALIBRATION_VERSION || !c.camera || !c.photo || !c.size) {
    throw new Error(
      `${file} is not an image canvas calibration (version ${CALIBRATION_VERSION}); make it with image_canvas_calibrate`
    )
  }
  return { calibration: c, camera: new Camera(c.camera) }
}

/** The checks of a calibration: how well the camera agrees with extra measurements. */
export function runChecks(
  camera: Camera,
  baseDistanceM: number,
  checks: CalibrateChecks = {}
): CalibrateResult['checks'] {
  const widths = (checks.widths ?? []).map((c) => {
    const base = camera.pixelToPlane(c.basePx[0], c.basePx[1])
    if (!base) throw new Error(`width check: basePx ${JSON.stringify(c.basePx)} is at or above the horizon`)
    const h = c.sizeM / 2
    const us = [-h, h].flatMap((dx) => [-h, h].map((dy) => camera.project([base[0] + dx, base[1] + dy, 0.02])[0]))
    const predictedPx = Math.max(...us) - Math.min(...us)
    return {
      basePx: c.basePx,
      predictedPx: round(predictedPx, 1),
      measuredPx: c.measuredPx,
      ratio: round(predictedPx / c.measuredPx, 3)
    }
  })
  const verticalBases = (checks.verticalBases ?? []).map((c) => {
    const g = camera.pixelToPlane(c.basePx[0], c.basePx[1])
    if (!g) throw new Error(`vertical base check: basePx ${JSON.stringify(c.basePx)} is at or above the horizon`)
    const xM = camera.worldToDesign(g)[0]
    return {
      basePx: c.basePx,
      xM: round(xM),
      spacings: round(xM / baseDistanceM, 3),
      ...(c.expectedM === undefined ? {} : { expectedM: c.expectedM, deltaM: round(xM - c.expectedM) })
    }
  })
  let edge: CalibrateResult['checks']['edge']
  if (checks.edgePoints?.length) {
    const ys = checks.edgePoints.map((p) => {
      const g = camera.pixelToPlane(p[0], p[1])
      if (!g) throw new Error(`edge check: point ${JSON.stringify(p)} is at or above the horizon`)
      return round(camera.worldToDesign(g)[1])
    })
    edge = {
      yM: ys,
      meanM: round(ys.reduce((a, b) => a + b, 0) / ys.length),
      spreadM: round(Math.max(...ys) - Math.min(...ys))
    }
  }
  return { widths, verticalBases, ...(edge ? { edge } : {}) }
}

export async function imageCanvasCalibrate(req: CalibrateRequest): Promise<CalibrateResult> {
  const photo = existingFile('photo', req.photo)
  const out = outPath(req.out, beside(photo, 'calib.json'), '.json')
  const [W, H] = await orientedSize(photo)
  let focal35mm = req.focal35mm
  if (focal35mm === undefined) {
    const { exif } = await sharp(photo).metadata()
    focal35mm = readFocal35mm(exif)
    if (focal35mm === undefined) throw new Error(`the photo has no EXIF FocalLengthIn35mmFilm: pass focal35mm`)
  }
  if (!(focal35mm > 0)) throw new Error(`focal35mm must be more than 0`)
  const camera = calibrateCamera({
    size: [W, H],
    focalPx: focalPixels(focal35mm, W),
    verticals: req.verticals,
    baseDistanceM: req.baseDistanceM,
    originEdgePx: req.originEdgePx
  })
  const checks = runChecks(camera, req.baseDistanceM, req.checks)
  const calibration: Calibration = {
    version: CALIBRATION_VERSION,
    photo,
    size: [W, H],
    focal35mm,
    verticals: req.verticals,
    baseDistanceM: req.baseDistanceM,
    originEdgePx: req.originEdgePx,
    occluders: req.occluders ?? [],
    camera: camera.data
  }
  fs.writeFileSync(out, JSON.stringify(calibration, null, 1))
  return {
    calibration: out,
    focalPx: round(camera.data.focalPx, 2),
    pitchDeg: round(camera.pitchDeg, 2),
    cameraHeightM: round(camera.data.heightM, 4),
    checks
  }
}

// ── Draw ────────────────────────────────────────────────────────────────────────

export interface DrawRequest {
  calibration: string
  boxes: Box[]
  planes: Plane[]
  width?: number
  height?: number
  out?: string
}

const OUTLINE: [number, number, number] = [60, 40, 20]

function checkSide(name: string, v: number | undefined): void {
  if (v !== undefined && (!Number.isInteger(v) || v < 16))
    throw new Error(`${name} must be a whole number of at least 16`)
}

/** Draw boxes and planes into the photo as flat colour: the guide, and an outline-only copy to check the fit. */
export async function imageCanvasDraw(
  req: DrawRequest
): Promise<{ guide: string; lines: string; width: number; height: number }> {
  const { calibration, camera } = readCalibration(req.calibration)
  existingFile('photo of the calibration', calibration.photo)
  checkSide('width', req.width)
  checkSide('height', req.height)
  if ((req.width === undefined) !== (req.height === undefined))
    throw new Error(`give width and height together, or neither`)
  const guidePath = outPath(req.out, beside(calibration.photo, 'guide.png'), '.png')
  const linesPath = beside(guidePath, 'lines.png')

  const polys = scenePolygons(camera, req.boxes, req.planes)
  const photo = await loadRgb(calibration.photo)
  if (photo.width !== calibration.size[0] || photo.height !== calibration.size[1]) {
    throw new Error(
      `the photo is ${photo.width}x${photo.height} but the calibration is for ${calibration.size.join('x')}`
    )
  }
  const { width: W, height: H } = photo
  const occluders = calibration.occluders.length ? await polygonMask(W, H, calibration.occluders) : undefined
  const paste = (r: Raster) => (occluders ? pasteThroughMask(r, photo, occluders) : r)

  const guide = paste(
    await overlaySvg(
      photo,
      polygonsSvg(
        W,
        H,
        polys.map((p) => ({ px: p.px, fill: p.colour, stroke: OUTLINE, strokeWidth: 3 }))
      )
    )
  )
  const lines = paste(
    await overlaySvg(
      blank(W, H, [255, 255, 255]),
      polygonsSvg(
        W,
        H,
        polys.map((p) => ({ px: p.px, stroke: [0, 0, 0], strokeWidth: 4 }))
      )
    )
  )
  const width = req.width ?? W
  const height = req.height ?? H
  await savePng(await resizeCover(guide, width, height), guidePath)
  await savePng(await resizeCover(lines, width, height), linesPath)
  return { guide: guidePath, lines: linesPath, width, height }
}

// ── Restore ─────────────────────────────────────────────────────────────────────

export interface KeepGround {
  xMin?: number
  xMax?: number
  yMin?: number
  yMax?: number
}

export interface RestoreRequest {
  render: string
  calibration: string
  keepGround?: KeepGround
  out?: string
}

/** Paste the unchanged ground region and occluders of the photo over a render. */
export async function imageCanvasRestore(req: RestoreRequest): Promise<{ path: string }> {
  const renderPath = existingFile('render', req.render)
  const { calibration, camera } = readCalibration(req.calibration)
  existingFile('photo of the calibration', calibration.photo)
  const out = outPath(req.out, beside(renderPath, 'restored.png'), '.png')
  const render = await loadRgb(renderPath)
  const photo = await resizeCover(await loadRgb(calibration.photo), render.width, render.height)
  const { width: w, height: h } = render
  const { scale, dx, dy } = coverTransform(calibration.size, [w, h])

  const mask = Buffer.alloc(w * h)
  const k = req.keepGround
  if (k) {
    const { xMin = -Infinity, xMax = Infinity, yMin = -Infinity, yMax = Infinity } = k
    for (let j = 0; j < h; j++) {
      const v = (j + 0.5 + dy) / scale
      for (let i = 0; i < w; i++) {
        const g = camera.pixelToPlane((i + 0.5 + dx) / scale, v, 0)
        if (!g) continue
        const [x, y] = camera.worldToDesign(g) as Vec3
        if (x >= xMin && x <= xMax && y >= yMin && y <= yMax) mask[j * w + i] = 255
      }
    }
  }
  if (calibration.occluders.length) {
    const occ = await polygonMask(
      w,
      h,
      calibration.occluders.map((poly) => poly.map(([x, y]): Px => [x * scale - dx, y * scale - dy]))
    )
    for (let i = 0; i < mask.length; i++) if (occ[i] > mask[i]) mask[i] = occ[i]
  }
  const soft = await blurMask(mask, w, h, MASK_BLUR_SIGMA)
  await savePng(pasteThroughMask(render, photo, soft), out)
  return { path: out }
}
