// The trace of one page from start to stop: its marks, the DOM node count of
// each interaction, and the events of that page only. The `browser_act` service
// and `measure` both use it.

import { randomUUID } from 'node:crypto'
import type { Browser, CDPSession, Page } from 'playwright-core'
import { pageEvents, TraceRecorder } from './trace.js'
import { GC_END, GC_START, MARK_PREFIX, type NodeCounts, type TraceEvent } from './trace-summary.js'
import type { TraceLevel } from './types.js'

/** Longest wait for a page to draw or to count its nodes. A busy page must not block `stop`. */
const PAGE_TIMEOUT_MS = 5000

/** The result of `work`, or `undefined` when it fails or takes too long. */
async function bounded<T>(work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), PAGE_TIMEOUT_MS)))
  try {
    return await Promise.race([work.catch(() => undefined), late])
  } finally {
    clearTimeout(timer)
  }
}

/** Wait until the page has drawn what earlier actions caused. */
async function settle(page: Page): Promise<void> {
  await bounded(
    page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          // A hidden page runs no animation frames.
          setTimeout(resolve, 500)
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 50)))
        })
    )
  )
}

const pageMark = (page: Page, name: string) => page.evaluate((mark) => void performance.mark(mark), name)

export class PageTrace {
  readonly recorder = new TraceRecorder()
  readonly startedAt = new Date().toISOString()
  /** DOM node counts of each interaction. */
  readonly nodes = new Map<string, NodeCounts>()
  private frameId = ''
  private readonly pidMark = `sov-pid:${randomUUID()}`
  /** The interaction that is open. Without a mark it is `all`. */
  private current = 'all'

  readonly level: TraceLevel

  constructor(level: TraceLevel) {
    this.level = level
  }

  async start(browser: Browser, page: Page, cdp: CDPSession): Promise<void> {
    this.frameId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id
    await this.recorder.start(browser, this.level)
    // Names the page's renderer process even when the page then does nothing.
    await this.recorder.guard(pageMark(page, this.pidMark))
    const count = await this.recorder.guard(this.countNodes(page, cdp))
    this.nodes.set(this.current, { start: count })
  }

  /** Nodes after a garbage collection. The summary leaves the collection out of the main thread times. */
  private async countNodes(page: Page, cdp: CDPSession): Promise<number | undefined> {
    await bounded(pageMark(page, GC_START))
    await bounded(cdp.send('HeapProfiler.collectGarbage'))
    const counters = await bounded(cdp.send('Memory.getDOMCounters'))
    await bounded(pageMark(page, GC_END))
    return counters?.nodes
  }

  /**
   * Draw what is pending, then count the nodes that end the open interaction.
   * A discarded trace ends the wait at once.
   */
  private async closeInteraction(page: Page, cdp: CDPSession): Promise<number | undefined> {
    await this.recorder.guard(settle(page))
    const count = await this.recorder.guard(this.countNodes(page, cdp))
    const open = this.nodes.get(this.current)
    if (open) open.end = count
    return count
  }

  /** `performance.mark('sov:<name>')`: the named interaction runs from here to the next mark. */
  async mark(page: Page, cdp: CDPSession, name: string): Promise<void> {
    const count = await this.closeInteraction(page, cdp)
    this.current = name
    // A name used again keeps its first start.
    if (!this.nodes.has(name)) this.nodes.set(name, { start: count })
    await pageMark(page, MARK_PREFIX + name)
  }

  /** The events of the page. The caller still calls `recorder.discard`. */
  async stop(page: Page, cdp: CDPSession): Promise<{ events: TraceEvent[]; dataLoss: boolean }> {
    await this.closeInteraction(page, cdp)
    const { events, dataLoss } = await this.recorder.stop()
    return { events: pageEvents(events, { frameId: this.frameId, url: page.url(), pidMark: this.pidMark }), dataLoss }
  }
}
