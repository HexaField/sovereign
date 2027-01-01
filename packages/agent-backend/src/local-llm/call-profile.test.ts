// Call threads: a local-llm thread on the `call` tool profile gets exactly the
// profile's tools, takes context-only lines without a turn, and stops when ended.

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalLlmBackend, type LocalLlmBackend } from './local-llm.js'
import type { LocalLlmConfig, ToolProfile } from './config.js'
import type { CompletionResponse, InferenceClient } from './inference.js'
import { createCallToolExecutor, formatPresenceQuestion } from './tools/call.js'
import { createTileServer, listen, type TileTarget } from '../../../call-presence/src/tile-server.js'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const PROMPT = 'You are Hex in a live call.'
const PRESENCE_ID = 'presence-thread'
const CALL_ID = 'call-thread'

let tmpDir: string
let dataDir: string
beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'call-cwd-')))
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-data-'))
})
/** A stand-in MCP endpoint that counts every request: a refused tool must never reach it. */
let mcpHits = 0
let mcpUrl: string
const mcpServer = http.createServer((_req, res) => {
  mcpHits++
  res.writeHead(500).end()
})
beforeAll(async () => {
  await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve))
  mcpUrl = `http://127.0.0.1:${(mcpServer.address() as AddressInfo).port}/api/mcp`
})
afterAll(() => new Promise<void>((resolve) => mcpServer.close(() => resolve())))
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
  fs.rmSync(dataDir, { recursive: true, force: true })
})

const REPLY_PROFILE: ToolProfile = {
  tools: ['say', 'ask_presence', 'read_presence'],
  toolChoice: 'required',
  replyTool: 'say'
}

function makeConfig(profile: string[] | ToolProfile = ['read_presence', 'ask_presence']): LocalLlmConfig {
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
    toolProfiles: { call: profile },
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

function setup(
  responses: CompletionResponse[],
  opts: { ended?: () => boolean; profile?: string[] | ToolProfile; tile?: string; presence?: string | null } = {}
) {
  const { client, complete } = fakeClient(...responses)
  const send = vi.fn().mockResolvedValue(undefined)
  const history = vi.fn().mockResolvedValue([
    { role: 'user', content: 'what is the weather' },
    { role: 'assistant', content: 'sunny' },
    { role: 'system', content: 'hidden' }
  ])
  mcpHits = 0
  const backend = createLocalLlmBackend(makeConfig(opts.profile), {
    dataDir,
    inferenceClient: client,
    isThread: (key) => key === CALL_ID && !opts.ended?.(),
    threadToolProfile: (key) => (key === CALL_ID ? 'call' : undefined),
    callTools: {
      presenceThreadId: () => (opts.presence === undefined ? PRESENCE_ID : opts.presence),
      history,
      send,
      tileOf: (id) => (id === CALL_ID ? opts.tile : undefined)
    },
    mcpServers: () => ({ sovereign: { type: 'http', url: mcpUrl } })
  })
  return { backend, complete, send, history }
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
      callTools: { presenceThreadId: () => null, history: vi.fn(), send: vi.fn(), tileOf: () => undefined }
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
    ['ToolSearch', { query: 'sessions send' }],
    ['mcp__sovereign__sessions_send', { sessionKey: 'other', text: 'hi' }],
    ['WebFetch', { url: 'http://127.0.0.1:1/' }]
  ])('refuses %s even when the model emits it', async (name, args) => {
    const { backend, complete } = setup([toolCall(name, args), text('ok')])
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, do it')
    await idle
    const second = complete.mock.calls[1][0] as Array<{ role: string; content: string }>
    const toolMsg = second.find((m) => m.role === 'tool')
    expect(toolMsg?.content).toContain('not available to this thread')
    expect(mcpHits).toBe(0)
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

  it('says nothing while it waits for presence, then says the answer', async () => {
    const { backend, complete, send } = setup(
      [
        toolCall('ask_presence', { question: 'Is PR 82 merged?' }),
        text(''),
        toolCall('say', { text: 'It is merged.' })
      ],
      { profile: { tools: ['say', 'ask_presence'], toolChoice: 'auto', replyTool: 'say' } }
    )
    const spoken: string[] = []
    backend.on('chat.stream', (d) => void spoken.push(d.text as string))
    await backend.createSession('call', { threadKey: CALL_ID })
    let idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, is PR 82 merged?')
    await idle
    expect(send).toHaveBeenCalledTimes(1)
    expect(spoken).toEqual([])
    const afterAsk = complete.mock.calls[1][0] as Array<{ role: string; content: string }>
    expect(afterAsk[afterAsk.length - 1]).toMatchObject({
      role: 'tool',
      content: 'Asked. The answer arrives later as a new message. Say nothing now: call no tool.'
    })

    idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Yes, PR 82 is merged.')
    await idle
    expect(spoken).toEqual(['It is merged.'])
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
      callTools: { presenceThreadId: () => PRESENCE_ID, history: vi.fn(), send: vi.fn(), tileOf: () => undefined }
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

describe('call profile: required tool choice and a reply tool', () => {
  const say = (t: string, id = 'call_say') => toolCall('say', { text: t }, id)
  const events = (backend: LocalLlmBackend) => {
    const log: Array<[string, unknown]> = []
    backend.on('chat.stream', (d) => log.push(['stream', (d as { text: string }).text]))
    backend.on('chat.turn', (d) => log.push(['turn', (d as { turn: { content: string } }).turn.content]))
    return log
  }

  it('sends tool_choice required and says first in the tool list', async () => {
    const { backend, complete } = setup([say('Hi Alex.')], { profile: REPLY_PROFILE })
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, hello')
    await idle
    expect(complete.mock.calls[0][1]).toMatchObject({ toolChoice: 'required' })
    expect(toolNames(complete)).toEqual(['say', 'ask_presence', 'read_presence'])
  })

  it('a profile without toolChoice sends none', async () => {
    const { backend, complete } = setup([text('Hi.')])
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, hello')
    await idle
    expect(complete.mock.calls[0][1].toolChoice).toBeUndefined()
  })

  it('say becomes the assistant message, ends the turn, and leaves a plain assistant entry in history', async () => {
    const { backend, complete } = setup([say('Hello Alex.')], { profile: REPLY_PROFILE })
    const log = events(backend)
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, hello')
    await idle
    expect(complete).toHaveBeenCalledTimes(1)
    expect(log).toEqual([
      ['stream', 'Hello Alex.'],
      ['turn', 'Hello Alex.']
    ])
    const turns = await backend.getFullHistory(CALL_ID)
    expect(turns.map((t) => [t.role, t.content])).toEqual([
      ['user', 'Alex: Hex, hello'],
      ['assistant', 'Hello Alex.']
    ])
    // The next completion sees the reply as the call that said it: left as plain text, the model
    // copies it and answers the follow-up in text nobody hears. History keeps it plain.
    const idle2 = waitForIdle(backend)
    complete.mockResolvedValueOnce(say('Sure.'))
    await backend.sendMessage(CALL_ID, 'Alex: and again')
    await idle2
    const wire = complete.mock.calls[1][0] as Array<Record<string, any>>
    expect(wire.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(wire[2].content).toBeNull()
    expect(wire[2].tool_calls[0].function).toEqual({ name: 'say', arguments: '{"text":"Hello Alex."}' })
    expect(wire[3]).toMatchObject({ content: 'Said.', tool_call_id: wire[2].tool_calls[0].id })
    expect((await backend.getFullHistory(CALL_ID)).map((t) => t.content)).toContain('Sure.')
  })

  it('say text loses think tags and a leading "say:" before it is spoken', async () => {
    const { backend } = setup([say('say: Hi Alex. How can I help?</think>')], { profile: REPLY_PROFILE })
    const log = events(backend)
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, hello')
    await idle
    expect(log).toEqual([
      ['stream', 'Hi Alex. How can I help?'],
      ['turn', 'Hi Alex. How can I help?']
    ])
  })

  it('text beside a non-reply tool call is not spoken', async () => {
    const leak = toolCall('read_presence', {})
    leak.choices[0].message.content = 'say: Hi Alex.</think>'
    const { backend } = setup([leak, say('Let me check.')], { profile: REPLY_PROFILE })
    const log = events(backend)
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, "Alex: Hex, what's the status of PR 43?")
    await idle
    expect(log).toEqual([
      ['stream', 'Let me check.'],
      ['turn', 'Let me check.']
    ])
  })

  it.each([
    ['stop', 'say: Hi Alex.</think>'],
    ['length', 'Hi Alex. What is up? What is up? What is up?']
  ])('a completion with no tool call (%s) ends the turn silent, and its text is not kept', async (reason, words) => {
    const aside = text(words)
    aside.choices[0].finish_reason = reason as 'stop' | 'length'
    const { backend, complete } = setup([aside, say('never')], { profile: REPLY_PROFILE })
    const log = events(backend)
    const errors: unknown[] = []
    backend.on('chat.error', (d) => errors.push(d))
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: see you at the pub, Sam')
    await idle
    expect(complete).toHaveBeenCalledTimes(1)
    expect(log).toEqual([])
    expect(errors).toEqual([])
    expect((await backend.getFullHistory(CALL_ID)).map((t) => t.role)).toEqual(['user'])
    // The next line follows the silent one, with no assistant message between.
    complete.mockReset().mockResolvedValueOnce(say('Hi.'))
    const idle2 = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, hello')
    await idle2
    const wire = complete.mock.calls[0][0] as Array<{ role: string }>
    expect(wire.map((m) => m.role)).toEqual(['system', 'user', 'user'])
    expect(log).toEqual([
      ['stream', 'Hi.'],
      ['turn', 'Hi.']
    ])
  })

  it('ask_presence then say in the next completion: the question goes out and nothing is spoken or stored', async () => {
    const { backend, complete, send } = setup(
      [toolCall('ask_presence', { question: 'Status of PR 43?' }), say('Let me check.')],
      { profile: REPLY_PROFILE }
    )
    const log = events(backend)
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, "Alex: Hex, what's the status of PR 43?")
    await idle
    expect(complete).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledWith(PRESENCE_ID, formatPresenceQuestion(CALL_ID, 'Status of PR 43?'))
    expect(log).toEqual([])
    expect((await backend.getFullHistory(CALL_ID)).map((t) => t.content)).not.toContain('Let me check.')
    // The presence answer starts a new turn, which speaks.
    complete.mockResolvedValueOnce(say('It is open.'))
    const idle2 = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'PR 43 is open.')
    await idle2
    expect(log).toEqual([
      ['stream', 'It is open.'],
      ['turn', 'It is open.']
    ])
    // The dropped say left no call without a result behind.
    const wire = complete.mock.calls[2][0] as Array<Record<string, any>>
    expect(wire.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
  })

  it('a question that could not be asked silences nothing', async () => {
    const { backend } = setup([toolCall('ask_presence', { question: 'CI?' }), say('I cannot check that now.')], {
      profile: REPLY_PROFILE,
      presence: null
    })
    const log = events(backend)
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, is CI green?')
    await idle
    expect(log).toEqual([
      ['stream', 'I cannot check that now.'],
      ['turn', 'I cannot check that now.']
    ])
  })

  it('a second ask_presence in one turn is refused and ends the turn without another completion', async () => {
    const { backend, complete, send } = setup(
      [toolCall('ask_presence', { question: 'One?' }, 'a1'), toolCall('ask_presence', { question: 'Two?' }, 'a2')],
      { profile: REPLY_PROFILE }
    )
    const log = events(backend)
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, what is up?')
    await idle
    expect(complete).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledTimes(1)
    expect(log).toEqual([])
  })

  it('ends a turn that never says after the iteration cap, with no summary completion', async () => {
    const { backend, complete } = setup(
      [
        toolCall('read_presence', {}, 'r1'),
        toolCall('ask_presence', { question: 'One?' }, 'a1'),
        toolCall('read_presence', { limit: 2 }, 'r2'),
        text('should never be asked')
      ],
      { profile: REPLY_PROFILE }
    )
    const log = events(backend)
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, what is up?')
    await idle
    expect(complete).toHaveBeenCalledTimes(3)
    expect(log).toEqual([])
  })

  it('say called together with ask_presence is dropped: nothing spoken, no reply stored', async () => {
    const both: CompletionResponse = {
      id: 'r',
      model: 'test-model',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'say', arguments: '{"text":"Checking."}' } },
              { id: 'c2', type: 'function', function: { name: 'ask_presence', arguments: '{"question":"PR?"}' } }
            ]
          },
          finish_reason: 'tool_calls'
        }
      ]
    }
    const { backend, complete, send } = setup([both], { profile: REPLY_PROFILE })
    const log = events(backend)
    await backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(backend)
    await backend.sendMessage(CALL_ID, 'Alex: Hex, PR status?')
    await idle
    expect(complete).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(log).toEqual([])
    const turns = await backend.getFullHistory(CALL_ID)
    expect(turns.map((t) => t.content)).not.toContain('Checking.')
  })
})

describe('call profile: call_tile', () => {
  const PROFILE: ToolProfile = {
    tools: ['say', 'ask_presence', 'call_tile'],
    toolChoice: 'required',
    replyTool: 'say'
  }
  const say = (t: string) => toolCall('say', { text: t }, 'call_say')
  const patch = toolCall('call_tile', { action: 'patch', id: 'card', html: '<div id="card">Agenda</div>' }, 'call_p')
  let body: string
  let patched: string[]
  let server: ReturnType<typeof createTileServer>
  let tile: string

  beforeEach(async () => {
    body = '<div id="card"></div>'
    patched = []
    const target: TileTarget = {
      html: async () => body,
      setBody: async (h) => void (body = h),
      patch: async (_id, h) => (patched.push(h), true),
      reset: async () => void (body = '')
    }
    server = createTileServer(target)
    tile = `http://127.0.0.1:${await listen(server, 0)}`
  })
  afterEach(() => void server.close())

  async function turn(responses: CompletionResponse[], opts: Parameters<typeof setup>[1]) {
    const s = setup(responses, { profile: PROFILE, ...opts })
    const spoken: string[] = []
    s.backend.on('chat.stream', (d) => spoken.push((d as { text: string }).text))
    await s.backend.createSession('call', { threadKey: CALL_ID })
    const idle = waitForIdle(s.backend)
    await s.backend.sendMessage(CALL_ID, 'Alex: Hex, show the agenda')
    await idle
    const results = (n: number) =>
      (s.complete.mock.calls[n][0] as Array<{ role: string; content: string }>)
        .filter((m) => m.role === 'tool')
        .map((m) => m.content)
    return { ...s, spoken, results }
  }

  it('a thread with no tile does not get call_tile, and cannot call it', async () => {
    const t = await turn([patch, say('Sorry.')], {})
    expect(toolNames(t.complete)).toEqual(['say', 'ask_presence'])
    expect(t.results(1)[0]).toContain('not available to this thread')
    expect(patched).toEqual([])
  })

  it('patches the tile of the thread, then speaks', async () => {
    const t = await turn([patch, say('It is on screen.')], { tile })
    expect(toolNames(t.complete)).toEqual(['say', 'ask_presence', 'call_tile'])
    expect(patched).toEqual(['<div id="card">Agenda</div>'])
    expect(t.spoken).toEqual(['It is on screen.'])
  })

  it('needs no presence thread', async () => {
    await turn([patch, say('Done.')], { tile, presence: null })
    expect(patched).toHaveLength(1)
  })

  it('can read the tile and then change it in one turn', async () => {
    const t = await turn([toolCall('call_tile', { action: 'get' }, 'call_g'), patch, say('Done.')], { tile })
    expect(t.results(1)).toEqual(['<div id="card"></div>'])
    expect(patched).toHaveLength(1)
    expect(t.spoken).toEqual(['Done.'])
  })

  it('still ends a turn that repeats the same tile action', async () => {
    const t = await turn([patch, patch, say('never')], { tile })
    expect(patched).toHaveLength(1)
    expect(t.complete).toHaveBeenCalledTimes(2)
  })

  it('hands a tile failure to the model as a tool result', async () => {
    const t = await turn([patch, say('The screen is not answering.')], { tile: 'http://127.0.0.1:1' })
    expect(t.results(1)[0]).toMatch(/^Error: tile request failed/)
    expect(t.spoken).toEqual(['The screen is not answering.'])
  })
})

describe('call profile: leave_call', () => {
  const PROFILE: ToolProfile = {
    tools: ['say', 'ask_presence', 'leave_call'],
    toolChoice: 'required',
    replyTool: 'say'
  }
  const say = (t: string) => toolCall('say', { text: t }, 'call_say')
  const leave = toolCall('leave_call', {}, 'call_leave')
  let left: number
  let server: ReturnType<typeof createTileServer>
  let tile: string

  beforeEach(async () => {
    left = 0
    const target: TileTarget = {
      html: async () => '',
      setBody: async () => {},
      patch: async () => true,
      reset: async () => {}
    }
    server = createTileServer(target, () => void left++)
    tile = `http://127.0.0.1:${await listen(server, 0)}`
  })
  afterEach(() => void server.close())

  async function turn(responses: CompletionResponse[], opts: Parameters<typeof setup>[1] = { tile }) {
    const s = setup(responses, { profile: PROFILE, ...opts })
    const output: Array<[string, string]> = []
    s.backend.on('chat.stream', (d) => output.push(['stream', (d as { text: string }).text]))
    s.backend.on('chat.turn', (d) => output.push(['turn', (d as { turn: { content: string } }).turn.content]))
    await s.backend.createSession('call', { threadKey: CALL_ID })
    const run = async (line: string) => {
      const idle = waitForIdle(s.backend)
      await s.backend.sendMessage(CALL_ID, line)
      await idle
    }
    await run('Alex: see you at the pub, Sam')
    return { ...s, output, run }
  }

  it('leave_call asks the participant to leave, then says goodbye', async () => {
    const t = await turn([leave, say('Bye all.')])
    expect(left).toBe(1)
    const history = t.complete.mock.calls[1][0] as Array<{ role: string; content: string }>
    const result = history[history.length - 1]
    expect(result.role).toBe('tool')
    expect(result.content).toContain('call say')
    expect(t.output).toEqual([
      ['stream', 'Bye all.'],
      ['turn', 'Bye all.']
    ])
  })

  it('a thread with no tile does not get leave_call', async () => {
    const t = await turn([leave, say('I cannot.')], {})
    expect(toolNames(t.complete)).toEqual(['say', 'ask_presence'])
    expect(left).toBe(0)
  })

  it('the executor says why it cannot leave without a tile', async () => {
    const run = createCallToolExecutor({
      presenceThreadId: () => null,
      history: async () => [],
      send: async () => {},
      currentThreadId: () => CALL_ID,
      tileOf: () => undefined
    })
    expect((await run('leave_call', {})).error).toMatch(/no video tile/)
  })

  it('reports a participant that does not answer', async () => {
    const t = await turn([leave, say('I could not leave.')], { tile: 'http://127.0.0.1:1' })
    const history = t.complete.mock.calls[1][0] as Array<{ role: string; content: string }>
    const result = history[history.length - 1]
    expect(result.content).toMatch(/^Error: leave request failed/)
  })
})
