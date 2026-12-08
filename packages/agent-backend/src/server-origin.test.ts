// Agent sessions reach their own server's MCP endpoints: the address comes from that
// server's port, so an instance on another port never talks to the one on 5801.

import { describe, it, expect } from 'vitest'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { serverOrigin } from './server-origin.js'

describe('serverOrigin', () => {
  it('is the port the server listens on, not the configured one', async () => {
    const server = http.createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      expect(serverOrigin(server, () => 5801)).toBe(`http://localhost:${port}`)
    } finally {
      server.close()
    }
  })

  it('is the configured port before the server listens, read at every call', () => {
    let port = 4100
    const server = http.createServer()
    const configured = () => port
    expect(serverOrigin(server, configured)).toBe('http://localhost:4100')
    port = 4200
    expect(serverOrigin(server, configured)).toBe('http://localhost:4200')
  })

  it('follows the transport of the server', () => {
    expect(serverOrigin(https.createServer(), () => 4100)).toBe('https://localhost:4100')
  })
})
