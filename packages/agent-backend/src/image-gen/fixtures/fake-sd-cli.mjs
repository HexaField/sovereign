// A stand-in for stable-diffusion.cpp's sd-cli, for tests and the wind tunnel: no GPU.
// Run it as `node fake-sd-cli.mjs <sd-cli flags>` (config imageGen.wrapper = [node], binary = this file).
//
// It writes a PNG to -o after a short delay. The prompt picks the behaviour:
//   [fail]     print an error on stderr and exit 3
//   [nowrite]  exit 0 without writing the file
//   [slow]     run for a minute (a timeout test kills it)
//   [wait=ms]  run for ms milliseconds (default 150)
// Each run appends its start and end to the file in env FAKE_SD_LOG (one JSON line each),
// with the flags it got and LD_LIBRARY_PATH.

import fs from 'node:fs'

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const out = flag('-o')
const prompt = flag('-p') ?? ''
const log = (event) => {
  if (!process.env.FAKE_SD_LOG) return
  fs.appendFileSync(
    process.env.FAKE_SD_LOG,
    JSON.stringify({ event, at: Date.now(), out, args, ld: process.env.LD_LIBRARY_PATH ?? null }) + '\n'
  )
}

// A 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

log('start')
const wait = prompt.includes('[slow]') ? 60_000 : Number(/\[wait=(\d+)\]/.exec(prompt)?.[1] ?? 150)
setTimeout(() => {
  if (prompt.includes('[fail]')) {
    process.stderr.write('[ERROR] fake sd-cli: out of memory\n')
    log('end')
    process.exit(3)
  }
  if (!prompt.includes('[nowrite]')) fs.writeFileSync(out, PNG)
  log('end')
  process.exit(0)
}, wait)
