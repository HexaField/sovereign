// WS channel 'goals': goal.changed { membrane } after a person changes a goal, and goal.assessed { membrane, goalId }
// after the job appends an assessment record. Each message is small: the client refetches the membrane's cards.
// The pass report (`goal.state.run`) carries goal titles and is not forwarded.

import type { EventBus } from '@sovereign/core'
import type { WsHandler } from '@sovereign/primitives'
import { GOAL_ASSESSED_EVENT, GOAL_CHANGED_EVENT } from './goal-trigger.js'

export const GOAL_WS_EVENTS = [GOAL_CHANGED_EVENT, GOAL_ASSESSED_EVENT] as const

export function registerGoalChannel(
  ws: Pick<WsHandler, 'registerChannel' | 'broadcastToChannel'>,
  bus: Pick<EventBus, 'on'>
): () => void {
  ws.registerChannel('goals', { serverMessages: [...GOAL_WS_EVENTS], clientMessages: [] })
  const offs = GOAL_WS_EVENTS.map((type) =>
    bus.on(type, (event) => {
      const p = (event.payload ?? {}) as { membrane?: unknown; goalId?: unknown }
      ws.broadcastToChannel('goals', {
        type,
        membrane: p.membrane,
        ...(typeof p.goalId === 'string' ? { goalId: p.goalId } : {}),
        timestamp: event.timestamp
      })
    })
  )
  return () => offs.forEach((off) => off())
}
