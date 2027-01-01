// The request prefix stays byte-identical across turns, so the server's prefix
// cache hits. Runs the real AI SDK client against a stubbed fetch and reads the
// request bodies it sends: a scripted five-turn session with a presence memory
// write and a tool load in between.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocalLlmBackend, type LocalLlmBackend } from './local-llm.js'
import type { LocalLlmConfig } from './config.js'

let tmpDir: string
let dataDir: string
let originalFetch: typeof globalThis.fetch

beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prefix-cwd-')))
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prefix-data-'))
  originalFetch = globalThis.fetch
})
afterEach(() => {
  globalThis.fetch = originalFetch
  fs.rmSync(tmpDir, { recursive: true, force: true })
  fs.rmSync(dataDir, { recursive: true, force: true })
})

function config(): LocalLlmConfig {
  return {
    baseUrl: 'http://127.0.0.1:1', // fetch is stubbed: never dialled
    model: 'test-model',
    contextWindow: 131_072,
    temperature: 0.1,
    maxTokens: 1024,
    timeoutMs: 60_000,
    reasoning: { enabled: false, effort: 'medium', maxTokens: 0 },
    toolCallFormat: 'auto',
    modelsRegistry: null,
    sandbox: { allowedCwds: [tmpDir], bashTimeout: 5000 },
    endpoints: []
  }
}

interface WireMessage {
  role: string
  content: unknown
  tool_calls?: Array<{ function: { name: string } }>
}
interface WireBody {
  messages: WireMessage[]
  tools?: Array<{ function: { name: string } }>
}

/** An OpenAI SSE stream of one assistant message: text, or one tool call. */
function sse(reply: { text: string } | { tool: string; args: Record<string, unknown> }): Response {
  const delta =
    'text' in reply
      ? { role: 'assistant', content: reply.text }
      : {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_${reply.tool}`,
              type: 'function',
              function: { name: reply.tool, arguments: JSON.stringify(reply.args) }
            }
          ]
        }
  const chunks = [
    {
      id: 'c',
      object: 'chat.completion.chunk',
      model: 'test-model',
      choices: [{ index: 0, delta, finish_reason: null }]
    },
    {
      id: 'c',
      object: 'chat.completion.chunk',
      model: 'test-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'text' in reply ? 'stop' : 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }
    }
  ]
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** The model: a fetch request arrives for a web page, it uses WebFetch, loading it with
 *  ToolSearch first when the request does not carry it; otherwise it answers. */
function scriptedModel(body: WireBody): Response {
  const last = body.messages[body.messages.length - 1]
  const tools = (body.tools ?? []).map((t) => t.function.name)
  const text = typeof last.content === 'string' ? last.content : JSON.stringify(last.content)
  if (last.role === 'user' && /fetch the web page/.test(text)) {
    return tools.includes('WebFetch')
      ? sse({ text: 'I would fetch it with WebFetch.' })
      : sse({ tool: 'ToolSearch', args: { query: 'web fetch' } })
  }
  return sse({ text: `reply ${body.messages.length}` })
}

/** The prefix-cache order of a request: system text, then the tools, then the messages. */
function prefixOrder(body: WireBody): string {
  const [system, ...rest] = body.messages
  const head = system?.role === 'system' ? JSON.stringify(system) : ''
  const messages = system?.role === 'system' ? rest : body.messages
  return head + JSON.stringify(body.tools ?? []) + messages.map((m) => JSON.stringify(m)).join('')
}

function commonPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++
  return Buffer.byteLength(a.slice(0, i))
}

function waitForIdle(backend: LocalLlmBackend): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('waitForIdle timed out')), 5000)
    const handler = (d: Record<string, unknown>) => {
      if (d.status !== 'idle') return
      clearTimeout(timer)
      backend.off('chat.status', handler)
      resolve()
    }
    backend.on('chat.status', handler)
  })
}

describe('local-llm request prefix', () => {
  it('stays byte-identical across a five-turn session with a memory write and a tool load', async () => {
    const bodies: WireBody[] = []
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as WireBody
      bodies.push(body)
      return scriptedModel(body)
    }) as unknown as typeof globalThis.fetch

    let memory = 'Alex prefers short answers.'
    const backend = createLocalLlmBackend(config(), {
      dataDir,
      resolveSystemPromptAppend: () => `# Presence memory\n\n${memory}`
    })
    const key = 'agent:main:thread:prefix'
    await backend.createSession('prefix', { threadKey: key, cwd: tmpDir })

    const turn = async (text: string) => {
      const idle = waitForIdle(backend)
      await backend.sendMessage(key, text)
      await idle
    }
    await turn('hello')
    await turn('what is in the notes?')
    memory = 'Alex prefers short answers.\nAlex is on holiday next week.'
    await turn('and after that?')
    await turn('fetch the web page https://example.com and tell me its title')
    await turn('thanks')

    const requests = bodies.map(prefixOrder)
    const pairs = requests.slice(1).map((next, i) => ({
      prev: Buffer.byteLength(requests[i]),
      common: commonPrefix(requests[i], next),
      loaded: (bodies[i + 1].tools?.length ?? 0) > (bodies[i].tools?.length ?? 0),
      // Where a loaded tool goes: the end of the earlier request's tools array.
      toolsEnd: Buffer.byteLength(JSON.stringify(bodies[i].messages[0]) + JSON.stringify(bodies[i].tools ?? [])) - 1
    }))
    console.log(
      '[prefix] consecutive requests, common prefix / earlier request (bytes):\n' +
        pairs
          .map((p, i) => `  ${i + 1}→${i + 2}: ${p.common} / ${p.prev}${p.loaded ? ' (tool loaded)' : ''}`)
          .join('\n')
    )
    // Every request carries the whole earlier one at its start; a tool load appends to the
    // tools array, so there the two part at its end, not sooner.
    expect(pairs.filter((p) => p.loaded)).toHaveLength(1)
    for (const p of pairs) expect(p.common).toBe(p.loaded ? p.toolsEnd : p.prev)

    // The memory change reaches the model in the new user message, once, as a reminder.
    const third = bodies.find((b) => JSON.stringify(b.messages).includes('and after that?'))!
    const reminder = third.messages.filter((m) => JSON.stringify(m).includes('on holiday next week'))
    expect(reminder).toHaveLength(1)
    expect(reminder[0].role).toBe('user')
    expect(JSON.stringify(reminder[0])).toContain('<system-reminder>')
    expect(JSON.stringify(third.messages[0])).not.toContain('on holiday next week')
    expect(JSON.stringify(bodies[bodies.length - 1].messages[0])).not.toContain('on holiday next week')
    backend.flushState()
  })
})
