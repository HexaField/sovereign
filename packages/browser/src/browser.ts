// Sovereign browser module — Playwright-Core-backed managed browser sessions.
//
// Each `open()` launches (or reuses) Playwright's Chromium, one process per
// (headed, gpu) pair, with one context per session. It returns a stable
// `sessionId`. The agent then drives the page via `act()` — click, type,
// navigate, screenshot, snapshot, evaluate, input, emulate, metrics, trace, etc. — and tears it
// down with `close()`.
//
// Sessions are kept in-process. Long-running pages survive across many MCP
// tool calls within the same Sovereign thread; a session is closed by
// `close()`, by the idle sweep, or when the process exits. An `open()` that
// fails, is cancelled or exceeds its deadline closes its context and keeps no
// session. A running trace ends with its session, on a page crash and when the
// caller of an `act()` cancels.

import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright-core'
import {
  BrowserUnavailableError,
  chromiumInstalled,
  launchArgs,
  missingBrowserMessage,
  readEnvironment,
  readRenderer,
  type EnvironmentReport
} from './launch.js'
import { checkBudgets, parseBudgets } from './budget.js'
import {
  applyTouch,
  emulate,
  newEmulation,
  networkText,
  overrideScreenshot,
  throttle,
  type Emulation
} from './emulate.js'
import { planSteps, sendInput } from './input.js'
import { PageTrace } from './page-trace.js'
import { readTraceFile, saveTrace } from './trace.js'
import { summarizeTrace, summaryJson } from './trace-summary.js'
import type {
  BrowserAct,
  BrowserActResult,
  BrowserEnvironment,
  BrowserManagerConfig,
  BrowserOpenOptions,
  BrowserOpenResult,
  BrowserService,
  BrowserSessionSummary,
  InputStep,
  MetricsResult,
  PerfBudget,
  TraceSummary
} from './types.js'

interface ActiveTrace {
  page: PageTrace
  /** False until Chromium confirms the start. */
  running: boolean
  stopping: boolean
}

interface SessionState {
  sessionId: string
  context: BrowserContext
  page: Page
  openedAt: number
  lastActivity: number
  /** Most recent ARIA snapshot mapping `ref` → selector. */
  refMap: Map<string, string>
  /** The shared browser this session runs in. */
  browserKey: string
  browser: Browser
  environment: BrowserEnvironment
  commandLine?: string
  deviceScaleFactor: number
  gpu: boolean
  emulation: Emulation
  /** CDP session of the page, made on first use. */
  cdp?: CDPSession
  metricsBase?: Record<string, number>
  trace?: ActiveTrace
  /** Why the last trace was discarded. */
  traceLost?: string
}

interface BrowserSlot {
  browser?: Browser
  launching?: Promise<Browser>
  renderer?: Promise<string>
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

  const tracesDir = path.join(dataDir, 'browser', 'traces')
  const uploadsDir = path.join(dataDir, 'uploads')

  // A missing browser degrades the service (open throws) but never crashes the
  // server at startup. Each launch looks again: it may be installed later.
  if (!chromiumInstalled()) console.warn(`[browser] ${missingBrowserMessage()}`)

  const sessions = new Map<string, SessionState>()
  /** Shared browsers by (headed, gpu). */
  const browsers = new Map<string, BrowserSlot>()
  /** Opens in flight. Each one holds a slot under the cap. */
  let pending = 0

  function touch(state: SessionState) {
    state.lastActivity = Date.now()
  }

  async function ensureBrowser(headed: boolean, gpu: boolean) {
    const key = `${headed ? 'headed' : 'headless'}:${gpu ? 'gpu' : 'software'}`
    let slot = browsers.get(key)
    if (!slot) browsers.set(key, (slot = {}))
    if (slot.browser?.isConnected()) return { key, slot, browser: slot.browser }
    if (!chromiumInstalled()) throw new BrowserUnavailableError(missingBrowserMessage())
    const own = slot
    // Concurrent opens share one launch, so no browser process is orphaned.
    own.launching ??= chromium
      // `channel: 'chromium'` is the full build in new headless, not the headless shell.
      .launch({ channel: 'chromium', headless: !headed, args: launchArgs(gpu) })
      .then((browser) => {
        own.browser = browser
        own.renderer = undefined
        browser.on('disconnected', () => {
          if (own.browser === browser) own.browser = undefined
        })
        return browser
      })
      .finally(() => {
        own.launching = undefined
      })
    return { key, slot: own, browser: await own.launching }
  }

  /** Close each shared browser that no session and no open needs. */
  async function releaseBrowser(): Promise<void> {
    if (pending > 0) return
    const unused: Browser[] = []
    for (const [key, slot] of browsers) {
      if (!slot.browser || [...sessions.values()].some((s) => s.browserKey === key)) continue
      browsers.delete(key)
      unused.push(slot.browser)
    }
    await Promise.all(unused.map((browser) => browser.close().catch(() => {})))
  }

  /** Stop and drop the session's trace, if it has one. Every way out of a session calls this. */
  function releaseTrace(state: SessionState, reason: string): void {
    const trace = state.trace
    if (!trace) return
    state.trace = undefined
    state.traceLost = reason
    trace.page.recorder.discard(reason)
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

  function resolveRef(state: SessionState, ref: string) {
    const selector = state.refMap.get(ref)
    if (!selector)
      throw new Error(`browser: ref "${ref}" not found in current snapshot — call act:{kind:'snapshot'} first`)
    return state.page.locator(selector).first()
  }

  async function resolveLocator(state: SessionState, ref?: string, selector?: string) {
    if (selector) return state.page.locator(selector).first()
    if (ref) return resolveRef(state, ref)
    throw new Error('browser: action requires `ref` or `selector`')
  }

  /** Build a compact ARIA-ish snapshot of interactive elements and update refMap. */
  async function snapshot(
    state: Pick<SessionState, 'page' | 'refMap'>,
    mode: 'aria' | 'text' = 'aria'
  ): Promise<string> {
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
        const differs =
          (opts.gpu !== undefined && opts.gpu !== existing.gpu) ||
          (opts.deviceScaleFactor !== undefined && opts.deviceScaleFactor !== existing.deviceScaleFactor)
        if (differs) {
          result.message =
            'This session was open already, so gpu and deviceScaleFactor did not change. Close it to change them.'
        }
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
      summary: await snapshot(state),
      environment: state.environment
    }
  }

  /** Make a new session. It is registered only when the result is complete, so
   *  a failed open leaves nothing in the map. */
  async function openSession(opts: BrowserOpenOptions, signal: AbortSignal): Promise<BrowserOpenResult> {
    signal.throwIfAborted()
    fs.mkdirSync(userDataRoot, { recursive: true })
    const gpu = opts.gpu ?? false
    const deviceScaleFactor = opts.deviceScaleFactor ?? 1
    const { key, slot, browser } = await ensureBrowser(opts.headed ?? false, gpu)
    signal.throwIfAborted()
    const viewport = opts.viewport ?? { width: 1280, height: 800 }
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor
    })
    const discard = () => context.close().catch(() => {})
    // Closing the context also ends a Playwright call that is stuck on the page.
    signal.addEventListener('abort', discard, { once: true })
    try {
      signal.throwIfAborted()
      const page = await context.newPage()
      await page.goto(opts.url, { waitUntil: 'domcontentloaded' })
      const base = {
        sessionId: opts.sessionId ?? randomUUID(),
        context,
        page,
        openedAt: Date.now(),
        lastActivity: Date.now(),
        refMap: new Map<string, string>(),
        browserKey: key,
        browser,
        gpu,
        deviceScaleFactor,
        emulation: newEmulation({ viewport, deviceScaleFactor })
      }
      const title = await page.title()
      const summary = await snapshot(base)
      const report: EnvironmentReport = await readEnvironment(
        browser,
        await (slot.renderer ??= readRenderer(browser)),
        launchArgs(gpu)
      )
      const state: SessionState = { ...base, environment: report.environment, commandLine: report.commandLine }
      const result: BrowserOpenResult = {
        sessionId: state.sessionId,
        url: page.url(),
        title,
        summary,
        environment: report.environment
      }
      if (gpu && !report.environment.hardware) {
        result.message = `gpu was requested, but the browser renders in software (renderer: ${report.environment.renderer}, gpuCompositing: ${report.environment.gpuCompositing}).`
      }
      signal.throwIfAborted()
      // Two opens can name the same new id; the later one replaces the earlier.
      const replaced = sessions.get(state.sessionId)
      touch(state)
      sessions.set(state.sessionId, state)
      page.on('close', () => {
        releaseTrace(state, 'the page closed')
        if (sessions.get(state.sessionId) === state) sessions.delete(state.sessionId)
      })
      page.on('crash', () => releaseTrace(state, 'the page crashed'))
      if (replaced) {
        releaseTrace(replaced, 'another open replaced the session')
        void replaced.context.close().catch(() => {})
      }
      return result
    } catch (err) {
      await discard()
      throw err
    } finally {
      signal.removeEventListener('abort', discard)
    }
  }

  async function pageCdp(state: SessionState): Promise<CDPSession> {
    state.cdp ??= await state.context.newCDPSession(state.page)
    return state.cdp
  }

  async function readMetrics(state: SessionState): Promise<Record<string, number>> {
    const { metrics } = await (await pageCdp(state)).send('Performance.getMetrics')
    return Object.fromEntries(metrics.map((m) => [m.name, m.value]))
  }

  async function metricsAct(state: SessionState, op: unknown): Promise<BrowserActResult> {
    if (op === 'start') {
      await (await pageCdp(state)).send('Performance.enable')
      state.metricsBase = await readMetrics(state)
      return { message: 'metrics started' }
    }
    if (op !== 'read') throw new Error("browser: metrics `op` must be 'start' or 'read'")
    const base = state.metricsBase
    if (!base) throw new Error("browser: call metrics with op 'start' first")
    const now = await readMetrics(state)
    const delta = (name: string) => (now[name] ?? 0) - (base[name] ?? 0)
    // Chromium reports durations in seconds.
    const deltaMs = (name: string) => Math.round(delta(name) * 10_000) / 10
    const metrics: MetricsResult = {
      recalcStyleCount: delta('RecalcStyleCount'),
      recalcStyleMs: deltaMs('RecalcStyleDuration'),
      layoutCount: delta('LayoutCount'),
      layoutMs: deltaMs('LayoutDuration'),
      taskMs: deltaMs('TaskDuration'),
      scriptMs: deltaMs('ScriptDuration'),
      nodes: now.Nodes ?? 0,
      nodesDelta: delta('Nodes')
    }
    return {
      message:
        delta('NavigationStart') === 0
          ? 'metrics since start'
          : 'metrics since start. The page navigated, so the changes are not reliable. Start again.',
      text: JSON.stringify(metrics)
    }
  }

  async function startTrace(state: SessionState, level: unknown = 'summary'): Promise<BrowserActResult> {
    if (level !== 'summary' && level !== 'causes') {
      throw new Error("browser: trace `level` must be 'summary' or 'causes'")
    }
    if (state.trace) throw new Error('browser: this session is tracing already; stop that trace first')
    // Chromium allows one trace per browser process.
    const holder = [...sessions.values()].find((s) => s.browserKey === state.browserKey && s.trace)
    if (holder) {
      throw new Error(`browser: session ${holder.sessionId} is tracing in this browser; wait, or stop that trace first`)
    }
    const trace: ActiveTrace = { page: new PageTrace(level), running: false, stopping: false }
    state.trace = trace
    state.traceLost = undefined
    try {
      await trace.page.start(state.browser, state.page, await pageCdp(state))
      if (state.trace !== trace) throw new Error(`browser: trace discarded: ${state.traceLost}`)
    } catch (err) {
      if (state.trace === trace) releaseTrace(state, 'the start failed')
      throw err
    }
    trace.running = true
    return { message: `trace started (level ${level})` }
  }

  function runningTrace(state: SessionState): ActiveTrace {
    if (state.trace?.running && !state.trace.stopping) return state.trace
    const why = state.traceLost ? ` The last trace was discarded: ${state.traceLost}.` : ''
    throw new Error(`browser: no running trace; call trace with op 'start' first.${why}`)
  }

  /** The summary as text, with the result of the budgets when the call gave some. */
  function summaryResult(message: string, summary: TraceSummary, budgets?: PerfBudget[]): BrowserActResult {
    if (!budgets) return { message, text: summaryJson(summary) }
    const violations = checkBudgets(summary, budgets)
    return {
      message: `${message}; ${violations.length} budget violation(s)`,
      text: summaryJson({ ...summary, violations })
    }
  }

  async function stopTrace(state: SessionState, budgets?: PerfBudget[]): Promise<BrowserActResult> {
    const trace = runningTrace(state)
    trace.stopping = true
    try {
      const { events, dataLoss } = await trace.page.stop(state.page, await pageCdp(state))
      const viewport = state.page.viewportSize()
      const { deviceScaleFactor, cpuRate, network } = state.emulation
      const conditions = {
        viewport: viewport ? `${viewport.width}x${viewport.height}` : 'none',
        deviceScaleFactor: deviceScaleFactor ?? state.deviceScaleFactor,
        cpuRate,
        ...(network === 'off' ? {} : { network: networkText(network) })
      }
      const tracePath = await saveTrace(
        tracesDir,
        {
          source: 'Sovereign',
          startTime: trace.page.startedAt,
          level: trace.page.level,
          environment: state.environment,
          conditions,
          commandLine: state.commandLine
        },
        events
      )
      const summary = {
        environment: state.environment,
        conditions,
        ...summarizeTrace(events, { tracePath, nodes: trace.page.nodes }),
        ...(dataLoss ? { dataLoss } : {})
      }
      return summaryResult(`trace stopped; saved ${tracePath}`, summary, budgets)
    } finally {
      trace.page.recorder.discard('stopped')
      if (state.trace === trace) state.trace = undefined
    }
  }

  async function markTrace(state: SessionState, name: string): Promise<void> {
    await runningTrace(state).page.mark(state.page, await pageCdp(state), name)
  }

  async function traceAct(
    state: SessionState,
    action: Extract<BrowserAct, { kind: 'trace' }>
  ): Promise<BrowserActResult> {
    switch (action.op) {
      case 'start':
        return startTrace(state, action.level)
      case 'mark': {
        if (typeof action.name !== 'string' || !action.name) throw new Error('browser: trace mark needs `name`')
        await markTrace(state, action.name)
        return { message: `marked ${action.name}` }
      }
      case 'stop':
        // Checked first: a wrong budget must not cost the trace.
        return stopTrace(state, action.budgets === undefined ? undefined : parseBudgets(action.budgets))
      case 'analyze': {
        if (typeof action.path !== 'string') throw new Error('browser: trace analyze needs `path`')
        const budgets = action.budgets === undefined ? undefined : parseBudgets(action.budgets)
        const file = await readTraceFile(action.path, [uploadsDir, tracesDir])
        return summaryResult(`analyzed ${file.path}`, summarizeTrace(file.events, { tracePath: file.path }), budgets)
      }
      default:
        throw new Error("browser: trace `op` must be 'start', 'mark', 'stop' or 'analyze'")
    }
  }

  async function inputAct(state: SessionState, steps: InputStep[], signal?: AbortSignal): Promise<BrowserActResult> {
    const planned = await planSteps(state.page, steps, (target) =>
      'selector' in target
        ? state.page.locator(target.selector).first()
        : resolveRef(state, (target as { ref: string }).ref)
    )
    // Before the first event: a mark without a trace would be lost half way.
    if (planned.some((step) => step.type === 'mark')) runningTrace(state)
    const result = await sendInput(await pageCdp(state), planned, {
      mark: (name) => markTrace(state, name),
      signal
    })
    return { message: `sent ${result.sent} input events`, text: JSON.stringify(result) }
  }

  async function act(
    sessionId: string,
    action: BrowserAct,
    opts: { signal?: AbortSignal } = {}
  ): Promise<BrowserActResult> {
    const state = sessions.get(sessionId)
    if (!state) throw new Error(`browser: session ${sessionId} not open (closed, or expired after idle)`)
    // Touched again at the end: a long action does not count as idle time.
    touch(state)
    const cancel = () => releaseTrace(state, 'the caller cancelled')
    if (opts.signal?.aborted) {
      cancel()
      throw opts.signal.reason
    }
    opts.signal?.addEventListener('abort', cancel, { once: true })
    try {
      return await perform(state, action, opts.signal)
    } finally {
      opts.signal?.removeEventListener('abort', cancel)
    }
  }

  async function perform(state: SessionState, action: BrowserAct, signal?: AbortSignal): Promise<BrowserActResult> {
    const sessionId = state.sessionId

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
        if (state.emulation.deviceScaleFactor !== undefined) {
          buf = await overrideScreenshot(state.page, await pageCdp(state), action)
        } else if (action.selector) {
          buf = await state.page.locator(action.selector).first().screenshot({ type: 'png' })
        } else {
          buf = await state.page.screenshot({ type: 'png', fullPage: action.fullPage ?? false })
        }
        // A capture beyond the viewport ends the touch emulation.
        if (state.emulation.touch) await applyTouch(await pageCdp(state), true)
        result.message = `screenshot (${buf.byteLength} bytes)`
        result.imageBase64 = buf.toString('base64')
        result.imageMime = 'image/png'
        break
      }
      case 'evaluate': {
        const val = await state.page.evaluate(action.fn)
        // JSON has no text for `undefined` or a function.
        const text = typeof val === 'string' ? val : (JSON.stringify(val) ?? String(val))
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
      case 'metrics': {
        Object.assign(result, await metricsAct(state, action.op))
        break
      }
      case 'trace': {
        Object.assign(result, await traceAct(state, action))
        break
      }
      case 'input': {
        Object.assign(result, await inputAct(state, action.steps, signal))
        break
      }
      case 'emulate': {
        result.text = await emulate(state.page, await pageCdp(state), state.emulation, action)
        result.message =
          action.touch !== undefined || action.reset
            ? 'emulation set. Reload the page so that touch support applies fully.'
            : 'emulation set'
        break
      }
      case 'throttle': {
        result.message = `throttle: ${await throttle(await pageCdp(state), state.emulation, action)}`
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
    releaseTrace(state, 'the session closed')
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
    if (!chromiumInstalled()) throw new BrowserUnavailableError(missingBrowserMessage())
    const browser = await chromium.launch({ channel: 'chromium', headless: true })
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
    const left = [...browsers.values()].map((slot) => slot.browser)
    browsers.clear()
    await Promise.all(left.map((browser) => browser?.close().catch(() => {})))
  }

  return { open, act, close, list, printPdf, dispose }
}
