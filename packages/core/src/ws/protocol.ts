// WebSocket Protocol — Message validation and type guards

import type { WsMessage } from './types.js'

export function isWsMessage(msg: unknown): msg is WsMessage {
  return typeof msg === 'object' && msg !== null && typeof (msg as WsMessage).type === 'string'
}
