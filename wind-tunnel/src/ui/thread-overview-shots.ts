// UI lane: the dashboard thread list at desktop and phone width, light and dark.
//
// Seeds six threads through the wind tunnel's own API: three idle ones, one that
// gets a new turn while the page is open, one with two running subagents and one
// whose agent is working (the mock LLM holds those replies open). The oldest
// thread is then renamed: a settings change, which must not move it up the list.
// No client has a thread focused while the replies land, so the server counts
// them unread; the script then focuses all but two threads ("Quarterly report"
// and one with a long title) as a reader would, which clears theirs.
//
//   ./wind-tunnel/run.sh --ui --ui-script thread-overview-shots [--baseline]
//
// --baseline (a checkout without the change): shots are before-*.png and nothing
// on the page is asserted.
//
// SAFETY: like the runner, it refuses the production port.

import { chromium, type Page } from 'playwright-core'
import WebSocket from 'ws'
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const arg = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
}
const base = arg('sovereign-url', 'http://localhost:5811').replace(/\/$/, '')
const mock = arg('mock-llm-url', 'http://localhost:8900').replace(/\/$/, '')
const outDir = path.resolve(arg('out', '.screenshots'))
const prefix = arg('prefix', 'after')
const baseline = args.includes('--baseline')
if (base.includes(':5801')) {
  console.error('✗ REFUSED — sovereign-url points at port 5801 (production).')
  process.exit(1)
}

/** How long the mock holds a reply open: longer than the whole script. */
const HOLD_MS = 180_000

const problems: string[] = []
const check = (ok: boolean, msg: string): void => {
  if (!ok) problems.push(msg)
  console.log(`${ok ? '✓' : '✗'} ${msg}`)
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  })
  if (!res.ok) throw new Error(`${method} ${url}: HTTP ${res.status} ${await res.text()}`)
  return (await res.json()) as T
}

async function script(body: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${mock}/mock/script`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!res.ok) throw new Error(`mock script: HTTP ${res.status}`)
}

async function until(done: () => Promise<boolean>, what: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await done()) return
    await sleep(500)
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function waitUntilSteady(): Promise<void> {
  let ok = 0
  for (let i = 0; i < 120 && ok < 5; i++) {
    ok = (await fetch(`${base}/health`)
      .then((r) => r.ok)
      .catch(() => false))
      ? ok + 1
      : 0
    await sleep(1000)
  }
  if (ok < 5) throw new Error('Sovereign did not settle')
}

const createThread = async (label: string): Promise<string> => (await api('POST', '/api/threads', { label })).thread.id

const send = (threadId: string, message: string) => api('POST', '/api/chat/send', { threadId, message })

/** Send a message and wait until the scripted reply is in the thread's history. */
async function exchange(threadId: string, key: string, reply: string): Promise<void> {
  await script({ pattern: key, response: reply, once: true, needsTools: true })
  await send(threadId, `Status, please. (${key})`)
  await until(
    async () => JSON.stringify(await api('GET', `/api/threads/${threadId}/history`)).includes(reply),
    `the reply "${reply}"`
  )
  await sleep(1500)
}

/** Have the thread's agent start one subagent, which stays running. */
async function spawnSubagent(threadId: string, key: string, label: string, count: number): Promise<void> {
  await script({
    pattern: key,
    once: true,
    toolUse: {
      id: `toolu_${key}`,
      name: 'mcp__sovereign__agents_spawn',
      input: { task: 'Run the overview-child check.', label, cwd: '/app' }
    }
  })
  await send(threadId, `Please delegate one check. (${key})`)
  await until(async () => {
    const { subagents } = await api('GET', '/api/threads/active-subagents')
    return (subagents[threadId]?.length ?? 0) === count
  }, `${count} running subagent(s)`)
  await sleep(3000)
}

/** Focus each thread in turn from a second device, then disconnect: they are read. */
async function markRead(threadIds: string[]): Promise<void> {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws`)
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  try {
    ws.send(JSON.stringify({ type: 'subscribe', channels: ['presence'] }))
    for (const threadId of threadIds) {
      ws.send(JSON.stringify({ type: 'thread.focus', threadId }))
      await until(async () => (await unreadIds()).includes(threadId) === false, `thread ${threadId} to be read`)
    }
  } finally {
    ws.close()
  }
  await sleep(500)
}

/** The threads the server counts unread replies for. */
async function unreadIds(): Promise<string[]> {
  const { threads } = await api<{ threads: Array<{ id: string; unreadCount?: number }> }>('GET', '/api/threads')
  return threads.filter((t) => (t.unreadCount ?? 0) > 0).map((t) => t.id)
}

const sameIds = (a: Array<string | null>, b: string[]): boolean => [...a].sort().join() === [...b].sort().join()

interface Scene {
  report: string
  long: string
  release: string
  research: string
  nightly: string
  travel: string
}

async function seed(): Promise<Scene> {
  const travel = await createThread('Travel notes')
  await exchange(travel, 'overview-travel', 'Booked the morning train and saved the ticket.')
  const long = await createThread('Supplier contracts: renewal terms, notice periods and the open questions')
  await exchange(long, 'overview-long', 'Three contracts renew this quarter.')
  const report = await createThread('Quarterly report')
  await exchange(report, 'overview-report', 'Section two is drafted and ready for review.')
  const release = await createThread('Release planning')
  await exchange(release, 'overview-release', 'Release notes are drafted.')

  const research = await createThread('Research sweep')
  await script({ pattern: 'overview-child', response: 'Check finished.', delayMs: HOLD_MS, needsTools: true })
  await spawnSubagent(research, 'overview-spawn-a', 'Source check', 1)
  await spawnSubagent(research, 'overview-spawn-b', 'Link check', 2)
  await exchange(research, 'overview-research', 'Two checks are running. I will report back.')

  const nightly = await createThread('Nightly checks')
  await script({ pattern: 'overview-nightly', response: 'All green.', delayMs: HOLD_MS, needsTools: true })
  await send(nightly, 'Run the full check suite. (overview-nightly)')
  await sleep(3000)

  await api('PATCH', `/api/threads/${travel}`, { label: 'Travel plans' })
  await markRead([travel, release, research])
  // Presence threads and the like are not part of the scene, but must not add dots.
  const unread = await unreadIds()
  check(sameIds(unread, [report, long]), `server: only the two unopened threads are unread (${unread.length})`)
  return { report, long, release, research, nightly, travel }
}

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
`
const STATUS_DOT = 'button[title^="all services"], button[title^="service "]'

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(400)
  await page.addStyleTag({ content: `${STATUS_DOT} { visibility: hidden !important; }` })
  const file = path.join(outDir, `${prefix}-thread-overview-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

/** The rows that show an unread dot. */
const dottedRows = (page: Page): Promise<Array<string | null>> =>
  page
    .locator('[data-thread-row]:has([data-thread-unread])')
    .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-thread-row')))

/** The dot sits right of its title, level with it, whole and inside the row. */
async function assertDotPlacement(page: Page, id: string, name: string): Promise<void> {
  const box = await page.locator(`[data-thread-row="${id}"]`).evaluate((row) => {
    const dot = row.querySelector('[data-thread-unread]')!
    const d = dot.getBoundingClientRect()
    const title = dot.previousElementSibling!.getBoundingClientRect()
    const age = dot.nextElementSibling!.getBoundingClientRect()
    return {
      width: d.width,
      height: d.height,
      offCentre: Math.abs(d.top + d.height / 2 - (title.top + title.height / 2)),
      afterTitle: d.left - title.right,
      beforeAge: age.left - d.right,
      insideRow: d.right <= row.getBoundingClientRect().right,
      colour: getComputedStyle(dot).backgroundColor
    }
  })
  check(box.width === 8 && box.height === 8, `${name}: the dot is a whole 8px circle`)
  check(box.offCentre <= 1, `${name}: the dot is level with the title (${box.offCentre}px off)`)
  check(box.afterTitle >= 0 && box.beforeAge >= 0 && box.insideRow, `${name}: the dot overlaps neither title nor age`)
  check(box.colour === 'rgb(239, 68, 68)', `${name}: the dot has the favicon dot's colour`)
}

async function assertUnread(page: Page, ids: string[], name: string): Promise<void> {
  check(sameIds(await dottedRows(page), ids), `${name}: exactly the ${ids.length} unread thread(s) show a dot`)
  for (const id of ids) await assertDotPlacement(page, id, name)
}

async function assertRows(page: Page, scene: Scene, width: string): Promise<void> {
  const row = (id: string) => page.locator(`[data-thread-row="${id}"]`)
  const working = (id: string) => row(id).locator('[data-thread-working]').count()
  const agents = (id: string) => row(id).locator('[data-thread-subagents]')
  check((await working(scene.nightly)) === 1, `${width}: the working thread says so`)
  check((await agents(scene.research).textContent())?.trim() === '2 agents', `${width}: "2 agents" on its thread`)
  check((await working(scene.research)) === 0, `${width}: subagents alone do not read as "Working"`)
  for (const id of [scene.release, scene.travel]) {
    check((await working(id)) + (await agents(id).count()) === 0, `${width}: an idle thread has no badge`)
  }
  const order = await page
    .locator('[data-thread-row]')
    .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-thread-row')))
  check(
    order.indexOf(scene.travel) > order.indexOf(scene.release),
    `${width}: the renamed thread stayed below newer activity`
  )
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const scene = await seed()

  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    const pages: Array<[string, Page]> = []
    for (const [width, viewport, scheme] of [
      ['desktop', { width: 1440, height: 900 }, 'light'],
      ['mobile', { width: 390, height: 844 }, 'light'],
      ['desktop-dark', { width: 1440, height: 900 }, 'dark'],
      ['mobile-dark', { width: 390, height: 844 }, 'dark']
    ] as const) {
      const ctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: scheme,
        reducedMotion: 'reduce'
      })
      const page = await ctx.newPage()
      await page.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'wind-tunnel'))
      await page.goto(`${base}/?view=agent&tab=overview`, { waitUntil: 'load' })
      await page.getByText('Research sweep', { exact: true }).first().waitFor({ timeout: 20_000 })
      await page.addStyleTag({ content: STYLE })
      await page.getByText('Release notes are drafted.').first().waitFor({ timeout: 10_000 })
      await page.waitForTimeout(2000)
      await shoot(page, width)
      if (!baseline) {
        await assertRows(page, scene, width)
        await assertUnread(page, [scene.report, scene.long], width)
      }
      pages.push([width, page])
    }

    // A new turn lands while both pages stay open.
    const reply = 'Checks pass. Tagging can start.'
    await exchange(scene.release, 'overview-tag', reply)
    await sleep(3000)
    for (const [width, page] of pages) {
      await shoot(page, `${width}-new-turn`)
      if (baseline) continue
      const preview = page.locator(`[data-thread-row="${scene.release}"] [data-thread-preview]`)
      check((await preview.textContent())?.includes(reply) === true, `${width}: the open row shows the new reply`)
      await assertUnread(page, [scene.report, scene.long, scene.release], `${width}, new turn`)
    }
    if (baseline) return

    // Reading a thread on one device removes its dot on the others.
    const [reader, ...others] = pages.map(([, page]) => page)
    await reader!.locator(`[data-thread-row="${scene.report}"]`).click()
    await until(async () => !(await unreadIds()).includes(scene.report), 'the opened thread to be read')
    await sleep(1000)
    for (const [i, page] of others.entries()) {
      const name = pages[i + 1]![0]
      await assertUnread(page, [scene.long, scene.release], `${name}, after reading`)
    }
    await shoot(others[0]!, `${pages[1]![0]}-read`)
  } finally {
    await browser.close()
  }
}

run()
  .catch((e) => {
    console.error(e)
    problems.push(String(e))
  })
  .finally(() => {
    console.log(problems.length ? `\n✗ ${problems.length} problem(s)` : '\n✓ UI lane passed')
    process.exit(problems.length ? 1 : 0)
  })
