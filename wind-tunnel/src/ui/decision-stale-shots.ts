// UI lane: the Stale action on Forge decisions.
//
// Seeds one thread with two open decisions, opens the thread's decisions panel, presses Stale on one,
// sends the batch, and checks that the decision leaves the open list, that it is stored resolved with the
// stale text, and that the thread's history holds the "[Decisions resolved]" message with that text.
// Shots at 1440x900 and 412x915.
//
//   ./wind-tunnel/run.sh --ui --ui-script decision-stale-shots [--baseline]
//
// --baseline: a checkout without the feature; only the panel is shot (there is no Stale button).

import { chromium, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { api, base, baseline, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

const M = 'ui-stale'
const THREAD_LABEL = 'Release planning'
const STALE_Q = 'Ship the release on Friday?'
const KEEP_Q = 'Which name for the new endpoint?'

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
`
const STATUS_DOT = 'button[title^="all services"], button[title^="service "]'

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(400)
  await page.addStyleTag({ content: `${STATUS_DOT} { visibility: hidden !important; }` })
  const file = path.join(outDir, `${prefix}-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

const open = (question: string, threadId: string, extra: object = {}) =>
  api('POST', `/api/forge/decisions?membrane=${M}`, { question, threadId, createdBy: 'agent', ...extra })

async function seed(): Promise<string> {
  await api('POST', '/api/membranes', { id: M, name: 'Stale', workspaceIds: [] })
  const thread = (await api('POST', '/api/threads', { label: THREAD_LABEL, membraneId: M })).thread
  await open(KEEP_Q, thread.id, { options: ['/v2/plans', '/v2/roadmaps'] })
  return thread.id
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const threadId = await seed()
  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    for (const [kind, viewport, mobile] of [
      ['desktop', { width: 1440, height: 900 }, false],
      ['mobile', { width: 412, height: 915 }, true]
    ] as const) {
      // Each pass stales its own decision.
      const decision = await open(STALE_Q, threadId, {
        context: 'The release was cancelled last week.',
        options: ['Ship Friday', 'Wait for Monday']
      })
      const ctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        isMobile: mobile,
        hasTouch: mobile
      })
      const page = await ctx.newPage()
      await page.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'wind-tunnel'))
      await page.goto(base + '/', { waitUntil: 'load' })
      await page.getByText(THREAD_LABEL, { exact: true }).first().waitFor({ timeout: 20000 })
      await page.addStyleTag({ content: STYLE })
      const badge = page.getByTestId('thread-decisions-badge')
      await badge.waitFor({ timeout: 15000 })
      await badge.click()
      const panel = page.getByTestId('thread-decisions-panel')
      await panel.waitFor({ timeout: 10000 })
      const row = (q: string) => panel.getByTestId('decision-row').filter({ hasText: q })
      await row(STALE_Q).first().waitFor({ timeout: 10000 })
      if (baseline) {
        check((await panel.getByTestId('decision-stale').count()) === 0, `${kind}: baseline has no Stale button`)
        await shoot(page, `decision-stale-${kind}-open`)
        await ctx.close()
        continue
      }
      const button = row(STALE_Q).getByTestId('decision-stale')
      check((await button.innerText()).trim() === 'Stale', `${kind}: the row has a Stale button`)
      check(
        (await button.getAttribute('title')) === 'No longer valid or needed. The thread checks it.',
        `${kind}: the tooltip says what it does`
      )
      check((await panel.getByTestId('decision-stale').count()) === 2, `${kind}: every open decision has one`)
      await shoot(page, `decision-stale-${kind}-open`)

      await button.click()
      const send = panel.getByTestId('decisions-resolve-send')
      check((await send.innerText()).includes('Resolve 1'), `${kind}: Stale counts as an answer`)
      await shoot(page, `decision-stale-${kind}-marked`)
      await send.click()

      const left = await until(async () => !(await panel.innerText()).includes(STALE_Q), 15000)
      check(left, `${kind}: the stale decision left the open list`)
      check((await panel.innerText()).includes(KEEP_Q), `${kind}: the other decision stays open`)
      const resolved = (await api('GET', `/api/forge/decisions?membrane=${M}&status=resolved`)).decisions.find(
        (d: { id: string }) => d.id === decision.id
      )
      check(
        typeof resolved?.resolution === 'string' && resolved.resolution.startsWith('Stale:'),
        `${kind}: it is stored resolved with the stale text`
      )
      const got = await until(async () => {
        const history = JSON.stringify(await api('GET', `/api/threads/${threadId}/history`))
        return (
          history.includes('[Decisions resolved]') &&
          history.includes('Stale: the user marked this no longer valid or needed. Check it:')
        )
      }, 30000)
      check(got, `${kind}: the thread received the stale message`)
      await shoot(page, `decision-stale-${kind}-after`)
      await ctx.close()
    }
  } finally {
    await browser.close()
  }
}

finish(run)
