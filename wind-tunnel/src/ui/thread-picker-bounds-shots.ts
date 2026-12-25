// UI lane: the header's thread picker stays inside the viewport and scrolls sideways.
//
// Seeds two threads with long labels and fakes the active-subagents answer in the browser (the isolated
// Sovereign has no running subagents) so a long subagent row shows. Opens the picker at a phone (390x844)
// and a desktop (1280x800) viewport, takes a screenshot of each, and asserts the panel's box lies inside the
// viewport with a margin, that on the phone the list scrolls horizontally down to its last pixel, and that the
// "+ New Thread" footer is still visible.
//
//   ./wind-tunnel/run.sh --ui --ui-script thread-picker-bounds-shots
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
const outDir = path.resolve(arg('out', '.screenshots'))
const prefix = arg('prefix', 'after')
if (base.includes(':5801')) {
  console.error('✗ REFUSED — sovereign-url points at port 5801 (production).')
  process.exit(1)
}

const THREAD_LABEL = 'Release planning for the quarterly platform migration and rollout'
const OTHER_LABEL = 'Weekend hardware inventory'
const SUBAGENT_LABEL = 'Sweep: realistic watch and activity across every membrane'
const MARGIN = 8

const STYLE = `
*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
button[title^="all services"], button[title^="service "] { visibility: hidden !important; }
`

const problems: string[] = []
const check = (ok: boolean, msg: string): void => {
  if (!ok) problems.push(msg)
  console.log(`${ok ? '✓' : '✗'} ${msg}`)
}

async function waitUntilSteady(): Promise<void> {
  let ok = 0
  for (let i = 0; i < 120 && ok < 5; i++) {
    ok = (await fetch(`${base}/health`)
      .then((r) => r.ok)
      .catch(() => false))
      ? ok + 1
      : 0
    await new Promise((r) => setTimeout(r, 1000))
  }
  if (ok < 5) throw new Error('Sovereign did not settle')
}

async function createThread(label: string): Promise<string> {
  const res = await fetch(`${base}/api/threads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label })
  })
  if (!res.ok) throw new Error(`POST /api/threads: HTTP ${res.status}`)
  const body = (await res.json()) as { id?: string; thread?: { id?: string } }
  const id = body.thread?.id ?? body.id
  if (!id) throw new Error('POST /api/threads returned no id')
  return id
}

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  await page.mouse.move(0, 500)
  await page.waitForTimeout(500)
  const file = path.join(outDir, `${prefix}-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  const mainId = await createThread(THREAD_LABEL)
  await createThread(OTHER_LABEL)

  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    for (const [kind, viewport] of [
      ['mobile', { width: 390, height: 844 }],
      ['desktop', { width: 1280, height: 800 }]
    ] as const) {
      const ctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        isMobile: kind === 'mobile',
        hasTouch: kind === 'mobile'
      })
      await ctx.addInitScript((name) => localStorage.setItem('sovereign:deviceName', name), `laptop-${kind}`)
      // tsx's keepNames wraps arrow functions in `__name(...)`, which the page does not define.
      await ctx.addInitScript('window.__name = (f) => f')
      const page = await ctx.newPage()
      await page.route('**/api/threads/active-subagents', (route) =>
        route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            subagents: {
              [mainId]: [
                {
                  sessionKey: `${mainId}:subagent:aaaaaaaa-0000`,
                  label: SUBAGENT_LABEL,
                  status: 'working',
                  task: SUBAGENT_LABEL
                }
              ]
            }
          })
        })
      )
      await page.goto(base + `/#thread=${mainId}`, { waitUntil: 'load' })
      await page.addStyleTag({ content: STYLE })
      await page.locator('button[title^="Switch thread"]').waitFor({ timeout: 20_000 })
      await page.locator('button[title^="Switch thread"]').click()
      await page.getByTestId('thread-picker-list').waitFor({ timeout: 10_000 })
      await page.getByText(SUBAGENT_LABEL).first().waitFor({ timeout: 10_000 })
      await page.waitForTimeout(300)

      const m = await page.evaluate(() => {
        const r = (e: Element | null) => (e ? e.getBoundingClientRect() : null)
        const panel = r(document.querySelector('[data-testid="thread-picker-panel"]'))
        const list = document.querySelector<HTMLElement>('[data-testid="thread-picker-list"]')!
        const footer = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('+ New Thread'))
        const f = r(footer ?? null)
        const before = list.scrollLeft
        list.scrollLeft = list.scrollWidth
        return {
          vw: window.innerWidth,
          vh: window.innerHeight,
          panel,
          footer: f,
          scrollable: list.scrollWidth > list.clientWidth,
          scrolled: list.scrollLeft > before
        }
      })
      check(
        !!m.panel && m.panel.left >= MARGIN - 0.5,
        `${kind}: panel starts inside the left margin (${m.panel?.left})`
      )
      check(
        !!m.panel && m.panel.right <= m.vw - MARGIN + 0.5,
        `${kind}: panel ends inside the right margin (${m.panel?.right} of ${m.vw})`
      )
      check(!!m.footer && m.footer.bottom <= m.vh && m.footer.width > 0, `${kind}: "+ New Thread" footer is visible`)
      if (kind === 'mobile') {
        check(m.scrollable && m.scrolled, `${kind}: the list scrolls sideways`)
        await page.evaluate(() => {
          document.querySelector<HTMLElement>('[data-testid="thread-picker-list"]')!.scrollLeft = 0
        })
      }
      await shoot(page, `${kind}-thread-picker`)
      if (kind === 'mobile') {
        await page.evaluate(() => {
          const l = document.querySelector<HTMLElement>('[data-testid="thread-picker-list"]')!
          l.scrollLeft = l.scrollWidth
        })
        await shoot(page, `${kind}-thread-picker-scrolled`)
      }
      await ctx.close()
    }
  } finally {
    await browser.close()
  }
  if (problems.length) {
    console.error(`\n${problems.length} check(s) failed:\n- ${problems.join('\n- ')}`)
    process.exit(1)
  }
}

run().catch((e) => {
  console.error(e)
  process.exit(1)
})
