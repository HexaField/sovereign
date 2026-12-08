/**
 * Receiver measurement, in a worker thread so it does not load the media
 * thread. The main thread posts each received I420 frame with its arrival
 * time. Per remote the worker decodes the strip (id, send time), and keeps
 * latency, id gaps, stalls, and SSIM against the regenerated source frame.
 */

import { openSync, readSync, writeFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { FPS } from './audio.ts'
import { decodeStrip, FRAME_HEIGHT, FRAME_WIDTH, MASK_HEIGHT } from './frame-id.ts'
import { i420ToPng, referenceLuma, Scene } from './scene.ts'
import { resizeLuma, ssim } from './ssim.ts'

export interface AnalyzerConfig {
  startMs: number
  outDir: string
  me: string
  /** The HTML tile sender's luma planes (every 3rd frame id): when set, SSIM of every remote's frames is taken against it. */ sentFile?: string
}
export type AnalyzerIn =
  | {
      kind: 'frame'
      remote: string
      toneHz: number
      width: number
      height: number
      data: Uint8Array
      arrivalMs: number
    }
  | { kind: 'finish' }
export interface RemoteVideoResult {
  frames: number
  badDecodes: number
  sizes: Record<string, number>
  latencyMs: number[]
  gapFrames: number
  repeats: number
  stalls: { atMs: number; ms: number }[]
  ssim: number[]
  firstArrivalMs: number
  lastArrivalMs: number
}

const { startMs, outDir, me, sentFile } = workerData as AnalyzerConfig
const HTML_MASK = 40 // the stamped strip
let sentFd = -1
const sentLuma = (id: number): Uint8Array | null => {
  if (id % 3 !== 0) return null
  if (sentFd < 0) sentFd = openSync(sentFile!, 'r')
  const buf = new Uint8Array(FRAME_WIDTH * FRAME_HEIGHT)
  return readSync(sentFd, buf, 0, buf.length, (id / 3) * buf.length) === buf.length ? buf : null
}
const SAMPLE_MARKS_S = [20, 50, 80, 110]
const SSIM_EVERY = 3
const STALL_MS = 200
const scene = new Scene()
const state = new Map<string, RemoteVideoResult & { lastId: number; samples: number }>()

parentPort!.on('message', (m: AnalyzerIn) => {
  if (m.kind === 'finish') {
    const cpu = process.threadCpuUsage()
    const out: Record<string, RemoteVideoResult> = {}
    for (const [k, { lastId, samples, ...r }] of state) out[k] = r
    parentPort!.postMessage({ remotes: out, cpuMs: (cpu.user + cpu.system) / 1000 })
    process.exit(0)
  }
  const r = state.get(m.remote) ?? {
    frames: 0,
    badDecodes: 0,
    sizes: {},
    latencyMs: [],
    gapFrames: 0,
    repeats: 0,
    stalls: [],
    ssim: [],
    firstArrivalMs: m.arrivalMs,
    lastArrivalMs: m.arrivalMs,
    lastId: -1,
    samples: 0
  }
  state.set(m.remote, r)
  const luma = m.data.subarray(0, m.width * m.height)
  r.frames++
  r.sizes[`${m.width}x${m.height}`] = (r.sizes[`${m.width}x${m.height}`] ?? 0) + 1
  const { id, sendMs } = decodeStrip(luma, m.width, m.height)
  const plausible = ((m.arrivalMs - startMs) * FPS) / 1000 + 3
  if (id > plausible) {
    r.badDecodes++
    return
  }
  const latency = (((m.arrivalMs - sendMs) % 2 ** 32) + 2 ** 32) % 2 ** 32
  if (id <= r.lastId) {
    r.repeats++
    return
  }
  if (r.lastId >= 0) {
    r.gapFrames += id - r.lastId - 1
    const held = m.arrivalMs - r.lastArrivalMs
    if (held > STALL_MS) r.stalls.push({ atMs: m.arrivalMs - startMs, ms: held })
  }
  r.lastId = id
  r.lastArrivalMs = m.arrivalMs
  r.latencyMs.push(latency)
  if (sentFile) {
    // A simulcast layer arrives smaller: the reference is box-downscaled to it, the mask scaled and kept a multiple of 8.
    const full = sentLuma(id)
    if (full && m.width === FRAME_WIDTH) r.ssim.push(ssim(luma, full, FRAME_WIDTH, FRAME_HEIGHT, HTML_MASK))
    else if (full && m.width < FRAME_WIDTH)
      r.ssim.push(
        ssim(
          luma,
          resizeLuma(full, FRAME_WIDTH, FRAME_HEIGHT, m.width, m.height),
          m.width,
          m.height,
          Math.ceil((HTML_MASK * m.height) / FRAME_HEIGHT / 8) * 8
        )
      )
  } else if (r.frames % SSIM_EVERY === 0 && m.width === FRAME_WIDTH && m.height === FRAME_HEIGHT) {
    r.ssim.push(ssim(luma, referenceLuma(scene, id, m.toneHz), FRAME_WIDTH, FRAME_HEIGHT, MASK_HEIGHT))
  } else if (r.frames % SSIM_EVERY === 0 && m.width < FRAME_WIDTH) {
    const ref = resizeLuma(referenceLuma(scene, id, m.toneHz), FRAME_WIDTH, FRAME_HEIGHT, m.width, m.height)
    r.ssim.push(ssim(luma, ref, m.width, m.height, Math.ceil((MASK_HEIGHT * m.height) / FRAME_HEIGHT / 8) * 8))
  }
  if (r.samples < SAMPLE_MARKS_S.length && m.arrivalMs - startMs >= SAMPLE_MARKS_S[r.samples] * 1000) {
    writeFileSync(
      `${outDir}/${me}-from-${m.remote.slice(-6)}-${r.samples + 1}.png`,
      i420ToPng(m.data, m.width, m.height)
    )
    r.samples++
  }
})
