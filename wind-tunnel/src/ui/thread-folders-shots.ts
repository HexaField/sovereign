// UI lane: thread folders in the header thread dropdown and the Overview list,
// with a mouse at desktop width and with a finger at phone width.
//
// Seeds seven threads (one pinned, one with an unread reply) through the wind
// tunnel's own API. Per width and list it makes a folder with "+ New folder"
// and one through the API, files chats from the ⋯ menu and by drag, reorders
// and removes by drag, closes the folder (unread, then working), renames and
// deletes it, and on the Overview searches by folder name. It checks each
// change against GET /api/thread-folders and GET /api/threads, and live on a
// second page (another device).
//
//   ./wind-tunnel/run.sh --ui --ui-script thread-folders-shots [--baseline]
//
// --baseline (a checkout without folders): shots are before-*.png of the list,
// the ⋯ menu and the search; nothing is asserted.
//
// SAFETY: lib.ts refuses the production port.

import { chromium, type Browser, type CDPSession, type Locator, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { api, base, baseline, check, finish, outDir, prefix, sleep, until, waitUntilSteady } from './lib.js'

const mock = 'http://localhost:8900'
const PINNED = 'Reading list'
/** Creation order: the lists show the newest first. */
const TOPICS = ['Camera manual', 'Tax records', 'Garden plan', 'Dog food', 'Vet visits', 'Puppy training']

type Surface = 'picker' | 'overview'
type Width = 'desktop' | 'mobile'
const VIEWPORTS = { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } } as const

interface Thread {
  id: string
  label: string
  folderId?: string
  sortOrder?: number
  unreadCount: number
  agentStatus: string
  archived?: boolean
}
interface Folder {
  id: string
  name: string
}

const ids = new Map<string, string>()
const threads = async (): Promise<Thread[]> => (await api<{ threads: Thread[] }>('GET', '/api/threads')).threads
const thread = async (label: string): Promise<Thread> => (await threads()).find((t) => t.id === ids.get(label))!
const folders = async (): Promise<Folder[]> => (await api<{ folders: Folder[] }>('GET', '/api/thread-folders')).folders
const folderNamed = async (name: string): Promise<Folder | undefined> => (await folders()).find((f) => f.name === name)
const isIn = async (label: string, folder: string | null): Promise<boolean> =>
  (await thread(label)).folderId === (folder === null ? undefined : (await folderNamed(folder))?.id)

/** Ask a thread for one reply; the mock holds it for `delayMs`. */
async function ask(label: string, key: string, reply: string, delayMs = 0): Promise<void> {
  const res = await fetch(`${mock}/mock/script`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pattern: key, response: reply, once: true, needsTools: true, delayMs })
  })
  if (!res.ok) throw new Error(`mock script: HTTP ${res.status}`)
  await api('POST', '/api/chat/send', { threadId: ids.get(label), message: `Any news? (${key})` })
}

async function seed(): Promise<void> {
  for (const label of [PINNED, ...TOPICS]) {
    const { thread } = await api<{ thread: Thread }>('POST', '/api/threads', { label })
    ids.set(label, thread.id)
    await sleep(30)
  }
  await api('PATCH', `/api/threads/${ids.get(PINNED)}`, { pinned: true })
  await ask('Vet visits', 'folders-unread', 'The booster is due in March.')
  if (!(await until(async () => (await thread('Vet visits')).unreadCount > 0, 45_000))) {
    throw new Error('no unread reply in Vet visits')
  }
}

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
button[title^="all services"], button[title^="service "] { visibility: hidden !important; }
`

// ── The two lists ───────────────────────────────────────────────────

const SEARCH = 'input[placeholder="Search threads..."]'
const list = (page: Page, surface: Surface): Locator =>
  surface === 'picker'
    ? page.getByTestId('thread-picker-list')
    : page.locator(`div.flex-col:has(> div > ${SEARCH}) > div.overflow-y-auto`)
const rows = (page: Page, surface: Surface): Locator =>
  baseline && surface === 'picker'
    ? list(page, surface).locator('div.group')
    : list(page, surface).locator('[data-thread-row]')
const row = (page: Page, surface: Surface, label: string): Locator =>
  rows(page, surface)
    .filter({ has: page.getByText(label, { exact: true }) })
    .first()
const folder = (page: Page, surface: Surface, name: string): Locator =>
  list(page, surface)
    .getByTestId('thread-folder')
    .filter({ has: page.getByText(name, { exact: true }) })
const folderToggle = (page: Page, surface: Surface, name: string): Locator =>
  folder(page, surface, name).locator('button[title="Open folder"], button[title="Close folder"]')

/** Each folder the page shows, as "name:count", in order. */
const shownFolders = (page: Page, surface: Surface): Promise<string[]> =>
  list(page, surface)
    .getByTestId('thread-folder')
    .evaluateAll((els) =>
      els.map((el) => {
        const spans = el.querySelector('button[aria-expanded]')!.querySelectorAll(':scope > span')
        return `${spans[2]!.textContent!.trim()}:${spans[3]!.textContent!.trim()}`
      })
    )

/** The labels of the chats inside an open folder, in order. */
const inside = async (page: Page, surface: Surface, name: string): Promise<string[]> =>
  (await folder(page, surface, name).locator('[data-thread-row] span.truncate').allTextContents()).map((l) => l.trim())

async function open(page: Page, surface: Surface): Promise<void> {
  const url =
    surface === 'picker' ? `/?view=workspace#thread=${ids.get('Puppy training')}` : '/?view=agent&tab=overview'
  // Leave first: the same URL with a `#thread=` hash would not load the app again.
  await page.goto('about:blank')
  await page.goto(`${base}${url}`, { waitUntil: 'load' })
  await page.addStyleTag({ content: STYLE })
  if (surface === 'picker') await page.locator('button[title^="Switch thread"]').click()
  await row(page, surface, 'Garden plan').waitFor({ timeout: 20_000 })
  await page.waitForTimeout(800)
}

async function shoot(page: Page, surface: Surface, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(300)
  const file = path.join(outDir, `${prefix}-thread-folders-${name}.png`)
  // Overview: the thread list only. The panels beside it show figures of the host machine.
  const box = surface === 'overview' ? await list(page, surface).boundingBox() : null
  const clip = box ? { x: 0, y: 0, width: box.x + box.width, height: box.y + box.height } : undefined
  // The header dropdown changes width as folders open: it must stay inside the window.
  if (surface === 'picker' && !baseline) {
    const panel = (await list(page, surface).boundingBox())!
    check(panel.x >= 0 && panel.x + panel.width <= page.viewportSize()!.width, `${name}: the dropdown is on screen`)
  }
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

/** The phone's Overview list shows a few rows: a drag starts from the top of it. */
const rewind = (page: Page, surface: Surface) => list(page, surface).evaluate((el) => el.scrollTo(0, 0))

/** Press a row's ⠿ grip and hold it at height `y`. */
async function dragTo(page: Page, p: Pointer, surface: Surface, label: string, y: number): Promise<void> {
  const grip = (await row(page, surface, label).locator('[data-drag-grip]').boundingBox())!
  await p.down(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await p.move(grip.x + grip.width / 2, y)
}

const middle = async (el: Locator): Promise<number> => {
  const box = (await el.boundingBox())!
  return box.y + box.height / 2
}

/** The ⋯ menu of a row. */
async function rowMenu(page: Page, surface: Surface, label: string): Promise<Locator> {
  const r = row(page, surface, label)
  await r.hover()
  await r.getByLabel('Thread actions').click()
  const menu = page.getByTestId('thread-actions-menu')
  await menu.waitFor()
  await menu.scrollIntoViewIfNeeded()
  return menu
}

// ── One width, one list ─────────────────────────────────────────────

async function drive(browser: Browser, width: Width, surface: Surface): Promise<void> {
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
    const other = await otherCtx.newPage()
    for (const p of [page, other]) {
      await p.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'wind-tunnel'))
    }
    const shot = (step: string) => shoot(page, surface, `${width}-${surface}-${step}`)
    const search = async (): Promise<void> => {
      if (surface !== 'overview') return
      await page.locator(SEARCH).fill('dog care')
      await page.waitForTimeout(300)
      await shot('11-search')
    }

    if (baseline) {
      await open(page, surface)
      await shot('01-list')
      await rowMenu(page, surface, 'Puppy training')
      await shot('03-thread-menu')
      await page.keyboard.press('Escape')
      await search()
      return
    }

    // Each round starts without folders; deleting one puts its chats back.
    for (const f of await folders()) await api('DELETE', `/api/thread-folders/${f.id}`)
    await open(other, surface)
    await open(page, surface)
    const pointer = touch ? finger(await ctx.newCDPSession(page)) : mouse(page)
    const otherShows = async (want: string[], step: string): Promise<void> => {
      const ok = await until(async () => (await shownFolders(other, surface)).join() === want.join())
      check(ok, `${what} ${step}: a second page shows ${want.join(', ') || 'no folder'}`)
      if (!ok) console.log(`    it shows ${(await shownFolders(other, surface)).join(', ')}`)
    }
    await shot('01-list')

    // A folder from the UI, one from the API.
    await page.getByRole('button', { name: '+ New folder', exact: true }).click()
    await page.getByLabel('New folder name').fill('Dogs')
    await shot('02-new-folder')
    await page.getByLabel('New folder name').press('Enter')
    check(await until(async () => !!(await folderNamed('Dogs'))), `${what}: "+ New folder" made Dogs`)
    await api('POST', '/api/thread-folders', { name: 'Garden' })
    await otherShows(['Dogs:0', 'Garden:0'], 'two folders')
    await api('PUT', `/api/threads/${ids.get('Garden plan')}/folder`, { folderId: (await folderNamed('Garden'))!.id })
    await otherShows(['Dogs:0', 'Garden:1'], 'filed through the API')

    // "+ New folder" opens the folder it makes; close it to drop on its row.
    if ((await folderToggle(page, surface, 'Dogs').getAttribute('aria-expanded')) === 'true') {
      await folderToggle(page, surface, 'Dogs').click()
    }

    // File from the ⋯ menu.
    const menu = await rowMenu(page, surface, 'Puppy training')
    await menu.getByRole('menuitem', { name: 'Move to folder…' }).click()
    await shot('03-thread-menu')
    await menu.getByText('Dogs').click()
    check(await until(() => isIn('Puppy training', 'Dogs')), `${what}: the ⋯ menu filed Puppy training`)
    await otherShows(['Dogs:1', 'Garden:1'], 'menu')

    // File by drag, onto the folder's row.
    await rewind(page, surface)
    await dragTo(page, pointer, surface, 'Vet visits', await middle(folderToggle(page, surface, 'Dogs')))
    await shot('04-drag-in')
    check(
      await folder(page, surface, 'Dogs').getByText('Move here').isVisible(),
      `${what}: the folder says "Move here"`
    )
    await pointer.up()
    check(await until(() => isIn('Vet visits', 'Dogs')), `${what}: a drag filed Vet visits`)
    await otherShows(['Dogs:2', 'Garden:1'], 'drag in')

    // A closed folder shows what its rows would: unread here, working further down.
    check(
      (await folderToggle(page, surface, 'Dogs').getAttribute('aria-expanded')) === 'false',
      `${what}: Dogs is closed`
    )
    if (surface === 'overview') {
      check(
        await folder(page, surface, 'Dogs').getByLabel('Unread messages').isVisible(),
        `${what}: the closed folder shows the unread dot`
      )
      await shot('05-closed-unread')
    }

    // Open it, and reorder inside it.
    await folderToggle(page, surface, 'Dogs').click()
    await row(page, surface, 'Vet visits').waitFor()
    const first = (await inside(page, surface, 'Dogs'))[0]!
    const second = (await inside(page, surface, 'Dogs'))[1]!
    await shot('06-open')
    await rewind(page, surface)
    const top = (await row(page, surface, first).boundingBox())!
    await dragTo(page, pointer, surface, second, top.y + 5)
    await pointer.up()
    check(
      await until(async () => (await inside(page, surface, 'Dogs')).join() === [second, first].join()),
      `${what}: a drag reorders inside the folder`
    )
    check(
      await until(async () => (await thread(second)).sortOrder! < (await thread(first)).sortOrder!),
      `${what}: the order inside the folder is stored`
    )

    // Drag out: above (or below) the folder's block takes the chat out.
    await rewind(page, surface)
    await dragTo(page, pointer, surface, 'Vet visits', await middle(row(page, surface, PINNED)))
    await shot('07-drag-out')
    check(
      await folder(page, surface, 'Dogs').getByText('Remove from folder').isVisible(),
      `${what}: the folder says "Remove from folder"`
    )
    check(
      await folder(page, surface, 'Dogs')
        .getByText('Dogs', { exact: true })
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
      `${what}: the folder's name still reads in full`
    )
    await pointer.up()
    check(await until(() => isIn('Vet visits', null)), `${what}: a drag took Vet visits out`)
    await otherShows(['Dogs:1', 'Garden:1'], 'drag out')

    // Back in, closed, with a chat that is working: also marks the folder of the open chat.
    await api('PUT', `/api/threads/${ids.get('Dog food')}/folder`, { folderId: (await folderNamed('Dogs'))!.id })
    await otherShows(['Dogs:2', 'Garden:1'], 'filed again')
    await folderToggle(page, surface, 'Dogs').click()
    await ask('Dog food', `folders-working-${width}-${surface}`, 'Two bags are left.', 8000)
    const mark =
      surface === 'overview'
        ? folder(page, surface, 'Dogs').getByTitle('Working')
        : folder(page, surface, 'Dogs').getByText('Working', { exact: true })
    check(await until(() => mark.isVisible()), `${what}: the closed folder shows that a chat is working`)
    if (surface === 'picker') {
      check(
        (await folder(page, surface, 'Dogs').locator('[data-folder-current]').count()) === 1,
        `${what}: the closed folder of the open chat is marked`
      )
    }
    await shot('08-closed-working')
    check(
      await until(async () => (await thread('Dog food')).agentStatus !== 'working', 45_000),
      `${what}: the turn ended`
    )

    // The folder's ⋯ menu: rename.
    await folder(page, surface, 'Dogs').getByLabel('Folder actions').click()
    await shot('09-folder-menu')
    await page.getByRole('menuitem', { name: 'Rename folder' }).click()
    await page.getByLabel('Folder name', { exact: true }).fill('Dog care')
    await page.getByLabel('Folder name', { exact: true }).press('Enter')
    check(await until(async () => !!(await folderNamed('Dog care'))), `${what}: the folder is renamed`)
    await otherShows(['Dog care:2', 'Garden:1'], 'rename')

    await search()
    if (surface === 'overview') {
      const found = (await rows(page, surface).locator('span.truncate.font-medium').allTextContents()).map((l) =>
        l.trim()
      )
      check(
        found.sort().join() === ['Dog food', 'Puppy training'].join(),
        `${what}: a search for the folder's name shows its chats (${found.join(', ')})`
      )
      await page.locator(SEARCH).fill('')
    }

    if (touch) {
      const view = VIEWPORTS[width].width
      const box = (await list(page, surface).boundingBox())!
      check(box.x >= 0 && box.x + box.width <= view, `${what}: the list fits the phone's width`)
    }

    // Delete: the chats stay, and the open one stays open.
    const url = page.url()
    await folder(page, surface, 'Dog care').getByLabel('Folder actions').click()
    await page.getByRole('menuitem', { name: 'Delete folder' }).click()
    await shot('10-delete-confirm')
    await page.getByTestId('folder-actions-menu').getByRole('button', { name: 'Delete folder' }).click()
    check(await until(async () => !(await folderNamed('Dog care'))), `${what}: the folder is deleted`)
    for (const label of ['Puppy training', 'Dog food']) {
      const t = await thread(label)
      check(!!t && !t.archived && !t.folderId, `${what}: ${label} stays, in the main list`)
    }
    await otherShows(['Garden:1'], 'delete')
    check(await until(() => row(page, surface, 'Puppy training').isVisible()), `${what}: its chats show again`)
    check(page.url() === url, `${what}: the open chat stays open`)
    await shot('12-deleted')
  } finally {
    await ctx.close()
    await otherCtx.close()
  }
}

finish(async () => {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  await seed()
  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    for (const width of ['desktop', 'mobile'] as const) {
      for (const surface of ['picker', 'overview'] as const) {
        console.log(`\n— ${width} ${surface}`)
        await drive(browser, width, surface)
      }
    }
  } finally {
    await browser.close()
  }
})
