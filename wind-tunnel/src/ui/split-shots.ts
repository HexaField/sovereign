// UI lane: the workspace/chat split, in a browser.
//
// Seeds one thread with a short conversation, drives the client the isolated
// Sovereign serves (run.sh --ui builds the image with the client) and takes
// screenshots of each resting state: at 1440x900 by mouse, at 390x844 by touch.
// It asserts what unit tests cannot see, as it needs a real layout: where each
// drag rests and how big the panes are, that a snapped pane leaves no handle,
// the handle and header buttons, the slide, the state after a reload, a
// narrower window, the keyboard shortcut, the chat input with the viewport cut
// short as an on-screen keyboard cuts it, and the phone's bottom against an
// emulated home-indicator inset.
//
//   ./wind-tunnel/run.sh --ui --ui-script split-shots
//
// With --baseline (a build without the change) it shoots the same scenes that
// build can show, and checks nothing.
//
// SAFETY: like the runner, it refuses the production port.

import { chromium, type CDPSession, type Locator, type Page } from 'playwright-core'
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const arg = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
}
const base = arg('sovereign-url', 'http://localhost:5811').replace(/\/$/, '')
const mockLlm = arg('mock-llm-url', 'http://localhost:8900').replace(/\/$/, '')
const outDir = path.resolve(arg('out', '.screenshots'))
const prefix = arg('prefix', 'after')
const baseline = args.includes('--baseline')
if (base.includes(':5801')) {
  console.error('✗ REFUSED — sovereign-url points at port 5801 (production).')
  process.exit(1)
}

const THREAD_LABEL = 'Release planning'
const EXCHANGES = [
  ['What is left before the release?', 'Two items: the migration notes and a last run of the end-to-end suite.'],
  ['Draft the migration notes.', 'Drafted. They cover the renamed setting and how an older value is read.'],
  ['Run the suite.', 'The suite passed. Nothing else blocks the release.']
] as const

// No transition override: the script reads the panes' transitions. Shots wait for them to finish.
// The status dot flaps with the container's agent backend, so every shot hides it.
const STYLE = `
*, *::before, *::after { animation: none !important; caret-color: transparent !important; }
* { font-family: "DejaVu Sans", sans-serif !important; }
button[title^="all services"], button[title^="service "] { visibility: hidden !important; }
`

const problems: string[] = []
const check = (ok: boolean, msg: string): void => {
  if (!ok) problems.push(msg)
  console.log(`${ok ? '✓' : '✗'} ${msg}`)
}
const checkNear = (actual: number, expected: number, msg: string): void =>
  check(Math.abs(actual - expected) <= 3, `${msg} (${Math.round(actual)}, expected ${Math.round(expected)})`)

/** The server can restart once while it comes up: wait for a steady stretch of healthy answers. */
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

async function post(url: string, body: unknown): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!res.ok) throw new Error(`POST ${url}: HTTP ${res.status}`)
  return res.json().catch(() => ({}))
}

/** One thread with a short conversation, each reply scripted on the mock model. */
async function seed(): Promise<void> {
  const { thread } = await post(`${base}/api/threads`, { label: THREAD_LABEL })
  for (const [i, [message, response]] of EXCHANGES.entries()) {
    await post(`${mockLlm}/mock/script`, { pattern: message, response })
    await post(`${base}/api/chat/send`, { threadId: thread.id, message })
    let answered = false
    for (let tries = 0; tries < 60 && !answered; tries++) {
      await new Promise((r) => setTimeout(r, 1000))
      const history = await fetch(`${base}/api/threads/${thread.id}/history`).then((r) => r.json())
      answered = history.turns.filter((t: { role: string }) => t.role === 'assistant').length > i
    }
    if (!answered) throw new Error(`no reply to "${message}"`)
  }
}

/** The conversation is on the page, if not in view. */
const lastReply = (page: Page): Promise<void> =>
  page.getByText(EXCHANGES.at(-1)![1]).first().waitFor({ state: 'attached', timeout: 20_000 })

async function openApp(page: Page): Promise<void> {
  await page.goto(base + '/', { waitUntil: 'load' })
  await page.getByText(THREAD_LABEL, { exact: true }).first().waitFor({ timeout: 20_000 })
  // The old phone layout mounts the chat only once it is shown.
  if (!baseline || page.viewportSize()!.width > 768) await lastReply(page)
  await page.addStyleTag({ content: STYLE })
  await settle(page)
}

/** Past the snap transition. */
const settle = (page: Page): Promise<void> => page.waitForTimeout(500)

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready)
  const file = path.join(outDir, `${prefix}-${name}.png`)
  await page.screenshot({ path: file })
  console.log(`  📸 ${file}`)
}

// ── What the split shows ────────────────────────────────────────────────

const pane = (page: Page, name: 'workspace' | 'chat' | 'handle'): Locator => page.getByTestId(`split-${name}`)
const box = async (target: Locator) => {
  const b = await target.boundingBox()
  if (!b) throw new Error(`no box for ${target}`)
  return b
}
const centre = async (target: Locator) => {
  const b = await box(target)
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
}
const splitState = (page: Page): Promise<string | null> => page.getByTestId('chat-split').getAttribute('data-split')
const chatInput = (page: Page): Locator => pane(page, 'chat').locator('textarea').first()
const transition = (page: Page): Promise<string> =>
  pane(page, 'chat').evaluate((el) => getComputedStyle(el).transitionDuration)
/** The header's workspace toggle, by its label. */
const headerButton = (page: Page, label: string): Locator => page.locator(`button[title="${label}"]`)

/** The state, which panes and handle show, and that the header button says what it will do. */
async function expectState(page: Page, state: 'chat' | 'split' | 'ide', when: string): Promise<void> {
  await settle(page)
  check((await splitState(page)) === state, `${when}: the split is "${state}"`)
  const workspace = await pane(page, 'workspace').isVisible()
  const chat = await pane(page, 'chat').isVisible()
  check(
    workspace === (state !== 'chat') && chat === (state !== 'ide'),
    `${when}: workspace ${workspace ? 'shows' : 'hidden'}, chat ${chat ? 'shows' : 'hidden'}`
  )
  const handle = await pane(page, 'handle').evaluate((el) => getComputedStyle(el).visibility)
  check(handle === (state === 'split' ? 'visible' : 'hidden'), `${when}: the handle is ${handle}`)
  if (state !== 'split') {
    const all = await box(page.getByTestId('chat-split'))
    const open = await box(pane(page, state === 'chat' ? 'chat' : 'workspace'))
    check(
      (['x', 'y', 'width', 'height'] as const).every((side) => Math.abs(open[side] - all[side]) < 0.5),
      `${when}: the open pane fills the split (${Math.round(open.width)}x${Math.round(open.height)} of ${Math.round(all.width)}x${Math.round(all.height)})`
    )
  }
  const label = { split: 'Hide workspace', chat: 'Show workspace', ide: 'Show chat' }[state]
  check(await headerButton(page, label).isVisible(), `${when}: the header button says "${label}"`)
}

/**
 * Presses a button that closes a pane and measures halfway through the slide: the transitions are held there,
 * then let run. The pane and the handle are on their way, and the pane's content has not resized.
 */
async function slideShut(
  button: Locator,
  closing: 'workspace' | 'chat',
  side: 'width' | 'height',
  when: string
): Promise<void> {
  const pane = `[data-testid="split-${closing}"]`
  const selectors = [pane, `${pane} > div`, '[data-testid="split-handle"]']
  // No named function inside: tsx wraps those in a helper that the page does not have.
  const [before, halfway] = await button.evaluate(
    (el: HTMLElement, { selectors, side }) => {
      const before = selectors.map((s) => document.querySelector(s)!.getBoundingClientRect()[side])
      el.click()
      const slides = document.getAnimations().filter((a) => a instanceof CSSTransition)
      for (const slide of slides) {
        slide.pause()
        slide.currentTime = 100
      }
      const halfway = selectors.map((s) => document.querySelector(s)!.getBoundingClientRect()[side])
      for (const slide of slides) slide.play()
      return [before, halfway] as const
    },
    { selectors, side }
  )
  const [paneWas, contentWas, handleWas] = before as [number, number, number]
  const [paneNow, contentNow, handleNow] = halfway as [number, number, number]
  check(
    paneNow > 0 && paneNow < paneWas && handleNow > 0 && handleNow < handleWas,
    `${when}, mid-slide: the ${closing} (${Math.round(paneNow)} of ${Math.round(paneWas)}) and the handle (${handleNow.toFixed(1)} of ${handleWas}) are on their way`
  )
  checkNear(contentNow, contentWas, `${when}, mid-slide: the ${closing}'s content holds its size`)
}

// ── Desktop ─────────────────────────────────────────────────────────────

/** Drag from the handle to the pointer position `x`, leaving the button down when `hold`. */
async function mouseDrag(page: Page, from: { x: number; y: number }, x: number, hold = false): Promise<void> {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(x, from.y, { steps: 12 })
  if (!hold) await page.mouse.up()
}
const dragDivider = async (page: Page, x: number, hold = false): Promise<void> =>
  mouseDrag(page, await centre(pane(page, 'handle')), x, hold)
const chatWidth = async (page: Page): Promise<number> => (await box(pane(page, 'chat'))).width
/** Drag the divider to the right edge and wait for the pane to snap shut. */
async function closeChat(page: Page): Promise<void> {
  await dragDivider(page, 1439)
  await settle(page)
}

/** The height of an iPhone's home indicator area in portrait. */
const HOME_INDICATOR_PX = 34

async function desktop(page: Page): Promise<void> {
  await expectState(page, 'split', 'desktop, first visit')
  checkNear(await chatWidth(page), 360, 'desktop: the chat starts 360 px wide')
  await shoot(page, 'desktop-split')

  // Past the old 600 px cap, and held there.
  await dragDivider(page, 600, true)
  checkNear(await chatWidth(page), 838, 'desktop, mid-drag: the chat follows the pointer')
  check((await transition(page)) === '0s', 'desktop, mid-drag: no transition')
  await shoot(page, 'desktop-mid-drag')
  await page.mouse.up()
  await expectState(page, 'split', 'desktop, released at x=600')
  check((await transition(page)).startsWith('0.2s'), 'desktop, at rest: the snap transition is on')

  // Within the left zone (a fifth of the room, here 287 px) the workspace closes.
  await dragDivider(page, 200)
  await expectState(page, 'chat', 'desktop, dragged to x=200')
  // The pointer off the panes, so the shot shows them at rest.
  await page.mouse.move(700, 700)
  await shoot(page, 'desktop-ide-closed')

  await openApp(page)
  await expectState(page, 'chat', 'desktop, after a reload')
  // No divider is left at the edge to drag the workspace back with.
  await mouseDrag(page, { x: 2, y: 450 }, 600)
  await expectState(page, 'chat', 'desktop, workspace closed, a drag from the left edge')
  await headerButton(page, 'Show workspace').click()
  await expectState(page, 'split', 'desktop, header "Show workspace"')
  checkNear(await chatWidth(page), 838, 'desktop: it opens at the last split width')
  await headerButton(page, 'Hide workspace').click()
  await expectState(page, 'chat', 'desktop, header "Hide workspace"')
  await headerButton(page, 'Show workspace').click()
  await expectState(page, 'split', 'desktop, header "Show workspace" again')

  // The right edge: the chat closes, past the edge too.
  await chatInput(page).fill('A draft that stays')
  await dragDivider(page, 1439)
  await expectState(page, 'ide', 'desktop, dragged to the right edge')
  await page.mouse.move(700, 700)
  await shoot(page, 'desktop-chat-closed')

  await openApp(page)
  await expectState(page, 'ide', 'desktop, chat closed, after a reload')
  await mouseDrag(page, { x: 1437, y: 450 }, 1000)
  await expectState(page, 'ide', 'desktop, chat closed, a drag from the right edge')
  await headerButton(page, 'Show chat').click()
  await expectState(page, 'split', 'desktop, header "Show chat"')
  checkNear(await chatWidth(page), 838, 'desktop: the chat returns at the last split width')

  await chatInput(page).fill('A draft that stays')
  await closeChat(page)
  // The header button is a button: the keyboard reaches it.
  await headerButton(page, 'Show chat').focus()
  await page.keyboard.press('Enter')
  await expectState(page, 'split', 'desktop, Enter on the header button')
  check((await chatInput(page).inputValue()) === 'A draft that stays', 'desktop: the draft survives closing the chat')
  await chatInput(page).fill('')

  await closeChat(page)
  await page.keyboard.press('Control+Shift+E')
  await expectState(page, 'split', 'desktop, Control+Shift+E with the chat closed')

  await slideShut(headerButton(page, 'Hide workspace'), 'workspace', 'width', 'desktop, "Hide workspace"')
  await expectState(page, 'chat', 'desktop, after that slide')
  await headerButton(page, 'Show workspace').click()
  await expectState(page, 'split', 'desktop, back from that slide')

  for (const key of ['Meta+Shift+E', 'Control+Shift+E']) {
    await page.keyboard.press(key)
    await expectState(page, 'chat', `desktop, ${key}`)
    await page.keyboard.press(key)
    await expectState(page, 'split', `desktop, ${key} again`)
  }

  // A narrower window: the workspace keeps its zone (240 px here), and the wide width comes back with the room.
  await dragDivider(page, 500)
  await settle(page)
  await page.setViewportSize({ width: 900, height: 900 })
  await settle(page)
  checkNear(await chatWidth(page), 656, 'desktop at 900 px: the chat leaves the workspace 240 px')
  await openApp(page)
  checkNear(await chatWidth(page), 656, 'desktop at 900 px, after a reload: the same')
  await page.setViewportSize({ width: 1440, height: 900 })
  await settle(page)
  checkNear(await chatWidth(page), 938, 'desktop, wide again: the chat has its width back')
}

/** The old build: a divider clamped to 280–600 px, a "Maximize chat" button and a drag that collapses the chat. */
async function desktopBaseline(page: Page): Promise<void> {
  await shoot(page, 'desktop-split')
  const divider = { x: 1440 - 360 - 2, y: 450 }
  await mouseDrag(page, divider, 600, true)
  await shoot(page, 'desktop-mid-drag')
  await page.mouse.up()
  await headerButton(page, 'Maximize chat').click()
  await settle(page)
  await shoot(page, 'desktop-ide-closed')
  await headerButton(page, 'Minimize chat').click()
  await settle(page)
  await mouseDrag(page, { x: 1440 - 600 - 2, y: 450 }, 1439)
  await settle(page)
  await shoot(page, 'desktop-chat-closed')
}

// ── Phone ───────────────────────────────────────────────────────────────

/**
 * A finger dragging from `from` to the height `y`, resting there before it lifts. It moves at a finger's pace:
 * moves sent back to back read as a flick, and the browser then swallows the next tap, on any page.
 */
async function touchDrag(cdp: CDPSession, from: { x: number; y: number }, y: number, hold = false): Promise<void> {
  const steps = 12
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] })
  for (let i = 1; i <= steps; i++) {
    await pause(20)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: from.x, y: from.y + ((y - from.y) * i) / steps }]
    })
  }
  await pause(200)
  if (!hold) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

const paneHeight = async (page: Page, name: 'workspace' | 'chat'): Promise<number> =>
  (await box(pane(page, name))).height

/** The chat input lies wholly inside the viewport. */
async function inputOnScreen(page: Page, when: string): Promise<void> {
  const input = await box(chatInput(page))
  const height = page.viewportSize()!.height
  check(
    input.y >= 0 && input.y + input.height <= height,
    `${when}: the chat input is on screen (${Math.round(input.y)}–${Math.round(input.y + input.height)} of ${height})`
  )
}

async function phone(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  const handle = pane(page, 'handle')
  const drag = async (y: number, hold = false) => touchDrag(cdp, await centre(handle), y, hold)
  const step = (name: string) => handle.getByRole('button', { name })

  await expectState(page, 'split', 'phone, first visit')
  const full = (await box(page.getByTestId('chat-split'))).height
  const top = (await box(page.getByTestId('chat-split'))).y
  const room = full - (await box(handle)).height
  checkNear(await paneHeight(page, 'chat'), room / 2, 'phone: the two panes start equal')
  check((await box(pane(page, 'workspace'))).y < (await box(pane(page, 'chat'))).y, 'phone: workspace above chat')
  await inputOnScreen(page, 'phone, both')
  await shoot(page, 'mobile-both')

  await drag(830)
  await expectState(page, 'ide', 'phone, handle dragged to the bottom')
  await shoot(page, 'mobile-ide-full')

  await headerButton(page, 'Show chat').tap()
  await expectState(page, 'split', 'phone, header "Show chat"')
  checkNear(await paneHeight(page, 'chat'), room / 2, 'phone: the chat returns at its last height')

  await drag(top + 20)
  await expectState(page, 'chat', 'phone, handle dragged to the top')
  await inputOnScreen(page, 'phone, chat full')
  await shoot(page, 'mobile-chat-full')

  await openApp(page)
  await expectState(page, 'chat', 'phone, after a reload')
  // No handle is left at the top to drag the workspace back with.
  await touchDrag(cdp, { x: 195, y: top + 10 }, 300)
  await expectState(page, 'chat', 'phone, workspace closed, a drag from the top')
  await headerButton(page, 'Show workspace').tap()
  await expectState(page, 'split', 'phone, header "Show workspace"')

  // Any height between the zones.
  await drag(300, true)
  check((await transition(page)) === '0s', 'phone, mid-drag: no transition')
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expectState(page, 'split', 'phone, handle dragged to y=300')
  checkNear((await centre(handle)).y, 300, 'phone: the handle stays where it was left')
  const chosen = await paneHeight(page, 'chat')
  await openApp(page)
  checkNear(await paneHeight(page, 'chat'), chosen, 'phone, after a reload: the same height')

  await headerButton(page, 'Hide workspace').tap()
  await expectState(page, 'chat', 'phone, header "Hide workspace"')
  await headerButton(page, 'Show workspace').tap()
  await expectState(page, 'split', 'phone, header "Show workspace" again')
  await slideShut(step('Hide chat'), 'chat', 'height', 'phone, "Hide chat"')
  await expectState(page, 'ide', 'phone, "Hide chat"')
  await headerButton(page, 'Show chat').tap()
  await expectState(page, 'split', 'phone, header "Show chat" again')
  await step('Hide workspace').tap()
  await expectState(page, 'chat', 'phone, handle "Hide workspace"')
  await headerButton(page, 'Show workspace').tap()
  await expectState(page, 'split', 'phone, after the handle buttons')
  checkNear(await paneHeight(page, 'chat'), chosen, 'phone: the buttons keep the chosen height')

  // A drag that starts on one of the handle's buttons is a drag, not a tap.
  await touchDrag(cdp, await centre(step('Hide chat')), 600)
  await expectState(page, 'split', 'phone, dragged by a handle button')
  checkNear((await centre(handle)).y, 600, 'phone: the handle follows that drag')

  // The on-screen keyboard shortens the viewport.
  await chatInput(page).tap()
  await page.setViewportSize({ width: 390, height: 480 })
  await settle(page)
  await inputOnScreen(page, 'phone, both, keyboard open')
  await step('Hide workspace').tap()
  await settle(page)
  await inputOnScreen(page, 'phone, chat full, keyboard open')
  await page.setViewportSize({ width: 390, height: 844 })

  // A home indicator: with the chat full, then with the workspace full, nothing reaches into it.
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: HOME_INDICATOR_PX } })
  const clear = 844 - HOME_INDICATOR_PX
  const bottomOf = async (target: Locator) => {
    const b = await box(target)
    return b.y + b.height
  }
  await expectState(page, 'chat', 'phone with a home indicator')
  const inputEnd = await bottomOf(chatInput(page))
  check(inputEnd <= clear, `phone, chat full: the input clears the home indicator (${Math.round(inputEnd)} ≤ ${clear})`)
  await headerButton(page, 'Show workspace').tap()
  await settle(page)
  await step('Hide chat').tap()
  await expectState(page, 'ide', 'phone with a home indicator, chat closed')
  checkNear(
    await bottomOf(pane(page, 'workspace').locator('> div')),
    clear,
    'phone, chat closed: the workspace ends above the home indicator'
  )
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: {} })
}

/** The old build: the workspace or the chat, switched by the header button. */
async function phoneBaseline(page: Page): Promise<void> {
  await shoot(page, 'mobile-ide-full')
  await headerButton(page, 'Maximize chat').tap()
  await lastReply(page)
  await settle(page)
  await shoot(page, 'mobile-chat-full')
}

async function run(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true })
  await waitUntilSteady()
  await seed()

  const browser = await chromium.launch({
    executablePath: process.env.SWT_CHROMIUM || undefined,
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu']
  })
  try {
    for (const [kind, viewport] of [
      ['desktop', { width: 1440, height: 900 }],
      ['mobile', { width: 390, height: 844 }]
    ] as const) {
      const ctx = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        isMobile: kind === 'mobile',
        hasTouch: kind === 'mobile'
      })
      await ctx.addInitScript((name) => localStorage.setItem('sovereign:deviceName', name), `laptop-${kind}`)
      const page = await ctx.newPage()
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      await openApp(page)

      if (kind === 'desktop') await (baseline ? desktopBaseline(page) : desktop(page))
      else await (baseline ? phoneBaseline(page) : phone(page))

      check(errors.length === 0, `${kind}: no page errors ${errors.join(' | ')}`)
      await ctx.close()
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
