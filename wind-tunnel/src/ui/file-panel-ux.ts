// UI lane: three file panel behaviours, at 1440x900 and on a phone (412x915).
//
//   1. Opening a file from the tree keeps the drawer open on a desktop (on a phone it closes: it covers
//      the tabs and the file).
//   2. A tab dragged before another changes the order of the open files: in the strip, on the server
//      (the thread's openFiles) and after a reload. The desktop drags with the mouse, the phone with a
//      finger that holds first (touch events through CDP).
//   3. Copy path: a right click on a tab or a tree file (desktop) opens a menu (tabs: only "Copy path"); a long
//      press on a tab or a tree file (phone) copies the absolute path. A recorder stands in for the clipboard.
//      "Path copied" shows. A long press on a tab does not reorder or select it.
//   4. An image and a video show a "Full screen" button that puts their frame in full screen
//      (document.fullscreenElement); the button turns into "Exit full screen". A file chip's image has
//      the button too.
//
//   ./wind-tunnel/run.sh --ui --ui-script file-panel-ux [--baseline]
//
// --baseline (a build without the change) takes the same screenshots and checks nothing.
//
// SAFETY: like the runner, it refuses the production port (lib.ts).

import { chromium, type Browser, type CDPSession, type Locator, type Page } from 'playwright-core'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { api, base, baseline, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

const FIXTURES = '/app/.wt-fixtures'
const ROOT = `${FIXTURES}/file-panel-ux`
const ORG_NAME = 'Files UX project'
const THREAD = 'Files UX thread'
const file = (name: string): string => `${ROOT}/${name}`

const composeFile = fileURLToPath(new URL('../../docker/docker-compose.yml', import.meta.url))
const compose = async (...args: string[]): Promise<void> => {
  await promisify(execFile)('docker', ['compose', '-f', composeFile, ...args], { timeout: 120_000 })
}

async function seed(): Promise<void> {
  const outer = await api('POST', '/api/orgs', { name: 'fixtures', path: FIXTURES })
  await api('POST', '/api/files/create', { project: FIXTURES, path: 'file-panel-ux', type: 'directory' })
  await api('DELETE', `/api/orgs/${outer.id}`)
  await api('POST', '/api/orgs', { name: ORG_NAME, path: ROOT })
  await api('PUT', '/api/files', { project: ROOT, path: 'notes-a.md', content: '# Notes A\n\nFirst file.\n' })
  await api('PUT', '/api/files', { project: ROOT, path: 'notes-b.md', content: '# Notes B\n\nSecond file.\n' })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swt-ux-'))
  const run = promisify(execFile)
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=800x500:rate=1',
    '-frames:v',
    '1',
    path.join(dir, 'pic.png')
  ])
  await run(
    'ffmpeg',
    ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=6'].concat([
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      path.join(dir, 'clip.mp4')
    ])
  )
  for (const name of ['pic.png', 'clip.mp4']) await compose('cp', path.join(dir, name), `sovereign:${file(name)}`)
}

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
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
    viewport: phone ? { width: 412, height: 915 } : { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light',
    isMobile: phone,
    hasTouch: phone
  })
  await ctx.addInitScript((name) => localStorage.setItem('sovereign:deviceName', name), `laptop-${kind}`)
  const page = await ctx.newPage()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(`${base}/#thread=${threadId}`, { waitUntil: 'load' })
  await ready(page)
  return { kind, page, errors, close: () => ctx.close() }
}

async function ready(page: Page): Promise<void> {
  await page.getByText(THREAD, { exact: true }).first().waitFor({ timeout: 20_000 })
  await page.addStyleTag({ content: STYLE })
  await page.waitForTimeout(600)
}

async function shoot(d: Device, name: string): Promise<void> {
  await d.page.evaluate(() => document.fonts.ready)
  await d.page.waitForTimeout(500)
  const target = path.join(outDir, `${prefix}-file-panel-ux-${d.kind}-${name}.png`)
  await d.page.screenshot({ path: target })
  console.log(`  📸 ${target}`)
}

const press = (d: Device, target: Locator): Promise<void> => (d.kind === 'phone' ? target.tap() : target.click())
const treeRow = (page: Page, name: string): Locator => page.locator(`[data-tree-path="${file(name)}"]`)
const drawerVisible = (page: Page): Promise<boolean> =>
  page.getByTestId('file-drawer').evaluate((el) => getComputedStyle(el).visibility === 'visible')

/** Pick a file in the tree. Opens the drawer first when it is shut. */
async function openFromTree(d: Device, name: string): Promise<void> {
  const { page } = d
  if (!(await drawerVisible(page))) await press(d, page.getByTestId('file-drawer-toggle'))
  await page.waitForTimeout(300)
  if (!(await treeRow(page, name).isVisible()))
    await press(d, page.locator('button').filter({ hasText: ORG_NAME }).last())
  await treeRow(page, name).waitFor({ timeout: 10_000 })
  await press(d, treeRow(page, name))
  await page.waitForTimeout(600)
}

const tabNames = (page: Page): Promise<string[]> =>
  page
    .locator('[data-file-tab]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-file-tab')!.split('/').pop()!))
const serverPaths = async (threadId: string): Promise<string[]> =>
  ((await api('GET', `/api/threads/${threadId}`)).thread.openFiles?.paths ?? []).map((p: string) => p.split('/').pop()!)

/** Drag a tab to `toX` (a mouse on a desktop; on a phone a finger that holds, then moves, through CDP). */
async function dragTab(d: Device, name: string, toX: number): Promise<void> {
  const b = (await d.page.locator(`[data-file-tab="${file(name)}"] [role=tab]`).boundingBox())!
  const y = b.y + b.height / 2
  const fromX = b.x + b.width / 2
  if (d.kind === 'desktop') {
    await d.page.mouse.move(fromX, y)
    await d.page.mouse.down()
    for (let i = 1; i <= 12; i++) await d.page.mouse.move(fromX + ((toX - fromX) * i) / 12, y)
    await d.page.waitForTimeout(100)
    await shoot(d, 'dragging')
    await d.page.mouse.up()
    return
  }
  const cdp = await d.page.context().newCDPSession(d.page)
  const touch = (type: string, x: number) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] })
  await touch('touchStart', fromX)
  await d.page.waitForTimeout(500)
  for (let i = 1; i <= 12; i++) await touch('touchMove', fromX + ((toX - fromX) * i) / 12)
  await d.page.waitForTimeout(100)
  await shoot(d, 'dragging')
  await touch('touchEnd', toX)
}

const fullscreenTag = (page: Page): Promise<string | null> =>
  page.evaluate(() => (document.fullscreenElement ? document.fullscreenElement.className : null))

/** Turn the phone: the viewport and screen orientation change as on a real rotation (CDP, so full screen stays on). */
async function rotate(d: Device, landscape: boolean): Promise<CDPSession> {
  const cdp = await d.page.context().newCDPSession(d.page)
  const [width, height] = landscape ? [915, 412] : [412, 915]
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: true,
    screenOrientation: landscape ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 }
  })
  await d.page.waitForFunction(([w]) => window.innerWidth === w, [width] as const)
  await d.page.waitForTimeout(500)
  return cdp
}

/** A screenshot at the rotated size: Playwright's own screenshot keeps its viewport, so take it through CDP. */
async function shootRotated(d: Device, cdp: CDPSession, name: string): Promise<void> {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
  const target = path.join(outDir, `${prefix}-file-panel-ux-${d.kind}-${name}.png`)
  fs.writeFileSync(target, Buffer.from(data, 'base64'))
  console.log(`  📸 ${target}`)
}

/** Replace the clipboard with a recorder: the wind tunnel serves http, where the real one does not exist. */
async function recordClipboard(page: Page): Promise<void> {
  // A string, not a function: the bundler's name helper does not exist in the page.
  await page.evaluate(`(() => {
    window.__copied = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (t) => { window.__copied.push(t); return Promise.resolve() } }
    })
  })()`)
}
const copied = (page: Page): Promise<string[]> => page.evaluate(() => (window as any).__copied)
const menuItems = (page: Page): Promise<string[]> =>
  page.locator('[data-testid=tree-context-menu] button').allTextContents()

/** A finger held on `target` for longer than the hold time, then lifted (touch events through CDP). */
async function longPress(d: Device, target: Locator): Promise<void> {
  const b = (await target.boundingBox())!
  const cdp = await d.page.context().newCDPSession(d.page)
  const point = { x: b.x + Math.min(b.width / 2, 60), y: b.y + b.height / 2 }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
  await d.page.waitForTimeout(600)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

async function showTreeRow(d: Device, name: string): Promise<void> {
  const { page } = d
  if (!(await drawerVisible(page))) await press(d, page.getByTestId('file-drawer-toggle'))
  await page.waitForTimeout(300)
  if (!(await treeRow(page, name).isVisible()))
    await press(d, page.locator('button').filter({ hasText: ORG_NAME }).last())
  await treeRow(page, name).waitFor({ timeout: 10_000 })
}

async function copyPathScene(d: Device): Promise<void> {
  const { page, kind } = d
  await recordClipboard(page)
  const tab = page.locator(`[data-file-tab="${file('notes-a.md')}"]`)
  const note = page.getByTestId('path-note')
  const menu = page.getByTestId('tree-context-menu')
  const tabsBefore = (await tabNames(page)).join()
  const activeTab = (): Promise<string | null> =>
    page.locator('[data-file-tab][data-active="true"]').getAttribute('data-file-tab')
  // Select the other tab first, so a copy that also selected the pressed tab would show.
  await page.locator(`[data-file-tab="${file('notes-b.md')}"] [role=tab]`).click()
  await page.waitForTimeout(300)
  const activeBefore = await activeTab()

  if (await drawerVisible(page)) await press(d, page.getByRole('button', { name: 'Close drawer' }).last())
  await page.waitForTimeout(300)
  if (kind === 'desktop') {
    await tab.click({ button: 'right' })
    await menu.waitFor({ timeout: 5_000 })
    check(
      (await menuItems(page)).join() === 'Copy path',
      `${kind}: a right click on a tab opens a menu with only Copy path`
    )
    await shoot(d, 'tab-menu')
    await page.getByRole('button', { name: 'Copy path' }).click()
  } else {
    await longPress(d, tab.locator('[role=tab]'))
  }
  check(
    await until(async () => (await copied(page)).join() === file('notes-a.md')),
    `${kind}: the tab's absolute path is on the clipboard (${(await copied(page)).join()})`
  )
  check(await until(async () => (await note.textContent()) === 'Path copied'), `${kind}: the tab shows "Path copied"`)
  await shoot(d, 'tab-copied')
  check((await tabNames(page)).join() === tabsBefore, `${kind}: copying from a tab leaves the order alone`)
  check((await activeTab()) === activeBefore, `${kind}: copying from a tab does not select it`)

  await showTreeRow(d, 'notes-b.md')
  await recordClipboard(page)
  await page.waitForTimeout(1600)
  if (kind === 'desktop') {
    await treeRow(page, 'notes-b.md').click({ button: 'right' })
    await menu.waitFor({ timeout: 5_000 })
    const items = await menuItems(page)
    check(
      items[0] === 'Copy path' && items.includes('Rename'),
      `${kind}: a right click on a tree file lists Copy path first (${items.join()})`
    )
    await shoot(d, 'tree-menu')
    await page.getByRole('button', { name: 'Copy path' }).click()
  } else {
    await longPress(d, treeRow(page, 'notes-b.md'))
  }
  check(
    await until(async () => (await copied(page)).join() === file('notes-b.md')),
    `${kind}: the tree file's absolute path is on the clipboard (${(await copied(page)).join()})`
  )
  check(await until(async () => (await note.textContent()) === 'Path copied'), `${kind}: the tree shows "Path copied"`)
  await shoot(d, 'tree-copied')
  if (kind === 'phone')
    check(await drawerVisible(page), `${kind}: a long press on a tree file does not open it (the drawer stays)`)
  if (await drawerVisible(page)) await press(d, page.getByRole('button', { name: 'Close drawer' }).last())
  await page.waitForTimeout(300)
}

async function scene(browser: Browser, kind: Kind): Promise<void> {
  console.log(`\n── ${kind} ──`)
  const thread = (await api('POST', '/api/threads', { label: THREAD })).thread.id
  const d = await openDevice(browser, kind, thread)
  const { page } = d

  // 1. Two files from the tree.
  await openFromTree(d, 'notes-a.md')
  await openFromTree(d, 'notes-b.md')
  await shoot(d, 'two-files')
  if (!baseline) {
    const open = await drawerVisible(page)
    check(open === (kind === 'desktop'), `${kind}: the drawer is ${open ? 'open' : 'shut'} after opening two files`)
    check((await tabNames(page)).join() === 'notes-a.md,notes-b.md', `${kind}: both files have a tab`)
  }

  // 2. Drag the second tab before the first.
  if (await drawerVisible(page)) await press(d, page.getByRole('button', { name: 'Close drawer' }).last())
  await page.waitForTimeout(300)
  const first = (await page.locator(`[data-file-tab="${file('notes-a.md')}"]`).boundingBox())!
  await dragTab(d, 'notes-b.md', first.x + 6)
  await page.waitForTimeout(500)
  await shoot(d, 'reordered')
  if (!baseline) {
    check(
      (await tabNames(page)).join() === 'notes-b.md,notes-a.md',
      `${kind}: dragging notes-b before notes-a reorders the strip (${(await tabNames(page)).join()})`
    )
    check(
      await until(async () => (await serverPaths(thread)).join() === 'notes-b.md,notes-a.md'),
      `${kind}: the thread's openFiles on the server has the new order (${(await serverPaths(thread)).join()})`
    )
    check(
      (await page.locator('[data-file-tab][data-active="true"]').getAttribute('data-file-tab')) === file('notes-b.md'),
      `${kind}: the dragged tab is still the shown one`
    )
    await page.reload({ waitUntil: 'load' })
    await ready(page)
    check(
      await until(async () => (await tabNames(page)).join() === 'notes-b.md,notes-a.md'),
      `${kind}: the order holds after a reload (${(await tabNames(page)).join()})`
    )
    // A click still selects.
    await press(d, page.locator(`[data-file-tab="${file('notes-a.md')}"] [role=tab]`))
    check(
      await until(
        async () =>
          (await page.locator('[data-file-tab][data-active="true"]').getAttribute('data-file-tab')) ===
          file('notes-a.md')
      ),
      `${kind}: a click on a tab still selects it`
    )
  }

  // 3. Copy path: a right click (desktop) or a long press (phone) on a tab and on a tree row.
  if (!baseline) await copyPathScene(d)

  // 4. Image and video: Full screen.
  for (const [name, selector] of [
    ['pic.png', 'img'],
    ['clip.mp4', 'video']
  ] as const) {
    await openFromTree(d, name)
    if (await drawerVisible(page)) await press(d, page.getByRole('button', { name: 'Close drawer' }).last())
    await page.locator(`[data-testid="file-content"] ${selector}`).first().waitFor({ timeout: 10_000 })
    await page.waitForTimeout(800)
    await shoot(d, name.split('.')[0]!)
    if (baseline) continue
    const button = page.getByTestId('fullscreen-toggle')
    check(await button.isVisible(), `${kind}: ${name} shows a Full screen button`)
    if (kind === 'phone') {
      // An emulated phone has the Fullscreen API in Chromium, so the same assertions hold.
      await button.tap()
    } else await button.click()
    check(
      await until(async () => (await fullscreenTag(page)) !== null),
      `${kind}: ${name} went full screen (document.fullscreenElement set)`
    )
    const inside = await page.evaluate((sel) => !!document.fullscreenElement?.querySelector(sel), selector)
    check(inside, `${kind}: the full screen element holds the ${selector}`)
    await shoot(d, `${name.split('.')[0]}-fullscreen`)
    if (kind === 'phone') {
      // Rotate while full screen: 412x915 -> 915x412 crosses the 768 px layout breakpoint, which must not end it.
      for (const landscape of [true, false]) {
        const turn = landscape ? 'landscape' : 'portrait again'
        const cdp = await rotate(d, landscape)
        check(
          await page.evaluate((sel) => !!document.fullscreenElement?.querySelector(sel), selector),
          `${kind}: ${name} stays full screen in ${turn}`
        )
        const fit = await page.evaluate((sel) => {
          const m = document.fullscreenElement?.querySelector(sel) as HTMLElement | null
          const r = m?.getBoundingClientRect()
          return m && r
            ? {
                fit: getComputedStyle(m).objectFit,
                w: Math.round(r.width),
                h: Math.round(r.height),
                vw: innerWidth,
                vh: innerHeight
              }
            : null
        }, selector)
        check(
          fit?.fit === 'contain' && fit.w === fit.vw && fit.h === fit.vh,
          `${kind}: ${name} is fitted to the ${turn} screen (${JSON.stringify(fit)})`
        )
        await shootRotated(d, cdp, `${name.split('.')[0]}-fullscreen-${landscape ? 'landscape' : 'portrait-again'}`)
      }
    }
    const label = await button.textContent()
    check(/Exit full screen/.test(label ?? ''), `${kind}: the button reads "${label}" while full screen`)
    await (kind === 'phone' ? button.tap() : button.click())
    check(await until(async () => (await fullscreenTag(page)) === null), `${kind}: the button leaves full screen`)
  }

  // A text file has no button.
  await openFromTree(d, 'notes-a.md')
  if (await drawerVisible(page)) await press(d, page.getByRole('button', { name: 'Close drawer' }).last())
  if (!baseline)
    check((await page.getByTestId('fullscreen-toggle').count()) === 0, `${kind}: a text file has no Full screen button`)

  check(d.errors.length === 0, `${kind}: no page errors ${d.errors.join(' | ')}`)
  await d.close()
}

async function chipScene(browser: Browser): Promise<void> {
  console.log('\n── file chip ──')
  const thread = (await api('POST', '/api/threads', { label: THREAD })).thread.id
  const d = await openDevice(browser, 'desktop', thread)
  const { page } = d
  const composer = page.locator('textarea').first()
  await composer.fill(`The picture is at ${file('pic.png')} for you`)
  await composer.press('Enter')
  const chip = page.locator(`.file-chip[data-file-path="${file('pic.png')}"]`).first()
  await chip.waitFor({ timeout: 30_000 })
  await chip.click()
  await page.locator('.file-chip-expanded img').waitFor({ timeout: 10_000 })
  await page.waitForTimeout(800)
  await shoot(d, 'chip-image')
  if (!baseline) {
    const button = page.locator('.file-chip-expanded [data-testid="fullscreen-toggle"]')
    check(await button.isVisible(), 'chip: the image panel shows a Full screen button')
    await button.click()
    check(await until(async () => (await fullscreenTag(page)) !== null), 'chip: the image went full screen')
    await shoot(d, 'chip-image-fullscreen')
    await button.click()
    check(await until(async () => (await fullscreenTag(page)) === null), 'chip: the button leaves full screen')
  }
  await d.close()
}

async function run(): Promise<void> {
  console.log(`${baseline ? 'Baseline' : 'Checking'}: ${base}`)
  await waitUntilSteady()
  await seed()
  const browser = await chromium.launch({ executablePath: process.env.SWT_CHROMIUM || undefined })
  try {
    await scene(browser, 'desktop')
    await scene(browser, 'phone')
    await chipScene(browser)
  } finally {
    await browser.close()
  }
}

finish(run)
