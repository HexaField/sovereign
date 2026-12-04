// Sovereign browser module — Playwright-Core-backed managed browser sessions.
//
// Each `open()` launches (or reuses) a Chromium-protocol browser context and
// returns a stable `sessionId`. The agent then drives the page via `act()` —
// click, type, navigate, screenshot, snapshot, evaluate, etc. — and tears it
// down with `close()`.
//
// Sessions are kept in-process. Long-running pages survive across many MCP
// tool calls within the same Sovereign thread; a session is closed by
// `close()`, by the idle sweep, or when the process exits. An `open()` that
// fails, is cancelled or exceeds its deadline closes its context and keeps no
// session.

import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import type {
  BrowserAct,
  BrowserActResult,
  BrowserManagerConfig,
  BrowserOpenOptions,
  BrowserOpenResult,
  BrowserService,
  BrowserSessionSummary
} from './types.js'

interface SessionState {
  sessionId: string
  context: BrowserContext
  page: Page
  openedAt: number
  lastActivity: number
  /** Most recent ARIA snapshot mapping `ref` → selector. */
  refMap: Map<string, string>
}

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  // Linux
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  // macOS
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  // Playwright cache (Linux)
  ...(() => {
    try {
      const base = path.join(process.env.HOME ?? '', '.cache', 'ms-playwright')
      return fs.existsSync(base)
        ? fs
            .readdirSync(base)
            .filter((d) => d.startsWith('chromium-'))
            .sort()
            .reverse()
            .map((d) => path.join(base, d, 'chrome-linux64', 'chrome'))
        : []
    } catch {
      return []
    }
  })()
].filter(Boolean) as string[]

/** Thrown when no Chrome/Chromium binary exists, so callers can answer 503. */
export class BrowserUnavailableError extends Error {}

/** Locate a Chrome/Chromium binary. Returns the path or null when absent. */
function findChrome(): string | null {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

const DEFAULT_MAX_SESSIONS = 4
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000
const DEFAULT_OPEN_TIMEOUT_MS = 60_000
const MAX_SWEEP_INTERVAL_MS = 60_000

/** Settle with `work`, or reject with the signal's reason as soon as it aborts. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function createBrowserService(dataDir: string, config: BrowserManagerConfig = {}): BrowserService {
  const maxSessions = config.maxSessions ?? DEFAULT_MAX_SESSIONS
  const idleTimeoutMs = config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const openTimeoutMs = config.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS
  const userDataRoot = config.userDataRoot ?? path.join(dataDir, 'browser', 'profiles')

  // Resolve the executable path lazily — a missing browser degrades the
  // service (open/act throw) but never crashes the server at startup.
  let executablePath: string | null = config.executablePath ?? findChrome()
  if (!executablePath) {
    console.warn(
      `[browser] no Chrome/Chromium binary found. Browser tools will fail until one is installed.\n` +
        `  Searched: ${CHROME_CANDIDATES.join(', ')}\n` +
        `  Set CHROME_PATH to override.`
    )
  }

  const sessions = new Map<string, SessionState>()
  let sharedBrowser: Browser | null = null
  let launching: Promise<Browser> | null = null
  /** Opens in flight. Each one holds a slot under the cap. */
  let pending = 0

  function touch(state: SessionState) {
    state.lastActivity = Date.now()
  }

  async function ensureBrowser(headed: boolean): Promise<Browser> {
    if (sharedBrowser?.isConnected()) return sharedBrowser
    // Re-probe on each launch attempt — the binary may appear after install.
    if (!executablePath) executablePath = findChrome()
    if (!executablePath) {
      throw new Error(
        `browser: no Chrome/Chromium binary found. Install Chromium or set CHROME_PATH.\n` +
          `  Searched: ${CHROME_CANDIDATES.join(', ')}`
      )
    }
    // Concurrent opens share one launch, so no browser process is orphaned.
    launching ??= chromium
      .launch({
        executablePath,
        headless: !headed,
        args: ['--no-first-run', '--no-default-browser-check']
      })
      .then((browser) => {
        sharedBrowser = browser
        browser.on('disconnected', () => {
          if (sharedBrowser === browser) sharedBrowser = null
        })
        return browser
      })
      .finally(() => {
        launching = null
      })
    return launching
  }

  /** Close the shared browser once no session and no open needs it. */
  async function releaseBrowser(): Promise<void> {
    if (sessions.size > 0 || pending > 0 || !sharedBrowser?.isConnected()) return
    const browser = sharedBrowser
    sharedBrowser = null
    try {
      await browser.close()
    } catch {
      /* ignore */
    }
  }

  /** The open sessions, for the cap error. No query or hash: they can hold tokens. */
  function describeSessions(): string {
    return [...sessions.values()]
      .map((s) => {
        const url = s.page.url().split(/[?#]/)[0].slice(0, 120)
        const idle = Math.round((Date.now() - s.lastActivity) / 1000)
        return `\n  ${s.sessionId} ${url} (idle ${idle}s)`
      })
      .join('')
  }

  async function resolveLocator(state: SessionState, ref?: string, selector?: string) {
    if (selector) return state.page.locator(selector).first()
    if (ref) {
      const sel = state.refMap.get(ref)
      if (!sel)
        throw new Error(`browser: ref "${ref}" not found in current snapshot — call act:{kind:'snapshot'} first`)
      return state.page.locator(sel).first()
    }
    throw new Error('browser: action requires `ref` or `selector`')
  }

  /** Build a compact ARIA-ish snapshot of interactive elements and update refMap. */
  async function snapshot(state: SessionState, mode: 'aria' | 'text' = 'aria'): Promise<string> {
    if (mode === 'text') {
      const text = await state.page.evaluate(() => document.body?.innerText?.slice(0, 8000) ?? '')
      return text
    }
    // ARIA snapshot — walk interactive elements, assign refs.
    state.refMap.clear()
    const elements = await state.page.evaluate(() => {
      const out: Array<{ tag: string; role?: string; name?: string; selector: string }> = []
      let i = 0
      const interactive = document.querySelectorAll(
        'a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="combobox"], [role="checkbox"], [role="menuitem"], [tabindex]'
      )
      for (const el of interactive) {
        i++
        el.setAttribute('data-sov-ref', String(i))
        const role = el.getAttribute('role') ?? el.tagName.toLowerCase()
        const name =
          (el as HTMLElement).innerText?.trim().slice(0, 60) ||
          el.getAttribute('aria-label') ||
          el.getAttribute('placeholder') ||
          el.getAttribute('title') ||
          el.getAttribute('value') ||
          ''
        out.push({
          tag: el.tagName.toLowerCase(),
          role,
          name,
          selector: `[data-sov-ref="${i}"]`
        })
        if (i >= 200) break
      }
      return out
    })
    const lines: string[] = []
    for (const e of elements) {
      const ref = `r${state.refMap.size + 1}`
      state.refMap.set(ref, e.selector)
      lines.push(`[${ref}] ${e.role}${e.name ? ` "${e.name}"` : ''}`)
    }
    if (lines.length === 0) return '(no interactive elements found)'
    return lines.join('\n')
  }

  async function open(opts: BrowserOpenOptions): Promise<BrowserOpenResult> {
    if (opts.sessionId) {
      const existing = sessions.get(opts.sessionId)
      if (existing) {
        touch(existing)
        if (opts.url) await existing.page.goto(opts.url)
        const result = await describePage(existing)
        touch(existing)
        return result
      }
    }
    if (sessions.size + pending >= maxSessions) {
      throw new Error(
        `browser: max ${maxSessions} concurrent sessions reached; close one first. ` +
          `A session closes by itself after ${Math.round(idleTimeoutMs / 60_000)} min idle.` +
          describeSessions()
      )
    }
    const deadline = AbortSignal.timeout(openTimeoutMs)
    const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline
    pending++
    try {
      return await untilAborted(openSession(opts, signal), signal)
    } finally {
      pending--
      // A failed open may leave the browser with nothing to do.
      await releaseBrowser()
    }
  }

  async function describePage(state: SessionState): Promise<BrowserOpenResult> {
    return {
      sessionId: state.sessionId,
      url: state.page.url(),
      title: await state.page.title(),
      summary: await snapshot(state)
    }
  }

  /** Make a new session. It is registered only when the result is complete, so
   *  a failed open leaves nothing in the map. */
  async function openSession(opts: BrowserOpenOptions, signal: AbortSignal): Promise<BrowserOpenResult> {
    signal.throwIfAborted()
    fs.mkdirSync(userDataRoot, { recursive: true })
    const browser = await ensureBrowser(opts.headed ?? false)
    signal.throwIfAborted()
    const context = await browser.newContext({
      viewport: opts.viewport ?? { width: 1280, height: 800 }
    })
    const discard = () => context.close().catch(() => {})
    // Closing the context also ends a Playwright call that is stuck on the page.
    signal.addEventListener('abort', discard, { once: true })
    try {
      signal.throwIfAborted()
      const page = await context.newPage()
      await page.goto(opts.url, { waitUntil: 'domcontentloaded' })
      const state: SessionState = {
        sessionId: opts.sessionId ?? randomUUID(),
        context,
        page,
        openedAt: Date.now(),
        lastActivity: Date.now(),
        refMap: new Map()
      }
      const result = await describePage(state)
      signal.throwIfAborted()
      // Two opens can name the same new id; the later one replaces the earlier.
      const replaced = sessions.get(state.sessionId)
      touch(state)
      sessions.set(state.sessionId, state)
      page.on('close', () => {
        if (sessions.get(state.sessionId) === state) sessions.delete(state.sessionId)
      })
      void replaced?.context.close().catch(() => {})
      return result
    } catch (err) {
      await discard()
      throw err
    } finally {
      signal.removeEventListener('abort', discard)
    }
  }

  async function act(sessionId: string, action: BrowserAct): Promise<BrowserActResult> {
    const state = sessions.get(sessionId)
    if (!state) throw new Error(`browser: session ${sessionId} not open (closed, or expired after idle)`)
    // Touched again at the end: a long action does not count as idle time.
    touch(state)

    const result: BrowserActResult = { message: '' }

    switch (action.kind) {
      case 'navigate': {
        await state.page.goto(action.url, { waitUntil: action.waitUntil ?? 'domcontentloaded' })
        result.message = `navigated to ${state.page.url()}`
        break
      }
      case 'click': {
        if (typeof action.x === 'number' && typeof action.y === 'number') {
          await state.page.mouse.click(action.x, action.y, {
            button: action.button ?? 'left',
            clickCount: action.doubleClick ? 2 : 1
          })
          result.message = `clicked (${action.x}, ${action.y})`
        } else {
          const loc = await resolveLocator(state, action.ref, action.selector)
          await (action.doubleClick
            ? loc.dblclick({ button: action.button ?? 'left' })
            : loc.click({ button: action.button ?? 'left' }))
          result.message = `clicked ${action.ref ?? action.selector}`
        }
        break
      }
      case 'type': {
        const loc = await resolveLocator(state, action.ref, action.selector)
        await loc.type(action.text)
        if (action.submit) await loc.press('Enter')
        result.message = `typed ${JSON.stringify(action.text)}${action.submit ? ' + Enter' : ''}`
        break
      }
      case 'fill': {
        const loc = await resolveLocator(state, action.ref, action.selector)
        await loc.fill(action.text)
        result.message = `filled ${JSON.stringify(action.text)}`
        break
      }
      case 'press': {
        if (action.ref || action.selector) {
          const loc = await resolveLocator(state, action.ref, action.selector)
          await loc.press(action.key)
        } else {
          await state.page.keyboard.press(action.key)
        }
        result.message = `pressed ${action.key}`
        break
      }
      case 'hover': {
        const loc = await resolveLocator(state, action.ref, action.selector)
        await loc.hover()
        result.message = `hovered ${action.ref ?? action.selector}`
        break
      }
      case 'scroll': {
        const dx = action.deltaX ?? 0
        const dy = action.deltaY ?? 400
        if (action.ref || action.selector) {
          const loc = await resolveLocator(state, action.ref, action.selector)
          const arg: [number, number] = [dx, dy]
          await loc.evaluate((el: any, [x, y]: [number, number]) => (el as HTMLElement).scrollBy(x, y), arg)
        } else {
          await state.page.mouse.wheel(dx, dy)
        }
        result.message = `scrolled (${dx}, ${dy})`
        break
      }
      case 'wait': {
        if (action.selector) {
          await state.page.waitForSelector(action.selector, { timeout: 30000 })
          result.message = `waited for ${action.selector}`
        } else if (action.loadState) {
          await state.page.waitForLoadState(action.loadState, { timeout: 30000 })
          result.message = `waited for load state ${action.loadState}`
        } else {
          await state.page.waitForTimeout(action.timeMs ?? 1000)
          result.message = `waited ${action.timeMs ?? 1000}ms`
        }
        break
      }
      case 'snapshot': {
        const snap = await snapshot(state, action.mode ?? 'aria')
        result.message = `snapshot (${snap.split('\n').length} lines)`
        result.text = snap
        result.summary = snap
        break
      }
      case 'screenshot': {
        let buf: Buffer
        if (action.selector) {
          buf = await state.page.locator(action.selector).first().screenshot({ type: 'png' })
        } else {
          buf = await state.page.screenshot({ type: 'png', fullPage: action.fullPage ?? false })
        }
        result.message = `screenshot (${buf.byteLength} bytes)`
        result.imageBase64 = buf.toString('base64')
        result.imageMime = 'image/png'
        break
      }
      case 'evaluate': {
        const val = await state.page.evaluate(action.fn)
        const text = typeof val === 'string' ? val : JSON.stringify(val)
        result.message = `evaluated → ${text.slice(0, 80)}`
        result.text = text
        break
      }
      case 'extract': {
        const selector = action.selector
        const text = selector
          ? await state.page.locator(selector).first().textContent()
          : await state.page.evaluate(() => document.body?.innerText?.slice(0, 8000) ?? '')
        result.message = `extracted ${text?.length ?? 0} chars`
        result.text = text ?? ''
        break
      }
      case 'close': {
        await close(sessionId)
        return { message: `closed session ${sessionId}` }
      }
    }

    // Always include current URL/title for context.
    try {
      result.url = state.page.url()
      result.title = await state.page.title()
    } catch {
      /* page may have closed */
    }
    touch(state)
    return result
  }

  async function close(sessionId: string): Promise<void> {
    const state = sessions.get(sessionId)
    if (!state) return
    sessions.delete(sessionId)
    try {
      await state.context.close()
    } catch {
      /* already closed */
    }
    await releaseBrowser()
  }

  const sweep = setInterval(
    () => {
      for (const state of sessions.values()) {
        if (Date.now() - state.lastActivity < idleTimeoutMs) continue
        console.log(`[browser] closing idle session ${state.sessionId}`)
        void close(state.sessionId)
      }
    },
    Math.min(idleTimeoutMs, MAX_SWEEP_INTERVAL_MS)
  )
  sweep.unref()

  function list(): BrowserSessionSummary[] {
    const out: BrowserSessionSummary[] = []
    for (const state of sessions.values()) {
      out.push({
        sessionId: state.sessionId,
        url: state.page.url(),
        title: '', // page.title() is async; UI can poll if needed
        openedAt: state.openedAt,
        lastActivity: state.lastActivity
      })
    }
    return out
  }

  // A fresh headless browser per print: the shared one may run headed (no PDF
  // support there) and must not see content from an export.
  async function printPdf(html: string): Promise<Buffer> {
    if (!executablePath) executablePath = findChrome()
    if (!executablePath) {
      throw new BrowserUnavailableError(
        `browser: no Chrome/Chromium binary found. Install Chromium or set CHROME_PATH.\n` +
          `  Searched: ${CHROME_CANDIDATES.join(', ')}`
      )
    }
    const browser = await chromium.launch({ executablePath, headless: true })
    try {
      const context = await browser.newContext({ javaScriptEnabled: false })
      const page = await context.newPage()
      await page.route('**/*', (route) =>
        route.request().url().startsWith('data:') ? route.continue() : route.abort()
      )
      await page.setContent(html, { waitUntil: 'load' })
      return await page.pdf({
        format: 'A4',
        printBackground: true,
        margin: { top: '18mm', bottom: '18mm', left: '16mm', right: '16mm' }
      })
    } finally {
      await browser.close().catch(() => {})
    }
  }

  async function dispose(): Promise<void> {
    clearInterval(sweep)
    for (const id of sessions.keys()) {
      try {
        await close(id)
      } catch {
        /* ignore */
      }
    }
    if (sharedBrowser?.isConnected()) {
      try {
        await sharedBrowser.close()
      } catch {
        /* ignore */
      }
    }
    sharedBrowser = null
  }

  return { open, act, close, list, printPdf, dispose }
}
