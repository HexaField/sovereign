// @sovereign/context-metrics — where model context goes. Reads Claude
// transcripts, session state, threads, `[metrics]` log lines and harness run
// records; builds the weekly review (what `bin/sovereign-context-review.mjs`
// prints) and the Context-tab report (`GET /api/system/context`). Read-only.

export * from './types.js'
export {
  collectContext,
  createContextMetricsStore,
  parseTranscript,
  readHarnessRuns,
  readLogMetrics,
  readSessionInfos,
  readThreads,
  type ContextMetricsPaths,
  type ContextMetricsStore
} from './collect.js'
export { buildReview, bucketIndex, createDayBuckets, type BuildReviewOptions, type DayBuckets } from './review.js'
export { renderReviewMarkdown } from './markdown.js'
export { buildReport, type BuildReportOptions } from './report.js'
export { createContextMetricsWorker, type ContextMetricsWorker, type ContextMetricsWorkerOptions } from './worker.js'
