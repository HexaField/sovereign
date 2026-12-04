// UI lane: a storm of file changes must not flood the browser with tree requests.
//
// Makes an org root with a folder the test opens in the file tree (shown/) and a
// deep one it leaves collapsed (hidden/a/b/c/), then writes some 300 files into
// the deep folder and 30 into the shown one over about 3 s, inside the
// container. It counts the page's `/api/files/tree` requests, the most in flight
// at once and failed requests, and checks that the file written last shows up.
//
//   ./wind-tunnel/run.sh --ui --ui-script file-tree-storm [--baseline]
//
// --baseline (a build without the change) prints the same numbers and checks
// nothing about them.
//
// The server watches only the org roots it knows at boot, so the script restarts
// the Sovereign container (docker compose) after making its root.

import { chromium, type Page, type Request } from 'playwright-core'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { api, base, baseline, check, finish, until, waitUntilSteady } from './lib.js'

const ROOT = '/app/.wt-fixtures/file-storm'
const ORG_NAME = 'Storm project'
const DEEP = 'hidden/a/b/c'
const LAST = 'shown/zz-last.txt'
/** Write rounds, 0.1 s apart; each writes 10 files into the deep folder and one into the shown one. */
const ROUNDS = 30
const WRITES = ROUNDS * 11 + 1
const QUIET_MS = 2000

const composeFile = fileURLToPath(new URL('../../docker/docker-compose.yml', import.meta.url))
// Not the sync form: the page's events must be counted while the writes run.
const compose = async (...args: string[]): Promise<void> => {
  await promisify(execFile)('docker', ['compose', '-f', composeFile, ...args], { timeout: 60_000 })
}
const inRoot = (script: string): Promise<void> =>
  compose('exec', '-T', 'sovereign', 'sh', '-ec', `cd ${ROOT}; ${script}`)

async function seed(): Promise<void> {
  await compose('exec', '-T', 'sovereign', 'mkdir', '-p', `${ROOT}/shown`, `${ROOT}/${DEEP}`)
  await inRoot(`echo seed > shown/first.txt; echo seed > ${DEEP}/first.txt`)
  await api('POST', '/api/orgs', { name: ORG_NAME, path: ROOT })
  await compose('restart', 'sovereign')
  await waitUntilSteady()
}

const storm = (): Promise<void> =>
  inRoot(
    `i=0; while [ $i -lt ${ROUNDS} ]; do ` +
      `for j in 0 1 2 3 4 5 6 7 8 9; do echo $i > ${DEEP}/f$i-$j.txt; done; ` +
      `echo $i > shown/s$i.txt; sleep 0.1; i=$((i+1)); done; ` +
      `echo last > ${LAST}`
  )

/** Counts the page's requests, and the file changes the server tells it about. */
function watchPage(page: Page) {
  const inFlight = new Set<Request>()
  const stats = { tree: 0, peak: 0, treeFailed: 0, otherFailed: 0, events: 0, quietSince: Date.now() }
  const failures: string[] = []
  const isTree = (r: Request) => new URL(r.url()).pathname === '/api/files/tree'
  const fail = (r: Request, why: string) => {
    if (isTree(r)) stats.treeFailed++
    else stats.otherFailed++
    failures.push(`${why} ${new URL(r.url()).pathname}`)
  }
  const done = (r: Request) => {
    if (inFlight.delete(r)) stats.quietSince = Date.now()
  }
  page.on('request', (r) => {
    if (!isTree(r)) return
    stats.tree++
    inFlight.add(r)
    stats.peak = Math.max(stats.peak, inFlight.size)
  })
  page.on('requestfinished', done)
  page.on('requestfailed', (r) => {
    done(r)
    fail(r, r.failure()?.errorText ?? 'failed')
  })
  page.on('response', (res) => {
    if (res.status() >= 400) fail(res.request(), `HTTP ${res.status()}`)
  })
  page.on('websocket', (ws) =>
    ws.on('framereceived', ({ payload }) => {
      if (String(payload).includes('"file.changed"')) stats.events++
    })
  )
  return {
    stats,
    failures,
    reset: () => {
      Object.assign(stats, { tree: 0, peak: 0, treeFailed: 0, otherFailed: 0, events: 0, quietSince: Date.now() })
      failures.length = 0
    },
    /** No tree request in flight for QUIET_MS. */
    quiet: (timeoutMs: number) =>
      until(async () => !inFlight.size && Date.now() - stats.quietSince >= QUIET_MS, timeoutMs),
    inFlight: () => inFlight.size
  }
}

async function run(): Promise<void> {
  console.log(`${baseline ? 'Baseline' : 'Checking'}: ${base}`)
  await waitUntilSteady()
  await seed()
  const thread = (await api('POST', '/api/threads', { label: 'File storm' })).thread.id

  const browser = await chromium.launch({ executablePath: process.env.SWT_CHROMIUM || undefined })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    // A browser without a device name lands on the Devices view to give one.
    await page.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'laptop'))
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    const watch = watchPage(page)
    await page.goto(`${base}/#thread=${thread}`, { waitUntil: 'load' })

    const row = (rel: string) => page.locator(`[data-tree-path="${ROOT}/${rel}"]`)
    await page.getByTestId('file-drawer-toggle').click({ timeout: 20_000 })
    await page.locator('button').filter({ hasText: ORG_NAME }).last().click()
    await row('shown').click()
    await row('shown/first.txt').waitFor({ timeout: 10_000 })
    await row('hidden').waitFor()
    if (!(await watch.quiet(20_000))) throw new Error('the tree never went quiet before the storm')

    watch.reset()
    const started = Date.now()
    await storm()
    const wrote = Date.now() - started
    const settled = await watch.quiet(60_000)
    const lastShows = await until(() => row(LAST).isVisible(), 10_000)
    const { tree, peak, treeFailed, otherFailed, events } = watch.stats

    console.log(`\n  ${WRITES} writes in ${wrote} ms; ${events} file.changed messages reached the page`)
    console.log(`  /api/files/tree requests: ${tree}`)
    console.log(`  peak in flight:           ${peak}`)
    console.log(`  failed requests:          ${treeFailed} tree, ${otherFailed} other`)
    console.log(`  still in flight:          ${watch.inFlight()}${settled ? '' : ' (never went quiet)'}`)
    console.log(`  last written file shown:  ${lastShows ? 'yes' : 'no'}`)
    for (const f of [...new Set(watch.failures)].slice(0, 10)) console.log(`    ${f}`)
    console.log('')

    // Without the messages the numbers measure nothing, whichever build runs.
    check(events >= WRITES, `the page heard of every write (${events} messages for ${WRITES} files)`)
    if (baseline) return
    check(settled, 'the tree requests ended')
    check(tree <= 15, `the storm costs few tree requests (${tree}, at most 15)`)
    check(peak <= 2, `few tree requests at once (peak ${peak}, at most 2)`)
    check(treeFailed + otherFailed === 0, `no failed requests (${treeFailed + otherFailed})`)
    check(lastShows, `the file written last is a row in the tree (${LAST})`)
    check(!(await row(`${DEEP}/first.txt`).isVisible()), 'the deep folder stayed collapsed')
    check(errors.length === 0, `no page errors ${errors.join(' | ')}`)
  } finally {
    await browser.close()
  }
}

finish(run)
