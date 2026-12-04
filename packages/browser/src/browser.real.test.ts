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
import { checkBudgets } from './budget.js'
import { chromiumInstalled } from './launch.js'
import { measure } from './measure.js'
import { chromium } from 'playwright-core'
import type { BrowserService, InputResult, InputStep, MetricsResult, TraceSummary } from './types.js'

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

/** Counts input in `window.got`. Each `pointermove` keeps the main thread busy for 30 ms. */
const LAG_PAGE = `<!doctype html><body style="margin:0;height:600px"><script>
  window.got = 0
  addEventListener('pointermove', () => {
    got++
    const until = performance.now() + 30
    while (performance.now() < until);
  })
</script>`

/** Logs input in `window.log`. */
const LOG_PAGE = `<!doctype html><meta name="viewport" content="width=device-width">
<body style="margin:0;height:3000px">
<div id="from" style="position:absolute;left:40px;top:40px;width:20px;height:20px;background:red"></div>
<button id="to" style="position:absolute;left:300px;top:200px;width:40px;height:40px">To</button>
<script>
  window.log = []
  for (const type of ['mousedown', 'mousemove', 'mouseup'])
    addEventListener(type, (e) => log.push({ type, x: e.clientX, y: e.clientY, buttons: e.buttons }))
  addEventListener('wheel', (e) => {
    log.push({ type: 'wheel', ctrl: e.ctrlKey, deltaY: e.deltaY })
    if (e.ctrlKey) e.preventDefault()
  }, { passive: false })
</script>`

/** A hover over `#work` runs a fixed number of loop turns, then changes a color. */
const WORK_PAGE = `<!doctype html><div id="work" style="width:100px;height:100px">work</div><script>
  work.addEventListener('mouseenter', () => {
    let total = 0
    for (let i = 0; i < 3e7; i++) total = (total + i) % 9973
    work.style.color = total < 0 ? 'blue' : 'red'
  })
</script>`

const pages: Record<string, string> = {
  '/lag': LAG_PAGE,
  '/log': LOG_PAGE,
  '/work': WORK_PAGE,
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
    // A file has no DOM node counts: those come from the live page.
    expect(again.interactions).toEqual(
      summary.interactions.map(({ domNodes: _nodes, domNodeGrowth: _growth, ...counts }) => counts)
    )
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

  const evaluate = async <T>(sessionId: string, fn: string) =>
    JSON.parse((await service.act(sessionId, { kind: 'evaluate', fn: `JSON.stringify(${fn})` })).text!) as T

  const input = async (sessionId: string, steps: InputStep[], signal?: AbortSignal) =>
    JSON.parse((await service.act(sessionId, { kind: 'input', steps }, { signal })).text!) as InputResult

  /** Move from outside the container onto the badge, in a marked interaction. */
  const HOVER: InputStep[] = [
    { type: 'mark', name: 'hover' },
    { type: 'move', path: [{ x: 900, y: 700 }, { selector: '#badge' }], durationMs: 200 },
    { type: 'pause', ms: 200 }
  ]
  const BUDGET = [{ interaction: 'hover', maxElementsPerRecalc: 20 }]

  async function budgetedHover(path: string) {
    const { sessionId } = await service.open({ url: `${origin}${path}` })
    await service.act(sessionId, { kind: 'wait', timeMs: 200 })
    await service.act(sessionId, { kind: 'trace', op: 'start' })
    await input(sessionId, HOVER)
    const stopped = await service.act(sessionId, { kind: 'trace', op: 'stop', budgets: BUDGET })
    return { sessionId, message: stopped.message!, summary: JSON.parse(stopped.text!) as TraceSummary }
  }

  it('input keeps its schedule while a busy page merges the moves', async () => {
    const { sessionId } = await service.open({ url: `${origin}/lag` })
    const result = await input(sessionId, [
      {
        type: 'move',
        path: [
          { x: 10, y: 10 },
          { x: 500, y: 400 }
        ],
        durationMs: 1000,
        hz: 120
      }
    ])
    const received = await evaluate<number>(sessionId, 'got')
    console.log(`timed input: ${JSON.stringify(result)}, page received ${received}`)
    expect(result.sent).toBe(121)
    expect(received).toBeGreaterThan(0)
    expect(received).toBeLessThan(result.sent / 2)
    // A sender that waits for each reply would take 121 × 30 ms = 3.6 s.
    expect(result.durationMs).toBeGreaterThanOrEqual(990)
    expect(result.durationMs).toBeLessThan(1500)
    expect(result.lateMs).toBeGreaterThanOrEqual(0)
    expect(result.lateMs).toBeLessThan(250)
  }, 30_000)

  it('a budget fails the ancestor-class hover and passes the fixed one', async () => {
    const slow = await budgetedHover('/slow')
    expect(slow.message).toMatch(/1 budget violation/)
    expect(slow.summary.violations).toEqual([
      { interaction: 'hover', budget: 'maxElementsPerRecalc', limit: 20, actual: expect.any(Number) }
    ])
    expect(slow.summary.violations![0].actual).toBeGreaterThanOrEqual(1000)
    expect(slow.summary.interactions[0].inputEvents).toBeGreaterThan(5)
    expect(slow.summary.interactions[0].domNodes).toBeGreaterThan(2000)

    // The saved file gives the same answer.
    const analyzed = await service.act(slow.sessionId, {
      kind: 'trace',
      op: 'analyze',
      path: slow.summary.tracePath,
      budgets: [...BUDGET, { interaction: 'hover', maxDomNodes: 10_000 }]
    })
    expect((JSON.parse(analyzed.text!) as TraceSummary).violations?.map((v) => v.reason ?? v.budget)).toEqual([
      'maxElementsPerRecalc',
      'not measured in this trace'
    ])

    const fixed = await budgetedHover('/fixed')
    expect(fixed.summary.violations).toEqual([])
    expect(fixed.message).toMatch(/0 budget violation/)
  }, 60_000)

  it('an interaction with no input fails its budget', async () => {
    const { sessionId } = await service.open({ url: `${origin}/slow` })
    await service.act(sessionId, { kind: 'trace', op: 'start' })
    await input(sessionId, [
      { type: 'mark', name: 'idle' },
      { type: 'pause', ms: 200 }
    ])
    // A wrong budget is refused and the trace keeps running.
    await expect(
      service.act(sessionId, { kind: 'trace', op: 'stop', budgets: [{ interaction: 'idle', maxLayout: 1 } as never] })
    ).rejects.toThrow(/unknown budget "maxLayout"/)
    const { text } = await service.act(sessionId, {
      kind: 'trace',
      op: 'stop',
      budgets: [
        { interaction: 'idle', maxElementsPerRecalc: 20 },
        { interaction: 'absent', maxForcedLayouts: 0 }
      ]
    })
    const violations = (JSON.parse(text!) as TraceSummary).violations!
    expect(violations).toContainEqual({ interaction: 'idle', budget: 'input', reason: 'recorded no input' })
    expect(violations).toContainEqual(expect.objectContaining({ interaction: 'absent', budget: 'interaction' }))
  }, 60_000)

  it('DOM node growth is counted after a garbage collection', async () => {
    const { sessionId } = await service.open({ url: `${origin}/log` })
    const added = await service.act(sessionId, {
      kind: 'evaluate',
      fn: `addEventListener('mousedown', () => {
        for (let i = 0; i < 500; i++) document.body.append(document.createElement('p'))
        let dropped = document.createElement('div')
        for (let i = 0; i < 5000; i++) dropped.append(document.createElement('p'))
        dropped = null
      })`
    })
    // A script with no value is not an error.
    expect(added.text).toBe('undefined')
    await service.act(sessionId, { kind: 'trace', op: 'start' })
    await input(sessionId, [
      { type: 'mark', name: 'add' },
      {
        type: 'drag',
        path: [
          { x: 500, y: 500 },
          { x: 501, y: 500 }
        ],
        durationMs: 20
      }
    ])
    const { text } = await service.act(sessionId, { kind: 'trace', op: 'stop' })
    const { interactions } = JSON.parse(text!) as TraceSummary
    expect(interactions[0].domNodeGrowth).toBeGreaterThanOrEqual(500)
    expect(interactions[0].domNodeGrowth).toBeLessThan(1000)
  }, 60_000)

  it('a CPU throttle raises the times and keeps the counts', async () => {
    const { sessionId } = await service.open({ url: `${origin}/work` })
    const run = async () => {
      await service.act(sessionId, { kind: 'navigate', url: `${origin}/work` })
      await service.act(sessionId, { kind: 'wait', timeMs: 300 })
      await service.act(sessionId, { kind: 'trace', op: 'start' })
      await input(sessionId, [
        { type: 'mark', name: 'hover' },
        { type: 'move', path: [{ x: 500, y: 500 }, { selector: '#work' }], durationMs: 100 },
        { type: 'pause', ms: 1500 }
      ])
      const { text } = await service.act(sessionId, { kind: 'trace', op: 'stop' })
      return JSON.parse(text!) as TraceSummary
    }
    const normal = await run()
    const throttled = await service.act(sessionId, { kind: 'throttle', cpuRate: 4 })
    expect(throttled.message).toBe('throttle: cpuRate 4, network off')
    const slow = await run()
    console.log(
      `cpuRate 1: ${JSON.stringify(normal.mainThread)}; cpuRate 4: ${JSON.stringify(slow.mainThread)}; counts ${JSON.stringify(slow.interactions[0])}`
    )
    expect(normal.conditions?.cpuRate).toBe(1)
    expect(slow.conditions?.cpuRate).toBe(4)
    expect(slow.interactions[0].styleRecalcs).toBe(normal.interactions[0].styleRecalcs)
    expect(slow.interactions[0].totalElements).toBe(normal.interactions[0].totalElements)
    expect(slow.interactions[0].layouts).toBe(normal.interactions[0].layouts)
    expect(slow.mainThread.longestTaskMs).toBeGreaterThan(normal.mainThread.longestTaskMs * 2)
  }, 90_000)

  it('throttle takes the network offline and back', async () => {
    const { sessionId } = await service.open({ url: `${origin}/ok` })
    const load = () => evaluateText(sessionId, "fetch('/ok').then(() => 'loaded', () => 'failed')")
    const evaluateText = async (id: string, fn: string) => (await service.act(id, { kind: 'evaluate', fn })).text
    await service.act(sessionId, { kind: 'throttle', network: 'offline' })
    expect(await load()).toBe('failed')
    await service.act(sessionId, { kind: 'throttle', network: { latencyMs: 400, downKbps: 10_000, upKbps: 10_000 } })
    const started = Date.now()
    expect(await load()).toBe('loaded')
    expect(Date.now() - started).toBeGreaterThanOrEqual(400)
    await service.act(sessionId, { kind: 'throttle', network: 'off' })
    expect(await load()).toBe('loaded')
    await expect(service.act(sessionId, { kind: 'throttle' })).rejects.toThrow(/needs `cpuRate` or `network`/)
    await expect(service.act(sessionId, { kind: 'throttle', cpuRate: 0.5 })).rejects.toThrow(/from 1/)
  }, 30_000)

  it('emulate changes the device, keeps it through screenshots and resets', async () => {
    const { sessionId } = await service.open({ url: `${origin}/log` })
    const device = () =>
      evaluate<unknown[]>(
        sessionId,
        `[innerWidth, devicePixelRatio, navigator.userAgent === 'TestPhone/1.0',
          ...['(pointer: coarse)', '(prefers-reduced-motion: reduce)', '(prefers-color-scheme: dark)']
            .map((q) => matchMedia(q).matches), 'ontouchstart' in window]`
      )
    const pngWidth = async (selector?: string) => {
      const shot = await service.act(sessionId, { kind: 'screenshot', selector })
      return Buffer.from(shot.imageBase64!, 'base64').readUInt32BE(16)
    }
    const before = await device()

    const { text, message } = await service.act(sessionId, {
      kind: 'emulate',
      viewport: { width: 400, height: 700 },
      deviceScaleFactor: 3,
      userAgent: 'TestPhone/1.0',
      touch: true,
      reducedMotion: true,
      colorScheme: 'dark'
    })
    expect(JSON.parse(text!)).toMatchObject({ viewport: { width: 400, height: 700 }, deviceScaleFactor: 3 })
    expect(message).toMatch(/Reload/)
    await service.act(sessionId, { kind: 'navigate', url: `${origin}/log` })
    const emulated = [400, 3, true, true, true, true, true]
    expect(await device()).toEqual(emulated)
    expect(await pngWidth()).toBe(1200)
    expect(await pngWidth('#to')).toBe(120)
    expect(await device()).toEqual(emulated)
    await service.act(sessionId, { kind: 'screenshot', fullPage: true })
    expect(await device()).toEqual(emulated)

    await service.act(sessionId, { kind: 'emulate', viewport: { width: 500, height: 700 } })
    expect((await device()).slice(0, 2)).toEqual([500, 3])

    await service.act(sessionId, { kind: 'emulate', reset: true })
    await service.act(sessionId, { kind: 'navigate', url: `${origin}/log` })
    expect(await device()).toEqual(before)
    expect(await pngWidth()).toBe(1280)
    await expect(service.act(sessionId, { kind: 'emulate', deviceScaleFactor: 9 })).rejects.toThrow(/at most 4/)
  }, 60_000)

  it('drag presses, moves with the button held and releases', async () => {
    const { sessionId } = await service.open({ url: `${origin}/log` })
    await service.act(sessionId, { kind: 'snapshot', mode: 'aria' })
    await input(sessionId, [{ type: 'drag', path: [{ selector: '#from' }, { ref: 'r1' }], durationMs: 100 }])
    const log = await evaluate<Array<{ type: string; x: number; y: number; buttons: number }>>(sessionId, 'log')
    expect(log.find((e) => e.type === 'mousedown')).toMatchObject({ x: 50, y: 50 })
    expect(log[log.length - 1]).toEqual({ type: 'mouseup', x: 320, y: 220, buttons: 0 })
    const down = log.findIndex((e) => e.type === 'mousedown')
    const moves = log.slice(down + 1, -1)
    expect(moves.length).toBeGreaterThan(0)
    expect(moves.every((e) => e.type === 'mousemove' && e.buttons === 1)).toBe(true)
  }, 30_000)

  it('wheel and pinch reach the page, with ctrl for a trackpad zoom', async () => {
    const { sessionId } = await service.open({ url: `${origin}/log` })
    type Wheel = { type: string; ctrl: boolean; deltaY: number }
    const wheels = async () => {
      await service.act(sessionId, { kind: 'wait', timeMs: 200 })
      return (await evaluate<Wheel[]>(sessionId, 'log.splice(0)')).filter((e) => e.type === 'wheel')
    }
    const at = { x: 600, y: 400 }

    await input(sessionId, [{ type: 'wheel', at, deltaY: 600, durationMs: 100 }])
    const plain = await wheels()
    expect(plain.every((e) => !e.ctrl)).toBe(true)
    expect(plain.reduce((sum, e) => sum + e.deltaY, 0)).toBeCloseTo(600, 0)
    expect(await evaluate<number>(sessionId, 'scrollY')).toBeGreaterThan(0)

    await input(sessionId, [{ type: 'wheel', at, deltaY: -30, modifiers: ['ctrl'] }])
    expect(await wheels()).toEqual([{ type: 'wheel', ctrl: true, deltaY: -30 }])

    const result = await input(sessionId, [{ type: 'pinch', at, scale: 2 }])
    expect(result.sent).toBe(1)
    const pinch = await wheels()
    expect(pinch.length).toBeGreaterThan(0)
    expect(pinch.every((e) => e.ctrl && e.deltaY < 0)).toBe(true)
  }, 60_000)

  it('input checks every step before it sends, and a cancel releases a drag', async () => {
    const { sessionId } = await service.open({ url: `${origin}/log` })
    const drag: InputStep = {
      type: 'drag',
      path: [
        { x: 600, y: 400 },
        { x: 700, y: 500 }
      ],
      durationMs: 5000
    }
    await expect(input(sessionId, [drag, { type: 'mark', name: 'late' }])).rejects.toThrow(/no running trace/)
    await expect(input(sessionId, [drag, { type: 'wheel', at: { x: 1 } as never }])).rejects.toThrow(/target/)
    await expect(
      input(sessionId, [drag, { type: 'move', path: [{ x: 1, y: 1 }, { selector: '#absent' }], durationMs: 1 }])
    ).rejects.toThrow(/absent/)
    expect(await evaluate<unknown[]>(sessionId, 'log')).toEqual([])

    const caller = new AbortController()
    const dragging = input(sessionId, [drag], caller.signal)
    setTimeout(() => caller.abort(new Error('caller gave up')), 500)
    await expect(dragging).rejects.toThrow(/caller gave up/)
    await service.act(sessionId, { kind: 'wait', timeMs: 200 })
    const log = await evaluate<Array<{ type: string; buttons: number }>>(sessionId, 'log')
    expect(log[log.length - 1]).toMatchObject({ type: 'mouseup', buttons: 0 })
  }, 60_000)

  it('measure runs the steps on a page of its own and returns every interaction', async () => {
    const browser = await chromium.launch({ channel: 'chromium' })
    try {
      const page = await browser.newPage()
      await page.goto(`${origin}/slow`)
      await page.waitForTimeout(200)
      const steps: InputStep[] = [...HOVER]
      for (let i = 0; i < 6; i++) steps.push({ type: 'mark', name: `still ${i}` })
      const summary = await measure(page, { tracesDir: dataDir }, steps)
      expect(summary.interactions.map((i) => i.name)).toContain('still 5')
      expect(summary.interactions).toHaveLength(7)
      expect(summary.conditions).toEqual({ viewport: '1280x720', deviceScaleFactor: 1, cpuRate: 1 })
      expect(summary.input.sent).toBeGreaterThan(0)
      expect(existsSync(summary.tracePath)).toBe(true)
      expect(checkBudgets(summary, BUDGET)).toHaveLength(1)
      // The trace is released: the next one starts.
      const again = await measure(page, {}, [{ type: 'pause', ms: 10 }])
      expect(again.tracePath).toBe('')
    } finally {
      await browser.close()
    }
  }, 60_000)
})
