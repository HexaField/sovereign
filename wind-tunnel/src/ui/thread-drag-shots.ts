// UI lane: drag to reorder in the header thread dropdown and the Overview list,
// with a mouse at desktop width and with a finger at phone width.
//
// Seeds 22 threads through the wind tunnel's own API and pins two. Per width and
// list it shows the ⠿ grip, a drag with its drop line, a drop into the pinned
// group, and the order that results. It checks that order against
// GET /api/threads, after a reload, and live on a second page (another device).
// It also checks Escape, a plain click, edge scrolling, and on touch a swipe
// (scrolls) and a long press (the ⋯ menu on a row, nothing on the grip).
//
//   ./wind-tunnel/run.sh --ui --ui-script thread-drag-shots [--baseline]
//
// --baseline (a checkout without drag to reorder): shots are before-*.png, the
// same gestures run and nothing is asserted.
//
// SAFETY: lib.ts refuses the production port.

import { chromium, type Browser, type CDPSession, type Locator, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { api, base, baseline, check, finish, outDir, prefix, sleep, until, waitUntilSteady } from './lib.js'

const mock = 'http://localhost:8900'
const PINNED = ['Reading list', 'Release planning']
const TOPICS = [
  'Camera manual',
  'Pantry stock',
  'Moving boxes',
  'Music library',
  'Fitness log',
  'Newsletter draft',
  'Printer setup',
  'Energy audit',
  'Book club',
  'Travel checklist',
  'Database tuning',
  'Podcast notes',
  'Insurance renewal',
  'Gift ideas',
  'Workshop outline',
  'Tax records',
  'Server upgrade',
  'Language study',
  'Photo sorting',
  'Garden plan'
]
/** Gets one reply, so its row has a preview line: the drops then cross rows of two heights. */
const ANSWERED = 'Photo sorting'

type Surface = 'picker' | 'overview'
type Width = 'desktop' | 'mobile'
const VIEWPORTS = { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } } as const

interface Thread {
  id: string
  label: string
  presence?: string
  archived?: boolean
  pinnedAt?: number
  sortOrder?: number
  lastActivity: number
}

const listed = async (): Promise<Thread[]> =>
  (await api<{ threads: Thread[] }>('GET', '/api/threads')).threads.filter(
    (t) => !t.archived && t.presence !== 'internal'
  )

/** The order the lists must show, from the server's fields alone (the rule in the client's thread-order.ts). */
async function serverOrder(): Promise<string[]> {
  const rank = (t: Thread) => [t.pinnedAt ? 0 : 1, t.sortOrder === undefined ? 0 : 1] as const
  return (await listed())
    .sort((a, b) => {
      const [pa, sa] = rank(a)
      const [pb, sb] = rank(b)
      if (pa !== pb) return pa - pb
      if (sa !== sb) return sa - sb
      if (sa === 1) return a.sortOrder! - b.sortOrder!
      return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || b.lastActivity - a.lastActivity
    })
    .map((t) => t.label)
}

const isPinned = async (label: string): Promise<boolean> => !!(await listed()).find((t) => t.label === label)?.pinnedAt

async function createThread(label: string): Promise<string> {
  const { thread } = await api<{ thread: Thread }>('POST', '/api/threads', { label })
  await sleep(30)
  return thread.id
}

async function seed(): Promise<string> {
  const ids = new Map<string, string>()
  for (const label of [...PINNED, ...TOPICS]) {
    const id = await createThread(label)
    ids.set(label, id)
    if (PINNED.includes(label)) {
      await api('PATCH', `/api/threads/${id}`, { pinned: true })
      await sleep(30)
    }
  }
  const key = 'thread-drag-reply'
  const reply = 'The photos are sorted by year.'
  const res = await fetch(`${mock}/mock/script`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pattern: key, response: reply, once: true, needsTools: true })
  })
  if (!res.ok) throw new Error(`mock script: HTTP ${res.status}`)
  const id = ids.get(ANSWERED)!
  await api('POST', '/api/chat/send', { threadId: id, message: `Sort them, please. (${key})` })
  const answered = async () => JSON.stringify(await api('GET', `/api/threads/${id}/history`)).includes(reply)
  if (!(await until(answered, 45_000))) throw new Error(`no reply in ${ANSWERED}`)
  return ids.get('Garden plan')!
}

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
button[title^="all services"], button[title^="service "] { visibility: hidden !important; }
`

// ── The two lists ───────────────────────────────────────────────────

const pickerList = (page: Page) => page.getByTestId('thread-picker-list')
const rows = (page: Page, surface: Surface): Locator =>
  surface === 'picker' ? pickerList(page).locator('div.group') : page.locator('[data-thread-row]')
const labelOf = (surface: Surface) => (surface === 'picker' ? 'span.truncate' : 'span.truncate.font-medium')
const row = (page: Page, surface: Surface, label: string) =>
  rows(page, surface)
    .filter({ has: page.getByText(label, { exact: true }) })
    .first()
const labels = async (page: Page, surface: Surface): Promise<string[]> =>
  (await rows(page, surface).locator(labelOf(surface)).allTextContents()).map((l) => l.trim())
/** The element that scrolls: the rows' parent. */
const scroller = (page: Page, surface: Surface) => rows(page, surface).first().locator('xpath=..')
const scrollTop = (page: Page, surface: Surface) => scroller(page, surface).evaluate((el) => el.scrollTop)
const scrollTo = (page: Page, surface: Surface, top: number) =>
  scroller(page, surface).evaluate((el, y) => el.scrollTo(0, y), top)

async function open(page: Page, surface: Surface, threadId: string): Promise<void> {
  const url = surface === 'picker' ? `/?view=workspace#thread=${threadId}` : '/?view=agent&tab=overview'
  // Leave first: the same URL with a `#thread=` hash would not load the app again.
  await page.goto('about:blank')
  await page.goto(`${base}${url}`, { waitUntil: 'load' })
  await page.addStyleTag({ content: STYLE })
  await showList(page, surface)
}

async function showList(page: Page, surface: Surface): Promise<void> {
  if (surface === 'picker' && !(await pickerList(page).isVisible())) {
    await page.locator('button[title^="Switch thread"]').click()
  }
  await row(page, surface, 'Garden plan').waitFor({ timeout: 20_000 })
  await page.waitForTimeout(800)
}

async function shoot(page: Page, surface: Surface, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(300)
  const file = path.join(outDir, `${prefix}-thread-drag-${name}.png`)
  // Overview: the thread list only. The panels beside it show figures of the host machine.
  const list = surface === 'overview' ? await scroller(page, surface).boundingBox() : null
  const clip = list ? { x: 0, y: 0, width: list.x + list.width, height: list.y + list.height } : undefined
  await page.screenshot({ path: file, clip })
  console.log(`  📸 ${file}`)
}

// ── Pointers ────────────────────────────────────────────────────────

interface Pointer {
  down(x: number, y: number): Promise<void>
  move(x: number, y: number): Promise<void>
  up(): Promise<void>
}

const mouse = (page: Page): Pointer => ({
  down: async (x, y) => {
    await page.mouse.move(x, y)
    await page.mouse.down()
  },
  move: (x, y) => page.mouse.move(x, y, { steps: 8 }),
  up: () => page.mouse.up()
})

/** One finger, through CDP. Moves are spaced out so they read as a drag, not a flick. */
function finger(cdp: CDPSession): Pointer {
  let at = { x: 0, y: 0 }
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: Array<{ x: number; y: number }>) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points })
  return {
    down: async (x, y) => {
      at = { x, y }
      await send('touchStart', [at])
    },
    move: async (x, y) => {
      const from = at
      for (let i = 1; i <= 8; i++) {
        at = { x: from.x + ((x - from.x) * i) / 8, y: from.y + ((y - from.y) * i) / 8 }
        await send('touchMove', [at])
        await sleep(20)
      }
    },
    up: async () => {
      await sleep(120)
      await send('touchEnd', [])
    }
  }
}

/** Where to press to drag a row: its ⠿ grip, or (baseline, which has none) the same spot. */
async function gripPoint(page: Page, surface: Surface, label: string): Promise<{ x: number; y: number }> {
  const box = (await row(page, surface, label).boundingBox())!
  const grip = row(page, surface, label).locator('[data-drag-grip]')
  const g = (await grip.count()) ? await grip.boundingBox() : null
  return g ? { x: g.x + g.width / 2, y: g.y + g.height / 2 } : { x: box.x + 8, y: box.y + box.height / 2 }
}

/** Press a row's grip and hold it over the top half of `before`. */
async function dragAbove(page: Page, p: Pointer, surface: Surface, label: string, before: string): Promise<void> {
  const from = await gripPoint(page, surface, label)
  const to = (await row(page, surface, before).boundingBox())!
  await p.down(from.x, from.y)
  await p.move(from.x, to.y + 5)
}

/** `list` with `label` moved to just above `before`. */
function moved(list: string[], label: string, before: string): string[] {
  const rest = list.filter((l) => l !== label)
  rest.splice(rest.indexOf(before), 0, label)
  return rest
}

const same = (a: string[], b: string[]) => a.join('|') === b.join('|')

/** The list on screen, the server's fields and a second page all give `want`. */
async function checkOrder(page: Page, other: Page, surface: Surface, want: string[], what: string): Promise<void> {
  check(await until(async () => same(await labels(page, surface), want)), `${what}: the list shows the new order`)
  check(await until(async () => same(await serverOrder(), want)), `${what}: GET /api/threads holds that order`)
  check(await until(async () => same(await labels(other, surface), want)), `${what}: a second page follows live`)
}

/** Unpin what an earlier round pinned, so each round starts with the two seeded pins. */
async function resetPins(): Promise<void> {
  for (const t of await listed()) {
    if (t.pinnedAt && !PINNED.includes(t.label)) await api('PATCH', `/api/threads/${t.id}`, { pinned: false })
  }
}

// ── One width, one list ─────────────────────────────────────────────

async function drive(browser: Browser, width: Width, surface: Surface, threadId: string): Promise<void> {
  await resetPins()
  const touch = width === 'mobile'
  const what = `${width} ${surface}`
  const context = () =>
    browser.newContext({
      viewport: VIEWPORTS[width],
      deviceScaleFactor: 1,
      locale: 'en-US',
      timezoneId: 'UTC',
      colorScheme: 'light',
      reducedMotion: 'reduce',
      hasTouch: touch,
      isMobile: touch
    })
  const ctx = await context()
  const otherCtx = await context()
  try {
    const page = await ctx.newPage()
    const shot = (step: string) => shoot(page, surface, `${width}-${surface}-${step}`)
    const other = await otherCtx.newPage()
    for (const p of [page, other]) {
      await p.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'wind-tunnel'))
    }
    await open(other, surface, threadId)
    await open(page, surface, threadId)
    const pointer = touch ? finger(await ctx.newCDPSession(page)) : mouse(page)
    const line = page.locator('[data-drop-line]')

    // 1. The grip: on hover with a mouse, always on touch.
    const start = await labels(page, surface)
    // Rows by position: the phone Overview shows only the first seven.
    const drag = start[6]!
    const target = start[3]!
    if (!touch) {
      const box = (await row(page, surface, drag).boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    }
    await shot('1-grip')
    if (!baseline) {
      const grip = row(page, surface, drag).locator('[data-drag-grip]')
      const opacity = await grip.evaluate((el) => Number(getComputedStyle(el).opacity))
      check(opacity > 0, `${what}: the grip shows${touch ? ' without hover' : ' on hover'}`)
      if (touch) {
        check((await grip.boundingBox())!.width >= 28, `${what}: the grip is wide enough for a finger`)
      }
    }

    // 2. A drag within the unpinned group.
    await dragAbove(page, pointer, surface, drag, target)
    await shot('2-dragging')
    if (!baseline) check((await line.count()) === 1, `${what}: one drop line shows`)
    await pointer.up()
    if (!baseline) await checkOrder(page, other, surface, moved(start, drag, target), `${what} reorder`)
    await showList(page, surface)

    // 3. A drag above the first pinned thread pins it.
    const before = await labels(page, surface)
    const first = before[0]!
    const pin = before[6]!
    await dragAbove(page, pointer, surface, pin, first)
    await shot('3-pin-line')
    if (!baseline) check((await line.textContent())?.includes('📌 Pin') === true, `${what}: the line says "📌 Pin"`)
    await pointer.up()
    const want = moved(before, pin, first)
    if (!baseline) {
      await checkOrder(page, other, surface, want, `${what} pin by drag`)
      check(await isPinned(pin), `${what}: the dropped thread is pinned`)
    }
    await showList(page, surface)
    await shot('4-result')
    if (baseline) return

    // The line says "Unpin" for a pinned thread over the others; Escape cancels.
    const url = page.url()
    await dragAbove(page, pointer, surface, pin, want[6]!)
    check((await line.textContent())?.includes('Unpin') === true, `${what}: the line says "Unpin"`)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
    await pointer.up()
    await page.waitForTimeout(500)
    check((await line.count()) === 0, `${what}: Escape removes the drop line`)
    check(same(await serverOrder(), want) && (await isPinned(pin)), `${what}: Escape changes nothing`)
    check(page.url() === url && (await rows(page, surface).first().isVisible()), `${what}: Escape opens no thread`)

    // Holding near the bottom edge scrolls the list.
    await scrollTo(page, surface, 0)
    const view = (await scroller(page, surface).boundingBox())!
    const from = await gripPoint(page, surface, want[1]!)
    await pointer.down(from.x, from.y)
    await pointer.move(from.x, Math.min(view.y + view.height, VIEWPORTS[width].height) - 8)
    check(await until(async () => (await scrollTop(page, surface)) > 0, 3000), `${what}: the list scrolls at its edge`)
    await page.keyboard.press('Escape')
    await pointer.up()
    await scrollTo(page, surface, 0)

    if (touch) {
      // A swipe on a row scrolls and moves nothing.
      const box = (await row(page, surface, want[5]!).boundingBox())!
      const x = box.x + box.width / 2
      await pointer.down(x, box.y + box.height / 2)
      await pointer.move(x, box.y + box.height / 2 - 160)
      await pointer.up()
      check(await until(async () => (await scrollTop(page, surface)) > 0, 3000), `${what}: a swipe on a row scrolls`)
      check(same(await serverOrder(), want), `${what}: a swipe changes no order`)
      await page.waitForTimeout(800)
      await scrollTo(page, surface, 0)
      // A finger that rests on a row starts no drag.
      const held = (await row(page, surface, want[3]!).boundingBox())!
      await pointer.down(held.x + held.width / 3, held.y + held.height / 2)
      await sleep(900)
      check((await line.count()) === 0, `${what}: a resting finger on a row starts no drag`)
      await pointer.up()
      await open(page, surface, threadId)
      // This headless browser makes no long press from synthetic touch, so send the
      // `contextmenu` that a phone sends for one.
      const menu = page.getByTestId('thread-actions-menu')
      await row(page, surface, want[3]!).locator('[data-drag-grip]').dispatchEvent('contextmenu')
      await page.waitForTimeout(300)
      check(!(await menu.isVisible()), `${what}: a long press on the grip opens no menu`)
      await row(page, surface, want[3]!).dispatchEvent('contextmenu')
      check(await until(async () => menu.isVisible(), 3000), `${what}: a long press on a row opens the ⋯ menu`)
    }

    // The order survives a reload.
    await open(page, surface, threadId)
    check(same(await labels(page, surface), want), `${what}: the order survives a reload`)

    // A press with no movement is still a click: it opens the thread.
    const opened = want[5]!
    const id = (await listed()).find((t) => t.label === opened)!.id
    await row(page, surface, opened).locator(labelOf(surface)).click()
    check(await until(async () => page.url().includes(id), 5000), `${what}: a click still opens the thread`)
  } finally {
    await ctx.close()
    await otherCtx.close()
  }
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
    for (const width of ['desktop', 'mobile'] as const) {
      for (const surface of ['picker', 'overview'] as const) await drive(browser, width, surface, threadId)
    }
  } finally {
    await browser.close()
  }
}

finish(run)
