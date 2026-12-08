// What counts as thread activity, with the real thread manager and event bus:
// a restart's resume traffic must not move a thread's time; real work must.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { createEventBus } from '@sovereign/core'
import type { AgentBackend, AgentBackendEvents, ParsedTurn } from '@sovereign/core'
import { createThreadManager } from '@sovereign/threads'
import type { ThreadManager } from '@sovereign/threads'
import { createChatModule } from './chat.js'
import type { ChatModule } from './chat.js'

const PAST = 1_000_000

describe('thread activity from chat', () => {
  let dataDir: string
  let threads: ThreadManager
  let chat: ChatModule
  let handlers: Map<string, Array<(data: unknown) => void>>
  let id: string

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-activity-'))
    const bus = createEventBus(dataDir)
    threads = createThreadManager(bus, dataDir)
    handlers = new Map()
    const backend = {
      kind: 'claude-code',
      status: () => 'connected',
      sendMessage: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
      on: (event: string, handler: (data: unknown) => void) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler])
      },
      off: () => {}
    } as unknown as AgentBackend
    chat = createChatModule(bus, backend, threads, { dataDir: path.join(dataDir, 'chat-data') })
    id = threads.create({ label: 'quiet' }).id
    threads.get(id)!.lastActivity = PAST
  })

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const fire = <K extends keyof AgentBackendEvents>(event: K, data: AgentBackendEvents[K]) => {
    for (const handler of handlers.get(event) ?? []) handler(data)
  }
  const turn = (role: ParsedTurn['role'], timestamp: number): ParsedTurn => ({
    role,
    content: 'text',
    timestamp,
    workItems: [],
    thinkingBlocks: []
  })
  const lastActivity = () => threads.get(id)!.lastActivity

  it('does not move on a restart continuation, a system turn or status events', async () => {
    await chat.handleSend(id, '[Resumed after server restart] continue', undefined, { synthRole: 'system' })
    fire('chat.status', { sessionKey: id, status: 'working' })
    fire('chat.turn', { sessionKey: id, turn: turn('system', Date.now()) })
    fire('chat.turn', { sessionKey: id, turn: turn('user', Date.now()) })
    fire('chat.status', { sessionKey: id, status: 'idle' })
    expect(lastActivity()).toBe(PAST)
  })

  it('moves when a user sends a message', async () => {
    const before = Date.now()
    await chat.handleSend(id, 'hello')
    expect(lastActivity()).toBeGreaterThanOrEqual(before)
  })

  it('takes the assistant turn’s own time, so a replayed old turn does not read as new', () => {
    fire('chat.turn', { sessionKey: id, turn: turn('assistant', PAST + 5000) })
    expect(lastActivity()).toBe(PAST + 5000)
    fire('chat.turn', { sessionKey: id, turn: turn('assistant', PAST - 5000) })
    expect(lastActivity()).toBe(PAST + 5000)
  })

  it('moves while a run produces output', () => {
    const at = Date.now()
    fire('chat.work', { sessionKey: id, work: { type: 'tool_call', name: 'Bash', timestamp: at } })
    expect(lastActivity()).toBe(at)
  })

  it('moves on streamed reply text', () => {
    const before = Date.now()
    fire('chat.stream', { sessionKey: id, text: 'partial reply' })
    expect(lastActivity()).toBeGreaterThanOrEqual(before)
  })

  it('does not rewrite the thread for every output event of a run', () => {
    const touch = vi.spyOn(threads, 'touch')
    const at = Date.now()
    for (let i = 0; i < 50; i++) {
      fire('chat.work', { sessionKey: id, work: { type: 'tool_call', name: 'Bash', timestamp: at + i } })
    }
    expect(touch).toHaveBeenCalledTimes(1)
  })

  it('shows the agent working from the status events until it goes idle', () => {
    fire('chat.status', { sessionKey: id, status: 'working' })
    expect(threads.get(id)!.agentStatus).toBe('working')
    fire('chat.status', { sessionKey: id, status: 'idle' })
    expect(threads.get(id)!.agentStatus).toBe('idle')
  })

  it('counts subagents the backend reports', () => {
    fire('subagent.spawned', { parentKey: id, childKey: 'child', label: 'helper', task: 'look' })
    expect(threads.get(id)!.runningSubagents).toBe(1)
    fire('subagent.completed', { parentKey: id, childKey: 'child', result: 'done' })
    expect(threads.get(id)!.runningSubagents).toBe(0)
    expect(lastActivity()).toBe(PAST)
  })
})
