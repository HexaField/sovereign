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
//
// Last it edits the pull request's description so that bullet 3.2 is gone, which
// leaves `README.md` and `src/index.ts` (no changed symbol, so no graph box) in no
// step, and takes:
//
//   <prefix>-forge-review-graph-other.png  "Other changes" selected, 1440x900
//   <prefix>-forge-review-mobile-other.png the same at 390x844
//
// --baseline (a checkout without "Other changes"): the seed, then only the last two
// shots, of the Graph diff tab as it opens.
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
  overviewRoot: '[data-testid="forge-card-overview"]',
  reviewRoot: '[data-testid="forge-review"]',
  graphRoot: '[data-testid="graph-diff"]',
  graphSvg: '[data-testid="graph-diff-svg"]',
  /** A step row of the graph's list: '' is "All changes", g<i>.<j> the j-th bullet of group i (0-based) */
  step: (id: string) => `[data-testid="graph-diff-steps"] [data-step="${id}"]`,
  otherStep: '[data-testid="graph-diff-steps"] [data-step="other"]',
  diffPane: '[data-testid="diff-pane"]',
  diffFile: '[data-testid="diff-pane-file"]'
}
const STEP_ALL = ''
const STEP_1_1 = 'g0.0' // change-map bullet 1.1 of the body, the ledger class
const SYMBOL = 'placeOrder' // the changed function whose diff the last graph shot opens
/** The files of bullet 3.2, which the second description drops: neither has a changed symbol */
const LEFT_OUT = ['README.md', 'src/index.ts']

/** localStorage keys the Forge view reads (membrane, board mode) */
const STORE = { membrane: 'sovereign:forge:membrane', mode: 'sovereign:forge:mode' }

// ── The fixture ─────────────────────────────────────────────────────────
const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/forge-review')
const BRANCH = 'feat/reservation-ledger'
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
async function fixtureShas(): Promise<{ base: string; head: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-review-'))
  const repo = path.join(dir, 'pantry')
  try {
    await exec('bash', [path.join(FIXTURE, 'build-repo.sh'), repo])
    const sha = async (ref: string) => (await exec('git', ['-C', repo, 'rev-parse', ref])).stdout.trim()
    return { base: await sha('main'), head: await sha(BRANCH) }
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

async function seed(shas: { base: string; head: string }): Promise<void> {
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
async function openCard(page: Page): Promise<boolean> {
  await page.addInitScript(
    ([store, membrane]) => {
      localStorage.setItem('sovereign:deviceName', 'wind-tunnel')
      localStorage.setItem(store.membrane, membrane!)
      localStorage.setItem(store.mode, 'kanban')
    },
    [STORE, M] as const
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
  if (!baseline) await checkApi(shas)
  const symbolId = baseline ? undefined : await symbolIdOf(SYMBOL)

  const browser = await chromium.launch({
    // SWT_CHROMIUM: a Chromium binary other than the one playwright-core is pinned to.
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    // A fixed moment after the pull request's last update, so its ages read the same on every run.
    const now = new Date('2026-12-01T10:00:00Z')
    const withPage = async (kind: 'desktop' | 'mobile', use: (page: Page) => Promise<void>): Promise<void> => {
      const ctx = await browser.newContext({
        viewport: kind === 'desktop' ? { width: 1440, height: 900 } : { width: 390, height: 844 },
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        isMobile: kind === 'mobile',
        hasTouch: kind === 'mobile'
      })
      const page = await ctx.newPage()
      await page.clock.install({ time: now })
      await page.clock.setFixedTime(now)
      try {
        if (await openCard(page)) await use(page)
      } finally {
        await ctx.close()
      }
    }
    if (!baseline) {
      await withPage('desktop', async (page) => {
        check(await page.locator(UI.overviewRoot).first().isVisible(), 'the card opens on its Overview tab')
        await shoot(page, 'overview')
        if (await openTab(page, UI.tab.review, UI.reviewRoot)) await shoot(page, 'review')
        if (await openTab(page, UI.tab.graph, UI.graphRoot)) await graphShots(page, symbolId)
      })
      await withPage('mobile', async (page) => {
        if (await openTab(page, UI.tab.review, UI.reviewRoot)) await shoot(page, 'mobile')
      })
    }

    await mock('pr', { repo: REPO, number: 7, body: PARTIAL })
    for (const [kind, name] of [
      ['desktop', 'graph-other'],
      ['mobile', 'mobile-other']
    ] as const) {
      await withPage(kind, async (page) => {
        if (await openTab(page, UI.tab.graph, UI.graphRoot)) await otherShot(page, name)
      })
    }
  } finally {
    await browser.close()
  }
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
  await other.scrollIntoViewIfNeeded()
  await other.click()
  if (!(await visible(page.locator(UI.diffPane), 'selecting it opens the diff pane'))) return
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
  if (page.viewportSize()!.width < 600) {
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

/** All changes, a change-map step, then a symbol with its diff in the right pane. */
async function graphShots(page: Page, symbolId: string | undefined): Promise<void> {
  await visible(page.locator(UI.graphSvg), 'the graph is laid out')
  await page.locator(UI.step(STEP_ALL)).first().click()
  const boxes = await page.locator(`${UI.graphSvg} g[data-symbol]`).count()
  check(boxes > 0, `the graph draws symbols (${boxes})`)
  await shoot(page, 'graph')

  await page.locator(UI.step(STEP_1_1)).first().click()
  check((await page.locator(UI.otherStep).count()) === 0, 'a description that binds every unit has no Other changes')
  if (await visible(page.locator(UI.diffPane), 'selecting a step opens the diff pane')) await shoot(page, 'graph-step')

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
  await symbol.first().click()
  const pane = page.locator(UI.diffPane)
  if (await visible(pane, 'clicking a symbol opens the diff pane')) {
    const shown = await until(
      async () => ((await page.locator(UI.diffFile).first().innerText()) ?? '').trim().length > 0,
      15_000
    )
    check(shown, 'the diff pane shows text for the symbol')
    await sleep(100)
    await shoot(page, 'graph-symbol')
  }
}

finish(run)
