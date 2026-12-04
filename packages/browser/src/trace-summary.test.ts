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
        styleRecalcs: 1,
        maxElementsPerRecalc: 1829,
        totalElements: 1829,
        layouts: 1,
        forcedLayouts: 0,
        styleMs: 100
      },
      {
        name: 'click',
        inputEvents: 1,
        styleRecalcs: 1,
        maxElementsPerRecalc: 4,
        totalElements: 4,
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
      conditions: { viewport: '1280x800', deviceScaleFactor: 2 },
      durationMs: 123456.7,
      mainThread: { busyMs: 123456.7, longTasks: 9999, longestTaskMs: 12345.6 },
      frames: { presented: 99999, partial: 99999, dropped: 99999 },
      interactions: five((i) => ({
        name: `${i}${long(39)}`,
        inputEvents: 99999,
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
      tracePath: `/data/browser/traces/${long(60)}.json`
    }
    const text = summaryJson(worst)
    expect(text.length).toBeLessThan(4000)
    const parsed = JSON.parse(text)
    expect(parsed.topStyleSources[0].at).toBe(worst.topStyleSources[0].at)
    expect(parsed.interactions.length + (parsed.interactionsOmitted ?? 0)).toBe(5)
    expect(worst.topSelectors).toHaveLength(5)
  })
})
