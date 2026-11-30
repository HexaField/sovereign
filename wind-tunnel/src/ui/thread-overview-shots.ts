// UI lane: the dashboard thread list at desktop and phone width.
//
// Seeds five threads through the wind tunnel's own API: two idle ones, one that
// gets a new turn while the page is open, one with two running subagents and one
// whose agent is working (the mock LLM holds those replies open). The oldest
// thread is then renamed: a settings change, which must not move it up the list.
//
//   ./wind-tunnel/run.sh --ui --ui-script thread-overview-shots [--baseline]
//
// --baseline (a checkout without the change): shots are before-*.png and nothing
// on the page is asserted.
//
// SAFETY: like the runner, it refuses the production port.

import { chromium, type Page } from 'playwright-core'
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

interface Scene {
  release: string
  research: string
  nightly: string
  travel: string
}

async function seed(): Promise<Scene> {
  const travel = await createThread('Travel notes')
  await exchange(travel, 'overview-travel', 'Booked the morning train and saved the ticket.')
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
  return { release, research, nightly, travel }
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
    for (const [width, viewport] of [
      ['desktop', { width: 1440, height: 900 }],
      ['mobile', { width: 390, height: 844 }]
    ] as const) {
      const ctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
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
      if (!baseline) await assertRows(page, scene, width)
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
    }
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
