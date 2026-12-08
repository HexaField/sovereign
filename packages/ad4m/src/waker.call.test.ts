// The waker's call-record subscription, over the SDK's WakerSubscriptionManager with a fake
// executor: seeded from the children at subscribe time, new spoken lines only, own lines and
// other kinds skipped, a failed subscribe reported, unwatch disposes the live query.
import { describe, it, expect, vi } from 'vitest'
import type { EventBus } from '@sovereign/core'
import { startWaker } from './waker.js'

const HEX = 'did:key:z6MkHex'
const ALEX = 'did:key:z6MkAlexAlexAlex'
const RECORD = 'ad4m://obj/abcdefghijklmnopqrstuvwx'
const lit = (s: string) => `literal:string:${encodeURIComponent(s)}`
type L = { author: string; timestamp: string; data: { source: string; predicate: string; target: string } }
let n = 0
const link = (source: string, predicate: string, target: string, author = ALEX): L => ({
  author,
  timestamp: new Date(Date.UTC(2026, 11, 2, 10, 0, ++n)).toISOString(),
  data: { source, predicate, target }
})
const spoken = (id: string, text: string, by = ALEX, source = 'spoken') => [
  link(id, 'we://text', lit(text), by),
  link(id, 'we://text_source', lit(source), by),
  link(RECORD, 'ad4m://has_child', id, by)
]

function fixture(initial: L[], opts: { failSubscribe?: boolean } = {}) {
  const links = [...initial]
  const live: Array<{ id: string; query: string; className?: string; live: boolean }> = []
  const listeners = new Set<(u: any) => void>()
  let rev = 0
  const perspective = {
    all: vi.fn().mockResolvedValue([]),
    modelQuery: vi.fn().mockResolvedValue({ instances: [] }),
    queryLinks: vi.fn(async (_u: string, q: { source?: string; predicate?: string }) =>
      links.filter(
        (l) => (!q.source || l.data.source === q.source) && (!q.predicate || l.data.predicate === q.predicate)
      )
    ),
    subscribe: vi.fn(async (_u: string, q: any) => {
      if (opts.failSubscribe) throw new Error('executor locked')
      const entry = { id: `s-${live.length + 1}`, query: q.queryJson, className: q.className, live: true }
      live.push(entry)
      return { subscriptionId: entry.id, result: { instances: [] }, revision: 0 }
    }),
    onQueryUpdate: (cb: (u: any) => void) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    onReconnect: () => () => {},
    disposeQuerySubscription: vi.fn(async (_u: string, id: string) => {
      const e = live.find((x) => x.id === id)
      if (e) e.live = false
    })
  }
  const client = {
    agent: {
      me: vi.fn().mockResolvedValue({ did: HEX, perspective: { links: [] } }),
      byDID: vi.fn(async (did: string) => ({
        did,
        perspective: {
          links:
            did === ALEX
              ? [{ data: { source: 'flux://profile', predicate: 'sioc://has_username', target: lit('Alex') } }]
              : []
        }
      }))
    },
    perspective,
    on: vi.fn(() => () => {})
  }
  let current = client
  let connected = () => {}
  const manager = {
    getClient: () => current,
    isConnected: () => true,
    onConnected: vi.fn((cb: () => void) => {
      connected = cb
      cb()
      return () => {}
    }),
    setToken: vi.fn(),
    close: vi.fn()
  }
  const bus = { emit: vi.fn(), on: vi.fn(() => () => {}) } as unknown as EventBus
  const watcher = startWaker(manager as any, bus, undefined, 'Hex', { debounceMs: 0 })
  /** The executor reports the record's children, as a Container row (the manager skips a result it has seen). */
  const push = (id = 's-1') => {
    rev += 1
    for (const cb of listeners)
      cb({
        subscriptionId: id,
        revision: rev,
        result: {
          instances: [
            {
              id: RECORD,
              children: links.filter((l) => l.data.predicate === 'ad4m://has_child').map((l) => l.data.target)
            }
          ]
        }
      })
  }
  /** The manager moves to a new client of the same executor. Returns its link read spy. */
  const replaceClient = () => {
    const queryLinks = vi.fn(perspective.queryLinks.getMockImplementation()!)
    current = { ...client, perspective: { ...perspective, queryLinks } }
    connected()
    return queryLinks
  }
  return { watcher, links, live, push, perspective, replaceClient }
}

const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms))

describe('startWaker: watchCall', () => {
  it("subscribes the record's children, seeds from what exists, and delivers only new spoken lines", async () => {
    const f = fixture([...spoken('old', 'an old line')])
    const lines: any[] = []
    f.watcher.watchCall(
      { id: 'call-1', perspective: 'p-1', record: RECORD },
      { onLines: (l) => lines.push(...l), onError: vi.fn() }
    )
    await settle()
    expect(f.live).toHaveLength(1)
    expect(f.live[0].className).toBe('ad4m://Container')
    expect(JSON.parse(f.live[0].query)).toEqual({ where: { id: RECORD }, properties: ['children'] })

    f.links.push(
      ...spoken('t1', 'we should ship it'),
      ...spoken('own', 'I am Hex', HEX),
      ...spoken('typed', 'typed', ALEX, 'typed')
    )
    f.push()
    await settle()
    expect(lines.map((l) => [l.name, l.text])).toEqual([['Alex', 'we should ship it']])

    f.push()
    await settle()
    expect(lines).toHaveLength(1)

    f.links.push(...spoken('t2', 'Hex, what is two plus two?'))
    f.push()
    await settle()
    expect(lines.map((l) => l.text)).toEqual(['we should ship it', 'Hex, what is two plus two?'])
  })

  it('reads a line whose text links arrive after its children link', async () => {
    const f = fixture([])
    const lines: any[] = []
    f.watcher.watchCall(
      { id: 'call-1', perspective: 'p-1', record: RECORD },
      { onLines: (l) => lines.push(...l), onError: vi.fn() }
    )
    await settle()
    f.links.push(link(RECORD, 'ad4m://has_child', 'late'))
    f.push()
    await settle()
    expect(lines).toEqual([])
    f.links.push(link('late', 'we://text', lit('arrived late')), link('late', 'we://text_source', lit('spoken')))
    await settle(2300)
    expect(lines.map((l) => l.text)).toEqual(['arrived late'])
  })

  it('reads a pending line through the new client after a reconnect', async () => {
    const f = fixture([])
    const lines: any[] = []
    f.watcher.watchCall(
      { id: 'call-1', perspective: 'p-1', record: RECORD },
      { onLines: (l) => lines.push(...l), onError: vi.fn() }
    )
    await settle()
    f.links.push(link(RECORD, 'ad4m://has_child', 'late'))
    f.push()
    await settle()
    const newReads = f.replaceClient()
    const oldReads = f.perspective.queryLinks.mock.calls.length
    f.links.push(link('late', 'we://text', lit('arrived late')), link('late', 'we://text_source', lit('spoken')))
    await settle(2300)
    expect(lines.map((l) => l.text)).toEqual(['arrived late'])
    expect(newReads).toHaveBeenCalled()
    expect(f.perspective.queryLinks.mock.calls.length).toBe(oldReads)
    f.watcher.unwatchCall('call-1')
  })

  it('unwatchCall disposes the live query and later changes deliver nothing', async () => {
    const f = fixture([])
    const lines: any[] = []
    f.watcher.watchCall(
      { id: 'call-1', perspective: 'p-1', record: RECORD },
      { onLines: (l) => lines.push(...l), onError: vi.fn() }
    )
    await settle()
    f.watcher.unwatchCall('call-1')
    await settle()
    expect(f.live[0].live).toBe(false)
    f.links.push(...spoken('t1', 'after the end'))
    f.push()
    await settle()
    expect(lines).toEqual([])
  })

  it('reports a subscription that fails', async () => {
    const f = fixture([], { failSubscribe: true })
    const onError = vi.fn()
    f.watcher.watchCall({ id: 'call-1', perspective: 'p-1', record: RECORD }, { onLines: vi.fn(), onError })
    await settle()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0][0]).toContain('executor locked')
    f.watcher.unwatchCall('call-1')
  })
})
