// The bus events the timeline reads from chat: a turn's start and end with
// its origin, subagent lifecycle with the parent thread, compactions.
// Made-up threads only.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deriveSessionKey, type AgentBackend, type BusEvent, type EventBus } from '@sovereign/core'
import type { ThreadManager } from '@sovereign/threads'
import { createChatModule, type ChatModule } from './chat.js'

function createBus(): EventBus & { events: BusEvent[] } {
  const handlers = new Map<string, Array<(e: BusEvent) => void>>()
  const events: BusEvent[] = []
  return {
    events,
    emit: (event: BusEvent) => {
      events.push(event)
      for (const fn of handlers.get(event.type) ?? []) fn(event)
    },
    on: (pattern: string, handler: (e: BusEvent) => void) => {
      handlers.set(pattern, [...(handlers.get(pattern) ?? []), handler])
      return () =>
        handlers.set(
          pattern,
          (handlers.get(pattern) ?? []).filter((h) => h !== handler)
        )
    },
    once: () => () => {},
    replay: vi.fn() as never,
    history: () => []
  }
}

function createBackend() {
  const handlers = new Map<string, Array<(data: unknown) => void>>()
  const backend = {
    kind: 'claude-code',
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    status: () => 'connected',
    sendMessage: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
    createSession: vi.fn(async () => 's'),
    getHistory: vi.fn(async () => ({ turns: [], hasMore: false })),
    getFullHistory: vi.fn(async () => []),
    on: (event: string, h: (data: unknown) => void) => void handlers.set(event, [...(handlers.get(event) ?? []), h]),
    off: vi.fn(),
    listSessions: vi.fn(async () => []),
    listSubagents: vi.fn(async () => []),
    getSessionMeta: vi.fn(async () => null),
    setSessionModel: vi.fn(async () => {}),
    listAvailableModels: vi.fn(async () => ({ models: [], defaultModel: null })),
    getContextBudget: vi.fn(async () => null)
  }
  const fire = (event: string, data: unknown) => {
    for (const h of handlers.get(event) ?? []) h(data)
  }
  return { backend: backend as unknown as AgentBackend, fire }
}

function createThreads(ids: string[]): ThreadManager {
  const threads = new Map(ids.map((id) => [id, { id, label: `Label ${id}`, archived: false }]))
  return {
    get: (id: string) => threads.get(id),
    resolve: (id: string) => threads.get(id),
    list: () => [...threads.values()],
    touch: () => {}
  } as unknown as ThreadManager
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('chat → timeline bus events', () => {
  let dataDir: string
  let bus: ReturnType<typeof createBus>
  let fire: (event: string, data: unknown) => void
  let backend: AgentBackend
  let chat: ChatModule
  const T = 'thread-a'
  const key = deriveSessionKey(T)
  const of = (type: string) =>
    bus.events.filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>)

  function start() {
    // The thread's session is known from an earlier run, as after a restart.
    fs.mkdirSync(path.join(dataDir, 'chat'), { recursive: true })
    fs.writeFileSync(path.join(dataDir, 'chat', 'session-map.json'), JSON.stringify({ [T]: key }))
    const b = createBackend()
    fire = b.fire
    backend = b.backend
    chat = createChatModule(bus, backend, createThreads([T, 'thread-b']), { dataDir })
  }

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-turns-'))
    bus = createBus()
  })
  afterEach(() => {
    vi.useRealTimers()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  it('a user send starts a turn with its origin; the idle ends it with the duration', async () => {
    start()
    await chat.handleSend(T, 'Fix the gear ratio', undefined, { origin: { modality: 'voice' } })
    await flush()
    expect(of('chat.message.sent')[0]).toMatchObject({ threadId: T, via: 'user' })
    const queueId = of('chat.message.sent')[0]!.queueId
    expect(typeof queueId).toBe('string')
    expect(of('chat.turn.started')).toEqual([
      { threadId: T, via: 'user', modality: 'voice', preview: 'Fix the gear ratio', queueId }
    ])
    fire('chat.status', { sessionKey: key, status: 'working' })
    fire('chat.status', { sessionKey: key, status: 'thinking' })
    expect(of('chat.turn.started')).toHaveLength(1)
    fire('chat.status', { sessionKey: key, status: 'idle' })
    fire('chat.status', { sessionKey: key, status: 'idle' })
    const ended = of('chat.turn.ended')
    expect(ended).toHaveLength(1)
    expect(ended[0]).toMatchObject({ threadId: T, via: 'user', queueId })
    expect(typeof ended[0]!.durationMs).toBe('number')
  })

  it('chat.message.origin carries the text and the queueId that chat.message.sent repeats', async () => {
    start()
    await chat.handleSend(T, 'Fix the gear ratio', undefined, { origin: { modality: 'voice' } })
    await flush()
    const sent = of('chat.message.sent')[0]!
    expect(of('chat.message.origin')[0]).toMatchObject({ queueId: sent.queueId, text: 'Fix the gear ratio' })
  })

  it('a message queued behind a running turn opens its own turn with its own queueId', async () => {
    start()
    await chat.handleSend(T, 'first', undefined, { origin: { modality: 'text' } })
    await flush()
    await chat.handleSend(T, 'second', undefined, { origin: { modality: 'voice' } })
    await flush()
    expect(of('chat.message.sent')).toHaveLength(1)
    expect(of('chat.message.origin')).toHaveLength(2)
    fire('chat.status', { sessionKey: key, status: 'idle' })
    await flush()
    const sent = of('chat.message.sent')
    expect(sent).toHaveLength(2)
    expect(of('chat.turn.started').map((p) => p.queueId)).toEqual(sent.map((p) => p.queueId))
    expect(of('chat.turn.ended')[0]!.queueId).toBe(sent[0]!.queueId)
  })

  it.each([
    [{ synthRole: 'system' as const, via: 'cron' as const }, 'cron'],
    [{ synthRole: 'system' as const, via: 'rethink' as const }, 'rethink'],
    [{ synthRole: 'system' as const, via: 'subagent' as const }, 'subagent'],
    [{ origin: { modality: 'text' as const }, via: 'agent' as const }, 'agent'],
    [{ synthRole: 'system' as const }, 'system'],
    [{ origin: { modality: 'ad4m' as const } }, 'system'],
    [{ origin: { modality: 'cron' as const } }, 'cron'],
    [undefined, 'user']
  ])('send options %j → origin %s', async (opts, via) => {
    start()
    await chat.handleSend(T, 'hello', undefined, opts)
    await flush()
    expect(of('chat.turn.started')[0]).toMatchObject({ threadId: T, via })
    expect(of('chat.message.sent')[0]).toMatchObject({ via })
  })

  it('a turn nobody queued (a resume, a session nudged directly) starts as system', () => {
    start()
    fire('chat.status', { sessionKey: key, status: 'working' })
    expect(of('chat.turn.started')).toEqual([{ threadId: T, via: 'system' }])
  })

  it('a sessions_send into the session marks its next turn as started by another thread', () => {
    start()
    bus.emit({
      type: 'chat.message.injected',
      timestamp: new Date().toISOString(),
      source: 'test',
      payload: { sessionKey: key, via: 'agent', preview: 'Please review' }
    })
    fire('chat.status', { sessionKey: key, status: 'working' })
    expect(of('chat.turn.started')).toEqual([{ threadId: T, via: 'agent', preview: 'Please review' }])
  })

  // `userCaused` on chat.turn.completed decides whether a reply may be spoken.
  describe('whether the user caused the run', () => {
    const typed = { origin: { modality: 'text' as const, deviceId: 'dev-1' } }
    const send = async (opts?: Parameters<ChatModule['handleSend']>[3], text = 'hello') => {
      await chat.handleSend(T, text, undefined, opts)
      await flush()
    }
    const status = (value: string) => fire('chat.status', { sessionKey: key, status: value })
    const reply = (content: string) =>
      fire('chat.turn', {
        sessionKey: key,
        turn: { role: 'assistant', content, timestamp: Date.now(), workItems: [], thinkingBlocks: [] }
      })
    const stream = () => fire('chat.stream', { sessionKey: key, text: 'o' })
    const causes = () => of('chat.turn.completed').map((p) => p.userCaused)
    // Claude Code: the Stop hook's idle, then the turn.
    const claudeRun = () => {
      status('working')
      stream()
      status('idle')
      reply('done')
    }
    // local-llm and the harnesses: the turn, then idle.
    const localRun = () => {
      status('working')
      stream()
      reply('done')
      status('idle')
    }

    it.each([
      ['a message typed in a client', typed, true],
      ['a message spoken in a client', { origin: { modality: 'voice' as const, deviceId: 'dev-1' } }, true],
      ['a cron', { synthRole: 'system' as const, via: 'cron' as const }, false],
      ['a subagent report', { synthRole: 'system' as const, via: 'subagent' as const }, false],
      ['a restart continuation', { synthRole: 'system' as const }, false],
      ['resolved decisions', { origin: { modality: 'text' as const } }, false],
      ['an AD4M mention', { origin: { modality: 'ad4m' as const, deviceId: 'dev-1' } }, false],
      ['a send with no origin', undefined, false]
    ])('%s → %j, in either backend order', async (_name, opts, userCaused) => {
      start()
      await send(opts, 'first')
      claudeRun()
      await send(opts, 'second')
      localRun()
      expect(causes()).toEqual([userCaused, userCaused])
    })

    it('a sessions_send, which skips the queue, starts a background run, also after a user run', async () => {
      start()
      await send(typed)
      claudeRun()
      bus.emit({
        type: 'chat.message.injected',
        timestamp: new Date().toISOString(),
        source: 'test',
        payload: { sessionKey: key, via: 'agent', preview: 'Please review' }
      })
      claudeRun()
      localRun()
      expect(causes()).toEqual([true, false, false])
    })

    it.each([
      ['a background run, then a queued user message', undefined, typed, [false, true]],
      ['a user run, then a queued background message', typed, undefined, [true, false]]
    ])('%s: each turn keeps its own cause (Claude Code order)', async (_name, first, second, expected) => {
      start()
      await send(first, 'first')
      status('working')
      await send(second, 'second')
      // The idle sends the queued message before the first run's turn arrives.
      status('idle')
      await flush()
      reply('first reply')
      status('idle')
      claudeRun()
      expect(causes()).toEqual(expected)
    })

    it.each([
      ['a background run, then a queued user message', undefined, typed, [false, true]],
      ['a user run, then a queued background message', typed, undefined, [true, false]]
    ])('%s: each turn keeps its own cause (turn before idle)', async (_name, first, second, expected) => {
      start()
      await send(first, 'first')
      status('working')
      await send(second, 'second')
      reply('first reply')
      await flush()
      status('idle')
      localRun()
      expect(causes()).toEqual(expected)
    })

    it('a user message sent into a running background run makes that run the user’s', async () => {
      start()
      await send({ synthRole: 'system' }, 'cron work')
      status('working')
      await send({ ...typed, immediate: true }, 'and tell me the result')
      status('idle')
      reply('both done')
      expect(causes()).toEqual([true])
    })

    it('a user message the backend refused leaves the next run a background one', async () => {
      start()
      vi.mocked(backend.sendMessage).mockRejectedValueOnce(new Error('backend down'))
      await send(typed)
      claudeRun()
      expect(causes()).toEqual([false])
    })

    it('a stop forgets the user’s run', async () => {
      start()
      await send(typed)
      status('working')
      await chat.handleAbort(T)
      claudeRun()
      expect(causes()).toEqual([false])
    })
  })

  it('the local-llm order (assistant turn, then the synthesized idle) ends the turn once', async () => {
    start()
    await chat.handleSend(T, 'hi', undefined, undefined)
    await flush()
    fire('chat.turn', {
      sessionKey: key,
      turn: { role: 'assistant', content: 'hello', timestamp: Date.now(), workItems: [], thinkingBlocks: [] }
    })
    expect(of('chat.turn.ended')).toHaveLength(1)
  })

  it('subagents: spawned, done and failed reach the bus with the parent thread; their own turns do not', () => {
    start()
    fire('subagent.spawned', {
      parentKey: key,
      childKey: 'child-1',
      task: 'Port the parser to the new API',
      label: 'Port parser'
    })
    fire('chat.status', { sessionKey: 'child-1', status: 'working' })
    fire('chat.status', { sessionKey: 'child-1', status: 'idle' })
    fire('subagent.completed', {
      parentKey: key,
      childKey: 'child-1',
      result: 'long result text',
      durationMs: 5000,
      parentMessage: 'msg'
    })
    fire('subagent.failed', { parentKey: key, childKey: 'child-2', error: 'stopped by the parent', ended: 'stopped' })
    expect(of('subagent.spawned')).toEqual([
      { threadId: T, parentKey: key, childKey: 'child-1', label: 'Port parser', task: 'Port the parser to the new API' }
    ])
    expect(of('subagent.completed')).toEqual([
      { threadId: T, parentKey: key, childKey: 'child-1', label: 'Port parser', durationMs: 5000 }
    ])
    expect(of('subagent.failed')).toEqual([
      { threadId: T, parentKey: key, childKey: 'child-2', error: 'stopped by the parent', ended: 'stopped' }
    ])
    expect(of('chat.turn.started')).toEqual([])
    expect(JSON.stringify(bus.events)).not.toContain('long result text')
  })

  it('a compaction ending reaches the bus with the thread', () => {
    start()
    fire('chat.compacting', { sessionKey: key, active: true })
    fire('chat.compacting', { sessionKey: key, active: false })
    expect(of('chat.compacted')).toEqual([{ threadId: T }])
  })

  it('the stuck-status reset ends the turn as stuck', () => {
    vi.useFakeTimers()
    start()
    fire('chat.status', { sessionKey: key, status: 'working' })
    vi.advanceTimersByTime(31 * 60_000)
    expect(of('chat.turn.ended')).toEqual([expect.objectContaining({ threadId: T, via: 'system', reason: 'stuck' })])
  })
})
