// The `emulate` and `throttle` actions, and the screenshot of a session whose
// pixel ratio was changed.

import type { CDPSession, Page } from 'playwright-core'
import type { EmulateOptions, NetworkConditions } from './types.js'

/** What `emulate` and `throttle` have changed in one session. */
export interface Emulation {
  /** The viewport and pixel ratio of `open`. */
  base: { viewport: { width: number; height: number }; deviceScaleFactor: number }
  deviceScaleFactor?: number
  userAgent?: string
  touch?: boolean
  reducedMotion?: boolean
  colorScheme?: 'light' | 'dark'
  cpuRate: number
  network: NetworkConditions
}

export const newEmulation = (base: Emulation['base']): Emulation => ({ base, cpuRate: 1, network: 'off' })

const positive = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= max

function checkEmulate(o: EmulateOptions): void {
  const bad = (what: string) => {
    throw new Error(`browser: emulate ${what}`)
  }
  if (o.viewport !== undefined && !(positive(o.viewport?.width, 10_000) && positive(o.viewport?.height, 10_000))) {
    bad('`viewport` needs `width` and `height`')
  }
  if (o.deviceScaleFactor !== undefined && !positive(o.deviceScaleFactor, 4)) {
    bad('`deviceScaleFactor` must be above 0 and at most 4')
  }
  if (o.userAgent !== undefined && (typeof o.userAgent !== 'string' || !o.userAgent)) bad('`userAgent` is a text')
  if (o.touch !== undefined && typeof o.touch !== 'boolean') bad('`touch` is true or false')
  if (o.reducedMotion !== undefined && typeof o.reducedMotion !== 'boolean') bad('`reducedMotion` is true or false')
  if (o.colorScheme !== undefined && o.colorScheme !== 'light' && o.colorScheme !== 'dark') {
    bad("`colorScheme` is 'light' or 'dark'")
  }
}

/**
 * Override the pixel ratio, or remove the override. Chromium ignores a repeat of
 * the same values, and Playwright can have replaced them, so clear first.
 */
async function applyMetrics(page: Page, cdp: CDPSession, state: Emulation): Promise<void> {
  const view = page.viewportSize() ?? state.base.viewport
  await cdp.send('Emulation.clearDeviceMetricsOverride')
  // The clear also removes Playwright's own override. Playwright applies it again only for a new size.
  await page.setViewportSize({ width: view.width + 1, height: view.height })
  await page.setViewportSize(view)
  if (state.deviceScaleFactor === undefined) return
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    ...view,
    deviceScaleFactor: state.deviceScaleFactor,
    mobile: false
  })
}

export async function applyTouch(cdp: CDPSession, enabled: boolean): Promise<void> {
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled, ...(enabled ? { maxTouchPoints: 5 } : {}) })
}

/** Apply `options` and return the text of what is in force. */
export async function emulate(page: Page, cdp: CDPSession, state: Emulation, options: EmulateOptions): Promise<string> {
  checkEmulate(options)
  const { viewport, deviceScaleFactor, userAgent, touch, reducedMotion, colorScheme, reset } = options
  if (reset) {
    state.deviceScaleFactor = state.userAgent = state.touch = state.reducedMotion = state.colorScheme = undefined
    await page.setViewportSize(state.base.viewport)
    await applyMetrics(page, cdp, state)
    await cdp.send('Emulation.setUserAgentOverride', { userAgent: '' })
    await applyTouch(cdp, false)
    await page.emulateMedia({ reducedMotion: null, colorScheme: null })
  }
  if (viewport) await page.setViewportSize({ width: viewport.width, height: viewport.height })
  if (deviceScaleFactor !== undefined) state.deviceScaleFactor = deviceScaleFactor
  // A new viewport puts Playwright's pixel ratio back.
  if (deviceScaleFactor !== undefined || (viewport && state.deviceScaleFactor !== undefined)) {
    await applyMetrics(page, cdp, state)
  }
  if (userAgent !== undefined) {
    await cdp.send('Emulation.setUserAgentOverride', { userAgent })
    state.userAgent = userAgent
  }
  if (touch !== undefined) {
    await applyTouch(cdp, touch)
    state.touch = touch
  }
  if (reducedMotion !== undefined) {
    await page.emulateMedia({ reducedMotion: reducedMotion ? 'reduce' : 'no-preference' })
    state.reducedMotion = reducedMotion
  }
  if (colorScheme !== undefined) {
    await page.emulateMedia({ colorScheme })
    state.colorScheme = colorScheme
  }
  return JSON.stringify({
    viewport: page.viewportSize(),
    deviceScaleFactor: state.deviceScaleFactor ?? state.base.deviceScaleFactor,
    userAgent: state.userAgent,
    touch: state.touch,
    reducedMotion: state.reducedMotion,
    colorScheme: state.colorScheme
  })
}

export const networkText = (network: NetworkConditions): string =>
  typeof network === 'string'
    ? network
    : `latency ${network.latencyMs} ms, down ${network.downKbps} kbps, up ${network.upKbps} kbps`

export async function throttle(
  cdp: CDPSession,
  state: Emulation,
  options: { cpuRate?: number; network?: NetworkConditions }
): Promise<string> {
  const { cpuRate, network } = options
  if (cpuRate === undefined && network === undefined) {
    throw new Error('browser: throttle needs `cpuRate` or `network`')
  }
  if (cpuRate !== undefined && !(positive(cpuRate, 50) && cpuRate >= 1)) {
    throw new Error('browser: throttle `cpuRate` must be from 1 (off) to 50')
  }
  const custom = typeof network === 'object' && network !== null ? network : undefined
  if (
    network !== undefined &&
    network !== 'off' &&
    network !== 'offline' &&
    !(
      custom &&
      typeof custom.latencyMs === 'number' &&
      custom.latencyMs >= 0 &&
      positive(custom.downKbps, 1e7) &&
      positive(custom.upKbps, 1e7)
    )
  ) {
    throw new Error("browser: throttle `network` is 'off', 'offline' or {latencyMs, downKbps, upKbps}")
  }
  if (cpuRate !== undefined) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate })
    state.cpuRate = cpuRate
  }
  if (network !== undefined) {
    await cdp.send('Network.enable')
    // Throughput is in bytes per second; -1 is no limit.
    await cdp.send('Network.emulateNetworkConditions', {
      offline: network === 'offline',
      latency: custom?.latencyMs ?? 0,
      downloadThroughput: custom ? (custom.downKbps * 1000) / 8 : -1,
      uploadThroughput: custom ? (custom.upKbps * 1000) / 8 : -1
    })
    state.network = network
  }
  return `cpuRate ${state.cpuRate}, network ${networkText(state.network)}`
}

/**
 * A PNG through CDP. Playwright's own screenshot puts back the pixel ratio of
 * `open`, which would end an override.
 */
export async function overrideScreenshot(
  page: Page,
  cdp: CDPSession,
  options: { selector?: string; fullPage?: boolean }
): Promise<Buffer> {
  let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined
  if (options.selector) {
    const element = page.locator(options.selector).first()
    await element.scrollIntoViewIfNeeded()
    const box = await element.boundingBox()
    if (!box) throw new Error(`browser: ${options.selector} is not visible`)
    const scroll = await page.evaluate(() => ({ x: scrollX, y: scrollY }))
    clip = { x: box.x + scroll.x, y: box.y + scroll.y, width: box.width, height: box.height, scale: 1 }
  } else if (options.fullPage) {
    const { cssContentSize } = await cdp.send('Page.getLayoutMetrics')
    clip = { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 }
  }
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    ...(clip ? { clip, captureBeyondViewport: true } : {})
  })
  return Buffer.from(data, 'base64')
}
