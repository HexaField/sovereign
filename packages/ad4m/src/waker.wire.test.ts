// The waker on the real SDK down to the socket: the real Ad4mClient,
// PerspectiveClient, LiveQuery and WakerSubscriptionManager over a
// fake WebSocket that answers as the executor does. The SDK fakes in
// waker.sdk.test.ts stop above the wire, so they did not see the SDK send
// `perspective.modelSubscribe` (now `perspective.subscribe`) without the `subscriptionId` that executors from
// ad4m 90bfd2796 (0.13.1-staging.9) require.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Ad4mClient } from '@coasys/ad4m'
import type { EventBus } from '@sovereign/core'
import { createAd4mClientManager } from './client.js'
import { startWaker } from './waker.js'

const DID = 'did:key:z6MkHex'
const NEIGHBOURHOOD = 'n-1'
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

interface Frame {
  id?: string
  type: string
  params: Record<string, any>
}

/** Every request frame the client sent, in order. */
const frames: Frame[] = []

/** Every socket any client opened, in order. */
const sockets: FakeExecutorSocket[] = []

/** Answers as the executor does: a subscribe call without a client-minted id is refused. */
function answer(frame: Frame): { result?: unknown; error?: { code: number; message: string } } {
  switch (frame.type) {
    case 'agent.status':
      return { result: { isInitialized: true, isUnlocked: true, did: DID } }
    case 'agent.get':
      return { result: { did: DID, perspective: { links: [] } } }
    case 'perspective.all':
      return {
        result: [
          {
            uuid: NEIGHBOURHOOD,
            name: 'n',
            state: 'Synced',
            sharedUrl: 'neighbourhood://a',
            neighbourhood: null,
            owners: []
          }
        ]
      }
    case 'perspective.subscribe': {
      const id = frame.params.subscriptionId
      if (typeof id !== 'string')
        return {
          error: { code: 400, message: `Invalid params for ${frame.type}: missing field \`subscriptionId\`` }
        }
      return { result: { subscriptionId: id, result: { instances: [] }, revision: 0 } }
    }
    case 'perspective.modelQuery':
      return { result: { instances: [] } }
    default:
      return { result: true }
  }
}

class FakeExecutorSocket {
  readyState = 0
  onopen: (() => void) | null = null
  onclose: ((e?: { code?: number; reason?: string }) => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  /** The request types this socket carried. */
  sent: string[] = []
  constructor(public url: string) {
    sockets.push(this)
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.()
    }, 0)
  }
  send(text: string) {
    const frame = JSON.parse(text) as Frame
    if (frame.type === 'ping') {
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'pong' }) }), 0)
      return
    }
    frames.push(frame)
    this.sent.push(frame.type)
    if (frame.id === undefined) return
    const reply = { id: frame.id, ...answer(frame) }
    setTimeout(() => this.onmessage?.({ data: JSON.stringify(reply) }), 0)
  }
  close() {
    this.readyState = 3
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('startWaker over the SDK wire', () => {
  it('opens both mention queries with a client-minted subscription id, and the executor accepts them', async () => {
    frames.length = 0
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sdk = new Ad4mClient('http://executor.test', 'token', {
      webSocketImpl: FakeExecutorSocket as unknown as new (url: string) => WebSocket
    })
    const client = {
      agent: { me: vi.fn().mockResolvedValue({ did: DID, perspective: { links: [] } }) },
      perspective: sdk.perspective,
      on: vi.fn(() => () => {})
    }
    const manager = {
      getClient: () => client,
      isConnected: () => true,
      onConnected: vi.fn(),
      setToken: vi.fn(),
      close: vi.fn()
    }
    const bus = { emit: vi.fn(), on: vi.fn(() => () => {}) } as unknown as EventBus
    startWaker(manager as any, bus, undefined, 'Hex', { debounceMs: 0 })

    const subscribed = `[ad4m] [waker] mention-${NEIGHBOURHOOD}: subscription initialized successfully`
    await vi.waitFor(() => expect(log.mock.calls.map((c) => c[0])).toContain(subscribed), { timeout: 2000 })

    const opens = frames.filter((f) => f.type === 'perspective.subscribe')
    expect(opens.map((f) => [f.params.uuid, f.params.model?.className])).toEqual([
      [NEIGHBOURHOOD, 'ad4m://TextContent'],
      [NEIGHBOURHOOD, 'ad4m://Mentioning']
    ])
    for (const f of opens) expect(f.params.subscriptionId).toMatch(UUID_V4)
    expect(new Set(opens.map((f) => f.params.subscriptionId)).size).toBe(2)
    expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('failed'))).toEqual([])
  })

  it('moves the subscriptions to the new client on reload, and leaves the old one no socket', async () => {
    frames.length = 0
    sockets.length = 0
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const manager = createAd4mClientManager({
      host: 'http://executor.test',
      tokenFile: '/nonexistent/ad4m-token.json',
      createClient: (host, token, module) =>
        new module.Ad4mClient(host, token, {
          webSocketImpl: FakeExecutorSocket as unknown as new (url: string) => WebSocket
        })
    })
    const bus = { emit: vi.fn(), on: vi.fn(() => () => {}) } as unknown as EventBus
    startWaker(manager, bus, undefined, 'Hex', { debounceMs: 0 })
    const opens = (s: FakeExecutorSocket) => s.sent.filter((t) => t === 'perspective.subscribe').length
    await vi.waitFor(() => expect(sockets.map(opens)).toEqual([2]), { timeout: 3000 })

    await manager.reload()

    await vi.waitFor(() => expect(sockets.map(opens)).toEqual([2, 2]), { timeout: 3000 })
    expect(sockets[0].sent.filter((t) => t === 'perspective.disposeQuery')).toHaveLength(2)
    expect(sockets[0].readyState).toBe(3)
    expect(sockets).toHaveLength(2)
    manager.close()
  })
})
