// UI lane: the IDE's two views, Files and Review, and the Review view of a thread's PRs.
//
// Seeds the fixture of wind-tunnel/fixtures/review-view (built into the image by docker/sovereign.Dockerfile): the
// repo `basket` with `main` and two PR branches, each with a worktree, one of them with uncommitted work and the
// other with a merge commit. The mock GitHub holds the two pull requests (#11 and #12), the Forge is synced over an
// org on the checkout, and one thread takes both PRs (POST /api/threads/:id/items). Then, at 1440x900 and 412x915,
// live and after a reload, it checks and shoots:
//
//   <prefix>-review-view-files-<size>.png      the IDE's Files view (the other views are gone)
//   <prefix>-review-view-live-<size>.png       the Review view: PR list, git graph
//   <prefix>-review-view-commit-<size>.png     a commit clicked: its files and diff
//   <prefix>-review-view-uncommitted-<size>.png the "Uncommitted changes" row clicked
//   <prefix>-review-view-forge-<size>.png      "Review" on a PR: the Forge review panel
//   <prefix>-review-view-reloaded-<size>.png   the Review view after a reload
//
// The checks: the Files/Review switch exists and the old tabs (Git, Diff, Planning, Tasks, Notifications,
// Terminal, Recordings, Meetings, Logs) are gone; the PR list shows both PRs with branch and worktree; the graph
// draws the commits in lanes with ref pills and an uncommitted row; a commit shows its diff; Review opens the
// Forge review panel.
//
//   ./wind-tunnel/run.sh --ui --ui-script review-view-shots [--baseline]
//
// --baseline: a checkout without the Review view (the old IDE, with its tab bar): only the shots of the IDE, no
// seeding and no checks.

import { chromium, type Browser, type Page } from 'playwright-core'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { api, base, baseline, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

const exec = promisify(execFile)

/** The client's test ids and attributes, in one place: adjust here when the client moves them. */
const UI = {
  viewSwitch: '[data-testid="view-switch"]',
  viewTab: (view: 'files' | 'review') => `[data-testid="view-switch"] [data-view="${view}"]`,
  viewPicker: '[data-testid="view-picker"]',
  viewRow: '[data-testid="view-row"]',
  fileHeader: '[data-testid="file-header"]',
  drawerToggle: '[data-testid="file-drawer-toggle"]',
  review: '[data-testid="review-view"]',
  prs: '[data-testid="review-prs"]',
  pr: (n: number) => `[data-testid="review-prs"] [data-pr="${n}"]`,
  graph: '[data-testid="review-graph"]',
  row: '[data-testid="review-graph"] [data-row]',
  uncommitted: '[data-testid="review-graph"] [data-kind="uncommitted"]',
  detail: '[data-testid="review-detail"]',
  file: '[data-testid="review-files"] [data-file]',
  forge: '[data-testid="review-pr"]',
  forgeReview: '[data-testid="forge-review"]'
}
/** Labels of the tabs the old IDE had; none may be in the new one */
const OLD_TABS = ['Git', 'Diff', 'Planning', 'Tasks', 'Notifications', 'Terminal', 'Recordings', 'Meetings', 'Logs']

// ── The fixture ─────────────────────────────────────────────────────────
const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/review-view')
const REPO = 'acme-labs/basket'
const M = 'review-view'
/** Where the image keeps the org folder that holds the checkout (sovereign.Dockerfile) */
const ORG_PATH = '/app/.wt-fixtures/review-view/org'
const WORK = '/app/.wt-fixtures/review-view/work'
const HOLD = {
  number: 11,
  branch: 'feat/stock-hold',
  title: 'Hold stock while an order is placed',
  work: 'basket-hold'
}
const COUNT = { number: 12, branch: 'feat/basket-count', title: 'Count the items in the basket', work: 'basket-count' }
const MOCK = 'http://localhost:8910'

const body = (what: string) =>
  `## What\n\n${what}\n\n## Why\n\nThe shop needs it.\n\n## How\n\nSmall, separate changes.\n`

async function fixtureShas(): Promise<Record<string, string>> {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'review-view-')), 'fx')
  try {
    await exec('bash', [path.join(FIXTURE, 'build-repo.sh'), dir])
    const repo = path.join(dir, 'org', 'basket')
    const sha = async (ref: string) => (await exec('git', ['-C', repo, 'rev-parse', ref])).stdout.trim()
    return { main: await sha('main'), hold: await sha(HOLD.branch), count: await sha(COUNT.branch) }
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true })
  }
}

async function mock(action: string, payload: unknown): Promise<void> {
  const res = await fetch(`${MOCK}/mock/github/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  })
  if (!res.ok) throw new Error(`mock ${action} → ${res.status} ${await res.text()}`)
}

interface ReviewRepoBody {
  repos: Array<{
    repo: string
    checkout: unknown
    prs: Array<{ number: number; head: string | null; worktree: { path: string; uncommitted: number } | null }>
  }>
}

/** Seeds the org, the mock GitHub and the synced Forge; returns a thread that owns both PRs. */
async function seed(shas: Record<string, string>): Promise<string> {
  const org = await api<{ id: string }>('POST', '/api/orgs', { name: 'Basket', path: ORG_PATH })
  await mock('reset', {})
  const pull = (p: typeof HOLD, sha: string, at: string) => ({
    number: p.number,
    title: p.title,
    body: body(p.title),
    head: p.branch,
    headSha: sha,
    base: 'main',
    author: 'alex-dev',
    state: 'OPEN',
    createdAt: at,
    updatedAt: at,
    mergeable: 'MERGEABLE',
    reviewRequests: []
  })
  await mock('seed', {
    viewer: 'hex-agent',
    repos: [
      {
        repo: REPO,
        defaultBranch: 'main',
        branches: [
          { name: 'main', sha: shas.main },
          { name: HOLD.branch, sha: shas.hold, ahead: 2, behind: 0 },
          { name: COUNT.branch, sha: shas.count, ahead: 4, behind: 0 }
        ],
        issues: [],
        pulls: [pull(HOLD, shas.hold, '2026-11-11T11:00:00Z'), pull(COUNT, shas.count, '2026-11-15T11:00:00Z')],
        checks: [
          { sha: shas.hold, runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] },
          { sha: shas.count, runs: [{ name: 'build', status: 'completed', conclusion: 'failure' }] }
        ]
      }
    ]
  })
  await api('POST', '/api/membranes', { id: M, name: 'Basket', workspaceIds: [org.id] })
  await api('POST', `/api/forge/sync?membrane=${M}`, {})
  const ids = [HOLD, COUNT].map((p) => `github:github.com/${REPO}#${p.number}`)
  const nodeIds = async () =>
    (await api<{ nodes: Array<{ id: string }> }>('GET', `/api/forge?membrane=${M}`)).nodes.map((n) => n.id)
  const synced = await until(async () => {
    const have = await nodeIds()
    return ids.every((id) => have.includes(id))
  }, 60_000)
  check(synced, `both pull requests are in the work graph (${(await nodeIds()).join(', ')})`)

  // The work graph hands each PR to the thread: the task it makes is what the thread owns.
  const threadId = (await api('POST', '/api/threads', { label: 'Basket review' })).thread.id as string
  for (const nodeId of ids) await api('POST', `/api/forge/assign?membrane=${M}`, { nodeId, threadId })
  return threadId
}

async function reviewBody(threadId: string): Promise<ReviewRepoBody> {
  return api<ReviewRepoBody>('GET', `/api/threads/${threadId}/review`)
}

/** The server side of the view: both PRs, the checkout, and a worktree for each (the first one dirty). */
async function checkApi(threadId: string): Promise<void> {
  const ready = await until(async () => {
    const r = (await reviewBody(threadId)).repos[0]
    return !!r && r.prs.length === 2 && r.prs.every((p) => p.head && p.worktree)
  }, 30_000)
  const r = (await reviewBody(threadId)).repos[0]
  check(ready, `GET /api/threads/:id/review lists both PRs with a head branch and a worktree (${JSON.stringify(r)})`)
  const hold = r?.prs.find((p) => p.number === HOLD.number)
  const count = r?.prs.find((p) => p.number === COUNT.number)
  check(
    hold?.worktree?.path === `${WORK}/${HOLD.work}` && hold.worktree.uncommitted === 2,
    'the hold PR has its dirty worktree'
  )
  check(
    count?.worktree?.path === `${WORK}/${COUNT.work}` && count.worktree.uncommitted === 0,
    'the count PR has its clean worktree'
  )
}

// ── Browser ─────────────────────────────────────────────────────────────
const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
`
/** The header's status dot flaps in the container; hidden in every shot (see thread-decisions-shots). */
const STATUS_DOT = 'button[title^="all services"], button[title^="service "]'

async function shoot(page: Page, name: string, size: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.addStyleTag({ content: `${STYLE}\n${STATUS_DOT} { visibility: hidden !important; }` })
  await page.waitForTimeout(500)
  const file = path.join(outDir, `${prefix}-review-view-${name}-${size}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

const shown = async (page: Page, selector: string, what: string, timeout = 20_000): Promise<boolean> => {
  const ok = await page
    .locator(selector)
    .first()
    .waitFor({ state: 'visible', timeout })
    .then(
      () => true,
      () => false
    )
  check(ok, what)
  return ok
}

/** Opens the IDE on the thread, in the given view (the phone's picker, the desktop's switch). */
async function openIde(page: Page, threadId: string, phone: boolean, view: 'files' | 'review'): Promise<void> {
  await page.goto(`${base}/?view=workspace#thread=${threadId}`, { waitUntil: 'load' })
  if (baseline) return
  if (phone) {
    // Files carry the picker in the file drawer; Review has its own row with it.
    const row = page.locator(UI.viewRow)
    const header = page.locator(UI.fileHeader)
    await row.or(header).first().waitFor()
    const current = (await row.count()) ? 'review' : 'files'
    if (current !== view) {
      if (current === 'files') await page.locator(UI.drawerToggle).click()
      await page.locator(UI.viewPicker).click()
      await page.getByRole('menuitem', { name: view === 'review' ? 'Review' : 'Files' }).click()
    }
  } else {
    await page.locator(UI.viewTab(view)).click()
  }
}

/** The IDE's chrome: the switch with Files and Review, and none of the old tabs. */
async function checkChrome(page: Page, size: string, phone: boolean): Promise<void> {
  const chrome = page.locator('main')
  if (phone) {
    await page.locator(UI.drawerToggle).click()
    check(
      (await page.locator(UI.viewPicker).count()) === 1,
      `${size}: the phone has the view picker (in the file drawer)`
    )
    await page.getByRole('button', { name: 'Close drawer' }).click()
  } else {
    check((await page.locator(UI.viewTab('files')).count()) === 1, `${size}: the switch has Files`)
    check((await page.locator(UI.viewTab('review')).count()) === 1, `${size}: the switch has Review`)
  }
  for (const name of OLD_TABS) {
    const n = await chrome.getByRole('button', { name, exact: true }).count()
    const t = await chrome.getByRole('tab', { name, exact: true }).count()
    const m = await chrome.getByRole('menuitem', { name, exact: true }).count()
    check(n + t + m === 0, `${size}: no ${name} tab in the IDE`)
  }
}

/** The PR list and the graph of the Review view. */
async function checkList(page: Page, size: string, when: string): Promise<void> {
  const listed = await until(async () => (await page.locator(UI.prs).locator('[data-pr]').count()) === 2, 20_000)
  check(listed, `${size}: ${when}, the PR list shows both PRs`)
  const text = async (n: number) => (await page.locator(UI.pr(n)).first().textContent()) ?? ''
  const hold = await text(HOLD.number)
  const count = await text(COUNT.number)
  check(
    hold.includes(HOLD.branch) && hold.includes(HOLD.work) && hold.includes('2 uncommitted'),
    `${size}: ${when}, #11 shows its branch, worktree and uncommitted count (${hold})`
  )
  check(
    count.includes(COUNT.branch) && count.includes(COUNT.work),
    `${size}: ${when}, #12 shows its branch and worktree (${count})`
  )
  // No CI dot here: it comes from the PR watch (`gh`), which the container has not.
}

async function graphReady(page: Page, size: string, when: string, phone: boolean): Promise<void> {
  if (phone) await page.locator(UI.pr(HOLD.number)).locator('button[aria-pressed]').click()
  const drawn = await until(async () => (await page.locator(UI.row).count()) >= 8, 20_000)
  check(
    drawn,
    `${size}: ${when}, the graph has the commits and the uncommitted row (${await page.locator(UI.row).count()} rows)`
  )
  check((await page.locator(UI.uncommitted).count()) === 1, `${size}: ${when}, one "Uncommitted changes" row`)
  const rows = await page.locator(UI.row).allTextContents()
  const all = rows.join('\n')
  check(all.includes('Uncommitted changes (2)'), `${size}: ${when}, the uncommitted row counts 2`)
  check(
    all.includes(HOLD.branch) && all.includes(COUNT.branch) && all.includes('main'),
    `${size}: ${when}, ref pills name the branches`
  )
  check(all.includes('Merge side/basket-copy'), `${size}: ${when}, the merge commit is drawn`)
  // No two parts of a row (pills, subject, author, date, sha) cross, and none sticks out of the row.
  const crossings = await page.locator(UI.row).evaluateAll((rows) =>
    rows.flatMap((row) => {
      const box = row.getBoundingClientRect()
      const parts = [...row.querySelectorAll('[data-part]')]
        .map((el) => ({ name: el.getAttribute('data-part')!, r: el.getBoundingClientRect() }))
        .filter((p) => p.r.width > 0)
      const bad: string[] = []
      for (const [i, a] of parts.entries()) {
        if (a.r.left < box.left - 1 || a.r.right > box.right + 1) bad.push(`${a.name} leaves the row`)
        for (const b of parts.slice(i + 1)) {
          if (a.name === 'pills' && b.name === 'pill') continue
          if (b.name === 'pills' && a.name === 'pill') continue
          if (
            a.r.left < b.r.right - 0.5 &&
            b.r.left < a.r.right - 0.5 &&
            a.r.top < b.r.bottom &&
            b.r.top < a.r.bottom
          ) {
            bad.push(`${a.name} overlaps ${b.name}`)
          }
        }
      }
      return bad.map((b) => `${row.getAttribute('data-row')}: ${b}`)
    })
  )
  check(
    crossings.length === 0,
    `${size}: ${when}, no part of a graph row overlaps another (${crossings.slice(0, 3).join('; ') || 'clean'})`
  )
  const lanes = await page.locator(UI.row).first().locator('svg').count()
  check(
    lanes === 1 && (await page.locator(`${UI.row} svg circle`).count()) >= 8,
    `${size}: ${when}, each row has its lane drawing`
  )
}

async function lane(browser: Browser, threadId: string | null, width: number, height: number): Promise<void> {
  const size = `${width}x${height}`
  const phone = width < 600
  console.log(`\n— ${size}`)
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

  if (baseline || !threadId) {
    await openIde(page, threadId ?? 'baseline', phone, 'files')
    await page.waitForTimeout(1500)
    await shoot(page, 'files', size)
    await ctx.close()
    return
  }

  // Files first: the view works as before, and the old tabs are gone.
  await openIde(page, threadId, phone, 'files')
  await shown(page, phone ? UI.fileHeader : UI.viewSwitch, `${size}: the IDE opens`)
  await checkChrome(page, size, phone)
  await shoot(page, 'files', size)

  // Review, live.
  await openIde(page, threadId, phone, 'review')
  if (await shown(page, UI.review, `${size}: the Review view opens`)) {
    await checkList(page, size, 'live')
    await shoot(page, 'live', size)
    await graphReady(page, size, 'live', phone)
    await shoot(page, 'graph', size)

    // A commit shows its diff.
    const commit = page.locator(UI.row).filter({ hasText: 'Hold stock while an order is placed' }).first()
    await commit.click()
    if (await shown(page, UI.detail, `${size}: a commit opens its detail`)) {
      const files = await until(async () => (await page.locator(UI.file).count()) === 1, 15_000)
      check(files, `${size}: the commit lists its one changed file`)
      const diff = await until(
        async () => ((await page.locator(UI.detail).textContent()) ?? '').includes('held'),
        15_000
      )
      check(diff, `${size}: the commit's diff shows the new code`)
      await shoot(page, 'commit', size)
    }

    // The uncommitted row shows the worktree's edit and its new file.
    if (phone) await page.getByRole('button', { name: 'Back' }).first().click()
    await page.locator(UI.uncommitted).first().click()
    if (await shown(page, UI.detail, `${size}: the uncommitted row opens its detail`)) {
      const two = await until(async () => (await page.locator(UI.file).count()) === 2, 15_000)
      check(two, `${size}: the worktree lists its edit and its new file`)
      await shoot(page, 'uncommitted', size)
    }

    // Review on a PR opens the Forge review panel.
    if (phone) {
      await page.getByRole('button', { name: 'Back' }).first().click()
      await page.getByRole('button', { name: 'Back' }).first().click()
    }
    await page.locator(UI.pr(HOLD.number)).getByRole('button', { name: 'Review', exact: true }).click()
    if (await shown(page, UI.forge, `${size}: Review opens the PR's review panel`)) {
      await shown(page, UI.forgeReview, `${size}: the panel shows the Forge review`)
      const head = ((await page.locator(UI.forge).textContent()) ?? '').replace(/\s+/g, ' ')
      check(
        head.split(`#${HOLD.number}`).length === 2,
        `${size}: the PR header names #${HOLD.number} once (${head.slice(0, 80)})`
      )
      await shoot(page, 'forge', size)
    }
  }

  // After a reload.
  await page.reload({ waitUntil: 'load' })
  if (await shown(page, UI.review, `${size}: the Review view is the view after a reload`)) {
    if (phone && (await page.locator(UI.pr(HOLD.number)).count()) === 0)
      await page
        .getByRole('button', { name: 'Back' })
        .first()
        .click()
        .catch(() => undefined)
    await checkList(page, size, 'after a reload')
    await graphReady(page, size, 'after a reload', phone)
    await shoot(page, 'reloaded', size)
  }
  await ctx.close()
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  let threadId: string | null = null
  if (!baseline) {
    const shas = await fixtureShas()
    console.log(
      `  fixture: main ${shas.main.slice(0, 9)}, hold ${shas.hold.slice(0, 9)}, count ${shas.count.slice(0, 9)}`
    )
    threadId = await seed(shas)
    await checkApi(threadId)
  }
  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    await lane(browser, threadId, 1440, 900)
    await lane(browser, threadId, 412, 915)
  } finally {
    await browser.close()
  }
}

finish(run)
