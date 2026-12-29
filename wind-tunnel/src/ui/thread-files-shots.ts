// UI lane: a thread's open files and the file view's one header row, in a browser.
//
// Makes an org root with a few test files, seeds two threads, opens three files
// by clicking in the tree and takes screenshots at 1440x900 and 390x844. It
// asserts what unit tests cannot see: that the phone's file view has one row
// above the file, that the open files scroll sideways with the shown one in
// view, that the view picker sits at the right of the drawer's header, that the
// actions menu works, and that two browser contexts on one thread (two devices)
// show the same open files, live and after a reload, without dropping a draft.
//
//   ./wind-tunnel/run.sh --ui --ui-script thread-files-shots [--baseline]
//
// --baseline (a build without the change) shoots the same scenes that build can
// show, and checks nothing.
//
// SAFETY: like the runner, it refuses the production port (lib.ts).

import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'

import { api, base, baseline, check, finish, outDir, prefix, sleep, until, waitUntilSteady } from './lib.js'

/** A directory the image already has (sovereign.Dockerfile); the test files go below it. */
const FIXTURES = '/app/.wt-fixtures'
const ROOT = `${FIXTURES}/thread-files`
const ORG_NAME = 'Demo project'
const FILES: Record<string, string> = {
  'release-checklist.md': `# Release checklist

- [x] Migration notes drafted
- [x] End-to-end suite passed
- [ ] Tag the release
- [ ] Announce it

## Notes

The renamed setting reads an older value once, then rewrites it. Check the
log after the first start.
`,
  'migration-notes.md': `# Migration notes

The setting \`timeout\` is now \`requestTimeout\`. An older value is still read.
`,
  'greeting.ts': `export function greeting(name: string): string {
  return \`Hello, \${name}.\`
}
`,
  'travel-plan.md': `# Travel plan

Take the morning train. The ticket is saved.
`
}
const file = (name: string): string => `${ROOT}/${name}`
/** The three files opened, in tab order; the last is the one shown. */
const OPENED = ['release-checklist.md', 'migration-notes.md', 'greeting.ts']

/** The test files in a directory of their own, which becomes an org root (a root of the file tree). */
async function seedFiles(): Promise<void> {
  const outer = await api('POST', '/api/orgs', { name: 'fixtures', path: FIXTURES })
  await api('POST', '/api/files/create', { project: FIXTURES, path: 'thread-files', type: 'directory' })
  await api('DELETE', `/api/orgs/${outer.id}`)
  await api('POST', '/api/orgs', { name: ORG_NAME, path: ROOT })
  for (const [name, content] of Object.entries(FILES)) {
    await api('PUT', '/api/files', { project: ROOT, path: name, content })
  }
}

const createThread = async (label: string): Promise<string> => (await api('POST', '/api/threads', { label })).thread.id

const serverFiles = async (threadId: string): Promise<{ paths: string[]; active: string | null } | undefined> =>
  (await api('GET', `/api/threads/${threadId}`)).thread.openFiles

// ── The page ──────────────────────────────────────────────────────────────

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
.monaco-editor, .monaco-editor * { font-family: "DejaVu Sans Mono", monospace !important; }
button[title^="all services"], button[title^="service "] { visibility: hidden !important; }
`

type Kind = 'desktop' | 'phone'

interface Device {
  kind: Kind
  page: Page
  errors: string[]
  close(): Promise<void>
}

async function openDevice(browser: Browser, kind: Kind, threadId: string): Promise<Device> {
  const phone = kind === 'phone'
  const ctx = await browser.newContext({
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
    isMobile: phone,
    hasTouch: phone,
    acceptDownloads: true
  })
  await ctx.addInitScript((name) => localStorage.setItem('sovereign:deviceName', name), `laptop-${kind}`)
  const page = await ctx.newPage()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(`${base}/#thread=${threadId}`, { waitUntil: 'load' })
  await ready(page)
  return { kind, page, errors, close: () => ctx.close() }
}

/** The app is up with the thread's name in its header. */
async function ready(page: Page): Promise<void> {
  await page.getByText('Release planning', { exact: true }).first().waitFor({ timeout: 20_000 })
  await page.addStyleTag({ content: STYLE })
  await page.waitForTimeout(600)
}

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(500)
  const target = path.join(outDir, `${prefix}-thread-files-${name}.png`)
  await page.screenshot({ path: target })
  console.log(`  📸 ${target}`)
}

/** Click on a desktop, tap on a phone. */
const press = (d: Device, target: Locator): Promise<void> => (d.kind === 'phone' ? target.tap() : target.click())

const treeRow = (page: Page, name: string): Locator => page.locator(`[data-tree-path="${file(name)}"]`)
const rootRow = (page: Page): Locator => page.locator('button').filter({ hasText: ORG_NAME }).last()

const drawerToggle = (page: Page): Locator => page.getByTestId('file-drawer-toggle')

/** Open the file drawer if it is shut (the toggle's aria-expanded says which). */
async function openDrawer(d: Device): Promise<void> {
  const toggle = drawerToggle(d.page)
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await press(d, toggle)
}

/** Shut the file drawer if it is open: a desktop drawer stays open over the file until its toggle closes it. */
async function closeDrawer(d: Device): Promise<void> {
  const toggle = drawerToggle(d.page)
  if ((await toggle.getAttribute('aria-expanded')) === 'true') await press(d, toggle)
  await d.page.waitForTimeout(300)
}

/** Pick a file in the tree: from the drawer (the old phone build: from the tree that fills the view). */
async function openFromTree(d: Device, name: string): Promise<void> {
  const { page } = d
  // A desktop drawer stays open after a file opens (drawerAfterOpen), so the toggle would close it: open it only when shut.
  if (!baseline) await openDrawer(d)
  else if (d.kind === 'desktop') await press(d, page.locator('button[title="Show files"]'))
  else if (await page.locator('button[title="Back to files"]').isVisible())
    await press(d, page.locator('button[title="Back to files"]'))
  await page.waitForTimeout(300)
  if (!(await treeRow(page, name).isVisible())) await press(d, rootRow(page))
  await treeRow(page, name).waitFor({ timeout: 10_000 })
  await press(d, treeRow(page, name))
  await page.waitForTimeout(600)
}

/** The phone's workspace over the whole screen. */
async function workspaceFull(d: Device): Promise<void> {
  await d.page
    .getByTestId('split-handle')
    .getByRole('button', { name: /Hide chat/ })
    .tap()
  await d.page.waitForTimeout(600)
}

// ── What the new header shows ─────────────────────────────────────────────

const tabs = (page: Page): Locator => page.locator('[data-file-tab]')
const tab = (page: Page, name: string): Locator => page.locator(`[data-file-tab="${file(name)}"]`)
const tabNames = (page: Page): Promise<string[]> =>
  tabs(page).evaluateAll((els) => els.map((el) => el.getAttribute('data-file-tab')!.split('/').pop()!))
const shownTab = async (page: Page): Promise<string | null> => {
  const el = page.locator('[data-file-tab][data-active="true"]')
  if ((await el.count()) !== 1) return null
  return (await el.getAttribute('data-file-tab'))!.split('/').pop()!
}
/** The file view's text, whichever way it renders. */
const content = (page: Page): Locator => page.getByTestId('file-content')

async function expectFiles(d: Device, names: string[], shown: string | null, when: string): Promise<void> {
  const same = await until(
    async () => (await tabNames(d.page)).join() === names.join() && (await shownTab(d.page)) === shown
  )
  check(
    same,
    `${when}: ${d.kind} shows [${(await tabNames(d.page)).join(', ')}] with ${await shownTab(d.page)}` +
      (same ? '' : ` (expected [${names.join(', ')}] with ${shown})`)
  )
}

const box = async (target: Locator) => {
  const b = await target.boundingBox()
  if (!b) throw new Error(`no box for ${target}`)
  return b
}

/** One row above the file: the header starts where the workspace starts, and the file right under it. */
async function expectOneRow(d: Device, when: string): Promise<void> {
  const pane = await box(d.page.getByTestId('split-workspace'))
  const header = await box(d.page.getByTestId('file-header'))
  const body = await box(content(d.page))
  check(
    Math.abs(header.y - pane.y) <= 1,
    `${when}: no row above the file header (${header.y - pane.y} px between pane and header)`
  )
  check(
    Math.abs(body.y - (header.y + header.height)) <= 1,
    `${when}: the file starts right under the header (${Math.round(body.y - header.y - header.height)} px between)`
  )
  check(header.height <= 48, `${when}: the header is one row (${Math.round(header.height)} px high)`)
  check((await d.page.getByTestId('view-row').count()) === 0, `${when}: no separate view row`)
}

/** The shown file's tab lies inside the visible part of the strip. */
async function expectShownTabInView(d: Device, when: string): Promise<void> {
  const inView = await until(async () => {
    const strip = await box(d.page.getByTestId('file-tabs'))
    const active = await box(d.page.locator('[data-file-tab][data-active="true"]'))
    return active.x >= strip.x - 1 && active.x + active.width <= strip.x + strip.width + 1
  })
  check(inView, `${when}: the shown file's tab is in view`)
}

/** Everything the row holds lies on the screen, without overlap. */
async function expectNoOverlap(d: Device, ids: string[], when: string): Promise<void> {
  const boxes = []
  for (const id of ids) boxes.push(await box(d.page.getByTestId(id)))
  const width = d.page.viewportSize()!.width
  const ok = boxes.every(
    (b, i) =>
      b.x >= 0 && b.x + b.width <= width + 0.5 && (i === 0 || b.x >= boxes[i - 1]!.x + boxes[i - 1]!.width - 0.5)
  )
  check(ok, `${when}: ${ids.join(', ')} sit side by side on the screen`)
}

// ── Scenes ────────────────────────────────────────────────────────────────

async function before(browser: Browser, thread: string): Promise<void> {
  const desktop = await openDevice(browser, 'desktop', thread)
  for (const name of OPENED) await openFromTree(desktop, name)
  await shoot(desktop.page, 'desktop')
  await desktop.close()

  const phone = await openDevice(browser, 'phone', thread)
  for (const name of OPENED) await openFromTree(phone, name)
  await shoot(phone.page, 'phone')
  await workspaceFull(phone)
  await shoot(phone.page, 'phone-full')
  await press(phone, phone.page.getByRole('button', { name: 'Files ▾' }))
  await shoot(phone.page, 'phone-view-menu')
  await press(phone, phone.page.getByRole('button', { name: 'Files ▾' }))
  await press(phone, phone.page.locator('button[title="Back to files"]'))
  await shoot(phone.page, 'phone-drawer')
  await phone.close()
}

async function after(browser: Browser, thread: string, other: string): Promise<void> {
  // ── The desktop opens three files; the thread holds them. ──
  const desktop = await openDevice(browser, 'desktop', thread)
  for (const name of OPENED) await openFromTree(desktop, name)
  // The drawer stays open on a desktop; the header checks and the shot want the file in view.
  await closeDrawer(desktop)
  await expectFiles(desktop, OPENED, 'greeting.ts', 'after opening three files')
  const stored = await serverFiles(thread)
  check(
    JSON.stringify(stored) === JSON.stringify({ paths: OPENED.map(file), active: file('greeting.ts') }),
    `the thread holds the open files (${JSON.stringify(stored)})`
  )
  await expectOneRow(desktop, 'desktop')
  await expectNoOverlap(desktop, ['file-drawer-toggle', 'file-tabs', 'file-actions', 'view-picker'], 'desktop')
  // The view picker ends the header row, inside it, at the right edge of the workspace.
  const deskHeader = await box(desktop.page.getByTestId('file-header'))
  const deskPicker = await box(desktop.page.getByTestId('view-picker'))
  check(
    deskPicker.x + deskPicker.width <= deskHeader.x + deskHeader.width + 0.5 &&
      deskHeader.x + deskHeader.width - (deskPicker.x + deskPicker.width) <= 12,
    'desktop: the view picker is the right-most item of the file header'
  )
  await shoot(desktop.page, 'desktop')
  await press(desktop, desktop.page.getByTestId('view-picker'))
  check(
    (await desktop.page.getByRole('menuitem', { name: 'Review', exact: true }).count()) === 1,
    'desktop: the picker menu offers Review'
  )
  await shoot(desktop.page, 'desktop-view-menu')
  await press(desktop, desktop.page.getByRole('menuitem', { name: 'Review', exact: true }))
  check(await until(() => desktop.page.getByTestId('review-top-row').isVisible()), 'desktop: Review has a top row')
  const topRow = await box(desktop.page.getByTestId('review-top-row'))
  const reviewPicker = await box(desktop.page.getByTestId('view-picker'))
  check(
    Math.abs(topRow.height - deskHeader.height) <= 1 &&
      topRow.x + topRow.width - (reviewPicker.x + reviewPicker.width) <= 12,
    'desktop: the review top row is as high as the file header and ends in the view picker'
  )
  check((await desktop.page.getByTestId('file-header').count()) === 0, 'desktop: the Review view has no file header')
  await shoot(desktop.page, 'desktop-review')
  await press(desktop, desktop.page.getByTestId('view-picker'))
  await press(desktop, desktop.page.getByRole('menuitem', { name: 'Files', exact: true }))
  await expectFiles(desktop, OPENED, 'greeting.ts', 'back from Review')

  // ── Another device on the same thread. ──
  const phone = await openDevice(browser, 'phone', thread)
  await expectFiles(phone, OPENED, 'greeting.ts', 'a second device')
  await expectOneRow(phone, 'phone')
  await expectNoOverlap(phone, ['file-drawer-toggle', 'file-tabs', 'file-actions-button'], 'phone')
  await expectShownTabInView(phone, 'phone')
  const strip = await phone.page.getByTestId('file-tabs').evaluate((el) => [el.scrollWidth, el.clientWidth])
  check(strip[0]! > strip[1]!, `phone: the open files scroll sideways (${strip[0]} px in ${strip[1]} px)`)
  await shoot(phone.page, 'phone')
  await workspaceFull(phone)
  await expectOneRow(phone, 'phone, workspace full')
  await shoot(phone.page, 'phone-full')

  // A swipe along the files scrolls them and leaves the view alone.
  const cdp = await phone.page.context().newCDPSession(phone.page)
  const row = await box(phone.page.getByTestId('file-tabs'))
  const y = row.y + row.height / 2
  const scrolled = () => phone.page.getByTestId('file-tabs').evaluate((el) => el.scrollLeft)
  const from = await scrolled()
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: row.x + 20, y }] })
  for (let i = 1; i <= 10; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: row.x + 20 + i * 24, y }] })
    await sleep(20)
  }
  await sleep(150)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await sleep(500)
  check((await scrolled()) < from, `phone: a swipe scrolls the files (${from} → ${await scrolled()})`)
  check((await phone.page.getByTestId('file-header').count()) === 1, 'phone: the swipe leaves the Files view up')

  // ── The drawer, with the view picker at the right of its header. ──
  await phone.page
    .getByTestId('split-handle')
    .getByRole('button', { name: /Show chat/ })
    .tap()
  await phone.page.waitForTimeout(600)
  await press(phone, phone.page.getByTestId('file-drawer-toggle'))
  const drawer = phone.page.getByTestId('file-drawer')
  await treeRow(phone.page, 'greeting.ts').waitFor({ timeout: 10_000 })
  const drawerBox = await box(drawer)
  const picker = await box(phone.page.getByTestId('view-picker'))
  check(
    picker.x + picker.width / 2 > drawerBox.x + drawerBox.width / 2 && picker.y - drawerBox.y < 12,
    'phone: the view picker is at the right of the drawer header'
  )
  await shoot(phone.page, 'phone-drawer')
  await press(phone, phone.page.getByTestId('view-picker'))
  await shoot(phone.page, 'phone-drawer-views')
  await press(phone, phone.page.getByRole('menuitem', { name: 'Review', exact: true }))
  check(
    await until(() => phone.page.getByTestId('view-row').isVisible()),
    'phone: Review keeps a row with the view picker'
  )
  check((await phone.page.getByTestId('file-header').count()) === 0, 'phone: the Review view has no file header')
  await shoot(phone.page, 'phone-review')
  await press(phone, phone.page.getByTestId('view-picker'))
  await press(phone, phone.page.getByRole('menuitem', { name: 'Files', exact: true }))
  await expectFiles(phone, OPENED, 'greeting.ts', 'back from Review')

  // ── The actions menu. ──
  await press(phone, phone.page.getByTestId('file-actions-button'))
  const menu = phone.page.getByTestId('file-actions-menu')
  for (const item of ['Download', 'View', 'Edit']) {
    check(await menu.getByText(item, { exact: true }).isVisible(), `phone: the menu offers ${item}`)
  }
  await shoot(phone.page, 'phone-menu')
  const [download] = await Promise.all([
    phone.page.waitForEvent('download', { timeout: 10_000 }),
    press(phone, menu.getByText('Download', { exact: true }))
  ])
  check(download.suggestedFilename() === 'greeting.ts', `phone: Download saves ${download.suggestedFilename()}`)
  check((await menu.count()) === 0, 'phone: picking an item closes the menu')

  // ── Live changes, both ways. ──
  await press(phone, tab(phone.page, 'release-checklist.md').getByRole('tab'))
  await expectFiles(desktop, OPENED, 'release-checklist.md', 'live, after the phone switched file')
  check(
    await until(() => content(desktop.page).getByText('Release checklist').first().isVisible()),
    'live: the desktop shows that file'
  )
  // An inactive tab shows its close button on hover.
  await tab(desktop.page, 'migration-notes.md').hover()
  await tab(desktop.page, 'migration-notes.md')
    .getByRole('button', { name: /^Close/ })
    .click()
  const two = ['release-checklist.md', 'greeting.ts']
  await expectFiles(phone, two, 'release-checklist.md', 'live, after the desktop closed a file')

  // ── After a reload. ──
  await phone.page.reload({ waitUntil: 'load' })
  await ready(phone.page)
  await expectFiles(phone, two, 'release-checklist.md', 'after a reload')

  // ── An unsaved draft stays on screen while another device moves on. ──
  await desktop.page.getByTestId('file-actions').getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = desktop.page.locator('.monaco-editor .view-lines')
  await editor.waitFor({ timeout: 20_000 })
  await editor.click()
  await desktop.page.keyboard.press('Control+End')
  await desktop.page.keyboard.type('Draft line, not saved yet.')
  await expectFiles(desktop, two, 'release-checklist.md', 'while editing')
  check(
    await until(() => tab(desktop.page, 'release-checklist.md').getByTitle('Unsaved changes').isVisible()),
    'draft: the tab shows the unsaved dot'
  )
  await press(phone, tab(phone.page, 'greeting.ts').getByRole('tab'))
  check(
    await until(async () => (await serverFiles(thread))?.active === file('greeting.ts')),
    'draft: the thread moved to the phone’s file'
  )
  await sleep(1500)
  await expectFiles(desktop, two, 'release-checklist.md', 'draft, after the phone switched file')
  check(/Draft\s+line,\s+not\s+saved\s+yet\./.test(await editor.innerText()), 'draft: the desktop keeps the draft')
  // On touch only the active tab has a close button: select the file, then close it.
  check(
    !(await tab(phone.page, 'release-checklist.md')
      .getByRole('button', { name: /^Close/ })
      .isVisible()),
    'phone: an inactive tab shows no close button'
  )
  await press(phone, tab(phone.page, 'release-checklist.md').getByRole('tab'))
  await press(phone, tab(phone.page, 'release-checklist.md').getByRole('button', { name: /^Close/ }))
  await sleep(1500)
  await expectFiles(
    desktop,
    ['greeting.ts', 'release-checklist.md'],
    'release-checklist.md',
    'draft, after the phone closed that file'
  )
  await shoot(desktop.page, 'desktop-held-draft')
  await desktop.page.keyboard.press('Control+s')
  check(
    await until(async () =>
      (await api('GET', `/api/files/read?path=${encodeURIComponent(file('release-checklist.md'))}`)).content.includes(
        'Draft line, not saved yet.'
      )
    ),
    'draft: Ctrl+S saves it'
  )

  // ── Each thread has its own files. ──
  await phone.page.evaluate((id) => (location.hash = `thread=${id}`), other)
  await expectFiles(phone, [], null, 'on a thread with no files')
  await shoot(phone.page, 'phone-empty')
  await openFromTree(phone, 'travel-plan.md')
  await expectFiles(phone, ['travel-plan.md'], 'travel-plan.md', 'after opening a file there')
  await phone.page.evaluate((id) => (location.hash = `thread=${id}`), thread)
  await expectFiles(phone, ['greeting.ts'], 'greeting.ts', 'back on the first thread')

  // ── Edit on the phone, saving from the menu. ──
  await press(phone, phone.page.getByTestId('file-actions-button'))
  await press(phone, phone.page.getByTestId('file-actions-menu').getByText('Edit', { exact: true }))
  await phone.page.locator('.monaco-editor .view-lines').waitFor({ timeout: 20_000 })
  await phone.page.locator('.monaco-editor .view-lines').tap()
  await phone.page.keyboard.type('// edited on the phone\n')
  await press(phone, phone.page.getByTestId('file-actions-button'))
  await shoot(phone.page, 'phone-menu-edit')
  await press(phone, phone.page.getByTestId('file-actions-menu').getByText('Save', { exact: true }))
  check(
    await until(async () =>
      (await api('GET', `/api/files/read?path=${encodeURIComponent(file('greeting.ts'))}`)).content.includes(
        'edited on the phone'
      )
    ),
    'phone: Save in the menu saves'
  )

  for (const d of [desktop, phone]) {
    check(d.errors.length === 0, `${d.kind}: no page errors ${d.errors.join(' | ')}`)
    await d.close()
  }
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  await seedFiles()
  const other = await createThread('Travel plans')
  const thread = await createThread('Release planning')

  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    await (baseline ? before(browser, thread) : after(browser, thread, other))
  } finally {
    await browser.close()
  }
}

finish(run)
