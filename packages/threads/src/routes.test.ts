import { describe, it, expect, beforeEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createEventBus } from '@sovereign/core'
import type { AgentBackend, SessionMeta } from '@sovereign/core'
import { createThreadManager } from './threads.js'
import { createThreadRoutes } from './routes.js'
import type { ThreadManager } from './types.js'

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-routes-'))
}

// Minimal forward handler stub
const forwardHandler = {
  forward: () => ({ success: true })
}

/** In-memory stub of the AgentBackend surface needed by thread routes. */
function createStubBackend(
  initial: Record<string, SessionMeta> = {},
  kind: AgentBackend['kind'] = 'claude-code'
): AgentBackend {
  const sessionMetas = new Map<string, SessionMeta>(Object.entries(initial))
  let availableModels: { models: string[]; defaultModel: string | null } = { models: [], defaultModel: null }

  const noop = () => {}
  const noopAsync = async () => {}

  const backend: AgentBackend = {
    kind,
    connect: noopAsync,
    disconnect: noopAsync,
    status: () => 'connected',
    sendMessage: noopAsync,
    abort: noopAsync,
    createSession: async () => 'session-key',
    getHistory: async () => ({ turns: [], hasMore: false }),
    getFullHistory: async () => [],
    on: noop as any,
    off: noop as any,
    listSessions: async () => [],
    listSubagents: async () => [],
    getSessionMeta: async (sessionKey: string) => sessionMetas.get(sessionKey) ?? null,
    setSessionModel: async (sessionKey, provider, model) => {
      const existing = sessionMetas.get(sessionKey)
      sessionMetas.set(sessionKey, {
        ...(existing ?? { sessionKey }),
        modelProvider: provider,
        model
      })
    },
    listAvailableModels: async () => availableModels,
    getContextBudget: async () => null
  }
  // expose model-setter helper for tests
  ;(backend as any).__setAvailableModels = (m: { models: string[]; defaultModel: string | null }) => {
    availableModels = m
  }
  ;(backend as any).__getSessions = () => sessionMetas
  return backend
}

describe('Thread Routes — Model Switching', () => {
  let app: ReturnType<typeof express>
  let dataDir: string
  let tm: ThreadManager
  let backend: AgentBackend

  beforeEach(() => {
    dataDir = makeTmpDir()
    const bus = createEventBus(dataDir)
    tm = createThreadManager(bus, dataDir)

    backend = createStubBackend()
    app = express()
    app.use(express.json())
    app.use(createThreadRoutes(tm, forwardHandler as any, { backend }))
  })

  it('GET /api/models returns available models', async () => {
    ;(backend as any).__setAvailableModels({ models: ['m1', 'm2'], defaultModel: 'm1' })
    const res = await request(app).get('/api/models')
    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('models')
    expect(res.body).toHaveProperty('defaultModel')
    expect(Array.isArray(res.body.models)).toBe(true)
    expect(res.body.models).toEqual(['m1', 'm2'])
  })

  it('PATCH /api/threads/:key/model updates session model via backend', async () => {
    const thread = tm.create({ label: 'test-thread' })
    // Bare-UUID scheme: the session key IS the bare thread id.
    const sessionKey = thread.id
    ;(backend as any).__getSessions().set(sessionKey, {
      sessionKey,
      model: 'gpt-4o',
      modelProvider: 'github-copilot'
    })

    const res = await request(app)
      .patch(`/api/threads/${encodeURIComponent(thread.id)}/model`)
      .send({ model: 'github-copilot/claude-opus-4.6' })

    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)

    const updated = (backend as any).__getSessions().get(sessionKey) as SessionMeta
    expect(updated.model).toBe('claude-opus-4.6')
    expect(updated.modelProvider).toBe('github-copilot')
  })

  it('PATCH /api/threads/:key/model returns 400 without model', async () => {
    const thread = tm.create({ label: 'test' })
    const res = await request(app)
      .patch(`/api/threads/${encodeURIComponent(thread.id)}/model`)
      .send({})
    expect(res.status).toBe(400)
  })

  it('PATCH /api/threads/:key/model returns 404 for unknown thread', async () => {
    const res = await request(app)
      .patch('/api/threads/nonexistent/model')
      .send({ model: 'github-copilot/claude-opus-4.6' })
    expect(res.status).toBe(404)
  })

  it('GET /api/threads/:key/crons lists only the crons whose threadKey is that thread', async () => {
    const cronService = {
      list: async () => [
        { id: 'a', threadKey: 'alpha' },
        { id: 'b', threadKey: 'beta' },
        { id: 'c', threadKey: 'beta', payload: { message: 'mentions alpha in text' } }
      ]
    }
    const cronApp = express()
    cronApp.use(express.json())
    cronApp.use(createThreadRoutes(tm, forwardHandler as any, { backend, cronService: cronService as any }))
    const res = await request(cronApp).get('/api/threads/alpha/crons')
    expect(res.status).toBe(200)
    expect(res.body.crons.map((c: { id: string }) => c.id)).toEqual(['a'])
  })

  describe('session-info reports backend metadata verbatim', () => {
    it('returns the stored model and provider without rewriting', async () => {
      const thread = tm.create({ label: 'drift-test' })
      // Bare-UUID scheme: the session key IS the bare thread id.
      const sessionKey = thread.id
      ;(backend as any).__getSessions().set(sessionKey, {
        sessionKey,
        model: 'gpt-5.2-codex',
        modelProvider: 'openai',
        totalTokens: 100
      })

      const res = await request(app).get(`/api/threads/${encodeURIComponent(thread.id)}/session-info`)
      expect(res.status).toBe(200)
      expect(res.body.model).toBe('gpt-5.2-codex')
      expect(res.body.modelProvider).toBe('openai')
      expect(res.body.totalTokens).toBe(100)
    })

    it('reports the backend default model before the thread has a session', async () => {
      const thread = tm.create({ label: 'no-sessions-test' })
      ;(backend as any).__setAvailableModels({ models: [], defaultModel: 'anthropic/claude-opus-5-5' })
      const res = await request(app).get(`/api/threads/${encodeURIComponent(thread.id)}/session-info`)
      expect(res.status).toBe(200)
      expect(res.body.model).toBe('claude-opus-5-5')
      expect(res.body.modelProvider).toBe('anthropic')
    })

    it('returns null model fields when there is no session and no backend default', async () => {
      const thread = tm.create({ label: 'no-default-test' })
      ;(backend as any).__setAvailableModels({ models: [], defaultModel: null })
      const res = await request(app).get(`/api/threads/${encodeURIComponent(thread.id)}/session-info`)
      expect(res.status).toBe(200)
      expect(res.body.model).toBeNull()
      expect(res.body.modelProvider).toBeNull()
    })
  })

  it('POST /api/models/reset-gpt is removed (endpoint no longer exists)', async () => {
    const res = await request(app).post('/api/models/reset-gpt')
    expect(res.status).toBe(404)
  })
})

/**
 * Subagent-listing routes must be registered BEFORE `/api/threads/:key`
 * (Express matches in registration order; `:key` would otherwise eat
 * the literal segment "active-subagents" / "gateway-sessions" and return
 * "Thread not found").
 */
describe('Thread Routes — context window reaches the session', () => {
  let app: ReturnType<typeof express>
  let tm: ThreadManager
  let windows: Map<string, number | undefined>

  beforeEach(() => {
    const dataDir = makeTmpDir()
    tm = createThreadManager(createEventBus(dataDir), dataDir)
    windows = new Map()
    const backend = createStubBackend()
    backend.setSessionContextWindow = async (sessionKey, value) => {
      windows.set(sessionKey, value)
    }
    app = express()
    app.use(express.json())
    app.use(createThreadRoutes(tm, forwardHandler as any, { backend }))
  })

  it('POST /api/threads with a contextWindow sets it on the not-yet-started session', async () => {
    const res = await request(app).post('/api/threads').send({ label: 'w', contextWindow: 50 })
    expect(res.status).toBe(201)
    expect(windows.get(res.body.thread.id)).toBe(50)
  })

  it('PATCH /api/threads/:key with a contextWindow updates the session too', async () => {
    const created = await request(app).post('/api/threads').send({ label: 'w' })
    const id = created.body.thread.id
    expect(windows.has(id)).toBe(false)
    await request(app).patch(`/api/threads/${id}`).send({ contextWindow: 1_000_000 })
    expect(windows.get(id)).toBe(1_000_000)
  })
})

describe('Thread Routes — Subagent Listing (route-order regression)', () => {
  let app: ReturnType<typeof express>
  let dataDir: string
  let tm: ThreadManager
  let backend: AgentBackend

  /**
   * Helper: build a RoutingBackend-shaped object that wraps a single backend
   * so the route's `('all' in routing)` check passes.
   */
  function asRouting(b: AgentBackend) {
    return {
      all: () => [{ kind: 'claude-code' as const, backend: b }],
      default: () => b,
      forSession: () => b,
      forKind: () => b,
      connectAll: async () => {},
      disconnectAll: async () => {}
    }
  }

  beforeEach(() => {
    dataDir = makeTmpDir()
    const bus = createEventBus(dataDir)
    tm = createThreadManager(bus, dataDir)
    backend = createStubBackend()
    app = express()
    app.use(express.json())
    app.use(createThreadRoutes(tm, forwardHandler as any, { backend: asRouting(backend) as any }))
  })

  it('GET /api/threads/active-subagents is NOT shadowed by /api/threads/:key (returns 200, not 404)', async () => {
    // Pre-fix: GET /api/threads/active-subagents matched `/api/threads/:key`
    // (registered earlier in routes.ts:114) with key="active-subagents",
    // threadManager.get(key) returned undefined → 404 "Thread not found".
    // Post-fix: the static route is registered first and serves a JSON body.
    const res = await request(app).get('/api/threads/active-subagents')
    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('subagents')
    // 404 body would have been `{ error: 'Thread not found' }` — explicitly
    // assert that error field is absent so a future regression of the route
    // order surfaces here.
    expect(res.body.error).toBeUndefined()
  })

  it('GET /api/threads/gateway-sessions is NOT shadowed by /api/threads/:key (returns 200, not 404)', async () => {
    const res = await request(app).get('/api/threads/gateway-sessions')
    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('sessions')
    expect(res.body.error).toBeUndefined()
  })

  it('GET /api/threads/active-subagents groups live subagents by parent thread', async () => {
    // Two live subagents under different parents + one idle (must be filtered out).
    ;(backend as any).listSessions = async (filter?: { kind?: string }) => {
      if (filter?.kind !== 'subagent') return []
      return [
        {
          key: 'agent:main:subagent:abc',
          backendSessionId: 'abc',
          kind: 'subagent',
          label: 'Explore',
          lastActivity: Date.now(),
          agentStatus: 'working',
          parentKey: 'agent:main:thread:neural-nets'
        },
        {
          key: 'agent:main:subagent:def',
          backendSessionId: 'def',
          kind: 'subagent',
          label: 'general-purpose',
          lastActivity: Date.now(),
          agentStatus: 'working',
          parentKey: 'agent:main:main'
        },
        {
          key: 'agent:main:subagent:ghi',
          backendSessionId: 'ghi',
          kind: 'subagent',
          label: 'general-purpose',
          lastActivity: Date.now(),
          agentStatus: 'idle', // must be filtered out
          parentKey: 'agent:main:thread:neural-nets'
        }
      ]
    }
    const res = await request(app).get('/api/threads/active-subagents')
    expect(res.status).toBe(200)
    expect(res.body.subagents).toBeDefined()
    expect(res.body.subagents['neural-nets']).toHaveLength(1)
    expect(res.body.subagents['neural-nets'][0]).toMatchObject({
      sessionKey: 'agent:main:subagent:abc',
      label: 'Explore',
      status: 'working'
    })
    expect(res.body.subagents['main']).toHaveLength(1)
    expect(res.body.subagents['main'][0]).toMatchObject({ label: 'general-purpose' })
  })

  it('GET /api/threads/active-subagents returns empty map when no subagents are live', async () => {
    ;(backend as any).listSessions = async () => []
    const res = await request(app).get('/api/threads/active-subagents')
    expect(res.status).toBe(200)
    expect(res.body.subagents).toEqual({})
  })
})

/**
 * `/api/threads/:key/context-health` replaced the retired Cozempic
 * guard-daemon health check with the Layer 1 filter's status.
 */
describe('Thread Routes — Context Management Health (Layer 1)', () => {
  let app: ReturnType<typeof express>
  let dataDir: string
  let tm: ThreadManager
  let backend: AgentBackend

  function setup(getContextManagementConfig?: () => { filter?: { enabled?: boolean } }) {
    dataDir = makeTmpDir()
    const bus = createEventBus(dataDir)
    tm = createThreadManager(bus, dataDir)
    backend = createStubBackend()
    app = express()
    app.use(express.json())
    app.use(createThreadRoutes(tm, forwardHandler as any, { backend, getContextManagementConfig }))
  }

  it('returns 404 for an unknown thread', async () => {
    setup()
    const res = await request(app).get('/api/threads/nonexistent/context-health')
    expect(res.status).toBe(404)
  })

  it('defaults the filter to enabled + zeroed stats when no session and no config getter exist', async () => {
    // Mirrors a brand-new thread: no live backend session yet, and the
    // stub backend never implements getContextManagementStatus — the route
    // must fall back to the config-derived enabled flag without throwing.
    setup()
    const thread = tm.create({ label: 'ctx-health-defaults' })
    const res = await request(app).get(`/api/threads/${encodeURIComponent(thread.id)}/context-health`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      healthy: true,
      layer1: { enabled: true, trimCount: 0, trimBytesReclaimed: 0, dedupCount: 0, dedupBytesReclaimed: 0 }
    })
  })

  it('reports healthy=false when config disables the filter', async () => {
    setup(() => ({ filter: { enabled: false } }))
    const thread = tm.create({ label: 'ctx-health-layer1-disabled' })
    const res = await request(app).get(`/api/threads/${encodeURIComponent(thread.id)}/context-health`)
    expect(res.status).toBe(200)
    expect(res.body.healthy).toBe(false)
    expect(res.body.layer1.enabled).toBe(false)
  })

  it('surfaces live Layer 1 filter stats from the backend', async () => {
    setup()
    const thread = tm.create({ label: 'ctx-health-live' })
    const sessionKey = thread.id
    ;(backend as any).getContextManagementStatus = async (key: string) => {
      expect(key).toBe(sessionKey)
      return {
        filter: {
          trimCount: 4,
          trimBytesReclaimed: 2048,
          dedupCount: 2,
          dedupBytesReclaimed: 512,
          signatureStripCount: 1,
          seenHashes: 6
        }
      }
    }

    const res = await request(app).get(`/api/threads/${encodeURIComponent(thread.id)}/context-health`)
    expect(res.status).toBe(200)
    expect(res.body.layer1).toMatchObject({
      enabled: true,
      trimCount: 4,
      trimBytesReclaimed: 2048,
      dedupCount: 2,
      dedupBytesReclaimed: 512
    })
  })

  it('serves no session recycle or cleanup route', async () => {
    setup()
    const thread = tm.create({ label: 'ctx-no-recycle' })
    expect((await request(app).post(`/api/threads/${encodeURIComponent(thread.id)}/recycle`)).status).toBe(404)
    expect((await request(app).post('/api/sessions/cleanup')).status).toBe(404)
  })
})

/**
 * The harness profile is the one selector for a thread's backend and its
 * subagents' backend. `PATCH /api/threads/:key` takes `harness` (a profile
 * name, validated + rebound like PATCH /backend) and `subagentHarness`
 * (any profile name; '' clears). A thread carrying only the legacy
 * `subagentBackend` field reads as the profile whose adapter matches.
 */
describe('Thread Routes — harness profiles', () => {
  let app: ReturnType<typeof express>
  let dataDir: string
  let tm: ThreadManager
  let claude: AgentBackend
  let local: AgentBackend
  let acp: AgentBackend
  let created: Array<{ kind: string; label?: string; opts?: { seedHistory?: unknown[] } }>
  let bindings: Array<{ threadKey: string; backendKind: string }>
  let lookupResult: { backendKind: string; cwd?: string } | undefined

  const profiles = {
    claude: { adapter: 'claude' as const },
    local: { adapter: 'local-llm' as const },
    devin: { adapter: 'devin' as const, model: 'swe-2-high' },
    pi: { adapter: 'pi' as const, model: 'm-pi' },
    codex: { adapter: 'codex' as const, model: 'm-codex' }
  }

  function routingStub() {
    const byKind: Record<string, AgentBackend> = {
      'claude-code': claude,
      'local-llm': local,
      acp
    }
    return {
      all: () => [
        { kind: 'claude-code' as const, backend: claude },
        { kind: 'local-llm' as const, backend: local },
        { kind: 'acp' as const, backend: acp }
      ],
      default: () => claude,
      forSession: () => claude,
      forKind: (kind: string) => byKind[kind],
      bindThread: (record: { threadKey: string; sessionKey: string; backendKind: string }) => {
        bindings.push(record)
        return record
      },
      lookup: () => lookupResult,
      connectAll: async () => {},
      disconnectAll: async () => {}
    }
  }

  beforeEach(() => {
    dataDir = makeTmpDir()
    tm = createThreadManager(createEventBus(dataDir), dataDir)
    created = []
    bindings = []
    lookupResult = undefined
    claude = createStubBackend()
    local = createStubBackend({}, 'local-llm')
    acp = createStubBackend({}, 'acp')
    for (const [kind, b] of [
      ['claude-code', claude],
      ['local-llm', local],
      ['acp', acp]
    ] as const) {
      b.createSession = async (label, opts) => {
        created.push({ kind, label, opts })
        return 'session-key'
      }
    }
    app = express()
    app.use(express.json())
    app.use(
      createThreadRoutes(tm, forwardHandler as any, {
        backend: routingStub() as any,
        harnesses: {
          profiles: () => profiles,
          endpoints: () => ({}),
          defaultName: () => 'claude',
          // Mirrors the server's harnessCwdError wiring: private dirs and
          // paths outside the profile's allowedRoots are refused.
          checkHarnessCwd: (name, cwd) =>
            cwd.includes('.sovereign')
              ? `${name} may not run in ${cwd}: private directory`
              : cwd.startsWith('/etc')
                ? `${name} may not run in ${cwd}: not under allowedRoots`
                : undefined
        }
      })
    )
  })

  it('GET /api/harnesses lists every profile with its thread capability', async () => {
    const res = await request(app).get('/api/harnesses')
    expect(res.status).toBe(200)
    expect(res.body.harnesses).toEqual([
      { name: 'claude', adapter: 'claude', thread: true, subagent: true },
      { name: 'local', adapter: 'local-llm', thread: true, subagent: true },
      { name: 'devin', adapter: 'devin', model: 'swe-2-high', thread: true, subagent: true },
      { name: 'pi', adapter: 'pi', model: 'm-pi', thread: true, subagent: true },
      { name: 'codex', adapter: 'codex', model: 'm-codex', thread: false, subagent: true }
    ])
  })

  it('GET /api/models?harness=<name> serves the mapped backend for a thread-capable profile', async () => {
    ;(local as any).__setAvailableModels({ models: ['qwen3'], defaultModel: 'qwen3' })
    const res = await request(app).get('/api/models?harness=local')
    expect(res.status).toBe(200)
    expect(res.body.models).toEqual(['qwen3'])
  })

  it('GET /api/models?harness=<name> serves the mapped acp backend for an ACP profile', async () => {
    ;(acp as any).__setAvailableModels({ models: ['swe-2-high'], defaultModel: 'swe-2-high' })
    const res = await request(app).get('/api/models?harness=devin')
    expect(res.status).toBe(200)
    expect(res.body.models).toEqual(['swe-2-high'])
  })

  it('GET /api/models?harness=<name> serves the profile model for a runner-only profile', async () => {
    const res = await request(app).get('/api/models?harness=codex')
    expect(res.status).toBe(200)
    expect(res.body.models).toEqual(['m-codex'])
    expect(res.body.defaultModel).toBe('m-codex')
  })

  it('PATCH /api/threads/:key {harness: devin} binds the thread to the acp backend', async () => {
    const thread = tm.create({ label: 'h' })
    const res = await request(app).patch(`/api/threads/${thread.id}`).send({ harness: 'devin' })
    expect(res.status).toBe(200)
    expect(tm.get(thread.id)?.harness).toBe('devin')
    expect(created).toEqual([
      { kind: 'acp', label: 'h', opts: expect.objectContaining({ threadKey: thread.id, harness: 'devin' }) }
    ])
    expect(bindings).toEqual([{ threadKey: thread.id, sessionKey: thread.id, backendKind: 'acp' }])
  })

  it('PATCH /api/threads/:key {harness: devin} refuses a thread whose cwd is under ~/.sovereign', async () => {
    const thread = tm.create({ label: 'h' })
    lookupResult = { backendKind: 'claude-code', cwd: `${dataDir}/../home/.sovereign/notes` }
    const res = await request(app).patch(`/api/threads/${thread.id}`).send({ harness: 'devin' })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/private/)
    expect(tm.get(thread.id)?.harness).toBeUndefined()
    expect(created).toEqual([])
  })

  it('POST /api/threads {harness: devin, cwd} refuses a cwd outside the profile roots', async () => {
    const res = await request(app).post('/api/threads').send({ label: 'h', harness: 'devin', cwd: '/etc/sovereign' })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/allowedRoots/)
  })

  it('PATCH /api/threads/:key {harness} stores the profile and rebinds the thread with its history seeded', async () => {
    const thread = tm.create({ label: 'h' })
    const res = await request(app).patch(`/api/threads/${thread.id}`).send({ harness: 'local' })
    expect(res.status).toBe(200)
    expect(tm.get(thread.id)?.harness).toBe('local')
    expect(created).toEqual([
      { kind: 'local-llm', label: 'h', opts: expect.objectContaining({ threadKey: thread.id }) }
    ])
    expect(bindings).toEqual([{ threadKey: thread.id, sessionKey: thread.id, backendKind: 'local-llm' }])
  })

  it('PATCH /api/threads/:key {harness} rejects an unknown profile', async () => {
    const thread = tm.create({ label: 'h' })
    const res = await request(app).patch(`/api/threads/${thread.id}`).send({ harness: 'nope' })
    expect(res.status).toBe(400)
    expect(tm.get(thread.id)?.harness).toBeUndefined()
    expect(created).toEqual([])
  })

  it('PATCH /api/threads/:key {harness} rejects a profile that cannot run a thread', async () => {
    const thread = tm.create({ label: 'h' })
    const res = await request(app).patch(`/api/threads/${thread.id}`).send({ harness: 'codex' })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/codex/)
    expect(tm.get(thread.id)?.harness).toBeUndefined()
  })

  it('PATCH /api/threads/:key {subagentHarness} stores, rejects unknown, and clears on empty string', async () => {
    const thread = tm.create({ label: 'h' })
    expect((await request(app).patch(`/api/threads/${thread.id}`).send({ subagentHarness: 'devin' })).status).toBe(200)
    expect(tm.get(thread.id)?.subagentHarness).toBe('devin')
    expect((await request(app).patch(`/api/threads/${thread.id}`).send({ subagentHarness: 'nope' })).status).toBe(400)
    expect(tm.get(thread.id)?.subagentHarness).toBe('devin')
    expect((await request(app).patch(`/api/threads/${thread.id}`).send({ subagentHarness: '' })).status).toBe(200)
    expect(tm.get(thread.id)?.subagentHarness).toBeUndefined()
  })

  it('a legacy subagentBackend reads as the profile whose adapter matches (never rewritten)', async () => {
    const thread = tm.create({ label: 'h', subagentBackend: 'claude-code' })
    const res = await request(app).get(`/api/threads/${thread.id}`)
    expect(res.body.thread.subagentHarness).toBe('claude')
    // The stored record keeps the legacy field — reads map it, nothing rewrites it.
    expect(tm.get(thread.id)?.subagentBackend).toBe('claude-code')
    expect(tm.get(thread.id)?.subagentHarness).toBeUndefined()
  })

  it('a legacy subagentBackend of local-llm maps to the local profile', async () => {
    const thread = tm.create({ label: 'h', subagentBackend: 'local-llm' })
    const res = await request(app).get(`/api/threads/${thread.id}`)
    expect(res.body.thread.subagentHarness).toBe('local')
  })

  it('setting subagentHarness supersedes a stored legacy subagentBackend', async () => {
    const thread = tm.create({ label: 'h', subagentBackend: 'claude-code' })
    await request(app).patch(`/api/threads/${thread.id}`).send({ subagentHarness: 'devin' })
    const res = await request(app).get(`/api/threads/${thread.id}`)
    expect(res.body.thread.subagentHarness).toBe('devin')
  })

  it('GET /api/threads/:key reports the harness bound through the registry', async () => {
    const thread = tm.create({ label: 'h' })
    const res = await request(app).get(`/api/threads/${thread.id}`)
    expect(res.body.thread.harness).toBe('claude')
  })
})

describe('Thread Routes — rename and delete', () => {
  let app: ReturnType<typeof express>
  let tm: ThreadManager
  let backend: AgentBackend
  let aborted: string[]

  beforeEach(() => {
    const dataDir = makeTmpDir()
    tm = createThreadManager(createEventBus(dataDir), dataDir)
    aborted = []
    backend = createStubBackend()
    backend.abort = async (sessionKey: string) => {
      aborted.push(sessionKey)
    }
    app = express()
    app.use(express.json())
    app.use(createThreadRoutes(tm, forwardHandler as any, { backend }))
  })

  it('PATCH /api/threads/:key renames the thread (trimmed) and persists it', async () => {
    const thread = tm.create({ label: 'old name' })
    const res = await request(app).patch(`/api/threads/${thread.id}`).send({ label: '  new name  ' })
    expect(res.status).toBe(200)
    expect(res.body.thread.label).toBe('new name')
    expect(tm.get(thread.id)?.label).toBe('new name')
  })

  it('PATCH /api/threads/:key rejects an empty or non-string label', async () => {
    const thread = tm.create({ label: 'keep me' })
    expect((await request(app).patch(`/api/threads/${thread.id}`).send({ label: '   ' })).status).toBe(400)
    expect((await request(app).patch(`/api/threads/${thread.id}`).send({ label: 42 })).status).toBe(400)
    expect(tm.get(thread.id)?.label).toBe('keep me')
  })

  it('DELETE /api/threads/:key removes the thread from the active list', async () => {
    const thread = tm.create({ label: 'doomed' })
    const res = await request(app).delete(`/api/threads/${thread.id}`)
    expect(res.status).toBe(200)
    const list = await request(app).get('/api/threads')
    expect(list.body.threads.map((t: { id: string }) => t.id)).not.toContain(thread.id)
    expect(aborted).toEqual([])
  })

  it('DELETE /api/threads/:key stops a turn still running on the thread', async () => {
    const thread = tm.create({ label: 'busy' })
    thread.agentStatus = 'working'
    await request(app).delete(`/api/threads/${thread.id}`)
    expect(aborted).toEqual([thread.id])
  })

  it('DELETE /api/threads/:key stops the thread’s live subagents but not its idle ones', async () => {
    const stopped: string[] = []
    backend.listSubagents = async () => [
      { sessionKey: 'child-working', label: 'working child', status: 'working' },
      { sessionKey: 'child-idle', label: 'idle child', status: 'idle' }
    ]
    backend.stopSubagent = async (childKey: string) => {
      stopped.push(childKey)
    }
    const thread = tm.create({ label: 'parent' })
    await request(app).delete(`/api/threads/${thread.id}`)
    await new Promise((r) => setImmediate(r))
    expect(stopped).toEqual(['child-working'])
  })

  it('DELETE /api/threads/:key archives a presence thread and clears its role', async () => {
    const thread = tm.create({ label: 'p', presence: 'gateway' })
    const res = await request(app).delete(`/api/threads/${thread.id}`)
    expect(res.status).toBe(200)
    expect(tm.get(thread.id)).toMatchObject({ archived: true })
    expect(tm.get(thread.id)?.presence).toBeUndefined()
    const list = await request(app).get('/api/threads')
    expect(list.body.threads.map((t: { id: string }) => t.id)).not.toContain(thread.id)
    const presence = await request(app).get('/api/threads/presence')
    expect(presence.body.gateway).toBeNull()
    // The role is free for a new thread.
    expect(tm.create({ label: 'p2', presence: 'gateway' }).presence).toBe('gateway')
  })

  it('DELETE /api/threads/:key returns 404 for an unknown thread', async () => {
    expect((await request(app).delete('/api/threads/nope')).status).toBe(404)
  })
})

describe('Thread Routes — pin to top', () => {
  let dataDir: string
  let app: ReturnType<typeof express>
  let tm: ThreadManager
  let bus: ReturnType<typeof createEventBus>

  function mount(manager: ThreadManager): ReturnType<typeof express> {
    const a = express()
    a.use(express.json())
    a.use(createThreadRoutes(manager, forwardHandler as any, { backend: createStubBackend() }))
    return a
  }

  beforeEach(() => {
    dataDir = makeTmpDir()
    bus = createEventBus(dataDir)
    tm = createThreadManager(bus, dataDir)
    app = mount(tm)
  })

  it('PATCH { pinned: true } stamps pinnedAt, and GET /api/threads carries it', async () => {
    const thread = tm.create({ label: 'a' })
    const before = Date.now()
    const res = await request(app).patch(`/api/threads/${thread.id}`).send({ pinned: true })
    expect(res.status).toBe(200)
    expect(res.body.thread.pinnedAt).toBeGreaterThanOrEqual(before)
    const list = await request(app).get('/api/threads')
    const listed = list.body.threads.find((t: { id: string }) => t.id === thread.id)
    expect(listed.pinnedAt).toBe(res.body.thread.pinnedAt)
  })

  it('PATCH { pinned: false } clears pinnedAt', async () => {
    const thread = tm.create({ label: 'a' })
    await request(app).patch(`/api/threads/${thread.id}`).send({ pinned: true })
    const res = await request(app).patch(`/api/threads/${thread.id}`).send({ pinned: false })
    expect(res.status).toBe(200)
    expect(res.body.thread.pinnedAt).toBeUndefined()
    expect(tm.get(thread.id)?.pinnedAt).toBeUndefined()
  })

  it('pinning an already pinned thread keeps its original pinnedAt', async () => {
    const thread = tm.create({ label: 'a' })
    const first = await request(app).patch(`/api/threads/${thread.id}`).send({ pinned: true })
    await new Promise((r) => setTimeout(r, 5))
    const again = await request(app).patch(`/api/threads/${thread.id}`).send({ pinned: true })
    expect(again.body.thread.pinnedAt).toBe(first.body.thread.pinnedAt)
  })

  it('a pin-only PATCH does not touch lastActivity', async () => {
    const thread = tm.create({ label: 'a' })
    thread.lastActivity = 1_000
    await request(app).patch(`/api/threads/${thread.id}`).send({ pinned: true })
    expect(tm.get(thread.id)?.lastActivity).toBe(1_000)
  })

  it('rejects a non-boolean pinned with 400 and leaves the thread alone', async () => {
    const thread = tm.create({ label: 'a' })
    for (const pinned of ['yes', 1, null, {}]) {
      const res = await request(app).patch(`/api/threads/${thread.id}`).send({ pinned })
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('pinned must be a boolean')
    }
    expect(tm.get(thread.id)?.pinnedAt).toBeUndefined()
  })

  it('returns 404 for an unknown thread', async () => {
    expect((await request(app).patch('/api/threads/nope').send({ pinned: true })).status).toBe(404)
  })

  it('a pin survives a reload of the thread store', async () => {
    const pinned = tm.create({ label: 'a' })
    const plain = tm.create({ label: 'b' })
    const res = await request(app).patch(`/api/threads/${pinned.id}`).send({ pinned: true })
    const reloaded = createThreadManager(createEventBus(dataDir), dataDir)
    expect(reloaded.get(pinned.id)?.pinnedAt).toBe(res.body.thread.pinnedAt)
    expect(reloaded.get(plain.id)?.pinnedAt).toBeUndefined()
    const list = await request(mount(reloaded)).get('/api/threads')
    const listed = list.body.threads.find((t: { id: string }) => t.id === pinned.id)
    expect(listed.pinnedAt).toBe(res.body.thread.pinnedAt)
  })

  it('broadcasts the pin as pinnedAt in the thread.updated patch (null once unpinned)', async () => {
    const patches: Array<Record<string, unknown>> = []
    bus.on('thread.updated', (e) => {
      patches.push((e.payload as { patch: Record<string, unknown> }).patch)
    })
    const thread = tm.create({ label: 'a' })
    await request(app).patch(`/api/threads/${thread.id}`).send({ pinned: true })
    await request(app).patch(`/api/threads/${thread.id}`).send({ pinned: false })
    expect(patches).toHaveLength(2)
    expect(typeof patches[0].pinnedAt).toBe('number')
    expect(patches[0]).not.toHaveProperty('pinned')
    expect(patches[1].pinnedAt).toBeNull()
  })
})

describe('Thread Routes — manual order (POST /api/threads/reorder)', () => {
  let dataDir: string
  let app: ReturnType<typeof express>
  let tm: ThreadManager
  let bus: ReturnType<typeof createEventBus>

  function mount(manager: ThreadManager): ReturnType<typeof express> {
    const a = express()
    a.use(express.json())
    a.use(createThreadRoutes(manager, forwardHandler as any, { backend: createStubBackend() }))
    return a
  }

  /** The ids of `ids`, sorted by their stored sortOrder. */
  function byOrder(manager: ThreadManager, ids: string[]): string[] {
    return [...ids].sort((x, y) => (manager.get(x)?.sortOrder ?? 0) - (manager.get(y)?.sortOrder ?? 0))
  }

  beforeEach(() => {
    dataDir = makeTmpDir()
    bus = createEventBus(dataDir)
    tm = createThreadManager(bus, dataDir)
    app = mount(tm)
  })

  it('stores the order given, without touching lastActivity, and returns the threads', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((label) => tm.create({ label }))
    for (const t of [a, b, c]) t.lastActivity = 1_000
    const res = await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [c.id, a.id, b.id] })
    expect(res.status).toBe(200)
    expect(res.body.threads.map((t: { id: string }) => t.id)).toEqual([c.id, a.id, b.id])
    expect(byOrder(tm, [a.id, b.id, c.id])).toEqual([c.id, a.id, b.id])
    for (const t of [a, b, c]) expect(tm.get(t.id)?.lastActivity).toBe(1_000)
    const list = await request(app).get('/api/threads')
    const listed = list.body.threads.find((t: { id: string }) => t.id === c.id)
    expect(typeof listed.sortOrder).toBe('number')
  })

  it('a later reorder of some threads keeps the others in their places', async () => {
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((label) => tm.create({ label }))
    await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [a.id, b.id, c.id, d.id] })
    // Another list shows only b and d: swap them.
    await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [d.id, b.id] })
    expect(byOrder(tm, [a.id, b.id, c.id, d.id])).toEqual([a.id, d.id, c.id, b.id])
  })

  it('pinned: true pins a thread dragged into the pinned group', async () => {
    const [p, q, x] = ['p', 'q', 'x'].map((label) => tm.create({ label }))
    tm.update(p.id, { pinned: true })
    tm.update(q.id, { pinned: true })
    const res = await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [p.id, x.id, q.id], pinned: true })
    expect(res.status).toBe(200)
    expect(tm.get(x.id)?.pinnedAt).toBeGreaterThan(0)
    expect(byOrder(tm, [p.id, x.id, q.id])).toEqual([p.id, x.id, q.id])
  })

  it('pinned: false unpins a thread dragged out of the pinned group', async () => {
    const [p, x] = ['p', 'x'].map((label) => tm.create({ label }))
    tm.update(p.id, { pinned: true })
    await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [x.id, p.id], pinned: false })
    expect(tm.get(p.id)?.pinnedAt).toBeUndefined()
    expect(byOrder(tm, [p.id, x.id])).toEqual([x.id, p.id])
  })

  it('pinning or unpinning from the menu drops the manual place', async () => {
    const [a, b] = ['a', 'b'].map((label) => tm.create({ label }))
    await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [a.id, b.id] })
    await request(app).patch(`/api/threads/${a.id}`).send({ pinned: true })
    expect(tm.get(a.id)?.sortOrder).toBeUndefined()
    expect(tm.get(b.id)?.sortOrder).toBeTypeOf('number')
  })

  it('rejects bad input with 400 and changes nothing', async () => {
    const a = tm.create({ label: 'a' })
    const bodies: unknown[] = [
      {},
      { ids: 'x' },
      { ids: [] },
      { ids: [1] },
      { ids: [''] },
      { ids: [a.id, a.id] },
      { ids: [a.id], pinned: 'yes' },
      { ids: Array.from({ length: 1001 }, (_, i) => `t${i}`) }
    ]
    for (const body of bodies) {
      const res = await request(app)
        .post('/api/threads/reorder')
        .send(body as object)
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400)
      expect(typeof res.body.error).toBe('string')
    }
    expect(tm.get(a.id)?.sortOrder).toBeUndefined()
  })

  it('returns 404 for an unknown thread and changes nothing', async () => {
    const a = tm.create({ label: 'a' })
    const res = await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [a.id, 'nope'] })
    expect(res.status).toBe(404)
    expect(tm.get(a.id)?.sortOrder).toBeUndefined()
  })

  it('the order and pins survive a reload of the thread store', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((label) => tm.create({ label }))
    await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [b.id, c.id, a.id], pinned: true })
    const reloaded = createThreadManager(createEventBus(dataDir), dataDir)
    expect(byOrder(reloaded, [a.id, b.id, c.id])).toEqual([b.id, c.id, a.id])
    for (const t of [a, b, c]) {
      expect(reloaded.get(t.id)?.sortOrder).toBe(tm.get(t.id)?.sortOrder)
      expect(reloaded.get(t.id)?.pinnedAt).toBeGreaterThan(0)
    }
  })

  it('broadcasts thread.updated for each changed thread only', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((label) => tm.create({ label }))
    await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [a.id, b.id, c.id] })
    const events: Array<{ threadId: string; patch: Record<string, unknown> }> = []
    bus.on('thread.updated', (e) => {
      events.push(e.payload as { threadId: string; patch: Record<string, unknown> })
    })
    // Swap a and b: c keeps its place, so it is not broadcast.
    await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [b.id, a.id, c.id] })
    expect(events.map((e) => e.threadId).sort()).toEqual([a.id, b.id].sort())
    for (const e of events) expect(e.patch).toEqual({ sortOrder: tm.get(e.threadId)?.sortOrder })
    // The same order again changes nothing.
    events.length = 0
    const again = await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [b.id, a.id, c.id] })
    expect(again.body.changed).toBe(0)
    expect(events).toHaveLength(0)
  })

  it('a cross-group drag broadcasts the new pinnedAt with the sortOrder', async () => {
    const x = tm.create({ label: 'x' })
    const events: Array<Record<string, unknown>> = []
    bus.on('thread.updated', (e) => {
      events.push((e.payload as { patch: Record<string, unknown> }).patch)
    })
    await request(app)
      .post('/api/threads/reorder')
      .send({ ids: [x.id], pinned: true })
    expect(events).toHaveLength(1)
    expect(events[0].pinnedAt).toBe(tm.get(x.id)?.pinnedAt)
    expect(events[0].sortOrder).toBe(tm.get(x.id)?.sortOrder)
  })
})

describe('Thread Routes — call threads (toolProfile, ephemeral)', () => {
  let app: ReturnType<typeof express>
  let tm: ThreadManager
  let aborted: string[]
  let created: Array<{ threadKey?: string; model?: { model: string } }>

  beforeEach(() => {
    const dataDir = makeTmpDir()
    tm = createThreadManager(createEventBus(dataDir), dataDir)
    aborted = []
    created = []
    const backend = createStubBackend()
    backend.abort = async (key) => {
      aborted.push(key)
    }
    const bound = {
      ...backend,
      createSession: async (_label: string | undefined, o: any) => {
        created.push(o)
        return o.threadKey
      }
    }
    const routing = {
      ...backend,
      forKind: () => bound,
      forSession: () => backend,
      default: () => backend,
      all: () => [{ kind: 'local-llm', backend }]
    }
    app = express()
    app.use(express.json())
    app.use(createThreadRoutes(tm, forwardHandler as any, { backend: routing as any }))
  })

  it('creates a call thread: local-llm, qwen3-8b, profile call, ephemeral', async () => {
    const res = await request(app)
      .post('/api/threads')
      .send({ label: 'Call: standup', backend: 'local-llm', model: 'qwen3-8b', toolProfile: 'call', ephemeral: true })
    expect(res.status).toBe(201)
    expect(res.body.thread).toMatchObject({ toolProfile: 'call', ephemeral: true, model: 'qwen3-8b' })
    expect(tm.get(res.body.thread.id)).toMatchObject({ toolProfile: 'call', ephemeral: true })
    expect(created[0]).toMatchObject({ threadKey: res.body.thread.id, model: { model: 'qwen3-8b' } })
  })

  it('an ordinary thread has neither field', async () => {
    const res = await request(app).post('/api/threads').send({ label: 'plain' })
    expect(res.body.thread.toolProfile).toBeUndefined()
    expect(res.body.thread.ephemeral).toBeUndefined()
  })

  it('DELETE ends an idle ephemeral thread: archived and its agent aborted', async () => {
    const res = await request(app).post('/api/threads').send({ label: 'call', ephemeral: true, toolProfile: 'call' })
    const id = res.body.thread.id
    const del = await request(app).delete(`/api/threads/${id}`)
    expect(del.status).toBe(200)
    expect(tm.get(id)?.archived).toBe(true)
    expect(aborted).toContain(id)
  })

  describe('listen (call input)', () => {
    let calls: string[]
    beforeEach(() => {
      calls = []
      const dataDir = makeTmpDir()
      tm = createThreadManager(createEventBus(dataDir), dataDir)
      const callInput = {
        check: (profile: unknown, listen: any) =>
          listen?.mode === 'waker' && !listen.record
            ? { ok: false as const, status: 400 as const, error: 'record needed' }
            : listen?.mode === 'waker' && listen.record === 'offline'
              ? { ok: false as const, status: 409 as const, error: 'AD4M is not connected' }
              : { ok: true as const, listen: profile === 'call' ? (listen ?? { mode: 'stt' }) : undefined },
        start: (t: any) => calls.push(`start ${t.id}`),
        stop: (id: string) => calls.push(`stop ${id}`)
      }
      app = express()
      app.use(express.json())
      app.use(createThreadRoutes(tm, forwardHandler as any, { callInput }))
    })

    it('stores listen on the thread, GET shows it, and the input starts', async () => {
      const listen = { mode: 'waker', perspective: 'p-1', record: 'ad4m://obj/abcdefghijklmnopqrstuvwx' }
      const res = await request(app)
        .post('/api/threads')
        .send({ label: 'c', toolProfile: 'call', ephemeral: true, listen })
      expect(res.status).toBe(201)
      expect(res.body.thread.listen).toEqual(listen)
      expect(tm.get(res.body.thread.id)?.listen).toEqual(listen)
      expect(calls).toEqual([`start ${res.body.thread.id}`])
      const got = await request(app).get(`/api/threads/${res.body.thread.id}`)
      expect(got.body.listen ?? got.body.thread?.listen).toEqual(listen)
    })

    it('a refused listen creates no thread: 400 and 409 pass through', async () => {
      const bad = await request(app)
        .post('/api/threads')
        .send({ label: 'c', toolProfile: 'call', listen: { mode: 'waker' } })
      expect(bad.status).toBe(400)
      const off = await request(app)
        .post('/api/threads')
        .send({ label: 'c', toolProfile: 'call', listen: { mode: 'waker', perspective: 'p', record: 'offline' } })
      expect(off.status).toBe(409)
      expect(tm.list().filter((t) => t.toolProfile === 'call')).toEqual([])
      expect(calls).toEqual([])
    })

    it('DELETE stops the input', async () => {
      const res = await request(app).post('/api/threads').send({ label: 'c', toolProfile: 'call', ephemeral: true })
      await request(app).delete(`/api/threads/${res.body.thread.id}`)
      expect(calls).toEqual([`start ${res.body.thread.id}`, `stop ${res.body.thread.id}`])
    })
  })

  it('DELETE of an idle ordinary thread aborts nothing', async () => {
    const res = await request(app).post('/api/threads').send({ label: 'plain' })
    await request(app).delete(`/api/threads/${res.body.thread.id}`)
    expect(aborted).toEqual([])
  })
})
