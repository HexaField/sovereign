// The site loader. A site is a folder (see AGENTS.md of this package). The loader reads `site.json`,
// `anchors.json`, `ground.json`, `lenses.json` and `photos.json`, checks them, and converts positions and lengths
// to the engine frame (metres, Z up). A missing optional file is an empty list. Nothing here knows a site.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SiteError } from './errors.js'
import { parseLedger, type Observation } from './ledger.js'
import { fromInternal, lengthToInternal, toInternal, unitScale, type Frame, type Units, type UpAxis } from './frame.js'
import { createGround, type Ground } from './ground.js'
import type { Vec3 } from './linalg.js'
import type { LensProfile, PhotoExif } from './lens.js'

export { SiteError }

export type AnchorKind = 'point' | 'vertical' | 'ground'

export interface GateValues {
  rmsPx: number
  minCorrespondences: number
  minDof: number
  /** A residual above this many times the median fails. */
  residualFactor: number
  /** Standard error of the camera height, in the site's length unit. */
  seHeight: number
  /** Standard error of the camera position, in the site's length unit. */
  sePosition: number
  /** The farthest anchor must be this many times as far as the nearest. */
  depthSpread: number
  /** The best candidate must beat the runner-up by this factor in RMS. */
  runnerUpRatio: number
}

export interface Manifest {
  name: string
  version: number
  units: Units
  up: UpAxis
  sigmaDefaults?: Record<string, number>
  /** Source tags, highest rank first, each with one sentence of meaning. */
  sources: { tag: string; meaning: string }[]
  anchorSources: string[]
  /**
   * The source tags that are read off a photo. Agreeing observations of these combine by inverse variance. The engine
   * knows a tag only as text, so the manifest says which ones these are. Empty when absent: nothing combines.
   */
  photoSources?: string[]
  /** Flat guide colours by material name or object kind, `#rrggbb`. Used by the renderer for primitives. */
  materials?: Record<string, string>
  anchorMaxSigma?: number
  newItemMaxSigma?: number
  groundZ?: number
  camera?: { heightRange?: [number, number]; pitchRange?: [number, number]; rollRange?: [number, number] }
  gates?: Partial<GateValues> & { pixelSigmaPx?: number; huberPx?: number }
}

/** An anchor in the engine frame. */
export interface Anchor {
  id: string
  position: Vec3
  source: string
  /** Metres. */
  sigma: number
  kind: AnchorKind
  object?: string
  /** `ground` anchors: height above the ground surface, metres. */
  heightAbove: number
}

export interface PhotoRecord {
  image?: string
  sizePx: [number, number]
  exif?: PhotoExif
  prior?: { position?: number[]; yawDeg?: number; pitchDeg?: number }
  camera?: unknown
  registration?: unknown
  [key: string]: unknown
}

/** Engine defaults, in metres and degrees. A manifest overrides them. */
export interface Settings {
  anchorMaxSigma: number
  groundZ: number
  heightRange: [number, number]
  pitchRangeDeg: [number, number]
  rollRangeDeg: [number, number]
  pixelSigmaPx: number
  huberPx: number
  gates: GateValues
}

export const DEFAULT_GATES_METRES: GateValues = {
  rmsPx: 20,
  minCorrespondences: 8,
  minDof: 10,
  residualFactor: 3,
  seHeight: 0.05,
  sePosition: 0.1,
  depthSpread: 1.5,
  runnerUpRatio: 1.3
}

export interface Site {
  dir: string
  manifest: Manifest
  frame: Frame
  anchors: Anchor[]
  anchorById: Map<string, Anchor>
  ground: Ground
  lenses: LensProfile[]
  photos: Record<string, PhotoRecord>
  /** `ledger.json`, in file order, in the site's units. */
  ledger: Observation[]
  settings: Settings
}

function readJson(dir: string, name: string, required: boolean): unknown {
  const path = join(dir, name)
  if (!existsSync(path)) {
    if (required) throw new SiteError(`${name}: file is missing in ${dir}`)
    return undefined
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    throw new SiteError(`${name}: not valid JSON (${(e as Error).message})`)
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function numberPair(file: string, what: string, v: unknown): [number, number] {
  if (!Array.isArray(v) || v.length !== 2 || !v.every(isNum) || v[0]! > v[1]!) {
    throw new SiteError(`${file}: ${what} must be [min, max]`)
  }
  return [v[0]!, v[1]!]
}

function parseManifest(raw: unknown): Manifest {
  if (!isObject(raw)) throw new SiteError('site.json: must be an object')
  if (raw.units !== 'mm' && raw.units !== 'm') throw new SiteError('site.json: units must be "mm" or "m"')
  if (raw.up !== 'y' && raw.up !== 'z') throw new SiteError('site.json: up must be "y" or "z"')
  if (!isNum(raw.version)) throw new SiteError('site.json: version must be a number')
  if (!Array.isArray(raw.sources) || raw.sources.length === 0) {
    throw new SiteError('site.json: sources must be a list of {tag, meaning}, highest rank first')
  }
  const tags = new Set<string>()
  for (const s of raw.sources) {
    if (!isObject(s) || typeof s.tag !== 'string' || typeof s.meaning !== 'string') {
      throw new SiteError('site.json: every source needs a tag and a meaning')
    }
    if (tags.has(s.tag)) throw new SiteError(`site.json: source tag "${s.tag}" appears twice`)
    tags.add(s.tag)
  }
  if (!Array.isArray(raw.anchorSources) || !raw.anchorSources.every((t) => typeof t === 'string')) {
    throw new SiteError('site.json: anchorSources must be a list of source tags')
  }
  for (const t of raw.anchorSources as string[]) {
    if (!tags.has(t)) throw new SiteError(`site.json: anchorSources names "${t}", which is not in sources`)
  }
  if (raw.photoSources !== undefined) {
    if (!Array.isArray(raw.photoSources) || !raw.photoSources.every((t) => typeof t === 'string')) {
      throw new SiteError('site.json: photoSources must be a list of source tags')
    }
    for (const t of raw.photoSources as string[]) {
      if (!tags.has(t)) throw new SiteError(`site.json: photoSources names "${t}", which is not in sources`)
    }
  }
  if (raw.materials !== undefined) {
    if (!isObject(raw.materials)) throw new SiteError('site.json: materials must be an object of name → #rrggbb')
    for (const [name, hex] of Object.entries(raw.materials)) {
      if (typeof hex !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(hex)) {
        throw new SiteError(`site.json: materials "${name}" must be a colour like #rrggbb`)
      }
    }
  }
  return raw as unknown as Manifest
}

function parseAnchors(raw: unknown, manifest: Manifest, frame: Frame): Anchor[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new SiteError('anchors.json: must be a list')
  const tags = new Set(manifest.sources.map((s) => s.tag))
  const ids = new Set<string>()
  return raw.map((a, i) => {
    if (!isObject(a) || typeof a.id !== 'string' || a.id === '')
      throw new SiteError(`anchors.json[${i}]: id is missing`)
    if (ids.has(a.id)) throw new SiteError(`anchors.json: id "${a.id}" is not unique`)
    ids.add(a.id)
    const pos = a.position
    if (!Array.isArray(pos) || pos.length !== 3 || !pos.every(isNum)) {
      throw new SiteError(`anchors.json: "${a.id}" needs position [x, y, z]`)
    }
    if (typeof a.source !== 'string' || !tags.has(a.source)) {
      throw new SiteError(`anchors.json: "${a.id}" has source "${String(a.source)}", which is not in site.json sources`)
    }
    if (!isNum(a.sigma) || a.sigma <= 0) throw new SiteError(`anchors.json: "${a.id}" needs a sigma above 0`)
    const kind = (a.kind ?? 'point') as AnchorKind
    if (kind !== 'point' && kind !== 'vertical' && kind !== 'ground') {
      throw new SiteError(`anchors.json: "${a.id}" has kind "${String(a.kind)}"`)
    }
    return {
      id: a.id,
      position: toInternal(frame, pos),
      source: a.source,
      sigma: lengthToInternal(frame, a.sigma),
      kind,
      object: typeof a.object === 'string' ? a.object : undefined,
      heightAbove: isNum(a.heightAbove) ? lengthToInternal(frame, a.heightAbove) : 0
    }
  })
}

function parseLenses(raw: unknown): LensProfile[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new SiteError('lenses.json: must be a list')
  return raw.map((l, i) => {
    if (!isObject(l)) throw new SiteError(`lenses.json[${i}]: must be an object`)
    for (const key of ['focalEquiv', 'focalPx', 'widthPx', 'k1', 'sigmaFocalFraction', 'sigmaK1']) {
      if (!isNum(l[key])) throw new SiteError(`lenses.json[${i}]: ${key} must be a number`)
    }
    if (typeof l.make !== 'string' || typeof l.model !== 'string') {
      throw new SiteError(`lenses.json[${i}]: make and model must be text`)
    }
    return l as unknown as LensProfile
  })
}

function parsePhotos(raw: unknown): Record<string, PhotoRecord> {
  if (raw === undefined) return {}
  if (!isObject(raw)) throw new SiteError('photos.json: must be an object keyed by photo id')
  for (const [id, p] of Object.entries(raw)) {
    if (!isObject(p)) throw new SiteError(`photos.json: "${id}" must be an object`)
    const s = p.sizePx
    if (!Array.isArray(s) || s.length !== 2 || !s.every((n) => isNum(n) && n > 0)) {
      throw new SiteError(`photos.json: "${id}" needs sizePx [width, height]`)
    }
  }
  return raw as Record<string, PhotoRecord>
}

function parseGround(raw: unknown, frame: Frame, groundZ: number): Ground {
  if (raw === undefined) return createGround([], groundZ)
  if (!Array.isArray(raw)) throw new SiteError('ground.json: must be a list of spot heights')
  const spots = raw.map((s, i) => {
    if (!isObject(s) || !isNum(s.x) || !isNum(s.y) || !isNum(s.z)) {
      throw new SiteError(`ground.json[${i}]: needs numbers x, y, z`)
    }
    const [x, y, z] = toInternal(frame, [s.x, s.y, s.z])
    // The spot's height is on the site's up axis: for a Y-up site, internal Z is the site's y
    return { x, y, z }
  })
  return createGround(spots, groundZ)
}

export function loadSite(dir: string): Site {
  const manifest = parseManifest(readJson(dir, 'site.json', true))
  const frame: Frame = { units: manifest.units, up: manifest.up }
  const anchors = parseAnchors(readJson(dir, 'anchors.json', false), manifest, frame)
  const lenses = parseLenses(readJson(dir, 'lenses.json', false))
  const photos = parsePhotos(readJson(dir, 'photos.json', false))
  const ledger = parseLedger(
    readJson(dir, 'ledger.json', false),
    manifest.sources.map((s) => s.tag)
  )
  // The manifest's groundZ is a height on the site's up axis, in site units
  const groundZ = lengthToInternal(frame, manifest.groundZ ?? 0)
  const ground = parseGround(readJson(dir, 'ground.json', false), frame, groundZ)

  const s = unitScale(manifest.units)
  const g = manifest.gates ?? {}
  const gates: GateValues = {
    rmsPx: g.rmsPx ?? DEFAULT_GATES_METRES.rmsPx,
    minCorrespondences: g.minCorrespondences ?? DEFAULT_GATES_METRES.minCorrespondences,
    minDof: g.minDof ?? DEFAULT_GATES_METRES.minDof,
    residualFactor: g.residualFactor ?? DEFAULT_GATES_METRES.residualFactor,
    seHeight: g.seHeight !== undefined ? g.seHeight * s : DEFAULT_GATES_METRES.seHeight,
    sePosition: g.sePosition !== undefined ? g.sePosition * s : DEFAULT_GATES_METRES.sePosition,
    depthSpread: g.depthSpread ?? DEFAULT_GATES_METRES.depthSpread,
    runnerUpRatio: g.runnerUpRatio ?? DEFAULT_GATES_METRES.runnerUpRatio
  }
  const cam = manifest.camera ?? {}
  const settings: Settings = {
    anchorMaxSigma: manifest.anchorMaxSigma !== undefined ? manifest.anchorMaxSigma * s : 0.05,
    groundZ,
    heightRange: cam.heightRange
      ? (numberPair('site.json', 'camera.heightRange', cam.heightRange).map((v) => v * s) as [number, number])
      : [0.3, 3],
    pitchRangeDeg: cam.pitchRange ? numberPair('site.json', 'camera.pitchRange', cam.pitchRange) : [-35, 35],
    rollRangeDeg: cam.rollRange ? numberPair('site.json', 'camera.rollRange', cam.rollRange) : [-10, 10],
    pixelSigmaPx: g.pixelSigmaPx ?? 3,
    huberPx: g.huberPx ?? 10,
    gates
  }
  return {
    dir,
    manifest,
    frame,
    anchors,
    anchorById: new Map(anchors.map((a) => [a.id, a])),
    ground,
    lenses,
    photos,
    ledger,
    settings
  }
}

/** May this anchor fix a registration? Its source is in `anchorSources` and its sigma is small enough. */
export function anchorEligible(site: Site, anchor: Anchor): boolean {
  return site.manifest.anchorSources.includes(anchor.source) && anchor.sigma <= site.settings.anchorMaxSigma + 1e-12
}

/** An engine-frame position back in the site's frame and units. */
export function positionToSite(site: Site, p: readonly number[]): Vec3 {
  return fromInternal(site.frame, p)
}
