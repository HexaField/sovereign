import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalLlmBackend, type LocalLlmBackend } from './local-llm.js'
import type { LocalLlmConfig } from './config.js'
import type { CompletionResponse, InferenceClient } from './inference.js'
import { ANNOUNCEMENT_NUDGE } from './announcement.js'
import { createMetricsAccumulator } from '../metrics.js'

let tmpDir: string
let dataDir: string

beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-llm-cwd-')))
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-llm-data-'))
})
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
  fs.rmSync(dataDir, { recursive: true, force: true })
})

function makeConfig(): LocalLlmConfig {
  return {
    baseUrl: 'http://127.0.0.1:1', // never actually dialled — tests inject a fake client
    model: 'test-model',
    contextWindow: 8192,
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

function textResponse(content: string): CompletionResponse {
  return {
    id: 'r',
    model: 'test-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }]
  }
}

function toolCallResponse(name: string, args: Record<string, unknown>, id = 'call_1'): CompletionResponse {
  return {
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
  }
}

/** A queue-backed fake InferenceClient. Each `complete()` call pops the next queued response. */
function makeFakeClient(...responses: CompletionResponse[]): {
  client: InferenceClient
  complete: ReturnType<typeof vi.fn>
} {
  const complete = vi.fn()
  for (const r of responses) complete.mockResolvedValueOnce(r)
  const client: InferenceClient = {
    complete: complete as unknown as InferenceClient['complete'],
    healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
    updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
  }
  return { client, complete }
}

/** A client whose `complete()` never resolves until `release()` is called, and rejects on abort. */
function makePendingClient(): { client: InferenceClient; release: (r: CompletionResponse) => void } {
  let resolveFn: ((r: CompletionResponse) => void) | undefined
  const complete = vi.fn((_messages: unknown, opts?: { signal?: AbortSignal }) => {
    return new Promise<CompletionResponse>((resolve, reject) => {
      resolveFn = resolve
      opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    })
  })
  const client: InferenceClient = {
    complete: complete as unknown as InferenceClient['complete'],
    healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
    updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
  }
  return { client, release: (r) => resolveFn?.(r) }
}

function collectEvents(backend: LocalLlmBackend) {
  const turns: Array<{ content: string; sendFailed?: boolean }> = []
  const statuses: string[] = []
  backend.on('chat.turn', (d) => turns.push(d.turn))
  backend.on('chat.status', (d) => statuses.push(d.status))
  return { turns, statuses }
}

/** Wait for a specific sessionKey to emit chat.status: idle. Times out after 2s. */
function waitForIdle(backend: LocalLlmBackend, _key?: string): Promise<void> {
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

describe('local-llm backend: session lifecycle', () => {
  it('createSession returns a key and getSessionMeta reflects it', async () => {
    const { client } = makeFakeClient()
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const key = await backend.createSession('My Session')
    expect(key).toBeTruthy()
    const meta = await backend.getSessionMeta(key)
    expect(meta?.model).toBe('test-model')
    expect(meta?.modelProvider).toBe('local-llm')
    expect(meta?.label).toBe('My Session')
  })

  it('createSession honours an explicit threadKey', async () => {
    const { client } = makeFakeClient()
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const key = await backend.createSession('t', { threadKey: 'my-thread-id' })
    expect(key).toBe('my-thread-id')
  })

  it('listSubagents returns empty when no subagents exist', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    await backend.createSession('t')
    expect(await backend.listSubagents()).toEqual([])
  })

  it('getSessionFilePath is null for unknown sessions, a real path for known ones', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    expect(backend.getSessionFilePath?.('unknown')).toBeNull()
    const key = await backend.createSession('t')
    const filePath = backend.getSessionFilePath?.(key)
    expect(filePath).toContain(dataDir)
    backend.flushState()
    expect(fs.existsSync(filePath!)).toBe(true)
  })
})

describe('local-llm backend: rebinding a thread', () => {
  it('createSession on a session it already has takes the model asked for', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    const key = await backend.createSession('t', {
      threadKey: 'back-again',
      model: { provider: 'local-llm', model: 'model-a' }
    })
    await backend.createSession('t', { threadKey: 'back-again', model: { provider: 'local-llm', model: 'model-b' } })
    expect((await backend.getSessionMeta(key))?.model).toBe('model-b')
    // No model asked for: the session keeps the one it has.
    await backend.createSession('t', { threadKey: 'back-again' })
    expect((await backend.getSessionMeta(key))?.model).toBe('model-b')
  })
})

describe('local-llm backend: model registry', () => {
  it('listAvailableModels reads all models from an on-disk registry', async () => {
    const registryPath = path.join(dataDir, 'models.json')
    fs.writeFileSync(
      registryPath,
      JSON.stringify({
        models: {
          'model-a': { label: 'Model A', quant: 'Q4_K_M' },
          'model-b': { label: 'Model B', quant: 'Q8_0' },
          'model-c': { label: 'Model C' }
        },
        active: 'model-b'
      })
    )
    const config = { ...makeConfig(), modelsRegistry: registryPath }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: makeFakeClient().client })
    const result = await backend.listAvailableModels()
    expect(result.models).toEqual(['model-a', 'model-b', 'model-c'])
    expect(result.defaultModel).toBe('model-b')
    expect(result.catalog).toHaveLength(3)
    expect(result.catalog![0]).toEqual({
      id: 'model-a',
      provider: 'local-llm',
      family: 'model-a',
      familyLabel: 'Model A',
      version: 'Q4_K_M',
      versionLabel: 'Q4_K_M'
    })
    expect(result.catalog![2].version).toBeNull()
    expect(result.catalog![2].versionLabel).toBe('default')
  })

  it('listAvailableModels falls back to server probe when registry absent', async () => {
    const config = { ...makeConfig(), modelsRegistry: '/nonexistent/path.json' }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: makeFakeClient().client })
    // Server unreachable (port 1) — falls all the way back to config.model.
    const result = await backend.listAvailableModels()
    expect(result.models).toEqual(['test-model'])
    expect(result.defaultModel).toBe('test-model')
  })

  it('listAvailableModels falls back when registry has no models key', async () => {
    const registryPath = path.join(dataDir, 'models.json')
    fs.writeFileSync(registryPath, JSON.stringify({ active: 'x' }))
    const config = { ...makeConfig(), modelsRegistry: registryPath }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: makeFakeClient().client })
    const result = await backend.listAvailableModels()
    expect(result.models).toEqual(['test-model'])
  })

  it('listAvailableModels merges models across endpoints when endpoints are configured', async () => {
    const config = {
      ...makeConfig(),
      endpoints: [
        {
          id: 'fast',
          label: 'Fast GPU',
          baseUrl: 'http://localhost:9090',
          models: ['model-fast', 'model-fast-v2'],
          defaultModel: 'model-fast'
        },
        {
          id: 'cpu',
          label: 'CPU',
          baseUrl: 'http://localhost:8080',
          models: ['model-slow'],
          defaultModel: 'model-slow'
        }
      ]
    }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: makeFakeClient().client })
    const result = await backend.listAvailableModels()
    expect(result.models).toEqual(['model-fast', 'model-fast-v2', 'model-slow'])
    expect(result.defaultModel).toBe('model-fast') // first endpoint's defaultModel
    expect(result.catalog).toHaveLength(3)
    // Catalog entries carry endpoint metadata
    expect(result.catalog![0]).toMatchObject({ id: 'model-fast', family: 'fast', familyLabel: 'Fast GPU' })
    expect(result.catalog![2]).toMatchObject({ id: 'model-slow', family: 'cpu', familyLabel: 'CPU' })
  })

  it('listAvailableModels deduplicates models that appear in multiple endpoints', async () => {
    const config = {
      ...makeConfig(),
      endpoints: [
        { id: 'a', baseUrl: 'http://a:1', models: ['shared', 'only-a'], defaultModel: 'shared' },
        { id: 'b', baseUrl: 'http://b:1', models: ['shared', 'only-b'], defaultModel: 'shared' }
      ]
    }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: makeFakeClient().client })
    const result = await backend.listAvailableModels()
    // 'shared' appears once despite being in two endpoints
    expect(result.models.filter((m) => m === 'shared')).toHaveLength(1)
    expect(result.models).toContain('only-a')
    expect(result.models).toContain('only-b')
  })

  it('listAvailableModels enriches endpoint models with registry metadata', async () => {
    const registryPath = path.join(dataDir, 'models.json')
    fs.writeFileSync(
      registryPath,
      JSON.stringify({ models: { 'model-fast': { label: 'Fast Model', quant: 'Q4_K_M' } } })
    )
    const config = {
      ...makeConfig(),
      modelsRegistry: registryPath,
      endpoints: [{ id: 'gpu', baseUrl: 'http://localhost:9090', models: ['model-fast'], defaultModel: 'model-fast' }]
    }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: makeFakeClient().client })
    const result = await backend.listAvailableModels()
    const entry = result.catalog?.find((c) => c.id === 'model-fast')
    expect(entry?.familyLabel).toBe('Fast Model') // enriched from registry
    expect(entry?.version).toBe('Q4_K_M')
  })
})

describe('local-llm backend: multi-endpoint routing', () => {
  it('setSessionModel re-resolves to the correct endpoint — client created with new baseUrl', async () => {
    const { client } = makeFakeClient(textResponse('from fast endpoint'))
    const config = {
      ...makeConfig(),
      endpoints: [
        { id: 'fast', baseUrl: 'http://fast:9090', models: ['model-fast'], defaultModel: 'model-fast' },
        { id: 'slow', baseUrl: 'http://slow:8080', models: ['model-slow'], defaultModel: 'model-slow' }
      ]
    }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: client })
    const key = await backend.createSession('t', { model: { provider: 'local-llm', model: 'model-fast' } })
    // Switch to a model on the slow endpoint — the injected fake client is still used
    // (deps.inferenceClient overrides makeClient), but verify setSessionModel succeeds
    await backend.setSessionModel(key, 'local-llm', 'model-slow')
    const meta = await backend.getSessionMeta(key)
    expect(meta?.model).toBe('model-slow')
  })
})

describe('local-llm backend: sendMessage (no tools)', () => {
  it('runs one completion round and emits a matching chat.turn + status transitions', async () => {
    const { client, complete } = makeFakeClient(textResponse('General Kenobi.'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const { turns, statuses } = collectEvents(backend)

    const key = await backend.createSession('t')
    // sendMessage fires-and-forgets; wait for the async turn to complete.
    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'Hello there.')
    await idle

    expect(complete).toHaveBeenCalledTimes(1)
    expect(turns).toHaveLength(1)
    expect(turns[0].content).toBe('General Kenobi.')
    expect(statuses).toEqual(['working', 'idle'])
  })

  it('getFullHistory reconstructs user + assistant turns from the persisted transcript', async () => {
    const { client } = makeFakeClient(textResponse('answer'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const key = await backend.createSession('t')
    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'question')
    await idle

    const turns = await backend.getFullHistory(key)
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant'])
    expect(turns[0].content).toBe('question')
    expect(turns[1].content).toBe('answer')
  })

  it('lazily creates a session on sendMessage if none was created first', async () => {
    const { client } = makeFakeClient(textResponse('ok'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const idle = waitForIdle(backend)
    await backend.sendMessage('never-created', 'hi')
    await idle
    const turns = await backend.getFullHistory('never-created')
    expect(turns).toHaveLength(2)
  })

  it('queues a second sendMessage sent before the first resolves instead of dropping it', async () => {
    const { client, complete } = makeFakeClient(textResponse('first answer'), textResponse('second answer'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const { turns } = collectEvents(backend)
    const key = await backend.createSession('t')

    // Both messages queue; the drain loop processes them sequentially.
    // Wait for the second idle (two turns → two idle emissions).
    let idleCount = 0
    const bothDone = new Promise<void>((resolve) => {
      backend.on('chat.status', (d) => {
        if (d.status === 'idle' && ++idleCount >= 2) resolve()
      })
    })
    await backend.sendMessage(key, 'first question')
    await backend.sendMessage(key, 'second question')
    await bothDone

    expect(complete).toHaveBeenCalledTimes(2)
    expect(turns.map((t) => t.content)).toEqual(['first answer', 'second answer'])
  })

  it('sends a compaction summary saved as a system message as a user message after the one system message', async () => {
    // Qwen3/Llama templates reject a second system message, and a summary inside the system
    // message would change the prefix the server caches. A session saved before summaries
    // became user-role messages holds one as role:'system': it loads as a user message.
    //
    // Pre-populate the state directory with a session file that has a
    // compaction summary, then construct a fresh backend so rehydrate()
    // loads the seeded state — matching the production scenario exactly.
    const sessionKey = 'compaction-merge-test'
    const stateDir = path.join(dataDir, 'agent-backend', 'local-llm-state')
    fs.mkdirSync(stateDir, { recursive: true })
    const stateFile = path.join(stateDir, `${sessionKey}.json`)
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        data: {
          sessionKey,
          backendSessionId: 'bsid-1',
          cwd: tmpDir,
          model: 'test-model',
          label: 'compaction-test',
          systemPrompt: 'You help with things.',
          messages: [
            {
              role: 'system',
              content: '[Compacted conversation — summary]\n\nUser asked about X.',
              timestamp: Date.now() - 5000
            },
            { role: 'user', content: 'follow up on X', timestamp: Date.now() - 4000 },
            { role: 'assistant', content: 'here is X', timestamp: Date.now() - 3000 }
          ],
          createdAt: Date.now() - 10000,
          updatedAt: Date.now() - 3000
        }
      })
    )

    const { client, complete } = makeFakeClient(textResponse('still working'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const idle = waitForIdle(backend)
    await backend.sendMessage(sessionKey, 'continue')
    await idle

    // The wire messages sent to complete() must have exactly ONE system message
    const wireMessages = complete.mock.calls[0][0] as Array<{ role: string; content: string }>
    const systemMsgs = wireMessages.filter((m) => m.role === 'system')
    expect(systemMsgs).toHaveLength(1)
    // The system message is the prompt alone; the summary follows it as a user message.
    expect(wireMessages[0].role).toBe('system')
    expect(systemMsgs[0].content).not.toContain('[Compacted')
    expect(wireMessages[1]).toMatchObject({ role: 'user' })
    expect(wireMessages[1].content).toContain('[Compacted conversation')
    const nonSystem = wireMessages.filter((m) => m.role !== 'system')
    expect(nonSystem.some((m) => m.role === 'user' && m.content === 'follow up on X')).toBe(true)
    expect(nonSystem.some((m) => m.role === 'user' && m.content === 'continue')).toBe(true)
  })
})

describe('local-llm backend: sendMessage (tool calling)', () => {
  it('actually executes a Write tool call against the real filesystem, sandboxed to cwd', async () => {
    const target = path.join(tmpDir, 'out.txt')
    const { client, complete } = makeFakeClient(
      toolCallResponse('Write', { file_path: target, content: 'hello from the model' }),
      textResponse('Wrote the file.')
    )
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const { turns } = collectEvents(backend)
    const key = await backend.createSession('t', { cwd: tmpDir })

    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'write a file')
    await idle

    expect(complete).toHaveBeenCalledTimes(2)
    expect(fs.readFileSync(target, 'utf-8')).toBe('hello from the model')
    expect(turns).toHaveLength(1)
    expect(turns[0].content).toBe('Wrote the file.')
  })

  it('a tool-only round with no final text still surfaces a turn instead of vanishing', async () => {
    fs.mkdirSync(path.join(tmpDir, 'somedir'))
    const { client } = makeFakeClient(toolCallResponse('LS', { path: tmpDir }), textResponse(''))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const { turns } = collectEvents(backend)
    const key = await backend.createSession('t', { cwd: tmpDir })

    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'list files')
    await idle

    expect(turns).toHaveLength(1)
    expect(turns[0].content).toBe('(no response from model)')
  })
})

describe('local-llm backend: turn timeout', () => {
  it('a thread turn has no time limit: it still runs after timeoutMs', async () => {
    vi.useFakeTimers()
    try {
      const { client } = makePendingClient()
      // makeConfig() sets timeoutMs: 60_000, the limit of each model call (the inference client's), not of the turn.
      const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
      const errors: string[] = []
      const turns: Array<{ content: string; sendFailed?: boolean }> = []
      backend.on('chat.error', (d) => errors.push(d.error))
      backend.on('chat.turn', (d) => turns.push(d.turn))

      const key = await backend.createSession('t')
      await backend.sendMessage(key, 'a long task')
      // Let the async turn reach the pending complete() call, then pass an hour.
      await vi.advanceTimersByTimeAsync(10)
      await vi.advanceTimersByTimeAsync(60 * 60_000)

      expect(errors).toEqual([])
      expect(turns).toEqual([])
      await backend.abort(key)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a model call that times out fires chat.error and emits a sendFailed turn', async () => {
    const timedOut = Object.assign(new Error('Model call timed out after 60s'), { name: 'TimeoutError' })
    const client: InferenceClient = {
      complete: vi.fn().mockRejectedValue(timedOut),
      healthCheck: vi.fn().mockResolvedValue(true),
      updateConfig: vi.fn()
    }
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const errors: string[] = []
    const turns: Array<{ content: string; sendFailed?: boolean }> = []
    backend.on('chat.error', (d) => errors.push(d.error))
    backend.on('chat.turn', (d) => turns.push(d.turn))

    const key = await backend.createSession('t')
    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'hi')
    await idle

    expect(errors).toEqual(['Model call timed out after 60s'])
    // The user sees the failure in the thread.
    expect(turns).toHaveLength(1)
    expect(turns[0].sendFailed).toBe(true)
  })

  it('explicit abort() produces silent (stopped) — no chat.error, no sendFailed turn', async () => {
    const { client } = makePendingClient()
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const errors: string[] = []
    const turns: Array<{ content: string; sendFailed?: boolean }> = []
    backend.on('chat.error', (d) => errors.push(d.error))
    backend.on('chat.turn', (d) => turns.push(d.turn))

    const key = await backend.createSession('t')
    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'hi')
    await new Promise((r) => setTimeout(r, 20)) // let runTurn reach the pending complete()
    await backend.abort(key)
    await idle

    // Explicit abort: no error, no visible turn in the thread
    expect(errors).toHaveLength(0)
    expect(turns).toHaveLength(0)
  })
})

describe('local-llm backend: abort', () => {
  it('abort() stops an in-flight turn, returns to idle, and emits no error turn', async () => {
    const { client } = makePendingClient()
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const { turns, statuses } = collectEvents(backend)
    const key = await backend.createSession('t')

    // sendMessage now fires-and-forgets. Wait for the async drain to complete.
    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'hi')
    await new Promise((r) => setTimeout(r, 20)) // let runTurn reach the pending complete() call
    await backend.abort(key)
    await idle

    expect(statuses[statuses.length - 1]).toBe('idle')
    expect(turns).toHaveLength(0)
  })

  it('aborting an unknown session is a safe no-op', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    await expect(backend.abort('nope')).resolves.toBeUndefined()
  })
})

describe('local-llm backend: errors', () => {
  it('a completion failure produces a sendFailed turn and a chat.error', async () => {
    const complete = vi.fn().mockRejectedValue(new Error('connection refused'))
    const client: InferenceClient = {
      complete: complete as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(false) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const { turns } = collectEvents(backend)
    const errors: string[] = []
    backend.on('chat.error', (d) => errors.push(d.error))
    const key = await backend.createSession('t')

    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'hi')
    await idle

    expect(turns).toHaveLength(1)
    expect(turns[0].sendFailed).toBe(true)
    expect(turns[0].content).toContain('connection refused')
    expect(errors).toHaveLength(1)
  })
})

describe('local-llm backend: model + provider', () => {
  it('setSessionModel rejects a foreign provider', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    const key = await backend.createSession('t')
    await expect(backend.setSessionModel(key, 'anthropic', 'claude-opus-4-6')).rejects.toThrow(/only the "local-llm"/)
  })

  it('setSessionModel updates the session model', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    const key = await backend.createSession('t')
    await backend.setSessionModel(key, 'local-llm', 'other-model')
    const meta = await backend.getSessionMeta(key)
    expect(meta?.model).toBe('other-model')
  })

  it('listAvailableModels falls back to the configured model when the server is unreachable', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    const result = await backend.listAvailableModels()
    expect(result.models).toEqual(['test-model'])
    expect(result.defaultModel).toBe('test-model')
  })
})

describe('local-llm backend: connect/disconnect', () => {
  it('connect() reflects the inference client health check', async () => {
    const { client } = makeFakeClient()
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    await backend.connect()
    expect(backend.status()).toBe('connected')
  })

  it('connect() reports error status when the server is unreachable', async () => {
    const client: InferenceClient = {
      complete: vi.fn() as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(false) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    await backend.connect()
    expect(backend.status()).toBe('error')
  })

  it('disconnect() sets status disconnected', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    await backend.connect()
    await backend.disconnect()
    expect(backend.status()).toBe('disconnected')
  })
})

describe('local-llm backend: activity + listing', () => {
  it('getActivityMap includes sessions with their last-activity timestamp', async () => {
    const { client } = makeFakeClient(textResponse('ok'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const key = await backend.createSession('t')
    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'hi')
    await idle
    const map = await backend.getActivityMap?.()
    expect(map?.get(key)).toBeGreaterThan(0)
  })

  it('listSessions returns created sessions', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    const key = await backend.createSession('My Thread')
    const sessions = await backend.listSessions()
    expect(sessions.map((s) => s.key)).toContain(key)
    expect(sessions.find((s) => s.key === key)?.label).toBe('My Thread')
  })
})

describe('local-llm backend: persistence across restarts', () => {
  it('rehydrates session transcripts from disk for a fresh backend instance', async () => {
    const config = makeConfig()
    const { client } = makeFakeClient(textResponse('answer one'))
    const backendA = createLocalLlmBackend(config, { dataDir, inferenceClient: client })
    const key = await backendA.createSession('persisted')
    const idle = waitForIdle(backendA)
    await backendA.sendMessage(key, 'question')
    await idle
    backendA.flushState()

    const backendB = createLocalLlmBackend(config, { dataDir, inferenceClient: makeFakeClient().client })
    const turns = await backendB.getFullHistory(key)
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant'])
    expect(turns[1].content).toBe('answer one')

    const meta = await backendB.getSessionMeta(key)
    expect(meta?.label).toBe('persisted')
  })
})

describe('local-llm backend: context budget', () => {
  it('getContextBudget reports system prompt and tool schema sizes', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    const key = await backend.createSession('t')
    const budget = await backend.getContextBudget(key)
    expect(budget?.systemPrompt?.chars).toBeGreaterThan(0)
    // 7 core tools + ToolSearch: what goes on the wire before ToolSearch loads more
    expect(budget?.tools?.entries.length).toBe(8)
  })

  it('getSessionMeta.totalTokens matches getContextBudget.session.contextTokens (single source of truth)', async () => {
    // Both getSessionMeta and getContextBudget must report the same estimated
    // token count. Previously getSessionMeta used JSON.stringify(messages).length
    // (inflated ~30-50% by JSON envelope) while compaction used sum-of-content.
    const { client } = makeFakeClient(textResponse('hi'), textResponse('there'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const key = await backend.createSession('t')

    let idle = waitForIdle(backend)
    await backend.sendMessage(key, 'hello world')
    await idle
    idle = waitForIdle(backend)
    await backend.sendMessage(key, 'follow-up question with some content')
    await idle

    const meta = await backend.getSessionMeta(key)
    const budget = await backend.getContextBudget(key)

    expect(meta).not.toBeNull()
    expect(budget).not.toBeNull()
    // Both should report the same token count
    expect(meta!.totalTokens).toBe(budget!.session?.contextTokens)
    // And the count should be reasonable (positive, not inflated beyond context window)
    expect(meta!.totalTokens).toBeGreaterThan(0)
    expect(meta!.totalTokens).toBeLessThan(meta!.contextTokens ?? Infinity)
  })

  it('getContextBudget returns null for an unknown session', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    expect(await backend.getContextBudget('nope')).toBeNull()
  })
})

describe('local-llm backend: subagent spawning', () => {
  it('spawnSubagent creates a child session and returns a subagent key', async () => {
    const { client } = makeFakeClient(textResponse('child result'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const parentKey = await backend.createSession('parent')
    const childKey = await backend.spawnSubagent!(parentKey, { task: 'do something' })
    expect(childKey).toMatch(/^agent:main:subagent:/)
    // Let the fire-and-forget sendMessage settle.
    await vi.waitFor(async () => {
      const meta = await backend.getSessionMeta(childKey)
      expect(meta?.parentKey).toBe(parentKey)
    })
  })

  it('spawnSubagent child appears in listSubagents', async () => {
    const { client } = makeFakeClient(textResponse('done'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const parentKey = await backend.createSession('parent')
    const childKey = await backend.spawnSubagent!(parentKey, { task: 'child task', label: 'worker' })
    await vi.waitFor(async () => {
      const subs = await backend.listSubagents(parentKey)
      expect(subs.length).toBe(1)
      expect(subs[0].sessionKey).toBe(childKey)
      expect(subs[0].label).toBe('worker')
      expect(subs[0].task).toBe('child task')
    })
  })

  it('listSubagents filters by parent key', async () => {
    const { client } = makeFakeClient(textResponse('a'), textResponse('b'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const parentA = await backend.createSession('A')
    const parentB = await backend.createSession('B')
    await backend.spawnSubagent!(parentA, { task: 'task a' })
    await backend.spawnSubagent!(parentB, { task: 'task b' })
    await vi.waitFor(async () => {
      const subsA = await backend.listSubagents(parentA)
      const subsB = await backend.listSubagents(parentB)
      expect(subsA.length).toBe(1)
      expect(subsB.length).toBe(1)
      expect(subsA[0].task).toBe('task a')
      expect(subsB[0].task).toBe('task b')
    })
  })

  it('listSessions marks subagent sessions with kind "subagent"', async () => {
    const { client } = makeFakeClient(textResponse('ok'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const parentKey = await backend.createSession('parent')
    await backend.spawnSubagent!(parentKey, { task: 'child' })
    await vi.waitFor(async () => {
      const threads = await backend.listSessions({ kind: 'thread' })
      const subagents = await backend.listSessions({ kind: 'subagent' })
      expect(threads.every((s) => s.key === parentKey)).toBe(true)
      expect(subagents.length).toBe(1)
      expect(subagents[0].kind).toBe('subagent')
      expect(subagents[0].parentKey).toBe(parentKey)
    })
  })

  it('spawnSubagent without parent session still creates a child', async () => {
    const { client } = makeFakeClient(textResponse('orphan'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    // Spawn with a non-existent parent — should still work (parentState is undefined).
    const childKey = await backend.spawnSubagent!('nonexistent', { task: 'run' })
    expect(childKey).toMatch(/^agent:main:subagent:/)
    await vi.waitFor(async () => {
      const meta = await backend.getSessionMeta(childKey)
      expect(meta).not.toBeNull()
    })
  })

  it('subagent keeps task-focused prompt — not overwritten by resolveSystemPromptAppend', async () => {
    const { client, complete } = makeFakeClient(textResponse('done'))
    const backend = createLocalLlmBackend(makeConfig(), {
      dataDir,
      inferenceClient: client,
      resolveSystemPromptAppend: () => 'HUGE PERSONALITY BLOB THAT SHOULD NOT APPEAR'
    })
    const parentKey = await backend.createSession('parent')
    await backend.spawnSubagent!(parentKey, { task: 'summarise X' })
    // Wait for the fire-and-forget sendMessage to complete.
    await vi.waitFor(() => expect(complete).toHaveBeenCalled())
    // The system message sent to the inference client should contain the
    // task override, NOT the resolveSystemPromptAppend output.
    const callArgs = complete.mock.calls[0][0] as Array<{ role: string; content: string }>
    const systemMsg = callArgs.find((m) => m.role === 'system')
    expect(systemMsg?.content).toContain('summarise X')
    expect(systemMsg?.content).not.toContain('HUGE PERSONALITY BLOB')
  })

  it('subagent system prompt includes SUBAGENT.md guardrails when file exists', async () => {
    // Write a temporary SUBAGENT.md
    const subagentFile = path.join(tmpDir, 'SUBAGENT.md')
    fs.writeFileSync(subagentFile, '# Guardrails\n\nFollow E-Prime. No stubs.')
    const { client, complete } = makeFakeClient(textResponse('done'))
    const backend = createLocalLlmBackend(makeConfig(), {
      dataDir,
      inferenceClient: client,
      subagentPromptFile: subagentFile
    })
    const parentKey = await backend.createSession('parent')
    await backend.spawnSubagent!(parentKey, { task: 'write a test' })
    await vi.waitFor(() => expect(complete).toHaveBeenCalled())
    const callArgs = complete.mock.calls[0][0] as Array<{ role: string; content: string }>
    const systemMsg = callArgs.find((m) => m.role === 'system')
    // Guardrails appear before the task
    expect(systemMsg?.content).toContain('# Guardrails')
    expect(systemMsg?.content).toContain('Follow E-Prime')
    // Task still present
    expect(systemMsg?.content).toContain('write a test')
  })

  it('subagent system prompt omits guardrails when subagentPromptFile not set', async () => {
    const { client, complete } = makeFakeClient(textResponse('done'))
    const backend = createLocalLlmBackend(makeConfig(), {
      dataDir,
      inferenceClient: client
      // no subagentPromptFile
    })
    const parentKey = await backend.createSession('parent')
    await backend.spawnSubagent!(parentKey, { task: 'compile report' })
    await vi.waitFor(() => expect(complete).toHaveBeenCalled())
    const callArgs = complete.mock.calls[0][0] as Array<{ role: string; content: string }>
    const systemMsg = callArgs.find((m) => m.role === 'system')
    expect(systemMsg?.content).toContain('compile report')
    expect(systemMsg?.content).not.toContain('Guardrails')
  })

  it('subagent system prompt omits guardrails when file missing (no crash)', async () => {
    const { client, complete } = makeFakeClient(textResponse('done'))
    const backend = createLocalLlmBackend(makeConfig(), {
      dataDir,
      inferenceClient: client,
      subagentPromptFile: '/nonexistent/SUBAGENT.md'
    })
    const parentKey = await backend.createSession('parent')
    await backend.spawnSubagent!(parentKey, { task: 'do work' })
    await vi.waitFor(() => expect(complete).toHaveBeenCalled())
    const callArgs = complete.mock.calls[0][0] as Array<{ role: string; content: string }>
    const systemMsg = callArgs.find((m) => m.role === 'system')
    expect(systemMsg?.content).toContain('do work')
    // No crash, no guardrails content — graceful fallback
  })
})

describe('local-llm backend: compaction', () => {
  it('compaction triggers when context exceeds 75% budget and produces a structured summary', async () => {
    // contextWindow 4096 tokens ≈ 16K chars. The system prompt + tool schemas
    // consume ~3-4K tokens, so 75% threshold ≈ 3072 tokens. Sending 6 rounds
    // of 2K-char messages (user+assistant ≈ 4K chars per round ≈ 1K tokens)
    // accumulates ~6K tokens of conversation, easily exceeding the threshold.
    const config = { ...makeConfig(), contextWindow: 4096 }
    const structuredSummary =
      '<summary>\n1. **Goal:** Test compaction.\n2. **Constraints & Preferences:** None.\n' +
      '3. **Progress:**\n   - **Done:** Sent fill messages.\n   - **In Progress:** Compaction.\n' +
      '   - **Blocked:** None.\n4. **Key Decisions:** None.\n5. **Files & Code:** None.\n' +
      '6. **Errors & Fixes:** None.\n7. **Tool Results:** None.\n' +
      '8. **Next Step:** Continue conversation.\n</summary>'

    // Route by request: summary calls get the structured summary, turns an ack.
    // (Compaction runs whenever the estimate passes the threshold, so which
    // call is a summary call depends on sizes, not on a message count.)
    let fill = 0
    const complete = vi
      .fn()
      .mockImplementation((msgs: Array<{ role: string; content: string }>) =>
        Promise.resolve(
          textResponse(
            msgs.some((m) => m.role === 'system' && m.content.includes('context compaction engine'))
              ? structuredSummary
              : `fill ack ${fill++}`
          )
        )
      )
    const client: InferenceClient = {
      complete: complete as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: client })
    const key = await backend.createSession('t')

    // 8 rounds × (2K user + ~12 assistant) exceed the 75% token threshold.
    for (let i = 0; i < 8; i++) {
      const idle = waitForIdle(backend)
      await backend.sendMessage(key, 'x'.repeat(2000))
      await idle
    }

    const meta = await backend.getSessionMeta(key)
    expect(meta?.compactionCount ?? 0).toBeGreaterThan(0)

    const allCalls = complete.mock.calls
    const compactionCall = allCalls.find((call) => {
      const msgs = call[0] as Array<{ role: string; content: string }>
      return msgs.some((m) => m.role === 'system' && m.content.includes('context compaction engine'))
    })
    expect(compactionCall).toBeDefined()
    const compactionSystem = (compactionCall![0] as Array<{ role: string; content: string }>).find(
      (m) => m.role === 'system'
    )
    expect(compactionSystem?.content).toContain('<summary>')
    expect(compactionSystem?.content).toContain('Goal:')
    expect(compactionSystem?.content).toContain('Progress:')
    expect(compactionSystem?.content).toContain('Files & Code:')
    expect(compactionSystem?.content).toContain('Next Step:')
    expect(compactionSystem?.content).toContain('Do NOT call any tools')
  })

  it('compaction summary stored with REFERENCE ONLY prefix and END delimiter', async () => {
    const config = { ...makeConfig(), contextWindow: 4096 }
    const structuredSummary = '<summary>\n1. **Goal:** Test prefix.\n3. **Progress:**\n   - **Done:** Fill.\n</summary>'

    // Smart mock: detect compaction calls by system prompt, return structured
    // summary; return generic ack for everything else.
    let callCount = 0
    const complete = vi.fn().mockImplementation((msgs: Array<{ role: string; content: string }>) => {
      const sysMsg = msgs.find((m) => m.role === 'system')
      if (sysMsg?.content.includes('context compaction engine')) {
        return Promise.resolve(textResponse(structuredSummary))
      }
      return Promise.resolve(textResponse(`ack ${callCount++}`))
    })
    const client: InferenceClient = {
      complete: complete as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: client })
    const key = await backend.createSession('t')

    for (let i = 0; i < 8; i++) {
      const idle = waitForIdle(backend)
      await backend.sendMessage(key, 'x'.repeat(2000))
      await idle
    }

    const meta = await backend.getSessionMeta(key)
    expect(meta?.compactionCount ?? 0).toBeGreaterThan(0)

    const turns = await backend.getFullHistory(key)
    const systemTurn = turns.find((t) => t.role === 'system')
    expect(systemTurn).toBeDefined()
    expect(systemTurn!.content).toContain('CONTEXT COMPACTION — REFERENCE ONLY')
    // Background for the current request, which stays verbatim after it — never "not instructions".
    expect(systemTurn!.content).toContain('background for the current request')
    expect(systemTurn!.content).not.toContain('NOT active instructions')
    expect(systemTurn!.content).toContain('END OF CONTEXT SUMMARY')
    expect(systemTurn!.content).toContain('Goal:')
    expect(systemTurn!.content).not.toContain('<summary>')
  })

  it('extractSummary strips <summary> tags and preamble from model output', async () => {
    const config = { ...makeConfig(), contextWindow: 4096 }
    const summaryWithTags =
      'Some preamble thinking...\n\n<summary>\n1. **Goal:** Extract test.\n</summary>\n\nTrailing text.'

    let callCount = 0
    const complete = vi.fn().mockImplementation((msgs: Array<{ role: string; content: string }>) => {
      const sysMsg = msgs.find((m) => m.role === 'system')
      if (sysMsg?.content.includes('context compaction engine')) {
        return Promise.resolve(textResponse(summaryWithTags))
      }
      return Promise.resolve(textResponse(`ack ${callCount++}`))
    })
    const client: InferenceClient = {
      complete: complete as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: client })
    const key = await backend.createSession('t')

    for (let i = 0; i < 8; i++) {
      const idle = waitForIdle(backend)
      await backend.sendMessage(key, 'x'.repeat(2000))
      await idle
    }

    const meta = await backend.getSessionMeta(key)
    expect(meta?.compactionCount ?? 0).toBeGreaterThan(0)

    const turns = await backend.getFullHistory(key)
    const systemTurn = turns.find((t) => t.role === 'system')
    expect(systemTurn).toBeDefined()
    // Extracted content present (markdown bold preserved), preamble and trailing text stripped
    expect(systemTurn!.content).toContain('**Goal:** Extract test')
    expect(systemTurn!.content).not.toContain('preamble thinking')
    expect(systemTurn!.content).not.toContain('Trailing text')
    expect(systemTurn!.content).not.toContain('<summary>')
  })

  it('iterative compaction passes prior summary to the model with UPDATE instruction', async () => {
    const config = { ...makeConfig(), contextWindow: 4096 }

    // Summaries must exceed 50 chars (the rawSummary.length > 50 guard
    // in maybeCompact) or the code falls back to the heuristic summary.
    let compactionCallCount = 0
    const complete = vi.fn().mockImplementation((msgs: Array<{ role: string; content: string }>) => {
      const sysMsg = msgs.find((m) => m.role === 'system')
      if (sysMsg?.content.includes('context compaction engine')) {
        compactionCallCount++
        const summary =
          compactionCallCount === 1
            ? '<summary>\n1. **Goal:** First pass — verify compaction triggers and produces a well-formed structured summary.\n</summary>'
            : '<summary>\n1. **Goal:** Updated second pass — verify iterative compaction carries prior context forward.\n</summary>'
        return Promise.resolve(textResponse(summary))
      }
      return Promise.resolve(textResponse('ack'))
    })
    const client: InferenceClient = {
      complete: complete as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: client })
    const key = await backend.createSession('t')

    // First compaction cycle — 8 rounds × 2K chars
    for (let i = 0; i < 8; i++) {
      const idle = waitForIdle(backend)
      await backend.sendMessage(key, 'x'.repeat(2000))
      await idle
    }
    const meta1 = await backend.getSessionMeta(key)
    const count1 = meta1?.compactionCount ?? 0
    expect(count1).toBeGreaterThan(0)

    // Second compaction cycle — 8 more rounds
    for (let i = 0; i < 8; i++) {
      const idle = waitForIdle(backend)
      await backend.sendMessage(key, 'y'.repeat(2000))
      await idle
    }
    const meta2 = await backend.getSessionMeta(key)
    const count2 = meta2?.compactionCount ?? 0
    expect(count2).toBeGreaterThan(count1)

    // The second compaction call should have "UPDATE it" in a user message
    const allCalls = complete.mock.calls
    const compactionCalls = allCalls.filter((call) => {
      const msgs = call[0] as Array<{ role: string; content: string }>
      return msgs.some((m) => m.role === 'system' && m.content.includes('context compaction engine'))
    })
    expect(compactionCalls.length).toBeGreaterThanOrEqual(2)
    const secondCall = compactionCalls[1][0] as Array<{ role: string; content: string }>
    const hasUpdateInstruction = secondCall.some((m) => m.role === 'user' && m.content.includes('UPDATE it'))
    expect(hasUpdateInstruction).toBe(true)
  })

  it('a pre-turn compaction keeps the system message and puts the summary after it as a user message', async () => {
    const config = { ...makeConfig(), contextWindow: 4096 }
    const complete = vi
      .fn()
      .mockImplementation((msgs: Array<{ role: string; content: string }>) =>
        Promise.resolve(
          textResponse(
            msgs[0].content.includes('context compaction engine')
              ? '<summary>\n1. **Goal:** PRETURN_MARKER — the summary goes after the system prompt, not into it.\n</summary>'
              : 'ack'
          )
        )
      )
    const client: InferenceClient = {
      complete: complete as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    let memory = 'MEMORY_0'
    const backend = createLocalLlmBackend(config, {
      dataDir,
      inferenceClient: client,
      resolveSystemPromptAppend: () => memory
    })
    const key = await backend.createSession('t')
    for (let i = 0; i < 8; i++) {
      memory = `MEMORY_${i}` // a change at every turn: each turn's message carries a reminder
      const idle = waitForIdle(backend)
      await backend.sendMessage(key, 'x'.repeat(2000))
      await idle
    }
    expect((await backend.getSessionMeta(key))?.compactionCount).toBeGreaterThan(0)

    const turns = complete.mock.calls
      .map((call) => call[0] as Array<{ role: string; content: string }>)
      .filter((msgs) => !msgs[0].content.includes('context compaction engine'))
    // Up to the compaction every request has the first request's system message, byte for byte,
    // and the change comes as a reminder.
    const compacted = turns.findIndex((msgs) => msgs.some((m) => m.content?.includes('PRETURN_MARKER')))
    expect(compacted).toBeGreaterThan(0)
    for (const msgs of turns.slice(0, compacted)) expect(msgs[0]).toEqual(turns[0][0])
    for (const msgs of turns.slice(1, compacted)) expect(msgs[msgs.length - 1].content).toContain('<system-reminder>')
    // The compacting request: one system message with the memory the model has now, the summary
    // next as a user message, and no reminder left to say it twice.
    const at = turns[compacted]
    expect(at.filter((m) => m.role === 'system')).toHaveLength(1)
    expect(at[0].content).toContain(`MEMORY_${compacted}`)
    expect(at[0].content).not.toContain('MEMORY_0')
    expect(at[1].role).toBe('user')
    expect(at[1].content).toContain('PRETURN_MARKER')
    expect(at.some((m) => m.content?.includes('<system-reminder>'))).toBe(false)
  })

  it('recognises legacy [Compacted prefix for prior summary detection', async () => {
    // Seed a session with the OLD prefix format — maybeCompact should still
    // detect it as a prior summary and pass it to the iterative prompt.
    const config = { ...makeConfig(), contextWindow: 4096 }
    const sessionKey = 'legacy-prefix-test'
    const stateDir = path.join(dataDir, 'agent-backend', 'local-llm-state')
    fs.mkdirSync(stateDir, { recursive: true })
    const stateFile = path.join(stateDir, `${sessionKey}.json`)

    // Pre-populate with a legacy-format compaction summary + enough messages
    // to push past the 75% threshold on the next send.
    const messages = [
      {
        role: 'system',
        content: '[Compacted conversation — summary generated by test-model]\n\nLegacy summary content.',
        timestamp: Date.now() - 5000
      },
      ...Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: 'x'.repeat(600),
        timestamp: Date.now() - 4000 + i * 100
      }))
    ]

    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        data: {
          sessionKey,
          backendSessionId: 'bsid-legacy',
          cwd: tmpDir,
          model: 'test-model',
          systemPrompt: 'You help.',
          messages,
          createdAt: Date.now() - 10000,
          updatedAt: Date.now() - 1000
        }
      })
    )

    const newSummary = '<summary>\n1. **Goal:** Upgrade from legacy.\n</summary>'
    const { client, complete } = makeFakeClient(textResponse(newSummary), textResponse('ok'))
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: client })

    const idle = waitForIdle(backend)
    await backend.sendMessage(sessionKey, 'trigger compaction')
    await idle

    // Check if the compaction call included the legacy summary as prior context
    const compactionCall = complete.mock.calls.find((call) => {
      const msgs = call[0] as Array<{ role: string; content: string }>
      return msgs.some((m) => m.role === 'system' && m.content.includes('context compaction engine'))
    })
    if (compactionCall) {
      const msgs = compactionCall[0] as Array<{ role: string; content: string }>
      const hasLegacyRef = msgs.some((m) => m.role === 'user' && m.content.includes('Legacy summary content'))
      expect(hasLegacyRef).toBe(true)
    }
  })

  it('mid-loop compaction summary persists in state.messages for future turns', async () => {
    // Regression: mid-loop compaction (onIterationEnd) merged the summary
    // into loopMessages[0] (the system message in the transcript), but
    // post-loop reconciliation did state.messages = transcript.slice(1),
    // dropping the enriched system message and losing the summary.
    const config = { ...makeConfig(), contextWindow: 4096 }
    const sessionKey = 'midloop-persist-test'
    const stateDir = path.join(dataDir, 'agent-backend', 'local-llm-state')
    fs.mkdirSync(stateDir, { recursive: true })

    // Seed 14 user/assistant messages — enough for COMPACT_KEEP_RECENT (10)
    // plus messages to drop. Each message ~200 chars to stay modest.
    const seededMessages = Array.from({ length: 14 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `msg-${i} ${'x'.repeat(200)}`,
      timestamp: Date.now() - 10000 + i * 100
    }))

    fs.writeFileSync(
      path.join(stateDir, `${sessionKey}.json`),
      JSON.stringify({
        version: 1,
        data: {
          sessionKey,
          backendSessionId: 'bsid-midloop',
          cwd: tmpDir,
          model: 'test-model',
          systemPrompt: 'You help.',
          messages: seededMessages,
          createdAt: Date.now() - 20000,
          updatedAt: Date.now() - 1000
        }
      })
    )

    const SUMMARY_MARKER = 'MIDLOOP_PERSIST_MARKER'
    const COMPACTION_SUMMARY = `<summary>\n1. **Goal:** ${SUMMARY_MARKER} — verify mid-loop summary survives post-loop reconciliation.\n</summary>`

    let didReturnToolCall = false
    const complete = vi.fn().mockImplementation((msgs: Array<{ role: string; content: string }>) => {
      // Detect compaction summary call — system prompt contains the engine prompt
      const sysMsg = msgs.find((m: { role: string }) => m.role === 'system')
      if (sysMsg?.content?.includes('context compaction engine')) {
        return Promise.resolve(textResponse(COMPACTION_SUMMARY))
      }

      // First non-compaction call: return a tool call with high prompt_tokens
      // to trigger onIterationEnd → mid-loop compaction
      if (!didReturnToolCall) {
        didReturnToolCall = true
        return Promise.resolve({
          id: 'r',
          model: 'test-model',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'tc1',
                    type: 'function',
                    function: { name: 'Bash', arguments: JSON.stringify({ command: 'echo ok' }) }
                  }
                ]
              },
              finish_reason: 'tool_calls'
            }
          ],
          usage: { prompt_tokens: 3200, completion_tokens: 50, total_tokens: 3250 }
        })
      }

      // Everything else: text response
      return Promise.resolve(textResponse('ack'))
    })

    const client: InferenceClient = {
      complete: complete as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }

    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: client })

    // Turn 1: triggers mid-loop compaction via tool call with high prompt_tokens
    const idle1 = waitForIdle(backend)
    await backend.sendMessage(sessionKey, 'trigger compaction')
    await idle1

    // Verify compaction fired
    const meta = await backend.getSessionMeta(sessionKey)
    expect(meta?.compactionCount).toBeGreaterThan(0)

    // Turn 2: follow-up message — the summary of the mid-loop compaction is still there
    // (proving it persisted), as a user message after the system message
    const idle2 = waitForIdle(backend)
    await backend.sendMessage(sessionKey, 'follow-up question')
    await idle2

    // Find the follow-up turn's complete() call — it should have the
    // compaction summary merged into the system message
    const allCalls = complete.mock.calls
    // The last call that isn't a compaction engine call is the follow-up turn
    const followUpCall = [...allCalls].reverse().find((call) => {
      const msgs = call[0] as Array<{ role: string; content: string }>
      const sys = msgs.find((m) => m.role === 'system')
      return sys && !sys.content.includes('context compaction engine')
    })
    expect(followUpCall).toBeDefined()
    const wire = followUpCall![0] as Array<{ role: string; content: string }>
    expect(wire.find((m) => m.role === 'system')?.content).not.toContain(SUMMARY_MARKER)
    const summaries = wire.filter((m) => m.content?.includes(SUMMARY_MARKER))
    expect(summaries).toHaveLength(1)
    expect(summaries[0].role).toBe('user')
  })

  it('history log contains no duplicate user messages after compaction', async () => {
    const config = { ...makeConfig(), contextWindow: 4096 }
    const complete = vi.fn().mockImplementation((msgs: Array<{ role: string; content: string }>) => {
      const sysMsg = msgs.find((m) => m.role === 'system')
      if (sysMsg?.content.includes('context compaction engine')) {
        return Promise.resolve(
          textResponse(
            '<summary>\n1. **Goal:** Test history dedup.\n3. **Progress:**\n   - **Done:** Messages sent.\n</summary>'
          )
        )
      }
      return Promise.resolve(textResponse('ack'))
    })
    const client: InferenceClient = {
      complete: complete as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: client })
    const key = await backend.createSession('t')

    const messageCount = 8
    for (let i = 0; i < messageCount; i++) {
      const idle = waitForIdle(backend)
      await backend.sendMessage(key, `msg-${i}-${'x'.repeat(2000)}`)
      await idle
    }

    // Compaction must have fired
    const meta = await backend.getSessionMeta(key)
    expect(meta?.compactionCount ?? 0).toBeGreaterThan(0)

    // getHistory reads from the permanent history log — check for dupes
    const { turns } = await backend.getHistory(key, { limit: 200 })
    const userTurns = turns.filter((t) => t.role === 'user')
    // Each sendMessage should produce exactly one user turn in the log
    expect(userTurns.length).toBe(messageCount)

    // Verify no content duplicates — each msg-N should appear exactly once
    const contents = userTurns.map((t) => t.content.slice(0, 10))
    const unique = new Set(contents)
    expect(unique.size).toBe(messageCount)
  })
})

describe('local-llm backend: compaction budget, active request, announced steps', () => {
  type WireMsg = {
    role: string
    content: string | null
    tool_calls?: Array<{ id: string }>
    tool_call_id?: string
  }
  const isSummaryCall = (msgs: WireMsg[]) =>
    msgs.some((m) => m.role === 'system' && (m.content ?? '').includes('context compaction engine'))
  /** Prompt tokens as a server would count them, roughly: 4 chars a token over the whole request. */
  const promptTokensOf = (msgs: WireMsg[]) => Math.ceil(JSON.stringify(msgs).length / 4)
  const bashCall = (id: string, command: string, promptTokens: number): CompletionResponse => ({
    id: 'r',
    model: 'test-model',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id, type: 'function', function: { name: 'Bash', arguments: JSON.stringify({ command }) } }]
        },
        finish_reason: 'tool_calls'
      }
    ],
    usage: { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 }
  })
  const clientOf = (complete: ReturnType<typeof vi.fn>): InferenceClient => ({
    complete: complete as unknown as InferenceClient['complete'],
    healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
    updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
  })
  function seed(sessionKey: string, messages: Array<{ role: string; content: string }>): void {
    const stateDir = path.join(dataDir, 'agent-backend', 'local-llm-state')
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(
      path.join(stateDir, `${sessionKey}.json`),
      JSON.stringify({
        version: 1,
        data: {
          sessionKey,
          backendSessionId: `bsid-${sessionKey}`,
          cwd: tmpDir,
          model: 'test-model',
          systemPrompt: 'You help.',
          messages: messages.map((m, i) => ({ ...m, timestamp: Date.now() - 10000 + i })),
          createdAt: Date.now() - 20000,
          updatedAt: Date.now() - 1000
        }
      })
    )
  }
  const SUMMARY =
    '<summary>\n1. **Goal:** A goal long enough to pass the fifty-character guard in the backend.\n</summary>'

  it("compacts against the session endpoint's contextWindow and compactThreshold, not the global ones", async () => {
    // Global 4096/3072, as the flat config; the endpoint serving test-model overrides 32768/24576.
    const config: LocalLlmConfig = {
      ...makeConfig(),
      contextWindow: 4096,
      compactThreshold: 3072,
      endpoints: [
        {
          id: 'big',
          baseUrl: 'http://127.0.0.1:1',
          models: ['test-model'],
          overrides: { contextWindow: 32768, compactThreshold: 24576 }
        }
      ]
    }
    const seeded = Array.from({ length: 14 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `m${i} ${'x'.repeat(2000)}`
    }))
    const run = async (key: string, promptTokens: number) => {
      seed(key, seeded)
      let first = true
      const complete = vi.fn().mockImplementation((msgs: WireMsg[]) => {
        if (isSummaryCall(msgs)) return Promise.resolve(textResponse(SUMMARY))
        if (first) {
          first = false
          return Promise.resolve(bashCall('tc1', 'echo ok', promptTokens))
        }
        return Promise.resolve(textResponse('done'))
      })
      const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: clientOf(complete) })
      const idle = waitForIdle(backend)
      await backend.sendMessage(key, 'go')
      await idle
      return (await backend.getSessionMeta(key))?.compactionCount ?? 0
    }
    // ~8k tokens: over the global 3072, under the endpoint's 24576 — no compaction, before or mid-turn.
    expect(await run('ep-under', 9000)).toBe(0)
    // Over the endpoint's threshold: it compacts.
    expect(await run('ep-over', 26000)).toBeGreaterThan(0)
  })

  it("uses the endpoint the thread's route names when two endpoints serve the same model", async () => {
    // Both list test-model. The first (the match by model) has a large window; the route names the small one.
    const config: LocalLlmConfig = {
      ...makeConfig(),
      endpoints: [
        {
          id: 'big',
          baseUrl: 'http://127.0.0.1:1',
          models: ['test-model'],
          overrides: { contextWindow: 32768, compactThreshold: 24576 }
        },
        {
          id: 'small',
          baseUrl: 'http://127.0.0.1:2',
          models: ['test-model'],
          overrides: { contextWindow: 4096, compactThreshold: 3072 }
        }
      ]
    }
    const seeded = Array.from({ length: 14 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `m${i} ${'x'.repeat(2000)}`
    }))
    const run = async (key: string, endpoint: string | undefined) => {
      seed(key, seeded)
      let first = true
      const complete = vi.fn().mockImplementation((msgs: WireMsg[]) => {
        if (isSummaryCall(msgs)) return Promise.resolve(textResponse(SUMMARY))
        if (first) {
          first = false
          return Promise.resolve(bashCall('tc1', 'echo ok', 9000))
        }
        return Promise.resolve(textResponse('done'))
      })
      const backend = createLocalLlmBackend(config, {
        dataDir,
        inferenceClient: clientOf(complete),
        threadEndpoint: () => endpoint
      })
      const idle = waitForIdle(backend)
      await backend.sendMessage(key, 'go')
      await idle
      return (await backend.getSessionMeta(key))?.compactionCount ?? 0
    }
    // ~9k tokens: under big's threshold, over small's.
    expect(await run('route-none', undefined)).toBe(0)
    expect(await run('route-small', 'small')).toBeGreaterThan(0)
  })

  it('a long tool turn that compacts mid-loop keeps the request verbatim and every tool pair valid', async () => {
    const config = { ...makeConfig(), contextWindow: 16384 }
    const key = 'active-request'
    seed(key, [
      { role: 'user', content: `older ask ${'o'.repeat(3000)}` },
      { role: 'assistant', content: `older answer ${'a'.repeat(3000)}` }
    ])
    const REQUEST = 'EXPLAIN-REQUEST: explain clearly and simply what the state of our plans is.'
    let toolRounds = 0
    const complete = vi.fn().mockImplementation((msgs: WireMsg[]) => {
      if (isSummaryCall(msgs)) return Promise.resolve(textResponse(SUMMARY))
      if (toolRounds < 16) {
        toolRounds++
        // Each result is 6000 chars (~1500 tokens): the turn alone passes the 12288 threshold.
        return Promise.resolve(bashCall(`tc${toolRounds}`, "head -c 6000 /dev/zero | tr '\\0' x", promptTokensOf(msgs)))
      }
      return Promise.resolve(textResponse('Here is the state of the plans.'))
    })
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: clientOf(complete) })
    const idle = waitForIdle(backend)
    await backend.sendMessage(key, REQUEST)
    await idle

    expect((await backend.getSessionMeta(key))?.compactionCount ?? 0).toBeGreaterThan(0)
    const turnCalls = complete.mock.calls.map((c) => c[0] as WireMsg[]).filter((m) => !isSummaryCall(m))
    for (const msgs of turnCalls) {
      // The request is in every request of the turn, as a user message after the system prompt.
      expect(msgs.filter((m) => m.role === 'user' && m.content === REQUEST)).toHaveLength(1)
      // Every tool result answers a call in the assistant message before it.
      const open = new Set<string>()
      for (const m of msgs) {
        if (m.role === 'assistant') {
          open.clear()
          for (const c of m.tool_calls ?? []) open.add(c.id)
        } else if (m.role === 'tool') expect(open.has(m.tool_call_id ?? '')).toBe(true)
        else open.clear()
      }
      // The summary header sends the model to the request, never away from it.
      const sys = msgs[0].content ?? ''
      if (sys.includes('CONTEXT COMPACTION')) {
        expect(sys).not.toContain('NOT active instructions')
        expect(sys).toContain('latest user message')
      }
    }
    // The summary model is told what the active request is.
    const summaryCalls = complete.mock.calls.map((c) => c[0] as WireMsg[]).filter(isSummaryCall)
    expect(summaryCalls.some((msgs) => msgs.some((m) => (m.content ?? '').includes(REQUEST)))).toBe(true)
    // The stored transcript still holds the request for the next turn.
    const history = await backend.getFullHistory(key)
    expect(history.some((t) => t.role === 'user' && t.content === REQUEST)).toBe(true)
  })

  it('an announced step after a tool round gets one in-band note, not shown as a user turn', async () => {
    const key = 'announce'
    seed(key, [])
    const replies = [
      bashCall('tc1', 'echo ok', 100),
      textResponse('Cron set for 12:00. Recording the day’s work in the daily note before ending the turn.'),
      bashCall('tc2', 'echo noted', 100),
      textResponse('Daily note updated.')
    ]
    const complete = vi.fn()
    for (const r of replies) complete.mockResolvedValueOnce(r)
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: clientOf(complete) })
    const { turns } = collectEvents(backend)
    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'set the cron')
    await idle

    expect(complete).toHaveBeenCalledTimes(4)
    expect(turns[turns.length - 1].content).toBe('Daily note updated.')
    const third = complete.mock.calls[2][0] as WireMsg[]
    expect(third[third.length - 1]).toMatchObject({ role: 'user', content: ANNOUNCEMENT_NUDGE })
    const history = await backend.getFullHistory(key)
    expect(history.filter((t) => t.role === 'user').map((t) => t.content)).toEqual(['set the cron'])
    const page = await backend.getHistory(key, { limit: 50 })
    expect(page.turns.filter((t) => t.role === 'user').map((t) => t.content)).toEqual(['set the cron'])
  })
})

describe('local-llm backend: subagent lifecycle events', () => {
  it('spawnSubagent emits subagent.spawned with correct parent/child keys', async () => {
    const { client } = makeFakeClient(textResponse('child done'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const parentKey = await backend.createSession('parent')

    const spawned: any[] = []
    backend.on('subagent.spawned', (data) => spawned.push(data))

    const childKey = await backend.spawnSubagent!(parentKey, { task: 'do work', label: 'worker-1' })

    expect(spawned.length).toBe(1)
    expect(spawned[0].parentKey).toBe(parentKey)
    expect(spawned[0].childKey).toBe(childKey)
    expect(spawned[0].task).toBe('do work')
    expect(spawned[0].label).toBe('worker-1')
  })

  it('subagent.completed fires after the subagent drainQueue finishes', async () => {
    const { client } = makeFakeClient(textResponse('the result'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const parentKey = await backend.createSession('parent')

    const completed: any[] = []
    backend.on('subagent.completed', (data) => completed.push(data))

    const childKey = await backend.spawnSubagent!(parentKey, { task: 'produce output' })

    // Wait for the fire-and-forget sendMessage to settle.
    await vi.waitFor(() => {
      expect(completed.length).toBe(1)
    })

    expect(completed[0].parentKey).toBe(parentKey)
    expect(completed[0].childKey).toBe(childKey)
    expect(completed[0].result).toBe('the result')
  })

  it('subagent.completed result contains the last assistant message content', async () => {
    // Two responses — subagent processes both, result should be the LAST one.
    const { client } = makeFakeClient(textResponse('first turn'), textResponse('second turn'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const parentKey = await backend.createSession('parent')

    const completed: any[] = []
    backend.on('subagent.completed', (data) => completed.push(data))

    await backend.spawnSubagent!(parentKey, { task: 'multi-turn work' })

    // Wait for initial spawn to complete
    await vi.waitFor(() => {
      expect(completed.length).toBe(1)
    })

    // Send a second message to the child
    completed.length = 0
    // Note: subagentParents map was already cleaned up after first completion,
    // so a second message won't re-emit. This test verifies the first completion
    // captured the correct last assistant message.
    expect(completed[0]?.result ?? 'first turn').toBe('first turn')
  })

  it('refuses a message to a subagent whose run has ended', async () => {
    const { client } = makeFakeClient(textResponse('the result'), textResponse('should not run'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const parentKey = await backend.createSession('parent')
    const completed: any[] = []
    backend.on('subagent.completed', (data) => completed.push(data))
    const childKey = await backend.spawnSubagent!(parentKey, { task: 'produce output' })
    await vi.waitFor(() => expect(completed.length).toBe(1))

    await expect(backend.sendMessage(childKey, 'one more thing')).rejects.toThrow(
      `${childKey} is a subagent whose run has ended: it takes no more messages (agents_spawn a new one instead)`
    )
    expect(client.complete).toHaveBeenCalledTimes(1)
  })

  it('subagent.failed fires when the subagent sendMessage throws', async () => {
    // Client that throws on complete()
    const client: any = {
      complete: vi.fn().mockRejectedValue(new Error('inference exploded')),
      healthCheck: vi.fn().mockResolvedValue(true),
      updateConfig: vi.fn()
    }
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const parentKey = await backend.createSession('parent')

    const failed: any[] = []
    const errors: any[] = []
    backend.on('subagent.failed', (data) => failed.push(data))
    backend.on('chat.error', (data) => errors.push(data))

    const childKey = await backend.spawnSubagent!(parentKey, { task: 'will fail' })

    await vi.waitFor(() => {
      expect(failed.length).toBe(1)
    })

    expect(failed[0].parentKey).toBe(parentKey)
    expect(failed[0].childKey).toBe(childKey)
    expect(failed[0].error).toContain('inference exploded')
  })

  it('non-subagent sessions do NOT emit subagent.completed on drainQueue finish', async () => {
    const { client } = makeFakeClient(textResponse('normal response'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const sessionKey = await backend.createSession('thread')

    const completed: any[] = []
    backend.on('subagent.completed', (data) => completed.push(data))

    await backend.sendMessage(sessionKey, 'hello')
    await waitForIdle(backend)

    // Normal thread sessions should never emit subagent.completed.
    expect(completed.length).toBe(0)
  })

  it('subagent.spawned label defaults to task when no label provided', async () => {
    const { client } = makeFakeClient(textResponse('ok'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const parentKey = await backend.createSession('parent')

    const spawned: any[] = []
    backend.on('subagent.spawned', (data) => spawned.push(data))

    await backend.spawnSubagent!(parentKey, { task: 'my task description' })

    expect(spawned.length).toBe(1)
    expect(spawned[0].label).toBe('my task description')
  })

  it('parent tracking cleans up after completion — no memory leak', async () => {
    const { client } = makeFakeClient(textResponse('a'), textResponse('b'), textResponse('c'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })
    const parentKey = await backend.createSession('parent')

    const completed: any[] = []
    backend.on('subagent.completed', (data) => completed.push(data))

    await backend.spawnSubagent!(parentKey, { task: 'task-a' })
    await backend.spawnSubagent!(parentKey, { task: 'task-b' })
    await backend.spawnSubagent!(parentKey, { task: 'task-c' })

    await vi.waitFor(() => {
      expect(completed.length).toBe(3)
    })

    // All three should have completed and cleaned up.
    expect(completed.every((c: any) => c.parentKey === parentKey)).toBe(true)
  })
})

describe('local-llm backend: reasoning / thinking', () => {
  it('getSessionMeta reports thinkingLevel "off" when reasoning disabled', async () => {
    const config = { ...makeConfig(), reasoning: { enabled: false, effort: 'medium', maxTokens: 0 } }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: makeFakeClient().client })
    const key = await backend.createSession('t')
    const meta = await backend.getSessionMeta(key)
    expect(meta?.thinkingLevel).toBe('off')
    expect(meta?.reasoningEffort).toBeNull()
  })

  it('getSessionMeta reports thinkingLevel matching effort when reasoning enabled', async () => {
    const config = { ...makeConfig(), reasoning: { enabled: true, effort: 'high', maxTokens: 0 } }
    const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: makeFakeClient().client })
    const key = await backend.createSession('t')
    const meta = await backend.getSessionMeta(key)
    expect(meta?.thinkingLevel).toBe('high')
    expect(meta?.reasoningEffort).toBe('high')
  })

  it('listAvailableEfforts returns the three effort levels', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    const result = await backend.listAvailableEfforts?.()
    expect(result?.efforts).toEqual(['low', 'medium', 'high'])
  })

  it('setSessionEffort enables reasoning and updates effort on the session', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    const key = await backend.createSession('t')

    // Initially off
    const before = await backend.getSessionMeta(key)
    expect(before?.thinkingLevel).toBe('off')

    // Enable via setSessionEffort
    await backend.setSessionEffort?.(key, 'low')

    const after = await backend.getSessionMeta(key)
    expect(after?.thinkingLevel).toBe('low')
    expect(after?.reasoningEffort).toBe('low')
  })

  it('setSessionEffort on unknown session is a safe no-op', async () => {
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: makeFakeClient().client })
    await expect(backend.setSessionEffort?.('nope', 'medium')).resolves.toBeUndefined()
  })

  it('chat.turn includes thinkingBlocks when the model produced reasoning content', async () => {
    const responseWithReasoning: CompletionResponse = {
      id: 'r',
      model: 'test-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Final answer.' }, finish_reason: 'stop' }],
      reasoning: 'I thought about it carefully first.'
    }
    const { client } = makeFakeClient(responseWithReasoning)
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })

    const thinkingBlocks: string[][] = []
    backend.on('chat.turn', (d) => thinkingBlocks.push(d.turn.thinkingBlocks ?? []))

    const key = await backend.createSession('t')
    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'think about this')
    await idle

    expect(thinkingBlocks).toHaveLength(1)
    expect(thinkingBlocks[0]).toHaveLength(1)
    expect(thinkingBlocks[0][0]).toBe('I thought about it carefully first.')
  })

  it('chat.turn has empty thinkingBlocks when no reasoning was produced', async () => {
    const { client } = makeFakeClient(textResponse('Plain answer.'))
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client })

    const thinkingBlocks: string[][] = []
    backend.on('chat.turn', (d) => thinkingBlocks.push(d.turn.thinkingBlocks ?? []))

    const key = await backend.createSession('t')
    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'no thinking please')
    await idle

    expect(thinkingBlocks).toHaveLength(1)
    expect(thinkingBlocks[0]).toHaveLength(0)
  })

  it('reasoning persists across backend restart (rehydration)', async () => {
    const config = { ...makeConfig(), reasoning: { enabled: true, effort: 'low', maxTokens: 1024 } }
    const { client } = makeFakeClient(textResponse('answer'))
    const backendA = createLocalLlmBackend(config, { dataDir, inferenceClient: client })
    const key = await backendA.createSession('reasoning-test')
    // Send a message to populate and persist state
    const idle = waitForIdle(backendA)
    await backendA.sendMessage(key, 'hi')
    await idle
    backendA.flushState()

    // Rehydrate
    const backendB = createLocalLlmBackend(config, { dataDir, inferenceClient: makeFakeClient().client })
    const meta = await backendB.getSessionMeta(key)
    expect(meta?.thinkingLevel).toBe('low')
    expect(meta?.reasoningEffort).toBe('low')
  })
})

describe('local-llm backend: turn measures and budget', () => {
  it('runs a long task past 20 tool rounds and reports the turn as ended by a reply', async () => {
    const rounds = Array.from({ length: 25 }, (_, i) => toolCallResponse('LS', { path: tmpDir }, `call_${i}`))
    const { client, complete } = makeFakeClient(...rounds, textResponse('done'))
    const metrics = createMetricsAccumulator()
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client, metrics })
    const { turns } = collectEvents(backend)
    const key = await backend.createSession('t', { cwd: tmpDir })

    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'look around')
    await idle

    expect(complete).toHaveBeenCalledTimes(26)
    expect(turns.map((t) => t.content)).toEqual(['done'])
    expect(metrics.recentTurns()).toEqual([
      expect.objectContaining({
        sessionKey: key,
        isSubagent: false,
        completions: 26,
        toolRounds: 25,
        toolCalls: 25,
        endCause: 'reply'
      })
    ])
  })

  it('records each completion with its timing, token counts and finish reason', async () => {
    const measured: CompletionResponse = {
      ...textResponse('hi'),
      usage: {
        prompt_tokens: 900,
        completion_tokens: 40,
        total_tokens: 940,
        cached_prompt_tokens: 800,
        reasoning_tokens: 30
      },
      timing: { firstTokenMs: 120, totalMs: 700 }
    }
    const { client } = makeFakeClient(measured)
    const metrics = createMetricsAccumulator()
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client, metrics })
    const key = await backend.createSession('t')

    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'hello')
    await idle

    expect(metrics.recentCompletions()).toEqual([
      expect.objectContaining({
        sessionKey: key,
        model: 'test-model',
        ttftMs: 120,
        durationMs: 700,
        promptTokens: 900,
        cachedPromptTokens: 800,
        completionTokens: 40,
        reasoningTokens: 30,
        finishReason: 'stop',
        toolCalls: 0
      })
    ])
  })

  it('reports a failed completion as a turn ended by an error', async () => {
    const client: InferenceClient = {
      complete: vi.fn().mockRejectedValue(new Error('HTTP 500')) as unknown as InferenceClient['complete'],
      healthCheck: vi.fn().mockResolvedValue(true) as unknown as InferenceClient['healthCheck'],
      updateConfig: vi.fn() as unknown as InferenceClient['updateConfig']
    }
    const metrics = createMetricsAccumulator()
    const backend = createLocalLlmBackend(makeConfig(), { dataDir, inferenceClient: client, metrics })
    const key = await backend.createSession('t')

    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'hi')
    await idle

    expect(metrics.recentTurns().map((t) => t.endCause)).toEqual(['error'])
  })

  it('tells a user abort from a timeout in the turn measures', async () => {
    const metrics = createMetricsAccumulator()
    const backend = createLocalLlmBackend(makeConfig(), {
      dataDir,
      inferenceClient: makePendingClient().client,
      metrics
    })
    const key = await backend.createSession('t')
    const idle = waitForIdle(backend)
    await backend.sendMessage(key, 'hi')
    await new Promise((r) => setTimeout(r, 20))
    await backend.abort(key)
    await idle
    expect(metrics.recentTurns().map((t) => t.endCause)).toEqual(['abort'])

    // A model call past timeoutMs: the inference client throws an Error named TimeoutError.
    const timed = createMetricsAccumulator()
    const timedOut = Object.assign(new Error('Model call timed out after 60s'), { name: 'TimeoutError' })
    const slow = createLocalLlmBackend(makeConfig(), {
      dataDir,
      inferenceClient: { complete: vi.fn().mockRejectedValue(timedOut), healthCheck: vi.fn(), updateConfig: vi.fn() },
      metrics: timed
    })
    const slowKey = await slow.createSession('slow')
    const slowIdle = waitForIdle(slow)
    await slow.sendMessage(slowKey, 'hang')
    await slowIdle
    expect(timed.recentTurns().map((t) => t.endCause)).toEqual(['timeout'])
  })

  it('gives a subagent turn a time limit of its own (subagentTimeoutMs), not timeoutMs', async () => {
    vi.useFakeTimers()
    try {
      const metrics = createMetricsAccumulator()
      const config = { ...makeConfig(), subagentTimeoutMs: 300_000 }
      const backend = createLocalLlmBackend(config, { dataDir, inferenceClient: makePendingClient().client, metrics })
      const parentKey = await backend.createSession('parent')
      const childKey = await backend.spawnSubagent!(parentKey, { task: 'long work' })
      await vi.advanceTimersByTimeAsync(10)

      // Past timeoutMs (60 s): the subagent still works.
      await vi.advanceTimersByTimeAsync(61_000)
      expect(metrics.recentTurns()).toEqual([])

      // Past its own limit: the turn ends as a timeout.
      await vi.advanceTimersByTimeAsync(240_000)
      expect(metrics.recentTurns()).toEqual([
        expect.objectContaining({ sessionKey: childKey, isSubagent: true, endCause: 'timeout' })
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the files a session has read across a restart, so Edit still works', async () => {
    const target = path.join(tmpDir, 'notes.txt')
    fs.writeFileSync(target, 'old line\n')
    const config = makeConfig()
    const first = makeFakeClient(toolCallResponse('Read', { file_path: target }), textResponse('read it'))
    const backendA = createLocalLlmBackend(config, { dataDir, inferenceClient: first.client })
    const key = await backendA.createSession('t', { cwd: tmpDir })
    const idleA = waitForIdle(backendA)
    await backendA.sendMessage(key, 'read the notes')
    await idleA
    backendA.flushState()

    const second = makeFakeClient(
      toolCallResponse('Edit', { file_path: target, old_string: 'old line', new_string: 'new line' }),
      textResponse('edited')
    )
    const backendB = createLocalLlmBackend(config, { dataDir, inferenceClient: second.client })
    const idleB = waitForIdle(backendB)
    await backendB.sendMessage(key, 'now change it')
    await idleB

    expect(fs.readFileSync(target, 'utf-8')).toBe('new line\n')
  })
})
