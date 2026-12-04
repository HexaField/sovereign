// UI lane: performance budgets for two interactions of the real client.
//
// Seeds 30 threads and a 10 MB conversation, then traces timed input with
// `measure` from @sovereign/browser:
//   hover-thread-rows    the pointer sweeps the rows of the header's thread picker
//   scroll-conversation  the wheel scrolls the long conversation up and back down
// It asserts the counts (elements per style recalculation, recalculations and
// layouts per frame, forced layouts, DOM nodes) and only reports the times,
// which change from one machine to the next. A failed run keeps its Chrome
// traces in .screenshots/traces/.
//
//   ./wind-tunnel/run.sh --ui --ui-script perf-budgets
//
// The browser is the Chromium that @sovereign/browser pins, not this package's.
// SAFETY: like the runner, it refuses the production port.

import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkBudgets, measure, type InputStep, type PerfBudget } from '../../../packages/browser/src/index.js'
import { SovereignClient } from '../client.js'
import { removeSeededThreads, seedTranscriptThreads, TRANSCRIPT_SIZES } from '../transcripts.js'
import { api, base, check, finish, outDir, sleep, waitUntilSteady } from './lib.js'

const { chromium } = createRequire(new URL('../../../packages/browser/package.json', import.meta.url))(
  'playwright-core'
) as typeof import('../../../packages/browser/node_modules/playwright-core/index.js')

const composeFile = fileURLToPath(new URL('../../docker/docker-compose.yml', import.meta.url))
const THREADS = 30
const VIEWPORT = { width: 1280, height: 800 }

// Measured on this seed, then given headroom. Hover: 12 elements per
// recalculation, 5.3 per input event, up to 3 recalculations in a frame, about
// 7,000 DOM nodes. Scroll: no style or layout work, about 6,500 nodes. Neither
// forced a layout or added a node. A change of a few elements passes; a selector
// that restyles the whole list or page on each event does not.
const BUDGETS: PerfBudget[] = [
  {
    interaction: 'hover-thread-rows',
    maxElementsPerRecalc: 30,
    maxElementsPerInputEvent: 10,
    maxRecalcsPerFrame: 5,
    maxLayoutsPerFrame: 1,
    maxForcedLayouts: 0,
    maxDomNodes: 9000,
    maxDomNodeGrowth: 100
  },
  {
    interaction: 'scroll-conversation',
    maxElementsPerRecalc: 30,
    maxElementsPerInputEvent: 2,
    maxRecalcsPerFrame: 2,
    maxLayoutsPerFrame: 1,
    maxForcedLayouts: 0,
    maxDomNodes: 9000,
    maxDomNodeGrowth: 100
  }
]

type Page = Parameters<typeof measure>[0]

/** Trace `steps` as the interaction `name`, report its times and assert its counts. */
async function trace(page: Page, name: string, steps: InputStep[]): Promise<void> {
  const budget = BUDGETS.find((b) => b.interaction === name)!
  const summary = await measure(page, { tracesDir: path.join(outDir, 'traces') }, [{ type: 'mark', name }, ...steps])
  const counts = summary.interactions.find((i) => i.name === name)
  console.log(`\n${name}`)
  console.log(`  input   ${JSON.stringify(summary.input)}`)
  console.log(
    `  times   ${JSON.stringify({ ...summary.mainThread, styleMs: counts?.styleMs, frames: summary.frames })}`
  )
  console.log(`  counts  ${JSON.stringify(counts)}`)
  console.log(`  trace   ${summary.tracePath}`)
  const violations = checkBudgets(summary, [budget])
  check(violations.length === 0, `${name}: within budget${violations.length ? ` ${JSON.stringify(violations)}` : ''}`)
}

async function run(): Promise<void> {
  await waitUntilSteady()
  const ctx = { client: new SovereignClient(base), composeFile }
  const seeded = await seedTranscriptThreads(ctx, 'swt-perf', [TRANSCRIPT_SIZES[0]])
  const threads: string[] = []
  const browser = await chromium.launch({ channel: 'chromium' })
  try {
    for (let i = 1; i <= THREADS; i++) {
      const label = `Planning topic ${String(i).padStart(2, '0')}`
      threads.push((await api('POST', '/api/threads', { label })).thread.id)
    }
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 })
    // An unnamed browser is sent to the device page first.
    await context.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'laptop'))
    const page = await context.newPage()
    await page.goto(`${base}/#thread=${seeded[0]!.threadId}`)
    const chat = page.getByTestId('split-chat')
    await chat
      .getByText(/reply \d+:/)
      .last()
      .waitFor({ timeout: 60_000 })
    // The history, the previews and the lazy chunks arrive after the first paint.
    await sleep(5000)

    await page.locator('button[title^="Switch thread"]').click()
    const rows = '[data-testid="thread-picker-list"] div.group'
    await page
      .locator(rows)
      .nth(THREADS - 1)
      .waitFor()
    await sleep(1000)
    const row = (n: number) => ({ selector: `${rows} >> nth=${n}` })
    // Eight rows are on screen at this viewport: down over them and back.
    await trace(page, 'hover-thread-rows', [
      { type: 'move', path: [row(0), row(7)], durationMs: 800 },
      { type: 'move', path: [row(7), row(0)], durationMs: 800 }
    ])
    await page.mouse.click(VIEWPORT.width - 5, VIEWPORT.height - 5) // closes the picker
    await page.getByTestId('thread-picker-list').waitFor({ state: 'detached' })
    await sleep(1000)

    // How far up the conversation went: a wheel that scrolls nothing passes every count.
    await page.evaluate(() => {
      document.addEventListener(
        'scroll',
        (e) => {
          const el = e.target as HTMLElement
          const up = el.scrollHeight - el.clientHeight - el.scrollTop
          ;(window as any).__swtScrolledUp = Math.max((window as any).__swtScrolledUp ?? 0, up)
        },
        { capture: true, passive: true }
      )
    })
    const at = { selector: '[data-testid="split-chat"]' }
    await trace(page, 'scroll-conversation', [
      { type: 'wheel', at, deltaY: -3000, durationMs: 1000, hz: 60 },
      { type: 'pause', ms: 300 },
      { type: 'wheel', at, deltaY: 3000, durationMs: 1000, hz: 60 }
    ])
    const scrolledUp: number = await page.evaluate(() => (window as any).__swtScrolledUp ?? 0)
    check(
      scrolledUp >= 1000,
      `scroll-conversation: the wheel scrolled the conversation (${Math.round(scrolledUp)} px up)`
    )
  } finally {
    await browser.close()
    for (const id of threads) await api('DELETE', `/api/threads/${id}`)
    await removeSeededThreads(ctx, seeded)
  }
}

finish(run)
