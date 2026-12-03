/**
 * Measurement run of the call media path (not part of the product): forks one participant process per world user,
 * waits until all joined, starts them on a common epoch-aligned start, then
 * collects their reports, writes raw JSON and prints the summary table.
 *
 *   tsx src/run-spike.ts [--world file] [--seconds 120] [--out dir] [--hints a|none|all] [--tile pattern|html] [--room name] [--tile-port 5831]
 *
 * `--tile html` makes the first participant send the HTML tile (tile-renderer.ts) instead of the test pattern and,
 * every 5 s, edits it over its HTTP API (a card slides in, then out), so the receivers' numbers include live edits.
 */

import { fork } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { ParticipantConfig, ToChild } from './participant.ts'
import type { RemoteVideoResult } from './analyzer-worker.ts'

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : fallback
}
const worldFile = arg('world', '/tmp/call-presence-spike/world.json')
const seconds = Number(arg('seconds', '120'))
const outDir = arg('out', '/tmp/call-presence-spike')
const hintsMode = arg('hints', 'first') // first: only the first participant sets hints; none; all
const tileMode = arg('tile', 'pattern')
const tilePort = Number(arg('tile-port', '5831'))
const room = arg('room', 'call-presence-spike')
const vendored = fileURLToPath(new URL('../../../vendor/coasys/ad4m/core', import.meta.url))
const ad4mCore = arg('ad4m-core', process.env.AD4M_CORE ?? vendored)
mkdirSync(outDir, { recursive: true })

const world = JSON.parse(readFileSync(worldFile, 'utf8')) as {
  url: string
  executor?: string
  users: Record<string, { port?: number; token: string; did: string }>
}
const names = Object.keys(world.users)
const indexByDid = Object.fromEntries(names.map((n, i) => [world.users[n].did, i]))
const children = names.map(() =>
  fork(fileURLToPath(new URL('./participant.ts', import.meta.url)), [], {
    execArgv: process.execArgv,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc']
  })
)
const killAll = () => children.forEach((c) => c.kill('SIGKILL'))
process.on('exit', killAll)

const waiters = new Map<number, (m: any) => void>()
const reports: any[] = []
children.forEach((child, i) =>
  child.on('message', (m: any) => {
    if (m.kind === 'error') {
      console.error(`[${names[i]}] ERROR ${m.error}`)
      killAll()
      process.exit(1)
    }
    waiters.get(i)?.(m)
  })
)
children.forEach((child, i) =>
  child.on('exit', (code, signal) => {
    if (!reports[i]) console.error(`[${names[i]}] exited early: ${signal ?? code}`)
  })
)
const next = (i: number, kind: string) =>
  new Promise<any>((resolve) => {
    const handler = (m: any) => {
      if (m.kind === kind) {
        child_off(i)
        resolve(m)
      }
    }
    waiters.set(i, handler)
  })
const child_off = (i: number) => waiters.delete(i)

await Promise.all(children.map((_, i) => next(i, 'ready')))
await Promise.all(
  children.map(async (child, i) => {
    const config: ParticipantConfig = {
      name: names[i],
      index: i,
      port: world.users[names[i]].port ?? 0,
      executor: world.executor,
      token: world.users[names[i]].token,
      url: world.url,
      room,
      ad4mCore,
      outDir,
      indexByDid,
      tile: tileMode === 'html' && i === 0 ? { port: tilePort, sentFile: `${outDir}/html-tile-sent.y` } : undefined,
      htmlReceiver: tileMode === 'html' && i !== 0,
      hints: hintsMode === 'all' || (hintsMode === 'first' && i === 0)
    }
    const joined = next(i, 'joined')
    child.send({ kind: 'join', config } satisfies ToChild)
    await joined
  })
)
console.log('all joined')
const startMs = Math.ceil((Date.now() + 6000) / 2000) * 2000
const results = children.map((child, i) => {
  const report = next(i, 'report')
  child.send({ kind: 'start', startMs, durationMs: seconds * 1000 } satisfies ToChild)
  return report
})
const edits: { atMs: number; status: number }[] = []
if (tileMode === 'html') {
  // Every 5 s from 5 s in: slide the card in, then out, by morphing one element (never a reload).
  const edit = async (on: boolean) => {
    const res = await fetch(`http://127.0.0.1:${tilePort}/tile/card`, {
      method: 'PATCH',
      headers: { 'content-type': 'text/html' },
      body: `<div id="card" class="card${on ? ' on' : ''}">${on ? 'Edit: card in' : ''}</div>`
    })
    edits.push({ atMs: Date.now() - startMs, status: res.status })
  }
  void (async () => {
    for (let k = 1; Date.now() < startMs + seconds * 1000 - 5000; k++) {
      await new Promise((r) => setTimeout(r, Math.max(0, startMs + k * 5000 - Date.now())))
      await edit(k % 2 === 1).catch(() => edits.push({ atMs: Date.now() - startMs, status: -1 }))
    }
  })()
}
const all: any[] = await Promise.all(results)
all.forEach((r, i) => (reports[i] = r))
children.forEach((c) => c.send({ kind: 'close' }))

const q = (xs: number[], p: number) => {
  if (!xs.length) return NaN
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]
}
const rows: any[] = []
for (const r of all) {
  const process_ = r.cpu
  const outbound = r.stats
    .flatMap((s: any) => s.rows)
    .filter((x: any) => x.type === 'outbound-rtp' && x.kind === 'video')
  const layers = [...new Set<string>(outbound.map((x: any) => `${x.rid ?? '-'}:${x.frameWidth}x${x.frameHeight}`))]
  const lastOut = r.stats.at(-1)?.rows.filter((x: any) => x.type === 'outbound-rtp' && x.kind === 'video') ?? []
  for (const [key, v] of Object.entries<RemoteVideoResult>(r.video)) {
    const a = r.audio[key]
    const secs = (v.lastArrivalMs - v.firstArrivalMs) / 1000
    const from = names.find((n) => world.users[n].did === r.remotes[key]?.did) ?? key.slice(-6)
    rows.push({
      receiver: r.name,
      from,
      hints: !!Object.keys(r.hints).length,
      fpsSent: +(r.sent.rendered / seconds).toFixed(2),
      skippedLate: r.sent.skippedLate,
      fpsRecv: +(v.latencyMs.length / secs).toFixed(2),
      framesRecv: v.frames,
      sizes: v.sizes,
      latP50: q(v.latencyMs, 0.5),
      latP95: q(v.latencyMs, 0.95),
      latMax: Math.max(...v.latencyMs),
      gapFrames: v.gapFrames,
      repeats: v.repeats,
      badDecodes: v.badDecodes,
      stalls: v.stalls.length,
      stallMaxMs: Math.max(0, ...v.stalls.map((s) => s.ms)),
      ssimP5: +q(v.ssim, 0.05).toFixed(4),
      ssimP50: +q(v.ssim, 0.5).toFixed(4),
      ssimN: v.ssim.length,
      chirpDelayP50: q(a?.chirpDelayMs ?? [], 0.5),
      chirpDelayP95: q(a?.chirpDelayMs ?? [], 0.95),
      chirps: a?.chirpDelayMs.length ?? 0,
      audioChunks: a?.chunks ?? 0,
      cpuProcessPct: +((process_.processMs / process_.wallMs) * 100).toFixed(1),
      cpuRenderPct: +((process_.renderWorkerMs / process_.wallMs) * 100).toFixed(1),
      cpuAnalyzerPct: +((process_.analyzerWorkerMs / process_.wallMs) * 100).toFixed(1),
      rssMaxMb: +Math.max(...r.rss.map((x: any) => x.rssMb)).toFixed(0),
      sentLayers: layers,
      lastOutbound: lastOut.map((x: any) => ({
        rid: x.rid,
        w: x.frameWidth,
        h: x.frameHeight,
        framesSent: x.framesSent,
        fps: x.framesPerSecond,
        limit: x.qualityLimitationReason,
        bytes: x.bytesSent
      }))
    })
  }
}
writeFileSync(
  `${outDir}/results.json`,
  JSON.stringify({ edits, seconds, startMs, hintsMode, summary: rows, participants: all })
)
console.table(
  rows.map(({ sizes, sentLayers, lastOutbound, ...r }) => ({
    ...r,
    sizes: JSON.stringify(sizes),
    sentLayers: sentLayers.join(',')
  }))
)
if (tileMode === 'html')
  console.log(
    'edits:',
    edits.length,
    'statuses:',
    [...new Set(edits.map((e) => e.status))].join(','),
    'html tile:',
    JSON.stringify(all[0].htmlTile)
  )
for (const r of all)
  console.log(r.name, 'hints:', JSON.stringify(r.hints), 'events:', r.events.length, r.events.slice(0, 8))
setTimeout(() => process.exit(0), 500)
