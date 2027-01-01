// The local-llm MCP client against real servers: a Streamable HTTP server shaped like
// Sovereign's /api/mcp (a new server per initialize, 404 for an unknown session) and a
// stdio server written as a script.

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createMcpClientPool, type McpClientPool } from './mcp-client.js'

/** An HTTP MCP server that answers like Sovereign's: one McpServer per initialize. */
function httpServer() {
  const transports = new Map<string, StreamableHTTPServerTransport>()
  const state = { inits: 0, callers: [] as Array<string | null>, drops: 0 }
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : undefined
    const id = req.headers['mcp-session-id'] as string | undefined
    // The server takes the call, then its socket dies before it answers: the tool ran.
    if (body?.method === 'tools/call' && body.params?.name === 'drop') {
      state.drops++
      return void req.socket.destroy()
    }
    if (id) {
      const known = transports.get(id)
      if (known) return void known.handleRequest(req, res, body)
      res.writeHead(404, { 'content-type': 'application/json' })
      return void res.end(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null })
      )
    }
    if (body?.method !== 'initialize') return void res.writeHead(400).end()
    state.inits++
    const caller = new URL(req.url!, 'http://localhost').searchParams.get('session')
    state.callers.push(caller)
    const mcp = new McpServer({ name: 'test', version: '1' })
    mcp.registerTool(
      'echo',
      { description: 'Echo the text back', inputSchema: { text: z.string() } },
      async ({ text }) => ({
        content: [{ type: 'text', text: `echo: ${text}` }]
      })
    )
    mcp.registerTool('whoami', { description: 'Name the caller' }, async () => ({
      content: [{ type: 'text', text: `caller=${caller}` }]
    }))
    mcp.registerTool('fails', { description: 'Always fails' }, async () => ({
      isError: true,
      content: [{ type: 'text', text: 'it broke' }]
    }))
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (sid) => void transports.set(sid, transport)
    })
    await mcp.connect(transport)
    await transport.handleRequest(req, res, body)
  })
  return {
    state,
    /** Forget every session, as a restarted server does. */
    forget: () => transports.clear(),
    async listen() {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

/** A stdio MCP server in plain newline-delimited JSON-RPC, with no dependencies. */
const STDIO_SERVER = `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'script', version: '1' } } })
  }
  if (msg.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [
      { name: 'pid', description: 'The server process id and its MARK env', inputSchema: { type: 'object', properties: {} } }
    ] } })
  }
  if (msg.method === 'tools/call' && msg.params.name === 'exit') {
    if (process.env.EXIT_LOG) require('node:fs').appendFileSync(process.env.EXIT_LOG, 'exit\\n')
    process.exit(0)
  }
  if (msg.method === 'tools/call') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { content: [
      { type: 'text', text: 'pid=' + process.pid + ' mark=' + process.env.MARK }
    ] } })
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no such method' } })
})
`

describe('local-llm MCP client', () => {
  const http1 = httpServer()
  let origin: string
  let dir: string
  let script: string
  let pool: McpClientPool

  beforeAll(async () => {
    origin = await http1.listen()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-client-'))
    script = path.join(dir, 'server.cjs')
    fs.writeFileSync(script, STDIO_SERVER)
  })
  afterAll(async () => {
    await http1.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  afterEach(async () => {
    await pool?.close()
  })

  it('lists an HTTP server as mcp__<server>__<tool> and calls it with the session key', async () => {
    pool = createMcpClientPool()
    const set = pool.toolSet({ sovereign: { type: 'http', url: `${origin}/api/mcp?session=thread-7` } })
    const { schemas, errors } = await set.list()
    expect(errors).toEqual({})
    expect(schemas.map((s) => s.function.name).sort()).toEqual([
      'mcp__sovereign__echo',
      'mcp__sovereign__fails',
      'mcp__sovereign__whoami'
    ])
    const echo = schemas.find((s) => s.function.name === 'mcp__sovereign__echo')!
    expect(echo.function.description).toBe('Echo the text back')
    expect((echo.function.parameters as any).properties.text.type).toBe('string')

    expect(set.owns('mcp__sovereign__echo')).toBe(true)
    expect(set.owns('mcp__other__echo')).toBe(false)
    expect(set.owns('Read')).toBe(false)
    expect(await set.call('mcp__sovereign__echo', { text: 'hi' })).toEqual({ content: 'echo: hi' })
    expect(await set.call('mcp__sovereign__whoami', {})).toEqual({ content: 'caller=thread-7' })
  })

  it('connects lazily: a call with no list first still works', async () => {
    pool = createMcpClientPool()
    const before = http1.state.inits
    const set = pool.toolSet({ sovereign: { type: 'http', url: `${origin}/api/mcp` } })
    expect(http1.state.inits).toBe(before)
    expect(await set.call('mcp__sovereign__echo', { text: 'x' })).toEqual({ content: 'echo: x' })
    expect(http1.state.inits).toBe(before + 1)
  })

  it('a tool error comes back as the error, not as content', async () => {
    pool = createMcpClientPool()
    const set = pool.toolSet({ sovereign: { type: 'http', url: `${origin}/api/mcp` } })
    expect(await set.call('mcp__sovereign__fails', {})).toEqual({ content: '', error: 'it broke' })
  })

  it('reconnects once when the server has forgotten the session (404)', async () => {
    pool = createMcpClientPool()
    const set = pool.toolSet({ sovereign: { type: 'http', url: `${origin}/api/mcp?session=k` } })
    expect(await set.call('mcp__sovereign__whoami', {})).toEqual({ content: 'caller=k' })
    const before = http1.state.inits
    http1.forget()
    expect(await set.call('mcp__sovereign__whoami', {})).toEqual({ content: 'caller=k' })
    expect(http1.state.inits).toBe(before + 1)
  })

  it('a connection cut after the server took the call fails once, with no retry', async () => {
    pool = createMcpClientPool()
    const set = pool.toolSet({ sovereign: { type: 'http', url: `${origin}/api/mcp?session=d` } })
    expect(await set.call('mcp__sovereign__echo', { text: 'up' })).toEqual({ content: 'echo: up' })
    const before = http1.state.drops
    const res = await set.call('mcp__sovereign__drop', {})
    expect(res.error).toBeTruthy()
    expect(http1.state.drops).toBe(before + 1)
    // The connection still works for the next call.
    expect(await set.call('mcp__sovereign__echo', { text: 'again' })).toEqual({ content: 'echo: again' })
  })

  it('an HTTP server per tool set, so each session keeps its own key', async () => {
    pool = createMcpClientPool()
    const a = pool.toolSet({ sovereign: { type: 'http', url: `${origin}/api/mcp?session=a` } })
    const b = pool.toolSet({ sovereign: { type: 'http', url: `${origin}/api/mcp?session=b` } })
    expect(await a.call('mcp__sovereign__whoami', {})).toEqual({ content: 'caller=a' })
    expect(await b.call('mcp__sovereign__whoami', {})).toEqual({ content: 'caller=b' })
  })

  it('a stdio server gets its env and is shared by every tool set with the same spec', async () => {
    pool = createMcpClientPool()
    const spec = { type: 'stdio' as const, command: process.execPath, args: [script], env: { MARK: 'm1' } }
    const a = pool.toolSet({ code: spec })
    const b = pool.toolSet({ code: { ...spec } })
    const other = pool.toolSet({ code: { ...spec, env: { MARK: 'm2' } } })
    expect((await a.list()).schemas.map((s) => s.function.name)).toEqual(['mcp__code__pid'])
    const ra = (await a.call('mcp__code__pid', {})).content
    const rb = (await b.call('mcp__code__pid', {})).content
    const ro = (await other.call('mcp__code__pid', {})).content
    expect(ra).toMatch(/^pid=\d+ mark=m1$/)
    expect(rb).toBe(ra)
    expect(ro).toMatch(/mark=m2$/)
    expect(ro).not.toBe(ra)
    // Closing one session's set leaves the shared process to the others.
    await a.close()
    expect((await b.call('mcp__code__pid', {})).content).toBe(ra)
  })

  it('a server that cannot start is named in errors, and its calls fail with the reason', async () => {
    pool = createMcpClientPool()
    const set = pool.toolSet({
      sovereign: { type: 'http', url: `${origin}/api/mcp` },
      broken: { type: 'stdio', command: path.join(dir, 'no-such-binary'), args: [], env: {} }
    })
    const { schemas, errors } = await set.list()
    expect(schemas.some((s) => s.function.name === 'mcp__sovereign__echo')).toBe(true)
    expect(Object.keys(errors)).toEqual(['broken'])
    const result = await set.call('mcp__broken__anything', {})
    expect(result.error).toContain('broken')
  })

  it('an unknown tool on a known server is an error', async () => {
    pool = createMcpClientPool()
    const set = pool.toolSet({ sovereign: { type: 'http', url: `${origin}/api/mcp` } })
    const result = await set.call('mcp__sovereign__nope', {})
    expect(result.error).toBeTruthy()
  })
})

describe('local-llm MCP client: status and reconnect', () => {
  const http2 = httpServer()
  let origin: string
  let dir: string
  let script: string
  let pool: McpClientPool

  beforeAll(async () => {
    origin = await http2.listen()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-client-'))
    script = path.join(dir, 'server.cjs')
    fs.writeFileSync(script, STDIO_SERVER)
  })
  afterAll(async () => {
    await http2.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  afterEach(async () => {
    await pool?.close()
  })

  it('status names each server connected or not, with the connect failure', async () => {
    pool = createMcpClientPool()
    const set = pool.toolSet({
      sovereign: { type: 'http', url: `${origin}/api/mcp` },
      broken: { type: 'stdio', command: path.join(dir, 'no-such-binary'), args: [], env: {} }
    })
    expect(set.status()).toEqual([
      { name: 'sovereign', status: 'disconnected' },
      { name: 'broken', status: 'disconnected' }
    ])
    await set.list()
    const [sovereign, broken] = set.status()
    expect(sovereign).toEqual({ name: 'sovereign', status: 'connected' })
    expect(broken.status).toBe('disconnected')
    expect(broken.error).toContain('broken did not connect')
  })

  it('reconnect reopens every connection and names the ones that failed', async () => {
    pool = createMcpClientPool()
    const set = pool.toolSet({
      sovereign: { type: 'http', url: `${origin}/api/mcp?session=r` },
      broken: { type: 'stdio', command: path.join(dir, 'no-such-binary'), args: [], env: {} }
    })
    await set.list()
    const before = http2.state.inits
    expect(await set.reconnect()).toEqual({ reconnected: ['sovereign'], failed: ['broken'] })
    expect(http2.state.inits).toBe(before + 1)
    expect(await set.call('mcp__sovereign__whoami', {})).toEqual({ content: 'caller=r' })
    // No second initialize: the call used the reopened connection.
    expect(http2.state.inits).toBe(before + 1)
  })

  it('a stdio server that exits mid-call fails that call once, and starts again on the next', async () => {
    pool = createMcpClientPool()
    const log = path.join(dir, 'exits.log')
    const set = pool.toolSet({
      code: { type: 'stdio', command: process.execPath, args: [script], env: { EXIT_LOG: log } }
    })
    const first = (await set.call('mcp__code__pid', {})).content
    const exited = await set.call('mcp__code__exit', {})
    expect(exited.error).toMatch(/^code: /)
    // The tool may have run before the process died: it is not run again.
    expect(fs.readFileSync(log, 'utf-8')).toBe('exit\n')
    const second = (await set.call('mcp__code__pid', {})).content
    expect(second).toMatch(/^pid=\d+/)
    expect(second).not.toBe(first)
  })
})
