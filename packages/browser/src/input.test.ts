import { describe, it, expect } from 'vitest'
import { interpolate, planStep, type PlannedStep } from './input.js'

const stream = (plan: PlannedStep) => {
  if (plan.type !== 'stream') throw new Error(`not a stream: ${plan.type}`)
  return plan
}

describe('interpolate', () => {
  it('spaces points by length along every segment of the path', () => {
    expect(
      interpolate(
        [
          { x: 0, y: 0 },
          { x: 30, y: 0 },
          { x: 30, y: 10 }
        ],
        4
      )
    ).toEqual([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
      { x: 30, y: 0 },
      { x: 30, y: 10 }
    ])
  })

  it('stays on one point for a path with no length, and skips repeated points', () => {
    const at = { x: 5, y: 5 }
    expect(interpolate([at, at], 2)).toEqual([at, at, at])
    expect(interpolate([at, at, { x: 7, y: 5 }], 2)).toEqual([at, { x: 6, y: 5 }, { x: 7, y: 5 }])
  })
})

describe('planStep', () => {
  const points = [
    { x: 0, y: 0 },
    { x: 100, y: 0 }
  ]

  it('plans a move at 120 events a second by default', () => {
    const { events } = stream(planStep({ type: 'move', path: points, durationMs: 1000 }, points))
    expect(events).toHaveLength(121)
    expect(events[0]).toEqual({ at: 0, params: { type: 'mouseMoved', x: 0, y: 0 } })
    expect(events[120]).toEqual({ at: 1000, params: { type: 'mouseMoved', x: 100, y: 0 } })
    expect(events[60].at).toBe(500)
  })

  it('plans a drag as a move there, a press, held moves and a release', () => {
    const step = { type: 'drag', path: points, durationMs: 100, hz: 20, button: 'right' } as const
    expect(
      stream(planStep(step, points)).events.map((e) => [e.at, e.params.type, e.params.x, e.params.buttons])
    ).toEqual([
      [0, 'mouseMoved', 0, undefined],
      [0, 'mousePressed', 0, 2],
      [50, 'mouseMoved', 50, 2],
      [100, 'mouseMoved', 100, 2],
      [100, 'mouseReleased', 100, 0]
    ])
  })

  it('splits the wheel totals over the stream and sets the modifier bits', () => {
    const at = { x: 1, y: 2 }
    const { events } = stream(
      planStep({ type: 'wheel', at, deltaY: 90, durationMs: 100, hz: 30, modifiers: ['ctrl', 'shift'] }, [at])
    )
    expect(events.map((e) => e.params.deltaY)).toEqual([30, 30, 30])
    expect(events[0].params.modifiers).toBe(10)
    expect(events[2].at).toBe(100)
    expect(stream(planStep({ type: 'wheel', at, deltaY: 90 }, [at])).events).toHaveLength(1)
  })

  it('refuses values that would stall or flood the page', () => {
    expect(() => planStep({ type: 'move', path: points, durationMs: 1e9 }, points)).toThrow(/durationMs/)
    expect(() => planStep({ type: 'move', path: points, durationMs: 100, hz: 1e6 }, points)).toThrow(/hz/)
    expect(() => planStep({ type: 'move', path: [points[0]], durationMs: 100 }, [points[0]])).toThrow(/two or more/)
    expect(() => planStep({ type: 'pinch', at: points[0], scale: 0 }, [points[0]])).toThrow(/scale/)
    expect(() => planStep({ type: 'wheel', at: points[0], modifiers: ['super' as never] }, [points[0]])).toThrow(
      /modifiers/
    )
    expect(() => planStep({ type: 'tap' } as never, [])).toThrow(/`type`/)
  })
})
