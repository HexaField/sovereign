#!/usr/bin/env node
// `site-model register --site <folder> --photo <id> --correspondences <file> [--fix-focal] [--save]`
//
// Prints the result as JSON. Exit code 0: registered. 2: refused by a gate (the residuals and the reasons are in the
// output, and there is no camera). 1: bad input. Writes into the site folder only with `--save` and only for a
// registered photo: `photos.json` (camera and registration) and `registrations/<photo>.json` (the reprojection).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseCorrespondences, register, RegisterError, reprojection } from './register.js'
import { loadSite, SiteError } from './site.js'

interface Args {
  command?: string
  flags: Map<string, string | true>
}

function parseArgs(argv: string[]): Args {
  const [command, ...rest] = argv
  const flags = new Map<string, string | true>()
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    if (!a.startsWith('--')) throw new RegisterError(`unexpected argument "${a}"`)
    const name = a.slice(2)
    const next = rest[i + 1]
    if (name === 'save' || name === 'fix-focal') flags.set(name, true)
    else if (next === undefined || next.startsWith('--')) throw new RegisterError(`--${name} needs a value`)
    else {
      flags.set(name, next)
      i++
    }
  }
  return { command, flags }
}

const USAGE = 'usage: site-model register --site <folder> --photo <id> --correspondences <file> [--fix-focal] [--save]'

export function run(argv: string[], out: (s: string) => void): number {
  const { command, flags } = parseArgs(argv)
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
