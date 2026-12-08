// One store for every git view (Git tab, Diff tab). Reads are keyed resources: `status(scope)`,
// `changes(checkout, against)`, `fileDiff(checkout, against, file)`. A key has at most one request in flight: a
// read joins it, a refresh while it runs queues one more run after it. A response that comes back after its key
// was dropped never lands.
//
// Freshness comes from the WebSocket: a view `watch`es a scope, the store subscribes to channel `scm` with it, and
// `scm.changed` re-reads the scope's status and the named checkouts' held changes and diffs. No polling while the
// socket is up; while it is down, one poll every `pollMs`. A hidden tab makes no requests: what changed meanwhile
// is re-read once when the tab is shown again.

import { createSignal } from 'solid-js'
import { createLatest, isAbort } from '../../lib/latest.js'
import { startVisiblePoll, type VisibilityDoc } from '../../lib/visible-poll.js'
import { ScmHttpError, type ScmApi } from './api.js'
import type { ScmAgainst, ScmChangedMessage, ScmChanges, ScmFileDiff, ScmScope, ScmStatus } from './types.js'

export interface ScmError {
  status: number | null
  message: string
}

export interface ScmResource<T> {
  /** The last data loaded for this key (kept while a refresh runs). */
  (): T | undefined
  readonly key: string
  loading(): boolean
  error(): ScmError | null
  /** Re-read now (queued after a request in flight). */
  refetch(): Promise<void>
}

/** What the store needs from the WebSocket client (`wsStore` fits). */
export interface ScmSocket {
  connected(): boolean
  on(type: string, handler: (msg: never) => void): () => void
  send(msg: never): void
}

export interface ScmStoreDeps {
  api: ScmApi
  ws: ScmSocket
  /** The document whose visibility pauses requests (tests pass a fake). */
  doc?: VisibilityDoc
  /** Poll interval while the socket is down. */
  pollMs?: number
  /** At most this many file diffs in flight at once (the Diff tab's "all files" view asks for many). */
  maxFileDiffs?: number
  /** Unheld file diffs kept beyond this many are dropped, oldest first. */
  maxCachedFileDiffs?: number
}

export interface ScmStore {
  status(scope: ScmScope): ScmResource<ScmStatus>
  changes(checkout: string, against: ScmAgainst): ScmResource<ScmChanges>
  fileDiff(checkout: string, against: ScmAgainst, file: string): ScmResource<ScmFileDiff>
  /** Keep a scope live: WS subscription, status refreshes. Returns release. */
  watch(scope: ScmScope): () => void
  /** Keep a changes / file diff resource refreshed on `scm.changed` for its checkout. Returns release. */
  hold(res: ScmResource<unknown>): () => void
  /** Re-read a scope's status and every held resource (the ↻ button). */
  refresh(scope?: ScmScope): Promise<void>
  /** Scopes being watched now. */
  watchedScopes(): ScmScope[]
  dispose(): void
}

export const SCM_POLL_MS = 60_000
export const SCM_CHANNEL = 'scm'

/**
 * The hub's subscribe message. The hub takes `channels` (an array) and a `scope` record, and matches pushes by the
 * record's keys, so the scope string rides as `{ scope }`.
 */
export function scmSubscribeMessage(scope: ScmScope) {
  return { type: 'subscribe' as const, channels: [SCM_CHANNEL], scope: { scope } }
}

export function scmUnsubscribeMessage() {
  return { type: 'unsubscribe' as const, channels: [SCM_CHANNEL] }
}

export const statusKey = (scope: ScmScope) => `status|${scope}`
export const changesKey = (checkout: string, against: ScmAgainst) => `changes|${checkout}|${against}`
export const fileDiffKey = (checkout: string, against: ScmAgainst, file: string) =>
  `diff|${checkout}|${against}|${file}`

/** A commit never changes: its changes and diffs are read once. */
const immutable = (against: ScmAgainst) => against.startsWith('commit:')

type Kind = 'status' | 'changes' | 'diff'

interface Entry<T> {
  kind: Kind
  res: ScmResource<T>
  scope?: ScmScope
  checkout?: string
  against?: ScmAgainst
  holders: number
  /** Changed since last read (an event in a hidden tab, or for a resource nobody holds). */
  dirty: boolean
  run(): Promise<void>
  drop(): void
}

function toError(err: unknown): ScmError {
  if (err instanceof ScmHttpError) return { status: err.status, message: err.message }
  return { status: null, message: (err as Error)?.message || 'Request failed' }
}

/** A counting semaphore for file diff requests. */
function createLimiter(max: number) {
  let active = 0
  const waiting: Array<() => void> = []
  return async function limit<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve))
    active++
    try {
      return await fn()
    } finally {
      active--
      waiting.shift()?.()
    }
  }
}

export function createScmStore(deps: ScmStoreDeps): ScmStore {
  const { api, ws } = deps
  const doc = deps.doc ?? (typeof document !== 'undefined' ? (document as VisibilityDoc) : undefined)
  const pollMs = deps.pollMs ?? SCM_POLL_MS
  const maxCachedFileDiffs = deps.maxCachedFileDiffs ?? 300
  const limitDiff = createLimiter(deps.maxFileDiffs ?? 4)
  const visible = () => !doc || doc.visibilityState !== 'hidden'

  const entries = new Map<string, Entry<unknown>>()
  const watched = new Map<ScmScope, number>()
  let stopPoll: (() => void) | null = null
  let disposed = false

  function makeEntry<T>(
    key: string,
    kind: Kind,
    fetcher: (signal: AbortSignal) => Promise<T>,
    meta: Pick<Entry<T>, 'scope' | 'checkout' | 'against'>
  ): Entry<T> {
    const [data, setData] = createSignal<T | undefined>(undefined)
    const [loading, setLoading] = createSignal(false)
    const [error, setError] = createSignal<ScmError | null>(null)
    const latest = createLatest()
    let inflight: Promise<void> | null = null
    let again = false

    const run = (): Promise<void> => {
      if (disposed) return Promise.resolve()
      if (inflight) {
        again = true
        return inflight
      }
      entry.dirty = false
      const token = latest.begin()
      setLoading(true)
      inflight = (async () => {
        // Yield first, so `inflight` is set before this settles even when the fetcher throws at once
        await Promise.resolve()
        try {
          const value = await fetcher(token.signal)
          if (!latest.isCurrent(token)) return
          setData(() => value)
          setError(null)
        } catch (err) {
          if (isAbort(err) || !latest.isCurrent(token)) return
          setError(toError(err))
        } finally {
          // A dropped key (latest.cancel) has already reset its state
          if (latest.isCurrent(token)) {
            inflight = null
            setLoading(false)
            if (again) {
              again = false
              void run()
            }
          }
        }
      })()
      return inflight
    }

    const res = (() => data()) as ScmResource<T>
    Object.assign(res, { key, loading, error, refetch: run })
    const entry: Entry<T> = {
      kind,
      res,
      ...meta,
      holders: 0,
      dirty: false,
      run,
      drop() {
        latest.cancel()
        inflight = null
        again = false
        setLoading(false)
      }
    }
    return entry
  }

  /** The entry for `key`: made and loaded on first read, re-read when it went dirty. */
  function read<T>(key: string, make: () => Entry<T>): ScmResource<T> {
    let entry = entries.get(key) as Entry<T> | undefined
    if (!entry) {
      entry = make()
      entries.set(key, entry as Entry<unknown>)
      if (entry.kind === 'diff') evictDiffs()
      if (visible()) void entry.run()
      else entry.dirty = true
    } else if (entry.dirty && visible()) {
      void entry.run()
    }
    return entry.res
  }

  function evictDiffs(): void {
    const diffs = [...entries.entries()].filter(([, e]) => e.kind === 'diff')
    let excess = diffs.length - maxCachedFileDiffs
    for (const [key, e] of diffs) {
      if (excess <= 0) break
      if (e.holders > 0) continue
      e.drop()
      entries.delete(key)
      excess--
    }
  }

  const status = (scope: ScmScope) =>
    read(statusKey(scope), () => makeEntry(statusKey(scope), 'status', (s) => api.status(scope, s), { scope }))

  const changes = (checkout: string, against: ScmAgainst) =>
    read(changesKey(checkout, against), () =>
      makeEntry(changesKey(checkout, against), 'changes', (s) => api.changes(checkout, against, s), {
        checkout,
        against
      })
    )

  const fileDiff = (checkout: string, against: ScmAgainst, file: string) =>
    read(fileDiffKey(checkout, against, file), () =>
      makeEntry(
        fileDiffKey(checkout, against, file),
        'diff',
        (s) => limitDiff(() => api.fileDiff(checkout, against, file, s)),
        { checkout, against }
      )
    )

  /** Re-read now when visible, else mark it for the next show. */
  function touch(entry: Entry<unknown>): void {
    if (visible()) void entry.run()
    else entry.dirty = true
  }

  const live = (e: Entry<unknown>) =>
    (e.kind === 'status' && e.scope !== undefined && watched.has(e.scope)) || (e.kind !== 'status' && e.holders > 0)

  /** Every watched status and held resource: after a reconnect or on a poll while the socket is down. */
  function refreshLive(): void {
    for (const e of entries.values()) {
      if (live(e) && !(e.against && immutable(e.against) && e.res() !== undefined)) touch(e)
    }
  }

  function onChanged(msg: ScmChangedMessage): void {
    const statusEntry = entries.get(statusKey(msg.scope))
    if (statusEntry) {
      if (watched.has(msg.scope)) touch(statusEntry)
      else statusEntry.dirty = true
    }
    const ids = new Set(msg.checkouts ?? [])
    if (ids.size === 0) return
    for (const e of entries.values()) {
      if (e.kind === 'status' || !e.checkout || !ids.has(e.checkout)) continue
      if (e.against && immutable(e.against)) continue
      if (e.holders > 0) touch(e)
      else e.dirty = true
    }
  }

  /** Visible again or a poll tick: the socket being down means a full re-read, else only what went dirty. */
  function tick(): void {
    if (!ws.connected()) {
      refreshLive()
      return
    }
    for (const e of entries.values()) if (e.dirty && live(e)) void e.run()
  }

  function sendSubscriptions(): void {
    if (!ws.connected()) return
    for (const scope of watched.keys()) ws.send(scmSubscribeMessage(scope) as never)
  }

  const offChanged = ws.on('scm.changed', (msg: ScmChangedMessage) => onChanged(msg))
  const offReconnected = ws.on('ws.reconnected', () => {
    sendSubscriptions()
    refreshLive()
  })

  function watch(scope: ScmScope): () => void {
    const count = watched.get(scope) ?? 0
    watched.set(scope, count + 1)
    if (count === 0) {
      if (ws.connected()) ws.send(scmSubscribeMessage(scope) as never)
      const entry = entries.get(statusKey(scope))
      if (entry) touch(entry)
    }
    status(scope)
    if (!stopPoll) stopPoll = startVisiblePoll(tick, pollMs, { doc })
    let released = false
    return () => {
      if (released) return
      released = true
      const n = (watched.get(scope) ?? 1) - 1
      if (n > 0) {
        watched.set(scope, n)
        return
      }
      watched.delete(scope)
      // The hub drops every scope of a channel on unsubscribe: re-send the ones still watched
      if (ws.connected()) {
        ws.send(scmUnsubscribeMessage() as never)
        sendSubscriptions()
      }
      if (watched.size === 0) {
        stopPoll?.()
        stopPoll = null
      }
    }
  }

  function hold(res: ScmResource<unknown>): () => void {
    const entry = entries.get(res.key)
    if (!entry) return () => {}
    entry.holders++
    if (entry.dirty && visible()) void entry.run()
    let released = false
    return () => {
      if (released) return
      released = true
      entry.holders = Math.max(0, entry.holders - 1)
    }
  }

  async function refresh(scope?: ScmScope): Promise<void> {
    const runs: Promise<void>[] = []
    for (const e of entries.values()) {
      if (e.kind === 'status' ? scope === undefined || e.scope === scope : e.holders > 0) {
        if (e.against && immutable(e.against) && e.res() !== undefined) continue
        runs.push(e.run())
      }
    }
    await Promise.all(runs)
  }

  return {
    status,
    changes,
    fileDiff,
    watch,
    hold,
    refresh,
    watchedScopes: () => [...watched.keys()],
    dispose() {
      disposed = true
      offChanged()
      offReconnected()
      stopPoll?.()
      stopPoll = null
      for (const e of entries.values()) e.drop()
      entries.clear()
      watched.clear()
    }
  }
}
