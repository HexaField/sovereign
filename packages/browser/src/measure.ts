// Run timed input on a Playwright page and return the trace summary, for
// scripts that assert budgets (the wind tunnel).

import type { Page } from 'playwright-core'
import { planSteps, sendInput } from './input.js'
import { PageTrace } from './page-trace.js'
import { saveTrace } from './trace.js'
import { summarizeTrace } from './trace-summary.js'
import type { InputResult, InputStep, TraceSummary } from './types.js'

export interface MeasureConditions {
  /** CPU slowdown. Default 1. */
  cpuRate?: number
  /** Save the trace here, so a failed budget can be examined. Without it, `tracePath` is empty. */
  tracesDir?: string
}

/** Trace `steps` on the page. The summary has every interaction. Targets are `{x, y}` or `{selector}`. */
export async function measure(
  page: Page,
  conditions: MeasureConditions,
  steps: InputStep[]
): Promise<TraceSummary & { input: InputResult }> {
  const browser = page.context().browser()
  if (!browser) throw new Error('browser: measure needs a page of a launched browser')
  const cpuRate = conditions.cpuRate ?? 1
  const planned = await planSteps(page, steps, (target) => {
    if (!('selector' in target)) throw new Error('browser: measure targets are {x, y} or {selector}')
    return page.locator(target.selector).first()
  })
  const cdp = await page.context().newCDPSession(page)
  const trace = new PageTrace('summary')
  try {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate })
    await trace.start(browser, page, cdp)
    const input = await sendInput(cdp, planned, { mark: (name) => trace.mark(page, cdp, name) })
    const { events, dataLoss } = await trace.stop(page, cdp)
    const view = page.viewportSize()
    const recorded = {
      viewport: view ? `${view.width}x${view.height}` : 'none',
      deviceScaleFactor: await page.evaluate(() => devicePixelRatio),
      cpuRate
    }
    const tracePath = conditions.tracesDir
      ? await saveTrace(conditions.tracesDir, { source: 'Sovereign', conditions: recorded }, events)
      : ''
    return {
      conditions: recorded,
      ...summarizeTrace(events, { tracePath, nodes: trace.nodes }),
      ...(dataLoss ? { dataLoss } : {}),
      input
    }
  } finally {
    trace.recorder.discard('measured')
    // Detaching also ends the CPU throttle.
    await cdp.detach().catch(() => {})
  }
}
