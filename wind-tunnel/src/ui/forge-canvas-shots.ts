// UI lane: the Forge canvas by milestone — regions (Not scheduled among them), goal
// cards, the ruler, focus, stored positions, the Tree panel's Concepts tab, the
// Outline in both groupings, the node card's Plan section and the Key — in a
// browser at 1600x1000.
//
// Seeds a small pantry shop through the wind tunnel's own API, on the membrane
// `forge-review` (repo acme-labs/pantry, three milestones and the concept tree of
// fixtures/forge-review/mental-models in docker/config.json; the checkout is built
// into the image by docker/sovereign.Dockerfile, the org is made over it here):
// two goals with five streams, seventeen open issues and pull requests spread over
// the milestones (two untagged in untagged streams: Not scheduled), one merged pull
// request and one closed issue in the past, five depends-on edges (one
// prerequisite in a later milestone than what needs it), a stream milestone,
// concept places and labels. A stored position is dropped when its item's
// milestone changes. Shots:
//
//   <prefix>-forge-canvas-fit.png             the canvas fitted: regions, headers, trees, ruler
//   <prefix>-forge-canvas-focus.png           a stream picked: the rest dimmed
//   <prefix>-forge-canvas-dragged.png         a card dragged, after a reload (the stored place)
//   <prefix>-forge-canvas-unscheduled.png     the Not scheduled region, zoomed in
//   <prefix>-forge-canvas-concepts.png        the Tree panel's Concepts tab, a page picked
//   <prefix>-forge-canvas-outline-goals.png   Outline mode, grouped by goal
//   <prefix>-forge-canvas-outline-concepts.png Outline mode, grouped by concept
//   <prefix>-forge-canvas-plan.png            a node card's Overview with its Plan section
//   <prefix>-forge-canvas-key.png             the Key legend
//   <prefix>-forge-canvas-kanban.png          the Kanban (milestone chips); the log lists each PR's structure state
//   <prefix>-forge-canvas-status-kanban.png   the status tip next to the mouse on a Kanban card
//   <prefix>-forge-canvas-status-card.png     the node card: its status line under the title, above the tabs
//   <prefix>-forge-canvas-status-canvas.png   the status tip next to the mouse on a canvas card
//   <prefix>-forge-canvas-sprint-kanban.png   the Kanban with "This sprint" on: only the current sprint's cards
//   <prefix>-forge-canvas-sprint-menu.png     the Sprint menu: This sprint, then the other sprints with counts
//   <prefix>-forge-canvas-sprint-card.png     a node card's Plan section with its Sprint
//
// Status lines: three items get an agent's status (their task's transientState,
// through PATCH /api/tasks/:id); a forge sync after it must leave them as they are.
//
// Sprints: four items get a sprint (PUT …/place `sprint`, a Monday). The browser's clock is Tuesday
// 1 Dec 2026, so "this sprint" is Monday 30 Nov.
//
// --baseline (a checkout from before the canvas by milestone): the same seed minus
// what the base has no route for (places, positions), then the canvas fitted, the
// focus and the Tree panel (<prefix>-forge-canvas-{fit,focus,tree}.png), with no
// asserts on the new features. Its docker/config.json must lose forge.milestones
// and forge.mentalModels, which the base's config schema rejects.
//
// Determinism: a frozen clock, animations off, one font stack, a fixed
// locale/timezone/colour scheme/scale, the status dot hidden, fixed dates on
// every seeded item.
//
//   npx tsx src/ui/forge-canvas-shots.ts --sovereign-url http://localhost:5811 \
//     --out .screenshots --prefix after

import { chromium, type Locator, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { api, base, baseline, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

/** The client's test ids, in one place: adjust here when the client moves them. */
const UI = {
  canvas: '[data-testid="forge-canvas"]',
  kanbanCard: '[data-testid="forge-kanban-card"]', // + [data-node="<node id>"]
  card: '[data-testid="forge-card"]',
  cardClose: '[data-testid="forge-card-close"]',
  mode: (m: string) => `[data-testid="forge-mode-${m}"]`,
  treeTab: (a: string) => `[data-testid="forge-tree-tab-${a}"]`,
  outlineBy: (a: string) => `[data-testid="forge-outline-by-${a}"]`,
  treeToggle: '[data-testid="forge-tree-toggle"]',
  treeNode: '[data-testid="forge-tree-node"]',
  conceptRow: '[data-testid="forge-concepts-row"]',
  outline: '[data-testid="forge-outline"]',
  ruler: '[data-testid="forge-ruler"]',
  rulerLate: '[data-testid="forge-ruler-late"]',
  key: '[data-testid="forge-key"]',
  keyLegend: '[data-testid="forge-key-legend"]',
  plan: '[data-testid="forge-card-plan"]',
  milestone: '[data-testid="forge-card-milestone"]',
  streamCard: '[data-testid="forge-stream-card"]',
  streamFocus: '[data-testid="forge-stream-card-focus"]'
}

/** localStorage keys the Forge view reads (membrane, board mode) */
const STORE = { membrane: 'sovereign:forge:membrane', mode: 'sovereign:forge:mode' }

// ── The seed ────────────────────────────────────────────────────────────
const REPO = 'acme-labs/pantry'
const M = 'forge-review'
/** Where the image keeps the fixture checkout; the org is its parent folder (sovereign.Dockerfile) */
const ORG_PATH = '/app/.wt-fixtures/forge-review/org'
const CHECKOUT = `${ORG_PATH}/pantry`
const MOCK = 'http://localhost:8910'
const id = (n: number) => `github:github.com/${REPO}#${n}`

type Milestone = 'closed-beta' | 'open-beta' | 'launch'
interface Item {
  n: number
  kind: 'issue' | 'pr'
  title: string
  stream: string
  /** Own milestone tag; none: the stream's, else Not scheduled */
  milestone?: Milestone
  concept?: string
  label?: string
  draft?: boolean
  /** Past work: merged (a PR) or closed (an issue) on this date */
  done?: string
}

/** Goals (root streams) and their streams, in order. */
const GOALS: Array<{ name: string; streams: string[] }> = [
  { name: 'Checkout that holds stock', streams: ['Reservations', 'Checkout flow', 'Receipts'] },
  { name: 'Find and deliver', streams: ['Search', 'Delivery slots'] }
]
/** A stream's own milestone: its untagged items take it. */
const STREAM_MILESTONE: Record<string, Milestone> = { Receipts: 'open-beta' }

const ITEMS: Item[] = [
  // The past
  { n: 8, kind: 'issue', title: 'List products on shelves', stream: 'Checkout flow', done: '2026-11-18T12:00:00Z' },
  { n: 9, kind: 'pr', title: 'Shelf and checkout basics', stream: 'Checkout flow', done: '2026-11-24T15:00:00Z' },
  // Closed beta
  {
    n: 10,
    kind: 'pr',
    title: 'Hold stock for ten minutes at checkout',
    stream: 'Reservations',
    milestone: 'closed-beta',
    concept: 'stock/reservations.md',
    label: 'Hold stock'
  },
  {
    n: 11,
    kind: 'issue',
    title: 'Release held stock when a basket empties',
    stream: 'Reservations',
    milestone: 'closed-beta',
    concept: 'stock/reservations.md'
  },
  {
    n: 12,
    kind: 'pr',
    title: 'Pay by card at checkout',
    stream: 'Checkout flow',
    milestone: 'closed-beta',
    concept: 'orders/checkout.md',
    label: 'Card payments'
  },
  {
    n: 13,
    kind: 'issue',
    title: 'Show the basket total with tax',
    stream: 'Checkout flow',
    milestone: 'closed-beta',
    concept: 'orders/checkout.md'
  },
  {
    n: 14,
    kind: 'issue',
    title: 'Search by product name',
    stream: 'Search',
    milestone: 'closed-beta',
    concept: 'search.md'
  },
  // Open beta
  { n: 15, kind: 'issue', title: 'Email a receipt after payment', stream: 'Receipts', concept: 'orders/checkout.md' },
  { n: 16, kind: 'pr', title: 'Printable receipt page', stream: 'Receipts', draft: true },
  {
    n: 17,
    kind: 'issue',
    title: 'Pick a delivery slot',
    stream: 'Delivery slots',
    milestone: 'open-beta',
    concept: 'orders/delivery.md',
    label: 'Delivery slots'
  },
  {
    n: 18,
    kind: 'issue',
    title: 'Filter search by aisle',
    stream: 'Search',
    milestone: 'open-beta',
    concept: 'search.md'
  },
  {
    n: 19,
    kind: 'issue',
    title: 'Expire held stock overnight',
    stream: 'Reservations',
    milestone: 'open-beta',
    concept: 'stock/reservations.md'
  },
  // Launch
  {
    n: 20,
    kind: 'issue',
    title: 'Delivery routes per driver',
    stream: 'Delivery slots',
    milestone: 'launch',
    concept: 'orders/delivery.md'
  },
  {
    n: 21,
    kind: 'issue',
    title: 'Price rules for bundles',
    stream: 'Checkout flow',
    milestone: 'launch',
    concept: 'pricing.md',
    label: 'Bundle prices'
  },
  {
    n: 22,
    kind: 'issue',
    title: 'Search suggestions as you type',
    stream: 'Search',
    milestone: 'launch',
    concept: 'search.md'
  },
  { n: 23, kind: 'issue', title: 'Refund a returned order', stream: 'Receipts', milestone: 'launch' },
  {
    n: 24,
    kind: 'issue',
    title: 'Restock alerts for empty shelves',
    stream: 'Reservations',
    milestone: 'launch',
    concept: 'stock/shelves.md'
  },
  // Not scheduled: no tag of its own, none on its stream
  { n: 25, kind: 'issue', title: 'Gift cards at checkout', stream: 'Checkout flow', concept: 'orders/checkout.md' },
  { n: 26, kind: 'issue', title: 'Saved shopping lists', stream: 'Search' }
]
/** depends-on: [needer, prerequisite]. #13 (closed beta) needs #21 (launch): drawn before its prerequisite. */
const DEPENDS: Array<[number, number]> = [
  [15, 12],
  [18, 14],
  [19, 11],
  [20, 17],
  [13, 21]
]
/** The needer whose prerequisite sits in a later milestone, and that prerequisite */
const LATE = 13
const LATER = 21
/** The item whose stored position goes when its milestone changes, and the card the drag moves */
const RETAGGED = 24
const DRAGGED = 22
/** Untagged items in untagged streams: the Not scheduled region */
const UNTAGGED = [25, 26]
const FOCUS_STREAM = 'Search'
const CONCEPT = 'Search'
/** The status lines agents wrote, by item; STATUS_ITEM is the one the shots hover and open. */
const STATUS: Record<number, string> = {
  10: 'Review fixes pushed: the hold now ends when payment fails. Waiting for CI.',
  12: 'Card payments work in the sandbox; the receipt email is next.',
  14: 'Reading the product table; the search index comes first.'
}
const STATUS_ITEM = 10

async function mock(action: string, body: unknown): Promise<void> {
  const res = await fetch(`${MOCK}/mock/github/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!res.ok) throw new Error(`mock ${action} → ${res.status} ${await res.text()}`)
}

/** A fixed date per item, an hour apart, so ages and the past's x never depend on the run. */
const created = (n: number) => new Date(Date.parse('2026-11-10T09:00:00Z') + n * 3_600_000).toISOString()
const updated = (n: number) => new Date(Date.parse('2026-11-28T09:00:00Z') + n * 3_600_000).toISOString()

interface Graph {
  milestones: Array<{ id: string }>
  concepts?: Array<{ pages: Array<{ id: string }> }>
  positions?: Array<{ id: string; region: string; x: number; y: number }>
  nodes: Array<{
    id: string
    label?: string
    state?: string
    milestone?: { id: string; source: string }
    structure?: { state: string; error?: string }
    taskId?: string
    status?: string
    sprint?: string
  }>
}
const graph = () => api<Graph>('GET', `/api/forge?membrane=${M}`)

async function seed(): Promise<void> {
  const org = await api<{ id: string }>('POST', '/api/orgs', { name: 'Pantry', path: ORG_PATH })
  check(
    await until(async () => JSON.stringify(await api('GET', '/api/graphcoder/status')).includes(CHECKOUT), 60_000),
    `Graphcoder serves ${CHECKOUT}`
  )
  await mock('reset', {})
  const issues = ITEMS.filter((i) => i.kind === 'issue').map((i) => ({
    number: i.n,
    title: i.title,
    author: 'sam-reporter',
    createdAt: created(i.n),
    updatedAt: i.done ?? updated(i.n),
    ...(i.done ? { state: 'CLOSED', closedAt: i.done } : {})
  }))
  const pulls = ITEMS.filter((i) => i.kind === 'pr').map((i) => ({
    number: i.n,
    title: i.title,
    head: `feat/item-${i.n}`,
    base: 'main',
    author: 'alex-dev',
    isDraft: !!i.draft,
    createdAt: created(i.n),
    updatedAt: i.done ?? updated(i.n),
    ...(i.done ? { state: 'MERGED', closedAt: i.done, mergedAt: i.done } : { state: 'OPEN' }),
    mergeable: 'MERGEABLE'
  }))
  await mock('seed', { viewer: 'hex-agent', repos: [{ repo: REPO, defaultBranch: 'main', issues, pulls }] })
  await api('POST', '/api/membranes', { id: M, name: 'Pantry', workspaceIds: [org.id] })
  await api('POST', `/api/forge/sync?membrane=${M}`, {})
  check(
    await until(async () => {
      const ids = new Set((await graph()).nodes.map((n) => n.id))
      return ITEMS.filter((i) => !i.done).every((i) => ids.has(id(i.n)))
    }, 30_000),
    'every open seeded item is in the work graph'
  )

  // The goal tree
  const streamIds = new Map<string, string>()
  for (const goal of GOALS) {
    const g = await api<{ id: string }>('POST', `/api/forge/streams?membrane=${M}`, { name: goal.name })
    streamIds.set(goal.name, g.id)
    for (const s of goal.streams) {
      const c = await api<{ id: string }>('POST', `/api/forge/streams?membrane=${M}`, { name: s, parentId: g.id })
      streamIds.set(s, c.id)
    }
  }
  for (const i of ITEMS)
    await api('POST', `/api/forge/streams/${encodeURIComponent(streamIds.get(i.stream)!)}/members?membrane=${M}`, {
      nodeId: id(i.n)
    })
  for (const [needer, prereq] of DEPENDS)
    await api('POST', `/api/forge/edges?membrane=${M}`, { kind: 'depends-on', from: id(needer), to: id(prereq) })
  if (baseline) return

  // The places (the new routes)
  const place = (nodeId: string, body: object) =>
    api('PUT', `/api/forge/nodes/${encodeURIComponent(nodeId)}/place?membrane=${M}`, body)
  for (const [stream, milestone] of Object.entries(STREAM_MILESTONE)) await place(streamIds.get(stream)!, { milestone })
  for (const i of ITEMS) {
    const body = {
      ...(i.milestone ? { milestone: i.milestone } : {}),
      ...(i.concept ? { concept: { repo: REPO, page: i.concept } } : {}),
      ...(i.label ? { label: i.label } : {})
    }
    if (Object.keys(body).length) await place(id(i.n), body)
  }
  // A stored position goes when its item's milestone changes.
  await api('PUT', `/api/forge/positions?membrane=${M}`, {
    positions: [{ id: id(RETAGGED), region: 'launch', x: 24, y: 520 }]
  })
  const storedOf = async () => (await graph()).positions?.some((p) => p.id === id(RETAGGED)) ?? false
  check(await storedOf(), 'the stored position is served')
  await place(id(RETAGGED), { milestone: 'launch' })
  check(await storedOf(), 'the same milestone keeps the stored position')
  await place(id(RETAGGED), { milestone: 'open-beta' })
  check(!(await storedOf()), 'a milestone change drops the stored position')
  await place(id(RETAGGED), { milestone: 'launch' })
  await checkSeed(streamIds)
  if (!baseline) {
    await seedStatus()
    await seedSprints()
  }
}

/** The agents' status lines: written on each item's task, kept through a forge sync. */
async function seedStatus(): Promise<void> {
  const gr = await graph()
  for (const [n, text] of Object.entries(STATUS)) {
    const taskId = gr.nodes.find((x) => x.id === id(Number(n)))?.taskId
    check(!!taskId, `#${n} has a task`)
    if (taskId) await api('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { transientState: text })
  }
  await api('POST', `/api/forge/sync?membrane=${M}`, {})
  const after = await graph()
  for (const [n, text] of Object.entries(STATUS))
    check(
      after.nodes.find((x) => x.id === id(Number(n)))?.status === text,
      `#${n} keeps the agent's status line through a sync`
    )
}

/** The sprints, by item: three in this sprint (the frozen browser clock's week), one in the next. */
const SPRINTS: Record<number, string> = { 10: '2026-11-30', 12: '2026-11-30', 22: '2026-11-30', 14: '2026-12-07' }
const THIS_SPRINT = [10, 12, 22]

async function seedSprints(): Promise<void> {
  for (const [n, sprint] of Object.entries(SPRINTS))
    await api('PUT', `/api/forge/nodes/${encodeURIComponent(id(Number(n)))}/place?membrane=${M}`, { sprint })
  const gr = await graph()
  check(
    Object.entries(SPRINTS).every(([n, s]) => gr.nodes.find((x) => x.id === id(Number(n)))?.sprint === s),
    'the graph serves each item its sprint'
  )
  const refused = await fetch(`${base}/api/forge/nodes/${encodeURIComponent(id(11))}/place?membrane=${M}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sprint: '2026-12-01' })
  })
  check(refused.status === 400, `a sprint that is not a Monday is refused (${refused.status})`)
}

/** The served graph carries what the shots rely on. */
async function checkSeed(streamIds: Map<string, string>): Promise<void> {
  // The concept tree loads from the checkout after the first sync.
  const pages = async () => (await graph()).concepts?.[0]?.pages.length ?? 0
  // README.md and the eight pages its index links (GLOSSARY.md is skipped)
  check(await until(async () => (await pages()) === 9, 30_000), `the concept tree has 9 pages (${await pages()})`)
  const gr = await graph()
  const node = (n: number) => gr.nodes.find((x) => x.id === id(n))
  check(
    gr.milestones.map((m) => m.id).join() === 'closed-beta,open-beta,launch',
    'the graph serves the three milestones'
  )
  check(node(10)?.label === 'Hold stock', 'a label is served')
  check(
    node(15)?.milestone?.id === 'open-beta' && node(15)?.milestone?.source !== 'own',
    'an untagged item takes its stream milestone'
  )
  check(
    UNTAGGED.every((n) => node(n) && node(n)!.milestone === undefined),
    'an item with no tag on itself or its streams has no milestone'
  )
  // A loop is refused: #21 depending on #13 would close one.
  const loop = await fetch(`${base}/api/forge/edges?membrane=${M}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'depends-on', from: id(LATER), to: id(LATE) })
  })
  check(loop.status >= 400, `a depends-on loop is refused (${loop.status})`)
  check(streamIds.size === 7, 'two goals and five streams')
}

// ── Browser ─────────────────────────────────────────────────────────────
const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
`
const STATUS_DOT = 'button[title^="all services"], button[title^="service "]'

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(600)
  await page.addStyleTag({ content: `${STATUS_DOT} { visibility: hidden !important; }` })
  const file = path.join(outDir, `${prefix}-forge-canvas-${name}.png`)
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

/** Open the Forge view on the seeded membrane in `mode`; the canvas fitted when it is the graph. */
async function open(page: Page, mode: 'graph' | 'kanban' | 'outline'): Promise<void> {
  await page.goto(`${base}/?view=agent&tab=forge`, { waitUntil: 'load' })
  await page.addStyleTag({ content: STYLE })
  await page
    .locator(UI.mode(mode))
    .first()
    .click({ timeout: 20_000 })
    .catch(() => undefined)
  if (mode === 'graph') {
    await visible(page.locator(UI.canvas), 'the canvas shows')
    await until(
      async () => Number((await page.locator(UI.canvas).first().getAttribute('data-nodes-drawn')) ?? 0) > 0,
      20_000
    )
    await fit(page)
  }
}

async function fit(page: Page): Promise<void> {
  await page.getByTitle('Fit (F)').first().click()
  await page.waitForTimeout(300)
}

async function selectedRect(page: Page): Promise<{ x: number; y: number; w: number; h: number } | null> {
  const text = await page.locator(UI.canvas).first().getAttribute('data-selected-rect')
  if (!text) return null
  const [x, y, w, h] = text.split(',').map(Number)
  return { x, y, w, h }
}

/** Select a node through the Kanban (a click selects it), then back to the canvas. */
async function selectOnCanvas(page: Page, nodeId: string): Promise<void> {
  await page.locator(UI.mode('kanban')).first().click()
  await page.locator(`${UI.kanbanCard}[data-node="${nodeId}"]`).first().click()
  await page.locator(UI.mode('graph')).first().click()
  await visible(page.locator(UI.canvas), 'the canvas is back')
  await page.waitForTimeout(300)
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  await seed()

  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    // A fixed moment after the newest seeded update, so ages and NOW read the same on every run.
    const now = new Date('2026-12-01T10:00:00Z')
    const ctx = await browser.newContext({
      viewport: { width: 1600, height: 1000 },
      deviceScaleFactor: 1,
      locale: 'en-US',
      timezoneId: 'UTC',
      colorScheme: 'light',
      reducedMotion: 'reduce'
    })
    await ctx.addInitScript(
      ([store, membrane]) => {
        localStorage.setItem('sovereign:deviceName', 'wind-tunnel')
        localStorage.setItem(store.membrane, membrane!)
      },
      [STORE, M] as const
    )
    const page = await ctx.newPage()
    await page.clock.install({ time: now })
    await page.clock.setFixedTime(now)
    try {
      await open(page, 'graph')
      if (!baseline) {
        await visible(page.locator(UI.ruler), 'the ruler shows')
        check(await page.locator(UI.rulerLate).first().isVisible(), 'the ruler counts a card before its prerequisite')
      }
      await shoot(page, 'fit')

      // (b) A stream focus: open the Tree panel and pick the stream.
      await page.locator(UI.treeToggle).first().click()
      // The row's own label (its "Move to…" select lists every stream, so match the label, not the row)
      const row = page.locator(`${UI.treeNode} label`).filter({ has: page.getByText(FOCUS_STREAM, { exact: true }) })
      if (await visible(row, `the Tree panel lists ${FOCUS_STREAM}`)) await row.first().locator('input').click()
      await page.keyboard.press('Escape')
      await fit(page)
      await shoot(page, 'focus')
      // The baseline: the Tree panel itself, then stop.
      if (baseline) {
        await page.locator(UI.treeToggle).first().click()
        await shoot(page, 'tree')
        return
      }
      // Clear the pick
      await page.locator(UI.treeToggle).first().click()
      await page.getByTestId('forge-tree-clear').first().click()
      await page.keyboard.press('Escape')

      // (c) The Not scheduled region: zoom in on an untagged card (from Fit: the focus moved the camera).
      await fit(page)
      await selectOnCanvas(page, id(UNTAGGED[0]))
      const u = await selectedRect(page)
      check(!!u, 'an untagged card is drawn')
      await page
        .locator(UI.cardClose)
        .first()
        .click()
        .catch(() => undefined)
      if (u) {
        const box = (await page.locator(UI.canvas).first().boundingBox())!
        await page.mouse.move(box.x + u.x + u.w / 2, box.y + u.y + u.h / 2)
        for (let i = 0; i < 2; i++) await page.mouse.wheel(0, -150)
        await shoot(page, 'unscheduled')
      }
      await fit(page)

      // (d) Drag a card, reload: it stays (the API holds its place).
      await selectOnCanvas(page, id(DRAGGED))
      const r = await selectedRect(page)
      check(!!r, 'the canvas reports the selected card')
      await page
        .locator(UI.cardClose)
        .first()
        .click()
        .catch(() => undefined)
      if (r) {
        const from = { x: r.x + r.w / 2, y: r.y + r.h / 2 }
        const box = (await page.locator(UI.canvas).first().boundingBox())!
        await page.mouse.move(box.x + from.x, box.y + from.y)
        await page.mouse.down()
        for (let i = 1; i <= 10; i++) await page.mouse.move(box.x + from.x - 8 * i, box.y + from.y + 14 * i)
        await page.mouse.up()
        const stored = await until(
          async () => (await graph()).positions?.some((p) => p.id === id(DRAGGED)) ?? false,
          5_000
        )
        check(stored, 'the dragged card has a stored position')
        const before = (await graph()).positions?.find((p) => p.id === id(DRAGGED))
        await open(page, 'graph')
        await selectOnCanvas(page, id(DRAGGED))
        const after = await selectedRect(page)
        await page
          .locator(UI.cardClose)
          .first()
          .click()
          .catch(() => undefined)
        const again = (await graph()).positions?.find((p) => p.id === id(DRAGGED))
        check(
          !!before && !!again && before.x === again.x && before.y === again.y,
          `the stored place survives a reload (${JSON.stringify(again)})`
        )
        check(!!after, 'the dragged card is drawn after the reload')
        await shoot(page, 'dragged')
      }

      // (e) The Tree panel's Concepts tab, a page picked.
      await page.locator(UI.treeToggle).first().click()
      await page.locator(UI.treeTab('concepts')).first().click()
      const concept = page.locator(UI.conceptRow).filter({ hasText: CONCEPT }).first()
      if (await visible(concept, `the concept outline lists ${CONCEPT}`)) await concept.click()
      await fit(page)
      // Fit can take the focus off the panel; the shot shows the outline beside the canvas.
      if (!(await page.locator(UI.conceptRow).first().isVisible())) {
        await page.locator(UI.treeToggle).first().click()
        await page.locator(UI.treeTab('concepts')).first().click()
      }
      await shoot(page, 'concepts')
      // Clear the pick, so the Concepts outline below lists every page.
      await page
        .getByTestId('forge-concepts-clear')
        .first()
        .click()
        .catch(() => undefined)
      await page.keyboard.press('Escape')

      // (f) Outline mode, grouped by goal, then by concept
      await page.locator(UI.mode('outline')).first().click()
      if (await visible(page.locator(UI.outline), 'the outline shows (by goal)')) await shoot(page, 'outline-goals')
      await page.locator(UI.outlineBy('concepts')).first().click()
      if (await visible(page.locator(UI.outline), 'the outline shows (by concept)'))
        await shoot(page, 'outline-concepts')

      // (g) The Overview's Plan section of an item whose prerequisite comes later
      await page.locator(UI.mode('graph')).first().click()
      await selectOnCanvas(page, id(LATE))
      if (await visible(page.locator(UI.plan), 'the Overview shows the Plan section')) {
        check(await page.locator(UI.milestone).first().isVisible(), 'the Plan section shows the milestone')
        check((await page.getByTestId('forge-card-tab-details').count()) === 0, 'the card has no Details tab')
        await shoot(page, 'plan')
      }
      await page
        .locator(UI.cardClose)
        .first()
        .click()
        .catch(() => undefined)

      // (h) The Key
      await page.locator(UI.key).first().click()
      if (await visible(page.locator(UI.keyLegend), 'the Key legend opens')) await shoot(page, 'key')
      await page.keyboard.press('Escape')

      // (i) The Kanban: its cards with their milestone chips, and each pull request's structure state
      await page.locator(UI.mode('kanban')).first().click()
      if (await visible(page.locator(UI.kanbanCard), 'the Kanban shows cards')) await shoot(page, 'kanban')
      for (const n of (await graph()).nodes.filter((x) => x.structure))
        console.log(
          `  structure of ${n.id}: ${n.structure!.state}${n.structure!.error ? ` (${n.structure!.error})` : ''}`
        )

      // (j) The status line: the tip on a Kanban card, the node card, the tip on a canvas card
      const tip = page.getByTestId('forge-status-tip')
      const statusCard = page.locator(`${UI.kanbanCard}[data-node="${id(STATUS_ITEM)}"]`).first()
      await statusCard.hover()
      if (await visible(tip, 'the status tip shows on a Kanban card')) {
        check((await tip.first().textContent()) === STATUS[STATUS_ITEM], 'the Kanban tip reads the status line')
        await shoot(page, 'status-kanban')
      }
      await statusCard.click()
      const cardStatus = page.getByTestId('forge-card-status')
      if (await visible(cardStatus, 'the node card shows the status line')) {
        check((await cardStatus.first().textContent()) === STATUS[STATUS_ITEM], 'the card reads the status line')
        await page.mouse.move(0, 0)
        await shoot(page, 'status-card')
      }
      await page.locator(UI.mode('graph')).first().click()
      await visible(page.locator(UI.canvas), 'the canvas is back')
      await fit(page)
      await selectOnCanvas(page, id(STATUS_ITEM))
      const placed = await selectedRect(page)
      check(!!placed, 'the status item is drawn')
      await page.locator(UI.cardClose).first().click()
      if (placed) {
        const box = (await page.locator(UI.canvas).first().boundingBox())!
        const at = { x: box.x + placed.x + placed.w / 2, y: box.y + placed.y + placed.h / 2 }
        await page.mouse.move(at.x, at.y)
        for (let i = 0; i < 2; i++) await page.mouse.wheel(0, -150)
        await page.waitForTimeout(300)
        // The wheel hides the tip; the next move brings it back.
        await page.mouse.move(at.x + 2, at.y + 2)
        if (await visible(tip, 'the status tip shows on a canvas card')) {
          check((await tip.first().textContent()) === STATUS[STATUS_ITEM], 'the canvas tip reads the status line')
          await shoot(page, 'status-canvas')
        }
      }

      // (k) Sprints: the This sprint chip, the Sprint menu, and a card's Sprint field
      await page.locator(UI.mode('kanban')).first().click()
      await page.getByTestId('forge-filter-this-sprint').first().click()
      await page.waitForTimeout(300)
      const shown = await page
        .locator(UI.kanbanCard)
        .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.node ?? '').sort())
      const want = THIS_SPRINT.map(id).sort()
      check(
        JSON.stringify(shown) === JSON.stringify(want),
        `This sprint shows only its cards (${shown.map((s) => s.split('#')[1]).join(', ')})`
      )
      await shoot(page, 'sprint-kanban')
      await page.getByTestId('forge-filter-sprints').first().click()
      const menu = page.getByTestId('forge-filter-menu-sprints')
      if (await visible(menu, 'the Sprint menu opens')) {
        const rows = await menu.getByTestId('forge-filter-option-sprints').allTextContents()
        check(
          rows.length === 2 && rows[0].includes('This sprint') && rows[1].includes('Next sprint'),
          `the Sprint menu lists This sprint, then Next sprint (${rows.join(' | ')})`
        )
        await shoot(page, 'sprint-menu')
      }
      await page.keyboard.press('Escape')
      await page
        .locator(`${UI.kanbanCard}[data-node="${id(10)}"]`)
        .first()
        .click()
      const sprintField = page.getByTestId('forge-card-sprint')
      if (await visible(sprintField, 'the node card shows the Sprint field')) {
        check((await sprintField.first().inputValue()) === SPRINTS[10], 'the Sprint field shows the item sprint')
        await sprintField.first().scrollIntoViewIfNeeded()
        await shoot(page, 'sprint-card')
      }
    } finally {
      await ctx.close()
    }
  } finally {
    await browser.close()
  }
}

finish(run)
