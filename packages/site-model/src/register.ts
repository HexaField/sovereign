// Registration: fit one photo's camera to the anchors of a site, from pixel correspondences.
//
// Deterministic. Unknowns: position (3), yaw, pitch, roll, focal length, k1, one free height for each `top` pixel
// or free ground height, and one number for each named shift. Levenberg–Marquardt with a Huber loss and a weak
// pull of focal length and k1 to the lens prior. Candidate label sets (an ambiguous label) are fitted one by one;
// the lowest RMS wins and the runner-up is reported. Then the gates run.

import { inImage, project, toCamera, type CameraPose, type ImageSize } from './camera.js'
import { axisToInternal, fromInternal, lengthFromInternal, toInternal } from './frame.js'
import { invert, median, normalMatrix, type Vec3 } from './linalg.js'
import { selectLensPrior, type LensPrior } from './lens.js'
import { anchorEligible, type Anchor, type Site } from './site.js'
import { jacobian, levenbergMarquardt, type Residuals } from './solver.js'

export const SOLVER_VERSION = 'site-model/1'

/** A problem with the caller's input (an unknown anchor, a photo that does not exist). */
export class RegisterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RegisterError'
  }
}

export interface CorrespondenceInput {
  anchor: string
  /** Pixel of the anchor, in the EXIF-upright original photo. */
  pixel: [number, number]
  /** `vertical` anchors: pixel of the top. It adds one free height. */
  top?: [number, number]
  /** `ground` anchors: leave the height free instead of taking it from the ground surface. */
  freeHeight?: boolean
  /** Name a shared unknown for a site axis: every correspondence with the same name moves by the same amount. */
  shift?: { x?: string; y?: string; z?: string }
}

export interface CandidateInput {
  label: string
  correspondences: CorrespondenceInput[]
}

export interface RegisterOptions {
  photo: string
  candidates: CandidateInput[]
  /** Hold the focal length at the lens prior instead of fitting it. */
  fixFocal?: boolean
  /** The time written into the registration. Defaults to now. */
  now?: Date
}

export interface GateResult {
  name: string
  pass: boolean
  message: string
}

export interface CameraRecord {
  position: Vec3
  yawDeg: number
  pitchDeg: number
  rollDeg: number
  focalPx: number
  k1: number
}

export interface CorrespondenceResult {
  anchor: string
  part: 'base' | 'top'
  pixel: [number, number]
  residualPx: number
  /** Residual vector (projected minus picked), pixels. */
  residual: [number, number]
}

export interface FreeValue {
  name: string
  /** `shift` (a named shift along a site axis), `top` (a vertical's top height) or `ground` (a free ground height). */
  kind: 'shift' | 'top' | 'ground'
  /** Site units. For a shift, along `axis`. For `top`, above the base. For `ground`, the height itself. */
  value: number
  standardError: number | null
  axis?: 'x' | 'y' | 'z'
}

export interface RegistrationDetail {
  rmsPx: number
  solver: string
  date: string
  label: string
  correspondences: CorrespondenceResult[]
  standardError: {
    position: [number | null, number | null, number | null]
    height: number | null
    yawDeg: number | null
    pitchDeg: number | null
    rollDeg: number | null
    focalPx: number | null
    k1: number | null
  }
  /** Distances along the viewing direction, in site units, and their ratio. */
  depthSpread: { nearest: number; farthest: number; ratio: number }
  dof: number
  /** Camera height above the ground surface, site units. */
  heightAboveGround: number
  runnerUp: { label: string; rmsPx: number } | null
  free: FreeValue[]
  lensPrior: { origin: LensPrior['origin']; focalPx: number; sigmaFocalPx: number; k1: number; sigmaK1: number }
  gates: GateResult[]
  warnings: string[]
}

export interface RegisterResult {
  ok: boolean
  photo: string
  /** Present only when every gate passed. */
  camera?: CameraRecord
  registration: RegistrationDetail
  /** Reasons for the refusal, one per failed gate. Empty when `ok`. */
  reasons: string[]
}

/** Read a correspondence file: `{correspondences: [...]}` or `{candidates: [{label, correspondences}]}`. */
export function parseCorrespondences(raw: unknown): CandidateInput[] {
  const o = raw as { correspondences?: unknown; candidates?: unknown } | null
  if (!o || typeof o !== 'object') throw new RegisterError('correspondence file must be an object')
  const list = (v: unknown, where: string): CorrespondenceInput[] => {
    if (!Array.isArray(v) || v.length === 0) throw new RegisterError(`${where}: needs a list of correspondences`)
    return v.map((c, i) => {
      const ok =
        c &&
        typeof c.anchor === 'string' &&
        Array.isArray(c.pixel) &&
        c.pixel.length === 2 &&
        c.pixel.every((n: unknown) => typeof n === 'number' && Number.isFinite(n))
      if (!ok) throw new RegisterError(`${where}[${i}]: needs "anchor" (text) and "pixel" [x, y]`)
      return c as CorrespondenceInput
    })
  }
  if (Array.isArray(o.candidates)) {
    return o.candidates.map((c: { label?: unknown; correspondences?: unknown }, i: number) => {
      if (typeof c?.label !== 'string') throw new RegisterError(`candidates[${i}]: needs a label`)
      return { label: c.label, correspondences: list(c.correspondences, `candidates[${i}].correspondences`) }
    })
  }
  return [{ label: 'given', correspondences: list(o.correspondences, 'correspondences') }]
}

// ---------------------------------------------------------------------------------------------------------------
// The model of one candidate: its observations and unknowns

interface Observation {
  anchor: Anchor
  part: 'base' | 'top'
  pixel: [number, number]
  /** Index of the observation's base entry when this is a top. */
  base: number
  /** Parameter indices (in the unknown vector, after the camera) */
  freeHeight?: number
  shiftIdx: { 0?: number; 1?: number; 2?: number }
  /** For `top`: index of the top height unknown. */
  topIdx?: number
  groundFreeIdx?: number
}

interface ShiftParam {
  name: string
  axis: 'x' | 'y' | 'z'
  index: 0 | 1 | 2
  sign: 1 | -1
  param: number
}

interface Model {
  observations: Observation[]
  /** Unknown vector layout beyond the camera values. */
  extra: { kind: 'top' | 'ground' | 'shift'; name: string; start: number; lower: number; upper: number }[]
  shifts: ShiftParam[]
}

const SHIFT_BOUND_METRES = 3
const COARSE_STARTS = 24
const REFINED_STARTS = 3
const TOP_HEIGHT_START = 2
const TOP_HEIGHT_BOUNDS: [number, number] = [0.05, 50]
const FREE_GROUND_BOUND_METRES = 5

function buildModel(site: Site, candidate: CandidateInput): Model {
  const observations: Observation[] = []
  const extra: Model['extra'] = []
  const shifts: ShiftParam[] = []
  const shiftByName = new Map<string, ShiftParam>()

  for (const c of candidate.correspondences) {
    const anchor = site.anchorById.get(c.anchor)
    if (!anchor) throw new RegisterError(`anchor "${c.anchor}" is not in anchors.json`)
    // Free shifts on every axis the anchor fixes release it: only its layout against the other points counts
    const horizontal = site.frame.up === 'z' ? (['x', 'y'] as const) : (['x', 'z'] as const)
    const fixedAxes = anchor.kind === 'ground' ? horizontal : (['x', 'y', 'z'] as const)
    const released = c.shift !== undefined && fixedAxes.every((axis) => !!c.shift![axis])
    if (!anchorEligible(site, anchor) && !released) {
      throw new RegisterError(
        `anchor "${c.anchor}" cannot anchor a registration: its source is "${anchor.source}" and its sigma is ` +
          `${lengthFromInternal(site.frame, anchor.sigma)} (it needs a source in anchorSources and a sigma at or below ` +
          `${lengthFromInternal(site.frame, site.settings.anchorMaxSigma)}), or every position axis must be a free shift`
      )
    }
    if (c.top && anchor.kind !== 'vertical') {
      throw new RegisterError(`anchor "${c.anchor}" has a top pixel but its kind is "${anchor.kind}", not "vertical"`)
    }
    if (c.freeHeight && anchor.kind !== 'ground') {
      throw new RegisterError(`anchor "${c.anchor}" has freeHeight but its kind is "${anchor.kind}", not "ground"`)
    }
    const shiftIdx: Observation['shiftIdx'] = {}
    for (const axis of ['x', 'y', 'z'] as const) {
      const name = c.shift?.[axis]
      if (!name) continue
      let sp = shiftByName.get(name)
      const { index, sign } = axisToInternal(site.frame, axis)
      if (!sp) {
        sp = { name, axis, index, sign, param: extra.length }
        extra.push({ kind: 'shift', name, start: 0, lower: -SHIFT_BOUND_METRES, upper: SHIFT_BOUND_METRES })
        shiftByName.set(name, sp)
        shifts.push(sp)
      } else if (sp.axis !== axis) {
        throw new RegisterError(`shift "${name}" is used on axis ${sp.axis} and on axis ${axis}`)
      }
      shiftIdx[index] = sp.param
    }
    const baseIndex = observations.length
    const obs: Observation = { anchor, part: 'base', pixel: c.pixel, base: baseIndex, shiftIdx }
    if (c.freeHeight) {
      obs.groundFreeIdx = extra.length
      extra.push({
        kind: 'ground',
        name: c.anchor,
        start: 0,
        lower: -FREE_GROUND_BOUND_METRES,
        upper: FREE_GROUND_BOUND_METRES
      })
    }
    observations.push(obs)
    if (c.top) {
      const topIdx = extra.length
      extra.push({
        kind: 'top',
        name: c.anchor,
        start: TOP_HEIGHT_START,
        lower: TOP_HEIGHT_BOUNDS[0],
        upper: TOP_HEIGHT_BOUNDS[1]
      })
      observations.push({ anchor, part: 'top', pixel: c.top, base: baseIndex, shiftIdx, topIdx })
    }
  }
  return { observations, extra, shifts }
}

interface Layout {
  /** Is the focal length an unknown? */
  focalFree: boolean
  /** Index in the vector of each camera value, or -1 when it is fixed. */
  focalAt: number
  k1At: number
  extraAt: number
  size: number
}

function layoutOf(model: Model, fixFocal: boolean): Layout {
  const focalFree = !fixFocal
  const focalAt = focalFree ? 6 : -1
  const k1At = focalFree ? 7 : 6
  const extraAt = k1At + 1
  return { focalFree, focalAt, k1At, extraAt, size: extraAt + model.extra.length }
}

interface Unpacked {
  pose: CameraPose
  extra: number[]
}

function unpack(x: number[], layout: Layout, lens: LensPrior): Unpacked {
  return {
    pose: {
      position: [x[0]!, x[1]!, x[2]!],
      yaw: x[3]!,
      pitch: x[4]!,
      roll: x[5]!,
      focalPx: layout.focalFree ? x[layout.focalAt]! : lens.focalPx,
      k1: x[layout.k1At]!
    },
    extra: x.slice(layout.extraAt)
  }
}

/** World point (engine frame) of an observation for the given unknowns. */
function worldPoint(site: Site, model: Model, o: Observation, extra: number[]): Vec3 {
  const p: Vec3 = [...o.anchor.position]
  for (const idx of [0, 1, 2] as const) {
    const k = o.shiftIdx[idx]
    if (k === undefined) continue
    const sp = model.shifts.find((s) => s.param === k)!
    p[idx] += sp.sign * extra[k]!
  }
  if (o.anchor.kind === 'ground') {
    p[2] = site.ground.heightAt(p[0], p[1]) + o.anchor.heightAbove
    const g = model.observations[o.base]!.groundFreeIdx
    if (g !== undefined) p[2] += extra[g]!
  }
  if (o.part === 'top') p[2] = worldPoint(site, model, model.observations[o.base]!, extra)[2] + extra[o.topIdx!]!
  return p
}

/**
 * Pixel residuals of every observation, plus the lens-prior terms, for the unknown vector `x`. Each pair is scaled by
 * its weight (`observationWeights`), which is held fixed while the residuals are differentiated and minimised.
 */
function residualsOf(
  site: Site,
  model: Model,
  layout: Layout,
  lens: LensPrior,
  size: ImageSize,
  weights?: readonly number[]
) {
  const sigmaPx = site.settings.pixelSigmaPx
  return (x: number[]): Residuals => {
    const { pose, extra } = unpack(x, layout, lens)
    const pairs: [number, number][] = model.observations.map((o, i) => {
      const proj = project(pose, size, worldPoint(site, model, o, extra))
      if (!proj.pixel) return [1e3, 1e3]
      const w = weights?.[i] ?? 1
      return [w * (proj.pixel[0] - o.pixel[0]), w * (proj.pixel[1] - o.pixel[1])]
    })
    const priors: number[] = []
    if (layout.focalFree) priors.push((sigmaPx * (pose.focalPx - lens.focalPx)) / lens.sigmaFocalPx)
    priors.push((sigmaPx * (pose.k1 - lens.k1)) / lens.sigmaK1)
    return { pairs, priors }
  }
}

/**
 * Weight of each observation, `σpx / σᵢ`. The anchor's position sigma, seen from the camera, adds to the pixel noise:
 * `σᵢ² = σpx² + (f · σanchor / depth)²`. An anchor that is not eligible is used only with every axis released by a
 * shift, so its sigma does not count. The weights come from a given camera and stay fixed for a fit.
 */
function observationWeights(site: Site, model: Model, pose: CameraPose, extra: number[]): number[] {
  const sigmaPx = site.settings.pixelSigmaPx
  return model.observations.map((o) => {
    if (!anchorEligible(site, o.anchor)) return 1
    const depth = toCamera(pose, worldPoint(site, model, o, extra))[1]
    if (!(depth > 0)) return 1
    const projected = (pose.focalPx * o.anchor.sigma) / depth
    return sigmaPx / Math.sqrt(sigmaPx * sigmaPx + projected * projected)
  })
}

interface Fit {
  label: string
  model: Model
  layout: Layout
  x: number[]
  pose: CameraPose
  rmsPx: number
  cost: number
  residuals: CorrespondenceResult[]
  /** Weight of each observation: `σpx / σᵢ`, from the anchor sigma at the fitted camera. */
  weights: number[]
  worldPoints: Vec3[]
  depths: number[]
}

function fitCandidate(
  site: Site,
  size: ImageSize,
  lens: LensPrior,
  prior: { position?: number[]; yawDeg?: number; pitchDeg?: number } | undefined,
  candidate: CandidateInput,
  fixFocal: boolean
): Fit {
  const model = buildModel(site, candidate)
  const layout = layoutOf(model, fixFocal)
  const { settings, ground } = site
  const hMid = (settings.heightRange[0] + settings.heightRange[1]) / 2

  const lower = new Array<number>(layout.size).fill(0)
  const upper = new Array<number>(layout.size).fill(0)
  const anchors = model.observations.map((o) => o.anchor.position)
  const xs = anchors.map((p) => p[0])
  const ys = anchors.map((p) => p[1])
  const reach = 100
  lower[0] = Math.min(...xs) - reach
  upper[0] = Math.max(...xs) + reach
  lower[1] = Math.min(...ys) - reach
  upper[1] = Math.max(...ys) + reach
  // The height has its own clamp in project_, relative to the ground under the camera
  lower[2] = -Infinity
  upper[2] = Infinity
  lower[3] = -4 * Math.PI
  upper[3] = 4 * Math.PI
  lower[4] = (settings.pitchRangeDeg[0] * Math.PI) / 180
  upper[4] = (settings.pitchRangeDeg[1] * Math.PI) / 180
  lower[5] = (settings.rollRangeDeg[0] * Math.PI) / 180
  upper[5] = (settings.rollRangeDeg[1] * Math.PI) / 180
  if (layout.focalFree) {
    lower[layout.focalAt] = 0.4 * lens.focalPx
    upper[layout.focalAt] = 2.5 * lens.focalPx
  }
  lower[layout.k1At] = -0.5
  upper[layout.k1At] = 0.5
  model.extra.forEach((e, i) => {
    lower[layout.extraAt + i] = e.lower
    upper[layout.extraAt + i] = e.upper
  })

  const project_ = (x: number[]): void => {
    for (let i = 0; i < x.length; i++) x[i] = Math.min(upper[i]!, Math.max(lower[i]!, x[i]!))
    // Camera height is measured above the ground surface under the camera
    const g = ground.heightAt(x[0]!, x[1]!)
    x[2] = Math.min(g + settings.heightRange[1], Math.max(g + settings.heightRange[0], x[2]!))
  }

  const residuals = residualsOf(site, model, layout, lens, size)

  const build = (cam: Vec3, yaw: number, pitch: number): number[] => {
    const x = new Array<number>(layout.size).fill(0)
    x[0] = cam[0]
    x[1] = cam[1]
    x[2] = cam[2]
    x[3] = yaw
    x[4] = pitch
    if (layout.focalFree) x[layout.focalAt] = lens.focalPx
    x[layout.k1At] = lens.k1
    model.extra.forEach((e, i) => {
      x[layout.extraAt + i] = e.start
    })
    return x
  }

  // Start values: from the prior when the photo has one, else a coarse grid around the anchors' centre
  const starts: number[][] = []
  const deg = Math.PI / 180
  const pitch0 = (prior?.pitchDeg ?? 0) * deg
  if (prior?.position && prior.yawDeg !== undefined) {
    const p = prior.position
    // A prior without a height starts at the middle of the height range above the ground
    const [px, py, pz]: Vec3 =
      p.length >= 3
        ? toInternal(site.frame, p)
        : (() => {
            const q = toInternal(site.frame, site.frame.up === 'z' ? [p[0]!, p[1]!, 0] : [p[0]!, 0, p[1]!])
            q[2] = ground.heightAt(q[0], q[1]) + hMid
            return q
          })()
    for (const dy of [0, -20, 20, -40, 40, -70, 70]) starts.push(build([px, py, pz], (prior.yawDeg + dy) * deg, pitch0))
  } else {
    const cx = xs.reduce((a, b) => a + b, 0) / xs.length
    const cy = ys.reduce((a, b) => a + b, 0) / ys.length
    const extent = Math.max(2, Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys))
    const scored: { x: number[]; cost: number }[] = []
    for (const radius of [0.5, 1, 2, 3]) {
      for (let a = 0; a < 8; a++) {
        const px = cx + radius * extent * Math.cos((a * Math.PI) / 4)
        const py = cy + radius * extent * Math.sin((a * Math.PI) / 4)
        const pz = ground.heightAt(px, py) + hMid
        // Yaw every 30 degrees, and the bearing of the anchors' centre with offsets (a camera looks at what it shoots)
        const bearing = Math.atan2(-(cx - px), cy - py) // yaw 0 looks along +Y, positive yaw turns left: forward is (-sin, cos)
        const yaws = [
          ...Array.from({ length: 12 }, (_, k) => k * 30 * deg),
          ...[-30, -15, 0, 15, 30].map((o) => bearing + o * deg)
        ]
        for (const yaw of yaws) {
          const x = build([px, py, pz], yaw, 0)
          project_(x)
          scored.push({ x, cost: residualCost(residuals(x), settings.huberPx) })
        }
      }
    }
    scored.sort((p, q) => p.cost - q.cost)
    for (const s of scored.slice(0, COARSE_STARTS)) starts.push(s.x)
  }

  // A short fit from every start, then a full fit from the best few
  const coarse = starts
    .map((s) =>
      levenbergMarquardt({ x0: s, residuals, project: project_, huberPx: settings.huberPx, maxIterations: 40 })
    )
    .sort((p, q) => p.cost - q.cost)
  let best: { x: number[]; cost: number } | undefined
  for (const s of coarse.slice(0, REFINED_STARTS)) {
    const r = levenbergMarquardt({ x0: s.x, residuals, project: project_, huberPx: settings.huberPx })
    if (!best || r.cost < best.cost) best = r
  }
  // The weights need a camera: fit with equal weights first, then twice with the weights of the camera found
  let x = best!.x
  let weights: number[] = model.observations.map(() => 1)
  for (let round = 0; round < 2; round++) {
    const at = unpack(x, layout, lens)
    weights = observationWeights(site, model, at.pose, at.extra)
    best = levenbergMarquardt({
      x0: x,
      residuals: residualsOf(site, model, layout, lens, size, weights),
      project: project_,
      huberPx: settings.huberPx
    })
    x = best.x
  }
  const { pose, extra } = unpack(x, layout, lens)
  weights = observationWeights(site, model, pose, extra)
  const world = model.observations.map((o) => worldPoint(site, model, o, extra))
  const results: CorrespondenceResult[] = model.observations.map((o, i) => {
    const proj = project(pose, size, world[i]!)
    const res: [number, number] = proj.pixel ? [proj.pixel[0] - o.pixel[0], proj.pixel[1] - o.pixel[1]] : [1e3, 1e3]
    return { anchor: o.anchor.id, part: o.part, pixel: o.pixel, residualPx: Math.hypot(res[0], res[1]), residual: res }
  })
  const rms = Math.sqrt(results.reduce((s, r) => s + r.residualPx ** 2, 0) / results.length)
  return {
    label: candidate.label,
    model,
    layout,
    x,
    pose,
    rmsPx: rms,
    cost: best!.cost,
    residuals: results,
    weights,
    worldPoints: world,
    depths: world.map((w) => toCamera(pose, w)[1])
  }
}

function residualCost(r: Residuals, delta: number): number {
  let c = 0
  for (const [a, b] of r.pairs) {
    const e = Math.hypot(a, b)
    c += e <= delta ? 0.5 * e * e : delta * (e - 0.5 * delta)
  }
  return c
}

// ---------------------------------------------------------------------------------------------------------------

/** Standard errors of the unknowns at the fit, or null for each one when the problem is not estimable. */
function standardErrors(
  site: Site,
  fit: Fit,
  lens: LensPrior,
  imageSize: ImageSize
): { se: (number | null)[]; dof: number } {
  const n = fit.layout.size
  const sigmaPx = site.settings.pixelSigmaPx
  const j = jacobian(residualsOf(site, fit.model, fit.layout, lens, imageSize, fit.weights), fit.x)
  const dof = 2 * fit.model.observations.length - n
  // Weighted residuals have the noise σpx when the model is right, so s² has the units of σpx²
  const rss = fit.residuals.reduce((s, r, i) => s + (fit.weights[i]! * r.residualPx) ** 2, 0)
  const s2 = Math.max(dof > 0 ? rss / dof : 0, sigmaPx * sigmaPx)
  const inv = invert(normalMatrix(j, n))
  if (!inv || dof <= 0) return { se: new Array<number | null>(n).fill(null), dof }
  const se = inv.map((row, i) => {
    const v = row[i]! * s2
    return v >= 0 && Number.isFinite(v) ? Math.sqrt(v) : null
  })
  return { se, dof }
}

export function register(site: Site, opts: RegisterOptions): RegisterResult {
  const photo = site.photos[opts.photo]
  if (!photo) throw new RegisterError(`photo "${opts.photo}" is not in photos.json`)
  if (opts.candidates.length === 0) throw new RegisterError('no correspondences given')
  const imageSize: ImageSize = { widthPx: photo.sizePx[0], heightPx: photo.sizePx[1] }
  const lens = selectLensPrior(site.lenses, photo.exif, imageSize.widthPx)
  const fixFocal = opts.fixFocal === true

  const fits = opts.candidates.map((c) => fitCandidate(site, imageSize, lens, photo.prior, c, fixFocal))
  const order = fits.map((_, i) => i).sort((a, b) => fits[a]!.rmsPx - fits[b]!.rmsPx)
  const best = fits[order[0]!]!
  const second = order.length > 1 ? fits[order[1]!]! : undefined

  const { se, dof } = standardErrors(site, best, lens, imageSize)
  const sg = site.settings.gates
  const lenOut = (m: number): number => lengthFromInternal(site.frame, m)
  const gates: GateResult[] = []
  const gate = (name: string, pass: boolean, message: string): void => void gates.push({ name, pass, message })

  const nObs = best.residuals.length
  gate('rms', best.rmsPx <= sg.rmsPx, `RMS ${best.rmsPx.toFixed(1)} px, limit ${sg.rmsPx} px`)
  gate('count', nObs >= sg.minCorrespondences, `${nObs} correspondences, at least ${sg.minCorrespondences} needed`)
  gate('dof', dof >= sg.minDof, `${dof} degrees of freedom, at least ${sg.minDof} needed`)

  const med = median(best.residuals.map((r) => r.residualPx))
  const limit = sg.residualFactor * Math.max(med, 1)
  const outliers = best.residuals.filter((r) => r.residualPx > limit)
  gate(
    'outlier',
    outliers.length === 0,
    outliers.length === 0
      ? `no residual above ${sg.residualFactor} times the median (${med.toFixed(1)} px)`
      : `residual above ${sg.residualFactor} times the median (${med.toFixed(1)} px): ` +
          outliers.map((r) => `${r.anchor}${r.part === 'top' ? ' (top)' : ''} ${r.residualPx.toFixed(1)} px`).join(', ')
  )

  const seZ = se[2]
  const seXY = [se[0], se[1], se[2]]
  const seHeightOk = seZ !== null && seZ !== undefined && seZ <= sg.seHeight
  const sePosOk = seXY.every((v) => v !== null && v !== undefined && v <= sg.sePosition)
  const fmt = (v: number | null | undefined): string =>
    v === null || v === undefined ? 'not estimable' : `${lenOut(v).toPrecision(3)}`
  const unit = site.frame.units
  gate(
    'standard-error-height',
    seHeightOk,
    `standard error of camera height ${fmt(seZ)} ${unit}, limit ${lenOut(sg.seHeight)} ${unit}`
  )
  gate(
    'standard-error-position',
    sePosOk,
    `standard error of camera position ${seXY.map(fmt).join(', ')} ${unit}, limit ${lenOut(sg.sePosition)} ${unit}`
  )

  const depths = best.depths
  const nearest = Math.min(...depths)
  const farthest = Math.max(...depths)
  const ratio = nearest > 0 ? farthest / nearest : Infinity
  gate(
    'depth-spread',
    nearest > 0 && ratio >= sg.depthSpread,
    nearest > 0
      ? `farthest anchor is ${ratio.toFixed(2)} times as far as the nearest, at least ${sg.depthSpread} needed` +
          (ratio >= sg.depthSpread ? '' : ': add points nearer or further than the current ones')
      : 'an anchor is behind the camera'
  )

  if (second) {
    const margin = second.rmsPx / Math.max(best.rmsPx, 1e-9)
    gate(
      'runner-up',
      margin >= sg.runnerUpRatio,
      `runner-up "${second.label}" has RMS ${second.rmsPx.toFixed(1)} px against ${best.rmsPx.toFixed(1)} px ` +
        `for "${best.label}" (ratio ${margin.toFixed(2)}, at least ${sg.runnerUpRatio} needed)`
    )
  }

  const pose = best.pose
  const cameraSite: CameraRecord = {
    position: fromInternal(site.frame, pose.position),
    yawDeg: (pose.yaw * 180) / Math.PI,
    pitchDeg: (pose.pitch * 180) / Math.PI,
    rollDeg: (pose.roll * 180) / Math.PI,
    focalPx: pose.focalPx,
    k1: pose.k1
  }
  const groundHere = site.ground.heightAt(pose.position[0], pose.position[1])
  const L = best.layout
  const seAt = (i: number): number | null => (i < 0 ? 0 : (se[i] ?? null))
  const toSiteLen = (v: number | null): number | null => (v === null ? null : lenOut(v))
  const extra = best.x.slice(L.extraAt)
  const free: FreeValue[] = best.model.extra.map((e, i) => {
    const seV = se[L.extraAt + i] ?? null
    if (e.kind === 'shift') {
      const sp = best.model.shifts.find((s) => s.param === i)!
      return {
        name: e.name,
        kind: 'shift',
        axis: sp.axis,
        value: lenOut(sp.sign * extra[i]!),
        standardError: toSiteLen(seV)
      }
    }
    return { name: e.name, kind: e.kind, value: lenOut(extra[i]!), standardError: toSiteLen(seV) }
  })
  // A free ground height is reported as the height itself
  for (const f of free) {
    if (f.kind !== 'ground') continue
    const o = best.model.observations.find(
      (ob) => ob.groundFreeIdx !== undefined && best.model.extra[ob.groundFreeIdx]!.name === f.name
    )!
    f.value = lenOut(best.worldPoints[best.model.observations.indexOf(o)]![2])
  }

  const failed = gates.filter((g) => !g.pass)
  const registration: RegistrationDetail = {
    rmsPx: best.rmsPx,
    solver: SOLVER_VERSION,
    date: (opts.now ?? new Date()).toISOString(),
    label: best.label,
    correspondences: best.residuals,
    standardError: {
      position: [toSiteLen(seAt(0)), toSiteLen(seAt(1)), toSiteLen(seAt(2))],
      height: toSiteLen(seAt(2)),
      yawDeg: seAt(3) === null ? null : (seAt(3)! * 180) / Math.PI,
      pitchDeg: seAt(4) === null ? null : (seAt(4)! * 180) / Math.PI,
      rollDeg: seAt(5) === null ? null : (seAt(5)! * 180) / Math.PI,
      focalPx: L.focalFree ? seAt(L.focalAt) : 0,
      k1: seAt(L.k1At)
    },
    depthSpread: { nearest: lenOut(nearest), farthest: lenOut(farthest), ratio },
    dof,
    heightAboveGround: lenOut(pose.position[2] - groundHere),
    runnerUp: second ? { label: second.label, rmsPx: second.rmsPx } : null,
    free,
    lensPrior: {
      origin: lens.origin,
      focalPx: lens.focalPx,
      sigmaFocalPx: lens.sigmaFocalPx,
      k1: lens.k1,
      sigmaK1: lens.sigmaK1
    },
    gates,
    warnings: [
      ...(fixFocal ? ['the focal length was held at the lens prior, not fitted'] : []),
      ...(lens.origin === 'default'
        ? ['the photo has no EXIF focal length: the lens prior is a 60° field of view']
        : [])
    ]
  }
  const ok = failed.length === 0
  return {
    ok,
    photo: opts.photo,
    ...(ok ? { camera: cameraSite } : {}),
    registration,
    reasons: failed.map((g) => `${g.name}: ${g.message}`)
  }
}

/** The reprojection file: every anchor of the site projected through the camera, with the residual of each used one. */
export function reprojection(site: Site, photoId: string, result: RegisterResult): unknown {
  if (!result.camera) throw new RegisterError('no camera: the registration was refused')
  const photo = site.photos[photoId]!
  const size: ImageSize = { widthPx: photo.sizePx[0], heightPx: photo.sizePx[1] }
  const cam = result.camera
  const deg = Math.PI / 180
  const pose: CameraPose = {
    position: toInternal(site.frame, cam.position),
    yaw: cam.yawDeg * deg,
    pitch: cam.pitchDeg * deg,
    roll: cam.rollDeg * deg,
    focalPx: cam.focalPx,
    k1: cam.k1
  }
  const used = new Map<string, CorrespondenceResult[]>()
  for (const c of result.registration.correspondences) used.set(c.anchor, [...(used.get(c.anchor) ?? []), c])
  const anchors = site.anchors.flatMap((a) => {
    const pr = project(pose, size, a.position)
    if (!pr.pixel) return []
    const u = used.get(a.id)
    if (!u && !inImage(size, pr.pixel)) return []
    return [
      {
        id: a.id,
        pixel: pr.pixel,
        depth: lengthFromInternal(site.frame, pr.depth),
        used: u ? u.map((c) => ({ part: c.part, picked: c.pixel, residual: c.residual, residualPx: c.residualPx })) : []
      }
    ]
  })
  return { photo: photoId, camera: cam, rmsPx: result.registration.rmsPx, anchors }
}
