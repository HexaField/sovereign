// Against Playwright's real Chromium. The fakes in browser.test.ts cannot show
// that closing a context ends a call stuck on a busy page, what Chromium puts in
// a trace, or that a trace is released.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrowserService } from './browser.js'
import { chromiumInstalled } from './launch.js'
import type { BrowserService, MetricsResult, TraceSummary } from './types.js'

/**
 * 2,000 cards in a container. Hovering the container toggles a class: on the
 * container, with a descendant selector (`slow`), or on the one element that
 * changes (`fixed`). The toggle is on line `TOGGLE_LINE`.
 */
const hoverPage = (target: 'world' | 'badge') => `<!doctype html>
<style>
  #world { width: 600px } .card { display: inline-block; width: 8px; height: 8px }
  #badge { display: block; height: 40px }
  .hov .card { color: red } #badge.hov { color: red }
</style>
<div id="world"><b id="badge">hover me</b></div>
<script>
  for (let i = 0; i < 2000; i++) world.insertAdjacentHTML('beforeend', '<i class="card">x</i>')
  world.addEventListener('mouseenter', function toggle() {
    ${target}.classList.toggle('hov')
  })
</script>`
const TOGGLE_LINE = 11

/** A GPU that can render. A virtual display adapter has `/dev/dri` but no render node. */
const hasRenderNode = () => existsSync('/dev/dri') && readdirSync('/dev/dri').some((name) => name.startsWith('renderD'))

const pages: Record<string, string> = {
  // The loop starts in DOMContentLoaded, so goto returns and title() hangs.
  '/busy': '<script>addEventListener("DOMContentLoaded", () => { for (;;) {} })</script>',
  '/ok': '<title>ok</title><button>Go</button>',
  '/slow': hoverPage('world'),
  '/fixed': hoverPage('badge'),
  '/other-session': '<script>setInterval(function elsewhere() { document.body.className = Math.random() }, 20)</script>'
}

describe.skipIf(!chromiumInstalled())('browser service with a real browser', () => {
  let server: Server
  let origin: string
  let dataDir: string
  let service: BrowserService

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html')
      res.end(pages[(req.url ?? '').split('?')[0]] ?? '')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sov-browser-real-'))
    service = createBrowserService(dataDir)
  })

  afterEach(async () => {
    await service.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })

  /** Trace one hover over the badge. */
  async function traceHover(path: string, level: 'summary' | 'causes' = 'summary') {
    const { sessionId } = await service.open({ url: `${origin}${path}?token=secret` })
    await service.act(sessionId, { kind: 'wait', timeMs: 200 })
    await service.act(sessionId, { kind: 'trace', op: 'start', level })
    await service.act(sessionId, { kind: 'trace', op: 'mark', name: 'hover' })
    await service.act(sessionId, { kind: 'hover', selector: '#badge' })
    await service.act(sessionId, { kind: 'wait', timeMs: 300 })
    const { text } = await service.act(sessionId, { kind: 'trace', op: 'stop' })
    expect(text!.length).toBeLessThan(4000)
    return { sessionId, summary: JSON.parse(text!) as TraceSummary }
  }

  it('a page that never answers fails the open and frees the slot', async () => {
    const quick = createBrowserService(dataDir, { maxSessions: 1, openTimeoutMs: 5000 })
    try {
      await expect(quick.open({ url: `${origin}/busy` })).rejects.toThrow(/timeout|timed out/i)
      expect(quick.list()).toEqual([])
      const next = await quick.open({ url: `${origin}/ok` })
      expect(next.title).toBe('ok')
    } finally {
      await quick.dispose()
    }
  }, 30_000)

  it('open reports the software environment by default', async () => {
    const { environment, message } = await service.open({ url: `${origin}/ok`, deviceScaleFactor: 2 })
    expect(environment.version).toMatch(/^\d+\./)
    expect(environment.hardware).toBe(false)
    expect(environment.renderer).toMatch(/SwiftShader/)
    expect(environment.args).not.toContain('--use-angle=gl-egl')
    expect(message).toBeUndefined()
  }, 30_000)

  it.skipIf(!hasRenderNode())(
    'gpu: true renders on the hardware',
    async () => {
      const { environment, sessionId } = await service.open({ url: `${origin}/ok`, gpu: true })
      expect(environment.renderer).not.toMatch(/SwiftShader|llvmpipe|unavailable/)
      expect(environment.hardware).toBe(true)
      expect(environment.gpuCompositing).toBe('enabled')
      const dpr = await service.act(sessionId, { kind: 'evaluate', fn: 'devicePixelRatio' })
      expect(dpr.text).toBe('1')
    },
    30_000
  )

  it('the trace of an ancestor-class hover reports the restyled elements and the source line', async () => {
    // A second session works in the same browser while the first one traces.
    await service.open({ url: `${origin}/other-session` })
    const { summary } = await traceHover('/slow')
    expect(summary.interactions[0].name).toBe('hover')
    expect(summary.interactions[0].maxElementsPerRecalc).toBeGreaterThanOrEqual(1000)
    expect(summary.topStyleSources[0].at).toMatch(new RegExp(`/slow:${TOGGLE_LINE}:\\d+$`))
    expect(summary.topStyleSources[0].fn).toBe('toggle')
    expect(summary.mainThread.busyMs).toBeGreaterThan(0)
    expect(summary.frames.presented).toBeGreaterThan(0)
    expect(summary.environment?.hardware).toBe(false)

    const saved = readFileSync(summary.tracePath, 'utf8')
    expect(saved).toContain('UpdateLayoutTree')
    expect(saved).not.toContain('other-session')

    // The saved file gives the same counts through `analyze`.
    const { sessionId } = await service.open({ url: `${origin}/ok` })
    const analyzed = await service.act(sessionId, { kind: 'trace', op: 'analyze', path: summary.tracePath })
    const again = JSON.parse(analyzed.text!) as TraceSummary
    expect(again.interactions).toEqual(summary.interactions)
    expect(again.topStyleSources).toEqual(summary.topStyleSources)
  }, 60_000)

  it('the fixed hover restyles few elements', async () => {
    const { summary } = await traceHover('/fixed')
    expect(summary.interactions[0].styleRecalcs).toBeGreaterThanOrEqual(1)
    expect(summary.interactions[0].maxElementsPerRecalc).toBeLessThan(20)
  }, 60_000)

  it('level causes names the changed class and the selector cost', async () => {
    const { summary } = await traceHover('/slow', 'causes')
    expect(summary.topStyleSources[0].changed).toMatch(/class "hov" on DIV id='world'/)
    expect(summary.topSelectors?.map((s) => s.selector)).toContain('.hov .card')
  }, 60_000)

  it('metrics reports the style recalculations since start', async () => {
    const { sessionId } = await service.open({ url: `${origin}/slow` })
    await service.act(sessionId, { kind: 'metrics', op: 'start' })
    await service.act(sessionId, { kind: 'hover', selector: '#badge' })
    await service.act(sessionId, { kind: 'wait', timeMs: 200 })
    const { text } = await service.act(sessionId, { kind: 'metrics', op: 'read' })
    const metrics = JSON.parse(text!) as MetricsResult
    expect(metrics.recalcStyleCount).toBeGreaterThanOrEqual(1)
    expect(metrics.taskMs).toBeGreaterThan(0)
    expect(metrics.nodes).toBeGreaterThan(2000)
  }, 30_000)

  it('a crash, a close and a cancel each free the browser for the next trace', async () => {
    const keeper = await service.open({ url: `${origin}/ok` })
    const start = (id: string) => service.act(id, { kind: 'trace', op: 'start' })
    const stop = (id: string) => service.act(id, { kind: 'trace', op: 'stop' })

    const crashing = await service.open({ url: `${origin}/ok` })
    await start(crashing.sessionId)
    await service.act(crashing.sessionId, { kind: 'navigate', url: 'chrome://crash' }).catch(() => {})
    // The crash event can arrive after the navigation fails.
    await new Promise((resolve) => setTimeout(resolve, 1000))
    await expect(stop(crashing.sessionId)).rejects.toThrow(/page crashed/)
    await start(keeper.sessionId)
    await stop(keeper.sessionId)
    await service.close(crashing.sessionId)

    const closing = await service.open({ url: `${origin}/ok` })
    await start(closing.sessionId)
    await service.close(closing.sessionId)
    await start(keeper.sessionId)
    await stop(keeper.sessionId)

    const caller = new AbortController()
    await start(keeper.sessionId)
    const stopping = service.act(keeper.sessionId, { kind: 'trace', op: 'stop' }, { signal: caller.signal })
    caller.abort(new Error('caller gave up'))
    await expect(stopping).rejects.toThrow(/discarded: the caller cancelled/)
    await start(keeper.sessionId)
    await stop(keeper.sessionId)
  }, 60_000)
})
