// UI lane: the workspace header while a thread loads slowly, on a phone.
//
// A thread is open and its conversation is slow: the history request, the thread's git context (a git run per
// repo) and the header's JS chunk each answer after a delay. While the body still reads "Loading conversation…",
// the header must show the org name and the open thread's name, and the thread picker must open and list threads.
//
//   ./wind-tunnel/run.sh --ui --ui-script header-while-loading
//
// Unlike the other scripts it checks in --baseline too: the "before" run is meant to fail (header empty).
// Takes `<prefix>-header-loading-{loading,picker,loaded}.png` into wind-tunnel/.screenshots/.
//
// SAFETY: like the runner, it refuses the production port (lib.ts).

import { chromium } from 'playwright-core'
import path from 'node:path'
import { api, base, check, finish, outDir, prefix, sleep, waitUntilSteady } from './lib.js'

const DELAY_MS = 9_000
const THREAD_LABEL = 'Quarterly planning'
const OTHER_LABEL = 'Another thread'

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
button[title^="all services"], button[title^="service "] { visibility: hidden !important; }
`

async function run(): Promise<void> {
  console.log(`Checking: ${base}`)
  await waitUntilSteady()
  const threadId = (await api('POST', '/api/threads', { label: THREAD_LABEL })).thread.id
  await api('POST', '/api/threads', { label: OTHER_LABEL })

  const browser = await chromium.launch({ executablePath: process.env.SWT_CHROMIUM || undefined })
  try {
    const context = await browser.newContext({
      viewport: { width: 412, height: 915 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true
    })
    const page = await context.newPage()
    await page.addInitScript(() => localStorage.setItem('sovereign:deviceName', 'phone'))
    const slow = (pattern: RegExp) =>
      page.route(pattern, async (route) => {
        await sleep(DELAY_MS)
        await route.continue().catch(() => {})
      })
    // The conversation, the thread's git context and the header's own JS chunk, all slow.
    await slow(new RegExp(`/api/threads/${threadId}/history`))
    await slow(new RegExp(`/api/threads/${threadId}/git-context`))
    await slow(/\/assets\/WorkspaceHeaderContent-[^/]*\.js/)

    await page.goto(`${base}/#thread=${threadId}`, { waitUntil: 'commit' })
    const loading = page.getByText('Loading conversation', { exact: false }).first()
    await loading.waitFor({ timeout: 20_000 })
    await page.addStyleTag({ content: STYLE })
    await sleep(1500)
    const shot = async (name: string) => {
      const target = path.join(outDir, `${prefix}-header-loading-${name}.png`)
      await page.screenshot({ path: target })
      console.log(`  📸 ${target}`)
    }
    await shot('loading')

    const header = page.locator('.safe-top').first()
    const text = ((await header.textContent()) ?? '').replace(/\s+/g, ' ').trim()
    console.log(`  header text: "${text}"`)
    check(await loading.isVisible(), 'the body still shows "Loading conversation…"')
    check(text.includes('Global'), 'the header shows the org name while the conversation loads')
    check(text.includes(THREAD_LABEL), 'the header shows the open thread name while the conversation loads')

    const picker = header.getByTitle('Switch thread', { exact: false })
    const pickerThere = await picker.waitFor({ timeout: 2_000 }).then(
      () => true,
      () => false
    )
    check(pickerThere, 'the thread picker button is in the header while the conversation loads')
    if (pickerThere) {
      await picker.click()
      const other = page.getByText(OTHER_LABEL, { exact: true }).first()
      const listed = await other.waitFor({ timeout: 3_000 }).then(
        () => true,
        () => false
      )
      await shot('picker')
      check(listed, 'the picker opens and lists the other thread, still while loading')
      check(await loading.isVisible(), 'the conversation is still loading when the picker is open')
    }

    // Once the delays pass, the conversation loads and the header still shows the thread.
    await page.reload({ waitUntil: 'commit' }).catch(() => {})
    await sleep(DELAY_MS + 3_000)
    await shot('loaded')
    const after = ((await page.locator('.safe-top').first().textContent()) ?? '').replace(/\s+/g, ' ')
    check(after.includes(THREAD_LABEL), 'after the load the header shows the thread name')
  } finally {
    await browser.close()
  }
}

finish(run)
