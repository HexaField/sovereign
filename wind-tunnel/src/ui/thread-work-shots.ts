// UI lane: the Work view's sorts and actions, on a thread of PRs and an issue. (Its groups by horizon, stacks, graph
// and phone row are the other Work lane, work-view-shots.ts.)
//
// Seeds six pull requests and an issue in the mock GitHub (failing CI, changes requested, approved and green, a
// draft with CI running, a green one nobody reviewed, a merged one), hands them to one thread, dates our own
// comments, then checks in a browser, on the horizon All: the thread's badge does not count its work; the default
// Priority order groups them Needs you, Ready, Waiting, In progress, with Done folded, and opening Done brings its rows
// into view; Latest activity and Latest by us
// reorder one flat list (an item with no time of ours sorts last) and the sort survives a reload; a row shows its
// state, CI, review, status line and times, and an issue row says Issue; a row opens its full Forge card in the
// detail pane (on a desktop with a 40 px header row that holds Move and Release, and a close back to the graph; on a
// phone as a screen whose header row holds them); Move offers every open thread, the other workspace's too, and hands
// an item to another thread; Release takes it out; Add shows a refusal under the form for an item GitHub does not
// have, and takes one it has and opens its card, though the item is quiet and sits in the folded Parked group (a PR
// on the desktop, an issue on the phone, through the image's gh shim, docker/gh-shim.mjs); thread settings' Open Work shows the hidden workspace on the Work view. A
// second thread owns the change-review fixture's PR (forge-review-fixture.ts, membrane forge-review, a Graphcoder
// checkout and a change-map description): its card shows the Overview, Review and Graph diff tabs drawn. Shots at
// 1440x900 and 412x915.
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
/** The Move target: a second Widget thread. The pantry thread, in the Pantry org's workspace, is offered too. */
const SPARE_THREAD = 'Widget spare'
/** Synced, owned by no thread: Add takes the PR on the desktop and the issue on the phone, then releases it. */
const ADD_PR = 18
const ADD_ISSUE = 19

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
  taskId: string
  kind: string
  number: number
  state: string
  nodeId: string | null
  membrane: string | null
  updatedAt: string | null
  ownActivityAt: string | null
  comments: number | null
  transientState: string | null
}
/** The thread's items as the Work view reads them: every repo's, pending and lately finished. */
const owned = async (threadId: string): Promise<Owned[]> =>
  (await api<{ repos: Array<{ prs: Owned[] }> }>('GET', `/api/threads/${threadId}/review`)).repos.flatMap((r) => r.prs)
const pending = (items: Owned[]) => items.filter((i) => i.state !== 'merged' && i.state !== 'closed')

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

async function seed(): Promise<{ threadId: string; taskOf13?: string; pantryThreadId: string; spareThreadId: string }> {
  const shas = await fixtureShas()
  const org = await api<{ id: string }>('POST', '/api/orgs', { name: 'Pantry', path: ORG_PATH })
  // Graphcoder must serve the checkout before the pantry's first sync: the work graph asks for a change's structure
  // once per head, and a refusal is not retried.
  check(
    await until(async () => JSON.stringify(await api('GET', '/api/graphcoder/status')).includes(CHECKOUT), 60_000),
    `Graphcoder serves ${CHECKOUT}`
  )
  await mock('reset', {})
  // The items Add takes are quiet for over a week, so they land in the folded Parked group: Add must open their card.
  const addedAt = '2026-12-01T09:00:00Z'
  await mock('seed', {
    viewer: 'hex-agent',
    repos: [
      {
        repo: REPO,
        defaultBranch: 'main',
        issues: [
          { number: 16, title: 'Search is slow on long lists', author: 'alex-dev', updatedAt: '2026-12-24T09:00:00Z' },
          { number: ADD_ISSUE, title: 'Export the list as CSV', author: 'alex-dev', updatedAt: addedAt }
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
          }),
          pr(ADD_PR, 'Cache the avatar images', {
            author: 'alex-dev',
            createdAt: '2026-12-12T09:00:00Z',
            updatedAt: addedAt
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
  const spare = (await api('POST', '/api/threads', { label: SPARE_THREAD, membraneId: M })).thread
  // The Forge's assign route gives each synced item's task to the thread (and the mock's assignee). The Add checks
  // take the other two items through POST /items, whose importer asks gh (the image's shim).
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
  return { threadId: thread.id, taskOf13, pantryThreadId: pantryThread.id, spareThreadId: spare.id }
}

const LIST = '[data-testid="work-prs"]'
const ROW = `${LIST} [data-pr]`
/** The rows' numbers in the order shown, e.g. "14,11,17". */
const order = async (page: Page): Promise<string> =>
  (await page.locator(ROW).evaluateAll((els) => els.map((e) => e.getAttribute('data-pr')))).join(',')
const sectionIds = async (page: Page): Promise<string> =>
  (
    await page.locator(`${LIST} section[data-group]`).evaluateAll((els) => els.map((e) => e.getAttribute('data-group')))
  ).join()
const row = (page: Page, n: number): Locator => page.locator(`${ROW}[data-pr="${n}"]`)

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const { threadId, taskOf13, pantryThreadId, spareThreadId } = await seed()

  // Our own times are read when the items are refreshed: wait until the four are dated.
  const dated = await until(async () => {
    const items = await owned(threadId)
    return items.filter((i) => i.ownActivityAt).length >= 4
  }, 60_000)
  check(dated, 'the review route dates our own last action on 11, 17 and our two PRs (12, 13)')
  const items = await owned(threadId)
  const byN = (n: number) => items.find((i) => i.number === n)
  check(byN(14)?.ownActivityAt === null, 'a PR we never touched has no time of ours')
  check(
    items.every((i) => i.nodeId === `github:github.com/${REPO}#${i.number}` && i.membrane === M),
    'the review route places every item in the Forge (nodeId, membrane)'
  )
  check(byN(16)?.kind === 'issue' && byN(11)?.kind === 'pr', 'the review route lists the issue as an issue')
  check(byN(11)?.transientState === STATUS_LINE, `the review route carries #11's status line`)
  const pantryItems = await owned(pantryThreadId)
  check(
    pantryItems.length === 1 && pantryItems[0].nodeId === PANTRY_NODE && pantryItems[0].membrane === PANTRY_MEMBRANE,
    "the pantry thread's item reads its node in its own membrane"
  )
  check(pending(items).length === 6, `six items are pending (${pending(items).length})`)
  check(byN(15)?.state === 'merged', 'the merged PR is listed too, as merged')
  const newest = Math.max(...items.map((i) => Date.parse(i.updatedAt ?? '')).filter((t) => !Number.isNaN(t)))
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
      // The Work view, on the horizon All: this lane is about the sorts and actions, not the horizon. Set once per
      // tab, so a reload keeps what the page chose.
      await page.addInitScript(
        ([membrane]) => {
          if (sessionStorage.getItem('wt-seeded')) return
          sessionStorage.setItem('wt-seeded', '1')
          localStorage.setItem('sovereign:deviceName', 'wind-tunnel')
          localStorage.setItem('sovereign:forge:membrane', membrane)
          localStorage.setItem('sovereign:workspace-view', 'work')
          localStorage.setItem('sovereign:work:horizon', 'all')
          localStorage.removeItem('sovereign.work.sort')
        },
        [M]
      )
      await page.goto(`${base}/?view=workspace#thread=${threadId}`, { waitUntil: 'load' })
      await page.locator(ROW).first().waitFor({ timeout: 20000 })
      await page.addStyleTag({ content: STYLE })
      const sort = page.getByTestId('work-sort').first()

      // The badge counts decisions and actions only; this thread has none.
      await sleep(1000)
      check(
        (await page.getByTestId('thread-decisions-badge').count()) === 0,
        `${kind}: the thread's badge does not count its work`
      )
      check((await page.getByTestId('thread-work-tab').count()) === 0, `${kind}: there is no Work tab`)

      // ── Priority ──
      check(
        (await sectionIds(page)) === 'needs-you,ready,waiting,in-progress,done',
        `${kind}: Priority shows Needs you, Ready, Waiting, In progress, Done (${await sectionIds(page)})`
      )
      check(
        (await order(page)) === '14,11,17,12,13,16',
        `${kind}: Priority order 14,11,17,12,13,16 (${await order(page)})`
      )
      const row11 = row(page, 11)
      check(
        (await row11.getByTestId('work-item-status').innerText()).includes('flaky'),
        `${kind}: a row shows the status line the agent wrote`
      )
      check(
        (await row11.getByTestId('work-item-ci').innerText()).toLowerCase().includes('fail'),
        `${kind}: the row shows CI failing (${await row11.getByTestId('work-item-ci').innerText()})`
      )
      check(
        (await row11.getByTestId('work-item-review').innerText()).includes('Review needed'),
        `${kind}: the row shows the review asked for`
      )
      check(
        (await row11.getByTestId('work-item-times').innerText()).startsWith('Updated'),
        `${kind}: the row shows times (${await row11.getByTestId('work-item-times').innerText()})`
      )
      check(
        (await row(page, 12).getByTestId('work-item-state').innerText()) === 'Approved' &&
          (await row(page, 13).getByTestId('work-item-state').innerText()) === 'Draft',
        `${kind}: rows speak the Forge's state words (Approved, Draft)`
      )
      check(
        (await row(page, 16).getAttribute('data-kind')) === 'issue' &&
          (await row(page, 16).innerText()).includes('Issue'),
        `${kind}: the issue row says Issue`
      )
      await shoot(page, `thread-work-${kind}-priority`)

      // ── Done, folded until asked ──
      const done = page.getByTestId('work-fold-done')
      check((await done.getAttribute('aria-expanded')) === 'false', `${kind}: Done is folded`)
      await done.click()
      check((await order(page)).endsWith(',15'), `${kind}: opening Done adds the merged PR last`)
      // No scroll from the test: the view brings the opened group into view by itself.
      const inView = async (): Promise<string> => {
        const shown = await page.locator(LIST).evaluate((list) => {
          // The list's scroll container clips it, not the window alone
          let scroller = list.parentElement
          while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY))
            scroller = scroller.parentElement
          const box = (scroller ?? list).getBoundingClientRect()
          const bottom = Math.min(box.bottom, window.innerHeight)
          const top = Math.max(box.top, 0)
          const section = list.querySelector('section[data-group="done"]')
          const last = [...(section?.querySelectorAll('[data-pr]') ?? [])].pop() ?? section
          const a = section?.getBoundingClientRect()
          const b = last?.getBoundingClientRect()
          return a && b
            ? { ok: a.top >= top - 1 && b.bottom <= bottom + 1, at: `${a.top}-${b.bottom} in ${top}-${bottom}` }
            : null
        })
        return shown ? (shown.ok ? 'ok' : shown.at) : 'no Done section'
      }
      check(
        await until(async () => (await inView()) === 'ok', 3000),
        `${kind}: the opened Done group is in view (${await inView()})`
      )
      await shoot(page, `thread-work-${kind}-done`)
      await done.click()

      // ── The other two sorts ──
      await sort.selectOption('activity')
      check((await sectionIds(page)) === 'all,done', `${kind}: Latest activity is one flat list, Done after it`)
      check(
        (await order(page)) === '14,17,11,13,12,16',
        `${kind}: Latest activity order 14,17,11,13,12,16 (${await order(page)})`
      )
      await shoot(page, `thread-work-${kind}-latest-activity`)
      await sort.selectOption('own')
      check(
        (await order(page)) === '17,11,13,12,16,14',
        `${kind}: Latest by us order 17,11,13,12,16,14, no time of ours last (${await order(page)})`
      )
      await shoot(page, `thread-work-${kind}-latest-by-us`)

      // ── The choice is kept ──
      await page.reload({ waitUntil: 'load' })
      await page.locator(ROW).first().waitFor({ timeout: 10000 })
      check((await sort.inputValue()) === 'own', `${kind}: the sort is remembered after a reload`)
      await sort.selectOption('priority')

      // ── A row opens its Forge card in the detail pane ──
      const card = page.getByTestId('work-card')
      const head = page.getByTestId('work-card-header')
      const openCard = async (n: number): Promise<void> => {
        await row(page, n).click()
        await card.getByTestId('forge-card-title').waitFor({ timeout: 15000 })
      }
      /** Back to the list: a desktop closes the card, a phone goes Back. */
      const closeCard = async (): Promise<void> => {
        if (mobile) await page.getByTestId('work-header').getByRole('button', { name: 'Back' }).click()
        else await head.getByTestId('work-card-close').click()
        await card.waitFor({ state: 'detached', timeout: 5000 })
      }
      /** Move and Release: the card's header row on a desktop, the phone's header row on a phone */
      const actions = () => (mobile ? page.getByTestId('work-header') : head).getByTestId('work-item-actions')
      await openCard(11)
      check(
        (await card.getByTestId('forge-card-title').innerText()).includes('Fix the login redirect loop'),
        `${kind}: the row opens its Forge card`
      )
      check(
        (await card.locator('[data-testid^="forge-card-tab-"]').count()) === 3,
        `${kind}: the card has the Overview, Review and Graph diff tabs`
      )
      check(
        (await actions().getByRole('button', { name: 'Release' }).count()) === 1 &&
          (await actions().locator('select').count()) === 1,
        `${kind}: Move and Release sit in the ${mobile ? "phone's header row" : "card's header row"}`
      )
      if (mobile) {
        check((await head.count()) === 0, `${kind}: the card draws no header row of its own`)
        check((await page.locator(LIST).count()) === 0, `${kind}: the card is a screen of its own`)
      } else {
        check(
          Math.round((await head.boundingBox())?.height ?? 0) === 40,
          `${kind}: the card's header row is the views' 40 px row`
        )
        check(
          (await page.locator(LIST).isVisible()) && (await row(page, 11).getAttribute('aria-pressed')) === 'true',
          `${kind}: the list stays beside the card, the row selected`
        )
      }
      await shoot(page, `thread-work-${kind}-card`)
      await closeCard()
      check(await page.locator(LIST).isVisible(), `${kind}: closing the card shows the list`)
      if (!mobile)
        check(
          (await page.getByTestId('work-graphs').count()) === 1,
          `${kind}: closing the card brings back the graph pane`
        )

      // ── Move to another thread, then back by the route ──
      await openCard(13)
      const moveTo = actions().locator('select')
      const offered = await moveTo.locator('option').allInnerTexts()
      check(
        offered.some((o) => o.includes(PANTRY_THREAD)) && offered.some((o) => o.includes(SPARE_THREAD)),
        `${kind}: Move offers the threads of every workspace (${offered.join(' | ')})`
      )
      check(!offered.some((o) => o.includes(THREAD_LABEL)), `${kind}: Move does not offer the item's own thread`)
      const spareOption = await moveTo.locator('option').filter({ hasText: SPARE_THREAD }).getAttribute('value')
      await moveTo.selectOption(spareOption!)
      check(
        await until(async () => (await owned(spareThreadId)).some((i) => i.number === 13), 10000),
        `${kind}: Move hands #13 to the other thread`
      )
      check(
        await until(async () => (await row(page, 13).count()) === 0 && (await card.count()) === 0, 10000),
        `${kind}: after Move #13 leaves the list, and its card closes`
      )
      await shoot(page, `thread-work-${kind}-moved`)
      if (taskOf13) {
        await api('POST', `/api/threads/${spareThreadId}/items/${encodeURIComponent(taskOf13)}/move`, { threadId })
        check(
          await until(async () => (await row(page, 13).count()) === 1, 10000),
          `${kind}: moved back by the route, #13 is listed again`
        )
      }

      // ── Release from the card ──
      await openCard(13)
      await actions().getByRole('button', { name: 'Release' }).click()
      check(
        await until(async () => !(await owned(threadId)).some((i) => i.number === 13), 10000),
        `${kind}: Release hands the PR back (13 leaves the thread)`
      )
      check(
        await until(async () => (await row(page, 13).count()) === 0 && (await card.count()) === 0, 10000),
        `${kind}: after Release #13 leaves the list, and its card closes`
      )
      await shoot(page, `thread-work-${kind}-released`)
      if (taskOf13) await api('PATCH', `/api/tasks/${encodeURIComponent(taskOf13)}`, { threadId })
      await until(async () => (await row(page, 13).count()) === 1, 10000)

      // ── Add: an item GitHub does not have is refused under the form, the input kept; one it has is taken ──
      const add = page.getByTestId('work-add')
      const box = add.getByRole('textbox', { name: 'Add a GitHub item' })
      await box.fill(`${REPO}#99`)
      await add.getByRole('button', { name: 'Add' }).click()
      const refusal = async () =>
        add
          .getByRole('alert')
          .innerText()
          .catch(() => 'none')
      check(
        await until(async () => (await add.getByRole('alert').count()) === 1, 15000),
        `${kind}: Add shows a refusal under the form (${await refusal()})`
      )
      check(
        /not found/i.test(await refusal()) && !/ENOENT/.test(await refusal()),
        `${kind}: the refusal is GitHub's Not Found, not a missing gh (${await refusal()})`
      )
      check((await box.inputValue()) === `${REPO}#99`, `${kind}: the refused input is kept`)
      await add.scrollIntoViewIfNeeded()
      await shoot(page, `thread-work-${kind}-add-refused`)

      // The added item is quiet for over a week, so it lands in the folded Parked group: Add opens its card instead.
      const addN = mobile ? ADD_ISSUE : ADD_PR
      const addTitle = mobile ? 'Export the list as CSV' : 'Cache the avatar images'
      await box.fill(`${REPO}#${addN}`)
      await add.getByRole('button', { name: 'Add' }).click()
      const cardTitle = async () =>
        (mobile ? page.getByTestId('work-header') : page.getByTestId('work-card-label')).innerText().catch(() => '')
      check(
        await until(async () => (await card.count()) === 1 && (await cardTitle()).includes(addTitle), 15000),
        `${kind}: Add takes ${REPO}#${addN} and opens its card (${await refusal()}; ${await cardTitle()})`
      )
      check(
        (await row(page, addN).count()) === 0,
        `${kind}: the added item sits in the folded Parked group, so its row is not drawn`
      )
      if (!mobile)
        check(
          (await add.getByRole('alert').count()) === 0 && (await box.inputValue()) === '',
          `${kind}: after Add the form is empty, with no refusal`
        )
      const taken = (await owned(threadId)).find((i) => i.number === addN)
      check(
        taken?.kind === (mobile ? 'issue' : 'pr') && taken?.state === 'open',
        `${kind}: the thread owns #${addN} as an open ${mobile ? 'issue' : 'PR'} (${taken?.kind} ${taken?.state})`
      )
      const shimCalls = await fetch(`${MOCK}/mock/github/log`).then(
        (r) => r.json() as Promise<Array<{ method: string; path: string }>>
      )
      check(
        shimCalls.some((e) => e.method === 'GET' && e.path === `/repos/${REPO}/issues/${addN}`),
        `${kind}: the importer asked GitHub through the gh shim`
      )
      await shoot(page, `thread-work-${kind}-added`)
      if (taken) await api('POST', `/api/threads/${threadId}/items/${encodeURIComponent(taken.taskId)}/release`, {})
      check(
        await until(async () => (await card.count()) === 0, 10000),
        `${kind}: released, #${addN} leaves the thread and its card closes`
      )

      // ── Thread settings' Open Work shows the hidden workspace on the Work view ──
      if (!mobile) {
        const split = page.getByTestId('split-workspace')
        const workspaceShown = async () =>
          (await split.evaluate((el) => getComputedStyle(el).visibility).catch(() => 'gone')) === 'visible'
        await page.getByTestId('view-picker').first().click()
        await page.getByRole('menuitem', { name: 'Files', exact: true }).click()
        await page.getByTestId('file-header').waitFor({ timeout: 5000 })
        await page.keyboard.press('Control+Shift+E')
        check(await until(async () => !(await workspaceShown()), 5000), `${kind}: the workspace is hidden to start`)
        await page.locator('button[title="Thread settings"]').first().click()
        await page.getByTestId('settings-open-work').click()
        check(
          await until(async () => (await workspaceShown()) && (await page.locator(ROW).count()) > 0, 10000),
          `${kind}: Open Work shows the workspace, on the Work view`
        )
        check(
          ((await page.getByTestId('view-picker').first().textContent()) ?? '').trim() === 'Work ▾',
          `${kind}: the picker then names Work`
        )
        await shoot(page, `thread-work-${kind}-open-work`)
      }

      // ── The pantry PR's card: Overview, Review and Graph diff drawn from its structure ──
      await page.evaluate((id) => (location.hash = `thread=${id}`), pantryThreadId)
      check(
        await until(async () => (await order(page)) === '7', 15000),
        `${kind}: the pantry thread lists its one PR (${await order(page)})`
      )
      await openCard(7)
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
      await closeCard()
      check((await order(page)) === '7', `${kind}: closing returns to the pantry thread's list`)
      await ctx.close()
      await sleep(200)
    }
  } finally {
    await browser.close()
  }
}

finish(run)
