/**
 * One Hex participant, in its own process (forked by run-spike.ts).
 *
 * Joins the call with createSession exactly as an app does (the space's
 * stored call policy decides the topology), sends a rendered video track
 * and a synthetic audio track, and measures what it receives from each
 * remote: video in the analyzer worker, audio (tone, sweep delay) here, plus
 * getStats on a timer. Commands and the final report go over IPC.
 */

import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { CHUNK, ChirpDetector, chunkAt, toneFor, toneMagnitude } from './audio.ts'
import type { AnalyzerConfig, AnalyzerIn, RemoteVideoResult } from './analyzer-worker.ts'
import type { RenderConfig, RenderMessage } from './renderer-worker.ts'
import { closeSync, openSync, writeSync } from 'node:fs'
import { drawStrip, FRAME_HEIGHT, FRAME_WIDTH } from './frame-id.ts'
import { HtmlTile } from './tile-renderer.ts'
import { createTileServer, listen } from './tile-server.ts'
import { iceTrace, installWebRtc, peerConnections, wrtc } from './webrtc.ts'

export interface ParticipantConfig {
  name: string
  index: number
  port: number
  /** Remote executor base URL; overrides `port` (127.0.0.1). */ executor?: string
  token: string
  url: string
  room: string
  ad4mCore: string
  outDir: string
  hints: boolean
  /** DID → tone index of every participant, so a receiver knows whose frames it regenerates. */
  indexByDid: Record<string, number>
  /** Send the HTML tile (with the frame-id strip stamped on its top rows) instead of the test pattern. `sentFile` receives every 3rd sent luma plane for the receivers' SSIM. */
  tile?: { port: number; sentFile: string }
  /** This participant receives the HTML tile: its remotes' frames are compared with the sender's `html-tile-sent.y` in `outDir`. */
  htmlReceiver?: boolean
}
export type ToChild =
  | { kind: 'join'; config: ParticipantConfig }
  | { kind: 'start'; startMs: number; durationMs: number }
  | { kind: 'close' }

const epoch = () => performance.timeOrigin + performance.now()
const send = (m: unknown) => process.send!(m)
const log = (s: string) => console.log(`[${config?.name}] ${s}`)
let config: ParticipantConfig
installWebRtc()

const audioSource = new wrtc.nonstandard.RTCAudioSource()
const videoSource = new wrtc.nonstandard.RTCVideoSource()
const audioTrack: MediaStreamTrack = audioSource.createTrack()
const videoTrack: MediaStreamTrack = videoSource.createTrack()

const sinks = new Map<string, any>()
const audio = new Map<
  string,
  {
    chirps: ChirpDetector
    tail: Int16Array[]
    chunks: number
    tones: { atMs: number; magnitudes: Record<string, number> }[]
  }
>()
const remoteInfo = new Map<string, { did: string; toneHz: number }>()
const events: string[] = []
const hintReport: Record<string, unknown> = {}
let session: any
let analyzer: Worker | null = null
const statsSeries: unknown[] = []
const rssSeries: { atMs: number; rssMb: number }[] = []
let analyzerStart: { startMs: number } | null = null

function attach(): void {
  const live = new Set<string>()
  for (const p of session.participants as { agentDid: string; stream: MediaStream }[]) {
    // One remote per agent: the SDK replaces a participant's tracks when the call renegotiates.
    const key = p.agentDid
    const toneHz = toneFor(config.indexByDid[p.agentDid] ?? 0)
    remoteInfo.set(key, { did: p.agentDid, toneHz })
    for (const track of p.stream.getTracks()) {
      live.add(track.id)
      if (sinks.has(track.id)) continue
      if (track.kind === 'audio') {
        const sink = new wrtc.nonstandard.RTCAudioSink(track)
        const a = audio.get(key) ?? { chirps: new ChirpDetector(), tail: [] as Int16Array[], chunks: 0, tones: [] }
        audio.set(key, a)
        sink.ondata = ({ samples }: { samples: Int16Array }) => {
          const chunk = new Int16Array(samples)
          a.chirps.push(chunk, epoch())
          a.chunks++
          a.tail.push(chunk)
          if (a.tail.length > 50) a.tail.shift()
        }
        sinks.set(track.id, sink)
      } else {
        const sink = new wrtc.nonstandard.RTCVideoSink(track)
        sink.onframe = ({ frame }: { frame: { width: number; height: number; data: Uint8ClampedArray } }) => {
          const arrivalMs = epoch()
          if (!analyzer) return
          const data = new Uint8Array(frame.data)
          analyzer.postMessage(
            {
              kind: 'frame',
              remote: key,
              toneHz,
              width: frame.width,
              height: frame.height,
              data,
              arrivalMs
            } satisfies AnalyzerIn,
            [data.buffer as ArrayBuffer]
          )
        }
        sinks.set(track.id, sink)
      }
      log(`receiving ${track.kind} from ${key.slice(-6)} (track ${track.id.slice(0, 8)})`)
    }
  }
  for (const [id, sink] of sinks)
    if (!live.has(id)) {
      sink.stop()
      sinks.delete(id)
    }
}

async function join(c: ParticipantConfig): Promise<void> {
  config = c
  const { Ad4mClient } = await import(pathToFileURL(`${c.ad4mCore}/lib/index.js`).href)
  const client = new Ad4mClient(c.executor ?? `http://127.0.0.1:${c.port}`, c.token)
  const perspective = (await client.perspective.all()).find((p: any) => p.sharedUrl === c.url)
  const proxy = perspective.getNeighbourhoodProxy()
  const sfuConfig = await proxy.sfuConfig(c.url)
  session = await proxy.createSession(c.room, {
    neighbourhoodUrl: c.url,
    topology: sfuConfig.mode === 'mesh' ? 'mesh' : 'auto',
    sfuConfig
  })
  for (const ev of ['participant-joined', 'participant-updated', 'stream-added']) session.on(ev, attach)
  for (const ev of ['participant-left', 'topology-changed', 'replaced', 'error', 'peer-state']) {
    session.on(ev, (...args: unknown[]) =>
      events.push(
        `${((epoch() - (analyzerStart?.startMs ?? epoch())) / 1000).toFixed(1)}s ${ev} ${JSON.stringify(args).slice(0, 160)}`
      )
    )
  }
  if (c.hints) {
    ;(videoTrack as any).contentHint = 'detail'
    hintReport.contentHintBefore = {
      supportedProperty: 'contentHint' in Object.getPrototypeOf(videoTrack),
      readBack: (videoTrack as any).contentHint
    }
  }
  await session.join(new wrtc.MediaStream([audioTrack, videoTrack]))
  attach()
  log(`joined: topology ${session.topology ?? '?'}, state ${session.getState()}, mode ${sfuConfig.mode}`)
}

async function applyDegradationHint(): Promise<void> {
  const tried: unknown[] = []
  for (const pc of peerConnections()) {
    // wrtc quirk: getSenders() returns undefined on this connection and a recvonly transceiver has no sender.
    for (const sender of pc
      .getTransceivers()
      .filter((t) => t.direction === 'sendonly')
      .map((t) => t.sender)
      .filter((s) => s.track?.kind === 'video')) {
      const before = sender.getParameters() as any
      const readOnly = process.env.CP_SET_PARAMETERS === 'read'
      if (readOnly) {
        tried.push({ getParameters: before })
        continue
      }
      try {
        await sender.setParameters(
          process.env.CP_SET_PARAMETERS === 'noop'
            ? before
            : ({ ...before, degradationPreference: 'maintain-resolution' } as any)
        )
        const after = sender.getParameters() as any
        tried.push({
          ok: true,
          encodingsBefore: before.encodings?.length,
          degradationPreferenceAfter: after.degradationPreference,
          encodingsAfter: after.encodings?.length
        })
      } catch (e) {
        tried.push({ ok: false, error: String(e) })
      }
    }
  }
  hintReport.setParameters = tried
}

async function sampleStats(atMs: number): Promise<void> {
  const rows: Record<string, unknown>[] = []
  for (const pc of peerConnections()) {
    const stats = (await pc.getStats().catch(() => new Map())) as Map<string, any>
    for (const s of stats.values()) {
      if (
        ['outbound-rtp', 'inbound-rtp', 'remote-inbound-rtp'].includes(s.type) ||
        (s.type === 'candidate-pair' && (s.nominated || process.env.CP_ALL_PAIRS)) ||
        (process.env.CP_ALL_PAIRS &&
          (s.type === 'local-candidate' || s.type === 'remote-candidate' || s.type === 'transport'))
      )
        rows.push({ ...s })
    }
  }
  statsSeries.push({ atMs, rows })
}

let htmlTileStats: unknown = null

/** The HTML-tile sender: the page's paints on the 15 fps clock from `startMs`, id strip stamped, every 3rd luma plane written to `sentFile`. */
async function runHtmlTile(
  opts: { port: number; sentFile: string },
  startMs: number,
  durationMs: number,
  count: () => void,
  done: (m: { kind: 'done'; rendered: number; skipped: number; drawMs: number[]; cpuMs: number }) => void
): Promise<void> {
  const tile = await HtmlTile.launch()
  const server = createTileServer(tile)
  await listen(server, opts.port)
  log(`tile edit API on http://127.0.0.1:${opts.port}/tile`)
  const fd = openSync(opts.sentFile, 'w')
  const lumaSize = FRAME_WIDTH * FRAME_HEIGHT
  // A moving signal, so the face has something to follow: a loudness wave and a caption.
  const signalTimer = setInterval(() => {
    const t = (epoch() - startMs) / 1000
    tile.setSignals({
      loud: Math.max(0, Math.sin(t * 2.1) * 0.5 + 0.4),
      state: 'speaking',
      captions: ['Hex tile measurement', `t = ${Math.max(0, Math.floor(t))} s`]
    })
  }, 33)
  const stats0 = await tile.processStats()
  const wall0 = epoch()
  const drawMs: number[] = []
  await new Promise((r) => setTimeout(r, Math.max(0, startMs - epoch())))
  const paints0 = tile.paintTimes.length
  const clock = tile.startVideo((data, n) => {
    const t0 = performance.now()
    const sendMs = epoch()
    drawStrip(n, sendMs, (x, y, w, h, white) => {
      for (let yy = y; yy < y + h; yy++) data.fill(white ? 235 : 16, yy * FRAME_WIDTH + x, yy * FRAME_WIDTH + x + w)
    })
    if (n % 3 === 0) writeSync(fd, data, 0, lumaSize, (n / 3) * lumaSize)
    videoSource.onFrame({
      width: FRAME_WIDTH,
      height: FRAME_HEIGHT,
      data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength)
    })
    drawMs.push(performance.now() - t0)
    count()
  }, 15)
  await new Promise((r) => setTimeout(r, Math.max(0, startMs + durationMs - epoch())))
  const { frames, skipped } = clock.stop()
  clearInterval(signalTimer)
  const stats1 = await tile.processStats()
  const paints = tile.paintTimes.slice(paints0)
  const gaps = paints
    .slice(1)
    .map((t, i) => t - paints[i])
    .sort((a, b) => a - b)
  htmlTileStats = {
    chromium: {
      rssMb0: stats0.rssMb,
      rssMb1: stats1.rssMb,
      processes: stats1.processes,
      cpuPct: (((stats1.cpuSeconds - stats0.cpuSeconds) * 1000) / (epoch() - wall0)) * 100
    },
    screencast: {
      paints: paints.length,
      perSecond: paints.length / (durationMs / 1000),
      gapP50Ms: gaps[Math.floor(gaps.length / 2)],
      gapP95Ms: gaps[Math.floor(gaps.length * 0.95)],
      gapMaxMs: gaps[gaps.length - 1],
      gapsOver200: gaps.filter((g) => g > 200).length
    },
    signalCalls: tile.signalCalls,
    blocked: tile.blocked
  }
  closeSync(fd)
  server.close()
  await tile.close()
  done({ kind: 'done', rendered: frames, skipped, drawMs, cpuMs: 0 })
}

async function start(startMs: number, durationMs: number): Promise<void> {
  log(`start called, ${startMs - epoch()} ms to go`)
  analyzerStart = { startMs }
  analyzer = new Worker(new URL('./analyzer-worker.ts', import.meta.url), {
    workerData: {
      startMs,
      outDir: config.outDir,
      me: config.name,
      sentFile: config.htmlReceiver ? `${config.outDir}/html-tile-sent.y` : undefined
    } satisfies AnalyzerConfig
  })
  log('analyzer worker created')
  const toneHz = toneFor(config.index)
  let sentFrames = 0
  let renderDone!: (m: Extract<RenderMessage, { kind: 'done' }>) => void
  const rendered = new Promise<Extract<RenderMessage, { kind: 'done' }>>((r) => (renderDone = r))
  if (config.tile) void runHtmlTile(config.tile, startMs, durationMs, () => sentFrames++, renderDone)
  else {
    const renderer = new Worker(new URL('./renderer-worker.ts', import.meta.url), {
      workerData: { startMs, toneHz, label: config.name, durationMs } satisfies RenderConfig
    })
    log('renderer worker created')
    renderer.on('message', (m: RenderMessage) => {
      if (m.kind === 'done') return renderDone(m)
      sentFrames++
      videoSource.onFrame({
        width: 640,
        height: 360,
        data: new Uint8ClampedArray(m.data.buffer, m.data.byteOffset, m.data.byteLength)
      })
    })
  }

  // Audio: chunk n is due at startMs + 10n; late chunks are sent at once (an audio clock never skips).
  let chunk = 0
  let audioLate = 0
  const pump = setInterval(() => {
    const now = epoch()
    while (now >= startMs + chunk * 10 && now < startMs + durationMs) {
      if (now - (startMs + chunk * 10) > 30) audioLate++
      audioSource.onData({
        samples: chunkAt(chunk, toneHz),
        sampleRate: 48_000,
        bitsPerSample: 16,
        channelCount: 1,
        numberOfFrames: CHUNK
      })
      chunk++
    }
  }, 4)

  log('pump started')
  const cpu0 = process.cpuUsage()
  const wall0 = epoch()
  const timer = setInterval(() => {
    rssSeries.push({ atMs: epoch() - startMs, rssMb: process.memoryUsage().rss / 1048576 })
    void sampleStats(epoch() - startMs)
    for (const a of audio.values()) {
      const all = new Int16Array(a.tail.reduce((n, c) => n + c.length, 0))
      let o = 0
      for (const c of a.tail) {
        all.set(c, o)
        o += c.length
      }
      if (all.length >= 24_000)
        a.tones.push({
          atMs: epoch() - startMs,
          magnitudes: Object.fromEntries(
            Object.values(config.indexByDid).map((i) => [String(i), Math.round(toneMagnitude(all, toneFor(i)))])
          )
        })
    }
  }, 2000)

  log('timers set, waiting for start')
  await new Promise((r) => setTimeout(r, Math.max(0, startMs - epoch())))
  log('start reached')
  if (config.hints && process.env.CP_SET_PARAMETERS) await applyDegradationHint()
  const render = await rendered
  clearInterval(pump)
  const cpu = process.cpuUsage(cpu0)
  const wallMs = epoch() - wall0
  await new Promise((r) => setTimeout(r, 2500)) // drain
  clearInterval(timer)
  await sampleStats(epoch() - startMs)

  const video = await new Promise<{ remotes: Record<string, RemoteVideoResult>; cpuMs: number }>((resolve) => {
    analyzer!.once('message', resolve)
    analyzer!.postMessage({ kind: 'finish' } satisfies AnalyzerIn)
  })
  const audioReport = Object.fromEntries(
    [...audio].map(([key, a]) => [key, { chunks: a.chunks, chirpDelayMs: a.chirps.delays, tones: a.tones }])
  )
  send({
    kind: 'report',
    name: config.name,
    index: config.index,
    remotes: Object.fromEntries([...remoteInfo].map(([k, v]) => [k, v])),
    sent: {
      framesToSource: sentFrames,
      rendered: render.rendered,
      skippedLate: render.skipped,
      drawMs: render.drawMs,
      audioLateChunks: audioLate
    },
    video: video.remotes,
    audio: audioReport,
    hints: hintReport,
    htmlTile: htmlTileStats,
    events,
    iceTrace,
    stats: statsSeries,
    rss: rssSeries,
    cpu: {
      wallMs,
      processMs: (cpu.user + cpu.system) / 1000,
      renderWorkerMs: render.cpuMs,
      analyzerWorkerMs: video.cpuMs
    }
  })
}

process.on('message', async (m: ToChild) => {
  try {
    if (m.kind === 'join') {
      await join(m.config)
      send({ kind: 'joined' })
    } else if (m.kind === 'start') await start(m.startMs, m.durationMs)
    else {
      await session?.leave().catch(() => {})
      process.exit(0)
    }
  } catch (e) {
    send({ kind: 'error', error: e instanceof Error ? e.stack : String(e) })
  }
})
send({ kind: 'ready' })
