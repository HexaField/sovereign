// UI lane: the IDE's two views, Files and Work, and the Work view of a thread's PRs: groups, horizons, stacks, the
// commit graph and its diffs, and a row's Forge card in the detail pane. The sorts, Done, Add, Move, Release and the
// card's tabs are the other Work lane, thread-work-shots.ts.
//
// Seeds the fixture of wind-tunnel/fixtures/work-view (built into the image by docker/sovereign.Dockerfile): the
// repo `basket` with `main` and nine PR branches. #11 (dirty worktree) and #12 (clean worktree, with a merge commit,
// a review asked for) are today's work; #13 is 45 days old and #14 10 days old, both parked; #15 to #17 are a stack
// (each is built on the one before, the last conflicts); #18 is merged; #19 has two merges of main in a row. The
// mock GitHub holds the nine pull requests with times counted back from the run, the Forge is synced over an org on
// the checkout, and one thread takes all of them (POST /api/forge/assign). Then, at 1440x900 and 412x915, live and
// after a reload, it checks and shoots:
//
//   <prefix>-work-view-files-<size>.png      the IDE's Files view (the other views are gone)
//   <prefix>-work-view-live-<size>.png       the Work view: the list (and on a desktop the git graph)
//   <prefix>-work-view-done-<size>.png       Done opened: the merged PR
//   <prefix>-work-view-graph-<size>.png      the git graph (a phone's Graph screen)
//   <prefix>-work-view-commit-<size>.png     a commit clicked: its files and diff
//   <prefix>-work-view-uncommitted-<size>.png the "Uncommitted changes" row clicked
//   <prefix>-work-view-card-<size>.png       a row selected: its Forge card in the detail pane
//   <prefix>-work-view-reloaded-<size>.png   the Work view after a reload
//   <prefix>-work-view-week|parked|all-<size>.png  the horizons, and Parked open
//   <prefix>-work-view-fold-<size>.png       This week: #19's two merges of main are one row
//   <prefix>-work-view-stack|stack-graph-<size>.png  the stack opened, and its graph
//
// The checks: the Files/Work view picker exists and the old tabs (Git, Diff, Planning, Tasks, Notifications,
// Terminal, Recordings, Meetings, Logs) are gone; the horizon is Today, with the rows, the groups, the stack row
// and the "outside today" line it should have; Done is folded; the graph draws the listed PRs' commits in lanes with
// ref pills and an uncommitted row; a commit shows its diff; a row opens its Forge card with Move and Release in its
// header, and closing it brings the graph back; then the horizons change the rows, the choice and Parked survive, the
// stack opens as its own list and Back returns, the graph draws only the stack, and base merges fold.
//
//   ./wind-tunnel/run.sh --ui --ui-script work-view-shots [--baseline]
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

/**
 * `--shots-prefix before` on a checkout of main that carries this script and the fixture: the old Review view lists
 * all nine PRs at once and draws every branch. Only its shots are taken (live, graph, commit, uncommitted, forge,
 * reloaded); the checks of the horizon, groups, stacks and scoped graph do not apply to it.
 */
const legacy = prefix === 'before' && !baseline
/** The prefix of the view's test ids: the old checkout's Review view used `review-*` */
const ID = legacy ? 'review' : 'work'

/** The client's test ids and attributes, in one place: adjust here when the client moves them. */
const UI = {
  topRow: `[data-testid="${ID}-top-row"]`,
  viewPicker: '[data-testid="view-picker"]',
  viewRow: '[data-testid="view-row"]',
  header: `[data-testid="${ID}-header"]`,
  title: `[data-testid="${ID}-title"]`,
  graphs: `[data-testid="${ID}-graphs"]`,
  fileHeader: '[data-testid="file-header"]',
  drawerToggle: '[data-testid="file-drawer-toggle"]',
  view: `[data-testid="${ID}-view"]`,
  prs: `[data-testid="${ID}-prs"]`,
  pr: (n: number) => `[data-testid="${ID}-prs"] [data-pr="${n}"]`,
  graph: `[data-testid="${ID}-graph"]`,
  row: `[data-testid="${ID}-graph"] [data-row]`,
  uncommitted: `[data-testid="${ID}-graph"] [data-kind="uncommitted"]`,
  detail: `[data-testid="${ID}-detail"]`,
  file: `[data-testid="${ID}-files"] [data-file]`,
  horizon: `[data-testid="${ID}-horizon"]`,
  sort: '[data-testid="work-sort"]',
  hidden: `[data-testid="${ID}-hidden"]`,
  parked: `[data-testid="${ID}-fold-parked"]`,
  done: `[data-testid="${ID}-fold-done"]`,
  openGraph: `[data-testid="${ID}-open-graph"]`,
  stack: `[data-testid="${ID}-prs"] [data-stack]`,
  stackBack: `[data-testid="${ID}-stack-back"]`,
  group: `[data-testid="${ID}-prs"] section[data-group]`,
  card: '[data-testid="work-card"]',
  cardHeader: '[data-testid="work-card-header"]',
  cardTitle: '[data-testid="forge-card-title"]',
  actions: '[data-testid="work-item-actions"]'
}
/** The view's name in the picker: the old checkout called it Review */
const VIEW = legacy ? 'Review' : 'Work'
/** Labels of the tabs the old IDE had; none may be in the new one */
const OLD_TABS = ['Git', 'Diff', 'Planning', 'Tasks', 'Notifications', 'Terminal', 'Recordings', 'Meetings', 'Logs']

// ── The fixture ─────────────────────────────────────────────────────────
const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/work-view')
const REPO = 'acme-labs/basket'
const M = 'work-view'
/** Where the image keeps the org folder that holds the checkout (sovereign.Dockerfile) */
const ORG_PATH = '/app/.wt-fixtures/work-view/org'
const WORK = '/app/.wt-fixtures/work-view/work'
interface Pr {
  number: number
  branch: string
  title: string
  /** The commit subject the graph shows for it */
  commit: string
  /** The branch it is built on; main when absent */
  on?: string
}
/** Today, dirty worktree: In progress */
const HOLD = {
  number: 11,
  branch: 'feat/stock-hold',
  title: 'Hold stock while an order is placed',
  commit: 'Hold stock while an order is placed',
  work: 'basket-hold'
}
/** Today, clean worktree, a review asked for: Waiting */
const COUNT = {
  number: 12,
  branch: 'feat/basket-count',
  title: 'Count the items in the basket',
  commit: 'Count the items in the basket',
  work: 'basket-count'
}
/** Last touched 45 days ago, no worktree: only inside All, and Parked */
const OLD: Pr = { number: 13, branch: 'feat/old-banner', title: 'Sale banner', commit: 'Add the sale banner' }
/** Last touched 10 days ago, no worktree: inside This month, and Parked */
const PARKED: Pr = { number: 14, branch: 'feat/shelf-labels', title: 'Shelf labels', commit: 'Label the shelves' }
/** Three PRs, each built on the one before; the last one conflicts with its base: Needs you */
const STACK: Pr[] = [
  { number: 15, branch: 'feat/stack-a', title: 'Split the price list', commit: 'Split the price list' },
  { number: 16, branch: 'feat/stack-b', title: 'Round the prices', commit: 'Add price rounding', on: 'feat/stack-a' },
  {
    number: 17,
    branch: 'feat/stack-c',
    title: 'Show rounded prices',
    commit: 'Show rounded prices',
    on: 'feat/stack-b'
  }
]
/** Merged today: Done */
const MERGED: Pr = {
  number: 18,
  branch: 'feat/fix-typo',
  title: 'Fix a typo in the footer',
  commit: 'Fix a typo in the footer'
}
/** Touched 3 days ago, two merges of main in a row: inside This week */
const SYNC: Pr = {
  number: 19,
  branch: 'feat/sync-main',
  title: 'Keep the sync job current',
  commit: 'Start the sync job'
}
const ALL_PRS: Pr[] = [HOLD, COUNT, OLD, PARKED, ...STACK, MERGED, SYNC]
const MOCK = 'http://localhost:8910'

const body = (what: string) =>
  `## What\n\n${what}\n\n## Why\n\nThe shop needs it.\n\n## How\n\nSmall, separate changes.\n`

async function fixtureShas(): Promise<Record<string, string>> {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'work-view-')), 'fx')
  try {
    await exec('bash', [path.join(FIXTURE, 'build-repo.sh'), dir])
    const repo = path.join(dir, 'org', 'basket')
    const sha = async (ref: string) => (await exec('git', ['-C', repo, 'rev-parse', ref])).stdout.trim()
    const shas: Record<string, string> = { main: await sha('main') }
    for (const p of ALL_PRS) shas[p.branch] = await sha(p.branch)
    return shas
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
    prs: Array<{
      number: number
      kind: string
      head: string | null
      base: string | null
      state: string
      updatedAt: string | null
      mergeable: boolean | null
      reviewState: string | null
      worktree: { path: string; uncommitted: number } | null
    }>
  }>
}

/** Seeds the org, the mock GitHub and the synced Forge; returns a thread that owns both PRs. */
async function seed(shas: Record<string, string>): Promise<string> {
  const org = await api<{ id: string }>('POST', '/api/orgs', { name: 'Basket', path: ORG_PATH })
  await mock('reset', {})
  // Every time is counted back from now, so the horizons mean the same on any day the run happens.
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
  const pull = (p: Pr, sha: string, daysAgo: number, extra: Record<string, unknown> = {}) => ({
    number: p.number,
    title: p.title,
    body: body(p.title),
    head: p.branch,
    headSha: sha,
    base: p.on ?? 'main',
    author: 'alex-dev',
    state: 'OPEN',
    createdAt: ago(daysAgo + 3),
    updatedAt: ago(daysAgo),
    mergeable: 'MERGEABLE',
    reviewRequests: [],
    ...extra
  })
  await mock('seed', {
    viewer: 'hex-agent',
    repos: [
      {
        repo: REPO,
        defaultBranch: 'main',
        branches: [
          { name: 'main', sha: shas.main },
          ...ALL_PRS.map((p) => ({ name: p.branch, sha: shas[p.branch]!, ahead: 2, behind: 0 }))
        ],
        issues: [],
        pulls: [
          pull(HOLD, shas[HOLD.branch]!, 0.0005),
          pull(COUNT, shas[COUNT.branch]!, 0.001, { reviewRequests: ['sam-reviewer'] }),
          pull(OLD, shas[OLD.branch]!, 45),
          pull(PARKED, shas[PARKED.branch]!, 10),
          pull(STACK[0]!, shas[STACK[0]!.branch]!, 0.0015),
          pull(STACK[1]!, shas[STACK[1]!.branch]!, 0.0015),
          pull(STACK[2]!, shas[STACK[2]!.branch]!, 0.0015, { mergeable: 'CONFLICTING' }),
          pull(MERGED, shas[MERGED.branch]!, 0.002, { state: 'MERGED', mergedAt: ago(0.002) }),
          pull(SYNC, shas[SYNC.branch]!, 3)
        ],
        checks: [
          { sha: shas[HOLD.branch], runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] },
          { sha: shas[COUNT.branch], runs: [{ name: 'build', status: 'completed', conclusion: 'failure' }] }
        ]
      }
    ]
  })
  await api('POST', '/api/membranes', { id: M, name: 'Basket', workspaceIds: [org.id] })
  await api('POST', `/api/forge/sync?membrane=${M}`, {})
  const ids = ALL_PRS.map((p) => `github:github.com/${REPO}#${p.number}`)
  const nodeIds = async () =>
    (await api<{ nodes: Array<{ id: string }> }>('GET', `/api/forge?membrane=${M}`)).nodes.map((n) => n.id)
  const synced = await until(async () => {
    const have = await nodeIds()
    return ids.every((id) => have.includes(id))
  }, 60_000)
  check(synced, `all ${ALL_PRS.length} pull requests are in the work graph (${(await nodeIds()).join(', ')})`)

  // The work graph hands each PR to the thread: the task it makes is what the thread owns.
  const threadId = (await api('POST', '/api/threads', { label: 'Basket review' })).thread.id as string
  for (const nodeId of ids) await api('POST', `/api/forge/assign?membrane=${M}`, { nodeId, threadId })
  return threadId
}

async function reviewBody(threadId: string): Promise<ReviewRepoBody> {
  return api<ReviewRepoBody>('GET', `/api/threads/${threadId}/review`)
}

/** The server side of the view: every PR with its head, base, state and activity; worktrees for #11 and #12 only. */
async function checkApi(threadId: string): Promise<void> {
  if (legacy) return
  const ready = await until(async () => {
    const r = (await reviewBody(threadId)).repos[0]
    return !!r && r.prs.length === ALL_PRS.length && r.prs.every((p) => p.head && p.updatedAt)
  }, 30_000)
  const r = (await reviewBody(threadId)).repos[0]
  check(
    ready,
    `GET /api/threads/:id/review lists all ${ALL_PRS.length} PRs with a head and updatedAt (${JSON.stringify(r)})`
  )
  const by = (n: number) => r?.prs.find((p) => p.number === n)
  check(
    ALL_PRS.every((p) => (by(p.number)?.worktree != null) === (p === HOLD || p === COUNT)),
    'only #11 and #12 have a worktree'
  )
  check(
    r?.prs.every((p) => p.kind === 'pr' && 'comments' in p && 'transientState' in p && 'ownActivityAt' in p) ?? false,
    'every item reads as a PR, with the Work fields (comments, transientState, ownActivityAt)'
  )
  check(by(MERGED.number)?.state === 'merged', `the merged PR reads merged (${by(MERGED.number)?.state})`)
  check(by(STACK[2]!.number)?.mergeable === false, 'the last PR of the stack reads as conflicting')
  check(by(COUNT.number)?.reviewState === 'pending', `#12 waits on a review (${by(COUNT.number)?.reviewState})`)
  check(
    STACK.slice(1).every((p) => by(p.number)?.base === STACK[STACK.indexOf(p) - 1]!.branch),
    'each PR of the stack has the one before as its base'
  )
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
  const file = path.join(outDir, `${prefix}-work-view-${name}-${size}.png`)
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

/** Opens the IDE on the thread, in the given view (the view picker: in the file header or the Work view's top row). */
async function openIde(page: Page, threadId: string, phone: boolean, view: 'files' | 'work'): Promise<void> {
  await page.goto(`${base}/?view=workspace#thread=${threadId}`, { waitUntil: 'load' })
  if (baseline) return
  if (phone) {
    // Files carry the picker in the file drawer; Work has its own row with it.
    const row = page.locator(UI.viewRow)
    const header = page.locator(UI.fileHeader)
    await row.or(header).first().waitFor()
    const current = (await row.count()) ? 'work' : 'files'
    if (current !== view) {
      if (current === 'files') await page.locator(UI.drawerToggle).click()
      await page.locator(UI.viewPicker).click()
      await page.getByRole('menuitem', { name: view === 'work' ? VIEW : 'Files' }).click()
    }
  } else {
    // Files: the picker ends the file header; Work: the picker ends the view's top row.
    const row = page.locator(UI.topRow)
    const header = page.locator(UI.fileHeader)
    await row.or(header).first().waitFor()
    const current = (await row.count()) ? 'work' : 'files'
    if (current !== view) {
      await page.locator(UI.viewPicker).click()
      await page.getByRole('menuitem', { name: view === 'work' ? VIEW : 'Files' }).click()
    }
  }
}

/** The IDE's chrome: the view picker with Files and Work, and none of the old tabs. */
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
    const picker = page.locator(`${UI.fileHeader} ${UI.viewPicker}`)
    check((await picker.count()) === 1, `${size}: the file header ends in the view picker`)
    await picker.click()
    check(
      (await page.getByRole('menuitem', { name: 'Files', exact: true }).count()) === 1,
      `${size}: the picker has Files`
    )
    check(
      (await page.getByRole('menuitem', { name: 'Work', exact: true }).count()) === 1 &&
        (await page.getByRole('menuitem', { name: 'Review', exact: true }).count()) === 0,
      `${size}: the picker has Work, and no Review`
    )
    await page.mouse.click(300, 600) // the menu's backdrop closes it
  }
  for (const name of OLD_TABS) {
    const n = await chrome.getByRole('button', { name, exact: true }).count()
    const t = await chrome.getByRole('tab', { name, exact: true }).count()
    const m = await chrome.getByRole('menuitem', { name, exact: true }).count()
    check(n + t + m === 0, `${size}: no ${name} tab in the IDE`)
  }
}

/** The numbers of the PR rows the list shows now, sorted. */
const rowNumbers = async (page: Page): Promise<number[]> =>
  (
    await page
      .locator(UI.prs)
      .locator('[data-pr]')
      .evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-pr'))))
  ).sort((a, b) => a - b)

/** Waits for the list to show exactly these PR rows and this many stack rows. */
async function expectRows(page: Page, what: string, numbers: number[], stacks: number): Promise<void> {
  const want = [...numbers].sort((a, b) => a - b)
  const ok = await until(
    async () =>
      JSON.stringify(await rowNumbers(page)) === JSON.stringify(want) &&
      (await page.locator(UI.stack).count()) === stacks,
    10_000
  )
  check(
    ok,
    `${what}: rows #${want.join(', #')} and ${stacks} stack row(s) (got #${(await rowNumbers(page)).join(', #')}, ${await page.locator(UI.stack).count()} stack)`
  )
}

const hiddenText = async (page: Page): Promise<string> =>
  (await page.locator(UI.hidden).count()) ? ((await page.locator(UI.hidden).textContent()) ?? '') : ''

/** The horizon dropdown shows this choice */
const pressed = async (page: Page, h: string): Promise<boolean> =>
  (await page.locator(UI.horizon).first().inputValue()) === h

/** Choose a horizon in the header's dropdown */
const setHorizon = (page: Page, h: string) => page.locator(UI.horizon).first().selectOption(h)

/** The list of the Work view, on the default horizon (Today): its rows, groups, fold and row lines. */
async function checkList(page: Page, size: string, when: string): Promise<void> {
  if (legacy) {
    await page.locator(UI.prs).locator('[data-pr]').first().waitFor({ state: 'visible' })
    return
  }
  // The merged #18 is under the folded Done.
  await expectRows(page, `${size}: ${when}, Today`, [HOLD.number, COUNT.number], 1)
  check(await pressed(page, 'today'), `${size}: ${when}, the horizon is Today`)
  check(
    (await page.locator(UI.horizon).count()) === 1 && (await page.locator(UI.horizon).isVisible()),
    `${size}: ${when}, one horizon dropdown shows in the header row`
  )
  check(
    (await page.locator(UI.sort).count()) === 1 && (await page.locator(UI.sort).inputValue()) === 'priority',
    `${size}: ${when}, one sort dropdown shows in the header row, on Priority`
  )
  check(
    (await hiddenText(page)).startsWith('3 items are outside today'),
    `${size}: ${when}, a line says 3 items are outside today (${await hiddenText(page)})`
  )
  const groups = await page.locator(UI.group).evaluateAll((els) => els.map((e) => e.getAttribute('data-group')))
  check(
    groups.join() === 'needs-you,waiting,in-progress,done',
    `${size}: ${when}, the groups are Needs you, Waiting, In progress, Done (${groups.join()})`
  )
  check(
    ((await page.locator(UI.done).textContent()) ?? '').includes('Done · 1') &&
      (await page.locator(UI.done).getAttribute('aria-expanded')) === 'false',
    `${size}: ${when}, Done is folded behind its count`
  )
  const stackText = (await page.locator(UI.stack).first().textContent()) ?? ''
  check(
    stackText.includes(STACK[0]!.title) && stackText.includes('Stack of 3'),
    `${size}: ${when}, the stack is one row with its root title (${stackText})`
  )
  const text = async (n: number) => (await page.locator(UI.pr(n)).first().textContent()) ?? ''
  const hold = await text(HOLD.number)
  const count = await text(COUNT.number)
  check(
    hold.includes(HOLD.branch) && hold.includes('2 uncommitted') && !hold.includes('…/'),
    `${size}: ${when}, #11 shows its branch and uncommitted count, no worktree path (${hold})`
  )
  check(
    count.includes(COUNT.branch) && count.includes('Review needed') && !count.includes('…/'),
    `${size}: ${when}, #12 shows its branch and the review it waits on, no worktree path (${count})`
  )
  const rowTexts = await page.locator(UI.prs).locator('[data-pr]').allTextContents()
  check(
    rowTexts.length > 0 && rowTexts.every((t) => !t.includes('No worktree') && !t.includes('No checkout')),
    `${size}: ${when}, no PR row says "No worktree" (${rowTexts.length} rows)`
  )
  // The first line: the number, the title and the Forge's state word; the second: the branch and the uncommitted
  // count, side by side; then the times.
  const line = await page.locator(UI.pr(HOLD.number)).evaluate((el) => {
    // tsx wraps named inner functions in `__name`, which the page does not have
    ;(globalThis as { __name?: <T>(f: T) => T }).__name ??= (f) => f
    const code = el.querySelector('code')
    const l = code?.parentElement
    const r = (n: Element | null | undefined) => n?.getBoundingClientRect()
    const dirty = [...(l?.children ?? [])].find((c) => c.textContent === '2 uncommitted')
    return {
      state: el.querySelector('[data-testid="work-item-state"]')?.textContent ?? '',
      times: el.querySelector('[data-testid="work-item-times"]')?.textContent ?? '',
      dirty: !!dirty,
      codeRight: r(code)?.right ?? 0,
      dirtyLeft: r(dirty)?.left ?? 0,
      top: Math.abs((r(code)?.top ?? 0) - (r(dirty)?.top ?? 99)) <= 3,
      rowRight: r(el)?.right ?? 0,
      dirtyRight: r(dirty)?.right ?? 0
    }
  })
  check(
    line.dirty && line.top && line.codeRight <= line.dirtyLeft + 0.5 && line.dirtyRight <= line.rowRight + 0.5,
    `${size}: ${when}, #11's branch line holds the branch and the uncommitted count, with no overlap (${JSON.stringify(line)})`
  )
  check(line.state === 'In review', `${size}: ${when}, #11 reads the Forge's state word In review (${line.state})`)
  check(line.times.startsWith('Updated'), `${size}: ${when}, #11 shows when it last moved (${line.times})`)
  // No CI dot here: it comes from the PR watch (`gh`), which the container has not.
}

/** A phone's list screen to its Graph screen, by the Graph button in the header row. */
async function openGraph(page: Page): Promise<void> {
  await page.locator(UI.openGraph).click()
  await page.locator(UI.graphs).waitFor({ state: 'visible' })
}

async function graphReady(page: Page, size: string, when: string, phone: boolean): Promise<void> {
  // The graph draws the PRs the list shows; a phone opens it from the list's Graph button.
  // (The old view drew the one PR chosen on a phone.)
  if (phone && legacy) await page.locator(UI.pr(HOLD.number)).locator('button[aria-pressed]').click()
  else if (phone) await openGraph(page)
  const drawn = await until(async () => (await page.locator(UI.row).count()) >= 8, 20_000)
  if (legacy) return
  check(
    drawn,
    `${size}: ${when}, the graph has the commits and the uncommitted row (${await page.locator(UI.row).count()} rows)`
  )
  check((await page.locator(UI.uncommitted).count()) === 1, `${size}: ${when}, one "Uncommitted changes" row`)
  const rows = await page.locator(UI.row).allTextContents()
  const all = rows.join('\n')
  check(all.includes('Uncommitted changes (2)'), `${size}: ${when}, the uncommitted row counts 2`)
  check(all.includes(HOLD.branch) && all.includes(COUNT.branch), `${size}: ${when}, ref pills name the branches`)
  check(all.includes('Merge side/basket-copy'), `${size}: ${when}, the merge commit is drawn`)
  const out = [OLD, PARKED, SYNC].filter((p) => all.includes(p.branch))
  check(out.length === 0, `${size}: ${when}, no lane of a PR the horizon hides (${out.map((p) => p.branch).join()})`)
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

/**
 * The phone's one header row (view-row): the picker, a compact Back (below the list), the screen's title and the
 * screen's controls (the sort and horizon on a list, the Graph button, an item's Move and Release) share one line
 * (equal vertical centres, no overlap, inside the viewport), and no second header sits above the content.
 */
async function checkPhoneRow(
  page: Page,
  size: string,
  screen: string,
  want: {
    back: boolean
    list: boolean
    /** The sort, on a list; an opened stack keeps Priority order and has none */
    sort?: boolean
    graph: boolean
    actions: boolean
    title: string
    content: string
  }
): Promise<void> {
  const sorts = want.sort ?? want.list
  const parts = await page.evaluate(
    ({ ui }) => {
      // tsx wraps named inner functions in `__name`, which the page does not have
      ;(globalThis as { __name?: <T>(f: T) => T }).__name ??= (f) => f
      const box = (el: Element | null | undefined) => {
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { l: r.left, r: r.right, t: r.top, b: r.bottom, cy: (r.top + r.bottom) / 2 }
      }
      const row = document.querySelector(ui.viewRow)
      const header = document.querySelector(ui.header)
      const q = (sel: string) => box(header?.querySelector(sel))
      return {
        row: box(row),
        picker: box(document.querySelector(ui.viewPicker)),
        back: q('button[aria-label="Back"]'),
        title: q(ui.title),
        sort: q(`select${ui.sort}`),
        horizon: q(`select${ui.horizon}`),
        graph: q(ui.openGraph),
        actions: q(ui.actions),
        titleText: header?.querySelector(ui.title)?.textContent ?? '',
        rows: document.querySelectorAll(ui.viewRow).length,
        content: box(document.querySelector(ui.content)),
        vw: window.innerWidth
      }
    },
    {
      ui: {
        viewRow: UI.viewRow,
        viewPicker: UI.viewPicker,
        header: UI.header,
        title: UI.title,
        sort: UI.sort,
        horizon: UI.horizon,
        openGraph: UI.openGraph,
        actions: UI.actions,
        content: want.content
      }
    }
  )
  const label = `${size}: ${screen}`
  type Box = { l: number; r: number; t: number; b: number; cy: number }
  const items: Array<[string, Box | null]> = [
    ['picker', parts.picker],
    ['back', want.back ? parts.back : null],
    ['title', want.title ? parts.title : null],
    ['sort', sorts ? parts.sort : null],
    ['horizon', want.list ? parts.horizon : null],
    ['graph', want.graph ? parts.graph : null],
    ['actions', want.actions ? parts.actions : null]
  ]
  const present = items.filter((i): i is [string, Box] => i[1] !== null)
  check(parts.rows === 1, `${label}: one view row (${parts.rows})`)
  check(!!parts.picker && !!parts.title, `${label}: the row has the picker and the title`)
  check(want.back ? !!parts.back : !parts.back, `${label}: ${want.back ? 'a Back control' : 'no Back control'}`)
  check(
    want.list ? !!parts.horizon : !parts.horizon,
    `${label}: ${want.list ? 'the horizon dropdown is in the row' : 'no horizon dropdown'}`
  )
  check(
    sorts ? !!parts.sort : !parts.sort,
    `${label}: ${sorts ? 'the sort dropdown is in the row' : 'no sort dropdown'}`
  )
  // A title the controls squeeze to a letter or two says nothing
  const titleWidth = parts.title ? parts.title.r - parts.title.l : 0
  check(!want.title || titleWidth >= 80, `${label}: the title keeps room to read (${titleWidth.toFixed(0)}px)`)
  check(want.graph ? !!parts.graph : !parts.graph, `${label}: ${want.graph ? 'a Graph button' : 'no Graph button'}`)
  check(
    want.actions ? !!parts.actions : !parts.actions,
    `${label}: ${want.actions ? 'Move and Release are in the row' : 'no Move or Release'}`
  )
  check(parts.titleText.includes(want.title), `${label}: the title reads "${want.title}" (${parts.titleText})`)
  const cys = present.map(([, b]) => b.cy)
  check(
    Math.max(...cys) - Math.min(...cys) <= 3,
    `${label}: the row's parts share a vertical centre (${present.map(([n, b]) => `${n} ${b.cy.toFixed(1)}`).join(', ')})`
  )
  const overlaps: string[] = []
  for (const [i, [an, a]] of present.entries())
    for (const [bn, b] of present.slice(i + 1)) if (a.l < b.r - 0.5 && b.l < a.r - 0.5) overlaps.push(`${an}/${bn}`)
  check(overlaps.length === 0, `${label}: no part of the row overlaps another (${overlaps.join(', ') || 'clean'})`)
  check(
    present.every(([, b]) => b.l >= 0 && b.r <= parts.vw + 0.5 && b.t >= 0 && !!parts.row && b.b <= parts.row.b + 0.5),
    `${label}: nothing in the row leaves the viewport or the row`
  )
  // No second header: the content starts right under the row.
  const gap = parts.content && parts.row ? parts.content.t - parts.row.b : null
  check(
    gap !== null && gap >= -1 && gap <= 4,
    `${label}: no second header row above the content (gap ${gap?.toFixed(1)}px)`
  )
}

const graphText = async (page: Page): Promise<string> => (await page.locator(UI.row).allTextContents()).join('\n')

/** Back to the PR list: the phone's graph screen has a Back, the desktop shows both at once. */
async function toList(page: Page, phone: boolean): Promise<void> {
  if (phone && !(await page.locator(UI.prs).isVisible()))
    await page.getByRole('button', { name: 'Back' }).first().click()
  await page.locator(UI.prs).waitFor({ state: 'visible' })
}

/** The graph's screen: a phone opens it from the list, a desktop shows it beside the list. */
const toGraph = async (page: Page, phone: boolean): Promise<void> => {
  if (phone) await openGraph(page)
}

/**
 * The time horizon, the Parked group, the stack and the scoped graph: switching the horizon changes the rows, the
 * choice survives a reload, Parked opens and closes, a stack opens as its own list and Back returns, the graph draws
 * what is listed (or the open stack), and merges of the base fold into one row.
 */
async function checkHorizons(page: Page, size: string, phone: boolean): Promise<void> {
  await toList(page, phone)
  const today = [HOLD.number, COUNT.number]
  const week = [...today, SYNC.number]

  // This week: #19 comes in, and two PRs are left out.
  await setHorizon(page, 'week')
  await expectRows(page, `${size}: This week`, week, 1)
  check(
    (await hiddenText(page)).startsWith('2 items are outside this week'),
    `${size}: This week hides 2 items, and says so (${await hiddenText(page)})`
  )
  await shoot(page, 'week', size)

  // This month: #14 comes in, but Parked is folded, so only its count shows.
  await setHorizon(page, 'month')
  await expectRows(page, `${size}: This month, Parked closed`, week, 1)
  check(
    ((await page.locator(UI.parked).textContent()) ?? '').includes('Parked · 1'),
    `${size}: This month has "Parked · 1"`
  )
  check(
    (await hiddenText(page)).startsWith('1 item is outside this month'),
    `${size}: This month hides 1 item (${await hiddenText(page)})`
  )
  await page.locator(UI.parked).click()
  await expectRows(page, `${size}: This month, Parked open`, [...week, PARKED.number], 1)
  await page.locator(UI.parked).evaluate((el) => el.scrollIntoView({ block: 'start' }))
  await shoot(page, 'parked', size)
  await page.locator(UI.parked).click()
  await expectRows(page, `${size}: This month, Parked closed again`, week, 1)

  // All: nothing is left out, and the old PR is parked too.
  await setHorizon(page, 'all')
  await expectRows(page, `${size}: All, Parked closed`, week, 1)
  check(
    ((await page.locator(UI.parked).textContent()) ?? '').includes('Parked · 2') && (await hiddenText(page)) === '',
    `${size}: All has "Parked · 2" and no hidden line`
  )
  await page.locator(UI.parked).click()
  await expectRows(page, `${size}: All, Parked open`, [...week, OLD.number, PARKED.number], 1)
  await page.locator(UI.parked).evaluate((el) => el.scrollIntoView({ block: 'start' }))
  await shoot(page, 'all', size)
  await page.locator(UI.parked).click()

  // The choice survives a reload (Parked closed, horizon All).
  await page.reload({ waitUntil: 'load' })
  await page.locator(UI.prs).waitFor({ state: 'visible' })
  check(await pressed(page, 'all'), `${size}: the horizon All is still chosen after a reload`)
  await expectRows(page, `${size}: after the reload, All`, week, 1)

  // The hidden line is a way to All.
  await setHorizon(page, 'today')
  await expectRows(page, `${size}: back on Today`, today, 1)
  await page.locator(UI.hidden).click()
  check(await pressed(page, 'all'), `${size}: the hidden line switches to All`)
  await setHorizon(page, 'week')
  await expectRows(page, `${size}: This week again`, week, 1)

  // Two merges of main into #19 fold into one row of the week's graph.
  await toGraph(page, phone)
  const folded = await until(async () => (await graphText(page)).includes('main merged 2×'), 15_000)
  const text = await graphText(page)
  check(folded, `${size}: the two merges of main into #19 are one row, "main merged 2×"`)
  check(
    text.split('merged 2×').length === 2 && !text.includes('Merge main into'),
    `${size}: no separate merge rows are left for them`
  )
  check(text.includes(SYNC.branch), `${size}: the week's graph draws #19's lane`)
  await shoot(page, 'fold', size)
  await toList(page, phone)

  // The stack: one row on Today, its own list when opened, and Back returns.
  await setHorizon(page, 'today')
  await expectRows(page, `${size}: Today before the stack`, today, 1)
  await page.locator(UI.stack).first().click()
  await expectRows(
    page,
    `${size}: the opened stack`,
    STACK.map((p) => p.number),
    0
  )
  if (phone) {
    await checkPhoneRow(page, size, 'stack', {
      back: true,
      list: true,
      sort: false,
      graph: true,
      actions: false,
      title: STACK[0]!.title,
      content: UI.prs
    })
  } else {
    check(
      ((await page.locator(UI.stackBack).textContent()) ?? '').includes(STACK[0]!.title),
      `${size}: the stack list has a back control with the stack's title`
    )
  }
  await shoot(page, 'stack', size)
  // The graph of an opened stack: its three branches only.
  await toGraph(page, phone)
  const stackDrawn = await until(async () => (await graphText(page)).includes(STACK[1]!.commit), 15_000)
  const stackGraph = await graphText(page)
  check(stackDrawn, `${size}: the graph draws the stack's commits`)
  check(
    !stackGraph.includes(HOLD.branch) && !stackGraph.includes(COUNT.branch),
    `${size}: the stack's graph draws no lane of another PR`
  )
  check(
    STACK.every((p) => stackGraph.includes(p.commit)),
    `${size}: the graph of the stack has all three PRs' commits`
  )
  await shoot(page, 'stack-graph', size)
  if (phone) await toList(page, true)
  if (phone) await page.getByRole('button', { name: 'Back' }).first().click()
  else await page.locator(UI.stackBack).click()
  await expectRows(page, `${size}: back from the stack`, today, 1)

  // Today again, as a new visitor finds it.
  check(await pressed(page, 'today'), `${size}: Back leaves the horizon on Today`)
}

/**
 * Selecting #11 opens its Forge card in the detail pane, in the graph's place. A desktop's card has its own 40 px row
 * (the item, Move and Release, a close back to the graph); a phone's card is a screen whose header row carries the
 * title and a compact Move and Release, and Back returns to the list.
 */
async function checkCard(page: Page, size: string, phone: boolean): Promise<void> {
  await page.locator(UI.pr(HOLD.number)).click()
  if (!(await shown(page, UI.card, `${size}: selecting #${HOLD.number} opens its card`))) return
  check(
    await until(
      async () =>
        (
          (await page
            .locator(UI.cardTitle)
            .textContent()
            .catch(() => '')) ?? ''
        ).includes(HOLD.title),
      20_000
    ),
    `${size}: the card is #${HOLD.number}'s Forge card`
  )
  if (phone) {
    check((await page.locator(UI.cardHeader).count()) === 0, `${size}: the phone's card draws no header row`)
    check((await page.locator(UI.prs).count()) === 0, `${size}: the card is a screen of its own`)
    await checkPhoneRow(page, size, 'card', {
      back: true,
      list: false,
      graph: false,
      actions: true,
      title: `#${HOLD.number} ${HOLD.title}`,
      content: UI.card
    })
    await shoot(page, 'card', size)
    await page.getByRole('button', { name: 'Back' }).first().click()
    await page.locator(UI.prs).waitFor({ state: 'visible' })
    return
  }
  const head = page.locator(UI.cardHeader)
  check(
    (await page.locator(UI.pr(HOLD.number)).getAttribute('aria-pressed')) === 'true',
    `${size}: the selected row reads pressed`
  )
  check((await page.locator(UI.graphs).count()) === 0, `${size}: the card takes the graph's place`)
  check(
    ((await head.getByTestId('work-card-label').textContent()) ?? '').includes(`basket#${HOLD.number}`),
    `${size}: the card's header names basket#${HOLD.number}`
  )
  check(
    (await head.locator(UI.actions).getByRole('button', { name: 'Release' }).count()) === 1 &&
      (await head.locator(UI.actions).locator('select').count()) === 1,
    `${size}: Move and Release sit in the card's header`
  )
  check(Math.round((await head.boundingBox())?.height ?? 0) === 40, `${size}: the card's header is a 40 px row`)
  await shoot(page, 'card', size)
  await head.getByTestId('work-card-close').click()
  check(
    await until(
      async () => (await page.locator(UI.card).count()) === 0 && (await page.locator(UI.graphs).count()) === 1,
      5000
    ),
    `${size}: closing the card brings the graph back`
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
  await shown(page, UI.fileHeader, `${size}: the IDE opens`)
  await checkChrome(page, size, phone)
  await shoot(page, 'files', size)

  // Work, live.
  await openIde(page, threadId, phone, 'work')
  if (await shown(page, UI.view, `${size}: the Work view opens`)) {
    await checkList(page, size, 'live')
    if (phone && !legacy)
      await checkPhoneRow(page, size, 'list', {
        back: false,
        list: true,
        graph: true,
        actions: false,
        title: '',
        content: UI.prs
      })
    await shoot(page, 'live', size)
    if (!legacy) {
      // Done opens to the merged PR and folds again.
      await page.locator(UI.done).click()
      await expectRows(page, `${size}: Done open`, [HOLD.number, COUNT.number, MERGED.number], 1)
      check(
        (await page.locator(UI.pr(MERGED.number)).getAttribute('data-group')) === 'done',
        `${size}: the merged PR is under Done`
      )
      await page.locator(UI.done).evaluate((el) => el.scrollIntoView({ block: 'start' }))
      await shoot(page, 'done', size)
      await page.locator(UI.done).click()
      await expectRows(page, `${size}: Done folded again`, [HOLD.number, COUNT.number], 1)
    }
    await graphReady(page, size, 'live', phone)
    if (phone && !legacy)
      await checkPhoneRow(page, size, 'graph', {
        back: true,
        list: false,
        graph: false,
        actions: false,
        title: REPO,
        content: UI.graphs
      })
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
      if (phone && !legacy)
        await checkPhoneRow(page, size, 'commit', {
          back: true,
          list: false,
          graph: false,
          actions: false,
          title: 'Hold stock while an order is placed',
          content: UI.detail
        })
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

    // A row opens its Forge card in the detail pane, with Move and Release; closing it brings the graph back.
    if (phone) {
      await page.getByRole('button', { name: 'Back' }).first().click()
      await page.getByRole('button', { name: 'Back' }).first().click()
    }
    if (!legacy) await checkCard(page, size, phone)
  }

  // After a reload.
  await page.reload({ waitUntil: 'load' })
  if (await shown(page, UI.view, `${size}: the Work view is the view after a reload`)) {
    if (phone && (await page.locator(UI.pr(HOLD.number)).count()) === 0)
      await page
        .getByRole('button', { name: 'Back' })
        .first()
        .click()
        .catch(() => undefined)
    await checkList(page, size, 'after a reload')
    await graphReady(page, size, 'after a reload', phone)
    await shoot(page, 'reloaded', size)
    if (!legacy) await checkHorizons(page, size, phone)
  }
  await ctx.close()
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  let threadId: string | null = null
  if (!baseline) {
    const shas = await fixtureShas()
    console.log(`  fixture: main ${shas.main!.slice(0, 9)}, ${ALL_PRS.length} branches`)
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
