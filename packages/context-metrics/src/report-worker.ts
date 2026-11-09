// Worker entry for the context report. `GET /api/system/context` must never
// block the server's event loop, so collect + buildReport run here, on a
// worker_threads Worker spawned by createContextMetricsWorker (worker.ts).
// The store — and its per-transcript parse cache — lives for the worker's
// lifetime, so refreshes re-read only transcripts that grew.

import { parentPort, workerData } from 'node:worker_threads'
import { createContextMetricsStore, type ContextMetricsPaths } from './collect.js'
import { buildReport } from './report.js'

const store = createContextMetricsStore((workerData as { paths: ContextMetricsPaths }).paths)

parentPort?.on('message', (msg: { id: number; days?: number }) => {
  try {
    parentPort?.postMessage({ id: msg.id, report: buildReport(store.collect(), { days: msg.days }) })
  } catch (err) {
    parentPort?.postMessage({ id: msg.id, error: err instanceof Error ? err.message : String(err) })
  }
})
