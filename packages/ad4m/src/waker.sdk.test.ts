// The waker on the SDK's WakerSubscriptionManager: the subscription it opens
// per neighbourhood, and what a mention puts on the bus. A fake perspective
// client stands in for the executor: the SDK's LiveQuery runs over its
// `subscribe` and `onQueryUpdate`.
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { EventBus } from '@sovereign/core'
import { mentionSubscription, startWaker } from './waker.js'
import { createAuthoredStore, type AuthoredStore } from './authored.js'

const DID = 'did:key:z6MkHex'
const ALEX = 'did:key:z6MkAlex'
/** When the fake links are written: after the waker first watched the perspective, so their mentions are news. */
const AT = new Date(Date.now() + 60 * 60_000).toISOString()

/** A link as a model row carries it under `__links`. */
const link = (target: string, author = ALEX, valid = true) => ({
  author,
  timestamp: AT,
  data: { target },
  proof: { valid }
})
const lit = (s: string) => `literal:string:${encodeURIComponent(s)}`
/** A TextContent row as the executor's text query returns it (`links: ["text"]`). */
const row = (id: string, text: string, opts: { author?: string; valid?: boolean } = {}) => ({
  id,
  text,
  __links: { text: text ? [link(lit(text), opts.author ?? ALEX, opts.valid ?? true)] : [] }
})
/** A Mentioning row as the executor's mention query returns it (`links: ["mentions"]`). */
const mentionRow = (id: string, mentions: string[], opts: { author?: string; valid?: boolean } = {}) => ({
  id,
  mentions,
  __links: { mentions: mentions.map((m) => link(m, opts.author ?? ALEX, opts.valid ?? true)) }
})

describe('mentionSubscription', () => {
  it('a TextContent text query without the executor’s `contains` scan and a Mentioning mention query, never the agent’s own links', () => {
    const sub = mentionSubscription('p-1', { did: DID, names: ['Hex', '', 'Hex'] })
    expect(sub).toMatchObject({
      id: 'mention-p-1',
      type: 'mention',
      perspective: 'p-1',
      className: 'ad4m://TextContent',
      terms: ['Hex', DID],
      did: DID,
      mentionClass: 'ad4m://Mentioning'
    })
    const notMe = { not: DID }
    // build_mention_query without its `text contains <term>` (ad4m #1735): the
    // newest text records by others; the manager matches the terms as whole words.
    expect(JSON.parse(sub.query)).toEqual({
      where: { text: { author: notMe } },
      order: { timestamp: 'DESC' },
      limit: 50,
      properties: ['text'],
      links: ['text']
    })
    // build_mentioning_query
    expect(JSON.parse(sub.mentionQuery!)).toEqual({
      where: { mentions: { eq: DID, author: notMe } },
      order: { timestamp: 'DESC' },
      limit: 50,
      properties: ['mentions'],
      links: ['mentions']
    })
  })

  it('with no name still carries the DID as a term and the mention query', () => {
    const sub = mentionSubscription('p-2', { did: DID, names: [] })
    expect(sub.terms).toEqual([DID])
    expect(JSON.parse(sub.query).where).toEqual({ text: { author: { not: DID } } })
    expect(JSON.parse(sub.mentionQuery!).where).toEqual({ mentions: { eq: DID, author: { not: DID } } })
  })
})

// ── Fakes ──────────────────────────────────────────────────────────────────────

const proxies: FakeProxy[] = []
/** What the text query holds when it opens: the mentions already in the perspective. */
let opening: unknown = { instances: [] }
/**
 * The executor of a large neighbourhood: a `contains` filter over TextContent's
 * text scans every text literal and stops at the executor's SPARQL deadline
 * (ad4m #1735; measured on a 7,284-record space: every `contains` query stopped
 * after 30 s, with or without the author filter, while the newest 50 records
 * came back in about 6 s).
 */
let containsTimesOut = false
const isContainsScan = (className: string | undefined, query: string) =>
  className === 'ad4m://TextContent' && JSON.stringify(JSON.parse(query).where ?? {}).includes('"contains"')
/** The texts a TextContent read by id finds (record address → text); `fail` makes the read reject. */
let stored: Record<string, string> & { fail?: string } = {}
/** The records under the parent as the transcript query returns them, newest first; `fail` rejects it. */
let siblings: { rows: any[]; fail?: string } = { rows: [] }
let wakeConfig: any
/** Links the perspective holds, for the reply links of a mention. */
let perspectiveLinks: Array<{ source: string; predicate: string; target: string }> = []
/** One live query as the fake executor holds it. */
class FakeProxy {
  /** Set once the executor accepted the subscribe. */
  live = false
  result: unknown
  revision = 0
  constructor(
    public uuid: string,
    public query: string,
    public className: string | undefined,
    public subscriptionId: string
  ) {
    this.result = className === MENTIONING ? { instances: [] } : opening
    proxies.push(this)
  }
  /** The executor sends a whole new result, as a `query-subscription-update`. */
  push(r: unknown) {
    this.result = r
    this.revision += 1
    for (const cb of updateListeners) cb({ subscriptionId: this.subscriptionId, revision: this.revision, result: r })
  }
}
const updateListeners = new Set<(u: unknown) => void>()
let nextSubscriptionId = 0
/** The part of the SDK's PerspectiveClient that LiveQuery and the manager call. */
function fakePerspectiveClient(perspectives: unknown[], modelQuery: unknown) {
  return {
    all: vi.fn().mockResolvedValue(perspectives),
    modelQuery,
    subscribe: vi.fn(
      async (
        uuid: string,
        q: { sparql: string } | { className: string | string[]; queryJson: string },
        options?: { signal?: AbortSignal }
      ) => {
        const className = 'className' in q ? (q.className as string) : undefined
        const query = 'sparql' in q ? q.sparql : q.queryJson
        if (containsTimesOut && isContainsScan(className, query))
          throw new Error('RPC error 504: query stopped: SPARQL deadline of 30s passed')
        if (options?.signal?.aborted) throw new Error('aborted')
        const proxy = new FakeProxy(uuid, query, className, `sub-${++nextSubscriptionId}`)
        proxy.live = true
        return { subscriptionId: proxy.subscriptionId, result: proxy.result, revision: proxy.revision }
      }
    ),
    onQueryUpdate: (cb: (u: unknown) => void) => {
      updateListeners.add(cb)
      return () => updateListeners.delete(cb)
    },
    onReconnect: () => () => {},
    disposeQuerySubscription: vi.fn(async (_uuid: string, id: string) => {
      const i = proxies.findIndex((p) => p.subscriptionId === id)
      if (i >= 0) proxies[i].live = false
    })
  }
}

function fixture(
  perspectives: Array<{ uuid: string; sharedUrl?: string }>,
  watchedFile?: string,
  existing: unknown[] = [],
  opts: {
    containsTimesOut?: boolean
    connected?: boolean
    routing?: NonNullable<Parameters<typeof startWaker>[4]>['routing']
  } = {}
) {
  perspectiveLinks = []
  siblings = { rows: [] }
  wakeConfig = undefined
  opening = { instances: existing }
  containsTimesOut = opts.containsTimesOut ?? false
  stored = {}
  const emitted: Array<{ type: string; payload: any }> = []
  const bus = { emit: (e: any) => emitted.push(e), on: vi.fn(() => () => {}) } as unknown as EventBus
  const modelQuery = vi.fn(async (_uuid: string, cls: string, q: string) => {
    const { parent: scope, where } = JSON.parse(q)
    if (cls === 'ad4m://TextContent' && !where) {
      // The previous-messages read: the newest records under a parent.
      if (siblings.fail) throw new Error(siblings.fail)
      return { instances: siblings.rows.slice(0, JSON.parse(q).limit) }
    }
    if (cls === 'ad4m://TextContent') {
      if (stored.fail) throw new Error(stored.fail)
      return { instances: (where.id as string[]).filter((id) => stored[id]).map((id) => ({ id, text: stored[id] })) }
    }
    if (cls !== 'ad4m://Container') return { instances: [] }
    return scope.transitive ? { instances: [{ id: 'space://1' }] } : { instances: [{ id: 'channel://1' }] }
  })
  const client = {
    agent: {
      me: vi.fn().mockResolvedValue({ did: DID, perspective: { links: [] } })
    },
    perspective: {
      ...fakePerspectiveClient(perspectives, modelQuery),
      // The links of the item: by source or by target, as `LinkQuery` filters them.
      queryLinks: vi.fn(async (_uuid: string, q: { source?: string; target?: string }) =>
        perspectiveLinks
          .filter((l) => (q.source ? l.source === q.source : true) && (q.target ? l.target === q.target : true))
          .map((l) => ({ author: ALEX, timestamp: AT, data: l }))
      )
    },
    on: vi.fn(() => () => {})
  }
  // As createAd4mClientManager: the client exists before its first health check
  // connects it; `onConnected` fires at once when connected, else on connect.
  let connected = opts.connected ?? true
  const connectedCbs: Array<() => void> = []
  const manager = {
    getClient: () => client,
    isConnected: () => connected,
    onConnected: vi.fn((cb: () => void) => {
      connectedCbs.push(cb)
      if (connected) cb()
      return () => {}
    }),
    setToken: vi.fn(),
    close: vi.fn()
  }
  const connect = () => {
    connected = true
    for (const cb of connectedCbs) cb()
  }
  proxies.length = 0
  updateListeners.clear()
  const watcher = startWaker(manager as any, bus, watchedFile, 'Hex', {
    debounceMs: 0,
    wake: () => wakeConfig,
    routing: opts.routing
  })
  return { emitted, watcher, modelQuery, connect }
}

const MENTIONING = 'ad4m://Mentioning'
/** The perspective's text query and mention query, as the manager opened them. */
const textProxy = (uuid = 'n-1') => proxies.find((p) => p.uuid === uuid && p.className === 'ad4m://TextContent')!
const mentionProxy = (uuid = 'n-1') => proxies.find((p) => p.uuid === uuid && p.className === MENTIONING)!

const settle = () => new Promise((r) => setTimeout(r, 30))
const mentionsOf = (emitted: Array<{ type: string; payload: any }>) =>
  emitted.filter((e) => e.type === 'ad4m.thread.message').map((e) => e.payload)

describe('startWaker on the SDK waker', () => {
  it('subscribes every neighbourhood with the TextContent text query and the Mentioning mention query', async () => {
    fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }, { uuid: 'local-1' }])
    await settle()
    expect(proxies.map((p) => [p.uuid, p.className])).toEqual([
      ['n-1', 'ad4m://TextContent'],
      ['n-1', MENTIONING]
    ])
    expect(JSON.parse(mentionProxy().query).where).toEqual({ mentions: { eq: DID, author: { not: DID } } })
  })

  it('takes what a new subscription opens on as history, then wakes on a new whole-word mention with its parents', async () => {
    const { emitted } = fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }], undefined, [
      row('msg://old', 'hi Hex')
    ])
    await settle()
    const proxy = textProxy()
    expect(mentionsOf(emitted)).toHaveLength(0)

    proxy.push({
      instances: [
        row('msg://old', 'hi Hex'),
        row('msg://word', 'look at the hexagon'),
        row('msg://new', 'Hex, can you join the call?')
      ]
    })
    await settle()
    const woken = mentionsOf(emitted)
    expect(woken).toHaveLength(1)
    expect(woken[0].context).toEqual({
      perspectiveUuid: 'n-1',
      channelAddress: 'channel://1',
      messageAddress: 'msg://new',
      body: 'Hex, can you join the call?'
    })
    expect(woken[0].text).toContain('Hex, can you join the call?')
    expect(woken[0].text).toContain('space://1')
    // Who mentioned it, from the text link's provenance.
    expect(woken[0].text).toContain(`By: ${ALEX} (signature verified)`)
    expect(woken[0].text).toContain(`At: ${AT}`)
    expect(woken[0].text).toContain('Matched by: your name or DID in the text; a mention link may also exist')
    // Provenance and text only: how to reply lives in the agent's stable prompt.
    expect(woken[0].text.split('\n').at(-1)).toBe('Ancestors: space://1')
    expect(woken[0].text).not.toContain('Replying:')
  })

  it('wakes on a verified mention link to its DID from the mention query, a text-less root included', async () => {
    const { emitted, modelQuery } = fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }])
    await settle()
    stored['block://chip'] = '@Hex can you review this?'
    mentionProxy().push({
      instances: [
        mentionRow('block://chip', [DID]),
        mentionRow('post://root', [DID]),
        mentionRow('block://other', ['did:key:z6MkSomeoneElse']),
        mentionRow('block://forged', [DID], { valid: false })
      ]
    })
    await settle()
    const woken = mentionsOf(emitted)
    expect(woken.map((m) => m.context.messageAddress)).toEqual(['block://chip', 'post://root'])
    expect(woken[0].text).toContain(`By: ${ALEX} (signature verified)`)
    expect(woken[0].text).toContain('Matched by: a mention link')
    // Mentioning rows hold no text: the waker reads it through TextContent, in one query.
    const reads = modelQuery.mock.calls.filter(
      ([, cls, q]) => cls === 'ad4m://TextContent' && JSON.parse(q as string).where
    )
    expect(reads.map(([uuid, , q]) => [uuid, JSON.parse(q)])).toEqual([
      ['n-1', { where: { id: ['block://chip', 'post://root'] }, properties: ['text'] }]
    ])
    expect(woken[0].context.body).toBe('@Hex can you review this?')
    expect(woken[0].text.split('\n')[0]).toBe('[AD4M] You were mentioned: "@Hex can you review this?"')
    // A root whose text sits in child blocks has none of its own.
    expect(woken[1].context.body).toBeUndefined()
    expect(woken[1].text.split('\n')[0]).toBe('[AD4M] You were mentioned')
  })

  it('still wakes, without text, when reading the text fails', async () => {
    const { emitted } = fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }])
    await settle()
    stored.fail = 'executor busy'
    mentionProxy().push({ instances: [mentionRow('block://chip', [DID])] })
    await settle()
    const woken = mentionsOf(emitted)
    expect(woken.map((m) => m.context.messageAddress)).toEqual(['block://chip'])
    expect(woken[0].context.body).toBeUndefined()
  })

  it('wakes once for a record both queries report, through the first', async () => {
    const { emitted } = fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }])
    await settle()
    mentionProxy().push({ instances: [mentionRow('block://both', [DID])] })
    await settle()
    textProxy().push({ instances: [row('block://both', 'Hex, see @Hex')] })
    await settle()
    const woken = mentionsOf(emitted)
    expect(woken.map((m) => m.context.messageAddress)).toEqual(['block://both'])
    expect(woken[0].text).toContain('Matched by: a mention link')
  })

  it('never wakes on a record the agent wrote itself', async () => {
    const { emitted } = fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }])
    await settle()
    textProxy().push({ instances: [row('block://mine', 'Hex, note to self', { author: DID })] })
    mentionProxy().push({ instances: [mentionRow('block://mine', [DID], { author: DID })] })
    await settle()
    expect(mentionsOf(emitted)).toHaveLength(0)
  })

  it('keeps a perspective’s seen mentions from the old per-uuid state across the move to subscription ids', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'waker-')), 'ad4m-watched.json')
    fs.writeFileSync(file, JSON.stringify({ watched: [], seenMessages: { 'n-1': ['msg://seen'] } }))
    // A restart: the opening result is checked against what was delivered before.
    const { emitted } = fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }], file, [row('msg://seen', 'Hex?')])
    await settle()
    expect(mentionsOf(emitted)).toHaveLength(0)
    textProxy().push({
      instances: [row('msg://seen', 'Hex?'), row('msg://next', 'Hex!')]
    })
    await settle()
    expect(mentionsOf(emitted).map((m) => m.context.messageAddress)).toEqual(['msg://next'])
    const saved = JSON.parse(fs.readFileSync(file, 'utf-8'))
    expect(saved.seenMessages['mention-n-1']).toEqual(expect.arrayContaining(['msg://seen', 'msg://next']))
  })

  it('keeps whether the text query read its history across restarts, so only then a text match found at start wakes', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'waker-')), 'ad4m-watched.json')
    // Saved while only the mention query listened: seen mentions, no text history.
    fs.writeFileSync(file, JSON.stringify({ watched: [], seenMessages: { 'mention-n-1': ['block://chip'] } }))
    const first = fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }], file, [row('msg://old', 'hi Hex')])
    await settle()
    // The text query's first opening result is history, not a flood of old matches.
    expect(mentionsOf(first.emitted)).toHaveLength(0)
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).textHistoryRead).toEqual(['mention-n-1'])

    // The next start: a text match written while the waker was down wakes.
    const second = fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }], file, [
      row('msg://old', 'hi Hex'),
      row('msg://down', 'Hex, are you there?')
    ])
    await settle()
    expect(mentionsOf(second.emitted).map((m) => m.context.messageAddress)).toEqual(['msg://down'])
  })

  it('wakes on a plain-text mention where the executor cannot finish a text `contains` scan (ad4m #1735)', async () => {
    const DATA = 'did:key:z6MkData'
    const { emitted } = fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }], undefined, [], {
      containsTimesOut: true
    })
    await settle()
    // Nothing of the subscription is pending: the text query listens.
    expect(mentionsOf(emitted)).toHaveLength(0)
    const live = proxies.filter((p) => p.className === 'ad4m://TextContent' && p.live)
    expect(live).toHaveLength(1)

    // The newest records as the executor reports them: whole-word matching, the
    // author and the signature are the manager's to check.
    live[0].push({
      instances: [
        row('msg://transcript', 'look at the hexagon'),
        row('msg://mine', 'Hex, note to self', { author: DID }),
        row('msg://data-2', 'Hex, one more thing about the feed', { author: DATA }),
        row('msg://data-1', 'Hex, could you check the waker?', { author: DATA }),
        row('msg://did', `ping ${DID}`)
      ]
    })
    await settle()
    const woken = mentionsOf(emitted)
    expect(woken.map((m) => m.context.messageAddress)).toEqual(['msg://data-2', 'msg://data-1', 'msg://did'])
    expect(woken[1].text).toContain(`By: ${DATA} (signature verified)`)
    expect(woken[1].context.body).toBe('Hex, could you check the waker?')
  })

  it('opens one subscription per perspective when the client connects after the waker starts', async () => {
    const { connect } = fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }], undefined, [], {
      connected: false
    })
    // The first health check connects the client while the start's subscribe is in flight.
    connect()
    await settle()
    expect(proxies.map((p) => [p.uuid, p.className])).toEqual([
      ['n-1', 'ad4m://TextContent'],
      ['n-1', MENTIONING]
    ])
    // A later reconnect of the same client subscribes nothing again.
    connect()
    await settle()
    expect(proxies).toHaveLength(2)
  })

  it('a user watch subscribes a perspective that is not a neighbourhood, and unwatch drops it', async () => {
    const { watcher } = fixture([{ uuid: 'local-1' }])
    await settle()
    expect(proxies).toHaveLength(0)
    watcher.watchPerspective('local-1', 'my-thread', 'Mine')
    await settle()
    expect(proxies.map((p) => [p.uuid, p.className])).toEqual([
      ['local-1', 'ad4m://TextContent'],
      ['local-1', MENTIONING]
    ])
    watcher.unwatchPerspective('local-1')
    expect(watcher.getWatched()).toEqual([])
  })
})

describe('the messages before a mention', () => {
  const at = (s: number) => `2026-11-23T12:00:${String(s).padStart(2, '0')}.000Z`
  /** Newest first, as the transcript query returns them: msg://new, then three earlier ones. */
  const transcript = () => [
    { id: 'msg://later', text: 'came after', author: ALEX, timestamp: at(9) },
    { id: 'msg://new', text: 'Hex, join?', author: ALEX, timestamp: at(8) },
    { id: 'msg://c', text: 'third '.repeat(60), author: 'did:key:z6MkBobbbb', timestamp: at(7) },
    { id: 'msg://b', text: 'second', author: ALEX, timestamp: at(6) },
    { id: 'msg://a', text: 'first', author: 'did:key:z6MkBobbbb', timestamp: at(5) }
  ]
  async function wakeOnce(wake?: unknown, setup?: () => void) {
    const f = fixture([{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }])
    wakeConfig = wake
    siblings = { rows: transcript() }
    setup?.()
    await settle()
    textProxy().push({ instances: [row('msg://new', 'Hex, join?')] })
    await settle()
    return { ...f, woken: mentionsOf(f.emitted) }
  }

  it('attaches the five previous messages, oldest first, clipped, with a compact author and time', async () => {
    const { woken, modelQuery } = await wakeOnce()
    expect(woken).toHaveLength(1)
    const lines = woken[0].text.split('\n')
    const at0 = lines.indexOf('Before it:')
    expect(lines.slice(at0 + 1)).toEqual([
      '…Bobbbb 12:00:05: first',
      '…MkAlex 12:00:06: second',
      expect.stringMatching(/^…Bobbbb 12:00:07: third .*…$/)
    ])
    // One read of the newest records under the item's parent; messages after the item are not attached.
    const read = modelQuery.mock.calls.map((c) => JSON.parse(c[2])).find((q) => q.order)
    expect(read).toMatchObject({
      parent: { id: 'channel://1' },
      order: [['timestamp', 'desc']],
      properties: ['text', 'author', 'timestamp']
    })
    expect(woken[0].text).not.toContain('came after')
  })

  it('contextMessages 0 attaches nothing and reads nothing', async () => {
    const { woken, modelQuery } = await wakeOnce({ contextMessages: 0 })
    expect(woken[0].text).not.toContain('Before it:')
    expect(modelQuery.mock.calls.some((c) => !JSON.parse(c[2]).where && JSON.parse(c[2]).order)).toBe(false)
  })

  it('contextMessages 1 attaches only the nearest one', async () => {
    const { woken } = await wakeOnce({ contextMessages: 1 })
    expect(woken[0].text).toMatch(/Before it:\n…Bobbbb 12:00:07: third/)
    expect(woken[0].text).not.toContain('second')
  })

  it('a failed read leaves the wake without them', async () => {
    const { woken } = await wakeOnce(undefined, () => {
      siblings.fail = 'boom'
    })
    expect(woken).toHaveLength(1)
    expect(woken[0].text).toContain('Item: msg://new')
    expect(woken[0].text).not.toContain('Before it:')
  })

  it('a mention outside the newest records attaches nothing', async () => {
    const { woken } = await wakeOnce(undefined, () => {
      siblings.rows = [{ id: 'msg://other', text: 'x', author: ALEX, timestamp: at(9) }]
    })
    expect(woken[0].text).not.toContain('Before it:')
  })

  it('a template from config applies to the next wake, no restart', async () => {
    const { woken } = await wakeOnce({ template: 'PING {address} by {author}: {body}', contextMessages: 0 })
    expect(woken[0].text).toBe(`PING msg://new by ${ALEX}: Hex, join?`)
  })
})

describe('the history of a perspective first watched', () => {
  const WEEKS_AGO = new Date(Date.now() - 21 * 24 * 60 * 60_000).toISOString()
  const LONG_AGO = new Date(Date.now() - 90 * 24 * 60 * 60_000).toISOString()
  const neighbourhood = [{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }]
  const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'waker-')), 'ad4m-watched.json')
  const saved = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'))
  /** A text row whose link was written at `at`; `null` leaves the link without a timestamp. */
  const dated = (id: string, at: string | null) => ({
    id,
    text: 'Hex, ping',
    __links: { text: [{ ...link(lit('Hex, ping')), timestamp: at ?? undefined }] }
  })
  const addresses = (emitted: Array<{ type: string; payload: any }>) =>
    mentionsOf(emitted).map((m) => m.context.messageAddress)

  it('takes mentions that sync in after the join, dated before the first watch, as delivered history', async () => {
    const file = tempFile()
    const log = vi.spyOn(console, 'log')
    // A freshly joined neighbourhood opens empty; its links arrive as updates.
    const { emitted } = fixture(neighbourhood, file)
    await settle()
    textProxy().push({ instances: [dated('msg://synced-1', WEEKS_AGO), dated('msg://synced-2', WEEKS_AGO)] })
    await settle()
    expect(emitted.filter((e) => e.type.startsWith('ad4m.'))).toEqual([])
    expect(saved(file).seenMessages['mention-n-1']).toEqual(['msg://synced-1', 'msg://synced-2'])
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('as history'))
    expect(lines).toEqual(['[ad4m] waker: mention-n-1: 2 mention(s) older than the first watch taken as history'])
    log.mockRestore()
  })

  it('wakes on a mention dated after the first watch, also in a batch with old ones', async () => {
    const { emitted } = fixture(neighbourhood)
    await settle()
    textProxy().push({ instances: [dated('msg://synced', WEEKS_AGO), dated('msg://new', AT)] })
    await settle()
    expect(addresses(emitted)).toEqual(['msg://new'])
    expect(emitted.filter((e) => e.type === 'ad4m.perspective.mention')).toHaveLength(1)
  })

  it('wakes on a mention written while down on a perspective watched long before', async () => {
    const file = tempFile()
    fs.writeFileSync(
      file,
      JSON.stringify({
        watched: [],
        seenMessages: { 'mention-n-1': ['msg://seen'] },
        textHistoryRead: ['mention-n-1'],
        watchedSince: { 'n-1': LONG_AGO }
      })
    )
    const { emitted } = fixture(neighbourhood, file, [dated('msg://down', WEEKS_AGO)])
    await settle()
    expect(addresses(emitted)).toEqual(['msg://down'])
  })

  it('wakes on a mention with no timestamp, or one that does not parse', async () => {
    const { emitted } = fixture(neighbourhood)
    await settle()
    textProxy().push({ instances: [dated('msg://undated', null), dated('msg://garbled', 'some day')] })
    await settle()
    expect(addresses(emitted)).toEqual(['msg://undated', 'msg://garbled'])
  })

  it('keeps the first watch time across a restart and a later subscribe', async () => {
    const file = tempFile()
    const first = fixture(neighbourhood, file)
    await settle()
    const since = saved(file).watchedSince['n-1']
    expect(new Date(since).toISOString()).toBe(since)
    first.watcher.watchPerspective('n-1', 'my-thread')
    await settle()
    expect(saved(file).watchedSince['n-1']).toBe(since)

    fixture(neighbourhood, file)
    await settle()
    expect(saved(file).watchedSince).toEqual({ 'n-1': since })
  })
})

describe('routing a mention to the thread that wrote in the space', () => {
  const neighbourhood = [{ uuid: 'n-1', sharedUrl: 'neighbourhood://a' }]
  const config = { enabled: true, windowMs: 600_000, retainMs: 3_600_000 }
  const makeRouting = (threads: string[] = ['t-1']) => {
    const store = createAuthoredStore({
      file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'route-')), 'authored.json'),
      retainMs: config.retainMs
    })
    return {
      store,
      routing: {
        store,
        config: () => config,
        threadExists: (id: string) => threads.includes(id),
        presenceThread: () => 'presence-internal-1'
      }
    }
  }
  // channel://1 is the parent the fake executor reports for every mention.
  const ours = (store: AuthoredStore, threadId: string, instance: string, parent = 'channel://1') =>
    store.record({ threadId, perspective: 'n-1', instance, parent, at: Date.now() - 60_000 })

  it('sends a reply that hangs off a message a thread wrote to that thread, as an explicit reply', async () => {
    const { store, routing } = makeRouting()
    ours(store, 't-1', 'we://ours/1')
    const { emitted } = fixture(neighbourhood, undefined, [], { routing })
    perspectiveLinks = [{ source: 'we://ours/1', predicate: 'we://response', target: 'msg://reply' }]
    await settle()
    textProxy().push({ instances: [row('msg://reply', 'Hex, thanks, one more thing')] })
    await settle()
    const [wake] = mentionsOf(emitted)
    expect(wake.routed).toMatchObject({ kind: 'explicit', threadId: 't-1' })
    expect(wake.routed.text).toContain('we://ours/1')
    expect(wake.routed.text).toContain('sessions_send to presence-internal-1')
    expect(wake.routed.text).toContain('Item: msg://reply')
    // presence-internal's own text stays the plain wake.
    expect(wake.text.startsWith('[AD4M] You were mentioned')).toBe(true)
  })

  it('sends a mention with no reply link, in a parent a thread just wrote in, as a probable reply', async () => {
    const { store, routing } = makeRouting()
    ours(store, 't-1', 'we://ours/1')
    const { emitted } = fixture(neighbourhood, undefined, [], { routing })
    await settle()
    textProxy().push({ instances: [row('msg://next', 'Hex, what about the second one?')] })
    await settle()
    const [wake] = mentionsOf(emitted)
    expect(wake.routed).toMatchObject({ kind: 'probable', threadId: 't-1' })
    expect(wake.routed.text).toContain('probable reply')
  })

  it('leaves a mention in a parent no thread wrote in, and one whose thread is gone, for presence-internal', async () => {
    const { store, routing } = makeRouting(['someone-else'])
    ours(store, 'gone', 'we://ours/1')
    ours(store, 't-1', 'we://ours/2', 'channel://other')
    const { emitted } = fixture(neighbourhood, undefined, [], { routing })
    await settle()
    textProxy().push({ instances: [row('msg://next', 'Hex, hello')] })
    await settle()
    const [wake] = mentionsOf(emitted)
    expect(wake.routed).toBeUndefined()
    expect(wake.text).toContain('Hex, hello')
  })

  it('does not route when routing is off, nor when nothing was recorded', async () => {
    const off = makeRouting()
    ours(off.store, 't-1', 'we://ours/1')
    off.routing.config = () => ({ ...config, enabled: false })
    const a = fixture(neighbourhood, undefined, [], { routing: off.routing })
    await settle()
    textProxy().push({ instances: [row('msg://a', 'Hex, hi')] })
    await settle()
    expect(mentionsOf(a.emitted)[0].routed).toBeUndefined()

    const b = fixture(neighbourhood, undefined, [], { routing: makeRouting().routing })
    await settle()
    textProxy().push({ instances: [row('msg://b', 'Hex, hi')] })
    await settle()
    expect(mentionsOf(b.emitted)[0].routed).toBeUndefined()
  })
})
