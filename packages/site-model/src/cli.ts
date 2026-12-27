#!/usr/bin/env node
// `site-model register --site <folder> --photo <id> --correspondences <file> [--fix-focal] [--save]`
// `site-model observe add --site <folder> --file <observation.json>`   append one observation, print its state
// `site-model observe list --site <folder> [--conflicts]`
// `site-model render --site <folder> --photo <id> [--size <w>x<h>] --out <folder>`   guide images of a registered photo
//
// Prints the result as JSON. Exit code 0: registered. 2: refused by a gate (the residuals and the reasons are in the
// output, and there is no camera). 1: bad input. Writes into the site folder only with `--save` and only for a
// registered photo: `photos.json` (camera and registration) and `registrations/<photo>.json` (the reprojection).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { appendObservation, ledgerState, listConflicts, type ObservationInput } from './ledger.js'
import { parseCorrespondences, register, RegisterError, reprojection } from './register.js'
import { renderSite } from './render.js'
import { loadSite, SiteError } from './site.js'

interface Args {
  command?: string
  /** The word after `observe`. */
  sub?: string
  flags: Map<string, string | true>
}

function parseArgs(argv: string[]): Args {
  const [command, ...tail] = argv
  const sub = command === 'observe' ? tail[0] : undefined
  const rest = command === 'observe' ? tail.slice(1) : tail
  const flags = new Map<string, string | true>()
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    if (!a.startsWith('--')) throw new RegisterError(`unexpected argument "${a}"`)
    const name = a.slice(2)
    const next = rest[i + 1]
    if (name === 'save' || name === 'fix-focal' || name === 'conflicts') flags.set(name, true)
    else if (next === undefined || next.startsWith('--')) throw new RegisterError(`--${name} needs a value`)
    else {
      flags.set(name, next)
      i++
    }
  }
  return { command, sub, flags }
}

const USAGE = [
  'usage: site-model register --site <folder> --photo <id> --correspondences <file> [--fix-focal] [--save]',
  '       site-model observe add --site <folder> --file <observation.json>',
  '       site-model observe list --site <folder> [--conflicts]',
  '       site-model render --site <folder> --photo <id> [--size <w>x<h>] --out <folder>'
].join('\n')

/** `observe add` and `observe list`. Exit 0 for every state: the printed `state` says what happened. */
function observe(sub: string | undefined, flags: Map<string, string | true>, out: (s: string) => void): number {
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
  throw new RegisterError(USAGE)
}

export function run(argv: string[], out: (s: string) => void): number {
  const { command, sub, flags } = parseArgs(argv)
  if (command === 'observe') return observe(sub, flags, out)
  const need = (name: string): string => {
    const v = flags.get(name)
    if (typeof v !== 'string') throw new RegisterError(`--${name} is required. ${USAGE}`)
    return v
  }
  if (command === 'render') {
    const size = flags.get('size')
    const summary = renderSite(
      loadSite(resolve(need('site'))),
      need('photo'),
      typeof size === 'string' ? size : undefined,
      resolve(need('out'))
    )
    out(JSON.stringify(summary, null, 2))
    return 0
  }
  if (command !== 'register') throw new RegisterError(USAGE)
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
