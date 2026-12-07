// UI lane: the chat pane on a thread switch, and a sent message's bubble.
//
// Seeds threads through the wind tunnel's own API, then drives the real client:
// the browser holds or fails single requests (history, simple conversation,
// draft, send, upload) so each state stays long enough to look at, and the mock
// LLM holds a reply open to keep the agent busy.
//
//   ./wind-tunnel/run.sh --ui --ui-script chat-send-history-shots

import { chromium, type Browser, type Page, type Route } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'
import { api, base, check, finish, outDir, prefix, sleep, until, waitUntilSteady } from './lib.js'

const mock = 'http://localhost:8900'

async function script(body: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${mock}/mock/script`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!res.ok) throw new Error(`mock script: HTTP ${res.status}`)
}

/** The mock holds the reply to the message that contains `key`: the agent stays busy that long. */
const hold = (key: string, delayMs: number) =>
  script({ pattern: key, response: `Done (${key}).`, delayMs, once: true, needsTools: true })

/** Script the reply to the message that contains `key`. */
const reply = (key: string) => script({ pattern: key, response: `Reply to ${key}.`, once: true, needsTools: true })

const createThread = async (label: string): Promise<string> => (await api('POST', '/api/threads', { label })).thread.id
const historyHas = async (id: string, text: string) =>
  JSON.stringify(await api('GET', `/api/threads/${id}/history`)).includes(text)

async function seedThread(label: string, message: string): Promise<string> {
  const id = await createThread(label)
  await reply(message)
  await api('POST', '/api/chat/send', { threadId: id, message })
  check(await until(() => historyHas(id, `Reply to ${message}.`), 45_000), `seeded "${label}"`)
  return id
}

/** Hold the browser's requests that match, until `release`. */
async function gate(page: Page, pattern: RegExp, answer?: (route: Route) => Promise<void>) {
  const held: Route[] = []
  let open = false
  const pass = answer ?? ((route: Route) => route.continue())
  const handler = async (route: Route) => {
    if (open) await pass(route)
    else held.push(route)
  }
  await page.route(pattern, handler)
  return {
    count: () => held.length,
    release: async () => {
      open = true
      for (const route of held.splice(0)) await pass(route).catch(() => {})
      await page.unroute(pattern, handler)
    }
  }
}

const userBubbles = (page: Page, text: string) => page.locator('div.rounded-br-sm').filter({ hasText: text })
const assistantBubbles = (page: Page, text: string) => page.locator('div.msg-assistant').filter({ hasText: text })
/** The user bubbles that hold `text`: how many, and how many are still pending (italic). */
async function bubbles(page: Page, text: string): Promise<{ total: number; pending: number }> {
  const styles = await userBubbles(page, text).evaluateAll((els) => els.map((e) => (e as HTMLElement).style.fontStyle))
  return { total: styles.length, pending: styles.filter((s) => s === 'italic').length }
}
const shows = (page: Page, text: string, total: number, pending: number, timeoutMs = 10_000) =>
  until(async () => {
    const now = await bubbles(page, text)
    return now.total === total && now.pending === pending
  }, timeoutMs)
async function expectBubbles(page: Page, text: string, total: number, pending: number, what: string, ms?: number) {
  const ok = await shows(page, text, total, pending, ms)
  check(ok, `${what} (${JSON.stringify(await bubbles(page, text))})`)
}

const paneState = (page: Page) =>
  page
    .getByTestId('chat-pane-state')
    .textContent({ timeout: 500 })
    .then((t) => t?.trim() ?? '')
    .catch(() => '')
const input = (page: Page) => page.getByPlaceholder('Message...')
async function send(page: Page, text: string): Promise<void> {
  await input(page).fill(text)
  await input(page).press('Enter')
}
const open = (page: Page, id: string) => page.evaluate((t) => void (location.hash = `thread=${t}`), id)
const queueHeader = (page: Page) => page.getByRole('button', { name: /queued/ })
const sendNow = (page: Page) => page.locator('button[title^="Send now"]')

async function shoot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(300)
  const file = path.join(outDir, `${prefix}-chat-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

async function newPage(browser: Browser, url: string, width = 1440, height = 900): Promise<Page> {
  const ctx = await browser.newContext({
    viewport: { width, height },
    locale: 'en-US',
    timezoneId: 'UTC',
    reducedMotion: 'reduce',
    // The service worker would answer requests that the gates must see.
    serviceWorkers: 'block'
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(15_000)
  await page.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'wind-tunnel'))
  await page.goto(`${base}/${url}`, { waitUntil: 'load' })
  return page
}

interface Scene {
  alpha: string
  beta: string
  gamma: string
  empty: string
}

/** Switching threads: loading, empty and failed states, and answers that arrive late. */
async function switching(page: Page, scene: Scene): Promise<void> {
  await assistantBubbles(page, 'Reply to alpha seed.').waitFor()

  const beta = await gate(page, new RegExp(`/api/threads/${scene.beta}/history`))
  await open(page, scene.beta)
  check(
    await until(async () => (await paneState(page)) === 'Loading conversation…'),
    'a slow thread says it is loading'
  )
  check((await userBubbles(page, 'alpha seed').count()) === 0, 'the thread left is off screen while the next loads')
  await shoot(page, 'loading')

  await open(page, scene.gamma)
  await assistantBubbles(page, 'Reply to gamma seed.').waitFor()
  await beta.release()
  await sleep(1000)
  check((await userBubbles(page, 'beta seed').count()) === 0, "a left thread's late history never shows")
  check((await userBubbles(page, 'gamma seed').count()) === 1, 'the open thread keeps its own history')

  await open(page, scene.empty)
  check(await until(async () => (await paneState(page)) === 'Start a conversation'), 'an empty thread says so')

  const failing = new RegExp(`/api/threads/${scene.beta}/history`)
  await page.route(failing, (route) => route.abort())
  await open(page, scene.beta)
  check(
    await until(async () => (await paneState(page)).startsWith("Couldn't load this conversation"), 20_000),
    'a failed load says so'
  )
  await shoot(page, 'load-failed')
  await page.unroute(failing)
  await page.getByRole('button', { name: 'Try again' }).click()
  await assistantBubbles(page, 'Reply to beta seed.').waitFor()
  check(true, 'Try again loads the conversation')

  // A draft that answers after the switch belongs to the thread left.
  const draft = await gate(page, new RegExp(`/api/chat/draft\\?thread=${scene.alpha}`), (route) =>
    route.fulfill({ json: { text: 'a draft of alpha' } })
  )
  await open(page, scene.alpha)
  await until(async () => draft.count() > 0)
  await open(page, scene.gamma)
  await assistantBubbles(page, 'Reply to gamma seed.').waitFor()
  await draft.release()
  await sleep(500)
  check((await input(page).inputValue()) === '', "a left thread's late draft stays out of the input")
  await input(page).fill('')
}

/** A send from an idle thread, a failed send and a failed upload. */
async function sending(page: Page, scene: Scene): Promise<void> {
  await open(page, scene.alpha)
  await assistantBubbles(page, 'Reply to alpha seed.').waitFor()
  // A mark on an old bubble's element: it is gone if the list mounts the bubble again.
  await userBubbles(page, 'alpha seed').evaluate((e) => void ((e as any).kept = true))

  const post = await gate(page, /\/api\/chat\/send$/)
  await send(page, 'idle send')
  await expectBubbles(page, 'idle send', 1, 1, 'a sent message shows before the server answers', 2000)
  await shoot(page, 'pending-idle')
  await open(page, scene.gamma)
  await assistantBubbles(page, 'Reply to gamma seed.').waitFor()
  check((await userBubbles(page, 'idle send').count()) === 0, 'a pending message does not follow to the next thread')
  await open(page, scene.alpha)
  await assistantBubbles(page, 'Reply to alpha seed.').waitFor()
  await userBubbles(page, 'alpha seed').evaluate((e) => void ((e as any).kept = true))
  await reply('idle send')
  await post.release()
  await assistantBubbles(page, 'Reply to idle send.').waitFor()
  await expectBubbles(page, 'idle send', 1, 0, 'and shows once, confirmed, after it')
  check(
    await userBubbles(page, 'alpha seed').evaluate((e) => !!(e as any).kept),
    'older bubbles stay mounted through a send'
  )

  // The same text again, past the dedup windows: two messages.
  await sleep(5500)
  await send(page, 'idle send')
  await expectBubbles(page, 'idle send', 2, 0, 'the same text sent again shows twice')

  await page.route(/\/api\/chat\/send$/, (route) => route.fulfill({ status: 500, json: { error: 'down' } }))
  await send(page, 'doomed send')
  await expectBubbles(page, 'doomed send', 0, 0, 'a failed send takes its bubble back')
  check(await until(async () => (await page.getByText('HTTP 500').count()) > 0), 'and shows the error')
  await shoot(page, 'send-failed')
  await page.unroute(/\/api\/chat\/send$/)

  await page.route(/\/api\/uploads$/, (route) => route.fulfill({ status: 500, json: { error: 'down' } }))
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') })
  await sleep(500)
  await send(page, 'doomed upload')
  await expectBubbles(page, 'doomed upload', 0, 0, 'a failed upload takes its bubble back')
  check(await until(async () => (await page.getByText('File upload failed').count()) > 0), 'and shows the upload error')
  await page.unroute(/\/api\/uploads$/)
}

/** Sends while the agent works: queued messages, a duplicate the server drops, a system notice. */
async function busy(page: Page, scene: Scene): Promise<void> {
  await open(page, scene.gamma)
  await assistantBubbles(page, 'Reply to gamma seed.').waitFor()

  await hold('long-job', 20_000)
  await send(page, 'long-job')
  await expectBubbles(page, 'long-job', 1, 0, 'the message that starts a turn shows once')

  await reply('queued behind')
  await send(page, 'queued behind')
  await expectBubbles(page, 'queued behind', 1, 1, 'a message sent while busy shows once, pending')
  check(await until(async () => (await queueHeader(page).count()) === 1), 'the queue box has its header')
  check((await sendNow(page).count()) === 0, 'and stays closed for a waiting message')

  const cron = await api('POST', '/api/crons', {
    threadKey: scene.gamma,
    name: 'Nightly notice',
    schedule: { kind: 'interval', everyMs: 3_600_000 },
    prompt: 'scheduled notice text'
  })
  await api('POST', `/api/crons/${cron.cron.id}/run`)
  check(
    await until(async () => (await queueHeader(page).textContent())?.startsWith('2') === true),
    'the cron waits in the queue'
  )
  check(
    (await userBubbles(page, 'scheduled notice text').count()) === 0,
    "a waiting system notice is not the user's bubble"
  )

  // Past the client's own 2 s guard, inside the server's queue dedup.
  await sleep(2500)
  await send(page, 'queued behind')
  await shoot(page, 'pending-busy')
  await expectBubbles(page, 'queued behind', 1, 1, 'a duplicate the server drops leaves one bubble', 12_000)

  await queueHeader(page).click()
  check((await sendNow(page).count()) > 0, 'cancel and send-now stay reachable from the header')
  await shoot(page, 'queue-open')
  await queueHeader(page).click()

  await assistantBubbles(page, 'Reply to queued behind.').waitFor({ timeout: 60_000 })
  await expectBubbles(page, 'queued behind', 1, 0, 'the queued message shows once after dispatch')
  await shoot(page, 'after-dispatch')
  await api('DELETE', `/api/crons/${cron.cron.id}`)
}

/** The first message of a thread's session, in the presence thread. */
async function firstMessage(page: Page): Promise<void> {
  const id = (await api('GET', '/api/threads/presence')).internal.id
  await open(page, id)
  check(await until(async () => (await paneState(page)) === 'Start a conversation'), 'a new thread starts empty')
  await hold('cold-start', 4000)
  await send(page, 'cold-start')
  check(await until(async () => (await bubbles(page, 'cold-start')).total === 1, 2000), 'one bubble at session start')
  await assistantBubbles(page, 'Done (cold-start)').waitFor({ timeout: 45_000 })
  await expectBubbles(page, 'cold-start', 1, 0, 'a presence thread shows the message once')
}

/** The simple view: no other thread's content, and a message force-sent past the queue stays. */
async function simple(browser: Browser, scene: Scene): Promise<void> {
  const page = await newPage(browser, `?simple=1#thread=${scene.alpha}`)
  await userBubbles(page, 'alpha seed').waitFor()

  const entries = await gate(page, new RegExp(`/api/threads/${scene.beta}/simple-conversation`))
  await open(page, scene.beta)
  check(
    await until(async () => (await paneState(page)) === 'Loading conversation…'),
    'simple view: loading after a switch'
  )
  check((await userBubbles(page, 'alpha seed').count()) === 0, "simple view: no other thread's content")
  await entries.release()
  await userBubbles(page, 'beta seed').waitFor()

  await hold('simple-job', 12_000)
  await send(page, 'simple-job')
  await expectBubbles(page, 'simple-job', 1, 0, 'simple view: a sent message shows once')
  await send(page, 'forced in')
  await expectBubbles(page, 'forced in', 1, 1, 'simple view: a queued message shows once, pending')
  await queueHeader(page).click()
  await sendNow(page).first().click()
  await sleep(2000)
  await expectBubbles(page, 'forced in', 1, 0, 'simple view: a message sent with "Send now" stays on screen')
  await shoot(page, 'simple-send-now')
  await page.context().close()
}

async function mobile(browser: Browser, scene: Scene): Promise<void> {
  const page = await newPage(browser, `#thread=${scene.alpha}`, 390, 844)
  await assistantBubbles(page, 'Reply to alpha seed.').waitFor()
  // Let the first scroll to the end finish: focusing the composer shrinks the pane, and no thumb is that quick.
  await sleep(1000)
  const post = await gate(page, /\/api\/chat\/send$/)
  await input(page).fill('from a phone')
  // Enter makes a new line on a phone; the send button sends.
  await page.locator('[data-send-menu] button').first().click()
  await expectBubbles(page, 'from a phone', 1, 1, 'phone: the sent message shows at once', 3000)
  const bubble = userBubbles(page, 'from a phone')
  const inView = () =>
    bubble.evaluate((el) => {
      let pane = el.parentElement
      while (pane && getComputedStyle(pane).overflowY !== 'auto') pane = pane.parentElement
      if (!pane) return false
      const box = el.getBoundingClientRect()
      const view = pane.getBoundingClientRect()
      return box.top >= view.top - 1 && box.bottom <= view.bottom + 1
    })
  check(await until(inView, 3000), 'phone: the pane scrolls to the sent message')
  await shoot(page, 'mobile-pending')
  await post.release()
  await expectBubbles(page, 'from a phone', 1, 0, 'phone: and once after the server answers')
  await page.context().close()
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const scene: Scene = {
    alpha: await seedThread('Alpha notes', 'alpha seed'),
    beta: await seedThread('Beta notes', 'beta seed'),
    gamma: await seedThread('Gamma notes', 'gamma seed'),
    empty: await createThread('Empty notes')
  }
  const browser = await chromium.launch({ executablePath: process.env.SWT_CHROMIUM || undefined })
  /** One part's failure must not hide the others. */
  const part = async (name: string, body: () => Promise<void>) => {
    console.log(`\n— ${name}`)
    await body().catch((e) => check(false, `${name}: ${String(e).split('\n')[0]}`))
  }
  try {
    const desktop = () => newPage(browser, `#thread=${scene.alpha}`)
    for (const [name, body] of [
      ['switching', switching],
      ['sending', sending],
      ['busy', busy],
      ['first message', firstMessage]
    ] as const) {
      await part(name, async () => {
        const page = await desktop()
        try {
          await body(page, scene)
        } finally {
          await page.context().close()
        }
      })
    }
    await part('simple view', () => simple(browser, scene))
    await part('phone', () => mobile(browser, scene))
  } finally {
    await browser.close()
  }
}

finish(run)
