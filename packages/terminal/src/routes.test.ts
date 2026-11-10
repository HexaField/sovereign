import { describe, it, expect, afterEach } from 'vitest'
import type { AddressInfo } from 'node:net'
import type http from 'node:http'
import express from 'express'
import type { TerminalManager } from './terminal.js'
import { createTerminalRoutes } from './routes.js'

// The routes under test never reach the PTY layer; a manager with no sessions
// keeps node-pty's native binding out of this test.
const manager: TerminalManager = {
  create: () => {
    throw new Error('no PTY in this test')
  },
  attach: () => {
    throw new Error('no PTY in this test')
  },
  resize: () => {},
  close: () => {},
  list: () => [],
  get: () => undefined,
  scheduleClose: () => {},
  cancelScheduledClose: () => {},
  dispose: () => {}
}

let server: http.Server | undefined

afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
  server = undefined
})

async function start(): Promise<string> {
  const app = express()
  app.use(express.json())
  app.use('/api/terminal', createTerminalRoutes(manager))
  server = app.listen(0, '127.0.0.1')
  await new Promise((r) => server!.once('listening', r))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}

describe('terminal routes', () => {
  // One-shot shell execution had no client caller and ran any command with
  // any cwd for whoever reached the port. It is gone; PTY sessions stay.
  it('has no /exec, /exec/stream or /exec/kill route', async () => {
    const base = await start()
    for (const p of ['/exec', '/exec/stream', '/exec/kill']) {
      const res = await fetch(`${base}/api/terminal${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'echo pwned', pid: 1 })
      })
      expect(res.status).toBe(404)
    }
  })

  it('still lists PTY sessions', async () => {
    const base = await start()
    const res = await fetch(`${base}/api/terminal/sessions`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([])
  })
})
