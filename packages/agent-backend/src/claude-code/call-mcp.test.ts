// `call_tile` over MCP: the presence thread edits a call's tile by thread id, and a
// call session's server offers the call tools and nothing else.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createTileServer, listen, type TileTarget } from '../../../call-presence/src/tile-server.js'
import { callSessionOf, tileOfThread } from '../call-session.js'
import { createCallMcpServer, createSovereignMcpServer, type SovereignToolDeps } from './mcp-server.js'

let patched: string[]
let server: ReturnType<typeof createTileServer>
let tile: string

beforeEach(async () => {
  patched = []
  const target: TileTarget = {
    html: async () => '<p>tile</p>',
    setBody: async () => {},
    patch: async (_id, html) => (patched.push(html), true),
    reset: async () => {}
  }
  server = createTileServer(target)
  tile = `http://127.0.0.1:${await listen(server, 0)}`
})
afterEach(() => void server.close())

const threads = () => {
  const all: Record<string, { toolProfile?: string; tile?: string; archived?: boolean }> = {
    call: { toolProfile: 'call', tile },
    mute: { toolProfile: 'call' },
    ended: { toolProfile: 'call', tile, archived: true },
    custom: { toolProfile: 'custom', tile },
    plain: {}
  }
  return { get: (id: string) => all[id] }
}

async function client(config: unknown): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await (config as { instance: { connect(t: unknown): Promise<void> } }).instance.connect(b)
  const c = new Client({ name: 'test', version: '1' })
  await c.connect(a)
  return c
}
const textOf = (res: any): string => res.content.map((c: { text: string }) => c.text).join('')

describe('callSessionOf', () => {
  const deps = (profiles: Record<string, unknown>) => ({
    threads: threads(),
    toolProfiles: () => profiles as never,
    profilePrompts: () => ({ 'call:text': 'Be brief.' })
  })
  const call = { call: { tools: ['say', 'ask_presence', 'call_tile'], replyTool: 'say' } }

  it('is the profile’s call tools, and the text prompt', () => {
    expect(callSessionOf('call', deps(call))).toEqual({
      tools: ['say', 'ask_presence', 'call_tile'],
      prompt: 'Be brief.'
    })
  })

  it('has no call_tile without a tile', () => {
    expect(callSessionOf('mute', deps(call))?.tools).toEqual(['say', 'ask_presence'])
  })

  it('has say always, and leave_call only with a tile to ask', () => {
    const both = { call: ['say', 'leave_call'] }
    expect(callSessionOf('call', deps(both))?.tools).toEqual(['say', 'leave_call'])
    expect(callSessionOf('mute', deps(both))?.tools).toEqual(['say'])
  })

  it('never grants a tool outside the call tools, whatever the profile lists', () => {
    const wide = { call: ['Bash', 'ask_presence', 'read_presence', 'agents_spawn'] }
    expect(callSessionOf('call', deps(wide))?.tools).toEqual(['ask_presence', 'read_presence'])
  })

  it('fails closed: a profile with no config entry has no tools', () => {
    expect(callSessionOf('custom', deps(call))).toEqual({ tools: [], prompt: '' })
  })

  it('still restricts an ended call', () => {
    expect(callSessionOf('ended', deps(call))).toBeDefined()
  })

  it('is undefined for an ordinary thread', () => {
    expect(callSessionOf('plain', deps(call))).toBeUndefined()
    expect(callSessionOf('unknown', deps(call))).toBeUndefined()
  })

  it('reads a legacy compound session key as its thread', () => {
    expect(callSessionOf('agent:main:thread:call', deps(call))).toBeDefined()
  })
})

describe('call_tile on the Sovereign MCP server', () => {
  const full = async () =>
    client(
      createSovereignMcpServer({
        agents: {},
        callTiles: { tileOf: (id: string) => tileOfThread(threads(), id) },
        currentSessionKey: () => 'presence'
      } as unknown as SovereignToolDeps)
    )

  it('edits the tile of the named call thread', async () => {
    const c = await full()
    const res = await c.callTool({
      name: 'call_tile',
      arguments: { threadId: 'call', action: 'patch', id: 'card', html: '<div id="card">x</div>' }
    })
    expect(res.isError).toBeFalsy()
    expect(patched).toEqual(['<div id="card">x</div>'])
    const got = await c.callTool({ name: 'call_tile', arguments: { threadId: 'call', action: 'get' } })
    expect(textOf(got)).toBe('<p>tile</p>')
  })

  it.each(['mute', 'ended', 'plain', 'unknown'])('is an error for thread %s, which has no live tile', async (id) => {
    const res = await (await full()).callTool({ name: 'call_tile', arguments: { threadId: id, action: 'reset' } })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toMatch(/no video tile/)
  })

  it('reports a failed action as a tool error', async () => {
    const res = await (await full()).callTool({ name: 'call_tile', arguments: { threadId: 'call', action: 'patch' } })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toMatch(/id/)
  })
})

describe('the MCP server of a call session', () => {
  const send = vi.fn().mockResolvedValue(undefined)
  const server = async (tools: string[]) =>
    client(
      createCallMcpServer(
        {
          presenceThreadId: () => 'presence',
          history: async () => [{ role: 'assistant', content: 'hi' }],
          send,
          currentThreadId: () => 'call',
          tileOf: (id) => tileOfThread(threads(), id)
        },
        tools
      )
    )
  beforeEach(() => send.mockClear())

  it('lists exactly the given tools', async () => {
    const c = await server(['ask_presence', 'call_tile'])
    const listed = (await c.listTools()).tools
    expect(listed.map((t) => t.name).sort()).toEqual(['ask_presence', 'call_tile'])
    // Its own tile only: there is no thread to name.
    expect(Object.keys(listed.find((t) => t.name === 'call_tile')!.inputSchema.properties!)).toEqual([
      'action',
      'id',
      'html'
    ])
  })

  it.each(['sessions_send', 'agents_spawn', 'cron_create', 'read_presence', 'say'])('refuses %s', async (name) => {
    const c = await server(['ask_presence'])
    const res = await c.callTool({ name, arguments: {} }).catch((e: Error) => e)
    expect(res instanceof Error || res.isError === true).toBe(true)
    expect(send).not.toHaveBeenCalled()
  })

  it('asks the presence thread, and tells the session to say nothing until the answer comes', async () => {
    const c = await server(['say', 'ask_presence'])
    const res = await c.callTool({ name: 'ask_presence', arguments: { question: 'CI status?' } })
    expect(send).toHaveBeenCalledWith('presence', expect.stringContaining('[Call thread call asks] CI status?'))
    expect(textOf(res)).toBe('Asked. The answer arrives later as a new message. Say nothing now: call no tool.')
  })

  it('answers say, and refuses one with nothing to say', async () => {
    const c = await server(['say'])
    const said = await c.callTool({ name: 'say', arguments: { text: 'Hello.' } })
    expect(said.isError).toBeFalsy()
    expect(textOf(said)).toBe('Said.')
    expect((await c.callTool({ name: 'say', arguments: { text: ' ' } })).isError).toBe(true)
  })

  it('edits its own tile', async () => {
    const c = await server(['call_tile'])
    await c.callTool({ name: 'call_tile', arguments: { action: 'patch', id: 'card', html: '<p/>', threadId: 'other' } })
    expect(patched).toEqual(['<p/>'])
  })

  it('has no tools at all for an empty list', async () => {
    const c = await server([])
    const listed = await c.listTools().then(
      (r) => r.tools,
      () => []
    )
    expect(listed).toEqual([])
  })
})
