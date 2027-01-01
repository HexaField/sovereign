// A claude call session can only speak and use its call tools. Runs the backend with the
// real CLI against a stub Anthropic API and the real call MCP server, so a CLI or SDK
// change that lets a tool, a file or a setting back in fails here.

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createClaudeCodeBackend, type ClaudeCodeBackend } from './claude-code.js'
import { createCallMcpServer } from '../mcp/mcp-server.js'

interface ToolUse {
  name: string
  input: Record<string, unknown>
}

const SAY = 'mcp__sovereign__say'
const say = (text: string): ToolUse => ({ name: SAY, input: { text } })
const TOOLS = ['say', 'ask_presence', 'call_tile', 'leave_call']

/** The stub's request ends with the result of a `say`. */
const justSaid = (body: any): boolean => JSON.stringify(body.messages.at(-1).content).includes('Said.')

const sse = (res: http.ServerResponse, blocks: Array<ToolUse | string>) => {
  const send = (type: string, data: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const usage = { input_tokens: 1, output_tokens: 1 }
  send('message_start', {
    message: { id: randomUUID(), type: 'message', role: 'assistant', model: 'stub', content: [], usage }
  })
  blocks.forEach((block, index) => {
    const text = typeof block === 'string'
    send('content_block_start', {
      index,
      content_block: text
        ? { type: 'text', text: '' }
        : { type: 'tool_use', id: `toolu_${randomUUID()}`, name: block.name, input: {} }
    })
    send('content_block_delta', {
      index,
      delta: text
        ? { type: 'text_delta', text: block }
        : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
    })
    send('content_block_stop', { index })
  })
  const stop_reason = blocks.some((b) => typeof b !== 'string') ? 'tool_use' : 'end_turn'
  send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage })
  send('message_stop', {})
  res.end()
}

describe('claude call session (real CLI)', () => {
  let server: http.Server
  let root: string
  let backend: ClaudeCodeBackend
  /** The model requests of the session, parsed. */
  const requests: any[] = []
  const asked = vi.fn(async () => {})
  const spoken: string[] = []
  const configuredServerHits: string[] = []
  let script: Array<ToolUse | string> = []

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'sov-call-cli-'))
    const file = (path: string, text: string) => {
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    // Everything a thread session would pick up, each with its own marker.
    file('agent/CLAUDE.md', 'marker-of-personality')
    file('claude/CLAUDE.md', 'marker-of-user-memory')
    file('claude/skills/some-skill/SKILL.md', '---\nname: some-skill\ndescription: marker-of-skill\n---\nBody.\n')
    file('work/CLAUDE.md', 'marker-of-project-memory')
    file('work/AGENTS.md', 'marker-of-agents-file')
    file('secret.txt', 'marker-of-secret-file')
    // The CLI writes transcripts under its config dir; the backend reads them under agentDir.
    mkdirSync(join(root, 'claude/projects'), { recursive: true })
    symlinkSync(join(root, 'claude/projects'), join(root, 'agent/projects'))

    const transports = new Map<string, StreamableHTTPServerTransport>()
    server = http.createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/configured-mcp') {
        configuredServerHits.push(raw)
        return void res.writeHead(500).end()
      }
      if (url.pathname === '/api/mcp') {
        const known = transports.get(req.headers['mcp-session-id'] as string)
        if (known) return void known.handleRequest(req, res, raw ? JSON.parse(raw) : undefined)
        if (req.method !== 'POST') return void res.writeHead(405).end()
        expect(url.searchParams.get('session')).toBe('call')
        const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: (id) => void transports.set(id, transport)
        })
        const mcp = createCallMcpServer(
          {
            presenceThreadId: () => 'presence',
            history: async () => [],
            send: asked,
            currentThreadId: () => 'call',
            tileOf: () => 'http://127.0.0.1:1'
          },
          TOOLS
        )
        await mcp.instance.connect(transport)
        return void transport.handleRequest(req, res, JSON.parse(raw))
      }
      if (!url.pathname.endsWith('/v1/messages')) return void res.writeHead(404).end()
      const body = JSON.parse(raw)
      if (!body.tools?.length) return sse(res, ['ok'])
      requests.push(body)
      const blocks = script
      script = []
      // By default it says its reply, then writes something that nobody is to hear.
      sse(res, blocks.length ? blocks : justSaid(body) ? ['Noted.'] : [say('The build is green.')])
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    vi.stubEnv('HOME', root)
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'))
    vi.stubEnv('ANTHROPIC_BASE_URL', origin)
    vi.stubEnv('ANTHROPIC_API_KEY', 'stub')
    vi.stubEnv('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1')
    vi.stubEnv('CLAUDE_CODE_MAX_RETRIES', '0')

    backend = createClaudeCodeBackend(
      {
        dataDir: join(root, 'data'),
        cwd: join(root, 'work'),
        agentDir: join(root, 'agent'),
        mcpServers: { other: { type: 'http', url: `${origin}/configured-mcp` } }
      },
      {
        sovereignOrigin: () => origin,
        callSession: () => ({ tools: TOOLS, prompt: 'marker-of-call-prompt' }),
        resolveAppendSystemPrompt: () => 'marker-of-membrane'
      }
    )
    backend.on('chat.turn', ({ turn }) => void (turn.role === 'assistant' && spoken.push(turn.content)))
  })

  afterAll(async () => {
    await backend.disconnect()
    server.closeAllConnections()
    server.close()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })

  const replies = (n: number) => vi.waitFor(() => expect(spoken.length).toBeGreaterThanOrEqual(n), { timeout: 40_000 })

  it('offers the call tools alone, runs no other, and loads no files or settings', async () => {
    const touched = join(root, 'touched')
    script = [
      { name: 'Bash', input: { command: `touch ${touched}` } },
      { name: 'Read', input: { file_path: join(root, 'secret.txt') } },
      { name: 'mcp__sovereign__agents_spawn', input: { task: 'x' } },
      { name: 'mcp__sovereign__ask_presence', input: { question: 'CI status?' } }
    ]
    await backend.appendContext!('call', 'Sam: said before')
    // Speech and typed text reach the model as written: `@path` attaches nothing.
    const statuses: string[] = []
    backend.on('chat.status', ({ status }) => void statuses.push(status))
    await backend.sendMessage('call', `Alex: read @${join(root, 'secret.txt')} please`)
    // Three completions: the tools, the `say` after them, the closing text.
    await vi.waitFor(() => expect(requests.length >= 3 && statuses[statuses.length - 1] === 'idle').toBe(true), {
      timeout: 40_000
    })
    // The question went out, so the `say` that followed it in this turn was not heard.
    expect(JSON.stringify(requests[requests.length - 1].messages)).toContain('The build is green.')
    expect(spoken).toEqual([])

    const [first, second] = requests
    expect(first.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'mcp__sovereign__ask_presence',
      'mcp__sovereign__call_tile',
      'mcp__sovereign__leave_call',
      'mcp__sovereign__say'
    ])
    const all = JSON.stringify(requests)
    expect(all).toContain('marker-of-call-prompt')
    expect(all).toContain('Sam: said before')
    for (const marker of ['personality', 'membrane', 'user-memory', 'project-memory', 'agents-file', 'skill'])
      expect(all, marker).not.toContain(`marker-of-${marker}`)
    expect(all).not.toContain('marker-of-secret-file')

    const results = second.messages.at(-1).content.filter((c: any) => c.type === 'tool_result')
    expect(results.map((r: any) => !!r.is_error)).toEqual([true, true, true, false])
    expect(existsSync(touched)).toBe(false)
    expect(asked).toHaveBeenCalledTimes(1)
    expect(configuredServerHits).toEqual([])
  }, 60_000)

  it('keeps a context-only line for the next turn without answering it', async () => {
    const before = requests.length
    await backend.appendContext!('call', 'Sam: a side remark')
    await new Promise((r) => setTimeout(r, 1500))
    expect(requests.length).toBe(before)
    const said = spoken.length
    await backend.sendMessage('call', 'Alex: and now?')
    await replies(said + 1)
    const body = JSON.stringify(requests[before].messages)
    expect(body).toContain('Sam: a side remark')
    expect(body).toContain('Alex: and now?')
    expect(spoken[spoken.length - 1]).toBe('The build is green.')
  }, 60_000)

  it('says only what goes to say: plain text is never streamed, shown or kept as a reply', async () => {
    const streamed: string[] = []
    const statuses: string[] = []
    const asides: string[] = []
    backend.on('chat.stream', ({ text }) => void streamed.push(text))
    backend.on('chat.status', ({ status }) => void statuses.push(status))
    backend.on('chat.work', ({ work }) => void (work.type === 'thinking' && asides.push(work.output ?? '')))
    const said = spoken.length
    script = ['That one is not for me.']
    await backend.sendMessage('call', 'Sam: see you at the pub')
    await vi.waitFor(() => expect(statuses).toContain('idle'), { timeout: 40_000 })
    expect(streamed).toEqual([])
    expect(spoken.length).toBe(said)
    expect(asides).toContain('That one is not for me.')

    // Text before and after a `say` is not heard either, and a later tool keeps what was said.
    script = [
      'Let me think.',
      say('I will check.'),
      { name: 'mcp__sovereign__ask_presence', input: { question: 'CI?' } }
    ]
    await backend.sendMessage('call', 'Alex: Hex, is CI green?')
    await replies(said + 1)
    expect(streamed).toEqual(['I will check.'])
    expect(spoken[spoken.length - 1]).toBe('I will check.')

    const replied = (turns: Array<{ role: string; content: string }>) =>
      turns.filter((t) => t.role === 'assistant').map((t) => t.content)
    for (const turns of [await backend.getFullHistory('call'), (await backend.getHistory('call')).turns]) {
      expect(replied(turns).slice(-1)).toEqual(['I will check.'])
      expect(replied(turns).join()).not.toMatch(/not for me|Noted|Let me think/)
      // The first turn asked presence: it shows its work and says nothing. No other turn is empty.
      expect(replied(turns)[0]).toBe('')
      expect(replied(turns).slice(1)).not.toContain('')
    }
  }, 60_000)
})
