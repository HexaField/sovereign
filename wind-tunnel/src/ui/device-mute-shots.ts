// UI lane: the header's speaker button (the device's speech mute) and the
// thread actions menu ("Speak every reply"), in a browser.
//
// Seeds one thread, drives the client the isolated Sovereign serves (run.sh
// --ui builds the image with the client) and takes screenshots at a desktop and
// a phone viewport. It also asserts what unit tests cannot see, as it needs the
// real reactive build: every tab of a device follows a mute, a tab opened later
// shows it, and the menu item keeps its tick.
//
//   ./wind-tunnel/run.sh --ui --ui-script device-mute-shots
//
// SAFETY: like the runner, it refuses the production port.

import { chromium, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const arg = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
}
const base = arg('sovereign-url', 'http://localhost:5811').replace(/\/$/, '')
const outDir = path.resolve(arg('out', '.screenshots'))
const prefix = arg('prefix', 'after')
// --baseline: a checkout without the change; only the screenshots, no checks.
const baseline = args.includes('--baseline')
if (base.includes(':5801')) {
  console.error('✗ REFUSED — sovereign-url points at port 5801 (production).')
  process.exit(1)
}

const THREAD_LABEL = 'Release planning'
// The status dot flaps with the container's agent backend, so every shot hides it.
const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
button[title^="all services"], button[title^="service "] { visibility: hidden !important; }
`

const problems: string[] = []
const check = (ok: boolean, msg: string): void => {
  if (!ok) problems.push(msg)
  console.log(`${ok ? '✓' : '✗'} ${msg}`)
}

/** The server can restart once while it comes up: wait for a steady stretch of healthy answers. */
async function waitUntilSteady(): Promise<void> {
  let ok = 0
  for (let i = 0; i < 120 && ok < 5; i++) {
    ok = (await fetch(`${base}/health`)
      .then((r) => r.ok)
      .catch(() => false))
      ? ok + 1
      : 0
    await new Promise((r) => setTimeout(r, 1000))
  }
  if (ok < 5) throw new Error('Sovereign did not settle')
}

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.mouse.move(0, 500) // no hover styles in the shot
  await page.waitForTimeout(500)
  const file = path.join(outDir, `${prefix}-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

/** True once the element shows. */
const shows = (page: Page, selector: string): Promise<boolean> =>
  page
    .locator(selector)
    .first()
    .waitFor({ timeout: 10_000 })
    .then(
      () => true,
      () => false
    )

async function openApp(page: Page): Promise<void> {
  await page.goto(base + '/', { waitUntil: 'load' })
  await page.getByText(THREAD_LABEL, { exact: true }).first().waitFor({ timeout: 20_000 })
  await page.addStyleTag({ content: STYLE })
}

/** Press the thread's "⋯" button in the open thread picker. */
async function openRowMenu(page: Page): Promise<void> {
  await page
    .getByTestId('thread-picker-list')
    .locator('div.group')
    .filter({ hasText: THREAD_LABEL })
    .getByRole('button', { name: 'Thread actions' })
    .click()
  await page.getByTestId('thread-actions-menu').waitFor({ timeout: 10_000 })
}

/** Open the header's thread picker and the thread's menu. */
async function openThreadMenu(page: Page): Promise<void> {
  await page.locator('button[title^="Switch thread"]').click()
  await openRowMenu(page)
}

const MUTE = 'button[title="Mute speech"]'
const UNMUTE = 'button[title="Unmute speech"]'

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const created = await fetch(`${base}/api/threads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: THREAD_LABEL })
  })
  if (!created.ok) throw new Error(`POST /api/threads: HTTP ${created.status}`)

  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    for (const [kind, viewport] of [
      ['desktop', { width: 1440, height: 900 }],
      ['mobile', { width: 390, height: 844 }]
    ] as const) {
      const ctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        isMobile: kind === 'mobile',
        hasTouch: kind === 'mobile'
      })
      await ctx.addInitScript((name) => localStorage.setItem('sovereign:deviceName', name), `laptop-${kind}`)
      const page = await ctx.newPage()
      await openApp(page)

      if (baseline) {
        await page.waitForTimeout(2000)
        await shoot(page, `${kind}-header-speaker`)
        await openThreadMenu(page)
        await shoot(page, `${kind}-thread-menu`)
        await ctx.close()
        continue
      }

      check(await shows(page, MUTE), `${kind}: the header offers "Mute speech"`)
      await shoot(page, `${kind}-header-speaker`)

      // A second tab of the same device follows a mute, and so does a later one.
      const other = await ctx.newPage()
      await openApp(other)
      await page.locator(MUTE).click()
      check(await shows(page, UNMUTE), `${kind}: the tab that muted shows muted`)
      check(await shows(other, UNMUTE), `${kind}: the other tab shows muted`)
      const late = await ctx.newPage()
      await openApp(late)
      check(await shows(late, UNMUTE), `${kind}: a tab opened later shows muted`)
      await shoot(page, `${kind}-header-muted`)
      await other.locator(UNMUTE).click()
      check(await shows(page, MUTE), `${kind}: an unmute from the other tab reaches the first`)
      await other.close()
      await late.close()

      await page.bringToFront()
      await openThreadMenu(page)
      const item = page.getByRole('menuitemcheckbox', { name: /Speak every reply/ })
      check((await item.getAttribute('aria-checked')) === 'false', `${kind}: "Speak every reply" starts off`)
      await shoot(page, `${kind}-thread-menu`)
      await item.click()
      await openApp(page) // a reload: the tick comes from the server
      await openThreadMenu(page)
      check(await shows(page, '[role="menuitemcheckbox"][aria-checked="true"]'), `${kind}: the item keeps its tick`)
      await shoot(page, `${kind}-thread-menu-speaking`)
      await item.click()
      await openRowMenu(page) // the picker stays open when its menu closes
      check(await shows(page, '[role="menuitemcheckbox"][aria-checked="false"]'), `${kind}: the item turns off again`)
      await ctx.close()
    }
  } finally {
    await browser.close()
  }
}

run()
  .catch((e) => {
    console.error(e)
    problems.push(String(e))
  })
  .finally(() => {
    console.log(problems.length ? `\n✗ ${problems.length} problem(s)` : '\n✓ UI lane passed')
    process.exit(problems.length ? 1 : 0)
  })
