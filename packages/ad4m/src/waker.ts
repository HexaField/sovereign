import fs from 'node:fs'
import path from 'node:path'
import type { WakerSubscription, WakerSubscriptionManager } from '@coasys/ad4m'
import type { EventBus } from '@sovereign/core'
import type { Ad4mClientManager, Ad4mTypedClient } from './client.js'
import { parseLiteralTarget } from './literal.js'
import {
  callSubscription,
  diffChildren,
  displayName,
  readChildren,
  readLines,
  type CallLine,
  type CallSpec
} from './call-feed.js'
import { sdk } from './sdk.js'
import { resolveWake, routedWakeText, wakeText, type PreviousMessage } from './wake-text.js'
import type { Ad4mRoutingConfig } from '@sovereign/core'
import type { AuthoredStore } from './authored.js'
import { decideRoute, replyTargets, type LinkRef } from './routing.js'

// The mention waker: one SDK WakerSubscriptionManager per executor connection
// (whole-word matching, own writes skipped, parents and ancestors through the
// built-in Container, delivery persisted only once it reached the bus), fed one
// mention subscription (a TextContent and a Mentioning model query) per watched perspective. Sovereign adds what is its
// own: which perspectives to watch, the agent's name, and the bus events the
// server turns into a presence-internal message.

// ── Types ──────────────────────────────────────────────────────────────────────

export interface WatchEntry {
  uuid: string
  threadKey: string
  label: string
  /** true = discovered automatically from perspective.all(); false = user-configured */
  autoDiscovered: boolean
}

/** Returned by startWaker — lets callers add/remove watches at runtime. */
export interface WatcherController {
  watchPerspective(uuid: string, threadKey: string, label?: string): void
  unwatchPerspective(uuid: string): void
  getWatched(): WatchEntry[]
  /**
   * Listen to one call record (a second subscription kind beside the mentions, on the same
   * manager and connection). New spoken lines of other people reach `handlers.onLines`; a
   * subscription that fails reaches `handlers.onError` (the manager keeps re-attempting).
   */
  watchCall(spec: CallSpec, handlers: CallHandlers): void
  /** Stop listening to a call record and drop what was kept of it. */
  unwatchCall(id: string): void
}

export interface CallHandlers {
  onLines(lines: CallLine[]): void
  onError(message: string): void
}

/** What one watched call keeps: the children already delivered, and its handlers. */
interface ActiveCall {
  spec: CallSpec
  handlers: CallHandlers
  /** null until seeded with the children that exist at subscribe time. */
  seen: Set<string> | null
  /** Subscribed on the current manager. */
  opened: boolean
  /** Reads run one after another. */
  chain: Promise<void>
  /** Times a child's links were not all there yet. */
  unreadTries: Map<string, number>
  retry?: ReturnType<typeof setTimeout>
}

/** Reads of a child whose links are still arriving, and the wait between them. */
const CALL_UNREAD_TRIES = 6
const CALL_UNREAD_WAIT_MS = 2000

interface AgentIdentity {
  did: string
  /** Names people use to address the agent. */
  names: string[]
}

export { parseLiteralTarget }

/** The agent's DID, and the profile names on its public perspective unless a configured name replaces them. */
async function resolveAgentIdentity(client: Ad4mTypedClient, configuredName?: string): Promise<AgentIdentity | null> {
  try {
    const agent = (await client.agent.me()) as any
    const did = agent?.did as string | undefined
    if (!did) return null
    if (configuredName) return { did, names: [configuredName] }
    const NAME_PREDICATES = new Set(['sioc://has_username', 'sioc://has_given_name', 'sioc://has_family_name'])
    const names: string[] = []
    for (const link of agent.perspective?.links ?? []) {
      if (link?.data?.source !== 'flux://profile' || !NAME_PREDICATES.has(link?.data?.predicate ?? '')) continue
      const name = parseLiteralTarget(link?.data?.target ?? '')
      if (name && name.length > 1 && !names.includes(name)) names.push(name)
    }
    return { did, names }
  } catch {
    return null
  }
}

// ── The subscription ───────────────────────────────────────────────────────────

const TEXT_CONTENT = 'ad4m://TextContent'
/** Records read beyond the wanted messages: newer ones that arrived between the mention and the read. */
const CONTEXT_MARGIN = 8
const MENTIONING = 'ad4m://Mentioning'
/** Newest records each query returns (the executor's MENTION_WINDOW). */
const MENTION_WINDOW = 50

/**
 * The mention subscription for one perspective, after the executor's
 * `get_mention_waker_config` (rust-executor/src/mcp/tools/subscriptions.rs,
 * `build_mention_query`, `build_mentioning_query` and `mention_terms`), built
 * here because Sovereign talks to the executor over RPC, not MCP. Two model
 * queries over built-in abstract classes, which the SDK manager opens under one
 * id (one wake per record, the first query to report it wins):
 * - `query` over TextContent `{ text }`: the newest records with a text link
 *   another agent wrote (`links: ["text"]`). Unlike `build_mention_query` it has
 *   no `text contains <term>` filter: the executor answers that with a scan of
 *   every text literal, which stops at its 30 s SPARQL deadline on a large
 *   neighbourhood (ad4m #1735: a 7,284-record space timed out with one term or
 *   two, with or without the author filter, while this query answered in about
 *   6 s). The text query then never opened, and no plain-text mention woke the
 *   agent. The manager matches `terms` itself, as whole words, in the row's text
 *   and in a verified text link another agent wrote (`mentionOf`), so the
 *   executor's `contains` only narrowed the rows.
 * - `mentionQuery` over Mentioning `{ mentions }`: a record whose `mentions`
 *   relation links the DID (WE's `we://mention` chip, or any predicate a class
 *   aliases to `mentions`, text or not), through a link another agent wrote
 *   (`links: ["mentions"]`).
 * Both newest first, at most `MENTION_WINDOW`. The SDK refuses a mention
 * subscription without `className`, `terms`, `did`, `mentionClass` and
 * `mentionQuery`.
 */
export function mentionSubscription(perspective: string, identity: AgentIdentity): WakerSubscription {
  const did = identity.did
  const terms = [...new Set([...identity.names, did].filter(Boolean))]
  const notMe = { not: did }
  const query = {
    where: { text: { author: notMe } },
    order: { timestamp: 'DESC' },
    limit: MENTION_WINDOW,
    properties: ['text'],
    links: ['text']
  }
  const mentionQuery = {
    where: { mentions: { eq: did, author: notMe } },
    order: { timestamp: 'DESC' },
    limit: MENTION_WINDOW,
    properties: ['mentions'],
    links: ['mentions']
  }
  return {
    id: `mention-${perspective}`,
    type: 'mention',
    perspective,
    channel: '',
    query: JSON.stringify(query),
    className: TEXT_CONTENT,
    terms,
    did,
    mentionClass: MENTIONING,
    mentionQuery: JSON.stringify(mentionQuery)
  }
}

// ── Persistence ────────────────────────────────────────────────────────────────

interface PersistedWatch {
  uuid: string
  threadKey: string
  label: string
}
interface PersistedFile {
  watched: PersistedWatch[]
  /** Delivered mention addresses per subscription id (`mention-<uuid>`); older files key them by uuid. */
  seenMessages: Record<string, string[]>
  /**
   * Subscription ids whose text query has read its opening result (`textHistoryRead`): only
   * these take a text match found at start as news, so a subscription that listened through
   * its mention query alone does not wake on every old text match once its text query opens.
   */
  textHistoryRead?: string[]
  /**
   * Per perspective uuid, when the waker first subscribed to it (ISO). A mention dated before
   * it is history: a freshly joined neighbourhood opens empty and its old links sync in as
   * updates, which the SDK reports as new. A file from before this field gets "now" at the
   * first subscribe after the upgrade, so once only, a mention written while the waker was
   * down for that restart, and dated before it, is taken as history.
   */
  watchedSince?: Record<string, string>
}

function loadPersisted(file: string): PersistedFile {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<PersistedFile>
    const seen: Record<string, string[]> = {}
    for (const [key, ids] of Object.entries(data.seenMessages ?? {})) {
      const id = key.startsWith('mention-') ? key : `mention-${key}`
      seen[id] = [...new Set([...(seen[id] ?? []), ...ids])]
    }
    return {
      watched: data.watched ?? [],
      seenMessages: seen,
      textHistoryRead: data.textHistoryRead ?? [],
      watchedSince: data.watchedSince ?? {}
    }
  } catch {
    return { watched: [], seenMessages: {}, textHistoryRead: [] }
  }
}

function savePersisted(file: string, data: PersistedFile): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(data, null, 2))
  } catch (e) {
    console.warn('[ad4m] waker: failed to persist state:', e)
  }
}

// ── Bus ────────────────────────────────────────────────────────────────────────

function emitBusEvent(bus: EventBus, type: string, payload: unknown) {
  bus.emit({ type, source: 'ad4m', timestamp: new Date().toISOString(), payload })
}

/** The text of `address` in a TextContent result (`{ instances: [{ id, text }] }`). */
function textOf(result: any, address: string): string | undefined {
  const row = (result?.instances ?? []).find((r: any) => r?.id === address)
  const text = Array.isArray(row?.text) ? row.text.join(' ') : row?.text
  return typeof text === 'string' && text ? text : undefined
}

/**
 * The texts of `addresses` through TextContent, for mentions whose query result
 * holds none: a Mentioning row carries only `mentions`. A failed read leaves
 * the wake without text.
 */
async function textsOf(client: Ad4mTypedClient, perspective: string, addresses: string[]): Promise<any> {
  if (!addresses.length) return undefined
  try {
    const query = { where: { id: addresses }, properties: ['text'] }
    return await client.perspective.modelQuery(perspective, TEXT_CONTENT, JSON.stringify(query))
  } catch (e) {
    logger.warn(`waker: could not read the text of ${addresses.join(', ')}: ${(e as Error)?.message ?? e}`)
    return undefined
  }
}

/**
 * The addresses a message replies to, from its links (see `replyTargets`). A failed read
 * means no explicit reply is known: the mention is then judged by the parent alone.
 */
async function answeredBy(client: Ad4mTypedClient, perspective: string, address: string): Promise<string[]> {
  try {
    const toRef = (l: any): LinkRef => ({
      source: String(l?.data?.source ?? ''),
      predicate: String(l?.data?.predicate ?? ''),
      target: String(l?.data?.target ?? '')
    })
    const [outgoing, incoming] = await Promise.all([
      client.perspective.queryLinks(perspective, new (sdk().LinkQuery)({ source: address })),
      client.perspective.queryLinks(perspective, new (sdk().LinkQuery)({ target: address }))
    ])
    return replyTargets(address, { outgoing: outgoing.map(toRef), incoming: incoming.map(toRef) })
  } catch (e) {
    logger.warn(`waker: could not read the reply links of ${address}: ${(e as Error)?.message ?? e}`)
    return []
  }
}

/**
 * The messages before `address` under `parent`, oldest first. One query for the
 * newest records of the parent (the executor's `instance_transcript` query, as
 * the `where` filter has no string comparison: a mention is among the newest);
 * the window is `count` plus a margin for records that came after the mention.
 * A mention outside the window, or a failed read, leaves the wake without them.
 */
async function previousOf(
  client: Ad4mTypedClient,
  perspective: string,
  parent: string | undefined,
  address: string,
  count: number
): Promise<PreviousMessage[]> {
  if (!parent || count < 1) return []
  try {
    const query = {
      parent: { id: parent },
      order: [['timestamp', 'desc']],
      limit: count + CONTEXT_MARGIN,
      properties: ['text', 'author', 'timestamp']
    }
    const res = await client.perspective.modelQuery(perspective, TEXT_CONTENT, JSON.stringify(query))
    const rows: any[] = res?.instances ?? []
    const at = rows.findIndex((r) => r?.id === address)
    if (at < 0) return []
    return rows
      .slice(at + 1, at + 1 + count)
      .filter((r) => typeof r.text === 'string' && r.text.trim())
      .reverse()
      .map((r) => ({ author: r.author, timestamp: r.timestamp, text: r.text }))
  } catch (e) {
    logger.warn(`waker: could not read the messages before ${address}: ${(e as Error)?.message ?? e}`)
    return []
  }
}

// ── Main ───────────────────────────────────────────────────────────────────────

const logger = {
  info: (m: string) => console.log(`[ad4m] ${m}`),
  warn: (m: string) => console.warn(`[ad4m] ${m}`),
  error: (m: string) => console.error(`[ad4m] ${m}`),
  debug: () => {}
}

export function startWaker(
  clientManager: Ad4mClientManager,
  bus: EventBus,
  /** Path to JSON file for persisting watches and delivered mentions. */
  watchedFile?: string,
  /** The AI agent's name (e.g. "Hex"): people address it by this, not by the human's profile names. */
  configuredAgentName?: string,
  /** Tests: the debounce and the discovery timings. */
  opts: {
    debounceMs?: number
    /** Longest wait for the identity or the perspective list of one connect. Default 30 s. */
    discoveryTimeoutMs?: number
    /** Wait before discovery runs again after it failed or timed out. Default 30 s. */
    discoveryRetryMs?: number
    /** The wake text config (`ad4m.wake`), read at each wake so a config change applies to the next one. */
    wake?: () => Parameters<typeof resolveWake>[0]
    /**
     * Routing of a mention to the thread that wrote in the space: who wrote what, the config
     * (read at each wake), whether a thread still exists, and the presence-internal thread.
     * Without it every mention goes to presence-internal.
     */
    routing?: {
      store: AuthoredStore
      config: () => Ad4mRoutingConfig
      threadExists: (threadId: string) => boolean
      presenceThread: () => string | undefined
      now?: () => number
    }
  } = {}
): WatcherController {
  const userWatches = new Map<string, WatchEntry>()
  const autoWatches = new Map<string, WatchEntry>()
  const persisted: PersistedFile = watchedFile ? loadPersisted(watchedFile) : { watched: [], seenMessages: {} }
  for (const e of persisted.watched) userWatches.set(e.uuid, { ...e, autoDiscovered: false })
  let seen = persisted.seenMessages
  const textHistoryRead = new Set(persisted.textHistoryRead)
  const watchedSince: Record<string, string> = persisted.watchedSince ?? {}

  let manager: WakerSubscriptionManager | null = null
  /**
   * Perspectives the current manager was asked to subscribe. It re-attempts a
   * subscription that failed and re-opens a live query lost to a reconnect on
   * its own, so a connect asks only for the rest. Asking again cancelled the
   * attempt in flight and started the text scan over: the start's subscribe and
   * the first connect's both ran, for every perspective.
   */
  let requested = new Set<string>()
  let lastClient: Ad4mTypedClient | null = null
  let identity: AgentIdentity | null = null
  const calls = new Map<string, ActiveCall>()
  const callNames = new Map<string, string>()

  function persistState() {
    if (!watchedFile) return
    savePersisted(watchedFile, {
      watched: [...userWatches.values()].map(({ uuid, threadKey, label }) => ({ uuid, threadKey, label })),
      seenMessages: seen,
      textHistoryRead: [...textHistoryRead],
      watchedSince
    })
  }

  function entryOf(uuid: string): WatchEntry | undefined {
    return userWatches.get(uuid) ?? autoWatches.get(uuid)
  }

  function managerFor(client: Ad4mTypedClient): WakerSubscriptionManager {
    return new (sdk().WakerSubscriptionManager)({
      perspectiveClient: client.perspective,
      logger,
      debounceMs: opts.debounceMs ?? 2000,
      previousSeenMessages: seen,
      onPersist: (subs, delivered) => {
        seen = { ...seen, ...delivered }
        for (const s of subs) if (s.textHistoryRead) textHistoryRead.add(s.id)
        persistState()
      },
      onWake: async (sub, result, mentions) => {
        if (sub.type === 'channel-messages') {
          const call = calls.get(sub.id)
          if (call) wakeCall(call)
          return true
        }
        const wake = resolveWake(opts.wake?.())
        const entry = entryOf(sub.perspective)
        if (!entry || !mentions?.length) return true
        // No timestamp, or one that does not parse, compares false: no evidence that it is old.
        const since = Date.parse(watchedSince[sub.perspective])
        const news = mentions.filter((m) => !(Date.parse(m.timestamp ?? '') < since))
        const old = mentions.length - news.length
        if (old) logger.info(`waker: ${sub.id}: ${old} mention(s) older than the first watch taken as history`)
        // `true` below also for the old ones: the SDK records them as delivered.
        if (!news.length) return true
        const missing = news.filter((m) => !textOf(result, m.address)).map((m) => m.address)
        // `lastClient`, not `client`: a call on a replaced SDK client opens it a new socket.
        const fetched = await textsOf(lastClient!, sub.perspective, missing)
        for (const m of news) {
          const body = textOf(result, m.address) ?? textOf(fetched, m.address)
          const previous = await previousOf(lastClient!, sub.perspective, m.parents[0], m.address, wake.contextMessages)
          emitBusEvent(bus, 'ad4m.perspective.mention', { uuid: sub.perspective, ...m, body })
          const route = await routeOf(m, sub.perspective)
          const routed =
            route.kind === 'presence'
              ? undefined
              : {
                  kind: route.kind,
                  threadId: route.threadId,
                  text: routedWakeText(wake, route.kind, m, body, previous, {
                    answered: route.kind === 'explicit' ? route.answered : undefined,
                    postedAt: new Date(route.postedAt).toISOString(),
                    presenceThread: opts.routing?.presenceThread() ?? ''
                  })
                }
          if (routed) logger.info(`waker: ${m.address} routed to thread ${routed.threadId} as a ${routed.kind} reply`)
          emitBusEvent(bus, 'ad4m.thread.message', {
            threadKey: entry.threadKey,
            threadLabel: entry.label,
            // Presence-internal's text; `routed.text` is the thread's own.
            text: wakeText(wake, m, body, previous),
            ...(routed ? { routed } : {}),
            context: {
              perspectiveUuid: sub.perspective,
              channelAddress: m.parents[0],
              messageAddress: m.address,
              body
            }
          })
        }
        return true
      }
    })
  }

  /** Where one mention goes: the thread that wrote in the space, or presence-internal. */
  async function routeOf(m: { address: string; parents: string[] }, perspective: string) {
    const routing = opts.routing
    const config = routing?.config()
    if (!routing || !config?.enabled) return { kind: 'presence' as const }
    const answered = await answeredBy(lastClient!, perspective, m.address)
    return decideRoute({
      store: routing.store,
      perspective,
      parents: m.parents,
      answered,
      windowMs: config.windowMs,
      now: (routing.now ?? Date.now)(),
      enabled: config.enabled,
      threadExists: routing.threadExists
    })
  }

  function subscribe(uuid: string) {
    if (!manager || !identity) return
    const sub = mentionSubscription(uuid, identity)
    if (textHistoryRead.has(sub.id)) sub.textHistoryRead = true
    if (!watchedSince[uuid]) {
      watchedSince[uuid] = new Date().toISOString()
      persistState()
    }
    requested.add(uuid)
    manager.subscribe(sub).catch((e) => logger.warn(`waker: ${e?.message ?? e}`))
  }

  // ── Call records ──────────────────────────────────────────────────────────────

  /** Read the record's children, deliver the new spoken lines. Queued behind the call's earlier reads. */
  function wakeCall(call: ActiveCall) {
    call.chain = call.chain.then(async () => {
      if (calls.get(call.spec.id) !== call || !call.seen || !identity) return
      const client = lastClient!
      const { perspective, record } = call.spec
      try {
        const current = await readChildren(client, perspective, record)
        if (calls.get(call.spec.id) !== call) return
        const { fresh, seen: next } = diffChildren(call.seen, current)
        const unread = fresh.filter((c) => (call.unreadTries.get(c.address) ?? 0) < CALL_UNREAD_TRIES)
        const nameOf = async (did: string) => {
          const known = callNames.get(did)
          if (known) return known
          const name = await displayName(client, did)
          callNames.set(did, name)
          return name
        }
        const { lines, pending } = await readLines(client, perspective, unread, identity.did, nameOf)
        if (calls.get(call.spec.id) !== call) return
        call.seen = next
        for (const address of pending) {
          call.seen.delete(address)
          call.unreadTries.set(address, (call.unreadTries.get(address) ?? 0) + 1)
        }
        if (pending.length) {
          if (call.retry) clearTimeout(call.retry)
          call.retry = setTimeout(() => wakeCall(call), CALL_UNREAD_WAIT_MS)
          call.retry.unref?.()
        }
        if (lines.length) call.handlers.onLines(lines)
      } catch (e) {
        logger.warn(`waker: call ${call.spec.id}: ${(e as Error)?.message ?? e}`)
      }
    })
  }

  /** Seed the seen set with the children that exist now (old lines are not replayed), then subscribe. */
  async function openCall(call: ActiveCall) {
    const client = lastClient
    if (!manager || !identity || !client || call.opened) return
    call.opened = true
    const current = manager
    try {
      if (!call.seen) {
        const children = await readChildren(client, call.spec.perspective, call.spec.record)
        if (calls.get(call.spec.id) !== call) return
        call.seen = new Set(children.map((c) => c.address))
      }
      await current.subscribe(callSubscription(call.spec))
    } catch (e) {
      if (calls.get(call.spec.id) !== call) return
      const message = (e as Error)?.message ?? String(e)
      logger.warn(`waker: call ${call.spec.id}: ${message}`)
      if (!call.seen) {
        // The seed read failed: nothing is subscribed, so try the whole open again later.
        call.opened = false
        retryLater()
      }
      call.handlers.onError(message)
    }
  }

  const discoveryTimeoutMs = opts.discoveryTimeoutMs ?? 30_000
  const discoveryRetryMs = opts.discoveryRetryMs ?? 30_000
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  /** An executor that is slow or wedged leaves a call pending for ever: bound it. */
  function bounded<T>(work: PromiseLike<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${what} did not answer within ${discoveryTimeoutMs} ms`)),
        discoveryTimeoutMs
      )
    })
    return Promise.race([work, limit]).finally(() => clearTimeout(timer))
  }

  /** Run the connect again later. A failed or timed out discovery would otherwise wait for the next reconnect. */
  function retryLater() {
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = setTimeout(() => {
      retryTimer = null
      onConnected().catch((e) => logger.warn(`waker: onConnected error: ${e}`))
    }, discoveryRetryMs)
    retryTimer.unref?.()
  }

  // On every connect: a new client gets a new manager; then subscribe every watch
  // and every joined neighbourhood. A step that fails or times out logs a warning
  // and runs again after `discoveryRetryMs`.
  async function onConnected() {
    const client = clientManager.getClient()
    if (!client) return
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = null
    if (client !== lastClient || !manager) {
      manager?.disposeAll()
      lastClient = client
      identity = null
      manager = managerFor(client)
      requested = new Set()
      for (const call of calls.values()) call.opened = false
    }
    if (!identity) {
      try {
        identity = await bounded(resolveAgentIdentity(client, configuredAgentName), 'agent identity')
      } catch (e) {
        if (client === lastClient) {
          logger.warn(`waker: could not resolve the agent: ${(e as Error)?.message}`)
          retryLater()
        }
        return
      }
      if (client !== lastClient) return
      if (!identity) {
        logger.warn('waker: could not resolve the agent — no subscriptions')
        retryLater()
        return
      }
      logger.info(`waker: agent ...${identity.did.slice(-12)}, names [${identity.names.join(', ') || 'none'}]`)
    }
    for (const uuid of userWatches.keys()) if (!requested.has(uuid)) subscribe(uuid)
    for (const call of calls.values()) void openCall(call)
    try {
      const all = await bounded(client.perspective.all(), 'perspective list')
      if (client !== lastClient) return
      for (const p of all) {
        if (!p.sharedUrl || userWatches.has(p.uuid)) continue
        if (!autoWatches.has(p.uuid)) {
          autoWatches.set(p.uuid, {
            uuid: p.uuid,
            threadKey: `ad4m/perspective/${p.uuid}`,
            label: `AD4M Perspective ${p.uuid.slice(0, 8)}`,
            autoDiscovered: true
          })
        }
        if (!requested.has(p.uuid)) subscribe(p.uuid)
      }
    } catch (e) {
      if (client !== lastClient) return
      logger.warn(`waker: auto-discover failed: ${(e as Error)?.message}`)
      retryLater()
    }
  }

  // ── Static subscriptions (agent status and profile, apps, notifications) ──────────
  // The executor has no direct-message event since one `on()` replaced the
  // per-event listeners (ad4m #1193), so there is no `ad4m.dm.received` any more.
  function wireStaticListeners(client: Ad4mTypedClient) {
    client.on('agent-status-changed', (agent) => emitBusEvent(bus, 'ad4m.agent.status_changed', { agent }))
    client.on('agent-updated', (agent) => emitBusEvent(bus, 'ad4m.agent.updated', { agent }))
    client.on('apps-changed', () => emitBusEvent(bus, 'ad4m.apps.changed', {}))
    client.on('notification-triggered', (notification) =>
      emitBusEvent(bus, 'ad4m.notification.triggered', { notification })
    )
  }

  const initialClient = clientManager.getClient()
  if (initialClient) wireStaticListeners(initialClient)
  clientManager.onConnected(() => {
    const client = clientManager.getClient()
    if (!client) return
    if (client !== lastClient) wireStaticListeners(client)
    onConnected().catch((e) => logger.warn(`waker: onConnected error: ${e}`))
  })
  onConnected().catch(() => {
    /* retried on the next connect */
  })

  return {
    watchPerspective(uuid, threadKey, label) {
      userWatches.set(uuid, { uuid, threadKey, label: label ?? `AD4M: ${threadKey}`, autoDiscovered: false })
      autoWatches.delete(uuid)
      persistState()
      subscribe(uuid)
      logger.info(`waker: watching perspective ${uuid} → thread "${threadKey}"`)
    },
    unwatchPerspective(uuid) {
      userWatches.delete(uuid)
      autoWatches.delete(uuid)
      manager?.dispose(`mention-${uuid}`)
      requested.delete(uuid)
      delete seen[`mention-${uuid}`]
      persistState()
      logger.info(`waker: unwatched perspective ${uuid}`)
    },
    getWatched() {
      return [...userWatches.values(), ...autoWatches.values()]
    },
    watchCall(spec, handlers) {
      const call: ActiveCall = {
        spec,
        handlers,
        seen: null,
        opened: false,
        chain: Promise.resolve(),
        unreadTries: new Map()
      }
      calls.get(spec.id)?.retry && clearTimeout(calls.get(spec.id)!.retry)
      calls.set(spec.id, call)
      logger.info(`waker: listening to call record ${spec.record} (${spec.id})`)
      // Before the first connect or identity, onConnected opens it once they are there.
      if (manager && identity) void openCall(call)
    },
    unwatchCall(id) {
      const call = calls.get(id)
      if (!call) return
      if (call.retry) clearTimeout(call.retry)
      calls.delete(id)
      manager?.dispose(id)
      logger.info(`waker: stopped listening to call ${id}`)
    }
  }
}
