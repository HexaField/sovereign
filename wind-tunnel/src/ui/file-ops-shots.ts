// UI lane: the file tree's New file, New folder, Rename, Delete and Upload, at 1440x900 and on a phone (412x915).
//
//   1. New file (the drawer header's button): a name box in the tree; a taken name is refused in place; Enter makes
//      the file and opens it.
//   2. New folder (the header's button), beside the picked file.
//   3. Rename in place: F2 on a desktop, the row's "⋯" menu on a phone. The open tab follows the new name.
//   4. Upload through the picker into the picked folder (progress shows on a slowed network), then the same name
//      again: the clash dialog, "Keep both".
//   5. Upload by dropping a file from the computer on a folder row, which lights up.
//   6. Delete: the Delete key on a desktop, the "⋯" menu on a phone; the dialog names the item (a folder says its
//      contents go too). The open tab closes.
//
//   ./wind-tunnel/run.sh --ui --ui-script file-ops-shots [--baseline]
//
// --baseline (a build without the change) takes the opening screenshot and checks nothing.
//
// SAFETY: like the runner, it refuses the production port (lib.ts).

import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import path from 'node:path'
import { api, base, baseline, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

const FIXTURES = '/app/.wt-fixtures'
const ROOT = `${FIXTURES}/file-ops`
const ORG_NAME = 'File ops project'
const THREAD = 'File ops thread'
const file = (rel: string): string => `${ROOT}/${rel}`

async function seed(): Promise<void> {
  const outer = await api('POST', '/api/orgs', { name: 'fixtures', path: FIXTURES })
  await api('POST', '/api/files/create', { project: FIXTURES, path: 'file-ops', type: 'directory' })
  await api('DELETE', `/api/orgs/${outer.id}`)
  await api('POST', '/api/orgs', { name: ORG_NAME, path: ROOT })
  await api('PUT', '/api/files', { project: ROOT, path: 'notes.md', content: '# Notes\n\nA seeded file.\n' })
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
  await page.getByText(THREAD, { exact: true }).first().waitFor({ timeout: 20_000 })
  await page.addStyleTag({ content: STYLE })
  await page.waitForTimeout(600)
  return { kind, page, errors, close: () => ctx.close() }
}

async function shoot(d: Device, name: string): Promise<void> {
  await d.page.evaluate(() => document.fonts.ready)
  await d.page.waitForTimeout(400)
  const target = path.join(outDir, `${prefix}-file-ops-${d.kind}-${name}.png`)
  await d.page.screenshot({ path: target })
  console.log(`  📸 ${target}`)
}

const press = (d: Device, target: Locator): Promise<void> => (d.kind === 'phone' ? target.tap() : target.click())
const treeRow = (page: Page, rel: string): Locator => page.locator(`[data-tree-path="${file(rel)}"]`)
const drawerVisible = (page: Page): Promise<boolean> =>
  page.getByTestId('file-drawer').evaluate((el) => getComputedStyle(el).visibility === 'visible')
const nameInput = (page: Page): Locator => page.getByTestId('tree-name-input')
const tabNames = (page: Page): Promise<string[]> =>
  page.locator('[data-file-tab]').evaluateAll((els) => els.map((el) => el.getAttribute('data-file-tab')!))
const exists = async (abs: string): Promise<boolean> =>
  ((await api<{ files: string[] }>('POST', '/api/files/exists', { paths: [abs] })).files ?? []).includes(abs)
const listed = async (rel: string): Promise<string[]> =>
  (
    await api<{ name: string }[]>(
      'GET',
      `/api/files/tree?project=${encodeURIComponent(ROOT)}&path=${encodeURIComponent(rel)}`
    )
  ).map((n) => n.name)
const readFile = (abs: string) =>
  api<{ content: string; size: number }>('GET', `/api/files/read?path=${encodeURIComponent(abs)}`)
const read = async (abs: string): Promise<string> => (await readFile(abs)).content
/** The size on disk (the preview read may cut a big file's content short). */
const sizeOf = async (abs: string): Promise<number> => (await readFile(abs)).size

/** Open the drawer with the project's root expanded. */
async function showTree(d: Device): Promise<void> {
  const { page } = d
  if (!(await drawerVisible(page))) await press(d, page.getByTestId('file-drawer-toggle'))
  await page.waitForTimeout(300)
  if (!(await treeRow(page, 'notes.md').isVisible())) await press(d, page.locator(`[data-tree-root="${ROOT}"]`))
  await treeRow(page, 'notes.md').waitFor({ timeout: 10_000 })
}

/** Type a name in the tree's name box and press Enter. */
async function enterName(page: Page, name: string): Promise<void> {
  await nameInput(page).fill(name)
  await nameInput(page).press('Enter')
}

/** Open a row's menu: a right click on a desktop, its "⋯" on a phone. Then pick `item`. */
async function rowMenu(d: Device, rel: string, item: string): Promise<void> {
  const { page } = d
  const name = rel.split('/').pop()!
  if (d.kind === 'phone') await page.getByRole('button', { name: `More actions for ${name}` }).tap()
  else await treeRow(page, rel).click({ button: 'right' })
  const menu = page.getByTestId('tree-context-menu')
  await menu.waitFor({ timeout: 5_000 })
  await press(d, menu.getByRole('button', { name: item, exact: true }))
}

/** Drop `name` from the computer on a row (a synthetic DataTransfer: Playwright cannot drag from the OS). */
async function dropOn(page: Page, rel: string, name: string, content: string, stage: 'over' | 'drop'): Promise<void> {
  // A string, not a function: the bundler's name helper does not exist in the page.
  await page.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(`[data-tree-path="${file(rel)}"]`)})
    const dt = new DataTransfer()
    dt.items.add(new File([${JSON.stringify(content)}], ${JSON.stringify(name)}, { type: 'text/plain' }))
    const fire = (type) => row.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }))
    fire('dragenter')
    fire('dragover')
    if (${JSON.stringify(stage)} === 'drop') fire('drop')
  })()`)
}

async function scene(browser: Browser, kind: Kind): Promise<void> {
  console.log(`\n── ${kind} ──`)
  const thread = (await api('POST', '/api/threads', { label: THREAD })).thread.id
  const d = await openDevice(browser, kind, thread)
  const { page } = d
  const header = (name: string) => page.getByTestId(`tree-${name}`)

  await showTree(d)
  await shoot(d, 'tree')
  if (baseline) return void (await d.close())

  check(
    (await header('new-file').isVisible()) &&
      (await header('new-folder').isVisible()) &&
      (await header('upload').isVisible()),
    `${kind}: the tree's header shows New file, New folder and Upload`
  )

  // 1. New file beside the picked notes.md (the root): a taken name first.
  await press(d, treeRow(page, 'notes.md'))
  await showTree(d)
  await press(d, header('new-file'))
  await nameInput(page).waitFor({ timeout: 5_000 })
  check(await nameInput(page).evaluate((el) => el === document.activeElement), `${kind}: the name box has the focus`)
  await shoot(d, 'new-file')
  await enterName(page, 'notes.md')
  const error = page.getByTestId('tree-name-error')
  check(
    await until(async () => (await error.textContent()) === '“notes.md” already exists'),
    `${kind}: a taken name is refused in place (${await error.textContent().catch(() => '')})`
  )
  await shoot(d, 'name-taken')
  await enterName(page, 'plan.md')
  check(await until(() => exists(file('plan.md'))), `${kind}: plan.md is made on the server`)
  check(
    await until(async () => (await tabNames(page)).includes(file('plan.md'))),
    `${kind}: the new file opens in a tab (${(await tabNames(page)).join()})`
  )
  await showTree(d)
  check(await until(() => treeRow(page, 'plan.md').isVisible()), `${kind}: plan.md shows in the tree`)
  await shoot(d, 'file-made')

  // 2. New folder: beside the picked plan.md, so in the root.
  await press(d, header('new-folder'))
  await nameInput(page).waitFor({ timeout: 5_000 })
  await enterName(page, 'drafts')
  check(
    await until(async () => (await listed('')).includes('drafts')),
    `${kind}: the folder drafts is made in the root (${(await listed('')).join()})`
  )
  check(await until(() => treeRow(page, 'drafts').isVisible()), `${kind}: drafts shows in the tree`)
  await shoot(d, 'folder-made')

  // 3. Rename plan.md: F2 on a desktop, the "⋯" menu on a phone.
  if (kind === 'desktop') {
    await treeRow(page, 'plan.md').click()
    await treeRow(page, 'plan.md').press('F2')
  } else await rowMenu(d, 'plan.md', 'Rename')
  await nameInput(page).waitFor({ timeout: 5_000 })
  const picked = await nameInput(page).evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])
  check(picked.join() === '0,4', `${kind}: the rename box picks the name before the extension (${picked.join()})`)
  await shoot(d, 'rename')
  await enterName(page, 'roadmap.md')
  check(await until(() => exists(file('roadmap.md'))), `${kind}: plan.md is renamed roadmap.md on the server`)
  check(!(await exists(file('plan.md'))), `${kind}: plan.md is gone`)
  check(
    await until(async () => {
      const tabs = await tabNames(page)
      return tabs.includes(file('roadmap.md')) && !tabs.includes(file('plan.md'))
    }),
    `${kind}: the open tab follows the rename (${(await tabNames(page)).join()})`
  )
  await showTree(d)
  check(await until(() => treeRow(page, 'roadmap.md').isVisible()), `${kind}: roadmap.md shows in the tree`)
  await shoot(d, 'renamed')

  // 4. Upload through the picker into drafts (picked), slowed so the progress shows.
  await press(d, treeRow(page, 'drafts'))
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: 256 * 1024
  })
  const picker = page.getByTestId('tree-upload-input')
  const big = Buffer.alloc(1536 * 1024, 'x')
  await picker.setInputFiles([{ name: 'report.txt', mimeType: 'text/plain', buffer: big }])
  const status = page.getByTestId('tree-upload-status')
  check(
    await until(async () => /^Uploading report\.txt… \d+%/.test((await status.first().textContent()) ?? ''), 5_000),
    `${kind}: the upload shows its progress (${await status
      .first()
      .textContent()
      .catch(() => '')})`
  )
  await shoot(d, 'uploading')
  check(await until(() => exists(file('drafts/report.txt')), 30_000), `${kind}: report.txt arrives in drafts`)
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1
  })
  check(await until(async () => (await status.count()) === 0), `${kind}: the progress line goes when done`)
  check((await sizeOf(file('drafts/report.txt'))) === big.length, `${kind}: report.txt holds every byte`)
  check(await until(() => treeRow(page, 'drafts/report.txt').isVisible()), `${kind}: report.txt shows under drafts`)

  // The same name again: replace or keep both.
  await picker.setInputFiles([{ name: 'report.txt', mimeType: 'text/plain', buffer: Buffer.from('second\n') }])
  const dialog = page.getByRole('dialog')
  await dialog.waitFor({ timeout: 5_000 })
  check(
    (await dialog.getAttribute('aria-label')) === '“report.txt” already exists',
    `${kind}: the clash dialog names the file (${await dialog.getAttribute('aria-label')})`
  )
  await shoot(d, 'clash')
  await press(d, dialog.getByRole('button', { name: 'Keep both' }))
  check(await until(() => exists(file('drafts/report (1).txt'))), `${kind}: Keep both uploads "report (1).txt"`)
  check((await sizeOf(file('drafts/report.txt'))) === big.length, `${kind}: the first report.txt is untouched`)
  check(await until(() => treeRow(page, 'drafts/report (1).txt').isVisible()), `${kind}: "report (1).txt" shows`)
  await shoot(d, 'uploaded')

  // 5. Drop a file from the computer on drafts.
  await dropOn(page, 'drafts', 'dropped.md', '# Dropped\n', 'over')
  check(
    await treeRow(page, 'drafts').evaluate((el) => el.parentElement!.hasAttribute('data-drop-target')),
    `${kind}: the folder under the dragged file lights up`
  )
  await shoot(d, 'drop-target')
  await dropOn(page, 'drafts', 'dropped.md', '# Dropped\n', 'drop')
  check(await until(() => exists(file('drafts/dropped.md'))), `${kind}: the dropped file arrives in drafts`)
  check((await read(file('drafts/dropped.md'))) === '# Dropped\n', `${kind}: the dropped file holds its content`)
  check(await until(() => treeRow(page, 'drafts/dropped.md').isVisible()), `${kind}: dropped.md shows under drafts`)
  check((await page.locator('[data-drop-target]').count()) === 0, `${kind}: nothing stays lit after the drop`)
  await shoot(d, 'dropped')

  // 6. Delete roadmap.md (open in a tab), then the folder.
  if (kind === 'desktop') {
    await treeRow(page, 'roadmap.md').focus()
    await page.keyboard.press('Delete')
  } else await rowMenu(d, 'roadmap.md', 'Delete')
  await dialog.waitFor({ timeout: 5_000 })
  check(
    (await dialog.getAttribute('aria-label')) === 'Delete “roadmap.md”?' &&
      (await dialog.textContent())!.includes('This can’t be undone.'),
    `${kind}: the delete dialog names the file (${await dialog.textContent()})`
  )
  await shoot(d, 'delete-file')
  await press(d, dialog.getByRole('button', { name: 'Delete' }))
  check(await until(async () => !(await exists(file('roadmap.md')))), `${kind}: roadmap.md is deleted`)
  check(
    await until(async () => !(await tabNames(page)).includes(file('roadmap.md'))),
    `${kind}: its open tab closes (${(await tabNames(page)).join()})`
  )
  await showTree(d)
  check(
    await until(async () => (await treeRow(page, 'roadmap.md').count()) === 0),
    `${kind}: roadmap.md leaves the tree`
  )

  await rowMenu(d, 'drafts', 'Delete')
  await dialog.waitFor({ timeout: 5_000 })
  check(
    (await dialog.textContent())!.includes('Everything in it is deleted too.'),
    `${kind}: deleting a folder says its contents go too`
  )
  await shoot(d, 'delete-folder')
  await press(d, dialog.getByRole('button', { name: 'Delete' }))
  check(await until(async () => !(await listed('')).includes('drafts')), `${kind}: drafts is deleted`)
  check(await until(async () => (await treeRow(page, 'drafts').count()) === 0), `${kind}: drafts leaves the tree`)
  await shoot(d, 'deleted')

  check(d.errors.length === 0, `${kind}: no page errors ${d.errors.join(' | ')}`)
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
  } finally {
    await browser.close()
  }
}

finish(run)
