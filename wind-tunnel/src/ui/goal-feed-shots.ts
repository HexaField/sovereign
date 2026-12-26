// UI lane: the goal feed — the dashboard's Goals tab ("By goal", "By concept", the drill-down) and the
// Timeline's Goals setting, in a browser at 1280x800 and at 390x844 (a phone).
//
// Seeds a small pantry shop through the wind tunnel's own API, on the membrane `forge-review` (repo
// acme-labs/pantry, as forge-canvas-shots.ts): four goals (root work streams) with open, done and blocked
// leaves. docker/config.json turns `goals` on and points its local model at the mock LLM. The mock answers
// each goal's fact sheet from a script (matched on `Goal: <title>`), so the REAL goal job writes the
// assessment records. A second set of scripts and a changed intention (a stream task's description moves the
// basis hash) then give each goal a second record, so the Timeline has history and "since you looked" has
// something to compare. The routes have no write side, so there are no sub-goals and no target concepts here:
// "By concept" shows its "No concept yet" group. Both are covered by the client's render tests.
//
//   <prefix>-goal-feed-<size>-by-goal.png      the Goals tab, "By goal"
//   <prefix>-goal-feed-<size>-by-concept.png   the Goals tab, "By concept"
//   <prefix>-goal-feed-<size>-detail.png       a goal opened (a side panel; a bottom sheet on the phone)
//   <prefix>-goal-feed-<size>-timeline.png     the Timeline with Goals picked
//   <prefix>-goal-feed-<size>-timeline-events.png  the Timeline with Events picked (the default)
//   <prefix>-goal-feed-phone-timeline-end.png  the Timeline's Goals list scrolled to its last record (the list scrolls on the phone)
//
// <size> is `desktop` (1280x800) or `phone` (390x844). Each shot is checked for sideways overflow and for text
// that the box cuts off.
//
//   npx tsx src/ui/goal-feed-shots.ts --sovereign-url http://localhost:5811 --out .screenshots --prefix after

import { chromium, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { api, base, check, finish, outDir, prefix, until, waitUntilSteady } from './lib.js'

const REPO = 'acme-labs/pantry'
const M = 'forge-review'
const ORG_PATH = '/app/.wt-fixtures/forge-review/org'
const CHECKOUT = `${ORG_PATH}/pantry`
const MOCK = 'http://localhost:8910'
const LLM = 'http://localhost:8900'
const id = (n: number) => `github:github.com/${REPO}#${n}`

interface Leaf {
  n: number
  title: string
  done?: boolean
}
interface Seed {
  goal: string
  intention: string
  leaves: Leaf[]
  /** [needer, prerequisite]: the needer is blocked while the prerequisite is open */
  needs?: Array<[number, number]>
}

const SEEDS: Seed[] = [
  {
    goal: 'Checkout that holds stock',
    intention: 'A shopper who starts to pay keeps the stock they picked until they finish or leave.',
    leaves: [
      { n: 8, title: 'List products on shelves', done: true },
      { n: 9, title: 'Shelf and checkout basics', done: true },
      { n: 10, title: 'Hold stock for ten minutes at checkout' },
      { n: 11, title: 'Release held stock when a basket empties' },
      { n: 12, title: 'Pay by card at checkout' }
    ],
    needs: [
      [11, 10],
      [12, 10]
    ]
  },
  {
    goal: 'Find and deliver',
    intention: 'A shopper finds a product fast and picks when it arrives.',
    leaves: [
      { n: 14, title: 'Search by product name' },
      { n: 17, title: 'Pick a delivery slot' },
      { n: 18, title: 'Filter search by aisle' }
    ]
  },
  {
    goal: 'Receipts by email',
    intention: 'Every paid order sends a receipt the shopper can keep.',
    leaves: [
      { n: 15, title: 'Email a receipt after payment', done: true },
      { n: 16, title: 'Printable receipt page', done: true }
    ]
  },
  { goal: 'Bundle prices', intention: 'Shops sell bundles at a set price.', leaves: [] }
]

/** The mock model's answers: the first pass, then the pass after the work moved. */
const FIRST: Record<string, { stateLine: string; stateText: string; blockers: string[]; questions: string[] }> = {
  'Checkout that holds stock': {
    stateLine: 'Stock holds work on paper. Two payment steps wait on the hold.',
    stateText:
      'The shelf basics are in. The hold on stock is the one open piece that the rest needs, so releasing stock and card payment both wait on it.',
    blockers: ['Release and card payment wait on the stock hold.'],
    questions: []
  },
  'Find and deliver': {
    stateLine: 'Search and delivery are open. Nothing blocks them.',
    stateText: 'Search by name, the aisle filter and delivery slots are all open and ready to start.',
    blockers: [],
    questions: ['Should delivery slots follow shop hours?']
  },
  'Receipts by email': {
    stateLine: 'Receipts are ready to ship.',
    stateText: 'The email receipt and the printable page are both done. Nothing is left.',
    blockers: [],
    questions: []
  },
  'Bundle prices': {
    stateLine: 'No work has started on bundle prices.',
    stateText: 'The goal is written. No work stream holds work for it yet.',
    blockers: [],
    questions: []
  }
}
const SECOND: Record<string, { stateLine: string; stateText: string; blockers: string[]; questions: string[] }> = {
  'Checkout that holds stock': {
    stateLine: 'The stock hold is done. Release and card payment are open.',
    stateText:
      'Shelf basics and the hold on stock are done. Releasing held stock and paying by card are open and ready to start.',
    blockers: [],
    questions: ['Should a held basket expire overnight?']
  },
  'Find and deliver': {
    stateLine: 'Search by name is done. The aisle filter and delivery slots are open.',
    stateText:
      'Search by product name works. The aisle filter and the delivery slot picker are open and ready to start.',
    blockers: [],
    questions: ['Should delivery slots follow shop hours?']
  },
  'Receipts by email': FIRST['Receipts by email']!,
  'Bundle prices': FIRST['Bundle prices']!
}

function output(r: { stateLine: string; stateText: string; blockers: string[]; questions: string[] }): string {
  return JSON.stringify({
    stateLine: r.stateLine,
    stateText: r.stateText,
    drift: { level: 'none', text: '', evidence: [] },
    openQuestions: r.questions.map((text) => ({ text })),
    blockers: r.blockers.map((text) => ({ text, evidence: [] })),
    confidence: 0.85
  })
}

async function post(origin: string, route: string, body: unknown, method = 'POST'): Promise<void> {
  const res = await fetch(`${origin}${route}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!res.ok) throw new Error(`${method} ${origin}${route} → ${res.status} ${await res.text()}`)
}
const script = (title: string, set: typeof FIRST) =>
  post(LLM, '/mock/script', { pattern: `Goal: ${title}\\n`, response: output(set[title]!) })

interface GoalRow {
  id: string
  title: string
  status: string
  progressDone: number
  progressTotal: number
  assessment?: { stateLine?: string }
}
const goals = () => api<GoalRow[]>('GET', `/api/goals?membrane=${M}`)
const history = () => api<Array<{ goal: string }>>('GET', `/api/goals/history?membrane=${M}&limit=200`)

/** The shop's issues on the mock GitHub: the seeded done ones, and the issues in `also` closed too. */
async function publish(also: Set<number>): Promise<void> {
  await post(MOCK, '/mock/github/reset', {})
  const stamp = (n: number) => new Date(Date.parse('2026-11-20T09:00:00Z') + n * 3_600_000).toISOString()
  // The Forge's sync asks only for items updated since its last sync, so a later close needs a fresh date.
  const closedNow = new Date().toISOString()
  const issues = SEEDS.flatMap((s) => s.leaves).map((l) => ({
    number: l.n,
    title: l.title,
    author: 'sam-reporter',
    createdAt: stamp(l.n),
    // A leaf closed later has a later update, or the Forge's sync skips it.
    updatedAt: also.has(l.n) ? closedNow : stamp(l.n),
    ...(l.done || also.has(l.n) ? { state: 'CLOSED', closedAt: also.has(l.n) ? closedNow : stamp(l.n) } : {})
  }))
  await post(MOCK, '/mock/github/seed', {
    viewer: 'hex-agent',
    repos: [{ repo: REPO, defaultBranch: 'main', issues, pulls: [] }]
  })
}

async function seed(): Promise<Map<string, string>> {
  const org = await api<{ id: string }>('POST', '/api/orgs', { name: 'Pantry', path: ORG_PATH })
  check(
    await until(async () => JSON.stringify(await api('GET', '/api/graphcoder/status')).includes(CHECKOUT), 60_000),
    `Graphcoder serves ${CHECKOUT}`
  )
  await publish(new Set())
  await api('POST', '/api/membranes', { id: M, name: 'Pantry', workspaceIds: [org.id] })
  await api('POST', `/api/forge/sync?membrane=${M}`, {})
  const leaves = SEEDS.flatMap((s) => s.leaves)
  check(
    await until(async () => {
      const ids = new Set(
        ((await api<{ nodes: Array<{ id: string }> }>('GET', `/api/forge?membrane=${M}`)).nodes ?? []).map((n) => n.id)
      )
      return leaves.filter((l) => !l.done).every((l) => ids.has(id(l.n)))
    }, 30_000),
    'every open seeded item is in the work graph'
  )
  // The model answers each goal from its script.
  for (const s of SEEDS) await script(s.goal, FIRST)
  const streams = new Map<string, string>()
  for (const s of SEEDS) {
    const st = await api<{ id: string }>('POST', `/api/forge/streams?membrane=${M}`, { name: s.goal })
    streams.set(s.goal, st.id)
    await api('PATCH', `/api/tasks/${encodeURIComponent(st.id)}`, { description: s.intention })
    for (const l of s.leaves)
      await api('POST', `/api/forge/streams/${encodeURIComponent(st.id)}/members?membrane=${M}`, { nodeId: id(l.n) })
    for (const [needer, prereq] of s.needs ?? [])
      await api('POST', `/api/forge/edges?membrane=${M}`, { kind: 'depends-on', from: id(needer), to: id(prereq) })
  }
  await api('POST', `/api/forge/sync?membrane=${M}`, {})
  return streams
}

/** Everything a shot must not show: sideways overflow, a card wider than its column, text cut by its box. */
async function checkLayout(page: Page, name: string): Promise<void> {
  const bad = await page.evaluate(() => {
    const out: string[] = []
    const doc = document.documentElement
    if (doc.scrollWidth > doc.clientWidth + 1)
      out.push(`page scrolls sideways (${doc.scrollWidth} > ${doc.clientWidth})`)
    for (const el of document.querySelectorAll<HTMLElement>(
      '[data-testid="goal-card"],[data-testid="goal-detail"],[data-testid="goal-record"],[data-testid="goal-chip"]'
    )) {
      const r = el.getBoundingClientRect()
      if (r.width === 0) continue
      if (r.right > window.innerWidth + 1 || r.left < -1) out.push(`${el.dataset.testid} leaves the screen`)
      if (el.scrollWidth > el.clientWidth + 1)
        out.push(`${el.dataset.testid} text is cut (${el.scrollWidth} > ${el.clientWidth})`)
    }
    return out
  })
  check(
    bad.length === 0,
    `${name}: no overflow or cut-off text${bad.length ? ` (${[...new Set(bad)].join('; ')})` : ''}`
  )
}

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }
[data-testid="status-dot"] { visibility: hidden !important; }
`

async function shoot(page: Page, size: string, what: string): Promise<void> {
  await page.waitForTimeout(250)
  await checkLayout(page, `${size} ${what}`)
  await page.screenshot({ path: path.join(outDir, `${prefix}-goal-feed-${size}-${what}.png`) })
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const streams = await seed()

  // First pass: one record per goal.
  check(
    await until(async () => {
      const h = await history()
      return SEEDS.every((s) => h.some((r) => r.goal.includes(encodeURIComponent(streams.get(s.goal)!))))
    }, 60_000),
    'the goal job wrote a first record for each goal'
  )

  // The reader looked now. Then work moves: the hold and the search step close, and the model answers anew.
  const looked = new Date().toISOString()
  await new Promise((r) => setTimeout(r, 1500))
  // The first scripts match first, so clear them and set every answer again.
  await post(LLM, '/mock/scripts', {}, 'DELETE')
  for (const s of SEEDS) await script(s.goal, SECOND)
  await publish(new Set([10, 14]))
  // A finished leaf alone starts no pass. A changed intention moves the basis hash, so the job runs again.
  for (const s of SEEDS.slice(0, 2))
    await api('PATCH', `/api/tasks/${encodeURIComponent(streams.get(s.goal)!)}`, {
      description: `${s.intention} It stays true when the shop is busy.`
    })
  await api('POST', `/api/forge/sync?membrane=${M}`, {})
  const gid = (title: string) => goals().then((all) => all.find((g) => g.title === title)?.id ?? '')
  const ids = new Map<string, string>()
  for (const s of SEEDS) ids.set(s.goal, await gid(s.goal))
  check(
    await until(async () => {
      const h = await history()
      return ['Checkout that holds stock', 'Find and deliver'].every(
        (t) => h.filter((r) => r.goal === ids.get(t)).length >= 2
      )
    }, 60_000),
    'finished work gives two goals a second record'
  )

  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    for (const [size, viewport] of [
      ['desktop', { width: 1280, height: 800 }],
      ['phone', { width: 390, height: 844 }]
    ] as const) {
      const ctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce'
      })
      await ctx.addInitScript(
        ([membrane, at, goalIds]) => {
          localStorage.setItem('sovereign:deviceName', 'wind-tunnel')
          localStorage.setItem('sovereign:goals:membrane', membrane!)
          for (const g of goalIds!.split('|')) localStorage.setItem(`sovereign:goals:seen:${g}`, at!)
        },
        [M, looked, [...ids.values()].join('|')] as const
      )
      const page = await ctx.newPage()
      const open = async (tab: string) => {
        await page.goto(`${base}/?view=agent&tab=${tab}`, { waitUntil: 'load' })
        await page.addStyleTag({ content: STYLE })
      }
      try {
        // The Goals tab appears only when the routes exist.
        await open('goals')
        const cards = page.getByTestId('goal-card')
        check(await until(async () => (await cards.count()) === SEEDS.length, 20_000), `${size}: four goal cards show`)
        check((await page.getByTestId('agent-tab-goals').count()) > 0, `${size}: the Goals tab is in the tab bar`)
        check(
          (await page.getByTestId('goal-since').allTextContents()).some((t) => /1 more done/.test(t)),
          `${size}: a card says what changed since the reader looked`
        )
        const titles = await page.getByTestId('goal-title').allTextContents()
        check(
          titles.join('|') === [...titles].sort((a, b) => a.localeCompare(b)).join('|'),
          `${size}: no goal is blocked, so the cards run by title (${titles.join(', ')})`
        )
        await shoot(page, size, 'by-goal')

        await page.getByTestId('goals-view-concept').click()
        check(
          (await page.getByTestId('goal-concept-title').first().textContent()) === 'No concept yet',
          `${size}: By concept shows the No concept yet group`
        )
        await shoot(page, size, 'by-concept')
        await page.getByTestId('goals-view-goal').click()

        // The drill-down: a side panel, or a bottom sheet on the phone.
        await cards.filter({ hasText: 'Find and deliver' }).first().click()
        await page.getByTestId(size === 'phone' ? 'goal-sheet' : 'goal-panel').waitFor({ timeout: 10_000 })
        check(
          (await page.getByTestId('goal-section-intention').count()) === 1,
          `${size}: the drill-down shows the intention`
        )
        await shoot(page, size, 'detail')

        // The Timeline: Events by default, then Goals.
        await open('overview')
        const toggle = page.getByTestId('timeline-mode-goals')
        check(await until(async () => (await toggle.count()) > 0, 20_000), `${size}: the Timeline has the Goals toggle`)
        // On the phone the Timeline sits under the other panels: bring it to the top.
        await page.getByTestId('timeline-panel').evaluate((el) => el.scrollIntoView({ block: 'start' }))
        await shoot(page, size, 'timeline-events')
        await toggle.first().click()
        check(
          await until(async () => (await page.getByTestId('goal-record').count()) >= SEEDS.length, 20_000),
          `${size}: the Timeline lists the records`
        )
        const panel = await page.getByTestId('timeline-panel').evaluate((el) => {
          const r = el.getBoundingClientRect()
          return { bottom: Math.round(r.bottom), height: Math.round(r.height), view: window.innerHeight }
        })
        console.log(
          `${size}: the Timeline panel is ${panel.height}px high and ends at ${panel.bottom} (the view is ${panel.view})`
        )
        // Can the reader reach the last record? Scroll its list to the end and see if it ends inside the view.
        const reach = await page.getByTestId('goals-timeline').evaluate((el) => {
          el.scrollTop = el.scrollHeight
          const last = el.querySelectorAll('[data-testid="goal-record"]')
          const r = last[last.length - 1]!.getBoundingClientRect()
          return { bottom: Math.round(r.bottom), view: window.innerHeight, scrolls: el.scrollHeight > el.clientHeight }
        })
        console.log(
          `${size}: the last record ends at ${reach.bottom} (the view is ${reach.view}; the list scrolls: ${reach.scrolls})`
        )
        check(reach.bottom <= reach.view + 1, `${size}: the last record can be scrolled into view`)
        if (reach.scrolls) await shoot(page, size, 'timeline-end')
        await page.getByTestId('goals-timeline').evaluate((el) => (el.scrollTop = 0))
        await shoot(page, size, 'timeline')
      } finally {
        await ctx.close()
      }
    }
  } finally {
    await browser.close()
  }
}

finish(run)
