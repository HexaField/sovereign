// The `local-models` WS channel: the bus events, forwarded to subscribers.

import type { EventBus } from '@sovereign/core'
import type { WsHandler } from '@sovereign/primitives'

export function registerLocalModelsWs(ws: WsHandler, bus: EventBus): void {
  ws.registerChannel('local-models', {
    serverMessages: ['local-models.operation', 'local-models.changed'],
    clientMessages: []
  })
  for (const type of ['local-models.operation', 'local-models.changed'])
    bus.on(type, (event) => {
      ws.broadcastToChannel('local-models', { type, ...(event.payload as object) })
    })
}
