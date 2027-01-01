// The local-llm harness's MCP client. A session gets the same MCP set as every other
// harness (mcp/servers.ts, sessionMcpSpecs) and reaches it through the SDK's Client:
//
// - A stdio server runs once per pool (one per backend process) and is shared by every
//   session whose spec is the same. The code server's spec holds the edit roots, so
//   there is one per edit root.
// - An HTTP server connects per tool set (one per session): the sovereign URL holds the
//   session key, and the server binds its tools to it at initialize.
// - Nothing connects until a session lists its tools (its first user turn, or ToolSearch)
//   or calls one.
// - A call that finds the connection gone before the tool ran (the server forgot the
//   session and answers 404) reconnects once and tries again. One cut
//   off mid-call (a process that exited) fails; the next call starts the server again.
//
// Tools are named `mcp__<server>__<tool>`, as Claude Code names them.

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpServerSpec } from '../../mcp/servers.js'
import type { ToolSchema } from '../inference.js'
import type { ToolResult } from './index.js'

const CONNECT_TIMEOUT_MS = 30_000
/** A server that failed to connect is not tried again for this long. */
const RETRY_AFTER_MS = 60_000
/** Tool calls may run long (a subagent, a browser step); the SDK default is 60 s. */
const CALL_TIMEOUT_MS = 10 * 60_000
const STDERR_TAIL_CHARS = 2_000

export const mcpToolName = (server: string, tool: string) => `mcp__${server}__${tool}`

export interface McpToolSet {
  /** The server names of the set. */
  readonly servers: string[]
  /** Connects every server not yet connected and returns their tools. A server that
   *  cannot connect is named in `errors` with the reason; the others still list. */
  list(): Promise<{ schemas: ToolSchema[]; errors: Record<string, string> }>
  /** True for an `mcp__<server>__…` name of a server in this set. */
  owns(name: string): boolean
  call(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>
  /** Each server: connected, or not (with the last connect failure). */
  status(): Array<{ name: string; status: 'connected' | 'disconnected'; error?: string }>
  /** Drops and reopens every connection of the set. */
  reconnect(): Promise<{ reconnected: string[]; failed: string[] }>
  /** Closes the set's own (HTTP) connections. Shared stdio servers stay for the pool. */
  close(): Promise<void>
}

export interface McpClientPool {
  toolSet(servers: Record<string, McpServerSpec>): McpToolSet
  /** Closes every connection, shared ones included. */
  close(): Promise<void>
}

/** One server connection: connects on first use, reconnects after `reset`. */
class Connection {
  private client?: Promise<Client>
  /** The connected client, once `client` has resolved. */
  private live?: Client
  private tools?: Promise<Tool[]>
  private failure?: { at: number; message: string }
  private stderrTail = ''

  private readonly name: string
  private readonly spec: McpServerSpec

  constructor(name: string, spec: McpServerSpec) {
    this.name = name
    this.spec = spec
  }

  connect(): Promise<Client> {
    if (this.client) return this.client
    if (this.failure && Date.now() - this.failure.at < RETRY_AFTER_MS) {
      return Promise.reject(new Error(this.failure.message))
    }
    const attempt = this.open()
    this.client = attempt
    attempt.then(
      () => (this.failure = undefined),
      (err: Error) => {
        if (this.client === attempt) this.client = undefined
        this.failure = { at: Date.now(), message: err.message }
      }
    )
    return attempt
  }

  private async open(): Promise<Client> {
    const client = new Client({ name: 'sovereign-local-llm', version: '1.0.0' })
    const transport =
      this.spec.type === 'http'
        ? new StreamableHTTPClientTransport(new URL(this.spec.url), { requestInit: { headers: this.spec.headers } })
        : this.stdioTransport(this.spec)
    client.onclose = () => {
      // The process exited or the transport closed: the next use reconnects.
      if (this.live === client) {
        this.live = this.client = this.tools = undefined
      }
    }
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        client.connect(transport),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer in ${CONNECT_TIMEOUT_MS / 1000} s`)), CONNECT_TIMEOUT_MS)
        })
      ])
      this.live = client
      return client
    } catch (err) {
      await client.close().catch(() => {})
      const tail = this.stderrTail.trim()
      throw new Error(`${this.name} did not connect: ${(err as Error).message}${tail ? `\n${tail}` : ''}`)
    } finally {
      clearTimeout(timer)
    }
  }

  private stdioTransport(spec: Extract<McpServerSpec, { type: 'stdio' }>): StdioClientTransport {
    // The whole environment, as Claude Code gives its servers, not the SDK's safe subset.
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries({ ...process.env, ...spec.env })) if (v !== undefined) env[k] = v
    const transport = new StdioClientTransport({ command: spec.command, args: spec.args, env, stderr: 'pipe' })
    transport.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-STDERR_TAIL_CHARS)
    })
    return transport
  }

  listTools(): Promise<Tool[]> {
    if (this.tools) return this.tools
    const listing = (async () => {
      const client = await this.connect()
      const tools: Tool[] = []
      let cursor: string | undefined
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined)
        tools.push(...page.tools)
        cursor = page.nextCursor
      } while (cursor)
      return tools
    })()
    this.tools = listing
    listing.catch(() => {
      if (this.tools === listing) this.tools = undefined
    })
    return listing
  }

  async callTool(tool: string, input: Record<string, unknown>, signal?: AbortSignal) {
    const client = await this.connect()
    return client.callTool({ name: tool, arguments: input }, undefined, {
      signal,
      timeout: CALL_TIMEOUT_MS,
      resetTimeoutOnProgress: true
    })
  }

  get connected(): boolean {
    return this.live !== undefined
  }

  get lastError(): string | undefined {
    return this.failure?.message
  }

  /** Drops the connection so the next use opens a new one. */
  async reset(): Promise<void> {
    const client = this.client
    this.live = this.client = undefined
    this.tools = undefined
    this.failure = undefined
    await client?.then((c) => c.close()).catch(() => {})
  }

  close = () => this.reset()
}

/** The connection was gone before the call reached the server, so the tool did not run and
 *  one reconnect and retry is safe: the server forgot the session (404), or the client had no
 *  connection. A failed fetch is not retried: the socket may have died after the server took
 *  the call, and a refused one fails again until the server is back (then it answers 404).
 *  A connection that closed mid-call (a stdio process that exited, a 5xx) may have run the
 *  tool: no retry, though the next call reconnects. */
function callNeverRan(err: unknown): boolean {
  if (err instanceof StreamableHTTPError) return err.code === 404
  return err instanceof Error && /not connected/i.test(err.message)
}

function render(result: Record<string, unknown>): ToolResult {
  if ('toolResult' in result) return { content: JSON.stringify(result.toolResult) }
  const parts = ((result.content as Array<Record<string, any>>) ?? []).map((part) => {
    switch (part.type) {
      case 'text':
        return part.text as string
      case 'resource':
        return typeof part.resource?.text === 'string' ? part.resource.text : `[resource ${part.resource?.uri}]`
      case 'resource_link':
        return `[resource ${part.uri}]`
      default:
        return `[${part.type} ${part.mimeType ?? ''}]`.replace(' ]', ']')
    }
  })
  let text = parts.join('\n')
  if (!text && result.structuredContent !== undefined) text = JSON.stringify(result.structuredContent)
  return result.isError ? { content: '', error: text || 'the tool failed' } : { content: text }
}

const stdioKey = (spec: Extract<McpServerSpec, { type: 'stdio' }>) =>
  JSON.stringify([spec.command, spec.args, Object.entries(spec.env).sort()])

export function createMcpClientPool(): McpClientPool {
  const shared = new Map<string, Connection>()
  const sets = new Set<McpToolSet>()

  function toolSet(servers: Record<string, McpServerSpec>): McpToolSet {
    const own: Connection[] = []
    const conns = new Map<string, Connection>()
    for (const [name, spec] of Object.entries(servers)) {
      if (spec.type === 'stdio') {
        const key = stdioKey(spec)
        if (!shared.has(key)) shared.set(key, new Connection(name, spec))
        conns.set(name, shared.get(key)!)
      } else {
        const conn = new Connection(name, spec)
        own.push(conn)
        conns.set(name, conn)
      }
    }

    const parse = (name: string): { server: string; tool: string } | undefined => {
      for (const server of conns.keys()) {
        const prefix = mcpToolName(server, '')
        if (name.startsWith(prefix) && name.length > prefix.length) return { server, tool: name.slice(prefix.length) }
      }
      return undefined
    }

    const set: McpToolSet = {
      servers: [...conns.keys()],
      async list() {
        const names = [...conns.keys()]
        const listed = await Promise.allSettled(names.map((n) => conns.get(n)!.listTools()))
        const schemas: ToolSchema[] = []
        const errors: Record<string, string> = {}
        listed.forEach((r, i) => {
          const server = names[i]
          if (r.status === 'rejected') return void (errors[server] = (r.reason as Error).message)
          for (const tool of r.value) {
            schemas.push({
              type: 'function',
              function: {
                name: mcpToolName(server, tool.name),
                description: tool.description ?? tool.title ?? tool.name,
                parameters: tool.inputSchema as Record<string, unknown>
              }
            })
          }
        })
        return { schemas, errors }
      },
      owns: (name) => parse(name) !== undefined,
      async call(name, input, signal) {
        const target = parse(name)
        if (!target) return { content: '', error: `no MCP server in this session serves ${name}` }
        const conn = conns.get(target.server)!
        try {
          try {
            return render(await conn.callTool(target.tool, input, signal))
          } catch (err) {
            if (signal?.aborted || !callNeverRan(err)) throw err
            await conn.reset()
            return render(await conn.callTool(target.tool, input, signal))
          }
        } catch (err) {
          const message = (err as Error).message
          return { content: '', error: message.startsWith(target.server) ? message : `${target.server}: ${message}` }
        }
      },
      status: () =>
        [...conns].map(([name, c]) => ({
          name,
          status: c.connected ? ('connected' as const) : ('disconnected' as const),
          ...(c.lastError ? { error: c.lastError } : {})
        })),
      async reconnect() {
        const reconnected: string[] = []
        const failed: string[] = []
        for (const [name, c] of conns) {
          await c.reset()
          await c.connect().then(
            () => reconnected.push(name),
            () => failed.push(name)
          )
        }
        return { reconnected, failed }
      },
      async close() {
        sets.delete(set)
        await Promise.all(own.map((c) => c.close()))
      }
    }
    sets.add(set)
    return set
  }

  return {
    toolSet,
    async close() {
      await Promise.all([...sets].map((s) => s.close()))
      await Promise.all([...shared.values()].map((c) => c.close()))
      shared.clear()
    }
  }
}
