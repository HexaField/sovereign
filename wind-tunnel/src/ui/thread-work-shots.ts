// UI lane: the Work tab beside Decisions and Actions in a thread's panel.
//
// Seeds six pull requests and an issue in the mock GitHub (failing CI, changes requested, approved and green, a
// draft with CI running, a green one nobody reviewed, a merged one), hands them to one thread, dates our own
// comments, then checks in a browser: the panel has a Work tab with the open count; the default Priority order
// groups them Needs you, Ready, In progress, with Done collapsed; Latest activity and Latest by us reorder one flat
// list (an item with no time of ours sorts last); a row shows its state, CI, review, status line and times; a row
// opens its full Forge card in the workspace's main area, in the Files or Review view's place (the panel closes, a
// hidden workspace shows, no overlay), whose header row holds Back, Move, Release and the view picker; choosing
// Review or Files there closes the card and shows that view, Back reopens the Work tab with the sort and order kept,
// and Release takes an item out. A second thread owns the change-review fixture's PR
// (forge-review-fixture.ts, membrane forge-review, a Graphcoder checkout and a change-map description): its card
// shows the Overview, Review and Graph diff tabs drawn. Shots at 1440x900 and 412x915.
//
//   ./wind-tunnel/run.sh --ui --ui-script thread-work-shots
//
// The seeded PR times are fixed; our comments carry the mock's clock (real time), so the page clock is set to
// two hours after the newest of them and the ages of those rows read "2h ago".

import { chromium, type Locator, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { api, base, check, finish, outDir, prefix, sleep, until, waitUntilSteady } from './lib.js'
import {
  BRANCH,
  CHECKOUT,
  DESCRIPTION,
  fixtureShas,
  ORG_PATH,
  PANTRY_MEMBRANE,
  PANTRY_NODE,
  PANTRY_REPO,
  PANTRY_TITLE
} from './forge-review-fixture.js'

const M = 'forge-wt'
const REPO = 'acme-labs/widget'
const MOCK = 'http://localhost:8910'
const THREAD_LABEL = 'Widget fixes'
const STATUS_LINE = 'Rerunning the flaky login test'
const PANTRY_THREAD = 'Pantry review'

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
`
const STATUS_DOT = 'button[title^="all services"], button[title^="service "]'

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(400)
  await page.addStyleTag({ content: `${STATUS_DOT} { visibility: hidden !important; }` })
  const file = path.join(outDir, `${prefix}-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

async function mock(action: string, body: unknown): Promise<void> {
  const res = await fetch(`${MOCK}/mock/github/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!res.ok) throw new Error(`mock ${action} → ${res.status} ${await res.text()}`)
}

interface Owned {
  number: number
  state: string
  nodeId: string | null
  membrane: string | null
  activityAt?: string
  ownActivityAt?: string
}
const owned = async (threadId: string, done = false): Promise<Owned[]> =>
  (await api<{ items: Owned[] }>('GET', `/api/threads/${threadId}/items${done ? '?done=1' : ''}`)).items

const pr = (number: number, title: string, rest: object) => ({
  number,
  title,
  body: '',
  head: `fix/${number}`,
  base: 'main',
  state: 'OPEN',
  mergeable: 'MERGEABLE',
  ...rest
})

/** The seeded updated times (the mock bumps them on an assignee change). */
const UPDATED: Record<number, string> = {
  11: '2026-12-28T09:00:00Z',
  12: '2026-12-26T09:00:00Z',
  13: '2026-12-27T09:00:00Z',
  14: '2026-12-29T09:00:00Z',
  15: '2026-12-22T09:00:00Z',
  16: '2026-12-24T09:00:00Z',
  17: '2026-12-15T09:00:00Z'
}

type Graph = { nodes: Array<{ id: string; taskId?: string; structure?: { state: string; error?: string } }> }

async function seed(): Promise<{ threadId: string; taskOf13?: string; pantryThreadId: string }> {
  const shas = await fixtureShas()
  const org = await api<{ id: string }>('POST', '/api/orgs', { name: 'Pantry', path: ORG_PATH })
  // Graphcoder must serve the checkout before the pantry's first sync: the work graph asks for a change's structure
  // once per head, and a refusal is not retried.
  check(
    await until(async () => JSON.stringify(await api('GET', '/api/graphcoder/status')).includes(CHECKOUT), 60_000),
    `Graphcoder serves ${CHECKOUT}`
  )
  await mock('reset', {})
  await mock('seed', {
    viewer: 'hex-agent',
    repos: [
      {
        repo: REPO,
        defaultBranch: 'main',
        issues: [
          { number: 16, title: 'Search is slow on long lists', author: 'alex-dev', updatedAt: '2026-12-24T09:00:00Z' }
        ],
        pulls: [
          pr(11, 'Fix the login redirect loop', {
            author: 'alex-dev',
            createdAt: '2026-12-18T09:00:00Z',
            updatedAt: '2026-12-28T09:00:00Z',
            reviewRequests: ['jo-maintainer']
          }),
          pr(12, 'Add dark mode', {
            author: 'hex-agent',
            createdAt: '2026-12-20T09:00:00Z',
            updatedAt: '2026-12-26T09:00:00Z',
            reviews: [{ login: 'jo-maintainer', state: 'APPROVED', at: '2026-12-26T09:00:00Z' }]
          }),
          pr(13, 'Speed up the search index', {
            author: 'hex-agent',
            isDraft: true,
            createdAt: '2026-12-27T09:00:00Z',
            updatedAt: '2026-12-27T09:00:00Z'
          }),
          pr(14, 'Update dependencies', {
            author: 'alex-dev',
            createdAt: '2026-12-21T09:00:00Z',
            updatedAt: '2026-12-29T09:00:00Z',
            reviews: [{ login: 'jo-maintainer', state: 'CHANGES_REQUESTED', at: '2026-12-29T09:00:00Z' }]
          }),
          pr(15, 'Remove the old banner', {
            author: 'alex-dev',
            createdAt: '2026-12-15T09:00:00Z',
            updatedAt: '2026-12-22T09:00:00Z'
          }),
          pr(17, 'Tidy the settings copy', {
            author: 'alex-dev',
            createdAt: '2026-12-10T09:00:00Z',
            updatedAt: '2026-12-15T09:00:00Z'
          })
        ]
      },
      {
        repo: PANTRY_REPO,
        defaultBranch: 'main',
        branches: [
          { name: 'main', sha: shas.base },
          { name: BRANCH, sha: shas.head, ahead: 1, behind: 0 }
        ],
        pulls: [
          {
            number: 7,
            title: PANTRY_TITLE,
            body: DESCRIPTION,
            head: BRANCH,
            headSha: shas.head,
            base: 'main',
            author: 'alex-dev',
            state: 'OPEN',
            createdAt: '2026-12-20T16:30:00Z',
            updatedAt: '2026-12-20T17:00:00Z',
            mergeable: 'MERGEABLE',
            reviewRequests: ['jo-maintainer']
          }
        ],
        checks: [{ sha: shas.head, runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] }]
      }
    ]
  })
  const run = (name: string, conclusion: string | null, status = 'completed') => [{ name, status, conclusion }]
  await mock('checks', { repo: REPO, pr: 11, runs: run('test', 'failure') })
  await mock('checks', { repo: REPO, pr: 12, runs: run('test', 'success') })
  await mock('checks', { repo: REPO, pr: 13, runs: run('test', null, 'in_progress') })
  await mock('checks', { repo: REPO, pr: 14, runs: run('test', 'success') })
  await mock('checks', { repo: REPO, pr: 15, runs: run('test', 'success') })
  await mock('checks', { repo: REPO, pr: 17, runs: run('test', 'success') })

  await api('POST', '/api/membranes', { id: M, name: 'Widget', workspaceIds: [] })
  await api('POST', `/api/forge/sync?membrane=${M}`, {})
  const thread = (await api('POST', '/api/threads', { label: THREAD_LABEL, membraneId: M })).thread
  // The importer behind POST /items asks the gh CLI, which the image does not have: the Forge's assign route gives the
  // synced item's task to the thread (and the mock's assignee), which is what the thread then owns.
  const read = () => api<Graph>('GET', `/api/forge?membrane=${M}`)
  let graph = await read()
  const numbers = [11, 12, 13, 14, 15, 16, 17]
  const nodeId = (n: number) => `github:github.com/${REPO}#${n}`
  check(
    await until(
      async () => ((graph = await read()), numbers.every((n) => graph.nodes.some((x) => x.id === nodeId(n)))),
      60_000
    ),
    'every seeded item is in the work graph'
  )
  for (const n of numbers) await api('POST', '/api/forge/assign', { nodeId: nodeId(n), threadId: thread.id })
  // Assigning touched the items' updated times in the mock; put the seeded ones back.
  for (const [n, updatedAt] of Object.entries(UPDATED)) {
    await mock(n === '16' ? 'issue' : 'pr', { repo: REPO, number: Number(n), updatedAt })
  }
  // A comment is dated by the mock's clock, in call order: ours on 11 and 17, then someone else's on 14.
  await mock('comment', { repo: REPO, number: 11, login: 'hex-agent', body: 'Looking at the failing test.' })
  await mock('comment', { repo: REPO, number: 17, login: 'hex-agent', body: 'Reworded two labels.' })
  await mock('comment', { repo: REPO, number: 14, login: 'alex-dev', body: 'Pinned the one that broke.' })
  await mock('merge', { repo: REPO, number: 15 })
  await api('POST', `/api/forge/sync?membrane=${M}`, {})
  graph = await read()
  const taskOf13 = graph.nodes.find((x) => x.id === nodeId(13))?.taskId
  const t11 = graph.nodes.find((x) => x.id === nodeId(11))?.taskId
  if (t11) await api('PATCH', `/api/tasks/${encodeURIComponent(t11)}`, { transientState: STATUS_LINE })

  // The pantry PR, in its own membrane and thread: its card has a computed structure to draw.
  await api('POST', '/api/membranes', { id: PANTRY_MEMBRANE, name: 'Pantry review', workspaceIds: [org.id] })
  await api('POST', `/api/forge/sync?membrane=${PANTRY_MEMBRANE}`, {})
  const pantry = async () =>
    (await api<Graph>('GET', `/api/forge?membrane=${PANTRY_MEMBRANE}`)).nodes.find((n) => n.id === PANTRY_NODE)
  check(await until(async () => (await pantry()) !== undefined, 30_000), 'the pantry PR is in the work graph')
  const ready = await until(async () => (await pantry())?.structure?.state === 'ready', 120_000)
  const p = await pantry()
  check(
    ready,
    `the pantry PR's structure is ready (state ${p?.structure?.state}, ${p?.structure?.error ?? 'no error'})`
  )
  const pantryThread = (await api('POST', '/api/threads', { label: PANTRY_THREAD, membraneId: PANTRY_MEMBRANE })).thread
  await api('POST', '/api/forge/assign', { nodeId: PANTRY_NODE, threadId: pantryThread.id })
  return { threadId: thread.id, taskOf13, pantryThreadId: pantryThread.id }
}

/** The rows' numbers in the order shown, e.g. ["widget#14", ...]. */
const order = async (page: Page | Locator): Promise<string[]> =>
  (await page.getByTestId('work-item-link').allInnerTexts()).map((t) => t.trim())
const sectionIds = async (page: Page | Locator): Promise<string[]> =>
  page.getByTestId('work-section').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.section ?? ''))
const nums = (list: string[]): string => list.map((t) => t.replace(/^.*#/, '')).join(',')

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const { threadId, taskOf13, pantryThreadId } = await seed()

  // Our own times are read when the items are refreshed: wait until the three are dated.
  const dated = await until(async () => {
    const items = await owned(threadId)
    return items.filter((i) => i.ownActivityAt).length >= 4
  }, 60_000)
  check(dated, 'the API dates our own last action on 11, 17 and our two PRs (12, 13)')
  const items = await owned(threadId)
  const byN = (n: number) => items.find((i) => i.number === n)
  check(byN(14)?.ownActivityAt === undefined, 'a PR we never touched has no time of ours')
  check(
    items.every((i) => i.nodeId === `github:github.com/${REPO}#${i.number}` && i.membrane === M),
    'the API places every item in the Forge (nodeId, membrane)'
  )
  const pantryItems = await owned(pantryThreadId)
  check(
    pantryItems.length === 1 && pantryItems[0].nodeId === PANTRY_NODE && pantryItems[0].membrane === PANTRY_MEMBRANE,
    "the pantry thread's item reads its node in its own membrane"
  )
  check(!items.some((i) => i.number === 15), 'the merged PR is not in the pending list')
  check(
    (await owned(threadId, true)).some((i) => i.number === 15 && i.state === 'merged'),
    'the merged PR is in the list with done=1'
  )
  const newest = Math.max(...items.map((i) => Date.parse(i.activityAt ?? '')).filter((t) => !Number.isNaN(t)))
  const now = new Date(newest + 2 * 3600_000)

  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    for (const [kind, viewport] of [
      ['desktop', { width: 1440, height: 900 }],
      ['mobile', { width: 412, height: 915 }]
    ] as const) {
      const mobile = kind === 'mobile'
      const ctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        isMobile: mobile,
        hasTouch: mobile
      })
      const page = await ctx.newPage()
      await page.clock.install({ time: now })
      await page.clock.setFixedTime(now)
      await page.addInitScript(
        ([key, membrane]) => {
          localStorage.setItem('sovereign:deviceName', 'wind-tunnel')
          localStorage.setItem(key, membrane)
        },
        ['sovereign:forge:membrane', M]
      )
      await page.goto(base + '/', { waitUntil: 'load' })
      await page.getByText(THREAD_LABEL, { exact: true }).first().waitFor({ timeout: 20000 })
      await page.addStyleTag({ content: STYLE })

      const badge = page.getByTestId('thread-decisions-badge')
      await badge.waitFor({ timeout: 15000 })
      check((await badge.innerText()).trim() === '6', `${kind}: the badge counts the six open items`)
      await badge.click()
      const panel = page.getByTestId('thread-decisions-panel')
      await panel.waitFor({ timeout: 10000 })
      check((await panel.getByTestId('thread-work-tab').count()) === 1, `${kind}: the Work tab`)
      await panel.getByTestId('thread-work-tab').click()
      await panel.getByTestId('work-item').first().waitFor({ timeout: 10000 })
      check((await panel.getByTestId('work-count').innerText()).trim() === '6 open', `${kind}: the tab counts 6 open`)

      // ── Priority ──
      check(
        (await sectionIds(panel)).join() === 'needs-you,ready,in-progress,done',
        `${kind}: Priority shows Needs you, Ready, In progress, Done`
      )
      check(nums(await order(panel)) === '14,11,17,12,13,16', `${kind}: Priority order 14,11,17,12,13,16`)
      const row11 = panel.getByTestId('work-item').filter({ hasText: 'login redirect' })
      check(
        (await row11.getByTestId('work-item-status').count()) === 0 ||
          (await row11.getByTestId('work-item-status').innerText()).includes('flaky'),
        `${kind}: a row shows its status line when the agent wrote one`
      )
      check(
        (await row11.getByTestId('work-item-ci').innerText()).includes('failing'),
        `${kind}: the row shows CI failing`
      )
      check(
        (await row11.getByTestId('work-item-times').innerText()).startsWith('Updated'),
        `${kind}: the row shows times`
      )
      await shoot(page, `thread-work-${kind}-priority`)

      // ── Done, collapsed until asked ──
      check((await panel.getByTestId('work-done-toggle').count()) === 1, `${kind}: Done is a collapsed toggle`)
      await panel.getByTestId('work-done-toggle').click()
      check(nums(await order(panel)).endsWith(',15'), `${kind}: opening Done adds the merged PR last`)
      await shoot(page, `thread-work-${kind}-done`)
      await panel.getByTestId('work-done-toggle').click()

      // ── The other two sorts ──
      await panel.getByTestId('work-sort').selectOption('activity')
      check((await sectionIds(panel)).join() === 'all,done', `${kind}: Latest activity is one flat list, Done after it`)
      check(nums(await order(panel)) === '14,17,11,13,12,16', `${kind}: Latest activity order 14,17,11,13,12,16`)
      await shoot(page, `thread-work-${kind}-latest-activity`)
      await panel.getByTestId('work-sort').selectOption('own')
      check(
        nums(await order(panel)) === '17,11,13,12,16,14',
        `${kind}: Latest by us order 17,11,13,12,16,14 (no time of ours: last)`
      )
      await shoot(page, `thread-work-${kind}-latest-by-us`)

      // ── The choice is kept ──
      await page.reload({ waitUntil: 'load' })
      await page.getByTestId('thread-decisions-badge').click()
      await page.getByTestId('thread-work-tab').click()
      await page.getByTestId('work-item').first().waitFor({ timeout: 10000 })
      check(
        (await page.getByTestId('work-sort').inputValue()) === 'own',
        `${kind}: the sort is remembered after a reload`
      )
      await page.getByTestId('work-sort').selectOption('priority')

      // ── A row opens its Forge card in the workspace, in the view's place; the panel closes ──
      await page.getByTestId('work-sort').selectOption('activity')
      const listed = await order(page)
      const card = page.getByTestId('work-card')
      const split = page.getByTestId('split-workspace')
      const panelOf = () => page.getByTestId('thread-decisions-panel')
      const workspaceShown = async () =>
        (await split.evaluate((el) => getComputedStyle(el).visibility).catch(() => 'gone')) === 'visible'
      const openCard = async (hasText: string): Promise<void> => {
        if ((await panelOf().count()) === 0) await page.getByTestId('thread-decisions-badge').click()
        await page.getByTestId('thread-work-tab').click()
        await page.getByTestId('work-item').filter({ hasText }).getByTestId('work-item-open').click()
        await card.getByTestId('forge-card-title').waitFor({ timeout: 15000 })
      }
      const pickView = async (label: 'Files' | 'Review'): Promise<void> => {
        await card.getByTestId('view-picker').click()
        await page.getByRole('menuitem', { name: label, exact: true }).click()
        await card.waitFor({ state: 'detached', timeout: 5000 })
      }
      const pickerText = async () => ((await page.getByTestId('view-picker').first().textContent()) ?? '').trim()

      // The workspace is hidden first (the chat covers it): opening a card shows it.
      await page.keyboard.press('Control+Shift+E')
      check(await until(async () => !(await workspaceShown()), 5000), `${kind}: the workspace is hidden to start`)
      await openCard('login redirect')
      check(
        (await card.getByTestId('forge-card-title').innerText()).includes('Fix the login redirect loop'),
        `${kind}: the row opens its Forge card`
      )
      check(
        await until(async () => (await panelOf().count()) === 0, 5000),
        `${kind}: opening the card closes the thread panel`
      )
      check(await workspaceShown(), `${kind}: opening the card shows the hidden workspace`)
      check((await split.getByTestId('work-card').count()) === 1, `${kind}: the card is in the workspace's main area`)
      // Between the card and the workspace pane nothing is fixed (no overlay), and the card spans the pane's width.
      // The pane grows from closed to its split size after the card mounts, so measure until it has settled.
      const measure = () =>
        card.evaluate((el) => {
          const pane = el.closest('[data-testid="split-workspace"]')!
          const box = el.getBoundingClientRect()
          const area = pane.getBoundingClientRect()
          let fixed = false
          for (let n: Element | null = el; n && n !== pane; n = n.parentElement)
            if (getComputedStyle(n).position === 'fixed') fixed = true
          // No helper functions in here: the bundler's __name wrapper does not exist in the page.
          return {
            fixed,
            card: [box.left, box.top, box.right, box.bottom].map(Math.round),
            area: [area.left, area.top, area.right, area.bottom].map(Math.round)
          }
        })
      const fits = (m: Awaited<ReturnType<typeof measure>>): boolean =>
        !m.fixed &&
        Math.abs(m.card[0] - m.area[0]) <= 1 &&
        Math.abs(m.card[2] - m.area[2]) <= 1 &&
        m.card[1] >= m.area[1] - 1 &&
        m.card[3] <= m.area[3] + 1
      await until(async () => fits(await measure()), 5000)
      const inside = await measure()
      check(
        fits(inside),
        `${kind}: the card fills the workspace pane, no overlay (card ${inside.card}, pane ${inside.area})`
      )
      check(
        (await card.locator('[data-testid^="forge-card-tab-"]').count()) === 3,
        `${kind}: the card has the Overview, Review and Graph diff tabs`
      )
      const head = card.getByTestId('work-card-header')
      check(
        (await head.getByTestId('work-item-actions').getByRole('button', { name: 'Release' }).count()) === 1,
        `${kind}: Move and Release sit in the card's header row`
      )
      check(
        Math.round((await head.boundingBox())?.height ?? 0) === 40,
        `${kind}: the card's header row is the views' 40 px row`
      )
      const pickerAt = await head.evaluate((el) => {
        const kids = [...el.children]
        return kids.findIndex((k) => k.getAttribute('data-testid') === 'view-picker') / (kids.length - 1)
      })
      check(
        mobile ? pickerAt === 0 : pickerAt === 1,
        `${kind}: the view picker ${mobile ? 'starts' : 'ends'} the card's header row`
      )
      await shoot(page, `thread-work-${kind}-card`)

      // ── The picker closes the card and shows the view chosen ──
      await card.getByTestId('view-picker').click()
      await shoot(page, `thread-work-${kind}-card-picker`)
      await page.getByRole('menuitem', { name: 'Review', exact: true }).click()
      await card.waitFor({ state: 'detached', timeout: 5000 })
      check(
        await until(async () => (await pickerText()) === 'Review ▾', 5000),
        `${kind}: Review in the picker closes the card and shows Review`
      )
      if (!mobile) check(await page.getByTestId('review-top-row').isVisible(), `${kind}: the Review header row shows`)
      await shoot(page, `thread-work-${kind}-card-to-review`)
      await openCard('login redirect')
      await pickView('Files')
      // A phone's Files view keeps its picker in the (closed) file drawer: its toolbar shows instead.
      check(
        await until(
          async () => (await page.getByTestId(mobile ? 'file-drawer-toggle' : 'file-header').count()) === 1,
          5000
        ),
        `${kind}: Files in the picker closes the card and shows Files`
      )
      if (!mobile) check((await pickerText()) === 'Files ▾', `${kind}: the picker then names Files`)

      // ── Back closes the card and reopens the Work tab as it was ──
      await openCard('login redirect')
      await card.getByTestId('work-card-back').click()
      await card.waitFor({ state: 'detached', timeout: 5000 })
      await panelOf().waitFor({ timeout: 5000 })
      check(
        (await page.getByTestId('thread-work-tab').getAttribute('aria-selected')) === 'true',
        `${kind}: Back reopens the panel on Work`
      )
      await page.getByTestId('work-item').first().waitFor({ timeout: 10000 })
      check((await page.getByTestId('work-sort').inputValue()) === 'activity', `${kind}: Back keeps the sort`)
      check((await order(page)).join() === listed.join(), `${kind}: Back keeps the list order`)
      await shoot(page, `thread-work-${kind}-card-back`)
      await page.getByTestId('work-sort').selectOption('priority')

      // ── Thread settings opens the panel on Work (also the way in for a thread that owns nothing yet) ──
      if (!mobile) {
        await page.getByTestId('thread-decisions-tab').click()
        await page.getByTestId('thread-decisions-panel').getByRole('button', { name: 'Close' }).click()
        await page.getByTestId('thread-decisions-panel').waitFor({ state: 'detached', timeout: 10000 })
        await page.locator('button[title="Thread settings"]').first().click()
        await page.getByTestId('settings-open-work').click()
        check(
          await until(
            async () =>
              (await page
                .getByTestId('thread-work-tab')
                .getAttribute('aria-selected')
                .catch(() => null)) === 'true',
            10000
          ),
          `${kind}: thread settings' Open Work opens the panel on the Work tab`
        )
      }

      // ── Release from the card's header row ──
      if (!mobile) {
        await openCard('Speed up the search index')
        await card.getByTestId('work-item-actions').getByRole('button', { name: 'Release' }).click()
        await card.waitFor({ state: 'detached', timeout: 10000 })
        check(
          await until(async () => !(await owned(threadId)).some((i) => i.number === 13), 10000),
          `${kind}: Release hands the PR back (13 leaves the thread)`
        )
        check(
          await until(async () => (await page.getByTestId('thread-decisions-badge').innerText()).trim() === '5', 10000),
          `${kind}: the badge then counts 5`
        )
        await page.getByTestId('thread-decisions-badge').click()
        check(
          await until(async () => (await page.getByTestId('work-count').innerText()).trim() === '5 open', 10000),
          `${kind}: the tab then counts 5 open`
        )
        await shoot(page, `thread-work-${kind}-released`)
        if (taskOf13) await api('PATCH', `/api/tasks/${encodeURIComponent(taskOf13)}`, { threadId })
      }

      // ── The pantry PR's card: Overview, Review and Graph diff drawn from its structure ──
      await page.evaluate((id) => (location.hash = `thread=${id}`), pantryThreadId)
      await page.getByTestId('thread-decisions-panel').waitFor({ state: 'detached', timeout: 10000 })
      const pantryBadge = page.getByTestId('thread-decisions-badge')
      check(
        await until(async () => (await pantryBadge.innerText().catch(() => '')).trim() === '1', 15000),
        `${kind}: the pantry thread's badge counts its one PR`
      )
      await openCard('Reserve stock')
      await card.locator('[data-testid="forge-card-tab-overview"]').click()
      await card.locator('[data-testid="forge-card-overview"]').waitFor({ timeout: 15000 })
      check(
        (await card.getByTestId('forge-card-title').innerText()).includes(PANTRY_TITLE),
        `${kind}: the pantry card opens on its Overview`
      )
      await shoot(page, `thread-work-${kind}-card-overview`)
      await card.locator('[data-testid="forge-card-tab-review"]').click()
      check(
        await until(async () => (await card.locator('[data-testid="forge-review"]').count()) > 0, 15000),
        `${kind}: the Review tab draws`
      )
      await shoot(page, `thread-work-${kind}-card-review`)
      await card.locator('[data-testid="forge-card-tab-graph"]').click()
      check(
        await until(async () => (await card.locator('[data-testid="graph-diff-svg"]').count()) > 0, 30000),
        `${kind}: the Graph diff tab draws the change's graph`
      )
      await shoot(page, `thread-work-${kind}-card-graph`)
      await card.getByTestId('work-card-back').click()
      await card.waitFor({ state: 'detached', timeout: 5000 })
      await page.getByTestId('work-item').first().waitFor({ timeout: 10000 })
      check((await page.getByTestId('work-item').count()) === 1, `${kind}: Back returns to the pantry thread's list`)
      await ctx.close()
      await sleep(200)
    }
  } finally {
    await browser.close()
  }
}

finish(run)
