// Where this server's own MCP endpoints are, for the agent sessions that connect back to them.

import type { Server } from 'node:net'
import { Server as TlsServer } from 'node:tls'

/** The origin of `server` on this host: its listening port, else the configured one. */
export function serverOrigin(server: Server, configuredPort: () => number): string {
  const bound = server.address()
  const port = bound && typeof bound === 'object' ? bound.port : configuredPort()
  return `${server instanceof TlsServer ? 'https' : 'http'}://localhost:${port}`
}
