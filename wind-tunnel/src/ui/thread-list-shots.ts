// UI lane: the header thread dropdown and the Overview list with many threads,
// at desktop and phone width.
//
// Seeds 30 threads through the wind tunnel's own API and pins the two oldest.
// Per width it opens one thread that has history, scrolls the dropdown, renames
// the thread through its ⋯ menu and by a double-click on its header name,
// archives it, then archives the open main presence thread.
//
//   ./wind-tunnel/run.sh --ui --ui-script thread-list-shots [--baseline]
//
// --baseline (a checkout without pins): shots are before-*.png, nothing about
// pins or presence threads is asserted, and the main thread stays.
//
// SAFETY: lib.ts refuses the production port.

import { chromium, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { api, base, baseline, check, finish, outDir, prefix, sleep, until, waitUntilSteady } from './lib.js'

const mock = 'http://localhost:8900'
const PINNED = ['Release planning', 'Reading list']
const TOPICS = [
  'Garden plan',
  'Budget review',
  'Website refresh',
  'Backup drill',
  'Recipe ideas',
  'Meeting notes',
  'Bike repair',
  'Photo sorting',
  'Language study',
  'Server upgrade',
  'Tax records',
  'Workshop outline',
  'Gift ideas',
  'Insurance renewal',
  'Podcast notes',
  'Database tuning',
  'Travel checklist',
  'Book club',
  'Energy audit',
  'Printer setup',
  'Newsletter draft',
  'Fitness log',
  'Music library',
  'Moving boxes',
  'Pantry stock',
  'Camera manual'
]
/** The thread each width renames and archives. */
const TARGETS = { desktop: 'Quarterly report', mobile: 'Travel notes' } as const
const reply = (label: string) => `The first draft for ${label} is ready.`

interface Thread {
  id: string
  label: string
  presence?: string
  archived?: boolean
}
const threads = async (): Promise<Thread[]> => (await api<{ threads: Thread[] }>('GET', '/api/threads')).threads
const live = async (): Promise<Thread[]> => (await threads()).filter((t) => !t.archived)
const gateway = async (): Promise<Thread | undefined> => (await live()).find((t) => t.presence === 'gateway')
const history = async (id: string): Promise<string> => JSON.stringify(await api('GET', `/api/threads/${id}/history`))

async function createThread(label: string): Promise<string> {
  const { thread } = await api<{ thread: Thread }>('POST', '/api/threads', { label })
  await sleep(50)
  return thread.id
}

/** Give a thread one question and one reply. */
async function exchange(id: string, label: string): Promise<void> {
  const key = `thread-list-${id}`
  const res = await fetch(`${mock}/mock/script`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pattern: key, response: reply(label), once: true, needsTools: true })
  })
  if (!res.ok) throw new Error(`mock script: HTTP ${res.status}`)
  await api('POST', '/api/chat/send', { threadId: id, message: `Draft it, please. (${key})` })
  if (!(await until(async () => (await history(id)).includes(reply(label)), 45_000))) {
    throw new Error(`no reply in ${label}`)
  }
  await sleep(1000)
}

async function seed(): Promise<Record<keyof typeof TARGETS, string>> {
  for (const label of [...PINNED, ...TOPICS]) {
    const id = await createThread(label)
    // A checkout without pins ignores the field.
    if (PINNED.includes(label)) await api('PATCH', `/api/threads/${id}`, { pinned: true })
  }
  const mobile = await createThread(TARGETS.mobile)
  await exchange(mobile, TARGETS.mobile)
  const desktop = await createThread(TARGETS.desktop)
  await exchange(desktop, TARGETS.desktop)
  return { desktop, mobile }
}

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
button[title^="all services"], button[title^="service "] { visibility: hidden !important; }
`

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.mouse.move(0, 0)
  await page.waitForTimeout(500)
  const file = path.join(outDir, `${prefix}-thread-list-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

const headerName = (page: Page) => page.locator('button[title^="Switch thread"]')
const list = (page: Page) => page.getByTestId('thread-picker-list')
const row = (page: Page, label: string) =>
  list(page)
    .locator('div.group')
    .filter({ has: page.getByText(label, { exact: true }) })
    .first()
const menu = (page: Page) => page.getByTestId('thread-actions-menu')
const rowLabels = (page: Page) => list(page).locator('div.group span.truncate').allTextContents()

async function openPicker(page: Page): Promise<void> {
  if (!(await list(page).isVisible())) await headerName(page).click()
  await list(page).waitFor()
}

async function openMenu(page: Page, label: string): Promise<void> {
  await row(page, label).getByRole('button', { name: 'Thread actions' }).click()
  await menu(page).waitFor()
  await menu(page).scrollIntoViewIfNeeded()
}

async function drive(page: Page, width: keyof typeof TARGETS, id: string): Promise<void> {
  const label = TARGETS[width]
  const renamed = `${label} (final)`
  const newThread = page.getByRole('button', { name: '+ New Thread' })
  await page.goto(`${base}/?view=workspace#thread=${id}`, { waitUntil: 'load' })
  await page.getByText(reply(label)).first().waitFor({ timeout: 20_000 })
  await page.addStyleTag({ content: STYLE })

  await openPicker(page)
  await shoot(page, `${width}-1-dropdown`)
  if (!baseline) {
    const panel = await list(page).boundingBox()
    check(!!panel && panel.x >= 0 && panel.x + panel.width <= page.viewportSize()!.width, `${width}: the dropdown fits`)
    const labels = await rowLabels(page)
    check(labels.slice(0, 2).join() === [...PINNED].reverse().join(), `${width}: pinned threads come first`)
    check(!labels.includes('presence-internal'), `${width}: the dropdown hides the background thread`)
  }
  await list(page).evaluate((el) => el.scrollTo(0, el.scrollHeight))
  await shoot(page, `${width}-2-dropdown-scrolled`)
  const { scrolls, top } = await list(page).evaluate((el) => ({
    scrolls: el.scrollHeight > el.clientHeight,
    top: el.scrollTop
  }))
  const box = await newThread.boundingBox()
  check(scrolls && top > 0, `${width}: the dropdown list scrolls`)
  check(!!box && box.y + box.height <= page.viewportSize()!.height, `${width}: "+ New Thread" stays on screen`)

  await list(page).evaluate((el) => el.scrollTo(0, 0))
  await openMenu(page, label)
  await shoot(page, `${width}-3-menu`)
  await menu(page).getByRole('menuitem', { name: 'Rename' }).click()
  const input = list(page).getByRole('textbox', { name: 'Thread name' })
  await input.fill(renamed)
  await shoot(page, `${width}-4-rename`)
  await input.press('Enter')
  check(
    await until(async () => (await live()).some((t) => t.id === id && t.label === renamed)),
    `${width}: the new name is stored`
  )

  await openPicker(page)
  await openMenu(page, renamed)
  await menu(page).getByRole('menuitem', { name: 'Archive' }).click()
  await menu(page).getByText('Archive this thread?').waitFor()
  await shoot(page, `${width}-5-archive-confirm`)
  await menu(page).getByRole('button', { name: 'Archive' }).click()
  check(await until(async () => !(await live()).some((t) => t.id === id)), `${width}: the thread left the API list`)
  check(await until(async () => !page.url().includes(id)), `${width}: another thread is open`)
  check((await history(id)).includes(reply(label)), `${width}: the archived history is still readable`)
  await openPicker(page)
  check((await row(page, renamed).count()) === 0, `${width}: the thread left the dropdown`)
  await shoot(page, `${width}-6-after-archive`)

  // Open the main thread, so that archiving it has to open its replacement.
  await page.reload({ waitUntil: 'load' })
  await page.addStyleTag({ content: STYLE })
  await headerName(page).waitFor({ timeout: 20_000 })
  await page.waitForTimeout(1500)

  const main = (await gateway())!
  await openPicker(page)
  await row(page, main.label).locator('a').click()
  await openPicker(page)
  await openMenu(page, main.label)
  await shoot(page, `${width}-7-main-thread-menu`)
  if (baseline) return
  await menu(page).getByRole('menuitem', { name: 'Archive' }).click()
  await menu(page).getByRole('button', { name: 'Archive' }).click()
  check(
    await until(async () => {
      const next = await gateway()
      return !!next && next.id !== main.id
    }),
    `${width}: a new main thread replaces the archived one`
  )
  const next = (await gateway())!
  check(await until(async () => page.url().includes(next.id)), `${width}: the new main thread is open`)
  await openPicker(page)
  await row(page, next.label).waitFor({ timeout: 10_000 })
  check((await row(page, next.label).count()) === 1, `${width}: the dropdown shows the new main thread`)
  await shoot(page, `${width}-8-new-main-thread`)

  await page.mouse.click(page.viewportSize()!.width - 5, page.viewportSize()!.height - 5)
  await list(page).waitFor({ state: 'hidden' })
  // The header name renames the open thread in place.
  await headerName(page).dblclick()
  const header = page.getByRole('textbox', { name: 'Thread name' })
  await header.fill(`Home ${width}`)
  await shoot(page, `${width}-9-header-rename`)
  await header.press('Enter')
  check(
    await until(async () => (await live()).some((t) => t.id === next.id && t.label === `Home ${width}`)),
    `${width}: a double-click on the header name renames the open thread`
  )
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const targets = await seed()

  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    for (const [width, viewport] of [
      ['desktop', { width: 1440, height: 900 }],
      ['mobile', { width: 390, height: 844 }]
    ] as const) {
      const ctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce'
      })
      const page = await ctx.newPage()
      await page.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'wind-tunnel'))

      await page.goto(`${base}/?view=agent&tab=overview`, { waitUntil: 'load' })
      await page
        .getByText(PINNED[0]!, { exact: true })
        .or(page.getByText('Camera manual', { exact: true }))
        .first()
        .waitFor()
      await page.addStyleTag({ content: STYLE })
      await page.waitForTimeout(2000)
      await shoot(page, `${width}-0-overview`)
      if (!baseline) {
        const body = (await page.locator('body').textContent()) ?? ''
        check(!body.includes('presence-internal'), `${width}: Overview hides the background thread`)
      }

      await drive(page, width, targets[width])
      await ctx.close()
    }
  } finally {
    await browser.close()
  }
}

finish(run)
