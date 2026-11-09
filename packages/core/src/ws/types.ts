// WebSocket Protocol — Shared Types

export interface WsMessage {
  type: string
  timestamp?: string
  ackId?: string
  [key: string]: unknown
}

export interface WsChannelOptions {
  serverMessages: string[]
  clientMessages: string[]
  binary?: boolean
  onSubscribe?: (deviceId: string, scope?: Record<string, string>) => void
  onUnsubscribe?: (deviceId: string, scope?: Record<string, string>) => void
  onDisconnect?: (deviceId: string) => void
  onMessage?: (type: string, payload: unknown, deviceId: string) => void
}
