// UI lane: the Forge review interface for a change — the card's Overview, Review
// and Graph diff tabs — in a browser.
//
// Seeds a realistic small pull request through the wind tunnel's own API: the
// repo of wind-tunnel/fixtures/forge-review (two commits with fixed shas, built
// into the image by docker/sovereign.Dockerfile), an org over its checkout, a
// membrane over the org, an open pull request in the mock GitHub whose head is the
// fixture's head commit, and a description with a change-map block that binds every
// change unit. It waits until Graphcoder has the change's structure, checks the
// API side (the description, the patch, the change map bound with no problems),
// then opens the Forge view at 1440x900 and 390x844 and takes the shots:
//
//   <prefix>-forge-review-overview.png    the card, Overview tab
//   <prefix>-forge-review-review.png      Review tab
//   <prefix>-forge-review-graph.png       Graph diff tab, "All changes"
//   <prefix>-forge-review-graph-step.png  change-map step 1.1 selected
//   <prefix>-forge-review-graph-symbol.png a symbol clicked, its diff in the right pane
//   <prefix>-forge-review-mobile.png      Review tab at 390x844
//   <prefix>-forge-review-mobile-graph.png      Graph diff tab at 390x844
//   <prefix>-forge-review-mobile-graph-step.png the same with step 1.1's diff
//   <prefix>-forge-review-resized.png     both dividers dragged
//   <prefix>-forge-review-split.png       the diff side by side
//   <prefix>-forge-review-snapped.png     the step list and the diff pane snapped shut
//   <prefix>-forge-review-graph-shut.png  the graph snapped shut, the diff over the whole width
//
// The panels: drags each divider by mouse and asserts the widths, that they and
// the diff mode survive a reload, and that each of the three panels snaps shut
// and comes back from its edge tab.
//
// Last it edits the pull request's description so that bullet 3.2 is gone, which
// leaves `README.md` and `src/index.ts` (no changed symbol, so no graph box) in no
// step, and takes:
//
//   <prefix>-forge-review-graph-other.png  "Other changes" selected, 1440x900
//   <prefix>-forge-review-mobile-other.png the same at 390x844
//
// On the desktop it first snaps the diff pane shut: picking "Other changes" must
// bring it back at its width.
//
// --baseline (a checkout without the resizable panels and "Other changes", with
// this script and fixtures/forge-review/ copied in): the shots that build can show,
// without the checks of either feature.
//
// The commit shas are the host's own build of the fixture (the same script, the
// same fixed identity and dates), so no docker exec is needed to learn them.
//
// Determinism: like thread-decisions-shots — a frozen clock, animations off, one
// font stack, a fixed locale/timezone/colour scheme/scale, the status dot hidden.
//
//   npx tsx src/ui/forge-review-shots.ts --sovereign-url http://localhost:5811 \
//     --out .screenshots --prefix after

import { chromium, type Locator, type Page } from 'playwright-core'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { api, base, baseline, check, finish, outDir, prefix, sleep, until, waitUntilSteady } from './lib.js'

const exec = promisify(execFile)

/** The client's test ids and attributes, in one place: adjust here when the client moves them. */
const UI = {
  kanbanCard: '[data-testid="forge-kanban-card"]', // + [data-node="<node id>"]
  card: '[data-testid="forge-card"]',
  tab: { overview: 'forge-card-tab-overview', review: 'forge-card-tab-review', graph: 'forge-card-tab-graph' },
  expand: 'forge-card-expand',
  cardBox: '[data-testid="forge-card-box"]',
  newer: '[data-testid="graph-diff-newer"]',
  overviewRoot: '[data-testid="forge-card-overview"]',
  reviewRoot: '[data-testid="forge-review"]',
  graphRoot: '[data-testid="graph-diff"]',
  graphSvg: '[data-testid="graph-diff-svg"]',
  /** A step row of the graph's list: '' is "All changes", g<i>.<j> the j-th bullet of group i (0-based) */
  step: (id: string) => `[data-testid="graph-diff-steps"] [data-step="${id}"]`,
  otherStep: '[data-testid="graph-diff-steps"] [data-step="other"]',
  diffPane: '[data-testid="diff-pane"]',
  diffFile: '[data-testid="diff-pane-file"]',
  hint: '[data-testid="graph-hint"]',
  steps: '[data-testid="graph-diff-steps"]',
  canvas: '.gx-canvas',
  paneBox: '.gx-pane-box',
  wrap: '.gx-wrap',
  divider: (name: 'steps' | 'diff') => `[data-testid="graph-diff-divider-${name}"]`,
  edgeTab: (name: 'steps' | 'graph' | 'diff') => `[data-testid="graph-diff-tab-${name}"]`
}
const STEP_ALL = ''
const STEP_3_1 = 'g2.0' // bullet 3.1: formatReceipt moves to receipt.ts
const STEP_1_1 = 'g0.0' // change-map bullet 1.1 of the body, the ledger class
const SYMBOL = 'placeOrder' // the changed function whose diff the last graph shot opens
/** The files of bullet 3.2, which the second description drops: neither has a changed symbol */
const LEFT_OUT = ['README.md', 'src/index.ts']

/** localStorage keys the Forge view reads (membrane, board mode) */
const STORE = {
  membrane: 'sovereign:forge:membrane',
  mode: 'sovereign:forge:mode',
  expanded: 'sovereign:forge:card-expanded'
}

// ── The fixture ─────────────────────────────────────────────────────────
const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/forge-review')
const BRANCH = 'feat/reservation-ledger'
/** A later commit on top of the head (build-repo.sh): the pull request after a push */
const PUSH_BRANCH = 'feat/reservation-ledger-push'
/** A head that no checkout has: the structure of this push fails */
const MISSING_HEAD = 'deadbeef'.repeat(5)
const REPO = 'acme-labs/pantry'
const M = 'forge-review'
/** Where the image keeps the checkout; the org is its parent folder (sovereign.Dockerfile) */
const ORG_PATH = '/app/.wt-fixtures/forge-review/org'
const CHECKOUT = `${ORG_PATH}/pantry`
const NODE = `github:github.com/${REPO}#7`
const DESCRIPTION = fs.readFileSync(path.join(FIXTURE, 'pr-body.md'), 'utf-8')
/** The same description without bullet 3.2 and its line of the block */
const PARTIAL = DESCRIPTION.split('\n')
  .filter((line) => !line.startsWith('- `src/index.ts`') && !line.startsWith('3.2:'))
  .join('\n')
const TITLE = 'Reserve stock while an order is placed'
/** The mock GitHub's control API, published by the stack on the host */
const MOCK = 'http://localhost:8910'

/** Build the fixture on the host to learn its shas: the same script gives the image's. */
async function fixtureShas(): Promise<{ base: string; head: string; push: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-review-'))
  const repo = path.join(dir, 'pantry')
  try {
    await exec('bash', [path.join(FIXTURE, 'build-repo.sh'), repo])
    const sha = async (ref: string) => (await exec('git', ['-C', repo, 'rev-parse', ref])).stdout.trim()
    return { base: await sha('main'), head: await sha(BRANCH), push: await sha(PUSH_BRANCH) }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function mock(action: string, body: unknown): Promise<void> {
  const res = await fetch(`${MOCK}/mock/github/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!res.ok) throw new Error(`mock ${action} → ${res.status} ${await res.text()}`)
}

interface ForgeNode {
  id: string
  kind: string
  structure?: { state: string; path: string; base: string; head: string; error?: string }
}

const forgeNode = async (): Promise<ForgeNode | undefined> =>
  (await api<{ nodes: ForgeNode[] }>('GET', `/api/forge?membrane=${M}`)).nodes.find((n) => n.id === NODE)

async function seed(shas: { base: string; head: string; push: string }): Promise<void> {
  const org = await api<{ id: string }>('POST', '/api/orgs', { name: 'Pantry', path: ORG_PATH })
  // Graphcoder must serve the checkout before the first sync: the work graph asks for a
  // change's structure once per head, and a refusal is not retried.
  const served = await until(
    async () => JSON.stringify(await api('GET', '/api/graphcoder/status')).includes(CHECKOUT),
    60_000
  )
  check(served, `Graphcoder serves ${CHECKOUT}`)
  await mock('reset', {})
  await mock('seed', {
    viewer: 'hex-agent',
    repos: [
      {
        repo: REPO,
        defaultBranch: 'main',
        branches: [
          { name: 'main', sha: shas.base },
          { name: BRANCH, sha: shas.head, ahead: 1, behind: 0 }
        ],
        issues: [
          { number: 3, title: 'Reserved stock never expires', author: 'sam-reporter' },
          { number: 4, title: 'Show held stock in the basket', author: 'sam-reporter' }
        ],
        pulls: [
          {
            number: 7,
            title: TITLE,
            body: DESCRIPTION,
            head: BRANCH,
            headSha: shas.head,
            base: 'main',
            author: 'alex-dev',
            state: 'OPEN',
            createdAt: '2026-11-30T16:30:00Z',
            updatedAt: '2026-11-30T17:00:00Z',
            mergeable: 'MERGEABLE',
            reviewRequests: ['jo-maintainer']
          }
        ],
        checks: [{ sha: shas.head, runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] }]
      }
    ]
  })
  await api('POST', '/api/membranes', { id: M, name: 'Pantry review', workspaceIds: [org.id] })
  await api('POST', `/api/forge/sync?membrane=${M}`, {})
  check(await until(async () => (await forgeNode()) !== undefined, 30_000), 'the pull request is in the work graph')
  await seedPlanning()
  // Both sides shoot the card with its structure computed, not "Computing…"
  const ready = await until(async () => (await forgeNode())?.structure?.state === 'ready', 120_000)
  const node = await forgeNode()
  check(
    ready,
    `the change's structure is ready (state ${node?.structure?.state}, ${node?.structure?.error ?? 'no error'})`
  )
}

const ISSUE = (n: number) => `github:github.com/${REPO}#${n}`

/**
 * The canvas data: the membrane's three milestones and the concept tree of the fixture's `mental-models/`
 * (config), two place records, a prerequisite that makes an item needed sooner, and one stored position.
 */
async function seedPlanning(): Promise<void> {
  const place = (id: string, body: object) =>
    api('PUT', `/api/forge/nodes/${encodeURIComponent(id)}/place?membrane=${M}`, body)
  await place(NODE, {
    concept: { repo: REPO, page: 'stock/reservations.md' },
    milestone: 'closed-beta',
    label: 'Reserve stock'
  })
  await place(ISSUE(3), { milestone: 'launch' })
  await api('POST', `/api/forge/edges?membrane=${M}`, { kind: 'depends-on', from: ISSUE(3), to: NODE })
  await api('PUT', `/api/forge/positions?membrane=${M}`, {
    positions: [{ id: NODE, region: 'closed-beta', x: 40, y: 60 }]
  })
  const g = await api<{
    milestones: Array<{ id: string }>
    concepts: Array<{ repo: string; ref: string; pages: Array<{ id: string }> }>
    positions: Array<{ id: string }>
    nodes: Array<{
      id: string
      label?: string
      placeSource?: string
      milestone?: { id: string; source: string }
    }>
  }>('GET', `/api/forge?membrane=${M}`)
  check(
    g.milestones.map((m) => m.id).join() === 'closed-beta,open-beta,launch',
    'the graph serves the three milestones'
  )
  check(
    // README.md and the eight pages its index links (GLOSSARY.md is skipped)
    g.concepts.length === 1 && g.concepts[0].pages.length === 9,
    `the concept tree has 9 pages (${g.concepts[0]?.pages.length})`
  )
  const pr = g.nodes.find((n) => n.id === NODE)
  check(pr?.label === 'Reserve stock' && pr.placeSource === 'user', 'the pull request carries its user place')
  check(pr?.milestone?.id === 'closed-beta' && pr.milestone.source === 'own', 'the pull request is in the closed beta')
  check(g.nodes.find((n) => n.id === ISSUE(3))?.milestone?.id === 'launch', 'the issue is tagged launch')
  check(
    g.nodes.some((n) => n.id === ISSUE(4)) && g.nodes.find((n) => n.id === ISSUE(4))!.milestone === undefined,
    'an untagged issue has no milestone (Not scheduled)'
  )
  check(g.positions.length === 1, 'the stored position is served')
}

/** Graphcoder's side: the structure is ready, and the three routes the tabs read answer. */
async function checkApi(shas: { base: string; head: string }): Promise<void> {
  const node = await forgeNode()
  if (node?.structure?.state !== 'ready') throw new Error('no structure: the API checks cannot run')
  const { path: repoPath, base: baseSha, head: headSha } = node.structure
  check(headSha === shas.head, `the structure's head is the fixture's head commit (${headSha.slice(0, 9)})`)

  const { body } = await api<{ body: string }>('GET', `/api/forge/body?membrane=${M}&node=${encodeURIComponent(NODE)}`)
  check(body.includes('<!-- change-map v1'), '/api/forge/body returns the description with its change-map block')

  const q = `path=${encodeURIComponent(repoPath)}&base=${baseSha}&head=${headSha}`
  const patch = await api<{ files: Record<string, string | null> }>('GET', `/api/graphcoder/patch?${q}`)
  const files = Object.keys(patch.files)
  check(
    files.length === 7 && files.includes('src/stock/ledger.ts'),
    `/api/graphcoder/patch returns the seven changed files (${files.length})`
  )

  const map = await api<{ bound: boolean; problems: string[]; groups: Array<{ steps: unknown[] }> }>(
    'POST',
    '/api/graphcoder/change-map',
    { path: repoPath, base: baseSha, head: headSha, body }
  )
  check(map.bound === true, '/api/graphcoder/change-map: bound')
  check(map.problems.length === 0, `/api/graphcoder/change-map: no problems ${JSON.stringify(map.problems)}`)
  check(map.groups.length === 3, `/api/graphcoder/change-map: three groups (${map.groups.length})`)
}

// ── Browser ─────────────────────────────────────────────────────────────
const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
`
/** The header's status dot flaps in the container; hidden in every shot (see thread-decisions-shots). */
const STATUS_DOT = 'button[title^="all services"], button[title^="service "]'

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(500)
}

async function shoot(page: Page, name: string): Promise<void> {
  await settle(page)
  await page.addStyleTag({ content: `${STATUS_DOT} { visibility: hidden !important; }` })
  const file = path.join(outDir, `${prefix}-forge-review-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

async function visible(loc: Locator, what: string, timeout = 20_000): Promise<boolean> {
  const ok = await loc
    .first()
    .waitFor({ state: 'visible', timeout })
    .then(
      () => true,
      () => false
    )
  check(ok, what)
  return ok
}

/** A fresh page on the Forge view (kanban board, the seeded membrane) with the card of the pull request open. */
async function openCard(page: Page, expanded = true): Promise<boolean> {
  await page.addInitScript(
    ([store, membrane, open]) => {
      localStorage.setItem('sovereign:deviceName', 'wind-tunnel')
      localStorage.setItem(store.membrane, membrane!)
      localStorage.setItem(store.mode, 'kanban')
      // Only the first load: a reload keeps what the card stored since.
      if (localStorage.getItem(store.expanded) === null) localStorage.setItem(store.expanded, open!)
    },
    [STORE, M, expanded ? '1' : '0'] as const
  )
  await page.goto(`${base}/?view=agent&tab=forge`, { waitUntil: 'load' })
  await page.addStyleTag({ content: STYLE })
  const card = page.locator(`${UI.kanbanCard}[data-node="${NODE}"]`)
  if (!(await visible(card, 'the pull request has a card on the Forge board'))) return false
  await card.first().click()
  return visible(page.locator(UI.card), 'the card opens')
}

async function openTab(page: Page, tab: string, root: string): Promise<boolean> {
  await page.getByTestId(tab).click()
  return visible(page.locator(root), `the ${tab} root shows`)
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const shas = await fixtureShas()
  console.log(`  fixture: base ${shas.base.slice(0, 9)}, head ${shas.head.slice(0, 9)}`)
  check(PARTIAL !== DESCRIPTION && !PARTIAL.includes('README.md'), 'the second description drops bullet 3.2')
  await seed(shas)
  await checkApi(shas)
  const symbolId = await symbolIdOf(SYMBOL)

  const browser = await chromium.launch({
    // SWT_CHROMIUM: a Chromium binary other than the one playwright-core is pinned to.
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    // A fixed moment after the pull request's last update, so its ages read the same on every run.
    const now = new Date('2026-12-01T10:00:00Z')
    const withPage = async (
      kind: 'desktop' | 'mobile' | 'phone',
      use: (page: Page) => Promise<void>,
      expanded = true
    ): Promise<void> => {
      const ctx = await browser.newContext({
        viewport:
          kind === 'desktop'
            ? { width: 1440, height: 900 }
            : kind === 'phone'
              ? { width: 412, height: 915 }
              : { width: 390, height: 844 },
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        isMobile: kind !== 'desktop',
        hasTouch: kind !== 'desktop'
      })
      const page = await ctx.newPage()
      await page.clock.install({ time: now })
      await page.clock.setFixedTime(now)
      try {
        if (await openCard(page, expanded)) await use(page)
      } finally {
        await ctx.close()
      }
    }
    await withPage('desktop', async (page) => {
      check(await page.locator(UI.overviewRoot).first().isVisible(), 'the card opens on its Overview tab')
      await shoot(page, 'overview')
      if (await openTab(page, UI.tab.review, UI.reviewRoot)) await shoot(page, 'review')
      if (await openTab(page, UI.tab.graph, UI.graphRoot)) {
        await graphShots(page, symbolId)
        if (!baseline) await panelChecks(page, symbolId)
      }
    })
    await withPage('mobile', async (page) => {
      if (!(await openTab(page, UI.tab.review, UI.reviewRoot))) return
      await shoot(page, 'mobile')
      if (await openTab(page, UI.tab.graph, UI.graphRoot)) await mobileGraph(page)
    })

    // The card's size is its own state: every tab in the collapsed card, then in the expanded one.
    for (const kind of ['desktop', 'phone'] as const) await withPage(kind, (page) => sizeShots(page, kind), false)

    // Last: this changes the description that the checks above read.
    await mock('pr', { repo: REPO, number: 7, body: PARTIAL })
    for (const [kind, name] of [
      ['desktop', 'graph-other'],
      ['mobile', 'mobile-other']
    ] as const) {
      await withPage(kind, async (page) => {
        if (await openTab(page, UI.tab.graph, UI.graphRoot)) await otherShot(page, name)
      })
    }

    // Then pushes to the pull request, with the graph diff open.
    await withPage('desktop', (page) => pushShots(page, shas))
  } finally {
    await browser.close()
  }
}

/**
 * The card's size belongs to the card, not to its tab: every tab in the collapsed card (desktop: the 360 px side card;
 * phone: the bottom sheet), then, after the expand button, every tab in the expanded one (desktop: the panel; phone:
 * the whole screen). `--baseline` shoots the base's tab-driven sizes, with no checks.
 */
async function sizeShots(page: Page, kind: 'desktop' | 'phone'): Promise<void> {
  const tabs = [
    ['overview', UI.overviewRoot],
    ['review', UI.reviewRoot],
    ['graph', UI.graphRoot]
  ] as const
  const view = page.viewportSize()!
  /** The sheet's top and height per state: the panel sits under the header, so only the two states compare */
  const sheet: Record<string, { y: number; height: number }> = {}
  for (const state of baseline ? (['collapsed'] as const) : (['collapsed', 'expanded'] as const)) {
    if (state === 'expanded') await page.getByTestId(UI.expand).click()
    const seen: string[] = []
    for (const [tab, root] of tabs) {
      if (!(await openTab(page, UI.tab[tab], root))) continue
      const b = await boxOf(page, kind === 'desktop' && state === 'collapsed' ? UI.card : UI.cardBox)
      // The collapsed side card is as tall as its tab needs; only its width is fixed.
      seen.push(
        kind === 'desktop' && state === 'collapsed'
          ? `${Math.round(b.width)}`
          : `${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.width)}x${Math.round(b.height)}`
      )
      if (!baseline) {
        if (state === 'collapsed' && kind === 'desktop')
          near(b.width, 360, `collapsed ${tab}: the side card is 360 wide`)
        if (state === 'expanded') near(b.width, view.width, `expanded ${tab}: the card covers the width`)
        sheet[state] = b
      }
      await shoot(page, `size-${kind}-${state}-${tab}`)
    }
    if (!baseline)
      check(new Set(seen).size === 1, `${kind} ${state}: the size is the same on every tab (${seen.join(' | ')})`)
  }
  if (!baseline && kind === 'phone')
    check(
      sheet.expanded.y < sheet.collapsed.y && sheet.expanded.height > sheet.collapsed.height,
      `the expanded sheet is taller than the collapsed one (${Math.round(sheet.expanded.height)} > ${Math.round(sheet.collapsed.height)})`
    )
}

/**
 * A push to the pull request while its Graph diff is open: first a head no checkout has (the structure fails), then a
 * real later commit (one file more). The old graph and the selected step must stay on screen with a note, and the new
 * graph swaps in. The cache read of the new head is held back at the browser so the computing note can be looked at.
 */
async function pushShots(page: Page, shas: { head: string; push: string }): Promise<void> {
  if (!(await openTab(page, UI.tab.graph, UI.graphRoot))) return
  await visible(page.locator(UI.graphSvg), 'the graph is laid out')
  const symbols = (): Promise<number> => page.locator(`${UI.graphSvg} g[data-symbol]`).count()
  const selected = (): Promise<string | null> => page.locator(UI.step(STEP_1_1)).first().getAttribute('aria-selected')
  const note = page.locator(UI.newer)
  const push = async (sha: string): Promise<void> => {
    await mock('pr', { repo: REPO, number: 7, headSha: sha })
    await api('POST', `/api/forge/sync?membrane=${M}`, {})
  }
  // A patch that fails to load would show in the pane: say what the server answered.
  page.on('response', async (res) => {
    if (!res.url().includes('/api/graphcoder/')) return
    const text = await res.text().catch((e) => `unreadable: ${e}`)
    console.log(`  ${res.url().split('?')[0].slice(-30)} ${res.status()} (${text.length} bytes) ${text.slice(0, 50)}`)
  })
  page.on('requestfailed', (req) => console.log(`  failed ${req.url().slice(-70)}: ${req.failure()?.errorText}`))
  /** The diff pane keeps the last loaded patch: no error, the same text as before the first push */
  let paneBefore = ''
  const paneKeepsDiff = async (when: string): Promise<void> => {
    const text = await page.locator(UI.diffPane).innerText()
    check(!text.includes('Could not load the diff'), `the diff pane has no error when ${when} (${text.slice(0, 80)})`)
    check(text === paneBefore, `the diff pane still shows the diff from before the push when ${when}`)
  }
  const allBefore = await symbols()
  await page.locator(UI.step(STEP_1_1)).first().click()
  await visible(page.locator(UI.diffPane), 'a step opens the diff pane')
  await settle(page)
  await sleep(1000)
  const stepBefore = await symbols()
  paneBefore = await page.locator(UI.diffPane).innerText()
  console.log(
    `  pane before the push: ${(await page.locator(UI.diffPane).innerText()).slice(0, 120).replace(/\n/g, ' ')}`
  )
  check(
    allBefore > 0 && stepBefore > 0,
    `the graph draws before the push (${allBefore} symbols, ${stepBefore} in the step)`
  )

  // 1. A push whose structure fails.
  await push(MISSING_HEAD)
  check(
    await until(async () => (await forgeNode())?.structure?.state === 'failed', 60_000),
    'the structure of a head no checkout has fails'
  )
  if (baseline) {
    await page
      .getByText('Could not compute the graph')
      .first()
      .waitFor({ timeout: 20_000 })
      .catch(() => undefined)
    await shoot(page, 'push-failed')
  } else {
    if (await visible(note, 'a note says the newer head failed')) {
      const text = await note.innerText()
      check(
        text.includes('Could not compute') && text.includes(MISSING_HEAD.slice(0, 8)),
        `the note names the head and the error (${text})`
      )
      check(text.includes(shas.head.slice(0, 8)), 'the note names the head on screen')
    }
    check((await symbols()) === stepBefore, 'the old graph is still drawn')
    await paneKeepsDiff('the structure failed')
    check((await selected()) === 'true', 'the step is still selected')
    await shoot(page, 'push-failed')
  }

  // 2. A real push, its cache read held.
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  await page.route('**/api/graphcoder/structure/cached**', async (route) => {
    if (route.request().url().includes(`head=${shas.push}`)) await held
    await route.continue()
  })
  await push(shas.push)
  check(
    await until(async () => (await forgeNode())?.structure?.head === shas.push, 20_000),
    'the node moves to the new head'
  )
  if (baseline) {
    await sleep(1500)
    await shoot(page, 'push-computing')
    release()
    await sleep(1500)
    await shoot(page, 'push-ready')
    return
  }
  if (await visible(note, 'a note says the newer head is being computed')) {
    const text = await note.innerText()
    check(
      text.includes('is being computed') && text.includes(shas.push.slice(0, 8)),
      `the note names the new head (${text})`
    )
  }
  check(
    (await page.getByText('Computing the graph').count()) === 0,
    'the graph is not replaced by "Computing the graph"'
  )
  check((await symbols()) === stepBefore, 'the old graph is still drawn while the new head loads')
  await paneKeepsDiff('the new head computes')
  check((await selected()) === 'true', 'the step is still selected')
  await shoot(page, 'push-computing')

  // 3. The new graph is ready: it swaps in place, the note goes, the step stays.
  release()
  check(await until(async () => (await note.count()) === 0, 20_000), 'the note goes when the new graph is ready')
  check((await selected()) === 'true', 'the step is still selected after the swap')
  await page.locator(UI.step(STEP_ALL)).first().click()
  check(
    await until(async () => (await symbols()) > allBefore, 15_000),
    `the new graph has more symbols (${await symbols()} > ${allBefore})`
  )
  await shoot(page, 'push-ready')
}

/** The description without bullet 3.2: "Other changes" holds what it named, and opens that diff. */
async function otherShot(page: Page, name: string): Promise<void> {
  await visible(page.locator(UI.graphSvg), 'the graph is laid out')
  await visible(page.locator(UI.step(STEP_1_1)), 'the steps of the second description are listed')
  const other = page.locator(UI.otherStep)
  if (baseline) {
    check((await other.count()) === 0, 'the base checkout has no Other changes row')
    await shoot(page, name)
    return
  }
  if (!(await visible(other, 'the list ends with an Other changes row'))) return
  const last = await page.locator('[data-testid="graph-diff-steps"] [data-step]').last().getAttribute('data-step')
  check(last === 'other', `Other changes is the last row (${last})`)
  const count = (await other.locator('.gx-step-count').innerText()).trim()
  check(count === String(LEFT_OUT.length), `it holds the ${LEFT_OUT.length} units left out (${count})`)
  // The desktop starts from a diff pane snapped shut: a pick must bring it back.
  const wide = page.viewportSize()!.width >= 600
  let paneWidth = 0
  if (wide) {
    await page.locator(UI.step(STEP_1_1)).first().click()
    await visible(page.locator(UI.diffPane), 'a step opens the diff pane')
    await settle(page)
    paneWidth = await widthOf(page, UI.paneBox)
    const wrap = await boxOf(page, UI.wrap)
    await dragTo(page, UI.divider('diff'), wrap.x + wrap.width - 60)
    check(!(await shows(page, UI.paneBox)), 'the diff pane is snapped shut before the pick')
  }
  await other.scrollIntoViewIfNeeded()
  await other.click()
  if (!(await visible(page.locator(UI.diffPane), 'selecting it opens the diff pane'))) return
  if (wide) {
    await settle(page)
    near(await widthOf(page, UI.paneBox), paneWidth, 'the pick brings the diff pane back at its width')
  }
  const files = page.locator(UI.diffFile)
  const shown = await until(async () => (await files.count()) === LEFT_OUT.length, 15_000)
  const paths = await files.evaluateAll((els) => els.map((el) => el.getAttribute('data-path')))
  check(shown && paths.join() === LEFT_OUT.join(), `the pane shows their files (${paths.join()})`)
  const text = await page.locator(UI.diffPane).innerText()
  check(
    text.includes('A reservation is released') && text.includes('ReservationLedger'),
    'the pane shows the changed lines of both files'
  )
  // On a phone the pane takes the whole width: the graph's "No symbols" note beside it must not paint over it.
  if (!wide) {
    const through = await page.locator(UI.graphRoot).evaluate((root) => {
      const note = root.querySelector('.gx-canvas .gx-note')
      if (!note) return false
      const range = document.createRange()
      range.selectNodeContents(note)
      return [...range.getClientRects()].some((r) =>
        note.contains(document.elementFromPoint(r.x + 2, r.y + r.height / 2))
      )
    })
    check(!through, "the graph's empty note does not show through the diff pane")
  }
  await shoot(page, name)
}

/** The id of the structure's symbol called `name`: what the graph box carries in data-symbol. */
async function symbolIdOf(name: string): Promise<string> {
  const node = await forgeNode()
  const s = node!.structure!
  const cached = await api<{ structure: { graph: { symbols: Array<{ id: string; name: string }> } } }>(
    'GET',
    `/api/graphcoder/structure/cached?path=${encodeURIComponent(s.path)}&base=${s.base}&head=${s.head}`
  )
  const hit = cached.structure.graph.symbols.find((x) => x.name === name)
  check(hit !== undefined, `the structure's graph has a symbol ${name}`)
  return hit?.id ?? name
}

/**
 * The step that holds the moved `formatReceipt` (bullet 3.1): its added lines show in receipt.ts and its removed lines
 * in checkout.ts, the file it left, and nothing else of checkout.ts (not `placeOrder`'s changes, which are step 2.1).
 */
async function movedStepChecks(page: Page): Promise<void> {
  await page.locator(UI.step(STEP_3_1)).first().click()
  if (!(await visible(page.locator(UI.diffPane), 'the moved-symbol step opens the diff pane'))) return
  const fileText = async (path: string): Promise<string | null> => {
    const section = page.locator(`${UI.diffFile}[data-path="${path}"]`)
    const found = await section
      .first()
      .waitFor({ timeout: 15_000 })
      .then(
        () => true,
        () => false
      )
    return found ? section.first().innerText() : null
  }
  const receipt = await fileText('src/orders/receipt.ts')
  const checkout = await fileText('src/orders/checkout.ts')
  check(
    receipt?.includes('export function formatReceipt') === true,
    'the moved symbol’s step shows its added lines in receipt.ts'
  )
  check(
    checkout !== null && checkout.includes('function formatReceipt') && checkout.includes('Total ${orderTotal'),
    'the moved symbol’s step shows its removed lines in checkout.ts'
  )
  check(
    checkout !== null && !checkout.includes('placeOrder') && !checkout.includes('ledger.reserve'),
    'the moved symbol’s step shows nothing else of checkout.ts'
  )
  await shoot(page, 'graph-step-moved')
}

/** All changes, a change-map step, then a symbol with its diff in the right pane. */
async function graphShots(page: Page, symbolId: string): Promise<void> {
  await visible(page.locator(UI.graphSvg), 'the graph is laid out')
  await page.locator(UI.step(STEP_ALL)).first().click()
  const boxes = await page.locator(`${UI.graphSvg} g[data-symbol]`).count()
  check(boxes > 0, `the graph draws symbols (${boxes})`)
  await shoot(page, 'graph')

  await page.locator(UI.step(STEP_1_1)).first().click()
  if (!baseline)
    check((await page.locator(UI.otherStep).count()) === 0, 'a description that binds every unit has no Other changes')
  if (await visible(page.locator(UI.diffPane), 'selecting a step opens the diff pane')) await shoot(page, 'graph-step')

  await movedStepChecks(page)

  await page.locator(UI.step(STEP_ALL)).first().click()
  const symbol = page.locator(`${UI.graphSvg} g[data-symbol="${symbolId}"]`)
  // "All changes" lays the graph out again: wait for the box rather than count at once
  const found = await symbol
    .first()
    .waitFor({ timeout: 15_000 })
    .then(
      () => true,
      () => false
    )
  check(found, `the graph has a box for ${SYMBOL} (${symbolId})`)
  if (!found) return
  await hoverChecks(page, symbol.first())
  await symbol.first().click()
  const pane = page.locator(UI.diffPane)
  if (await visible(pane, 'clicking a symbol opens the diff pane')) {
    const shown = await until(
      async () => ((await page.locator(UI.diffFile).first().innerText()) ?? '').trim().length > 0,
      15_000
    )
    check(shown, 'the diff pane shows text for the symbol')
    await sleep(100)
    // Only the symbol's own code: its changed lines, none of the removed `formatReceipt` (moved to receipt.ts, base
    // lines 18–22 right above it), none of the imports, `orderTotal` or the Order types around it.
    const text = await page.locator(UI.diffPane).innerText()
    check(
      text.includes('ledger.reserve(order.id') && text.includes('export function placeOrder'),
      `the diff pane shows ${SYMBOL}'s changed lines`
    )
    for (const outside of [
      'function formatReceipt',
      'x ${line.sku}',
      'Total ${orderTotal',
      'import { ',
      'export function orderTotal',
      'interface Order'
    ])
      check(!text.includes(outside), `the diff pane for ${SYMBOL} leaves out \`${outside}\``)
    await shoot(page, 'graph-symbol')
    // The symbol open in the diff pane has no hint: leave it and come back.
    await page.mouse.move(2, 2)
    await symbol.first().hover()
    await sleep(HINT_WAIT)
    check((await page.locator(UI.hint).count()) === 0, `the picked ${SYMBOL} shows no hover hint`)
  }
}

/** The longest a hint takes to show (its 300 ms pause, and the patch loading), ms; also how long to wait to see none */
const HINT_WAIT = 700

/** Hovering a changed symbol that no pane shows: a small hint with its own lines, inside its size cap. */
async function hoverChecks(page: Page, symbol: Locator): Promise<void> {
  await page.mouse.move(2, 2)
  await symbol.hover()
  const shown = await until(async () => (await page.locator(UI.hint).count()) > 0, 15_000)
  check(shown, `hovering ${SYMBOL} shows a hint`)
  if (!shown) return
  const hint = page.locator(UI.hint)
  await until(async () => (await hint.innerText()).includes('ledger.reserve(order.id'), 15_000)
  const text = await hint.innerText()
  check(
    text.includes(SYMBOL) && text.includes('ledger.reserve(order.id') && text.includes('export function placeOrder'),
    `the hint names ${SYMBOL} and shows its changed lines`
  )
  for (const outside of ['function formatReceipt', 'Total ${orderTotal', 'import { ', 'export function orderTotal'])
    check(!text.includes(outside), `the hint for ${SYMBOL} leaves out \`${outside}\``)
  const [box, area, size] = await Promise.all([
    hint.boundingBox(),
    boxOf(page, UI.graphSvg),
    hint.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
  ])
  check(
    !!box && box.width <= 721 && box.height <= 321,
    `the hint is within 720x320 (split) (${Math.round(box?.width ?? 0)}x${Math.round(box?.height ?? 0)})`
  )
  check(
    !!box && box.x >= area.x - 1 && box.y >= area.y - 1 && box.x + box.width <= area.x + area.width + 1,
    'the hint stays inside the graph'
  )
  check(size <= 12, `the hint's font is small (${size}px)`)
  check(
    (await hint.locator('[data-side="old"]').count()) > 0,
    'the hint is side by side, as the diff pane is by default'
  )
  await shoot(page, 'graph-hover')
  await page.mouse.move(2, 2)
  check((await page.locator(UI.hint).count()) === 0, 'the hint goes when the pointer leaves the symbol')
}

// ── The resizable panels ───────────────────────────────────────────────

const boxOf = async (page: Page, selector: string) => {
  const b = await page.locator(selector).first().boundingBox()
  if (!b) throw new Error(`no box for ${selector}`)
  return b
}
const widthOf = async (page: Page, selector: string): Promise<number> => (await boxOf(page, selector)).width
const shows = (page: Page, selector: string): Promise<boolean> => page.locator(selector).first().isVisible()
const near = (actual: number, expected: number, what: string): void =>
  check(Math.abs(actual - expected) <= 3, `${what} (${Math.round(actual)}, expected ${Math.round(expected)})`)

/** Press on `from` (a divider or an edge tab) and release with the pointer at `x`. */
async function dragTo(page: Page, from: string, x: number): Promise<void> {
  const b = await boxOf(page, from)
  const y = b.y + b.height / 2
  await page.mouse.move(b.x + b.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(x, y, { steps: 12 })
  await page.mouse.up()
  await settle(page)
}

async function pickSymbol(page: Page, symbolId: string): Promise<void> {
  await visible(page.locator(UI.graphSvg), 'the graph is laid out')
  await page.locator(`${UI.graphSvg} g[data-symbol="${symbolId}"]`).first().click()
  await visible(page.locator(`${UI.diffFile} .whitespace-pre`), 'the diff pane shows the lines')
  await settle(page)
}

/** The two halves of each hunk sit beside each other, and their rows line up. */
async function checkSideBySide(page: Page): Promise<void> {
  const half = (side: string) => page.locator(`${UI.diffFile} [data-side="${side}"]`)
  const [left, right] = [await half('old').first().boundingBox(), await half('new').first().boundingBox()]
  check(
    !!left && !!right && right.x >= left.x + left.width - 1 && Math.abs(left.y - right.y) < 1,
    `split: the old lines are left of the new lines (x ${Math.round(left?.x ?? 0)} and ${Math.round(right?.x ?? 0)})`
  )
  const hunks = await half('old').count()
  for (let i = 0; i < hunks; i++) {
    const tops = (side: string) =>
      half(side)
        .nth(i)
        .locator(':scope > div')
        .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)))
    const [old, now] = [await tops('old'), await tops('new')]
    check(old.join() === now.join(), `split: the rows of hunk ${i + 1} line up (${old.length} and ${now.length})`)
  }
}

async function panelChecks(page: Page, symbolId: string): Promise<void> {
  const root = await boxOf(page, UI.graphRoot)
  near(await widthOf(page, UI.steps), 340, 'the step list starts at its default width')
  check(await shows(page, UI.divider('steps')), 'there is a divider right of the step list')
  check(await shows(page, UI.divider('diff')), 'there is a divider left of the diff pane')

  await dragTo(page, UI.divider('steps'), root.x + 262)
  near(await widthOf(page, UI.steps), 260, 'dragging the first divider resizes the step list')

  const wrap = await boxOf(page, UI.wrap)
  const wanted = Math.round(wrap.width / 2)
  await dragTo(page, UI.divider('diff'), wrap.x + wrap.width - wanted - 2)
  near(await widthOf(page, UI.paneBox), wanted, 'dragging the second divider resizes the diff pane')
  near(await widthOf(page, UI.canvas), wrap.width - wanted - 4, 'the graph takes the rest')
  await shoot(page, 'resized')

  await page.locator(UI.diffPane).getByRole('button', { name: 'Split' }).click()
  await settle(page)
  await checkSideBySide(page)
  await shoot(page, 'split')

  await page.reload({ waitUntil: 'load' })
  await page.addStyleTag({ content: STYLE })
  const card = page.locator(`${UI.kanbanCard}[data-node="${NODE}"]`)
  await card.first().waitFor({ timeout: 20_000 })
  if (!(await shows(page, UI.card))) await card.first().click()
  await visible(page.locator(UI.graphRoot), 'after a reload the card is on its Graph diff tab')
  await pickSymbol(page, symbolId)
  near(await widthOf(page, UI.steps), 260, 'after a reload the step list keeps its width')
  near(await widthOf(page, UI.paneBox), wanted, 'after a reload the diff pane keeps its width')
  check(await shows(page, `${UI.diffFile} [data-side="old"]`), 'after a reload the diff is still side by side')

  await dragTo(page, UI.divider('steps'), root.x + 40)
  check(!(await shows(page, UI.steps)), 'dragged under its minimum, the step list snaps shut')
  check(await shows(page, UI.edgeTab('steps')), 'it leaves a tab at the left edge')
  const open = await boxOf(page, UI.wrap)
  await dragTo(page, UI.divider('diff'), open.x + open.width - 60)
  check(!(await shows(page, UI.paneBox)), 'dragged under its minimum, the diff pane snaps shut')
  check(await shows(page, UI.edgeTab('diff')), 'it leaves a tab at the right edge')
  near(await widthOf(page, UI.canvas), root.width, 'the graph has the whole width')
  await shoot(page, 'snapped')

  await page.locator(UI.edgeTab('steps')).click()
  await settle(page)
  near(await widthOf(page, UI.steps), 260, 'the left tab brings the step list back at its width')
  await page.locator(UI.edgeTab('diff')).click()
  await settle(page)
  near(await widthOf(page, UI.paneBox), wanted, 'the right tab brings the diff pane back at its width')

  const both = await boxOf(page, UI.wrap)
  await dragTo(page, UI.divider('diff'), both.x + 60)
  check(!(await shows(page, UI.canvas)), 'dragged over the graph, the graph snaps shut')
  near(await widthOf(page, UI.paneBox), both.width, 'the diff pane has the graph’s room')
  await shoot(page, 'graph-shut')
  await dragTo(page, UI.edgeTab('graph'), both.x + both.width - wanted - 2)
  check(await shows(page, UI.canvas), 'dragging its tab brings the graph back')
  near(await widthOf(page, UI.paneBox), wanted, 'the drag from the tab sizes the diff pane')
  const symbol = await boxOf(page, `${UI.graphSvg} g[data-symbol="${symbolId}"]`)
  check(symbol.width > 20, `the returned graph is drawn at a readable size (${Math.round(symbol.width)} px box)`)

  await page.locator(`${UI.diffPane} [aria-label="Close diff"]`).click()
  check(!(await shows(page, UI.divider('diff'))), 'a closed diff pane takes its divider with it')
}

/** The phone layout: no dividers, and a diff over the whole width. */
async function mobileGraph(page: Page): Promise<void> {
  await visible(page.locator(UI.graphSvg), 'phone: the graph is laid out')
  await shoot(page, 'mobile-graph')
  await page.locator(UI.step(STEP_1_1)).first().click()
  await visible(page.locator(`${UI.diffFile} .whitespace-pre`), 'phone: the step’s diff shows')
  if (!baseline) {
    check((await page.locator('[role="separator"][data-testid^="graph-diff-"]').count()) === 0, 'phone: no dividers')
    near(await widthOf(page, UI.paneBox), await widthOf(page, UI.graphRoot), 'phone: the diff has the whole width')
  }
  await shoot(page, 'mobile-graph-step')
}

finish(run)
