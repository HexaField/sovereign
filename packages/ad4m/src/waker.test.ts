import { describe, it, expect, vi } from 'vitest'
import { parseLiteralTarget, startWaker } from './waker.js'
import type { EventBus } from '@sovereign/core'

// ── parseLiteralTarget ────────────────────────────────────────────────────────

describe('parseLiteralTarget', () => {
  it('decodes literal:string: targets', () => {
    expect(parseLiteralTarget('literal:string:Hello%20World')).toBe('Hello World')
    expect(parseLiteralTarget('literal:string:Hex')).toBe('Hex')
    expect(parseLiteralTarget('literal:string:')).toBe('')
  })

  it('decodes literal:json: targets and extracts .data', () => {
    const expr = {
      author: 'did:key:z6Mktest',
      timestamp: '2026-01-01T00:00:00.000Z',
      data: 'Alex',
      proof: { key: 'x', signature: 'y' }
    }
    const encoded = 'literal:json:' + encodeURIComponent(JSON.stringify(expr))
    expect(parseLiteralTarget(encoded)).toBe('Alex')
  })

  it('returns null for unrecognised schemes', () => {
    expect(parseLiteralTarget('did:key:z6Mktest')).toBeNull()
    expect(parseLiteralTarget('https://example.com')).toBeNull()
    expect(parseLiteralTarget('')).toBeNull()
  })

  it('returns null for malformed json', () => {
    expect(parseLiteralTarget('literal:json:not-valid-json')).toBeNull()
  })

  it('returns null when json .data is absent', () => {
    const encoded = 'literal:json:' + encodeURIComponent(JSON.stringify({ author: 'x' }))
    expect(parseLiteralTarget(encoded)).toBeNull()
  })

  it('does NOT accept the old literal:// double-slash scheme', () => {
    // Executors migrate this on startup — we must not silently support stale data
    expect(parseLiteralTarget('literal://string:Hello')).toBeNull()
    expect(parseLiteralTarget('literal://json:anything')).toBeNull()
  })

  it('trims whitespace from decoded strings', () => {
    expect(parseLiteralTarget('literal:string:Hello%20')).toBe('Hello')
  })
})

// ── startWaker (identity and the watch list) ─────────────────────────────────

function makeMockBus(): EventBus {
  return {
    emit: vi.fn(),
    on: vi.fn(() => () => {}),
    once: vi.fn(() => () => {}),
    replay: vi.fn(),
    history: vi.fn(() => [])
  } as unknown as EventBus
}

function makeMockClientManager(did: string, profileLinks: Array<{ predicate: string; target: string }> = []) {
  const agent = {
    did,
    perspective: {
      links: profileLinks.map((l) => ({
        data: { source: 'flux://profile', predicate: l.predicate, target: l.target }
      }))
    }
  }
  const mockClient = {
    agent: {
      me: vi.fn().mockResolvedValue(agent),
      status: vi.fn()
    },
    perspective: {
      all: vi.fn().mockResolvedValue([]),
      queryLinks: vi.fn().mockResolvedValue([])
    },
    on: vi.fn(() => () => {})
  }
  return {
    getClient: vi.fn().mockReturnValue(mockClient),
    isConnected: vi.fn().mockReturnValue(true),
    onConnected: vi.fn(),
    setToken: vi.fn(),
    close: vi.fn(),
    _mockClient: mockClient
  }
}

describe('startWaker — agent identity', () => {
  it('uses configuredAgentName when provided, overriding profile names', async () => {
    const bus = makeMockBus()
    const profileLinks = [{ predicate: 'sioc://has_given_name', target: 'literal:string:Alex' }]
    const manager = makeMockClientManager('did:key:z6MkTest', profileLinks)

    startWaker(manager as any, bus, undefined, 'Hex')

    // Give the async onConnected a tick to run
    await new Promise((r) => setTimeout(r, 10))

    // perspective.all() was called (auto-discover), no perspectives so no subscriptions
    expect(manager._mockClient.perspective.all).toHaveBeenCalled()
    // agent.me() was called to resolve identity
    expect(manager._mockClient.agent.me).toHaveBeenCalled()
  })

  it('starts without crashing when no perspectives are joined', async () => {
    const bus = makeMockBus()
    const manager = makeMockClientManager('did:key:z6MkTest')

    expect(() => startWaker(manager as any, bus)).not.toThrow()
    await new Promise((r) => setTimeout(r, 10))
  })
})

describe('startWaker — WatcherController', () => {
  it('getWatched returns empty list initially', () => {
    const bus = makeMockBus()
    const manager = makeMockClientManager('did:key:z6MkTest')
    const controller = startWaker(manager as any, bus)
    expect(controller.getWatched()).toEqual([])
  })

  it('watchPerspective adds an entry, unwatchPerspective removes it', async () => {
    const bus = makeMockBus()
    const manager = makeMockClientManager('did:key:z6MkTest')
    const controller = startWaker(manager as any, bus)

    await new Promise((r) => setTimeout(r, 10))

    controller.watchPerspective('uuid-1', 'my-thread', 'My Neighbourhood')
    expect(controller.getWatched()).toHaveLength(1)
    expect(controller.getWatched()[0]).toMatchObject({
      uuid: 'uuid-1',
      threadKey: 'my-thread',
      label: 'My Neighbourhood'
    })

    controller.unwatchPerspective('uuid-1')
    expect(controller.getWatched()).toEqual([])
  })

  it('watchPerspective uses default label when none provided', () => {
    const bus = makeMockBus()
    const manager = makeMockClientManager('did:key:z6MkTest')
    const controller = startWaker(manager as any, bus)

    controller.watchPerspective('uuid-2', 'thread-key')
    const entry = controller.getWatched()[0]
    expect(entry.label).toBeTruthy()
    expect(entry.autoDiscovered).toBe(false)
  })
})

describe('startWaker — discovery on a slow executor', () => {
  const shared = { uuid: 'aaaaaaaa-0000-0000-0000-000000000001', sharedUrl: 'neighbourhood://Qm1' }
  const fast = { debounceMs: 0, discoveryTimeoutMs: 30, discoveryRetryMs: 30 }

  it('retries discovery when perspective.all() never settles', async () => {
    const manager = makeMockClientManager('did:key:z6MkTest')
    manager._mockClient.perspective.all.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue([shared])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const controller = startWaker(manager as any, makeMockBus(), undefined, 'Hex', fast)

    await vi.waitFor(() => expect(controller.getWatched().map((w) => w.uuid)).toEqual([shared.uuid]), { timeout: 2000 })
    expect(warn.mock.calls.some((c) => String(c[0]).includes('auto-discover failed'))).toBe(true)
    warn.mockRestore()
  })

  it('discovers on a reconnect with a new client after the first discovery hung', async () => {
    const manager = makeMockClientManager('did:key:z6MkTest')
    manager._mockClient.perspective.all.mockImplementation(() => new Promise(() => {}))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // A long retry: only the reconnect can recover.
    const controller = startWaker(manager as any, makeMockBus(), undefined, 'Hex', {
      ...fast,
      discoveryRetryMs: 60_000
    })
    await new Promise((r) => setTimeout(r, 80))
    expect(controller.getWatched()).toEqual([])

    const second = makeMockClientManager('did:key:z6MkTest')._mockClient
    second.perspective.all.mockResolvedValue([shared])
    manager.getClient.mockReturnValue(second)
    const cb = manager.onConnected.mock.calls[0][0] as () => void
    cb()

    await vi.waitFor(() => expect(controller.getWatched().map((w) => w.uuid)).toEqual([shared.uuid]), { timeout: 2000 })
    warn.mockRestore()
  })

  it('retries when the agent identity never resolves', async () => {
    const manager = makeMockClientManager('did:key:z6MkTest')
    manager._mockClient.agent.me.mockImplementationOnce(() => new Promise(() => {}))
    manager._mockClient.perspective.all.mockResolvedValue([shared])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const controller = startWaker(manager as any, makeMockBus(), undefined, 'Hex', fast)

    await vi.waitFor(() => expect(controller.getWatched().map((w) => w.uuid)).toEqual([shared.uuid]), { timeout: 2000 })
    warn.mockRestore()
  })
})
