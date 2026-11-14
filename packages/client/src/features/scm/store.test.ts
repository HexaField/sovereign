import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createScmApi, ScmHttpError, type ScmApi } from './api.js'
import { createScmStore, scmSubscribeMessage, type ScmSocket, type ScmStore } from './store.js'
import type { ScmChanges, ScmCheckout, ScmFileDiff, ScmScope, ScmStatus } from './types.js'

// ── Contract-shaped fixtures ─────────────────────────────────────────────

const checkout = (id: string, over: Partial<ScmCheckout> = {}): ScmCheckout => ({
  id,
  path: `/w/acme/${id}`,
  repoRoot: `/w/acme/${id}`,
  name: id,
  isWorktree: false,
  branch: 'feature',
  head: 'a1b2c3d',
  baseRef: 'origin/main',
  ahead: 2,
  behind: 0,
  counts: { staged: 1, unstaged: 1, untracked: 0, conflicted: 0 },
  pr: null,
  ...over
})

const statusOf = (scope: ScmScope, ids: string[], at = 't0'): ScmStatus => ({
  scope,
  checkouts: ids.map((id) => checkout(id)),
  generatedAt: at
})

const changesOf = (id: string, against: ScmChanges['against'], paths: string[]): ScmChanges => ({
  checkout: id,
  against,
  changes: paths.map((path) => ({ path, status: 'modified', additions: 1, deletions: 0 }))
})

const diffOf = (id: string, against: ScmFileDiff['against'], file: string, line: string): ScmFileDiff => ({
  checkout: id,
  against,
  file,
  hunks: [{ header: '@@ -1 +1 @@', oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [line] }]
})

// ── Fakes ────────────────────────────────────────────────────────────────

interface Deferred<T> {
  resolve(v: T): void
  reject(e: unknown): void
  signal?: AbortSignal
}

/** An api whose every call waits until the test settles it. */
function fakeApi() {
  const calls: Array<{ kind: string; args: unknown[]; d: Deferred<unknown> }> = []
  const pending = <T>(kind: string, args: unknown[], signal?: AbortSignal) =>
    new Promise<T>((resolve, reject) => {
      calls.push({ kind, args, d: { resolve: resolve as (v: unknown) => void, reject, signal } })
    })
  const api: ScmApi = {
    status: (scope, signal) => pending('status', [scope], signal),
    changes: (c, a, signal) => pending('changes', [c, a], signal),
    fileDiff: (c, a, f, signal) => pending('diff', [c, a, f], signal)
  }
  return { api, calls, of: (kind: string) => calls.filter((c) => c.kind === kind) }
}

function fakeSocket(connected = true) {
  const handlers = new Map<string, Set<(m: never) => void>>()
  const sent: unknown[] = []
  let up = connected
  const ws: ScmSocket = {
    connected: () => up,
    on(type, h) {
      if (!handlers.has(type)) handlers.set(type, new Set())
      handlers.get(type)!.add(h)
      return () => handlers.get(type)!.delete(h)
    },
    send: (m) => void sent.push(m)
  }
  const emit = (type: string, msg: object) => handlers.get(type)?.forEach((h) => h({ type, ...msg } as never))
  return {
    ws,
    sent,
    emit,
    down: () => {
      up = false
    },
    reconnect: () => {
      up = true
      emit('ws.reconnected', {})
    }
  }
}

function fakeDoc() {
  const fns = new Set<() => void>()
  const doc = {
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener: (_: 'visibilitychange', fn: () => void) => void fns.add(fn),
    removeEventListener: (_: 'visibilitychange', fn: () => void) => void fns.delete(fn)
  }
  return {
    doc,
    hide: () => {
      doc.visibilityState = 'hidden'
      fns.forEach((f) => f())
    },
    show: () => {
      doc.visibilityState = 'visible'
      fns.forEach((f) => f())
    }
  }
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

const ORG: ScmScope = 'org:acme'
const THREAD: ScmScope = 'thread:t1'

let api: ReturnType<typeof fakeApi>
let sock: ReturnType<typeof fakeSocket>
let vis: ReturnType<typeof fakeDoc>
let store: ScmStore

beforeEach(() => {
  vi.useFakeTimers()
  api = fakeApi()
  sock = fakeSocket()
  vis = fakeDoc()
  store = createScmStore({ api: api.api, ws: sock.ws, doc: vis.doc, pollMs: 60_000 })
})

afterEach(() => {
  store.dispose()
  vi.useRealTimers()
})

// ── Tests ────────────────────────────────────────────────────────────────

describe('scm api', () => {
  it('asks the contract routes, encoding scope, checkout id, against and file', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify(statusOf(ORG, [])), { status: 200 }))
    const a = createScmApi(fetchFn)
    await a.status(ORG)
    await a.changes('L3cvYQ', 'commit:abc').catch(() => {})
    await a.fileDiff('L3cvYQ', 'base', 'src/a b.ts').catch(() => {})
    expect(fetchFn.mock.calls.map((c) => c[0])).toEqual([
      'api/scm/status?scope=org%3Aacme',
      'api/scm/L3cvYQ/changes?against=commit%3Aabc',
      'api/scm/L3cvYQ/diff?against=base&file=src%2Fa+b.ts'
    ])
  })

  it('throws the server error text with its status', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'unknown scope' }), { status: 404 }))
    const err = await createScmApi(fetchFn)
      .status(ORG)
      .catch((e) => e)
    expect(err).toBeInstanceOf(ScmHttpError)
    expect(err.status).toBe(404)
    expect(err.message).toBe('unknown scope')
  })
})

describe('scm store: keying', () => {
  it('gives one resource and one request per key', async () => {
    const a = store.status(ORG)
    const b = store.status(ORG)
    expect(a).toBe(b)
    await flush()
    expect(api.of('status')).toHaveLength(1)
    expect(store.status(THREAD)).not.toBe(a)
    await flush()
    expect(api.of('status')).toHaveLength(2)

    const c1 = store.changes('c1', 'uncommitted')
    expect(store.changes('c1', 'uncommitted')).toBe(c1)
    expect(store.changes('c1', 'base')).not.toBe(c1)
    expect(store.changes('c2', 'uncommitted')).not.toBe(c1)
    await flush()
    expect(api.of('changes').map((c) => c.args)).toEqual([
      ['c1', 'uncommitted'],
      ['c1', 'base'],
      ['c2', 'uncommitted']
    ])

    const d = store.fileDiff('c1', 'uncommitted', 'a.ts')
    expect(store.fileDiff('c1', 'uncommitted', 'a.ts')).toBe(d)
    expect(store.fileDiff('c1', 'uncommitted', 'b.ts')).not.toBe(d)
    await flush()
    expect(api.of('diff')).toHaveLength(2)
  })

  it('loads data, flags loading, and keeps the server error', async () => {
    const r = store.status(ORG)
    expect(r.loading()).toBe(true)
    expect(r()).toBeUndefined()
    await flush()
    api.of('status')[0].d.resolve(statusOf(ORG, ['c1']))
    await flush()
    expect(r.loading()).toBe(false)
    expect(r()!.checkouts.map((c) => c.id)).toEqual(['c1'])

    const e = store.changes('gone', 'uncommitted')
    await flush()
    api.of('changes')[0].d.reject(new ScmHttpError(404, 'unknown checkout'))
    await flush()
    expect(e.error()).toEqual({ status: 404, message: 'unknown checkout' })
    expect(e()).toBeUndefined()
  })

  it('keeps one request in flight per key: a refresh during one runs once after it', async () => {
    const r = store.status(ORG)
    void r.refetch()
    void r.refetch()
    void r.refetch()
    await flush()
    expect(api.of('status')).toHaveLength(1)
    api.of('status')[0].d.resolve(statusOf(ORG, ['c1'], 'first'))
    await flush()
    expect(api.of('status')).toHaveLength(2)
    api.of('status')[1].d.resolve(statusOf(ORG, ['c1', 'c2'], 'second'))
    await flush()
    expect(r()!.generatedAt).toBe('second')
    expect(api.of('status')).toHaveLength(2)
  })

  it('caps file diffs in flight', async () => {
    store.dispose()
    store = createScmStore({ api: api.api, ws: sock.ws, doc: vis.doc, maxFileDiffs: 2 })
    for (const f of ['a', 'b', 'c', 'd']) store.fileDiff('c1', 'base', f)
    await flush()
    expect(api.of('diff')).toHaveLength(2)
    api.of('diff')[0].d.resolve(diffOf('c1', 'base', 'a', '+a'))
    await flush()
    expect(api.of('diff')).toHaveLength(3)
  })
})

describe('scm store: stale responses', () => {
  it('drops a response that lands after its key was disposed', async () => {
    const r = store.status(ORG)
    await flush()
    const late = api.of('status')[0]
    store.dispose()
    late.d.resolve(statusOf(ORG, ['late']))
    await flush()
    expect(r()).toBeUndefined()
    expect(late.d.signal?.aborted).toBe(true)
  })

  it('a slow diff for one file never shows under another file', async () => {
    const a = store.fileDiff('c1', 'uncommitted', 'a.ts')
    const b = store.fileDiff('c1', 'uncommitted', 'b.ts')
    await flush()
    const [ra, rb] = api.of('diff')
    rb.d.resolve(diffOf('c1', 'uncommitted', 'b.ts', '+B'))
    await flush()
    ra.d.resolve(diffOf('c1', 'uncommitted', 'a.ts', '+A'))
    await flush()
    expect(b()!.hunks[0].lines).toEqual(['+B'])
    expect(a()!.hunks[0].lines).toEqual(['+A'])
  })

  it('an older run never overwrites the newer one (sequenced, newest last)', async () => {
    const r = store.changes('c1', 'uncommitted')
    await flush()
    void r.refetch()
    api.of('changes')[0].d.resolve(changesOf('c1', 'uncommitted', ['old.ts']))
    await flush()
    expect(r()!.changes[0].path).toBe('old.ts')
    api.of('changes')[1].d.resolve(changesOf('c1', 'uncommitted', ['new.ts']))
    await flush()
    expect(r()!.changes[0].path).toBe('new.ts')
  })
})

describe('scm store: WebSocket refresh', () => {
  it('subscribes to channel scm with the scope while watched, and keeps the other scopes on release', async () => {
    const offOrg = store.watch(ORG)
    const offThread = store.watch(THREAD)
    expect(sock.sent).toEqual([scmSubscribeMessage(ORG), scmSubscribeMessage(THREAD)])
    expect(scmSubscribeMessage(ORG)).toEqual({ type: 'subscribe', channels: ['scm'], scope: { scope: 'org:acme' } })
    sock.sent.length = 0
    offOrg()
    expect(sock.sent).toEqual([{ type: 'unsubscribe', channels: ['scm'] }, scmSubscribeMessage(THREAD)])
    offThread()
    expect(store.watchedScopes()).toEqual([])
  })

  it('re-reads the status and the named checkouts’ held changes on scm.changed', async () => {
    store.watch(ORG)
    const held = store.changes('c1', 'uncommitted')
    const releaseHeld = store.hold(held)
    const other = store.changes('c2', 'uncommitted')
    store.hold(other)
    const commit = store.changes('c1', 'commit:abc')
    store.hold(commit)
    await flush()
    for (const c of api.calls)
      c.d.resolve(c.kind === 'status' ? statusOf(ORG, ['c1']) : changesOf('c1', 'uncommitted', []))
    await flush()
    const before = api.calls.length

    sock.emit('scm.changed', { scope: ORG, checkouts: ['c1'] })
    await flush()
    const after = api.calls.slice(before)
    expect(after.map((c) => [c.kind, ...c.args])).toEqual([
      ['status', ORG],
      ['changes', 'c1', 'uncommitted']
    ])
    releaseHeld()
  })

  it('marks an unheld resource for the next read instead of fetching it', async () => {
    store.watch(ORG)
    store.fileDiff('c1', 'uncommitted', 'a.ts')
    await flush()
    for (const c of api.calls)
      c.d.resolve(c.kind === 'status' ? statusOf(ORG, ['c1']) : diffOf('c1', 'uncommitted', 'a.ts', '+'))
    await flush()
    sock.emit('scm.changed', { scope: ORG, checkouts: ['c1'] })
    await flush()
    expect(api.of('diff')).toHaveLength(1)
    store.fileDiff('c1', 'uncommitted', 'a.ts')
    await flush()
    expect(api.of('diff')).toHaveLength(2)
  })

  it('ignores a push for a scope nobody watches', async () => {
    store.watch(ORG)
    await flush()
    const before = api.calls.length
    sock.emit('scm.changed', { scope: 'org:other', checkouts: [] })
    await flush()
    expect(api.calls.length).toBe(before)
  })
})

describe('scm store: poll fallback', () => {
  it('makes no request on the poll interval while the socket is up', async () => {
    store.watch(ORG)
    await flush()
    const before = api.calls.length
    vi.advanceTimersByTime(5 * 60_000)
    await flush()
    expect(api.calls.length).toBe(before)
  })

  it('polls once a minute while the socket is down, and stops once it is back', async () => {
    store.watch(ORG)
    const held = store.changes('c1', 'uncommitted')
    store.hold(held)
    await flush()
    for (const c of api.calls)
      c.d.resolve(c.kind === 'status' ? statusOf(ORG, ['c1']) : changesOf('c1', 'uncommitted', []))
    await flush()
    sock.down()
    vi.advanceTimersByTime(59_000)
    await flush()
    expect(api.calls).toHaveLength(2)
    vi.advanceTimersByTime(1_000)
    await flush()
    expect(api.calls.slice(2).map((c) => c.kind)).toEqual(['status', 'changes'])
    for (const c of api.calls.slice(2))
      c.d.resolve(c.kind === 'status' ? statusOf(ORG, ['c1']) : changesOf('c1', 'uncommitted', []))
    await flush()

    // Back up: resubscribe and catch up once, then no more polls
    sock.sent.length = 0
    sock.reconnect()
    await flush()
    expect(sock.sent).toEqual([scmSubscribeMessage(ORG)])
    expect(api.calls).toHaveLength(6)
    for (const c of api.calls.slice(4))
      c.d.resolve(c.kind === 'status' ? statusOf(ORG, ['c1']) : changesOf('c1', 'uncommitted', []))
    await flush()
    vi.advanceTimersByTime(3 * 60_000)
    await flush()
    expect(api.calls).toHaveLength(6)
  })

  it('stops the poll timer when the last scope is released', async () => {
    const off = store.watch(ORG)
    await flush()
    api.calls[0].d.resolve(statusOf(ORG, []))
    off()
    sock.down()
    vi.advanceTimersByTime(3 * 60_000)
    await flush()
    expect(api.calls).toHaveLength(1)
  })
})

describe('scm store: hidden tab', () => {
  it('makes no request while hidden, and catches up once when shown', async () => {
    store.watch(ORG)
    await flush()
    api.calls[0].d.resolve(statusOf(ORG, ['c1']))
    await flush()
    vis.hide()
    sock.emit('scm.changed', { scope: ORG, checkouts: ['c1'] })
    sock.emit('scm.changed', { scope: ORG, checkouts: ['c1'] })
    sock.down()
    vi.advanceTimersByTime(5 * 60_000)
    await flush()
    expect(api.calls).toHaveLength(1)
    vis.show()
    await flush()
    expect(api.calls).toHaveLength(2)
  })

  it('a new key read while hidden waits for the tab to show', async () => {
    store.watch(ORG)
    await flush()
    vis.hide()
    store.changes('c1', 'uncommitted')
    await flush()
    expect(api.of('changes')).toHaveLength(0)
    vis.show()
    store.changes('c1', 'uncommitted')
    await flush()
    expect(api.of('changes')).toHaveLength(1)
  })
})

describe('scm store: one store for both tabs', () => {
  it('the Git tab (org scope) and the Diff tab (thread scope) share one checkout’s changes and diffs', async () => {
    // Git tab
    const offOrg = store.watch(ORG)
    const gitChanges = store.changes('c1', 'uncommitted')
    const gitDiff = store.fileDiff('c1', 'uncommitted', 'a.ts')
    // Diff tab, same checkout in the thread's scope
    const offThread = store.watch(THREAD)
    const diffChanges = store.changes('c1', 'uncommitted')
    const diffDiff = store.fileDiff('c1', 'uncommitted', 'a.ts')
    expect(diffChanges).toBe(gitChanges)
    expect(diffDiff).toBe(gitDiff)
    await flush()
    expect(api.of('changes')).toHaveLength(1)
    expect(api.of('diff')).toHaveLength(1)
    await flush()
    api.of('changes')[0].d.resolve(changesOf('c1', 'uncommitted', ['a.ts']))
    await flush()
    expect(diffChanges()!.changes[0].path).toBe('a.ts')

    // A push for the thread scope refreshes what the Git tab shows too
    store.hold(gitChanges)
    sock.emit('scm.changed', { scope: THREAD, checkouts: ['c1'] })
    await flush()
    expect(api.of('changes')).toHaveLength(2)
    offOrg()
    offThread()
  })

  it('refresh() re-reads the scope status and held resources, not commits already read', async () => {
    store.watch(ORG)
    const c = store.changes('c1', 'commit:abc')
    store.hold(c)
    const u = store.changes('c1', 'uncommitted')
    store.hold(u)
    await flush()
    for (const call of api.calls)
      call.d.resolve(call.kind === 'status' ? statusOf(ORG, []) : changesOf('c1', 'uncommitted', []))
    await flush()
    void store.refresh(ORG)
    await flush()
    expect(api.calls.slice(3).map((x) => [x.kind, ...x.args])).toEqual([
      ['status', ORG],
      ['changes', 'c1', 'uncommitted']
    ])
  })
})
