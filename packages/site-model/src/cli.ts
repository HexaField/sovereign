#!/usr/bin/env node
// `site-model register --site <folder> --photo <id> --correspondences <file> [--fix-focal] [--save]`
// `site-model observe add --site <folder> --file <observation.json>`   append one observation, print its state
// `site-model observe list --site <folder> [--conflicts]`
// `site-model observe point --site <folder> --item <id> --field <f> --pixel <photo>:<x>,<y> [--pixel ...]
//     [--surface ground|z=<v>] [--source <tag>] [--by <name>] [--add]`   position and sigma of picked pixels
//
// Prints the result as JSON. Exit code 0: registered. 2: refused by a gate (the residuals and the reasons are in the
// output, and there is no camera). 1: bad input. Writes into the site folder only with `--save` and only for a
// registered photo: `photos.json` (camera and registration) and `registrations/<photo>.json` (the reprojection).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { appendObservation, ledgerState, listConflicts, type ObservationInput } from './ledger.js'
import { parseCorrespondences, register, RegisterError, reprojection } from './register.js'
import { loadSite, SiteError, type Site } from './site.js'
import { observePoint, TriangulationRefusal, type PixelPick, type SurfaceSpec } from './triangulate.js'

interface Args {
  command?: string
  /** The word after `observe`. */
  sub?: string
  flags: Map<string, string | true>
  /** Every `--pixel` value, in order. */
  pixels: string[]
}

function parseArgs(argv: string[]): Args {
  const [command, ...tail] = argv
  const sub = command === 'observe' ? tail[0] : undefined
  const rest = command === 'observe' ? tail.slice(1) : tail
  const flags = new Map<string, string | true>()
  const pixels: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    if (!a.startsWith('--')) throw new RegisterError(`unexpected argument "${a}"`)
    const name = a.slice(2)
    const next = rest[i + 1]
    if (name === 'save' || name === 'fix-focal' || name === 'conflicts' || name === 'add') flags.set(name, true)
    else if (next === undefined || next.startsWith('--')) throw new RegisterError(`--${name} needs a value`)
    else {
      if (name === 'pixel') pixels.push(next)
      else flags.set(name, next)
      i++
    }
  }
  return { command, sub, flags, pixels }
}

const USAGE = [
  'usage: site-model register --site <folder> --photo <id> --correspondences <file> [--fix-focal] [--save]',
  '       site-model observe add --site <folder> --file <observation.json>',
  '       site-model observe list --site <folder> [--conflicts]',
  '       site-model observe point --site <folder> --item <id> --field <f> --pixel <photo>:<x>,<y> [--pixel ...] [--surface ground|z=<v>] [--source <tag>] [--by <name>] [--add]'
].join('\n')

/** `observe add` and `observe list`. Exit 0 for every state: the printed `state` says what happened. */
function observe(
  sub: string | undefined,
  flags: Map<string, string | true>,
  pixels: string[],
  out: (s: string) => void
): number {
  const need = (name: string): string => {
    const v = flags.get(name)
    if (typeof v !== 'string') throw new RegisterError(`--${name} is required. ${USAGE}`)
    return v
  }
  const site = loadSite(resolve(need('site')))
  if (sub === 'add') {
    const input = JSON.parse(readFileSync(resolve(need('file')), 'utf8')) as ObservationInput
    const r = appendObservation(site, input)
    out(JSON.stringify({ state: r.outcome, record: r.record, accepted: r.accepted ?? null }, null, 2))
    return 0
  }
  if (sub === 'list') {
    if (flags.get('conflicts') === true) {
      out(JSON.stringify({ conflicts: listConflicts(site) }, null, 2))
      return 0
    }
    const accepted = ledgerState(site)
      .acceptedValues()
      .map((a) => ({ item: a.item, field: a.field, ...a.accepted }))
    out(JSON.stringify({ observations: site.ledger, accepted, conflicts: listConflicts(site) }, null, 2))
    return 0
  }
  if (sub === 'point') return observeAtPixels(site, need, flags, pixels, out)
  throw new RegisterError(USAGE)
}

/** `photo:x,y`. The photo id may hold colons: the pixel is after the last one. */
function parsePixel(text: string): PixelPick {
  const at = text.lastIndexOf(':')
  const xy = at < 0 ? [] : text.slice(at + 1).split(',')
  const pixel = xy.map((v) => (v.trim() === '' ? NaN : Number(v)))
  if (at <= 0 || pixel.length !== 2 || !pixel.every(Number.isFinite)) {
    throw new RegisterError(`--pixel "${text}" must be <photo>:<x>,<y>`)
  }
  return { photo: text.slice(0, at), pixel }
}

function parseSurface(text: string, site: Site): SurfaceSpec {
  if (text === 'ground') return { kind: 'ground' }
  const m = /^z=(-?\d+(?:\.\d+)?)$/.exec(text)
  if (!m) throw new RegisterError(`--surface "${text}" must be ground or z=<height in ${site.manifest.units}>`)
  return { kind: 'plane', height: Number(m[1]) }
}

/**
 * `observe point`. Exit 0 with the position and sigma. Exit 2 when the triangulation refuses (reason and message in the
 * output, nothing written). `--add` appends the observation through the ledger (method `ray` or `ray-surface`).
 */
function observeAtPixels(
  site: Site,
  need: (name: string) => string,
  flags: Map<string, string | true>,
  pixels: string[],
  out: (s: string) => void
): number {
  if (pixels.length === 0) throw new RegisterError(`--pixel is required. ${USAGE}`)
  const picks = pixels.map(parsePixel)
  const surfaceFlag = flags.get('surface')
  const surface = typeof surfaceFlag === 'string' ? parseSurface(surfaceFlag, site) : undefined
  const add = flags.get('add') === true
  const item = add ? need('item') : undefined
  const field = add ? need('field') : undefined
  const sourceFlag = flags.get('source')
  const source = typeof sourceFlag === 'string' ? sourceFlag : site.manifest.photoSources?.[0]
  if (add && source === undefined) {
    throw new RegisterError('--source is required: site.json has no photoSources to take a tag from')
  }
  let result
  try {
    result = observePoint(site, { pixels: picks, surface })
  } catch (e) {
    if (!(e instanceof TriangulationRefusal)) throw e
    out(JSON.stringify({ ok: false, reason: e.reason, message: e.message }, null, 2))
    return 2
  }
  if (!add) {
    out(JSON.stringify({ ok: true, ...result }, null, 2))
    return 0
  }
  const by = flags.get('by')
  const r = appendObservation(site, {
    item: item!,
    field: field!,
    value: result.position,
    source: source!,
    sigma: result.sigma,
    photo: picks[0]!.photo,
    by: typeof by === 'string' ? by : 'site-model',
    method: result.method
  })
  out(
    JSON.stringify(
      { ok: true, ...result, ledger: { state: r.outcome, record: r.record, accepted: r.accepted ?? null } },
      null,
      2
    )
  )
  return 0
}

export function run(argv: string[], out: (s: string) => void): number {
  const { command, sub, flags, pixels } = parseArgs(argv)
  if (command === 'observe') return observe(sub, flags, pixels, out)
  if (command !== 'register') throw new RegisterError(USAGE)
  const need = (name: string): string => {
    const v = flags.get(name)
    if (typeof v !== 'string') throw new RegisterError(`--${name} is required. ${USAGE}`)
    return v
  }
  const dir = resolve(need('site'))
  const photo = need('photo')
  const site = loadSite(dir)
  const candidates = parseCorrespondences(JSON.parse(readFileSync(resolve(need('correspondences')), 'utf8')))
  const result = register(site, { photo, candidates, fixFocal: flags.get('fix-focal') === true })

  if (flags.get('save') === true && result.ok) {
    const photosPath = join(dir, 'photos.json')
    const photos = JSON.parse(readFileSync(photosPath, 'utf8')) as Record<string, Record<string, unknown>>
    photos[photo]!.camera = result.camera
    photos[photo]!.registration = result.registration
    writeFileSync(photosPath, JSON.stringify(photos, null, 2) + '\n')
    mkdirSync(join(dir, 'registrations'), { recursive: true })
    writeFileSync(
      join(dir, 'registrations', `${photo}.json`),
      JSON.stringify(reprojection(site, photo, result), null, 2) + '\n'
    )
  }
  out(JSON.stringify(result, null, 2))
  return result.ok ? 0 : 2
}

function main(): void {
  try {
    process.exitCode = run(process.argv.slice(2), (s) => console.log(s))
  } catch (e) {
    if (e instanceof RegisterError || e instanceof SiteError || e instanceof SyntaxError) {
      console.error(`error: ${e.message}`)
      process.exitCode = 1
      return
    }
    throw e
  }
}

// Run only when started as a program, not when a test imports `run`
if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) main()
