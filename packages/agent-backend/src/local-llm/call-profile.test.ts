// Call threads: a local-llm thread on the `call` tool profile gets exactly the
// profile's tools, takes context-only lines without a turn, and stops when ended.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalLlmBackend, type LocalLlmBackend } from './local-llm.js'
import type { LocalLlmConfig } from './config.js'
import type { CompletionResponse, InferenceClient } from './inference.js'
import { formatPresenceQuestion } from './tools/call.js'
import type { SovereignToolsDeps } from './tools/sovereign.js'

const PROMPT = 'You are Hex in a live call.'
const PRESENCE_ID = 'presence-thread'
const CALL_ID = 'call-thread'

let tmpDir: string
let dataDir: string
beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'call-cwd-')))
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-data-'))
})
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
  fs.rmSync(dataDir, { recursive: true, force: true })
})

function makeConfig(): LocalLlmConfig {
  return {
    baseUrl: 'http://127.0.0.1:1',
    model: 'test-model',
    contextWindow: 8192,
    temperature: 0.1,
    maxTokens: 1024,
    timeoutMs: 60_000,
    reasoning: { enabled: false, effort: 'medium', maxTokens: 0 },
    toolCallFormat: 'auto',
    modelsRegistry: null,
    sandbox: { allowedCwds: [tmpDir], bashTimeout: 5000 },
    endpoints: [],
    toolProfiles: { call: ['read_presence', 'ask_presence'] },
    profilePrompts: { call: PROMPT }
  }
}

const text = (content: string): CompletionResponse => ({
  id: 'r',
  model: 'test-model',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }]
})
const toolCall = (name: string, args: Record<string, unknown>, id = 'call_1'): CompletionResponse => ({
  id: 'r',
  model: 'test-model',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
      },
      finish_reason: 'tool_calls'
    }
  ]
})

function fakeClient(...responses: CompletionResponse[]) {
  const complete = vi.fn()
  for (const r of responses) complete.mockResolvedValueOnce(r)
  const client: InferenceClient = {
    complete: complete as unknown as InferenceClient['complete'],
    healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
    updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
  }
  return { client, complete }
}

function waitForIdle(backend: LocalLlmBackend): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('waitForIdle timed out')), 2000)
    const handler = (d: Record<string, unknown>) => {
      if (d.status === 'idle') {
        clearTimeout(timer)
        backend.off('chat.status', handler)
        resolve()
      }
    }
    backend.on('chat.status', handler)
  })
}

function setup(responses: CompletionResponse[], opts: { ended?: () => boolean } = {}) {
  const { client, complete } = fakeClient(...responses)
  const send = vi.fn().mockResolvedValue(undefined)
  const history = vi.fn().mockResolvedValue([
    { role: 'user', content: 'what is the weather' },
    { role: 'assistant', content: 'sunny' },
    { role: 'system', content: 'hidden' }
  ])
  const sovereignSend = vi.fn().mockResolvedValue(undefined)
  const sovereignTools = {
    sessions: { send: sovereignSend, history: vi.fn(), list: vi.fn() }
  } as unknown as SovereignToolsDeps
  const backend = createLocalLlmBackend(makeConfig(), {
    dataDir,
    inferenceClient: client,
    isThread: (key) => key === CALL_ID && !opts.ended?.(),
    threadToolProfile: (key) => (key === CALL_ID ? 'call' : undefined),
    callTools: { presenceThreadId: () => PRESENCE_ID, history, send },
    sovereignTools,
    enableSemble: false
  })
  return { backend, complete, send, history, sovereignSend }
}

const toolNames = (complete: ReturnType<typeof vi.fn>, call = 0): string[] =>
  ((complete.mock.calls[call][1]?.tools ?? []) as Array<{ function: { name: string } }>).map((t) => t.function.name)

describe('call profile: exact tools', () => {
  it('sends the profile’s tools and prompt, nothing else', async () => {
    const { backend, complete } = setup([text('Hi.')])
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, hello')
    await idle
    expect(toolNames(complete).sort()).toEqual(['ask_presence', 'read_presence'])
    const wire = complete.mock.calls[0][0] as Array<{ role: string; content: string }>
    expect(wire[0]).toMatchObject({ role: 'system', content: PROMPT })
  })

  it('a profile with no config entry has no tools', async () => {
    const { client, complete } = fakeClient(text('Hi.'))
    const backend = createLocalLlmBackend(makeConfig(), {
      dataDir,
      inferenceClient: client,
      threadToolProfile: () => 'unknown-profile',
      callTools: { presenceThreadId: () => null, history: vi.fn(), send: vi.fn() },
      enableSemble: false
    })
    await backend.createSession('x', { threadKey: 't' })
    const idle = waitForIdle(backend)
    await backend.sendMessage('t', 'hello')
    await idle
    expect(toolNames(complete)).toEqual([])
  })
})

describe('call profile: executor refuses other tools', () => {
  it.each([
    ['Bash', { command: 'touch pwned' }],
    ['ToolSearch', { query: 'select:sovereign_sessions_send' }],
    ['sovereign_sessions_send', { sessionKey: 'other', text: 'hi' }],
    ['WebFetch', { url: 'http://127.0.0.1:1/' }]
  ])('refuses %s even when the model emits it', async (name, args) => {
    const { backend, complete, sovereignSend } = setup([toolCall(name, args), text('ok')])
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, do it')
    await idle
    const second = complete.mock.calls[1][0] as Array<{ role: string; content: string }>
    const toolMsg = second.find((m) => m.role === 'tool')
    expect(toolMsg?.content).toContain('not available to this thread')
    expect(sovereignSend).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(tmpDir, 'pwned'))).toBe(false)
  })
})

describe('call profile: presence tools', () => {
  it('ask_presence delivers the question to the presence thread with the call prefix', async () => {
    const { backend, send } = setup([
      toolCall('ask_presence', { question: 'What is on my calendar?' }),
      text('Let me check.')
    ])
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, what is on my calendar?')
    await idle
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(PRESENCE_ID, formatPresenceQuestion(CALL_ID, 'What is on my calendar?'))
    const sent = send.mock.calls[0][1] as string
    expect(sent.startsWith(`[Call thread ${CALL_ID} asks] What is on my calendar?`)).toBe(true)
    expect(sent).toContain(`sessions_send to ${CALL_ID}`)
  })

  it('read_presence returns the presence thread’s recent turns as text', async () => {
    const { backend, complete, history } = setup([toolCall('read_presence', { limit: 5 }), text('Sunny.')])
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, what did presence say?')
    await idle
    expect(history).toHaveBeenCalledWith(PRESENCE_ID, 5)
    const second = complete.mock.calls[1][0] as Array<{ role: string; content: string }>
    const toolMsg = second.find((m) => m.role === 'tool')
    expect(toolMsg?.content).toBe('user: what is the weather\n\nassistant: sunny')
  })
})

describe('call profile: context-only lines', () => {
  it('start no turn and the next turn sees them, in order', async () => {
    const { backend, complete } = setup([text('Hello Alex.')])
    await backend.createSession('call', { threadKey: CALL_ID })
    await backend.appendContext(CALL_ID, 'Alex: so the build failed')
    await backend.appendContext(CALL_ID, 'Sam: again?')
    expect(complete).not.toHaveBeenCalled()

    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, any ideas?')
    await idle
    const wire = (complete.mock.calls[0][0] as Array<{ role: string; content: string }>)
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
    expect(wire).toEqual(['Alex: so the build failed', 'Sam: again?', 'Alex: Hex, any ideas?'])
    // They are in the history log too.
    const turns = await backend.getFullHistory(CALL_ID)
    expect(turns.filter((t) => t.role === 'user').map((t) => t.content)).toEqual(wire)
  })

  it('a line that arrives mid-turn joins the next turn, not the running one', async () => {
    let release!: (r: CompletionResponse) => void
    const complete = vi
      .fn()
      .mockImplementationOnce(() => new Promise<CompletionResponse>((resolve) => (release = resolve)))
      .mockResolvedValueOnce(text('Second.'))
    const client: InferenceClient = {
      complete: complete as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    const backend = createLocalLlmBackend(makeConfig(), {
      dataDir,
      inferenceClient: client,
      threadToolProfile: () => 'call',
      callTools: { presenceThreadId: () => PRESENCE_ID, history: vi.fn(), send: vi.fn() },
      enableSemble: false
    })
    await backend.createSession('call', { threadKey: CALL_ID })
    const firstIdle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, one')
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1))
    await backend.appendContext(CALL_ID, 'Sam: side remark')
    expect(complete).toHaveBeenCalledTimes(1)
    release(text('First.'))
    await firstIdle
    const secondIdle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, two')
    await secondIdle
    const wire = (complete.mock.calls[1][0] as Array<{ role: string; content: string }>)
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
    expect(wire).toEqual(['Alex: Hex, one', 'Sam: side remark', 'Alex: Hex, two'])
  })
})

describe('call profile: an ended thread', () => {
  it('takes no more turns and no more context', async () => {
    let ended = false
    const { backend, complete } = setup([text('Bye.')], { ended: () => ended })
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, bye')
    await idle
    expect(complete).toHaveBeenCalledTimes(1)

    ended = true
    await expect(backend.sendMessage(CALL_ID, 'Alex: Hex, still there?')).rejects.toThrow(/not a thread/)
    await expect(backend.appendContext(CALL_ID, 'Alex: hello?')).rejects.toThrow(/not a thread/)
    expect(complete).toHaveBeenCalledTimes(1)
    // History stays.
    const turns = await backend.getFullHistory(CALL_ID)
    expect(turns.some((t) => t.content === 'Alex: Hex, bye')).toBe(true)
  })
})
