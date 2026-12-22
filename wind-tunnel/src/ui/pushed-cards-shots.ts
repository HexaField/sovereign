// UI lane: a message a service pushed into a thread (an AD4M wake) shows as a card, not as a user bubble.
//
// Sends a routed AD4M wake to a thread through the send API with an `ad4m` origin, as the AD4M waker does, and checks
// that the thread shows it as a "Coasys" card, live and after a reload from history (where the stored text carries the
// `[ad4m]` tag). A typed message beside it stays a user bubble. Shots at 1440x900 and 412x915.
//
//   ./wind-tunnel/run.sh --ui --ui-script pushed-cards-shots [--baseline]
//
// --baseline: a checkout without the change; only the screenshots, no checks.

import { chromium, type Browser, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { api, base, baseline, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

const mock = 'http://localhost:8900'
const WAKE = 'You wrote in this space at 09:12, and this message came soon after.'

async function shoot(page: Page, name: string, size: string): Promise<void> {
  await page.waitForTimeout(400)
  const file = path.join(outDir, `${prefix}-pushed-cards-${name}-${size}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

/** The checks on one page: the wake is a card labelled AD4M, and no user bubble holds its text. */
async function checkCard(page: Page, size: string, when: string): Promise<void> {
  const card = page.locator('div.msg-assistant').filter({ hasText: 'Coasys' })
  check(await until(async () => (await card.count()) === 1), `${size}: ${when}, the AD4M wake is one Coasys card`)
  const bubble = page.locator('div.rounded-br-sm').filter({ hasText: 'came soon after' })
  check((await bubble.count()) === 0, `${size}: ${when}, no user bubble holds the wake`)
  await card.click()
  check(
    await until(async () => ((await card.textContent()) ?? '').includes('came soon after')),
    `${size}: ${when}, the card opens to the wake text`
  )
}

async function lane(browser: Browser, width: number, height: number): Promise<void> {
  const size = `${width}x${height}`
  console.log(`\n— ${size}`)
  const threadId = (await api('POST', '/api/threads', { label: `Pushed cards ${size}` })).thread.id as string
  for (const [pattern, response] of [
    [`typed by hand ${size}`, 'Noted.'],
    [`probable reply ${size}`, 'Answered the wake.']
  ]) {
    await fetch(`${mock}/mock/script`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pattern, response, once: true, needsTools: true })
    })
  }
  const ctx = await browser.newContext({
    viewport: { width, height },
    locale: 'en-US',
    timezoneId: 'UTC',
    reducedMotion: 'reduce',
    serviceWorkers: 'block'
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(15_000)
  await page.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'wind-tunnel'))
  await page.goto(`${base}/#thread=${threadId}`, { waitUntil: 'load' })
  await page.getByPlaceholder('Message...').waitFor()

  // Live: the page is open when the messages arrive.
  await api('POST', '/api/chat/send', { threadId, message: `typed by hand ${size}` })
  await page.getByText('Noted.').first().waitFor()
  await api('POST', '/api/chat/send', {
    threadId,
    message: `[AD4M probable reply ${size}] ${WAKE}`,
    origin: { modality: 'ad4m', ad4m: { perspectiveUuid: 'p-1', channelAddress: 'c-1', messageAddress: 'm-1' } }
  })
  await page.getByText('Answered the wake.').first().waitFor()
  await shoot(page, 'live', size)
  if (!baseline) await checkCard(page, size, 'live')

  // History: the stored text carries the `[ad4m]` tag.
  await page.reload({ waitUntil: 'load' })
  await page.getByText('Answered the wake.').first().waitFor()
  await shoot(page, 'reloaded', size)
  if (!baseline) {
    await checkCard(page, size, 'after a reload')
    check(
      (await page.locator('div.rounded-br-sm').filter({ hasText: 'typed by hand' }).count()) === 1,
      `${size}: a typed message stays a user bubble`
    )
  }
  await ctx.close()
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const browser = await chromium.launch({ executablePath: process.env.SWT_CHROMIUM || undefined })
  try {
    await lane(browser, 1440, 900)
    await lane(browser, 412, 915)
  } finally {
    await browser.close()
  }
}

finish(run)
