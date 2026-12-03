/**
 * The render loop, in a worker thread. Frame `n` is due at
 * `startMs + n * 1000/FPS` on the epoch clock (performance.timeOrigin +
 * performance.now(), monotonic). A late frame is skipped, never bunched:
 * when more than one frame period behind, the loop jumps to the frame whose
 * slot it is in. Each I420 frame is transferred to the main thread, which
 * hands it to RTCVideoSource.
 */

import { parentPort, workerData } from 'node:worker_threads'
import { FPS } from './audio.ts'
import { Scene } from './scene.ts'

export interface RenderConfig {
  startMs: number
  toneHz: number
  label: string
  durationMs: number
}
export type RenderMessage =
  | { kind: 'frame'; id: number; sendMs: number; data: Uint8Array }
  | { kind: 'done'; rendered: number; skipped: number; drawMs: number[]; cpuMs: number }

const { startMs, toneHz, label, durationMs } = workerData as RenderConfig
const epoch = () => performance.timeOrigin + performance.now()
const period = 1000 / FPS
const scene = new Scene()
const drawMs: number[] = []
let stopped = false
let rendered = 0
let skipped = 0
let next = 0

parentPort!.on('message', (m) => {
  if (m === 'stop') stopped = true
})

function tick(): void {
  if (stopped || epoch() >= startMs + durationMs) {
    const cpu = process.threadCpuUsage()
    parentPort!.postMessage({
      kind: 'done',
      rendered,
      skipped,
      drawMs,
      cpuMs: (cpu.user + cpu.system) / 1000
    } satisfies RenderMessage)
    process.exit(0)
  }
  const now = epoch()
  const due = startMs + next * period
  if (now < due) return void setTimeout(tick, Math.max(0, due - now - 1))
  // Late by a whole period: take the frame whose slot we are in and count the rest as skipped.
  const slot = Math.floor((now - startMs) / period)
  if (slot > next) {
    skipped += slot - next
    next = slot
  }
  const sendMs = epoch()
  scene.draw(next, toneHz, sendMs, label)
  const data = scene.toI420()
  drawMs.push(epoch() - sendMs)
  rendered++
  parentPort!.postMessage({ kind: 'frame', id: next, sendMs, data } satisfies RenderMessage, [
    data.buffer as ArrayBuffer
  ])
  next++
  setTimeout(tick, 0)
}
tick()
