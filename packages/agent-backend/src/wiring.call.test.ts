// The composed MCP server per session: a claude call session gets its call tools
// alone; every other session gets the full server, whose `call_tile` names a thread.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createEventBus } from '@sovereign/core'
import { createConfigStore } from '@sovereign/config'
import { createScheduler } from '@sovereign/scheduler'
import { createThreadManager } from '@sovereign/threads'
import { wireAgentBackend } from './wiring.js'

describe('wireAgentBackend: call threads on the MCP server', () => {
  let dir: string
  let scheduler: ReturnType<typeof createScheduler>

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-call-'))
  })
  afterEach(() => {
    scheduler?.destroy()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  async function connect(server: McpServer): Promise<Client> {
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(b)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(a)
    return client
  }
  const names = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).sort()

  it('filters by the session’s thread', async () => {
    const bus = createEventBus(dir)
    const threadManager = createThreadManager(bus, dir)
    scheduler = createScheduler(bus, dir)
    const call = threadManager.create({
      label: 'Call',
      harness: 'claude',
      toolProfile: 'call',
      tile: 'http://127.0.0.1:1',
      ephemeral: true
    })
    const plain = threadManager.create({ label: 'Plain' })
    const wired = wireAgentBackend({
      bus,
      dataDir: dir,
      configStore: createConfigStore(bus, dir),
      scheduler,
      threadManager,
      sovereignOrigin: () => 'http://localhost:4100',
      orgManager: { listOrgs: () => [] } as never,
      planningService: {} as never,
      issueTracker: {} as never,
      meetingsService: {} as never,
      notificationsModule: {} as never,
      browserService: {} as never
    })

    const inCall = await connect(wired.createSovereignMcpInstance(call.id))
    expect(await names(inCall)).toEqual(['ask_presence', 'call_tile', 'leave_call', 'stay_silent'])

    const other = await connect(wired.createSovereignMcpInstance(plain.id))
    const all = await names(other)
    expect(all).toContain('sessions_send')
    expect(all).toContain('call_tile')
    // The named call's tile is looked up: nothing listens there, which is a tool error.
    const res = await other.callTool({ name: 'call_tile', arguments: { threadId: call.id, action: 'get' } })
    expect(res.isError).toBe(true)
    expect(JSON.stringify(res.content)).not.toMatch(/no video tile/)
  })
})
