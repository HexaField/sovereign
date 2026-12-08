// UI lane: how long a large thread takes to show, in a browser.
//
// Seeds a 160 MB Claude Code transcript and times the thread open four ways:
//   cold       a fresh page opens the idle thread
//   mid-turn   a fresh page opens it while a turn holds 200 live work items,
//              some with large tool output
//   reconnect  that page's connection drops and its event stream comes back
//   outage     a page switches to it while the network is down for 15 s
// Each of the first three rows is the client's own report (POST /load-timing),
// the time the main thread spent in long tasks, and the size of the page. The
// outage row is how long after the network returns the conversation shows.
//
//   ./wind-tunnel/run.sh --ui --ui-script thread-load-timing
//
// The browser reaches Sovereign through a local TCP proxy, so the script can
// drop and refuse its connections. SWT_CPU=4 slows the page's CPU, as a phone would,
// in the first three cases.
//
// SAFETY: like the runner, it refuses the production port.

import { chromium, type Browser, type Page } from 'playwright-core'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { SovereignClient } from '../client.js'
import { removeSeededThreads, seedTranscriptThreads, TRANSCRIPT_SIZES } from '../transcripts.js'

const args = process.argv.slice(2)
const arg = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
}
const base = arg('sovereign-url', 'http://localhost:5811').replace(/\/$/, '')
const mockLlm = arg('mock-llm-url', 'http://localhost:8900').replace(/\/$/, '')
const outDir = path.resolve(arg('out', '.screenshots'))
const prefix = arg('prefix', 'after')
if (base.includes(':5801')) {
  console.error('✗ REFUSED — sovereign-url points at port 5801 (production).')
  process.exit(1)
}

const composeFile = fileURLToPath(new URL('../../docker/docker-compose.yml', import.meta.url))
const cpuRate = Number(process.env.SWT_CPU ?? 1)
/** Tool calls in the held turn: a call and its result each make a work item. */
const TOOL_CALLS = 100
const TURN_MARKER = 'swt-thread-load'
/** Every tenth tool result is large; the others are a few KB, as in a real turn. */
const TOOL_COMMAND =
  'n=$(($(cat /tmp/swt-n 2>/dev/null || echo 0)+1)); echo $n > /tmp/swt-n; ' +
  'if [ $((n % 10)) = 0 ]; then size=400000; else size=3000; fi; ' +
  'yes "const value = await load(path) // result $n" | head -c $size'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

async function post(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!res.ok) throw new Error(`POST ${url}: HTTP ${res.status}`)
}

/** A TCP proxy in front of Sovereign: the script can drop its connections, or take it down. */
async function startProxy(): Promise<{
  url: string
  drop: () => void
  down: (is: boolean) => void
  close: () => void
}> {
  const upstream = new URL(base)
  const sockets = new Set<net.Socket>()
  let isDown = false
  const proxy = net.createServer((client) => {
    if (isDown) return void client.destroy()
    const server = net.connect(Number(upstream.port), upstream.hostname)
    for (const [from, to] of [
      [client, server],
      [server, client]
    ] as const) {
      sockets.add(from)
      from.pipe(to)
      from.on('error', () => to.destroy())
      from.on('close', () => {
        sockets.delete(from)
        to.destroy()
      })
    }
  })
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
  const drop = () => sockets.forEach((s) => s.destroy())
  return {
    url: `http://localhost:${(proxy.address() as net.AddressInfo).port}`,
    drop,
    down: (is) => {
      isDown = is
      if (is) drop()
    },
    close: () => {
      drop()
      proxy.close()
    }
  }
}

/** Start the turn and wait until the mock model has been asked for the reply after the last tool result. */
async function holdTurn(threadId: string): Promise<void> {
  await post(`${mockLlm}/mock/script`, {
    pattern: TURN_MARKER,
    toolUse: { id: 'toolu_swt_load', name: 'Bash', input: { command: TOOL_COMMAND } },
    repeat: TOOL_CALLS,
    response: 'Done.',
    delayMs: 15 * 60_000
  })
  await post(`${base}/api/chat/send`, { threadId, message: TURN_MARKER })
  const deadline = Date.now() + 10 * 60_000
  for (;;) {
    const requests = (await fetch(`${mockLlm}/mock/log`).then((r) => r.json())) as Array<{ messages: unknown }>
    const last = JSON.stringify(requests.at(-1)?.messages ?? [])
    const results = last.match(/"tool_use_id":"toolu_swt_load_\d+"/g)?.length ?? 0
    if (results >= TOOL_CALLS) return
    if (Date.now() > deadline) throw new Error(`the turn stopped after ${results} tool results`)
    await sleep(2000)
  }
}

/** Long tasks, observed from the start of every page. */
const OBSERVE_LONG_TASKS = `
window.__longTasks = [];
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) window.__longTasks.push(e.duration);
}).observe({ type: 'longtask', buffered: true });
`

interface Row {
  name: string
  wallMs: number
  longTaskMs: number
  longestTaskMs: number
  domNodes: number
  /** Groups holding the turn's 100 calls: mid-turn, one unless the replay doubles the history. */
  turnGroups: number
  report: Record<string, unknown>
}

/** Run `act`, then wait for the page's next load-timing report. */
async function measure(page: Page, name: string, act: () => Promise<unknown>): Promise<Row> {
  const cdp = await page.context().newCDPSession(page)
  if (cpuRate > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate })
  await page.evaluate(() => ((window as any).__longTasks = [])).catch(() => {})
  const reported = page.waitForRequest((r) => r.url().endsWith('/load-timing'), { timeout: 5 * 60_000 })
  const start = Date.now()
  await act()
  const report = (await reported).postDataJSON()
  const wallMs = Date.now() - start
  // Let the work that follows the first paint finish, so it counts.
  await sleep(3000)
  const tasks: number[] = await page.evaluate(() => (window as any).__longTasks)
  const domNodes = await page.evaluate(() => document.getElementsByTagName('*').length)
  await page.screenshot({ path: path.join(outDir, `${prefix}-thread-load-${name}.png`) })
  // The timings mean nothing unless the conversation is what the page shows.
  const chat = page.getByTestId('split-chat')
  await chat
    .getByText(/reply \d+:/)
    .last()
    .waitFor({ state: 'visible', timeout: 30_000 })
  const turnGroups = await chat.getByText(`exec (${TOOL_CALLS})`).count()
  const row = {
    name,
    wallMs,
    longTaskMs: Math.round(tasks.reduce((a, b) => a + b, 0)),
    longestTaskMs: Math.round(Math.max(0, ...tasks)),
    domNodes,
    turnGroups,
    report
  }
  console.log(JSON.stringify(row))
  return row
}

async function newPage(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  await ctx.addInitScript(OBSERVE_LONG_TASKS)
  // An unnamed browser is sent to the device page first.
  await ctx.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'laptop'))
  return ctx.newPage()
}

/** Switch to the thread while the network is down. How long after it returns does the conversation show? */
async function measureOutage(
  browser: Browser,
  proxy: Awaited<ReturnType<typeof startProxy>>,
  from: string,
  to: string
): Promise<void> {
  const page = await newPage(browser)
  await page.goto(`${proxy.url}/#thread=${from}`)
  await page.getByTestId('split-chat').waitFor()
  await sleep(3000)
  proxy.down(true)
  await page.evaluate((id) => (location.hash = `thread=${id}`), to)
  await sleep(15_000)
  const reports: unknown[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/load-timing')) reports.push(r.postDataJSON())
  })
  const start = Date.now()
  proxy.down(false)
  const shown = await page
    .getByTestId('split-chat')
    .getByText(/reply \d+:/)
    .last()
    .waitFor({ state: 'visible', timeout: 90_000 })
    .then(
      () => true,
      () => false
    )
  const shownAfterMs = shown ? Date.now() - start : null
  await sleep(1000)
  await page.screenshot({ path: path.join(outDir, `${prefix}-thread-load-outage.png`) })
  console.log(JSON.stringify({ name: 'outage', shownAfterMs, waitedMs: Date.now() - start, reports }))
  await page.context().close()
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await post(`${mockLlm}/mock/reset`, {})
  const client = new SovereignClient(base)
  const largest = TRANSCRIPT_SIZES.filter((s) => s.label === '160MB')
  const [thread] = await seedTranscriptThreads({ client, composeFile }, 'swt-thread-load', largest)
  const proxy = await startProxy()
  const browser = await chromium.launch({ executablePath: process.env.SWT_CHROMIUM || undefined })
  const url = `${proxy.url}/#thread=${thread!.threadId}`
  try {
    const cold = await newPage(browser)
    await measure(cold, 'cold', () => cold.goto(url))
    await cold.context().close()

    await holdTurn(thread!.threadId)
    const live = await newPage(browser)
    await measure(live, 'mid-turn', () => live.goto(url))
    await measure(live, 'reconnect', async () => proxy.drop())
    await live.context().close()

    const other = await client.createThread({ label: 'swt-thread-load-other' })
    try {
      await measureOutage(browser, proxy, other.id, thread!.threadId)
    } finally {
      await client.deleteThread(other.id)
    }

    const log = await promisify(execFile)('docker', ['compose', '-f', composeFile, 'logs', 'sovereign'], {
      maxBuffer: 256 * 1024 * 1024
    })
    const wanted = /\[(sse|thread-open|slow-request|event-loop|ws-history)\]/
    console.log('\n── server log ──')
    for (const line of log.stdout.split('\n')) if (wanted.test(line)) console.log(line)
  } finally {
    await browser.close()
    proxy.close()
    await removeSeededThreads({ client, composeFile }, [thread!])
  }
}

run().then(
  () => process.exit(0),
  (e) => {
    console.error(e)
    process.exit(1)
  }
)
