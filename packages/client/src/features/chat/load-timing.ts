// Times one thread open, from the switch or reconnect until the turns and the
// live replay are on screen. The server logs the slow and failed ones
// (POST /api/threads/:threadId/load-timing).

export interface ThreadOpenReport {
  reason: 'open' | 'reconnect'
  totalMs: number
  /** From the start until the history body has arrived. */
  historyMs?: number
  /** The length of the decoded body, in characters. */
  historyChars?: number
  parseMs?: number
  /** From parsed until the turns have painted. */
  renderMs?: number
  turns?: number
  /** From the start until the live replay has painted. */
  replayMs?: number
  replayItems?: number
  /** Failed history requests, retries included. */
  failures: number
  /** A hidden tab paints late, which inflates the render times. */
  hidden: boolean
}

export type ThreadOpenTiming = ReturnType<typeof createThreadOpenTiming>

/** Reports once: when no history request is outstanding and the replay is on screen. */
export function createThreadOpenTiming(
  reason: ThreadOpenReport['reason'],
  send: (report: ThreadOpenReport) => void,
  now: () => number = () => performance.now()
) {
  const start = now()
  const report: ThreadOpenReport = { reason, totalMs: 0, failures: 0, hidden: false }
  let receivedAt = 0
  let parsedAt = 0
  let historyPending = false
  let replayed = false
  let sent = false
  const since = (from: number) => Math.round(now() - from)

  function finish(): void {
    if (sent || historyPending || !replayed) return
    sent = true
    report.totalMs = since(start)
    report.hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
    send(report)
  }

  return {
    reported: (): boolean => sent,
    historyStarted(): void {
      historyPending = true
    },
    historyReceived(chars: number): void {
      report.historyMs = since(start)
      report.historyChars = chars
      receivedAt = now()
    },
    historyParsed(): void {
      report.parseMs = since(receivedAt)
      parsedAt = now()
    },
    /** The turns are on screen; `turns` is how many. */
    historyRendered(turns: number): void {
      report.renderMs = since(parsedAt)
      report.turns = turns
      historyPending = false
      finish()
    },
    historyFailed(): void {
      report.failures++
    },
    /** No further retry will come, or nothing changed (304). */
    historySettled(): void {
      historyPending = false
      finish()
    },
    replayRendered(items: number): void {
      report.replayMs = since(start)
      report.replayItems = items
      replayed = true
      finish()
    }
  }
}

/** Run `fn` once the DOM changes made so far have painted. Hidden tabs get no animation frames. */
export function afterPaint(fn: () => void): void {
  if (typeof requestAnimationFrame !== 'function' || document.visibilityState === 'hidden') setTimeout(fn, 0)
  else requestAnimationFrame(() => requestAnimationFrame(() => fn()))
}
