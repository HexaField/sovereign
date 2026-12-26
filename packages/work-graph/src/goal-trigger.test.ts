import type { BusEvent } from '@sovereign/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GoalRunReport } from './goal-job.js'
import { GOAL_CHANGED_EVENT, startGoalTrigger } from './goal-trigger.js'

function fakeBus() {
  const handlers = new Map<string, Array<(e: BusEvent) => void>>()
  const emitted: BusEvent[] = []
  return {
    emitted,
    on(type: string, h: (e: BusEvent) => void) {
      handlers.set(type, [...(handlers.get(type) ?? []), h])
      return () =>
        handlers.set(
          type,
          (handlers.get(type) ?? []).filter((x) => x !== h)
        )
    },
    emit(e: BusEvent) {
      emitted.push(e)
      for (const h of handlers.get(e.type) ?? []) h(e)
    },
    count: (type: string) => (handlers.get(type) ?? []).length
  }
}
const ev = (type: string, membrane?: string): BusEvent => ({
  type,
  timestamp: 't',
  source: 'test',
  payload: membrane ? { membrane } : {}
})
const report = (membrane: string): GoalRunReport => ({ membrane, status: 'done', tokens: 0, goals: [] })

let bus: ReturnType<typeof fakeBus>
let runs: string[]
let release: (() => void) | undefined
const run = vi.fn(async (membrane: string) => {
  runs.push(membrane)
  if (release) await new Promise<void>((r) => (release = r))
  return report(membrane)
})

beforeEach(() => {
  vi.useFakeTimers()
  bus = fakeBus()
  runs = []
  release = undefined
  run.mockClear()
})
afterEach(() => vi.useRealTimers())

const start = (over: Partial<Parameters<typeof startGoalTrigger>[0]> = {}) =>
  startGoalTrigger({
    bus,
    run,
    membranes: () => ['acme', 'other'],
    debounceMs: 1_000,
    log: () => undefined,
    ...over
  })

describe('goal trigger', () => {
  it('runs a membrane once after a burst of Forge changes', async () => {
    const stop = start({ initial: false })
    for (let i = 0; i < 50; i++) bus.emit(ev('forge.updated', 'acme'))
    await vi.advanceTimersByTimeAsync(999)
    expect(runs).toEqual([])
    await vi.advanceTimersByTimeAsync(2)
    expect(runs).toEqual(['acme'])
    stop()
  })

  it('restarts the quiet time on each change', async () => {
    const stop = start({ initial: false })
    bus.emit(ev('forge.updated', 'acme'))
    await vi.advanceTimersByTimeAsync(800)
    bus.emit(ev('forge.updated', 'acme'))
    await vi.advanceTimersByTimeAsync(800)
    expect(runs).toEqual([])
    await vi.advanceTimersByTimeAsync(300)
    expect(runs).toEqual(['acme'])
    stop()
  })

  it('wakes a membrane on a call to `wake`, debounced like an event, and not after the stop', async () => {
    const stop = start({ initial: false })
    stop.wake('acme')
    stop.wake('acme')
    await vi.advanceTimersByTimeAsync(999)
    expect(runs).toEqual([])
    await vi.advanceTimersByTimeAsync(2)
    expect(runs).toEqual(['acme'])
    stop()
    stop.wake('acme')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(runs).toEqual(['acme'])
  })

  it('wakes on a goal change (target concepts, drift verdict)', async () => {
    const stop = start({ initial: false })
    bus.emit(ev(GOAL_CHANGED_EVENT, 'acme'))
    await vi.advanceTimersByTimeAsync(1_100)
    expect(runs).toEqual(['acme'])
    stop()
  })

  it('wakes the membrane of a task whose description changed, when the host can name it', async () => {
    const stop = start({
      initial: false,
      taskMembrane: async (taskId) => (taskId === 't1' ? 'acme' : undefined)
    })
    bus.emit({ type: 'task.updated', timestamp: 't', source: 'tasks', payload: { taskId: 'nope' } })
    bus.emit({ type: 'task.updated', timestamp: 't', source: 'tasks', payload: { taskId: 't1' } })
    await vi.advanceTimersByTimeAsync(1_100)
    expect(runs).toEqual(['acme'])
    stop()
  })

  it('does not listen to task events without a way to name the membrane', async () => {
    const stop = start({ initial: false })
    expect(bus.count('task.updated')).toBe(0)
    stop()
  })

  it('stops listening to task events at the stop', async () => {
    const stop = start({ initial: false, taskMembrane: async () => 'acme' })
    expect(bus.count('task.updated')).toBe(1)
    stop()
    expect(bus.count('task.updated')).toBe(0)
  })

  it('keeps membranes apart', async () => {
    const stop = start({ initial: false })
    bus.emit(ev('forge.updated', 'acme'))
    bus.emit(ev('forge.updated', 'other'))
    await vi.advanceTimersByTimeAsync(1_100)
    expect(runs.sort()).toEqual(['acme', 'other'])
    stop()
  })

  it('ignores other events and events with no membrane', async () => {
    const stop = start({ initial: false })
    bus.emit(ev('forge.rethink', 'acme'))
    bus.emit(ev('forge.updated'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(runs).toEqual([])
    stop()
  })

  it('runs again once when a change comes during a run, never two at once', async () => {
    const stop = start({ initial: false })
    release = () => undefined
    bus.emit(ev('forge.updated', 'acme'))
    await vi.advanceTimersByTimeAsync(1_100)
    expect(runs).toEqual(['acme'])
    bus.emit(ev('forge.updated', 'acme'))
    bus.emit(ev('forge.updated', 'acme'))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(runs).toEqual(['acme']) // the first run is still going
    const first = release
    release = undefined
    first!()
    await vi.advanceTimersByTimeAsync(1_100)
    expect(runs).toEqual(['acme', 'acme'])
    stop()
  })

  it('looks at every membrane once after the start', async () => {
    const stop = start()
    await vi.advanceTimersByTimeAsync(1_100)
    expect(runs.sort()).toEqual(['acme', 'other'])
    stop()
  })

  it('announces each pass on the bus', async () => {
    const stop = start({ initial: false })
    bus.emit(ev('forge.updated', 'acme'))
    await vi.advanceTimersByTimeAsync(1_100)
    expect(bus.emitted.find((e) => e.type === 'goal.state.run')?.payload).toMatchObject({
      membrane: 'acme',
      status: 'done'
    })
    stop()
  })

  it('logs a pass that throws and keeps listening', async () => {
    const log = vi.fn()
    run.mockRejectedValueOnce(new Error('boom'))
    const stop = start({ initial: false, log })
    bus.emit(ev('forge.updated', 'acme'))
    await vi.advanceTimersByTimeAsync(1_100)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('boom'))
    bus.emit(ev('forge.updated', 'acme'))
    await vi.advanceTimersByTimeAsync(1_100)
    expect(runs).toEqual(['acme'])
    stop()
  })

  it('stops: no timers, no listeners', async () => {
    const stop = start({ initial: false })
    bus.emit(ev('forge.updated', 'acme'))
    stop()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(runs).toEqual([])
    expect(bus.count('forge.updated')).toBe(0)
    expect(bus.count(GOAL_CHANGED_EVENT)).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
