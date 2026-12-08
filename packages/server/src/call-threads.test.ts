// Call threads across the real layers: thread routes + thread manager + chat
// module/routes + the local-llm backend (only the model endpoint is faked).
// Create a call thread, feed it context lines (no turn), address it (a turn),
// end it (no more turns). The contracts are unit-tested next to each layer.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventBus } from '@sovereign/core'
import { createThreadManager, createThreadRoutes } from '@sovereign/threads'
import { createChatModule, createChatRoutes } from '@sovereign/chat'
import { createLocalLlmBackend } from '@sovereign/agent-backend'
import type { CompletionResponse, InferenceClient } from '../../agent-backend/src/local-llm/inference.js'
import type { LocalLlmConfig } from '../../agent-backend/src/local-llm/config.js'

const reply = (content: string): CompletionResponse => ({
  id: 'r',
  model: 'qwen3-8b',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }]
})

describe('call threads, end to end through the routes', () => {
  let dir: string
  let server: Server
  let base: string

  afterEach(() => {
    server?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const json = (method: string, url: string, body?: unknown) =>
    fetch(`${base}${url}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-e2e-'))
  })

  it('create → context lines start no turn → addressed line starts one → end stops all', async () => {
    const bus = createEventBus(dir)
    const threads = createThreadManager(bus, dir)
    const complete = vi.fn().mockResolvedValue(reply('Sure.'))
    const client: InferenceClient = {
      complete: complete as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    const cfg: LocalLlmConfig = {
      baseUrl: 'http://127.0.0.1:1',
      model: 'qwen3-8b',
      contextWindow: 8192,
      temperature: 0.1,
      maxTokens: 512,
      timeoutMs: 60_000,
      reasoning: { enabled: false, effort: 'medium', maxTokens: 0 },
      toolCallFormat: 'auto',
      modelsRegistry: null,
      sandbox: { allowedCwds: [dir], bashTimeout: 1000 },
      endpoints: [],
      toolProfiles: { call: ['read_presence', 'ask_presence'] },
      profilePrompts: { call: 'You are Hex in a call.' }
    }
    const backend = createLocalLlmBackend(cfg, {
      dataDir: dir,
      inferenceClient: client,
      isThread: (key) => {
        const t = threads.get(key)
        return !!t && !(t.ephemeral && t.archived)
      },
      threadToolProfile: (key) => threads.get(key)?.toolProfile,
      callTools: {
        presenceThreadId: () => null,
        history: vi.fn(),
        send: vi.fn(),
        tileOf: (id) => threads.get(id)?.tile
      },
      enableSemble: false
    })
    const chat = createChatModule(bus, backend, threads, { dataDir: dir })

    const app = express()
    app.use(express.json())
    app.use(createChatRoutes(chat, backend, dir))
    app.use(createThreadRoutes(threads, { forward: () => ({ success: true }) } as any, { backend, chatModule: chat }))
    server = app.listen(0)
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    // 1. Create.
    const created = await json('POST', '/api/threads', {
      label: 'Call: standup',
      backend: 'local-llm',
      model: 'qwen3-8b',
      toolProfile: 'call',
      ephemeral: true
    })
    expect(created.status).toBe(201)
    const id = ((await created.json()) as { thread: { id: string } }).thread.id

    // 2. Context-only lines: stored, no turn.
    for (const line of ['Alex: the deploy is red', 'Sam: since this morning']) {
      expect((await json('POST', '/api/chat/send', { threadId: id, message: line, contextOnly: true })).status).toBe(
        200
      )
    }
    expect(complete).not.toHaveBeenCalled()

    // 3. An addressed line starts a turn; the model saw the context and only the call tools.
    const answered = new Promise<void>((resolve) => chat.chatEvents.on('chat.turn', () => resolve()))
    expect((await json('POST', '/api/chat/send', { threadId: id, message: 'Alex: Hex, thoughts?' })).status).toBe(200)
    await answered
    expect(complete).toHaveBeenCalledTimes(1)
    const [wire, opts] = complete.mock.calls[0] as [Array<{ role: string; content: string }>, { tools: any[] }]
    expect(wire.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      'Alex: the deploy is red',
      'Sam: since this morning',
      'Alex: Hex, thoughts?'
    ])
    expect(opts.tools.map((t) => t.function.name).sort()).toEqual(['ask_presence', 'read_presence'])

    // 4. End: archived, and nothing more reaches the model.
    expect((await json('DELETE', `/api/threads/${id}`)).status).toBe(200)
    expect(threads.get(id)?.archived).toBe(true)
    expect((await json('POST', '/api/chat/send', { threadId: id, message: 'Alex: Hex?' })).status).toBe(500)
    expect(
      (await json('POST', '/api/chat/send', { threadId: id, message: 'Alex: more', contextOnly: true })).status
    ).toBe(500)
    expect(complete).toHaveBeenCalledTimes(1)

    // History stays: the transcript is still readable.
    const turns = await backend.getFullHistory(id)
    expect(turns.map((t) => t.content)).toEqual(
      expect.arrayContaining(['Alex: the deploy is red', 'Alex: Hex, thoughts?', 'Sure.'])
    )
  })
})
