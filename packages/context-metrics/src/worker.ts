// Parent side of the report worker: `report(days)` runs collect + buildReport
// on a worker_threads Worker (report-worker.ts), never on the caller's event
// loop. The worker spawns lazily on the first request and holds the
// per-transcript cache across calls. Requests serialize on the worker's
// message loop; concurrent callers asking the same `days` share one
// in-flight collect. A dead worker respawns on the next request.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { ContextMetricsPaths } from './collect.js'
import type { ContextReport } from './types.js'

export interface ContextMetricsWorker {
  report(days: number): Promise<ContextReport>
  close(): Promise<void>
}

export interface ContextMetricsWorkerOptions {
  /** Worker entry override — tests point this at a fixture script. */
  entry?: string | URL
  /** Extra fields merged into `workerData` (fixture workers read them). */
  workerData?: Record<string, unknown>
}

const defaultEntry = (): string => {
  const sibling = fileURLToPath(new URL('./report-worker.js', import.meta.url))
  if (fs.existsSync(sibling)) return sibling
  // Loaded from src (the package's development export): a plain node Worker
  // cannot run TypeScript, so run the compiled worker from ../dist instead.
  return path.join(path.dirname(sibling), '..', 'dist', 'report-worker.js')
}

export function createContextMetricsWorker(
  paths: ContextMetricsPaths,
  opts: ContextMetricsWorkerOptions = {}
): ContextMetricsWorker {
  const entry = opts.entry ?? defaultEntry()
  let worker: Worker | null = null
  let closed = false
  let seq = 0
  const pending = new Map<number, { resolve: (r: ContextReport) => void; reject: (e: Error) => void }>()
  const inFlight = new Map<number, Promise<ContextReport>>()

  const rejectAll = (err: Error) => {
    for (const p of pending.values()) p.reject(err)
    pending.clear()
  }

  const spawn = (): Worker => {
    const w = new Worker(entry, { workerData: { paths, ...opts.workerData } })
    const fail = (err: Error) => {
      if (worker !== w) return
      worker = null
      rejectAll(err)
      void w.terminate()
    }
    w.on('message', (msg: { id: number; report?: ContextReport; error?: string }) => {
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      if (msg.error === undefined) {
        p.resolve(msg.report as ContextReport)
        return
      }
      p.reject(new Error(msg.error))
      // A failed collect leaves the worker's cache state uncertain — the next
      // request gets a fresh worker rather than a possibly-corrupt one.
      if (worker === w) {
        worker = null
        void w.terminate()
      }
    })
    w.on('error', fail)
    w.on('exit', (code) => {
      if (code !== 0) fail(new Error(`context-metrics worker exited with code ${code}`))
    })
    // An idle worker must not hold the process open (tests, short-lived runs).
    w.unref()
    worker = w
    return w
  }

  return {
    report(days: number): Promise<ContextReport> {
      const hit = inFlight.get(days)
      if (hit) return hit
      const p = new Promise<ContextReport>((resolve, reject) => {
        if (closed) {
          reject(new Error('context-metrics worker closed'))
          return
        }
        let w: Worker
        try {
          w = worker ?? spawn()
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)))
          return
        }
        const id = ++seq
        pending.set(id, { resolve, reject })
        try {
          w.postMessage({ id, days })
        } catch (err) {
          pending.delete(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
      inFlight.set(days, p)
      p.then(
        () => inFlight.delete(days),
        () => inFlight.delete(days)
      )
      return p
    },
    async close(): Promise<void> {
      closed = true
      const w = worker
      worker = null
      rejectAll(new Error('context-metrics worker closed'))
      await w?.terminate()
    }
  }
}
