// CDP tracing and trace files.
//
// Chromium runs one trace per browser process, and it records every process:
// the pages of other sessions too. So the recorder uses its own browser-level
// CDP session (a page crash or a closed context cannot strand it; detach always
// stops the trace), and only the traced page's renderer events reach the disk.

import path from 'node:path'
import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import type { Browser, CDPSession } from 'playwright-core'
import { pageProcessIds, type TraceEvent } from './trace-summary.js'
import type { TraceLevel } from './types.js'

const SUMMARY_CATEGORIES = [
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.stack',
  'disabled-by-default-devtools.timeline.frame',
  'blink.user_timing',
  // One `EventLatency` event for each input, also where the page has no listener.
  'input.scrolling'
]
const CAUSE_CATEGORIES = [
  'disabled-by-default-devtools.timeline.invalidationTracking',
  'disabled-by-default-blink.debug'
]

export const MAX_TRACE_FILES = 20
const MAX_ANALYZE_BYTES = 400 * 1024 * 1024
const STOP_TIMEOUT_MS = 60_000

export function traceCategories(level: TraceLevel): string[] {
  return level === 'causes' ? [...SUMMARY_CATEGORIES, ...CAUSE_CATEGORIES] : SUMMARY_CATEGORIES
}

/** One trace of one browser. `discard` is safe at any time and more than once. */
export class TraceRecorder {
  private cdp: CDPSession | null = null
  private readonly released = new AbortController()

  /** Reject with the discard reason as soon as the trace is discarded. */
  guard<T>(work: Promise<T>): Promise<T> {
    const signal = this.released.signal
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
  }

  async start(browser: Browser, level: TraceLevel): Promise<void> {
    const opening = browser.newBrowserCDPSession().then(async (cdp) => {
      if (this.released.signal.aborted) await cdp.detach().catch(() => {})
      else this.cdp = cdp
      return cdp
    })
    const cdp = await this.guard(opening)
    await this.guard(
      cdp.send('Tracing.start', {
        transferMode: 'ReturnAsStream',
        traceConfig: { includedCategories: traceCategories(level), excludedCategories: ['*'] }
      })
    )
  }

  /** End the trace and read it. The caller still calls `discard`. */
  async stop(): Promise<{ events: TraceEvent[]; dataLoss: boolean }> {
    this.released.signal.throwIfAborted()
    const cdp = this.cdp
    if (!cdp) throw new Error('browser: trace is not running')
    const deadline = setTimeout(() => this.discard('trace stop timed out'), STOP_TIMEOUT_MS)
    try {
      const complete = new Promise<{ stream?: string; dataLossOccurred: boolean }>((resolve) =>
        cdp.once('Tracing.tracingComplete', resolve)
      )
      await this.guard(cdp.send('Tracing.end'))
      const { stream, dataLossOccurred } = await this.guard(complete)
      if (!stream) throw new Error('browser: Chromium returned no trace stream')
      const chunks: Buffer[] = []
      for (;;) {
        const chunk = await this.guard(cdp.send('IO.read', { handle: stream, size: 1 << 20 }))
        chunks.push(Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'utf8'))
        if (chunk.eof) break
      }
      await this.guard(cdp.send('IO.close', { handle: stream }))
      return { events: parseTrace(Buffer.concat(chunks)), dataLoss: dataLossOccurred }
    } finally {
      clearTimeout(deadline)
    }
  }

  /** Stop the trace and drop its data. */
  discard(reason: string): void {
    this.released.abort(new Error(`browser: trace discarded: ${reason}`))
    const cdp = this.cdp
    this.cdp = null
    void cdp?.detach().catch(() => {})
  }
}

function parseTrace(data: Buffer): TraceEvent[] {
  const raw = JSON.parse(data.toString('utf8'))
  const events = Array.isArray(raw) ? raw : raw?.traceEvents
  if (!Array.isArray(events)) throw new Error('browser: not a Chrome trace (no traceEvents)')
  return events
}

/**
 * Keep only the traced page: all events of its renderer processes, and the
 * browser event that tells DevTools which frame was inspected.
 */
export function pageEvents(
  events: TraceEvent[],
  page: { frameId: string; url: string; pidMark: string }
): TraceEvent[] {
  const pids = pageProcessIds(events, page.frameId, page.pidMark)
  const frames = [...pids].map((processId) => ({
    frame: page.frameId,
    processId,
    url: page.url,
    isOutermostMainFrame: true,
    isInPrimaryMainFrame: true
  }))
  const out: TraceEvent[] = []
  for (const e of events) {
    if (e.name === 'TracingStartedInBrowser') {
      out.push({ ...e, args: { data: { frames } } })
    } else if (pids.has(e.pid) || (e.ph === 'M' && e.args?.name === 'CrBrowserMain')) {
      out.push(e)
    }
  }
  return out
}

/** Write a trace under `dir` and keep the newest `MAX_TRACE_FILES`. Traces hold URLs and page content. */
export async function saveTrace(dir: string, metadata: object, events: TraceEvent[]): Promise<string> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const stamp = new Date().toISOString().replace(/[-:.]/g, '')
  const file = path.join(dir, `trace-${stamp}-${randomUUID().slice(0, 8)}.json`)
  await fs.writeFile(file, JSON.stringify({ metadata, traceEvents: events }), { mode: 0o600 })
  const traces = (await fs.readdir(dir)).filter((name) => /^trace-.*\.json$/.test(name)).sort()
  for (const old of traces.slice(0, -MAX_TRACE_FILES)) await fs.rm(path.join(dir, old), { force: true })
  return file
}

/** Read a trace file for `analyze`. The real path must be inside one of `roots`. */
export async function readTraceFile(file: string, roots: string[]): Promise<{ path: string; events: TraceEvent[] }> {
  const real = await fs.realpath(path.resolve(file)).catch(() => null)
  const allowed = await Promise.all(roots.map((root) => fs.realpath(root).catch(() => null)))
  if (!real || !allowed.some((root) => root && real.startsWith(root + path.sep))) {
    throw new Error(`browser: trace analyze reads only existing files under ${roots.join(' or ')}`)
  }
  const { size } = await fs.stat(real)
  if (size > MAX_ANALYZE_BYTES) throw new Error(`browser: trace file is too large (${size} bytes)`)
  let data = await fs.readFile(real)
  // DevTools can save a trace gzipped.
  if (data[0] === 0x1f && data[1] === 0x8b) data = gunzipSync(data, { maxOutputLength: MAX_ANALYZE_BYTES })
  return { path: real, events: parseTrace(data) }
}
