import type { BusEvent } from '@sovereign/core'
import { describe, expect, it } from 'vitest'
import { GOAL_ASSESSED_EVENT, GOAL_CHANGED_EVENT } from './goal-trigger.js'
import { GOAL_WS_EVENTS, registerGoalChannel } from './goal-ws.js'

function fakes() {
  const handlers = new Map<string, Array<(e: BusEvent) => void>>()
  const bus = {
    on(type: string, h: (e: BusEvent) => void) {
      handlers.set(type, [...(handlers.get(type) ?? []), h])
      return () => handlers.set(type, [])
    },
    emit(e: BusEvent) {
      for (const h of handlers.get(e.type) ?? []) h(e)
    }
  }
  const channels: Array<[string, unknown]> = []
  const sent: Array<[string, any]> = []
  const ws = {
    registerChannel: (name: string, spec: unknown) => void channels.push([name, spec]),
    broadcastToChannel: (name: string, msg: any) => void sent.push([name, msg])
  }
  return { bus, ws, channels, sent }
}
const ev = (type: string, payload: object): BusEvent => ({ type, timestamp: 'T', source: 'goals', payload })

describe('goals WS channel', () => {
  it('forwards goal.changed and goal.assessed with their ids, and nothing else', () => {
    const { bus, ws, channels, sent } = fakes()
    registerGoalChannel(ws as never, bus as never)
    expect(channels).toEqual([['goals', { serverMessages: [...GOAL_WS_EVENTS], clientMessages: [] }]])
    expect(GOAL_WS_EVENTS).toEqual([GOAL_CHANGED_EVENT, GOAL_ASSESSED_EVENT])

    bus.emit(ev(GOAL_CHANGED_EVENT, { membrane: 'acme' }))
    bus.emit(ev(GOAL_ASSESSED_EVENT, { membrane: 'acme', goalId: 'goal://stream/a' }))
    bus.emit(ev('goal.state.run', { membrane: 'acme', goals: [{ title: 'secret' }] }))
    expect(sent).toEqual([
      ['goals', { type: 'goal.changed', membrane: 'acme', timestamp: 'T' }],
      ['goals', { type: 'goal.assessed', membrane: 'acme', goalId: 'goal://stream/a', timestamp: 'T' }]
    ])
  })

  it('stops forwarding at the returned off', () => {
    const { bus, ws, sent } = fakes()
    registerGoalChannel(ws as never, bus as never)()
    bus.emit(ev(GOAL_CHANGED_EVENT, { membrane: 'acme' }))
    expect(sent).toEqual([])
  })
})
