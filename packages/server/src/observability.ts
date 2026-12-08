// What the server log needs to explain a slow page: a time on every line, a line
// for each slow request, and a line when the event loop stalls.

import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { NextFunction, Request, Response } from 'express'

/** A request that takes longer than this gets a log line. */
const SLOW_REQUEST_MS = 1000
/** An event-loop stall longer than this gets a log line. */
const EVENT_LOOP_STALL_MS = 250
/** How often the event-loop delay is checked. */
const EVENT_LOOP_WINDOW_MS = 10_000

const LEVELS = ['log', 'info', 'warn', 'error', 'debug'] as const

/** Prefix every console line with the ISO time. */
export function timestampConsole(target: Pick<Console, (typeof LEVELS)[number]> = console): void {
  for (const level of LEVELS) {
    const write = target[level].bind(target)
    target[level] = (...args: unknown[]) => {
      const time = new Date().toISOString()
      // Join the time to a leading string, so `%s` in it still formats.
      if (typeof args[0] === 'string') write(`${time} ${args[0]}`, ...args.slice(1))
      else write(time, ...args)
    }
  }
}

/** Log requests slower than `thresholdMs`, by route pattern. Event streams stay open by design, so they are skipped. */
export function slowRequestLog(thresholdMs = SLOW_REQUEST_MS) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const start = performance.now()
    res.once('close', () => {
      const ms = performance.now() - start
      if (ms < thresholdMs) return
      if (String(res.getHeader('content-type') ?? '').startsWith('text/event-stream')) return
      const route = req.route ? `${req.baseUrl}${req.route.path}` : req.originalUrl.split('?')[0]
      const status = res.writableFinished ? res.statusCode : 'aborted'
      const bytes = res.getHeader('content-length') ?? '?'
      console.warn(`[slow-request] ${req.method} ${route} status=${status} ms=${ms.toFixed(0)} bytes=${bytes}`)
    })
    next()
  }
}

/** Log each window in which the event loop stalled. Returns the stop function. */
export function watchEventLoop(thresholdMs = EVENT_LOOP_STALL_MS, windowMs = EVENT_LOOP_WINDOW_MS): () => void {
  const delay = monitorEventLoopDelay({ resolution: 20 })
  delay.enable()
  const timer = setInterval(() => {
    // The histogram holds nanoseconds.
    const max = delay.max / 1e6
    if (max >= thresholdMs) {
      console.warn(
        `[event-loop] stalled max=${max.toFixed(0)}ms p99=${(delay.percentile(99) / 1e6).toFixed(0)}ms window=${windowMs}ms`
      )
    }
    delay.reset()
  }, windowMs)
  timer.unref()
  return () => {
    clearInterval(timer)
    delay.disable()
  }
}
