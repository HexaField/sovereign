import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { pageProcessIds, summarizeTrace, summaryJson, type TraceEvent } from './trace-summary.js'
import type { TraceSummary } from './types.js'

const events: TraceEvent[] = JSON.parse(
  readFileSync(new URL('./fixtures/trace-small.json', import.meta.url), 'utf8')
).traceEvents

describe('summarizeTrace', () => {
  const summary = summarizeTrace(events, { tracePath: '/x/trace.json' })

  it('reads the inspected page, not a busier renderer', () => {
    expect([...pageProcessIds(events)]).toEqual([10])
    expect(summary.interactions.every((i) => i.maxElementsPerRecalc < 2000)).toBe(true)
  })

  it('reports main thread time, long tasks and frames', () => {
    expect(summary.mainThread).toEqual({ busyMs: 131, longTasks: 1, longestTaskMs: 120 })
    expect(summary.frames).toEqual({ presented: 2, partial: 1, dropped: 1 })
    expect(summary.durationMs).toBeCloseTo(219, 0)
  })

  it('counts recalcs and layouts for each marked interaction', () => {
    expect(summary.interactions).toEqual([
      {
        name: 'hover',
        inputEvents: 1,
        frames: 1,
        styleRecalcs: 1,
        maxElementsPerRecalc: 1829,
        totalElements: 1829,
        maxRecalcsPerFrame: 1,
        maxLayoutsPerFrame: 1,
        layouts: 1,
        forcedLayouts: 0,
        styleMs: 100
      },
      {
        name: 'click',
        inputEvents: 1,
        frames: 1,
        styleRecalcs: 1,
        maxElementsPerRecalc: 4,
        totalElements: 4,
        maxRecalcsPerFrame: 1,
        maxLayoutsPerFrame: 1,
        layouts: 1,
        // The recalc and the layout ran inside the click handler.
        forcedLayouts: 2,
        styleMs: 0.2
      }
    ])
  })

  it('names the first script that made style dirty, with the change, without the query', () => {
    expect(summary.topStyleSources[0]).toEqual({
      at: 'http://example.test/app.js:42:7',
      fn: 'hoverOn',
      changed: `class "hov" on DIV id='world'`,
      recalcs: 1,
      elements: 1829,
      maxElements: 1829
    })
    expect(summary.topStyleSources.map((s) => s.at)).toEqual([
      'http://example.test/app.js:42:7',
      'http://example.test/app.js:77:3'
    ])
    expect(summary.topSelectors?.[0]).toEqual({ selector: '.hov path', matchAttempts: 1008, matches: 2, us: 900 })
  })

  it('finds the renderers of a live trace by the frame id or the start mark', () => {
    const unnamed = events.filter((e) => e.name !== 'TracingStartedInBrowser')
    expect([...pageProcessIds(unnamed, 'MAIN')]).toEqual([10])
    expect([...pageProcessIds(unnamed, 'IDLE', 'sov:hover')]).toEqual([10])
    expect([...pageProcessIds(unnamed, 'IDLE')]).toEqual([])
  })

  it('uses one interaction `all` without marks', () => {
    const plain = summarizeTrace(
      events.filter((e) => !e.name.startsWith('sov:')),
      { tracePath: 't' }
    )
    expect(plain.interactions).toHaveLength(1)
    expect(plain.interactions[0]).toMatchObject({ name: 'all', styleRecalcs: 3, totalElements: 1840 })
  })
})

describe('summarizeTrace: input, frames and nodes', () => {
  const main = { pid: 1, tid: 1 }
  const compositor = { pid: 1, tid: 2 }
  const at = (ts: number, name: string, more: Partial<TraceEvent> = {}): TraceEvent => ({
    ...main,
    ph: 'X',
    ts,
    dur: 10,
    name,
    ...more
  })
  const latency = (ts: number, type: string) =>
    at(ts, 'EventLatency', { ph: 'b', ...compositor, args: { event_latency: { event_type: type } } })
  const mark = (ts: number, name: string) => at(ts, name, { ph: 'I', cat: 'blink.user_timing' })
  const recalc = (ts: number) => at(ts, 'UpdateLayoutTree', { args: { elementCount: 2 } })
  const events: TraceEvent[] = [
    { pid: 1, tid: 0, ph: 'I', ts: 0, name: 'TracingStartedInBrowser', args: { data: { frames: [{ processId: 1 }] } } },
    at(0, 'thread_name', { ph: 'M', args: { name: 'CrRendererMain' } }),
    mark(100, 'sov:wheel'),
    latency(200, 'MOUSE_WHEEL'),
    // Chromium reports a wheel twice, and adds the gesture that it made from it.
    latency(200, 'MOUSE_WHEEL'),
    latency(200, 'GESTURE_SCROLL_UPDATE'),
    latency(300, 'MOUSE_MOVED_EVENT'),
    // The DOM events of the same inputs do not count a second time.
    at(310, 'EventDispatch', { args: { data: { type: 'mousemove' } } }),
    at(311, 'EventDispatch', { args: { data: { type: 'pointermove' } } }),
    recalc(400),
    recalc(420),
    at(440, 'Layout'),
    at(450, 'Commit'),
    recalc(500),
    at(550, 'Commit'),
    at(600, 'DrawFrame', { ...compositor, ph: 'I' }),
    mark(700, 'sov-gc-start'),
    at(800, 'RunTask', { dur: 200_000 }),
    mark(300_000, 'sov-gc-end'),
    mark(300_100, 'sov:still')
  ]
  const summary = summarizeTrace(events, {
    tracePath: 't',
    nodes: new Map([['wheel', { start: 100, end: 130 }]])
  })

  it('counts each input once, and the work of each frame', () => {
    expect(summary.interactions[0]).toMatchObject({
      name: 'wheel',
      inputEvents: 2,
      frames: 1,
      styleRecalcs: 3,
      maxRecalcsPerFrame: 2,
      maxLayoutsPerFrame: 1,
      domNodes: 130,
      domNodeGrowth: 30
    })
    expect(summary.interactions[1]).toMatchObject({ name: 'still', inputEvents: 0, frames: 0 })
    expect(summary.interactions[1].domNodes).toBeUndefined()
  })

  it('leaves a forced garbage collection out of the main thread times', () => {
    expect(summary.mainThread).toMatchObject({ longTasks: 0, longestTaskMs: 0 })
  })
})

describe('summaryJson', () => {
  it('fits the 4,000 character cut with every list full and long strings', () => {
    const long = (n: number) => 'x'.repeat(n)
    const five = <T>(make: (i: number) => T) => Array.from({ length: 5 }, (_, i) => make(i))
    const worst: TraceSummary = {
      environment: {
        version: '156.0.0.0',
        renderer: long(120),
        gpuCompositing: 'enabled',
        rasterization: 'enabled',
        hardware: true,
        args: ['--no-first-run', '--no-default-browser-check', '--ignore-gpu-blocklist', '--use-angle=gl-egl']
      },
      conditions: {
        viewport: '1280x800',
        deviceScaleFactor: 2,
        cpuRate: 20,
        network: 'latency 10000 ms, down 100000 kbps, up 100000 kbps'
      },
      durationMs: 123456.7,
      mainThread: { busyMs: 123456.7, longTasks: 9999, longestTaskMs: 12345.6 },
      frames: { presented: 99999, partial: 99999, dropped: 99999 },
      interactions: five((i) => ({
        name: `${i}${long(39)}`,
        inputEvents: 99999,
        frames: 99999,
        maxRecalcsPerFrame: 99999,
        maxLayoutsPerFrame: 99999,
        domNodes: 9999999,
        domNodeGrowth: 9999999,
        styleRecalcs: 99999,
        maxElementsPerRecalc: 999999,
        totalElements: 99999999,
        layouts: 99999,
        forcedLayouts: 99999,
        styleMs: 123456.7
      })),
      topStyleSources: five((i) => ({
        at: `https://example.test/${i}${long(90)}.js:1000:1000`,
        fn: long(40),
        changed: long(80),
        recalcs: 99999,
        elements: 99999999,
        maxElements: 999999
      })),
      topSelectors: five((i) => ({ selector: `${i}${long(99)}`, matchAttempts: 999999, matches: 999999, us: 999999 })),
      tracePath: `/data/browser/traces/${long(60)}.json`,
      violations: Array.from({ length: 30 }, (_, i) => ({
        interaction: `${i}${long(38)}`,
        budget: 'maxElementsPerInputEvent',
        limit: 99999,
        actual: 999999
      }))
    }
    const text = summaryJson(worst)
    expect(text.length).toBeLessThan(4000)
    const parsed = JSON.parse(text)
    expect(parsed.topStyleSources[0].at).toBe(worst.topStyleSources[0].at)
    expect(parsed.interactions.length + (parsed.interactionsOmitted ?? 0)).toBe(5)
    expect(parsed.violations.length).toBeGreaterThan(0)
    expect(parsed.violations.length + parsed.violationsOmitted).toBe(30)
    expect(worst.topSelectors).toHaveLength(5)
  })
})
