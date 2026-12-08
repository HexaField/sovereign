import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AgentBackend, AgentBackendKind } from '@sovereign/core'
import { createBackend } from './factory.js'
import { createSessionsRegistry } from '@sovereign/primitives'
import { createBackendEmitter } from '@sovereign/primitives'

function makeStub(kind: AgentBackendKind): AgentBackend {
  const emitter = createBackendEmitter(kind)
  let status: 'connected' | 'disconnected' = 'disconnected'
  return {
    kind,
    connect: async () => {
      status = 'connected'
    },
    disconnect: async () => {
      status = 'disconnected'
    },
    status: () => status,
    sendMessage: async () => {},
    abort: async () => {},
    createSession: async () => `${kind}-session`,
    getHistory: async () => ({ turns: [], hasMore: false }),
    getFullHistory: async () => [],
    on: emitter.on,
    off: emitter.off,
    listSessions: async () => [],
    listSubagents: async () => [],
    getSessionMeta: async () => null,
    setSessionModel: async () => {},
    listAvailableModels: async () => ({ models: [], defaultModel: null }),
    getContextBudget: async () => null,
    // Expose emitter for test injection.
    __emit: emitter.emit
  } as AgentBackend & { __emit: any }
}

describe('createBackend / RoutingBackend', () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sov-factory-'))
  })

  it('routes a registered session to the owning backend', () => {
    const registry = createSessionsRegistry(dataDir, { debounceMs: 0 })
    const cc = makeStub('claude-code')
    const ll = makeStub('local-llm')
    registry.upsert({ threadKey: 'll-thread', sessionKey: 'agent:main:thread:ll-thread', backendKind: 'local-llm' })

    const routing = createBackend({
      enabled: ['claude-code', 'local-llm'],
      default: 'claude-code',
      registry,
      factories: { 'claude-code': () => cc, 'local-llm': () => ll }
    })

    expect(routing.forSession('agent:main:thread:ll-thread').kind).toBe('local-llm')
    expect(routing.forSession('agent:main:thread:other').kind).toBe('claude-code')
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('reads a stored record naming a retired kind (pi) as the default backend', () => {
    // Old sessions.json records may carry backendKind 'pi' — it is no longer
    // selectable, so resolution falls through to the configured default.
    const registry = createSessionsRegistry(dataDir, { debounceMs: 0 })
    const cc = makeStub('claude-code')
    registry.upsert({
      threadKey: 'pi-thread',
      sessionKey: 'agent:main:thread:pi-thread',
      backendKind: 'pi' as AgentBackendKind
    })

    const routing = createBackend({
      enabled: ['claude-code'],
      default: 'claude-code',
      registry,
      factories: { 'claude-code': () => cc }
    })

    expect(routing.forSession('agent:main:thread:pi-thread').kind).toBe('claude-code')
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('routes keys a session owner claims to it, lists it, and forwards its events', () => {
    const registry = createSessionsRegistry(dataDir, { debounceMs: 0 })
    const cc = makeStub('claude-code')
    const harness = Object.assign(makeStub('harness'), { ownsSession: (k: string) => k.startsWith('harness-') })
    const routing = createBackend({
      enabled: ['claude-code'],
      default: 'claude-code',
      registry,
      factories: { 'claude-code': () => cc },
      owners: [harness],
      enabledKinds: () => ['claude-code']
    })

    expect(routing.forSession('harness-1234').kind).toBe('harness')
    expect(routing.forSession('agent:main:thread:other').kind).toBe('claude-code')
    expect(routing.all().map((b) => b.kind)).toEqual(['claude-code', 'harness'])
    expect(routing.forKind('harness')).toBeUndefined()
    const seen: string[] = []
    routing.on('subagent.spawned', (e) => seen.push(e.childKey))
    ;(harness as any).__emit('subagent.spawned', { parentKey: 'p', childKey: 'harness-1234', task: 't' })
    expect(seen).toEqual(['harness-1234'])
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('throws if the default backend is not enabled', () => {
    const registry = createSessionsRegistry(dataDir, { debounceMs: 0 })
    expect(() =>
      createBackend({
        enabled: ['claude-code'],
        default: 'local-llm',
        registry,
        factories: { 'claude-code': () => makeStub('claude-code') }
      })
    ).toThrow(/SOVEREIGN_DEFAULT_BACKEND/)
  })

  it('multiplexes events from every enabled backend', async () => {
    const registry = createSessionsRegistry(dataDir, { debounceMs: 0 })
    const cc = makeStub('claude-code') as AgentBackend & { __emit: any }
    const ll = makeStub('local-llm') as AgentBackend & { __emit: any }
    const routing = createBackend({
      enabled: ['claude-code', 'local-llm'],
      default: 'claude-code',
      registry,
      factories: { 'claude-code': () => cc, 'local-llm': () => ll }
    })

    const seen: any[] = []
    routing.on('chat.stream', (d) => seen.push(d))

    cc.__emit('chat.stream', { sessionKey: 'k1', text: 'from cc' })
    ll.__emit('chat.stream', { sessionKey: 'k2', text: 'from ll' })

    expect(seen.find((e) => e.text === 'from cc' && e.backendKind === 'claude-code')).toBeDefined()
    expect(seen.find((e) => e.text === 'from ll' && e.backendKind === 'local-llm')).toBeDefined()
  })

  it('connectAll / disconnectAll cycles every backend', async () => {
    const registry = createSessionsRegistry(dataDir, { debounceMs: 0 })
    const cc = makeStub('claude-code')
    const ll = makeStub('local-llm')
    const routing = createBackend({
      enabled: ['claude-code', 'local-llm'],
      default: 'claude-code',
      registry,
      factories: { 'claude-code': () => cc, 'local-llm': () => ll }
    })
    await routing.connectAll()
    const connected = routing.statusAll()
    expect(connected['claude-code']).toBe('connected')
    expect(connected['local-llm']).toBe('connected')

    await routing.disconnectAll()
    const disconnected = routing.statusAll()
    expect(disconnected['claude-code']).toBe('disconnected')
    expect(disconnected['local-llm']).toBe('disconnected')
  })

  it('routes unmapped agent: keys to the configured default', () => {
    const registry = createSessionsRegistry(dataDir, { debounceMs: 0 })
    const routing = createBackend({
      enabled: ['claude-code', 'local-llm'],
      default: 'local-llm',
      registry,
      factories: { 'claude-code': () => makeStub('claude-code'), 'local-llm': () => makeStub('local-llm') }
    })
    expect(routing.forSession('agent:main:thread:legacy').kind).toBe('local-llm')
  })

  describe('enabledKinds live filter', () => {
    it('all() returns only backends matching the live enabled list', () => {
      const registry = createSessionsRegistry(dataDir, { debounceMs: 0 })
      let liveEnabled: AgentBackendKind[] = ['claude-code', 'local-llm']

      const routing = createBackend({
        enabled: ['claude-code', 'local-llm'],
        default: 'claude-code',
        registry,
        factories: { 'claude-code': () => makeStub('claude-code'), 'local-llm': () => makeStub('local-llm') },
        enabledKinds: () => liveEnabled
      })

      expect(routing.all().map((b) => b.kind)).toEqual(['claude-code', 'local-llm'])

      // Simulate removing local-llm from config at runtime — no restart needed.
      liveEnabled = ['claude-code']
      expect(routing.all().map((b) => b.kind)).toEqual(['claude-code'])
    })

    it('all() returns all instantiated backends when enabledKinds is omitted', () => {
      const registry = createSessionsRegistry(dataDir, { debounceMs: 0 })
      const routing = createBackend({
        enabled: ['claude-code', 'local-llm'],
        default: 'claude-code',
        registry,
        factories: { 'claude-code': () => makeStub('claude-code'), 'local-llm': () => makeStub('local-llm') }
      })

      expect(routing.all().map((b) => b.kind)).toEqual(['claude-code', 'local-llm'])
    })

    it('forSession still routes correctly to a backend excluded from all()', () => {
      // A session bound to a disabled backend must still be served — it was
      // already running when the config changed. Removing from all() only
      // hides it from listing (e.g. the UI dropdown); it does not destroy it.
      const registry = createSessionsRegistry(dataDir, { debounceMs: 0 })
      registry.upsert({ threadKey: 'll-thread', sessionKey: 'agent:main:thread:ll-thread', backendKind: 'local-llm' })
      let liveEnabled: AgentBackendKind[] = ['claude-code']

      const routing = createBackend({
        enabled: ['claude-code', 'local-llm'],
        default: 'claude-code',
        registry,
        factories: { 'claude-code': () => makeStub('claude-code'), 'local-llm': () => makeStub('local-llm') },
        enabledKinds: () => liveEnabled
      })

      // local-llm excluded from listing...
      expect(routing.all().map((b) => b.kind)).toEqual(['claude-code'])
      // ...but existing session still routes to it.
      expect(routing.forSession('agent:main:thread:ll-thread').kind).toBe('local-llm')
    })
  })
})
