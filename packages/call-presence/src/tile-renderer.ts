/**
 * The HTML tile: a headless Chromium shows `tile/tile.html` at exactly 640x360, and the participant turns
 * what it paints into the video track.
 *
 * - Frames: CDP `Page.startScreencast` (JPEG) gives the newest paint. The last JPEG is held; on a fixed
 *   15 fps clock (`frame-clock.ts`) it is decoded, converted to I420 (BT.601, `scene.ts`) and pushed, so a
 *   still page still sends frames. The JPEG is decoded only when a new paint arrived.
 * - Signals: loudness, state and captions go in through `window.tile.signals` (CDP Runtime.evaluate),
 *   coalesced to at most 30 calls a second.
 * - Edits: `morphBody` / `morphElement` call Idiomorph inside the page. The page is never reloaded.
 * - Safety: the page is served from a virtual origin by `page.route` with a CSP header; every other request
 *   is aborted.
 */

import { Image, createCanvas } from '@napi-rs/canvas'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { startFrameClock, type FrameClock } from './frame-clock.ts'
import { FRAME_HEIGHT, FRAME_WIDTH } from './frame-id.ts'
import { rgbaToI420 } from './scene.ts'

const ORIGIN = 'http://tile.local'
const CSP = "default-src 'self' 'unsafe-inline' data:"
const FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'tile.html', type: 'text/html; charset=utf-8' },
  '/tile.html': { file: 'tile.html', type: 'text/html; charset=utf-8' },
  '/tile.js': { file: 'tile.js', type: 'text/javascript; charset=utf-8' },
  '/idiomorph.js': { file: 'idiomorph.js', type: 'text/javascript; charset=utf-8' }
}
const MAX_SIGNAL_HZ = 30

/** `CHROME_PATH`, else the newest Playwright headless shell or Chromium under ~/.cache/ms-playwright, else the system Chrome. */
export function findChrome(): string {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  const root = `${process.env.PLAYWRIGHT_BROWSERS_PATH ?? `${homedir()}/.cache/ms-playwright`}`
  const newest = (prefix: string, rel: string): string | undefined => {
    if (!existsSync(root)) return undefined
    const dirs = readdirSync(root)
      .filter((d) => d.startsWith(`${prefix}-`))
      .sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop()))
    return dirs.map((d) => `${root}/${d}/${rel}`).find(existsSync)
  }
  const found =
    newest('chromium_headless_shell', 'chrome-headless-shell-linux64/chrome-headless-shell') ??
    newest('chromium', 'chrome-linux64/chrome') ??
    ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync)
  if (!found) throw new Error('no Chromium found; set CHROME_PATH')
  return found
}

export interface Signals {
  loud: number
  state: 'listening' | 'thinking' | 'speaking'
  captions: string[]
}

export class HtmlTile {
  private jpeg: Buffer | null = null
  private dirty = false
  private pending: Partial<Signals> | null = null
  private flushing = false
  private lastFlush = -Infinity
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private clock: FrameClock | null = null
  private canvas = createCanvas(FRAME_WIDTH, FRAME_HEIGHT)
  /** Paints delivered by the screencast, and when (ms, monotonic), newest 20000. */
  screencastFrames = 0
  paintTimes: number[] = []
  /** `window.tile.signals` calls made. */
  signalCalls = 0
  /** Blocked non-local requests, for the report. */
  blocked: string[] = []

  readonly browser: Browser
  readonly context: BrowserContext
  readonly page: Page

  private constructor(browser: Browser, context: BrowserContext, page: Page) {
    this.browser = browser
    this.context = context
    this.page = page
  }

  static async launch(
    opts: {
      executablePath?: string
      /** Screencast delivers every Nth paint (default 1, or `TILE_SCREENCAST_EVERY`). */ screencastEvery?: number
    } = {}
  ): Promise<HtmlTile> {
    const executablePath = opts.executablePath ?? findChrome()
    const browser = await chromium.launch({
      executablePath,
      headless: true,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false, // the participant's own shutdown closes the browser
      args: [
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-extensions',
        '--disable-background-networking',
        '--force-device-scale-factor=1',
        '--hide-scrollbars',
        '--mute-audio'
      ]
    })
    const context = await browser.newContext({
      viewport: { width: FRAME_WIDTH, height: FRAME_HEIGHT },
      deviceScaleFactor: 1,
      serviceWorkers: 'block'
    })
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    const tile = new HtmlTile(browser, context, page)
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url())
      const served = url.origin === ORIGIN ? FILES[url.pathname] : undefined
      if (!served) {
        if (url.protocol !== 'data:') tile.blocked.push(route.request().url())
        return route.abort('blockedbyclient')
      }
      const body = readFileSync(new URL(`./tile/${served.file}`, import.meta.url))
      return route.fulfill({
        status: 200,
        body,
        headers: { 'content-type': served.type, 'content-security-policy': CSP, 'cache-control': 'no-store' }
      })
    })
    cdp.on('Page.screencastFrame', (e: { data: string; sessionId: number }) => {
      tile.jpeg = Buffer.from(e.data, 'base64')
      tile.dirty = true
      tile.screencastFrames++
      tile.paintTimes.push(performance.now())
      if (tile.paintTimes.length > 20_000) tile.paintTimes.shift()
      void cdp.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {})
    })
    await page.goto(`${ORIGIN}/`)
    await page.waitForFunction(() => Boolean((window as any).tile?.defaultBody()))
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 80,
      maxWidth: FRAME_WIDTH,
      maxHeight: FRAME_HEIGHT,
      everyNthFrame: opts.screencastEvery ?? Number(process.env.TILE_SCREENCAST_EVERY ?? 1)
    })
    // The first paint: nothing is sent before there is a frame to send.
    for (let i = 0; i < 100 && !tile.jpeg; i++) await new Promise((r) => setTimeout(r, 50))
    if (!tile.jpeg) throw new Error('the tile page produced no screencast frame')
    return tile
  }

  // ---- signals ---------------------------------------------------------------

  /** Set live signals; at most `MAX_SIGNAL_HZ` evaluations a second, the newest values win. */
  setSignals(s: Partial<Signals>): void {
    this.pending = { ...this.pending, ...s }
    this.schedule()
  }

  private schedule(): void {
    if (this.flushTimer || this.flushing || !this.pending) return
    const wait = Math.max(0, this.lastFlush + 1000 / MAX_SIGNAL_HZ - performance.now())
    this.flushTimer = setTimeout(() => void this.flush(), wait)
  }

  private async flush(): Promise<void> {
    this.flushTimer = null
    const s = this.pending
    if (!s) return
    this.pending = null
    this.flushing = true
    this.lastFlush = performance.now()
    this.signalCalls++
    try {
      await this.page.evaluate((v) => (window as any).tile.signals(v), s)
    } catch {
      /* page closing */
    }
    this.flushing = false
    this.schedule()
  }

  // ---- edits -----------------------------------------------------------------

  html(): Promise<string> {
    return this.page.evaluate(() => (window as any).tile.html() as string)
  }
  async setBody(html: string): Promise<void> {
    await this.page.evaluate((h) => (window as any).tile.morphBody(h), html)
  }
  /** Morph one element by id; false when no such element. */
  patch(id: string, html: string): Promise<boolean> {
    return this.page.evaluate(([i, h]) => (window as any).tile.morphElement(i, h) as boolean, [id, html] as const)
  }
  async reset(): Promise<void> {
    const body = await this.page.evaluate(() => (window as any).tile.defaultBody() as string)
    await this.setBody(body)
  }

  // ---- video -----------------------------------------------------------------

  /** The newest paint as I420 in a fresh buffer; null until the first paint. Decodes only when a paint is new. */
  private lastI420: Uint8Array | null = null
  currentFrame(): Uint8Array | null {
    if (this.dirty && this.jpeg) {
      this.dirty = false
      const img = new Image()
      img.src = this.jpeg
      if (img.width !== FRAME_WIDTH || img.height !== FRAME_HEIGHT)
        throw new Error(`screencast frame is ${img.width}x${img.height}, wanted ${FRAME_WIDTH}x${FRAME_HEIGHT}`)
      const ctx = this.canvas.getContext('2d')
      ctx.drawImage(img, 0, 0)
      const rgba = ctx.getImageData(0, 0, FRAME_WIDTH, FRAME_HEIGHT).data
      const data = new Uint8Array((FRAME_WIDTH * FRAME_HEIGHT * 3) / 2)
      rgbaToI420(
        { width: FRAME_WIDTH, height: FRAME_HEIGHT, data: rgba },
        { width: FRAME_WIDTH, height: FRAME_HEIGHT, data }
      )
      this.lastI420 = data
    }
    return this.lastI420
  }

  /** Push the held frame every 1/fps s; `n` is the frame number. The pushed buffer is the sender's own copy. */
  startVideo(push: (i420: Uint8Array, n: number) => void, fps = 15, now?: () => number): FrameClock {
    this.clock = startFrameClock({
      fps,
      now,
      onFrame: (n) => {
        const f = this.currentFrame()
        if (f) push(new Uint8Array(f), n)
      }
    })
    return this.clock
  }

  // ---- measurement -----------------------------------------------------------

  /** RSS (MB) and cumulative CPU seconds of every Chromium process of this browser. */
  async processStats(): Promise<{ rssMb: number; cpuSeconds: number; processes: number }> {
    const browserCdp = await this.browser.newBrowserCDPSession()
    try {
      const { processInfo } = (await browserCdp.send('SystemInfo.getProcessInfo')) as {
        processInfo: { id: number; type: string; cpuTime: number }[]
      }
      let rss = 0
      for (const p of processInfo) {
        try {
          rss += Number(readFileSync(`/proc/${p.id}/statm`, 'utf8').split(' ')[1]) * 4096
        } catch {
          /* exited */
        }
      }
      return {
        rssMb: rss / 1048576,
        cpuSeconds: processInfo.reduce((a, p) => a + p.cpuTime, 0),
        processes: processInfo.length
      }
    } finally {
      await browserCdp.detach().catch(() => {})
    }
  }

  async close(): Promise<void> {
    this.clock?.stop()
    if (this.flushTimer) clearTimeout(this.flushTimer)
    await this.browser.close().catch(() => {})
  }
}
