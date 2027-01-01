// End to end, without the live server: a local-llm session gets its MCP set from
// sessionMcpSpecs, as every harness does, and reaches the real Sovereign MCP server
// (served over HTTP as the server's bootstrap serves it, with fake deps) and a stdio
// server through ToolSearch and its own tool calls.

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createSovereignMcpServer, SUBAGENT_SOVEREIGN_TOOLS, type SovereignToolDeps } from '../mcp/mcp-server.js'
import { sessionMcpSpecs } from '../mcp/servers.js'
import { createLocalLlmBackend, type LocalLlmBackend } from './local-llm.js'
import type { LocalLlmConfig } from './config.js'
import type { CompletionResponse, InferenceClient } from './inference.js'

const NOTE_SERVER = `
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.id === undefined) return
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: {
    protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' } } })
  if (msg.method === 'tools/list') return send({ jsonrpc: '2.0', id: msg.id, result: { tools: process.env.TOOLS
    ? JSON.parse(process.env.TOOLS).map((t) => ({ ...t, inputSchema: { type: 'object', properties: {} } }))
    : [{ name: 'note_write', description: 'Write a note to the scratch pad',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } })
  if (msg.method === 'tools/call') return send({ jsonrpc: '2.0', id: msg.id, result: { content: [
    { type: 'text', text: 'noted: ' + msg.params.arguments.text + ' in ' + process.env.NOTES_DIR } ] } })
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no such method' } })
})
`

function fakeDeps(skillRoot: () => string): SovereignToolDeps {
  return {
    cron: {
      createUserMessageCron: vi.fn(),
      list: vi.fn().mockResolvedValue([{ id: 'cron-42', sessionKey: 'agent:main:thread:t1' }]),
      remove: vi.fn()
    },
    sessions: { list: vi.fn().mockResolvedValue([]), send: vi.fn(), history: vi.fn().mockResolvedValue([]) },
    agents: { list: vi.fn().mockResolvedValue([]), spawn: vi.fn(), stop: vi.fn() },
    notifications: { send: vi.fn().mockReturnValue({ id: 'n-1' }) },
    planning: { createIssue: vi.fn(), updateIssue: vi.fn() },
    orgs: { list: vi.fn().mockReturnValue([]) },
    meetings: { list: vi.fn().mockResolvedValue([]), read: vi.fn() },
    browser: { open: vi.fn(), act: vi.fn(), close: vi.fn() },
    tasks: { create: vi.fn(), update: vi.fn(), get: vi.fn(), list: vi.fn().mockResolvedValue([]) },
    currentSessionKey: () => undefined,
    // The registry knows no kind for these sessions: not Claude Code, so `skill` is served.
    skills: { roots: () => [skillRoot()], backendKindOf: () => undefined }
  } as unknown as SovereignToolDeps
}

/** Sovereign's /api/mcp and /api/mcp/subagent, as bootstrap.ts serves them. */
function sovereignServer(deps: SovereignToolDeps) {
  const transports = new Map<string, StreamableHTTPServerTransport>()
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : undefined
    const url = new URL(req.url!, 'http://localhost')
    const id = req.headers['mcp-session-id'] as string | undefined
    if (id) {
      const known = transports.get(id)
      if (known) return void known.handleRequest(req, res, body)
      return void res.writeHead(404).end()
    }
    if (body?.method !== 'initialize') return void res.writeHead(400).end()
    const caller = url.searchParams.get('session') ?? undefined
    const mcp =
      url.pathname === '/api/mcp/subagent'
        ? createSovereignMcpServer(deps, { include: SUBAGENT_SOVEREIGN_TOOLS })
        : createSovereignMcpServer(caller ? { ...deps, currentSessionKey: () => caller } : deps)
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (sid) => void transports.set(sid, transport)
    })
    await mcp.instance.connect(transport)
    await transport.handleRequest(req, res, body)
  })
  return {
    async listen() {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const text = (content: string): CompletionResponse => ({
  id: 'r',
  model: 'test-model',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }]
})
const toolCall = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  id: 'r',
  model: 'test-model',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: `call_${randomUUID()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }
        ]
      },
      finish_reason: 'tool_calls'
    }
  ]
})

type Wire = Array<{ role: string; content: string; name?: string }>
const toolNames = (call: unknown[]): string[] =>
  (
    ((call[1] as { tools?: Array<{ function: { name: string } }> })?.tools ?? []) as Array<{
      function: { name: string }
    }>
  ).map((t) => t.function.name)
const toolResults = (call: unknown[]): string[] =>
  (call[0] as Wire).filter((m) => m.role === 'tool').map((m) => m.content)

describe('local-llm session tools over MCP (e2e)', () => {
  const deps = fakeDeps(() => path.join(dir, 'skills'))
  const sovereign = sovereignServer(deps)
  let origin: string
  let dir: string
  let cwd: string
  let dataDir: string
  let backend: LocalLlmBackend | undefined

  beforeAll(async () => {
    origin = await sovereign.listen()
  })
  afterAll(() => sovereign.close())
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-e2e-')))
    cwd = path.join(dir, 'work')
    dataDir = path.join(dir, 'data')
    fs.mkdirSync(cwd)
    fs.writeFileSync(path.join(dir, 'notes.cjs'), NOTE_SERVER)
  })
  afterEach(async () => {
    await backend?.disconnect()
    backend = undefined
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /** A stdio server that lists these tools (name and description each). */
  const listing = (tools: Array<{ name: string; description: string }>) => ({
    type: 'stdio',
    command: process.execPath,
    args: [path.join(dir, 'notes.cjs')],
    env: { TOOLS: JSON.stringify(tools) }
  })

  function start(complete: ReturnType<typeof vi.fn>, more: Record<string, unknown> = {}): LocalLlmBackend {
    const client: InferenceClient = {
      complete: complete as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    const configured = {
      notes: {
        type: 'stdio',
        command: process.execPath,
        args: [path.join(dir, 'notes.cjs')],
        env: { NOTES_DIR: 'pad' }
      },
      ...more
    }
    const config: LocalLlmConfig = {
      baseUrl: 'http://127.0.0.1:1',
      model: 'test-model',
      contextWindow: 32_768,
      temperature: 0.1,
      maxTokens: 1024,
      timeoutMs: 60_000,
      reasoning: { enabled: false, effort: 'medium', maxTokens: 0 },
      toolCallFormat: 'auto',
      modelsRegistry: null,
      sandbox: { allowedCwds: [dir], bashTimeout: 5000 },
      endpoints: []
    }
    backend = createLocalLlmBackend(config, {
      dataDir,
      inferenceClient: client,
      mcpServers: (role, opts) =>
        sessionMcpSpecs(role, { configured, ...opts, origin, claudeJsonPath: path.join(dir, '.claude.json') })
    })
    return backend
  }

  const idle = (b: LocalLlmBackend, key: string) =>
    new Promise<void>((resolve) => {
      const handler = (d: Record<string, unknown>) => {
        if (d.sessionKey === key && d.status === 'idle') {
          b.off('chat.status', handler)
          resolve()
        }
      }
      b.on('chat.status', handler)
    })

  it('ToolSearch finds a Sovereign tool, the session calls it, then a stdio server tool', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(toolCall('ToolSearch', { query: 'cron list' }))
      .mockResolvedValueOnce(toolCall('mcp__sovereign__cron_list', {}))
      .mockResolvedValueOnce(toolCall('ToolSearch', { query: 'note write' }))
      .mockResolvedValueOnce(toolCall('mcp__notes__note_write', { text: 'hello' }))
      .mockResolvedValueOnce(text('done'))
    const b = start(complete)
    const key = await b.createSession('t', { cwd })
    const done = idle(b, key)
    // A message that names no tool: the model finds them with ToolSearch.
    await b.sendMessage(key, 'go ahead')
    await done

    const calls = complete.mock.calls
    expect(calls).toHaveLength(5)
    // Before the search only the core tools go on the wire; after it, the found tool does too.
    expect(toolNames(calls[0])).not.toContain('mcp__sovereign__cron_list')
    expect(toolNames(calls[1])).toContain('mcp__sovereign__cron_list')
    expect(toolResults(calls[1])[0]).toContain('## mcp__sovereign__cron_list')
    expect(toolResults(calls[2]).slice(-1)[0]).toContain('cron-42')
    expect(deps.cron.list).toHaveBeenCalled()
    expect(toolNames(calls[3])).toContain('mcp__notes__note_write')
    expect(toolResults(calls[4]).slice(-1)[0]).toBe('noted: hello in pad')

    const status = await b.getMcpStatus!(key)
    expect(status).toEqual([
      { name: 'notes', status: 'connected' },
      { name: 'sovereign', status: 'connected' }
    ])
    // The system prompt names what ToolSearch can find.
    const system = (calls[0][0] as Wire)[0].content
    expect(system).toContain('- Sovereign (')
    expect(system).toContain('- notes (MCP server)')
  })

  it('loads the tools a user message asks for at turn start, appended, and none for small talk', async () => {
    // Stand-ins for the code search servers, with their real tool descriptions.
    const code = {
      semble: listing([
        {
          name: 'search',
          description:
            'Search once with a focused query describing what the code does or its name. Write queries using function/class names or behavior descriptions, not error messages. Returns file paths and line numbers — navigate directly there, do not repeat the search.'
        },
        {
          name: 'find_related',
          description:
            'Find code similar to a known location. Useful for discovering all implementations of an interface, all callers of a function, or all tests for a class.'
        }
      ]),
      codegraph: listing([
        {
          name: 'codegraph_explore',
          description:
            'Returns the verbatim source of the relevant symbols grouped by file in one capped call, plus the call path among them. Query can be a natural-language question or a bag of symbol/file names.'
        }
      ])
    }
    const complete = vi.fn().mockResolvedValue(text('ok'))
    const b = start(complete, code)
    const key = await b.createSession('t', { cwd })
    const tools: string[][] = []
    const ask = async (message: string) => {
      const done = idle(b, key)
      await b.sendMessage(key, message)
      await done
      tools.push(toolNames(complete.mock.calls[complete.mock.calls.length - 1]))
    }
    const core = ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'LS', 'ToolSearch']

    await ask('hello')
    expect(tools[0].filter((t) => !core.includes(t))).toEqual([])
    await ask('schedule a reminder tomorrow at 9')
    expect(tools[1]).toContain('mcp__sovereign__cron_create')
    await ask('what tasks are open')
    expect(tools[2]).toContain('mcp__sovereign__task_list')
    await ask('search the code for the config loader')
    expect(tools[3].some((t) => t === 'mcp__semble__search' || t === 'mcp__codegraph__codegraph_explore')).toBe(true)
    await ask('thanks, that is all')
    // Each request carries the one before it at its start: loaded tools only append.
    for (let i = 1; i < tools.length; i++) expect(tools[i].slice(0, tools[i - 1].length)).toEqual(tools[i - 1])
    expect(tools[4]).toEqual(tools[3])
    console.log(`[turn-load] loaded: ${tools[4].filter((t) => !core.includes(t)).join(', ')}`)
  })

  it('a local session lists and loads a skill through the Sovereign skill tool', async () => {
    fs.mkdirSync(path.join(dir, 'skills', 'greet'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'skills', 'greet', 'SKILL.md'),
      '---\nname: greet\ndescription: Greet the user by name.\n---\nSay hello, then read names.txt.\n'
    )
    const complete = vi
      .fn()
      .mockResolvedValueOnce(toolCall('ToolSearch', { query: 'load a skill' }))
      .mockResolvedValueOnce(toolCall('mcp__sovereign__skill', {}))
      .mockResolvedValueOnce(toolCall('mcp__sovereign__skill', { name: 'greet' }))
      .mockResolvedValueOnce(text('done'))
    const b = start(complete)
    const key = await b.createSession('t', { cwd })
    const done = idle(b, key)
    await b.sendMessage(key, 'greet me')
    await done

    const calls = complete.mock.calls
    expect(calls).toHaveLength(4)
    expect(toolResults(calls[1])[0]).toContain('## mcp__sovereign__skill')
    expect(toolResults(calls[2]).slice(-1)[0]).toBe('- greet: Greet the user by name.')
    expect(toolResults(calls[3]).slice(-1)[0]).toBe(
      `# Skill: greet\nBase directory: ${path.join(dir, 'skills', 'greet')}\n\nSay hello, then read names.txt.`
    )
  })

  it('each session acts as itself: two sessions at once, each with its own key', async () => {
    let releaseA: ((r: CompletionResponse) => void) | undefined
    const complete = vi
      .fn()
      .mockImplementationOnce(() => new Promise<CompletionResponse>((resolve) => (releaseA = resolve)))
      .mockResolvedValue(text('done'))
    const b = start(complete)
    const keyA = await b.createSession('A', { cwd })
    const keyB = await b.createSession('B', { cwd })
    const doneA = idle(b, keyA)
    await b.sendMessage(keyA, 'notify me')
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1))
    // B's turn runs while A waits for its completion.
    await b.sendMessage(keyB, 'something else')
    await new Promise((r) => setTimeout(r, 20))
    complete.mockResolvedValueOnce(text('sent'))
    releaseA!(toolCall('mcp__sovereign__notifications_send', { title: 'hi' }))
    await doneA
    expect(deps.notifications.send).toHaveBeenCalledWith(expect.objectContaining({ title: 'hi', sessionKey: keyA }))
  })

  it('a subagent session gets the subagent set: the narrow Sovereign endpoint', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce(toolCall('ToolSearch', { query: 'cron browser' }))
      .mockResolvedValueOnce(text('done'))
    const b = start(complete)
    const parent = await b.createSession('parent', { cwd })
    const done = new Promise<string>((resolve) => {
      b.on('subagent.completed', (d: Record<string, unknown>) => resolve(String(d.childKey)))
    })
    await b.spawnSubagent!(parent, { task: 'look around', label: 'child' })
    const child = await done
    const found = toolResults(complete.mock.calls[1])[0]
    expect(found).toContain('mcp__sovereign__browser_open')
    expect(found).not.toContain('cron')
    // The stdio server "notes" is not one of the subagent servers, and the run's own
    // connection is closed once the run is over: it takes no more messages.
    expect(await b.getMcpStatus!(child)).toEqual([{ name: 'sovereign', status: 'disconnected' }])
  })
})
